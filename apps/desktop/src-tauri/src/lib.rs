//! depstorm desktop: a window around `depstorm ui`.
//!
//! The app starts the bundled CLI's dashboard server with the user's own
//! Node (depstorm needs Node anyway, to drive npm, pnpm and yarn), waits for
//! it on a free loopback port, then points the window at it. The dashboard
//! page gets no Tauri access: only the bundled loading page does, and it has
//! nothing to call. Quitting the app stops the server.

use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindowBuilder};

/// How long discovery plus the first git pass may take before giving up.
const START_TIMEOUT: Duration = Duration::from_secs(120);

/// The server process, and the write end of its stdin. Nothing is ever
/// written: holding it open is what keeps the server alive (`--exit-with-stdin`),
/// and the OS closes it when this process ends, however it ends.
struct Server(Mutex<Option<(Child, ChildStdin)>>);

/// `settings.json` in the app's config folder. Every field is optional.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", default)]
struct Settings {
    /// Folders to scan. Default: ~/projects if it exists, else the home folder.
    roots: Vec<String>,
    /// A depstorm config file, for ignore rules, excludes and scan depth.
    config: Option<String>,
    /// Port to serve on. Default: a free one.
    port: Option<u16>,
}

fn read_settings(path: &Path) -> Result<Settings, String> {
    match fs::read_to_string(path) {
        Ok(raw) => serde_json::from_str(&raw).map_err(|e| format!("{}: {e}", path.display())),
        Err(_) => Ok(Settings::default()),
    }
}

fn free_port() -> std::io::Result<u16> {
    Ok(TcpListener::bind("127.0.0.1:0")?.local_addr()?.port())
}

/// Whether nothing is listening on this loopback port yet. The start-up wait
/// takes any accepted connection as depstorm being ready, so a port another
/// server already holds would open that server in the window.
fn port_is_free(port: u16) -> bool {
    TcpListener::bind(("127.0.0.1", port)).is_ok()
}

/// The PATH a terminal would have. Apps opened from the Finder or Dock get a
/// bare PATH without nvm, Homebrew or pnpm, which would hide both Node and
/// the package managers depstorm drives.
#[cfg(unix)]
fn login_path() -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-ilc", "printf '__DEPSTORM_PATH__%s__DEPSTORM_PATH__' \"$PATH\""])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let mut parts = text.split("__DEPSTORM_PATH__");
    parts.next()?;
    parts.next().map(str::to_owned).filter(|p| !p.is_empty())
}

#[cfg(not(unix))]
fn login_path() -> Option<String> {
    None
}

fn search_path() -> String {
    let inherited = std::env::var("PATH").unwrap_or_default();
    match login_path() {
        Some(login) if !inherited.is_empty() => {
            let sep = if cfg!(windows) { ";" } else { ":" };
            format!("{login}{sep}{inherited}")
        }
        Some(login) => login,
        None => inherited,
    }
}

fn find_node(path: &str) -> Option<PathBuf> {
    let exe = if cfg!(windows) { "node.exe" } else { "node" };
    std::env::split_paths(path)
        .map(|dir| dir.join(exe))
        .find(|candidate| candidate.is_file())
}

fn tail(path: &Path, bytes: u64) -> String {
    let Ok(mut file) = File::open(path) else {
        return String::new();
    };
    let len = file.metadata().map(|m| m.len()).unwrap_or(0);
    let _ = file.seek(SeekFrom::Start(len.saturating_sub(bytes)));
    let mut out = String::new();
    let _ = file.read_to_string(&mut out);
    // consola colours its output; the loading page shows plain text.
    strip_ansi(&out)
}

fn strip_ansi(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '\u{1b}' && chars.peek() == Some(&'[') {
            chars.next();
            for c in chars.by_ref() {
                if c.is_ascii_alphabetic() {
                    break;
                }
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn show_error(app: &AppHandle, title: &str, detail: &str) {
    if let Some(window) = app.get_webview_window("main") {
        let call = format!(
            "window.showError && window.showError({}, {})",
            serde_json::to_string(title).unwrap_or_default(),
            serde_json::to_string(detail).unwrap_or_default()
        );
        let _ = window.eval(&call);
    }
}

/// Start the server and return its port once it accepts connections.
fn start(app: &AppHandle) -> Result<u16, (String, String)> {
    let paths = app.path();
    let fail = |title: &str, detail: String| (title.to_owned(), detail);

    let runtime = paths
        .resource_dir()
        .map_err(|e| fail("Could not find the app's files", e.to_string()))?
        .join("runtime");
    let cli = runtime.join("cli").join("index.mjs");
    if !cli.is_file() {
        return Err(fail(
            "The bundled CLI is missing",
            format!(
                "Expected {}.\nRun `pnpm run bundle` at the repository root, then start the app again.",
                cli.display()
            ),
        ));
    }

    let config_dir = paths
        .app_config_dir()
        .map_err(|e| fail("Could not find the settings folder", e.to_string()))?;
    let settings_file = config_dir.join("settings.json");
    let settings = read_settings(&settings_file).map_err(|e| fail("settings.json is not valid", e))?;

    let home = paths
        .home_dir()
        .map_err(|e| fail("Could not find your home folder", e.to_string()))?;
    let roots: Vec<String> = if settings.roots.is_empty() {
        let projects = home.join("projects");
        let root = if projects.is_dir() { projects } else { home.clone() };
        vec![root.to_string_lossy().into_owned()]
    } else {
        settings.roots.clone()
    };

    let path = search_path();
    let node = find_node(&path).ok_or_else(|| {
        fail(
            "Node.js was not found",
            format!(
                "depstorm runs on Node 22.18 or newer, and needs it to drive npm, pnpm and yarn.\nInstall it, or check that your shell's PATH includes it.\n\nSearched:\n{path}"
            ),
        )
    })?;

    let port = match settings.port {
        Some(p) if !port_is_free(p) => {
            return Err(fail(
                "The dashboard port is in use",
                format!(
                    "Another program is already listening on port {p}, set as \"port\" in {}.\nStop it, pick another port, or remove \"port\" to use a free one.",
                    settings_file.display()
                ),
            ))
        }
        Some(p) => p,
        None => free_port().map_err(|e| fail("No free port", e.to_string()))?,
    };

    let log_dir = paths
        .app_log_dir()
        .map_err(|e| fail("Could not find the log folder", e.to_string()))?;
    fs::create_dir_all(&log_dir).map_err(|e| fail("Could not create the log folder", e.to_string()))?;
    let log_path = log_dir.join("server.log");
    let log = File::create(&log_path).map_err(|e| fail("Could not write the log", e.to_string()))?;
    let log_err = log
        .try_clone()
        .map_err(|e| fail("Could not write the log", e.to_string()))?;

    let mut cmd = Command::new(&node);
    cmd.arg(&cli)
        .args(["ui", "--no-open", "--exit-with-stdin", "--port", &port.to_string()])
        .arg("--root")
        .args(&roots)
        // A config in the home folder (.depstormrc.json and friends) is found
        // the same way the CLI finds it from there.
        .current_dir(&home)
        .env("PATH", &path)
        .env("NO_COLOR", "1")
        .stdin(Stdio::piped())
        .stdout(log)
        .stderr(log_err);
    if let Some(config) = &settings.config {
        cmd.args(["--config", config]);
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        cmd.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = cmd
        .spawn()
        .map_err(|e| fail("Could not start depstorm", format!("{}: {e}", node.display())))?;
    let lifeline = child.stdin.take().expect("stdin is piped");
    let state = app.state::<Server>();
    *state.0.lock().unwrap() = Some((child, lifeline));

    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let started = Instant::now();
    loop {
        if TcpStream::connect_timeout(&addr, Duration::from_millis(250)).is_ok() {
            return Ok(port);
        }
        let exited = state
            .0
            .lock()
            .unwrap()
            .as_mut()
            .and_then(|(c, _)| c.try_wait().ok().flatten());
        if let Some(status) = exited {
            return Err(fail(
                "depstorm stopped while starting",
                format!("{status}\n\n{}\nLog: {}", tail(&log_path, 4000), log_path.display()),
            ));
        }
        if started.elapsed() > START_TIMEOUT {
            return Err(fail(
                "depstorm took too long to start",
                format!("{}\nLog: {}", tail(&log_path, 4000), log_path.display()),
            ));
        }
        thread::sleep(Duration::from_millis(200));
    }
}

/// Open a web link in the user's browser. Only http(s): the dashboard links
/// to GitHub and advisory pages, and nothing else should leave the app.
fn open_external(url: &Url) {
    if !matches!(url.scheme(), "http" | "https") {
        return;
    }
    let url = url.as_str();
    #[cfg(target_os = "macos")]
    let result = Command::new("open").arg(url).spawn();
    #[cfg(target_os = "windows")]
    let result = Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).spawn();
    #[cfg(all(unix, not(target_os = "macos")))]
    let result = Command::new("xdg-open").arg(url).spawn();
    let _ = result;
}

/// The window may show the bundled loading page and the local dashboard;
/// any other address goes to the browser instead.
fn stays_in_app(url: &Url) -> bool {
    match url.scheme() {
        "tauri" | "asset" => true,
        "http" | "https" => matches!(url.host_str(), Some("127.0.0.1") | Some("tauri.localhost")),
        _ => false,
    }
}

/// The script behind the window's native title bar (see chrome.js), with this
/// build's OS filled in.
fn chrome_script() -> String {
    include_str!("chrome.js").replace("__DEPSTORM_OS__", std::env::consts::OS)
}

fn stop(app: &AppHandle) {
    if let Some((mut child, lifeline)) = app.state::<Server>().0.lock().unwrap().take() {
        drop(lifeline);
        let _ = child.kill();
        let _ = child.wait();
    }
}

pub fn run() {
    let app = tauri::Builder::default()
        .manage(Server(Mutex::new(None)))
        .setup(|app| {
            let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title("depstorm")
                .inner_size(1240.0, 820.0)
                .min_inner_size(420.0, 560.0)
                .center()
                .on_navigation(|url| {
                    let stay = stays_in_app(url);
                    if !stay {
                        open_external(url);
                    }
                    stay
                })
                .on_new_window(|url, _features| {
                    open_external(&url);
                    NewWindowResponse::Deny
                })
                .initialization_script(chrome_script());
            // macOS keeps its frame and draws the traffic lights over the page's
            // title bar, centred in its 52px; elsewhere the frame is off and
            // chrome.js draws the caption buttons.
            #[cfg(target_os = "macos")]
            let window = window
                .title_bar_style(tauri::TitleBarStyle::Overlay)
                .hidden_title(true)
                .traffic_light_position(tauri::LogicalPosition::new(16.0, 28.0));
            #[cfg(not(target_os = "macos"))]
            let window = window.decorations(false);
            window.build()?;

            let handle = app.handle().clone();
            thread::spawn(move || match start(&handle) {
                Ok(port) => {
                    let url = Url::parse(&format!("http://127.0.0.1:{port}/")).expect("valid URL");
                    if let Some(window) = handle.get_webview_window("main") {
                        let _ = window.navigate(url);
                    }
                }
                Err((title, detail)) => show_error(&handle, &title, &detail),
            });
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building depstorm desktop");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop(handle);
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_dashboard_and_loader_stay_in_the_window() {
        let ok = |s: &str| stays_in_app(&Url::parse(s).unwrap());
        assert!(ok("http://127.0.0.1:4710/"));
        assert!(ok("tauri://localhost/index.html"));
        assert!(ok("http://tauri.localhost/index.html"));
        assert!(!ok("https://github.com/arbxz/depstorm"));
        assert!(!ok("http://localhost.evil.example/"));
        assert!(!ok("file:///etc/passwd"));
    }

    // Code review, 2026-12-10: with "port" set and another server already on
    // it, the window opened that server, since any accepted connection counted
    // as depstorm being ready.
    #[test]
    fn the_chrome_script_knows_which_os_it_runs_on() {
        let script = chrome_script();
        assert!(!script.contains("__DEPSTORM_OS__"));
        assert!(script.contains(&format!("\"{}\" === \"macos\"", std::env::consts::OS)));
    }

    // The dashboard runs on 127.0.0.1 at a port picked at launch. Its
    // capability has to match any such port, and nothing else.
    #[test]
    fn the_dashboard_capability_covers_the_dashboard_only() {
        let file: serde_json::Value = serde_json::from_str(include_str!("../capabilities/dashboard.json")).unwrap();
        let patterns: Vec<tauri::utils::url::UrlPattern> = file["remote"]["urls"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| u.as_str().unwrap().parse().unwrap())
            .collect();
        let allowed = |s: &str| patterns.iter().any(|p| p.test(&Url::parse(s).unwrap()));
        assert!(allowed("http://127.0.0.1:4710/"));
        assert!(allowed("http://127.0.0.1:64794/"));
        assert!(!allowed("http://localhost:4710/"));
        assert!(!allowed("https://github.com/arbxz/depstorm"));
        assert!(!allowed("http://127.0.0.1.evil.example/"));
    }

    #[test]
    fn a_port_someone_holds_is_not_free() {
        let held = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = held.local_addr().unwrap().port();
        assert!(!port_is_free(port));
        drop(held);
        assert!(port_is_free(port));
    }

    #[test]
    fn strips_colour_codes() {
        assert_eq!(strip_ansi("\u{1b}[32m✔\u{1b}[39m ready"), "✔ ready");
    }

    #[test]
    fn settings_default_when_missing() {
        let s = read_settings(Path::new("/nonexistent/settings.json")).unwrap();
        assert!(s.roots.is_empty() && s.config.is_none() && s.port.is_none());
    }

    #[test]
    fn settings_read_camel_case() {
        let dir = std::env::temp_dir().join(format!("depstorm-desktop-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");
        fs::write(&file, r#"{"roots":["/a","/b"],"config":"/c.json","port":4810}"#).unwrap();
        let s = read_settings(&file).unwrap();
        assert_eq!(s.roots, vec!["/a", "/b"]);
        assert_eq!(s.config.as_deref(), Some("/c.json"));
        assert_eq!(s.port, Some(4810));
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn invalid_settings_are_an_error_not_a_silent_default() {
        let dir = std::env::temp_dir().join(format!("depstorm-desktop-bad-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");
        fs::write(&file, "{ roots: nope").unwrap();
        assert!(read_settings(&file).is_err());
        fs::remove_dir_all(dir).unwrap();
    }

    #[test]
    fn finds_node_on_a_path() {
        let dir = std::env::temp_dir().join(format!("depstorm-node-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let exe = if cfg!(windows) { "node.exe" } else { "node" };
        fs::write(dir.join(exe), "").unwrap();
        let path = std::env::join_paths([Path::new("/nonexistent"), dir.as_path()]).unwrap();
        assert_eq!(find_node(path.to_str().unwrap()), Some(dir.join(exe)));
        fs::remove_dir_all(dir).unwrap();
    }
}
