# depstorm desktop

`depstorm ui` in its own window. The app starts the bundled CLI's dashboard
server on a free port on 127.0.0.1, shows it, and stops it when you quit.
The server also stops if the app crashes or is force-quit: the app holds its
stdin open (`--exit-with-stdin`), and the OS closes it however the app ends.
It is the same read-only page: audit and refresh, never fix or push.

## Requirements

- **Node 22.18 or newer** on your shell's PATH. depstorm needs it anyway to run
  npm, pnpm and yarn. The app reads PATH from your login shell, so Node from
  nvm, fnm or Homebrew is found even when the app is opened from the Dock.
- To build: Rust (stable) and the [Tauri prerequisites](https://tauri.app/start/prerequisites/).

## Run and build

From the repository root:

```bash
pnpm install
pnpm desktop          # bundle the CLI, then `tauri dev`
pnpm desktop:build    # bundle the CLI, then `tauri build` (installers in src-tauri/target/release/bundle)
```

`pnpm run bundle` packs the CLI with esbuild into `src-tauri/runtime/`
(`cli/index.mjs`, the `ui/` page and a stub `package.json`), which ships as an
app resource. It is generated, so it is git-ignored.

## Settings

Optional. `settings.json` in the app's config folder
(`~/Library/Application Support/com.arbxz.depstorm/` on macOS,
`%APPDATA%\com.arbxz.depstorm\` on Windows, `~/.config/com.arbxz.depstorm/`
on Linux):

```json
{
  "roots": ["/Users/me/projects", "/Users/me/work"],
  "config": "/Users/me/projects/depstorm.json",
  "port": 4710
}
```

| Field | Default |
|-------|---------|
| `roots` | `~/projects` if it exists, otherwise your home folder |
| `config` | none; a `.depstormrc*` in your home folder is still found |
| `port` | a free port |

To monitor a repository outside those roots, use **Add folder** on the
dashboard; the list it keeps (`~/.config/depstorm/monitored.json`) is shared
with `depstorm ui` in the terminal.

The server's output goes to `server.log` in the app's log folder
(`~/Library/Logs/com.arbxz.depstorm/` on macOS). If it cannot start, the
window says why and shows the end of that log.

## Security

The dashboard page is loaded from `http://127.0.0.1:<port>` and gets no
access to Tauri at all; only the bundled loading page has the default core
permissions, and it calls nothing. The window refuses to navigate anywhere
but that page and the local dashboard: links to GitHub and advisories open in
your browser, and only `http` and `https` links are opened. The server's own
protections (loopback only, a per-session token, a Host check and a strict
CSP) are described in the main README.
