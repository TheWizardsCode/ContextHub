# Worklog Architecture

## Overview

Worklog uses a hybrid architecture with **SQLite as the runtime source of truth** and **Git as the persistent storage**, with JSONL serving as an ephemeral transport format for synchronization.

## Architecture Principles

### 1. SQLite = Runtime Source of Truth
- All reads and writes happen against SQLite
- SQLite provides ACID guarantees and fast queries
- Full-text search is implemented via SQLite FTS5
- No runtime dependency on JSONL files

### 2. Git = Persistent Storage
- Git repositories store the canonical data
- Enables collaboration across teams
- Provides version history and audit trail
- Branch-based workflows for data isolation

### 3. JSONL = Ephemeral Transport Format
- JSONL files exist only during sync operations
- Created on-demand for push operations (export → push → delete)
- Fetched temporarily for pull operations (fetch → import → delete)
- Never persists locally beyond the sync window (typically seconds)

## Benefits

### TUI Responsiveness
- Eliminates synchronous export operations after every write
- No more UI freezing during database operations
- Performance independent of data size

### Clean Working Directory
- No persistent JSONL files cluttering the workspace
- `grep` and search tools don't match JSONL data
- Agents and developers work with SQLite exclusively

### Data Integrity
- ACID transactions via SQLite
- Atomic Git operations for sync
- Conflict resolution during merge

## Data Flow

### Normal Operations (CLI/TUI)
```
┌─────────────┐     ┌─────────────┐
│   CLI/TUI   │────▶│   SQLite    │
└─────────────┘     └─────────────┘
                           │
                           ▼
                    ┌─────────────┐
                    │  FTS Index  │
                    └─────────────┘
```

### Sync Operations

#### Push (export data to Git)
```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   SQLite    │────▶│   JSONL     │────▶│  Git Push   │────▶│   Remote    │
└─────────────┘     └─────────────┘     └─────────────┘     └─────────────┘
                           │
                           ▼
                    ┌─────────────┐
                    │   DELETE    │
                    └─────────────┘
```

#### Pull (import data from Git)
```
┌─────────────┐     ┌─────────────┐     ┌─────────────┐     ┌─────────────┐
│   Remote    │────▶│  Git Fetch  │────▶│   JSONL     │────▶│   SQLite    │
└─────────────┘     └─────────────┘     └─────────────┘     └─────────────┘
                                               │
                                               ▼
                                        ┌─────────────┐
                                        │   DELETE    │
                                        └─────────────┘
```

## Incremental (Delta) Sync

Sync reads/writes are **incremental**: after the first full snapshot, each
sync pushes only the records that changed since the last successful push
(a *delta*), instead of re-emitting the entire store. The full design lives in
[docs/design/incremental-sync.md](design/incremental-sync.md) (spec from
WL-0MT2KVIGP0004C8V).

### Delta format

Every synced JSONL file carries an optional first-line sync header:

```json
{"__worklog_sync__": {"version": 1, "kind": "full"}}
{"__worklog_sync__": {"version": 1, "kind": "delta"}}
```

- **`full`** — a complete snapshot of the store.
- **`delta`** — only the records whose per-type timestamp (`updatedAt` for
  work items, `createdAt` for comments, `createdAt` for edges, `auditedAt`
  for audit results) is newer than the last export watermark.
- **no header** — a legacy full snapshot; treated as `full`.

Deltas are a JSONL subset of the full format, so the existing by-ID merge
backbone applies unchanged to both kinds.

### Dirty tracking & watermarks

- A per-type `last_export_timestamps` table (SQLite) records the watermark
  after each **successful push** (`markLastExportTimestamps`).
- A record is **dirty** when its timestamp is strictly newer than the
  watermark for its type (`countDirtyRecords`).
- **No-baseline rule**: no watermark at all → everything is dirty → full
  export. Watermarks are advanced only post-push, under a short mutation-lock
  window (inside the publishing lock).
- Soft-deleted records (`status: 'deleted'`) bump `updatedAt` on delete and
  are captured by the same predicate, so deletions propagate in deltas.

### Full vs. delta decision (push side)

`performSync` chooses **full** when: no baseline exists (first sync), the
full-snapshot cadence is due (every `syncFullSnapshotEveryN` delta syncs,
default 10, or when accumulated delta bytes exceed
`syncDeltaSizeThreshold`, default 1 MB), `WL_DELTA_EXPORT_DISABLED=1`, or
the remote ref is absent. Otherwise it exports a **delta**. A zero-change
delta (nothing dirty) skips export+push entirely.

### Pull side & fallback

- A remote **`full`** (or legacy headerless) file replaces local state with
the by-ID merged result (existing behavior).
- A remote **`delta`** is merged **onto the local base** non-destructively
(upsert by ID) — local records absent from the delta are preserved.
- **Full-snapshot fallback**: a reader with NO local base (brand-new clone,
or a store recovered from corruption) cannot apply a delta alone (a delta
carries only *changes*). The pull side replays the remote ref history
(newest full snapshot + every delta after it) via `replayRemoteDeltaChain`,
and re-anchors the remote with a full push. An unrepairable chain fails
closed — no merge, no push, no data loss.

### Sort-index stability on merge (SA-0MXQ490W8005PKUJ)

`sortIndex` is merge-mechanical ordering: re-sorts and hierarchy assignment
rewrite it without bumping `updatedAt`, so two synced copies routinely share an
`updatedAt` and differ only in `sortIndex`.

- The field-level merge (`src/sync/field-merge.ts`) never reports `sortIndex`
  as a conflict. Copies differing only in mechanical fields (`sortIndex` and
  the clock fields) merge silently: the newer side wins when timestamps differ,
  and at equal timestamps the local ordering is kept. Repeated syncs of the
  same state therefore report `itemsUpdated: 0` instead of churning through
  the lexicographic tie-breaker.
- The full-field merge still resolves semantic fields deterministically at
  equal timestamps; `sortIndex` simply stays with the local copy (or the newer
  copy for different timestamps) and is omitted from conflict details.
- A `sortIndex`-only persist (`import`/`upsertItems`/`update`) writes the new
  value while preserving `updatedAt`/`activityAt` (see
  `docs/ARCHITECTURE.md` § Write amplification controls below).

### Write amplification controls

- Automatic re-sort after `wl update`/`wl create`/`wl sync`/`wl github push`
  is bounded (`WL_AUTO_RESORT_MAX_ROWS`, default 50 active items) and can be
  disabled globally with `WL_NO_AUTO_RESORT=1` (`src/commands/auto-resort.ts`).
  A backlog larger than the budget is skipped before the score order is
  computed. Explicit `wl re-sort` and `wl next`'s re-sort are unbounded.
- A `sortIndex`-only write (re-sort, merge-only persist, `db.update`) never
  bumps `updatedAt`/`activityAt`, so claim-age and audit-freshness signals are
  not reset by mechanical ordering churn.

### Divergence repair (which tips may be compared)

The self-healing repair for a remote that lost local records compares counts of
the **full local store** against the remote tip, so it never compares a delta
tip's partial counts (a delta carries only the records that changed in that
push, often zero comments — comparing would report divergence on every cycle
and force a full snapshot each time, WL-0MXF5GLUX000E8HY):

- **Full, or legacy headerless, tip** — item/comment counts are compared with
  the local store, and force a full snapshot only when the matching dirty count
  is zero (a pending delta push legitimately leaves local ahead of remote).
  Legacy remotes keep this repair, which is why the gate is
  `kind !== 'delta'` rather than `kind === 'full'`.
- **Delta tip** — judged by **lineage** instead: a bounded
  `git merge-base --is-ancestor <last-synced-ref> <remote-tip>`. A tip that no
  longer descends from the ref we last synced means the remote chain was
  rewritten (force push or a foreign full snapshot), so the missing records are
  only recoverable with a full snapshot. An absent/unresolvable
  `last-synced-ref` fails **open** (no judgement, never a forced snapshot).

Steady state is therefore delta-only: no full/delta alternation, and the
mutation lock is held for a delta-sized window rather than a full-store export.

### Backward compatibility

- Old readers see a delta as a valid (partial) JSONL subset, not corruption.
- The first sync after enabling incremental sync always pushes a full
snapshot, and the cadence guarantees the remote ref always carries a recent
full snapshot — any reader can anchor.

## Migration from Persistent JSONL

### Background
Previous versions of Worklog used persistent JSONL files with an `autoExport` feature that wrote to JSONL after every database operation. This caused:
- TUI freezing due to synchronous exports
- Grep pollution from large JSONL files
- File staleness issues

### Migration Path
Users upgrading from older versions can migrate using:

```bash
# Import JSONL data into SQLite
wl migrate jsonl

# Verify migration succeeded
wl status

# Delete the old JSONL file
wl migrate jsonl --delete
```

### Backward Compatibility
- The `wl import` command still works for manual JSONL import
- The system detects existing JSONL on startup and can import if SQLite is empty
- Old `autoExport` config option is deprecated with a warning

## Implementation Details

### Database Initialization
1. Check if SQLite has data
2. If yes: Skip JSONL refresh entirely
3. If no: Check for local JSONL (legacy migration)
4. If JSONL exists: Import to SQLite, then delete JSONL

### Shared data layer module map

`packages/shared/src/database.ts` is the thin façade of the decomposed shared
data layer (WL-0MVGKGHNR0019OLT; closeout WL-0MVOBP8MC0093Y7T): the
`WorklogDatabase` class keeps every public member (identical signature) and
each concern lives in its own module under `packages/shared/src/database/`:

| Module | Responsibility |
|---|---|
| `context.ts` | shared context/type module (acyclic root): `WorklogDatabaseContext`, `EdgeCache`, id/prefix helpers, `laterTimestamp`, `GitTarget`/`SyncState`/service types |
| `work-items.ts` | item CRUD, `updateIfMatches`, no-op-change detection (`hasWorkItemChanged`) |
| `hierarchy.ts` | children/descendants/depth queries, priority cascade, parent demotion |
| `priority.ts` | risk/effort ordinals, effective-priority cache |
| `next-pipeline.ts` | `wl next` selection pipeline (candidate filters, blocker surfacing) |
| `critical-escalation.ts` | critical-escalation stage of `wl next` |
| `sort.ts` | score computation, sort-index assignment, `reSort` |
| `audit.ts` | audit result CRUD, waiver, freshness classification |
| `dependencies.ts` | dependency-edge CRUD, `blocked`/`open` reconciliation |
| `comments.ts` | comment CRUD, activity timestamps, batch import/upsert |
| `search.ts` | FTS5 search (ID-aware) + semantic index lifecycle |
| `sync.ts` | Git/JSONL sync (`refreshFromGit`, `exportForSync`), watermarks, dirty counts, delta metadata, auto-sync triggers |
| `import-export.ts` | whole-store snapshots: `clear`, `getAll*`, destructive `import`, non-destructive `upsertItems` (both report unstorable dependency edges via `DependencyEdgePersistReport`) |

The extracted-module graph is acyclic (no module imports the façade) and every
module is ≤ 1,000 lines — enforced by
`packages/shared/src/database/decomposition-guard.test.ts`.

### Sync Command Flow
1. Acquire the publishing lock (`withStorePublishLock`)
2. Fetch/pull remote data (network phase)
3. Merge under the store mutation lock (the short local window)
4. Export SQLite data to temporary JSONL (delta)
5. Push JSONL to Git (network phase, no mutation lock held)
6. Advance watermarks under a short mutation-lock window
7. Release the publishing lock
8. Delete local JSONL (if push succeeded)

### Error Handling
- **Offline**: Graceful error message, local data preserved
- **Merge conflicts**: Conflict resolution during sync, manual resolution guidance
- **Push failure**: JSONL retained for retry
- **Import errors**: SQLite transaction rollback

### Concurrent access & the store mutation lock

The store is serialised by **two** advisory file locks — the two-lock model
(WL-0MXI995OE0058FIY). The contract detail lives in the
[`src/mutation-lock.ts`](../src/mutation-lock.ts) module header; this section
records what an operator needs:

- **Mutation lock** — `<store>.jsonl.lock`, derived by `getLockPathForJsonl`.
  Acquired via `withStoreMutationLock(dataPath, fn)` and released when its
  callback settles. It covers the local read-modify-write and the sync's
  snapshot-read → merge → persist window, so a mutation can never be
  silently reverted by a sync's stale snapshot (WL-0MUV2U9QF002S9J1,
  WL-0MUVSQ4EO00092E7).
- **Publishing lock** — `<store>.jsonl.publish.lock`, derived by
  `getLockPathForPublish`. Acquired via `withStorePublishLock` and released
  when its callback settles. It covers the network/publish phases —
  fetch/pull, export, push — serialises publishing between syncs, and is
  never held against an ordinary mutation.

`wl sync` does **not** serialise its whole run behind a single lock: it takes
the publishing lock for the fetch/pull → export → push phases and the
mutation lock only inside the short local windows (the snapshot → merge →
persist window and the post-push watermark write-back). A slow network push
therefore never freezes other mutating commands — the single-lock shape it
replaces is the RCA 2026-12-10 incident (a 619 s push left the store
unwritable; see WL-0MXI995OE0058FIY).

**Ordering rule: publishing before mutation, never the reverse.**
`withStorePublishLock` throws `LockOrderError` — before touching the
filesystem — when asked to take the publishing lock while the mutation lock
is held in-process. That one global acquisition order keeps the scheme
deadlock-free and is the guard that stops a future auto-syncing command from
regressing to the whole-action-inside-the-mutation-lock shape
(WL-0MXIH9PRZ003S1B3).

**Which command takes which lock:**

- **Publishing lock** — `wl sync` (inside `performSync`), and the
  JSONL-transport writers `wl export`, `wl github push` and
  `wl doctor foreign-items --push` (their watermark/delete write-back runs
  under a nested mutation lock).
- **Mutation lock** — every DB-writing command: `wl update`;
  `wl comment add/update/delete`; `wl audit-set`; `wl close`; `wl delete`;
  `wl undelete`; `wl dep add/rm`; `wl create`; `wl reviewed`; `wl interview`;
  `wl audit-waive/unwaive`; `wl re-sort`; the writing `wl doctor`
  subcommands; `wl github import`; `wl import` (it destroys and replaces the
  DB, so it must not run inside a sync's persist window); `wl init`; and
  `wl migrate`.
- **Both** — `wl unlock` inspects and removes both lock files; its `--json`
  output names each one under `locks[]` (`kind`, `found`, `removed`,
  `corrupted`, `lockInfo`).

**`--if-idle` / `skipIfLocked`** follow the **publishing** lock, never the
mutation lock an ordinary command holds: the `wl sync` CLI wrapper acquires
the publishing lock with `skipIfLocked: true`, so a concurrent sync
publishing to this store makes the run exit 0 (skipped, not an error), and
`withFileLock`'s per-process reentrancy keeps that wrapper acquisition and
`performSync`'s own acquisition from contending. Auto-sync call sites (e.g.
`wl delete`) run after their mutation-lock window closes and never wrap the
push in the mutation lock, which `LockOrderError` would refuse anyway.

See
[docs/design/incremental-sync.md § 9](design/incremental-sync.md#9-concurrency--existing-protections)
and `tests/cli/sync-vs-mutation.test.ts`.

## Worklog Root Resolution

The project root that owns a `.worklog/` directory is resolved by a single
canonical function, `resolveWorklogRoot(startDir?)` in
`packages/shared/src/worklog-paths.ts` (exported as
`@worklog/shared/worklog-paths`). Both the `wl` CLI
(`resolveWorklogDir()` in `src/worklog-paths.ts`) and the herdr plugin
(`configureWorklogTarget()` in `packages/herdr/src/index.ts`) delegate to
it, so the two consumers can never disagree about what constitutes the
project root.

### Validity rule

A `.worklog/` directory is **valid** when it contains either of the markers
`wl init` writes: `config.yaml` (user config) or `initialized` (init
semaphore). A directory containing only `worklog.db` is a partial/legacy
state and is NOT valid — run `wl init` to repair it.

### Precedence order

1. **Nearest valid `.worklog/` wins** — walk up from `startDir` (default
   `process.cwd()`).
2. **Invalid `.worklog/` handling** — an existing `.worklog/` without a
   valid marker is skipped ONLY when it is a leftover worktree container
   stub (a `worktrees/` subdirectory and no markers) or the current path is
   inside a managed worktree (`.worklog/worktrees/…`). In every other case
   the invalid `.worklog/` is a boundary: the walk stops, so an unrelated
   project's `.worklog/` higher up the tree is never picked up and an
   uninitialized subdirectory never falls back to an initialized repo root.
3. **Git repo-root boundary** — the walk never passes the nearest git repo
   root (`git rev-parse --show-toplevel`, worktree-aware). The repo root's
   own `.worklog/` is checked before the boundary stops the walk. Exception:
   inside a managed worktree the walk continues past the worktree's own git
   root so the main project's `.worklog/` is found. Outside git, the walk
   continues to the filesystem root.
4. **Return `undefined`** when no valid root exists. Callers decide how to
   surface the uninitialized state: the `wl` CLI falls back to
   `<cwd>/.worklog` (it initializes on demand); the herdr plugin renders a
   persistent in-pane error that names the resolved path and instructs the
   operator to run `wl init` — the selection list is never a silent blank
   view, and the error clears on the next refresh once a `wl init` resolves
   the root. The same message is written to stderr for non-interactive /
   TUI-unavailable runs.

### Documented behavior change

When `cwd` has an invalid non-stub `.worklog/` and the repo root has a
valid one, resolution now stops at the invalid directory (the CLI yields
`<cwd>/.worklog`; previously it looked past to the repo root). Both
consumers agree because they share the same resolver.

## Sync Module Layout

`src/sync.ts` is the stable public entry point for sync: a thin barrel of
re-exports with no logic of its own. Every concern it used to contain lives in
a focused module under `src/sync/`, so a merge fix does not require reading
push code and a newcomer can read one concern in one sitting
(WL-0MVGKGMU400631VZ).

### Module responsibilities

| Module | Responsibility | Public symbols re-exported by the barrel |
|---|---|---|
| `src/sync.ts` | Public barrel: re-exports the frozen 34-symbol surface and documents where each concern lives. | all 34 |
| `src/sync/types.ts` | Shared type declarations (`GitTarget`, `SyncResult`, `MergeOptions`, …). | 9 types |
| `src/sync/git-exec.ts` | Git subprocess plumbing: env sanitisation, async exec, stdout capture, shell escaping. | none (internal) |
| `src/sync/merge-utils.ts` | Merge primitives: default-value detection, stable value/item keys, tag union. | none (internal) |
| `src/sync/merge-predicates.ts` | Merge decision predicates: regression / default / terminal-stage tests. | `isRegressionDefault`, `isValueRegression`, `isEmptyMeaningfulField`, `isTerminalStage` |
| `src/sync/field-merge.ts` | Field-level merge implementations: same-timestamp, different-timestamp and remote-item merges. | none (internal) |
| `src/sync/merge.ts` | Public merge entry point. | `mergeWorkItems` |
| `src/sync/merge-collateral.ts` | Collateral merges: comments, audit results and dependency edges. | `mergeComments`, `mergeAuditResults`, `mergeDependencyEdges` |
| `src/sync/author-identity.ts` | Author-identity gate and whitelist logic. | `getRemoteAuthorCommits`, `checkAuthorIdentity`, `getConfiguredUserEmail`, `enforceAuthorIdentityGate` |
| `src/sync/refs.ts` | Last-synced and remote-tracking ref bookkeeping. | `getLastSyncedRefPath`, `readLastSyncedRef`, `writeLastSyncedRef`, `getRemoteTrackingRefSha`, `_testOnly_getRemoteTrackingRef` |
| `src/sync/prefix-filter.ts` | Cross-project item-ID prefix filtering (keeps any dependency edge with a local endpoint; reports dropped both-foreign edges). | `isOwnProjectItemId`, `filterRemoteDataByPrefix` |
| `src/sync/repo-context.ts` | Repo-root resolution and the data-file cross-project assertion. | `assertDataFileInCwdRepo` |
| `src/sync/worktree.ts` | Temporary-worktree lifecycle helpers. | none (internal) |
| `src/sync/remote.ts` | Remote-ref reading and delta-chain replay. | `getRemoteDataFileContentWithRef`, `getRemoteDataFileContent`, `replayRemoteDeltaChain` |
| `src/sync/push.ts` | Data-file push and rewrite-and-force-push paths, sharing the private `withDataFileInTempWorktree` preamble (their empty-stage / missing-file policies are explicit options). | `gitPushDataFileToBranch`, `rewriteAndForcePushDataFile` |

### Cycle-safe layering

The dependency direction is strictly bottom-up, so the import graph stays
acyclic:

```
types / git-exec
      ↓
merge-predicates → merge-utils
      ↓
field-merge / merge / merge-collateral
      ↓
author-identity / refs / prefix-filter / repo-context   (mid-layer)
      ↓
worktree → remote → push
      ↓
src/sync.ts (barrel — imports the public modules; nothing imports it)
```

No module under `src/sync/` imports `../sync.js` at runtime (or, since
WL-0MVP9PCOU004L8HN, even type-only), so the barrel can never be part of a
cycle. `tests/sync/split-guard.test.ts` enforces this statically, alongside the
1,000-line ceiling (no exemptions) and the frozen public surface.

### The `merge-utils.ts` re-point

`src/sync/merge-utils.ts` predates the split and used to type-import
`MergeOptions` from the barrel (`'../sync.js'`). That was the only
sync-family → barrel edge, and type-only or not it pointed the layering
backwards (a leaf importing its own entry point). It now imports the type from
`./types.js`, so `TYPE_ONLY_BARREL_ALLOWLIST` is empty and the whole family is
import-cycle-free (WL-0MVP9PCOU004L8HN AC4).

### Where to find X in the sync module

| I want to… | Look in |
|---|---|
| change how two items are merged | `src/sync/field-merge.ts` / `src/sync/merge.ts` |
| change the "is this a regression?" rule | `src/sync/merge-predicates.ts` |
| change comment / audit-result / dependency merging | `src/sync/merge-collateral.ts` |
| change the author-identity gate | `src/sync/author-identity.ts` |
| change last-synced or remote-tracking refs | `src/sync/refs.ts` |
| change the cross-project prefix filter | `src/sync/prefix-filter.ts` |
| change repo-root resolution or the cross-project guard | `src/sync/repo-context.ts` |
| change temporary-worktree handling | `src/sync/worktree.ts` |
| change remote fetch / delta replay | `src/sync/remote.ts` |
| change the push or rewrite-and-force-push path | `src/sync/push.ts` |
| change the shared surface consumers import | `src/sync.ts` |

See [docs/dev/worklog-sync.md](dev/worklog-sync.md) for the dev-facing
orientation to this layout.

## Interview Module Layout

`src/commands/interview.ts` is the command entry point **and** the stable public
barrel for the `wl interview` backend. It keeps Commander registration and the
readline prompt loop; every behavioural concern lives in a focused module under
`src/interview/`, so a Q/A parsing fix does not require reading the LLM and
registration code (WL-0MVGKGXN80006V9P).

### Module responsibilities

| Module | Responsibility | Public symbols re-exported by the barrel |
|---|---|---|
| `src/commands/interview.ts` | Command registration, prompt loop, deps surface; public barrel re-exporting the frozen 41-symbol surface. | `InterviewPromptLoop`, `InterviewCommandDeps`, `defaultClearPrompt`, default `register` |
| `src/interview/section.ts` | Clarifying-section heading detection and body extraction. | `ClarifyingSection`, `extractClarifyingSection` |
| `src/interview/qa.ts` | Q/A parsing, answer-region computation and lossless re-serialisation. | `ClarifyingQAPair`, `parseQAPairs`, `rebuildQAPairs`, `rebuildDescription` |
| `src/interview/explanation.ts` | Producer-review explanation: evidence formatting, prompt, render, structured fallback, LLM call. | `PRODUCER_REVIEW_INSTRUCTION`, `MAX_PROMPT_CONTEXT_BYTES`, `MAX_AUDIT_SUMMARY_BYTES`, `MAX_AUDIT_RAW_OUTPUT_BYTES`, `MAX_EXPLANATION_LENGTH`, `MAX_EXPLANATION_LINES`, `EXPLANATION_TIMEOUT_MS`, `ProducerReviewAuditContext`, `ProducerReviewExplanationDeps`, `renderExplanation`, `buildExplanationPrompt`, `buildFallbackExplanation`, `ProducerReviewExplanationResult`, `buildProducerReviewExplanationResult`, `buildProducerReviewExplanation` |
| `src/interview/extraction.ts` | LLM-assisted question extraction plus canonical-section insert/merge. | `EXTRACTION_INSTRUCTION`, `MAX_EXTRACTION_DESCRIPTION_BYTES`, `EXTRACTION_TIMEOUT_MS`, `buildExtractionPrompt`, `parseExtractedQuestions`, `LlmExtractionResult`, `tryExtractQuestionsWithLlm`, `extractQuestionsWithLlm`, `buildExtractedPairs`, `EXTRACTED_SECTION_HEADER`, `insertClarifyingSection` |
| `src/interview/loop.ts` | Interactive walkthrough: prompt/persist answers, outcome accounting. | `InterviewStore`, `InterviewIO`, `InterviewOutcome`, `InterviewRunOptions`, `runInterview` |

### Cycle-safe layering

The dependency direction is one-way and acyclic:

```
section / qa
      ↓
extraction (type-imports qa)
      ↓
loop (imports section, qa, extraction)
      ↑
src/commands/interview.ts (entry + barrel; nothing under src/interview/ imports it)
```

No module under `src/interview/` imports `../commands/interview.js` — not even
type-only — so the barrel can never be part of a cycle.
`tests/interview/split-guard.test.ts` enforces this statically, alongside the
1,000-line ceiling (no exemptions) and the frozen public surface.

### Where to find X in the interview module

| I want to… | Look in |
|---|---|
| change how the clarifying-questions heading is found | `src/interview/section.ts` |
| change Q/A parsing or the lossless re-serialiser | `src/interview/qa.ts` |
| change the producer-review explanation or its prompt | `src/interview/explanation.ts` |
| change LLM question extraction or section insert/merge | `src/interview/extraction.ts` |
| change the interactive walkthrough, persistence or outcome accounting | `src/interview/loop.ts` |
| change a CLI flag, the JSON shape or the prompt loop | `src/commands/interview.ts` |
| change the shared surface consumers import | `src/commands/interview.ts` (barrel) |

## GitHub Module Layout

`src/github.ts` is the stable public entry point for the GitHub integration: a
thin barrel of re-exports with no logic of its own. Every concern it used to
contain lives in a focused module under `src/github/`, so a payload-mapping fix
does not require reading the `gh` transport and a label fix does not require
reading issue CRUD (WL-0MVGKGR2H006MNVG, completed by
WL-0MVVLY034000MDVA).

### Module responsibilities

| Module | Responsibility | Public symbols re-exported by the barrel |
|---|---|---|
| `src/github.ts` | Public barrel: re-exports the frozen 58-symbol surface (52 values + 6 types) and documents where each concern lives. | all 58 |
| `src/github/types.ts` | Shared type declarations (`GithubConfig`, `GithubIssueRecord`, `GithubIssueComment`, `IssueHierarchy`, `AssignGithubIssueResult`, `LabelEvent`). | 6 types: `GithubConfig`, `GithubIssueRecord`, `GithubIssueComment`, `IssueHierarchy`, `AssignGithubIssueResult`, `LabelEvent` |
| `src/github/transport.ts` | `gh` CLI plumbing: command execution (sync/async/detailed), scheduling through the central throttler, rate-limit detection, stdout capture and shell escaping. | `setVerboseLogger`, `isSecondaryRateLimitText`, `SecondaryRateLimitError`, `ghApiAsyncScheduled`, `ghApiDetailedScheduled`, `ghApiJsonScheduled` |
| `src/github/repo-slug.ts` | Repo-slug resolution from config or the `origin` git remote. | `parseRepoSlug`, `getRepoFromGitRemote` |
| `src/github/markers.ts` | The worklog marker format and body parsers (item id, comment id, parent/child ids and issue numbers). | `buildWorklogMarker`, `buildWorklogCommentMarker`, `stripWorklogMarkers`, `extractWorklogId`, `extractWorklogCommentId`, `extractParentId`, `extractParentIssueNumber`, `extractChildIds`, `extractChildIssueNumbers` |
| `src/github/labels.ts` | Label concern: prefix normalisation, deterministic colour derivation, single-value category predicates, the label-ensuring paths with their process caches, and the label-event read path. | `normalizeGithubLabelPrefix`, `isSingleValueCategoryLabel`, `ensureGithubLabelsAsync`, `LabelEventCache`, `fetchLabelEventsAsync`, `labelFieldsDiffer`, `getLatestLabelEventTimestamp` |
| `src/github/hierarchy.ts` | Issue-hierarchy plumbing: sub-issue links, node-id lookup and parent timeline reads. | `getIssueHierarchy`, `getIssueNodeIdAsync`, `getIssueHierarchyAsync`, `addSubIssueLink`, `addSubIssueLinkResult`, `addSubIssueLinkAsync`, `addSubIssueLinkResultAsync`, `listParentIssueNumbersFromTimeline` |
| `src/github/comments.ts` | Issue-comment CRUD in its synchronous and asynchronous forms, plus private response normalisation. | `listGithubIssueComments`, `listGithubIssueCommentsAsync`, `createGithubIssueComment`, `createGithubIssueCommentAsync`, `updateGithubIssueComment`, `updateGithubIssueCommentAsync`, `getGithubIssueComment`, `getGithubIssueCommentAsync` |
| `src/github/issues.ts` | Issue CRUD and payload mapping: work item → issue payload, label → work-item fields (including the legacy `P0`–`P3` priority map), issue list/create/update/get (sync and async), assignment and the label-ensuring calls create/update depend on. | `workItemToIssuePayload`, `issueToWorkItemFields`, `createGithubIssue`, `createGithubIssueAsync`, `updateGithubIssue`, `updateGithubIssueAsync`, `getGithubIssue`, `getGithubIssueAsync`, `listGithubIssues`, `listGithubIssuesAsync`, `assignGithubIssue`, `assignGithubIssueAsync` |

The flat siblings `src/github-sync.ts`, `src/github-throttler.ts`,
`src/github-metrics.ts` and `src/github-pre-filter.ts` are unrelated modules
and are deliberately **not** part of this family. `src/github-sync.ts` is
decomposed in its own right: see
[GitHub Sync Module Layout](#github-sync-module-layout) below.

### Cycle-safe layering

The dependency direction is strictly bottom-up, so the import graph stays
acyclic:

```
types (leaves)
      ↓
transport → repo-slug → markers
      ↓
labels / hierarchy / comments
      ↓
issues (imports transport, markers, labels)
      ↓
src/github.ts (barrel — re-exports the family modules; nothing imports it)
```

No module under `src/github/` imports `../github.js` — not even type-only — so
the barrel can never be part of a cycle. `tests/github/github-split-guard.test.ts`
enforces this statically, alongside the 1,000-line ceiling (no exemptions) and
the frozen public surface (`tests/github/github.split-baseline.json`). The same
guard also fails when this section drifts: every file path named here must
exist, every module in the table above must be a real family module, and every
symbol in its last column must really be re-exported by the barrel
(WL-0MVVLY0QW007L9ZB).

### Where to find X in the github module

| I want to… | Look in |
|---|---|
| change how a work item becomes an issue payload | `src/github/issues.ts` (`workItemToIssuePayload`) |
| change how labels decode into work-item fields | `src/github/issues.ts` (`issueToWorkItemFields`) |
| change issue list/create/update/get or assignment | `src/github/issues.ts` |
| change issue-comment CRUD | `src/github/comments.ts` |
| change sub-issue links or hierarchy reads | `src/github/hierarchy.ts` |
| change label names, colours, ensuring or label events | `src/github/labels.ts` |
| change the marker format or body parsers | `src/github/markers.ts` |
| change repo-slug resolution | `src/github/repo-slug.ts` |
| change `gh` execution, throttling or rate-limit handling | `src/github/transport.ts` |
| change a shared type | `src/github/types.ts` |
| change the shared surface consumers import | `src/github.ts` (barrel) |

## GitHub Sync Module Layout

`src/github-sync.ts` is the stable public entry point for the worklog ⇄ GitHub
sync flows (the `wl github import` / `wl github push` backends): a thin barrel
of re-exports with no logic of its own. Every concern it used to contain lives
in a focused module under `src/github-sync/`, so a comment-mapping fix does not
require reading the import orchestrator and a progress tweak does not require
reading the push loop (WL-0MVGKH9Z900178UF, completed by
WL-0MW0JFBIK007E6VZ).

### Module responsibilities

| Module | Responsibility | Public symbols re-exported by the barrel |
|---|---|---|
| `src/github-sync.ts` | Public barrel: re-exports the frozen 10-symbol surface (4 values + 6 types) and documents where each concern lives. | all 10 |
| `src/github-sync/types.ts` | Shared declarations of the flows' result, timing and progress shapes plus the label-derived field change. Declarations only — a leaf. | `SyncedItem`, `SyncErrorItem`, `GithubSyncResult`, `GithubSyncTiming`, `GithubProgress` (5 of 6 types) |
| `src/github-sync/util.ts` | Shared pure primitives: timestamp/comment ordering, the comment-sync predicate, title shortening and the stable import comparison key. | none (internal) |
| `src/github-sync/progress.ts` | The single progress emitter factory both flows use: items-per-second rate, ETA and throttler snapshot. | none (internal) |
| `src/github-sync/labels.ts` | Label-derived field resolution from the label event timeline (stage/priority/status/type/risk/effort), newest-event-wins with a local tie-break. | `resolveLabelField`, `resolveAllLabelFields`, `FieldChange` (re-exported from `./types.js`) |
| `src/github-sync/comments.ts` | worklog→GitHub comment rendering and upsert: marker-prefixed bodies, per-comment reconciliation and `githubCommentId` persistence. | none (internal) |
| `src/github-sync/push.ts` | The push flow: issue create/update, unchanged-item skip, deleted-item guard, comment upsert and parent/child sub-issue linking, accumulating the result counters/timings. | `upsertIssuesFromWorkItems` |
| `src/github-sync/import.ts` | The import orchestrator: owns phase order (scan → close-check → label resolution → merge → enforcement → hierarchy hints → comment import) and the result shape. | `importIssuesToWorkItems` |
| `src/github-sync/import-hierarchy.ts` | Import scan state: issue fetch, sub-issue hierarchy maps and the parent/child hint maps shared between scan phases. | none (internal) |
| `src/github-sync/import-close-check.ts` | The close-check pass: revisits local items carrying a `githubIssueNumber` that the listing missed and folds their state into the scan. | none (internal) |
| `src/github-sync/import-comments.ts` | GitHub→worklog comment import: fetch filter (newly mapped or newer `updatedAt`), marker skip and comment mapping persistence. | none (internal) |

### Cycle-safe layering

The dependency direction is strictly one-way, so the import graph stays
acyclic. Each arrow below is a family-module dependency; every module
additionally imports the `../github.js` barrel and none imports the
`../github-sync.js` barrel:

```
types · util                            (leaves)
progress
labels         → types
comments       → util
push           → comments, progress, util, types
import-hierarchy        → progress
import-close-check      → import-hierarchy, progress
import-comments         → import-hierarchy, progress
import         → labels, progress, util, import-hierarchy,
                 import-close-check, import-comments
src/github-sync.ts (barrel) → types, labels, push, import
```

No module under `src/github-sync/` imports `../github-sync.js` — not even
type-only — so the barrel can never be part of a cycle.
`tests/github-sync/split-guard.test.ts` enforces this statically, alongside the
1,000-line ceiling (no exemptions) and the frozen public surface
(`tests/github-sync/github-sync.split-baseline.json`).

### Where to find X in the github-sync module

| I want to… | Look in |
|---|---|
| change how work items become issues, or how pushes are ordered/skipped | `src/github-sync/push.ts` |
| change how issue comments are rendered or reconciled | `src/github-sync/comments.ts` |
| change the import phase order or the merge/enforcement steps | `src/github-sync/import.ts` |
| change issue fetching, hierarchy resolution or parent/child hints | `src/github-sync/import-hierarchy.ts` |
| change the close-check pass | `src/github-sync/import-close-check.ts` |
| change the GitHub→worklog comment import or its fetch filter | `src/github-sync/import-comments.ts` |
| change how labels resolve into work-item fields | `src/github-sync/labels.ts` |
| change the progress rate/ETA/throttler snapshot | `src/github-sync/progress.ts` |
| change a timestamp/comment helper or the import comparison key | `src/github-sync/util.ts` |
| change a result, timing or progress shape | `src/github-sync/types.ts` |
| change the shared surface consumers import | `src/github-sync.ts` (barrel) |

See [docs/dev/github-sync-split.md](dev/github-sync-split.md) for the
dev-facing orientation to this layout.

## Doctor Module Layout

`src/commands/doctor.ts` is the single entry point for `wl doctor`
(`src/command-registry.ts` dynamically imports it for the default export) and a
thin registrar: it defines the root `doctor` command and delegates every action
to a single-concern module under `src/commands/doctor/`, so a `prune` fix does
not require reading the `--fix` prompt and a notice tweak does not require
reading the prefix rename (WL-0MVGKH1770008MNU).

The CLI-agnostic validators under `src/doctor/` (`status-stage-check.ts`,
`dependency-check.ts`, `file-paths-check.ts`, `hook-upgrade.ts`,
`hooks-installed-check.ts`, `foreign-items-check.ts`, `audit-gaps-check.ts`,
`acceptance-criteria-check.ts`, `parent-check.ts`, `podcast-scripts-check.ts`,
`prefix-check.ts`,
`audit-fingerprint-skew-check.ts`, `hybrid-rows-check.ts`, `fix.ts`) are a **different**
family: they are pure, `PluginContext`-free logic consumed as-is by the command
modules.

### Module responsibilities

| Module | Responsibility |
|---|---|
| `src/commands/doctor.ts` | Registrar: the root `doctor` command definition (`--fix`, `--prefix`), the module layout documentation, and the ordered calls into the per-subcommand registrars. |
| `src/commands/doctor/notices.ts` | Shared pending-schema-migration and pending read-cache notices (detection, synthetic findings, human output) plus the cache formatting helpers (`formatCacheBytes`, `DAY_MS`). |
| `src/commands/doctor/upgrade.ts` | `doctor upgrade`: preview (`--dry-run`) or apply (`--confirm`) pending schema migrations and outdated git hooks. |
| `src/commands/doctor/stage-sync.ts` | `doctor stage-sync`: detect and (`--apply`) correct stale status/stage combinations. |
| `src/commands/doctor/prune.ts` | `doctor prune`: hard-delete soft-deleted items older than a threshold, never orphaning linked GitHub issues. |
| `src/commands/doctor/cache.ts` | `doctor cache`: report and (`--prune`) reclaim the bounded read-cache state directory. |
| `src/commands/undelete.ts` | `wl undelete`: restore soft-deleted items (the sanctioned inverse of `wl delete`) — clears the tombstone, restores a status compatible with the stage, restores cascade-swept descendants, records an audit comment and syncs once. |
| `src/commands/doctor/foreign-items.ts` | `doctor foreign-items`: report foreign-prefix items and, with `--apply`, hard-delete them (optionally rewriting the remote worklog ref). |
| `src/commands/doctor/prefix.ts` | `doctor prefix`: preview (default) or apply a project ID-prefix rename together with its revertible rename map. |
| `src/commands/doctor/audit-gaps.ts` | `doctor audit-gaps`: read-only report of `completed`/`in_review` items with no audit record. |
| `src/commands/doctor/acceptance-criteria.ts` | `doctor acceptance-criteria`: read-only report of items already at or past `in_review` with no acceptance-criteria rows, marking each as back-fillable from its description prose. Detection and ordering live in `src/doctor/acceptance-criteria-check.ts`. |
| `src/commands/doctor/dangling-parents.ts` | `doctor dangling-parents`: detect and (with a fix flag) detach parent references to non-existent items. |
| `src/commands/doctor/priority.ts` | `doctor priority`: detect non-canonical priorities and (`--apply`) map the mappable ones. |
| `src/commands/doctor/file-paths.ts` | `doctor file-paths`: check intake-stage items for `**Key Files:**` sections and add placeholders. |
| `src/commands/doctor/migrate.ts` | `doctor migrate`: import a persistent JSONL snapshot into SQLite, optionally deleting the file. |
| `src/commands/doctor/repair.ts` | `doctor repair`: report live+attribution hybrid rows and, with `--apply`, clear the stale `deletedBy`/`deleteReason` attribution (a normal `db.update` write; never a hard delete). Detection and the heal live in `src/doctor/hybrid-rows-check.ts`. |
| `src/commands/doctor/validate.ts` | Root `doctor` action: findings aggregation, the interactive `--fix` flow and notice appending. |

### Cycle-safe layering

The dependency direction is strictly downward: the registrar imports every
per-subcommand module, and no module under `src/commands/doctor/` imports back
from the registrar (`src/commands/doctor.ts`) — not even type-only. Each module
is handed a narrow typed context (`program`/`output`/`utils` and `dataPath` only
where needed) instead of the full `PluginContext` surface, so the family can
never be part of a cycle.

```
src/commands/doctor/notices.ts (leaf)
      ↓
src/commands/doctor/<subcommand>.ts   (one per doctor subcommand)
      ↓
src/commands/doctor/validate.ts       (root action)
      ↓
src/commands/doctor.ts (registrar — imports downward only; nothing imports it)
```

`tests/doctor-line-count-guard.test.ts` enforces the 1,000-line ceiling (no
exemptions) for the whole family, keeps `src/commands/doctor.ts` a thin
registrar, and fails when this section drifts (every family module must be
named here). Behaviour is locked by the untouched
`tests/doctor-*.test.ts` / `tests/cli/doctor-*.test.ts` suites.

### Where to find X in the doctor module

| I want to… | Look in |
|---|---|
| change the validation pass, findings aggregation or the `--fix` prompt | `src/commands/doctor/validate.ts` |
| change the pending-upgrade / pending read-cache notices | `src/commands/doctor/notices.ts` |
| change schema-migration or git-hook upgrades | `src/commands/doctor/upgrade.ts` |
| change stale status/stage detection or repair | `src/commands/doctor/stage-sync.ts` |
| change soft-delete pruning or its GitHub guard | `src/commands/doctor/prune.ts` |
| change read-cache reporting or pruning | `src/commands/doctor/cache.ts` |
| change foreign-prefix reporting or cleanup | `src/commands/doctor/foreign-items.ts` |
| change the ID-prefix rename | `src/commands/doctor/prefix.ts` |
| change the audit-gap report | `src/commands/doctor/audit-gaps.ts` |
| change dangling-parent detection or detaching | `src/commands/doctor/dangling-parents.ts` |
| change priority validation or mapping | `src/commands/doctor/priority.ts` |
| change `**Key Files:**` checking or placeholders | `src/commands/doctor/file-paths.ts` |
| change JSONL → SQLite migration | `src/commands/doctor/migrate.ts` |
| change which subcommands exist or their registration order | `src/commands/doctor.ts` |

## Init Module Layout

`src/commands/init.ts` is the stable public entry point for `wl init`: a thin
barrel of re-exports with no logic of its own (its header carries the module
map below). Command registration and the init flow live in
`src/commands/init.register.ts`; every provisioning step lives in a
single-concern sibling module `src/commands/init.<concern>.ts`, so a hook fix
does not require reading the AGENTS.md install path and a `.gitignore` fix does
not require reading the sync bootstrap (WL-0MVGKH6Z1000XWGJ, completed by
WL-0MW0KE2DO000IK63).

### Module responsibilities

| Module | Responsibility | Key exports |
|---|---|---|
| `src/commands/init.ts` | Thin public barrel: re-exports `default register` and `isSorraAgentsInstalled`, and documents where each concern lives. | default `register`, `isSorraAgentsInstalled` |
| `src/commands/init.register.ts` | `init` command registration (Commander options) and the already-initialised / fresh-init flow, delegating every provisioning step. | default `register` |
| `src/commands/init.constants.ts` | Constant vocabulary shared across the family: template paths, destination filenames, markers. | `WORKLOG_*`, `WORKFLOW_*`, `CANONICAL_*`, `SCHEDULED_PROMPTS_*`, `DEFAULT_COMMITTED_HOOKS_DIR` |
| `src/commands/init.content.ts` | AGENTS/WORKFLOW content normalisation and analysis. | `normalizeContent`, `analyzeAgentContent` |
| `src/commands/init.options.ts` | CLI option parsing and validation. | `normalizeInitOptions`, `NormalizedInitOptions`, `AgentTemplateAction` |
| `src/commands/init.prompts.ts` | Interactive yes/no prompt on stdin. | `promptYesNo` |
| `src/commands/init.sorra-agents.ts` | SorraAgents global-install detection. | `isSorraAgentsInstalled` |
| `src/commands/init.paths.ts` | Repo/project root resolution and template location. | `resolveRepoRoot`, `resolveProjectRoot`, `locateAgentTemplate`, `locateWorkflowTemplate`, `locateGitignoreTemplate`, `locateExampleStatsPlugin`, `locateScheduledPromptsTemplate`, `getSyncDefaults` |
| `src/commands/init.gitignore.ts` | `.gitignore` Worklog-section provisioning. | `ensureGitignore`, `hasWorklogGitignoreSection` |
| `src/commands/init.scheduled-prompts.ts` | Create-if-absent `scheduled-prompts.json` provisioning. | `ensureScheduledPromptsInstalled` |
| `src/commands/init.hooks.ts` | Git hook installation: pre-push, post-pull wrappers and the committed `.githooks` directory. | `installPrePushHook`, `installPostPullHooks`, `installCommittedHooks` |
| `src/commands/init.agent-template.ts` | AGENTS.md template installation (install / append / overwrite, with its prompt). | `ensureAgentTemplateInstalled`, `resolveAgentDestination` |
| `src/commands/init.stats-plugin.ts` | Example stats-plugin installation. | `ensureStatsPluginInstalled` |
| `src/commands/init.workflow.ts` | WORKFLOW content inlining into AGENTS.md (never a standalone file). | `promptWorkflowChoice`, `ensureWorkflowTemplateInstalled`, `insertWorkflowLoaderIntoAgents`, `WorkflowChoice` |
| `src/commands/init.sync.ts` | One-shot init database/JSONL/git bootstrap. | `performInitSync` |

### Cycle-safe layering

The dependency direction is strictly bottom-up, so the import graph stays
acyclic:

```
init.constants / init.content / init.options / init.prompts / init.sorra-agents (leaves)
      ↓
init.paths → init.gitignore / init.scheduled-prompts / init.stats-plugin / init.sync
      ↓
init.agent-template / init.workflow / init.hooks
      ↓
init.register.ts (command registration + init flow)
      ↓
src/commands/init.ts (barrel — nothing in the family imports it)
```

No `src/commands/init.*.ts` module imports the barrel at runtime (or even
type-only), so it can never be part of a cycle.
`tests/cli/init/split-guard.test.ts` enforces this statically, alongside the
1,000-line ceiling with an **empty** allowlist, the frozen public surface
(`tests/cli/init/init.split-baseline.json`) and the hook-content invariants.

### Where to find X in the init module

| I want to… | Look in |
|---|---|
| change a `wl init` flag, its options or the flow order | `src/commands/init.register.ts` |
| change the pre-push / post-pull / committed hooks | `src/commands/init.hooks.ts` |
| change AGENTS.md installation, append or overwrite | `src/commands/init.agent-template.ts` |
| change WORKFLOW inlining or the workflow prompt | `src/commands/init.workflow.ts` |
| change the `.gitignore` Worklog section | `src/commands/init.gitignore.ts` |
| change the example stats plugin install | `src/commands/init.stats-plugin.ts` |
| change scheduled-prompts provisioning | `src/commands/init.scheduled-prompts.ts` |
| change the init sync bootstrap | `src/commands/init.sync.ts` |
| change repo/project root or template lookup | `src/commands/init.paths.ts` |
| change a template path, filename or marker | `src/commands/init.constants.ts` |
| change content normalisation or AGENTS.md analysis | `src/commands/init.content.ts` |
| change option validation | `src/commands/init.options.ts` |
| change the interactive yes/no prompt | `src/commands/init.prompts.ts` |
| change SorraAgents detection | `src/commands/init.sorra-agents.ts` |
| change the shared surface consumers import | `src/commands/init.ts` (barrel) |

## File Structure

```
.worklog/
├── worklog.db          # SQLite database (runtime source of truth)
├── worklog.lock        # File lock for concurrent access
├── config.yaml         # User configuration
├── config.defaults.yaml # Default configuration
└── initialized         # Initialization semaphore

# Note: worklog-data.jsonl is NOT here - it's ephemeral
```

## Performance Characteristics

### Read Operations
- **Speed**: Milliseconds (SQLite index lookups)
- **Scalability**: O(log n) with proper indexing
- **Consistency**: ACID transactions

### Write Operations
- **Speed**: Milliseconds (SQLite writes)
- **No export overhead**: Exports only happen during explicit sync
- **Batching**: Multiple operations in single transaction

### Sync Operations
- **Export**: ~100ms per 1000 items
- **Git push**: Depends on network (typically 1-5s)
- **Import**: ~100ms per 1000 items

## Read Cache (src/read-cache.ts, src/read-cache-cli.ts)

Pure-read commands (`list`, `next`, `show`, `search`, `status` in JSON mode)
cache their results on disk so repeated, byte-identical queries are served
without re-spawning work.

### Cache layout

- **Location**: XDG cache dir — `$WL_CACHE_DIR` if set, else
  `$XDG_CACHE_HOME/wl`, else `~/.cache/wl`.
- **Entry files**: `<cache-dir>/<64-hex-sha256>.json`, one per query.
- **State counters**: `<cache-dir>/state/<64-hex-sha256>.json` — one
  monotonic write counter per worklog dir (see below).
- **Cache key**: SHA-256 over (wl version, resolved absolute worklog dir,
  argv elements in order). The version is included so a wl upgrade with a
  changed output schema never serves stale-shaped entries.
- **Entry header** stores the key inputs plus a DB-state fingerprint captured
  at write time.

### Fingerprint model

Two fingerprint providers exist; the CLI uses the counter-based one:

- **File fingerprint (module default, `computeDbFingerprint`)**: `[mtimeMs,
  size]` of `worklog.db`, `worklog.db-wal` and `worklog.db-shm`. This is
  WAL-aware (writes land in the WAL before checkpoint) but **not stable
  across processes**: the app's own `journal_mode = WAL` pragma + schema/FTS
  init rewrite the DB header on every open/close, so consecutive read
  processes see different file states.
- **State counter (CLI, `counterFingerprint`)**: a monotonic per-worklog-dir
  integer in the cache dir. It is stable across reads (reads never touch it)
  and changes exactly when a write lands, so it is the CLI's fingerprint of
  record. The file fingerprint remains available for direct module use.
  Writes are atomic (temp file + rename) and a writer never returns a value
  below one it has already returned for the same counter (per-process
  high-water mark, WL-0MVOGBJ7V00973BI); a concurrent writer's stale write
  can still lower the on-disk value, which only causes extra invalidation —
  never a stale hit — and the next bump re-raises it.

### Invalidation semantics (CLI wiring)

- **Writes invalidate**: write commands (`create`, `update`, `close`,
  `delete`, `comment`, `dep`, `import`, `sync`, `github`, …) bump the state
  counter in a `preAction` hook *before* their action mutates the DB, and
  drop entry files — so an identical read immediately after a write returns
  fresh data.
- **Sync invalidates again after success** (F3): a successful `wl sync`
  bumps the counter a second time *after* the pull/merge/push completes
  (`src/commands/sync.ts`), so entries cached by concurrent readers DURING
  the sync window (at the post-preAction counter) are also never served —
  post-pull reads always return the merged data. Skipped (lock-busy) and
  failed syncs exit before this point and do not invalidate.
- **Read write-byproducts count as writes**: `next`'s auto re-sort bumps the
  counter after it lands (only when it actually changed sort indices), so
  cached `next`/`list` results stay sound; `search --rebuild-index` is
  excluded from caching outright and invalidates.
- **Mid-action race guard**: a backfill is only stored if the state counter
  is unchanged since the pre-action lookup (a concurrent write bumped it).
- **TTL bounding safety net**: entries older than the TTL (default 30s,
  aligned with the Herdr 30s refresh cadence) are never served. This also
  bounds staleness from writes the counter misses (e.g. external tools
  writing the DB directly).
- **JSON mode only**: text output is env/TTY dependent and never cached.
  `--semantic`/`--semantic-only` (external embedding API) are never cached.

### CLI dispatch

`src/cli.ts` checks the cache for cacheable read invocations *before*
`program.parse()` — on a hit it prints the cached payload (byte-identical to
`output.json` formatting) and exits without running any action or opening the
DB. Misses run normally; the JSON payload emitted via `output.json` is routed
through `ReadCacheCli.onJsonOutput` for backfill.

### Cross-instance sync heartbeat (F3, herdr auto-sync)

`wl sync` writes `<worklogDir>/last-sync-time` (ISO timestamp) only on
success — this doubles as the per-worklog-dir sync heartbeat. Herdr's
background auto-sync (`packages/herdr/src/auto-sync.ts`) checks the heartbeat
before spawning `wl sync` and skips — without spawning a process — when a
sync succeeded within the freshness window (`heartbeatTtlMs`).

- The TTL is the sync interval minus a 15s margin
  (`heartbeatTtlForInterval`), so the sync cadence still lands ~once per
  interval across all panes while only the first pane per window spawns
  (6 panes → 1 spawn, measured in `auto-sync.test.ts`).
- Failed or skipped syncs never refresh the marker (the CLI writes it only on
  success; dry-runs return before the write), so a stale heartbeat always
  falls out of the window and a real sync eventually runs again (no
  indefinite skip).
- Manual user syncs (pane `S`) bypass the heartbeat check and always run.

### In-process fetch memoization (F4, herdr fetcher)

`packages/herdr/src/fetcher.cli.ts` dedupes concurrent identical `runWl` READ
fetches within one pane process via an in-flight promise memo keyed by
(worklog-dir, args, json-mode): racing refresh ticks that issue the same
query spawn `wl` once and share the result. Writes are never memoized — a
write clears the memo so a read issued after it cannot share a pre-write
in-flight result. The memo is per-process, bounded (64 in-flight entries),
and cleared on `setWorklogDir`/`resetWorklogDir`.

### Spawn instrumentation (spawn-reduction measurement)

Env-gated counters (`src/spawn-counter.ts`): `WL_SPAWN_COUNT_FILE=<path>`
appends one `<kind>\t<ts>\t<pid>\t<cpuMs>\t<maxRssKb>` line per recorded
spawn; `WL_SPAWN_COUNT=1` (no file) logs `[wl:spawn]` lines (including
`cpuMs=`/`maxRssKb=`) to stderr. A cache miss records `read-work`; a cache
hit records `cache-hit`. With the cache disabled (`WL_CACHE_DISABLED=1`),
cacheable reads record `read-work` too, so the baseline is measurable.
`tests/cli/read-cache-spawn-reduction.test.ts` simulates a 6-pane refresh and
asserts ≥60% fewer work spawns. Because spawn accounting is per-process, each
pane × query is a real CLI subprocess; those spawns go through
`runCliProcess()` (`tests/cli/cli-bundle.ts`), a pre-compiled snapshot of the
same `src/cli.ts` entry (~1.3 s per spawn vs 2.5–8 s for `tsx src/cli.ts`).
The simulation keeps all 6 panes and the full 5-query herdr set, so the
measurement is unchanged while its wall clock drops ~5×; the 300 s test budget
is intentionally not raised again (WL-0MVH47YF300087AQ).

`cpuMs` (user+system, from `process.resourceUsage()`) and `maxRssKb` (peak
RSS) are sampled at record time, so they cover process start up to the
instrumentation point — identical for baseline and cache-enabled runs, making
them comparable. Legacy three-field lines still parse, with `cpuMs` and
`maxRssKb` reported as `null` (never `0`, so aggregation cannot silently
under-report). `summariseSpawnRecords(file)` totals records, per-kind counts,
CPU-seconds and peak RSS (plus `missingCpu`/`missingRss` counters for legacy
lines), e.g. from a small script:

```ts
import { summariseSpawnRecords } from './dist/spawn-counter.js';
console.log(summariseSpawnRecords(process.env.WL_SPAWN_COUNT_FILE!));
```

### Concurrency & bounding

- **Atomic writes**: entries are written to a temp file (`<key>.json.tmp-*`)
  then renamed into place, so concurrent readers/writers across processes
  never observe partial entries.
- **LRU bound**: when the entry count exceeds `maxEntries` (default 1000),
  TTL-expired entries are dropped first, then least-recently-accessed entries
  are evicted.
- **Observability**: set `WL_CACHE_DEBUG=1` to log cache hits/misses/reasons to
  stderr (`[wl:cache]`). `ReadCache.stats()` exposes hit/miss counters for
  spawn-reduction instrumentation.

## Selection ordering — audit-not-ready tier (WL-0MTH7G2O1004BHN5)

`wl next` and `wl re-sort`/`reSort` apply a hard audit-not-ready tier second only to `critical`:

- Any **fresh** non-critical audit with `readyToClose === false` outranks **any** unaudited / `readyToClose === true` / stale non-critical item regardless of base priority (high/medium/low) or age/effort/recency.
- `critical` is a hard boundary that no audit-not-ready boost can overtake.
- Missing/`true`/stale audits receive no boost. Freshness is delegated to the single shared predicate `isAuditFresh` (`packages/shared/src/icons.ts`); the ordering tier passes no fingerprints, so the one-sided fallback time gate applies — fresh iff `auditedAt > updatedAt - AUDIT_FRESHNESS_AT_NEAR_TOLERANCE_MS` (60 s), i.e. an audit at or after the content timestamp is fresh, and an audit older than a later content edit is stale. There is no competing `auditedAt`-vs-`updatedAt` comparison anywhere in the ordering/audit path (the shared `isAuditNotReadyFresh` predicate lives in `packages/shared/src/database/audit.ts`; WL-0MUBVH7ZR009PP80).
- The same tier is enforced in `packages/shared/src/database/sort.ts` in `sortItemsByScore`/`computeScore` (batch audit `Map<id,AuditResult>` + tiered comparator) and in `selectBySortIndex` both when all `sortIndex` coincide (before effective-priority/age) and when they diverge (tier prefix before `sortIndex`), so `wl next --no-re-sort` and `wl next --json` preserve boosted order without requiring a prior `reSort`. The audit-map builder the tier consumes lives in `packages/shared/src/database/audit.ts`.
- `src/commands/grouping.ts` Critical Group placement is unchanged by design (the bands below `critical` are bucketed priority-band-first too — WL-0MWMQ6AV6007ZUNK).
- **Grouping is content-deterministic (WL-0MVVLBTTP003Y4XO).** `groupItemsByFilePaths` canonicalises its input before the greedy first-fit packing, using a purely content-derived key (`compareGroupingContentKey`): priority band (critical → high → medium → low) → stage sub-order (`in-progress` → `plan_complete` → `intake_complete` → `idea` → remaining) → id. Sections are bucketed **priority band first** (`critical` → `high` → `medium` → `low` → `In Review`), so a `high@idea` item can never render below a `medium@plan_complete` one; stage only sub-divides inside a band as `<Band> Group N` / `<Band> Idea` / `<Band> Other`, with `In Review` a single global section pinned last (WL-0MWMQ6AV6007ZUNK). No timestamp participates, so the packing result — and therefore each item's `group`/`groupLabel` — depends only on the item set and its content. The input order fluctuates with `updatedAt` churn (comments, audit runs), which used to make the same item set pack into different groups on each refresh. Within-group ordering (`compareGroupableItems`) is now **priority first**, then the stage sub-order, then `id`; the `in_review` 6-bucket comparator is unchanged and remains priority-first. The Herdr plugin's self-contained mirror (`packages/herdr/src/grouping.ts`) applies the identical rules and must stay in sync.

## Future Considerations

### Potential Enhancements
1. **Background sync**: Async sync without blocking UI
2. **Compression**: Compress JSONL for large datasets
3. **Delta encoding**: Send only diffs for efficiency

> **Incremental sync** is implemented (see
> [Incremental (Delta) Sync](#incremental-delta-sync) above) and is no longer a
> future consideration.

### Migration Timeline
- **Phase 1** (Complete): Remove autoExport infrastructure
- **Phase 2** (Complete): Implement ephemeral JSONL pattern
- **Phase 3** (Complete): Clean architecture and migration path

## References

- [Data Syncing Guide](../DATA_SYNCING.md)
- [CLI Reference](../CLI.md)
- [Migration Guide](./migrations.md)
- [AGENTS.md Install Model](./AGENTS-INSTALL.md) — how `wl init` installs project agent guidance and its relationship to the global agent file
