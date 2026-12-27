/**
 * Merge-only field churn must not re-stamp timestamps (WL-0MY5TOPE00001PTO).
 *
 * A `wl sync` merge can produce a row that differs from the stored row only
 * in merge-mechanical fields (at minimum `sortIndex` churn, motivating case
 * SA-0MVE34D9B005TUYJ: 34700 → 1400). Before this fix, `importWorkItems` and
 * `upsertItems` treated ANY semantic diff as a genuine edit and persisted
 * `updatedAt = new Date().toISOString()`; `saveWorkItem` then moved
 * `activityAt` with it (`max(activityAt, updatedAt)`). The SorraAgents
 * stale-claim reaper measures claim idleness from `updatedAt`/`activityAt`,
 * so a checkout that syncs more often than the TTL kept resetting a dead
 * claim's clock and never reaped it — the item silently vanished from
 * `wl next` (a non-empty `assignee` is a scheduling hold).
 *
 * The contract pinned here:
 *
 *   1. AC1/AC3 — a merge-only persist (diff restricted to `sortIndex`) writes
 *      the merged value but preserves the stored `updatedAt`, and never
 *      advances `activityAt` to the merge instant. Comment activity is still
 *      preserved: a LATER incoming `activityAt` (the `laterTimestamp`
 *      contract, WL-0MUBVH6JM0093KVM) still advances `activityAt`.
 *   2. AC2 — a genuine edit (status/stage/assignee/description/title) still
 *      propagates AND still bumps `updatedAt` (and `activityAt` moves with
 *      it via the existing `saveWorkItem` invariant).
 *   3. AC4 — repeated sync of an unchanged divergent state leaves
 *      `updatedAt`/`activityAt` stable across rounds (both the full-sync
 *      `import()` path and the delta `upsertItems()` path).
 *   4. The no-op guard's semantic-detection guarantees are NOT weakened
 *      (WL-0MVK6S9TN00500UL, WL-0MQFG3V12007UJTY, WL-0MSORD6HC005QVZX): a
 *      `sortIndex`-only change is still PERSISTED — only the timestamp keeps.
 *
 * Import the shared source directly (not `../../src/database.js`) so the test
 * runs against this branch's own code, not a stale `dist/` build (same
 * rationale as `persist-write-detection.test.ts`, WL-0MVM9E3SV003III0).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WorklogDatabase } from '../../packages/shared/src/database.js';
import { WorkItem } from '../../packages/shared/src/types.js';
import { createTempDir, cleanupTempDir, createTempJsonlPath, createTempDbPath } from '../test-utils.js';

const FIXED_TS = '2026-01-01T00:00:00.000Z';
const LATER_TS = '2026-06-01T00:00:00.000Z';

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'WI-0001',
    title: 'Fix the bug',
    description: 'A description with some detail.',
    status: 'in-progress',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
    tags: [],
    assignee: '',
    stage: 'plan_complete',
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

describe('merge-only field churn timestamp stability (WL-0MY5TOPE00001PTO)', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    db = new WorklogDatabase(
      'TEST',
      createTempDbPath(tempDir),
      createTempJsonlPath(tempDir),
      true,
      false,
    );
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  describe('full-sync path (import())', () => {
    it('persists a sortIndex-only diff but preserves updatedAt and activityAt (AC1/AC3)', () => {
      db.import([makeItem({ sortIndex: 34700, activityAt: FIXED_TS })]);
      const storedBefore = db.get('WI-0001');
      expect(storedBefore?.updatedAt).toBe(FIXED_TS);

      // Merge-only churn: the sync merge resolved a differing sortIndex; the
      // merged row differs from the stored row in sortIndex alone.
      db.import([makeItem({ sortIndex: 1400 })]);

      const stored = db.get('WI-0001');
      // The merged value IS persisted — only the timestamp keeps (constraint).
      expect(stored?.sortIndex).toBe(1400);
      // Neither clock advances to the merge instant.
      expect(stored?.updatedAt).toBe(FIXED_TS);
      expect(stored?.activityAt).toBe(FIXED_TS);
    });

    it('still preserves a later incoming activityAt (comment activity) on a merge-only persist (AC3)', () => {
      db.import([makeItem({ sortIndex: 100 })]);

      // A merge-only row that also carries LATER comment activity: the
      // laterTimestamp contract (WL-0MUBVH6JM0093KVM) must survive.
      db.import([makeItem({ sortIndex: 101, activityAt: LATER_TS })]);

      const stored = db.get('WI-0001');
      expect(stored?.sortIndex).toBe(101);
      expect(stored?.updatedAt).toBe(FIXED_TS);
      expect(stored?.activityAt).toBe(LATER_TS);
    });

    it('a genuine edit still propagates and still bumps updatedAt (AC2)', () => {
      db.import([makeItem({ assignee: '' })]);
      expect(db.get('WI-0001')?.updatedAt).toBe(FIXED_TS);

      // A real edit rides alongside a sortIndex change: the diff is NOT
      // merge-only, so the timestamp must bump as before.
      db.import([makeItem({ assignee: 'Map', sortIndex: 42 })]);

      const stored = db.get('WI-0001');
      expect(stored?.assignee).toBe('Map');
      expect(stored?.sortIndex).toBe(42);
      expect(stored?.updatedAt).not.toBe(FIXED_TS);
      expect(stored?.activityAt).not.toBe(FIXED_TS);
    });

    it('every real-edit field still bumps updatedAt when it is the only diff (AC2)', () => {
      const realEdits: Array<Partial<WorkItem>> = [
        { status: 'open' },
        { stage: 'intake_complete' },
        { assignee: 'someone' },
        { title: 'Retitled' },
        { description: 'Redescribed' },
        { startOn: '2026-02-01T00:00:00.000Z' },
        { deletedBy: 'ghost', deleteReason: 'duplicate' },
        { githubIssueNumber: 7, githubIssueId: 'I_7', githubIssueUpdatedAt: LATER_TS },
      ];
      for (const edit of realEdits) {
        db.import([makeItem()]);
        db.import([makeItem({ ...edit })]);
        expect(db.get('WI-0001')?.updatedAt, `updatedAt must bump for edit ${JSON.stringify(edit)}`).not.toBe(FIXED_TS);
      }
    });

    it('AC4: repeated sync of an unchanged divergent state leaves updatedAt/activityAt stable', () => {
      // Round 0: local state with a stale sortIndex and a live claim.
      db.import([makeItem({ sortIndex: 34700, assignee: 'Crashed-Session', activityAt: FIXED_TS })]);

      // The peer's divergent state merges to sortIndex 1400 while keeping
      // the stale local claim — every subsequent round re-delivers the same
      // merge result (the motivating SA-0MW0JI376007RON7 loop).
      const mergedRound = makeItem({ sortIndex: 1400, assignee: 'Crashed-Session', activityAt: FIXED_TS });
      db.import([mergedRound]);
      const afterFirst = db.get('WI-0001');
      expect(afterFirst?.sortIndex).toBe(1400);
      expect(afterFirst?.updatedAt).toBe(FIXED_TS);
      expect(afterFirst?.activityAt).toBe(FIXED_TS);

      // Repeated rounds: clocks must never move again.
      for (let round = 2; round <= 5; round++) {
        db.import([mergedRound]);
        const stored = db.get('WI-0001');
        expect(stored?.updatedAt, `round ${round} updatedAt`).toBe(FIXED_TS);
        expect(stored?.activityAt, `round ${round} activityAt`).toBe(FIXED_TS);
      }
    });
  });

  describe('delta-sync path (upsertItems())', () => {
    it('persists a sortIndex-only diff but preserves updatedAt and activityAt (AC1/AC3)', () => {
      db.upsertItems([makeItem({ sortIndex: 34700, activityAt: FIXED_TS })]);
      expect(db.get('WI-0001')?.updatedAt).toBe(FIXED_TS);

      db.upsertItems([makeItem({ sortIndex: 1400 })]);

      const stored = db.get('WI-0001');
      expect(stored?.sortIndex).toBe(1400);
      expect(stored?.updatedAt).toBe(FIXED_TS);
      expect(stored?.activityAt).toBe(FIXED_TS);
    });

    it('a genuine edit still propagates and still bumps updatedAt (AC2)', () => {
      db.upsertItems([makeItem()]);
      db.upsertItems([makeItem({ status: 'completed', stage: 'in_review' })]);

      const stored = db.get('WI-0001');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      expect(stored?.updatedAt).not.toBe(FIXED_TS);
    });

    it('AC4: repeated upsert of an unchanged divergent state leaves updatedAt/activityAt stable', () => {
      db.upsertItems([makeItem({ sortIndex: 34700, activityAt: FIXED_TS })]);
      const mergedRound = makeItem({ sortIndex: 1400, activityAt: FIXED_TS });

      db.upsertItems([mergedRound]);
      for (let round = 2; round <= 4; round++) {
        db.upsertItems([mergedRound]);
        const stored = db.get('WI-0001');
        expect(stored?.sortIndex).toBe(1400);
        expect(stored?.updatedAt, `round ${round} updatedAt`).toBe(FIXED_TS);
        expect(stored?.activityAt, `round ${round} activityAt`).toBe(FIXED_TS);
      }
    });
  });
});