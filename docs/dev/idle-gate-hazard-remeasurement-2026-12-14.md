# Downtime idle-gate hazard re-measurement — dated report (2026-12-14)

Dated measurement artefact for the parent work item *Re-measure the downtime
idle-gate hazard under the current cache config and evaluate single-slot
dispatch* (WL-0MXNILW22002O3BC). Each child slice contributes its own section;
this file is the accumulative report, kept as a dated historical record.

| Section | Child slice |
|---|---|
| Window, method and cache configuration | WL-0MXNNWBTB008YXY0 (this section) |
| Effective idle gate and per-tier free-slot budget | WL-0MXNNWCMR0065QHG (pending) |
| Hazard table and volume | WL-0MXNNWE9C005QDZO (pending) |
| Collision cost under the current cache | WL-0MXNNWF2A003EFAB (pending) |
| Free-slot block analysis and single-slot assessment | WL-0MXNNWFVD007OJAM (pending) |
| Recommendation and follow-ups | WL-0MXNNWGP1005CFLF (pending) |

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
