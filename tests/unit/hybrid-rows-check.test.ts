/**
 * `tests/unit/hybrid-rows-check.test.ts` — unit tests for the pure hybrid-row
 * detection and heal logic (`src/doctor/hybrid-rows-check.ts`,
 * WL-0MX48CQ8F001PM09).
 *
 * Scope: the projection/predicate/report helpers and the heal routine against a
 * real in-memory-style `WorklogDatabase`. Behaviour of the `wl doctor repair`
 * CLI surface is covered by `tests/doctor-repair-command.test.ts` and the
 * end-to-end `tests/cli/doctor-repair.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WorklogDatabase } from '../../src/database.js';
import {
  applyHybridRowHeal,
  buildHybridRowsReport,
  defaultHealComment,
  findHybridRows,
  isHybridRow,
} from '../../src/doctor/hybrid-rows-check.js';
import { isSoftDeleted } from '@worklog/shared/predicates';
import { createTempDir, cleanupTempDir, createTempDbPath, createTempJsonlPath } from '../test-utils.js';

function makeItem(id: string, overrides: Record<string, unknown> = {}): any {
  return {
    id,
    title: `item ${id}`,
    description: `description for ${id}`,
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: '2020-01-01T00:00:00.000Z',
    updatedAt: '2020-01-01T00:00:00.000Z',
    tags: [],
    assignee: '',
    stage: '',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    ...overrides,
  };
}

describe('isHybridRow', () => {
  it('flags a live status carrying a non-empty deletedBy', () => {
    expect(isHybridRow({ status: 'completed', deletedBy: 'Map', deleteReason: '' })).toBe(true);
    expect(isHybridRow({ status: 'open', deletedBy: 'Map', deleteReason: '' })).toBe(true);
    expect(isHybridRow({ status: 'in-progress', deletedBy: 'Map', deleteReason: '' })).toBe(true);
    expect(isHybridRow({ status: 'blocked', deletedBy: 'Map', deleteReason: '' })).toBe(true);
  });

  it('flags a live status carrying only a deleteReason', () => {
    expect(isHybridRow({ status: 'completed', deletedBy: '', deleteReason: "Won't fix" })).toBe(true);
  });

  it('treats whitespace-only attribution as empty', () => {
    expect(isHybridRow({ status: 'open', deletedBy: '   ', deleteReason: '\t' })).toBe(false);
  });

  it('never flags a genuine deleted row', () => {
    expect(isHybridRow({ status: 'deleted', deletedBy: '', deleteReason: '' })).toBe(false);
    expect(isHybridRow({ status: 'deleted', deletedBy: 'Map', deleteReason: 'gone' })).toBe(false);
  });

  it('does not flag a live row with no attribution', () => {
    expect(isHybridRow({ status: 'completed', deletedBy: '', deleteReason: '' })).toBe(false);
  });
});

describe('findHybridRows / buildHybridRowsReport', () => {
  it('projects and counts hybrid rows by status', () => {
    const items = [
      makeItem('TEST-1', { status: 'completed', deletedBy: 'Map', deleteReason: "Won't fix" }),
      makeItem('TEST-2', { status: 'completed', deletedBy: 'Map' }),
      makeItem('TEST-3', { status: 'blocked', deletedBy: 'Map' }),
      makeItem('TEST-4', { status: 'deleted', deletedBy: 'Map' }),
      makeItem('TEST-5', { status: 'open' }),
    ];

    const rows = findHybridRows(items);
    expect(rows.map((r) => r.id)).toEqual(['TEST-1', 'TEST-2', 'TEST-3']);
    expect(rows[0]).toEqual({
      id: 'TEST-1',
      title: 'item TEST-1',
      status: 'completed',
      deletedBy: 'Map',
      deleteReason: "Won't fix",
      updatedAt: '2020-01-01T00:00:00.000Z',
    });

    const report = buildHybridRowsReport(items, false);
    expect(report.success).toBe(true);
    expect(report.dryRun).toBe(false);
    expect(report.totalItems).toBe(5);
    expect(report.hybridCount).toBe(3);
    expect(report.byStatus).toEqual({ completed: 2, blocked: 1 });
    expect(report.hybridIds).toEqual(['TEST-1', 'TEST-2', 'TEST-3']);
  });

  it('reports zero hybrids for a clean store', () => {
    const report = buildHybridRowsReport([makeItem('TEST-1')], true);
    expect(report.hybridCount).toBe(0);
    expect(report.rows).toEqual([]);
    expect(report.hybridIds).toEqual([]);
    expect(report.byStatus).toEqual({});
  });
});

describe('applyHybridRowHeal', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    db = new WorklogDatabase(
      'TEST',
      createTempDbPath(tempDir),
      createTempJsonlPath(tempDir),
      true,
      true,
    );
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  it('clears the attribution, bumps updatedAt and records an audit comment', () => {
    db.import(
      [
        makeItem('TEST-1', {
          status: 'completed',
          deletedBy: 'Map',
          deleteReason: "Won't fix — operator decision.",
          stage: 'in_review',
          title: 'Retired item',
          priority: 'high',
        }),
      ],
      [],
      [],
    );
    const before = db.get('TEST-1')!;
    expect(isSoftDeleted(before)).toBe(true);

    const report = buildHybridRowsReport(db.getAll(), false);
    const result = applyHybridRowHeal(db, report.hybridIds, { author: 'repairer@example.com' });

    expect(result.success).toBe(true);
    expect(result.apply).toBe(true);
    expect(result.hybridBefore).toBe(1);
    expect(result.healedCount).toBe(1);
    expect(result.healedIds).toEqual(['TEST-1']);
    expect(result.failedIds).toEqual([]);
    expect(result.hybridAfter).toBe(0);

    const after = db.get('TEST-1')!;
    expect(after.deletedBy).toBe('');
    expect(after.deleteReason).toBe('');
    // A live status + cleared attribution is no longer soft-deleted.
    expect(isSoftDeleted(after)).toBe(false);
    // Everything else is unchanged.
    expect(after.status).toBe('completed');
    expect(after.stage).toBe('in_review');
    expect(after.title).toBe('Retired item');
    expect(after.priority).toBe('high');
    // updatedAt re-stamped to a later instant — the clear wins a merge.
    expect(Date.parse(after.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));

    const comments = db.getCommentsForWorkItem('TEST-1');
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe('repairer@example.com');
    expect(comments[0].comment).toContain('Map');
    expect(comments[0].comment).toContain("Won't fix — operator decision.");
    expect(comments[0].comment).toContain('completed');
  });

  it('is idempotent: a second heal writes nothing and reports zero', () => {
    db.import([makeItem('TEST-1', { status: 'open', deletedBy: 'Map' })], [], []);

    const first = applyHybridRowHeal(db, ['TEST-1']);
    expect(first.healedCount).toBe(1);

    const updatedAtAfterFirst = db.get('TEST-1')!.updatedAt;
    const commentsAfterFirst = db.getCommentsForWorkItem('TEST-1').length;

    const second = applyHybridRowHeal(db, ['TEST-1']);
    expect(second.healedCount).toBe(0);
    expect(second.failedIds).toEqual([]);
    expect(db.get('TEST-1')!.updatedAt).toBe(updatedAtAfterFirst);
    // No second audit comment on a no-op.
    expect(db.getCommentsForWorkItem('TEST-1')).toHaveLength(commentsAfterFirst);

    expect(buildHybridRowsReport(db.getAll(), true).hybridCount).toBe(0);
  });

  it('never touches a status === deleted row', () => {
    db.import(
      [
        makeItem('TEST-1', { status: 'deleted', deletedBy: 'Map', deleteReason: 'gone' }),
        makeItem('TEST-2', { status: 'deleted' }),
      ],
      [],
      [],
    );

    const report = buildHybridRowsReport(db.getAll(), false);
    expect(report.hybridCount).toBe(0);

    const result = applyHybridRowHeal(db, report.hybridIds);
    expect(result.healedCount).toBe(0);

    const deleted = db.get('TEST-1')!;
    expect(deleted.status).toBe('deleted');
    expect(deleted.deletedBy).toBe('Map');
    expect(deleted.deleteReason).toBe('gone');
  });

  it('reports an unknown id as a failure rather than throwing', () => {
    const result = applyHybridRowHeal(db, ['TEST-NOPE']);
    expect(result.success).toBe(false);
    expect(result.failedIds).toEqual(['TEST-NOPE']);
    expect(result.errors).toEqual([{ id: 'TEST-NOPE', error: 'work item not found' }]);
  });

  it('defaultHealComment names the previous attribution and the live status', () => {
    const comment = defaultHealComment({
      id: 'TEST-1',
      title: 't',
      status: 'completed',
      deletedBy: 'Map',
      deleteReason: "Won't fix",
      updatedAt: '2020-01-01T00:00:00.000Z',
    });
    expect(comment).toContain('completed');
    expect(comment).toContain('Map');
    expect(comment).toContain("Won't fix");
    expect(comment).toContain('--apply');
  });
});
