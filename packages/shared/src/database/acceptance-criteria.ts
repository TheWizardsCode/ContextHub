/**
 * packages/shared/src/database/acceptance-criteria.ts — acceptance-criterion
 * storage for the `database.ts` decomposition.
 *
 * Parent: WL-0MWXBHODR002ZLJG (first-class acceptance criteria).
 * Slice: WL-0MWXJGXSM009QA25 (AC persistence, JSONL and sync).
 *
 * ## Responsibility
 *
 * Everything that owns acceptance-criterion rows: the CRUD entry points
 * (`addAcceptanceCriterion`, `getAcceptanceCriterion`, `getAcceptanceCriteria`,
 * `getAllAcceptanceCriteria`, `updateAcceptanceCriterion`,
 * `deleteAcceptanceCriterion`), substring search
 * (`searchAcceptanceCriteria`), the two bulk sync entry points
 * (`upsertAcceptanceCriteria` — incremental delta pull;
 * `importAcceptanceCriteria` — destructive full snapshot), the change-detection
 * predicate they share (`hasAcceptanceCriterionChanged`) and acceptance-criterion
 * id generation (`generateAcceptanceCriterionId`, the `<prefix>-A<unique>`
 * namespace shared with the context helpers).
 *
 * A criterion's stated order is rewritten for the whole owning item whenever a
 * row is inserted, reordered or deleted, so the unique `(work_item_id, position)`
 * index is never transiently violated and positions stay compact.
 *
 * ## Boundary
 *
 * **Belongs here.** Acceptance-criterion rows and their ordering; the
 * owning-item recency stamp a single-row AC write requires (see below).
 *
 * **Does NOT belong here.** Work-item CRUD (`work-items.ts`), comments
 * (`comments.ts`), audit results, sort/selection, and Git/JSONL transport. This
 * module reads/writes the store through `WorklogDatabaseContext` and never
 * imports the `database.ts` façade, so the extracted graph stays acyclic.
 *
 * Recency model: criteria carry no per-row timestamp, so a single-row write
 * advances the owning work item's `updatedAt`. That makes the item dirty for the
 * delta export, which then carries the item's *complete* criterion set — so a
 * deletion travels with the item instead of being silently omitted. Bulk
 * sync/migration persists deliberately do NOT stamp recency: the incoming
 * snapshot already decided the owning item's timestamp, and re-stamping it
 * during a pull would create a sync feedback loop.
 *
 * `WorklogDatabase` keeps a thin delegating member per function so the façade
 * surface is unchanged (parent AC — public API untouched).
 */

import {
  AcceptanceCriterion,
  AcceptanceCriterionStatus,
  CreateAcceptanceCriterionInput,
  UpdateAcceptanceCriterionInput,
  ACCEPTANCE_CRITERION_STATUSES,
} from '../types.js';
import {
  WorklogDatabaseContext,
  WriteHooks,
  generateAcceptanceCriterionId,
} from './context.js';

/** Validate a status value against the shared vocabulary. */
function assertStatus(status: AcceptanceCriterionStatus): void {
  if (!ACCEPTANCE_CRITERION_STATUSES.includes(status)) {
    throw new Error(
      `Invalid acceptance criterion status '${status}' (expected one of ${ACCEPTANCE_CRITERION_STATUSES.join(', ')})`,
    );
  }
}

/**
 * Advance the owning item's `updatedAt` so the delta export treats the item as
 * dirty and carries its complete criterion set (see the module header).
 * `activityAt` moves with it to preserve the `activityAt >= updatedAt`
 * invariant.
 */
function touchOwningItem(ctx: WorklogDatabaseContext, workItemId: string): void {
  const item = ctx.store.getWorkItem(workItemId);
  if (!item) {
    return;
  }
  const now = new Date().toISOString();
  ctx.store.saveWorkItem({ ...item, updatedAt: now, activityAt: now });
}

/**
 * Rebuild an owning item's criteria so `position` is compact and ordered.
 * `saveWorkItem`'s unique `(work_item_id, position)` index means a reorder must
 * be rewritten as one set; the store replaces the item's rows atomically.
 */
function writeOrderedSet(
  ctx: WorklogDatabaseContext,
  workItemId: string,
  criteria: AcceptanceCriterion[],
): void {
  const ordered = criteria.map((criterion, index) => ({ ...criterion, position: index }));
  ctx.store.replaceAcceptanceCriteriaForWorkItem(workItemId, ordered);
}

/** Add a new acceptance criterion to a work item. */
export function addAcceptanceCriterion(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
  input: CreateAcceptanceCriterionInput,
): AcceptanceCriterion | null {
  if (!input.workItemId) {
    throw new Error('workItemId is required');
  }
  if (!input.text || input.text.trim() === '') {
    throw new Error('Acceptance criterion text is required');
  }
  if (!ctx.store.getWorkItem(input.workItemId)) {
    return null;
  }

  const status = input.status ?? 'unmet';
  assertStatus(status);

  const existing = ctx.store.getAcceptanceCriteriaForWorkItem(input.workItemId);
  const requestedPosition =
    typeof input.position === 'number' && Number.isFinite(input.position)
      ? Math.trunc(input.position)
      : existing.length;
  const position = Math.max(0, Math.min(requestedPosition, existing.length));

  const criterion: AcceptanceCriterion = {
    id: generateAcceptanceCriterionId(ctx),
    workItemId: input.workItemId,
    position,
    text: input.text,
    status,
    originalText: input.originalText ?? null,
    modificationJustification: input.modificationJustification ?? null,
  };

  const ordered = [
    ...existing.slice(0, position),
    criterion,
    ...existing.slice(position),
  ];
  writeOrderedSet(ctx, input.workItemId, ordered);

  touchOwningItem(ctx, input.workItemId);
  ctx.services.invalidateReadCache?.();
  hooks.triggerAutoSync();
  return criterion;
}

/** Get an acceptance criterion by ID. */
export function getAcceptanceCriterion(
  ctx: WorklogDatabaseContext,
  id: string,
): AcceptanceCriterion | null {
  return ctx.store.getAcceptanceCriterion(id);
}

/** Get every acceptance criterion owned by a work item, in `position` order. */
export function getAcceptanceCriteria(
  ctx: WorklogDatabaseContext,
  workItemId: string,
): AcceptanceCriterion[] {
  return ctx.store.getAcceptanceCriteriaForWorkItem(workItemId);
}

/** Get every acceptance criterion, ordered by owning item then position. */
export function getAllAcceptanceCriteria(ctx: WorklogDatabaseContext): AcceptanceCriterion[] {
  return ctx.store.getAllAcceptanceCriteria();
}

/** Substring-search acceptance-criterion text. */
export function searchAcceptanceCriteria(
  ctx: WorklogDatabaseContext,
  query: string,
): AcceptanceCriterion[] {
  return ctx.store.searchAcceptanceCriteria(query);
}

/** Update an existing acceptance criterion. */
export function updateAcceptanceCriterion(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
  id: string,
  input: UpdateAcceptanceCriterionInput,
): AcceptanceCriterion | null {
  const stored = ctx.store.getAcceptanceCriterion(id);
  if (!stored) {
    return null;
  }

  const status = input.status ?? stored.status;
  assertStatus(status);

  const updated: AcceptanceCriterion = {
    id: stored.id,
    workItemId: stored.workItemId,
    position: stored.position,
    text: input.text !== undefined ? input.text : stored.text,
    status,
    originalText:
      input.originalText !== undefined ? input.originalText : stored.originalText,
    modificationJustification:
      input.modificationJustification !== undefined
        ? input.modificationJustification
        : stored.modificationJustification,
  };

  if (input.position !== undefined) {
    const siblings = ctx.store
      .getAcceptanceCriteriaForWorkItem(stored.workItemId)
      .filter(criterion => criterion.id !== id);
    const requestedPosition = Math.max(0, Math.trunc(input.position));
    const position = Math.min(requestedPosition, siblings.length);
    updated.position = position;
    const ordered = [
      ...siblings.slice(0, position),
      updated,
      ...siblings.slice(position),
    ];
    writeOrderedSet(ctx, stored.workItemId, ordered);
  } else {
    ctx.store.saveAcceptanceCriterion(updated);
  }

  touchOwningItem(ctx, stored.workItemId);
  ctx.services.invalidateReadCache?.();
  hooks.triggerAutoSync();
  return updated;
}

/** Delete an acceptance criterion, keeping the remaining positions compact. */
export function deleteAcceptanceCriterion(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
  id: string,
): boolean {
  const stored = ctx.store.getAcceptanceCriterion(id);
  if (!stored) {
    return false;
  }
  const remaining = ctx.store
    .getAcceptanceCriteriaForWorkItem(stored.workItemId)
    .filter(criterion => criterion.id !== id);
  writeOrderedSet(ctx, stored.workItemId, remaining);

  touchOwningItem(ctx, stored.workItemId);
  ctx.services.invalidateReadCache?.();
  hooks.triggerAutoSync();
  return true;
}

/**
 * Upsert acceptance criteria non-destructively (incremental-sync delta pull).
 *
 * Unlike {@link importAcceptanceCriteria} this does NOT clear items absent from
 * the incoming set: only owning items represented in the delta are rewritten,
 * and each is rewritten as a complete set so a criterion the delta omitted is
 * treated as deleted. Local items absent from the delta keep their criteria.
 */
export function upsertAcceptanceCriteria(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
  criteria: AcceptanceCriterion[],
): void {
  const byItem = groupByWorkItem(criteria);
  ctx.store.transaction(() => {
    for (const [workItemId, rows] of byItem) {
      ctx.store.replaceAcceptanceCriteriaForWorkItem(workItemId, sortByPosition(rows));
    }
  });
  hooks.triggerAutoSync();
}

/**
 * Import acceptance criteria destructively (full-snapshot sync).
 *
 * Every owning item known to either side is rewritten from the incoming set, so
 * criteria absent from the incoming snapshot (a deletion) are removed. Items
 * absent from the incoming set lose their criteria.
 */
export function importAcceptanceCriteria(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
  criteria: AcceptanceCriterion[],
): void {
  const byItem = groupByWorkItem(criteria);
  const existingItemIds = new Set(
    ctx.store.getAllAcceptanceCriteria().map(criterion => criterion.workItemId),
  );
  const owningItemIds = new Set<string>([...existingItemIds, ...byItem.keys()]);

  ctx.store.transaction(() => {
    for (const workItemId of owningItemIds) {
      ctx.store.replaceAcceptanceCriteriaForWorkItem(
        workItemId,
        sortByPosition(byItem.get(workItemId) ?? []),
      );
    }
  });
  hooks.triggerAutoSync();
}

/**
 * Compare a stored criterion with an incoming candidate and return true when
 * persisting the candidate would change the stored row.
 */
export function hasAcceptanceCriterionChanged(
  stored: AcceptanceCriterion,
  incoming: AcceptanceCriterion,
): boolean {
  return (
    stored.workItemId !== incoming.workItemId ||
    stored.position !== incoming.position ||
    stored.text !== incoming.text ||
    stored.status !== incoming.status ||
    (stored.originalText ?? null) !== (incoming.originalText ?? null) ||
    (stored.modificationJustification ?? null) !==
      (incoming.modificationJustification ?? null)
  );
}

/** Group criteria by owning work item id. */
function groupByWorkItem(criteria: AcceptanceCriterion[]): Map<string, AcceptanceCriterion[]> {
  const byItem = new Map<string, AcceptanceCriterion[]>();
  for (const criterion of criteria) {
    const rows = byItem.get(criterion.workItemId) ?? [];
    rows.push(criterion);
    byItem.set(criterion.workItemId, rows);
  }
  return byItem;
}

/** Total order for criteria within one owning item: position, then id. */
function sortByPosition(criteria: AcceptanceCriterion[]): AcceptanceCriterion[] {
  return [...criteria].sort((a, b) => {
    if (a.position !== b.position) return a.position - b.position;
    return a.id.localeCompare(b.id);
  });
}

/**
 * The acceptance-criterion members `WorklogDatabase` exposes.
 *
 * Declared as an interface (not methods written into the façade body) because
 * the façade is at the split family's 1,000-line ceiling: `database.ts` merges
 * this interface into the class and installs the bound implementation in its
 * constructor, so the public surface is unchanged without regrowing the
 * monolith (decomposition guard, WL-0MVGKGHNR0019OLT).
 */
export interface AcceptanceCriteriaFacade {
  /** Create a new acceptance criterion (appended, or at an explicit position). */
  addAcceptanceCriterion(input: CreateAcceptanceCriterionInput): AcceptanceCriterion | null;
  /** Get an acceptance criterion by ID. */
  getAcceptanceCriterion(id: string): AcceptanceCriterion | null;
  /** Get a work item's criteria in `position` order. */
  getAcceptanceCriteria(workItemId: string): AcceptanceCriterion[];
  /** Get every acceptance criterion (owning item, then position). */
  getAllAcceptanceCriteria(): AcceptanceCriterion[];
  /** Update an existing acceptance criterion. */
  updateAcceptanceCriterion(
    id: string,
    input: UpdateAcceptanceCriterionInput,
  ): AcceptanceCriterion | null;
  /** Delete an acceptance criterion, compacting the remaining positions. */
  deleteAcceptanceCriterion(id: string): boolean;
  /** Substring-search acceptance-criterion text. */
  searchAcceptanceCriteria(query: string): AcceptanceCriterion[];
  /** Upsert criteria non-destructively (delta sync). */
  upsertAcceptanceCriteria(criteria: AcceptanceCriterion[]): void;
  /** Import criteria destructively (full-snapshot sync). */
  importAcceptanceCriteria(criteria: AcceptanceCriterion[]): void;
}

/**
 * Bind the module functions to one database context, for `database.ts` to
 * install on `WorklogDatabase` (see {@link AcceptanceCriteriaFacade}).
 */
export function createAcceptanceCriteriaFacade(
  ctx: WorklogDatabaseContext,
  hooks: WriteHooks,
): AcceptanceCriteriaFacade {
  return {
    addAcceptanceCriterion: (input) => addAcceptanceCriterion(ctx, hooks, input),
    getAcceptanceCriterion: (id) => getAcceptanceCriterion(ctx, id),
    getAcceptanceCriteria: (workItemId) => getAcceptanceCriteria(ctx, workItemId),
    getAllAcceptanceCriteria: () => getAllAcceptanceCriteria(ctx),
    updateAcceptanceCriterion: (id, input) => updateAcceptanceCriterion(ctx, hooks, id, input),
    deleteAcceptanceCriterion: (id) => deleteAcceptanceCriterion(ctx, hooks, id),
    searchAcceptanceCriteria: (query) => searchAcceptanceCriteria(ctx, query),
    upsertAcceptanceCriteria: (criteria) => upsertAcceptanceCriteria(ctx, hooks, criteria),
    importAcceptanceCriteria: (criteria) => importAcceptanceCriteria(ctx, hooks, criteria),
  };
}
