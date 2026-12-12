// Native window chrome for the desktop app. Tauri runs this before every page
// the window loads: the bundled loader and the local dashboard. In a browser
// the dashboard never sees it.
//
// A page marks its title bar with data-window-titlebar. On macOS the window
// keeps its frame with an overlay title bar, so the system draws the traffic
// lights over that bar and this script only leaves them room. On Windows and
// Linux the frame is off, and this script adds caption buttons drawn like
// Windows 11's. Either way the bar becomes the drag region; Tauri skips the
// buttons inside it and maximizes on double-click the way each OS does.
//
// The app replaces __DEPSTORM_OS__ with std::env::consts::OS.
(() => {
  const mac = "__DEPSTORM_OS__" === "macos";
  const root = document.documentElement;
  const call = (command) => window.__TAURI_INTERNALS__.invoke(`plugin:window|${command}`, { label: "main" });

  const css = `
:where([data-window-titlebar]) { position: relative; }
:root[data-window-chrome="mac"]:not([data-window-fullscreen]) [data-window-titlebar] { padding-left: 90px; }
:root[data-window-chrome="windows"] [data-window-titlebar] { padding-right: 152px; }
.window-caption {
  position: absolute; top: 0; right: 0;
  height: var(--window-caption-height, 40px);
  display: flex;
}
.window-caption button {
  all: unset;
  width: 46px; height: 100%;
  display: grid; place-items: center;
  color: var(--text, CanvasText);
  cursor: default;
}
.window-caption button:hover { background: rgba(127, 127, 127, 0.12); }
.window-caption button:active { background: rgba(127, 127, 127, 0.2); }
.window-caption button.close:hover { background: #c42b1c; color: #fff; }
.window-caption button.close:active { background: rgba(196, 43, 28, 0.9); color: rgba(255, 255, 255, 0.7); }
:root[data-window-blurred] .window-caption button:not(:hover) svg { opacity: 0.45; }
`;

  // One 1px stroke on a 10px box, the way Windows draws its caption glyphs.
  const stroke = 'fill="none" stroke="currentColor" stroke-width="1" vector-effect="non-scaling-stroke"';
  const glyphs = {
    minimize: `<path d="M0.5 5.5 H9.5" ${stroke}/>`,
    maximize: `<rect x="0.5" y="0.5" width="9" height="9" ${stroke}/>`,
    restore: `<path d="M2.5 2.5 V0.5 H9.5 V7.5 H7.5" ${stroke}/><rect x="0.5" y="2.5" width="7" height="7" ${stroke}/>`,
    close: `<path d="M0.5 0.5 L9.5 9.5 M9.5 0.5 L0.5 9.5" ${stroke}/>`,
  };
  const svg = (kind) => `<svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">${glyphs[kind]}</svg>`;

  function captionButton(kind, label, command) {
    const button = document.createElement("button");
    button.type = "button";
    button.tabIndex = -1;
    button.className = kind;
    button.title = label;
    button.setAttribute("aria-label", label);
    button.innerHTML = svg(kind);
    button.addEventListener("click", () => call(command));
    return button;
  }

  function install() {
    const bar = document.querySelector("[data-window-titlebar]");
    if (!bar || !window.__TAURI_INTERNALS__) return;
    root.dataset.windowChrome = mac ? "mac" : "windows";
    bar.setAttribute("data-tauri-drag-region", "deep");

    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];

    let maximize;
    if (!mac) {
      const group = document.createElement("div");
      group.className = "window-caption";
      maximize = captionButton("maximize", "Maximize", "toggle_maximize");
      group.append(captionButton("minimize", "Minimize", "minimize"), maximize, captionButton("close", "Close", "close"));
      bar.append(group);
    }

    // Maximized swaps the Windows glyph; fullscreen hides the traffic lights,
    // so the room left for them goes too.
    const readSize = async () => {
      const [maximized, fullscreen] = await Promise.all([call("is_maximized"), call("is_fullscreen")]);
      root.toggleAttribute("data-window-fullscreen", fullscreen);
      if (maximize) {
        const kind = maximized ? "restore" : "maximize";
        maximize.innerHTML = svg(kind);
        maximize.title = maximized ? "Restore" : "Maximize";
        maximize.setAttribute("aria-label", maximize.title);
      }
    };
    readSize().catch(() => {});
    window.addEventListener("resize", () => readSize().catch(() => {}));

    // An unfocused window steps back, the way the system title bar does.
    const focus = () => root.toggleAttribute("data-window-blurred", !document.hasFocus());
    focus();
    window.addEventListener("focus", focus);
    window.addEventListener("blur", focus);
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", install, { once: true });
  else install();
})();
