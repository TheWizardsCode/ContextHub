/**
 * CLI rejection of cycle-forming `parentId` assignments
 * (WL-0MXROR52A008O04A).
 *
 * `wl update --parent` and `wl create --parent` must refuse any parent
 * assignment that would place a work item in a parent cycle — a self-parent
 * (`parentId === id`) or a parent that is a descendant of the item — with a
 * clear error and a non-zero exit, while detaching (`--parent null`) and
 * legitimate re-parenting keep working.
 *
 * The validation itself lives at the database write path
 * (`packages/shared/src/database/work-items.ts`); these tests pin the
 * user-facing CLI behaviour on a real temporary store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import Database from 'better-sqlite3';
import { WorklogDatabase } from '../../packages/shared/src/database.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { runCliProcess } from './cli-bundle.js';

interface StoreFixture {
  worklogDir: string;
  dbPath: string;
  jsonlPath: string;
  aId: string;
  bId: string;
  cId: string;
}

/** A → B → C chain in a real, CLI-readable temporary store. */
function seedChain(tempDir: string): StoreFixture {
  writeConfig(tempDir, 'Parent Cycle Fixture', 'TEST');
  writeInitSemaphore(tempDir);
  const worklogDir = path.join(tempDir, '.worklog');
  const dbPath = path.join(worklogDir, 'worklog.db');
  const jsonlPath = path.join(worklogDir, 'worklog-data.jsonl');
  const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
  const a = db.create({ title: 'Root A', priority: 'low', status: 'open' });
  const b = db.create({ title: 'Child B', priority: 'low', status: 'open', parentId: a.id });
  const c = db.create({ title: 'Grandchild C', priority: 'low', status: 'open', parentId: b.id });
  db.close();
  return { worklogDir, dbPath, jsonlPath, aId: a.id, bId: b.id, cId: c.id };
}

/** Force a corrupt `parentId` through raw SQL (bypasses the write-path guard). */
function forceParentId(dbPath: string, itemId: string, parentId: string | null): void {
  const raw = new Database(dbPath);
  try {
    raw.prepare('UPDATE workitems SET parentId = ? WHERE id = ?').run(parentId, itemId);
  } finally {
    raw.close();
  }
}

describe('wl CLI rejects cyclic parent assignments (WL-0MXROR52A008O04A)', () => {
  let tempDir: string;
  let fixture: StoreFixture;

  beforeEach(() => {
    tempDir = createTempDir();
    fixture = seedChain(tempDir);
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  function run(args: string[]) {
    return runCliProcess(
      ['--json', '--worklog-dir', fixture.worklogDir, ...args],
      { cwd: tempDir, encoding: 'utf-8' },
    );
  }

  function parentIdOf(id: string): string | null {
    const res = run(['show', id]);
    expect(res.status).toBe(0);
    return JSON.parse(res.stdout).workItem.parentId ?? null;
  }

  it('wl update --parent rejects a self-parent with a clear error and non-zero exit', () => {
    const res = run(['update', fixture.aId, '--parent', fixture.aId]);

    expect(res.status).not.toBe(0);
    // Per-id errors are part of the `wl update` JSON result on stdout.
    const err = JSON.parse(res.stdout);
    expect(err.success).toBe(false);
    expect(err.error).toBe('parent-cycle');
    expect(err.message).toMatch(/parent cycle/i);
    expect(parentIdOf(fixture.aId)).toBeNull();
  });

  it('wl update --parent rejects reparenting an item under its own descendant', () => {
    const res = run(['update', fixture.aId, '--parent', fixture.cId]);

    expect(res.status).not.toBe(0);
    const err = JSON.parse(res.stdout);
    expect(err.success).toBe(false);
    expect(err.error).toBe('parent-cycle');
    expect(err.message).toMatch(/parent cycle/i);
    expect(parentIdOf(fixture.aId)).toBeNull();
    expect(parentIdOf(fixture.cId)).toBe(fixture.bId);
  });

  it('wl update --parent null (detach) still succeeds', () => {
    const res = run(['update', fixture.cId, '--parent', 'null']);

    expect(res.status, res.stderr).toBe(0);
    expect(parentIdOf(fixture.cId)).toBeNull();
  });

  it('wl update --parent still allows legitimate re-parenting', () => {
    const res = run(['update', fixture.cId, '--parent', fixture.aId]);

    expect(res.status, res.stderr).toBe(0);
    expect(parentIdOf(fixture.cId)).toBe(fixture.aId);
  });

  it('wl create --parent rejects attaching to a parent whose ancestor chain is already cyclic', () => {
    forceParentId(fixture.dbPath, fixture.aId, fixture.aId);

    const res = run([
      'create',
      '-t',
      'New child of corrupt parent',
      '--parent',
      fixture.aId,
    ]);

    expect(res.status).not.toBe(0);
    const err = JSON.parse(res.stderr);
    expect(err.success).toBe(false);
    expect(err.error).toBe('parent-cycle');
    expect(err.message).toMatch(/parent cycle/i);

    const raw = new Database(fixture.dbPath);
    try {
      const row = raw
        .prepare('SELECT COUNT(*) AS n FROM workitems WHERE title = ?')
        .get('New child of corrupt parent') as { n: number };
      expect(row.n).toBe(0);
    } finally {
      raw.close();
    }
  });

  it('prints a clear plain-text error (non-JSON mode) and exits non-zero', () => {
    const res = runCliProcess(
      ['--worklog-dir', fixture.worklogDir, 'update', fixture.aId, '--parent', fixture.aId],
      { cwd: tempDir, encoding: 'utf-8' },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toMatch(/parent cycle/i);
  });
});
