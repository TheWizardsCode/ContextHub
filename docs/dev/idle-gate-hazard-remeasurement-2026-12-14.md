# Downtime idle-gate hazard re-measurement — dated report (2026-12-14)

Dated measurement artefact for the parent work item *Re-measure the downtime
idle-gate hazard under the current cache config and evaluate single-slot
dispatch* (WL-0MXNILW22002O3BC). Each child slice contributes its own section;
this file is the accumulative report, kept as a dated historical record.

| Section | Child slice |
|---|---|
| Window, method and cache configuration | WL-0MXNNWBTB008YXY0 (this section) |
| Effective idle gate and per-tier free-slot budget | WL-0MXNNWCMR0065QHG (this section) |
| Hazard table and volume | WL-0MXNNWE9C005QDZO (pending) |
| Collision cost under the current cache | WL-0MXNNWF2A003EFAB (pending) |
| Free-slot block analysis and single-slot assessment | WL-0MXNNWFVD007OJAM (pending) |
| Recommendation and follow-ups | WL-0MXNNWGP1005CFLF (pending) |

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
