/**
 * packages/herdr/src/worklist.starton.ts — the `startOn` visibility rule
 * shared by the default and future list views (WL-0MX1T2Q3B008070E).
 *
 * Leaf module: it imports only the shared predicate and the `WorkItem` type,
 * so the list state can apply the rule without owning a second definition of
 * "not yet started". The per-row marker, the dispatch gate and both views all
 * delegate to the same `isNotStarted` predicate.
 */

import { isNotStarted } from '@worklog/shared/predicates';
import type { WorkItem } from './fetcher.js';

/** Which temporal bucket a view shows. */
export type StartOnView = 'default' | 'future';

/**
 * Filter items to the active `startOn` view: `default` hides not-yet-started
 * items; `future` keeps ONLY them. `now` is injectable so the boundary is
 * deterministic under a frozen clock.
 */
export function filterItemsByStartOnView(
  items: readonly WorkItem[],
  view: StartOnView,
  now: number = Date.now(),
): WorkItem[] {
  const wantFuture = view === 'future';
  return items.filter((item) => isNotStarted(item, now) === wantFuture);
}
