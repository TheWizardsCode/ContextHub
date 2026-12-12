# Delta-tip lineage verification on a rebuilt `wl`

**Work item:** WL-0MXIGUHD2008AUAQ (parent WL-0MXI997X4001SL06)
**Date:** 2026-12-12
**Question:** is the count-based divergence false positive (WL-0MXF5GLUX000E8HY)
still live in the current source, or only in the stale installed `dist/`?

This is a verification-only record. No `src/` behaviour was changed.

## Method

1. Built `dist/` from the current `src/` in a worktree based on `dev`:

   ```bash
   npx tsc -p tsconfig.json        # the root tsc step of `npm run build`
   ```

   The `build:shared`, `build:herdr` and `postbuild` (Herdr plugin installer)
   steps only build workspace packages / install the Herdr integration; none of
   them affect `dist/commands/sync.js`, so they were skipped inside the linked
   worktree. Result: `dist/commands/sync.js` (52,616 bytes) containing the
   `isAncestorOf` lineage probe at line 558.

2. Drove a representative fixture (bare remote + local store) with the rebuilt
   binary and read `.worklog/logs/sync.log` after each sync:

   ```bash
   node <worktree>/dist/cli.js --json sync
   ```

## Evidence — rebuilt binary

| Sync | Scenario | Remote tip kind | Logged divergence | Full snapshot forced? |
|---|---|---|---|---|
| 1 | first sync (no baseline) | `full` | — | yes (expected) |
| 2 | one dirty item | `delta` | none | no |
| 3 | clean worktree on a delta tip (the false-positive trigger) | `delta` | **none** | **no** |
| 4 | foreign force-pushed delta tip (rewritten chain) | `delta` | `does not descend from the last synced ref` | yes (expected) |

Sync 3 is the parent incident at fixture scale: local 3 items / 1 comment,
remote delta tip 1 item / 0 comments, nothing dirty. The rebuilt binary logs

```text
Remote state: 1 work items, 0 comments
Remote sync kind: delta
Sync summary itemsAdded=0 itemsUpdated=0 itemsUnchanged=3
Sync phase timings: pull=162.1ms persist-items=2.7ms persist-comments=2.5ms export=0ms push=0ms
```

— no `Divergence detected`, no full-snapshot export. The count branch is gated
on `remoteSyncKind !== 'delta'` and is therefore unreachable for a delta tip.

Sync 4 proves the lineage probe runs and that the negative verdict is logged:

```text
Remote sync kind: delta
Divergence detected: the remote delta tip does not descend from the last synced ref e06061e78a5f46a2c55c24bd3092aeac2367a96d — forcing full snapshot
Divergence detected — upgrading to full snapshot export
```

### Gap: the positive (`ancestor`) verdict is silent

A `rg 'Delta-tip lineage' .worklog/logs/sync.log` over the fixture returns
**0** lines. In `src/commands/sync.ts` the delta-tip lineage block logs only
`not-ancestor` and `unknown`; the `ancestor` verdict falls through with no log
line. So on a clean delta tip the probe's verdict is invisible even though it
ran and suppressed the full snapshot. That silent fall-through is the residual
gap already tracked by WL-0MXIGVFSP008BCDF (log the positive verdict) and
WL-0MXIGURSG0026BS0 (tests pinning every branch).

## Evidence — the live SorraAgents store

The live log at 2026-12-12T14:19:39Z shows the pre-fix behaviour:

```text
Remote state: 492 work items, 3 comments
Remote sync kind: delta
Divergence detected: local has 21193 comments, remote has 3 — forcing full snapshot
Divergence detected — upgrading to full snapshot export
```

`sync.log` contains 30 `Divergence detected` lines and **0** `Delta-tip
lineage` lines — consistent with a binary built before the Dec-8 fix (the
stale `dist/`). The last sync in that log (14:20:07Z) was a healthy delta, so
the observed storm is the stale-build / deployment gap, not current source.

## Peer identification (AC2) — ruled out

The "near-empty snapshot" is **not** published by a rogue peer. It is a
legitimate **delta tip** published by the main SorraAgents store itself; the
counts reported as "Remote state" are the delta's change-set counts, not the
remote store.

Evidence from the remote `refs/worklog/data` history (last 60 commits):

- 29 `full` snapshots, **minimum 34,107 records (~50.7 MB)** — none is
  near-empty.
- 31 `delta` tips, the smallest being 5 records (commit `5261d8c51`,
  2026-12-12T10:51:05Z) and 12 records (`968601f5c`, 10:49:43Z).
- The tiny deltas were pushed by `/home/rgardler/projects/SorraAgents`, per
  `sync.log.1`:
  - 10:49:36Z sync → `Remote state: 34 work items, 0 comments`, kind `delta`;
  - 10:50:59Z sync → `Remote state: 4 work items, 1 comments`, kind `delta`;
  - 10:51:09Z sync → `Remote state: 3 work items, 1 comments`, kind `delta`
    → the count branch fires and pushes a 50.8 MB full snapshot
    (commit `63bfa6e92`, 10:51:16Z).

No other checkout or spawned store is involved: the sync-log `file=` path on
every small-delta push is the main SorraAgents store, and the remote commits
alternate `full`/`delta` on the store's own cycle. The full snapshot itself is
always complete (~34k records).

## Conclusions

- **Current source is fixed:** a rebuilt `wl` does not force a full snapshot on
  a delta tip, and the `not-ancestor` verdict is logged and repairs the remote.
- **AC1 logging half is unmet:** the `ancestor` verdict is silent — delegated to
  WL-0MXIGVFSP008BCDF / WL-0MXIGURSG0026BS0.
- **AC2 answered:** no peer publishes a near-empty full snapshot; the counts are
  a delta tip's change set. The remaining shrink-protection work belongs to
  WL-0MXIGVMQQ007LCVT / WL-0MXIGUY0B008JJFK.
- **Deployment gap:** the live storm is the stale installed build. Rebuilding
  and installing current `dist/` is the immediate remediation (sibling
  WL-0MXI99CRR0030TC9).
