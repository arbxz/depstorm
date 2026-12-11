import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import {
  loadConfig,
  mergeConfig,
  normaliseGitFlags,
  resolveReportBase,
  resolveRoots,
} from "../src/config.js";
import { DEFAULT_CONFIG, DEFAULT_TIMEOUTS, timeoutMs } from "../src/types.js";
import { cleanupTempDirs, silenceLogs, tempDir, testConfig, writeJson } from "./helpers/repo.js";

silenceLogs();
after(cleanupTempDirs);

describe("resolveReportBase", () => {
  const cwd = path.resolve("/work");

  it("keeps an extensionless path with a leading ./ intact", () => {
    // The old `/\.[^.]+$/` strip collapsed this to "", writing ./.json
    const base = resolveReportBase("./audit-reports/report", cwd);

    assert.equal(path.basename(base), "report");
    assert.equal(path.basename(path.dirname(base)), "audit-reports");
  });

  it("strips a known report extension", () => {
    assert.equal(
      resolveReportBase("out/report.json", cwd),
      resolveReportBase("out/report", cwd),
    );
    assert.equal(
      resolveReportBase("out/report.html", cwd),
      resolveReportBase("out/report", cwd),
    );
  });

  it("keeps an unknown suffix as part of the name", () => {
    assert.equal(path.basename(resolveReportBase("out/report.2026", cwd)), "report.2026");
  });

  it("never produces an empty base name", () => {
    for (const input of ["./report", "report", "./a/b/c", "x.json"]) {
      assert.notEqual(path.basename(resolveReportBase(input, cwd)), "");
    }
  });

  it("respects absolute paths", () => {
    const abs = path.resolve("/elsewhere/out/report");
    assert.equal(resolveReportBase(abs, cwd), abs);
  });
});

describe("mergeConfig validation", () => {
  it("accepts an empty object as the defaults", () => {
    assert.deepEqual(mergeConfig({}), normaliseGitFlags({ ...DEFAULT_CONFIG }));
  });

  it("rejects an unrecognised severity instead of silently disabling fixes", () => {
    assert.throws(
      () => mergeConfig({ severityThreshold: "HIGH" }),
      /severityThreshold/,
    );
  });

  it("rejects a non-boolean flag", () => {
    assert.throws(() => mergeConfig({ autoFix: "yes" }), /autoFix/);
  });

  it("rejects a negative or fractional scanDepth", () => {
    assert.throws(() => mergeConfig({ scanDepth: -1 }), /scanDepth/);
    assert.throws(() => mergeConfig({ scanDepth: 1.5 }), /scanDepth/);
  });

  it("rejects roots that are not an array of strings", () => {
    assert.throws(() => mergeConfig({ roots: "." }), /roots/);
    assert.throws(() => mergeConfig({ roots: [1, 2] }), /roots/);
  });

  it("rejects projectBranches with non-string values", () => {
    assert.throws(
      () => mergeConfig({ projectBranches: { web: 5 } }),
      /projectBranches/,
    );
  });

  it("rejects a non-object config", () => {
    assert.throws(() => mergeConfig([]), /expected a JSON object/);
    assert.throws(() => mergeConfig("nope"), /expected a JSON object/);
  });

  it("reports every problem at once", () => {
    assert.throws(
      () => mergeConfig({ severityThreshold: "nope", scanDepth: -3 }),
      (err: Error) =>
        /severityThreshold/.test(err.message) && /scanDepth/.test(err.message),
    );
  });

  it("keeps valid overrides", () => {
    const config = mergeConfig({
      severityThreshold: "critical",
      scanDepth: 7,
      roots: ["a", "b"],
      failOn: "moderate",
      sonarCheck: false,
    });

    assert.equal(config.severityThreshold, "critical");
    assert.equal(config.scanDepth, 7);
    assert.deepEqual(config.roots, ["a", "b"]);
    assert.equal(config.failOn, "moderate");
    assert.equal(config.sonarCheck, false);
  });
});

describe("normaliseGitFlags", () => {
  it("enables branching when merging is requested", () => {
    const config = normaliseGitFlags(
      testConfig({ gitMerge: true, gitBranch: false, gitCommit: false }),
    );

    assert.equal(config.gitBranch, true, "merging requires a fix branch");
    assert.equal(config.gitCommit, true);
  });

  it("enables commits when pushing is requested", () => {
    const config = normaliseGitFlags(
      testConfig({ gitPush: true, gitCommit: false }),
    );

    assert.equal(config.gitCommit, true);
  });

  it("leaves a fully disabled git config alone", () => {
    const config = normaliseGitFlags(
      testConfig({
        gitBranch: false,
        gitCommit: false,
        gitPush: false,
        gitMerge: false,
      }),
    );

    assert.deepEqual(
      [config.gitBranch, config.gitCommit, config.gitPush, config.gitMerge],
      [false, false, false, false],
      "nothing may re-enable git operations the user turned off",
    );
  });
});

describe("resolveRoots", () => {
  it("resolves relative roots against the cwd and keeps absolute ones", () => {
    const cwd = path.resolve("/work");
    const abs = path.resolve("/other");

    const resolved = resolveRoots(testConfig({ roots: ["sub", abs] }), cwd);

    assert.equal(resolved[0], path.join(cwd, "sub"));
    assert.equal(resolved[1], abs);
  });
});

describe("mergeConfig — ignore rules", () => {
  it("accepts a documented suppression", () => {
    const config = mergeConfig({
      ignore: [{ package: "lodash", reason: "dev-only", expires: "2099-01-01" }],
    });

    assert.equal(config.ignore?.length, 1);
    assert.equal(config.ignore?.[0]?.package, "lodash");
  });

  it("rejects an undocumented suppression rather than accepting it silently", () => {
    assert.throws(
      () => mergeConfig({ ignore: [{ package: "lodash" }] }),
      /reason/,
    );
  });

  it("rejects a rule with nothing to match on", () => {
    assert.throws(
      () => mergeConfig({ ignore: [{ reason: "just because" }] }),
      /package.*advisory/s,
    );
  });

  it("leaves ignore absent when the config does not mention it", () => {
    assert.equal(mergeConfig({}).ignore, undefined);
  });

  it("validates failOnQuality like any other severity", () => {
    assert.equal(mergeConfig({ failOnQuality: "high" }).failOnQuality, "high");
    assert.throws(() => mergeConfig({ failOnQuality: "HIGH" }), /must be one of/);
  });
});

describe("mergeConfig — timeouts and concurrency", () => {
  it("accepts per-step timeouts in seconds", () => {
    const config = mergeConfig({ timeouts: { install: 1800, build: 600 } });

    assert.deepEqual(config.timeouts, { install: 1800, build: 600 });
  });

  it("rejects an unknown step rather than ignoring it", () => {
    assert.throws(
      () => mergeConfig({ timeouts: { instal: 60 } }),
      /is not a step/,
    );
  });

  it("rejects a non-positive timeout", () => {
    assert.throws(() => mergeConfig({ timeouts: { build: 0 } }), /positive/);
    assert.throws(() => mergeConfig({ timeouts: { build: -1 } }), /positive/);
  });

  it("accepts a concurrency of one or more", () => {
    assert.equal(mergeConfig({ concurrency: 4 }).concurrency, 4);
  });

  it("rejects a concurrency below one", () => {
    assert.throws(() => mergeConfig({ concurrency: 0 }), /1 or more/);
    assert.throws(() => mergeConfig({ concurrency: 2.5 }), /1 or more/);
  });
});

describe("timeoutMs", () => {
  it("falls back to the default for a step with no override", () => {
    assert.equal(timeoutMs({}, "build"), DEFAULT_TIMEOUTS.build * 1000);
  });

  it("uses an override, converted to milliseconds", () => {
    assert.equal(timeoutMs({ timeouts: { build: 90 } }, "build"), 90_000);
  });

  it("leaves other steps on their defaults", () => {
    assert.equal(
      timeoutMs({ timeouts: { build: 90 } }, "audit"),
      DEFAULT_TIMEOUTS.audit * 1000,
    );
  });
});

describe("loadConfig — report path", () => {
  // arbxz/depstorm, 2026-12-10: "./audit-reports/report" resolved against
  // whatever folder depstorm ran from, so reports listing every project path
  // and its open advisories were written into the repositories it ran in.
  // Three of them were committed to depstorm's public history.
  it("resolves a relative reportPath against the config file's folder", async () => {
    const dir = tempDir();
    writeJson(dir, "depstorm.json", { reportPath: "./audit-reports/report" });

    const config = await loadConfig(path.join(dir, "depstorm.json"));

    assert.equal(config.reportPath, path.join(dir, "audit-reports", "report"));
  });

  it("keeps an absolute reportPath as it is", async () => {
    const dir = tempDir();
    const absolute = path.join(tempDir(), "reports", "run");
    writeJson(dir, "depstorm.json", { reportPath: absolute });

    assert.equal((await loadConfig(path.join(dir, "depstorm.json"))).reportPath, absolute);
  });
});
