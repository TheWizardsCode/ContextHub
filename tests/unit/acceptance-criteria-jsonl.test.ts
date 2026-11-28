/**
 * Acceptance-criteria JSONL round-trip and ordering
 * (WL-0MWXJGXSM009QA25, parent WL-0MWXBHODR002ZLJG).
 *
 * Pins AC1/AC4: `acceptance_criterion` records are a first-class JSONL record
 * type; a full export → import into an empty store reproduces every row
 * exactly (text, status, ordering and the modified-provenance fields); records
 * are emitted in a deterministic owning-item-then-position order; and a parser
 * that only knows the legacy `workitem`/`comment`/`audit_result` types skips the
 * new type without error.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { WorklogDatabase } from '../../src/database.js';
import type { AcceptanceCriterion } from '../../src/types.js';
import { exportToJsonl, importFromJsonlContent } from '../../src/jsonl.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempJsonlPath,
  createTempDbPath,
} from '../test-utils.js';

function readRecords(filePath: string): any[] {
  return fs
    .readFileSync(filePath, 'utf-8')
    .split('\n')
    .filter((line) => line.trim() !== '')
    .map((line) => JSON.parse(line));
}

describe('acceptance criteria JSONL round-trip', () => {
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

  function seedCriteria(itemId: string): AcceptanceCriterion[] {
    db.addAcceptanceCriterion({ workItemId: itemId, text: 'first', status: 'met' });
    db.addAcceptanceCriterion({ workItemId: itemId, text: 'second', status: 'unmet' });
    const second = db.getAcceptanceCriteria(itemId)[1];
    db.updateAcceptanceCriterion(second.id, {
      text: 'second, reworded',
      status: 'modified',
      originalText: 'second',
      modificationJustification: 'clarified the wording',
    });
    return db.getAcceptanceCriteria(itemId);
  }

  it('reproduces every row exactly after a full export → import into an empty store', () => {
    const item = db.create({ title: 'AC owner' });
    const expected = seedCriteria(item.id);
    // An item with no criteria must round-trip as "no rows", not a phantom.
    db.create({ title: 'No criteria owner' });

    exportToJsonl(
      db.getAll(),
      db.getAllComments(),
      jsonlPath,
      db.getAllDependencyEdges(),
      [],
      'full',
      db.getAllAcceptanceCriteria(),
    );

    const records = readRecords(jsonlPath);
    const acRecords = records.filter((record) => record.type === 'acceptance_criterion');
    expect(acRecords).toHaveLength(expected.length);

    const parsed = importFromJsonlContent(fs.readFileSync(jsonlPath, 'utf-8'));
    expect(parsed.acceptanceCriteria).toHaveLength(expected.length);

    const targetDir = createTempDir();
    const target = new WorklogDatabase(
      'TEST',
      createTempDbPath(targetDir),
      createTempJsonlPath(targetDir),
      false,
      false,
    );
    try {
      target.import(parsed.items, parsed.dependencyEdges, parsed.auditResults);
      target.importAcceptanceCriteria(parsed.acceptanceCriteria);

      const imported = target.getAcceptanceCriteria(item.id);
      expect(imported).toEqual(expected);
      // Field-identical, including the modified-provenance columns.
      expect(imported.map((criterion) => criterion.id)).toEqual(
        expected.map((criterion) => criterion.id),
      );
      expect(imported.map((criterion) => criterion.position)).toEqual([0, 1]);
      expect(imported[1].text).toBe('second, reworded');
      expect(imported[1].status).toBe('modified');
      expect(imported[1].originalText).toBe('second');
      expect(imported[1].modificationJustification).toBe('clarified the wording');
    } finally {
      target.close();
      cleanupTempDir(targetDir);
    }
  });

  it('emits records in deterministic owning-item, then position order', () => {
    const earlier = db.create({ title: 'Earlier item' });
    const later = db.create({ title: 'Later item' });
    // Insert the lexicographically later item's criteria first, then the
    // earlier one's, and add them out of position order; the writer must
    // re-sort by owning item then position regardless of insertion order.
    db.addAcceptanceCriterion({ workItemId: later.id, text: 'lang', position: 0 });
    db.addAcceptanceCriterion({ workItemId: later.id, text: 'lad', position: 0 });
    db.addAcceptanceCriterion({ workItemId: earlier.id, text: 'eab', position: 0 });
    db.addAcceptanceCriterion({ workItemId: earlier.id, text: 'eaa', position: 0 });

    exportToJsonl(
      db.getAll(),
      db.getAllComments(),
      jsonlPath,
      db.getAllDependencyEdges(),
      [],
      'full',
      db.getAllAcceptanceCriteria(),
    );

    const acRecords = readRecords(jsonlPath).filter(
      (record) => record.type === 'acceptance_criterion',
    );
    const ordered = acRecords.map((record) => record.data as AcceptanceCriterion);

    expect(earlier.id.localeCompare(later.id)).toBeLessThan(0);
    // Owning item ascending; within an item, stated position ascending.
    expect(ordered.map((criterion) => criterion.workItemId)).toEqual([
      earlier.id,
      earlier.id,
      later.id,
      later.id,
    ]);
    expect(ordered.filter((criterion) => criterion.workItemId === earlier.id).map((c) => c.position)).toEqual([0, 1]);
    expect(ordered.filter((criterion) => criterion.workItemId === later.id).map((c) => c.position)).toEqual([0, 1]);
    // Editing the export order must be stable across repeated runs.
    const secondPath = createTempJsonlPath(tempDir);
    exportToJsonl(
      db.getAll(),
      db.getAllComments(),
      secondPath,
      db.getAllDependencyEdges(),
      [],
      'full',
      db.getAllAcceptanceCriteria(),
    );
    expect(fs.readFileSync(secondPath, 'utf-8')).toBe(fs.readFileSync(jsonlPath, 'utf-8'));
  });

  it('an old parser that only knows workitem/comment/audit_result skips the new type', () => {
    const item = db.create({ title: 'Owner' });
    seedCriteria(item.id);

    exportToJsonl(
      db.getAll(),
      db.getAllComments(),
      jsonlPath,
      db.getAllDependencyEdges(),
      [],
      'full',
      db.getAllAcceptanceCriteria(),
    );

    const legacySeen: string[] = [];
    for (const record of readRecords(jsonlPath)) {
      switch (record.type) {
        case 'workitem':
        case 'comment':
        case 'audit_result':
          legacySeen.push(record.type);
          break;
        default:
          // Unknown record type: an old parser ignores it rather than failing.
          break;
      }
    }
    expect(legacySeen).toContain('workitem');
    expect(legacySeen).not.toContain('acceptance_criterion');
  });

  it('a legacy file without criteria records imports with an empty criteria set', () => {
    const item = db.create({ title: 'Legacy' });
    exportToJsonl(db.getAll(), db.getAllComments(), jsonlPath);

    const parsed = importFromJsonlContent(fs.readFileSync(jsonlPath, 'utf-8'));
    expect(parsed.acceptanceCriteria).toEqual([]);
    expect(parsed.items.map((i) => i.id)).toEqual([item.id]);
  });
});
