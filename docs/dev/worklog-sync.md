# Worklog Sync Module Layout

`src/sync.ts` is a thin public barrel; the implementation lives in focused
modules under `src/sync/`. The authoritative module map, the cycle-safe
layering and the "where to find X" pointer are in
[docs/ARCHITECTURE.md § Sync Module Layout](../ARCHITECTURE.md#sync-module-layout)
(WL-0MVGKGMU400631VZ / WL-0MVP9SEJZ000KWXJ).

## Quick reference

- **Public surface:** import from `src/sync.js` only. The 34 exported symbols
  (25 value + 9 type) are frozen in `tests/sync/sync.split-baseline.json`.
- **Identity guards (pull + push):** the pull-side gate
  (`checkAuthorIdentity`) and the push-side guard
  (`checkPushAuthorIdentity`/`enforcePushAuthorIdentity`, both in
  `src/sync/author-identity.ts`) are documented together in
  [docs/SYNC_IDENTITY_GATE.md](../SYNC_IDENTITY_GATE.md). The push guard
  refuses to *publish* worklog-data commits when the effective `user.email` is
  empty or an exact incident-era sentinel (`t@t.com` et al.); it is wired into
  `gitPushDataFileToBranch` and `rewriteAndForcePushDataFile`
  (WL-0MWGO58KL00187CO). Its extra decision exports live off the frozen barrel
  surface and are imported from the module path.
- **Internal modules:** `src/sync/*.ts` — do not import the barrel from inside
  `src/sync/`; import `./types.js`, `./git-exec.js`, etc. directly.
- **Restore vs tombstone merge rule:** once the reconciled winner of a merge
  is live, its cleared attribution (`deletedBy`/`deleteReason`) is
  authoritative — a stale snapshot can never reinstate a tombstone. The rule
  lives in `src/sync/field-merge.ts` (`liveWinnerClearsAttribution` in
  `src/sync/merge-predicates.ts`) and is mirrored by the persist no-op guard
  (`hasWorkItemChanged` tracks both attribution fields). Rationale and the
  merge matrix: [DATA_SYNCING.md § Restoring a Soft-Deleted Item](../../DATA_SYNCING.md#restoring-a-soft-deleted-item)
  (WL-0MWUSJTZN000MXTF).
- **Merge-only churn keeps its timestamps:** a persist diff confined to
  merge-mechanical fields (currently `sortIndex`) is persisted without
  stamping the merge instant, so a sync merge never resets the stale-claim
  reaper's idle clock. The classification is `isMergeOnlyChange` in
  `packages/shared/src/database/import-export.ts` (derived from the exported
  `WORK_ITEM_TRACKED_FIELDS` set), consulted by both `importWorkItems` and
  `upsertItems` (WL-0MY5TOPE00001PTO); see
  [DATA_SYNCING.md § Merge-Only Churn Never Re-Stamps Timestamps](../../DATA_SYNCING.md#merge-only-churn-never-re-stamps-timestamps).
- **Structural gates:** `tests/sync/split-guard.test.ts` enforces the public
  surface, the ≤ 1,000-line ceiling (no exemptions) and an acyclic import
  graph.

See [docs/ARCHITECTURE.md](../ARCHITECTURE.md#sync-module-layout) for the full
module responsibility table and layering diagram.

## Push-phase progress (`wl sync` / `wl delete` auto-sync)

The push is the only network phase, and it runs through a buffered exec
(`boundedGitExecAsync`): nothing it prints reaches the terminal until it
returns. Progress reporting therefore lives in `src/sync/push-progress.ts` and
is wired in `performSync`'s push branch (WL-0MXI991F8009E53E):

- **Phase announcement.** `Pushing changes to git...` is emitted before the
  push starts, even when the sync is `silent` — which is exactly how
  `wl delete` auto-syncs. `--silent` silences the chatter, never the fact that
  a network phase is running. The human-readable flow keeps the line on stdout;
  `--silent` and `--json` runs get it on stderr, so a `--json` payload stays
  valid JSON on stdout.
- **Elapsed-time heartbeat.** While the push is in flight, a tick
  (`Pushing changes to git... still running (10s elapsed)`) is written to
  stderr every 10 s (well inside the 15 s bound), so a slow upload is
  distinguishable from a wedged one. It is TTY-only and never emitted under
  `--json`.
- **Transfer meter.** On a TTY the push passes `--progress` to git and streams
  its stderr meter to the operator. The streaming sink is what bounds the
  retained stderr buffer (`DEFAULT_MAX_BUFFERED_STDERR_CHARS`, tail kept), so a
  chatty meter is never accumulated indefinitely; the heartbeat alone is
  sufficient when git cannot report progress.
- **Failure line.** A failed push names the phase; the thrown error carries the
  exact command (e.g. `GitTimeoutError` names the command, ceiling and the
  `syncPushTimeoutMs` / `WL_SYNC_PUSH_TIMEOUT_MS` knob).
