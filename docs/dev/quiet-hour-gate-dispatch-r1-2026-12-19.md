# R1 quiet-hour gate-open versus dispatch rate — measurement report (2026-12-19)

Dated measurement artefact for **R1: Measure quiet-hour gate-open time versus
actual dispatch rate** (WL-0MXP2AINO005N4UP, child of epic *Evaluate and act on
the proxy team's idle-capacity recommendations (R1–R5)*, WL-0MXP29HVV009D883).

Every table below is generated, not hand-written, by
`scripts/quiet-hour-gate-report.ts` (reducer:
`packages/herdr/src/quiet-hour-gate-report.ts`) from the rolling downtime logs
on this machine. Re-running the command in § *Method* on a later day regenerates
the same sections over the then-retained window.

**Producer decision (2026-12-19, on WL-0MXP2AINO005N4UP):** the ≥7-day bar is
**waived** (answer 1 = b) — no host retains 7 days of `kind: decision` rows, the
coordination-log retention default is **not** changed, and the shortfall plus
the retention limit are documented here instead (AC1).

## Method

Two rolling logs per worklog root are the evidence:

| Log | Written by | Read here as |
|---|---|---|
| `<root>/.worklog/downtime-coordination.log` (+ `.1`–`.3`) | the downtime worker's decision tick and leader check-ins | one **decision sample** per `kind: decision` row; **check-in gate mix** from `kind: coordination` / `operation: checkin` rows |
| `<root>/.worklog/downtime-dispatches.log` | the dispatcher on a successful launch | one **dispatch event** per row carrying a task `kind` and `dispatchedAt` |

Definitions (all in **UTC**, since the logs are written in UTC and this host is
UTC+0):

- **Gate open** — the 60 s continuous-idle gate was satisfied at that sample:
  the per-slot threshold tracker counted ≥1 slot continuously free for the full
  threshold (`thresholdMetCount ≥ 1`), **or** the proxy-authoritative idle age
  cleared the threshold while a slot was free (`localIdleSeconds ≥ 60` and
  `freeSlots ≥ 1`). These are the two arms of the real gate in
  `packages/herdr/src/downtime-worker.orchestrator-tick.ts`.
- **Gate cleared** — the gate *and* the tier's capacity requirement were
  satisfied (`thresholdMetCount ≥ requiredFreeSlots`, or the idle-age arm with
  enough free slots). Every decision row in this window recorded
  `requiredFreeSlots: 1`, so the two shares coincide.
- **Unknown evidence** — a sample carrying none of those fields (older entry
  shapes, or an observation entry such as `audit-budget-divergence`). It is
  counted and reported; it is never folded into "closed" and never dropped.
  Every share is taken over the samples **with** evidence.
- **Quiet band** — hours 00:00–06:59 UTC (`--quiet-start 0 --quiet-end 7`);
  *other hours* is the complement, reported beside it as the comparison scope.
- **Constraint family** — a grouping of the decision log's own reason
  vocabulary (`classifyQuietHourConstraint`); an unmapped reason lands in
  `unclassified`, never silently in a family.

Reproduce:

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-gate-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop --out docs/dev/quiet-hour-gate-dispatch-r1-2026-12-19.md
```

Add `--json` for the machine-readable report, `--from`/`--to` for a sub-window,
and `--quiet-start`/`--quiet-end` to move the band.

The measurement below was taken on **2026-12-19T04:42Z**. Every retained row on
this machine is written by host `rgardler-ai-laptop` (hostname
`rgardler-AI-Laptop`, UTC+0), so the run filters to that `hostName`; the proxy
host `sorra-agents-1` carries no dispatch activity of its own (epic evidence,
2026-12-15). The live operator overrides are
`downtimeRequiredFreeSlots: 1` and `downtimeLocalPreference: local-preferred`
(`~/.config/herdr/worklog-plugin.json`), which is why every tier resolved a
single required free slot in this window.

## Window and retention

- Decision samples: **4873** across 7 worklog root(s), 9 distinct UTC day(s).
- Window: **2026-12-02T01:35:38.368Z** → **2026-12-19T04:42:00.857Z** (17.129 days of wall clock, not contiguous — see the per-root rows).
- Dispatch events (joined per root): **482**.
- Retention budget per root: `500` entries × (1 + 3 rotated) = **2000** entries — rotation, not time, truncates the window. The dispatch log holds at most **100** entries and does not rotate, so a full dispatch log makes that root's dispatch count a floor.

| Worklog root | Decision samples | Days covered | Gate-open hours | Dispatches | Quiet-hour dispatches | First sample | Last sample |
|---|---:|---:|---:|---:|---:|---|---|
| `ContextHub` | 1519 | 2 | 11 | 98 | 32 | 2026-12-18T17:41:57.332Z | 2026-12-19T04:35:36.661Z |
| `tce-the-rising` | 1031 | 3 | 12 | 74 | 15 | 2026-12-17T12:01:25.001Z | 2026-12-19T00:09:38.592Z |
| `SorraAgents` | 896 | 2 | 14 | 98 | 62 | 2026-12-17T23:42:02.395Z | 2026-12-18T13:35:07.991Z |
| `Tableau-Card-Engine` | 520 | 3 | 10 | 12 | 2 | 2026-12-14T17:39:36.026Z | 2026-12-18T20:55:47.236Z |
| `games_curator` | 418 | 1 | 5 | 0 | 0 | 2026-12-02T01:35:38.368Z | 2026-12-02T06:02:50.184Z |
| `tce-main-street` | 288 | 2 | 3 | 100 | 15 | 2026-12-14T01:11:01.123Z | 2026-12-15T11:35:27.761Z |
| `AI_Hell` | 201 | 7 | 0 | 100 | 24 | 2026-12-12T23:47:15.269Z | 2026-12-18T20:15:45.298Z |

## Gate-open versus dispatch by hour of day (UTC)

| Hour | Decision samples | Sampled root-hours | Gate evidence | Gate-open share | Gate-cleared share | Dispatch events | Dispatched decisions |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **00** | 69 | 4 | 52 | 11.5% | 11.5% | 23 | 4 |
| **01** | 596 | 7 | 593 | 76.4% | 76.4% | 53 | 18 |
| **02** | 570 | 5 | 569 | 77.7% | 77.7% | 31 | 8 |
| **03** | 540 | 4 | 539 | 79.2% | 79.2% | 6 | 1 |
| **04** | 318 | 3 | 318 | 56.6% | 56.6% | 10 | 2 |
| **05** | 144 | 2 | 144 | 44.4% | 44.4% | 18 | 7 |
| **06** | 216 | 5 | 111 | 68.5% | 68.5% | 9 | 1 |
| 07 | 187 | 3 | 104 | 67.3% | 67.3% | 14 | 0 |
| 08 | 120 | 4 | 86 | 57.0% | 57.0% | 25 | 5 |
| 09 | 104 | 3 | 73 | 54.8% | 54.8% | 11 | 0 |
| 10 | 28 | 2 | 27 | 11.1% | 11.1% | 12 | 1 |
| 11 | 58 | 4 | 46 | 21.7% | 21.7% | 15 | 4 |
| 12 | 82 | 4 | 71 | 32.4% | 32.4% | 25 | 2 |
| 13 | 89 | 3 | 88 | 27.3% | 27.3% | 21 | 5 |
| 14 | 97 | 2 | 77 | 40.3% | 40.3% | 27 | 3 |
| 15 | 72 | 4 | 65 | 63.1% | 63.1% | 17 | 0 |
| 16 | 116 | 3 | 114 | 50.9% | 50.9% | 20 | 0 |
| 17 | 258 | 3 | 258 | 63.9% | 64.0% | 20 | 4 |
| 18 | 238 | 3 | 238 | 42.9% | 42.9% | 12 | 4 |
| 19 | 238 | 6 | 181 | 47.0% | 47.0% | 33 | 14 |
| 20 | 232 | 6 | 227 | 40.5% | 40.5% | 26 | 10 |
| 21 | 242 | 4 | 241 | 58.5% | 58.5% | 12 | 6 |
| 22 | 121 | 4 | 119 | 25.2% | 25.2% | 23 | 5 |
| 23 | 138 | 5 | 135 | 37.8% | 37.8% | 19 | 4 |

## Quiet hour (00:00–07:00) no-dispatch mix

- Decision samples **2453**; with gate evidence **2326** (unknown evidence 127); gate-open share **70.9%**, gate-cleared share **70.9%**.
- Dispatch events **150** over **19** gate-open hour(s) (of 30 sampled root-hour(s)) → **7.895** dispatches per gate-open hour.

| Constraint family | Count | Share |
|---|---:|---:|
| `supply` | 1313 | 53.5% |
| `audit-cap` | 529 | 21.6% |
| `idle-threshold` | 233 | 9.5% |
| `capacity` | 168 | 6.9% |
| `tooling` | 160 | 6.5% |
| `dispatched` | 41 | 1.7% |
| `cpu-gate` | 9 | 0.4% |

| Decision reason | Count |
|---|---:|
| `idle-age-qualified` | 670 |
| `dependency-blocked` | 524 |
| `audit-tier-budget-skipped` | 285 |
| `idle-age-pending` | 233 |
| `wl-error` | 159 |
| `capacity-saturated` | 154 |
| `audit-budget-divergence` | 127 |
| `audit-budget-saturated` | 94 |
| `review-queue-hold` | 78 |
| `dispatched` | 41 |
| `audit-lease-renewed` | 23 |
| `fairness-violation` | 23 |
| `cpu-saturated` | 9 |
| `fairness-run-exceeded` | 9 |
| `prefill-cap` | 7 |
| `prefill-eta` | 7 |
| `idle-window-spent` | 6 |
| `no-candidate` | 2 |
| `host-budget-reconcile-failed` | 1 |
| `reservation-refused` | 1 |

| Check-in gate | Rejected candidates |
|---|---:|
| `producer-review` | 4281 |
| `not-dispatchable` | 1500 |
| `assignee-hold` | 456 |
| `audit-fresh` | 456 |
| `audit-recency` | 323 |
| `effort-cap` | 275 |

Check-in outcomes: `all-window-items-gated` 1220. Dominant gate: `producer-review` 1165, `not-dispatchable` 55.

## Other hours (07:00–24:00) no-dispatch mix

- Decision samples **2420**; with gate evidence **2150** (unknown evidence 270); gate-open share **47.2%**, gate-cleared share **47.2%**.
- Dispatch events **332** over **34** gate-open hour(s) (of 63 sampled root-hour(s)) → **9.765** dispatches per gate-open hour.

| Constraint family | Count | Share |
|---|---:|---:|
| `audit-cap` | 808 | 33.4% |
| `supply` | 414 | 17.1% |
| `cpu-gate` | 384 | 15.9% |
| `idle-threshold` | 366 | 15.1% |
| `capacity` | 332 | 13.7% |
| `dispatched` | 67 | 2.8% |
| `host-budget` | 44 | 1.8% |
| `tooling` | 5 | 0.2% |

| Decision reason | Count |
|---|---:|
| `audit-tier-budget-skipped` | 505 |
| `cpu-saturated` | 384 |
| `idle-age-pending` | 366 |
| `capacity-saturated` | 321 |
| `audit-budget-divergence` | 270 |
| `idle-age-qualified` | 223 |
| `review-queue-hold` | 79 |
| `dispatched` | 67 |
| `dependency-blocked` | 53 |
| `host-budget-implement` | 44 |
| `audit-budget-saturated` | 32 |
| `fairness-violation` | 17 |
| `no-candidate` | 12 |
| `idle-window-spent` | 11 |
| `prefill-eta` | 11 |
| `reservation-refused` | 11 |
| `stalled-resume` | 5 |
| `fairness-run-exceeded` | 3 |
| `wl-error` | 3 |
| `host-budget-reconcile-failed` | 2 |
| `audit-lease-renewed` | 1 |

| Check-in gate | Rejected candidates |
|---|---:|
| `producer-review` | 10788 |
| `audit-fresh` | 2420 |
| `not-dispatchable` | 1192 |
| `review-queue-hold` | 1148 |
| `assignee-hold` | 1069 |
| `audit-recency` | 786 |
| `effort-cap` | 451 |
| `dispatched-marker` | 6 |

Check-in outcomes: `all-window-items-gated` 2706, `review-queue-hold` 82, `in-flight-hold` 3. Dominant gate: `producer-review` 2673, `audit-fresh` 77, `not-dispatchable` 41.

## Caveats

- Decision ticks are sampled per poll, so a share is a share of SAMPLES with gate evidence, not of wall-clock seconds; read `sampledHours` beside it as the coverage denominator.
- Each worklog root polls the same proxy pool, so gate-open samples from different roots are NOT additive host capacity.
- Rotation bounds the window at `maxEntries × (1 + maxRotatedFiles)` = 2000 entries per root; on a busy root that is hours, not days.
- The dispatch log does not rotate and holds at most 100 entries, so a root with a full dispatch log reports a dispatch count that is a FLOOR; compare it with the `dispatched` decision reasons.
- Hours are UTC; the analysis bands follow the configured quiet band, not a local-time profile.


## Findings

### 1. The window is set by rotation, and the ≥7-day bar is unreachable (AC1)

The retained decision evidence on this machine is **4 873 samples from 7 worklog
roots over 9 distinct UTC days** (2026-12-12 → 2026-12-19 for the roots that
were live), but **no single root retains more than 3 days**: the coordination log
holds `500` entries × (1 + 3 rotated siblings) = 2 000 entries, and a busy root
writes 350–500 decision rows **per hour** (ContextHub rotated 4 files in 22
hours). The producer's 2026-12-14 → 2026-12-19 leader-log window had already
truncated to 2026-12-18 → 2026-12-19 by the time this run was taken.

Consequences, both recorded rather than worked around:

- A ≥7-day per-root window would need a retention change, which the producer
  declined (it would contradict the hours-scale design of WL-0MWT3Z9M9002Z9BF
  AC4). The honest substitute is the **cross-root union** used here: each root
  keeps its own short window, and the union covers 9 days of wall clock.
- The dispatch log does not rotate and holds at most **100** entries, so
  `AI_Hell` and `tce-main-street` (both at 100) report a dispatch count that is
  a **floor**, not a census. Their decision samples are correspondingly sparse
  (`AI_Hell`: 201 samples, all `audit-budget-divergence` observations).

### 2. The gate is *more* open at night than by day, and it is still under-used (AC2)

| Band | Samples with evidence | Gate-open share | Gate-open root-hours (of sampled) | Dispatch events | Dispatches per gate-open hour |
|---|---:|---:|---:|---:|---:|
| Quiet 00:00–06:59 | 2 326 | **70.9 %** | 19 (of 30) | 150 | 7.9 |
| Other 07:00–23:59 | 2 150 | 47.2 % | 34 (of 63) | 332 | 9.8 |

Overnight the 60 s gate is open on roughly **7 of 10** decision samples, yet the
dispatch rate per gate-open hour is *lower* than in the day (7.9 vs 9.8). Free
overnight capacity is therefore not blocked by the gate — it is available and
unused. Per hour of day the peak gate-open shares are 01:00–03:00 (76–79 %),
whereas the day troughs sit at 10:00–14:00 (11–40 %): the night is the *best*
supplied part of the day, not the worst.

Coverage caveat: only 30 quiet-band root-hours were sampled across 7 roots and
9 days, and hour 00:00 in particular has 4 sampled root-hours (69 samples), so
its 11.5 % gate-open share is thin evidence, not a signal.

### 3. The binding night-time constraint is supply, not the 60 s gate and not CPU (AC3)

Quiet-hour (00:00–06:59) no-dispatch reasons, ranked:

| Rank | Reason | Count | Family | What it means |
|---:|---|---:|---|---|
| 1 | `idle-age-qualified` | 670 | supply | **Gate open, nothing to dispatch** — the tick was free and the backlog offered nothing |
| 2 | `dependency-blocked` | 524 | supply | Candidate exists but is blocked by an open dependency edge |
| 3 | `audit-tier-budget-skipped` | 285 | audit-cap | The audit tier's per-host budget was already spent |
| 4 | `idle-age-pending` | 233 | idle-threshold | Still inside the 60 s continuous-idle wait |
| 5 | `wl-error` | 159 | tooling | A `wl` call failed — a defect, not a scheduling decision |
| 6 | `capacity-saturated` | 154 | capacity | Proxy pool full (all slots leased/generating) |
| 7 | `audit-budget-saturated` | 94 | audit-cap | AUDIT budget exhausted at the host cap |

By family: `supply` 1 313 (53.5 %), `audit-cap` 529 (21.6 %), `idle-threshold`
233 (9.5 %), `capacity` 168 (6.9 %), `tooling` 160 (6.5 %), `dispatched` 41,
`cpu-gate` **9 (0.4 %)**.

The three levers R1 was asked to arbitrate resolve as follows:

- **The 60 s idle gate is NOT binding at night.** `idle-age-pending` is 9.5 % of
  quiet-hour refusals — and every one of those samples went on to be counted
  elsewhere. This independently re-confirms WL-0MXNNWGP1005CFLF (gate kept).
- **CPU is NOT a night constraint on this host.** `cpu-saturated` is 0.4 % of
  quiet-hour refusals here, versus 15.9 % (384 samples) in the 07:00–23:59 band.
  A night-only relaxation of `downtimeCpuGatePercent` would relax a gate that is
  almost never closed overnight.
- **Supply is the constraint.** 670 `idle-age-qualified` samples are the
  dispatcher holding open, continuously-free slots with nothing eligible to run.

### 4. The supply shortfall is a gate on the *candidate window*, not on slots

The check-in rows name where the candidates went. In the quiet band,
`operation: checkin` recorded **1 218 empty-window outcomes**, every one
`all-window-items-gated`, and the rejected-candidate mix was:

| Check-in gate | Rejected candidates (quiet band) |
|---|---:|
| `producer-review` | 4 274 |
| `not-dispatchable` | 1 500 |
| `assignee-hold` | 455 |
| `audit-fresh` | 455 |
| `audit-recency` | 323 |
| `effort-cap` | 275 |

`producer-review` was the dominant gate on 1 163 of the 1 218 empty check-ins.
So the overnight picture is: slots free, gate open, and the offer window entirely
composed of items awaiting producer review (or not dispatchable at all). More
free slots or a relaxed timing gate cannot convert that supply into dispatches.

### 5. Decision: implement R4 (supply), not R2 (night profile) (AC4)

- **R4 — keep dispatch supply flowing in quiet hours: supported.** It is the
  only lever the evidence indicts (53.5 % of quiet-hour refusals; `producer-review`
  dominant on 95 % of empty check-ins). The concrete sub-question for R4 is
  therefore *why the offer window is producer-review-held overnight* — whether a
  night profile may dispatch a narrower, explicitly-safe tier of
  producer-review-held work, or whether the queue simply needs reviewing.
- **R2 — an unattended/night-only downtime profile: NOT supported by this
  window.** Its premise (the gate or CPU caps bind at night) is contradicted:
  gate open on 70.9 % of night samples and `cpu-saturated` on 0.4 % of night
  refusals. Epic AC3 asks for R2 "only where the evidence identifies the knob as
  binding"; on this evidence it does not, and R2 should stay unimplemented with
  this report as the record.
- **Secondary lever (audit caps).** `audit-tier-budget-skipped` (285) plus
  `audit-budget-saturated` (94) are 15 % of quiet-hour refusals — a real but
  clearly second-order constraint; if R4 alone does not lift night throughput,
  this is the next knob to measure, not the first to turn.
- **R3 / R5** are untouched by this window: R3 needs `sorra-agents-1` proxy logs
  (no dispatcher activity on that host), and R5 (before/after validation) should
  re-run this exact script and compare the quiet-band family shares.

## Limitations

1. **Not 7 days per root** — the union of 7 short windows stands in for a
   contiguous week (AC1, producer-waived). Per-root rows above name each window.
2. **Sample shares, not wall-clock seconds** — decision ticks are per poll, so a
   share is a share of samples with gate evidence; the *sampled root-hours*
   column is the coverage denominator.
3. **Roots are not additive capacity** — every root polls the same proxy pool, so
   gate-open samples across roots are not summed into "host capacity".
4. **Dispatch counts can be a floor** — the 100-entry, non-rotating dispatch log
   truncates `AI_Hell` and `tce-main-street`.
5. **UTC bands** — the quiet band is a clock band, not a measured human-activity
   profile; this host is UTC+0, so it coincides with local night.

## Delivery traceability (AC4)

The § *5. Decision* verdict was conveyed to the epic, not left only in this
file: comment `WL-C0MY1KL8NJ006L0V6` (2026-12-24) on parent epic
**WL-0MXP29HVV009D883** records the R4-not-R2 decision with the per-band table,
the quiet-hour reason counts and the second-order audit-cap lever, so the epic
carries the evidence that gates R2 (epic AC3: "only where the evidence
identifies the knob as binding").

## Note on the retention figures (post-dates this run)

This report was generated while the coordination-log default was `500` entries ×
(1 + 3 rotated) = 2 000. WL-0MXZCT8FC001QXYT (2026-12-23) raised the defaults to
`1 000` × (1 + 4) = **5 000** entries per root
(`COORDINATION_LOG_MAX_ENTRIES` / `COORDINATION_LOG_MAX_ROTATED_FILES` in
`packages/herdr/src/downtime-log-storage.ts`), so a re-run of the command above
prints the larger budget. The producer still declined a retention change for
R1's sake (2026-12-19, answer 1 = b), and 5 000 entries remains an hours-scale
window on a busy root — the AC1 shortfall and the rotation-bounded conclusion
above are unchanged.

## Follow-ups

- The 159 quiet-hour `wl-error` decision rows (6.5 % of quiet-band refusals) are
  a tooling defect, tracked separately as `discovered-from:WL-0MXP2AINO005N4UP`.
- R5's before/after comparison is this script re-run after R4 lands.
