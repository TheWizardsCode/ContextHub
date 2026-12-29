# Proxy quiet-hour fallback evaluation (R3) — `sorra-agents-1`, 2026-12-15 → 2026-12-19

Dated measurement and coordination artefact for ContextHub work item
**WL-0MXP2AM93004WW5F** (R3 of epic WL-0MXP29HVV009D883). It evaluates the
proxy team's idle-capacity recommendations against quiet-hour proxy fallback
logs pulled read-only from the proxy host `sorra-agents-1`
(`192.168.0.199`, `/var/log/llama-proxy`).

**Coordination record:** proxy-side work item
**LP-0MXUJJA35005VV21** in the `llm-manager` (llm/proxy) worklog. The active
proxy epic already owning the binding constraint is
**LP-0MXUAIZFZ004KO2E** (*Warm local sessions forced remote by cold-priced
admission guard*), with the min-ratio tune **LP-0MXRHC70A0063RQW**
(`0.50 → 0.45`). No ContextHub code change is implicated; this artefact adds a
report and its dataset only.

## Summary

- **Yes**, quiet-hour remote fallbacks happened while local slots were free.
  On the current-era night (**2026-12-19 00:00–07:00 UTC**), 468 of 505
  local-route skips (92.7 %) had ≥1 slot free by the nearest proxy status
  snapshot, and `resident_prefix_insufficient` dominated with **309 of those
  468** (325 skips total: 87 both-free, 222 one-free, 16 snapshot zero).
- **`unmeasured_residency_cold` never fired** in any of the five quiet-hour
  windows: 0 decisions, 0 skips, 0 fallbacks (5-day residency-decision
  denominator: 3,200 `routing_resident_prefix` lines; no decision carried
  `decision=unmeasured_residency_cold`).
- **`local_admission_guard` is the second free-slot family:** 225
  `local_admission_guard_direct_fallback` events on 2026-12-19 (215
  `prefill_budget_exceeded`, 10 `eta_exceeds_budget_direct`), all on the
  free-slot direct path (`free_slot=true`); 237 free-slot guard rejections in
  total. This is the flat 25,000-token cold-prefill cap refusing prompts the
  routing gate priced warm — already the subject of **LP-0MXUAIZFZ004KO2E**.
- **Lever dispositions** (evidence in the sections below):
  - `local_idle_admit_seconds` 60 s → 15–30 s: **defer** (keep 60 s).
  - Make `unmeasured_residency_cold` idle-overridable: **reject**.
  - Review `local_resident_prefix_min_ratio`: **reject further reduction**;
    keep the live 0.45 (the proposed 0.50 → lower move already landed via
    LP-0MXRHC70A0063RQW).
  - `context_too_large`: **reject / no change** — the clamp is correct.

## Source, windows and method

- **Host / source:** `sorra-agents-1` (`192.168.0.199`), `/var/log/llama-proxy`,
  read-only. The archive tooling wrote only under
  `~/proxy-usage-reports/r3-quiet-hour-fallback-2026-12-19/` on that host.
- **Quiet-hour windows:** `00:00:00–07:00:00 UTC` (host clock GMT) for each of
  **2026-12-15, 2026-12-16, 2026-12-17, 2026-12-18, 2026-12-19** — the same
  quiet-hour definition used by the parent epic's R1/R2/R5 children.
- **Segments carrying the windows (all present, no gaps in coverage):**
  `proxy.log.2026-12-15_003129.gz` + `proxy.log.2026-12-15_00.gz` +
  `proxy.log.2026-12-15_070746.gz`; `proxy.log.2026-12-16_003155.gz` +
  `proxy.log.2026-12-16_00.gz` + `proxy.log.2026-12-16_06.gz`;
  `proxy.log.2026-12-16_18.gz` + `proxy.log.2026-12-17_005308.gz` +
  `proxy.log.2026-12-17_00.gz` + `proxy.log.2026-12-17_06.gz`;
  `proxy.log.2026-12-17_21` + `proxy.log.2026-12-18_03`;
  `proxy.log-2026-12-19_00` + `proxy.log.2026-12-18_21` +
  `proxy.log.2026-12-19_04`.
- **Config eras in the five windows** (all thresholds logged identically as
  `cold=38000 warm=300000 (ctx=655360 slots=2 per_slot_cap=323584
  economic_ceiling=300000)`):

  | Window (UTC) | `min_ratio` | Build / change era | Restart inside window |
  |---|---:|---|---|
  | 2026-12-15 00:00–07:00 | 0.50 | before refresh-path hardening | 00:31:33Z |
  | 2026-12-16 00:00–07:00 | 0.50 | before refresh-path hardening | 00:31:59Z |
  | 2026-12-17 00:00–07:00 | 0.50 | before refresh-path hardening | 00:53:16Z |
  | 2026-12-18 00:00–07:00 | 0.50 | refresh-path hardening deployed 2026-12-17T21:54:38Z | none |
  | **2026-12-19 00:00–07:00** | **0.45** | **loaded dev `e1498d5b7`** (min-ratio 0.45 + warm-prefix credit coverage; pid 1287165, restart 2026-12-18T21:59:59Z) | none |

  The current-era evidence is the **2026-12-19** window; the earlier windows
  are reported for trend/context only because the build and ratio differ.
- **Free-slot attribution:** a local-route decision is banded by the nearest
  preceding valid `status_request` snapshot (`total_slots ≥ 1`,
  `slots_stale=false`; all 11,268 valid snapshots in the current window report
  `total_slots=2`, `slots_stale=false`). Join distance for skips: p50 1–2 s,
  p90 6–7 s, max 23 s; for fallback lines: p50 1–2 s, p90 6–7 s, max 18 s.
  A `both` band is `available_slots=2`, `one` is `1`, `zero` is `0`.
- **Structural free-slot paths vs poll snapshots:** `routing_skip_local` is
  reached only after the concurrency gate saw `cur_local < max_local`, and
  `local_admission_guard_direct_fallback` is emitted only on the direct
  free-slot guard path (`free_slot=true`). The client-poll `available_slots`
  snapshot can disagree at lease transitions (e.g. 16 of 325 rpi skips and 65
  of 225 direct guard fallbacks read `zero`); both readings are reported.
- **Residency vocabulary:** `routing_resident_prefix decision=resident_prefix_insufficient`
  splits into (a) measured prefix below `min_ratio` (`measurement=measured`,
  numeric `reuse_ratio`) and (b) `residency_source=non_resident`,
  `measurement=unavailable:no_slot` (`no_slot_cause=pool_exhausted`, foreign
  leases occupying both slots — no candidate slot to measure). The latter is
  *not* `unmeasured_residency_cold`; that decision requires
  `residency_source=unknown` and appeared **0** times.
- **Outcome counts** are unique `(session, turn)` pairs from
  `local_dispatch_outcome`; raw lines are slightly higher (1,269 remote lines
  vs 1,264 unique turns on 2026-12-19).

### Reproducibility

On `sorra-agents-1`, the analysis script and full JSON output are at
`~/proxy-usage-reports/r3-quiet-hour-fallback-2026-12-19/`:

- `analyze_r3.py` — sha256
  `9fa3c011a264615315b8d60ceeabf74510d565d49512e3db5602681dd6c1fe75`
- `analysis.json` — sha256
  `085dc27652089365407c30aaed994a84569561115ccc8cf54f52076f6cdd6113`;
  committed alongside this report as
  `docs/dev/proxy-quiet-hour-fallback-r3-2026-12-19.json`.

Command (run from `/var/log/llama-proxy`):

```bash
python3 ~/proxy-usage-reports/r3-quiet-hour-fallback-2026-12-19/analyze_r3.py \
  proxy.log-2026-12-19_00 proxy.log.2026-12-18_21 proxy.log.2026-12-19_04 \
  proxy.log.2026-12-17_21 proxy.log.2026-12-18_03 \
  proxy.log.2026-12-17_06.gz proxy.log.2026-12-17_00.gz proxy.log.2026-12-17_005308.gz \
  proxy.log.2026-12-16_18.gz proxy.log.2026-12-16_06.gz proxy.log.2026-12-16_00.gz \
  proxy.log.2026-12-16_003155.gz \
  proxy.log.2026-12-15_070746.gz proxy.log.2026-12-15_00.gz proxy.log.2026-12-15_003129.gz \
  > ~/proxy-usage-reports/r3-quiet-hour-fallback-2026-12-19/analysis.json
```

## Quiet-hour overview (five windows)

| Window (00:00–07:00 UTC) | Lines | Valid status snaps | Avail 0 / 1 / 2 | Outcomes local / remote / refused | Skips | Skips ≥1 free | `resident_prefix_insufficient` (both/one/zero) | `context_too_large` (≥1 free) | `unmeasured_residency_cold` | Idle-admit admitted / refused | Lease-reuse admitted / refused | Guard free-slot rejects |
|---|---:|---:|---|---:|---:|---:|---|---:|---:|---|---:|---:|
| 2026-12-15 | 69,163 | 12,772 / 12,773 | 5,767 / 5,216 / 1,789 | 836 / 1,005 / 52 | 136 | 108 | 42 (17 / 24 / 1) | 20 (20) | 0 | 0 / 2 | 134 / 40 | 152 |
| 2026-12-16 | 81,749 | 9,413 / 9,422 | 3,054 / 3,917 / 2,442 | 733 / 1,864 / 168 | 876 | 806 | 710 (256 / 414 / 40) | 97 (92) | 0 | 0 / 48 | 81 / 102 | 184 |
| 2026-12-17 | 24,965 | 6,172 / 6,172 | 17 / 588 / 5,567 | 178 / 296 / 5 | 166 | 166 | 86 (43 / 43 / 0) | 51 (51) | 0 | 21 / 23 | 0 / 0 | 90 |
| 2026-12-18 | 63,164 | 5,538 / 5,538 | 2,002 / 2,452 / 1,084 | 868 / 1,226 / 99 | 414 | 344 | 239 (40 / 182 / 17) | 34 (33) | 0 | 0 / 0 | 63 / 104 | 238 |
| **2026-12-19** | **60,969** | **11,268 / 11,273** | **2,582 / 4,548 / 4,138** | **623 / 1,264 / 77** | **505** | **468** | **325 (87 / 222 / 16)** | **11 (10)** | **0** | **0 / 13** | **66 / 44** | **237** |
| **5-day total** | 300,010 | 45,163 / 45,178 | — | 3,238 / 5,655 / 401 | 2,097 | 1,892 | 1,402 (443 / 885 / 74) | 213 (206) | **0** | 21 / 86 | 344 / 290 | 901 |

Guard free-slot rejects are `local_admission_guard decision=reject free_slot=true`
lines (the direct free-slot guard path). The `direct_fallback` fall-through
lines are a subset (e.g. 225 on 2026-12-19: 215 `prefill_budget_exceeded` + 10
`eta_exceeds_budget_direct`; the remaining rejections were pin-local refusals
or deferral outcomes that did not fall through to remote).

## 2026-12-19 (current era) — answer to AC1

**Local-route skips `routing_skip_local` by reason × free-slot band** (nearest
preceding `status_request` snapshot):

| Reason | Total | Both free | One free | ≥1 free | Zero free |
|---|---:|---:|---:|---:|---:|
| `resident_prefix_insufficient` | 325 | 87 | 222 | **309** | 16 |
| `post_deadline_terminal` | 112 | 37 | 67 | 104 | 8 |
| `tenant_limit` | 28 | 3 | 22 | 25 | 3 |
| `abandoned_slot_drain` | 23 | 0 | 15 | 15 | 8 |
| `context_too_large` | 11 | 0 | 10 | 10 | 1 |
| `prefill_thrash_cooldown` | 6 | 1 | 4 | 5 | 1 |
| **Total** | **505** | **128** | **340** | **468 (92.7 %)** | **37** |

**Remote fallback lines `Fallback triggered` by reason × free-slot band:**

| Reason | Total | Both free | One free | ≥1 free | Zero free |
|---|---:|---:|---:|---:|---:|
| `local_concurrency_limit` | 357 | 2 | 79 | 81 | 276 |
| `resident_prefix_insufficient` | 299 | 64 | 202 | **266** | 33 |
| `local_admission_guard` | 141 | 39 | 90 | **129** | 12 |
| `local_lease_active` | 21 | 2 | 16 | 18 | 3 |
| `post_deadline_terminal` | 21 | 4 | 16 | 20 | 1 |
| `tenant_limit` | 17 | 0 | 16 | 16 | 1 |
| `provider_budget_exhausted` | 14 | 1 | 3 | 4 | 10 |
| `context_too_large` | 8 | 0 | 7 | 7 | 1 |
| `provider_context_exceeded` | 6 | 0 | 0 | 0 | 6 |
| Other (`HTTP`, `empty_response`, `usage_limit_reset`) | 6 | 2 | 2 | 4 | 2 |
| **Total** | **890** | **114** | **431** | **545** | **345** |

`local_concurrency_limit` is mostly `zero`-band: the proxy concurrency gate
counts foreign unexpired leases as occupancy even when the slot snapshot shows
an available slot. Verified-idle lease reuse attempted 110 admissions that
night, admitted 66 and refused 44 — all 44 on `prefill_budget_exceeded`.

**`local_admission_guard` direct free-slot refusals (2026-12-19):** 237 guard
rejects with `free_slot=true` (225 fall-through lines). Reasons: 215
`prefill_budget_exceeded` + 22 `eta_exceeds_budget_direct`; `new_tokens` p50
36,455 / p90 61,724; `budget_tokens` 25,000 on 211 and 46,153 on 26;
`capacity_basis` cold 225 / measured 12; `rate_bucket` solitary 231 /
contended 6. This is the flat cold-prefill budget refusing prompts the routing
gate had priced warm (the LP-0MXUAIZFZ004KO2E mechanism).

**`resident_prefix_insufficient` composition (2026-12-19):**

| Component | Count | Free-slot bands |
|---|---:|---|
| Measured below `min_ratio=0.45` (`measurement=measured`, numeric `reuse_ratio`) | 234 | 74 both / 146 one / 14 zero |
| `non_resident` / `measurement=unavailable:no_slot` (`pool_exhausted`, foreign leases) | 91 | 13 both / 76 one / 2 zero |
| **Total skips** | **325** | **87 / 222 / 16** |

Measured reuse-ratio distribution (n=234): min 0.0, p50 0.0, p90 0.267, max
0.449 (all below the live 0.45). Counterfactual conversion if the ratio were
lowered: ≥0.40 → 3, ≥0.35 → 10, ≥0.30 → 13, ≥0.25 → 30, ≥0.20 → 36, ≥0.10 →
59, ≥0.0 → 234.

## Lever dispositions (AC2)

| Lever | Disposition | Evidence |
|---|---|---|
| `local_idle_admit_seconds` 60 s → 15–30 s | **Defer** (keep 60 s) | Idle-admit fired 107 times across 5 quiet windows: 21 admitted (all 2026-12-17, a day with long idle gaps) and 86 refused, **every refusal `prefill_budget_exceeded`**. On 2026-12-19 it fired 13 times and admitted **0** (all 13 refused `prefill_budget_exceeded`, idle 61–934 s). Lowering to 30 s would reach the guard for at most 13 additional both-free `resident_prefix_insufficient` skips (idle 30–60 s) that night; 222 of 325 rpi skips had only one slot free and are blocked by `_local_idle_blocker` (`local_active`) regardless of threshold. The threshold is not the binding constraint while the cold-prefill budget refuses. |
| Idle-overridable `unmeasured_residency_cold` in quiet schedule | **Reject** | 0 `decision=unmeasured_residency_cold` / 0 skips / 0 fallbacks in all five quiet windows. The refresh-path hardening (2026-12-17T21:54Z) keeps residency measurable; the residual no-slot case is logged `resident_prefix_insufficient` with `residency_source=non_resident` and is already idle-overridable. Overriding unmeasured-cold would change none of the observed quiet-hour traffic and weakens the LP-0MW81DFML006O5KL safety rule. |
| Review `local_resident_prefix_min_ratio` (note referenced 0.5) | **Reject further reduction**; keep live 0.45 | Already lowered 0.50 → 0.45 by LP-0MXRHC70A0063RQW (deployed 2026-12-18T21:59:59Z). On 2026-12-19 measured denials have reuse p50 0.0 / p90 0.267; reducing to 0.40 converts 3 of 234, 0.30 converts 13 (mostly near-zero reuse cold prompts), and 91 of 325 denials are no-slot non-resident (ratio-neutral). The admission guard would refuse most conversions anyway. |
| `context_too_large` | **Reject / no change** | 213 skip decisions over 5 windows (2026-12-19: 11; estimated tokens 301,018–322,422; earlier days min 300,005, max 685,964). Every one exceeds the effective warm/economic ceiling of 300,000 tokens (physical per-slot cap 323,584) and the 25,000-token cold-prefill budget (cold prefill ~20+ min at 3.9 ms/token). The clamp is correct and unavoidable. |

## Binding constraint and coordination outcome

The quiet-hour free-slot refusals are dominated by residency pricing and the
admission guard's flat cold-prefill budget, not by the idle threshold or an
unmeasured-residency override:

1. `resident_prefix_insufficient` — 309 free-slot skips on 2026-12-19; mostly
   measured near-zero reuse (234) plus foreign-lease no-slot (91).
2. `local_admission_guard` `prefill_budget_exceeded` — 225 direct free-slot
   fall-throughs + 44 verified-idle lease-reuse refusals on 2026-12-19, all on
   the 25k/46k cold-prefill budget.

The second is already owned by the active llm/proxy epic
**LP-0MXUAIZFZ004KO2E** (*Warm local sessions forced remote by cold-priced
admission guard*), which was created from the same 24 h proxy evidence after
the R3 note. The R3 dispositions are recorded in the llm/proxy worklog as
**LP-0MXUJJA35005VV21**, linked from ContextHub WL-0MXP2AM93004WW5F and its
parent epic WL-0MXP29HVV009D883.

**ContextHub side:** no ContextHub code change is implicated. The dispatcher
already consumes proxy prefill signals (`prefill_gate_waiters`,
`prefill_eta_seconds`, `prefill_budget_seconds`) in its capacity/activity gate
(`packages/herdr/src/downtime-worker.orchestrator-tick.ts`); the binding
refusals are request-property budget decisions taken inside the proxy, not
dispatch-timing blindness. Per R3 AC4 no ContextHub code was changed.

## Limitations

- The five windows span three proxy restarts (2026-12-15/16/17 early morning)
  and two configuration eras (`min_ratio` 0.50 before 2026-12-18T21:59:59Z,
  0.45 after; refresh hardening deployed 2026-12-17T21:54:38Z). Cross-day
  aggregates are context only; the 2026-12-19 window is the current-era
  evidence.
- Client `status_request` snapshots are periodic polls; the free-slot band is
  the nearest preceding snapshot (p50 1–2 s, p90 6–7 s, max 23 s). Lease
  transitions can make a snapshot read `zero` while the guard's own direct
  path recorded `free_slot=true`; both readings are shown and the structural
  path is called out.
- `residency_source=non_resident` with `measurement=unavailable:no_slot` is not
  a measured-zero prefix; it means no candidate slot could be acquired because
  foreign leases occupied the pool (`no_slot_cause=pool_exhausted`).
- Raw `local_dispatch_outcome` lines can repeat for a turn across duplicate
  session ids; outcome counts use unique `(session, turn)` pairs.
