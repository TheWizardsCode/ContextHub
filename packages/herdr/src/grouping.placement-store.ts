/**
 * packages/herdr/src/grouping.placement-store.ts — the per-process sticky
 * placement store for the Herdr selection list (WL-0MXHUOV2K0018RZI).
 *
 * Single responsibility: remember the placement
 * (`id → { group, groupLabel, keyFilesHash, sectionKey }`) the default
 * worklist rendered last, so the next refresh can hand it back to
 * `regroupWorkItemsWithPlacements` as `priorPlacements` and an unchanged item
 * keeps its section and position. Nothing here decides placement — the pure
 * algorithm lives in `./grouping.js`; this module only holds the previous
 * result.
 *
 * Held **per Herdr process in memory** and keyed by worklog root, mirroring the
 * worklist-bundle snapshot cache (`./fetcher.worklist-bundle.js`): a root's
 * placements are only ever handed back to a read of that same root, a plugin
 * restart starts empty, and dropping the store simply re-derives today's
 * set-dependent grouping (fail-open). No worklog schema, no persisted item
 * field, no extra `wl` subprocess per refresh.
 *
 * Leaf module: it imports `./fetcher.args.js` for the configured worklog dir
 * and `import type` from `./grouping.js` — never the `./fetcher.js` barrel and
 * never the `./grouping.js` runtime (the grouping algorithm must stay a pure,
 * side-effect-free module).
 */

import { getWorklogDir } from './fetcher.args.js';
import type { Placement } from './grouping.js';

/**
 * How many worklog roots' placements are retained. A pane normally watches one
 * root; the registered-root sweep reads a handful of foreign roots with an
 * explicit dir override, and keeping their entries means a sweep never evicts
 * the watched root's placement (which would re-derive and shuffle its list).
 */
const MAX_STORED_ROOTS = 8;

/** Placement map per worklog root (insertion order = least-recently-stored first). */
const store = new Map<string, Map<string, Placement>>();

/** Identity of the worklog root a read targeted. */
function dirKey(dirOverride?: string): string {
  return dirOverride ?? getWorklogDir() ?? '';
}

/**
 * The placement this process recorded for `dirOverride`'s root on the last
 * refresh, or `undefined` when there is none (cold start, plugin restart, or a
 * root never refreshed before).
 *
 * The entries are copied out, so a caller cannot tamper with the stored
 * placement by mutating what it received.
 *
 * `undefined` is the documented fail-open signal: the caller passes it straight
 * through as `priorPlacements`, which falls back to today's set-derived
 * grouping. A different root therefore never inherits another root's
 * placements.
 */
export function loadPriorPlacements(dirOverride?: string): ReadonlyMap<string, Placement> | undefined {
  const placements = store.get(dirKey(dirOverride));
  if (!placements) return undefined;
  return new Map([...placements].map(([id, placement]) => [id, { ...placement }]));
}

/**
 * Record the placements a refresh just rendered for `dirOverride`'s root,
 * replacing that root's previous entry. The root's entry moves to the most
 * recently used position; the least recently used root is evicted beyond
 * {@link MAX_STORED_ROOTS}.
 *
 * `placements` is copied (each entry included), so the caller's map and its
 * values may be reused or mutated freely.
 */
export function storePriorPlacements(
  placements: ReadonlyMap<string, Placement>,
  dirOverride?: string,
): void {
  const key = dirKey(dirOverride);
  store.delete(key);
  store.set(
    key,
    new Map([...placements].map(([id, placement]) => [id, { ...placement }])),
  );
  while (store.size > MAX_STORED_ROOTS) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/**
 * Drop every root's placements. Used by tests (process-global state must not
 * leak between specs) and available to the plugin as an explicit reset.
 */
export function clearPriorPlacements(): void {
  store.clear();
}

/** Number of worklog roots currently holding placements (observability/tests). */
export function storedPlacementRootCount(): number {
  return store.size;
}
