/**
 * packages/herdr/src/grouping.placement-store.test.ts — the per-process sticky
 * placement store (WL-0MXHUOV2K0018RZI).
 *
 * The store is process-global, so these specs also pin the isolation contract
 * the rest of the suite relies on: entries are keyed by worklog root, a
 * different root never sees another root's placements, entries are copied in
 * and out, and a plugin restart (module state) starts empty.
 *
 * Run: npx vitest run packages/herdr/src/grouping.placement-store.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  clearPriorPlacements,
  loadPriorPlacements,
  storePriorPlacements,
  storedPlacementRootCount,
} from './grouping.placement-store.js';
import { resetWorklogDir, setWorklogDir } from './fetcher.js';
import type { Placement } from './grouping.js';

function placement(group: number, label: string): Placement {
  return { group, groupLabel: label, keyFilesHash: '1:0000abcd', sectionKey: 'high:group' };
}

describe('grouping.placement-store', () => {
  beforeEach(() => {
    clearPriorPlacements();
    resetWorklogDir();
  });

  afterEach(() => {
    clearPriorPlacements();
    resetWorklogDir();
  });

  it('starts empty (a plugin restart re-derives the grouping)', () => {
    expect(loadPriorPlacements()).toBeUndefined();
    expect(storedPlacementRootCount()).toBe(0);
  });

  it('hands back exactly what the last refresh stored', () => {
    const placements = new Map([['WL-A', placement(1, 'High Group 1')]]);
    storePriorPlacements(placements);

    expect(loadPriorPlacements()?.get('WL-A')).toEqual(placement(1, 'High Group 1'));
    expect([...(loadPriorPlacements() ?? [])]).toEqual([...placements]);
  });

  it('copies placements in and out, so a caller cannot mutate the store by reference', () => {
    const placements = new Map([['WL-A', placement(1, 'High Group 1')]]);
    storePriorPlacements(placements);
    placements.set('WL-B', placement(2, 'High Group 2'));
    placements.get('WL-A')!.group = 7;

    expect(loadPriorPlacements()?.has('WL-B')).toBe(false);
    expect(loadPriorPlacements()?.get('WL-A')!.group).toBe(1);

    // …and mutating the loaded map does not write back either.
    loadPriorPlacements()!.get('WL-A')!.group = 9;
    expect(loadPriorPlacements()?.get('WL-A')!.group).toBe(1);
  });

  it('keys placements by worklog root: a change of root never inherits them', () => {
    setWorklogDir('/project-a/.worklog');
    storePriorPlacements(new Map([['WL-A', placement(1, 'High Group 1')]]));
    expect(loadPriorPlacements()?.has('WL-A')).toBe(true);

    // Root change → nothing from the previous root is visible.
    setWorklogDir('/project-b/.worklog');
    expect(loadPriorPlacements()).toBeUndefined();

    // …and each root keeps its own entry independently.
    storePriorPlacements(new Map([['WL-B', placement(2, 'High Group 2')]]));
    expect(loadPriorPlacements()?.has('WL-A')).toBe(false);
    setWorklogDir('/project-a/.worklog');
    expect(loadPriorPlacements()?.has('WL-A')).toBe(true);
    expect(storedPlacementRootCount()).toBe(2);
  });

  it('lets a foreign-root read (explicit dir override) keep its own entry', () => {
    setWorklogDir('/watched/.worklog');
    storePriorPlacements(new Map([['WL-WATCHED', placement(1, 'High Group 1')]]));

    // The registered-root sweep reads a foreign root with an explicit override.
    storePriorPlacements(new Map([['WL-FOREIGN', placement(1, 'High Group 1')]]), '/foreign/.worklog');

    expect(loadPriorPlacements('/foreign/.worklog')?.has('WL-FOREIGN')).toBe(true);
    expect(loadPriorPlacements()?.has('WL-WATCHED'), 'the watched root keeps its own placement').toBe(true);
    expect(loadPriorPlacements()?.has('WL-FOREIGN')).toBe(false);
  });

  it('re-storing a root replaces its entry rather than accumulating', () => {
    storePriorPlacements(new Map([['WL-A', placement(1, 'High Group 1')]]));
    storePriorPlacements(new Map([['WL-B', placement(1, 'High Group 1')]]));

    expect(loadPriorPlacements()?.has('WL-A')).toBe(false);
    expect(loadPriorPlacements()?.has('WL-B')).toBe(true);
    expect(storedPlacementRootCount()).toBe(1);
  });

  it('bounds the number of retained roots, evicting the least recently stored', () => {
    for (let i = 0; i < 10; i += 1) {
      storePriorPlacements(new Map([['WL-X', placement(1, 'High Group 1')]]), `/root-${i}/.worklog`);
    }
    expect(storedPlacementRootCount()).toBe(8);
    expect(loadPriorPlacements('/root-0/.worklog'), 'the two oldest roots were evicted').toBeUndefined();
    expect(loadPriorPlacements('/root-1/.worklog')).toBeUndefined();
    expect(loadPriorPlacements('/root-9/.worklog')).toBeDefined();
  });

  it('clears every root on demand', () => {
    setWorklogDir('/project-a/.worklog');
    storePriorPlacements(new Map([['WL-A', placement(1, 'High Group 1')]]), '/project-b/.worklog');
    clearPriorPlacements();
    expect(storedPlacementRootCount()).toBe(0);
    expect(loadPriorPlacements()).toBeUndefined();
    expect(loadPriorPlacements('/project-b/.worklog')).toBeUndefined();
  });
});
