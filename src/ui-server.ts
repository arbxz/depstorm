import { randomBytes } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultPrefsPath, isTheme, readPrefs, writePrefs } from "./prefs.js";
import type { DepstormConfig, ProjectInfo } from "./types.js";
import { Workspace, WorkspaceError, type Collectors } from "./workspace.js";

export { defaultCachePath, type Collectors } from "./workspace.js";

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

/** How an MCP client starts `depstorm mcp` with the same projects as this page */
export interface McpLaunch {
  command: string;
  args: string[];
}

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
  /** Shown in the Assistant panel; left out, the panel says how to find it */
  mcp?: McpLaunch;
  /** Fixed for tests; random otherwise */
  token?: string;
  /** Replaces the real collectors in tests */
  collect?: Partial<Collectors>;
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
  const prefsPath = opts.prefsPath === undefined ? defaultPrefsPath() : opts.prefsPath;
  const ws = await Workspace.open(opts);
  let prefs = await readPrefs(prefsPath);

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
      if (err instanceof WorkspaceError) return send(res, err.status, { error: err.message });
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
      const projects = await ws.list();
      return send(res, 200, {
        generatedAt: new Date().toISOString(),
        home: os.homedir(),
        monitored: ws.monitored,
        theme: prefs.theme,
        mcp: opts.mcp ?? null,
        projects,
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

    if (req.method === "POST" && url.pathname === "/api/monitored") {
      const body = await readJson(req);
      if (typeof body?.path !== "string") return send(res, 400, { error: "Send { \"path\": \"…\" }." });
      return send(res, 200, await ws.addFolder(body.path));
    }

    if (req.method === "POST" && url.pathname === "/api/monitored/remove") {
      const body = await readJson(req);
      if (typeof body?.path !== "string") return send(res, 400, { error: "Send { \"path\": \"…\" }." });
      return send(res, 200, await ws.removeFolder(body.path));
    }

    const m = /^\/api\/projects\/([A-Za-z0-9_-]+)\/(refresh|audit)$/.exec(url.pathname);
    if (req.method === "POST" && m) {
      if (!ws.has(m[1])) return send(res, 404, { error: "Unknown project" });
      return send(res, 200, m[2] === "refresh" ? await ws.refresh(m[1]) : await ws.audit(m[1]));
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

async function readJson(req: http.IncomingMessage): Promise<Record<string, unknown> | null> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) return null;
    chunks.push(chunk as Buffer);
  }
  try {
    const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf-8"));
    return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
