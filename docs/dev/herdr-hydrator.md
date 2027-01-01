# Herdr hydrator — self-healing `in_progress` claims

Work item: WL-0MSOJLZD9004P8PI
Folded-in scope: WL-0MTTSWE0G008M1VA (no-activity / claim-age timeout, 2026-09-13)
Active-detection rework: WL-0MV1BWETT005GSUJ (pane-title detection, 2026-10-16)
Second busy signal (live claim holder) + release trail: WL-0MVWDAZL10025P8J,
WL-0MVWDB3IG004NRIU, WL-0MVWDB7F2003SORI, WL-0MVWDBB4X007D2GS (2026-10-31)
Bounded demotion write, per-candidate isolation, ungated safety sweep:
SA-0MXQ4925A008HPOP (2026-12-31) — see
[Bounded write and per-candidate isolation](#bounded-write-and-per-candidate-isolation-sa-0mxq4925a008hpop)
and
[Non-visibility-gated safety sweep](#non-visibility-gated-safety-sweep-sa-0mxq4925a008hpop).

## Problem

Work items claimed as `in_progress` are correctly excluded from downtime
dispatch (single-flight — an active claim owns them). But there is no
automatic mechanism to detect claims that are **stuck**: status `in-progress`
with no matching agent pane (pane closed, session died, claim abandoned).
Such items linger at the top of the queue and are never re-selected — they
block themselves and top the Herdr selection list as non-dispatchable wall
items (RCA `WL-0MTTS9FY00055QJV`, root cause E; evidence
`AH-0MTP19DG100472CV`).

## Design

The hydrator is a scheduler task inside the worklist pane process, exactly
like the downtime worker:

1. **Every 30 s** — `wl list --status in-progress --json` (all in-progress
   items for the pane's worklog root).
2. **Fetch live panes** — `herdr pane list --workspace <id>`; keep panes in
   the **current workspace** (`HERDR_WORKSPACE_ID`; panes without a workspace
   id are always included — fail-open toward "active").
3. **Match (primary signal)** — a pane whose **title contains** the item's
   work-item ID (e.g. `Downtime triggered implement Foo - WL-…`) counts as
   active. Every pane spawned for an item is titled by the shared
   `pane-title.ts` builders (manual, shell, downtime), and
   `truncatePaneTitlePreservingSuffix` keeps the ID as a trailing suffix
   under truncation, so the ID reliably appears in the title.
3b. **Match (second signal, WL-0MVWDAZL10025P8J / WL-0MVWDB3IG004NRIU)** — a
   **live claim holder** counts as active too: the per-child lock
   `<worklog>/locks/child-<id>.lock` is currently `flock`ed (or its recorded
   `pid` is alive and not a recycled pid). This is what keeps a **pane-less
   driven session** (`implement.py drive` → `pi -p` is headless by design)
   busy. Only items WITHOUT a pane match are probed, in ONE batched local
   probe per cycle (`claim-lock.ts`, zero `wl`/`herdr` spawns), so the pane
   rule stays primary and is never narrowed; see
   [Claim-holder probe](#claim-holder-probe-how-heldness-is-measured-wl-0mvwdazl10025p8j).
4. **Demote (release)** any item with no matching pane **and** no live claim
   holder, in this precedence order — `held` is evaluated **after** the
   `in_review` and `blocked` branches, so a live claim only suppresses the
   `open` release:
   - stage `in_review` → `status=completed`, stage `in_review`
   - an active outbound dependency blocker → `status=blocked` (stage
     repaired to a compatible value, e.g. `plan_complete` when the claim
     sat at `in_progress`)
   - otherwise → `status=open` at the claimed stage, repaired with
     `compatibleStage(stage, 'open')` only when the claimed stage is not
     valid for `open` (WL-0MX3UUY4N009PRJP: a `plan_complete` claim stays
     `plan_complete` on release instead of being forced back to
     `intake_complete`, so the dispatcher resumes the next tier rather than
     re-running the plan tier). This is the folded-in no-activity/claim-age
     timeout release: a no-pane claim is released regardless of activity
     age, reusing the existing 2 h dispatch stale window
     `DOWNTIME_AUDIT_STALE_WINDOW_MS` as the activity bound)

   Every release clears the scheduling hold and leaves a trail — see
   [Release trail](#release-trail-wl-0mvwdb7f2003sori).
5. **Focus-resume** — the hidden→visible transition runs the check
   immediately (same runner, no interval wait).
6. **Safety sweep (SA-0MXQ4925A008HPOP)** — while the pane is HIDDEN a second
   timer (`stale-claim-sweep`, `HYDRATOR_SWEEP_INTERVAL_MS` = 60 s) runs the
   same cycle with no visibility gate, so a claim whose pane died while the
   operator looked elsewhere is still released.

### Why pane titles, not tabs

An earlier revision matched the exact **label** of a workspace **tab**
(`herdr tab list`). That proved unreliable in practice
(WL-0MV1BWETT005GSUJ): tabs are created by the dispatcher *anchor* as a
placement side effect, so an item being dispatched can be evaluated before
its tab exists (a false-demotion race), and tabs can be re-parented or
renamed by the operator. Pane **titles** are set at spawn time, always carry
the item ID as a preserved suffix, and survive re-parenting — matching them
is the simple, reliable rule the producer directed:

> "It should be simple. Look for a pane in this workspace with the work item
> id as the title. If it exists then work item is busy."

That pane rule remains the **primary** signal. The live claim holder
(second busy signal, below) is a **second, mechanically verifiable** signal
added for pane-less driven sessions — an addition, never a replacement, so no
existing behaviour is narrowed.

### Safety (fail-open, never crash, never false-demote)

- An unavailable / unparseable `wl list` or `herdr pane list` **aborts the
  cycle without demoting** (no demotion on ambiguous evidence).
- An item with a matching pane is never touched (the dep query is skipped
  entirely for it).
- A dependency lookup failure treats the item as not-blocked and still
  releases it to `open`. The release still writes the
  [release audit comment](#release-trail-wl-0mvwdb7f2003sori), so the fail-open
  is explicable from the item alone (the same rule the dependency reconciler
  applies, WL-0MX8YZB7W001OAS3).
- **The claim-holder probe fails open, deliberately.** An unreadable /
  unenumerable `locks/` directory, a corrupt or empty lock file, an
  unexpected `fs`/`flock` error, an undecidable probe, a probe step timeout,
  or a missing per-item verdict each **suppress demotion** with a named
  reason (`locks-dir-unreadable`, `corrupt-lock-file`, `probe-error`,
  `claim-probe step timeout`, …) instead of releasing the claim. The
  asymmetry is intentional: ambiguity ⇒ no demotion, affirmative death ⇒
  release.
- **Pid-reuse guard.** The recorded-`pid` fallback is trusted only when the
  lock's `started_at` is not earlier than the recorded process start time;
  a recycled pid can therefore never be read as a live claim — the probe
  reports `held` (`pid-reuse-suspected`) and logs the reason.
- A failed `wl update` is logged and left unchanged (counted as skipped).
- **Cycle-level** lookups (`in-progress-list`, `pane-list`, the batched
  `dep-list`, the batched `claim-probe`) still abort the cycle on an
  unavailable result or a step timeout — no demotion on ambiguous evidence.
  A **per-candidate** step failure does not: see
  [Bounded write and per-candidate isolation](#bounded-write-and-per-candidate-isolation-sa-0mxq4925a008hpop).
- Visibility-gated: the `hydrate` task spawns zero `wl`/`herdr` processes
  while the worklog tab is hidden — with the exception of the ungated
  [safety sweep](#non-visibility-gated-safety-sweep-sa-0mxq4925a008hpop),
  which runs only while hidden.
- Single-flight + scheduler watchdog (`HYDRATOR_RUN_TIMEOUT_MS`): a hung
  run is abandoned and retried on the next tick, never wedging the task.

## Bounded write and per-candidate isolation (SA-0MXQ4925A008HPOP)

**Evidence (2026-12-31, loaded SorraAgents store).**
`.worklog/logs/hydrator.log` recorded `demotion-apply timeout elapsed 5000ms`
on 19 consecutive 30 s ticks (11:32 → 11:50) with no release after 11:32: the
demotion write ran `wl update <id> --status … --stage … --assignee ""` with the
**automatic re-sort** enabled, which rewrites the queue's `sortIndex` on every
write. On a loaded store that exceeded `HYDRATOR_STEP_TIMEOUT_MS` (5 s), and the
step timeout **aborted the whole cycle**, so every candidate behind the head
item starved.

Three changes:

1. **Bounded write.** The release now passes `--no-re-sort`:
   `wl update <id> --status … --stage … --assignee "" --no-re-sort
   [--if-assignee <prev>] --json`. A demotion moves ONE row and has no business
   re-sorting the queue; the rest of the release contract (hold clear, CAS
   guard, audit comment) is unchanged.

   *Measured* on a copy of the loaded SorraAgents store (2,825 items, 5
   in-progress candidates, median of 5 runs per variant):

   | Write | Median | Range |
   |---|---|---|
   | with automatic re-sort (before) | 1,440 ms | 1,329–1,496 ms |
   | `--no-re-sort` (after) | 438 ms | 413–451 ms |

   ≈3.3× faster, ~1.0 s saved per release, and the write sits far inside the
   5 s step budget (the 5 s+ blow-out was measured on the larger, more loaded
   store of 2026-12-31 before `SA-0MXQ490W8005PKUJ` reduced re-sort cost).
2. **Per-candidate isolation.** A `dep-list` or `demotion-apply` step timeout
   now leaves THAT candidate untouched and continues the loop; the cycle
   returns `ok: true` and reports `timedOut` / `failed` separately from
   `skipped` (each such candidate is still counted in `skipped`, since it was
   left untouched). A late-landing write cannot clobber a new holder: the
   release keeps its `--if-assignee` CAS guard.
3. **Ungated safety sweep** — see below.

## Non-visibility-gated safety sweep (SA-0MXQ4925A008HPOP)

The visibility gate is right for the *refresh* work of a hidden tab, but wrong
for claim SAFETY: on 2026-12-31 the runner stopped at 11:50 the moment focus
left the Work Items pane, so every claim whose pane died while the operator
looked elsewhere stayed `in-progress` until focus returned.

`createStaleClaimSweep()` is the same `runHydrationOnce` cycle with **no**
visibility probe, driven by the `stale-claim-sweep` scheduler task
(`HYDRATOR_SWEEP_INTERVAL_MS` = 60 s, single-flight, same watchdog). The task
invokes it only while the pane is hidden — when the pane is visible the
ordinary 30 s `hydrate` tick already covers the queue, so the visible path
pays zero extra spawns. Both busy signals are unchanged by construction
(same cycle): a **matching pane title** and a **live claim holder** each still
suppress the release, and the claim grace window still applies.

## Claim grace window: claim age from `claimedAt` (WL-0MYBS26HW004NYYT)

A dispatched item's pane title is set at spawn time, but a hydrator tick can
land in the gap between the dispatch claim and the pane title becoming
readable. The claim grace window (default `HYDRATOR_CLAIM_GRACE_MS` = 120 s,
overridable via the `hydratorClaimGraceMs` settings key) bounds that gap: an
item claimed within the window is never released even with no visible pane;
past the window, the release rule applies. The grace branch behaves like
`held` — evaluated after `in_review → completed` and `blocked`, so it
suppresses only the release to `open`.

**Claim age is `now − claimedAt` — never `updatedAt`/`activityAt`.**
`claimedAt` is the dedicated claim instant (see
[the migration guide](../migrations/claimed_at.md) and
[DATA_SYNCING.md](../../DATA_SYNCING.md)): it is set when `assignee` becomes
non-empty, re-stamped when it changes to a different holder, cleared when it is
cleared, and never rewritten by status/stage edits, comments, re-sort or sync
merges. `updatedAt`/`activityAt` are the wrong source because `wl sync` and the
automatic re-sort rewrite them on every row (sortIndex churn) — deriving claim
age from them would reset every claim's age on each sync and pin a dead claim
forever on a constantly-syncing checkout.

**Fallback (fail-open toward keeping).** When `claimedAt` is missing or
unparseable the claim age is unknowable and the hydrator treats the claim as a
fresh claim inside the grace window — it is **kept**, never released. The
asymmetry is deliberate: a stuck claim is recoverable, a released claim under a
live agent is not.

## Claim-holder probe: how heldness is measured (WL-0MVWDAZL10025P8J)

The second busy signal (a live per-child claim holder) is measured by the
local, side-effect-free probe in `packages/herdr/src/claim-lock.ts`. The
mechanism was spiked and measured on the dev host on 2026-10-31:

| Candidate | Result | Measured cost (50 candidates) |
|---|---|---|
| `flock(1)` spawn, fd-redirect form `sh -c 'flock -n -E 75 9 9<"$1"' sh <path>` | rc 0 = free, rc 75 = held, rc 2 = cannot open | ~7.6 ms/candidate (~0.4 s per batch, one spawn each) |
| One `/proc/locks` snapshot per batch + one `stat` per candidate (`dev:inode`) | Linux-only; zero spawns | ~0.2 ms/candidate (~10 ms per batch) |

**Chosen: hybrid** — on Linux the probe takes one `/proc/locks` snapshot per
batch and maps each candidate with a single `stat`; when `/proc/locks` is
unavailable (non-Linux, or a mount namespace that hides it) it falls back to
the portable fd-redirect `flock` spawn. Neither path creates, truncates or
rewrites a lock file, and neither blocks: plain `flock -n <path>` is never
used because util-linux 2.41.3 has no `--no-create` and would create a missing
lock file. Both paths stay far inside the 5 s per-step budget
(`HYDRATOR_STEP_TIMEOUT_MS`).

Heldness is decided per candidate by, in order: a held `flock` ⇒ `flock-held`
(held); a free `flock` with a live recorded `pid` ⇒ `pid-alive` (held, guarded
by the `started_at` vs process-start pid-reuse check ⇒ `pid-reuse-suspected`
when inconsistent); a free `flock` with a provably dead `pid` ⇒ `stale` (the
only held-file release path); no lock file ⇒ `no-lock-file`; and any ambiguity
(unreadable `locks/`, corrupt metadata, unexpected `fs`/`flock` error) ⇒
`held` with a named reason.

## Selection-list in-progress marker (WL-0MV1BWETT005GSUJ)

Demotion alone is not enough for the selection list: an item whose worklog
status is still `open` (e.g. a claim released before its pane was re-opened)
would show no marker even though a work-item pane is open. To make the marker
reflect pane existence directly, the same pane-title lookup also drives a
display overlay:

- `markItemsActiveByPane(items, activeIds)` recursively stamps
  `status = 'in-progress'` on every item whose ID is in the active pane set,
  so the row renders the in-progress icon and the item is placed in its band's
  `<Band> Group N` section.
  It is **idempotent**: each item's pre-marker status is captured on first
  sight (a non-enumerable `Symbol` property) and restored on every later
  pass, so a **closed** pane clears the marker back to the true worklog
  status without a `wl` re-fetch.
- The same pass also drives the row's **green-circle icon** (the agent slot
  of the icon prefix): an item with a matching pane gets
  `agentState = 'working'` (the green circle) and an item without one gets it
  cleared. This is the producer's rule — the green circle appears exactly
  when a work-item pane is open in this workspace and never otherwise. The
  icon no longer depends on the event-driven agent-status tracker
  (WL-0MSBQUJQX005RAT9), which could not honour that invariant (a
  freshly-spawned/`unknown` pane is absent from `herdr agent list` and was
  pruned — losing its icon permanently; an agent `done` state pruned the
  icon even while the pane stayed open).
- `applyActivePaneMarkers(items, listActivePanes, workspaceId)` fetches the
  workspace panes (fail-open) and applies the marker; the production wiring
  injects it into `runWorklistTui`'s `applyActivePaneMarkers` seam from
  `index.ts`.
- **Update cadence.** Opening or closing a work-item pane does **not** touch
  the worklog DB, so the DB-change-gated refresh tick can never update this
  marker for it. The worklist therefore re-applies it on the initial load, on
  every full refresh, on the `active-pane-marker` scheduler task (the
  hydrator cadence, `HYDRATOR_INTERVAL_MS`), on focus-resume, and after pane
  lifecycle events (`pane_agent_status_changed` / `pane_agent_detected` /
  `pane_closed` / `pane_exited`) so the green circle tracks open/closed
  panes without the 30 s wait. The marker task spawns only `herdr pane list`
  (never `wl`), so the zero-`wl`-when-idle guarantee holds; it is
  visibility- and typing-gated like the hydrator.
- Terminal `in_review`/`completed` items are deliberately left untouched by
  the STATUS marker: they already carry the review/audit marker and belong
  in the In Review group. The green circle STILL reflects pane existence for
  them — an open pane means the item is being worked regardless of stage.

## Release trail (WL-0MVWDB7F2003SORI)

When the hydrator releases a claim it must not leave the item parked on a
scheduling hold. A non-empty `assignee` is that hold (WL-0MV85WDOM007BKF8), so
a release that writes only `--status`/`--stage` produces a permanently
undispatchable item (live evidence: `LP-0MVUH9OMY004MQ3U` sat at
`open/intake_complete` with `assignee=Map` after its release). Every release
therefore:

- **clears the hold with a compare-and-swap** — `wl update <id> --status …
  --stage … --assignee "" --if-assignee <observed holder> --json`. The CAS
  mirrors `rollbackClaimWorkItem()` in `fetcher.claim.ts`, so a concurrent assignee
  change is never clobbered; when the item had no holder there is no
  `--if-assignee` guard.
- **records the previous holder in the release audit comment** — `wl comment
  add <id> --comment "<deciding signal>; previous assignee: <holder|(none)>"
  --author herdr-hydrator --json`, e.g. `released because no pane and claim
  holder dead; previous assignee: implement` (`HYDRATOR_COMMENT_AUTHOR`). A
  comment failure is logged and tolerated: the demotion stands and the cycle
  continues — the `[hydrator] released …` log line remains the primary local
  trail.
- **logs the deciding signal** — `[hydrator] kept <id>: live claim holder pid
  <pid> session <sid>` on suppression, and `[hydrator] released <id>: … (no
  pane, claim holder dead)` (or `(no matching pane)` when no lock was
  involved) on release. Kept (pane-matched or held) items emit neither an
  assignee clear nor a comment.

This is the same audit-trail convention the **dependency reconciler** applies
when it clears a `blocked` status: a `blocked → open` clear by
`reconcileDependentStatus` / `reconcileBlockedStatus` writes an item comment
naming the reason and the actor, and withholds the clear while an undiscoverable
foreign dependency may still be active. See
[dependency reconciliation — No silent clears](../dependency-reconciliation.md#no-silent-clears-wl-0mx8yzb7w001oas3).

## Non-goals (deliberate)

- **No wall-clock TTL and no heartbeat.** `started_at` age and file existence
  are never liveness evidence — the lock file persists after release (all 40
  `child-*.lock` files measured on the llm store on 2026-10-31 recorded dead
  pids). Only kernel `flock` heldness — with the guarded pid fallback — is.
  A TTL would re-create `WL-0MSOJLZD9004P8PI`'s original stuck-claim defect.
- **No new protocol and no cross-repo dependency.** The probe reads the
  existing lock sidecar defensively and sits behind an injected seam, so the
  lock format can change without touching orchestration.
- **No change to dispatch, the worklist selection marker, the drive
  orchestrator or `implement.py`.** The claim holder is an additional busy
  signal, not a second dispatcher.
- **Orphaned-lock cleanup and hydrator log rotation are separate items**, not
  part of this design.

## Files

- `packages/herdr/src/hydrator.ts` — module: ID extraction, active-pane
  matching (`collectPaneWorkItemIds` / `isActivePaneMatch`), demotion
  decision, pane-based selection-list marker (`markItemsActiveByPane` /
  `applyActivePaneMarkers`), compatibility repair, orchestration
  (`runHydrationOnce`), visibility-gated runner (`createHydratorRunner`),
  ungated safety sweep (`createStaleClaimSweep`,
  `HYDRATOR_SWEEP_INTERVAL_MS`), production deps
  (`createProductionHydratorDeps`).
- `packages/herdr/src/hydrator.test.ts` — unit tests (AC6 map below),
  including the pure pane-marker helper.
- `packages/herdr/src/hydrator.fixtures.ts` — recording exec seam +
  worst-case pane/item fixtures.
- `packages/herdr/src/worklist.ts` — registers the `hydrate`,
  `stale-claim-sweep` and `active-pane-marker` scheduler tasks, hooks the
  focus-resume path, and
  applies the injected `applyActivePaneMarkers` marker on the initial load,
  each refresh, the marker cadence, and focus-resume.
- `packages/herdr/src/worklist-active-pane-marker.test.ts` — integration
  tests for the selection-list marker wire-up (marker shown/hidden/scope).
- `packages/herdr/src/index.ts` — production wiring of the
  `applyActivePaneMarkers` seam.
- `packages/herdr/src/pane-title.ts` — `truncatePaneTitlePreservingSuffix`
  keeps the work-item ID visible in truncated pane titles, which is what makes
  the pane-title match reliable.
- `packages/herdr/src/claim-lock.ts` — `probeClaimHolders`, the local
  claim-holder heldness probe (mechanism, fail-open rules and measured cost
  above).
- `packages/herdr/src/claim-lock.test.ts` — probe contract tests (real
  `flock` holder process, stale fixtures, fail-open error classes, pid-reuse
  guard, bounded cost, no side effects).

## Test map (AC6)

| Requirement | Test |
|---|---|
| ID extraction | `extractWorkItemIdsFromText` |
| active-pane matching (title contains ID, workspace-scoped) | `active-pane matching` |
| in_review → completed | `decideDemotion` + `runHydrationOnce` |
| dependency-blocked → blocked | `decideDemotion` + `runHydrationOnce` |
| else → open | `decideDemotion` + `runHydrationOnce` |
| stage/status compatibility | `compatibleStage`, blocked-at-`in_progress` case |
| focus-resume immediate run | `createHydratorRunner` (visibility flip) |
| selection-list marker (pane → in-progress) | `pane-based active marker (selection list)` + `worklist-active-pane-marker.test.ts` |
| green circle (pane → `agentState`) stamp/clear | `markItemsActiveByPane` cases + `worklist-active-pane-marker.test.ts` |
| event-driven pane refresh (no `herdr agent list` exec) | `worklist-agent-state-event.test.ts` |
| fail-open error paths | `runHydrationOnce` (missing list, missing panes, failed demotion) |
| claim-holder heldness (probe) | `claim-lock.test.ts` — live `flock` holder, dead holder, missing file, fail-open classes, pid-reuse guard, bounded cost, no side effects |
| held suppresses only the `open` release | `decideDemotion` + `runHydrationOnce` “suppresses the open release while a claim holder is live”, “held never overrides the in_review → completed branch”, “held never overrides the blocked branch” |
| pane match stays primary (zero probes) | `runHydrationOnce` “never probes an item with a matching pane”, “queries the batched probe once per cycle…” |
| dead holder still released | `runHydrationOnce` “releases a pane-less item whose recorded holder is dead, logging the dead-holder signal” |
| probe fail-open (timeout / throw / missing verdict) | `runHydrationOnce` “aborts the cycle (no demotion) when the claim-probe step exceeds its budget” and the throw/abnormal + missing-verdict cases |
| kept / released log lines name the signal | `runHydrationOnce` kept/released log assertions |
| release clears the hold (CAS) + audit comment | `runHydrationOnce` argv assertion (`--assignee "" --if-assignee <prev>`) + `buildReleaseComment` cases |
| demotion write opts out of the re-sort (SA-0MXQ4925A008HPOP AC1) | `createProductionHydratorDeps` argv assertion (`--no-re-sort`, with and without a holder guard) |
| one slow/failing candidate does not block later ones (AC2) | `per-candidate isolation` + the rewritten `per-step timeouts (AC2)` per-item case |
| sweep runs while the pane is hidden (AC3) | `stale-claim safety sweep` “runs the cycle while the Work Items pane is hidden” |
| sweep respects the pane / claim-holder guards (AC3) | `stale-claim safety sweep` guard cases |
| sweep is single-flight (AC3) | `stale-claim safety sweep` “an overlapping tick is skipped” |

## Related

- `WL-0MSOJLZD9004P8PI` (this feature) · `WL-0MTTSWE0G008M1VA` (folded-in
  no-activity timeout, deleted) · `WL-0MTTS9FY00055QJV` (RCA root cause E) ·
  `WL-0MSJ4E8UA005KG9Y` (pane-title format, completed) ·
  `WL-0MV1BWETT005GSUJ` (pane-title active-detection rework, this item) ·
  `WL-0MSBQUJQX005RAT9` (agent-panes association — now record-keeping only;
  the row green-circle icon is pane-title existence, WL-0MV1BWETT005GSUJ) ·
  `SA-0MXQ4925A008HPOP` (bounded write, per-candidate isolation, ungated
  safety sweep) · `SA-0MXQ48JPL0005LV6` (parent: prevent stranded dispatcher
  claims and `wl` write-amplification stalls) · `SA-0MXQ490W8005PKUJ`
  (automatic re-sort opt-out that reduced the write amplification).
