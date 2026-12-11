# depstorm

A CLI tool that periodically audits, fixes, and verifies npm/pnpm/yarn projects for security vulnerabilities.

> **⚠️ Read [Security model](#security-model) before pointing depstorm at a directory.**
> Auditing a project runs its package manager, and verifying a fix runs its build
> script. Only run depstorm against code you trust.

## Features

- **Project Discovery** — Scans directories to find all JS/TS projects by `package.json`, including monorepo workspace members
- **Package Manager Detection** — Auto-detects npm, pnpm, or yarn via lockfiles
- **Audit & Parse** — Runs `npm audit` / `pnpm audit` / `yarn audit` / `yarn npm audit` (Berry) and normalizes the output
- **Honest fixability** — Separates fixes `audit fix` will apply from ones needing a **semver-major upgrade**, which it reports rather than attempts
- **Upgrade research** — For each fix that needs a new major, retrieves the release notes, the packages holding it back and the lines where they call it, and ends with a verdict
- **Auto-Fix** — Applies safe fixes with configurable severity thresholds, then **re-audits to confirm what actually changed**
- **Build Verification** — Runs `build`, `typecheck`, `test` or `tsc --noEmit` after fixes; reverts if it fails
- **Git Integration** — Branches and commits per **repository**, staging only manifests and lockfiles
- **Ignore list** — Record consciously accepted advisories, with a mandatory reason and an optional expiry
- **Cron Scheduling** — Run audits on a schedule, with overlapping runs prevented
- **Reporting** — Console summary + JSON and HTML reports, with linked advisories and a suggested next command
- **Dashboard** — `depstorm ui` opens a local, read-only page of every project's advisories, branch, unpushed work and CI
- **MCP server** — `depstorm mcp` lets an assistant read the same status and run audits, without changing any project
- **Dry Run** — See exactly what would happen without changing anything
- **Interrupt-safe** — Ctrl+C unwinds the branch, stash and backups instead of abandoning them

## Quick Start

```bash
# Install dependencies
pnpm install

# Build
pnpm run build

# Initialize a config file
node dist/index.js init

# Scan for projects
node dist/index.js scan --root /path/to/your/projects

# See what a run would do — changes nothing
node dist/index.js run --root /path/to/your/projects --dry-run

# Run the full pipeline
node dist/index.js run --root /path/to/your/projects

# Schedule recurring runs
node dist/index.js schedule --cron "0 9 * * 1" --root /path/to/your/projects
```

Running `depstorm` with no arguments starts an interactive wizard.

## Commands

### `run`

Run the audit → fix → verify pipeline.

```bash
depstorm run [options]
```

| Option                     | Description                                                    |
| -------------------------- | -------------------------------------------------------------- |
| `-r, --root <paths...>`    | Root directories to scan                                       |
| `-p, --project <paths...>` | Specific project paths                                         |
| `-c, --config <path>`      | Path to config file                                            |
| `-s, --severity <level>`   | Minimum severity: `info\|low\|moderate\|high\|critical`        |
| `-d, --depth <number>`     | Max scan depth (levels below each root)                        |
| `-b, --branch <name>`      | Source branch to pull from, or `current` to stay put            |
| `--dry-run`                | Report what would happen without changing anything             |
| `--no-fix`                 | Skip auto-fix                                                  |
| `--no-build`               | Skip build verification                                        |
| `--no-research`            | Skip [upgrade research](#upgrade-research) for fixes that need a new major |
| `--no-baseline`            | Skip the pre-fix build check (see [Baseline verification](#baseline-verification)) |
| `--min-release-age <days>` | Refuse versions published fewer than this many days ago (default 3) |
| `--no-release-cooldown`    | Install a version however recently it was published             |
| `--no-git`                 | Skip **all** git operations (branch, commit, push and merge)   |
| `--push`                   | Push branches to origin                                        |
| `--skip-push`              | Never push, even if the config enables it                      |
| `--merge`                  | Merge fix branches into the source branch                      |
| `--skip-merge`             | Never merge, even if the config enables it                     |
| `--release`                | Cut a patch release when a fix is merged and pushed to `main`/`master` (see [Releases](#releases)) |
| `--skip-release`           | Never release, even if the config enables it                   |
| `--no-pull`                | Do not fast-forward the current branch from upstream first     |
| `--auto-stash`             | Stash a dirty working tree without asking                      |
| `--allow-install-scripts`  | Let dependency lifecycle scripts run during install            |
| `--fail-on <level>`        | Exit non-zero if vulnerabilities at or above this level remain |
| `--fail-on-quality <level>`| Exit non-zero if code quality issues at or above this level remain |
| `--ignore <packages...>`   | Suppress advisories for these packages, this run only          |
| `--concurrency <number>`   | Repositories to process at once (only when git operations are off) |
| `--report <path>`          | Report output path (`.json`/`.html` are appended for you)      |
| `--no-report`              | Do not write report files, even if the config asks for them     |
| `-y, --yes`                | Answer prompts with their defaults and never block              |
| `--no-prompt`              | Never prompt; use whatever the config already says              |

**Exit codes**

| Code | Meaning |
| ---- | ------- |
| `0`  | Clean |
| `1`  | Operational failure — an audit or fix failed, a revert could not be completed, or stashed work could not be restored |
| `2`  | Policy failure — `--fail-on` or `--fail-on-quality` threshold breached |

This makes `depstorm run --fail-on high` usable as a CI gate.

### `schedule`

Run the pipeline on a cron schedule. Projects are re-discovered on every run,
and a tick arriving while the previous run is still going is skipped rather
than started alongside it.

```bash
depstorm schedule --cron "0 9 * * 1" --run-now --timezone Europe/Paris
```

| Option               | Description                                          |
| -------------------- | ---------------------------------------------------- |
| `--cron <expression>`| Cron expression                                       |
| `--run-now`          | Run once immediately, then keep to the schedule        |
| `--timezone <name>`  | IANA timezone the expression is interpreted in         |

### `scan`

Discover projects without running audits.

```bash
depstorm scan --root ./my-projects
```

### `ui`

Open a local dashboard of every project depstorm finds: its advisories by
severity, current branch, uncommitted changes, commits to push or pull,
stashes, last tag, and the latest CI run on that branch.

```bash
depstorm ui --root ~/projects           # opens http://127.0.0.1:4710/
depstorm ui -c depstorm.json --port 4800 --no-open
```

It never changes a project. Opening it reads each repository's git state and shows the
audit results from the last session; nothing touches the network until you
ask. **Audit** runs the same audit as `run` (with your ignore rules), three
projects at a time. **Refresh git** runs `git fetch --no-tags origin` so ahead
and behind are current, and asks the GitHub CLI (`gh`) for the latest run if
it is installed and signed in. Nothing is fixed, committed, merged or pushed
from the page.

**Add folder** monitors a repository that is not under your roots: give a
full path (`~` works) to a project or to a folder holding several, and
depstorm discovers it the way it discovers roots, so workspace members come
with it. Added folders are listed above the projects with a button to stop
monitoring them, which only removes them from the list. The list is kept in
`~/.config/depstorm/monitored.json` (`$XDG_CONFIG_HOME`, or `%APPDATA%` on
Windows) and applies to every `depstorm ui` session and the desktop app.

Audit and CI results are kept in `~/.cache/depstorm/ui.json` (or
`$XDG_CACHE_HOME/depstorm/ui.json`) so the next session starts with them;
`--no-cache` keeps them in memory only.

The page uses gnom's design tokens and is plain HTML, CSS and JavaScript in
`ui/`: no build step and no dependencies. The switch in the title bar picks
light, dark, or whatever the system uses; the choice is kept in
`~/.config/depstorm/prefs.json`, so the desktop app remembers it too.

**Assistant** shows how to connect Claude Code or Claude Desktop to this
dashboard through `depstorm mcp`, with the command already filled in.

The same dashboard also comes as a desktop app in
[`apps/desktop`](apps/desktop/README.md) (Tauri): `pnpm desktop` runs it,
`pnpm desktop:build` makes the installer.

### `mcp`

Serve what the dashboard shows to an assistant over MCP (stdio): Claude Code,
Claude Desktop or any other MCP client.

```bash
claude mcp add depstorm -- node /path/to/depstorm/dist/index.js mcp --root ~/projects
```

It has the same projects, cache and added folders as `depstorm ui`, so an
audit run from either one shows in both. The tools list projects, show one in
full, refresh git and CI, run audits and add or remove watched folders. It
can't fix, commit, push, merge or release; the assistant tells you which
`depstorm` command to run instead. [docs/mcp.md](docs/mcp.md) lists the tools.

### `push` / `merge`

Push or merge existing fix branches.

```bash
depstorm push  --fix-branch audit-fix/2026-08-02
depstorm merge --fix-branch audit-fix/2026-08-02 --branch main [--push] [--yes]
```

`merge` is **local only** unless you pass `--push`. Both commands prompt for
confirmation; without a TTY they abort unless given `--yes`.

### `release`

Cut a patch release of every repository that is on a release branch and has
commits since its last version tag — fixes pushed by an earlier run, or by
hand, that installed copies have not seen yet.

```bash
depstorm release --dry-run        # list what would be released
depstorm release [--yes]
```

It does what `run --release` does after a merge; see [Releases](#releases).

## Configuration

Create a `.depstorm.json` in your working directory:

```json
{
  "roots": ["."],
  "severityThreshold": "high",
  "autoFix": true,
  "verifyBuild": true,
  "revertOnFailure": true,
  "gitBranch": true,
  "gitCommit": true,
  "gitPush": false,
  "gitMerge": false,
  "gitRelease": false,
  "releaseBranches": ["main", "master"],
  "gitPull": true,
  "autoStash": false,
  "allowInstallScripts": false,
  "sonarCheck": true,
  "baselineVerify": true,
  "minReleaseAgeDays": 3,
  "sourceBranch": "current",
  "dryRun": false,
  "scanDepth": 3,
  "excludeDirs": ["node_modules", ".git", "dist", "build", ".next", ".nuxt"],
  "schedule": "0 9 * * 1",
  "reportPath": "./audit-reports/report",
  "concurrency": 1,
  "timeouts": { "audit": 180, "install": 600, "build": 300, "sonar": 300 },
  "ignore": []
}
```

`timeouts` are in seconds. `concurrency` is only honoured when nothing writes
to git — see [Concurrency](#concurrency).

`sourceBranch` accepts the literal `"current"`, which keeps every repository on
the branch it was found on. Naming a fixed branch instead applies it to *every*
repository alike: a repository whose work is on a feature branch gets moved off
it, and the fix branch is then cut from somewhere the user was not. That also
selects a different set of lockfiles than the ones the package manager was
detected from, so depstorm re-checks after any branch switch and adopts what is
actually on disk rather than auditing with one tool and committing a lockfile
for another.

### Release cooldown

`audit fix` goes looking for the newest patch release of anything vulnerable.
That is also the shape of a supply-chain compromise: an account is taken over,
a malicious patch is published, and it is pulled into thousands of builds
within hours — then yanked once someone notices.

depstorm therefore refuses to pin a version published fewer than
`minReleaseAgeDays` days ago (default **3**).

The too-fresh version is usually not the one the advisory needs. A fix for vite
re-resolves postcss and takes yesterday's release; an advisory fixed in 1.16.1
gets 1.16.2 because it is newest. So each one is first swapped for the newest
release **on the same major** (same minor below 1.0) that has cleared the
cooldown, through a temporary override that is removed again once the
lockfile holds it — the manifest ends up exactly as the fix wrote it. The build
verification and re-audit that follow decide whether the older version works
and still fixes the advisory.

When there is no settled release, the pin would reach another major in the
tree, or the project already overrides that package, the whole fix is held
rather than partly applied: the manifest and lockfile are restored from backup,
nothing is committed, and the run reports which versions are still in
quarantine.

The wait costs little. The advisory being fixed is already public and already
in your tree, so a few days changes the exposure hardly at all — while landing
the build outside the window in which these compromises are usually caught.

Timing comes from `npm view <pkg> time`, so a private registry, `.npmrc` and
auth are all honoured. A lookup that **fails** does not block the fix: an
unreachable registry is a far more likely cause than a compromised package, and
refusing every fix on a flaky network only teaches people to disable the check.
Those packages are named in the output.

Set `minReleaseAgeDays` to `0`, or pass `--no-release-cooldown`, to turn it off.

### Node engine drift

Build verification runs on whatever Node depstorm is using, so it cannot see a
fix that raises the Node version the project *needs*. A bump pulls in a package
requiring a newer Node, the local toolchain already has it, the build passes —
and the deploy fails on a host that picked something older.

After a fix, depstorm reads the `engines.node` every dependency declares
straight out of the lockfile, takes the steepest, and compares it against what
the project declares in `engines.node`, `.nvmrc` or `.node-version`. If the
project declares nothing, or declares something lower, it says so and names the
package responsible.

This reports rather than blocks. The fix itself is sound; the remedy is one
`engines` field, and that is the user's call to make.

### Upgrade research

`audit fix` keys each remedy by the advisory's whole vulnerable range, so
`"tar@<8.0.0": ">=8.0.0"` would move every tar 7 in the tree to tar 8. depstorm
keeps the fix's overrides within the remedy's own major: an entry that spans
majors is narrowed to the newer one (`tar@<8.0.2` becomes `tar@>=8.0.0 <8.0.2`),
and one whose only remedy is a newer major is dropped. Overrides you wrote
yourself are never rekeyed or dropped.

A dropped fix is a decision for you, so depstorm gathers what that decision
needs, from the packages' own sources:

- **Release notes** for the versions the upgrade crosses, from the changelog
  or the GitHub releases of the repository the registry names. A "Breaking"
  section is shown in preference to the full notes.
- **What holds it back**: every installed package whose declared range
  excludes the fixed version, and the lines in its shipped code that import it.
  A passing build proves nothing about code the build never runs; these lines
  are where an upgrade would break.
- **Whether each of those has moved on**: the range its latest release
  declares.

It ends with a verdict: upgrade a named dependent, raise the version in your
own `package.json`, or wait (and record the advisory in `ignore` meanwhile).
Anything it could not retrieve is listed under "Not retrieved" rather than
guessed. The registry is queried with `npm view`, so your `.npmrc` and auth
apply; GitHub is read anonymously unless `GITHUB_TOKEN` or `GH_TOKEN` is set,
which lifts its 60-requests-an-hour limit. Research is read-only, runs after
every repository is done, and is bounded by the audit timeout. Turn it off with
`"research": false` or `--no-research`.

### Baseline verification

With `baselineVerify` on (the default), depstorm runs the verification command
**once before fixing** to learn whether the project already built.

A project can be failing its build for reasons that have nothing to do with
dependencies — a lint rule the repository has been failing for months, a
half-finished refactor sitting in the working tree, a missing module on a
migration branch. Without a baseline, that failure is read as damage done by
the fix, and `revertOnFailure` throws away a real security fix to leave the
build exactly as broken as it already was.

When the command failed beforehand too, the fix is **kept** and the report says
so rather than blaming the dependency change. The cost is one extra build per
project; `--no-baseline` turns it off.

### Verify scripts

By default a fix is verified with the first of `build`, `typecheck` and `test`
the project defines. Set `verifyScripts` to check more than that:

```json
{ "verifyScripts": ["build", "typecheck", "lint", "test"] }
```

Each listed script the project defines runs, in order, and every one runs even
after one fails, so the baseline knows about each step: a lint rule that was
already failing does not excuse a build the fix broke. Tests run with `CI=1`
so vitest, nx and most runners run once, and a jest script that asks for a
watch (`jest --watchAll`) gets `--watchAll=false`.

Only JSON and YAML config files are supported (`.depstorm.json`, `.depstormrc.yaml`, …).
Executable config is deliberately not loaded — see [Security model](#security-model).

Invalid values are rejected with an error rather than silently ignored, so a
typo like `"severityThreshold": "HIGH"` fails loudly instead of quietly
disabling fixes.

### Git flags

The flags build on each other; depstorm normalizes impossible combinations and
warns when it does.

| Setting     | Effect                                                       |
| ----------- | ------------------------------------------------------------ |
| `gitCommit` | Commit the manifest and lockfile after a verified fix         |
| `gitBranch` | Create an `audit-fix/<date>` branch first (implies commit)    |
| `gitPush`   | Push the branch to origin (implies commit)                    |
| `gitMerge`  | Merge the fix branch into `sourceBranch` (implies branch)     |
| `gitRelease`| Release after merging and pushing to a release branch (needs merge and push) |
| `gitPull`   | Fast-forward the current branch from upstream first (default on) |

`gitMerge` only ever merges a branch depstorm created, and only pushes the
result when `gitPush` is also enabled.

With `sourceBranch` set to `"current"`, depstorm fast-forwards the branch from
its upstream before fixing, so a fix is never built on a checkout another
machine has since pushed past. A branch that has **diverged** is skipped
rather than merged: reconciling it is a person's job, and a fix committed on
top could not be pushed anyway. A branch with no upstream is left as it is.

### Releases

A repository that ships versioned builds — a Tauri app whose installed copies
update themselves from GitHub releases, a package with tags — gets its fixes to
nobody from a bare push to `main`. With `gitRelease` on, once a fix is merged
and pushed to one of `releaseBranches`, depstorm:

1. bumps the **patch** version in every file that carries it — `package.json`,
   `tauri.conf.json`, the `[package]` of `Cargo.toml` and its own `Cargo.lock`
   entry (at the root or under `src-tauri/`) — refusing if they disagree;
2. commits `Release X.Y.Z`, tags `vX.Y.Z` (or `X.Y.Z`, matching the existing
   tags), and pushes the branch and the tag;
3. leaves publishing to a workflow triggered by that tag, or otherwise runs
   `gh release create --generate-notes`, and says so when neither exists.

A repository counts as having a release system only on evidence: semver tags,
or a workflow that runs on a pushed tag. A version field alone is not — every
`package.json` has one. A release is also refused when the branch is not
exactly what origin has, so local work never rides along with a tag, and when
the newest tag is already the head. A step that fails part-way is undone:
before the push, the commit, tag and edited files are all removed.

Git work is done **per repository, not per project**. Several discovered
projects can live in one repository — `repo/{api,web}/`, or a monorepo root
with its workspace members — and that repository is stashed, branched and
committed once, with every project's manifest and lockfile in the same commit.

### Ignoring advisories

Some advisories are consciously accepted: a dev-only transitive, or one with
no patch yet. Recording that beats turning the gate off.

```json
{
  "ignore": [
    {
      "package": "brace-expansion",
      "reason": "dev-only transitive, not reachable at runtime",
      "expires": "2026-12-31"
    },
    { "advisory": "GHSA-xxxx-xxxx-xxxx", "reason": "no patch published yet" }
  ]
}
```

Match on `package`, on `advisory` (a GHSA id, a CVE id, or a registry's
numeric id — read from the advisory URL), or on both. Two rules keep the list
honest:

- **`reason` is required.** A config with an undocumented suppression is
  rejected, not quietly accepted.
- **`expires` is inclusive and optional.** Past it, the rule stops suppressing
  and the advisory reappears — and the config load says which rules lapsed, so
  it does not happen silently.

npm also flags every package that is vulnerable only because it depends on a
vulnerable one. Those follow the advisory they inherit from: ignore `sprintf-js`
and the `roarr` → `global-agent` → `@electron/get` chain above it goes with it,
rather than being left behind as "breaking" fixes.

Suppressed advisories are excluded from every count and from `--fail-on`, but
they are still listed in both reports. A suppression nobody can see is
indistinguishable from a bug.

`--ignore <packages...>` covers one-off runs.

### Concurrency

`--concurrency <n>` processes several repositories at once. It applies only
when nothing writes to git — branching and stashing move `HEAD`, and
interleaved "stash these changes?" prompts would be unanswerable. Combine it
with `--dry-run` or `--no-git`; asking for it alongside git operations is
refused out loud rather than ignored.

## Pipeline Workflow

```
Discover projects
  → Detect package manager (npm/pnpm/yarn, yarn 1 vs Berry)
  → Find each project's git repository (may be an ancestor directory)
  → Group projects by repository — a repository is one unit of git work

For each repository:
  → For each project: run audit, parse, apply ignore rules
      → Audit failed? report it as UNKNOWN, never as clean
      → Optionally run SonarJS code quality checks
  → Decide which projects can be fixed
      (severity threshold, fixability, package manager, breaking-only fixes)
      → None? stop here — no branches, no stashing
  → Check the working tree is clean (prompt to stash; skip if unattended)
  → Pull the source branch (or fast-forward the current one),
    create audit-fix/<date>                                  ← once per repository
  → For each fixable project:
      → Back up package.json + lockfile
      → Apply audit fix, reinstall with --ignore-scripts
      → Too-fresh versions? swap for settled ones on the same major, or hold
      → Re-audit to confirm what was actually fixed
      → Verify: build → typecheck → test → tsc --noEmit
          → Fails → restore that project only, reinstall, report as reverted
  → Commit every surviving project's manifest and lockfile   ← one commit
      → gitPush  → push the fix branch
      → gitMerge → merge into the source branch (push only if gitPush)
      → gitRelease → on main/master with a release system: bump, tag, push
  → Return to the original branch, restore the stash
      → Conflicted pop? report it and fail the run

Generate report (console + JSON + HTML)
```

Ctrl+C at any point runs the same unwind the normal path does — branch, stash
and backups — and prints recovery commands for anything it could not finish.

## Security model

depstorm automates dependency changes, so it is worth being explicit about what
it executes and what it can write to.

**It runs code from the projects you point it at.**
`npm audit fix` and `npm install` execute dependency lifecycle scripts, and
build verification runs the project's own `build` script. Depstorm installs with
`--ignore-scripts` by default; `--allow-install-scripts` turns that off. Build
verification always runs project code — use `--no-build` for untrusted trees.
**Do not point depstorm at directories containing code you have not reviewed.**

**It does not load executable config.** Config discovery walks up from the
current directory, so supporting `depstorm.config.js` would mean an untrusted
repository could execute code just by being a parent directory. Only JSON and
YAML are read.

**It is conservative with your working tree.** Depstorm never runs
`git clean` and never reverts files it did not change — a failed fix restores
only `package.json` and the lockfile. A dirty working tree is stashed only with
your consent; unattended runs skip such projects unless `autoStash` is enabled.
Any stash it creates is tracked by commit SHA and popped by identity, so your
own stashes are never disturbed.

**It commits narrowly.** Only manifests and lockfiles are staged, and only for
the projects that actually produced a verified fix, so unrelated work in
progress cannot ride along into a fix commit.

**It cleans up when interrupted.** Ctrl+C runs the same unwind the normal path
does — remove backups, return to the original branch, pop the stash — bounded
by a short time budget so an interrupt always exits. Whatever it could not
finish is printed with the branch name, stash label and recovery commands. A
second Ctrl+C exits immediately.

**It reports a half-restored tree as a failure.** If popping your stash
conflicts, the working tree contains conflict markers. depstorm says so, keeps
the stash, and exits non-zero rather than reporting a successful run.

**It does not push without being told to.** Merging is local unless `gitPush`
is enabled. Auto-merging into a shared branch means unreviewed dependency
versions reach that branch and whatever CI runs on it — prefer pushing the fix
branch and opening a pull request.

**Upgrade research reads the network.** For fixes that need a new major it
runs `npm view` and fetches changelogs from `raw.githubusercontent.com` and
`api.github.com`. Package names and repository paths are sent; nothing from
your project is. `--no-research` turns it off.

**An assistant connected through `depstorm mcp` sees your project list.**
That means paths, branch names, commit subjects and advisories. It can run
audits (which run your package managers, as above) and `git fetch`, and edit
the watched-folder list. It can't change a project. Text from projects and the
registry reaches the model as data, and the server tells it so, but treat a
connected assistant as able to read anything the dashboard shows.

**Reports contain sensitive material.** JSON and HTML reports include absolute
paths, your project inventory, and build output that may echo environment
values. They are written with owner-only permissions; keep `audit-reports/`
out of version control. A relative `reportPath` in a config file is read from
that file's folder, so reports don't land in whichever repository you run
depstorm from. `--report` is still read from the current folder.

## Development

The repository is a pnpm workspace. The CLI is the root package (the one that
is published); `apps/desktop` is the Tauri app built on it.

```bash
pnpm install
pnpm run typecheck   # type-checks src/ and test/
pnpm test            # node:test via tsx — no test framework dependency
pnpm run test:watch
pnpm run build
```

### Tests

The suite covers the parts of depstorm that can damage a repository or
misreport a result:

| File                     | Covers                                                                 |
| ------------------------ | ---------------------------------------------------------------------- |
| `test/git.test.ts`       | Stash ownership, scoped reverts, scoped staging, merge/push separation |
| `test/config.test.ts`    | Config validation, report paths, git-flag normalization, timeouts      |
| `test/discover.test.ts`  | Workspace discovery, git-root detection, depth semantics, grouping     |
| `test/audit.test.ts`     | npm/pnpm/yarn/Berry parsing, breaking-fix accounting, audit failures   |
| `test/fix.test.ts`       | Fix eligibility rules, backup and restore of touched files             |
| `test/report.test.ts`    | Reverted-run accounting, `--fail-on`, HTML escaping and linking        |
| `test/ignore.test.ts`    | Advisory matching, expiry, recounting, ignore-rule validation          |
| `test/pipeline.test.ts`  | Repository-relative staging paths                                      |
| `test/cleanup.test.ts`   | Interrupt unwind ordering, failure isolation, the time budget          |
| `test/scheduler.test.ts` | Overlap prevention, cadence descriptions                               |
| `test/sonar.test.ts`     | Rule severity classification                                           |
| `test/overrides.test.ts` | Override drift detection, scoped-name parsing                          |
| `test/semaphore.test.ts` | Concurrency limits, result ordering, slot release on failure           |

The git tests run against throwaway repositories created under the OS temp
directory, with local `user.name`, `user.email` and `core.autocrlf` so results
don't depend on your global git config. Several assert the *absence* of the old
destructive behaviour — for example that an untracked file survives a revert
that `git clean -fd` would have deleted.

**`depstorm ui` listens on 127.0.0.1 only.** Every API call must carry a
random token that is written into the page when it is served, so another site
open in the same browser cannot read the status or start an audit. Requests
with a Host header other than `127.0.0.1`, `localhost` or `[::1]` on its own
port are refused, which stops DNS rebinding. The server answers for the
projects it discovered at start-up, plus folders added through **Add
folder**: the page sends ids, never paths, except when adding or removing a
folder, which must be a full path to an existing folder with a project in it.
Request bodies are capped at 16 KB. The page runs under a CSP of `default-src 'self'` and inserts all
project and advisory text as text, never as HTML.

## Known limitations

- **Yarn cannot be auto-fixed.** Yarn 1 has no non-interactive `audit fix`,
  and Yarn Berry has none either. Both are now audited accurately — Berry via
  `yarn npm audit` — but fixes must be applied manually.
- **Breaking fixes are reported, not applied.** An advisory whose only remedy
  is a semver-major upgrade is counted separately and named in the report with
  the command to run. depstorm will not bump a major for you.
- **The severity threshold is a trigger, not a filter.** It decides *whether*
  to run `audit fix`; the package manager then fixes everything it can,
  including lower-severity advisories.
- **Workspace members are not audited individually.** A package with no
  lockfile of its own resolves through its workspace root, so depstorm audits
  the root and reports the member as covered rather than running an audit that
  could only fail.
- **pnpm does not say whether a patch crosses a major.** Its audit lists the
  patched range but not whether reaching it means a new major of the package,
  so in `depstorm ui` an advisory like tar's (patched only in 8.x) reads
  "Patched release exists" rather than "Needs a new major". `run` still
  refuses to force the major; the upgrade research section is where that
  decision is made.
- **Override drift is reported, not pruned.** `pnpm audit --fix` appends an
  override entry every run and never removes superseded ones. depstorm names
  the packages that have stacked up; pruning them correctly needs semver range
  subsumption and a wrong answer breaks the lockfile, so that stays manual.
