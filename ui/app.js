// depstorm ui: renders the status the local server collects. Every piece of
// project data goes into the page through textContent or an attribute, never
// as HTML, since advisory titles come from the registry.

const TOKEN = document.querySelector('meta[name="depstorm-token"]').content;

// Lucide icons (ISC licence), copied from lucide-react 1.52.0 as gnom uses it.
const ICONS = {
  "git-branch": '<path d="M15 6a9 9 0 0 0-9 9V3"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/>',
  "refresh-cw": '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
  "shield-check": '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m9 12 2 2 4-4"/>',
  "shield-alert": '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="M12 8v4"/><path d="M12 16h.01"/>',
  "chevron-right": '<path d="m9 18 6-6-6-6"/>',
  search: '<path d="m21 21-4.34-4.34"/><circle cx="11" cy="11" r="8"/>',
  "external-link": '<path d="M15 3h6v6"/><path d="M10 14 21 3"/><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',
  "loader-circle": '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  "arrow-up": '<path d="m5 12 7-7 7 7"/><path d="M12 19V5"/>',
  "arrow-down": '<path d="M12 5v14"/><path d="m19 12-7 7-7-7"/>',
  tag: '<path d="M12.586 2.586A2 2 0 0 0 11.172 2H4a2 2 0 0 0-2 2v7.172a2 2 0 0 0 .586 1.414l8.704 8.704a2.426 2.426 0 0 0 3.42 0l6.58-6.58a2.426 2.426 0 0 0 0-3.42z"/><circle cx="7.5" cy="7.5" r=".5" fill="currentColor"/>',
  archive: '<rect width="20" height="5" x="2" y="3" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8"/><path d="M10 12h4"/>',
  "circle-alert": '<circle cx="12" cy="12" r="10"/><line x1="12" x2="12" y1="8" y2="12"/><line x1="12" x2="12.01" y1="16" y2="16"/>',
  "scan-search": '<path d="M3 7V5a2 2 0 0 1 2-2h2"/><path d="M17 3h2a2 2 0 0 1 2 2v2"/><path d="M21 17v2a2 2 0 0 1-2 2h-2"/><path d="M7 21H5a2 2 0 0 1-2-2v-2"/><circle cx="12" cy="12" r="3"/><path d="m16 16-1.9-1.9"/>',
  workflow: '<rect width="8" height="8" x="3" y="3" rx="2"/><path d="M7 11v4a2 2 0 0 0 2 2h4"/><rect width="8" height="8" x="13" y="13" rx="2"/>',
  "folder-plus": '<path d="M12 10v6"/><path d="M9 13h6"/><path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',
  x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
  sun: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2"/><path d="M12 20v2"/><path d="m4.93 4.93 1.41 1.41"/><path d="m17.66 17.66 1.41 1.41"/><path d="M2 12h2"/><path d="M20 12h2"/><path d="m6.34 17.66-1.41 1.41"/><path d="m19.07 4.93-1.41 1.41"/>',
  moon: '<path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401"/>',
  monitor: '<rect width="20" height="14" x="2" y="3" rx="2"/><line x1="8" x2="16" y1="21" y2="21"/><line x1="12" x2="12" y1="17" y2="21"/>',
  bot: '<path d="M12 8V4H8"/><rect width="16" height="12" x="4" y="8" rx="2"/><path d="M2 14h2"/><path d="M20 14h2"/><path d="M15 13v2"/><path d="M9 13v2"/>',
  copy: '<rect width="14" height="14" x="8" y="8" rx="2" ry="2"/><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"/>',
  check: '<path d="M20 6 9 17l-5-5"/>',
};

const SEVERITIES = ["critical", "high", "moderate", "low", "info"];
const SEV_CHIP = { critical: "danger", high: "danger", moderate: "warn", low: "", info: "quiet" };
const LEVEL_RANK = { danger: 0, warn: 1, unknown: 2, ok: 3 };
const LEVEL_TEXT = {
  danger: "Needs attention now",
  warn: "Worth a look",
  unknown: "Not audited yet",
  ok: "All clear",
};

const state = {
  projects: [],
  monitored: [],
  removing: new Set(),
  home: "",
  view: "all",
  filter: "",
  open: new Set(),
  busy: new Map(), // id -> "audit" | "refresh"
  // A disabled button drops focus; this puts it back when the work ends.
  refocus: new Map(), // id -> data-action
  bulk: null, // "audit" | "refresh"
  theme: "system",
  mcp: null, // { command, args } for `depstorm mcp`
};

// ---------- DOM helpers ----------

function icon(name, cls = "") {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `i ${cls}`.trim());
  svg.innerHTML = ICONS[name]; // constant markup above, never data
  return svg;
}

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null || v === false) continue;
    if (k === "class") el.className = v;
    // Through the CSSOM: the page's CSP refuses style attributes.
    else if (k === "style") el.style.cssText = v;
    else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? "" : String(v));
  }
  for (const c of children.flat()) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function chip(text, kind = "", iconName) {
  return h("span", { class: `chip ${kind}`.trim() }, iconName ? icon(iconName) : null, text);
}

const rtf = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });
function ago(iso) {
  if (!iso) return "never";
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  const steps = [
    [60, "second"],
    [3600, "minute", 60],
    [86400, "hour", 3600],
    [604800, "day", 86400],
    [2629800, "week", 604800],
    [31557600, "month", 2629800],
    [Infinity, "year", 31557600],
  ];
  for (const [limit, unit, div = 1] of steps) {
    if (Math.abs(s) < limit) return rtf.format(Math.round(s / div), unit);
  }
  return "";
}

function tildify(p) {
  return state.home && p.startsWith(state.home) ? `~${p.slice(state.home.length)}` : p;
}

function plural(n, one, many = `${one}s`) {
  return `${n} ${n === 1 ? one : many}`;
}

function announce(text) {
  const el = document.getElementById("announce");
  el.textContent = "";
  // A fresh node each time so repeated identical messages are still read.
  setTimeout(() => (el.textContent = text), 50);
}

// ---------- API ----------

async function api(path, method = "GET", body) {
  const headers = { "x-depstorm-token": TOKEN };
  if (body !== undefined) headers["content-type"] = "application/json";
  const res = await fetch(path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

async function load() {
  const data = await api("/api/state");
  state.projects = data.projects;
  state.monitored = data.monitored || [];
  state.home = data.home || "";
  state.mcp = data.mcp || null;
  showTheme(data.theme || "system");
  renderAll();
  document.getElementById("list").removeAttribute("aria-busy");
  document.getElementById("main").classList.remove("loading");
}

function replaceProject(next) {
  const i = state.projects.findIndex((p) => p.id === next.id);
  if (i >= 0) state.projects[i] = next;
}

async function act(id, kind) {
  if (state.busy.has(id)) return;
  const row = document.querySelector(`.project[data-id="${CSS.escape(id)}"]`);
  const action = row?.contains(document.activeElement) ? document.activeElement.dataset.action : null;
  if (action) state.refocus.set(id, action);
  state.busy.set(id, kind);
  updateRow(id);
  const p = state.projects.find((x) => x.id === id);
  try {
    const next = await api(`/api/projects/${id}/${kind}`, "POST");
    replaceProject(next);
    if (kind === "audit") {
      const a = next.audit;
      announce(
        a?.error
          ? `${p.name}: audit failed`
          : `${p.name}: ${plural(a?.totalCount ?? 0, "advisory", "advisories")}`,
      );
    } else if (!state.bulk) {
      announce(`${p.name}: git status refreshed`);
    }
  } catch (err) {
    announce(`${p.name}: ${err.message}`);
  } finally {
    state.busy.delete(id);
    updateRow(id);
    renderHero();
  }
}

async function bulk(kind) {
  if (state.bulk) return;
  state.bulk = kind;
  renderToolbarButtons();
  // Workspace members are audited through their root, so auditing them again
  // would only repeat the same lockfile.
  const ids = state.projects
    .filter((p) => kind !== "audit" || !p.workspaceRoot)
    .map((p) => p.id);
  const limit = kind === "audit" ? 3 : 4;
  let next = 0;
  const worker = async () => {
    while (next < ids.length) await act(ids[next++], kind);
  };
  await Promise.all(Array.from({ length: limit }, worker));
  state.bulk = null;
  renderToolbarButtons();
  renderAll();
  announce(kind === "audit" ? "Finished auditing every project" : "Git status refreshed for every project");
}

// ---------- Derived ----------

function sevCounts(projects) {
  const out = { critical: 0, high: 0, moderate: 0, low: 0, info: 0 };
  for (const p of projects) {
    const a = p.audit;
    if (!a || a.error || a.coveredBy) continue;
    for (const s of SEVERITIES) out[s] += a.bySeverity[s] || 0;
  }
  return out;
}

function hasLocalChanges(p) {
  const g = p.git;
  return !p.workspaceRoot && !!g && (g.changed > 0 || g.ahead > 0 || g.behind > 0 || g.detached || g.stashes > 0);
}

function matchesView(p) {
  switch (state.view) {
    case "attention":
      return p.level === "danger" || p.level === "warn";
    case "advisories":
      return (p.audit?.totalCount ?? 0) > 0 || !!p.audit?.error;
    case "git":
      return hasLocalChanges(p);
    default:
      return true;
  }
}

function matchesFilter(p) {
  const q = state.filter.trim().toLowerCase();
  if (!q) return true;
  return [p.name, p.git?.branch, p.git?.repo, p.path].some((v) => v && v.toLowerCase().includes(q));
}

function visible() {
  return state.projects
    .filter((p) => matchesView(p) && matchesFilter(p))
    .sort((a, b) => LEVEL_RANK[a.level] - LEVEL_RANK[b.level] || a.name.localeCompare(b.name));
}

// ---------- Render: hero ----------

function renderHero() {
  const ps = state.projects;
  const audited = ps.filter((p) => p.audit && !p.audit.coveredBy && !p.audit.error);
  const counts = sevCounts(ps);
  const total = SEVERITIES.reduce((n, s) => n + counts[s], 0);
  const lastAudit = ps.map((p) => p.auditedAt).filter(Boolean).sort().pop();

  document.getElementById("total").textContent = audited.length ? total.toLocaleString() : "–";
  const auditable = ps.filter((p) => !p.workspaceRoot).length;
  document.getElementById("hero-sub").textContent = audited.length
    ? `${audited.length} of ${plural(auditable, "project")} audited · last audit ${ago(lastAudit)}`
    : `${plural(ps.length, "project")} found. Nothing audited yet: “Audit all” checks each one against the registry.`;

  const bar = document.getElementById("sev-bar");
  bar.replaceChildren(
    ...SEVERITIES.filter((s) => counts[s] > 0).map((s) =>
      h("span", { style: `width:${(counts[s] / total) * 100}%;background:var(--sev-${s})`, title: `${counts[s]} ${s}` }),
    ),
  );
  bar.setAttribute(
    "aria-label",
    total ? SEVERITIES.filter((s) => counts[s]).map((s) => `${counts[s]} ${s}`).join(", ") : "No open advisories",
  );
  document.getElementById("legend").replaceChildren(
    ...SEVERITIES.slice(0, 4).map((s) =>
      h("span", {}, h("i", { class: "swatch", style: `background:var(--sev-${s})` }), `${s[0].toUpperCase()}${s.slice(1)} `, h("b", { class: "num" }, counts[s])),
    ),
  );

  const tiles = [
    ["attention", ps.filter((p) => p.level === "danger" || p.level === "warn").length, "need attention"],
    ["advisories", ps.filter((p) => (p.audit?.totalCount ?? 0) > 0).length, "with advisories"],
    ["git", ps.filter(hasLocalChanges).length, "with local changes"],
    ["all", ps.filter((p) => !p.audit && !p.workspaceRoot).length, "not audited"],
  ];
  document.getElementById("tiles").replaceChildren(
    ...tiles.map(([view, n, label]) =>
      h(
        "button",
        { class: "tile", type: "button", onclick: () => setView(view) },
        h("b", { class: "num" }, n),
        h("span", {}, ` ${label}`),
        h("span", { class: "sr-only" }, ". Show them."),
      ),
    ),
  );
}

// ---------- Render: rows ----------

function adviceChips(p) {
  const a = p.audit;
  const busy = state.busy.get(p.id) === "audit";
  if (busy) return [chip("Auditing…", "", null)];
  if (!a) return p.workspaceRoot ? [chip("Audited with its workspace", "quiet")] : [chip("Not audited", "quiet")];
  if (a.error) return [chip("Audit failed", "danger", "circle-alert")];
  if (a.coveredBy) return [chip("Audited with its workspace", "quiet")];
  if (a.totalCount === 0) return [chip("No advisories", "ok", "shield-check")];
  return SEVERITIES.filter((s) => a.bySeverity[s] > 0).map((s) =>
    chip(`${a.bySeverity[s]} ${s}`, SEV_CHIP[s], s === "critical" || s === "high" ? "shield-alert" : null),
  );
}

function gitChips(p) {
  const g = p.git;
  // A workspace member shares its root's repository; the root's row shows it.
  if (p.workspaceRoot) return [];
  if (!g) return [chip("No git", "quiet")];
  const out = [];
  if (g.error) out.push(chip("Git error", "danger", "circle-alert"));
  if (g.ahead) out.push(chip(`${g.ahead} to push`, "warn", "arrow-up"));
  if (g.behind) out.push(chip(`${g.behind} to pull`, "warn", "arrow-down"));
  if (g.changed) out.push(chip(`${g.changed} changed`, "warn"));
  if (g.branch && !g.upstream) out.push(chip("No upstream", "warn"));
  if (g.stashes) out.push(chip(plural(g.stashes, "stash", "stashes"), "", "archive"));
  const ci = p.ci;
  if (ci) {
    if (ci.conclusion === "success") out.push(chip("CI passing", "ok", "workflow"));
    else if (ci.conclusion === "failure") out.push(chip("CI failing", "danger", "workflow"));
    else if (ci.status && ci.status !== "completed") out.push(chip("CI running", "", "workflow"));
    else if (ci.conclusion) out.push(chip(`CI ${ci.conclusion}`, "", "workflow"));
  }
  return out;
}

function renderRow(p) {
  const busy = state.busy.get(p.id);
  const open = state.open.has(p.id);
  const g = p.git;
  const detailsId = `d-${p.id}`;

  const title = h(
    "div",
    { class: "title" },
    h("span", { class: "truncate" }, p.name),
    g?.detached ? chip("Detached HEAD", "warn", "git-branch") : g?.branch ? chip(g.branch, "accent", "git-branch") : null,
    p.version ? chip(`v${p.version}`) : null,
    p.addedFrom ? chip("Added", "quiet", "folder-plus") : null,
  );
  const sub = h(
    "div",
    { class: "subtitle truncate" },
    h("span", { class: "mono" }, tildify(p.path)),
    ` · ${p.packageManager}`,
    g?.lastCommit ? ` · last commit ${ago(g.lastCommit.date)}` : "",
  );

  const row = h(
    "div",
    { class: "row" },
    h("span", { class: `level ${p.level}`, role: "img", "aria-label": LEVEL_TEXT[p.level], title: LEVEL_TEXT[p.level] }),
    h("div", { class: "body" }, title, sub),
    h("div", { class: "facts" }, ...adviceChips(p), ...gitChips(p)),
    h(
      "div",
      { class: "actions" },
      h(
        "button",
        {
          class: "icon-btn",
          type: "button",
          "data-action": "refresh",
          "aria-label": `Refresh git status of ${p.name}`,
          title: "Refresh git (fetches origin)",
          disabled: !!busy || !g,
          onclick: () => act(p.id, "refresh"),
        },
        icon(busy === "refresh" ? "loader-circle" : "refresh-cw", busy === "refresh" ? "spin" : ""),
      ),
      h(
        "button",
        {
          class: "icon-btn",
          type: "button",
          "data-action": "audit",
          "aria-label": `Audit ${p.name}`,
          title: p.workspaceRoot ? "Audited through its workspace root" : "Audit dependencies",
          disabled: !!busy || !!p.workspaceRoot,
          onclick: () => act(p.id, "audit"),
        },
        icon(busy === "audit" ? "loader-circle" : "scan-search", busy === "audit" ? "spin" : ""),
      ),
      h(
        "button",
        {
          class: "icon-btn",
          type: "button",
          "data-action": "toggle",
          "aria-label": open ? `Hide details for ${p.name}` : `Show details for ${p.name}`,
          "aria-expanded": String(open),
          "aria-controls": detailsId,
          onclick: () => {
            state.open.has(p.id) ? state.open.delete(p.id) : state.open.add(p.id);
            updateRow(p.id);
          },
        },
        icon("chevron-right", "chev"),
      ),
    ),
  );

  return h(
    "section",
    { class: "project", "data-id": p.id, "aria-label": p.name, "aria-busy": busy ? "true" : null },
    row,
    h("div", { class: "details", id: detailsId, hidden: !open }, open ? renderDetails(p) : null),
  );
}

function fact(k, ...v) {
  return h("div", { class: "fact" }, h("span", { class: "k" }, k), h("span", { class: "v truncate" }, ...v));
}

function link(href, text) {
  return h("a", { href, target: "_blank", rel: "noopener noreferrer" }, text);
}

function renderDetails(p) {
  const g = p.git;
  const facts = [];
  if (g) {
    if (g.lastCommit)
      facts.push(fact("Commit", h("span", { class: "mono" }, g.lastCommit.sha), ` ${g.lastCommit.subject} · ${ago(g.lastCommit.date)}`));
    facts.push(fact("Upstream", g.upstream ? h("span", { class: "mono" }, g.upstream) : "none"));
    facts.push(fact("Last tag", g.lastTag ? h("span", { class: "mono" }, g.lastTag) : "none"));
    facts.push(fact("Fetched", ago(g.fetchedAt)));
    if (g.repo) facts.push(fact("GitHub", link(`https://github.com/${g.repo}`, g.repo)));
    if (g.error) facts.push(fact("Git", g.error));
  }
  if (p.ci) facts.push(fact("CI", link(p.ci.url, `${p.ci.workflow}: ${p.ci.conclusion || p.ci.status}`), ` · ${ago(p.ci.createdAt)}`));
  facts.push(fact("Audited", p.auditedAt ? ago(p.auditedAt) : "never"));
  if (p.workspaceRoot) facts.push(fact("Workspace", h("span", { class: "mono" }, tildify(p.workspaceRoot))));

  const out = [h("div", { class: "facts-grid" }, ...facts)];
  const a = p.audit;
  if (a?.error) out.push(h("p", { class: "note" }, `Audit failed: ${a.error}`));
  if (a && a.vulnerabilities?.length) {
    const own = a.vulnerabilities.filter((v) => !v.inheritedFrom);
    const inherited = a.vulnerabilities.filter((v) => v.inheritedFrom);
    const order = (v) => SEVERITIES.indexOf(v.severity);
    out.push(
      h(
        "div",
        { class: "vulns" },
        h("h3", {}, `Advisories (${a.totalCount})${a.breakingFixCount ? ` · ${a.breakingFixCount} need a new major` : ""}`),
        ...own.sort((x, y) => order(x) - order(y)).map((v) =>
          h(
            "div",
            { class: "vuln" },
            chip(v.severity, SEV_CHIP[v.severity]),
            h("span", { class: "name mono" }, v.name),
            h("span", { class: "what truncate" }, v.url ? link(v.url, v.title || v.url) : v.title, v.range ? h("span", { class: "muted mono" }, ` ${v.range}`) : null),
            h("span", { class: "fix" }, v.fixIsBreaking ? "Needs a new major" : v.fixAvailable ? "Patched release exists" : "No patch yet"),
          ),
        ),
        inherited.length
          ? h("p", { class: "note" }, `Also flagged through what they depend on: ${inherited.map((v) => v.name).join(", ")}`)
          : null,
      ),
    );
  }
  if (a?.ignored?.length) out.push(h("p", { class: "note" }, `${plural(a.ignored.length, "advisory", "advisories")} suppressed by ignore rules.`));
  return out;
}

function updateRow(id) {
  const old = document.querySelector(`.project[data-id="${CSS.escape(id)}"]`);
  const p = state.projects.find((x) => x.id === id);
  if (!old || !p) return;
  let focused = old.contains(document.activeElement) ? document.activeElement.dataset.action : null;
  if (!state.busy.has(id) && state.refocus.has(id)) {
    // Only if the user has not moved on to something else meanwhile.
    if (!focused && document.activeElement === document.body) focused = state.refocus.get(id);
    state.refocus.delete(id);
  }
  const next = renderRow(p);
  old.replaceWith(next);
  if (focused) next.querySelector(`[data-action="${focused}"]`)?.focus();
}

function renderList() {
  const list = document.getElementById("list");
  const items = visible();
  list.replaceChildren(
    ...(items.length
      ? items.map(renderRow)
      : [h("div", { class: "empty" }, state.projects.length ? "Nothing matches this view." : "No projects found under the configured roots.")]),
  );
  document.getElementById("list-title").textContent =
    items.length === state.projects.length ? `Projects · ${items.length}` : `Projects · ${items.length} of ${state.projects.length}`;
}

function renderToolbarButtons() {
  const audit = document.getElementById("audit-all");
  const refresh = document.getElementById("refresh-all");
  audit.disabled = refresh.disabled = !!state.bulk;
  audit.lastElementChild.textContent = state.bulk === "audit" ? "Auditing…" : "Audit all";
  refresh.lastElementChild.textContent = state.bulk === "refresh" ? "Refreshing…" : "Refresh git";
  document.getElementById("updated").textContent = state.bulk ? "" : `Updated ${new Date().toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
}

function renderMonitored() {
  const wrap = document.getElementById("monitored");
  wrap.hidden = state.monitored.length === 0;
  document.getElementById("monitored-list").replaceChildren(
    ...state.monitored.map((folder) =>
      h(
        "li",
        {},
        h(
          "span",
          { class: "chip removable" },
          h("span", { class: "mono" }, tildify(folder)),
          h(
            "button",
            {
              type: "button",
              "aria-label": `Stop monitoring ${tildify(folder)}`,
              title: "Stop monitoring (the folder is not touched)",
              disabled: state.removing.has(folder),
              onclick: () => removeFolder(folder),
            },
            icon("x"),
          ),
        ),
      ),
    ),
  );
}

function renderAll() {
  renderHero();
  renderMonitored();
  renderList();
}

// ---------- Monitored folders ----------

const form = () => document.getElementById("add-form");
const field = () => document.getElementById("add-path");

function setAddOpen(open) {
  form().hidden = !open;
  document.getElementById("add-open").setAttribute("aria-expanded", String(open));
  if (open) field().focus();
  else {
    setAddError("");
    field().value = "";
    document.getElementById("add-open").focus();
  }
}

function setAddError(message) {
  const err = document.getElementById("add-error");
  err.textContent = message;
  err.hidden = !message;
  field().setAttribute("aria-invalid", message ? "true" : "false");
}

async function addFolder(event) {
  event.preventDefault();
  const value = field().value.trim();
  if (!value) {
    setAddError("Enter a folder path.");
    field().focus();
    return;
  }
  const submit = document.getElementById("add-submit");
  submit.disabled = true;
  submit.textContent = "Adding…";
  setAddError("");
  try {
    const res = await api("/api/monitored", "POST", { path: value });
    state.monitored = res.monitored;
    state.projects.push(...res.added);
    const n = res.added.length;
    const note = res.alreadyListed ? `, ${res.alreadyListed} already listed` : "";
    announce(`Now monitoring ${tildify(res.folder)}: ${plural(n, "project")} added${note}`);
    setAddOpen(false);
    renderAll();
    // Show what was added: the new rows are "Not audited", so they sort in
    // the middle of the list.
    const first = res.added[0] && document.querySelector(`.project[data-id="${CSS.escape(res.added[0].id)}"]`);
    first?.scrollIntoView({ block: "center" });
  } catch (err) {
    setAddError(err.message);
    field().focus();
  } finally {
    submit.disabled = false;
    submit.textContent = "Add";
  }
}

async function removeFolder(folder) {
  state.removing.add(folder);
  renderMonitored();
  try {
    const res = await api("/api/monitored/remove", "POST", { path: folder });
    state.monitored = res.monitored;
    const gone = new Set(res.removed);
    state.projects = state.projects.filter((p) => !gone.has(p.id));
    announce(`Stopped monitoring ${tildify(folder)}: ${plural(gone.size, "project")} removed from the list`);
  } catch (err) {
    announce(`Could not stop monitoring ${tildify(folder)}: ${err.message}`);
  } finally {
    state.removing.delete(folder);
    renderAll();
    document.getElementById("add-open").focus();
  }
}

// ---------- Theme ----------

function showTheme(theme) {
  state.theme = theme;
  if (theme === "system") delete document.documentElement.dataset.theme;
  else document.documentElement.dataset.theme = theme;
  for (const b of document.querySelectorAll("#theme button")) {
    b.setAttribute("aria-pressed", String(b.dataset.themeChoice === theme));
  }
}

async function setTheme(theme) {
  const before = state.theme;
  if (theme === before) return;
  showTheme(theme);
  try {
    await api("/api/prefs", "POST", { theme });
  } catch (err) {
    showTheme(before);
    announce(`Could not save the theme: ${err.message}`);
  }
}

// ---------- Assistant ----------

// POSIX shell quoting, for the Claude Code command line.
function shellQuote(arg) {
  return /^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`;
}

function codeBlock(label, text, note) {
  const pre = h("pre", { class: "code mono", tabindex: "0" }, text);
  const btn = h("button", { class: "btn sm", type: "button" }, icon("copy"), h("span", {}, "Copy"));
  btn.addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(text);
      btn.replaceChildren(icon("check"), h("span", {}, "Copied"));
      announce(`${label} copied`);
      setTimeout(() => btn.replaceChildren(icon("copy"), h("span", {}, "Copy")), 2000);
    } catch {
      // No clipboard access: select the text so a keyboard copy works.
      getSelection().selectAllChildren(pre);
      pre.focus();
      announce("Selected. Press Command C or Control C to copy.");
    }
  });
  return h(
    "div",
    { class: "snippet" },
    h("div", { class: "snippet-head" }, h("h3", {}, label), btn),
    pre,
    note ? h("p", { class: "help" }, note) : null,
  );
}

function renderAssist() {
  const body = document.getElementById("assist-body");
  const m = state.mcp;
  if (!m) {
    body.replaceChildren(
      h("p", { class: "help" }, "Start ", h("span", { class: "mono" }, "depstorm mcp"), " from your MCP client, with the same --root options you give depstorm ui."),
    );
    return;
  }
  const line = [m.command, ...m.args].map(shellQuote).join(" ");
  const desktop = JSON.stringify({ mcpServers: { depstorm: { command: m.command, args: m.args } } }, null, 2);
  body.replaceChildren(
    codeBlock("Claude Code", `claude mcp add depstorm -- ${line}`, "Run it in a terminal. Add --scope user to have it in every project."),
    codeBlock("Claude Desktop", desktop, "Merge it into claude_desktop_config.json (Settings, Developer, Edit Config), then restart Claude Desktop."),
  );
}

function setAssistOpen(open) {
  const panel = document.getElementById("assist");
  panel.hidden = !open;
  document.getElementById("assist-open").setAttribute("aria-expanded", String(open));
  if (open) {
    renderAssist();
    // The panel sits at the top of the scrolling area; only that area moves.
    document.getElementById("main").scrollTo({ top: 0 });
    document.getElementById("assist-close").focus();
  } else {
    document.getElementById("assist-open").focus();
  }
}

function setView(view) {
  state.view = view;
  for (const b of document.querySelectorAll("#view button")) b.setAttribute("aria-pressed", String(b.dataset.view === view));
  renderList();
}

// ---------- Boot ----------

for (const el of document.querySelectorAll("[data-icon]")) el.replaceChildren(icon(el.dataset.icon));
for (const b of document.querySelectorAll("#view button")) b.addEventListener("click", () => setView(b.dataset.view));
document.getElementById("filter").addEventListener("input", (e) => {
  state.filter = e.target.value;
  renderList();
});
document.getElementById("audit-all").addEventListener("click", () => bulk("audit"));
document.getElementById("add-open").addEventListener("click", () => setAddOpen(form().hidden));
document.getElementById("add-cancel").addEventListener("click", () => setAddOpen(false));
document.getElementById("add-form").addEventListener("submit", addFolder);
document.getElementById("add-form").addEventListener("keydown", (e) => {
  if (e.key === "Escape") setAddOpen(false);
});
document.getElementById("refresh-all").addEventListener("click", () => bulk("refresh"));
for (const b of document.querySelectorAll("#theme button")) b.addEventListener("click", () => setTheme(b.dataset.themeChoice));
showTheme(document.documentElement.dataset.theme || "system");
document.getElementById("assist-open").addEventListener("click", () => setAssistOpen(document.getElementById("assist").hidden));
document.getElementById("assist-close").addEventListener("click", () => setAssistOpen(false));
document.getElementById("assist").addEventListener("keydown", (e) => {
  if (e.key === "Escape") setAssistOpen(false);
});

// Skeleton rows keep the layout still while the first status loads.
document.getElementById("list").replaceChildren(
  ...Array.from({ length: 6 }, () =>
    h("div", { class: "project skeleton" }, h("div", { class: "row" }, h("span", { class: "level unknown" }), h("div", { class: "body" }, h("div", { class: "bone", style: "width:30%" }), h("div", { class: "bone", style: "width:55%" })))),
  ),
);

load()
  .then(renderToolbarButtons)
  .catch((err) => {
    document.getElementById("list").replaceChildren(h("div", { class: "empty" }, `Could not load status: ${err.message}`));
    document.getElementById("list").removeAttribute("aria-busy");
    document.getElementById("main").classList.remove("loading");
  });
