import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  backupProjectFiles,
  canAttemptFix,
  changedTouchedFiles,
  cleanupBackups,
  keepWorkspaceComments,
  patchCommand,
  listTouchedFiles,
  restoreProjectFiles,
} from "../src/fix.js";
import {
  emptySeverityMap,
  type AuditResult,
  type Severity,
  type Vulnerability,
} from "../src/types.js";
import {
  cleanupTempDirs,
  fileExists,
  projectInfo,
  readFile,
  silenceLogs,
  tempDir,
  testConfig,
  writeFile,
} from "./helpers/repo.js";

silenceLogs();
after(cleanupTempDirs);

function auditWith(
  severities: Severity[],
  options: { fixable?: number; breaking?: number; error?: string } = {},
): AuditResult {
  const fixable = options.fixable ?? severities.length;
  const breaking = options.breaking ?? 0;

  const vulnerabilities: Vulnerability[] = severities.map((severity, i) => ({
    name: `pkg-${i}`,
    severity,
    title: "t",
    url: "",
    range: "*",
    // The breaking ones sit at the end, past the plainly fixable ones
    fixAvailable: i < fixable || i >= severities.length - breaking,
    fixIsBreaking: i >= severities.length - breaking,
  }));

  const bySeverity = emptySeverityMap();
  for (const v of vulnerabilities) bySeverity[v.severity]++;

  return {
    vulnerabilities,
    totalCount: vulnerabilities.length,
    fixableCount: vulnerabilities.filter(
      (v) => v.fixAvailable && !v.fixIsBreaking,
    ).length,
    breakingFixCount: vulnerabilities.filter((v) => v.fixIsBreaking).length,
    bySeverity,
    error: options.error,
  };
}

describe("canAttemptFix", () => {
  const project = projectInfo("/tmp/x");

  it("proceeds when a fixable vulnerability meets the threshold", () => {
    const result = canAttemptFix(
      project,
      auditWith(["high"]),
      testConfig({ severityThreshold: "high" }),
    );

    assert.equal(result.ok, true);
  });

  it("refuses when the audit failed", () => {
    const result = canAttemptFix(
      project,
      auditWith(["critical"], { error: "npm exploded" }),
      testConfig({ severityThreshold: "low" }),
    );

    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /Audit failed/);
  });

  it("refuses when autoFix is off", () => {
    const result = canAttemptFix(
      project,
      auditWith(["critical"]),
      testConfig({ autoFix: false }),
    );

    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /disabled/);
  });

  it("refuses for yarn, which has no non-interactive fix", () => {
    const result = canAttemptFix(
      projectInfo("/tmp/x", { packageManager: "yarn" }),
      auditWith(["critical"]),
      testConfig({ severityThreshold: "low" }),
    );

    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /yarn/);
  });

  it("refuses when nothing reaches the severity threshold", () => {
    const result = canAttemptFix(
      project,
      auditWith(["low", "moderate"]),
      testConfig({ severityThreshold: "high" }),
    );

    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /severity/);
  });

  it("proceeds when at least one vulnerability clears the threshold", () => {
    const result = canAttemptFix(
      project,
      auditWith(["low", "critical"]),
      testConfig({ severityThreshold: "high" }),
    );

    assert.equal(result.ok, true);
  });

  it("does not count a breaking-only remedy as fixable", () => {
    const audit = auditWith(["critical"], { fixable: 0, breaking: 1 });

    assert.equal(audit.fixableCount, 0);
    assert.equal(audit.breakingFixCount, 1);

    const result = canAttemptFix(
      project,
      audit,
      testConfig({ severityThreshold: "high" }),
    );

    assert.equal(
      result.ok,
      false,
      "`audit fix` will not apply a semver-major bump, so attempting it only produces 'nothing was resolved'",
    );
    assert.match(result.reason ?? "", /semver-major/);
  });

  it("still proceeds when some fixes are breaking and others are not", () => {
    const audit = auditWith(["critical", "high"], { fixable: 1, breaking: 1 });

    assert.equal(audit.fixableCount, 1);
    assert.equal(audit.breakingFixCount, 1);
    assert.equal(
      canAttemptFix(project, audit, testConfig({ severityThreshold: "high" }))
        .ok,
      true,
    );
  });

  it("refuses when nothing is auto-fixable", () => {
    const result = canAttemptFix(
      project,
      auditWith(["critical"], { fixable: 0 }),
      testConfig({ severityThreshold: "high" }),
    );

    assert.equal(result.ok, false);
    assert.match(result.reason ?? "", /auto-fixable/);
  });
});

describe("listTouchedFiles", () => {
  it("returns only the fix-relevant files that exist", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}\n");
    writeFile(dir, "pnpm-lock.yaml", "\n");
    writeFile(dir, "README.md", "# nope\n");
    writeFile(dir, "src/index.ts", "export {};\n");

    const touched = await listTouchedFiles(dir);

    assert.deepEqual(touched.sort(), ["package.json", "pnpm-lock.yaml"]);
  });

  // Safety audit, 2026-12-10, replayed on a synthetic pnpm 10.10 project: `pnpm audit --fix` writes its overrides to
  // pnpm-workspace.yaml, so the file has to be backed up, reverted and
  // committed with the lockfile it was resolved against.
  it("includes pnpm-workspace.yaml, where pnpm 10 writes the fix's overrides", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}\n");
    writeFile(dir, "pnpm-workspace.yaml", "packages: []\n");
    assert.deepEqual((await listTouchedFiles(dir)).sort(), ["package.json", "pnpm-workspace.yaml"]);
  });

  it("returns an empty list for a directory with none of them", async () => {
    assert.deepEqual(await listTouchedFiles(tempDir()), []);
  });
});

describe("patchCommand", () => {
  // Safety audit, 2026-12-10, replayed on a synthetic patch-package project: depstorm reinstalls with --ignore-scripts, which also skips
  // the project's own postinstall. A project patching a dependency with
  // patch-package was left with an unpatched node_modules after every fix,
  // and the build check ran against the unpatched code.
  it("re-runs patch-package when the project's own scripts use it", () => {
    const scripts = { postinstall: "patch-package && husky" };
    assert.deepEqual(patchCommand("npm", scripts), ["exec", "--", "patch-package"]);
    assert.deepEqual(patchCommand("pnpm", { prepare: "patch-package" }), ["exec", "patch-package"]);
  });

  it("does nothing for projects without it", () => {
    assert.equal(patchCommand("npm", { postinstall: "husky" }), null);
    assert.equal(patchCommand("npm", { build: "patch-package" }), null);
    assert.equal(patchCommand("npm", undefined), null);
  });
});

describe("keepWorkspaceComments", () => {
  // Safety audit, 2026-12-10, replayed on a synthetic pnpm 10.10 project: `pnpm audit --fix` rewrote pnpm-workspace.yaml
  // without its comments and blank lines.
  it("restores what pnpm stripped and keeps the override it added", async () => {
    const dir = tempDir();
    const before = "# layout\npackages:\n  - packages/*\n\n# hand-written\nonlyBuiltDependencies:\n  - esbuild\n";
    writeFile(dir, "pnpm-workspace.yaml", "packages:\n  - packages/*\nonlyBuiltDependencies:\n  - esbuild\noverrides:\n  minimist@>=1.0.0 <1.2.6: '>=1.2.6'\n");

    await keepWorkspaceComments(dir, before);

    const kept = readFile(dir, "pnpm-workspace.yaml");
    assert.ok(kept.startsWith(before), kept);
    assert.match(kept, /overrides:\n {2}minimist@>=1\.0\.0 <1\.2\.6: ">=1\.2\.6"\n$/);
  });

  it("leaves a file the fix created alone", async () => {
    const dir = tempDir();
    writeFile(dir, "pnpm-workspace.yaml", "overrides:\n  a: '>=1'\n");
    await keepWorkspaceComments(dir, null);
    assert.equal(readFile(dir, "pnpm-workspace.yaml"), "overrides:\n  a: '>=1'\n");
  });
});

describe("backupProjectFiles / cleanupBackups", () => {
  it("backs up the manifest and lockfile", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{"name":"a"}\n');
    writeFile(dir, "package-lock.json", '{"v":1}\n');

    const backups = await backupProjectFiles(dir);

    assert.equal(backups.length, 2);
    assert.equal(fileExists(dir, "package.json.depstorm-backup"), true);
    assert.equal(
      readFile(dir, "package-lock.json.depstorm-backup"),
      '{"v":1}\n',
    );
  });

  it("removes every backup it created", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}\n");
    writeFile(dir, "package-lock.json", "{}\n");

    const backups = await backupProjectFiles(dir);
    await cleanupBackups(backups);

    assert.equal(fileExists(dir, "package.json.depstorm-backup"), false);
    assert.equal(fileExists(dir, "package-lock.json.depstorm-backup"), false);
    assert.equal(fileExists(dir, "package.json"), true);
  });

  it("tolerates a backup that is already gone", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}\n");

    const backups = await backupProjectFiles(dir);
    await cleanupBackups(backups);
    await cleanupBackups(backups); // must not throw
  });
});

describe("restoreProjectFiles", () => {
  // Code review, 2026-12-10, replayed on a synthetic pnpm 10.10 project:
  // `pnpm audit --fix` created pnpm-workspace.yaml, then the fix was held for
  // the release cooldown. package.json and the lockfile came back from their
  // backups, but the new file stayed, and its overrides broke the next
  // frozen install with ERR_PNPM_LOCKFILE_CONFIG_MISMATCH.
  it("removes a touched file the fix created", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{"name":"a","version":"1.0.0"}\n');
    const backups = await backupProjectFiles(dir);
    writeFile(dir, "pnpm-workspace.yaml", "overrides:\n  a: '>=1.2.6'\n");

    const result = await restoreProjectFiles(
      projectInfo(dir, { packageManager: "pnpm" }),
      backups,
      testConfig(),
    );

    assert.equal(result.ok, true);
    assert.equal(fileExists(dir, "pnpm-workspace.yaml"), false);
    assert.equal(readFile(dir, "package.json"), '{"name":"a","version":"1.0.0"}\n');
  });

  it("deletes nothing when it was given no backups", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}\n");
    writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");

    await restoreProjectFiles(projectInfo(dir, { packageManager: "pnpm" }), [], testConfig());

    assert.equal(fileExists(dir, "package.json"), true);
    assert.equal(fileExists(dir, "pnpm-lock.yaml"), true);
  });

  it("keeps a touched file that was there before", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{"name":"a","version":"1.0.0"}\n');
    writeFile(dir, "pnpm-workspace.yaml", "# mine\npackages: []\n");
    const backups = await backupProjectFiles(dir);

    await restoreProjectFiles(projectInfo(dir, { packageManager: "pnpm" }), backups, testConfig());

    assert.equal(readFile(dir, "pnpm-workspace.yaml"), "# mine\npackages: []\n");
  });
});

describe("changedTouchedFiles", () => {
  // Code review, 2026-12-10: every lockfile on disk was staged, so a stray
  // untracked package-lock.json in a pnpm repository, left by one `npm i`,
  // rode into the fix commit and, with --merge, onto main.
  it("lists only the files the fix changed or created", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", '{"name":"a"}\n');
    writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n");
    writeFile(dir, "package-lock.json", '{"stray":true}\n');
    const backups = await backupProjectFiles(dir);

    writeFile(dir, "pnpm-lock.yaml", "lockfileVersion: '9.0'\n# fixed\n");
    writeFile(dir, "pnpm-workspace.yaml", "overrides:\n  a: '>=1'\n");

    assert.deepEqual(await changedTouchedFiles(dir, backups), [
      "pnpm-lock.yaml",
      "pnpm-workspace.yaml",
    ]);
    await cleanupBackups(backups);
  });
});
