import { simpleGit, type SimpleGit } from "simple-git";
import consola from "consola";
import { BACKUP_SUFFIX } from "./types.js";
import type {
  ProjectInfo,
  RestoreStashResult,
  DepstormConfig,
} from "./types.js";

export type { RestoreStashResult };

function getGit(project: ProjectInfo): SimpleGit {
  return simpleGit(project.path);
}

/**
 * Git errors embed the command line, which for token-in-URL remotes means the
 * credential ends up in logs and reports. Strip anything that looks like one.
 */
export function redactGitError(value: unknown): string {
  const raw = value instanceof Error ? value.message : String(value);
  return raw
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+:[^/@\s]+@/gi, "$1***:***@")
    .replace(/\b(gh[pousr]_|github_pat_)[A-Za-z0-9_]{10,}/g, "$1***")
    .replace(/\b(glpat-)[A-Za-z0-9_-]{10,}/g, "$1***");
}

/** Whether the repository has an origin to pull from and push to. */
export async function hasOriginRemote(git: SimpleGit): Promise<boolean> {
  return (await git.getRemotes()).some((r) => r.name === "origin");
}

export interface StashHandle {
  /** Commit SHA of the stash depstorm created, so it pops its own and no other */
  sha: string;
  label: string;
}

function stashLabel(): string {
  return `depstorm-${new Date().toISOString()}`;
}

async function baseBranchName(git: SimpleGit): Promise<string> {
  const date = new Date().toISOString().slice(0, 10);
  const base = `audit-fix/${date}`;
  const existing = (await git.branchLocal()).all;

  if (!existing.includes(base)) return base;

  // Reusing a branch appends today's second run onto the first one's history
  for (let n = 2; n < 100; n++) {
    const candidate = `${base}-${n}`;
    if (!existing.includes(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/**
 * Get the source branch for a project (per-project override or global)
 */
export function getSourceBranch(
  project: ProjectInfo,
  config: DepstormConfig,
): string | undefined {
  return config.projectBranches?.[project.name] ?? config.sourceBranch;
}

export async function getCurrentBranch(project: ProjectInfo): Promise<string> {
  const branch = await getGit(project).revparse(["--abbrev-ref", "HEAD"]);
  return branch.trim();
}

export async function hasBranch(
  project: ProjectInfo,
  branch: string,
): Promise<boolean> {
  const branches = await getGit(project).branchLocal();
  return branches.all.includes(branch);
}

/**
 * Make sure the working tree is clean before depstorm starts moving between
 * branches, stashing only with consent.
 *
 * Returns the handle of the stash it created, if any, so the exact same stash
 * can be popped later — checking `stashList().total > 0` used to pop whatever
 * happened to be on top, including stashes the user made themselves.
 */
export async function ensureCleanTree(
  project: ProjectInfo,
  config: DepstormConfig,
): Promise<{ ok: boolean; stash?: StashHandle }> {
  const git = getGit(project);
  const status = await git.status();

  // Depstorm's own backup files are not the user's work in progress. Counting
  // them makes a pristine repository look dirty and triggers a pointless stash.
  const ours = (f: string) => f.endsWith(BACKUP_SUFFIX);
  const modified = status.modified.filter((f) => !ours(f));
  const notAdded = status.not_added.filter((f) => !ours(f));
  const staged = status.staged.filter((f) => !ours(f));
  const deleted = status.deleted.filter((f) => !ours(f));
  const renamed = status.renamed.filter((r) => !ours(r.to));

  const dirty =
    modified.length > 0 ||
    notAdded.length > 0 ||
    staged.length > 0 ||
    deleted.length > 0 ||
    renamed.length > 0;

  if (!dirty) return { ok: true };

  const changed = [
    ...staged.map((f) => `  S ${f}`),
    ...modified.map((f) => `  M ${f}`),
    ...deleted.map((f) => `  D ${f}`),
    ...notAdded.map((f) => `  ? ${f}`),
  ];

  consola.warn(
    `${project.name}: Working tree has uncommitted changes:\n${changed
      .slice(0, 10)
      .join("\n")}${changed.length > 10 ? `\n  ... and ${changed.length - 10} more` : ""}`,
  );

  if (config.dryRun) {
    consola.info(`${project.name}: [dry-run] would stash these changes`);
    return { ok: false };
  }

  if (!process.stdin.isTTY) {
    if (!config.autoStash) {
      // Unattended runs must not silently pocket someone's work in progress
      consola.warn(
        `${project.name}: Skipped — dirty working tree and no TTY to ask. Set "autoStash": true to stash automatically.`,
      );
      return { ok: false };
    }
    const stash = await createStash(git, project);
    return { ok: true, stash };
  }

  const answer = (await consola.prompt(
    `${project.name}: Stash these changes before proceeding?`,
    {
      type: "select",
      options: [
        { label: "Yes — stash changes and continue", value: "stash" },
        { label: "No — skip this project", value: "skip" },
      ],
    },
  )) as unknown as string;

  if (answer !== "stash") {
    consola.info(`${project.name}: Skipped by user`);
    return { ok: false };
  }

  const stash = await createStash(git, project);
  return { ok: true, stash };
}

async function createStash(
  git: SimpleGit,
  project: ProjectInfo,
): Promise<StashHandle | undefined> {
  const label = stashLabel();
  try {
    const before = (await git.stashList()).all.length;
    await git.stash(["push", "-m", label]);
    const list = await git.stashList();

    // `git stash push` is a no-op when nothing tracked has changed — it prints
    // "No local changes to save" and exits 0 without creating an entry. Asking
    // for stash@{0} in that state resolves someone else's stash, or fails
    // outright on an empty list. Neither is an error worth alarming about.
    if (list.all.length === before) {
      consola.debug(`${project.name}: Nothing required stashing`);
      return undefined;
    }

    const sha = list.all[0]?.hash?.trim();
    if (!sha) {
      consola.warn(
        `${project.name}: Stashed changes but could not identify the stash — leaving it in place. Recover it with: git stash list`,
      );
      return undefined;
    }

    consola.success(`${project.name}: Changes stashed (${label})`);
    return { sha, label };
  } catch (err) {
    consola.error(
      `${project.name}: Failed to stash changes: ${redactGitError(err)}`,
    );
    return undefined;
  }
}

/**
 * Paths git considers unmerged. Used to detect a conflicted stash pop, which
 * does not reliably surface as a non-zero exit code.
 */
async function unmergedPaths(git: SimpleGit): Promise<string[]> {
  try {
    const out = await git.raw(["diff", "--name-only", "--diff-filter=U"]);
    return out
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
  } catch {
    return [];
  }
}


/**
 * Pop the stash depstorm created — identified by SHA, never by position.
 *
 * Returns the outcome rather than only logging it: a conflicted pop leaves the
 * user's work half-applied, and callers need to be able to tell.
 */
export async function restoreStash(
  project: ProjectInfo,
  handle: StashHandle,
): Promise<RestoreStashResult> {
  const git = getGit(project);

  try {
    const list = await git.stashList();
    const index = list.all.findIndex((entry) => entry.hash === handle.sha);

    if (index === -1) {
      consola.warn(
        `${project.name}: Could not find depstorm's stash (${handle.label}) — leaving the stash list untouched. Recover it with: git stash list`,
      );
      return { ok: false, reason: "missing" };
    }

    await git.stash(["pop", `stash@{${index}}`]);

    // A conflicted pop can still exit 0. Reporting success then would leave
    // conflict markers sitting in the working tree under a green checkmark,
    // which is the worst possible way to be wrong about someone's work.
    const conflicts = await unmergedPaths(git);
    if (conflicts.length > 0) {
      consola.error(
        `${project.name}: Restoring the stash produced conflicts in:\n${conflicts
          .map((f) => `  ${f}`)
          .join(
            "\n",
          )}\nThe working tree contains conflict markers and the stash was kept. Resolve them, then run: git stash drop`,
      );
      return { ok: false, reason: "conflict", conflicts };
    }

    consola.success(`${project.name}: Restored stashed changes`);
    return { ok: true };
  } catch (err) {
    const message = redactGitError(err);
    consola.error(
      `${project.name}: Failed to restore stash "${handle.label}": ${message}. Your changes are still in "git stash list".`,
    );
    return { ok: false, reason: "error", message };
  }
}

/**
 * Checkout and pull the source branch to get the latest code.
 * Assumes the working tree is already clean (see ensureCleanTree).
 */
export async function pullSourceBranch(
  project: ProjectInfo,
  branch: string,
): Promise<boolean> {
  const git = getGit(project);

  try {
    const branches = await git.branchLocal();

    if (!branches.all.includes(branch)) {
      try {
        await git.checkout(["-b", branch, `origin/${branch}`]);
      } catch {
        consola.warn(
          `${project.name}: Branch "${branch}" not found locally or on remote, using current branch`,
        );
        return true;
      }
    } else {
      await git.checkout(branch);
    }

    // A repository with no origin is local by design: its branch is the source.
    if (!(await hasOriginRemote(git))) {
      return true;
    }

    // Only a fast-forward, as for the current branch: a plain pull could make
    // a merge commit on the source branch, or stop mid-merge and leave the fix
    // to be built on conflict markers.
    try {
      await git.pull("origin", branch, ["--ff-only"]);
      consola.success(`${project.name}: Pulled latest from ${branch}`);
    } catch (err) {
      consola.warn(
        `${project.name}: Could not fast-forward ${branch} from origin — it has diverged or is unreachable: ${redactGitError(err)}`,
      );
      return false;
    }
    return true;
  } catch (err) {
    consola.error(
      `${project.name}: Failed to pull source branch: ${redactGitError(err)}`,
    );
    return false;
  }
}

/**
 * Fast-forward the branch the repository is on from its upstream.
 *
 * Only a fast-forward: a branch that has diverged from origin needs a person
 * to reconcile it, and a fix committed on top could not be pushed anyway.
 * A branch with no upstream has nothing to pull and counts as up to date.
 */
export async function pullCurrentBranch(
  project: ProjectInfo,
): Promise<{ ok: true } | { ok: false; reason: string }> {
  const git = getGit(project);

  try {
    await git.raw(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]);
  } catch {
    return { ok: true };
  }

  try {
    const before = await git.revparse(["HEAD"]);
    await git.pull(["--ff-only"]);
    if ((await git.revparse(["HEAD"])) !== before) {
      consola.success(`${project.name}: Fast-forwarded from upstream`);
    }
    return { ok: true };
  } catch (err) {
    const reason = redactGitError(err);
    consola.warn(
      `${project.name}: Could not fast-forward from upstream — it has diverged or is unreachable: ${reason}`,
    );
    return { ok: false, reason };
  }
}

/**
 * Create a fresh branch for audit fixes. Returns the branch name, or null on failure.
 */
export async function createFixBranch(
  project: ProjectInfo,
): Promise<string | null> {
  const git = getGit(project);

  try {
    const name = await baseBranchName(git);
    await git.checkoutLocalBranch(name);
    consola.info(`${project.name}: Created branch ${name}`);
    return name;
  } catch (err) {
    consola.error(
      `${project.name}: Git branch error: ${redactGitError(err)}`,
    );
    return null;
  }
}

/**
 * Commit the audit fix changes.
 *
 * Only the manifest and lockfile are staged — `git add .` swept up unrelated
 * work and, with auto-merge enabled, carried it onto the source branch.
 */
export async function commitFixes(
  project: ProjectInfo,
  paths: string[],
  fixedCount: number,
  verified: boolean,
): Promise<boolean> {
  const git = getGit(project);

  if (paths.length === 0) {
    consola.info(`${project.name}: Nothing to stage`);
    return false;
  }

  try {
    // `git add` exits 1 on an ignored path after staging the rest, which left
    // the fix staged but uncommitted. An ignored file is not the repository's
    // to carry, so leave it out.
    const ignored = new Set(await git.checkIgnore(paths));
    const stage = paths.filter((p) => !ignored.has(p));
    if (ignored.size > 0) {
      consola.info(
        `${project.name}: Not committing ${[...ignored].join(", ")} — ignored by this repository`,
      );
    }
    if (stage.length === 0) {
      consola.info(`${project.name}: Nothing to stage`);
      return false;
    }
    await git.add(stage);
    const status = await git.status();

    if (status.staged.length === 0) {
      consola.info(`${project.name}: No changes to commit`);
      return false;
    }

    const plural = fixedCount === 1 ? "y" : "ies";
    const qualifier = verified ? "" : " (unverified)";
    const message = `fix(deps): auto-fix ${fixedCount} security vulnerabilit${plural}${qualifier}\n\nApplied by depstorm to: ${status.staged.join(", ")}`;

    await git.commit(message);
    consola.success(`${project.name}: Committed fixes`);
    return true;
  } catch (err) {
    consola.error(
      `${project.name}: Git commit error: ${redactGitError(err)}`,
    );
    return false;
  }
}

/** Which of these repo-relative paths git actually has under version control. */
export async function trackedPaths(
  project: ProjectInfo,
  paths: string[],
): Promise<Set<string>> {
  if (paths.length === 0) return new Set();

  try {
    const out = await getGit(project).raw(["ls-files", "-z", "--", ...paths]);
    return new Set(out.split("\0").filter(Boolean));
  } catch (err) {
    consola.debug(
      `${project.name}: Could not list tracked files: ${redactGitError(err)}`,
    );
    return new Set();
  }
}

export interface RevertOutcome {
  /** Paths git restored from HEAD */
  reverted: string[];
  /**
   * Paths git cannot restore because they are untracked on this branch. The
   * caller owns them: depstorm's own backup is the only copy of what they
   * held before the fix.
   */
  untracked: string[];
  /** Paths that are tracked but which git still refused to restore */
  failed: string[];
}

/**
 * Undo a failed fix by restoring only the files depstorm touched.
 *
 * This deliberately does NOT run `git checkout -- .` or `git clean -fd`: those
 * discarded unrelated uncommitted work and deleted untracked files.
 *
 * A lockfile is routinely untracked — ignored on this branch, or created by
 * the fix itself in a project mid-migration between package managers. Passing
 * one to `git checkout --` fails the whole command with "pathspec ... did not
 * match", so a single untracked lockfile used to leave *every* touched file
 * unreverted, the fix half-applied, and the user's stash unpoppable. Each
 * path is therefore classified first and restored on its own.
 */
export async function revertTouchedFiles(
  project: ProjectInfo,
  paths: string[],
): Promise<RevertOutcome> {
  const outcome: RevertOutcome = { reverted: [], untracked: [], failed: [] };
  if (paths.length === 0) return outcome;

  const git = getGit(project);
  const tracked = await trackedPaths(project, paths);

  for (const p of paths) {
    if (!tracked.has(p)) {
      outcome.untracked.push(p);
      continue;
    }
    // One checkout per path: a failure on one must not strand the others.
    try {
      await git.checkout(["--", p]);
      outcome.reverted.push(p);
    } catch (err) {
      outcome.failed.push(p);
      consola.error(
        `${project.name}: Could not revert ${p}: ${redactGitError(err)}`,
      );
    }
  }

  if (outcome.reverted.length > 0) {
    consola.info(
      `${project.name}: Reverted ${outcome.reverted.join(", ")}`,
    );
  }

  return outcome;
}

/**
 * Switch back to the branch the project was on when depstorm found it
 */
export async function switchBack(
  project: ProjectInfo,
  originalBranch: string,
): Promise<void> {
  try {
    const current = await getCurrentBranch(project);
    if (current === originalBranch) return;
    await getGit(project).checkout(originalBranch);
    consola.debug(`${project.name}: Switched back to ${originalBranch}`);
  } catch (err) {
    consola.error(
      `${project.name}: Failed to switch back to ${originalBranch}: ${redactGitError(err)}`,
    );
  }
}

/**
 * Delete a fix branch that never received a commit — every fix in the
 * repository was reverted, held or resolved nothing. Left behind, these pile up
 * as `audit-fix/<date>` branches that look like unmerged work but hold none.
 *
 * Uses `git branch -d`, which refuses a branch with commits HEAD does not
 * have, so this cannot discard a fix even if it is called by mistake.
 */
export async function deleteEmptyFixBranch(
  project: ProjectInfo,
  branch: string,
): Promise<boolean> {
  try {
    await getGit(project).deleteLocalBranch(branch);
    consola.debug(`${project.name}: Deleted ${branch}, which received no commits`);
    return true;
  } catch (err) {
    consola.warn(
      `${project.name}: Left ${branch} in place: ${redactGitError(err)}`,
    );
    return false;
  }
}

export async function pushBranch(
  project: ProjectInfo,
  branch: string,
): Promise<boolean> {
  try {
    await getGit(project).push("origin", branch);
    consola.success(`${project.name}: Pushed ${branch} to origin`);
    return true;
  } catch (err) {
    consola.error(`${project.name}: Push failed: ${redactGitError(err)}`);
    return false;
  }
}

export interface MergeOptions {
  /** Push the target branch after merging. Never implied by merging alone. */
  push: boolean;
  /** Delete the fix branch once the merge is durable */
  deleteBranch?: boolean;
}

/**
 * Merge a fix branch into the target branch.
 *
 * Pushing is opt-in: merging used to push the result to origin unconditionally,
 * which turned a local operation into a write to a shared branch.
 */
export async function mergeBranch(
  project: ProjectInfo,
  fixBranch: string,
  targetBranch: string,
  options: MergeOptions = { push: false },
): Promise<boolean> {
  const git = getGit(project);

  if (fixBranch === targetBranch) {
    consola.warn(
      `${project.name}: Refusing to merge "${fixBranch}" into itself`,
    );
    return false;
  }

  try {
    await git.checkout(targetBranch);
    await git.merge([
      fixBranch,
      "--no-ff",
      "-m",
      `Merge ${fixBranch} into ${targetBranch}`,
    ]);
    consola.success(
      `${project.name}: Merged ${fixBranch} into ${targetBranch}`,
    );

    let pushed = true;
    // A repository with no origin is local by design; there is nothing to
    // push to, and treating that as a failed push stranded the fix branch.
    const hasOrigin = await hasOriginRemote(git);
    if (options.push && !hasOrigin) {
      consola.info(`${project.name}: No origin remote — the merge stays local`);
    } else if (options.push) {
      pushed = await pushBranch(project, targetBranch);
      if (!pushed) {
        consola.warn(
          `${project.name}: Merge succeeded locally but the push failed — keeping ${fixBranch}`,
        );
      }
    }

    if (options.deleteBranch && pushed) {
      try {
        await git.deleteLocalBranch(fixBranch);
        consola.info(`${project.name}: Deleted local branch ${fixBranch}`);
      } catch {
        // not critical
      }
    }

    return true;
  } catch (err) {
    consola.error(`${project.name}: Merge failed: ${redactGitError(err)}`);

    try {
      await git.merge(["--abort"]);
      consola.info(`${project.name}: Aborted the conflicted merge`);
    } catch {
      // not in a merge state
    }

    return false;
  }
}
