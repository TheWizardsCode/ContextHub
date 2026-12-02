/**
 * src/sync/merge-collateral.ts — collapse of non-item records during a sync.
 *
 * Concern: merging a project's non-item records alongside work items —
 * comments (immutable after creation; deduplicated by id), audit results
 * (last-write-wins by `auditedAt`, local wins exact ties, so a sync never
 * downgrades a newer audit — WL-0MSKZ36MT0089UOS / SA-0MUJNFF3K009BF03) and
 * dependency edges (deduplicated by from::to pair).
 *
 * Moved verbatim from `src/sync.ts` (WL-0MVP9QLWU003NV41, child 3 of 6 of the
 * WL-0MVGKGMU400631VZ `src/sync.ts` decomposition). Move-only: no logic
 * edited, no signature changed, no symbol renamed.
 */

import type { Comment, DependencyEdge, AuditResult, AcceptanceCriterion, WorkItem } from '../types.js';

/**
 * Merge two sets of comments
 * Comments are immutable after creation (except explicit updates), so we use createdAt + id for deduplication
 */
export function mergeComments(
  localComments: Comment[],
  remoteComments: Comment[]
): { merged: Comment[], conflicts: string[] } {
  const mergedMap = new Map<string, Comment>();
  
  // Add all local comments to the map
  localComments.forEach(comment => {
    mergedMap.set(comment.id, comment);
  });
  
  // Add remote comments (deduplicate by id)
  remoteComments.forEach(remoteComment => {
    if (!mergedMap.has(remoteComment.id)) {
      mergedMap.set(remoteComment.id, remoteComment);
    }
  });
  
  return {
    merged: Array.from(mergedMap.values()),
    conflicts: [] // Comments don't have conflicts in this simple model
  };
}

/**
 * Merge audit results by unique work item id.
 *
 * Last-write-wins by `auditedAt`: the newest audit wins, whichever side it
 * came from, and exact ties break in favour of the local copy. This makes the
 * merge monotonic in audit time, so a sync can never downgrade a newer audit
 * to an older one — a stale local copy (restored snapshot, old process) cannot
 * shadow a newer remote audit, and a stale remote export cannot clobber a
 * newer local audit (SA-0MUJNFF3K009BF03).
 *
 * Audits whose `auditedAt` is missing or unparseable fall back to the previous
 * local-precedence behaviour, since freshness cannot be compared.
 */
export function mergeAuditResults(
  localAudits: AuditResult[],
  remoteAudits: AuditResult[]
): { merged: AuditResult[] } {
  const mergedMap = new Map<string, AuditResult>();

  const timestampOf = (audit: AuditResult): number | null => {
    if (!audit || typeof audit.auditedAt !== 'string') return null;
    const ms = Date.parse(audit.auditedAt);
    return Number.isFinite(ms) ? ms : null;
  };

  const isStrictlyNewer = (candidate: AuditResult, current: AuditResult): boolean => {
    const candidateMs = timestampOf(candidate);
    const currentMs = timestampOf(current);
    if (candidateMs === null || currentMs === null) return false;
    return candidateMs > currentMs;
  };

  // Start with the local audits — local wins exact ties.
  localAudits.forEach(audit => {
    mergedMap.set(audit.workItemId, audit);
  });

  // Fold in remote audits: keep the newest audit per work item.
  remoteAudits.forEach(remoteAudit => {
    const existing = mergedMap.get(remoteAudit.workItemId);
    if (!existing || isStrictlyNewer(remoteAudit, existing)) {
      mergedMap.set(remoteAudit.workItemId, remoteAudit);
    }
  });

  return {
    merged: Array.from(mergedMap.values()),
  };
}

/**
 * Merge dependency edges by unique from/to pairs.
 */
export function mergeDependencyEdges(
  localEdges: DependencyEdge[],
  remoteEdges: DependencyEdge[]
): { merged: DependencyEdge[] } {
  const merged = new Map<string, DependencyEdge>();
  for (const edge of localEdges) {
    merged.set(`${edge.fromId}::${edge.toId}`, edge);
  }
  for (const edge of remoteEdges) {
    const key = `${edge.fromId}::${edge.toId}`;
    if (!merged.has(key)) {
      merged.set(key, edge);
    }
  }
  return { merged: Array.from(merged.values()) };
}

/**
 * Merge acceptance criteria per owning work item (WL-0MWXJGXSM009QA25).
 *
 * Criteria carry no per-row timestamp, so recency is decided per owning item
 * from that item's `updatedAt` on each side:
 *
 * - a side whose item is strictly newer wins the item's complete criterion set
 *   (so a deletion is carried: the winning set is authoritative);
 * - ties and items without item metadata keep the local set — a stub from an
 *   older peer can never resurrect a criterion the newer local store deleted;
 * - a remote snapshot that carries NO criterion records at all is treated as
 *   AC-unaware, so an older peer/file never wipes local rows.
 */
export function mergeAcceptanceCriteria(
  localCriteria: AcceptanceCriterion[],
  remoteCriteria: AcceptanceCriterion[],
  localItems: WorkItem[] = [],
  remoteItems: WorkItem[] = []
): { merged: AcceptanceCriterion[]; conflicts: string[] } {
  // An empty remote set means "this peer predates AC sync" — never let it
  // erase local criteria.
  if (remoteCriteria.length === 0) {
    return { merged: sortCriteria(localCriteria), conflicts: [] };
  }

  const localByItem = groupCriteriaByItem(localCriteria);
  const remoteByItem = groupCriteriaByItem(remoteCriteria);
  const localItemAt = itemUpdatedAtMap(localItems);
  const remoteItemAt = itemUpdatedAtMap(remoteItems);

  const owningItemIds = new Set<string>([
    ...localByItem.keys(),
    ...remoteByItem.keys(),
  ]);

  const merged: AcceptanceCriterion[] = [];
  for (const workItemId of owningItemIds) {
    const remoteSet = remoteByItem.get(workItemId) ?? [];
    const localSet = localByItem.get(workItemId) ?? [];
    const localAt = localItemAt.get(workItemId);
    const remoteAt = remoteItemAt.get(workItemId);
    const remoteHasItem = remoteAt !== undefined;
    const localHasItem = localAt !== undefined;

    let winner = localSet;
    if (remoteHasItem && localHasItem) {
      // Both peers know the item: the newer side's complete set wins, even an
      // empty set for this item (a peer that deleted all of this item's rows).
      // A globally empty remote set is handled by the AC-unaware guard above.
      if (remoteAt! > localAt!) {
        winner = remoteSet;
      }
    } else if (remoteHasItem && !localHasItem) {
      // Only the remote knows this item — its set is authoritative.
      winner = remoteSet;
    } else if (!remoteHasItem && localHasItem) {
      // The remote snapshot omitted the item entirely (unchanged, or a delta
      // that did not touch it): keep the local rows.
      winner = localSet;
    } else if (remoteSet.length > 0 && localSet.length === 0) {
      // Neither side carries item metadata to compare — take the remote's rows
      // rather than dropping them.
      winner = remoteSet;
    }
    // Otherwise (no metadata, local rows present): local wins, so a stub from
    // an older peer can never resurrect a local deletion.
    merged.push(...winner);
  }

  return { merged: sortCriteria(merged), conflicts: [] };
}

/** Group criteria by owning item. */
function groupCriteriaByItem(criteria: AcceptanceCriterion[]): Map<string, AcceptanceCriterion[]> {
  const byItem = new Map<string, AcceptanceCriterion[]>();
  for (const criterion of criteria) {
    const rows = byItem.get(criterion.workItemId) ?? [];
    rows.push(criterion);
    byItem.set(criterion.workItemId, rows);
  }
  return byItem;
}

/** Owning-item `updatedAt` values keyed by item id. */
function itemUpdatedAtMap(items: WorkItem[]): Map<string, string> {
  const map = new Map<string, string>();
  for (const item of items) {
    if (item.updatedAt) {
      map.set(item.id, item.updatedAt);
    }
  }
  return map;
}

/** Deterministic output order: owning item, position, id. */
function sortCriteria(criteria: AcceptanceCriterion[]): AcceptanceCriterion[] {
  return [...criteria].sort((a, b) => {
    const byItem = a.workItemId.localeCompare(b.workItemId);
    if (byItem !== 0) return byItem;
    if (a.position !== b.position) return a.position - b.position;
    return a.id.localeCompare(b.id);
  });
}
