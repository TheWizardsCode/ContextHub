/**
 * Hybrid-row detection and heal for `wl doctor repair`.
 *
 * A **hybrid row** is a work item whose `status` is *live* — anything other
 * than `deleted` (`open`, `in-progress`, `blocked`, `completed`) — but which
 * still carries a non-empty delete attribution (`deletedBy` **or**
 * `deleteReason`). The shared `isSoftDeleted(item)` predicate
 * (`packages/shared/src/database/work-items.ts`) treats any non-empty
 * `deletedBy` as deleted regardless of `status`, so a hybrid row is invisible
 * to `wl list` / `wl next` / `wl worklist` reads **and** un-updatable (`wl
 * update` refuses it as "soft-deleted … cannot be updated") even though its
 * `status` says it is live.
 *
 * The soft-delete model defines the fix direction (WL-0MX48CQ8F001PM09,
 * following the `WL-0MWUSJTZN000MXTF` invariant "once the reconciled winner is
 * live, `deletedBy`/`deleteReason` must be empty"): a live `status` is
 * authoritative, so the heal **clears** the stale attribution rather than
 * flipping the row to `deleted`. The clear is a normal `db.update` write, so
 * `deletedBy`/`deleteReason` (both in `contentFieldsToCompare`) re-stamp
 * `updatedAt` and the clear survives full **and** delta sync.
 *
 * `status === 'deleted'` rows — genuinely deleted, attributed or not — are
 * never touched: they are not hybrid, and this module never hard-deletes
 * anything.
 *
 * Detection (`isHybridRow`, `findHybridRows`, `buildHybridRowsReport`) is pure
 * and read-only. The heal (`applyHybridRowHeal`) is the only mutating path and
 * re-reads each row before writing so a row healed between report and apply is
 * a no-op.
 */

import type { WorkItem } from '../types.js';

/** A hybrid row as reported to the operator (the fields the heal needs). */
export interface HybridRow {
  id: string;
  title: string;
  /** The live status the row carries (never `deleted`). */
  status: string;
  /** The stale attribution being reported (empty when only the reason is set). */
  deletedBy: string;
  /** The stale reason being reported (empty when only the attribution is set). */
  deleteReason: string;
  updatedAt: string;
}

/** The database surface the heal needs — a structural subset of the store façade. */
export interface HybridHealStore {
  get(id: string): WorkItem | null;
  update(
    id: string,
    input: { deletedBy?: string; deleteReason?: string },
  ): WorkItem | null;
  getAll(): WorkItem[];
  createComment?(input: {
    workItemId: string;
    author: string;
    comment: string;
  }): unknown;
}

/** The read-only report produced by the default (report / `--dry-run`) mode. */
export interface HybridRowsReport {
  success: boolean;
  dryRun: boolean;
  totalItems: number;
  hybridCount: number;
  byStatus: Record<string, number>;
  hybridIds: string[];
  rows: HybridRow[];
}

/** Result of the `--apply` heal. */
export interface HybridHealResult {
  success: boolean;
  apply: boolean;
  totalBefore: number;
  totalAfter: number;
  /** Hybrid rows found before the heal. */
  hybridBefore: number;
  /** Hybrid rows still present after the heal (should be 0 on success). */
  hybridAfter: number;
  healedCount: number;
  healedIds: string[];
  /** Rows that could not be healed (unknown id or a write failure). */
  failedIds: string[];
  errors: Array<{ id: string; error: string }>;
}

/** Non-empty after trimming whitespace — an attribution value that counts. */
function isAttributed(value: string | undefined | null): boolean {
  return String(value ?? '').trim() !== '';
}

/** The projection of a work item the operator needs to review a hybrid row. */
export function toHybridRow(item: WorkItem): HybridRow {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    deletedBy: item.deletedBy ?? '',
    deleteReason: item.deleteReason ?? '',
    updatedAt: item.updatedAt,
  };
}

/**
 * True when the item is a hybrid row: a live `status` (anything other than
 * `deleted`) carrying a non-empty `deletedBy` **or** `deleteReason`.
 *
 * A `status === 'deleted'` row is never hybrid — that is a genuine tombstone,
 * whether it is attributed or not, and it is out of scope for the heal.
 */
export function isHybridRow(item: Pick<WorkItem, 'status' | 'deletedBy' | 'deleteReason'>): boolean {
  if (item.status === 'deleted') {
    return false;
  }
  return isAttributed(item.deletedBy) || isAttributed(item.deleteReason);
}

/** Every hybrid row in a set of work items, in input order. */
export function findHybridRows(items: readonly WorkItem[]): HybridRow[] {
  return items.filter(isHybridRow).map(toHybridRow);
}

/**
 * Build the read-only hybrid-row report.
 *
 * @param items - All work items in the database (as returned by `db.getAll()`).
 * @param dryRun - Echoed for callers that render human output; the report is
 *                 read-only either way and performs **no** writes.
 */
export function buildHybridRowsReport(
  items: readonly WorkItem[],
  dryRun = true,
): HybridRowsReport {
  const rows = findHybridRows(items);
  const byStatus: Record<string, number> = {};
  for (const row of rows) {
    byStatus[row.status] = (byStatus[row.status] ?? 0) + 1;
  }
  return {
    success: true,
    dryRun,
    totalItems: items.length,
    hybridCount: rows.length,
    byStatus,
    hybridIds: rows.map((row) => row.id),
    rows,
  };
}

/**
 * Heal hybrid rows: clear `deletedBy` and `deleteReason`, re-stamping
 * `updatedAt`, and record an audit comment naming the previous attribution.
 *
 * The write goes through `db.update`, so the attribution clear is a tracked
 * content change: `updatedAt` is bumped (the clear wins the merge against a
 * peer's stale tombstone — the `WL-0MWUSJTZN000MXTF` convergence rule) and
 * `status` and every other field are left untouched.
 *
 * Idempotent: each id is re-read and re-checked with `isHybridRow` before the
 * write, so a row already healed (or one that has become a genuine tombstone
 * since the report was built) is a no-op. A `status === 'deleted'` row is never
 * touched.
 *
 * @param db - The database façade (uses `get`, `update`, `getAll`,
 *             `createComment`).
 * @param ids - The hybrid row ids to heal (normally `report.hybridIds`).
 * @param opts - `author` recorded on the audit comment (default
 *               `'wl doctor repair'`); `comment` overrides the message body.
 * @returns The before/after counts, healed/failed ids and any errors.
 */
export function applyHybridRowHeal(
  db: HybridHealStore,
  ids: readonly string[],
  opts: { author?: string; comment?: (previous: HybridRow) => string } = {},
): HybridHealResult {
  const author = (opts.author ?? '').trim() || 'wl doctor repair';
  const buildComment = opts.comment ?? defaultHealComment;
  const totalBefore = db.getAll().length;
  const hybridBefore = db.getAll().filter(isHybridRow).length;

  const healedIds: string[] = [];
  const failedIds: string[] = [];
  const errors: Array<{ id: string; error: string }> = [];

  for (const id of ids) {
    const item = db.get(id);
    if (!item) {
      failedIds.push(id);
      errors.push({ id, error: 'work item not found' });
      continue;
    }
    // Idempotence / tombstone guard: re-check the current row, not the report
    // snapshot. Already-healed, non-hybrid or deleted rows are a no-op.
    if (!isHybridRow(item)) {
      continue;
    }
    const previous = toHybridRow(item);
    try {
      const updated = db.update(id, { deletedBy: '', deleteReason: '' });
      if (!updated) {
        failedIds.push(id);
        errors.push({ id, error: 'update returned null' });
        continue;
      }
      healedIds.push(id);
      // Best-effort audit comment: a comment failure never undoes the heal.
      if (typeof db.createComment === 'function') {
        try {
          db.createComment({ workItemId: id, author, comment: buildComment(previous) });
        } catch {
          // ignored — the attribution clear already landed
        }
      }
    } catch (err) {
      failedIds.push(id);
      errors.push({ id, error: err instanceof Error ? err.message : String(err) });
    }
  }

  const allAfter = db.getAll();
  return {
    success: errors.length === 0,
    apply: true,
    totalBefore,
    totalAfter: allAfter.length,
    hybridBefore,
    hybridAfter: allAfter.filter(isHybridRow).length,
    healedCount: healedIds.length,
    healedIds,
    failedIds,
    errors,
  };
}

/** Default audit-comment body for a healed row. */
export function defaultHealComment(previous: HybridRow): string {
  return (
    'Healed a live+attribution hybrid row via `wl doctor repair --apply`. ' +
    `The item's status is live (${previous.status}), so the stale delete ` +
    `attribution was cleared: deletedBy: ${previous.deletedBy || '(none)'}; ` +
    `deleteReason: ${previous.deleteReason || '(none)'}. ` +
    'Status and all other fields are unchanged.'
  );
}
