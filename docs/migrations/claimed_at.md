# Migration guide: `claimedAt` (claim timestamp)

Migration id: **`20270101-add-claimed-at`** (WL-0MYBS242M0032F04, parent
WL-0MYBQOZ5C008XCM4). Schema version: **12** — the column is an in-version
additive addition (like `audit_results.fingerprint_schema`), so
`SCHEMA_VERSION` in `packages/shared/src/persistent-store.ts` and
`CURRENT_SCHEMA_VERSION` in `src/migrations/index.ts` are **not** bumped; the
migration joins the pending set advertised for schema version 12.

## What it does

`workitems` gains a **nullable** `claimedAt TEXT` column holding the instant
the item was last claimed. The value is store-derived — it is never edited
directly:

- setting `assignee` to a non-empty value **sets** `claimedAt`;
- changing `assignee` to a **different** non-empty value **re-stamps** it;
- clearing `assignee` **clears** it to `NULL`;
- re-writing the same `assignee` value leaves it untouched, and so does every
  write that does not change the assignee (status/stage edits, comments,
  re-sort, sync merges).

The migration:

1. adds `workitems.claimedAt` when it is missing (idempotent);
2. runs the one-time back-fill below;
3. records the metadata sentinels `claimedAt_added` and
   `claimedAt_backfilled`.

Re-running the migration is a no-op — the back-fill only touches rows whose
`claimedAt` is still `NULL`, so a live claim instant is never overwritten.

## The one-time back-fill

Already-assigned rows predate the field, so the migration back-fills them once
with the same value the store would have derived at claim time:

```sql
claimedAt = max(activityAt, updatedAt)
```

concretely:

```sql
UPDATE workitems
   SET claimedAt = MAX(COALESCE(activityAt, ''), COALESCE(updatedAt, ''))
 WHERE trim(assignee) != ''
   AND (claimedAt IS NULL OR trim(claimedAt) = '');
```

- **Assigned rows** (`assignee != ''`) receive `max(activityAt, updatedAt)` —
  the later of the two activity stamps, falling back to `updatedAt` when
  `activityAt` is absent.
- **Unassigned rows** keep `claimedAt = NULL` — they carry no claim.
- Rows that already hold a `claimedAt` (written by a newer build, or by a
  previous back-fill run) are never touched.

The back-fill is keyed on its own `claimedAt_backfilled` sentinel, not on the
column's presence: the persistent store repairs a missing `claimedAt` column
additively on open (recording `claimedAt_added`) but never back-fills, so
keying the pending check on the column would silently retire the back-fill.
`wl doctor upgrade` keeps the migration visible until the back-fill runs.

## Additive repair on store open

Opening an older store also repairs the missing column additively through the
`REQUIRED_COLUMNS` entry in `packages/shared/src/persistent-store.ts`,
recording the same `claimedAt_added` sentinel. The back-fill stays pending
until `wl doctor upgrade` runs.

## Apply the migration

```bash
wl doctor upgrade --dry-run     # lists 20270101-add-claimed-at as pending
wl doctor upgrade --confirm     # takes a backup, then applies it
```

`wl doctor upgrade` writes a pre-migration snapshot to
`.worklog/backups/worklog.db.<timestamp>` before applying anything.

## Exposure

`claimedAt` is exposed by every JSON surface: `wl show --json` and
`wl list --json` return it on the work item (`null` when unclaimed), and it
survives JSONL export/import and sync merges like any other field. See
[`DATA_FORMAT.md`](../../DATA_FORMAT.md) for the stored-field contract.

## Roll back

The column is additive and nullable, so no data is lost by rolling back. The
older build ignores the extra column; values written to `claimedAt` before the
rollback remain in SQLite and are visible again after re-upgrading.