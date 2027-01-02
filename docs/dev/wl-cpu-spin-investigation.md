# `wl` CLI CPU-spin investigation (worklist / next / create)

**Work item:** SA-0MXQ495X0001N3Q9 — *Watchdog hung wl CLI invocations and fix
the worklist/create CPU spin*
**Date:** 2026-12-31
**Related:** WL-0MXQU2BOH0005I33, WL-0MXRJ6VVT004BVS9, WL-0MXROQ22J004B3A9,
WL-0MXROR52A008O04A (all in the ContextHub worklog), SA-0MXQ490W8005PKUJ
(auto-resort write amplification), SA-0MXQ4925A008HPOP (hydrator step isolation).

## Incident

On 2026-12-16 two `wl` CLI processes spun at ~99 % CPU until they were
SIGKILLed:

- `wl worklist -n 20 --json` on the ContextHub worklog (98 % CPU, 1 h 32 m);
- `wl create --title ...` on the SorraAgents worklog (99 % CPU, 33 m).

Every bounded herdr caller timed out against the wedged child, machine load
reached ~19, and the `timeout` wrapper's `SIGTERM` did not reap the spinning
node process (the busy loop blocked node's event loop).

## Root cause (identified)

A corrupt `parentId` cycle in the store — a row whose `parentId` points to
itself or into a parent loop, leaked by a test fixture — made unguarded
ancestor-chain walks spin forever:

| Path | Unguarded walk | Fix |
|---|---|---|
| `wl worklist` / `wl next` browse feed | `orderItemsByHierarchySortIndexSkipCompleted` / `getAllWorkItemsOrderedByHierarchySortIndexSkipCompleted` ancestor loop (`packages/shared/src/persistent-store.ts`) plus the selection helpers `isInProgressSubtree`, `getDescendants` | cycle-safe `seen` sets — WL-0MXRJ6VVT004BVS9 (`436a27c57`), WL-0MXROQ22J004B3A9 (`3a8a5fb92`) |
| `wl create` / `wl update` critical-priority promotion and delete depth sort | `cascadePriorityPromote` / `getDepth` (`packages/shared/src/database/hierarchy.ts`) | `visited` set — WL-0MXROQ22J004B3A9 |
| write path (new leaks) | no cycle validation on `wl create --parent` / `wl update --parent` | refusal with `error: "parent-cycle"` — WL-0MXROR52A008O04A |
| `wl show --children` | ancestors loop in `src/commands/show.ts` | `seenAncestors` set seeded with the item id — SA-0MXQ495X0001N3Q9 (`366e8aaa6`), regression-tested for self-parent and mutual 2-cycle fixtures by WL-0MXT0XZN2008XOCL |

The `wl create` incident also had a write-amplification aggravator: automatic
re-sort rewrote hundreds of rows per mutation. That is now bounded/opt-out
(`WL_NO_AUTO_RESORT`, `WL_AUTO_RESORT_MAX_ROWS`, default budget 50 active
rows) in SA-0MXQ490W8005PKUJ, so a re-sort is skipped on the large SorraAgents
backlog instead of walking its full hierarchy per write.

Recorded RED evidence for the original hang (WL-0MXRJ6VVT004BVS9 comment,
2026-12-17): the regression child process under a 60 s `spawnSync` cap exited
`124` (hang) on the unfixed code, and ran in **29 ms** with the fix. The
regression suite is `tests/next-parent-cycle-regression.test.ts`.

## Live stores checked (2026-12-31)

A recursive scan of every `parentId` chain found **0 parent cycles** in both
live stores (self-parent or longer loops):

- `/home/rgardler/projects/ContextHub/.worklog/worklog.db` — 5,759 items, 0 cycles
- `/home/rgardler/projects/SorraAgents/.worklog/worklog.db` — 5,812 items, 0 cycles

## Reproduction on a large DB copy

Fixture: a copy of the pre-maintenance SorraAgents database
(`backups/worklog.db.2026-12-31T222421`, 236,212,224 bytes, 5,812 items,
26,004 comments) at `/tmp/wl-spin-repro/.worklog/`. One item was created and
then corrupted through raw SQL to `parentId = id` — the exact state the
production leak created (write paths now refuse it).

Commands were run against the current worktree CLI (`npx tsx src/cli.ts`) with
`WL_CACHE_DISABLED=1` and a 60 s wall-clock cap each:

| Command | Exit | Wall time | Result |
|---|---|---|---|
| `wl worklist -n 20 --json` | 0 | 4.9 s (tsx startup included) | `success: true`, 20 browse entries, 42 critical; cycle row skipped |
| `wl next --json` | 0 | 3.4 s | `success: true`, ordinary open root selected; cycle row skipped |
| `wl create -t "Plain create on corrupted store" --json` | 0 | 2.6 s | `outcome: "created"` |
| `wl create -t "Critical child under cycle" --parent <cycle-id> --priority critical --json` | 1 | 2.4 s | refused: `error: "parent-cycle"`, message names the cycle |
| `wl show <cycle-id> --children --json` | 0 | 2.3 s | `success: true`, `ancestors: []` (bounded, never loops) |

No command spun or approached the 60 s cap, and no `wl` child outlived its
caller. The trigger is reproducible on a large DB copy; the infinite-loop
behaviour is not reproducible on the current tree because the ancestor walks
are cycle-guarded.

## Residual work

None on these commands. `wl worklist`, `wl next`, `wl create` and `wl show`
all terminate in bounded time on a store containing a parent cycle. The
herdr-side hard-timeout watchdog for any future hung `wl` is covered by
SA-0MXQ495X0001N3Q9 AC2 (see the maintenance runbook and
`packages/herdr/src/hard-kill-exec.ts`).
