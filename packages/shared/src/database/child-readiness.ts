/**
 * packages/shared/src/database/child-readiness.ts — derived child readiness
 * for the `wl next` selection pipeline (WL-0MXHSMW1T0094AQ7).
 *
 * Parent: WL-0MXHSMQH40011TG4 ("wl next: an epic with no startable child must
 * not be offered"). Cross-repo reference: Phonon `PH-0MXHS851J001QF4G`.
 *
 * ## Responsibility
 *
 * Derive a parent's readiness from its children and apply that derivation as a
 * candidate hold: `getChildReadiness` reports the non-closed children, which of
 * them are startable and which are still held (with the dependency-edge
 * targets holding each one); `collectChildHolds` builds the held-parent map for
 * a candidate pool; `filterBlockedCandidates` is the stage-8 gate the pipeline
 * calls (own blockers plus the derived child hold); `withChildReadiness` and
 * `collectChildHoldViews` project that derivation onto the `child_readiness`
 * evidence a selection result and the batch `held_items` summary carry
 * (WL-0MXHSMWIH000MNG7).
 *
 * The hold is a **read-time derivation**: nothing is written, so unblocking
 * one child makes the next read offer the epic again.
 *
 * ## Boundary
 *
 * **Belongs here.** The child-readiness derivation, the candidate-hold gate
 * built on it and the evidence projection (`ChildReadinessView`) that reports
 * it. Reads the store through `WorklogDatabaseContext` and the shared
 * `EdgeCache`; writes nothing.
 *
 * **Does NOT belong here.** Dependency-edge CRUD, blocker predicates and
 * reconciliation (`dependencies.ts` — this module *consumes*
 * `hasActiveBlockers`, `getActiveDependencyBlockers` and
 * `getForeignDependencyViews`), tree-shape queries such as
 * `getNonClosedChildren` (`hierarchy.ts`), priority/risk ordinals
 * (`priority.ts`), and the rest of the `wl next` pipeline
 * (`next-pipeline.ts`, `critical-escalation.ts`). It lives in its own module
 * because the extraction guards cap `dependencies.ts` and `next-pipeline.ts`
 * at 700 lines each and this concern belongs to neither slice.
 */

import { ChildReadinessView, NextWorkItemResult, WorkItem, WorkItemStatus } from '../types.js';
import { EdgeCache, WorklogDatabaseContext, buildEdgeCache } from './context.js';
import {
  getActiveDependencyBlockers,
  getForeignDependencyViews,
  hasActiveBlockers,
} from './dependencies.js';
import { getNonClosedChildren } from './hierarchy.js';
// Shared soft-delete predicate, so the batch evidence reads the same
// "soft-deleted" definition as every other read (WL-0MW7S20IC001F3AP).
import { isSoftDeleted } from './work-items.js';

/** A direct child that {@link getChildReadiness} reports as holding its parent. */
export interface HeldChild {
  id: string;
  status: WorkItemStatus;
  /** Dependency-edge target ids (local or foreign) doing the holding. */
  blockers: string[];
}

/** Derived readiness of an item's children. */
export interface ChildReadiness {
  /** Direct children that are neither completed nor deleted. */
  childIds: string[];
  /**
   * Children the candidate pipeline could start now: non-closed, free of
   * active dependency blockers, and not inside an in-progress subtree.
   */
  startableChildIds: string[];
  /** Each child still held, named with its blocking edge targets. */
  holdingChildren: HeldChild[];
}

/**
 * True when any ancestor of `item` has status `in-progress`.
 *
 * Mirrors the façade's `isInProgressSubtree` predicate (which the selection
 * hooks expose) without importing the façade; the ancestor rows come from the
 * shared edge cache when supplied, so a batched read stays SQL-free.
 */
function isInsideInProgressSubtree(
  ctx: WorklogDatabaseContext,
  item: WorkItem,
  edgeCache?: EdgeCache,
): boolean {
  const visited = new Set<string>();
  let parentId = item.parentId;
  while (parentId) {
    // Cycle-safe: a corrupt parent chain must not hang the selection pipeline.
    if (visited.has(parentId)) return false;
    visited.add(parentId);
    const parent = edgeCache
      ? (edgeCache.itemsById.get(parentId) ?? null)
      : ctx.store.getWorkItem(parentId);
    if (!parent) return false;
    if (parent.status === 'in-progress') return true;
    parentId = parent.parentId;
  }
  return false;
}

/**
 * The dependency-edge target ids still holding `child`, local and foreign.
 *
 * A resolved foreign target can surface both as a blocker item and as a
 * blocking view, so the ids are de-duplicated.
 */
function blockerTargetIds(
  ctx: WorklogDatabaseContext,
  childId: string,
  edgeCache?: EdgeCache,
): string[] {
  const ids = new Set<string>();
  for (const blocker of getActiveDependencyBlockers(ctx, childId, edgeCache)) {
    ids.add(blocker.id);
  }
  for (const view of getForeignDependencyViews(ctx, childId, edgeCache)) {
    if (view.blocking) ids.add(view.id);
  }
  return [...ids];
}

/**
 * Derive a parent's readiness from its children.
 *
 * An epic's readiness is a **read-time** derivation: it holds no dependency of
 * its own, so `wl next` used to offer an epic whose every child is blocked and
 * hand out work a session cannot advance.
 *
 * Reads children through `edgeCache.childrenByParent` (via
 * `getNonClosedChildren`) and their blockers through `edgeCache.outbound` —
 * one batched cache per candidate instead of a per-child store read (no N+1).
 */
export function getChildReadiness(
  ctx: WorklogDatabaseContext,
  parentId: string,
  edgeCache?: EdgeCache,
): ChildReadiness {
  const childIds: string[] = [];
  const startableChildIds: string[] = [];
  const holdingChildren: HeldChild[] = [];

  for (const child of getNonClosedChildren(ctx, parentId, edgeCache)) {
    childIds.push(child.id);
    if (hasActiveBlockers(ctx, child.id, edgeCache)) {
      holdingChildren.push({
        id: child.id,
        status: child.status,
        blockers: blockerTargetIds(ctx, child.id, edgeCache),
      });
      continue;
    }
    if (isInsideInProgressSubtree(ctx, child, edgeCache)) continue;
    startableChildIds.push(child.id);
  }

  return { childIds, startableChildIds, holdingChildren };
}

/**
 * The child-derived holds for a candidate pool: parent id → readiness evidence,
 * for items that have non-closed children and no startable child.
 *
 * The evidence is returned as a sibling collector rather than threaded through
 * `filterCandidates`' result, so the module that owns the derivation also owns
 * the shape a caller (e.g. the `child_readiness` evidence surface) consumes.
 *
 * An item already `in-progress` is never held here: it is work in hand, stage 4
 * removes it from `wl next` unless the caller explicitly opts in with
 * `--include-in-progress`, and a derived hold must not narrow that opt-in.
 */
export function collectChildHolds(
  ctx: WorklogDatabaseContext,
  items: WorkItem[],
  edgeCache?: EdgeCache,
): Map<string, ChildReadiness> {
  const holds = new Map<string, ChildReadiness>();
  for (const item of items) {
    if (item.status === 'in-progress') continue;
    const readiness = getChildReadiness(ctx, item.id, edgeCache);
    if (readiness.childIds.length === 0) continue;
    if (readiness.startableChildIds.length > 0) continue;
    holds.set(item.id, readiness);
  }
  return holds;
}

/**
 * Stage-8 candidate gate: drop items held by their own active blockers and
 * items whose children are all held — unless the caller opted into blocked
 * work (`includeBlocked`).
 *
 * `hasActiveBlockers` is foreign-aware: an edge whose target lives in another
 * project's store is resolved there (and fails safe when the store is
 * unavailable), so a foreign blocker excludes the dependent exactly like a
 * same-project blocker.
 */
export function filterBlockedCandidates(
  ctx: WorklogDatabaseContext,
  pool: WorkItem[],
  edgeCache?: EdgeCache,
): WorkItem[] {
  const childHolds = collectChildHolds(ctx, pool, edgeCache);
  return pool.filter(
    item =>
      !hasActiveBlockers(ctx, item.id, edgeCache) && !childHolds.has(item.id),
  );
}

/**
 * Project a derived readiness onto the wire shape `next` emits.
 *
 * The view carries ids and edge targets only (no titles, no prose), so a
 * consumer — the CLI, the worklist feed or the herdr dispatcher — renders the
 * hold itself.
 */
export function toChildReadinessView(
  parentId: string,
  readiness: ChildReadiness,
): ChildReadinessView {
  return { id: parentId, holding_children: readiness.holdingChildren };
}

/**
 * Attach the derived child-readiness evidence to a selection result.
 *
 * Mirrors `withForeignDependencies` in `next-pipeline.ts`: the key is omitted
 * entirely when the item has no child-derived hold (a leaf, an epic with a
 * startable child, or a closed one), so output for every other item is
 * byte-identical to the shape before the child-readiness gate.
 */
export function withChildReadiness(
  ctx: WorklogDatabaseContext,
  result: NextWorkItemResult,
  edgeCache?: EdgeCache,
): NextWorkItemResult {
  const workItem = result.workItem;
  if (!workItem) return result;
  const hold = collectChildHolds(ctx, [workItem], edgeCache).get(workItem.id);
  if (!hold) return result;
  return { ...result, child_readiness: toChildReadinessView(workItem.id, hold) };
}

/**
 * Every open item currently held by child readiness, as wire views — the
 * batch `held_items` evidence `wl next -n N --json` carries beside its feed.
 *
 * Closed and soft-deleted rows are never reported: a completed epic cannot be
 * held from work, and reporting it would turn the evidence into noise.
 *
 * A caller-supplied `edgeCache` is reused; otherwise one batched cache is
 * built here so the store-wide scan never degrades into per-item reads.
 */
export function collectChildHoldViews(
  ctx: WorklogDatabaseContext,
  items: WorkItem[],
  edgeCache?: EdgeCache,
): ChildReadinessView[] {
  const cache = edgeCache ?? buildEdgeCache(ctx, items);
  const open = items.filter(
    item =>
      !isSoftDeleted(item) &&
      item.status !== 'completed' &&
      item.stage !== 'done',
  );
  return [...collectChildHolds(ctx, open, cache)].map(([id, readiness]) =>
    toChildReadinessView(id, readiness),
  );
}
