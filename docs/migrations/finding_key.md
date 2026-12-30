# Migration guide: `findingKey` (finding identity)

Migration id: **`20261230-add-finding-key`** (WL-0MYA7R7E0002LAEW, parent
WL-0MY632TU8006N7W7). Schema version: **11 → 12** (`SCHEMA_VERSION` in
`packages/shared/src/persistent-store.ts` and `CURRENT_SCHEMA_VERSION` in
`src/migrations/index.ts` are bumped together).

## What it does

`workitems` gains a **nullable** `findingKey TEXT` column holding a
machine-readable finding identity (for example
`complexity:src/app/foo.ts`), plus an index on that column so lookups by
finding key do not scan the table.

The migration:

1. adds `workitems.findingKey` when it is missing (idempotent);
2. creates `idx_workitems_findingKey` on `workitems(findingKey)`;
3. records the metadata sentinel `findingKey_added`.

Existing rows keep every other column untouched and read `findingKey` as
`null`/absent — there is no back-fill and no bulk row rewrite. Re-running the
migration is a no-op.

## Not the audit fingerprint

`findingKey` is a **work-item finding identity** — the stable key for *which
finding an item represents* (written with `wl create --finding-key` / `wl update
--finding-key`, filtered with `wl list --finding-key`). It is **not** the audit
freshness digest `audit_results.fingerprint` (`WL-0MUBVH5S0008NQ9K`), which
hashes an item's current auditable content to decide whether a stored audit is
fresh. The two fields are independent: this migration does not touch
`audit_results`, and adding or changing a `findingKey` never affects audit
freshness. See [`docs/dev/audit-fingerprint.md`](../dev/audit-fingerprint.md)
for the freshness contract and [`CLI.md`](../../CLI.md#finding-identity-findingkey)
for the flag reference.

## Additive repair on store open

Opening an older store also repairs the missing column additively through the
`REQUIRED_COLUMNS` entry in `packages/shared/src/persistent-store.ts`,
recording the same `findingKey_added` sentinel. The index DDL is issued after
that repair so a store upgraded by `wl doctor upgrade` alone, or merely opened
by the CLI, ends complete.

## Apply the migration

```bash
wl doctor upgrade --dry-run     # lists 20261230-add-finding-key as pending
wl doctor upgrade --confirm     # takes a backup, then applies it
```

`wl doctor upgrade` writes a pre-migration snapshot to
`.worklog/backups/worklog.db.<timestamp>` before applying anything.

## Roll back

The column is additive and nullable, so no data is lost by rolling back. The
older build ignores the extra column; values written to `findingKey` before the
rollback remain in SQLite and are visible again after re-upgrading.
