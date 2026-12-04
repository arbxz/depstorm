import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import path from "node:path";
import { allowedHost, startUiServer, type Collectors, type UiServer } from "../src/ui-server.js";
import { projectId, type ProjectStatus } from "../src/status.js";
import type { AuditResult, ProjectInfo } from "../src/types.js";
import { cleanupTempDirs, readFile, silenceLogs, tempDir, testConfig } from "./helpers/repo.js";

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

async function start(calls: string[] = [], cachePath: string | null = null) {
  const s = await startUiServer({
    projects,
    config: testConfig(),
    token: TOKEN,
    cachePath,
    collect: fakes(calls),
  });
  servers.push(s);
  return s;
}

function request(
  s: UiServer,
  urlPath: string,
  { method = "GET", token, host }: { method?: string; token?: string; host?: string } = {},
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
        },
      },
      (res) => {
        let body = "";
        res.on("data", (c) => (body += c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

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

  it("serves nothing outside its own three files", async () => {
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
