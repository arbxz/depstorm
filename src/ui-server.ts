import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { discoverProjects } from "./discover.js";
import {
  defaultMonitoredPath,
  expandFolder,
  readMonitored,
  writeMonitored,
} from "./monitored.js";
import { mapWithLimit, Semaphore } from "./semaphore.js";
import {
  attentionLevel,
  auditProject,
  collectCi,
  collectProjectStatus,
  projectId,
  type ProjectStatus,
} from "./status.js";
import { defaultPrefsPath, isTheme, readPrefs, writePrefs } from "./prefs.js";
import type { DepstormConfig, ProjectInfo } from "./types.js";

/**
 * The local server behind `depstorm ui`. It listens on loopback only and
 * every API call must carry the token printed into the page, so another
 * site open in the same browser cannot read the status or trigger audits.
 * Nothing it serves changes a project: the heaviest action is an audit.
 * Besides its cache it writes the folders the user chose to monitor and the
 * page's theme.
 */

/** The page's own files, shipped beside dist/ and src/ */
export const UI_DIR = fileURLToPath(new URL("../ui/", import.meta.url));

const STATIC: Record<string, string> = {
  "/": "index.html",
  "/app.js": "app.js",
  "/styles.css": "styles.css",
  "/depstorm.png": "depstorm.png",
};

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
};

/** Where the dashboard keeps audit results between runs, per platform. */
export function defaultCachePath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  home: string = os.homedir(),
): string {
  const base =
    env.XDG_CACHE_HOME ||
    (platform === "win32" && env.LOCALAPPDATA ? env.LOCALAPPDATA : path.join(home, ".cache"));
  return path.join(base, "depstorm", "ui.json");
}

type Cached = Pick<ProjectStatus, "audit" | "auditedAt" | "ci">;

export interface UiServerOptions {
  projects: ProjectInfo[];
  config: DepstormConfig;
  port?: number;
  /** Where audit and CI results are kept between runs; null keeps them in memory */
  cachePath?: string | null;
  /** Folders added from the page; null keeps them in memory */
  monitoredPath?: string | null;
  /** The page's theme; null keeps it in memory */
  prefsPath?: string | null;
  /** Fixed for tests; random otherwise */
  token?: string;
  /** Replaces the real collectors in tests */
  collect?: Partial<Collectors>;
}

export interface Collectors {
  status: typeof collectProjectStatus;
  audit: typeof auditProject;
  ci: typeof collectCi;
  discover: (folder: string, config: DepstormConfig) => Promise<ProjectInfo[]>;
}

/** Largest JSON body the API accepts; a folder path is all it ever needs. */
const MAX_BODY = 16 * 1024;

export interface UiServer {
  url: string;
  port: number;
  token: string;
  close: () => Promise<void>;
}

/** Host headers the server answers to; anything else may be DNS rebinding. */
export function allowedHost(host: string | undefined, port: number): boolean {
  if (!host) return false;
  return [`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`].includes(
    host.toLowerCase(),
  );
}

export async function startUiServer(opts: UiServerOptions): Promise<UiServer> {
  const token = opts.token ?? randomBytes(24).toString("hex");
  const cachePath =
    opts.cachePath === undefined ? defaultCachePath() : opts.cachePath;
  const collect: Collectors = {
    status: collectProjectStatus,
    audit: auditProject,
    ci: collectCi,
    discover: (folder, config) => discoverProjects([folder], config),
  };
  for (const [key, fn] of Object.entries(opts.collect ?? {})) {
    if (fn) (collect as unknown as Record<string, unknown>)[key] = fn;
  }
  const monitoredPath =
    opts.monitoredPath === undefined ? defaultMonitoredPath() : opts.monitoredPath;
  const byId = new Map(opts.projects.map((p) => [projectId(p.path), p]));
  // Where each project came from: the configured roots (null) or a folder the
  // user added. A project both found and added counts as configured, so
  // removing the folder never hides it.
  const source = new Map<string, string | null>(
    opts.projects.map((p) => [projectId(p.path), null]),
  );
  let monitored = await readMonitored(monitoredPath);
  const prefsPath = opts.prefsPath === undefined ? defaultPrefsPath() : opts.prefsPath;
  let prefs = await readPrefs(prefsPath);
  for (const folder of monitored) {
    const found = await collect.discover(folder, opts.config).catch(() => []);
    for (const p of found) {
      const id = projectId(p.path);
      if (byId.has(id)) continue;
      byId.set(id, p);
      source.set(id, folder);
    }
  }
  const decorate = (s: ProjectStatus) => ({
    ...s,
    level: attentionLevel(s),
    addedFrom: source.get(s.id) ?? null,
  });
  const audits = new Semaphore(3);

  const cache: Record<string, Cached> = await readCache(cachePath);
  const state = new Map<string, ProjectStatus>();

  const saveCache = async () => {
    if (!cachePath) return;
    const out: Record<string, Cached> = {};
    for (const s of state.values()) {
      if (s.audit || s.ci !== undefined) {
        out[s.path] = { audit: s.audit, auditedAt: s.auditedAt, ci: s.ci };
      }
    }
    await fs.mkdir(path.dirname(cachePath), { recursive: true });
    await fs.writeFile(cachePath, JSON.stringify(out), { mode: 0o600 });
  };

  const withCache = (s: ProjectStatus): ProjectStatus => {
    const prev = state.get(s.id) ?? cache[s.path];
    return { ...s, audit: prev?.audit, auditedAt: prev?.auditedAt, ci: prev?.ci };
  };

  // First paint: git state for every project, plus whatever the last session
  // audited. Network work waits until the page asks for it.
  const initial = await mapWithLimit([...byId.values()], 8, (p) =>
    collect.status(p).then(withCache),
  );
  for (const s of initial) state.set(s.id, s);

  const template = (await fs.readFile(path.join(UI_DIR, "index.html"), "utf-8"))
    .replace("%%TOKEN%%", token);
  // The theme goes into the markup, so the first paint is already right.
  const page = () =>
    prefs.theme === "system"
      ? template
      : template.replace('<html lang="en">', `<html lang="en" data-theme="${prefs.theme}">`);

  let port = opts.port ?? 0;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err: unknown) => {
      send(res, 500, { error: err instanceof Error ? err.message : String(err) });
    });
  });

  async function handle(req: http.IncomingMessage, res: http.ServerResponse) {
    if (!allowedHost(req.headers.host, port)) {
      return send(res, 421, { error: "Unexpected Host header" });
    }
    const url = new URL(req.url ?? "/", "http://localhost");

    if (!url.pathname.startsWith("/api/")) {
      const file = STATIC[url.pathname];
      if (!file || req.method !== "GET") return send(res, 404, { error: "Not found" });
      const body =
        file === "index.html"
          ? page()
          : file.endsWith(".png")
            ? await fs.readFile(path.join(UI_DIR, file))
            : await fs.readFile(path.join(UI_DIR, file), "utf-8");
      res.writeHead(200, {
        "content-type": TYPES[path.extname(file)],
        "content-length": Buffer.byteLength(body),
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
        "referrer-policy": "no-referrer",
        "content-security-policy":
          "default-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
      });
      return res.end(body);
    }

    if (req.headers["x-depstorm-token"] !== token) {
      return send(res, 403, { error: "Missing or wrong token" });
    }

    if (req.method === "GET" && url.pathname === "/api/state") {
      return send(res, 200, {
        generatedAt: new Date().toISOString(),
        home: os.homedir(),
        monitored,
        theme: prefs.theme,
        projects: [...state.values()].map(decorate),
      });
    }

    if (req.method === "POST" && url.pathname === "/api/prefs") {
      const body = await readJson(req);
      if (!isTheme(body?.theme)) {
        return send(res, 400, { error: 'Send { "theme": "system" | "light" | "dark" }.' });
      }
      prefs = { ...prefs, theme: body.theme };
      await writePrefs(prefsPath, prefs);
      return send(res, 200, prefs);
    }

    const removing = url.pathname === "/api/monitored/remove";
    if (req.method === "POST" && (url.pathname === "/api/monitored" || removing)) {
      const body = await readJson(req);
      if (typeof body?.path !== "string") return send(res, 400, { error: "Send { \"path\": \"…\" }." });
      let folder: string;
      try {
        folder = expandFolder(body.path);
      } catch (err) {
        return send(res, 400, { error: (err as Error).message });
      }

      if (removing) {
        if (!monitored.includes(folder)) {
          return send(res, 404, { error: "That folder is not on the monitored list." });
        }
        monitored = monitored.filter((f) => f !== folder);
        await writeMonitored(monitoredPath, monitored);
        const removed: string[] = [];
        for (const [id, from] of source) {
          if (from !== folder) continue;
          source.delete(id);
          byId.delete(id);
          state.delete(id);
          removed.push(id);
        }
        return send(res, 200, { monitored, removed });
      }

      const stat = await fs.stat(folder).catch(() => null);
      if (!stat?.isDirectory()) return send(res, 400, { error: `No folder at ${folder}.` });
      if (monitored.includes(folder)) {
        return send(res, 409, { error: "That folder is already monitored." });
      }
      const found = await collect.discover(folder, opts.config);
      if (found.length === 0) {
        return send(res, 400, {
          error: `No package.json in ${folder} or the ${opts.config.scanDepth} levels below it.`,
        });
      }
      const fresh = found.filter((p) => !byId.has(projectId(p.path)));
      for (const p of fresh) {
        byId.set(projectId(p.path), p);
        source.set(projectId(p.path), folder);
      }
      const added = await mapWithLimit(fresh, 8, (p) => collect.status(p).then(withCache));
      for (const st of added) state.set(st.id, st);
      monitored = [...monitored, folder];
      await writeMonitored(monitoredPath, monitored);
      return send(res, 200, {
        folder,
        monitored,
        added: added.map(decorate),
        alreadyListed: found.length - fresh.length,
      });
    }

    const m = /^\/api\/projects\/([A-Za-z0-9_-]+)\/(refresh|audit)$/.exec(
      url.pathname,
    );
    if (req.method === "POST" && m) {
      const project = byId.get(m[1]);
      if (!project) return send(res, 404, { error: "Unknown project" });
      const current = state.get(m[1]);

      if (m[2] === "refresh") {
        const fresh = await collect.status(project, { fetch: true });
        const g = fresh.git;
        const ci =
          g?.repo && g.branch ? await collect.ci(g.repo, g.branch) : null;
        const next: ProjectStatus = {
          ...fresh,
          audit: current?.audit,
          auditedAt: current?.auditedAt,
          // undefined means gh could not answer: keep the last known run
          ci: ci === undefined ? current?.ci : ci,
        };
        // Removed from the monitored list while this ran: keep it removed.
        if (byId.has(m[1])) state.set(m[1], next);
        await saveCache();
        return send(res, 200, decorate(next));
      }

      const audit = await audits.run(() => collect.audit(project, opts.config));
      const next: ProjectStatus = {
        ...(current ?? (await collect.status(project))),
        audit,
        auditedAt: new Date().toISOString(),
      };
      if (byId.has(m[1])) state.set(m[1], next);
      await saveCache();
      return send(res, 200, decorate(next));
    }

    return send(res, 404, { error: "Not found" });
  }

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (address && typeof address === "object") port = address.port;

  return {
    url: `http://127.0.0.1:${port}/`,
    port,
    token,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

function send(res: http.ServerResponse, code: number, body: unknown): void {
  if (res.headersSent) return void res.end();
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  res.end(JSON.stringify(body));
}

async function readJson(
  req: http.IncomingMessage,
): Promise<{ path?: unknown; theme?: unknown } | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    return value && typeof value === "object" ? (value as { path?: unknown; theme?: unknown }) : null;
  } catch {
    return null;
  }
}

async function readCache(cachePath: string | null): Promise<Record<string, Cached>> {
  if (!cachePath) return {};
  try {
    const raw: unknown = JSON.parse(await fs.readFile(cachePath, "utf-8"));
    return raw && typeof raw === "object" ? (raw as Record<string, Cached>) : {};
  } catch {
    return {};
  }
}
