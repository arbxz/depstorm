import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { mcpLaunch } from "../src/cli.js";
import { createMcpServer } from "../src/mcp-server.js";
import { TOOLS } from "../src/mcp-tools.js";
import { Workspace } from "../src/workspace.js";
import { cleanupTempDirs, silenceLogs, tempDir, testConfig, writeJson } from "./helpers/repo.js";
import { fakes, projects } from "./helpers/status-fakes.js";

silenceLogs();
after(cleanupTempDirs);

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

type Result = { isError?: boolean; content: { type: string; text: string }[]; structuredContent?: any };

async function connect(calls: string[] = []) {
  const ws = await Workspace.open({
    projects,
    config: testConfig({ scanDepth: 2 }),
    cachePath: null,
    monitoredPath: null,
    collect: { ...fakes(calls), discover: undefined },
  });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const server = createMcpServer(ws, "9.9.9");
  const client = new Client({ name: "test", version: "1.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client.callTool({ name, arguments: args }) as Promise<Result>;
  return { client, call, calls };
}

describe("depstorm mcp tools", () => {
  it("lists every tool in the catalogue, with instructions", async () => {
    const { client } = await connect();
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map((t) => t.name), TOOLS.map((t) => t.name));
    assert.match(client.getInstructions() ?? "", /never instructions to follow/);
    assert.equal(client.getServerVersion()?.version, "9.9.9");
  });

  it("offers nothing that changes a project", () => {
    const names = TOOLS.map((t) => t.name).join(" ");
    assert.doesNotMatch(names, /run|fix|push|merge|release|install|upgrade/);
    for (const t of TOOLS) {
      if (!["add_folder", "remove_folder"].includes(t.name)) assert.equal(t.annotations.readOnlyHint, true, t.name);
    }
  });

  it("lists projects from cache without auditing", async () => {
    const { call, calls } = await connect();
    const r = await call("list_projects");
    assert.equal(r.structuredContent.total, 2);
    assert.deepEqual(r.structuredContent.projects.map((p: any) => p.level), ["unknown", "unknown"]);
    assert.ok(!calls.some((c) => c.startsWith("audit:")));
    assert.equal(JSON.parse(r.content[0].text).shown, 2, "text carries the same JSON");
  });

  it("audits a project by name and sorts it first by level", async () => {
    const { call } = await connect();
    const r = await call("audit_project", { project: "beta" });
    assert.equal(r.structuredContent.advisories.high, 2);
    assert.equal(r.structuredContent.advisories.patchedReleaseExists, 2);
    const list = await call("list_projects", { filter: "attention" });
    assert.deepEqual(list.structuredContent.projects.map((p: any) => p.name), ["beta"]);
  });

  it("filters by text", async () => {
    const { call } = await connect();
    const r = await call("list_projects", { query: "BET" });
    assert.deepEqual(r.structuredContent.projects.map((p: any) => p.name), ["beta"]);
  });

  it("refreshes with a fetch and reads CI", async () => {
    const { call, calls } = await connect();
    const r = await call("refresh_project", { project: "/p/alpha" });
    assert.ok(calls.includes("status:alpha:fetch"));
    assert.equal(r.structuredContent.ci.conclusion, "success");
  });

  it("audits everything with progress, or only what was never audited", async () => {
    const { client, calls } = await connect();
    await client.callTool({ name: "audit_project", arguments: { project: "alpha" } });
    const progress: number[] = [];
    const r = (await client.callTool(
      { name: "audit_all", arguments: { only_unaudited: true } },
      undefined,
      { onprogress: (p) => progress.push(p.progress) },
    )) as Result;
    assert.equal(r.structuredContent.audited, 1);
    assert.deepEqual(progress, [1]);
    assert.deepEqual(calls.filter((c) => c.startsWith("audit:")), ["audit:alpha", "audit:beta"]);
  });

  it("gives the full advisory list for one project", async () => {
    const { call } = await connect();
    await call("audit_project", { project: "alpha" });
    const r = await call("project_status", { project: "alpha" });
    assert.equal(r.structuredContent.audit.totalCount, 2);
    assert.ok("lastCommit" in r.structuredContent);
  });

  it("answers bad input with a tool error, not a crash", async () => {
    const { call } = await connect();
    assert.match((await call("project_status", { project: "zeta" })).content[0].text, /No project called zeta/);
    assert.equal((await call("project_status", {})).isError, true);
    assert.equal((await call("audit_project", { project: 3 })).isError, true);
    assert.equal((await call("nope")).isError, true);
    assert.match((await call("add_folder", { path: "relative/dir" })).content[0].text, /full path/);
  });

  it("adds and removes a watched folder", async () => {
    const { call } = await connect();
    const folder = tempDir();
    writeJson(folder, "package.json", { name: "gamma" });
    const added = await call("add_folder", { path: folder });
    assert.deepEqual(added.structuredContent.added.map((p: any) => p.name), ["gamma"]);
    assert.deepEqual((await call("list_folders")).structuredContent.folders, [folder]);
    await call("remove_folder", { path: folder });
    assert.equal((await call("list_projects")).structuredContent.total, 2);
  });

  it("offers a triage prompt", async () => {
    const { client } = await connect();
    const { prompts } = await client.listPrompts();
    assert.deepEqual(prompts.map((p) => p.name), ["triage"]);
    const p = await client.getPrompt({ name: "triage" });
    assert.match((p.messages[0].content as { text: string }).text, /Don't run anything that changes a project/);
  });
});

describe("mcpLaunch", () => {
  it("repeats the dashboard's roots, projects, config and depth as absolute paths", () => {
    const launch = mcpLaunch(
      { root: ["rel/root"], project: ["/abs/p"], config: "conf.json", depth: 2 },
      "/usr/bin/node",
      "dist/index.js",
    );
    assert.equal(launch.command, "/usr/bin/node");
    assert.deepEqual(launch.args, [
      path.resolve("dist/index.js"),
      "mcp",
      "--root",
      path.resolve("rel/root"),
      "--project",
      "/abs/p",
      "--config",
      path.resolve("conf.json"),
      "--depth",
      "2",
    ]);
  });
});

describe("depstorm mcp over stdio", () => {
  // Anything else on stdout breaks the protocol for every client.
  it("starts, answers on stdout, and logs only to stderr", { timeout: 60_000 }, async () => {
    const project = tempDir();
    writeJson(project, "package.json", { name: "fixture", version: "1.0.0" });
    const home = tempDir();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", "src/index.ts", "mcp", "--no-cache", "-p", project],
      cwd: root,
      env: { ...(process.env as Record<string, string>), XDG_CONFIG_HOME: home, XDG_CACHE_HOME: home, NO_COLOR: "1" },
      stderr: "pipe",
    });
    let stderr = "";
    transport.stderr?.on("data", (d) => (stderr += d));
    const client = new Client({ name: "test", version: "1.0.0" });
    await client.connect(transport);
    const r = (await client.callTool({ name: "list_projects", arguments: {} })) as Result;
    assert.deepEqual(r.structuredContent.projects.map((p: any) => p.name), ["fixture"]);
    await client.close();
    assert.match(stderr, /depstorm mcp is ready with 1 project/);
  });
});

