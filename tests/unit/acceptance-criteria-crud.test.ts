/**
 * Acceptance-criteria CRUD, id namespace, read-cache invalidation and delta
 * export (WL-0MWXJGXSM009QA25, parent WL-0MWXBHODR002ZLJG).
 *
 * Pins AC2, AC3, AC6 and the export half of AC1: the database exposes the
 * comment-shaped CRUD surface ordered by `position`, ids live in the
 * `<prefix>-A<unique>` namespace, every single-row write bumps the injected
 * read-cache counter (bulk sync persists deliberately do not), and a delta
 * export carries the complete criterion set of every dirty item.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { WorklogDatabase } from '../../src/database.js';
import { WorklogDatabase as SharedWorklogDatabase } from '@worklog/shared';
import type { AcceptanceCriterion, WorkItem } from '../../src/types.js';
import type { WorklogDatabaseServices } from '@worklog/shared';

function makeItem(overrides: Partial<WorkItem> & { id: string }): WorkItem {
  return {
    id: overrides.id,
    title: `Item ${overrides.id}`,
    description: '',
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

function criterion(
  overrides: Partial<AcceptanceCriterion> & { id: string; workItemId: string; position: number },
): AcceptanceCriterion {
  return {
    id: overrides.id,
    workItemId: overrides.workItemId,
    position: overrides.position,
    text: overrides.text ?? `criterion ${overrides.id}`,
    status: overrides.status ?? 'unmet',
    originalText: overrides.originalText ?? null,
    modificationJustification: overrides.modificationJustification ?? null,
  };
}

/** A jsonl service mock that captures the export options it receives. */
function makeJsonlService() {
  const calls: Array<{ items: WorkItem[]; kind?: string; acceptanceCriteria?: AcceptanceCriterion[] }> = [];
  const exportToJsonlAsync = vi.fn(
    async (
      items: WorkItem[],
      _comments: any[],
      _path: string,
      _deps: any[],
      _audits: any[],
      options?: any,
    ): Promise<number> => {
      calls.push({
        items,
        kind: options?.kind,
        acceptanceCriteria: options?.acceptanceCriteria,
      });
      return 0;
    },
  );
  return {
    service: {
      jsonl: {
        importFromJsonl: vi.fn(() => ({ items: [], comments: [], dependencyEdges: [], auditResults: [], acceptanceCriteria: [] })),
        importFromJsonlContent: vi.fn(() => ({ items: [], comments: [], dependencyEdges: [], auditResults: [], acceptanceCriteria: [] })),
        exportToJsonlAsync,
        getDefaultDataPath: vi.fn(() => ''),
      },
    } as unknown as WorklogDatabaseServices,
    calls,
  };
}

let tempDir: string;
let db: WorklogDatabase;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'wl-ac-crud-'));
  db = new WorklogDatabase('TEST', join(tempDir, 'worklog.db'), join(tempDir, 'data.jsonl'), true);
});

afterEach(() => {
  db.close();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('acceptance criteria CRUD', () => {
  it('adds criteria appended in position order and reads them back in that order', () => {
    const item = db.create({ title: 'Owner' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'first' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'second' });

    expect(db.getAcceptanceCriteria(item.id).map((c) => [c.position, c.text])).toEqual([
      [0, 'first'],
      [1, 'second'],
    ]);
    expect(db.getAllAcceptanceCriteria().filter((c) => c.workItemId === item.id)).toHaveLength(2);
  });

  it('inserts at an explicit position and shifts the following criteria', () => {
    const item = db.create({ title: 'Owner' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'a' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'c' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'b', position: 1 });

    expect(db.getAcceptanceCriteria(item.id).map((c) => c.text)).toEqual(['a', 'b', 'c']);
    expect(db.getAcceptanceCriteria(item.id).map((c) => c.position)).toEqual([0, 1, 2]);
  });

  it('updates text, status and modified provenance', () => {
    const item = db.create({ title: 'Owner' });
    const created = db.addAcceptanceCriterion({ workItemId: item.id, text: 'original' })!;

    const updated = db.updateAcceptanceCriterion(created.id, {
      text: 'reworded',
      status: 'modified',
      originalText: 'original',
      modificationJustification: 'clearer',
    });

    expect(updated).toMatchObject({
      id: created.id,
      text: 'reworded',
      status: 'modified',
      originalText: 'original',
      modificationJustification: 'clearer',
    });
  });

  it('deletes a criterion and keeps the remaining positions compact', () => {
    const item = db.create({ title: 'Owner' });
    const a = db.addAcceptanceCriterion({ workItemId: item.id, text: 'a' })!;
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'b' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'c' });

    expect(db.deleteAcceptanceCriterion(a.id)).toBe(true);
    expect(db.getAcceptanceCriterion(a.id)).toBeNull();
    expect(db.getAcceptanceCriteria(item.id).map((c) => [c.text, c.position])).toEqual([
      ['b', 0],
      ['c', 1],
    ]);
    expect(db.deleteAcceptanceCriterion(a.id)).toBe(false);
  });

  it('returns null when adding to an unknown work item and rejects blank text', () => {
    expect(db.addAcceptanceCriterion({ workItemId: 'TEST-NOPE', text: 'x' })).toBeNull();
    const item = db.create({ title: 'Owner' });
    expect(() => db.addAcceptanceCriterion({ workItemId: item.id, text: '   ' })).toThrow(
      /text is required/,
    );
  });

  it('searches criterion text', () => {
    const item = db.create({ title: 'Owner' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'round-trip through JSONL' });
    db.addAcceptanceCriterion({ workItemId: item.id, text: 'unrelated row' });

    expect(db.searchAcceptanceCriteria('jsonl').map((c) => c.text)).toEqual([
      'round-trip through JSONL',
    ]);
    expect(db.searchAcceptanceCriteria('   ')).toEqual([]);
  });
});

describe('acceptance criterion id namespace', () => {
  it('generates <prefix>-A<unique> ids that collide with neither items nor comments', () => {
    const item = db.create({ title: 'Owner' });
    const comment = db.createComment({ workItemId: item.id, author: 'a', comment: 'hi' })!;
    const first = db.addAcceptanceCriterion({ workItemId: item.id, text: 'one' })!;
    const second = db.addAcceptanceCriterion({ workItemId: item.id, text: 'two' })!;

    for (const id of [first.id, second.id]) {
      expect(id.startsWith('TEST-A')).toBe(true);
      expect(id).not.toBe(item.id);
      expect(id).not.toBe(comment.id);
      expect(id).not.toMatch(/^TEST-C/);
    }
    expect(first.id).not.toBe(second.id);
  });
});

describe('acceptance criterion read-cache invalidation', () => {
  it('bumps the injected read cache on every single-row AC write', () => {
    const invalidateReadCache = vi.fn();
    const svc = { invalidateReadCache };
    const withCache = new SharedWorklogDatabase(
      'TEST',
      join(tempDir, 'cache.db'),
      join(tempDir, 'cache.jsonl'),
      true,
      false,
      undefined,
      svc as unknown as WorklogDatabaseServices,
    );
    try {
      const item = withCache.create({ title: 'Owner' });
      const created = withCache.addAcceptanceCriterion({ workItemId: item.id, text: 'x' })!;
      expect(invalidateReadCache).toHaveBeenCalledTimes(1);

      withCache.updateAcceptanceCriterion(created.id, { status: 'met' });
      expect(invalidateReadCache).toHaveBeenCalledTimes(2);

      withCache.deleteAcceptanceCriterion(created.id);
      expect(invalidateReadCache).toHaveBeenCalledTimes(3);
    } finally {
      withCache.close();
    }
  });

  it('does not bump the counter for a bulk sync persist (the command owns it)', () => {
    const invalidateReadCache = vi.fn();
    const withCache = new SharedWorklogDatabase(
      'TEST',
      join(tempDir, 'bulk.db'),
      join(tempDir, 'bulk.jsonl'),
      true,
      false,
      undefined,
      { invalidateReadCache } as unknown as WorklogDatabaseServices,
    );
    try {
      const item = withCache.create({ title: 'Owner' });
      withCache.importAcceptanceCriteria([
        criterion({ id: 'TEST-A1', workItemId: item.id, position: 0 }),
      ]);
      withCache.upsertAcceptanceCriteria([
        criterion({ id: 'TEST-A1', workItemId: item.id, position: 0, text: 'changed' }),
      ]);
      expect(invalidateReadCache).not.toHaveBeenCalled();
    } finally {
      withCache.close();
    }
  });
});

describe('acceptance criteria delta export', () => {
  it('carries the complete criterion set of every dirty item only', async () => {
    const { service, calls } = makeJsonlService();
    const synced = new SharedWorklogDatabase(
      'TEST',
      join(tempDir, 'delta.db'),
      join(tempDir, 'delta.jsonl'),
      true,
      false,
      undefined,
      service,
    );
    try {
      synced.import([
        makeItem({ id: 'TEST-1', updatedAt: '2020-01-01T00:00:00.000Z' }),
        makeItem({ id: 'TEST-2', updatedAt: '2020-01-01T00:00:00.000Z' }),
      ]);
      // Bulk import does not stamp recency, so both items are clean vs. the
      // watermark below.
      synced.importAcceptanceCriteria([
        criterion({ id: 'TEST-A1', workItemId: 'TEST-1', position: 0, text: 'one' }),
        criterion({ id: 'TEST-A2', workItemId: 'TEST-2', position: 0, text: 'two' }),
      ]);

      await synced.exportForSync({ mode: 'delta', since: { workitems: '2021-01-01T00:00:00.000Z' } });
      expect(calls[0].items).toHaveLength(0);
      expect(calls[0].acceptanceCriteria).toEqual([]);

      // A single-row add stamps the owning item, so the item and its complete
      // criterion set become part of the delta.
      synced.addAcceptanceCriterion({ workItemId: 'TEST-1', text: 'one-b' });
      await synced.exportForSync({ mode: 'delta', since: { workitems: '2021-01-01T00:00:00.000Z' } });

      expect(calls[1].items.map((i) => i.id)).toEqual(['TEST-1']);
      expect(calls[1].acceptanceCriteria?.map((c) => c.text).sort()).toEqual(['one', 'one-b']);
      expect(calls[1].acceptanceCriteria?.every((c) => c.workItemId === 'TEST-1')).toBe(true);
    } finally {
      synced.close();
    }
  });
});
