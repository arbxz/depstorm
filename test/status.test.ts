import { after, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  attentionLevel,
  collectGitStatus,
  collectProjectStatus,
  parseCiRuns,
  parseCommitLine,
  projectId,
  type ProjectStatus,
} from "../src/status.js";
import type { AuditResult } from "../src/types.js";
import {
  cleanupTempDirs,
  commitAll,
  createRepo,
  git,
  projectInfo,
  silenceLogs,
  tempDir,
  writeFile,
} from "./helpers/repo.js";

silenceLogs();
after(cleanupTempDirs);

function audit(overrides: Partial<AuditResult> = {}): AuditResult {
  return {
    vulnerabilities: [],
    totalCount: 0,
    fixableCount: 0,
    breakingFixCount: 0,
    bySeverity: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
    ...overrides,
  };
}

function status(overrides: Partial<ProjectStatus> = {}): ProjectStatus {
  return {
    id: "x",
    name: "x",
    path: "/x",
    packageManager: "pnpm",
    version: "1.0.0",
    gitRoot: "/x",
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
      repo: null,
      fetchedAt: null,
    },
    ...overrides,
  };
}

describe("parseCommitLine", () => {
  it("splits sha, subject and date", () => {
    assert.deepEqual(parseCommitLine("abc1234\0Release 1.0.0\x002026-12-04T09:57:50+04:00\n"), {
      sha: "abc1234",
      subject: "Release 1.0.0",
      date: "2026-12-04T09:57:50+04:00",
    });
  });

  it("returns null for an empty repository", () => {
    assert.equal(parseCommitLine(""), null);
  });
});

describe("parseCiRuns", () => {
  it("takes the latest run", () => {
    const run = parseCiRuns(
      JSON.stringify([
        { workflowName: "CI", status: "completed", conclusion: "success", url: "u", createdAt: "t" },
      ]),
    );
    assert.deepEqual(run, { workflow: "CI", status: "completed", conclusion: "success", url: "u", createdAt: "t" });
  });

  it("treats an in-progress run's empty conclusion as null", () => {
    const run = parseCiRuns(JSON.stringify([{ workflowName: "CI", status: "in_progress", conclusion: "" }]));
    assert.equal(run?.conclusion, null);
  });

  it("skips GitHub's managed Dependabot and CodeQL runs", () => {
    const run = parseCiRuns(
      JSON.stringify([
        { workflowName: "Dependabot Updates", event: "dynamic", status: "completed", conclusion: "success" },
        { workflowName: "CodeQL", event: "dynamic", status: "completed", conclusion: "success" },
        { workflowName: "CI", event: "push", status: "completed", conclusion: "failure" },
      ]),
    );
    assert.equal(run?.workflow, "CI");
    assert.equal(run?.conclusion, "failure");
  });

  it("returns null when only managed runs exist", () => {
    assert.equal(parseCiRuns(JSON.stringify([{ workflowName: "Dependabot Updates", event: "dynamic" }])), null);
  });

  it("returns null when the branch has no runs", () => {
    assert.equal(parseCiRuns("[]"), null);
  });
});

describe("projectId", () => {
  it("is URL-safe and stable for the same path", () => {
    const id = projectId("/Users/a/projects/arbxz");
    assert.match(id, /^[A-Za-z0-9_-]+$/);
    assert.equal(id, projectId("/Users/a/projects/arbxz/"));
  });
});

describe("attentionLevel", () => {
  it("is unknown before an audit, even with a clean tree", () => {
    assert.equal(attentionLevel(status()), "unknown");
  });

  it("is ok only after a clean audit", () => {
    assert.equal(attentionLevel(status({ audit: audit() })), "ok");
  });

  it("is danger for high or critical advisories", () => {
    const a = audit({ totalCount: 1, bySeverity: { info: 0, low: 0, moderate: 0, high: 1, critical: 0 } });
    assert.equal(attentionLevel(status({ audit: a })), "danger");
  });

  it("is danger when the audit failed, so a failure never reads as clean", () => {
    assert.equal(attentionLevel(status({ audit: audit({ error: "offline" }) })), "danger");
  });

  it("is danger when CI failed", () => {
    const ci = { workflow: "CI", status: "completed", conclusion: "failure", url: "", createdAt: "" };
    assert.equal(attentionLevel(status({ audit: audit(), ci })), "danger");
  });

  it("is warn for moderate advisories", () => {
    const a = audit({ totalCount: 1, bySeverity: { info: 0, low: 0, moderate: 1, high: 0, critical: 0 } });
    assert.equal(attentionLevel(status({ audit: a })), "warn");
  });

  it("is warn for unpushed commits, local changes or a missing upstream", () => {
    const base = status({ audit: audit() });
    for (const git of [
      { ahead: 2 },
      { behind: 1 },
      { changed: 3 },
      { upstream: null },
      { detached: true, branch: null },
    ]) {
      assert.equal(attentionLevel({ ...base, git: { ...base.git!, ...git } }), "warn", JSON.stringify(git));
    }
  });

  it("does not warn about untracked files alone", () => {
    const base = status({ audit: audit() });
    assert.equal(attentionLevel({ ...base, git: { ...base.git!, untracked: 4 } }), "ok");
  });

  // bazart, 2026-12-04: one uncommitted file showed as a warning on all five
  // workspace members as well as the root.
  it("ignores a workspace member's git state, which its root reports", () => {
    const base = status({ audit: audit(), workspaceRoot: "/x/root" });
    assert.equal(attentionLevel({ ...base, git: { ...base.git!, changed: 1 } }), "ok");
  });
});

describe("collectGitStatus", () => {
  it("reports branch, changes, stashes, tag and last commit without touching the tree", async () => {
    const dir = createRepo();
    git(dir, "tag", "v1.0.0");
    writeFile(dir, "src.js", "stashed\n");
    git(dir, "stash", "push", "-q");
    writeFile(dir, "src.js", "edited\n");
    writeFile(dir, "new.txt", "untracked\n");

    const s = await collectGitStatus(dir);
    assert.equal(s.branch, "main");
    assert.equal(s.detached, false);
    assert.equal(s.upstream, null);
    assert.equal(s.changed, 1);
    assert.equal(s.untracked, 1);
    assert.equal(s.stashes, 1);
    assert.equal(s.lastTag, "v1.0.0");
    assert.equal(s.lastCommit?.subject, "initial");
    assert.equal(s.repo, null);
    assert.equal(s.error, undefined);
    // Read-only: the edit and the untracked file are still there
    assert.match(git(dir, "status", "--porcelain"), /M src\.js/);
  });

  it("counts commits ahead of and behind the upstream", async () => {
    const remote = createRepo();
    const clone = tempDir();
    git(clone, "clone", "-q", remote, ".");
    git(clone, "config", "user.email", "test@depstorm.invalid");
    git(clone, "config", "user.name", "depstorm tests");
    git(clone, "config", "commit.gpgsign", "false");
    writeFile(clone, "a.txt", "local\n");
    commitAll(clone, "local");
    writeFile(remote, "b.txt", "remote\n");
    commitAll(remote, "remote");

    const before = await collectGitStatus(clone);
    assert.equal(before.ahead, 1);
    assert.equal(before.behind, 0, "nothing fetched yet");

    const after = await collectGitStatus(clone, { fetch: true });
    assert.equal(after.behind, 1);
    assert.equal(after.upstream, "origin/main");
    assert.ok(after.fetchedAt, "FETCH_HEAD time is read after a fetch");
  });

  it("names a detached HEAD instead of a branch", async () => {
    const dir = createRepo();
    git(dir, "checkout", "-q", "--detach");
    const s = await collectGitStatus(dir);
    assert.equal(s.detached, true);
    assert.equal(s.branch, null);
  });

  it("reads the GitHub repository from origin", async () => {
    const dir = createRepo();
    git(dir, "remote", "add", "origin", "git@github.com:arbxz/depstorm.git");
    assert.equal((await collectGitStatus(dir)).repo, "arbxz/depstorm");
  });
});

describe("collectProjectStatus", () => {
  it("reads the version and leaves the audit for later", async () => {
    const dir = createRepo();
    const s = await collectProjectStatus(projectInfo(dir));
    assert.equal(s.version, "1.0.0");
    assert.equal(s.gitRoot, dir);
    assert.equal(s.audit, undefined);
    assert.equal(s.id, projectId(dir));
  });

  it("has no git status for a project outside a repository", async () => {
    const dir = tempDir();
    writeFile(dir, "package.json", "{}");
    const s = await collectProjectStatus(projectInfo(dir, { hasGit: false }));
    assert.equal(s.git, null);
    assert.equal(s.version, null);
  });
});
