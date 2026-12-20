# Worklog Test Suite

This directory contains comprehensive tests for the Worklog project using [Vitest](https://vitest.dev/).

## Running Tests

```bash
# Run all tests once
npm test

# Run tests in watch mode (auto-rerun on file changes)
npm run test:watch

# Run tests with coverage report
npm run test:coverage

# Generate per-test timings
npm run test:timings
# or
node ./scripts/test-timings.cjs
```

> **Canonical gate vs. bare vitest.** `npm test` runs the whole vitest suite
> (every `tests/` and `packages/` test file). The *canonical* full suite that
> the implement/test gates and the ship release use is declared in
> `.pi/test-config.json` (`suiteCommands`): a leading
> `npm --silent run typecheck`, then `npm --silent test -- tests`,
> `npm --silent test -- packages/shared` and
> `npm --silent test -- packages/tui/extensions`. The `tests` umbrella executes
> every `tests/` file since WL-0MVG4FF9200346NR widened it from `tests/cli` +
> `tests/unit`; `packages/shared` and `packages/tui/extensions` were added by
> WL-0MVODOJWB004G03J. `packages/herdr` **tests** stay a separate, opt-in
> profile (producer decision WL-0MVFZVIA50062TJ8), while `packages/herdr`
> **types** are gated by the typecheck (WL-0MWKQ51G0006F3KV). See
> [docs/dev/test-suite-baseline.md](../docs/dev/test-suite-baseline.md#test-gates)
> for the gate reference, coverage table and measured runtimes.

> **Shared-build precondition.** Tests import `@worklog/shared` from
> `packages/shared/dist` — gitignored build output — so a run whose build
> predates `packages/shared/src` would exercise stale shared code and report
> phantom failures. A once-per-run `globalSetup` (`tests/global-setup.ts`,
> wired in `vitest.config.ts`) aborts before any test file with one message
> naming the resolved `packages/shared` directory, the artefact and source
> mtimes, and the remedy: `npm run build:shared` from that repository root. It
> never rebuilds for you. Fail-open: a checkout it cannot judge runs normally.
> See
> [docs/dev/pre-push-hook.md](../docs/dev/pre-push-hook.md#shared-build-precondition-for-full-suite-evidence-wl-0mw8g1x3v007cgae).

## Per-test timings

Use `npm run test:timings` (or `node ./scripts/test-timings.cjs`) to run Vitest with the JSON reporter and write `test-timings.json` at the repository root.

The report shape is intentionally small:

```json
{
  "generatedAt": "2026-05-21T12:00:00.000Z",
  "rows": [
    { "file": "tests/cli/status.test.ts", "title": "reports status output", "durationMs": 842 }
  ]
}
```

Use `durationMs` to find slow tests. As a rule of thumb, treat tests over 5s as candidates to refactor, mock more aggressively, or move to integration-only coverage.

```bash
cat test-timings.json | jq '.rows | sort_by(-.durationMs) | .[0:20]'
```

Related work:
- `WL-0MLLG2HTE1CJ71LZ` — parent epic for reducing test-suite runtime and preventing CI timeouts.
- `WL-0MLLHF9GX1VYY0H0` — direct child task that implements the collector and report under that epic.
- `WL-0MLIGVY450A3936K` — audit/precedent item used to validate the 5s threshold and output shape.

## Test Organization

Tests live under the top-level `tests/` directory:

- **`tests/`** — the test directory (this folder)

### Core unit tests (`tests/`)

- **`database.test.ts`, `database-dependencies-import.test.ts`, `database-transactional-import-next.test.ts`, `database-next-pipeline.test.ts`, `database-sort-audit-sync.test.ts`** — WorklogDatabase CRUD, queries, comments, parent-child relationships, dependency edges, import/upsert, `wl next` selection, sorting, caching, JSONL bootstrap/export and audit ordering (mechanically split from the original `database.test.ts`; WL-0MVOBP8MC0093Y7T)
- **`next-regression.test.ts`, `next-regression-escalation.test.ts`, `next-regression-stage-filters.test.ts`** — `wl next` regression scenarios (mechanically split from the original `next-regression.test.ts`; WL-0MVOBP8MC0093Y7T)
- **`jsonl.test.ts`** — JSONL import/export, backward compatibility, round-trip integrity
- **`sync.test.ts`** — Work item merging, field-level conflict resolution, tag/comment merging
- **`sync-worktree.test.ts`** — Git worktree sync scenarios
- **`config.test.ts`** — Configuration loading, defaults, validation, prefix management
- **`fts-search.test.ts`** — Full-text search across titles, descriptions, comments, tags
- **`sort-operations.test.ts`** — Sort index operations and rebalancing
- **`grouping.test.ts`** — Work item grouping logic
- **`file-lock.test.ts`** — File locking and concurrent access
- **`normalize-sqlite-bindings.test.ts`** — SQLite binding normalization
- **`plugin-loader.test.ts`** / **`plugin-integration.test.ts`** — Plugin discovery and loading
- **`github-*.test.ts`** — GitHub sync, push state, pre-filter, comments, deleted items, self-link, output

### CLI tests (`tests/cli/`)

- **`issue-management.test.ts`** — End-to-end create/update/delete/show workflows
- **`issue-status.test.ts`** — Status transitions
- **`status.test.ts`** — `wl status` command output
- **`team.test.ts`** — Team/sync CLI commands
- **`create-description-file.test.ts`** — `--description-file` flag
- **`init.test.ts`** — `wl init` workflow
- **`fresh-install.test.ts`** — Clean install scenario
- **`update-batch.test.ts`** — Batch update operations
- **`misc.test.ts`** — Miscellaneous CLI edge cases
- **`helpers-tree-rendering.test.ts`** — Tree display formatting
- **`action-opts-normalization.test.ts`** — Option normalization
- **`inproc-harness.test.ts`** / **`debug-inproc.test.ts`** — In-process test harness
- **`initialization-check.test.ts`** — Pre-init guard
- **`valid-json-output.test.ts`** — Comprehensive validation that every `--json` command emits pure, parseable JSON with no preamble text
- **`unlock.test.ts`** — Lock file removal
- **`git-mock-roundtrip.test.ts`** — Git mock for sync tests
- **`github-*.test.ts`** — GitHub push/filter CLI tests

### TUI tests (`tests/tui/`)

- **`tui-state.test.ts`** / **`state.test.ts`** — TUI state management
- **`controller.test.ts`** — TUI controller logic
- **`layout.test.ts`** — Layout rendering
- **`filter.test.ts`** — Item filtering
- **`move-mode.test.ts`** — Move/reparent mode
- **`autocomplete.test.ts`** / **`autocomplete-widget.test.ts`** — Autocomplete
- **`agent-*.test.ts`** — Agent integration, prompt, sessions, layout
- **`persistence*.test.ts`** — TUI persistence
- **`focus-cycling-integration.test.ts`** — Focus cycling
- **`widget-create-destroy*.test.ts`** — Widget lifecycle
- **`status-stage-validation.test.ts`** — Status/stage rule enforcement in TUI
- **`tui-update-dialog.test.ts`** — Update dialog
- **`tui-mouse-guard.test.ts`** — Mouse event handling
- **`shutdown-flow.test.ts`** / **`event-cleanup.test.ts`** — Cleanup on exit
- **`next-dialog-wrap.test.ts`** — Next dialog wrapping

### Additional tests (migrated from the former `test/`)

- **`doctor-dependency-check.test.ts`** / **`doctor-status-stage.test.ts`** / **`doctor-podcast-scripts.test.ts`** — `wl doctor` checks
- **`comment-update.test.ts`** — Comment update operations
- **`sync-audit-results.test.ts`** — Audit-results export/import and merge
- **`cli/throttler-stats.test.ts`** — GitHub throttler stats counters

### Icons test layering

The icon system intentionally has three same-named `icons.test.ts` files at
different layers — they are not duplicates:

- **`tests/unit/icons.test.ts`** — unit tests for the CLI icon vocabulary in
  `src/theme.ts` (a distinct module from `@worklog/shared/icons`).
- **`tests/herdr/icons.test.ts`** — herdr display integration tests for the
  shared `@worklog/shared/icons` functions (status/stage/priority/audit/epic/
  risk/effort icons, `stageColor`, general
  `getIconPrefix`).
- **`packages/herdr/src/icons.test.ts`** — herdr package unit tests for the
  shared `@worklog/shared/icons` `iconsEnabled` flag, fixed-width agent-slot
  alignment, and audit-freshness rendering.

The verbatim `iconsEnabled` block that was duplicated between the two herdr
files was removed from `tests/herdr/icons.test.ts` (kept in
`packages/herdr/src/icons.test.ts`).

## Test Coverage

Current test coverage: **894 tests passing, 0 skipped** across 82 test files.

## Test Utilities

The `test-utils.ts` file provides shared utilities for tests:

- `createTempDir()` - Creates a temporary directory for test isolation
- `cleanupTempDir(dir)` - Cleans up temporary directories after tests
- `createTempJsonlPath(dir)` - Generates a temp path for JSONL files
- `createTempDbPath(dir)` - Generates a temp path for database files
- `wait(ms)` - Async delay utility

## Writing New Tests

### Example Test Structure

```typescript
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createTempDir, cleanupTempDir } from './test-utils.js';

describe('MyFeature', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
    // Setup code
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('should do something', () => {
    // Test code
    expect(result).toBe(expected);
  });
});
```

### Best Practices

1. **Isolate tests** - Each test should be independent and use temp directories
2. **Clean up** - Always clean up temp files and directories in `afterEach`
3. **Descriptive names** - Test names should clearly describe what is being tested
4. **Arrange-Act-Assert** - Structure tests with clear setup, execution, and verification phases
5. **Test edge cases** - Include tests for error conditions and boundary cases

### Environment isolation (`WL_WORKLOG_DIR`)

Driven agent sessions export `WL_WORKLOG_DIR` pointing at the real store.
Because the CLI resolves its store as **flag > env > cwd**
(`src/worklog-paths.ts`), an inherited variable would redirect test-spawned
`create`/`next` calls away from the test's temp directory and into the live
store (`WL-0MXPCY8XU005ELFX`, incident `WL-0MXRPAUFW008TVN0`).

The store pointer is scrubbed at two independent layers, mirroring the
`GIT_*` repository-override precedent (`WL-0MVWRR4GD001M9LA`):

1. **Suite-wide** (`tests/setup-tests.ts`): every entry in the store-pointer
   set is deleted once, before any test file runs, so even a direct
   `vitest run` / `npm test` from a driven session is hermetic.
2. **Per invocation** (`tests/cli/cli-helpers.ts` and `tests/cli/git-helpers.ts`):
   `execAsync` scrubs the set from both execution paths (the subprocess
   environment copy and the in-process `runInProcess` call, temporarily
   deleting and then restoring `process.env`), `execWithInput` scrubs the
   ambient environment of every command it spawns, and `fixtureGitEnv()`
   scrubs the same list from every fixture git environment.

The shared TypeScript list `STORE_POINTER_ENV_VARS`
(`tests/cli/store-pointer-env.ts`, re-exported by `git-helpers.ts`) mirrors the
agent-framework constant `skill/shared/store_pointer_env.py::STORE_POINTER_ENV_VARS`
— currently the sole entry `WL_WORKLOG_DIR` (recorded assumption); a future
entry must be added to it and to `tests/setup-tests.ts` together. If a test
needs a specific store, it should either pass `--worklog-dir <path>` explicitly
(the flag wins) or use `execWithInput` with an explicit `options.env`.

Both repo-side layers sit under the **runner-side** scrub: the test skill's
suite-command env builder (`test_runner.subprocess_env_with_scrubbed_overrides`
→ `run_tests._suite_command_env`) calls
`skill/shared/store_pointer_env.py::scrub_store_pointers()`
(SA-0MXPLVKQA000GLNA) on every test subprocess environment. The suite-wide and
per-invocation scrubs are defence-in-depth for callers that bypass the runner
(a direct `vitest run` / `npm test` from a driven session).

The pointer scrub is only one of the two leaks. The other is closed by the
**harness-side store sandbox** (`WL-0MXRPB8QK000WMKX`): `tests/cli/cli-bundle.ts`
(spawn path) and `tests/cli/cli-inproc.ts` (in-process path) are the central
choke points that pin every fixture `wl` invocation to a sandbox store via
`tests/cli/store-sandbox.ts` (`CLI_STORE_SANDBOX_DEFAULT` /
`INPROC_STORE_SANDBOX_DEFAULT` both `true`), failing loudly when an invocation
would resolve the repository's real `.worklog` — including a cwd inside a
managed worktree, where `resolveWorklogDir()`'s deliberate worktree → main-store
rule applies (product behaviour, unchanged). The auditable `OPT_OUT_FILES` list
lives in `tests/unit/cli-store-sandbox-guard.ts`; see
`docs/dev/worktree-isolation.md` § Fixture-sandbox invariant for the full
contract and diagnostics.

The regression guards live in `tests/cli/worklog-dir-env-isolation.test.ts`,
`tests/cli/store-pointer-leak.test.ts`,
`tests/cli/worktree-bundle-store-isolation.test.ts`,
`tests/cli/cli-store-sandbox.test.ts` and
`tests/unit/no-unsandboxed-cli-store.test.ts`.

## Continuous Integration

Tests run automatically on:
- Pull requests
- Pushes to main branch
- Manual workflow dispatch

## Known Issues

None at this time. All 894 tests pass with 0 skipped.

## Future Improvements

- Add API endpoint integration tests
- Increase code coverage measurement
- Add mutation testing

## Long-running / Gated Tests

Some tests in this repository are intentionally long-running (load or simulation tests) and are gated so they do not run in CI by default. The gating mechanism is implemented in `tests/test-utils.ts`:

- Wrapper helpers: `describeLong(name, fn)` and `itLong(name, fn)` – these skip the suite/test unless the environment variable `WL_RUN_LONG_TESTS` is set to `true`.
- Naming convention: long tests often use the `.long.test.ts` filename suffix (for discoverability), but the gate is enforced by the helper functions above.

How to run long or gated tests locally:

- Run all tests but skip long tests (default CI behaviour):
  - `npm test`

- Run the full test-suite including long tests:
  - `WL_RUN_LONG_TESTS=true npm test`

- Run only the long tests (by filename pattern):
  - `WL_RUN_LONG_TESTS=true npx vitest run "tests/**/*.long.test.ts"`

- Run a single long test file:
  - `WL_RUN_LONG_TESTS=true npx vitest run tests/github-sync-load.long.test.ts`

Running subsets of tests

- Run unit tests only (tests under `tests/`):
  - `npx vitest run tests`

## E2E Tests

End-to-end tests exercise the real `wl` CLI and verify agent-driven flows:

```bash
# Run all E2E tests
npx vitest run tests
```

The Pi-based TUI E2E tests (`tests/e2e/headless-tui.test.ts` — built-CLI
`wl list`/`next`/`show` smoke tests, and `tests/e2e/agent-flow.test.ts` —
chat-pane/action-palette routing) were removed together with the TUI; work
item browsing now lives in the Herdr plugin (`packages/herdr/`).

Guidance for authors

- Mark legitimately long simulations with the `describeLong` / `itLong` helpers from `tests/test-utils.ts`. This ensures CI remains fast and reliable while still allowing engineers to run exhaustive load simulations locally when needed.
- Keep long tests deterministic: use injectable clocks, network stubs, and spies rather than real external services.
- Prefer splitting long integration/load tests into separate files (or `.long.test.ts` suffix) so they are easy to find and run.

Example

```ts
import { describeLong, itLong } from './test-utils.ts';

describeLong('github-sync long load simulations (gated)', () => {
  itLong('schedules many calls through throttler under simulated load', async () => {
    // ...long-running simulation here
  });
});
```
