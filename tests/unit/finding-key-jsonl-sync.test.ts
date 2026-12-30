/**
 * `findingKey` JSONL export/import, import delta and two-way sync merge
 * (WL-0MYA7R6O3005XA23, parent WL-0MY632TU8006N7W7, AC5).
 *
 * Pins the round-trip half of the field:
 *  - export → import preserves `findingKey` byte for byte;
 *  - a legacy record without the field imports with `findingKey` null/absent;
 *  - a `findingKey`-only edit is a real edit (propagates through import and
 *    the sync merge, and bumps `updatedAt` on import);
 *  - an absent value versus an explicit `null` does NOT read as a change
 *    (no legacy re-stamp churn).
 *
 * Test-first: new-behaviour specs are RED-pinned with `it.fails` until the
 * schema/store items land; the compatibility specs that already hold stay
 * normal `it` so a regression is caught immediately.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { WorklogDatabase } from '../../src/database.js';
import type { WorkItem } from '../../src/types.js';
import { exportToJsonl, importFromJsonlContent } from '../../src/jsonl.js';
import { mergeWorkItems } from '../../src/sync.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempJsonlPath,
  createTempDbPath,
} from '../test-utils.js';

const KEY = 'complexity:src/app/foo.ts';
const KEY_ALT = 'complexity:src/app/bar.ts';
/** A fixed past instant so an import timestamp bump is unambiguous. */
const FIXED_TS = '2020-01-01T00:00:00.000Z';

type KeyedItem = WorkItem & { findingKey?: string | null };

/**
 * Build a complete stored work item. When `findingKey` is present in
 * `overrides` (even as `null`), it is set explicitly; otherwise the property
 * is omitted entirely (the legacy shape).
 */
function makeItem(overrides: Partial<KeyedItem> & { id: string }): KeyedItem {
  const { findingKey, ...rest } = overrides;
  const item: KeyedItem = {
    id: overrides.id,
    title: `Item ${overrides.id}`,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
    tags: [],
    assignee: '',
    stage: 'idea',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    ...rest,
  };
  if (Object.prototype.hasOwnProperty.call(overrides, 'findingKey')) {
    item.findingKey = findingKey;
  }
  return item;
}

/** Parse an exported JSONL file into its `workitem` records. */
function readExportedItems(filePath: string): KeyedItem[] {
  return fs
    .readFileSync(filePath, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line))
    .filter((record) => record.type === 'workitem')
    .map((record) => record.data as KeyedItem);
}

describe('findingKey JSONL export/import', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, false, false);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  it.fails('exports findingKey and round-trips it unchanged through import', () => {
    const keyed = db.create({ title: 'Keyed finding', findingKey: KEY } as any);
    const exportPath = createTempJsonlPath(tempDir);

    exportToJsonl(db.getAll(), [], exportPath, db.getAllDependencyEdges());
    const exported = readExportedItems(exportPath);
    expect(exported.find((item) => item.id === keyed.id)?.findingKey).toBe(KEY);

    const { items } = importFromJsonlContent(fs.readFileSync(exportPath, 'utf-8'));
    expect(items.find((item) => item.id === keyed.id)?.findingKey).toBe(KEY);
  });

  it('reads a legacy record without findingKey as null/absent after import', () => {
    const legacy = makeItem({ id: 'TEST-LEGACY' });
    const content = `${JSON.stringify({ type: 'workitem', data: legacy })}\n`;

    const { items } = importFromJsonlContent(content);

    expect(items).toHaveLength(1);
    expect((items[0] as KeyedItem).findingKey ?? null).toBeNull();
  });

  it.fails('propagates a findingKey-only edit through db.import', () => {
    const original = makeItem({ id: 'TEST-IMPORT', findingKey: null });
    db.import([original as WorkItem]);
    expect((db.get(original.id) as KeyedItem | null)?.findingKey ?? null).toBeNull();

    // Same content except the new findingKey and the same fixed updatedAt:
    // the comparator must treat it as a real edit and persist it.
    const edited = { ...original, findingKey: KEY };
    db.import([edited as WorkItem]);

    const stored = db.get(original.id) as KeyedItem;
    expect(stored.findingKey).toBe(KEY);
    // A genuine semantic edit bumps updatedAt (proves it is a real edit, not a
    // silently ignored field).
    expect(stored.updatedAt).not.toBe(FIXED_TS);
  });

  it('does not treat absent versus explicit null as a change on import', () => {
    const legacy = makeItem({ id: 'TEST-NULL' });
    db.import([legacy as WorkItem]);
    const before = db.get(legacy.id)!;
    expect(before.updatedAt).toBe(FIXED_TS);

    // Explicit null on the incoming copy must be equivalent to the legacy
    // absence: no re-stamp churn even with a later incoming updatedAt.
    const explicitNull = makeItem({
      id: 'TEST-NULL',
      findingKey: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    db.import([explicitNull as WorkItem]);

    expect(db.get(legacy.id)?.updatedAt).toBe(before.updatedAt);
  });
});

describe('findingKey two-way sync merge', () => {
  it.fails('propagates a newer remote findingKey-only edit', () => {
    const local = makeItem({
      id: 'TEST-SYNC',
      findingKey: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const remote = makeItem({
      id: 'TEST-SYNC',
      findingKey: KEY,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const { merged } = mergeWorkItems([local as WorkItem], [remote as WorkItem]);

    expect(merged).toHaveLength(1);
    expect((merged[0] as KeyedItem).findingKey).toBe(KEY);
    expect(merged[0].updatedAt).toBe(remote.updatedAt);
  });

  it.fails('resolves a same-timestamp findingKey divergence by strategy', () => {
    const local = makeItem({ id: 'TEST-TIE', findingKey: KEY });
    const remote = makeItem({ id: 'TEST-TIE', findingKey: KEY_ALT });

    const remoteWins = mergeWorkItems([local as WorkItem], [remote as WorkItem], {
      sameTimestampStrategy: 'remote',
    });
    expect((remoteWins.merged[0] as KeyedItem).findingKey).toBe(KEY_ALT);

    const localWins = mergeWorkItems([local as WorkItem], [remote as WorkItem], {
      sameTimestampStrategy: 'local',
    });
    expect((localWins.merged[0] as KeyedItem).findingKey).toBe(KEY);
  });

  it.fails('propagates a findingKey-only edit through merge, export and import', () => {
    const local = makeItem({
      id: 'TEST-ROUND',
      findingKey: null,
      updatedAt: '2026-01-01T00:00:00.000Z',
    });
    const remote = makeItem({
      id: 'TEST-ROUND',
      findingKey: KEY,
      updatedAt: '2026-01-02T00:00:00.000Z',
    });

    const { merged } = mergeWorkItems([local as WorkItem], [remote as WorkItem]);
    expect((merged[0] as KeyedItem).findingKey).toBe(KEY);

    const serialised = `${JSON.stringify({ type: 'workitem', data: merged[0] })}\n`;
    const { items } = importFromJsonlContent(serialised);
    expect((items[0] as KeyedItem).findingKey).toBe(KEY);
  });
});
