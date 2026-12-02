/**
 * Regression: a soft-delete tombstone must not resurrect after `wl undelete`
 * (WL-0MWUSJTZN000MXTF).
 *
 * Incident: an item restored with `wl undelete` was happily updated for days,
 * then every lifecycle write started failing with
 *
 *   Work item … is soft-deleted (deletedBy: Map) and cannot be updated.
 *
 * while `wl show --json` reported a **live** `status`/`stage` together with a
 * stale `deletedBy`/`deleteReason`. That hybrid — live status + non-empty
 * attribution — is exactly what `isSoftDeleted()` treats as deleted.
 *
 * Two reconciliation defects let it happen:
 *
 *  1. **Merge attribution.** `mergeDifferentTimestampItems` only made the
 *     attribution follow the reconciled winner via `restoreSide`, and only
 *     inside the `status: deleted` branch. When both copies are live (or the
 *     stale copy carries a live status plus attribution), `deletedBy` /
 *     `deleteReason` fell through to the default-vs-value rule, where the
 *     stale non-empty attribution beat the cleared restore *regardless of
 *     recency*.
 *  2. **Persist no-op guard.** `hasWorkItemChanged()` (used by
 *     `import()`/`upsertItems()`) did not track `deletedBy` / `deleteReason`,
 *     so a cleared tombstone was never persisted once it was the only
 *     difference — the hybrid stuck forever.
 *
 * These tests exercise the real merge and the real store. They fail against
 * the pre-fix behaviour and pass once a live reconciled winner owns the
 * (cleared) attribution.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { mergeWorkItems } from '../../src/sync.js';
import { WorklogDatabase } from '../../src/database.js';
import { isSoftDeleted } from '@worklog/shared/predicates';
import type { WorkItem } from '../../src/types.js';

/** Minimal live item fixture. */
function item(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'UND-0RESURRECT0000001',
    title: 'Tombstone resurrection fixture',
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    tags: [],
    assignee: '',
    stage: '',
    issueType: 'task',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    ...overrides,
  } as WorkItem;
}

/** A restored copy: live status, tombstone cleared, newer timestamp. */
function restored(updatedAt: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return item({ status: 'open', deletedBy: '', deleteReason: '', updatedAt, ...overrides });
}

/**
 * The incident's stale-copy shape: a **live** status that nonetheless carries
 * a tombstone attribution (the hybrid the merge produced). `updatedAt` may be
 * older or newer than the restore.
 */
function staleLiveWithAttribution(
  updatedAt: string,
  overrides: Partial<WorkItem> = {}
): WorkItem {
  return item({
    status: 'open',
    deletedBy: 'Map',
    deleteReason: "Won't fix — operator decision.",
    updatedAt,
    ...overrides,
  });
}

/** A normal tombstone: `status: deleted` plus attribution. */
function tombstone(updatedAt: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return item({
    status: 'deleted',
    deletedBy: 'Map',
    deleteReason: "Won't fix — operator decision.",
    updatedAt,
    ...overrides,
  });
}

/** The invariant the incident violated: a live status never coexists with a tombstone. */
function expectLiveUnattributed(merged: WorkItem): void {
  expect(merged.status).not.toBe('deleted');
  expect(merged.deletedBy ?? '').toBe('');
  expect(merged.deleteReason ?? '').toBe('');
  expect(isSoftDeleted(merged)).toBe(false);
}

describe('merge — a live reconciled winner owns the cleared attribution', () => {
  const T1 = '2026-01-01T00:00:00.000Z';
  const T2 = '2026-01-02T00:00:00.000Z';
  const SAME = '2026-01-02T00:00:00.000Z';

  it('a stale attribution on an OLDER live copy never overrides the restore', () => {
    // Both copies are live; only the stale one still carries the tombstone.
    const local = restored(T2);
    const remote = staleLiveWithAttribution(T1);

    const { merged } = mergeWorkItems([local], [remote]);

    expectLiveUnattributed(merged[0]);
  });

  it('a stale attribution on a NEWER live copy still never overrides the restore', () => {
    // Recency alone must not resurrect the attribution: a live winner is clear.
    const local = restored(T1);
    const remote = staleLiveWithAttribution(T2);

    const { merged } = mergeWorkItems([local], [remote]);

    expectLiveUnattributed(merged[0]);
  });

  it('a live winner keeps its live status against an older closed+attributed copy', () => {
    // The incident item carried stage `done`/status `completed` while the
    // stale copy held the tombstone. `status` resolves live; attribution must follow.
    const local = restored(T2, { priority: 'high' });
    const remote = staleLiveWithAttribution(T1, {
      status: 'completed',
      stage: 'in_review',
    });

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].status).not.toBe('deleted');
    expect(merged[0].deletedBy ?? '').toBe('');
    expect(merged[0].deleteReason ?? '').toBe('');
  });

  it('a same-timestamp divergence with a live winner clears the attribution', () => {
    const local = restored(SAME);
    const remote = staleLiveWithAttribution(SAME);

    const { merged } = mergeWorkItems([local], [remote]);

    expectLiveUnattributed(merged[0]);
  });

  it('a restore newer than a real tombstone still clears it (baseline)', () => {
    const local = restored(T2);
    const remote = tombstone(T1);

    const { merged } = mergeWorkItems([local], [remote]);

    expectLiveUnattributed(merged[0]);
  });

  it('the seed of the hybrid: a live restore vs an older live+attributed copy never adopts attribution', () => {
    // This is the feedback-loop case: once any peer holds the hybrid, every
    // pull must heal it rather than propagate it.
    const local = restored(T2, { priority: 'high' });
    const remote = staleLiveWithAttribution(T1);

    const { merged } = mergeWorkItems([local], [remote]);

    expectLiveUnattributed(merged[0]);
    expect(merged[0].priority).toBe('high');
  });
});

describe('merge — delete-side protection is unchanged', () => {
  const T1 = '2026-01-01T00:00:00.000Z';
  const T2 = '2026-01-02T00:00:00.000Z';
  const T3 = '2026-01-03T00:00:00.000Z';

  it('a genuinely newer attributed delete still wins over a restore', () => {
    const local = restored(T2);
    const remote = tombstone(T3);

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].status).toBe('deleted');
    expect(merged[0].deletedBy).toBe('Map');
  });

  it('an equal-timestamp tombstone still wins the deliberate tie-break', () => {
    const local = restored(T2);
    const remote = tombstone(T2);

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].status).toBe('deleted');
    expect(merged[0].deletedBy).toBe('Map');
  });

  it('an unattributed delete still never overrides a live copy', () => {
    const local = restored(T2);
    const remote = item({ status: 'deleted', deletedBy: '', deleteReason: '', updatedAt: T3 });

    const { merged } = mergeWorkItems([local], [remote]);

    expect(merged[0].status).toBe('open');
    expect(merged[0].deletedBy ?? '').toBe('');
  });
});

describe('persist — full and delta sync never reinstate a cleared tombstone', () => {
  let dir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-resurrect-'));
    db = new WorklogDatabase(
      'UND',
      path.join(dir, 'worklog.db'),
      path.join(dir, 'data.jsonl'),
      true,
      false
    );
  });

  afterEach(() => {
    try {
      (db as unknown as { close?: () => void }).close?.();
    } catch {
      /* best effort */
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Seed a restored item: live status, cleared tombstone, real store row. */
  function seedRestored(): WorkItem {
    const created = db.create({
      title: 'Restored after deletion',
      status: 'open',
      issueType: 'task',
    });
    return db.get(created.id)!;
  }

  /**
   * Build the incident's stale snapshot from the live row: live status plus a
   * non-empty tombstone attribution and a *later* timestamp. `description` is
   * also edited so the snapshot is a genuine stale write (a tracked field
   * differs), which is what forces the persist path to run.
   */
  function staleHybridSnapshot(live: WorkItem): WorkItem {
    return {
      ...live,
      deletedBy: 'Map',
      deleteReason: "Won't fix — operator decision.",
      description: `${live.description} (stale peer edit)`,
      updatedAt: new Date(Date.now() + 60_000).toISOString(),
    } as WorkItem;
  }

  function expectStoredLiveUnattributed(id: string): void {
    const stored = db.get(id)!;
    expect(stored.status).not.toBe('deleted');
    expect(stored.deletedBy ?? '').toBe('');
    expect(stored.deleteReason ?? '').toBe('');
    expect(isSoftDeleted(stored)).toBe(false);
  }

  it('a FULL snapshot (db.import) against a stale hybrid keeps the item live', () => {
    const live = seedRestored();
    const merged = mergeWorkItems([db.get(live.id)!], [staleHybridSnapshot(live)]).merged;

    db.import(merged);

    expectStoredLiveUnattributed(live.id);
  });

  it('a DELTA payload (db.upsertItems) against a stale hybrid keeps the item live', () => {
    const live = seedRestored();
    const merged = mergeWorkItems([db.get(live.id)!], [staleHybridSnapshot(live)]).merged;

    db.upsertItems(merged);

    expectStoredLiveUnattributed(live.id);
  });

  it('persists a cleared attribution even when it is the only semantic change', () => {
    // The "resurrection sticks" half of the incident: a hybrid already in the
    // store must be healed by a cleared copy, not silently ignored by the
    // no-op guard (WL-0MWUSJTZN000MXTF).
    const live = seedRestored();
    // Force the stored row into the hybrid state the incident left behind.
    db.update(live.id, { deletedBy: 'Map', deleteReason: "Won't fix" }, { reconcileSelf: false });

    const cleared = { ...db.get(live.id)!, deletedBy: '', deleteReason: '' } as WorkItem;
    db.upsertItems([cleared]);

    expectStoredLiveUnattributed(live.id);
  });

  it('three consecutive sync cycles never reinstate the tombstone, and the item stays updatable', () => {
    const live = seedRestored();

    for (let cycle = 0; cycle < 3; cycle++) {
      const stored = db.get(live.id)!;
      const merged = mergeWorkItems([stored], [staleHybridSnapshot(stored)]).merged;
      // Alternate full and delta persistence, mirroring days of syncing.
      if (cycle % 2 === 0) {
        db.upsertItems(merged);
      } else {
        db.import(merged);
      }
      expectStoredLiveUnattributed(live.id);
    }

    // The predicate behind `wl update`'s soft-delete guard stays false, so the
    // restored item remains updatable.
    const stored = db.get(live.id)!;
    expect(isSoftDeleted(stored)).toBe(false);
    const updated = db.update(live.id, { title: 'Still editable after syncing' }, { reconcileSelf: false });
    expect(updated?.title).toBe('Still editable after syncing');
  });
});
