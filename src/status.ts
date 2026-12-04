import fs from "node:fs/promises";
import path from "node:path";
import { execa } from "execa";
import { simpleGit } from "simple-git";
import { runAudit } from "./audit.js";
import { redactGitError } from "./git.js";
import { parseGitHubRepo } from "./research.js";
import type {
  AuditResult,
  DepstormConfig,
  ProjectInfo,
  Severity,
} from "./types.js";

/**
 * Read-only status of each project for `depstorm ui`: where its repository
 * stands and what its last audit found. Nothing here edits a working tree,
 * switches a branch or installs anything; the only write is `git fetch`, which
 * updates remote-tracking refs so "ahead/behind" is current.
 */

export interface CommitInfo {
  sha: string;
  subject: string;
  date: string;
}

export interface GitStatus {
  branch: string | null;
  detached: boolean;
  upstream: string | null;
  ahead: number;
  behind: number;
  /** Tracked files with changes, staged or not */
  changed: number;
  untracked: number;
  stashes: number;
  lastTag: string | null;
  lastCommit: CommitInfo | null;
  /** "owner/repo" when origin is on GitHub */
  repo: string | null;
  /** When the remote-tracking refs were last updated by a fetch */
  fetchedAt: string | null;
  error?: string;
}

export interface CiRun {
  workflow: string;
  status: string;
  conclusion: string | null;
  url: string;
  createdAt: string;
}

export interface ProjectStatus {
  id: string;
  name: string;
  path: string;
  packageManager: ProjectInfo["packageManager"];
  version: string | null;
  gitRoot: string | null;
  /** Set for a workspace member: its root audits the shared lockfile */
  workspaceRoot: string | null;
  git: GitStatus | null;
  /** Latest workflow run on the current branch; null when gh has none */
  ci?: CiRun | null;
  audit?: AuditResult;
  auditedAt?: string;
}

export type Level = "danger" | "warn" | "ok" | "unknown";

/** A stable id for a project, so the page never sends a path to the server. */
export function projectId(projectPath: string): string {
  return Buffer.from(path.resolve(projectPath)).toString("base64url");
}

/** `git log -1 --format=%h%x00%s%x00%cI` output, or null when the repo is empty. */
export function parseCommitLine(line: string): CommitInfo | null {
  const [sha, subject, date] = line.trim().split("\0");
  if (!sha || subject === undefined || !date) return null;
  return { sha, subject, date };
}

async function readVersion(projectPath: string): Promise<string | null> {
  try {
    const pkg = JSON.parse(
      await fs.readFile(path.join(projectPath, "package.json"), "utf-8"),
    ) as { version?: unknown };
    return typeof pkg.version === "string" ? pkg.version : null;
  } catch {
    return null;
  }
}

async function fetchHeadTime(gitRoot: string): Promise<string | null> {
  try {
    const gitDir = (
      await simpleGit(gitRoot).revparse(["--absolute-git-dir"])
    ).trim();
    const stat = await fs.stat(path.join(gitDir, "FETCH_HEAD"));
    return stat.mtime.toISOString();
  } catch {
    return null;
  }
}

export interface GitStatusOptions {
  /** Run `git fetch` first so ahead/behind reflects the remote now */
  fetch?: boolean;
  fetchTimeoutMs?: number;
}

export async function collectGitStatus(
  gitRoot: string,
  options: GitStatusOptions = {},
): Promise<GitStatus> {
  const git = simpleGit(gitRoot);
  const result: GitStatus = {
    branch: null,
    detached: false,
    upstream: null,
    ahead: 0,
    behind: 0,
    changed: 0,
    untracked: 0,
    stashes: 0,
    lastTag: null,
    lastCommit: null,
    repo: null,
    fetchedAt: null,
  };

  if (options.fetch) {
    // --no-tags and no --prune: refresh what the remote has without deleting
    // or adding anything the owner did not ask for.
    try {
      await execa("git", ["fetch", "--quiet", "--no-tags", "origin"], {
        cwd: gitRoot,
        timeout: options.fetchTimeoutMs ?? 30_000,
        env: { GIT_TERMINAL_PROMPT: "0" },
      });
    } catch (err) {
      result.error = `fetch failed: ${redactGitError(err).split("\n")[0]}`;
    }
  }

  try {
    const status = await git.status();
    result.branch = status.detached ? null : status.current;
    result.detached = status.detached;
    result.upstream = status.tracking;
    result.ahead = status.ahead;
    result.behind = status.behind;
    result.untracked = status.not_added.length;
    result.changed = status.files.filter((f) => f.index !== "?").length;
  } catch (err) {
    result.error = redactGitError(err).split("\n")[0];
    return result;
  }

  const [tag, log, stash, remote, fetchedAt] = await Promise.all([
    git.raw(["describe", "--tags", "--abbrev=0"]).catch(() => ""),
    git.raw(["log", "-1", "--format=%h%x00%s%x00%cI"]).catch(() => ""),
    git.raw(["stash", "list"]).catch(() => ""),
    git.raw(["remote", "get-url", "origin"]).catch(() => ""),
    fetchHeadTime(gitRoot),
  ]);
  result.lastTag = tag.trim() || null;
  result.lastCommit = parseCommitLine(log);
  result.stashes = stash.split("\n").filter((l) => l.trim()).length;
  const gh = parseGitHubRepo(remote);
  result.repo = gh ? `${gh.owner}/${gh.repo}` : null;
  result.fetchedAt = fetchedAt;
  return result;
}

/** The latest CI run on a branch, via the GitHub CLI if it is installed. */
export async function collectCi(
  repo: string,
  branch: string,
  timeoutMs = 20_000,
): Promise<CiRun | null | undefined> {
  try {
    const { stdout } = await execa(
      "gh",
      [
        "run",
        "list",
        "-R",
        repo,
        "-b",
        branch,
        "-L",
        "10",
        "--json",
        "workflowName,status,conclusion,url,createdAt,event",
      ],
      { timeout: timeoutMs, env: { GH_PROMPT_DISABLED: "1" } },
    );
    return parseCiRuns(stdout);
  } catch {
    // gh missing, not signed in, or offline: unknown, not "no runs"
    return undefined;
  }
}

/**
 * The newest run of the repository's own workflows. GitHub's managed ones
 * (Dependabot Updates, CodeQL default setup) run with the "dynamic" event and
 * say nothing about whether the branch builds.
 *
 * arbxz, 2026-12-04: the latest run on main was "Dependabot Updates", which
 * hid the CI result the dashboard is there to show.
 */
export function parseCiRuns(stdout: string): CiRun | null {
  const runs = JSON.parse(stdout) as {
    workflowName?: string;
    status?: string;
    conclusion?: string;
    url?: string;
    createdAt?: string;
    event?: string;
  }[];
  const run = runs.find((r) => r.event !== "dynamic");
  if (!run) return null;
  return {
    workflow: run.workflowName ?? "",
    status: run.status ?? "",
    conclusion: run.conclusion || null,
    url: run.url ?? "",
    createdAt: run.createdAt ?? "",
  };
}

/** The repository-level part of a project's status, without auditing it. */
export async function collectProjectStatus(
  project: ProjectInfo,
  options: GitStatusOptions = {},
): Promise<ProjectStatus> {
  const gitRoot = project.gitRoot ?? (project.hasGit ? project.path : null);
  return {
    id: projectId(project.path),
    name: project.name,
    path: project.path,
    packageManager: project.packageManager,
    version: await readVersion(project.path),
    gitRoot,
    workspaceRoot: project.workspaceRoot ?? null,
    git: gitRoot ? await collectGitStatus(gitRoot, options) : null,
  };
}

/** Audit one project with the same ignore rules and timeouts as `depstorm run`. */
export async function auditProject(
  project: ProjectInfo,
  config: DepstormConfig,
): Promise<AuditResult> {
  if (project.workspaceRoot) {
    return {
      vulnerabilities: [],
      totalCount: 0,
      fixableCount: 0,
      breakingFixCount: 0,
      bySeverity: { info: 0, low: 0, moderate: 0, high: 0, critical: 0 },
      coveredBy: project.workspaceRoot,
    };
  }
  return runAudit(project, {
    quiet: true,
    ignore: config.ignore,
    timeouts: config.timeouts,
  });
}

const DANGER: Severity[] = ["critical", "high"];

/**
 * How much a project needs attention, for sorting and the status dot.
 * danger: high/critical advisories, a failed audit or failed CI.
 * warn: lesser advisories, local changes, unpushed or unpulled commits,
 * a detached HEAD, or a branch with no upstream.
 * unknown: not audited yet. "ok" is only ever given after an audit.
 */
export function attentionLevel(s: ProjectStatus): Level {
  const a = s.audit;
  if (a?.error) return "danger";
  if (a && DANGER.some((sev) => a.bySeverity[sev] > 0)) return "danger";
  if (s.ci?.conclusion === "failure") return "danger";
  // A workspace member shares its root's repository, which the root reports.
  const g = s.workspaceRoot ? null : s.git;
  const gitWarn =
    !!g &&
    (!!g.error ||
      g.detached ||
      g.changed > 0 ||
      g.ahead > 0 ||
      g.behind > 0 ||
      (!!g.branch && !g.upstream));
  if (gitWarn || (a && a.totalCount > 0)) return "warn";
  if (!a) return "unknown";
  return "ok";
}
