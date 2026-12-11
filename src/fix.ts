import { execa } from "execa";
import fs from "node:fs/promises";
import path from "node:path";
import consola from "consola";
import { runAudit } from "./audit.js";
import { boundProjectOverrides, readProjectOverrides } from "./overrides.js";
import { keepYamlComments, parseJson, PNPM_WORKSPACE } from "./override-store.js";
import {
  checkReleaseCooldown,
  describeAge,
  DEFAULT_MIN_RELEASE_AGE_DAYS,
} from "./cooldown.js";
import { checkNodeEngines, formatFloor } from "./engines.js";
import { settleOnOlderReleases } from "./settle.js";
import {
  BACKUP_SUFFIX,
  FIXABLE_PACKAGE_MANAGERS,
  SEVERITY_ORDER,
  timeoutMs,
  type AuditResult,
  type DepstormConfig,
  type FixResult,
  type ProjectInfo,
  type Severity,
} from "./types.js";



/**
 * The only files a dependency fix is allowed to change. Everything that stages,
 * reverts or backs up work uses this list, so depstorm never commits or
 * destroys files outside it.
 */
export const FIX_TOUCHED_FILES = [
  "package.json",
  "package-lock.json",
  "npm-shrinkwrap.json",
  "pnpm-lock.yaml",
  "yarn.lock",
  // pnpm 10 writes the fix's overrides here, creating the file if needed
  PNPM_WORKSPACE,
] as const;

export interface FileBackup {
  original: string;
  backup: string;
}

/**
 * The backup taken of this file before the fix, if there was one. A touched
 * file without one did not exist beforehand: the fix created it.
 */
export function backupOf(backups: FileBackup[], file: string): FileBackup | undefined {
  const wanted = path.resolve(file);
  return backups.find((b) => path.resolve(b.original) === wanted);
}

async function exists(filePath: string): Promise<boolean> {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Relative paths of the fix-relevant files that actually exist in a project
 */
export async function listTouchedFiles(projectPath: string): Promise<string[]> {
  const found: string[] = [];
  for (const file of FIX_TOUCHED_FILES) {
    if (await exists(path.join(projectPath, file))) found.push(file);
  }
  return found;
}

/**
 * The touched files a fix actually changed or created, relative to the
 * project. A lockfile that sat on disk untouched (an untracked
 * package-lock.json in a pnpm project) is not part of the fix.
 */
export async function changedTouchedFiles(
  projectPath: string,
  backups: FileBackup[],
): Promise<string[]> {
  const changed: string[] = [];
  for (const file of await listTouchedFiles(projectPath)) {
    const full = path.join(projectPath, file);
    const backup = backupOf(backups, full);
    if (backup === undefined || !(await sameContents(full, backup.backup))) {
      changed.push(file);
    }
  }
  return changed;
}

/** The lockfile a given package manager resolves its tree into. */
export function lockfileFor(packageManager: ProjectInfo["packageManager"]): string {
  if (packageManager === "pnpm") return "pnpm-lock.yaml";
  if (packageManager === "yarn") return "yarn.lock";
  return "package-lock.json";
}

/**
 * Read a file, treating "not there" as empty rather than as an error.
 *
 * A project that had no lockfile before the fix is a legitimate state — every
 * version the fix resolves is then new, which is exactly what the cooldown
 * check should be looking at.
 */
async function readOrEmpty(filePath: string): Promise<string> {
  try {
    return await fs.readFile(filePath, "utf-8");
  } catch {
    return "";
  }
}

/**
 * Back up manifest and lockfile before applying fixes so a non-git project can
 * still be restored. `package.json` matters too — both `npm audit fix` and
 * `pnpm audit --fix` rewrite it.
 */
export async function backupProjectFiles(
  projectPath: string,
): Promise<FileBackup[]> {
  const backups: FileBackup[] = [];

  for (const file of await listTouchedFiles(projectPath)) {
    const original = path.join(projectPath, file);
    const backup = `${original}${BACKUP_SUFFIX}`;
    await fs.copyFile(original, backup);
    backups.push({ original, backup });
  }

  if (backups.length > 0) {
    consola.debug(`Backed up ${backups.length} file(s)`);
  }
  return backups;
}

/**
 * Restore manifest/lockfile from backup and reinstall, so that node_modules
 * matches the restored lockfile again.
 */
export async function restoreProjectFiles(
  project: ProjectInfo,
  backups: FileBackup[],
  config: DepstormConfig,
): Promise<InstallResult> {
  let changed = false;

  for (const { original, backup } of backups) {
    try {
      // A fix that resolved nothing often leaves the files exactly as it found
      // them. Reinstalling then costs minutes on a large tree and changes
      // nothing, so the restore only triggers one when something differs.
      if (!(await sameContents(original, backup))) changed = true;
      await fs.copyFile(backup, original);
      await fs.unlink(backup);
    } catch (err) {
      changed = true;
      consola.error(`Failed to restore ${original}: ${err}`);
    }
  }

  // No backups means nothing was backed up, not that every file is new: a
  // project always has package.json before a fix. Deleting here would remove
  // the user's own manifest.
  if (backups.length === 0) return { ok: true };

  // A touched file with no backup did not exist before the fix: the fix
  // created it (pnpm 10 creates pnpm-workspace.yaml for its overrides), and
  // restoring means removing it again.
  for (const file of await listTouchedFiles(project.path)) {
    const full = path.join(project.path, file);
    if (backupOf(backups, full)) continue;
    try {
      await fs.rm(full, { force: true });
      changed = true;
    } catch (err) {
      consola.error(`Failed to remove ${full}, which the fix created: ${err}`);
    }
  }

  if (!changed) {
    consola.debug(
      `${project.name}: Nothing was modified — skipping the reinstall`,
    );
    return { ok: true };
  }

  consola.info(`${project.name}: Reinstalling from restored lockfile...`);
  const install = await runInstall(project, config);

  if (!install.ok) {
    consola.error(
      `${project.name}: Reinstall after restore FAILED — node_modules no longer matches the restored lockfile. Run "${project.packageManager} install" here before trusting this checkout.\n${install.message ?? ""}`,
    );
  }

  return install;
}

/** Whether two files hold exactly the same bytes. */
async function sameContents(a: string, b: string): Promise<boolean> {
  try {
    const [left, right] = await Promise.all([fs.readFile(a), fs.readFile(b)]);
    return left.equals(right);
  } catch {
    // If either side cannot be read, assume a difference and reinstall —
    // an unnecessary install is cheaper than a stale node_modules.
    return false;
  }
}

/**
 * Put back the comments and blank lines a fix stripped from
 * pnpm-workspace.yaml, keeping the data it wrote. pnpm 10 rewrites the whole
 * file when it adds an override; `before` is the file's text beforehand, null
 * when it did not exist (then there was nothing to lose).
 */
export async function keepWorkspaceComments(
  projectPath: string,
  before: string | null,
): Promise<void> {
  if (before === null) return;
  const file = path.join(projectPath, PNPM_WORKSPACE);
  let after: string;
  try {
    after = await fs.readFile(file, "utf-8");
  } catch {
    return;
  }
  const kept = keepYamlComments(before, after);
  if (kept !== after) await fs.writeFile(file, kept);
}

export async function cleanupBackups(backups: FileBackup[]): Promise<void> {
  await Promise.all(
    backups.map(({ backup }) => fs.unlink(backup).catch(() => {})),
  );
}

function meetsThreshold(
  auditResult: AuditResult,
  threshold: Severity,
): boolean {
  const thresholdLevel = SEVERITY_ORDER[threshold];
  return auditResult.vulnerabilities.some(
    (v) => SEVERITY_ORDER[v.severity] >= thresholdLevel,
  );
}

/**
 * Whether a fix would be attempted at all — checked before any git branching
 * so depstorm doesn't stash, pull and branch for a project it will then skip.
 */
export function canAttemptFix(
  project: ProjectInfo,
  auditResult: AuditResult,
  config: DepstormConfig,
): { ok: boolean; reason?: string } {
  if (auditResult.error) {
    return { ok: false, reason: "Audit failed — not attempting a fix" };
  }
  if (!config.autoFix) {
    return { ok: false, reason: "Auto-fix disabled" };
  }
  if (!FIXABLE_PACKAGE_MANAGERS.includes(project.packageManager)) {
    return {
      ok: false,
      reason: `${project.packageManager} has no non-interactive audit fix — upgrade the reported packages manually`,
    };
  }
  if (!meetsThreshold(auditResult, config.severityThreshold)) {
    return {
      ok: false,
      reason: `No vulnerabilities at or above "${config.severityThreshold}" severity`,
    };
  }
  if (auditResult.fixableCount === 0) {
    // Distinguishing this from "nothing is fixable" matters: the user *can*
    // act on it, just not by re-running depstorm.
    if (auditResult.breakingFixCount > 0) {
      const n = auditResult.breakingFixCount;
      return {
        ok: false,
        reason: `${n} vulnerabilit${n === 1 ? "y" : "ies"} can only be fixed by a semver-major upgrade, which "${project.packageManager} audit fix" will not apply — upgrade the reported packages manually`,
      };
    }
    return { ok: false, reason: "No auto-fixable vulnerabilities" };
  }
  return { ok: true };
}

/** The project's own scripts that npm, pnpm and yarn run on install. */
const INSTALL_SCRIPTS = ["preinstall", "install", "postinstall", "prepare"];

/**
 * How to re-apply a project's patch-package patches, or null when it has none.
 *
 * Installing with --ignore-scripts skips the project's own postinstall too,
 * which is where patch-package runs. pnpm's and yarn's own patch support
 * needs no script and is applied regardless.
 */
export function patchCommand(
  packageManager: ProjectInfo["packageManager"],
  scripts: Record<string, unknown> | undefined,
): string[] | null {
  const uses = INSTALL_SCRIPTS.some((name) => {
    const script = scripts?.[name];
    return typeof script === "string" && /\bpatch-package\b/.test(script);
  });
  if (!uses) return null;
  if (packageManager === "pnpm") return ["exec", "patch-package"];
  if (packageManager === "yarn") return ["run", "patch-package"];
  return ["exec", "--", "patch-package"];
}

async function readScripts(projectPath: string): Promise<Record<string, unknown> | undefined> {
  try {
    const pkg = parseJson(await fs.readFile(path.join(projectPath, "package.json"), "utf-8")) as {
      scripts?: unknown;
    };
    return pkg.scripts !== null && typeof pkg.scripts === "object"
      ? (pkg.scripts as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

export interface InstallResult {
  ok: boolean;
  /** Why the install failed, when ok === false */
  message?: string;
}

/**
 * Reinstall so node_modules matches the lockfile on disk.
 *
 * The outcome is returned rather than discarded: a failed install leaves
 * node_modules describing a different dependency tree than the lockfile, and
 * every caller here goes on to either verify a build or declare a revert
 * complete. Silently continuing made both of those claims untrue.
 */
export async function runInstall(
  project: ProjectInfo,
  config: DepstormConfig,
): Promise<InstallResult> {
  const args = ["install"];
  // Installing runs third-party lifecycle scripts. Off unless asked for.
  if (!config.allowInstallScripts) args.push("--ignore-scripts");
  // pnpm turns on --frozen-lockfile by itself when CI=true. A fix rewrites
  // package.json on purpose, so a frozen install is guaranteed to fail there.
  if (project.packageManager === "pnpm") args.push("--no-frozen-lockfile");

  const result = await execa(project.packageManager, args, {
    cwd: project.path,
    reject: false,
    timeout: timeoutMs(config, "install"),
  });

  if (result.exitCode === 0) {
    return config.allowInstallScripts ? { ok: true } : reapplyPatches(project, config);
  }

  const message =
    (result.stderr ?? "").trim().slice(-500) ||
    (result.stdout ?? "").trim().slice(-500) ||
    result.message ||
    `${project.packageManager} install exited with ${String(result.exitCode)}`;

  return { ok: false, message };
}

/**
 * Put a project's patch-package patches back after an install that skipped
 * its scripts. A failure counts as a failed install: node_modules would hold
 * code the project has deliberately changed, unchanged.
 */
async function reapplyPatches(
  project: ProjectInfo,
  config: DepstormConfig,
): Promise<InstallResult> {
  const args = patchCommand(project.packageManager, await readScripts(project.path));
  if (!args) return { ok: true };

  const result = await execa(project.packageManager, args, {
    cwd: project.path,
    reject: false,
    timeout: timeoutMs(config, "install"),
  });
  if (result.exitCode === 0) {
    consola.debug(`${project.name}: Re-applied patch-package patches`);
    return { ok: true };
  }
  const detail =
    (result.stderr ?? "").trim().slice(-500) || (result.stdout ?? "").trim().slice(-500);
  return {
    ok: false,
    message: `patch-package could not re-apply the project's patches${detail ? `: ${detail}` : ""}`,
  };
}

function skipped(reason: string, auditResult: AuditResult): FixResult {
  return {
    applied: false,
    fixedCount: 0,
    remainingCount: auditResult.totalCount,
    remainingBySeverity: auditResult.bySeverity,
    verified: false,
    skippedReason: reason,
  };
}

/**
 * Run audit fix for a project and confirm the result with a second audit.
 */
export async function applyFix(
  project: ProjectInfo,
  auditResult: AuditResult,
  config: DepstormConfig,
): Promise<FixResult> {
  const eligibility = canAttemptFix(project, auditResult, config);
  if (!eligibility.ok) {
    consola.info(`${project.name}: ${eligibility.reason}, skipping fix`);
    return skipped(eligibility.reason ?? "Not eligible", auditResult);
  }

  if (config.dryRun) {
    consola.info(
      `${project.name}: [dry-run] would run "${project.packageManager} audit fix" for ${auditResult.fixableCount} fixable vulnerabilit${auditResult.fixableCount === 1 ? "y" : "ies"}`,
    );
    return skipped("Dry run — no changes made", auditResult);
  }

  consola.start(`Fixing ${project.name}...`);

  try {
    const fixArgs =
      project.packageManager === "pnpm"
        ? ["audit", "--fix"]
        : ["audit", "fix"];

    // The override block as it was, so bounding can tell the fix's own
    // entries from the ones the user chose.
    const overridesBefore = await readProjectOverrides(project);
    const workspace = path.join(project.path, PNPM_WORKSPACE);
    const workspaceBefore =
      project.packageManager === "pnpm" && (await exists(workspace))
        ? await fs.readFile(workspace, "utf-8")
        : null;

    const result = await execa(project.packageManager, fixArgs, {
      cwd: project.path,
      reject: false,
      timeout: timeoutMs(config, "install"),
    });

    if (result.exitCode !== 0 && result.stderr) {
      consola.warn(
        `${project.name} fix warnings: ${result.stderr.slice(0, 500)}`,
      );
    }

    await keepWorkspaceComments(project.path, workspaceBefore);

    // `audit fix` writes each remedy as an open-ended minimum, which lets the
    // resolver satisfy an advisory by jumping a major. Bound them before the
    // install, so the lockfile is resolved against the ceilings rather than
    // pinned to the major they were meant to exclude.
    const { changed: boundedOverrides, needsMajor: majorOnlyOverrides } =
      await boundProjectOverrides(project, overridesBefore ?? {});

    // Captured before the install rewrites it, so the cooldown check below can
    // tell which versions this fix is newly pinning.
    const lockfile = path.join(project.path, lockfileFor(project.packageManager));
    const lockBefore = await readOrEmpty(`${lockfile}${BACKUP_SUFFIX}`);

    // Re-install so node_modules matches the rewritten lockfile. If this
    // fails, the re-audit below would be measuring the *old* tree, so the
    // only honest outcome is an error — not "fix ran but nothing changed".
    const install = await runInstall(project, config);
    if (!install.ok) {
      consola.error(
        `${project.name}: Reinstall after the fix failed — ${install.message ?? "unknown error"}`,
      );
      return {
        applied: false,
        fixedCount: 0,
        remainingCount: auditResult.totalCount,
        remainingBySeverity: auditResult.bySeverity,
        verified: false,
        error: `Reinstall after "${project.packageManager} audit fix" failed: ${install.message ?? "unknown error"}`,
      };
    }

    // Refuse a fix that would pin a version too new to have been vetted. This
    // runs before the re-audit and before anything is committed: the install
    // above ran with --ignore-scripts, so nothing from the new version has
    // executed, and the caller restores the manifest and lockfile from backup.
    const minAge = config.minReleaseAgeDays ?? DEFAULT_MIN_RELEASE_AGE_DAYS;
    let settledOn: string[] | undefined;
    if (minAge > 0) {
      let cooldown = await checkReleaseCooldown(
        project,
        lockBefore,
        await readOrEmpty(lockfile),
        config,
      );

      if (cooldown.tooFresh.length > 0) {
        const settled = await settleOnOlderReleases(project, cooldown.tooFresh, {
          config: { ...config, minReleaseAgeDays: minAge },
          lockAfterFix: await readOrEmpty(lockfile),
          install: async () => (await runInstall(project, config)).ok,
        });
        if (settled) {
          const recheck = await checkReleaseCooldown(
            project,
            lockBefore,
            await readOrEmpty(lockfile),
            config,
          );
          if (recheck.tooFresh.length === 0) settledOn = settled;
          cooldown = recheck;
        }
      }

      if (cooldown.tooFresh.length > 0) {
        const held = cooldown.tooFresh.map(
          (p) => `${p.name}@${p.version} (${describeAge(p.ageDays)})`,
        );
        consola.warn(
          `${project.name}: Holding this fix — ${String(held.length)} version(s) were published less than ${String(minAge)} day(s) ago:\n${held.map((h) => `    ${h}`).join("\n")}\nA compromised release is usually caught and pulled within this window. Re-run after it passes, or lower --min-release-age if you have reason to trust these.`,
        );
        return {
          applied: false,
          fixedCount: 0,
          remainingCount: auditResult.totalCount,
          remainingBySeverity: auditResult.bySeverity,
          verified: false,
          boundedOverrides,
          heldForCooldown: held,
          skippedReason: `held: ${String(held.length)} version(s) published less than ${String(minAge)} day(s) ago`,
        };
      }
    }

    // Confirm what actually changed rather than assuming every fixable
    // vulnerability was fixed — `audit fix` routinely fixes fewer.
    // Same suppressions as the pre-fix audit — comparing a filtered before
    // against an unfiltered after would invent fixes that never happened.
    const after = await runAudit(project, {
      quiet: true,
      ignore: config.ignore,
      timeouts: config.timeouts,
    });

    if (after.error) {
      consola.warn(
        `${project.name}: Could not verify fixes (re-audit failed: ${after.error})`,
      );
      return {
        applied: true,
        fixedCount: 0,
        remainingCount: auditResult.totalCount,
        remainingBySeverity: auditResult.bySeverity,
        verified: false,
      };
    }

    // Build verification runs on the local Node, so it cannot notice that the
    // fix raised the Node floor above what the deploy target provides.
    const engines = await checkNodeEngines(project, await readOrEmpty(lockfile));
    const raisedNodeFloor =
      engines?.unsatisfied === true
        ? `needs Node >= ${formatFloor(engines.required)} (${engines.required.source})`
        : undefined;

    const fixedCount = Math.max(0, auditResult.totalCount - after.totalCount);

    if (fixedCount === 0) {
      consola.warn(`${project.name}: Fix ran but nothing was resolved`);
    } else {
      consola.success(
        `${project.name}: Fixed ${fixedCount} of ${auditResult.totalCount} vulnerabilit${auditResult.totalCount === 1 ? "y" : "ies"}`,
      );
    }

    return {
      applied: fixedCount > 0,
      fixedCount,
      remainingCount: after.totalCount,
      remainingBySeverity: after.bySeverity,
      verified: true,
      boundedOverrides,
      majorOnlyOverrides,
      settledOn,
      raisedNodeFloor,
      skippedReason:
        fixedCount === 0 ? "audit fix resolved nothing" : undefined,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    consola.error(`Failed to fix ${project.name}: ${message}`);
    return {
      applied: false,
      fixedCount: 0,
      remainingCount: auditResult.totalCount,
      remainingBySeverity: auditResult.bySeverity,
      verified: false,
      error: message,
    };
  }
}
