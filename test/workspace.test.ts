import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { projectId } from "../src/status.js";
import { readCache, Workspace, WorkspaceError } from "../src/workspace.js";
import { cleanupTempDirs, silenceLogs, tempDir, testConfig, writeJson } from "./helpers/repo.js";
import { fakes, projects } from "./helpers/status-fakes.js";

silenceLogs();
after(cleanupTempDirs);

const open = (dir: string, calls: string[] = []) =>
  Workspace.open({
    projects,
    config: testConfig({ scanDepth: 2 }),
    cachePath: path.join(dir, "ui.json"),
    monitoredPath: path.join(dir, "monitored.json"),
    collect: { ...fakes(calls), discover: undefined },
  });

const alpha = projectId("/p/alpha");
const beta = projectId("/p/beta");

// depstorm mcp, 2026-12-06: the dashboard and an assistant run as two
// processes over one cache and one monitored list.
describe("two depstorm processes sharing a workspace", () => {
  it("shows an audit one ran in the other's list", async () => {
    const dir = tempDir();
    const ui = await open(dir);
    const mcp = await open(dir);
    await mcp.audit(alpha);
    const seen = (await ui.list()).find((p) => p.id === alpha);
    assert.equal(seen?.audit?.totalCount, 2);
    assert.equal(seen?.level, "danger");
  });

  it("merges results into the cache instead of overwriting the other's", async () => {
    const dir = tempDir();
    const a = await open(dir);
    const b = await open(dir);
    await a.audit(alpha);
    await b.audit(beta);
    const cache = await readCache(path.join(dir, "ui.json"));
    assert.ok(cache["/p/alpha"]?.audit, "alpha kept");
    assert.ok(cache["/p/beta"]?.audit, "beta kept");
  });

  it("keeps the newer result when both audited the same project", async () => {
    const dir = tempDir();
    const a = await open(dir);
    const b = await open(dir);
    await a.audit(alpha);
    await new Promise((r) => setTimeout(r, 5));
    const newer = await b.audit(alpha);
    await a.refresh(beta);
    const cache = await readCache(path.join(dir, "ui.json"));
    assert.equal(cache["/p/alpha"]?.auditedAt, newer.auditedAt);
  });

  it("picks up folders the other added or removed", async () => {
    const dir = tempDir();
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "gamma" });
    const ui = await open(dir);
    const mcp = await open(dir);
    await ui.addFolder(folder);
    assert.ok((await mcp.list()).some((p) => p.name === "gamma"));
    assert.deepEqual(mcp.monitored, [folder]);
    await mcp.removeFolder(folder);
    assert.ok(!(await ui.list()).some((p) => p.name === "gamma"));
    assert.deepEqual(ui.monitored, []);
  });

  it("refuses a folder the other already added", async () => {
    const dir = tempDir();
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "gamma" });
    const a = await open(dir);
    const b = await open(dir);
    await a.addFolder(folder);
    await assert.rejects(b.addFolder(folder), (e: WorkspaceError) => e.status === 409);
  });
});

describe("Workspace.find", () => {
  it("finds a project by id, path or name", async () => {
    const ws = await open(tempDir());
    assert.equal(ws.find(alpha).name, "alpha");
    assert.equal(ws.find("/p/beta").name, "beta");
    assert.equal(ws.find(" alpha ").path, "/p/alpha");
  });

  it("says so when nothing matches or a name is shared", async () => {
    const ws = await Workspace.open({
      projects: [...projects, { name: "alpha", path: "/q/alpha", packageManager: "npm", hasGit: true }],
      config: testConfig(),
      cachePath: null,
      monitoredPath: null,
      collect: fakes([]),
    });
    assert.throws(() => ws.find("alpha"), (e: WorkspaceError) => e.status === 409 && /\/q\/alpha/.test(e.message));
    assert.throws(() => ws.find("zeta"), (e: WorkspaceError) => e.status === 404);
    assert.throws(() => ws.find(" "), (e: WorkspaceError) => e.status === 400);
  });
});

describe("saving", () => {
  // depstorm mcp, 2026-12-06: audit_all finishes audits in parallel, and each
  // save wrote the same temporary file before renaming it.
  it("survives two saves at once in one process", async () => {
    const dir = tempDir();
    const ws = await open(dir);
    await Promise.all([ws.audit(alpha), ws.audit(beta), ws.refresh(alpha)]);
    const cache = await readCache(path.join(dir, "ui.json"));
    assert.ok(cache["/p/alpha"]?.audit && cache["/p/beta"]?.audit);
  });
});
