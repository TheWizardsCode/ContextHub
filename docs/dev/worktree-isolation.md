# Worktree isolation

Two independent mechanisms keep work confined to the right tree. This page
documents both, and the guards that depend on them.

| Mechanism | Lives in | Isolates |
|---|---|---|
| Implementation worktrees | `implement` skill (`implement.py start`) | An agent's edits, build output and commits from the main checkout |
| Sync temp worktrees | `src/sync/worktree.ts` | A single `wl sync` push/pull from the project working tree |

## 1. Implementation worktrees (agent-side)

Every implementation runs in a linked worktree forked from `dev`:

```
.worklog/worktrees/wl-<work-item-id>-<slug>
```

Rules (enforced by the `implement` skill, not advisory):

- **All edits, builds, commits and pushes happen inside that worktree.** The
  main checkout is only ever a source of `.worklog` data.
- **`cwd` is not sufficient evidence.** Before the first write, assert the
  tree you are operating in:
  ```bash
  test "$(git rev-parse --show-toplevel)" = "$(pwd)"   # or $IMPLEMENT_WORKTREE_PATH
  ```
  An absolute path under the main checkout writes outside the worktree even
  when `cwd` looks correct. `implement.py finish` refuses to finish when it
  detects changes outside the worktree.
- **`wl` reads the main checkout's store.** Run it worktree-safely as
  `wl --worklog-dir <main-checkout>/.worklog …`; never `cd` to the main
  checkout to edit.
- **`node_modules` is a managed link farm, not an install.** `implement.py
  start` materialises a worktree-local `node_modules` — one symlink per
  main-checkout entry, real scope directories (`@types`, `@worklog`, …) holding
  per-package symlinks, and every workspace package consumed by path
  (`@worklog/shared`) overridden to the **worktree's own** `packages/*`. Do not
  run `npm install` in a worktree — an install replaces the farm with a
  divergent real dependency tree. The sanctioned refresh path is re-running
  `implement.py start <work-item-id>` (idempotent reconciliation; there is no
  separate refresh subcommand).
- **The worktree is disposable.** After a successful push it is removed
  (`git worktree remove … && git worktree prune`); the commits live on `dev`.

A driven child session (`implement.py drive`) gets its own worktree and must
assert `git rev-parse --show-toplevel` equals `$IMPLEMENT_WORKTREE_PATH`. The
parent phase fails closed when a child's work lands in the main checkout.

## 2. Sync temp worktrees (runtime)

`withTempWorktree(repoRootPath, target, run, { forceOrphan? })` in
`src/sync/worktree.ts` materialises the data-ref work for one sync operation:

- Creates `.worklog/tmp-worktree-*/wt` via `git worktree add --detach`.
- **Base ref** is the fetched remote-tracking ref when the target ref exists,
  otherwise local `HEAD` (the first-sync orphan path).
- **`forceOrphan: true`** (ref rewrite only) skips the fetch entirely and
  builds from `HEAD`, so a polluted remote ref is never re-imported. The
  rewrite path then force-pushes a fresh orphan commit over it.
- On an unborn repository, the cryptic `git worktree add` failure is
  translated into an actionable message (create an initial commit, or use
  `wl sync --no-push`).
- The callback runs inside `withinWorktreeContext(worktreePath)`, so any child
  process spawned there is registered with the process-lifecycle module.

Teardown is unconditional, in a `finally`, and best-effort at every step:

1. `killProcessesForWorktree(worktreePath)` — kill tracked processes **before**
   removing the tree, so nothing is orphaned.
2. `git worktree remove --force` — drop the worktree registration.
3. `fs.rmSync(tmpRoot, …)` — remove the temp directory.

None of the cleanup steps can mask the callback's own result; a failing
cleanup step is swallowed deliberately.

### Environment hygiene

A git hook exports `GIT_DIR`, `GIT_WORK_TREE` and `GIT_INDEX_FILE` into its
children. Those variables would point every child `git` command — including
the ones running inside the temp worktree — at the wrong repository.
`sanitizeGitEnv()` in `src/sync/git-exec.ts` strips all three before every
sync child process runs, and it is the single place that does so.

**Test-fixture layer (defence-in-depth, WL-0MVWRR4GD001M9LA).** The finish
gate (SA-0MVQHVGFR006W8LG) exports a temporary `GIT_INDEX_FILE` into the
suite it runs: `implement.py finish` stages the would-be-commit tree into a
throwaway index and requires that index to be byte-identical after the suite
(`index_unchanged`) for the verdict to describe the tree it tested. A test
fixture that spawns `git` with a spread of `process.env` inherits that
override, so its `git add`/`git commit` write into the *gate's* index instead
of the fixture's own repository — the gate then refuses the run as
unattributable ("gate evidence invalid: the temporary index changed while the
suite ran"). Two layers keep this from happening:

1. *Suite-wide:* `tests/setup-tests.ts` deletes the repository-override
   variables once, before any test file runs (WL-0MVVWRPRO006IQ61).
2. *Per fixture:* every fixture git invocation goes through the shared
   `fixtureGitEnv()` helper in `tests/cli/git-helpers.ts`, which scrubs the
   same list (plus `GIT_INDEX_FILE`) on every call and keeps the real git
   reachable by dropping the test mock-bin from `PATH`. A test that sets an
   override *after* suite setup (a deliberate-leak regression) still cannot
   hand it to a fixture command; the no-non-hermetic-fixtures invariant is
   enforced by `tests/cli/fixture-git-env.test.ts`. Mirrors
   `skill/shared/git_sandbox.py::fixture_git_env()`.

**Worklog-store pinning in fixtures (WL-0MXTGZ2ZH003WHSI, WL-0MXRPB56O005N6R3).** `WL_WORKLOG_DIR`
is honoured above cwd discovery, so a fixture that creates work items must pin
its store explicitly (`--worklog-dir <tempDir>/.worklog`) instead of relying on
cwd or the inherited environment. The store-pointer set
(`STORE_POINTER_ENV_VARS`, mirroring the agent-framework
`skill/shared/store_pointer_env.py::STORE_POINTER_ENV_VARS`) is additionally
scrubbed at two layers, like the `GIT_*` overrides above: suite-wide in
`tests/setup-tests.ts` (so a direct `vitest run` from a driven session is
hermetic, WL-0MXRPAUFW008TVN0) and per invocation in
`tests/cli/cli-helpers.ts` (`execAsync` on both execution paths, and
`execWithInput`'s ambient environment) and `tests/cli/git-helpers.ts`
(`fixtureGitEnv()`). The implement-tier fixture
(`packages/herdr/src/implement-tier-blocked-exclusion.test.ts`) pins every
invocation and carries a regression test that points `WL_WORKLOG_DIR` at a
sentinel store.

## Module resolution in a worktree

A worktree has no dependency tree of its own: `implement.py start` materialises
a worktree-local `node_modules` **link farm** (see below), so a worktree test
resolves dependency packages through the main checkout's tree but resolves
path-consumed workspace packages (`@worklog/shared`, whose entry points are
*gitignored build output* rather than source) against the **worktree's own**
`packages/*`.

### Resolution order

Resolving `@worklog/shared/<entry>` from inside a worktree walks these steps,
in this order:

| # | Step | Resolves into |
|---|---|---|
| 1 | `node_modules` lookup — `<worktree>/node_modules`, a real directory (the link farm) | **worktree** (dependency packages via farm links into `<main>/node_modules`) |
| 2 | `node_modules/@worklog/shared` — a farm link to the **worktree's own** `packages/shared` | **worktree** |
| 3 | `packages/shared` — the package directory that link points at | **worktree** |
| 4 | `packages/shared/package.json` `main` / `exports` (`./dist/*.js`) | **worktree** |
| 5 | `packages/shared/dist/<entry>.js` — the `tsc` build output | **worktree** |

Every step resolves into the worktree: a `packages/shared` edit — and the
build run in the worktree, which writes `<worktree>/packages/shared/dist` — **is**
what the worktree's own build/test gate consumes. Only the farm's
non-workspace links (dependency packages) resolve into the main checkout's
`node_modules`; the workspace source never does.

Confirm which tree a resolution lands in, from inside the worktree:

```bash
readlink -f node_modules/@worklog/shared
# → /home/…/ContextHub/.worklog/worktrees/wl-<id>-<slug>/packages/shared  (the worktree)
node --input-type=module -e \
  "console.log(import.meta.resolve('@worklog/shared/worklog-paths'))"
# → file:///home/…/ContextHub/.worklog/worktrees/wl-<id>-<slug>/packages/shared/dist/worklog-paths.js
```

### The link farm (shipped)

`implement.py start` materialises the worktree-local `node_modules` link farm
(`_materialise_link_farm` / `_reconcile_link_farm`, shipped by `SA-0MVMZBJGT00718ZO`):

- `<worktree>/node_modules` is a **real directory**, not a symlink. Each of the
  main checkout's entries is linked in individually — `.bin` as a whole
  directory, and every other package as its own symlink.
- Each scope (`@types`, `@worklog`, …) is a real directory holding one symlink
  per scoped package.
- For every workspace package the main checkout consumes by path
  (`@worklog/shared` here), the farm link points at the **worktree's own**
  package directory instead of the main checkout's.
- The farm never descends into a dependency tree, never installs anything and
  never writes through the farm. Migration from the old whole-directory symlink
  is automatic; a real `node_modules` the helper did not create is preserved.

**Refresh path.** `implement.py start <work-item-id>` is the sanctioned refresh:
reconciliation is idempotent and there is no separate refresh subcommand. It is
the only sanctioned alternative to `npm install` in a worktree, and the fix when
the main checkout's dependency set changes.

**Degradation.** A repository with no workspace package consumed by path keeps
the previous whole-directory `node_modules` symlink.

**Verification.** `implement.py start`'s JSON report carries
`shared_resolution_ok: true` with a `shared_resolution` block (`expected_root`
and `resolved_root` both equal `<worktree>/packages/shared`); `readlink -f
node_modules/@worklog/shared` confirms the same from the shell.

### The stale-`dist` failure signature

**Before the farm shipped** (`SA-0MVMZBJGT00718ZO`), a `packages/shared` edit in
the worktree — and a build run in the worktree, which wrote
`<worktree>/packages/shared/dist` — was **invisible** to every consumer of
`@worklog/shared`: the whole-directory `node_modules` symlink resolved the main
checkout's package and the main checkout's build. The canonical instance is the
persist write-detection tests (`tests/unit/persist-write-detection.test.ts`,
WL-0MVK6S4HM005GBCO): the change-detection spies were "never called" because
the CLI wrapper resolved a `dist/` built before the differential-persist change
(WL-0MVM9E3SV003III0).

**Post-farm, the same symptom means a broken or stale farm.** "Worktree shared
edits invisible to the gate" now only happens when the farm is missing, wrong
or stale — visible as a `shared_resolution_ok: false` / `shared_resolution`
report whose `resolved_root` is the main checkout (or `null`), or a
`readlink -f node_modules/@worklog/shared` that lands outside the worktree. The
fix is the **refresh step**: re-run `implement.py start <work-item-id>` to
reconcile the farm, then rebuild (`npm run build`). `implement.py finish`
hard-fails the shared-resolution check when the change set touches the shared
source and the farm does not resolve it locally.

- **Correct diagnosis:** check `shared_resolution_ok` / `readlink` first; a
  broken or stale farm is fixed by the refresh step, never by weakening the
  test. Once the farm resolves correctly, a red is a genuine behaviour finding.
- **Wrong diagnosis:** weakening, skipping or "fixing" the test. A red caused
  by a resolution artefact says nothing about the assertion, so editing the
  test removes the signal without the change ever being verified.

See [`wl-shared-dist-diagnostic.md`](./wl-shared-dist-diagnostic.md) for the
`wl` startup preflight that names the same missing-`dist` state, and
[`implement-worktree-node-modules-verification.md`](./implement-worktree-node-modules-verification.md)
for the end-to-end verification of the worktree `node_modules` (pre-farm and
farm eras).

#### The test run checks this for you (WL-0MW8G1X3V007CGAE)

Agent shells are not the only consumer that can be fooled by a stale build: a
test run that resolves an out-of-date `packages/shared/dist` exercises old
shared code and reports phantom failures. Vitest therefore runs a
once-per-invocation `globalSetup` (`tests/global-setup.ts`) that compares the
**resolved** `dist/worklog-paths.js` mtime with the newest build input under the
**resolved** `packages/shared/src` and aborts before any test file with one
message naming that directory, both mtimes and
`cd <repo root> && npm run build:shared`.

For worktree work that means: a run in a farmed worktree judges the worktree's
own build (so `npm run build` in the worktree is the precondition), and a run
whose farm link points at the main checkout judges — and names — the main
checkout's build instead of wrongly blaming the worktree. The trade-off (mtime
is a heuristic; content hashing is out of scope) and the full contract are in
[test-suite-baseline.md](./test-suite-baseline.md#shared-workspace-build-guarded-not-remembered-wl-0mw8g1x3v007cgae)
and
[pre-push-hook.md](./pre-push-hook.md#shared-build-precondition-for-full-suite-evidence-wl-0mw8g1x3v007cgae).

### Constraints

- **Never run `npm install` in a worktree.** `<worktree>/node_modules` is a
  fully managed link farm: an install would replace the farm with a divergent
  real dependency tree (and, through the farm's main-checkout links, could
  write the dependency tree every other tree on the host resolves). The
  sanctioned refresh is `implement.py start <work-item-id>`. The live statement
  of the rule is in
  [§1 Implementation worktrees](#1-implementation-worktrees-agent-side).
- **Never write through `node_modules`.** Non-workspace farm links point into
  the main checkout's `node_modules`, so a write through them edits the main
  checkout — not your worktree — and corrupts the dependency tree every other
  session builds against. The `@worklog/shared` link points at the worktree's
  own `packages/shared`, but edits still belong in the tracked source
  (`packages/shared/src/…`), never through the farm. Same live statement:
  [§1 Implementation worktrees](#1-implementation-worktrees-agent-side).

### Vendored package `node_modules` are not provisioned

A **fresh `git worktree`** has no dependency tree anywhere: `node_modules` is
gitignored at every level, including a **vendored package's** own tree under
`.pi/packages/<name>/node_modules`. Two provisioning paths differ:

| Worktree origin | Root `node_modules` | Nested `.pi/packages/*/node_modules` |
|---|---|---|
| `implement.py start` | link farm from the main checkout | symlinked when present in the main checkout |
| audit runner execution worktree (`_create_execution_worktree`) | repo-root `node_modules` symlink only | **not provisioned** |

So a **bare audit worktree** can carry the *tracked* files of a vendored
package (its `.js` sources are committed) while its *npm dependencies* are
absent. Node-dependent code that transitively imports a vendored npm package
then fails to load — e.g. ContentCreator's `scripts/rebuild_wiki_meta.mjs`
imports the vendored `metadata.js`, which imports
`mdast-util-from-markdown`; that package lives only in
`.pi/packages/pi-llm-wiki-manual/node_modules`, so the import throws in a bare
worktree even though every tracked `.js` file is present.

**Gate node-dependent tests on the dependency, not on file presence.** A
`skipif` that checks only for a `node` binary and tracked `.js` files will not
skip when the dependencies are missing — it will run and fail, and the audit
runner then mints a phantom `test-failure` item. Probe the exact transitive
dependency instead, relative to the vendored package base the code uses. The
canonical example is ContentCreator's `tests/test_rebuild_wiki_meta.py`
(WL-0MWZIF2W40092R5V): its `requires_node` gate walks `node_modules` up from
the vendored `.../llm-wiki/lib` base looking for `mdast-util-from-markdown`, so
the tests **skip** in a bare worktree and still **run** in a provisioned
checkout — a broad "any `node_modules`" probe would over-skip and mask a real
vendored regression.

**Remedy without `npm install`.** Do not install inside a worktree (see
[Constraints](#constraints)). Install in the **main checkout** so the nested
`.pi/packages/*/node_modules` exists; `implement.py start` then symlinks it
into the worktree. Audit execution worktrees never provision it, which is why
the dependency-aware skip gate — not provisioning — is the durable fix for
tests.

## Guards that depend on isolation

Both hooks below no-op inside an isolated tree, because syncing from a tree
that has no local `.worklog` (or is mid-push) would either fail or recurse:

- **Temp worktree:** the hook skips when `PWD` matches `*tmp-worktree-*`.
- **Linked worktree:** the hook skips when `git rev-parse --git-dir` differs
  from `git rev-parse --git-common-dir` (a worktree has a different git dir
  but shares the common dir).

The same checks exist in `.githooks/pre-push`, `.githooks/post-checkout`,
`.githooks/worklog-post-pull`, in the hook content generated by
`src/commands/init.hooks.ts`, and in the canonical hook content in
`src/doctor/hook-upgrade.ts`.

## Main-checkout deletions: detection and recovery

The isolation rules above protect a *run's own* tree, but a concurrent
worktree-scoped run can still delete files from the **main checkout** — the
`packages/shared` wipe of 2026-10-31 (WL-0MVWK20DK004TQZM) broke `wl`
machine-wide for ~35 minutes while the overlapping finish run's guard never
verified (`verifies: []` — it aborted at the test gate). Two scripts cover
that gap, both resolving the **main** checkout even when invoked from a
linked worktree (`git worktree list --porcelain` first entry):

- **`scripts/check-main-checkout.sh`** — read-only integrity check: exit 1
  naming every tracked-file deletion in the main checkout plus the live
  worktree list as concurrent-actor evidence; `--work-item <id>` also records
  the report through `wl comment add` so it survives an aborted finish run;
  `--json` for machine use. Regression-tested in
  `tests/scripts/check-main-checkout.test.ts` (clean pass, one deletion,
  worktree-invoked, untracked ignored, wl-broken still fails).
- **`scripts/repair-shared-package.sh`** — one-command recovery: restores the
  **deleted** tracked files under `packages/shared/` from `HEAD` (per path,
  never stash/reset/clean, never clobbering modified-but-present files), then
  rebuilds via `npm run build:shared` and verifies
  `packages/shared/dist/worklog-paths.js`. Idempotent; smoke-tested in
  `tests/scripts/repair-shared-package.test.ts`.

See `docs/dev/wl-shared-dist-diagnostic.md` for the `wl` diagnostic that fires
on the same state.

## Repo-wide filesystem walks and concurrent worktree churn

Implementation worktrees live *inside* the main checkout
(`.worklog/worktrees/wl-<id>-<slug>`), so they are created and pruned while
other tests, builds and editors are mutating the same tree. A test that walks
the whole checkout therefore races the filesystem: a path listed by
`readdirSync` can be gone by the time it is `stat`ed or read, and a
hand-rolled `readdir` → `statSync` → `readFileSync` walk crashes with `ENOENT`
on a healthy tree (WL-0MVSLXT79008D4X6 — the icons repo-wide import guard
failing while a sibling `implement.py finish` removed its worktree).

Rules for repo-wide guard tests:

- Walk through `tests/helpers/repo-file-walk.ts` (`walkRepoSourceFiles`)
rather than re-implementing the traversal. It never enters `node_modules`,
`dist`, `.git`, `.worklog` or `coverage`, never follows symlinks, skips
entries that vanish mid-walk (`ENOENT`/`ENOTDIR`) and rethrows any other
error so a genuine filesystem problem still fails the guard.
- Never assert on files that another agent may be mutating; prefer the
reader-visitor API so the checked content and its path stay together.

The walker's own contract is pinned by `tests/unit/repo-file-walk.test.ts`
(vanishing directory, vanishing file, symlinks, exclusions, and error
propagation).

## Tests

| Behaviour | Test |
|---|---|
| Temp-worktree branch handling, target validation, hook guards, `GIT_DIR` leak | `tests/sync-worktree.test.ts` |
| Rewrite/force-push against a real polluted remote | `tests/rewrite-and-force-push.test.ts` |
| Hermetic fixture git env (fixtureGitEnv) + no non-hermetic fixtures invariant | `tests/cli/fixture-git-env.test.ts` |
| Sync-family layering, size ceiling and frozen barrel surface | `tests/sync/split-guard.test.ts` |
| Race-tolerant repo-wide walker (concurrent worktree churn) | `tests/unit/repo-file-walk.test.ts` |
| Icons repo-wide import guard (uses the walker) | `tests/unit/icons.test.ts` |
