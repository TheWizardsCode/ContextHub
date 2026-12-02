# `acceptance_criteria` table

Work item: WL-0MWXJGVOQ0068QWK (parent WL-0MWXBHODR002ZLJG).

Acceptance criteria move out of a work item's prose description and into
first-class rows, so every consumer reads structured criteria instead of
re-parsing the `## Acceptance Criteria` section of `workitems.description`.

## Schema

Created by `packages/shared/src/persistent-store.ts`
(`ACCEPTANCE_CRITERIA_DDL`) on a fresh store and by the
`20261128-add-acceptance-criteria` migration on a store written by an older
release. Both paths use the same DDL, so they cannot drift.

| Column | Type | Notes |
|---|---|---|
| `id` | TEXT | Primary key; the AC id (`<prefix>-A<unique>`). |
| `work_item_id` | TEXT | Owning item; FK to `workitems(id)` `ON DELETE CASCADE`. |
| `position` | INTEGER | Stated order within the item (0-based), `NOT NULL`. |
| `text` | TEXT | The criterion text as it currently stands, `NOT NULL`. |
| `status` | TEXT | `NOT NULL`, defaults to `unmet`; `CHECK` restricts it to `met`, `unmet`, `partial`, `modified`. |
| `original_text` | TEXT | Original wording, preserved for `modified` rows. |
| `modification_justification` | TEXT | Why the criterion changed, for `modified` rows. |

`idx_acceptance_criteria_work_item_position` is a **unique** index on
`(work_item_id, position)`, so the stated order can be inserted or reordered
without renumbering and can never hold duplicates.

The status vocabulary is declared once, as
`ACCEPTANCE_CRITERION_STATUSES` in `packages/shared/src/types.ts`; the CHECK
constraint and the `AcceptanceCriterionStatus` union are both derived from it.

## Version bump

`SCHEMA_VERSION` (`packages/shared/src/persistent-store.ts`) and
`CURRENT_SCHEMA_VERSION` (`src/migrations/index.ts`) move together from 10 to
11. The migration is keyed on the table's existence
(`__table:acceptance_criteria`), so a store the current build has already
self-healed shows it as satisfied, and `wl doctor upgrade` simply advances the
recorded version.

## Deletion semantics

- A hard delete of the owning work item (`persistent-store.deleteWorkItem`,
  used by `wl doctor prune`/import) removes its criteria through
  `ON DELETE CASCADE`.
- The user-facing `wl delete` is a **soft delete** (the row becomes
  `status = 'deleted'`), so it keeps the item's criteria: `wl undelete`
  restores them rather than losing them.

## CRUD, JSONL and sync (WL-0MWXJGXSM009QA25)

`packages/shared/src/database/acceptance-criteria.ts` owns the row-level
operations; `WorklogDatabase` exposes them through merged façade members
(`addAcceptanceCriterion`, `getAcceptanceCriteria`,
`updateAcceptanceCriterion`, `deleteAcceptanceCriterion`,
`searchAcceptanceCriteria`, plus the bulk `upsertAcceptanceCriteria` /
`importAcceptanceCriteria`). `getAcceptanceCriteria(workItemId)` returns rows in
`position` order; insert/reorder/delete rewrites the owning item's whole set so
the unique `(work_item_id, position)` index is never transiently violated.

- **Ids**: `generateAcceptanceCriterionId` produces `<prefix>-A<unique>` from the
  shared `generateUniqueId`, so criteria never collide with items
  (`<prefix>-<unique>`) or comments (`<prefix>-C<unique>`).
- **JSONL**: `exportToJsonl` / `exportToJsonlAsync` emit
  `{type: 'acceptance_criterion'}` records after comments, sorted by owning item
  then `position`; `importFromJsonl(Content)` parses them into
  `acceptanceCriteria`. A file with no such records (legacy or AC-unaware
  parser) imports with an empty set.
- **Sync**: `mergeAcceptanceCriteria` in `src/sync/merge-collateral.ts` merges
  per owning item. Criteria carry no per-row timestamp, so recency comes from the
  owning item's `updatedAt`: the newer side's complete set wins (carrying a
deletion), ties keep local, and a snapshot with no criterion records at all is
treated as AC-unaware so it never wipes local rows.
- **Read cache**: a single-row AC write calls the injected
  `services.invalidateReadCache` (wired to `invalidateCacheForWrite()`), so a
  cached `wl show --json` cannot survive an AC edit. Bulk sync/migration
  persists leave invalidation to the enclosing command.

## Back-filling rows from existing descriptions (WL-0MWXJH4CC001V5G9)

`20261128-backfill-acceptance-criteria` fills the table from the
`## Acceptance Criteria` sections already present in `workitems.description`.
It reuses `extractAcceptanceCriteria` (the extractor the skills also use), so
the table and the prose cannot disagree while both representations exist.

- **No description changes.** Every description keeps its
  `## Acceptance Criteria` section in this landing; stripping is a separate
  migration (`WL-0MWXJHABR009PRVP`), so the description-based parse in the
  skills keeps working in the interim.
- **Shape.** One row per criterion in document order, `position` from `0`,
  status `unmet` (a ticked checkbox is not a status signal). Ids use the
  `<prefix>-A<unique>` namespace; the prefix is derived from the owning item id.
- **Scope and idempotence.** Only non-deleted items are scanned (soft-deleted
  items stay at zero rows). The migration is keyed on the
  `acceptanceCriteriaBackfilled` sentinel and never clobbers an item that
  already has criteria rows, so re-running inserts nothing.
- **Summary and dry run.** The run reports items scanned, criteria inserted,
  descriptions stripped (`0`) and the ids of sections that parsed to zero
  criteria through the runner logger; `wl doctor upgrade --dry-run` prints the
  same counts without writing.

## `wl show` rendering (WL-0MWXJH2DA007IGC2)

`wl show <id>` reads the item's rows from the table and renders a dedicated
`## Acceptance Criteria` section, so a consumer needs no second query. Rows are
shown in `position` order with their status (`met`, `unmet`, `partial`,
`modified`); a `modified` row also prints its preserved `original` wording and
the `justification` for the change. Status is advisory and never gates output.

`wl show <id> --json` exposes the same rows as a top-level
`acceptanceCriteria` array (empty when the item has none).

**Description fallback while the prose still exists.** Until the strip
migration (`WL-0MWXJHABR009PRVP`) removes the description's own
`## Acceptance Criteria` section, `wl show` renders the table rows when the
item has any and falls back to the description block when it has none. When
rows exist the description's AC section is dropped from the rendered
human output, so the criteria are never shown twice; every other description
section is preserved. The fallback disappears naturally once the strip
migration has run everywhere.

## Related follow-ups

- Back-filling rows from existing descriptions: WL-0MWXJH4CC001V5G9.
- Stripping the AC section from descriptions once the table is authoritative:
  WL-0MWXJHABR009PRVP.
- AC CRUD, JSONL and sync: WL-0MWXJGXSM009QA25.
- `wl ac` CLI and `wl show` rendering: WL-0MWXJGZZB005JANC,
  WL-0MWXJH2DA007IGC2.
