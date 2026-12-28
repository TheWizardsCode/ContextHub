# R1 quiet-hour gate-open versus dispatch rate — ≥7-day re-measurement (2026-12-28)

Dated ≥7-day measurement artefact for epic **Evaluate and act on the proxy
team's idle-capacity recommendations (R1–R5)** (WL-0MXP29HVV009D883, AC1),
generated over the retained rolling downtime logs on this machine.

The 2026-12-19 R1 run (`docs/dev/quiet-hour-gate-dispatch-r1-2026-12-19.md`)
covered a 17.1-day union window but the then-retained per-root samples covered
under 7 days, so the producer waived the ≥7-day bar (2026-12-19, answer 1 = b).
The coordination-log retention default was then raised to `1000` entries ×
(1 + 4 rotated) = **5000** entries per root (WL-0MXZCT8FC001QXYT, 2026-12-23),
and the retained logs now support a genuine **≥7-day analysis window**:
**2026-12-18T00:00Z → 2026-12-28T18:00Z** — 10.745 days of wall clock and **7
distinct UTC day(s)** covered — quantifying gate-open time share, dispatch
rate and the quiet-hour no-dispatch reason mix.

Every table below is generated, not hand-written, by
`scripts/quiet-hour-gate-report.ts` (reducer:
`packages/herdr/src/quiet-hour-gate-report.ts`) from the rolling downtime logs
on this machine. Re-running the command in § *Method* on a later day
regenerates the same sections over the then-retained window.

## Method

Definitions are unchanged from the 2026-12-19 R1 report
(`docs/dev/quiet-hour-gate-dispatch-r1-2026-12-19.md`): **gate open** (the 60 s
continuous-idle gate satisfied at that sample, or the proxy-authoritative idle
age clearing the threshold while a slot is free), **gate cleared** (gate *and*
tier capacity satisfied), **unknown evidence** (a sample carrying none of those
fields; counted and reported, never folded into "closed"), **quiet band**
00:00–06:59 UTC (`--quiet-start 0 --quiet-end 7`), **constraint family** (a
grouping of the decision log's own reason vocabulary; unmapped reasons land in
`unclassified`). Hours are UTC; this host is UTC+0. The host filter
`rgardler-ai-laptop` keeps only rows written by this machine.

Reproduce:

```bash
R=/home/rgardler/projects
npx tsx scripts/quiet-hour-gate-report.ts \
  --root $R/ContextHub --root $R/AI_Hell --root $R/SorraAgents \
  --root $R/Tableau-Card-Engine --root $R/tce-main-street \
  --root $R/tce-the-rising --root $R/games_curator \
  --host rgardler-ai-laptop \
  --from 2026-12-18T00:00:00Z --to 2026-12-28T18:00:00Z \
  --out /tmp/r1-7day-2026-12-28.md
```

Add `--json` for the machine-readable report, and `--quiet-start`/`--quiet-end`
to move the band. The generated sections follow.

## Window and retention

- Decision samples: **8133** across 6 worklog root(s), 7 distinct UTC day(s).
- Window: **2026-12-18T00:01:57.664Z** → **2026-12-28T17:54:34.483Z** (10.745 days of wall clock, not contiguous — see the per-root rows).
- Dispatch events (joined per root): **418**.
- Retention budget per root: `1000` entries × (1 + 4 rotated) = **5000** entries — rotation, not time, truncates the window. The dispatch log holds at most **100** entries and does not rotate, so a full dispatch log makes that root's dispatch count a floor.

| Worklog root | Decision samples | Days covered | Gate-open hours | Dispatches | Quiet-hour dispatches | First sample | Last sample |
|---|---:|---:|---:|---:|---:|---|---|
| `tce-the-rising` | 2039 | 6 | 35 | 98 | 23 | 2026-12-22T22:34:42.288Z | 2026-12-28T14:50:31.888Z |
| `Tableau-Card-Engine` | 2003 | 2 | 21 | 6 | 4 | 2026-12-25T08:58:36.724Z | 2026-12-26T17:30:59.222Z |
| `tce-main-street` | 1632 | 3 | 6 | 27 | 14 | 2026-12-22T12:09:44.378Z | 2026-12-28T05:55:53.717Z |
| `SorraAgents` | 1433 | 4 | 18 | 100 | 38 | 2026-12-18T08:05:18.280Z | 2026-12-27T16:17:22.656Z |
| `AI_Hell` | 515 | 4 | 0 | 100 | 11 | 2026-12-18T01:20:48.029Z | 2026-12-27T21:20:41.183Z |
| `ContextHub` | 511 | 4 | 18 | 87 | 36 | 2026-12-23T01:27:35.086Z | 2026-12-28T17:54:34.483Z |

## Gate-open versus dispatch by hour of day (UTC)

| Hour | Decision samples | Sampled root-hours | Gate evidence | Gate-open share | Gate-cleared share | Dispatch events | Dispatched decisions |
|---:|---:|---:|---:|---:|---:|---:|---:|
| **00** | 141 | 7 | 99 | 38.4% | 38.4% | 26 | 7 |
| **01** | 201 | 8 | 76 | 36.8% | 36.8% | 22 | 8 |
| **02** | 329 | 8 | 81 | 48.1% | 48.1% | 14 | 8 |
| **03** | 653 | 5 | 63 | 60.3% | 60.3% | 11 | 5 |
| **04** | 329 | 7 | 67 | 35.8% | 35.8% | 22 | 10 |
| **05** | 314 | 9 | 58 | 46.6% | 46.6% | 20 | 6 |
| **06** | 151 | 7 | 66 | 54.5% | 54.5% | 11 | 3 |
| 07 | 112 | 4 | 74 | 66.2% | 66.2% | 2 | 2 |
| 08 | 200 | 7 | 160 | 62.5% | 62.5% | 10 | 9 |
| 09 | 1184 | 7 | 794 | 93.5% | 93.5% | 1 | 0 |
| 10 | 984 | 9 | 779 | 92.4% | 92.4% | 16 | 6 |
| 11 | 398 | 8 | 360 | 80.3% | 80.3% | 30 | 13 |
| 12 | 523 | 9 | 463 | 68.5% | 68.5% | 19 | 22 |
| 13 | 498 | 9 | 438 | 82.7% | 82.6% | 13 | 12 |
| 14 | 341 | 8 | 95 | 36.8% | 36.8% | 27 | 14 |
| 15 | 281 | 7 | 88 | 37.5% | 37.5% | 24 | 11 |
| 16 | 157 | 7 | 103 | 44.7% | 44.7% | 22 | 11 |
| 17 | 88 | 8 | 85 | 30.6% | 30.6% | 18 | 13 |
| 18 | 75 | 6 | 68 | 30.9% | 30.9% | 21 | 8 |
| 19 | 96 | 6 | 70 | 28.6% | 28.6% | 30 | 19 |
| 20 | 152 | 8 | 67 | 47.8% | 47.8% | 18 | 14 |
| 21 | 134 | 8 | 74 | 52.7% | 52.7% | 17 | 10 |
| 22 | 417 | 7 | 142 | 67.6% | 67.6% | 11 | 11 |
| 23 | 375 | 7 | 100 | 56.0% | 56.0% | 13 | 10 |

## Quiet hour (00:00–07:00) no-dispatch mix

- Decision samples **2118**; with gate evidence **510** (unknown evidence 1608); gate-open share **45.1%**, gate-cleared share **45.1%**.
- Dispatch events **126** over **23** gate-open hour(s) (of 51 sampled root-hour(s)) → **5.478** dispatches per gate-open hour.

| Constraint family | Count | Share |
|---|---:|---:|
| `audit-cap` | 1693 | 79.9% |
| `supply` | 225 | 10.6% |
| `capacity` | 82 | 3.9% |
| `idle-threshold` | 49 | 2.3% |
| `dispatched` | 47 | 2.2% |
| `cpu-gate` | 12 | 0.6% |
| `unclassified` | 6 | 0.3% |
| `host-budget` | 3 | 0.1% |
| `tooling` | 1 | 0.1% |

| Decision reason | Count |
|---|---:|
| `audit-budget-divergence` | 1602 |
| `dependency-blocked` | 78 |
| `capacity-saturated` | 71 |
| `audit-tier-budget-skipped` | 52 |
| `fairness-violation` | 51 |
| `idle-age-pending` | 49 |
| `dispatched` | 47 |
| `fairness-run-exceeded` | 34 |
| `audit-lease-renewed` | 25 |
| `review-queue-hold` | 24 |
| `idle-age-qualified` | 22 |
| `audit-budget-saturated` | 14 |
| `cpu-saturated` | 12 |
| `reservation-refused` | 11 |
| `prefill-eta` | 10 |
| `registration-refresh` | 6 |
| `host-budget-implement` | 3 |
| `idle-window-spent` | 3 |
| `no-candidate` | 1 |
| `proxy-status-unusable` | 1 |
| `stalled-resume` | 1 |
| `wl-error` | 1 |

| Check-in gate | Rejected candidates |
|---|---:|
| `producer-review` | 5085 |
| `audit-fresh` | 1893 |
| `code-freeze` | 1586 |
| `review-queue-hold` | 647 |
| `effort-cap` | 586 |
| `dependency-blocked` | 72 |
| `not-dispatchable` | 56 |
| `dispatched-marker` | 1 |

Check-in outcomes: `all-window-items-gated` 758, `review-queue-hold` 70, `wl-error` 7. Dominant gate: `producer-review` 675, `code-freeze` 83, `audit-fresh` 70.

## Other hours (07:00–24:00) no-dispatch mix

- Decision samples **6015**; with gate evidence **3960** (unknown evidence 2055); gate-open share **75.3%**, gate-cleared share **75.3%**.
- Dispatch events **292** over **70** gate-open hour(s) (of 125 sampled root-hour(s)) → **4.171** dispatches per gate-open hour.

| Constraint family | Count | Share |
|---|---:|---:|
| `supply` | 2833 | 47.1% |
| `audit-cap` | 2410 | 40.1% |
| `capacity` | 269 | 4.5% |
| `idle-threshold` | 245 | 4.1% |
| `dispatched` | 185 | 3.1% |
| `cpu-gate` | 53 | 0.9% |
| `host-budget` | 11 | 0.2% |
| `unclassified` | 6 | 0.1% |
| `tooling` | 3 | 0.1% |

| Decision reason | Count |
|---|---:|
| `audit-budget-divergence` | 2051 |
| `dependency-blocked` | 1331 |
| `idle-age-qualified` | 1189 |
| `capacity-saturated` | 248 |
| `idle-age-pending` | 245 |
| `audit-tier-budget-skipped` | 229 |
| `dispatched` | 185 |
| `review-queue-hold` | 106 |
| `audit-lease-renewed` | 98 |
| `fairness-violation` | 98 |
| `cpu-saturated` | 53 |
| `idle-window-spent` | 52 |
| `fairness-run-exceeded` | 40 |
| `audit-budget-saturated` | 32 |
| `reservation-refused` | 13 |
| `host-budget-implement` | 11 |
| `prefill-eta` | 10 |
| `proxy-status-unusable` | 10 |
| `stalled-resume` | 4 |
| `registration-refresh` | 3 |
| `wl-error` | 3 |
| `code-freeze` | 2 |
| `registration-prune` | 1 |
| `slots-unavailable` | 1 |

| Check-in gate | Rejected candidates |
|---|---:|
| `producer-review` | 13363 |
| `audit-fresh` | 4814 |
| `review-queue-hold` | 1373 |
| `code-freeze` | 773 |
| `effort-cap` | 758 |
| `assignee-hold` | 172 |
| `dependency-blocked` | 79 |
| `audit-recency` | 48 |
| `not-dispatchable` | 39 |
| `dispatched-marker` | 10 |

Check-in outcomes: `all-window-items-gated` 2074, `review-queue-hold` 158, `wl-error` 21. Dominant gate: `producer-review` 2110, `audit-fresh` 111, `code-freeze` 11.

## Caveats

- Decision ticks are sampled per poll, so a share is a share of SAMPLES with gate evidence, not of wall-clock seconds; read `sampledHours` beside it as the coverage denominator.
- Each worklog root polls the same proxy pool, so gate-open samples from different roots are NOT additive host capacity.
- Rotation bounds the window at `maxEntries × (1 + maxRotatedFiles)` = 5000 entries per root; on a busy root that is hours, not days.
- The dispatch log does not rotate and holds at most 100 entries, so a root with a full dispatch log reports a dispatch count that is a FLOOR; compare it with the `dispatched` decision reasons.
- Hours are UTC; the analysis bands follow the configured quiet band, not a local-time profile.

