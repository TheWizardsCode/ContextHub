/**
 * Acceptance-criteria gap report for `wl doctor acceptance-criteria`
 * (WL-0MX9I8TPS00127GV AC4).
 *
 * Lists every item already **at or past** the `in_review` stage that has **no**
 * acceptance-criteria rows — the population the in-review guard cannot help
 * because it only inspects *transitions*. Such an item cannot be audited
 * ("No acceptance criteria defined") and is exactly the stale release
 * candidate the guard exists to prevent.
 *
 * Each row also reports how many criteria the description's
 * `## Acceptance Criteria` section would yield, so an operator can triage in
 * one pass: `proseCriteriaCount > 0` means the next `in_review` transition (or
 * a manual `wl ac add`) back-fills meaningfully, while `0` means the item needs
 * criteria authored from scratch.
 *
 * Read-only: this module never mutates the database.
 */

import type { WorkItem } from '../types.js';
import { extractAcceptanceCriteria } from '@worklog/shared/acceptance-criteria';

/** One item at/past `in_review` with no acceptance-criteria rows. */
export interface AcceptanceCriteriaGapReportItem {
  id: string;
  title: string;
  status: string;
  stage: string;
  /** `root` when `parentId` is null, otherwise `child`. */
  relationship: 'root' | 'child';
  parentId: string | null;
  updatedAt: string;
  /** Age in milliseconds (from `activityAt`, falling back to `updatedAt`). */
  ageMs: number;
  /** Age in whole days (floored), for quick operator triage. */
  ageDays: number;
  /** Criteria the description's `## Acceptance Criteria` section would yield. */
  proseCriteriaCount: number;
  /** True when the description can back-fill at least one criterion. */
  backfillable: boolean;
}

/** The full read-only acceptance-criteria gap report. */
export interface AcceptanceCriteriaGapReport {
  success: true;
  generatedAt: string;
  /** Total items scanned. */
  totalScanned: number;
  /** Items at or past `in_review` with no acceptance-criteria rows. */
  missingCount: number;
  /** The subset whose description yields at least one criterion. */
  backfillableCount: number;
  /** Every gap item, ordered by stage then id for a stable report. */
  items: AcceptanceCriteriaGapReportItem[];
  /** The ids in `items`, for machine consumers. */
  ids: string[];
}

/**
 * An item is in scope when it is already at or past the `in_review` stage:
 * `in_review` itself, `done`, or a `completed` status on a legacy item.
 * Soft-deleted items are out of scope (they are not release candidates).
 */
export function isAcceptanceCriteriaGapScope(item: WorkItem): boolean {
  if (item.status === 'deleted' || (item.deletedBy ?? '') !== '') return false;
  return item.stage === 'in_review' || item.stage === 'done' || item.status === 'completed';
}

/**
 * Order the review stages so `in_review` (the live review queue) sorts before
 * `done`/legacy completed rows, then by id for determinism.
 */
const STAGE_ORDER: Record<string, number> = { in_review: 0, done: 1 };
const stageRank = (stage: string): number => STAGE_ORDER[stage] ?? 2;

/**
 * Build the read-only acceptance-criteria gap report.
 *
 * @param items - All work items in the database (used for relationships too).
 * @param criteriaCountFor - Row count for one item id.
 * @param opts.now - Injectable clock (ISO string or ms) for deterministic age.
 */
export function buildAcceptanceCriteriaGapReport(
  items: WorkItem[],
  criteriaCountFor: (workItemId: string) => number,
  opts: { now?: string | number | Date } = {},
): AcceptanceCriteriaGapReport {
  const generatedAt = new Date(opts.now ?? Date.now()).toISOString();
  const nowMs = new Date(generatedAt).getTime();

  const reportItems: AcceptanceCriteriaGapReportItem[] = [];

  for (const item of items) {
    if (!isAcceptanceCriteriaGapScope(item)) continue;
    if (Number(criteriaCountFor(item.id)) > 0) continue;

    const activityAt = item.activityAt || item.updatedAt;
    const activityMs = new Date(activityAt).getTime();
    const ageMs = Number.isFinite(activityMs) ? Math.max(0, nowMs - activityMs) : 0;
    const proseCriteriaCount = extractAcceptanceCriteria(item.description ?? '').length;

    reportItems.push({
      id: item.id,
      title: item.title,
      status: item.status,
      stage: item.stage,
      relationship: item.parentId ? 'child' : 'root',
      parentId: item.parentId ?? null,
      updatedAt: item.updatedAt,
      ageMs,
      ageDays: Math.floor(ageMs / 86_400_000),
      proseCriteriaCount,
      backfillable: proseCriteriaCount > 0,
    });
  }

  reportItems.sort((a, b) => {
    const stageDiff = stageRank(a.stage) - stageRank(b.stage);
    if (stageDiff !== 0) return stageDiff;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  return {
    success: true,
    generatedAt,
    // Deliberately the full item count, matching `wl doctor audit-gaps` which
    // also reports `totalScanned` across every item.
    totalScanned: items.length,
    missingCount: reportItems.length,
    backfillableCount: reportItems.filter((i) => i.backfillable).length,
    items: reportItems,
    ids: reportItems.map((i) => i.id),
  };
}
