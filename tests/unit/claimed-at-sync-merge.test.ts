/**
 * `claimedAt` preservation through sync merge and re-sort
 * (WL-0MYBS257L0047RQ6, parent WL-0MYBQOZ5C008XCM4).
 *
 * Covers the sync/re-sort half of the claim-timestamp contract: the
 * store-derived `claimedAt` must never be reset by a merge that leaves the
 * `assignee` unchanged (sortIndex/updatedAt/activityAt churn), and it must
 * follow the `assignee` winner exactly like the set/clear rule of a direct
 * update when the assignee does change. Re-sort writes only ordering fields,
 * so `claimedAt` survives byte-identical.
 *
 * The merge assertions use explicit instants from a frozen clock so a run can
 * never straddle a wall-clock boundary.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mergeWorkItems } from '../../src/sync.js';
import { WorklogDatabase } from '../../packages/shared/src/database.js';
import type { WorkItem } from '../../packages/shared/src/types.js';
import { createTempDir, cleanupTempDir, createTempJsonlPath, createTempDbPath } from '../test-utils.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const T3 = '2026-01-01T03:00:00.000Z';

/** A complete stored work item, so a merge has every field to compare. */
function makeItem(overrides: Partial<WorkItem> & { id: string }): WorkItem {
  return {
    id: overrides.id,
    title: `Item ${overrides.id}`,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 100,
    parentId: null,
    createdAt: T0,
    updatedAt: T1,
    activityAt: T1,
    tags: [],
    assignee: '',
    stage: 'intake_complete',
    issueType: 'bug',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    claimedAt: null,
    ...overrides,
  };
}

describe('claimedAt in sync field merge (WL-0MYBS257L0047RQ6)', () => {
  it('keeps the claim stamp when both sides carry the same assignee and only ordering fields churn', () => {
    const local = makeItem({ id: 'WI-1', assignee: 'Map', claimedAt: T1, sortIndex: 17600, updatedAt: T2, activityAt: T2 });
    const remote = makeItem({ id: 'WI-1', assignee: 'Map', claimedAt: T1, sortIndex: 21100, updatedAt: T2, activityAt: T2 });

    const { merged, conflicts } = mergeWorkItems([local], [remote]);

    expect(merged).toHaveLength(1);
    expect(merged[0].assignee).toBe('Map');
    expect(merged[0].claimedAt).toBe(T1);
    // Mechanical ordering churn resolves silently — never a content conflict.
    expect(conflicts).toEqual([]);
  });

  it('preserves the winning claim stamp when both sides share an assignee but diverge in claimedAt', () => {
    // Remote is newer and re-claimed (or back-filled) later: its claim stamp
    // is the winning one and must survive the merge.
    const local = makeItem({ id: 'WI-2', assignee: 'Map', claimedAt: T1, updatedAt: T1, activityAt: T1 });
    const remote = makeItem({ id: 'WI-2', assignee: 'Map', claimedAt: T3, updatedAt: T3, activityAt: T3, title: 'Renamed remotely' });

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].assignee).toBe('Map');
    expect(merged[0].title).toBe('Renamed remotely');
    expect(merged[0].claimedAt).toBe(T3);
  });

  it('retains the winning side claim stamp when the assignee changes to a different value', () => {
    const local = makeItem({ id: 'WI-3', assignee: 'A', claimedAt: T1, updatedAt: T1, activityAt: T1 });
    const remote = makeItem({ id: 'WI-3', assignee: 'B', claimedAt: T2, updatedAt: T2, activityAt: T2 });

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].assignee).toBe('B');
    expect(merged[0].claimedAt).toBe(T2);
  });

  it('clears the claim stamp when the winning side clears the assignee', () => {
    const local = makeItem({ id: 'WI-4', assignee: 'Map', claimedAt: T1, updatedAt: T1, activityAt: T1 });
    const remote = makeItem({ id: 'WI-4', assignee: '', claimedAt: null, updatedAt: T2, activityAt: T2 });

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].assignee).toBe('');
    expect(merged[0].claimedAt ?? null).toBeNull();
  });

  it('resolves a same-timestamp assignee divergence with the claim stamp of the assignee winner', () => {
    const local = makeItem({ id: 'WI-6', assignee: 'A', claimedAt: T1, updatedAt: T1, activityAt: T1 });
    const remote = makeItem({ id: 'WI-6', assignee: 'B', claimedAt: T2, updatedAt: T1, activityAt: T1 });

    const { merged } = mergeWorkItems([local], [remote], { sameTimestampStrategy: 'remote' });

    expect(merged[0].assignee).toBe('B');
    expect(merged[0].claimedAt).toBe(T2);
  });
});

describe('claimedAt end-to-end sync/re-sort preservation (WL-0MYBS257L0047RQ6)', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    db = new WorklogDatabase('TEST', createTempDbPath(tempDir), createTempJsonlPath(tempDir), true, false);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  it('does not reset claimedAt when a sync merge refreshes updatedAt with the assignee unchanged', () => {
    const assigned = makeItem({ id: 'WI-SYNC', assignee: 'Map', claimedAt: T1, sortIndex: 100, updatedAt: T1, activityAt: T1 });
    db.import([assigned]);

    // A peer holds the same claim but has since edited the item (newer
    // updatedAt). The merge refreshes updatedAt while the assignee is
    // unchanged; persisting the merged row must not move the claim instant.
    const remote = makeItem({ id: 'WI-SYNC', assignee: 'Map', claimedAt: T1, sortIndex: 100, updatedAt: T2, activityAt: T2, title: 'Edited remotely' });
    const { merged } = mergeWorkItems([assigned], [remote]);
    db.import([merged[0]]);

    const stored = db.get('WI-SYNC')!;
    expect(stored.assignee).toBe('Map');
    expect(stored.title).toBe('Edited remotely');
    // The claim instant is untouched, so the claim age derived from it is stable.
    expect(stored.claimedAt).toBe(T1);
  });

  it('leaves every claimedAt byte-identical after a re-sort across many rows', () => {
    const ids = ['WI-R1', 'WI-R2', 'WI-R3'];
    const claimed = [T1, T2, T3];
    db.import(ids.map((id, index) => makeItem({ id, assignee: 'Map', claimedAt: claimed[index], sortIndex: index * 100 })));

    const before = ids.map((id) => db.get(id)!.claimedAt);
    const { updated } = db.reSort('ignore', 100);
    const after = ids.map((id) => db.get(id)!.claimedAt);

    // The re-sort rewrites sortIndex across every row but never the claim stamp.
    expect(updated).toBeGreaterThan(0);
    expect(after).toEqual(before);
    expect(after).toEqual(claimed);
  });

  it('keeps the claim age derived from claimedAt stable when a re-sort refreshes sortIndex', () => {
    db.import([makeItem({ id: 'WI-AGE', assignee: 'Map', claimedAt: T1, sortIndex: 5 })]);

    db.reSort('ignore', 100);

    const stored = db.get('WI-AGE')!;
    // A re-sort must not move the claim instant, whatever sortIndex did.
    expect(stored.claimedAt).toBe(T1);
  });
});
