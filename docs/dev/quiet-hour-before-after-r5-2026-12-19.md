# R5 before/after validation of idle-capacity levers (2026-12-19)

Dated baseline + validation-contract artefact for **R5: Instrument and validate
before/after idle-capacity levers** (WL-0MXP2ANE4009UY08, child of epic
*Evaluate and act on the proxy team's idle-capacity recommendations (R1–R5)*,
WL-0MXP29HVV009D883 AC1–AC4).

**Producer decision (2026-12-19, answer 5 → 1 = b):** capture the baseline now
from the available decision-log window (ContextHub leader log
2026-12-14T15:32Z → 2026-12-19T00:44Z, host `rgardler-ai-laptop`), with the
≥7-day bar waived; the after-window comparison follows once each lever is
applied.

This work item instruments the validation and captures the baseline. It does
**not** add a new runtime metric: every signal below comes from existing
decision-log fields — `reason`, `freeSlots`, `totalSlots`, `thresholdMetCount`,
`requiredFreeSlots`, `skippedTier`, `budget`, `hostCpuPercent`,
`localIdleSeconds` — plus the existing dispatch log (`kind`, `dispatchedAt`,
`hostName`).

## Method

- **Quiet band:** 00:00–06:59 UTC (`--quiet-start 0 --quiet-end 7`), the same
  band R1/R4 used; this host is UTC+0.
- **Baseline window:** 2026-12-14T15:32:00Z ≤ `at` < 2026-12-19T00:44:00Z
  (producer decision) on host `rgardler-ai-laptop`.
- **Occupancy class** from the decision-log snapshot's `freeSlots` / `totalSlots`
  (`occupied = total − free`): `idle` = 0 busy, `one-slot` = 1 busy,
  `two-slot` = 2 busy, `multi-slot` = ≥3 busy, `unknown` = fields absent or
  impossible. Counted per UTC hour across every decision sample in the window.
- **Quiet-hour dispatch count** = rows in `downtime-dispatches.log` with a task
  `kind` and `dispatchedAt` inside the quiet band; **no-dispatch reason mix** =
  `operation: no-dispatch` decision rows in the quiet band, grouped by the
  log's own `reason` vocabulary.
- **Pre-declared success threshold and rollback trigger** per candidate lever
  live in `LEVER_CATALOGUE` (`packages/herdr/src/quiet-hour-lever-validation.ts`)
  and are printed in the generated report below. Uniform bar: a ≥10 % rise in
  the quiet-band dispatch rate (dispatch-log events per quiet decision sample)
  over a comparable window — ≥30 quiet decision samples in each window and an
  observed span of 0.5×–2× the baseline — plus the lever-specific signal
  moving in the expected direction (or not regressing, for the CPU-gate
  guardrail). Failing any check is the rollback trigger; the documented
  rollback action restores each lever's default.
- **Verdict semantics:** `keep` = every check passes; `rollback` = at least one
  check fails; `pending` = no after window supplied yet;
  `insufficient-evidence` = after window not comparable (coverage/span guard).

Reproduce the baseline:

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-lever-validation-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop \
  --baseline-from 2026-12-14T15:32:00.000Z \
  --baseline-to 2026-12-19T00:44:00.000Z \
  --out /tmp/r5-baseline.md
```

(Paste the generated Markdown under *Generated baseline report* below; the
window printout is regenerated from whatever logs are retained at run time, so
re-running later only replaces the evidence, not the hand-written method.)

The after-window validation was run on **2026-12-25** (§ *After-window
validation (run at 2026-12-25T14:30:00Z)* below): no lever was applied, so it
is the no-change control.

Add `--json` for the machine-readable report. When a lever is applied, re-run
with an after window and the lever id, e.g.:

```bash
npx tsx scripts/quiet-hour-lever-validation-report.ts --root … \
  --host rgardler-ai-laptop \
  --baseline-from 2026-12-14T15:32:00.000Z \
  --baseline-to 2026-12-19T00:44:00.000Z \
  --after-from <lever-applied-at> --after-to <comparable-end> \
  --lever idle-threshold --json
```

## Baseline findings (AC1)

- **Dated and hosted:** run at **2026-12-19T11:59:01Z**, host
  `rgardler-ai-laptop` (the only host observed). The producer's nominal window
  is 2026-12-14T15:32Z → 2026-12-19T00:44Z; the retained samples inside it span
  **2026-12-14T17:39:36Z → 2026-12-19T00:09:38Z (4.27 d)**.
- **Retention caveat:** `downtime-coordination.log` rotates at 500 entries ×
  (1 + 3 files) per root. ContextHub's own log had already rotated past the
  producer window (retained from 2026-12-19T07:25Z) by this run, so ContextHub
  contributes 0 rows here; the window is covered by AI_Hell,
  Tableau-Card-Engine, tce-main-street, and (from 2026-12-17) SorraAgents and
  tce-the-rising. R1/R4 recorded the earlier ContextHub leader-log window before
  rotation; this is the same retention limit those reports documented.
- **Volume:** 2 623 decision samples (2 220 no-dispatch) and 301 dispatch events
  (128 in the quiet band, 6 quiet scheduled). Per-root dispatch logs cap at
  100 entries and do not rotate, so those counts are floors.
- **Occupancy (quiet band):** of 569 quiet decision samples, idle **204**,
  one-slot **166**, two-slot **43**, unknown **156**. The full 24-hour table is
  in the generated report.
- **Quiet no-dispatch reason mix:** `idle-age-pending` 95,
  `review-queue-hold` 78, `capacity-saturated` 75,
  `audit-tier-budget-skipped` 68, `idle-age-qualified` 55,
  `audit-lease-renewed` 23, `fairness-violation` 23, `idle-window-spent` 6,
  `cpu-saturated` 3, `prefill-eta` 2, `reservation-refused` 1, `wl-error` 1.
  Constraint families: supply 37.9 %, idle-threshold 22.1 %, audit-cap 21.2 %,
  capacity 17.9 %, cpu-gate 0.7 %, tooling 0.2 %.
- **Existing-field evidence (quiet band):** `skippedTier` audit 68; `budget` 0
  samples in the window (no host-budget refusal row in the quiet band);
  `hostCpuPercent` 3 samples (median 96.46 %, p95/max 99.38 %);
  `localIdleSeconds` 316 samples (median 2.56 s, p95 221.37 s, max 295.65 s).
  The quiet band's binding constraints on this window are supply and the 60 s
  idle threshold, not CPU — consistent with R1's conclusion.

## Applied levers and verdict (AC2/AC3)

**No lever has been implemented yet**, so there is no before/after delta to
judge and no rolled-back lever to restore:

- **R1** concluded the 60 s idle gate and CPU gate are not binding at night and
  R2's night profile is not supported by the evidence; the `wl-error` follow-up
  is tracked separately.
- **R4** made no config change: ToneForge stays intentionally dark (producer
  decision), `downtimeOfferOnly` / `downtimeWorklogRoots` unchanged, the 1 h
  no-candidate cooldown kept, and no nightly scheduled-prompt tier added.
- **R2** remains open/unimplemented pending R1 evidence.
- **R3** (proxy-side) is dispositioned with the llm/proxy owners from
  `sorra-agents-1` `/var/log/llama-proxy` logs (five quiet-hour windows,
  2026-12-15 → 2026-12-19): the measurement and per-lever dispositions are in
  `docs/dev/proxy-quiet-hour-fallback-r3-2026-12-19.md` (+ `.json`), coordinated
  via owning work item **LP-0MXUJJA35005VV21** in the `llm-manager` worklog and
  the active proxy epic **LP-0MXUAIZFZ004KO2E**, both linked from
  WL-0MXP2AM93004WW5F and this epic. On 2026-12-19 00:00–07:00 UTC, 468 of 505
  local-route skips had ≥1 slot free (`resident_prefix_insufficient` 309);
  lever dispositions: defer `local_idle_admit_seconds` 60→15–30 s, reject
  idle-overridable `unmeasured_residency_cold`, reject further
  `local_resident_prefix_min_ratio` reduction (live 0.45), reject
  `context_too_large` change. No ContextHub code change implicated.

**Verdict recorded: KEEP documented defaults (no-change control).** No lever
met a rollback trigger because none was applied; AC3 (restore the default of
any rolled-back lever) is vacuously satisfied today, and every lever's
documented default + rollback action is pre-declared in the generated table so
a future rollback is a recorded config restore.

**AC2 sequencing:** the before/after comparison for each applied lever is
computed by the same command once a lever lands — pass the after window and
`--lever <id>` (see Method). Until then the report shows the pre-declared
threshold/rollback contract and the baseline; the validator returns
`pending`/`insufficient-evidence` rather than a fabricated keep/rollback.

**After window measured 2026-12-25:** § *After-window validation (run at
2026-12-25T14:30:00Z)* below records the no-change-control before/after
comparison and a per-lever disposition (every catalogue lever kept at its
documented default).

## Generated baseline report (run at 2026-12-19T11:59:01Z)

Generated by `scripts/quiet-hour-lever-validation-report.ts` (reducer:
`packages/herdr/src/quiet-hour-lever-validation.ts`) from the rolling downtime logs.

- Generated at: 2026-12-19T11:59:01Z
- Host filter: `rgardler-ai-laptop`; hosts observed: `rgardler-ai-laptop`
- Quiet band: 00:00–07:00 UTC

### Baseline

- Observed window: **2026-12-14T17:39:36.026Z** → **2026-12-19T00:09:38.592Z** (4.27 d)
- Decision samples: **2623** (no-dispatch **2220**); dispatch events: **301** (quiet **128**, scheduled **6**)
- Hosts observed: `rgardler-ai-laptop`

#### Hourly slot occupancy (UTC)

Occupancy class from `freeSlots`/`totalSlots` (occupied = total − free): `idle` = 0 busy, `one-slot` = 1 busy, `two-slot` = 2 busy, `multi-slot` = ≥3 busy.

| Hour (UTC) | Samples | idle | one-slot | two-slot | multi-slot | unknown |
|---:|---:|---:|---:|---:|---:|---:|
| 00 | 16 | 5 | 5 | 5 | 0 | 1 |
| 01 | 74 | 28 | 26 | 11 | 0 | 9 |
| 02 | 72 | 26 | 28 | 8 | 0 | 10 |
| 03 | 111 | 55 | 42 | 3 | 0 | 11 |
| 04 | 49 | 10 | 21 | 8 | 0 | 10 |
| 05 | 34 | 8 | 14 | 6 | 0 | 6 |
| 06 | 213 | 72 | 30 | 2 | 0 | 109 |
| 07 | 187 | 67 | 31 | 2 | 0 | 87 |
| 08 | 119 | 43 | 36 | 4 | 0 | 36 |
| 09 | 104 | 37 | 29 | 5 | 0 | 33 |
| 10 | 28 | 10 | 10 | 5 | 0 | 3 |
| 11 | 46 | 16 | 18 | 9 | 0 | 3 |
| 12 | 72 | 11 | 42 | 15 | 0 | 4 |
| 13 | 89 | 24 | 50 | 12 | 0 | 3 |
| 14 | 77 | 16 | 52 | 9 | 0 | 0 |
| 15 | 69 | 31 | 31 | 3 | 0 | 4 |
| 16 | 115 | 14 | 97 | 3 | 0 | 1 |
| 17 | 233 | 127 | 102 | 4 | 0 | 0 |
| 18 | 164 | 44 | 111 | 9 | 0 | 0 |
| 19 | 211 | 67 | 86 | 20 | 0 | 38 |
| 20 | 230 | 73 | 132 | 21 | 0 | 4 |
| 21 | 138 | 74 | 52 | 11 | 0 | 1 |
| 22 | 78 | 26 | 34 | 17 | 0 | 1 |
| 23 | 94 | 30 | 56 | 7 | 0 | 1 |

#### Quiet-hour baseline

- Quiet decision samples: **569** (no-dispatch **430**, gate evidence **459**, gate-open share **42.0%**)
- Quiet dispatch events: **128** (scheduled **6**; dispatched decisions **20**); rate **225.0** events/1000 quiet decision samples
- Quiet slot occupancy: idle **204**, one-slot **166**, two-slot **43**, multi-slot **0**, unknown **156**

#### Quiet-hour no-dispatch reason mix

| Reason | Count |
|---|---:|
| `idle-age-pending` | 95 |
| `review-queue-hold` | 78 |
| `capacity-saturated` | 75 |
| `audit-tier-budget-skipped` | 68 |
| `idle-age-qualified` | 55 |
| `audit-lease-renewed` | 23 |
| `fairness-violation` | 23 |
| `idle-window-spent` | 6 |
| `cpu-saturated` | 3 |
| `prefill-eta` | 2 |
| `reservation-refused` | 1 |
| `wl-error` | 1 |

Constraint families: `supply` 163 (37.9%), `idle-threshold` 95 (22.1%), `audit-cap` 91 (21.2%), `capacity` 77 (17.9%), `cpu-gate` 3 (0.7%), `tooling` 1 (0.2%).

#### Existing-field evidence (quiet band)

| Field | Evidence |
|---|---|
| `skippedTier` | `audit` 68 |
| `budget` | 0 samples, 0 at/over cap |
| `hostCpuPercent` | 3 samples; median 96.46%, p95 99.38%, max 99.38% |
| `localIdleSeconds` | 316 samples; median 2.56 s, p95 221.37 s, max 295.65 s |

### Pre-declared success thresholds and rollback triggers

Uniform success bar: a ≥10% rise in the quiet-band dispatch rate (dispatch-log events per quiet decision sample) over a comparable window (≥30 quiet decision samples each, observed window span 0.5×–2× the baseline), plus the lever-specific signal. Failing any check triggers rollback.

| Lever | Work item | Config key | Documented default | Expected effect | Success threshold | Rollback trigger | Rollback action |
|---|---|---|---|---|---|---|---|
| `offer-only` | R4 | `downtimeOfferOnly` | false | Dispatch-disabled roots with wanted supply become offerable to the enabled leader, raising quiet-hour dispatches | Quiet-band dispatch rate rises ≥10% vs the baseline over a comparable window (≥30 quiet decision samples per window) | Quiet-band dispatch rate rises <10% | Remove "downtimeOfferOnly" from ~/.config/herdr/worklog-plugin.json (documented default: false) |
| `worklog-roots` | R4 | `downtimeWorklogRoots` | [] | Roots registered in the downtimeWorklogRoots registry become offerable to the enabled leader, raising quiet-hour dispatches | Quiet-band dispatch rate rises ≥10% vs the baseline over a comparable window (≥30 quiet decision samples per window) | Quiet-band dispatch rate rises <10% | Remove "downtimeWorklogRoots" from ~/.config/herdr/worklog-plugin.json (documented default: []) |
| `no-candidate-cooldown` | R4/R2 | `downtimeNoCandidateCooldownMs` | 3600000 (1 h) | A shorter no-candidate cooldown recovers quiet windows lost after a momentarily empty offer | Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet no-candidate refusal share does not increase | Quiet-band dispatch rate rises <10% OR the quiet no-candidate refusal share increases | Remove "downtimeNoCandidateCooldownMs" from ~/.config/herdr/worklog-plugin.json (documented default: 3600000 ms / 1 h) |
| `scheduled-prompts` | R4 | `<cwd>/.worklog/scheduled-prompts.json` | no added nightly tier (existing defaults) | Scheduled prompts drawn in the quiet band raise quiet-band scheduled dispatches | Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet scheduled-dispatch rate per quiet decision sample increases | Quiet-band dispatch rate rises <10% OR the scheduled-dispatch rate does not increase | Restore <cwd>/.worklog/scheduled-prompts.json to the pre-change entries (no added nightly tier) |
| `idle-threshold` | R2 | `downtimeIdleThresholdMs` | 60000 (60 s) | A shorter idle threshold admits quiet-band ticks sooner, so idle-age-pending refusals fall | Quiet-band dispatch rate rises ≥10% vs the baseline AND the idle-age-pending share of quiet no-dispatch refusals falls | Quiet-band dispatch rate rises <10% OR the idle-age-pending share does not fall | Remove "downtimeIdleThresholdMs" from ~/.config/herdr/worklog-plugin.json (documented default: 60000 ms / 60 s) |
| `leaf-audit-immediate` | R2 | `downtimeLeafAuditImmediate` | false | Leaf-audit work admitted immediately without the idle-threshold wait; audit-cap refusals fall | Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls | Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall | Remove "downtimeLeafAuditImmediate" from ~/.config/herdr/worklog-plugin.json (documented default: false) |
| `audit-batch-max` | R2 | `downtimeAuditBatchMax` | 2 | A higher audit batch cap admits more audit work per idle window, so audit-cap refusals fall | Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls | Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall | Remove "downtimeAuditBatchMax" from ~/.config/herdr/worklog-plugin.json (documented default: 2) |
| `night-audit-cap` | R2 | `~/.herdr/downtime/budget.json maxAudit` | 1 | More than one audit per overnight window; audit-cap refusals fall | Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls | Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall | Restore "maxAudit": 1 in ~/.herdr/downtime/budget.json (documented default: 1) |
| `cpu-gate-percent` | R2 | `downtimeCpuGatePercent` | 75 | A relaxed CPU gate admits more quiet-band ticks without regressing CPU saturation | Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet cpu-saturated refusal share does not increase | Quiet-band dispatch rate rises <10% OR the quiet cpu-saturated refusal share increases | Remove "downtimeCpuGatePercent" from ~/.config/herdr/worklog-plugin.json (documented default: 75) |

### Applied levers and verdict

- Implemented levers: none (no-change control)
- Overall verdict: **KEEP**
- Summary: No lever implemented — keep documented defaults (no-change control); the after-window comparison follows once a lever is applied.

### After window

No after window supplied — the comparison follows once a lever is applied.

## After-window validation (run at 2026-12-25T14:30:00Z)

AC5's before/after loop closed over the retained logs on 2026-12-25. No lever
was applied by R1–R4 (the keep-defaults decision of 2026-12-19), so this run is
the **no-change control**: each lever's disposition is a keep of its documented
default and no rollback trigger can fire.

Reproduce:

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-lever-validation-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop \
  --baseline-from 2026-12-14T15:32:00.000Z \
  --baseline-to 2026-12-19T00:44:00.000Z \
  --after-from 2026-12-19T11:11:00.000Z \
  --after-to 2026-12-24T13:30:00.000Z \
  --out /tmp/r5-after.md
```

**Rotation caveat (read first).** Both requested windows are clipped to what
the rolling logs still retain at run time (per root 500 entries × (1 + 3
rotations)): the baseline re-run observes **1.15 d** (2026-12-17T16:40Z →
2026-12-18T20:15Z) and the after window **1.41 d** (2026-12-22T12:09Z →
2026-12-23T22:03Z). Their span ratio (1.23×) is inside the validator's
0.5×–2× comparability guard and each window carries ≥ 30 quiet decision
samples (341 / 185), so the comparison is admissible — but it is a one-day
comparison. The wider **5.10-day** after window measured on 2026-12-24
(§ *After-window measurement* in `docs/dev/quiet-hour-supply-r4-2026-12-19.md`:
7.85 quiet dispatches/day after vs 7.70/day before) is the lower-noise
cross-check and agrees with the verdict below. The 2026-12-19 generated
baseline report above stays as the dated historical record and is not
regenerated (its window is no longer retained).

Provenance of this run:

- Generated at: 2026-12-25T14:30:00.000Z
- Host filter: `rgardler-ai-laptop`; hosts observed: `rgardler-ai-laptop`
- Quiet band: 00:00–07:00 UTC

### Baseline

- Observed window: **2026-12-17T16:40:39.119Z** → **2026-12-18T20:15:45.298Z** (1.15 d)
- Decision samples: **848** (no-dispatch **626**); dispatch events: **235** (quiet **94**, scheduled **4**)
- Hosts observed: `rgardler-ai-laptop`

#### Hourly slot occupancy (UTC)

Occupancy class from `freeSlots`/`totalSlots` (occupied = total − free): `idle` = 0 busy, `one-slot` = 1 busy, `two-slot` = 2 busy, `multi-slot` = ≥3 busy.

| Hour (UTC) | Samples | idle | one-slot | two-slot | multi-slot | unknown |
|---:|---:|---:|---:|---:|---:|---:|
| 00 | 0 | 0 | 0 | 0 | 0 | 0 |
| 01 | 1 | 0 | 0 | 0 | 0 | 1 |
| 02 | 0 | 0 | 0 | 0 | 0 | 0 |
| 03 | 74 | 38 | 28 | 2 | 0 | 6 |
| 04 | 49 | 10 | 21 | 8 | 0 | 10 |
| 05 | 34 | 8 | 14 | 6 | 0 | 6 |
| 06 | 183 | 72 | 30 | 2 | 0 | 79 |
| 07 | 162 | 67 | 31 | 2 | 0 | 62 |
| 08 | 110 | 43 | 36 | 4 | 0 | 27 |
| 09 | 94 | 37 | 29 | 5 | 0 | 23 |
| 10 | 28 | 10 | 10 | 5 | 0 | 3 |
| 11 | 24 | 8 | 8 | 6 | 0 | 2 |
| 12 | 33 | 7 | 14 | 10 | 0 | 2 |
| 13 | 32 | 15 | 10 | 5 | 0 | 2 |
| 14 | 0 | 0 | 0 | 0 | 0 | 0 |
| 15 | 3 | 0 | 0 | 0 | 0 | 3 |
| 16 | 1 | 0 | 0 | 0 | 0 | 1 |
| 17 | 0 | 0 | 0 | 0 | 0 | 0 |
| 18 | 0 | 0 | 0 | 0 | 0 | 0 |
| 19 | 19 | 0 | 0 | 0 | 0 | 19 |
| 20 | 1 | 0 | 0 | 0 | 0 | 1 |
| 21 | 0 | 0 | 0 | 0 | 0 | 0 |
| 22 | 0 | 0 | 0 | 0 | 0 | 0 |
| 23 | 0 | 0 | 0 | 0 | 0 | 0 |

#### Quiet-hour baseline

- Quiet decision samples: **341** (no-dispatch **260**, gate evidence **265**, gate-open share **53.6%**)
- Quiet dispatch events: **94** (scheduled **4**; dispatched decisions **5**); rate **275.7** events/1000 quiet decision samples
- Quiet slot occupancy: idle **128**, one-slot **93**, two-slot **18**, multi-slot **0**, unknown **102**

#### Quiet-hour no-dispatch reason mix

| Reason | Count |
|---|---:|
| `review-queue-hold` | 63 |
| `idle-age-pending` | 47 |
| `idle-age-qualified` | 41 |
| `audit-tier-budget-skipped` | 39 |
| `capacity-saturated` | 39 |
| `fairness-violation` | 14 |
| `audit-lease-renewed` | 12 |
| `cpu-saturated` | 3 |
| `idle-window-spent` | 1 |
| `wl-error` | 1 |

Constraint families: `supply` 119 (45.8%), `audit-cap` 51 (19.6%), `idle-threshold` 47 (18.1%), `capacity` 39 (15.0%), `cpu-gate` 3 (1.1%), `tooling` 1 (0.4%).

#### Existing-field evidence (quiet band)

| Field | Evidence |
|---|---|
| `skippedTier` | `audit` 39 |
| `budget` | 0 samples, 0 at/over cap |
| `hostCpuPercent` | 3 samples; median 96.46%, p95 99.38%, max 99.38% |
| `localIdleSeconds` | 195 samples; median 11.4 s, p95 240.56 s, max 295.65 s |


### After

- Observed window: **2026-12-22T12:09:44.378Z** → **2026-12-23T22:03:19.007Z** (1.41 d)
- Decision samples: **1483** (no-dispatch **1278**); dispatch events: **91** (quiet **40**, scheduled **2**)
- Hosts observed: `rgardler-ai-laptop`

#### Hourly slot occupancy (UTC)

Occupancy class from `freeSlots`/`totalSlots` (occupied = total − free): `idle` = 0 busy, `one-slot` = 1 busy, `two-slot` = 2 busy, `multi-slot` = ≥3 busy.

| Hour (UTC) | Samples | idle | one-slot | two-slot | multi-slot | unknown |
|---:|---:|---:|---:|---:|---:|---:|
| 00 | 43 | 2 | 4 | 8 | 25 | 4 |
| 01 | 59 | 1 | 0 | 1 | 14 | 43 |
| 02 | 0 | 0 | 0 | 0 | 0 | 0 |
| 03 | 0 | 0 | 0 | 0 | 0 | 0 |
| 04 | 75 | 0 | 0 | 0 | 0 | 75 |
| 05 | 8 | 0 | 0 | 0 | 0 | 8 |
| 06 | 0 | 0 | 0 | 0 | 0 | 0 |
| 07 | 0 | 0 | 0 | 0 | 0 | 0 |
| 08 | 0 | 0 | 0 | 0 | 0 | 0 |
| 09 | 0 | 0 | 0 | 0 | 0 | 0 |
| 10 | 0 | 0 | 0 | 0 | 0 | 0 |
| 11 | 0 | 0 | 0 | 0 | 0 | 0 |
| 12 | 345 | 226 | 2 | 6 | 111 | 0 |
| 13 | 317 | 316 | 1 | 0 | 0 | 0 |
| 14 | 60 | 0 | 0 | 0 | 0 | 60 |
| 15 | 0 | 0 | 0 | 0 | 0 | 0 |
| 16 | 0 | 0 | 0 | 0 | 0 | 0 |
| 17 | 0 | 0 | 0 | 0 | 0 | 0 |
| 18 | 0 | 0 | 0 | 0 | 0 | 0 |
| 19 | 65 | 51 | 5 | 2 | 7 | 0 |
| 20 | 48 | 4 | 7 | 4 | 33 | 0 |
| 21 | 64 | 45 | 3 | 2 | 13 | 1 |
| 22 | 355 | 337 | 7 | 2 | 8 | 1 |
| 23 | 44 | 26 | 1 | 3 | 13 | 1 |

#### Quiet-hour baseline

- Quiet decision samples: **185** (no-dispatch **51**, gate evidence **57**, gate-open share **42.1%**)
- Quiet dispatch events: **40** (scheduled **2**; dispatched decisions **4**); rate **216.2** events/1000 quiet decision samples
- Quiet slot occupancy: idle **3**, one-slot **4**, two-slot **9**, multi-slot **39**, unknown **130**

#### Quiet-hour no-dispatch reason mix

| Reason | Count |
|---|---:|
| `audit-tier-budget-skipped` | 15 |
| `capacity-saturated` | 11 |
| `reservation-refused` | 8 |
| `cpu-saturated` | 5 |
| `prefill-eta` | 5 |
| `idle-age-pending` | 3 |
| `fairness-violation` | 2 |
| `host-budget-implement` | 2 |

Constraint families: `capacity` 16 (31.4%), `audit-cap` 15 (29.4%), `supply` 10 (19.6%), `cpu-gate` 5 (9.8%), `idle-threshold` 3 (5.9%), `host-budget` 2 (3.9%).

#### Existing-field evidence (quiet band)

| Field | Evidence |
|---|---|
| `skippedTier` | `audit` 15 |
| `budget` | 2 samples, 2 at/over cap |
| `hostCpuPercent` | 5 samples; median 98.25%, p95 99.77%, max 99.77% |
| `localIdleSeconds` | 34 samples; median 0 s, p95 4.85 s, max 6.14 s |

### Before/after comparison

| Metric | Baseline | After | Delta |
|---|---:|---:|---:|
| Quiet decision samples | 341 | 185 | -156 |
| Quiet dispatch events | 94 | 40 | -54 |
| Quiet dispatch rate (events/1000 samples) | 275.7 | 216.2 | -59.4 |
| Quiet no-dispatch samples | 260 | 51 | -209 |
| Quiet dispatched decisions | 5 | 4 | -1 |
| Quiet scheduled dispatches | 4 | 2 | -2 |


### Per-lever disposition (AC5)

Every catalogue lever is **not applied** — the keep-defaults decision of
2026-12-19 left each config key at its documented default — so each row below
is a confirmation of the default. The rollback trigger and restore action per
lever remain pre-declared in `LEVER_CATALOGUE` (table in § *Pre-declared
success thresholds and rollback triggers* above); nothing needed restoring.

| Lever | Config key | Documented default | Applied? | After-window evidence | Disposition |
|---|---|---|---|---|---|
| `offer-only` | `downtimeOfferOnly` | false | no — key absent from `~/.config/herdr/worklog-plugin.json` | quiet supply-family refusal share 45.8% → 19.6%; quiet dispatch rate 275.7 → 216.2 per 1000 samples (−21.6%) | KEEP |
| `worklog-roots` | `downtimeWorklogRoots` | [] | no — key absent | same rate signal 275.7 → 216.2/1000 (−21.6%) | KEEP |
| `no-candidate-cooldown` | `downtimeNoCandidateCooldownMs` | 3600000 (1 h) | no — key absent | quiet `no-candidate` refusals 0 in both windows | KEEP |
| `scheduled-prompts` | `<cwd>/.worklog/scheduled-prompts.json` | no added nightly tier (existing defaults) | no — existing entries unchanged (`/skill:standup` 06:05 daily, `/skill:refactor` 3-day) | quiet scheduled dispatch rows 4 → 2 | KEEP |
| `idle-threshold` | `downtimeIdleThresholdMs` | 60000 (60 s) | no — key absent | idle-threshold family share 18.1% → 5.9%; `localIdleSeconds` median 11.4 s → 0 s | KEEP |
| `leaf-audit-immediate` | `downtimeLeafAuditImmediate` | false | no — key absent | audit-cap family share 19.6% → 29.4% | KEEP |
| `audit-batch-max` | `downtimeAuditBatchMax` | 2 | no — key absent | audit-cap family share 19.6% → 29.4% | KEEP |
| `night-audit-cap` | `~/.herdr/downtime/budget.json maxAudit` | 1 | no — budget file shows `maxAudit: 1` (`maxImplement: 5`) | audit-cap family share 19.6% → 29.4%; `budget` field 0 → 2 samples, both at/over cap | KEEP |
| `cpu-gate-percent` | `downtimeCpuGatePercent` | 75 | no — key absent | cpu-gate family share 1.1% → 9.8% (5 samples, median 98.25%) | KEEP |

**Verdict: KEEP documented defaults (no-change control).** The quiet-band
dispatch rate over the comparable one-day windows did not clear the ≥10% rise
bars (it read 216.2 vs 275.7 events per 1000 samples in the clipped windows;
the wider 5.10-day measurement is flat at +1.9%), so no candidate lever is
supported by the after window and none is applied; the after window's quiet
occupancy is dominated by `multi-slot` (39) and `unknown` (130) samples with a
capacity/audit-cap refusal mix (`capacity` 31.4%, `audit-cap` 29.4%,
`supply` 19.6%) rather than supply gating, and the documented defaults stay in
force. Any future lever is judged by the same command with `--lever <id>` and
the rollback action pre-declared in the catalogue.

## AC mapping and limitations

| AC | Where satisfied |
|---|---|
| 1. Baseline report attached (dated, hosts named) | This dated artefact + generated baseline report above; host `rgardler-ai-laptop` named |
| 2. Before/after comparison recorded for each implemented lever with clear keep/rollback verdict | No lever implemented → KEEP defaults (no-change control); the 2026-12-25 after-window run (§ *After-window validation*) supplies the comparison and a per-lever KEEP disposition for all nine catalogue levers, and the validator produces per-lever keep/rollback for any future applied lever |
| 3. Any rolled-back lever has default restored and documented | No lever rolled back; every candidate's documented default and rollback action is pre-declared in `LEVER_CATALOGUE` |
| 4. Final summary comment on parent epic WL-0MXP29HVV009D883 | Posted with this delivery |
| 5. (Epic AC5) Before/after validation confirms or rolls back each lever, all changes committed on `dev` | § *After-window validation (run at 2026-12-25T14:30:00Z)* + § *Per-lever disposition* above; committed on `dev` |

Limitations:

1. **Rotation bounds the window** — per root the coordination log retains at
   most 500 entries × (1 + 3 rotations) = 2 000 entries, so no single root keeps
   ≥7 days (the producer waived that bar). ContextHub's log had rotated past the
   producer window by the time of this run; the union of the other roots covers
   2026-12-14T17:39Z → 2026-12-19T00:09Z.
2. **Dispatch counts are floors** — the dispatch log holds at most 100 entries
   per root and does not rotate; `dispatched` decision rows are reported
   alongside as a cross-check.
3. **Sample shares, not wall-clock** — decision rows are per poll, so occupancy
   and reason shares are shares of samples; `unknown` occupancy is reported,
   never folded into idle.
4. **Correlational validation** — the before/after verdict compares log
   windows; it does not isolate a lever from concurrent workload changes or
   another project's rolling deployments. The ≥10% rate bar and comparability
   guards reduce but cannot eliminate that noise.
5. **After-window measured, retention-clipped** — no lever was applied in this
   epic, so the 2026-12-25 after-window run is the no-change control, not a
   lever test; log rotation clips both windows to ~1.2–1.4 d at run time, which
   is why the wider 2026-12-24 R4 measurement (5.10 d) is cited alongside it.
   The validation contract and command judge any lever a future change applies.
