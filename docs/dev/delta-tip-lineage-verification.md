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

## Live re-verification after the rebuild (WL-0MXIH78DG004DAX6, 2026-12-12T22:57Z)

The deployment-gap remediation ran on 2026-12-12: the installed build was
rebuilt from current `src/` and the live SorraAgents store was then synced with
that binary.

### Rebuild and relink

`npm run build` in the main checkout `/home/rgardler/projects/ContextHub`
(chains `build:shared`, `build:herdr`, `tsc`, `generate-version.cjs`) exited 0
on 2026-12-12, writing `dist/cli.js` at 22:56:27Z.

| Measurement | Before | After |
|---|---|---|
| `dist/cli.js` mtime | 2026-12-12T15:50:57Z | 2026-12-12T22:56:27Z |
| `src/**/*.ts` newer than `dist/cli.js` | 20 | 1 (`src/version.ts`) |
| Same, excluding generated sources | 20 | 0 |
| `readlink -f /usr/local/bin/wl` | `…/ContextHub/dist/cli.js` | unchanged |
| `wl --version` | `1.5.0` | `1.5.0` (from `src/version.ts`) |

The one "newer" file is `src/version.ts`, which `generate-version.cjs`
rewrites **after** `tsc`, so it is always newer than the build; it is a
generated source that `isGeneratedSource()` excludes, and the non-generated
count — the comparison the guard actually uses — is 0. The link chain is
`/usr/local/bin/wl` → `/usr/local/lib/node_modules/worklog` →
`/home/rgardler/projects/ContextHub` → `dist/cli.js`, so no relink was needed.

The stale-build guard is present in the rebuilt artefact: `dist/cli.js` calls
`staleBuildWarning()` on the `--version` fast path, and a controlled probe
(touching a non-generated `src/` file — content unchanged) made the running
`wl --version` print the warning on **stderr** while stdout stayed exactly
`1.5.0`; `WL_IGNORE_STALE_BUILD=1` silenced it. The source mtime was restored
afterwards, so the checkout is unmodified and the guard is silent again.

### Sync 1 — 2026-12-12T22:57:16Z–22:58:52Z

```text
Local state: 5351 work items, 21207 comments
Remote state: 5351 work items, 21204 comments
Remote sync kind: full
Sync summary itemsAdded=0 itemsUpdated=944 itemsUnchanged=4407
Sync phase timings: pull=8130.7ms persist-items=57562ms persist-comments=6477.5ms export=3011.8ms push=15310ms
```

No `Divergence detected` line and no `Delta-tip lineage` line. The pulled tip
was a `full` snapshot carrying the whole store (5351 items / 21204 comments),
so the count-based branch was reachable and did not fire, and the delta-tip
lineage branch could not run. The push published a `delta` tip (`0ee32b5f2`,
parent `c2a9e6637` — the pulled full tip; the recorded `last-synced-ref`
`c2a9e6637` is an ancestor of it).

### Sync 2 — 2026-12-12T23:01:30Z–23:02:30Z (the delta-tip cycle)

```text
Local state: 5351 work items, 21210 comments
Remote state: 497 work items, 3 comments
Remote sync kind: delta
Sync summary itemsAdded=0 itemsUpdated=494 itemsUnchanged=4857
Sync phase timings: pull=4308.7ms persist-items=33188ms persist-comments=2786.6ms export=3451ms push=14919.7ms
```

This is the cycle the false positive used to break: a delta tip reporting a
497-record change set against a 5351-item local store. **No divergence fired**
and no full snapshot was forced by divergence. The lineage judgement ran and
logged nothing — the silent `ancestor` verdict documented above.

The push was a 50.9 MB `full` snapshot (`23533e8bd`, parent `0ee32b5f2`), but
not because of divergence: the delta cadence was due
(`DEFAULT_FULL_SNAPSHOT_EVERY_N = 10`, `DEFAULT_DELTA_SIZE_THRESHOLD = 1 MB`;
the `__delta_count__` / `__delta_bytes__` rows in `last_export_timestamps`
reset to 0 after a full export, which is what they read now). The export took
3.5 s and the push 15 s, not the 620 s of the original storm, and the remote is
once again a complete snapshot (`sync debug`: remote 5351 items / 21210
comments / 50,968,183 bytes).

### What this adds to the conclusions

- The delta-tip divergence false positive does **not** fire on the rebuilt
  binary against the live store — 0 `Divergence detected` lines across both
  cycles, including the delta-tip cycle that used to storm.
- A 50 MB full export still happens on the **cadence**, not on divergence; a
  cadence-driven full export is expected behaviour, and it must not be
  mistaken for the storm when reading the log.
- The remote is a complete full snapshot again, so the "8 items / 4 comments"
  remote symptom is not reproduced.

## Real-store verification after remediation (WL-0MXIGVSUB0062B5B, 2026-12-13)

Final acceptance evidence for parent WL-0MXI997X4001SL06 AC5, taken on the live
SorraAgents store with a binary rebuilt from the worktree's HEAD `58e20ffed`
(which contains the WL-0MXIGVFSP008BCDF positive-verdict logging and the
WL-0MXIGVMQQ007LCVT shrink guard).

### Build

`npx tsc -p tsconfig.json` from the worktree, no `src/` changes: the resulting
`dist/commands/sync.js` is 62,803 bytes and contains both the `Delta-tip
lineage` logging (4 occurrences) and the `Shrink guard` refusal path.

### Consecutive syncs in this session (delta mode)

Run with `node <worktree>/dist/cli.js sync --worklog-dir …/SorraAgents/.worklog`:

```text
12:28:36Z–12:28:44Z  Local state: 5353 items / 21232 comments
  Remote state: 2 work items, 1 comments   Remote sync kind: delta
  Delta-tip lineage confirmed: … descends from the last synced ref 7a3454297… — no divergence
  Sync phase timings: pull=3095.6ms persist-items=1488.5ms persist-comments=2551.3ms export=0ms push=0ms
12:30:14Z–12:30:21Z  Local state: 5353 items / 21232 comments
  Remote state: 2 work items, 1 comments   Remote sync kind: delta
  Delta-tip lineage confirmed: … descends from the last synced ref af712ef2… — no divergence
  Sync phase timings: pull=2760.4ms persist-items=1275.6ms persist-comments=2512.2ms export=0ms push=0ms
12:36:29Z–12:36:42Z  Local state: 5353 items / 21234 comments
  Remote state: 0 work items, 0 comments   Remote sync kind: delta
  Delta-tip lineage confirmed: … descends from the last synced ref c536fe06e… — no divergence
  Sync phase timings: pull=3146.9ms persist-items=1111.3ms persist-comments=2100.2ms export=726.7ms push=4920.9ms
  published 1b4c0a11a (24,073-byte delta)
```

No `Divergence detected` line in any cycle. The first two took the §5.4
zero-change fast path (`export=0ms`/`push=0ms`) because nothing was dirty; the
third exported and pushed a ~24 KB delta. A concurrent session's sync at
12:34Z also published a delta, so the store kept cycling as deltas while this
verification ran.

### Two consecutive syncs that did upload a delta (after the 04:49Z rebuild)

The consecutive cycles immediately preceding those two each published a small
delta tip, both logging the positive lineage verdict:

| Sync (UTC) | Tip committed | Tip bytes | Phase timings |
|---|---|---|---|
| 10:21:59–10:22:13 | `7a3454297` (parent `025554d0b`) | 24,002 | export=743.2ms push=5193.5ms |
| 12:02:07–12:02:25 | `af712ef27` (parent `7a3454297`) | 23,047 | export=1405.9ms push=5168.1ms |

The push phase is network-bound (~5 s), not a 50 MB snapshot rebuild.

### Re-anchor plus chain replay matches the local store exactly

Walking the remote `refs/worklog/data` history:

| Commit | Kind | Bytes | Items | Comments |
|---|---|---|---|---|
| `2c15bbf12` (2026-12-12T23:44:37Z) | `full` | 50,968,180 | 5351 | 21210 |
| `e433b2d77` (23:46:30Z) | `delta` | 32,802 | — | — |
| `025554d0b` (2026-12-13T01:24:31Z) | `delta` | 353,805 | — | — |
| `7a3454297` (10:22:10Z) | `delta` | 24,002 | — | — |
| `af712ef27` (12:02:22Z) | `delta` | 23,047 | — | — |
| `c536fe06e` (12:34:19Z) | `delta` | 936 | — | — |
| `1b4c0a11a` (12:36:39Z) | `delta` | 24,073 | — | — |

Replaying that chain with the production `replayRemoteDeltaChain()` (rebuilt
`dist/sync/remote.js`) against the tracking ref returns **5353 work items /
21,234 comments** — identical to the local SQLite store read in the same
breath. The remote is a complete, converged store, not a near-empty
8-item/4-comment snapshot, and no cycle after the re-anchor re-published a full
snapshot.

## Conclusions

- **Current source is fixed:** a rebuilt `wl` does not force a full snapshot on
  a delta tip, and the `not-ancestor` verdict is logged and repairs the remote.
- **AC1 logging half is unmet:** the `ancestor` verdict is silent — delegated to
  WL-0MXIGVFSP008BCDF / WL-0MXIGURSG0026BS0.
- **AC2 answered:** no peer publishes a near-empty full snapshot; the counts are
  a delta tip's change set. The remaining shrink-protection work belongs to
  WL-0MXIGVMQQ007LCVT / WL-0MXIGUY0B008JJFK.
- **Deployment gap:** the live storm was the stale installed build. The
  installed `dist/` has been rebuilt from current `src/` and the live store
  re-synced cleanly (see the re-verification above, WL-0MXIH78DG004DAX6);
  keeping the rebuild/relink procedure explicit is the remaining follow-up
  (WL-0MXIH6IE0007NN60).
- **Post-remediation acceptance (WL-0MXIGVSUB0062B5B):** on the live store
  consecutive syncs ran in delta mode with the positive lineage verdict logged
  and no divergence (one of them uploaded a ~24 KB delta), the two consecutive
  syncs before that each uploaded a ~23–24 KB delta, and replaying the remote
  chain (one complete 50.9 MB full snapshot plus deltas) reconstructs exactly
  the 5353-item / 21,234-comment local store.
