# Downtime idle-gate hazard re-measurement — dated report (2026-12-14)

Dated measurement artefact for the parent work item *Re-measure the downtime
idle-gate hazard under the current cache config and evaluate single-slot
dispatch* (WL-0MXNILW22002O3BC). Each child slice contributes its own section;
this file is the accumulative report, kept as a dated historical record.

| Section | Child slice |
|---|---|
| Window, method and cache configuration | WL-0MXNNWBTB008YXY0 (this section) |
| Effective idle gate and per-tier free-slot budget | WL-0MXNNWCMR0065QHG (this section) |
| Hazard table and volume | WL-0MXNNWE9C005QDZO (this section; proxy-side dated artefact in `llm-manager` `docs/dev/idle-gate-hazard-re-measurement-2026-12-15.md`) |
| Collision cost under the current cache | WL-0MXNNWF2A003EFAB (this section) |
| Free-slot block analysis and single-slot assessment | WL-0MXNNWFVD007OJAM (this section) |
| Recommendation and follow-ups | WL-0MXNNWGP1005CFLF (this section) |

## Effective idle gate and per-tier free-slot budget

Verified on 2026-12-14 against ContextHub `dev` `HEAD` (`e483e359f`) and the
live operator config / live proxy status on this box. The constants' line
numbers are identical at the running plugin source commit
`1e005042bd2e3a690c5b2710866679220b48a355` (`WL-0MXKTZHWN003SW8X`) that wrote
the decision-log entries quoted below; the two consumer sites sit three lines
earlier there (`downtime-worker.orchestrator-tick.ts:519`,
`downtime-worker.pane.ts:261`) — the 22-line diff between the two commits is
an unrelated pane-id / audit-lease-renew addition, no idle-gate or free-slot
constant changed.

### Effective idle gate (this box): 60 s, no operator override

| Component | Effective value | Citation |
|---|---|---|
| Continuous idle threshold | **60 s** | `DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS = 60_000` at `packages/herdr/src/downtime-worker.constants.ts:148`; floor 1 s (`DOWNTIME_IDLE_THRESHOLD_FLOOR_MS = 1_000` at `:124`), clamped by `clampDowntimeIdleThresholdMs` at `packages/herdr/src/downtime-worker.clamps.ts:71` |
| Operator override | **absent** | `~/.config/herdr/worklog-plugin.json` has no `downtimeIdleThresholdMs` key → the shipped default applies |
| Dispatch poll interval | **10 s** | `DEFAULT_DOWNTIME_POLL_INTERVAL_MS = 10_000` at `downtime-worker.constants.ts:125`; floor `DOWNTIME_POLL_INTERVAL_FLOOR_MS = 10_000` at `:122`, clamped by `clampDowntimePollInterval` at `downtime-worker.clamps.ts:62` |
| Idle age source | proxy-authoritative `local_idle_seconds` | `reportedIdleSeconds` at `downtime-worker.constants.ts:993`, imported at `downtime-worker.orchestrator-tick.ts:37`, called at `:611` (rationale comment `:597-610`) |
| Proxy status refresh | **30 s** | `refreshIntervalMs: 30000` at `packages/herdr/src/settings.ts:330`; recorded in `docs/dev/downtime-dispatcher.md:7731` |

`docs/dev/downtime-dispatcher.md` § *Timing defaults (canonical)* (lines
7708–7748) already states these defaults; every row was checked against the
source and matches (the canonical docs also keep the superseded spec's "30 s
proxy poll + 4 min continuous idle threshold" at line 7710).

### Per-tier free-slot budget at the live `N = 2` pool

`resolveRequiredFreeSlots(configured, totalSlots)` (`downtime-worker.constants.ts:187`)
returns `0` when `configured <= 0` or `total_slots <= 1`, otherwise
`min(round(configured), floor(total_slots) − DOWNTIME_SPARE_CAPACITY_SLOTS)`
with `DOWNTIME_SPARE_CAPACITY_SLOTS = 1` at `:155` and
`DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS = 2` at **`:174`** (the parent brief's
`:166` is a doc-comment bullet — `N=3 → 2 of 3` — not the literal). The helper
is consumed once per tick at `downtime-worker.orchestrator-tick.ts:522` and
referenced in the gate rationale at `downtime-worker.gates.ts:321` (a comment,
not a call).

| Tier | Tick gate (resolved) | Per-tier minimum | Effective requirement at `total_slots = 2` |
|---|---|---|---|
| implement / plan / intake / scheduled | 1 | — | **1 of 2 free** |
| audit — parent / unknown scope | 1 | `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2` (`:206`) | **2 of 2 free** (both slots — the Phase 2 child needs the second slot: `AUDIT_PHASE2_PARALLELISM: '1'` at `downtime-worker.pane.ts:271`) |
| audit — positively classified leaf | 1 | `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1` (`:219`) | 1 of 2 free **only** when the relaxed leaf band is opted in: `DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE = false` at `:228`, so by default the leaf minimum is unreachable in the 1-of-2 band |

**Operator override.** `~/.config/herdr/worklog-plugin.json` sets
`downtimeRequiredFreeSlots: 1` and `downtimeLocalPreference: "local-preferred"`.
`resolveRequiredFreeSlots(1, 2) = min(1, 2 − 1) = 1` — the same as the shipped
default resolution `resolveRequiredFreeSlots(2, 2) = min(2, 2 − 1) = 1`, so on
this `N = 2` pool the override is **inert**; it would change the outcome only at
`N >= 3` (`configured = 1` → 1 of 3 instead of the default 2 of 3).

### Premise correction

The parent brief's premise — "the dispatcher waits **2 minutes** and for
**both slots** to be free" — is wrong on both numbers today:

1. **Idle wait:** 60 s, not 2 minutes (`DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS =
   60_000`, `:148`), with no operator override on this box.
2. **Free slots:** at the shipped and live `N = 2` pool every tier's tick gate
   resolves to **1 of 2 free**, including with the operator's
   `downtimeRequiredFreeSlots: 1`. Only the **audit parent / unknown-scope**
   tier additionally requires both slots free
   (`DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2`, `:206`). "Both slots free" therefore
   holds for parent audits, not for the dispatcher as a whole.

### Live decision-log evidence

`.worklog/downtime-coordination.log*` (~1.6 MB, written by plugin source commit
`1e005042bd2e3a690c5b2710866679220b48a355`, host `rgardler-ai-laptop`):

- **The resolved tick gate is 1 of 2 in every logged tick.** 1,124
  `kind: "decision"` entries carry `requiredFreeSlots`, and **all 1,124 carry
  `requiredFreeSlots: 1` with `totalSlots: 2`**; all 1,384 entries carrying
  `totalSlots` show `2`. Example — `.worklog/downtime-coordination.log.3:500`
  (`2026-12-14T06:14:55.548Z`):

  ```json
  {"at": "2026-12-14T06:14:55.548Z", "kind": "decision", "operation": "no-dispatch",
   "reason": "idle-age-qualified", "freeSlots": 2, "requiredFreeSlots": 1,
   "totalSlots": 2, "thresholdMetCount": 2, "localIdleSeconds": 373.423,
   "hostName": "rgardler-ai-laptop", "statusSchemaVersion": 11,
   "sourceCommit": "1e005042bd2e3a690c5b2710866679220b48a355"}
  ```

- **The audit parent floor in action.** 190 `audit-tier-budget-skipped` entries
  (`skippedTier: "audit"`, `effectiveFreeSlots: 1`, `totalSlots: 2`) record the
  audit tier held out of a 1-of-2 free window. Example —
  `.worklog/downtime-coordination.log.3:464` (`2026-12-14T06:08:40.902Z`):

  ```json
  {"at": "2026-12-14T06:08:40.902Z", "kind": "decision", "operation": "no-dispatch",
   "reason": "audit-tier-budget-skipped", "skippedTier": "audit",
   "freeSlots": 1, "effectiveFreeSlots": 1, "totalSlots": 2,
   "contentionDepth": 0, "ownerPresent": true, "runningPanes": 7,
   "hostName": "rgardler-ai-laptop",
   "sourceCommit": "1e005042bd2e3a690c5b2710866679220b48a355"}
  ```

  (These 190 entries carry `effectiveFreeSlots`, not `requiredFreeSlots`: the
  brief's example entry shape differed slightly from the real record.)

- **Live proxy status** at `2026-12-14T22:31:49Z`
  (`GET http://192.168.0.199:8000/llama/local/status`): `total_slots: 2`,
  `available_slots: 1`, `local_max_concurrent_prefills: 1`,
  `status_schema_version: 11`, slots `[(0, generating, decode), (1, idle_leased)]`
  — the same 1-of-2 geometry.

### Wall-clock delay from a slot becoming free to dispatch

Composed worst case: **threshold + poll granularity + proxy status refresh =
60 s + 10 s + 30 s = 100 s** (best case ≈ 60 s with poll and refresh aligned).

| Term | Value | Citation |
|---|---|---|
| Idle threshold | 60 s | `downtime-worker.constants.ts:148` |
| Dispatch poll granularity | 10 s | `downtime-worker.constants.ts:125` |
| Proxy status refresh | 30 s | `settings.ts:330`, `docs/dev/downtime-dispatcher.md:7731` |

Empirical check on the decision log: over the 71 `idle-age-pending` →
`idle-age-qualified` transitions where the pending tick reported a fresh idle
age (< 20 s), the qualifying tick's `localIdleSeconds` was **60.1–75.1 s,
median 64.8 s** — the gate fires ~5 s past the 60 s threshold (median) and
never more than ~15 s past. Observed tick spacing is ~15 s median (10 s poll
plus tick work), and the client can additionally read a snapshot up to 30 s
stale, which is what the 100 s composed bound covers.

## Window, method and cache configuration

### Measurement window

- **Window (48 h, exact):** `2026-12-12 20:00:00` → `2026-12-14 20:00:00`
  (host clock on `sorra-agents-1`, GMT).
- **Host / log source:** `sorra-agents-1` (`192.168.0.199`),
  `/var/log/llama-proxy` — read-only; the archive tool never writes there.
- **Coverage:** complete, `covered_fraction: 1.0`, `lead_in_missing_hours:
  0.0`, `tail_missing_hours: 0.0`, **no gaps** inside the window
  (`gaps: []`). 23 proxy segments contribute 612,854 log lines to the window;
  3 daily llama-server segments are archived alongside.
- **Archive location (proxy host):**
  `~/proxy-usage-reports/idle-gate-hazard-2026-12-14/raw` — 26 verified
  segments, 142,693,416 bytes, `SHA256SUMS` re-verified (`sha256sum -c` OK).
  The records (`coverage.json`, `archive.json`) sit next to the segments.

### Reproducible method

The archive tool is `scripts/proxy_usage_window_archive.py` with the shared
discovery library `scripts/lib/proxy_logs.py` from the `llm-manager` repo
(commit `7393ef14c`, `LP-0MVK1PT7Q0005VK6`). The two files are byte-identical
on local `HEAD` (`bc2a7dfc1`, ~27 commits behind `origin/dev`) and on
`origin/dev` (`c4b570585`), verified with
`git diff HEAD origin/dev -- scripts/proxy_usage_window_archive.py scripts/lib/proxy_logs.py`
(empty). The proxy host has no `llm-manager` checkout, so both files were
copied alongside the archive for reproducibility:

- `~/proxy-usage-reports/idle-gate-hazard-2026-12-14/tools/proxy_usage_window_archive.py`
  — sha256 `648417c8f088b5009bddea55b185f23cfc6c980264005979a811900b1a87d5e6`
- `~/proxy-usage-reports/idle-gate-hazard-2026-12-14/tools/lib/proxy_logs.py`
  — sha256 `4f5950cdc0f72db5ae39c1e12b790140d3979169266618375e49fa9edf4e134f`

Exact commands run on `sorra-agents-1` (from
`~/proxy-usage-reports/idle-gate-hazard-2026-12-14`):

```bash
# coverage: which segments cover the window, first/last timestamps, gap check
python3 tools/proxy_usage_window_archive.py coverage \
    --log-dir /var/log/llama-proxy \
    --start "2026-12-12 20:00:00" --end "2026-12-14 20:00:00" \
    --json > raw/coverage.json

# archive: copy + verify (gzip -t and byte comparison), write SHA256SUMS
python3 tools/proxy_usage_window_archive.py archive \
    --log-dir /var/log/llama-proxy \
    --dest raw \
    --start "2026-12-12 20:00:00" --end "2026-12-14 20:00:00" \
    --json > raw/archive.json

# integrity re-verification of the archive
(cd raw && sha256sum -c SHA256SUMS)
```

Archive record: `count: 26` segments (23 proxy + 3 llama-server),
`bytes: 142693416`, every copy verified by `gzip+cmp` (compressed segments)
or `cmp` (plain segments), `SHA256SUMS` covers all archived segments. Re-runs
are idempotent: an existing identical copy is verified and left alone, a
differing copy is a hard error.

Two **supplementary tail** segments covering `20:03:06` → `21:29:59` (after
the window end, through the proxy restart at `21:15:45`) are also in `raw/`
and covered by `SHA256SUMS`:

- `proxy.log.2026-12-14_211540` — sha256
  `dece615d3fc5153932da87701b8e2e1f2abf12404d83fb0bb0277def20dfe57e`
- `proxy.log` (live at archive time) — sha256
  `310d548229ddcf674cbacdbb2030ebe908974dc8dbc501541c23cd9104416377`

Their exploratory `2026-12-12 21:30:00` → `2026-12-14 21:30:00` records are
kept in `~/proxy-usage-reports/idle-gate-hazard-2026-12-14/supplementary/`
(`coverage-2130-window.json`, `archive-2130-window.json`) and are **not** the
canonical window — the analysis slices must use the `20:00 → 20:00` window
above.

### Archive manifest — every covering segment

`raw/coverage.json` (`complete: true`, `gaps: []`, 23 proxy segments):

| Segment | First line in window | Last line in window | Lines |
|---|---|---|---|
| proxy.log.2026-12-12_220734.gz | 2026-12-12 20:00:01 | 2026-12-12 22:07:34 | 30,237 |
| proxy.log.2026-12-12_234815.gz | 2026-12-12 22:07:41 | 2026-12-12 23:48:15 | 22,449 |
| proxy.log-2026-12-13_00.gz | 2026-12-12 23:48:22 | 2026-12-12 23:59:58 | 5,779 |
| proxy.log.2026-12-13_004141.gz | 2026-12-13 00:00:01 | 2026-12-13 00:41:41 | 14,020 |
| proxy.log.2026-12-13_00.gz | 2026-12-13 00:41:47 | 2026-12-13 06:41:40 | 44,681 |
| proxy.log.2026-12-13_105433.gz | 2026-12-13 06:41:49 | 2026-12-13 10:54:33 | 31,794 |
| proxy.log.2026-12-13_113830.gz | 2026-12-13 10:54:37 | 2026-12-13 11:38:30 | 7,086 |
| proxy.log.2026-12-13_122210.gz | 2026-12-13 11:38:33 | 2026-12-13 12:22:10 | 16,014 |
| proxy.log.2026-12-13_130014.gz | 2026-12-13 12:22:14 | 2026-12-13 13:00:14 | 10,882 |
| proxy.log.2026-12-13_164358.gz | 2026-12-13 13:00:20 | 2026-12-13 16:43:58 | 44,359 |
| proxy.log.2026-12-13_181038.gz | 2026-12-13 16:44:02 | 2026-12-13 18:10:38 | 20,553 |
| proxy.log-2026-12-14_00 | 2026-12-13 18:10:44 | 2026-12-13 23:59:58 | 73,200 |
| proxy.log.2026-12-13_18.gz | 2026-12-14 00:00:10 | 2026-12-14 00:10:42 | 2,559 |
| proxy.log.2026-12-14_004701 | 2026-12-14 00:10:44 | 2026-12-14 00:47:01 | 7,506 |
| proxy.log.2026-12-14_00 | 2026-12-14 00:47:05 | 2026-12-14 06:47:04 | 42,694 |
| proxy.log.2026-12-14_114937 | 2026-12-14 06:47:06 | 2026-12-14 11:49:37 | 80,217 |
| proxy.log.2026-12-14_125619 | 2026-12-14 11:49:42 | 2026-12-14 12:56:19 | 22,319 |
| proxy.log.2026-12-14_140525 | 2026-12-14 12:56:23 | 2026-12-14 14:05:25 | 28,335 |
| proxy.log.2026-12-14_144841 | 2026-12-14 14:05:32 | 2026-12-14 14:48:41 | 18,764 |
| proxy.log.2026-12-14_162906 | 2026-12-14 14:48:45 | 2026-12-14 16:29:06 | 29,768 |
| proxy.log.2026-12-14_171705 | 2026-12-14 16:29:10 | 2026-12-14 17:17:05 | 17,675 |
| proxy.log.2026-12-14_175724 | 2026-12-14 17:17:09 | 2026-12-14 17:57:24 | 8,514 |
| proxy.log.2026-12-14_200301 | 2026-12-14 17:57:32 | 2026-12-14 20:00:00 | 33,449 |

**Gaps inside the window: none** (`gaps: []`). Segment boundaries are
contiguous (`first` of each file follows `last` of the previous one by 3–7 s,
the inter-line rotation gap).

Also archived (llama-server segments carry no per-line timestamps; the
segment name encodes the rotation date):

| Segment | Bytes | Verification |
|---|---|---|
| llama-server.log-2026-12-12.gz | 1,018,737 | gzip+cmp |
| llama-server.log-2026-12-13.gz | 117,344 | gzip+cmp |
| llama-server.log-2026-12-14 | 568,869 | cmp |

### Cache configuration in effect over the window

Read from the **proxy host's** live checkout `~/projects/llm` at
`c4b570585` (clean tree; the description's `61bcce234` has since advanced).
Verified no recorded cache key changed inside the window: `git log -S<key>
--since "2026-12-12 20:00" --until "2026-12-14 20:00" -- proxy/config.yaml`
returns no commit for any key below; the last `models.ini` change was
`9a818a134` (2026-12-10) and the single in-window `proxy/config.yaml` commit
(`9924a64a7`, 2026-12-14 17:06:26) touches none of them.

| Setting | Value | Source (proxy host) |
|---|---|---|
| `cache-ram` | `40960` MiB | `~/projects/llm/models.ini:230` |
| `ctx-checkpoints` | `32` | `~/projects/llm/models.ini:252` |
| `local_model_ctx_size` | `655360` tokens (327,680/slot) | `~/projects/llm/proxy/config.yaml:1770` |
| `session_slot_pool_size` | `2` | `~/projects/llm/proxy/config.yaml:2099` |
| `local_max_concurrent_prefills` | `1` | `~/projects/llm/proxy/config.yaml:2189` |
| `local_idle_admit_enabled` | `true` | `~/projects/llm/proxy/config.yaml:3316` |
| `local_idle_admit_seconds` | `60` | `~/projects/llm/proxy/config.yaml:3317` |
| `local_idle_lease_reuse_enabled` | `true` | `~/projects/llm/proxy/config.yaml:1718` |
| model alias | `Qwen` (llama-server `--parallel 2`, `--models-max 2`) | live server cmdline (pid 3103871) |
| live slot count | `total_slots: 2` | `GET http://127.0.0.1:8000/llama/local/status` at archive time (2026-12-14 ~21:35 GMT) |

Note: the llama-server instance live at archive time started at
`21:15:45` GMT (a restart after the window closed, coinciding with the
`proxy.log.2026-12-14_211540` rotation). The window's configuration is the one
above because none of these keys changed at or after that restart.

## Hazard table and volume

Delivered as the dated proxy-side artefact
`docs/dev/idle-gate-hazard-re-measurement-2026-12-15.md` in the `llm-manager`
repo (commit `a9e3aef30`, item WL-0MXNNWE9C005QDZO) — the documented
cross-repo remedy (WL-0MXN4WVSB008M42R), because the analyser script
(`scripts/idle_gate_hazard_analysis.py`) and its tests live in `llm-manager`.
The section below is the summary integrated into this ContextHub report; the
full text (definitions, caveats, reproducible commands) is in that dated
artefact.

- **Window:** `2026-12-12 20:00:00` → `2026-12-14 20:00:00` GMT (the canonical
  48 h window pinned above).
- **Source:** the verified archive `raw/` (23 proxy segments, no gaps,
  `sha256sum -c SHA256SUMS` OK).
- **Cache configuration in effect:** the one recorded above (`cache-ram`
  40,960 MiB, `ctx-checkpoints` 32, `local_model_ctx_size` 655,360 tokens,
  `session_slot_pool_size` 2, `local_max_concurrent_prefills` 1,
  `local_idle_admit_enabled: true` / 60 s,
  `local_idle_lease_reuse_enabled: true`, model alias `Qwen`).
- **Exact command (from the `llm-manager` checkout):**

  ```bash
  python3 scripts/idle_gate_hazard_analysis.py \
      --log-dir /tmp/idle-gate-hazard-2026-12-15/raw \
      --start "2026-12-12 20:00:00" --end "2026-12-14 20:00:00" \
      --thresholds 30,45,60,90,180 --json
  ```

Totals over the window: **3,722 returns** from **353 returning sessions**
(4,098 local turns / 373 local sessions), **844** pool-level quiet windows.

| Threshold (s) | Still quiet (%) | Still-quiet count / 3,722 | Mid-task (%) | Mid-task count / still-quiet | Pool quiet ≥ T (%) | Pool quiet windows ≥ T / 844 |
|---:|---:|---:|---:|---:|---:|---:|
| 30 | 7.63 | 284 | 85.92 | 244 | 9.72 | 82 |
| 45 | 5.70 | 212 | 87.26 | 185 | 8.06 | 68 |
| 60 | 4.65 | 173 | 87.28 | 151 | 7.58 | 64 |
| 90 | 3.57 | 133 | 84.96 | 113 | 6.99 | 59 |
| 180 | 2.90 | 108 | 84.26 | 91 | 5.69 | 48 |

**Definitions** (pinned by `tests/test_idle_gate_hazard_analysis.py`):
- *Return*: a local `Stream finished` for session S paired with the next local
  `Stream started` for S inside the window; the gap is the elapsed time.
- *Still quiet at T*: of all returns, the share whose gap is **strictly
  greater** than T seconds (a returning session a T-second gate would still be
  waiting on).
- *Mid-task at T*: of the returns still quiet at T, the share whose returning
  turn is followed by at least one further local turn for the same session.
- *Pool quiet ≥ T*: a pool-level quiet window opens when the **last** active
  local stream finishes and closes at the next local `Stream started` (or at
  `--end`); the share is windows of at least T seconds over all 844 open
  windows.

**Supporting distribution.** Return gaps (3,722): p50 2.9 s, p75 7.4 s, p90
20.6 s, p95 53.1 s, p99 2,688 s, max 31,296 s. Pool quiet windows (844): p50
2.8 s, p75 6.9 s, p90 26.2 s, p99 1,046 s; they total **12.23 h = 25.47 %** of
the window, and the 64 windows ≥ 60 s hold **11.11 h** (23.16 %).

**Against the pre-cache-change 48 h local-Qwen study (WL-0MX4UR6LO009OIC1):**
still-quiet is higher at every comparable threshold (30 s 7.63 % vs 4.1 %;
60 s 4.65 % vs 3.1 %), pool-level quiet shares are lower (30 s 9.72 % vs
17.3 %; 60 s 7.58 % vs 10.1 %), and mid-task is higher (85–87 % vs 59–64 %) —
the last gap is partly definitional (the pinned contract counts a later turn
anywhere in the window) and the comparison is **directional only**, not a
like-for-like replication (the prior study's pipeline is not archived). The
curve is flat from 30 s to 90 s: still-quiet falls (7.63 → 3.57 %) while
mid-task barely changes (85.9 → 85.0 %).

**Volume** (`.worklog/downtime-dispatches.log`, inside the window the ring
covers 20.53 h, `2026-12-13T23:28:05Z` → `2026-12-14T20:00:00Z`;
coordination logs cover 21 h): **30** non-enrichment dispatch records (17
distinct work items) — implement 9, audit 8, plan 7, intake 4, scheduled 2;
audit share **26.7 %**; **35.1 dispatches/day** (audit 9.4/day); lower bound
spread over the full 48 h: 15.0/day (audit 4.0/day). The first ~27.5 h of the
window is no longer in the ring-capped dispatch log.

**Expected benefit in dispatches/day.** 60 → 45 s exposes 39 more returning
sessions per 48 h (still quiet 4.65 → 5.70 %, 173 → 212 of 3,722; 34 of the 39
are mid-task) = **~0.81 potentially interrupted returns/day**; 60 → 90 s avoids
40 still-quiet returns per 48 h (~0.83/day) and costs 5 pool quiet windows per
48 h (64 → 59 of 844, 0.59 pp). At 35.1 dispatches/day a threshold change
moves the expected interruption count by **well under one session per day**.

**Limitations.** n = 11 colliding interactive 16–32 k prompts in the sibling
collision-cost section (directional only); llama router-mode data is
day-attributed and covers 36.5 h of uptime, not the exact 48 h window; the
volume figure is over the 20.53 h of log coverage, not the full 48 h; the
prior-study comparison is directional. Authoritative reproducible commands,
definitions and caveats: the `llm-manager` dated artefact above.

## Collision cost under the current cache

Re-measures the collision cost that the original 48 h local-Qwen study
(WL-0MX4UR6LO009OIC1) put at cold prefill **8 % → 31 %** and first byte
**3.2 s → 14.6 s** for colliding 16–32 k prompts. **The original estimator does
not transfer to the archived window**, for a structural reason documented
below; the closest measurable proxies are reported instead (AC2).

### Headline

Under the current cache (40,960 MiB `cache-ram`, 32 checkpoints, 655,360-token
window, per-session slot save/restore) a collision no longer makes the
returning interactive prompt cold: of the **11** colliding interactive 16–32 k
prompts in the 48 h window, **10 restored their own slot context**
(`cache_state=restored`, median cached ratio 0.8), 1 was `cold` (9.1 %), and
first byte was **p50 1.10 s / p90 12.63 s / mean 3.95 s** versus **p50 1.55 s /
p90 13.40 s / mean 4.15 s** for non-colliding returning prompts in the same
band (a delta of −0.45 s p50 and −0.76 s p90 — no measurable penalty). The
whole-corpus router-log full-prefill rate for 16–32 k prompts is **3.3 %**
(49 of 1,470). A cold prefill is still expensive when it does happen (cold
interactive 16–32 k, n = 15: p50 4.87 s, p90 29.97 s, mean 11.84 s), but a
foreign local dispatch no longer causes one.

### Why the original estimator cannot be reproduced

1. **The archived llama-server segments are router-mode logs with a different
   line format.** They contain no `server_prompt_cache` cache-state lines
   (`cache state: N prompts, X MiB (limits: …)`), no
   `slot update_slots: … | new prompt, n_ctx_slot = …` lines, no eviction
   lines and no checkpoint-size lines — the lines `prompt_cache_analysis.py`
   parses for `requests`, `cache_states`, `evictions` and checkpoint overhead.
   - `prompt_cache_analysis.py --log-dir … --cache-ram-filter 40960` selects
     **0 of 3** files: no file declares `limits: 40960.000 MiB` (the filter
     cannot even find the corpus).
   - Without the filter it reads all 3 files but reports `requests: 0`,
     `full_prefill_requests: 0`, `cache_states: 0`, `evictions: 0`,
     `checkpoints_observed: 0`; the only metrics it recovers are the
     `prompt eval time` lines (`prefill_eval_lines: 6805`, prompt-eval
     throughput p50 51.1 / p90 788.5 tok/s as the script aggregates them).
     Its `large_full_prefill_*` metric therefore cannot be computed at all
     from this corpus.
   - Router-mode llama-server logs carry **no absolute timestamps** (only a
     per-process relative `MM.SS.mmm.uuu` clock, reset on each restart), so
     even an adapted parser cannot attribute tasks to the 48 h window or
     condition them on a collision. The three archived segments represent
     **36.5 h** of server uptime (23.5 h + 7.2 h + 5.8 h), not the exact
     `20:00 → 20:00` window.
2. **The collision mechanism itself changed.** The original cost model assumed
   a foreign local prompt evicts the returning session's cached prefix, so its
   next turn is a full prefill. Under the window's config the cache holds
   ~8 prompts at ~5 GiB each and each session's context is persisted and
   restored per slot: the archived 2026-12-14 llama-server segment alone
   records 62 `restored N context checkpoint(s)` and 91
   `appended N context checkpoint(s)` events. A single foreign 7–62 k prompt
   displaces a slot, not the returning session's saved slot file, so the
   eviction-to-cold-prefill link the estimator relied on is no longer the
   dominant path.

### Proxy-side measurement (48 h window, exact timestamps)

Source: the archived `raw/` segments for `2026-12-12 20:00:00 → 2026-12-14
20:00:00` GMT (612,854 lines, 23 proxy segments — see *Window, method and
cache configuration* above). 4,025 local requests reached a first byte
(`dispatch_first_byte_ms=…`), a further 342 were `local_refused`; 60,568
`status_request` snapshots carry the slot/ETA timeline.

**Classification.** `interactive` = requests carrying the CLI's
`priority=high` header (`priority_decision … header=high`; 160 local requests
over 17 sessions, prompts include the producer's typed questions and
`/skill:` invocations); everything else (`priority=low|medium`) is
non-interactive (downtime-dispatched panes and agent sessions). 76 interactive
requests are in the 16–32 k band (`16384 ≤ estimated_tokens ≤ 32768`); 71 of
them are returning turns (not the session's first local request).

**Collision definition.** A non-interactive local request admitted while exactly
one of the two slots was free (`status_request available_slots = 1` just before
admission, `0` within the next 10 s — it *took the last free slot*) **and still
in flight** when the interactive request arrived, with the admission inside the
60 s idle threshold (`t_dispatch − 60 s ≤ dispatch ≤ t_dispatch`). The request
arrival time is `ts(first byte) − dispatch_first_byte_ms`.

**Result for interactive 16–32 k prompts (returning turns):**

| Group | n | `cache_state=cold` | zero cached prefix (`routing_check cached_ratio=0.00`) | first byte p50 | first byte p90 | first byte mean | cached ratio p50 |
|---|---|---|---|---|---|---|---|
| Collision (`took last slot` ≤ 60 s before, still in flight) | 11 | **1 (9.1 %)** | 0 (0 %) | **1.10 s** | **12.63 s** | **3.95 s** | 0.8 |
| Control — no such dispatch (returning) | 60 | 11 (18.3 %) | 4 (6.7 %) | 1.55 s | 13.40 s | 4.15 s | 0.9 |
| All interactive 16–32 k (incl. first turns) | 76 | 15 (19.7 %) | 8 (10.5 %) | 1.66 s | 17.81 s | 5.36 s | 0.8 |
| All local 16–32 k (interactive + panes) | 2,102 | 429 (20.4 %) | — | 1.40 s | 9.73 s | 3.68 s | 0.8 |

- **Cache-state split of the colliding 11:** 10 `restored`, 1 `cold`, 0 `warm`.
  The one cold collision (`22,758` tokens, cached ratio 0.469) took 17.0 s to
  first byte; the other ten restored their saved slot and landed at
  0.50–3.34 s.
- **Sensitivity check (looser collision definition** — a `took last slot`
  admission in the prior 60 s, regardless of whether it was still in flight):
  26 of 71 returning interactive 16–32 k prompts, cold **2 (7.7 %)**, first
  byte p50 1.55 s / p90 8.87 s / mean 3.41 s — same conclusion.
- **What a cold prefill costs when it does occur** (interactive 16–32 k):
  cold n = 15 → p50 4.87 s / p90 29.97 s / mean 11.84 s; `restored` n = 33 →
  p50 2.83 s / p90 8.87 s; `warm` n = 25 → p50 0.82 s / p90 13.51 s. The
  cold penalty is real; the collision does not trigger it under this cache.
- **Dispatching volume and role.** `.worklog/downtime-dispatches.log` holds 70
  rows → **37 unique dispatch events** in the window (2 `scheduled`, 35
  work-item dispatches; two panes are reused for a follow-on audit). 36 map to
  a unique proxy session (matched by the `herdr-<epoch>-…` session epoch within
  +6 s of `dispatchedAt`; the 37th, the `08:25:06` audit of
  `WL-0MXMJ41E60084RP5`, reused pane `w7D:pW4` and its session from the
  `07:59:09` implement). Of the 36: **34 local requests accepted, 2 refused**;
  just before admission `available_slots` was 2 for 16, 1 for 19 and 0 for 1
  (stale status snapshot, queued). **17 accepted dispatches took the last free
  slot** (`available_slots 1 → 0` within 10 s).
- **The 11 collisions were not caused by ContextHub downtime dispatches.** None
  of the 76 interactive 16–32 k prompts falls within 60 s of one of the 17
  ContextHub last-slot dispatches (a dispatched pane's first request is
  ~7.0–7.6 k tokens, below the 16–32 k band, and most dispatches start from an
  idle pool). The 11 collision events were preceded by non-interactive local
  admissions of *other* sessions (other-project dispatched panes and agent
  panes, `priority=medium`, prompts 13.6–62 k tokens), which is the honest
  measure of "a foreign local request took the last slot".
- **Where the collision cost did land was the dispatcher itself.** 2 of the 36
  dispatch sessions were refused and deferred rather than run: the
  `2026-12-13T23:17:31Z` `plan` of `WL-0MXM21EC800532WG` was refused because an
  interactive high-priority 22,986-token request had taken the last slot
  (that request was admitted with `restored` context, first byte 3.34 s), and
  the `2026-12-14T16:17:33Z` `implement` of `WL-0MXMGGPZC009V7RS` was refused
  and deferred (`deferred`, retried ~30 s later).

### Closest llama-side proxy: router-mode full-prefill rate (16–32 k)

The router-mode llama-server logs still expose per-task `prompt eval time =
… ms / N tokens`, `processing task`, `n_gen = N` and `stop processing:
n_tokens = T`, so the original "large full-prefill" classification can be
re-implemented without the `server_prompt_cache` lines: prompt tokens =
`T − final n_gen`; a task is a **full prefill** when the evaluated prompt
tokens are ≥ 98 % of the prompt (no reusable prefix), otherwise cached
fraction = `1 − evaluated / prompt`. Window: the 3 archived segments,
day-attributed only.

| Segment | tasks with eval+release | 16–32 k tasks | full prefill | full-prefill ms median |
|---|---|---|---|---|
| llama-server.log-2026-12-12.gz (23.5 h uptime) | 5,977 | 971 | 35 (3.6 %) | — |
| llama-server.log-2026-12-13.gz (7.2 h uptime) | 489 | 309 | 11 (3.6 %) | — |
| llama-server.log-2026-12-14 (5.8 h uptime) | 339 | 190 | 3 (1.6 %) | — |
| **Total** | **6,805** | **1,470** | **49 (3.3 %)** | 22.5 s / 885 tok/s |

All tasks (any size): 301 of 6,805 full prefills (4.4 %); the 16–32 k non-full
majority has a median cached ratio of 0.969. Caveat: this corpus is **not**
window- or collision-aligned (no timestamps in router logs) and covers 36.5 h
of uptime, so it anchors the whole-corpus cold-prefill rate — 3.3 %, below the
original study's 8 % baseline and far below its 31 % collision figure — but it
cannot itself produce a collision-conditional rate.

### `prefill_eta_*` proxy in the window's status payload

All 60,568 `status_request` snapshots in the window report
`prefill_eta_kind: reference_cold_bound` and
`prefill_eta_assumed_cached_ratio: 0.0`: the proxy prices every query with a
**cold** bound only and never credits a resident/restored prefix.

| Field | Observed in window |
|---|---|
| `prefill_eta_kind` | `reference_cold_bound` in 60,568 / 60,568 |
| `prefill_eta_assumed_cached_ratio` | `0.0` in 60,568 / 60,568 |
| `prefill_eta_seconds` | 5.2–302.0 s, median 79.4 s (773 distinct values; tracks the query) |
| `prefill_eta_reference_tokens` | 2,682–77,426, median 20,326 |
| rate | median 3.9 ms/token (97.5 s at 25,000 tokens); `cold` and `solitary_fallback` buckets 3.9 ms/token, `solitary` 1.59, `contended` 1.67 |
| `prefill_eta_calibrated` | `true` in 27,192 / 60,568 (44.9 %) |
| `prefill_eta_rate_bucket` | `cold` 31,872, `solitary` 14,587, `contended` 12,784, `solitary_fallback` 1,325 |

Why this cannot stand in for the collision measurement: a 20–25 k prompt is
priced at a 79–98 s cold bound, while the measured colliding interactive
16–32 k prompts reached first byte at 1.10 s p50 because 10 of 11 restored a
~0.8 cached ratio. Anchoring a resident-prefix-aware proxy on this data would
require `prefill_eta_assumed_cached_ratio > 0` fed from the routing window /
slot state — it is hard-coded to 0.0 in this window — and the `rate_bucket`
label alone does not carry the prefix ratio needed to price a restored prompt.

### Reproducibility and limitations

- **Reproduced method.** All numbers above come from the archived raw segments
  only (no live proxy-host reads at measurement time):
  - `prompt_cache_analysis.py --log-dir raw --no-proxy --cache-ram-filter
    40960 --large-tokens 16384 --json` → `error: no llama-server logs found`
    (0/3 files declare the cap);
  - the same command **without** `--cache-ram-filter` →
    `requests: 0, cache_states: 0, evictions: 0, prefill_eval_lines: 6805`;
  - the router-mode runner (task/prompt reconstruction as defined above) and
    the proxy-window extractor were run over the same `raw/` directory; the
    scripts and their JSON summaries were copied to the archive directory on
    the proxy host as `collision-cost/` (`extract.py`, `extract2.py`,
    `build2.py`, `analyse.py`, `collide2.py`, `llama_router.py`,
    `llama_router2.py`, plus `llama-nofilter.json`, `llama_router2.json`,
    `adm2.json`, `analysis.json`; the intermediate `events*.json` /
    `requests.json` are regenerated by running the scripts in that order
    against `raw/`). No llm-manager repo file was modified.
- **Limitations.** (a) n = 11 colliding 16–32 k interactive requests — small,
  so the cold-rate difference (9.1 % vs 18.3 %) is directional only, not a
  significance claim; the direction is repeated under the looser 26-sample
  definition. (b) `cache_state=cold` at first byte is a proxy classification,
  not a full-prefill oracle (several `cold` records with cached ratio 0 still
  had sub-second first bytes via slot restore), so the router-mode 3.3 % is the
  full-prefill anchor. (c) llama-side data is day-attributed and covers 36.5 h
  of uptime, not the exact 48 h window, and cannot be split by collision.
  (d) `interactive = priority=high` is the proxy-side proxy for the producer's
  interactive CLI sessions; prompts were spot-checked (all high-priority
  sessions are typed questions or `/skill:` invocations from the CLI).
  (e) The 37-dispatch mapping uses the proxy session epoch (nearest within
  +6 s) cross-checked against the discrete dispatch timestamps; the one reused
  pane is accounted for.
- **Follow-up candidate.** Adding router-mode line support (`prompt eval time` +
  `n_gen` + `stop processing: n_tokens`) to `prompt_cache_analysis.py` in
  llm-manager would make future windows measurable with the canonical tool and
  without a bespoke parser; this item only used the tool as-is and did not
  modify the llm-manager repo.

## Free-slot block analysis and single-slot dispatch assessment

Snapshot **2026-12-15T00:34:35Z** (read-only). Both logs are appended live by
the running downtime worker, so counts drift with the snapshot time; the
reproducible command at the end of this section re-derives every figure.

### Measured windows and sources

| Source (read-only) | Files | Window (UTC) | Span | Records |
|---|---|---|---|---|
| `.worklog/downtime-coordination.log{,.1,.2,.3}` | 4 segments | 2026-12-14T03:34:33Z → 2026-12-15T00:33:57Z | 20.99 h | 1,405 `kind: decision` entries (1,314 no-dispatch, 70 dispatch, 21 `audit-budget-divergence`) + 285 coordination |
| `.worklog/downtime-dispatches.log` | 1 file | 2026-12-13T16:50:44Z → 2026-12-15T00:32:46Z | 31.70 h | 100 lines: 80 dispatch records + 20 `wl-error` records |

- Decision entries are from the running plugin source commit
  `1e005042bd2e3a690c5b2710866679220b48a355` on host `rgardler-ai-laptop` —
  the same commit as the sibling sections, so the constant line numbers
  quoted there hold here.
- Dispatch records by `kind`: 25 implement, 19 plan, 18 audit, 16 intake, 2
  scheduled. 39 of the 80 are enrichment records pairing a spawned pane's
  `paneId` onto the initial dispatch record, leaving **41 unique dispatches**
  (13 implement, 9 audit, 9 plan, 8 intake, 2 scheduled). The brief's earlier
  read (19 audit, 22 plan, 23 implement, 14 intake) predates the latest
  rotation/appends.

### Block counts at `freeSlots = 1` (the 1-of-2 window)

411 decision entries recorded `freeSlots: 1` (368 `no-dispatch`, 43
`dispatch`). The no-dispatch entries by reason:

| Reason | Entries | Class | Tier affected |
|---|---:|---|---|
| `audit-tier-budget-skipped` | 190 | **free-slot budget only** | audit (parent / unknown scope) |
| `cpu-saturated` | 52 | contention (host CPU) | tick-wide (all tiers) |
| `audit-budget-saturated` | 46 | audit concurrency cap (`budget {live:1, max:1}`) — **not** free-slot | audit |
| `capacity-saturated` | 25 | contention (proxy `capacityHint: saturated`) | tick-wide (all tiers) |
| `prefill-eta` | 19 | contention / prefill ETA (17 `idle`, 2 `prefill_bound`) | tick-wide (all tiers) |
| `wl-error` | 15 | worklog CLI error | tick-wide |
| `reservation-refused` | 9 | reserve handshake refusal | tick-wide |
| `idle-window-spent` | 8 | idle-window launch fence | tick-wide |
| `host-budget-implement` | 4 | host dispatch budget | implement |
| **no-dispatch total** | **368** | | |

| Class | Entries | Share of 368 |
|---|---:|---:|
| **Free-slot budget only** (`audit-tier-budget-skipped`; `slots-unavailable` was 0) | 190 | 51.6 % |
| Contention / prefill (`cpu-saturated` 52 + `capacity-saturated` 25 + `prefill-eta` 19; `idle-age-pending` was 0 at `freeSlots = 1`) | 96 | 26.1 % |
| Audit concurrency budget (`audit-budget-saturated`) | 46 | 12.5 % |
| Other gates (`wl-error` 15, `reservation-refused` 9, `idle-window-spent` 8, `host-budget-implement` 4) | 36 | 9.8 % |

**Which tiers the free-slot blocks hit.** Only the **audit tier**: every one
of the 190 `audit-tier-budget-skipped` entries carries `skippedTier: "audit"`
and `effectiveFreeSlots: 1`. The single-pane tiers (implement, plan, intake,
scheduled) resolve to 1 of 2 free slots (`resolveRequiredFreeSlots`,
`downtime-worker.constants.ts:187`), so a 1-of-2 window already admits them —
no other tier has a free-slot block at `freeSlots = 1` (and `slots-unavailable`
never fired). "Blocked only by the free-slot budget" therefore means "the
audit tier held out of a 1-of-2 window by `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2`".

**Reading the 190.** `audit-tier-budget-skipped` is the non-blocking
observation emitted at `downtime-worker.orchestrator-tick.ts:982-998` when
`admitted.freeSlots < DOWNTIME_AUDIT_MIN_FREE_SLOTS` and no relaxed leaf-audit
pin was granted. With the default `DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE =
false` (`downtime-worker.constants.ts:228`) the C4 relaxed leaf band is
unreachable at N=2 (`thresholdMetCount >= DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS`
and `< cfg.requiredFreeSlots = 1` cannot both hold,
`orchestrator-tick.ts:848-849`), so the 190 counts leaf and parent candidates
alike; the entry does not distinguish them. 43 of the 190 coincide to the
second with a `kind: decision, operation: dispatch` entry at `freeSlots: 1` —
the tick dispatched a single-pane tier while the audit tier was skipped; the
other 147 were no-dispatch ticks.

**Premise correction — `audit-budget-saturated` at `freeSlots = 1` is not a
free-slot block.** The brief's early read grouped the 46
`audit-budget-saturated` entries at `freeSlots = 1` with the free-slot blocks.
The evidence shows otherwise:

- every `audit-budget-saturated` entry in the window (188: 46 at `freeSlots =
  1`, 142 at `freeSlots = 2`) carries `budget: {"live": 1, "max": 1}` — the
  proxy-derived audit concurrency budget is saturated (one audit live, cap 1);
- the 142 at `freeSlots = 2` (both slots free) cannot be free-slot blocks, so
  the same reason at `freeSlots = 1` is not one either;
- admission had already passed on those ticks (`admit: true`, a granted
  `reservationTicket`, then `reservationReleased: true`), and the per-offer
  evidence at `freeSlots = 1` names 60 `audit-budget` gate rejections, 16
  `audit-slot-min` and 1 `not-dispatchable` (at `freeSlots = 2`: 175
  `audit-budget`, 1 `not-dispatchable`). 16 audit offers inside those 46 ticks
  were refused by the 2-slot floor as well, but the terminal reason — and the
  dominant audit block across both free-slot bands — is the one-live-audit
  cap, not the slot budget. 188 of the 1,405 decision entries (13.4 %) carry
  this reason.

### Single-slot parent-audit dispatch assessment

**What `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2` protects.**
`downtime-worker.constants.ts:206` is a slot-count minimum evaluated against
the **raw** `freeSlots`, never against `effectiveFreeSlots`
(`docs/dev/downtime-dispatcher.md:2736-2745`). A parent audit runs a parent
pane plus its Phase 2 child deep-analysis; `AUDIT_PHASE2_PARALLELISM: '1'`
(`downtime-worker.pane.ts:271`; rationale `:238-241`) keeps the fan-out
strictly serial, so parent + one child = **two concurrent local sessions =
two local slots**. That is why the audit tier's minimum is 2 while every other
tier's is 1.

**Dropping it to 1 at N=2 — what would happen.**

1. **The interactive-slot invariant breaks.** `DOWNTIME_SPARE_CAPACITY_SLOTS =
   1` (`constants.ts:155`) caps the tick gate at `N − 1` free slots:
   `resolveRequiredFreeSlots(2, 2) = 1`, i.e. at N=2 downtime may occupy at
   most one slot and the free slot at dispatch time is the **spare** promised
   to interactive work. A parent audit dispatched at `freeSlots = 1` takes
   that spare slot (2 of 2 occupied once its requests run). When the Phase 2
   child starts it needs a second slot: either (a) none is free, so the child
   queues behind the parent / whatever took the other slot — the audit's
   serial Phase 2 simply stalls and the audit takes longer; or (b) the other
   slot has freed (e.g. the interactive job finished) and the child takes it —
   both slots are now downtime, again with no interactive spare. Either way
   "one slot stays free for interactive work at N=2" cannot hold for a parent
   audit dispatched from a 1-of-2 window.
2. **Throughput: no gain.** The audit tier is capped at **one live audit** by
   the proxy-derived audit budget (`budget {live: 1, max: 1}` on all 188
   `audit-budget-saturated` entries), and `AUDIT_PHASE2_PARALLELISM = '1'`
   allows only one child at a time anyway. A single-slot dispatch can only
   start the *same* one audit earlier within the 1-of-2 window; the Phase 2
   child's own second-slot demand returns as soon as Phase 1 ends. The Phase 2
   child is also a `--no-extensions` child process: the dispatch's reservation
   ticket is beneficiary-bound to the pane's own **first** request within a
   10 s TTL (`DEFAULT_RESERVATION_TTL_SECONDS = 10`, `local-reservation.ts:174`,
   comment `:284-287`) and cannot be used by the child, which must take its
   own reservation/slot. Of the 190 audit-skipped ticks, 43 already dispatched
   a single-pane tier in the same tick, so the audit could not have started on
   those anyway.
3. **Admission-stack interaction** (proxy host `~/projects/llm` checkout at
   `7e3d7cf86`, verified 2026-12-15; the brief's `proxy/config.yaml:2963` line
   number is from the stale local `llm-manager` checkout — on the proxy host
   the same keys are at `:3316-3317`):
   - **Idle-aware local admission** — `local_idle_admit_enabled: true`,
     `local_idle_admit_seconds: 60` (`proxy/config.yaml:3316-3317`). It fires
     only when the local backend has been **idle ≥ 60 s and nothing is queued,
     in flight or loading**; at `freeSlots = 1` a slot is generating, so it is
     already ineligible, and a single-slot audit keeps the backend busier for
     longer, so it fires *less* often. It neither neutralises nor softens the
     change; it amplifies the cost for the economic-bypass prompts that rely
     on it.
   - **Resident-prefix ETA pricing** — `prefill_eta_kind:
     reference_cold_bound` in 60,568/60,568 status snapshots of the archived
     window (`prefill_eta_assumed_cached_ratio: 0.0`, `prefill_eta_calibrated`
     true in 44.9 %; see the collision-cost section) — the guard prices a
     newcomer against a cold bound and does not discount a second concurrent
     session. It is a paced-stop gate in its own right: 19 `prefill-eta`
     refusals at `freeSlots = 1` (5 at `freeSlots = 2`) show the guard already
     defers dispatches. A single-slot audit would hit the same guard, so it
     adds a stop condition rather than gaining capacity.
   - **Prefill cap** — `local_max_concurrent_prefills: 1`
     (`proxy/config.yaml:2189`). This **neutralises** the concurrency hazard
     (no two prefills run at once, so an audit cannot double the prefill load
     on an interactive prompt) but **amplifies** latency: with one prefill
     gate, the audit's and the interactive prompt's prefills serialise
     (head-of-line), and the Phase 2 child's large deep-analysis prefill
     queues behind whatever holds the gate.
     `docs/dev/downtime-dispatcher.md:2736-2745` also records that
     `effectiveFreeSlots` (the prefill-capped count) is deliberately never
     used for the audit slot minimum.
   - **Proxy-side tier floor** — the proxy's dispatch-class map has
     `local_dispatch_kind_min_free_slots: {audit: 2, leaf-audit: 1, implement:
     1, plan: 1}` (`proxy/config.yaml:2434-2437`, comment `:2427-2429`) and
     returns `429 reason=min_free_slots_unmet` for an `audit`-kind reserve with
     fewer than 2 free slots. herdr's reserve/probe body
     (`buildLocalReservationRequest`, `local-reservation.ts:258-266`:
     `estimated_tokens`, `priority`, `cache_state`) sends no `kind`, so the
     proxy applies floor 0 (fail-open) for the dispatcher's own reservations:
     dropping the herdr constant alone would not trip the proxy floor, and the
     herdr-side `DOWNTIME_AUDIT_MIN_FREE_SLOTS` is the effective gate — but the
     proxy map documents the same invariant for `kind`-sending callers and
     changing it needs a server restart (`:2432-2433`).
   - **Reserve probe / admission** — the dry-run probe
     (`downtime-worker.admission-probe.ts`) and the reservation handshake
     already **admit** at `freeSlots = 1`: the 46 `audit-budget-saturated`
     ticks at `freeSlots = 1` carry `admit: true` with a granted ticket (then
     released). The proxy is not what holds the audit back at one free slot —
     the herdr slot minimum and the audit budget are.

**Verdict.** Do **not** lower `DOWNTIME_AUDIT_MIN_FREE_SLOTS` to 1 for
parent / unknown-scope audits. At N=2, `freeSlots = 1` is exactly the spare
slot; a parent audit needs 2 slots (parent + `AUDIT_PHASE2_PARALLELISM = 1`
child), the audit budget caps live audits at 1 anyway, and
`local_max_concurrent_prefills: 1` serialises the prefills regardless — so a
single-slot parent audit would at best start the same audit a little earlier
and would break the interactive-slot invariant (`DOWNTIME_SPARE_CAPACITY_SLOTS
= 1`) when the Phase 2 child needs its second slot. The intended 1-slot audit
path is the leaf-audit band (`DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1`), which
is already implemented but ships off (`DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE =
false`); if any 1-slot audit throughput is wanted, the lever is opting into
that band for trusted leaves, not lowering the parent minimum.

### Reproducible command

```python
# Run from the worklog root:  cd <ContextHub>/.worklog && python3 - <<'PY'
import json, glob, collections

def load(pat):
    for f in sorted(glob.glob(pat)):
        for line in open(f):
            line = line.strip()
            if line:
                try: yield json.loads(line)
                except ValueError: pass

rows = list(load('downtime-coordination.log*'))
dec = [e for e in rows if e.get('kind') == 'decision']
at = [e['at'] for e in rows if e.get('at')]
print('decision window:', min(at), '->', max(at), 'entries:', len(dec))

d = list(load('downtime-dispatches.log'))
dt = [e.get('dispatchedAt') or e.get('at') for e in d if e.get('dispatchedAt') or e.get('at')]
print('dispatch window:', min(dt), '->', max(dt), 'lines:', len(d))
print('dispatch records by kind:',
      dict(collections.Counter(e['kind'] for e in d if e.get('dispatchedAt'))))

nd1 = [e for e in dec if e.get('operation') == 'no-dispatch' and e.get('freeSlots') == 1]
print('no-dispatch at freeSlots=1:', len(nd1))
for r, n in collections.Counter(e.get('reason') for e in nd1).most_common():
    print(f'  {r:26s} {n}')
print('dispatch at freeSlots=1:',
      sum(1 for e in dec if e.get('operation') == 'dispatch' and e.get('freeSlots') == 1))

sat = [e for e in dec if e.get('reason') == 'audit-budget-saturated']
print('audit-budget-saturated:', len(sat),
      dict(collections.Counter(e.get('freeSlots') for e in sat)),
      dict(collections.Counter(json.dumps(e.get('budget'), sort_keys=True) for e in sat)))

ats = [e for e in dec if e.get('reason') == 'audit-tier-budget-skipped']
print('audit-tier-budget-skipped:', len(ats),
      dict(collections.Counter(e.get('freeSlots') for e in ats)),
      dict(collections.Counter(e.get('skippedTier') for e in ats)))
PY
```

## Recommendation and follow-ups

Dated **2026-12-15**, integrating the archive/current-state (2026-12-14),
hazard/volume (2026-12-15) and collision-cost/free-slot (2026-12-15)
sections above. Window: 48 h `2026-12-12 20:00:00` → `2026-12-14 20:00:00` GMT.
Cache configuration in effect: `cache-ram` 40,960 MiB, `ctx-checkpoints` 32,
`local_model_ctx_size` 655,360 tokens (327,680/slot),
`session_slot_pool_size` 2, `local_max_concurrent_prefills` 1,
`local_idle_admit_enabled: true` (60 s),
`local_idle_lease_reuse_enabled: true`, model alias `Qwen`. Sample sizes and
confidence limits: 3,722 returns / 353 sessions / 844 pool quiet windows, 30
dispatches over 20.53 h of log coverage (35.1/day), 11 colliding interactive
16–32 k prompts (directional only), whole-corpus router-mode full-prefill
rate 49 of 1,470 tasks (3.3 %, day-attributed, 36.5 h uptime) — the
comparison with the pre-cache-change study is directional, not a replication.

**This item ships no behaviour change.** Both recommendations are *no
change*; the follow-ups record the not-warranted closure of the pre-filed
single-slot gate item and one measurement-tooling gap.

### (a) Idle-threshold default — keep 60 s

**Recommendation: keep the shipped default, no code or config change.**

- **Keys and effective value on this box:** `downtimeIdleThresholdMs` is absent
  from `~/.config/herdr/worklog-plugin.json`, so the shipped
  `DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS = 60_000`
  (`packages/herdr/src/downtime-worker.constants.ts:148`) applies; the floor is
  `DOWNTIME_IDLE_THRESHOLD_FLOOR_MS = 1_000` (`:124`), clamped by
  `clampDowntimeIdleThresholdMs` (`downtime-worker.clamps.ts:71`). Dispatch
  poll interval `DEFAULT_DOWNTIME_POLL_INTERVAL_MS = 10_000` (`:125`).
- **Why keep it.** Under the current cache the still-quiet share is *higher*
  than the pre-cache-change study at every comparable threshold (60 s: 4.65 %
  vs 3.1 %), mid-task is 85–87 % and flat, and the hazard curve is flat from
  30 s to 90 s (7.63 → 3.57 %). At 35.1 dispatches/day a threshold change moves
  the expected interruption count by well under one session per day in either
  direction: 60 → 45 s exposes ~0.81 more potentially interrupted returns/day
  (34 of 39 mid-task); 60 → 90 s avoids ~0.83/day but loses 5 pool quiet
  windows per 48 h (0.59 pp). The collision-cost re-measurement shows the
  original penalty (cold prefill 8 % → 31 %, first byte 3.2 s → 14.6 s) no
  longer holds under the current cache — 10 of 11 colliding interactive
  16–32 k prompts restored their own slot (median cached ratio 0.8), first
  byte p50 1.10 s vs 1.55 s control, whole-corpus router-mode full-prefill
  rate 3.3 % (49 of 1,470) — so the threshold is a marginal lever, not a
  material one. The evidence supports neither a shorter nor a longer default.
- **Rollback.** Not applicable (no value changes). If an operator wants to
  experiment, no code change is needed: set `downtimeIdleThresholdMs` (ms, e.g.
  `45000` or `90000`) in `~/.config/herdr/worklog-plugin.json`; removing the
  key restores the 60,000 ms default.

### (b) Free-slot minima — keep every tier's minimum

**Recommendation: no change to any free-slot minimum or tier gate.**

- **Keys and shipped values:** `DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS = 2`
  (`downtime-worker.constants.ts:174`), a ceiling resolved against the live
  pool by `resolveRequiredFreeSlots` as `min(configured, total_slots −
  DOWNTIME_SPARE_CAPACITY_SLOTS)` with `DOWNTIME_SPARE_CAPACITY_SLOTS = 1`
  (`:155`) → **1 of 2 free** at the shipped `N=2`; this box's operator
  override `downtimeRequiredFreeSlots: 1` is inert at `N=2` (same resolution)
  and would differ only at `N ≥ 3`. "Both slots free" holds for the audit
  parent / unknown-scope tier only: `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2`
  (`:206`). Leaf audits have `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1` (`:219`)
  but `DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE = false` (`:228`) keeps the
  relaxed leaf band unreachable at `N=2`.
- **Why no change (audit parent minimum stays 2).** At `freeSlots = 1` (411
  decision entries: 368 no-dispatch, 43 dispatch) **190** no-dispatch entries
  (51.6 %) are `audit-tier-budget-skipped`, all `skippedTier: "audit"` — the
  only tier blocked by the free-slot budget; single-pane tiers already resolve
  to 1 of 2 and are not blocked (43 dispatches at `freeSlots = 1`). The 46
  `audit-budget-saturated` entries are the proxy-derived audit concurrency cap
  (`budget {live: 1, max: 1}`), not a free-slot block. Dropping the parent
  audit minimum to 1 would break the interactive-slot invariant
  (`DOWNTIME_SPARE_CAPACITY_SLOTS = 1`) when the Phase 2 child
  (`AUDIT_PHASE2_PARALLELISM = '1'`) needs its second slot, and gains no
  throughput: the audit budget caps live audits at 1 anyway,
  `local_max_concurrent_prefills: 1` serialises the prefills, of the 190
  audit-skipped ticks 43 already dispatched a single-pane tier in the same
  tick, and the proxy-side dispatch-class map documents the same invariant
  (`local_dispatch_kind_min_free_slots: {audit: 2, leaf-audit: 1, implement:
  1, plan: 1}`, proxy host `proxy/config.yaml:2434-2437`).
- **Leaf-audit band stays off by default.** The 190 skipped entries do not
  distinguish leaf from parent candidates (the relaxed leaf band is
  unreachable at `N=2` while `downtimeLeafAuditImmediate` is `false` and
  `requiredFreeSlots = 1`), so there is no measured leaf-only claim to justify
  flipping `DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE` to `true`. The operator
  opt-in `downtimeLeafAuditImmediate: true` in
  `~/.config/herdr/worklog-plugin.json` remains the lever for trusted-leaf
  1-slot throughput, with `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1` unchanged.
- **Rollback.** Not applicable (no value changes). Any future change to these
  keys/constants reverts by restoring the values above (or the operator
  removing its `downtimeRequiredFreeSlots` / `downtimeLeafAuditImmediate`
  override).

### Follow-ups

- **WL-0MXNR2O6T003IVQ2 — closed as not-warranted** (per its own constraint:
  "if its recommendation is to keep the strict gate, close this item as
  not-warranted rather than implementing"). The recommendation above keeps the
  idle threshold at 60 s and keeps every tier minimum; the audit parent minimum
  stays 2 for the reasons in (b). Note the relaxation the item asks for
  (dispatch while one slot is busy, once a slot has been continuously free for
  the 60 s threshold) is **already** shipped for single-pane tiers via the
  per-slot continuous-free gate (`thresholdMetCount >= requiredFreeSlots`,
  `downtime-worker.orchestrator-tick.ts`; per-slot idle tracker
  WL-0MSG7P9N8009PCKG) — the 43 dispatches at `freeSlots = 1` above confirm it;
  what remains stricter is only the audit parent minimum, which the evidence
  says to keep.
- **WL-0MXOLCJ52001EPBU — router-mode llama-server log support in
  `prompt_cache_analysis.py`** (`llm-manager`, low priority): the collision-cost
  slice could not run the canonical tool over router-mode logs and used a
  bespoke parser; adding router-mode line support would make future windows
  measurable with the canonical tool. Filed with `wl create`, linked from the
  parent WL-0MXNILW22002O3BC by comment.

