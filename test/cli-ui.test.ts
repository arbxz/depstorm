import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { cleanupTempDirs, tempDir, writeJson } from "./helpers/repo.js";

after(cleanupTempDirs);

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer().listen(0, "127.0.0.1", () => {
      const { port } = srv.address() as net.AddressInfo;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

describe("depstorm ui --exit-with-stdin", () => {
  // depstorm desktop, 2026-12-04: killing the app (not quitting it) left the
  // dashboard server running with nothing to stop it.
  it("stops the server when its parent closes stdin", { timeout: 60_000 }, async () => {
    const project = tempDir();
    writeJson(project, "package.json", { name: "fixture", version: "1.0.0" });
    const port = await freePort();

    const child = spawn(
      process.execPath,
      ["--import", "tsx", "src/index.ts", "ui", "--no-open", "--no-cache", "--exit-with-stdin", "--port", String(port), "-p", project],
      { cwd: root, stdio: ["pipe", "pipe", "pipe"], env: { ...process.env, NO_COLOR: "1" } },
    );
    let output = "";
    child.stdout.on("data", (d) => (output += d));
    child.stderr.on("data", (d) => (output += d));
    const exited = new Promise<number | null>((resolve) => child.on("exit", resolve));

    await new Promise<void>((resolve, reject) => {
      const timer = setInterval(() => {
        if (output.includes("is running at")) {
          clearInterval(timer);
          resolve();
        }
      }, 50);
      child.on("exit", () => reject(new Error(`exited early:\n${output}`)));
    });

    child.stdin.end();
    assert.equal(await exited, 0);
  });
});
