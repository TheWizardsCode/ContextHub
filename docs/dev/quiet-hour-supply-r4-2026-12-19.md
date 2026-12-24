# R4 quiet-hour supply — gate-open attribution, root decisions and cooldown/scheduled evaluation (2026-12-19)

Dated analysis artefact for **R4: Keep dispatch supply flowing in quiet hours
(idle-age-qualified / audit-fresh / offer-only)** (WL-0MXP2AJVD001MHRD, child of
epic *Evaluate and act on the proxy team's idle-capacity recommendations
(R1–R5)*, WL-0MXP29HVV009D883).

Every table in § *Generated report* is generated, not hand-written, by
`scripts/quiet-hour-supply-report.ts` (reducer:
`packages/herdr/src/quiet-hour-supply-report.ts`) from the rolling downtime logs
on this machine. Re-running the command in § *Method* on a later day
regenerates the same sections over the then-retained window.

## Method

The evidence is the same rolling logs R1 used: `<root>/.worklog/downtime-coordination.log`
(+ `.1`–`.3` rotations) and `downtime-dispatches.log`. The reducer reads:

- **Gate-open observations** — a `kind: decision` row with
  `reason: idle-age-qualified`. `downtime-worker.orchestrator-tick.ts` records
  this (non-blocking) the moment the idle-age gate ADMITS a poll, before the
  dispatch attempt. It therefore says "the gate opened and a dispatch attempt
  followed", **not** "no dispatch was caused by idle-age-qualified".
- **Attribution (AC1)** — each observation is attributed to the FIRST
  follow-up row (a decision outcome, or a leader check-in) for the same root
  within a **120 s look-ahead**, skipping gate observations (`idle-age-*`) and
  pure observation rows (`audit-budget-divergence`). A dispatch-log launch
  inside the same window (and not after a competing follow-up row) upgrades the
  outcome to `dispatched`. Named outcomes: `dispatched`, `offer-gated`
  (a check-in row — with its dominant gate and gate counts), `no-candidate`,
  `wl-error`, `unattributed`; any other refusal reason keeps its own name
  (`audit-budget-saturated`, `review-queue-hold`, …).
- **Offer-window gate mix** — `gateCounts` / `dominantGate` / `reason` on
  quiet-band `coordination` / `operation: checkin` rows (the freshness gate,
  producer-review, assignee-hold, effort-cap, …).
- **Cooldown pause gap (AC3)** — a gap longer than **30 min** between
  consecutive samples of a root, starting inside the quiet band. Flagged
  `cooldown-suspect` when the sample before the gap was a `no-candidate`
  refusal (the arm that sets `downtimeNoCandidateCooldownMs`, default 1 h). The
  lost-window count is distinct quiet-band root-days carrying ≥1 gap.
- **Scheduled prompts (AC3/AC4)** — dispatch-log rows with `kind: scheduled`,
  split by band, beside the all-kind quiet-band dispatch baseline (AC4).

Definitions shared with R1: quiet band is **00:00–06:59 UTC**
(`--quiet-start 0 --quiet-end 7`); hours are UTC; the host filter
`rgardler-ai-laptop` keeps only rows written by this machine.

Reproduce:

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-supply-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop --out docs/dev/quiet-hour-supply-r4-2026-12-19.md
```

Add `--json` for the machine-readable report, `--from`/`--to` for a sub-window,
`--lookahead-seconds` / `--pause-gap-minutes` to move the two heuristics.

## Generated report (run at 2026-12-19T11:11Z)



- Samples: **11807** across 7 root(s), 12 distinct UTC day(s).
- Window: **2026-12-02T01:35:38.368Z** → **2026-12-19T11:08:01.339Z**.

| Root | Samples | First sample | Last sample | Qualified (quiet/other) |
|---|---:|---|---|---:|
| `AI_Hell` | 1773 | 2026-12-12T21:35:00.588Z | 2026-12-19T11:07:20.519Z | 0/0 |
| `ContextHub` | 1570 | 2026-12-19T07:25:49.441Z | 2026-12-19T11:08:01.339Z | 0/574 |
| `games_curator` | 1531 | 2026-12-02T01:35:38.368Z | 2026-12-05T22:31:45.328Z | 162/0 |
| `SorraAgents` | 1603 | 2026-12-17T03:33:25.514Z | 2026-12-19T11:06:44.129Z | 55/51 |
| `Tableau-Card-Engine` | 1886 | 2026-12-14T17:39:36.026Z | 2026-12-19T11:07:27.884Z | 0/89 |
| `tce-main-street` | 1835 | 2026-12-14T01:11:01.123Z | 2026-12-19T11:07:19.248Z | 100/2 |
| `tce-the-rising` | 1609 | 2026-12-17T12:01:25.001Z | 2026-12-19T10:09:37.310Z | 0/59 |

## AC1 — What stopped the gate-open ticks (`idle-age-qualified` attribution)

- Quiet-band observations: **317**; other bands: **775**.

| Outcome | Quiet |
|---|---|
| `wl-error` | 158 |
| `audit-budget-saturated` | 88 |
| `review-queue-hold` | 46 |
| `dispatched` | 15 |
| `cpu-saturated` | 6 |
| `audit-lease-renewed` | 2 |
| `no-candidate` | 1 |
| `prefill-eta` | 1 |

Other-band outcomes: `dependency-blocked` 574, `cpu-saturated` 101, `review-queue-hold` 43, `audit-budget-saturated` 32, `dispatched` 17, `fairness-violation` 2, `stalled-resume` 2, `idle-window-spent` 1, `no-candidate` 1, `offer-gated` 1, `reservation-refused` 1.

### Offer-window gate mix (quiet-band check-ins)

| Check-in gate | Rejected candidates |
|---|---|
| `producer-review` | 4470 |
| `not-dispatchable` | 1500 |
| `assignee-hold` | 483 |
| `audit-fresh` | 483 |
| `audit-recency` | 323 |
| `effort-cap` | 275 |

Check-in outcomes: `all-window-items-gated` 1274. Dominant gate: `producer-review` 1219, `not-dispatchable` 55.

## AC3 — No-candidate cooldown

- Quiet-band `no-candidate` decision rows: **2**.
- Pause gaps (≥ threshold, starting in the quiet band): **0** (0 preceded by a `no-candidate` row — the cooldown arm), **0** minutes in total.
- Quiet windows observed: **26**; quiet windows carrying ≥1 pause gap (lost): **0**.

## AC3/AC4 — Scheduled prompts and dispatch baseline

- Scheduled-prompts dispatches — quiet band: **8**, other bands: **7**.
- All-kind dispatches — quiet band: **151**, other bands: **331** (the AC4 baseline R5 re-runs against).

Quiet-band dispatch kind mix:

| Dispatch kind | Count |
|---|---|
| `intake` | 52 |
| `implement` | 42 |
| `audit` | 25 |
| `plan` | 24 |
| `scheduled` | 8 |

| Root | Quiet dispatches | Other dispatches | Quiet scheduled | Other scheduled |
|---|---:|---:|---:|---:|
| `AI_Hell` | 24 | 76 | 0 | 0 |
| `ContextHub` | 33 | 65 | 1 | 2 |
| `games_curator` | 0 | 0 | 0 | 0 |
| `SorraAgents` | 62 | 36 | 2 | 0 |
| `Tableau-Card-Engine` | 2 | 10 | 0 | 0 |
| `tce-main-street` | 15 | 85 | 1 | 5 |
| `tce-the-rising` | 15 | 59 | 4 | 0 |


## AC1 — Why `idle-age-qualified` leads to no dispatch

The quiet-band attribution table above answers the R4 question directly. Over
317 gate-open observations (7 roots, 12-day union, 2026-12-02 → 2026-12-19):

| Rank | Attributed outcome | Count | Share | Where it sits |
|---:|---|---:|---:|---|
| 1 | `wl-error` | 158 | 49.8 % | all `games_curator` (2026-12-02 → 12-05) |
| 2 | `audit-budget-saturated` | 88 | 27.8 % | all `tce-main-street` |
| 3 | `review-queue-hold` | 46 | 14.5 % | all `SorraAgents` |
| 4 | `dispatched` | 15 | 4.7 % | 6 SorraAgents, 5 tce-main-street, 4 games_curator |
| 5 | `cpu-saturated` | 6 | 1.9 % | `tce-main-street` |
| 6 | `audit-lease-renewed` / `no-candidate` / `prefill-eta` | 2 / 1 / 1 | 1.3 % | — |

**The direct answer to the question in the brief** (*offer rejection vs. no
candidates vs. freshness gate*):

- **No candidates is almost never the blocker** — a genuine `no-candidate`
  outcome followed a gate-open tick **once** in the quiet band (0.3 %), and an
  offer-gated check-in followed none in the quiet band (1 in the other band).
  The candidate window was not empty; the tick was stopped by the refusal rows
  above.
- **Offer rejection is real but happens the other way round**: the leader's
  check-ins (which run on their own cadence) show the offer window entirely
  gated — every one of 1 274 quiet-band check-ins was
  `all-window-items-gated`, dominant gate **`producer-review`** on 1 219
  (95.7 %). The rejected-candidate mix is `producer-review` 4 470 (59.3 %),
  `not-dispatchable` 1 500 (19.9 %), `assignee-hold` 483 (6.4 %),
  `audit-fresh` 483 (6.4 %), `audit-recency` 323 (4.3 %), `effort-cap` 275
  (3.7 %).
- **The freshness gate is a minority**: `audit-fresh` + `audit-recency` =
  **806 of 7 534 (10.7 %)** of quiet-band rejected candidates — and on the most
  recent day (2026-12-19, quiet band only) `audit-fresh` 83 of 747 (11.1 %),
  with `producer-review` still 581 (77.8 %) and `assignee-hold` 83 (11.1 %).
  The brief's single 2026-12-15T15:21Z check-in (`audit-fresh` 21,
  `producer-review` 5, `effort-cap` 4) was one window, not the aggregate.
- **What actually swallowed the open gate** is operational: a `wl` CLI failure
  (`wl-error`, half of all gate-open quiet ticks) plus the audit-budget cap
  (`audit-budget-saturated`, 27.8 %) and the producer-review queue hold on
  implements (`review-queue-hold`, 14.5 %). The `wl-error` defect is already a
  follow-up from R1 (`discovered-from:WL-0MXP2AINO005N4UP`); R4's attribution
  promotes it to the **largest single quiet-hour supply loss**.

## AC2 — Decision per dispatch-disabled root

Markers are the `<root>/.herdr-downtime-disabled` file, written only by the
manual `d` toggle (`packages/herdr/src/downtime-worker.orchestrator-tick.ts`).
Two roots carry it on this host as of 2026-12-19T11:10Z:

| Root | Disable marker | Evidence in the window | Decision | Config applied |
|---|---|---|---|---|
| `ToneForge` | since 2026-10-19T23:26:10Z | last coordination row 2026-10-19T22:23:08Z; last dispatch 2026-10-19T15:20:20Z (both predate the marker) | **intentionally dark** — producer decision 2026-12-19T00:52Z ("record the decision, leave it dark") | **none** — no `downtimeOfferOnly`, not registered in `downtimeWorklogRoots` |
| `tce-the-rising` | written 2026-12-19T10:11:09Z (manual `d` toggle) | last check-in 2026-12-19T10:09:37Z; 15 quiet-band dispatches (4 scheduled) in the retained window | **operator-intended dark** (manual toggle mid-evaluation) — left dark | **none** |
| `AI_Hell` | none | 1 773 samples to 2026-12-19T11:07Z; 24 quiet-band dispatches | enabled | none needed |
| `ContextHub` | none | 1 570 samples to 2026-12-19T11:08Z; 33 quiet-band dispatches | enabled | none needed |
| `SorraAgents` | none | 1 603 samples to 2026-12-19T11:06Z; 62 quiet-band dispatches | enabled | none needed |
| `Tableau-Card-Engine` | none | 1 886 samples to 2026-12-19T11:07Z | enabled | none needed |
| `tce-main-street` | none | 1 835 samples to 2026-12-19T11:07Z; 15 quiet-band dispatches | enabled | none needed |
| `games_curator` | none | 1 531 samples, window ends 2026-12-05T22:31Z (no recent polling) | enabled; its window is stale (see Limitations) | none needed |

Why **no `downtimeOfferOnly` change** is applied:

1. The producer decision keeps **ToneForge** dark, and the setting is **host-wide**:
   `downtimeOfferOnly` is a single boolean in `settings.ts` (not per root), and
   `applyEnabledGates` lets ANY disabled root's worker offer its backlog when
   `cfg.offerOnly === true`. Turning it on to offer `tce-the-rising` would also
   offer the intentionally-dark `ToneForge` backlog — contradicting the
   producer decision.
2. `tce-the-rising` was disabled by a manual toggle at 10:11Z, one minute after
   its last check-in; treating that as operator intent means leaving it dark.
3. `downtimeWorklogRoots` is empty on this host (`~/.config/herdr/worklog-plugin.json`
   carries no registry), so there is no registration change to make either.

**Rollback line (for the record only — nothing was applied):** the documented
default is `"downtimeOfferOnly": false`; remove the key from
`~/.config/herdr/worklog-plugin.json` to restore it (settings re-read each tick,
no restart). `downtimeWorklogRoots` default is `[]`.

## AC3 — Cooldown and scheduled-prompts evaluation

### `downtimeNoCandidateCooldownMs` (default 1 h)

- `DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS = 3_600_000` (floor 60 000) in
  `downtime-worker.constants.ts`; set after a genuine `no-candidate` outcome
  **unless a live peer offer exists** (`hasPeerOffer` keeps polling so another
  root's offer is never starved).
- In the retained window: **2** quiet-band `no-candidate` rows
  (`games_curator` 2026-12-02, `tce-main-street`), **0** quiet-band pause gaps
  ≥ 30 min, **0** cooldown-suspect gaps, and **0 of 26** sampled quiet
  root-windows lost — the cooldown swallowed no quiet window in this evidence.
- **Decision: keep the 1 h default; no config change.** The brief's concern
  ("can swallow a quiet window after a momentarily empty backlog") is not
  observed in the retained window; with the peer-offer suppression the arm
  rarely fires while any peer has an offer. Rollback: not applicable (no
  change made); restoring the default means removing
  `downtimeNoCandidateCooldownMs` from `~/.config/herdr/worklog-plugin.json`.

### Scheduled-prompts tier (nightly batch audit/plan/docs)

- Quiet-band scheduled dispatches: **8 of 151** quiet-band dispatches (5.3 %),
  vs 7 of 331 (2.1 %) outside the band. Configured prompts on this host are
  `/skill:standup` (daily, 06:05, inside the quiet band) and `/skill:refactor`
  (every 3 days).
- The audit tier is already drawn overnight: `audit` is **25 of 151** quiet-band
  dispatches (16.6 %).
- Against the freshness gate mix: `audit-fresh` + `audit-recency` = **10.7 %**
  of quiet-band rejected candidates (11.1 % on 2026-12-19), while
  `producer-review` alone is **59.3 %** and dominant on 95.7 % of check-ins. A
  nightly batch-audit/plan/docs tier would chase a ~11 % slice while the
  dominant gate is producer review; and the biggest actual losses
  (`wl-error` 158, `audit-budget-saturated` 88) are not addressed by more
  scheduled prompts.
- **Decision: do not add a nightly scheduled-prompt tier now; no config
  change.** Revisit only if the freshness share rises after the `wl-error`
  defect is fixed. Rollback: not applicable (no change made).

## AC4 — Before/after baseline (shared with R5 / parent epic)

No lever was implemented (AC2 and AC3 both conclude "keep defaults"), so the
before/after validation is a **no-change control**: R5 re-runs the command in
§ *Method* and compares the quiet-band dispatch count and the AC1 outcome mix
against this baseline:

- **Before**: 151 quiet-band dispatches of 482 retained dispatch events (7
  roots, window 2026-12-02T01:35Z → 2026-12-19T11:08Z); per-root counts in the
  generated table above. R1's earlier run (2026-12-19T04:42Z) measured 150
  quiet-band dispatches over 19 gate-open root-hours — consistent.
- **Attribution baseline**: quiet-band gate-open outcomes
  `wl-error` 158, `audit-budget-saturated` 88, `review-queue-hold` 46,
  `dispatched` 15, `cpu-saturated` 6, others 4.
- **After** (measured 2026-12-24T13:30Z — no-change control, see below).

### After-window measurement (2026-12-24) — no-change control verdict

The after window was measured on 2026-12-24 with the identical § *Method*
command, sub-windowed at the R4 decision boundary
(`--from 2026-12-19T11:08:01.339Z`), five days after the keep-defaults
decision. No lever key (`downtimeOfferOnly`, `downtimeWorklogRoots`,
`downtimeNoCandidateCooldownMs`) is present in
`~/.config/herdr/worklog-plugin.json`, so documented defaults were verifiably
in force across the whole after window.

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-supply-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop \
  --from 2026-12-19T11:08:01.339Z --to 2026-12-24T13:30:00Z --json
```

- **After window**: 2026-12-19T11:11:49Z → 2026-12-24T13:29:26Z (5.10 d,
  6 UTC days, 6 roots). **40 quiet-band dispatches** (2 scheduled) of 91
  all-kind events; per-root quiet counts: `ContextHub` 16,
  `tce-the-rising` 16, `Tableau-Card-Engine` 4, `tce-main-street` 4,
  `AI_Hell` 0, `SorraAgents` 0.
- **Quiet rate**: **7.85 quiet dispatches/day** after, vs **7.70/day** on the
  before-window re-run today (134 over 17.40 d) — **+1.9 %, i.e. stable**.
  The before-window re-run counts 134 against the 151 recorded on 2026-12-19
  because the 100-entry-per-root dispatch-log cap rotated earlier entries off
  the active roots; both are floors (recorded-basis rate: 8.68/day).
- **Outcome-mix shift**: the after window's quiet gate-open outcomes are
  **100 % `dependency-blocked`** (54 of 54) — `wl-error` and
  `audit-budget-saturated`, the baseline's two largest quiet-band outcomes,
  are absent from the quiet band. The quiet-band binding constraint moved from
  supply-side gating to an exhausted startable backlog (`SorraAgents` and
  `AI_Hell` dispatched nothing after 2026-12-18/20 respectively), which is the
  epic's intended end state, not a supply regression.
- **Cooldown/scheduled re-check**: 0 pause gaps, 0 of 14 sampled quiet windows
  lost, 0 no-candidate refusals in the after window — AC3's keep-defaults
  conclusion holds over fresh data.
- **Verdict: KEEP documented defaults (no-change control).** No lever was
  applied, so no rollback trigger fired; the quiet-band dispatch rate is
  stable across the decision boundary and the remaining quiet-hour gap is
  dependency-blocked work. R5's validation contract
  (`quiet-hour-lever-validation-report.ts`) stays available to judge any lever
  a future change applies, with the after-window command above as the
  comparison path. Shared with the parent epic WL-0MXP29HVV009D883 via comment.

## Limitations

1. **Attribution is correlational** — the first outcome row within 120 s of a
   gate-open observation is attributed to it; a poll/tick interleaving or a slow
   dispatch can mis-attribute a neighbour's outcome. The look-ahead is a CLI switch.
2. **Sample shares, not wall-clock** — decision ticks are per poll (same caveat
   as R1).
3. **Rotation bounds the window** — 12 distinct UTC days across 7 roots, but
   per-root windows differ widely (`games_curator` ends 2026-12-05,
   `ContextHub` has only 2026-12-19 07:25→11:08). Not a contiguous week.
4. **`tce-the-rising` was disabled mid-evaluation** (10:11Z); its samples end
   at 10:09:37Z.
5. **Tiny scheduled-prompt sample** — 8 quiet-band scheduled dispatches.
6. **`wl-error` is a tooling defect, not a supply knob** — tracked separately
   (`discovered-from:WL-0MXP2AINO005N4UP`); the single largest quiet-hour
   opportunity in this evidence.
