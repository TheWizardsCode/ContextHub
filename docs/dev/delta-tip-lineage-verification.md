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
