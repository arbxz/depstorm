import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  formatJson,
  keepYamlComments,
  locateOverrides,
  parseJson,
  PNPM_WORKSPACE,
} from "../src/override-store.js";
import { cleanupTempDirs, projectInfo, readFile, tempDir, writeFile } from "./helpers/repo.js";

after(cleanupTempDirs);

// Safety audit, 2026-12-10, replayed on a synthetic pnpm 10.10 project: `pnpm audit --fix` on a project whose
// pnpm-workspace.yaml had comments and blank lines. pnpm wrote the override
// and dropped everything else that was not data.
const WORKSPACE_BEFORE = `# workspace layout — keep this comment
packages:
  - packages/*

# hand-written settings
onlyBuiltDependencies:
  - esbuild
`;
const WORKSPACE_AFTER_PNPM = `packages:
  - packages/*
onlyBuiltDependencies:
  - esbuild
overrides:
  minimist@>=1.0.0 <1.2.6: '>=1.2.6'
`;

describe("formatJson", () => {
  it("keeps CRLF line endings, the BOM and the final newline", () => {
    const raw = '﻿{\r\n  "name": "x",\r\n  "version": "1.0.0"\r\n}\r\n';
    const out = formatJson(raw, { name: "x", version: "1.0.1" });
    assert.equal(out, '﻿{\r\n  "name": "x",\r\n  "version": "1.0.1"\r\n}\r\n');
  });

  it("keeps tabs and the absence of a final newline", () => {
    const raw = '{\n\t"name": "x"\n}';
    assert.equal(formatJson(raw, { name: "y" }), '{\n\t"name": "y"\n}');
  });
});

describe("parseJson", () => {
  it("reads a manifest that starts with a byte-order mark", () => {
    assert.deepEqual(parseJson('﻿{"name":"x"}'), { name: "x" });
  });
});

describe("keepYamlComments", () => {
  it("puts back the comments and blank lines pnpm drops, with pnpm's new data", () => {
    const out = keepYamlComments(WORKSPACE_BEFORE, WORKSPACE_AFTER_PNPM);
    assert.ok(out.startsWith(WORKSPACE_BEFORE.trimEnd()), out);
    assert.match(out, /# workspace layout — keep this comment/);
    assert.match(out, /# hand-written settings/);
    assert.match(out, /overrides:\n {2}minimist@>=1\.0\.0 <1\.2\.6: ">=1\.2\.6"/);
  });

  it("removes what the tool removed, keeping the comments on the rest", () => {
    const before = "# top\nkeep: 1 # note\ndrop: 2\n";
    assert.equal(keepYamlComments(before, "keep: 1\n"), "# top\nkeep: 1 # note\n");
  });

  it("keeps the tool's output when the old file cannot be edited safely", () => {
    assert.equal(keepYamlComments("- a list\n", WORKSPACE_AFTER_PNPM), WORKSPACE_AFTER_PNPM);
    assert.equal(keepYamlComments("a: [\n", WORKSPACE_AFTER_PNPM), WORKSPACE_AFTER_PNPM);
  });
});

describe("locateOverrides", () => {
  it("reads pnpm's overrides from pnpm-workspace.yaml when package.json has none", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{\n  "name": "x"\n}\n');
    writeFile(dir, PNPM_WORKSPACE, `${WORKSPACE_BEFORE}\noverrides:\n  # pinned on purpose\n  semver: ^7.5.2\n`);
    const loc = await locateOverrides(projectInfo(dir, { packageManager: "pnpm" }));
    assert.equal(loc?.file, path.join(dir, PNPM_WORKSPACE));
    assert.deepEqual(loc?.overrides, { semver: "^7.5.2" });

    await loc?.write({ semver: "^7.5.2", minimist: ">=1.2.6 <2.0.0" });
    const written = readFile(dir, PNPM_WORKSPACE);
    assert.match(written, /# workspace layout — keep this comment/);
    assert.match(written, /# pinned on purpose\n {2}semver: \^7\.5\.2\n {2}minimist: ">=1\.2\.6 <2\.0\.0"/);
  });

  it("keeps using package.json when it already declares pnpm.overrides, as pnpm does", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{\n  "pnpm": {\n    "overrides": {\n      "semver": "^7.5.2"\n    }\n  }\n}\n');
    writeFile(dir, PNPM_WORKSPACE, WORKSPACE_BEFORE);
    const loc = await locateOverrides(projectInfo(dir, { packageManager: "pnpm" }));
    assert.equal(loc?.file, path.join(dir, "package.json"));
    assert.deepEqual(loc?.overrides, { semver: "^7.5.2" });
  });

  it("writes package.json back with its CRLF endings, and restores it byte for byte", async () => {
    const dir = tempDir();
    const raw = '{\r\n  "name": "x",\r\n  "overrides": {\r\n    "a": ">=1"\r\n  }\r\n}\r\n';
    writeFile(dir, "package.json", raw);
    const loc = await locateOverrides(projectInfo(dir, { packageManager: "npm" }));
    await loc?.write({ a: ">=1 <2" });
    assert.equal(readFile(dir, "package.json"), raw.replace('">=1"', '">=1 <2"'));
    await loc?.restore();
    assert.equal(readFile(dir, "package.json"), raw);
  });

  it("creates a block only when asked, where the package manager reads it", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{\n  "name": "x"\n}\n');
    const project = projectInfo(dir, { packageManager: "npm" });
    assert.equal(await locateOverrides(project), null);
    const loc = await locateOverrides(project, { create: true });
    assert.equal(loc?.overrides, undefined);
    await loc?.write({ a: "1.0.0" });
    assert.deepEqual(JSON.parse(readFile(dir, "package.json")), { name: "x", overrides: { a: "1.0.0" } });
  });
});
