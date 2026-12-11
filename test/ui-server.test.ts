import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { allowedHost, defaultCachePath, startUiServer, UI_DIR, type Collectors, type UiServer } from "../src/ui-server.js";
import { projectId, type ProjectStatus } from "../src/status.js";
import type { AuditResult, ProjectInfo } from "../src/types.js";
import {
  cleanupTempDirs,
  readFile,
  silenceLogs,
  tempDir,
  testConfig,
  writeJson,
} from "./helpers/repo.js";

silenceLogs();
after(cleanupTempDirs);

const TOKEN = "t0ken";

const projects: ProjectInfo[] = [
  { name: "alpha", path: "/p/alpha", packageManager: "pnpm", hasGit: true },
  { name: "beta", path: "/p/beta", packageManager: "npm", hasGit: true },
];

function fakeStatus(p: ProjectInfo): ProjectStatus {
  return {
    id: projectId(p.path),
    name: p.name,
    path: p.path,
    packageManager: p.packageManager,
    version: "1.0.0",
    gitRoot: p.path,
    workspaceRoot: null,
    git: {
      branch: "main",
      detached: false,
      upstream: "origin/main",
      ahead: 0,
      behind: 0,
      changed: 0,
      untracked: 0,
      stashes: 0,
      lastTag: null,
      lastCommit: null,
      repo: "arbxz/alpha",
      fetchedAt: null,
    },
  };
}

const highAudit: AuditResult = {
  vulnerabilities: [],
  totalCount: 2,
  fixableCount: 2,
  breakingFixCount: 0,
  bySeverity: { info: 0, low: 0, moderate: 0, high: 2, critical: 0 },
};

function fakes(calls: string[]): Partial<Collectors> {
  return {
    status: async (p, opts) => {
      calls.push(`status:${p.name}:${opts?.fetch ? "fetch" : "local"}`);
      return fakeStatus(p);
    },
    audit: async (p) => {
      calls.push(`audit:${p.name}`);
      return highAudit;
    },
    ci: async () => ({ workflow: "CI", status: "completed", conclusion: "success", url: "u", createdAt: "t" }),
  };
}

const servers: UiServer[] = [];
after(async () => {
  for (const s of servers) await s.close();
});

async function start(
  calls: string[] = [],
  cachePath: string | null = null,
  monitoredPath: string | null = null,
) {
  const s = await startUiServer({
    projects,
    config: testConfig({ scanDepth: 2 }),
    token: TOKEN,
    cachePath,
    monitoredPath,
    prefsPath: null,
    // Real discovery, on temp folders: it is the part worth testing here.
    collect: { ...fakes(calls), discover: undefined },
  });
  servers.push(s);
  return s;
}

function request(
  s: UiServer,
  urlPath: string,
  {
    method = "GET",
    token,
    host,
    body,
  }: { method?: string; token?: string; host?: string; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: s.port,
        path: urlPath,
        method,
        headers: {
          host: host ?? `127.0.0.1:${s.port}`,
          ...(token ? { "x-depstorm-token": token } : {}),
          ...(body !== undefined
            ? { "content-type": "application/json", "content-length": Buffer.byteLength(body) }
            : {}),
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

describe("defaultCachePath", () => {
  // Safety audit, 2026-12-10, from the Node docs (no Windows run yet): on Windows the cache went to %USERPROFILE%\\.cache, a Unix
  // convention, rather than the local app-data folder.
  it("uses LOCALAPPDATA on Windows and XDG_CACHE_HOME or ~/.cache elsewhere", () => {
    assert.equal(
      defaultCachePath("win32", { LOCALAPPDATA: "C:\\Users\\a\\AppData\\Local" }, "C:\\Users\\a"),
      path.join("C:\\Users\\a\\AppData\\Local", "depstorm", "ui.json"),
    );
    assert.equal(defaultCachePath("linux", { XDG_CACHE_HOME: "/x" }, "/home/a"), path.join("/x", "depstorm", "ui.json"));
    assert.equal(defaultCachePath("darwin", {}, "/Users/a"), path.join("/Users/a", ".cache", "depstorm", "ui.json"));
  });
});

describe("allowedHost", () => {
  it("accepts loopback names on the server's port only", () => {
    assert.ok(allowedHost("127.0.0.1:4710", 4710));
    assert.ok(allowedHost("localhost:4710", 4710));
    assert.ok(!allowedHost("localhost:4711", 4710));
    assert.ok(!allowedHost("evil.example:4710", 4710));
    assert.ok(!allowedHost(undefined, 4710));
  });
});

describe("depstorm ui server", () => {
  it("listens on loopback", async () => {
    const s = await start();
    assert.match(s.url, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  });

  it("serves the page with the token and a strict CSP", async () => {
    const s = await start();
    const res = await request(s, "/");
    assert.equal(res.status, 200);
    assert.ok(res.body.includes(`content="${TOKEN}"`));
    assert.ok(!res.body.includes("%%TOKEN%%"));
    assert.match(String(res.headers["content-security-policy"]), /default-src 'self'/);
    assert.equal((await request(s, "/app.js")).status, 200);
    assert.equal((await request(s, "/styles.css")).status, 200);
  });

  it("serves the favicon as unaltered PNG bytes", async () => {
    const s = await start();
    const res = await request(s, "/depstorm.png");
    assert.equal(res.status, 200);
    assert.equal(res.headers["content-type"], "image/png");
    const onDisk = await fs.stat(path.join(UI_DIR, "depstorm.png"));
    assert.equal(Number(res.headers["content-length"]), onDisk.size);
  });

  it("serves nothing outside its own files", async () => {
    const s = await start();
    assert.equal((await request(s, "/../package.json")).status, 404);
    assert.equal((await request(s, "/index.html")).status, 404);
  });

  it("refuses a foreign Host header (DNS rebinding)", async () => {
    const s = await start();
    const res = await request(s, "/api/state", { token: TOKEN, host: "evil.example" });
    assert.equal(res.status, 421);
  });

  it("refuses API calls without the token", async () => {
    const s = await start();
    assert.equal((await request(s, "/api/state")).status, 403);
    assert.equal((await request(s, "/api/state", { token: "wrong" })).status, 403);
  });

  it("returns every project's git state with a level, without auditing", async () => {
    const calls: string[] = [];
    const s = await start(calls);
    const res = await request(s, "/api/state", { token: TOKEN });
    const body = JSON.parse(res.body) as { projects: (ProjectStatus & { level: string })[] };
    assert.deepEqual(body.projects.map((p) => p.name).sort(), ["alpha", "beta"]);
    assert.ok(body.projects.every((p) => p.level === "unknown"));
    assert.ok(!calls.some((c) => c.startsWith("audit")));
    assert.ok(calls.every((c) => c.endsWith(":local")), "no fetch on start");
  });

  it("audits one project on request", async () => {
    const calls: string[] = [];
    const s = await start(calls);
    const id = projectId("/p/beta");
    const res = await request(s, `/api/projects/${id}/audit`, { method: "POST", token: TOKEN });
    const body = JSON.parse(res.body) as ProjectStatus & { level: string };
    assert.equal(res.status, 200);
    assert.equal(body.audit?.totalCount, 2);
    assert.equal(body.level, "danger");
    assert.ok(body.auditedAt);
    assert.deepEqual(calls.filter((c) => c.startsWith("audit")), ["audit:beta"]);
  });

  it("refreshes with a fetch and keeps the last audit", async () => {
    const calls: string[] = [];
    const s = await start(calls);
    const id = projectId("/p/alpha");
    await request(s, `/api/projects/${id}/audit`, { method: "POST", token: TOKEN });
    const res = await request(s, `/api/projects/${id}/refresh`, { method: "POST", token: TOKEN });
    const body = JSON.parse(res.body) as ProjectStatus;
    assert.ok(calls.includes("status:alpha:fetch"));
    assert.equal(body.audit?.totalCount, 2);
    assert.equal(body.ci?.conclusion, "success");
  });

  it("rejects ids that are not a discovered project", async () => {
    const s = await start();
    const outside = projectId("/etc");
    const res = await request(s, `/api/projects/${outside}/audit`, { method: "POST", token: TOKEN });
    assert.equal(res.status, 404);
  });

  it("only runs actions on POST", async () => {
    const calls: string[] = [];
    const s = await start(calls);
    const res = await request(s, `/api/projects/${projectId("/p/alpha")}/audit`, { token: TOKEN });
    assert.equal(res.status, 404);
    assert.ok(!calls.some((c) => c.startsWith("audit")));
  });

  it("keeps audit results for the next session", async () => {
    const cachePath = path.join(tempDir(), "ui.json");
    const first = await start([], cachePath);
    const id = projectId("/p/alpha");
    await request(first, `/api/projects/${id}/audit`, { method: "POST", token: TOKEN });
    assert.match(readFile(path.dirname(cachePath), "ui.json"), /"totalCount":2/);

    const second = await start([], cachePath);
    const body = JSON.parse((await request(second, "/api/state", { token: TOKEN })).body) as {
      projects: ProjectStatus[];
    };
    assert.equal(body.projects.find((p) => p.id === id)?.audit?.totalCount, 2);
  });
});

describe("monitored folders", () => {
  const post = (s: UiServer, p: unknown, route = "/api/monitored") =>
    request(s, route, { method: "POST", token: TOKEN, body: JSON.stringify({ path: p }) });

  it("adds every project under a folder and lists it", async () => {
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "mono", version: "1.0.0" });
    writeJson(folder, "pnpm-lock.yaml", {});
    writeJson(folder, "packages/lib/package.json", { name: "lib" });
    const file = path.join(tempDir(), "monitored.json");
    const s = await start([], null, file);

    const res = await post(s, folder);
    assert.equal(res.status, 200, res.body);
    const body = JSON.parse(res.body) as { added: (ProjectStatus & { addedFrom: string })[]; monitored: string[] };
    assert.deepEqual(body.monitored, [folder]);
    assert.ok(body.added.some((p) => p.name === "mono"));
    assert.ok(body.added.every((p) => p.addedFrom === folder));

    const state = JSON.parse((await request(s, "/api/state", { token: TOKEN })).body) as {
      monitored: string[];
      projects: ProjectStatus[];
    };
    assert.deepEqual(state.monitored, [folder]);
    assert.ok(state.projects.some((p) => p.path === folder));
    assert.match(readFile(path.dirname(file), "monitored.json"), new RegExp(JSON.stringify(folder).slice(1, -1)));
  });

  it("brings added folders back in the next session", async () => {
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "kept" });
    const file = path.join(tempDir(), "monitored.json");
    await post(await start([], null, file), folder);

    const next = await start([], null, file);
    const state = JSON.parse((await request(next, "/api/state", { token: TOKEN })).body) as {
      projects: ProjectStatus[];
    };
    assert.ok(state.projects.some((p) => p.name === "kept"));
  });

  it("removes only what the folder added, and never touches the folder", async () => {
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "temp-project" });
    const file = path.join(tempDir(), "monitored.json");
    const s = await start([], null, file);
    await post(s, folder);

    const res = await post(s, folder, "/api/monitored/remove");
    assert.equal(res.status, 200);
    const state = JSON.parse((await request(s, "/api/state", { token: TOKEN })).body) as {
      monitored: string[];
      projects: ProjectStatus[];
    };
    assert.deepEqual(state.monitored, []);
    assert.deepEqual(state.projects.map((p) => p.name).sort(), ["alpha", "beta"]);
    assert.equal(readFile(folder, "package.json").includes("temp-project"), true);
  });

  it("keeps a project the configured roots found when its added folder is removed", async () => {
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "both" });
    const s = await startUiServer({
      projects: [{ name: "both", path: folder, packageManager: "npm", hasGit: false }],
      config: testConfig(),
      token: TOKEN,
      cachePath: null,
      monitoredPath: null,
      prefsPath: null,
      collect: { status: fakes([]).status },
    });
    servers.push(s);
    const added = JSON.parse((await post(s, folder)).body) as { added: unknown[]; alreadyListed: number };
    assert.equal(added.added.length, 0);
    assert.equal(added.alreadyListed, 1);
    await post(s, folder, "/api/monitored/remove");
    const state = JSON.parse((await request(s, "/api/state", { token: TOKEN })).body) as { projects: ProjectStatus[] };
    assert.deepEqual(state.projects.map((p) => p.name), ["both"]);
  });

  it("explains a folder with no projects in it", async () => {
    const s = await start();
    const res = await post(s, tempDir());
    assert.equal(res.status, 400);
    assert.match(JSON.parse(res.body).error, /No package\.json/);
  });

  it("refuses a missing folder, a relative path and a non-string", async () => {
    const s = await start();
    assert.match(JSON.parse((await post(s, "/nonexistent/depstorm-test")).body).error, /No folder at/);
    assert.match(JSON.parse((await post(s, "projects/app")).body).error, /full path/);
    assert.equal((await post(s, 42)).status, 400);
  });

  it("refuses the same folder twice", async () => {
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "twice" });
    const s = await start();
    assert.equal((await post(s, folder)).status, 200);
    assert.equal((await post(s, folder)).status, 409);
  });

  it("needs the token", async () => {
    const s = await start();
    const res = await request(s, "/api/monitored", { method: "POST", body: JSON.stringify({ path: tempDir() }) });
    assert.equal(res.status, 403);
  });

  it("refuses an oversized body", async () => {
    const s = await start();
    const res = await request(s, "/api/monitored", {
      method: "POST",
      token: TOKEN,
      body: JSON.stringify({ path: "/" + "a".repeat(20_000) }),
    });
    assert.equal(res.status, 400);
  });
});

describe("theme", () => {
  async function startWithPrefs(prefsPath: string | null) {
    const s = await startUiServer({
      projects,
      config: testConfig(),
      token: TOKEN,
      cachePath: null,
      monitoredPath: null,
      prefsPath,
      collect: fakes([]),
    });
    servers.push(s);
    return s;
  }

  const setTheme = (s: UiServer, theme: unknown) =>
    request(s, "/api/prefs", { method: "POST", token: TOKEN, body: JSON.stringify({ theme }) });

  it("follows the system until a theme is chosen", async () => {
    const s = await startWithPrefs(null);
    assert.doesNotMatch((await request(s, "/")).body, /<html[^>]*data-theme/);
    const state = JSON.parse((await request(s, "/api/state", { token: TOKEN })).body) as { theme: string };
    assert.equal(state.theme, "system");
  });

  it("puts the chosen theme in the page and keeps it for the next session", async () => {
    const prefsPath = path.join(tempDir(), "prefs.json");
    const first = await startWithPrefs(prefsPath);
    assert.equal((await setTheme(first, "light")).status, 200);
    assert.match((await request(first, "/")).body, /<html lang="en" data-theme="light">/);

    const second = await startWithPrefs(prefsPath);
    assert.match((await request(second, "/")).body, /data-theme="light"/);
    await setTheme(second, "system");
    assert.doesNotMatch((await request(second, "/")).body, /<html[^>]*data-theme/);
  });

  it("refuses a theme it does not know, and needs the token", async () => {
    const s = await startWithPrefs(null);
    assert.equal((await setTheme(s, "sepia")).status, 400);
    assert.equal((await setTheme(s, "<x>")).status, 400);
    const noToken = await request(s, "/api/prefs", { method: "POST", body: '{"theme":"dark"}' });
    assert.equal(noToken.status, 403);
  });
});
