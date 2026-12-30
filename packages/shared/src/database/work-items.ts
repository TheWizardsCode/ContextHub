/**
 * packages/shared/src/database/work-items.ts — work-item CRUD and the
 * tracked-field diff helpers for the `database.ts` decomposition.
 *
 * Parent: WL-0MVGKGHNR0019OLT (decompose the `database.ts` god class).
 * Slice: WL-0MVOBP4J6003ZKML (extract work-item and hierarchy modules).
 *
 * ## Responsibility
 *
 * The single home of the work-item record lifecycle and of duplicate
 * detection: `create`, `createWithNextSortIndex`, `getRecentDuplicate`
 * (title-normalised dedup guard), `get`, `updateIfMatches` (the CAS claim),
 * `update` (with the no-op / metadata-only `updatedAt` rules),
 * `delete`/`deleteSingle` (recursive soft delete with attribution), `list`
 * (query filtering), and the tracked-field diff helpers they share
 * (`compareTrackedFields`, `hasWorkItemChanged`).
 *
 * ## Boundary
 *
 * **Belongs here.** Every read/write of a single work-item row, plus the
 * semantic "did this change?" predicates that decide whether `updatedAt` and
 * the sync delta are bumped. Reads and writes the store through
 * `WorklogDatabaseContext`; write-side collaborators that are not (yet) part
 * of this slice — semantic indexing, dependency reconciliation, and the tree
 * walk `delete()` performs — are reached through `ItemHooks` (wired by the
 * façade), never by importing the façade or a sibling module.
 *
 * **Does NOT belong here.** Tree traversal, child counts, priority cascade and
 * parent demotion (`hierarchy.ts`, which imports `get`/`update` from here);
 * dependency-edge CRUD and blocker reconciliation (`dependencies`, still on the
 * façade); comments, audits, search, sync, import/export. No knowledge of the
 * `WorklogDatabase` façade; the graph stays acyclic.
 *
 * `WorklogDatabase` keeps a thin delegating member per function so the façade
 * surface is unchanged (parent AC — public API untouched). `delete` exports as
 * `deleteWorkItem` because `delete` is a reserved word; the façade member keeps
 * the original public name and signature.
 */

import {
  CreateWorkItemInput,
  UpdateWorkItemInput,
  WorkItem,
  WorkItemQuery,
} from '../types.js';
import { normalizeStatusValue } from '../status-stage-rules.js';
import { normalizeStartOn } from '../start-on.js';
import {
  ItemHooks,
  UpdateIfMatchesResult,
  WorklogDatabaseContext,
  generateId,
  normalizeTitleForMatch,
} from './context.js';
import { assertParentAssignmentAcyclicWithLookup } from './parent-cycles.js';

export { PARENT_CYCLE_ERROR_CODE } from './parent-cycles.js';

/** Absent, `null` and `""` all mean "no finding key" and collapse to `null` (WL-0MYA7R8UE000XEXW). */
function normalizeFindingKey(value: string | null | undefined): string | null {
  return value === undefined || value === null || value === '' ? null : value;
}

function assertParentAssignmentAcyclic(
  ctx: WorklogDatabaseContext,
  itemId: string,
  parentId: string | null,
): void {
  assertParentAssignmentAcyclicWithLookup(
    id => ctx.store.getWorkItem(id)?.parentId ?? null,
    itemId,
    parentId,
  );
}

/**
 * Create a new work item.
 *
 * Status is normalised to its canonical hyphenated form on write (so
 * `in_progress` and `in-progress` never coexist in the store), the FTS entry is
 * upserted, comment caches that the semantic-index trigger may have populated
 * with stale data are cleared, and auto-sync (when enabled) is triggered.
 */
export function create(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  input: CreateWorkItemInput,
): WorkItem {
  const id = generateId(ctx);
  const parentId = input.parentId || null;
  assertParentAssignmentAcyclic(ctx, id, parentId);
  const now = new Date().toISOString();

  const item: WorkItem = {
    id,
    title: input.title,
    description: input.description || '',
    status: (normalizeStatusValue(input.status) ?? input.status ?? 'open') as WorkItem['status'],
    priority: input.priority || 'medium',
    sortIndex: input.sortIndex ?? 0,
    parentId,
    createdAt: now,
    updatedAt: now,
    // `startOn` is always populated on write with the effective instant
    // (`startOn ?? createdAt`, WL-0MWMGEPY2004EDZ8), so the returned item
    // matches what the store will persist.
    startOn: normalizeStartOn(input.startOn, now) ?? undefined,
    tags: input.tags || [],
    assignee: input.assignee || '',
    stage: input.stage || '',

    issueType: input.issueType || '',
    createdBy: input.createdBy || '',
    deletedBy: input.deletedBy || '',
    deleteReason: input.deleteReason || '',
    risk: input.risk || '',
    effort: input.effort || '',
    githubIssueNumber: undefined,
    githubIssueId: undefined,
    githubIssueUpdatedAt: undefined,
    // default for the new flag
    needsProducerReview: input.needsProducerReview ?? false,
    // Finding identity (WL-0MYA7R8UE000XEXW): nullable and additive — only
    // present on the record when supplied with a non-empty value, so a legacy
    // create keeps the exact pre-findingKey shape.
    ...(input.findingKey ? { findingKey: input.findingKey } : {}),
  };

  ctx.store.saveWorkItem(item);
  ctx.store.upsertFtsEntry(item);
  hooks.triggerSemanticIndex(item);
  // Clear comment caches that triggerSemanticIndex may have populated
  // with stale (empty) data, so subsequent reads see fresh results.
  ctx.store.clearCommentCaches();
  ctx.writeHooks.triggerAutoSync();
  return item;
}

/**
 * Create a work item after the last sibling in hierarchy order, using the
 * same `gap` spacing as an explicit `reSort`.
 */
export function createWithNextSortIndex(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  input: CreateWorkItemInput,
  gap: number = 100,
): WorkItem {
  const siblings = ctx.store
    .getAllWorkItems()
    .filter(item => item.parentId === (input.parentId ?? null));
  const ordered = hooks.orderBySortIndex(siblings);
  const maxSortIndex = ordered.reduce((max, item) => Math.max(max, item.sortIndex ?? 0), 0);
  const sortIndex = maxSortIndex + gap;
  return create(ctx, hooks, { ...input, sortIndex });
}

/**
 * Find the most recent non-terminal work item whose title matches `title`
 * under case/whitespace normalization and was created within `windowMs`.
 *
 * Backs the `wl create` dedup guard (WL-0MSTNG2QF0049B97): retrying an
 * identical create command (common when agents lose the tool result to
 * output trimming) must return the existing item instead of creating a
 * byte-identical twin. Only non-terminal items (open/in-progress/blocked)
 * within the recent window are considered — completed items and stale
 * same-title items are deliberately unrelated.
 *
 * @param title - The candidate title (compared case- and whitespace-
 *   insensitively against stored titles).
 * @param windowMs - Look-back window in milliseconds; only items created
 *   strictly after `now - windowMs` match.
 * @param prefix - Prefix scope; defaults to this database's prefix. Only
 *   items whose id starts with `<prefix>-` are considered.
 * @returns The newest matching item, or null when no match exists.
 */
export function getRecentDuplicate(
  ctx: WorklogDatabaseContext,
  title: string,
  windowMs: number,
  prefix?: string,
): WorkItem | null {
  const effectivePrefix = (prefix ?? ctx.prefix).toUpperCase();
  return ctx.store.getRecentDuplicateByNormalizedTitle(
    normalizeTitleForMatch(title),
    windowMs,
    effectivePrefix,
  );
}

/**
 * Get a work item by ID
 */
export function get(ctx: WorklogDatabaseContext, id: string): WorkItem | null {
  return ctx.store.getWorkItem(id);
}

/**
 * Options that shape the side effects of `update` / `updateIfMatches` after
 * the row has been written.
 */
export interface UpdateOptions {
  /**
   * Reconcile the item's OWN `blocked`/`open` status from its dependency
   * edges after the write (default `true` — the historical behaviour).
   *
   * Set to `false` when the caller supplied an explicit `--status`/`--stage`:
   * an explicit write must win over the derived reconciliation
   * (WL-0MVTVYXZD002NDMP). Reconciliation of **dependent** items is
   * unaffected — it is always applied.
   */
  reconcileSelf?: boolean;
}

/**
 * Conditional update (compare-and-swap, RCA WL-0MSRBFFLN005W3VT design
 * point 1): apply `input` ONLY if the item's current status/stage/assignee
 * match the expected guard. Runs the check and the write inside a single
 * `BEGIN IMMEDIATE` transaction (see `PersistentStore.transactionImmediate`),
 * so two concurrent `wl update --if-status/--if-stage/--if-assignee`
 * processes serialize on the SQLite write lock: exactly one observes the
 * expected state and wins; the loser observes the winner's committed
 * transition and fails `stale` without writing.
 *
 * `expected.assignee` distinguishes an explicit empty-string guard (match
 * an unassigned item — the status-neutral audit-tier claim) from an omitted
 * guard (`undefined`): the empty string is a meaningful expected value, not
 * a "no guard" sentinel.
 *
 * @returns `{ok:true, item}` on success; `{ok:false, reason:'not-found'}`
 * when the id is absent; `{ok:false, reason:'stale'}` when the guard
 * mismatch means another process already changed the item.
 */
export function updateIfMatches(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  id: string,
  input: UpdateWorkItemInput,
  expected: { status?: string; stage?: string; assignee?: string } = {},
  options: UpdateOptions = {},
): UpdateIfMatchesResult {
  return ctx.store.transactionImmediate<UpdateIfMatchesResult>(() => {
    const current = ctx.store.getWorkItem(id);
    if (!current) {
      return { ok: false, reason: 'not-found' };
    }
    if (expected.status !== undefined) {
      const want = normalizeStatusValue(expected.status) ?? expected.status;
      const have = normalizeStatusValue(current.status) ?? current.status;
      if (want !== have) {
        return { ok: false, reason: 'stale' };
      }
    }
    if (expected.stage !== undefined && current.stage !== expected.stage) {
      return { ok: false, reason: 'stale' };
    }
    if (expected.assignee !== undefined && (current.assignee ?? '') !== expected.assignee) {
      return { ok: false, reason: 'stale' };
    }
    const updated = update(ctx, hooks, id, input, options);
    return updated ? { ok: true, item: updated } : { ok: false, reason: 'not-found' };
  });
}

/**
 * Update a work item
 */
export function update(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  id: string,
  input: UpdateWorkItemInput,
  options: UpdateOptions = {},
): WorkItem | null {
  const item = ctx.store.getWorkItem(id);
  if (!item) {
    return null;
  }

  // A parent assignment that changes the item's hierarchy must not create a
  // cycle (WL-0MXROR52A008O04A). Detaching (`null`) and legitimate re-parenting
  // pass the check; an unchanged parentId is not re-validated so unrelated
  // updates of an already-corrupt row stay possible for repair.
  const nextParentId =
    input.parentId !== undefined ? (input.parentId || null) : (item.parentId ?? null);
  if (nextParentId !== (item.parentId ?? null)) {
    assertParentAssignmentAcyclic(ctx, item.id, nextParentId);
  }

  const previousStatus = item.status;
  const previousStage = item.stage;

  // Build the new state to detect what actually changed
  const updated: WorkItem = {
    ...item,
    ...input,
    id: item.id, // Prevent ID changes
    // Normalize status to canonical hyphenated form (e.g. in_progress -> in-progress)
    status: (normalizeStatusValue(input.status ?? item.status) ?? item.status) as WorkItem['status'],
    createdAt: item.createdAt, // Prevent createdAt changes
    // An omitted `startOn` keeps the stored value; an explicit blank clears it
    // back to `createdAt` — the field is never left unset
    // (WL-0MWMGEPY2004EDZ8).
    startOn: Object.prototype.hasOwnProperty.call(input, 'startOn')
      ? normalizeStartOn(input.startOn, item.createdAt) ?? undefined
      : normalizeStartOn(item.startOn, item.createdAt) ?? undefined,
    // An omitted `findingKey` keeps the stored value; `""`/null clears it (WL-0MYA7R8UE000XEXW).
    findingKey: Object.prototype.hasOwnProperty.call(input, 'findingKey')
      ? normalizeFindingKey(input.findingKey)
      : item.findingKey,
    githubIssueNumber: item.githubIssueNumber,
    githubIssueId: item.githubIssueId,
    githubIssueUpdatedAt: item.githubIssueUpdatedAt,
  };

  // Detect whether any tracked field actually changed.  If the update is a
  // no-op (same values as the existing item), preserve the original
  // updatedAt to avoid silent re-timestamping during bulk operations.
  // Note: githubIssueNumber/Id/UpdatedAt are intentionally excluded from
  // this comparison because the update method above explicitly preserves
  // the existing values for these fields (prevents manual update from
  // overwriting GitHub metadata). Only hasWorkItemChanged() checks them.
  const contentFieldsToCompare: (keyof WorkItem)[] = [
    'title', 'description', 'status', 'priority', 'sortIndex', 'parentId',
    'tags', 'assignee', 'stage', 'issueType', 'risk', 'effort',
    'deletedBy', 'deleteReason',
    // A scheduling change is a content change: it must bump `updatedAt` so
    // the sync merge sees it as the newest write (WL-0MWMGEPY2004EDZ8).
    'startOn',
    // A finding-identity change is a real content edit (WL-0MYA7R8UE000XEXW).
    'findingKey',
  ];
  const fieldsToCompare: (keyof WorkItem)[] = [
    ...contentFieldsToCompare,
    'needsProducerReview'
  ];
  // Shared comparator: whitespace-only diffs in title/description are not
  // semantic changes (WL-0MSORD6HC005QVZX). Same normalization as
  // hasWorkItemChanged().
  const hasChanged = compareTrackedFields(item, updated, fieldsToCompare);

  if (!hasChanged) {
    // Nothing changed — preserve original updatedAt and return early
    // without writing to the store or triggering autoSync.
    updated.updatedAt = item.updatedAt;
    return updated;
  }

  // At least one tracked field changed.  Check whether a content field
  // actually changed — only then bump the timestamp.  This prevents
  // needsProducerReview-only flips from invalidating audits
  // (WL-0MSN6ZCTN0027U2R).  A metadata-only change still persists the
  // flag but preserves the timestamp so that existing audits remain fresh.
  const contentChanged = compareTrackedFields(item, updated, contentFieldsToCompare);
  if (contentChanged) {
    updated.updatedAt = new Date().toISOString();
  } else {
    // Metadata-only change (e.g. needsProducerReview): preserve the
    // original updatedAt so existing audits remain fresh.
    updated.updatedAt = item.updatedAt;
  }

  if (process.env.WL_DEBUG_SQL_BINDINGS) {
    try {
      const repr: any = {};
      for (const k of Object.keys(updated)) {
        try {
          const v = (updated as any)[k];
          repr[k] = { type: v === null ? 'null' : typeof v, constructor: v && v.constructor ? v.constructor.name : null };
        } catch (_e) {
          repr[k] = { type: 'unreadable' };
        }
      }
      console.error('WL_DEBUG_SQL_BINDINGS WorklogDatabase.update prepared updated types:', JSON.stringify(repr, null, 2));
      // Also log description to capture non-string values
      try { console.error('WL_DEBUG_SQL_BINDINGS WorklogDatabase.update description value:', (updated as any).description); } catch (_e) { /* ignore */ }
    } catch (_e) {
      console.error('WL_DEBUG_SQL_BINDINGS WorklogDatabase.update: failed to prepare updated log');
    }
  }

  ctx.store.saveWorkItem(updated);
  ctx.store.upsertFtsEntry(updated);
  hooks.triggerSemanticIndex(updated);
  ctx.writeHooks.triggerAutoSync();

  if (previousStatus !== updated.status || previousStage !== updated.stage) {
    // Reconcile the item itself (e.g., re-block when reopened while active
    // blockers still exist, or unblock when all blockers completed if the
    // item was previously manually blocked without blockers). An explicit
    // status/stage write opts out: the caller's request must win over the
    // derived blocked/open state (WL-0MVTVYXZD002NDMP).
    if (options.reconcileSelf !== false) {
      hooks.reconcileDependentStatus(id);
    }
    // Reconcile all items that depend on this item
    if (hooks.listDependencyEdgesTo(id).length > 0) {
      hooks.reconcileDependentsForTarget(id);
    }
    // Report the persisted post-reconcile record — never the pre-reconcile
    // snapshot, which could disagree with the store (WL-0MVTVYXZD002NDMP AC4).
    return ctx.store.getWorkItem(id) ?? updated;
  }
  return updated;
}

/**
 * Soft-delete predicate — the single definition of "soft-deleted" shared
 * across all read and write paths (WL-0MW7S20IC001F3AP, AC1).
 *
 * A work item is soft-deleted when:
 * - `status === 'deleted'` **OR**
 * - `deletedBy` is non-empty (truthy after trimming whitespace)
 *
 * This reconciles the two previously divergent predicates in `wl list`
 * (which only checked `status`) and `wl update` (which only checked
 * `deletedBy`), ensuring no row is both visible and immutable.
 *
 * Do NOT conflate with:
 * - `isAttributedDelete` in `src/sync/merge-predicates.ts` — delete
 *   *attribution* for merge protection, not visibility.
 * - `isDeleteIntent`/`Boolean(item.deletedBy) || Boolean(item.deleteReason)`
 *   in `src/claim-hold.ts` — claim-hold suppression.
 *
 * @param item - The work item to test.
 * @returns true if the item should be treated as soft-deleted.
 */
export function isSoftDeleted(item: Pick<WorkItem, 'status' | 'deletedBy'>): boolean {
  return item.status === 'deleted' || String(item.deletedBy ?? '').trim() !== '';
}

/**
 * Delete a work item
 *
 * If the item has children, recursively deletes all descendants first,
 * then deletes the item itself. This prevents orphaned children from
 * remaining with stale parentId references.
 *
 * @param id - The ID of the work item to delete
 * @param recursive - Whether to recursively delete descendants (default: true)
 * @param opts - Optional attribution: deletedBy (identity) / deleteReason (why).
 *   Deletes are ATTRIBUTED (WL-0MSKZ30SK007K9TO, F4): pass non-empty values so
 *   the soft-delete carries real intent — unattributed deletes never
 *   merge-propagate over a live remote item (delete-side protection in the
 *   merge layer).
 */
export function deleteWorkItem(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  id: string,
  recursive: boolean = true,
  opts?: { deletedBy?: string; deleteReason?: string },
): boolean {
  const item = ctx.store.getWorkItem(id);
  if (!item) {
    return false;
  }

  // Recursively delete all descendants first (children, grandchildren, etc.)
  if (recursive) {
    const descendants = hooks.getDescendants(id);
    // Effective reason for the parent itself: the caller's explicit reason
    // wins, otherwise a pre-set reason on the parent is preserved.
    const parentReason = opts?.deleteReason || item.deleteReason || '';
    // Delete from leaf to root so parent-child relationships are handled
    // in reverse depth order (descendants sorted deepest-first)
    const deepestFirst = [...descendants].sort((a, b) => {
      const depthA = hooks.getDepth(a.id);
      const depthB = hooks.getDepth(b.id);
      return depthB - depthA;
    });
    for (const descendant of deepestFirst) {
      // An already-retired descendant keeps its own tombstone: the cascade
      // records why THE SWEEP happened and must not overwrite attribution that
      // already carried real intent. `wl undelete` uses the
      // `cascade from <parent>` reason prefix to decide which descendants the
      // parent's delete swept, so re-attributing a deliberately-retired child
      // here would silently resurrect it on the parent's restore
      // (WL-0MWMRNL2W003W5R3).
      if (isSoftDeleted(descendant)) {
        continue;
      }
      // Attribute each descendant distinctly (AC4): the cascade source id is
      // always recorded, so a swept child is distinguishable from an item
      // deliberately retired in its own right. Prefer an explicit caller
      // reason, then the descendant's own pre-existing reason, then the
      // parent's effective reason.
      const inherited = opts?.deleteReason || descendant.deleteReason || parentReason || '';
      const cascadeReason = inherited
        ? `cascade from ${id}: ${inherited}`
        : `cascade from ${id}`;
      deleteSingle(ctx, hooks, descendant.id, {
        deletedBy: opts?.deletedBy,
        deleteReason: cascadeReason,
      });
    }
  }

  // Now delete the item itself
  return deleteSingle(ctx, hooks, id, opts);
}

/**
 * Internal: Mark a single work item as deleted (no recursive child handling).
 * Persists attribution (deletedBy/deleteReason) when provided — the merge
 * layer's delete-side protection relies on it to distinguish real intent
 * from bogus/stale deleted markers.
 */
export function deleteSingle(
  ctx: WorklogDatabaseContext,
  hooks: ItemHooks,
  id: string,
  opts?: { deletedBy?: string; deleteReason?: string },
): boolean {
  const item = ctx.store.getWorkItem(id);
  if (!item) {
    return false;
  }

  const updated: WorkItem = {
    ...item,
    status: 'deleted',
    // Preserve the existing stage so UI/clients can still show where the
    // item was in the workflow when it was deleted. Clearing the stage
    // caused unexpected regressions in clients/tests that expect the
    // original stage to be retained.
    stage: item.stage,
    deletedBy: opts?.deletedBy || item.deletedBy || '',
    deleteReason: opts?.deleteReason || item.deleteReason || '',
    updatedAt: new Date().toISOString(),
  };

  ctx.store.saveWorkItem(updated);
  ctx.store.deleteFtsEntry(id);
  hooks.removeFromSemanticIndex(id);
  ctx.writeHooks.triggerAutoSync();
  if (hooks.listDependencyEdgesTo(id).length > 0) {
    hooks.reconcileDependentsForTarget(id);
  }
  return true;
}

/**
 * List all work items
 */
export function list(ctx: WorklogDatabaseContext, query?: WorkItemQuery): WorkItem[] {
  let items = ctx.store.getAllWorkItems();

  if (query) {
    if (query.status && query.status.length > 0) {
      // Status values are normalized to hyphenated form on write/import,
      // so we normalize each query value for comparison.
      const normalizedStatuses = query.status.map(s => normalizeStatusValue(s) ?? s);
      items = items.filter(item => normalizedStatuses.includes(item.status));
    }
    if (query.priority) {
      items = items.filter(item => item.priority === query.priority);
    }
    if (query.parentId !== undefined) {
      items = items.filter(item => item.parentId === query.parentId);
    }
    if (query.rootOnly) {
      items = items.filter(item => item.parentId === null);
    }
    if (query.tags && query.tags.length > 0) {
      items = items.filter(item => 
        query.tags!.some(tag => item.tags.includes(tag))
      );
    }
    if (query.assignee) {
      items = items.filter(item => item.assignee === query.assignee);
    }
    if (query.stage) {
      items = items.filter(item => item.stage === query.stage);
    }
    if (query.issueType) {
      items = items.filter(item => item.issueType === query.issueType);
    }
    if (query.createdBy) {
      items = items.filter(item => item.createdBy === query.createdBy);
    }
    if (query.deletedBy) {
      items = items.filter(item => item.deletedBy === query.deletedBy);
    }
    if (query.deleteReason) {
      items = items.filter(item => item.deleteReason === query.deleteReason);
    }
    if (query.needsProducerReview !== undefined) {
      items = items.filter(item => Boolean(item.needsProducerReview) === Boolean(query.needsProducerReview));
    }
    if (query.findingKey !== undefined) {
      const wanted = normalizeFindingKey(query.findingKey); // null selects unkeyed items
      items = items.filter(item => normalizeFindingKey(item.findingKey) === wanted);
    }
  }

  return items;
}

/**
 * Compare two items over a tracked field set and return true when any field
 * semantically changed.
 *
 * Comparison rules (unchanged from the pre-extraction façade):
 *  - `title` / `description`: whitespace-only differences are not semantic
 *    changes (WL-0MSORD6HC005QVZX).
 *  - `needsProducerReview`: normalised through `Boolean()` so that an omitted
 *    flag (undefined on incoming items) is equivalent to an explicit `false`
 *    (the value stored items round-trip to) — no-op re-imports must not bump
 *    `updatedAt` (WL-0MVB9557U009LEIF).
 *  - `startOn`: compared through its *effective* instant (`startOn ??
 *    createdAt`), so a legacy record that omits the field matches a row whose
 *    value was back-filled to `createdAt` (WL-0MWMGEPY2004EDZ8).
 *  - `findingKey`: normalised through `normalizeFindingKey` (absent/null/blank
 *    all mean "no key"), so absent-versus-`null` is never a change while a
 *    key-only edit is a real edit (WL-0MYA7R8UE000XEXW).
 *  - arrays (tags) are compared by value; all other fields use strict
 *    equality.
 *
 * Shared by {@link hasWorkItemChanged} (the {@link WORK_ITEM_TRACKED_FIELDS}
 * tracked set, used by import()/upsertItems()) and the no-op guard in
 * {@link update} (the content field set, excluding the GitHub metadata
 * fields).
 */
export function compareTrackedFields(oldItem: WorkItem, newItem: WorkItem, fields: (keyof WorkItem)[]): boolean {
  return fields.some(f => {
    const oldVal = oldItem[f];
    const newVal = newItem[f];
    if (f === 'findingKey') {
      // Absent/null/blank all normalise to null: no legacy re-stamp churn, and
      // a key-only edit IS a real edit (WL-0MYA7R8UE000XEXW).
      return normalizeFindingKey(oldVal as string | null | undefined) !==
        normalizeFindingKey(newVal as string | null | undefined);
    }
    if (f === 'title' || f === 'description') {
      // Whitespace-only differences (trailing newline strip/normalization)
      // are not semantic changes — compare normalized text only.
      return String(oldVal ?? '').trim() !== String(newVal ?? '').trim();
    }
    if (f === 'needsProducerReview') {
      // Stored items round-trip this flag through Boolean() (SQLite INTEGER
      // column), while incoming import/upsert items may omit the key
      // (undefined). Normalise so an omitted flag is equivalent to an
      // explicit false — otherwise every no-op re-import looks like a
      // semantic change and updatedAt gets bumped (WL-0MVB9557U009LEIF).
      return Boolean(oldVal) !== Boolean(newVal);
    }
    if (f === 'startOn') {
      // Compare the *effective* instant (`startOn ?? createdAt`): a legacy
      // record that omits the field and a stored row whose `startOn` was
      // back-filled to `createdAt` mean the same thing, so importing a legacy
      // JSONL snapshot must never look like a change
      // (WL-0MWMGEPY2004EDZ8).
      return (
        normalizeStartOn(oldVal as string | undefined, oldItem.createdAt) !==
        normalizeStartOn(newVal as string | undefined, newItem.createdAt)
      );
    }
    if (Array.isArray(oldVal) && Array.isArray(newVal)) {
      return JSON.stringify(oldVal) !== JSON.stringify(newVal);
    }
    return oldVal !== newVal;
  });
}

export const WORK_ITEM_TRACKED_FIELDS: (keyof WorkItem)[] = [
  'title', 'description', 'status', 'priority', 'sortIndex', 'parentId',
  'tags', 'assignee', 'stage', 'issueType', 'risk', 'effort',
  'needsProducerReview', 'githubIssueNumber', 'githubIssueId',
  'githubIssueUpdatedAt',
  // Attribution is a semantic field (WL-0MWUSJTZN000MXTF): a cleared
  // tombstone (`deletedBy`/`deleteReason` → '') after `wl undelete` must be
  // persisted even when it is the only difference, and a stale non-empty
  // attribution must count as a change so the merge's authoritative clear is
  // never discarded by the no-op guard. Without this the hybrid
  // (live status + leftover attribution) stuck forever.
  'deletedBy', 'deleteReason',
  // Keeps a scheduling change part of the sync/import delta
  // (WL-0MWMGEPY2004EDZ8): without it a `startOn`-only edit is invisible to
  // `import()`/`upsertItems()` and never propagates.
  'startOn',
  // Keeps a finding-identity edit part of the sync/import delta (WL-0MYA7R8UE000XEXW).
  'findingKey',
];

/**
 * Compare an existing work item against a candidate and return true if any tracked field has semantically changed.
 *
 * Uses the same field set and comparison logic as the no-op guard in {@link update}
 * (via {@link compareTrackedFields}). `needsProducerReview` is compared via
 * `Boolean()` normalisation, so incoming items that omit the flag are not
 * treated as changed against stored `false` values (WL-0MVB9557U009LEIF).
 */
export function hasWorkItemChanged(oldItem: WorkItem, newItem: WorkItem): boolean {
  return compareTrackedFields(oldItem, newItem, WORK_ITEM_TRACKED_FIELDS);
}
