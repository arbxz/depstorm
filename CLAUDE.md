# depstorm: working rules

depstorm is how dependency maintenance runs across arbxz's projects. These
rules apply to anyone, person or agent, running it or changing it.

## 1. Fix gaps in depstorm itself

When a run across the projects shows depstorm doing the wrong thing, or not
covering something a project needs, change depstorm so the next run handles
it. A fix done by hand in one project is not a fix: do it here too, in the
same session.

- Reproduce the real case first, as a test that fails before the change.
  Name the project and date in the test or the code comment, as the existing
  ones do ("arbxz, 2026-12-04: …").
- Then replay the run that went wrong (a detached worktree at the old tag,
  git operations off) and check the outcome before committing.
- Keep the change general. If one project needs an exception, make it a
  config option, not a special case in the code.

Examples so far: the release step refusing untracked files (2026-12-03), and
overrides forcing a new major such as tar 7 → 8 under the Sanity CLI
(2026-12-04).

## 2. Retrieve before deciding about a package

Every decision about a package (upgrade it, override it, hold it back, ignore
an advisory) rests on sources retrieved for that decision, never on memory of
how the package used to work:

- **The advisory**: its affected and patched ranges, and the path to it in
  this tree (`pnpm why <pkg>`).
- **The release notes or changelog** for every version the change crosses,
  read from the package's own repository. A major means reading its breaking
  changes.
- **The code that calls it**: grep the dependent package's installed `dist`
  for imports of it, and check the call shapes against those breaking
  changes. A passing build proves nothing about code the build never runs.
- **The registry**: publish dates (the cooldown), `engines.node`, and whether
  the dependent has released a version that accepts the fix.

depstorm does the first three itself for fixes that need a new major (see
"Upgrade research" in the README): read its 🔬 section before deciding, and
check anything listed under "Not retrieved" by hand.

Cite what was retrieved in the commit message: the advisory id, the release
note that mattered, the call site that was checked. When the sources can't be
retrieved, say so and leave the decision to the owner.

## Checks

`pnpm run typecheck`, `pnpm test` and `pnpm run build` must pass before a
commit. Node 24 is the target (`engines.node` is `>=22.18`).

When `apps/desktop` changes, `cargo test` in `apps/desktop/src-tauri` must
pass too, and `pnpm desktop` must start and show the dashboard. A change to
the CLI or `ui/` reaches the app through `pnpm run bundle`: check the bundled
CLI still starts (`node apps/desktop/src-tauri/runtime/cli/index.mjs ui`).

The pre-push hook in `.githooks/` runs these checks, and `pnpm install` turns
it on. On a push that touches `apps/desktop`, it also runs the bundle and
`cargo test`. On a push to `main`, it checks that the version went up. CI
(`.github/workflows/ci.yml`) runs the same checks, plus Lighthouse on the
dashboard (`pnpm run lighthouse`, budgets in `lighthouserc.json`).

## Practices

arbxz's standards apply here: load the `arbxz-practices` skill when a phase
ends and before pushing to `main`. Every push to `main` raises the version in
all five version files: `package.json`, `apps/desktop/package.json`,
`tauri.conf.json`, `Cargo.toml` and the app's entry in `Cargo.lock`.
