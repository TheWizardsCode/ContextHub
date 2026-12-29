/**
 * packages/shared/src/database/parent-cycles.ts — parent-cycle detection and
 * write-path refusal shared by the work-item write paths and the bulk
 * import/upsert persist.
 *
 * Kept out of `work-items.ts` so that module stays inside the hierarchy-slice
 * line target and exports only the façade members it owns
 * (WL-0MVOBP4J6003ZKML, WL-0MY7ZUGZ10050Q30).
 */

/**
 * Machine-readable marker on a parent-cycle rejection (WL-0MXROR52A008O04A);
 * the CLI surfaces it as `error: 'parent-cycle'` with a non-zero exit.
 */
export const PARENT_CYCLE_ERROR_CODE = 'parent-cycle';

function rejectParentCycle(message: string): Error {
  const error = new Error(message) as Error & { code?: string };
  error.name = 'ParentCycleError';
  error.code = PARENT_CYCLE_ERROR_CODE;
  return error;
}

/** Classification of a cycle-forming parent assignment. */
export type ParentCycleKind = 'self' | 'cycle' | 'ancestor-cycle';

/** Non-throwing description of a cycle-forming parent assignment. */
export interface ParentCycleInfo {
  kind: ParentCycleKind;
  message: string;
}

/**
 * Describe why assigning `parentId` to `itemId` would place the item in a
 * parent cycle, resolving each ancestor's `parentId` through `lookup`, or
 * `null` when the assignment is acyclic. Returns `kind: 'self'` for
 * `parentId === itemId`, `'cycle'` when the ancestor chain reaches the item
 * again (the item is on the cycle), and `'ancestor-cycle'` when the parent's
 * chain is already cyclic without including the item. The walk is cycle-safe;
 * a null parent (detach) passes.
 *
 * Shared by the single-item write path (which throws on any result), the
 * create/update guard and the bulk import/upsert repair paths
 * (WL-0MXQU2BOH0005I33, WL-0MY7ZUGZ10050Q30).
 */
export function findParentCycleInfo(
  lookup: (id: string) => string | null | undefined,
  itemId: string,
  parentId: string | null,
): ParentCycleInfo | null {
  if (!parentId) return null;
  if (parentId === itemId) {
    return {
      kind: 'self',
      message: `work item '${itemId}' cannot be its own parent`,
    };
  }
  const seen = new Set<string>();
  const path: string[] = [];
  let currentId: string | null = parentId;
  while (currentId) {
    path.push(currentId);
    if (currentId === itemId) {
      return {
        kind: 'cycle',
        message: `setting parentId of '${itemId}' to '${parentId}' would create a cycle (${path.join(' -> ')})`,
      };
    }
    if (seen.has(currentId)) {
      return {
        kind: 'ancestor-cycle',
        message: `parent '${parentId}' of '${itemId}' has a cyclic ancestor chain (${path.join(' -> ')})`,
      };
    }
    seen.add(currentId);
    currentId = lookup(currentId) ?? null;
  }
  return null;
}

/**
 * Reject a parent assignment that would put a work item in a parent cycle.
 * Validation lives at the write path so every caller is covered.
 */
export function assertParentAssignmentAcyclicWithLookup(
  lookup: (id: string) => string | null | undefined,
  itemId: string,
  parentId: string | null,
): void {
  const info = findParentCycleInfo(lookup, itemId, parentId);
  if (info) {
    throw rejectParentCycle(`Parent cycle rejected: ${info.message}`);
  }
}
