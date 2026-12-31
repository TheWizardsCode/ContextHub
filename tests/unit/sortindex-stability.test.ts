/**
 * sortIndex stability regressions (SA-0MXQ490W8005PKUJ).
 *
 * 1. Same-timestamp sync merges must not let the lexicographic tie-breaker
 *    churn `sortIndex`: mechanical ordering is locally derived, never a
 *    conflict. A pair that differs ONLY in sortIndex merges quietly (local
 *    value kept, zero conflict messages) so repeated syncs report 0 updates.
 * 2. Mixed same-timestamp conflicts still resolve semantic fields by the
 *    deterministic tie-breaker, but never rewrite sortIndex or report it.
 * 3. Different-timestamp sortIndex-only divergence resolves to the newer side
 *    silently (no conflict message).
 * 4. A sortIndex-only `db.update()` persists the new value WITHOUT bumping
 *    `updatedAt`/`activityAt`; a semantic edit alongside still bumps them.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mergeWorkItems } from '../../src/sync.js';
import { WorklogDatabase } from '../../src/database.js';
import { WorkItem } from '../../src/types.js';
import { createTempDir, cleanupTempDir, createTempJsonlPath, createTempDbPath } from '../test-utils.js';

const T1 = '2026-01-01T00:00:00.000Z';
const T2 = '2026-01-01T10:00:00.000Z';

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'WI-0001',
    title: 'Task',
    description: 'Description',
    status: 'open',
    priority: 'medium',
    sortIndex: 100,
    parentId: null,
    createdAt: T1,
    updatedAt: T2,
    activityAt: T2,
    tags: [],
    assignee: '',
    stage: 'intake_complete',
    issueType: 'bug',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    needsProducerReview: false,
    ...overrides,
  };
}

describe('mergeWorkItems sortIndex stability (SA-0MXQ490W8005PKUJ)', () => {
  it('same-timestamp sortIndex-only divergence merges quietly, keeping the local value', () => {
    const local = makeItem({ sortIndex: 17600 });
    const remote = makeItem({ sortIndex: 21100 });

    const result = mergeWorkItems([local], [remote]);

    expect(result.merged).toHaveLength(1);
    expect(result.merged[0].sortIndex).toBe(17600);
    expect(result.merged[0].updatedAt).toBe(T2);
    expect(result.conflicts).toEqual([]);
    expect(result.conflictDetails).toEqual([]);
  });

  it('same-timestamp sortIndex-only divergence is order-independent (no tie-break churn)', () => {
    // The opposite local/remote assignment also keeps local rather than
    // bouncing to a lexicographic maximum.
    const local = makeItem({ sortIndex: 21100 });
    const remote = makeItem({ sortIndex: 17600 });

    const result = mergeWorkItems([local], [remote]);

    expect(result.merged[0].sortIndex).toBe(21100);
    expect(result.conflicts).toEqual([]);
  });

  it('mixed same-timestamp conflict resolves the semantic field but leaves sortIndex alone and unreported', () => {
    const local = makeItem({ description: 'alpha', sortIndex: 300 });
    const remote = makeItem({ description: 'zulu', sortIndex: 900 });

    const result = mergeWorkItems([local], [remote]);

    expect(result.merged[0].description).toBe('zulu');
    expect(result.merged[0].sortIndex).toBe(300);
    expect(result.conflicts.some(c => c.includes('description'))).toBe(true);
    expect(result.conflicts.some(c => c.includes('sortIndex'))).toBe(false);
    const fields = result.conflictDetails.flatMap(d => d.fields.map(f => f.field));
    expect(fields).not.toContain('sortIndex');
  });

  it('different-timestamp sortIndex-only divergence takes the newer side silently', () => {
    const local = makeItem({ sortIndex: 100, updatedAt: T1, activityAt: T1 });
    const remote = makeItem({ sortIndex: 500, updatedAt: T2, activityAt: T2 });

    const result = mergeWorkItems([local], [remote]);

    expect(result.merged[0].sortIndex).toBe(500);
    expect(result.merged[0].updatedAt).toBe(T2);
    expect(result.conflicts).toEqual([]);
  });

  it('repeated merges of the same divergent pair never report conflicts or move timestamps', () => {
    const local = makeItem({ sortIndex: 17600 });
    const remote = makeItem({ sortIndex: 21100 });

    let current = local;
    for (let round = 0; round < 5; round++) {
      const result = mergeWorkItems([current], [remote]);
      expect(result.conflicts, `round ${round} conflicts`).toEqual([]);
      expect(result.merged[0].sortIndex).toBe(17600);
      expect(result.merged[0].updatedAt).toBe(T2);
      current = result.merged[0];
    }
  });
});

describe('sortIndex-only db.update() timestamp stability (SA-0MXQ490W8005PKUJ)', () => {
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

  it('a sortIndex-only update preserves updatedAt and activityAt', () => {
    db.import([makeItem({ sortIndex: 100, updatedAt: T1, activityAt: T1 })]);

    db.update('WI-0001', { sortIndex: 500 });

    const stored = db.get('WI-0001')!;
    expect(stored.sortIndex).toBe(500);
    expect(stored.updatedAt).toBe(T1);
    expect(stored.activityAt).toBe(T1);
  });

  it('a sortIndex change alongside a semantic edit still bumps updatedAt', () => {
    db.import([makeItem({ sortIndex: 100, updatedAt: T1, activityAt: T1 })]);

    db.update('WI-0001', { sortIndex: 500, description: 'changed' });

    const stored = db.get('WI-0001')!;
    expect(stored.sortIndex).toBe(500);
    expect(stored.description).toBe('changed');
    expect(stored.updatedAt).not.toBe(T1);
    expect(stored.activityAt).not.toBe(T1);
  });
});
