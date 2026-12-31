# Worklog (`wl`) maintenance runbook

**Work item:** SA-0MXQ495X0001N3Q9 (AC3)
**Scope:** keeping a project's `.worklog/` store, read cache, test cache and
logs bounded so `wl` stays fast and disk usage does not grow without limit.
**Investigation context:** [wl-cpu-spin-investigation.md](./wl-cpu-spin-investigation.md).

## When to run

- When `.worklog/worklog.db` or `.worklog/logs/` has grown beyond the budgets
  below, or `wl` reads feel slow.
- Quarterly as routine hygiene; after large bulk deletes/imports; before a
  release freeze if disk headroom is low.

| Artifact | Healthy budget | Maintenance action |
|---|---|---|
| `.worklog/worklog.db` | < ~150 MB for ≤ ~5k live items | `wl doctor prune` then `VACUUM` |
| `.worklog/logs/` | < ~100 MB | rotate/compress `sync.log*`; prune logs > 30 days |
| `.worklog/cache/` (test/gate cache) | < ~100 MB | prune entries older than 14 days |
| `~/.cache/wl/` (read cache + state counters) | ~1000 state files, entries self-expire | `wl doctor cache --prune` |
| `.worklog/backups/` | keep the newest backup(s) | rotate old backups manually when disk is tight |

## Safety preconditions (do these first)

1. **Quiesce writers** — avoid running while a `wl sync` / dispatch mutation is
   in flight; check with `pgrep -af 'node .*/wl '` and wait for it to finish.
2. **Take a consistent backup** (the SQLite backup API also captures an open
   WAL, unlike `cp` of the `.db` alone):

   ```bash
   python3 - "$WL_DIR/backups/worklog.db.$(date -u +%Y-%m-%dT%H%M%S)" <<'EOF'
   import sqlite3, sys
   src = sqlite3.connect('/path/to/project/.worklog/worklog.db')
   dst = sqlite3.connect(sys.argv[1])
   src.backup(dst); dst.close(); src.close()
   EOF
   ```

3. **Record baseline sizes** (`du -sh` / byte sizes) so the run has auditable
   before/after numbers.
4. **Bump the read-cache state counter** after any direct SQLite maintenance
   (anything that bypasses a `wl` write command) so cached read entries are
   invalidated: write `{"state": <old+1>}` to
   `~/.cache/wl/state/<sha256(abs-worklog-dir)>.json`. Normal `wl doctor prune`
   / `wl delete` / `VACUUM` followed by a `wl` write command also bumps it.

## 1. Prune soft-deleted items

`wl doctor prune` hard-deletes `status='deleted'` rows older than the age
threshold (default 30 days), removing their comments and dependency edges.
It refuses rows that still have live children unless `--cascade-children` is
explicitly passed, and skips GitHub-linked rows whose local state is newer
than the recorded GitHub state.

```bash
WL="wl --worklog-dir /path/to/project/.worklog"
$WL doctor prune --days 30 --dry-run --json   # review count, refusedIds, skippedIds
$WL doctor prune --days 30 --json             # apply
```

Retention policy: **30 days** (recent tombstones stay restorable with
`wl undelete`). Never pass `--cascade-children` without an explicit backup and
operator decision.

Clean up the rows `prune` leaves behind (the current prune does not clear the
FTS index or orphaned dependency edges; the 2026-12-31 SorraAgents run found
781 orphan FTS rows after pruning 798 items):

```sql
DELETE FROM worklog_fts WHERE itemId NOT IN (SELECT id FROM workitems);
DELETE FROM dependency_edges
 WHERE fromId NOT IN (SELECT id FROM workitems)
    OR toId   NOT IN (SELECT id FROM workitems);
```

## 2. Archive old completed items

Completed items older than 90 days add history weight without being active
work. Archive them to a compressed JSONL snapshot, verify the snapshot, then
purge them (and their comments, AC rows, audit results, dependency edges and
FTS rows) from the live DB.

Selection rules (conservative — preserves anything a live item still needs):

- `status = 'completed'` and `updatedAt` older than 90 days;
- exclude items referenced by a live (non-completed, non-deleted) item's
  dependency edge, or whose parent is live, or that have a live child.

Export (mirrors the `wl export` JSONL record shapes: `workitem`, `comment`,
`acceptance_criterion`, `audit_result`, plus `dependency_edge`), gzip, verify
record counts and every target id, record size + SHA-256. Then delete the
target rows in a single `BEGIN`/`COMMIT` transaction (use a temp id table to
avoid SQL variable limits), delete dependent rows, run the orphan FTS/edge
cleanup from step 1, and bump the cache state counter. Keep the archive under
`.worklog/archives/` (it is tiny relative to the DB: 923 items + 6,698
comments + 556 AC rows + 490 audits + 353 edges compressed to 2.9 MB on
2026-12-31).

## 3. VACUUM and checkpoint WAL

Run after the deletes in steps 1–2, with writers quiesced:

```bash
python3 - <<'EOF'
import sqlite3
db = sqlite3.connect('/path/to/project/.worklog/worklog.db', timeout=60, isolation_level=None)
print(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone())
db.execute('VACUUM')
db.execute('PRAGMA optimize')
print(db.execute('PRAGMA integrity_check').fetchone()[0])
print(db.execute('PRAGMA wal_checkpoint(TRUNCATE)').fetchone())
db.close()
EOF
```

`VACUUM` writes its rebuild through the WAL when the DB is in WAL mode: run
`PRAGMA wal_checkpoint(TRUNCATE)` **after** the VACUUM so `worklog.db-wal`
does not stay large (the 2026-12-31 run left a 125 MB WAL until the second
checkpoint truncated it to 0). Check `-wal`/`-shm` sizes after.

## 4. `wl doctor cache --prune` (read cache)

The CLI read cache lives under `~/.cache/wl` (override with `WL_CACHE_DIR`),
not in `.worklog/cache`. Its per-worklog state counters are bounded by
`wl doctor cache --prune` (default max 1,000 counter files, TTL 7 days):

```bash
wl doctor cache --json                       # report only (dry-run)
wl doctor cache --prune --json               # apply: remove stale counters + entries
wl doctor cache --prune --max-files 500 --ttl-days 14 --dry-run --json
```

Entry JSON files (`~/.cache/wl/<sha256>.json`) are TTL/fingerprint
invalidated automatically and evicted on write past `DEFAULT_MAX_ENTRIES`.

## 5. Prune the test/gate cache (`.worklog/cache/`)

`.worklog/cache/` is the per-repo test-run cache (`skill/test_cache.py`) and
is **not** managed by `wl doctor cache`. It is safe to delete stale entries —
they only cause a test re-run. Policy: remove entry directories and
`gate-command-lists/tree-*.json` files whose mtime is older than 14 days
(keep anything recent in case a session/gate is reading it).

## 6. Log rotation

`.worklog/logs/` holds per-run logs plus `sync.log*`, which dominate growth.
Policy:

- rotate the live `sync.log` at 50 MB or daily (copytruncate: gzip to
  `sync-<UTC-timestamp>.log.gz`, verify the uncompressed byte count matches,
  then truncate `sync.log` to 0 so an open append writer keeps working);
- gzip and remove old uncompressed `sync.log.1`, `sync.log.2`, … on the same
  rule;
- retain compressed `sync-*.log.gz` for 30 days, then delete;
- delete other per-run `*.log` files older than 30 days.

A logrotate drop-in equivalent:

```
/path/to/project/.worklog/logs/sync.log {
  size 50M
  rotate 30
  compress
  delaycompress
  copytruncate
  missingok
  notifempty
}
```

## 7. Verify and record

- `PRAGMA integrity_check` returns `ok`; `wl worklist -n 5 --json` (or
  `wl --worklog-dir <dir> status --json`) succeeds promptly.
- Record before/after sizes and counts in the work item comment.

---

## Applied to SorraAgents — 2026-12-31

Backup: `.worklog/backups/worklog.db.2026-12-31T222421` (236,212,224 bytes,
SQLite backup API). Archive:
`.worklog/archives/completed-archive-2026-12-31T222509Z.jsonl.gz` —
2,947,484 bytes, SHA-256
`33ffe6ac7dc065408e08c7f40b6189f62cb0ea3f7e6f31364da2c22fdd0b97a5`
(923 workitems, 6,698 comments, 556 acceptance criteria, 490 audit results,
353 dependency edges; 2 items excluded because a live item still depends on
them).

### Before / after sizes

| Artifact | Before | After | Change |
|---|---:|---:|---:|
| `worklog.db` | 236,212,224 B (225.3 MiB) | 124,358,656 B (118.6 MiB) | −111.9 MB (−47.3 %) |
| `.worklog/logs/` | 313,955,265 B (299.4 MiB) | 60,953,333 B (58.1 MiB) | −253.0 MB (−80.6 %) |
| `.worklog/cache/` (test/gate cache) | 244,491,120 B (233.2 MiB) | 195,019,640 B (186.0 MiB) | −49.5 MB (−20.2 %) |
| `~/.cache/wl/` (read cache) | 3,533,834 B | 3,660,358 B | +0.1 MB (no counters stale) |
| `.worklog/backups/` | 720,134,144 B | 956,346,368 B | +236 MB (new backup, retained) |

### Before / after row counts (`worklog.db`)

| Metric | Before | After |
|---|---:|---:|
| workitems | 5,812 | 4,091 |
| comments | 26,004 | 18,887 |
| soft-deleted (`status='deleted'`) | 2,944 | 2,146 |
| completed | 2,426 | 1,503 |
| dbstat bytes | 163,041,280 | 124,358,656 |
| `PRAGMA integrity_check` | `ok` | `ok` |
| WAL | 0 B | 0 B (truncated after VACUUM) |

### Applied operations

1. **Backup** via SQLite backup API (above).
2. **Prune soft-deleted:** `wl doctor prune --days 30 --json` → 798 pruned,
   3 refused (live children), 292 skipped (GitHub-linked with newer local
   changes). Cleaned 781 orphan `worklog_fts` rows and 4 orphan edges.
3. **Archive old completed:** 923 items (> 90 days, conservative exclusions)
   exported and verified, then purged with their 6,698 comments, 556 AC rows,
   490 audits, 353 edges and matching FTS rows; cache state counter bumped.
4. **VACUUM:** `PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA optimize;` →
   DB 236,212,224 → 124,297,216 bytes, then final checkpoint → 124,358,656
   bytes, WAL 0 B, `integrity_check` ok.
5. **`wl doctor cache --prune --json`:** 1,000 counters scanned, 0 stale, 0
   over bound, 0 removed (within bounds; applied as a no-op).
6. **Test/gate cache:** removed 861 entries older than 14 days (49,471,480 B
   freed); 2,980 recent entries kept (195,019,640 B).
7. **Log rotation:** archived + compressed `sync.log` (70,503,078 B →
   `sync-20261231T211333Z.log.gz` 8,319,644 B), `sync.log.1` (111,278,671 B →
   `sync-20261230T231302Z.log.gz` 13,365,247 B), `sync.log.2` (105,055,060 B →
   `sync-20261227T113402Z.log.gz` 12,664,696 B); `sync.log` truncated to 0 for
   live writers; 73 per-run logs older than 30 days removed (514,710 B). Logs
   dir 313,955,265 → 60,953,333 B, 37 files remaining.
8. **Verify:** `wl worklist -n 5 --json` succeeds in 0.8 s; the work item store
   remains consistent.
