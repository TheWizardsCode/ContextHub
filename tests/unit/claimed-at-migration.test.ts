/**
 * `claimedAt` column + back-fill migration — `20270101-add-claimed-at`
 * (WL-0MYBS242M0032F04, parent WL-0MYBQOZ5C008XCM4).
 *
 * Covers the migration half of AC6: the migration is listed by
 * `wl doctor upgrade` for a store that predates the column, it adds
 * `workitems.claimedAt`, it back-fills `claimedAt = max(activityAt, updatedAt)`
 * on already-assigned rows while leaving unassigned rows null, and
 * **re-running it is a no-op** — an existing claim instant is never
 * overwritten. The back-fill procedure is documented in
 * `docs/migrations/claimed_at.md`.
 *
 * `createPriorStore()` reproduces the shape of a real store at the prior
 * schema version: the `workitems` table without `claimedAt`, whose rows are
 * all legacy.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import {
  CURRENT_SCHEMA_VERSION,
  listPendingMigrations,
  runMigrations,
  MIGRATION_CATALOG,
} from '../../src/migrations/index.js';

/** Id of the migration under test. */
const MIGRATION_ID = '20270101-add-claimed-at';

describe('claimedAt migration', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = path.join(tempDir, 'worklog.db');
    createPriorStore(dbPath);
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  /** Execute against the store under test. */
  function withDb<T>(fn: (db: Database.Database) => T): T {
    const db = new Database(dbPath);
    try {
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** All workitem rows, ordered by id, read straight from SQLite. */
  function storedRows(): Array<{ id: string; assignee: string; claimedAt: string | null }> {
    return withDb((db) =>
      db.prepare('SELECT id, assignee, claimedAt FROM workitems ORDER BY id').all() as Array<{
        id: string;
        assignee: string;
        claimedAt: string | null;
      }>,
    );
  }

  function metadata(key: string): string | null {
    return withDb((db) => {
      const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as
        | { value?: string }
        | undefined;
      return row?.value ?? null;
    });
  }

  function claimedAtColumnPresent(): boolean {
    return withDb((db) =>
      (db.prepare(`PRAGMA table_info('workitems')`).all() as Array<{ name: string }>).some(
        (column) => String(column.name) === 'claimedAt',
      ),
    );
  }

  it('is registered in the migration catalog and listed as pending for a pre-claimedAt store', () => {
    expect(MIGRATION_CATALOG.some((entry) => entry.id === MIGRATION_ID)).toBe(true);
    expect(listPendingMigrations(dbPath).map((migration) => migration.id)).toContain(MIGRATION_ID);
  });

  it('is documented', () => {
    // The migration note is part of the deliverable (AC: "the back-fill
    // procedure is documented"), so a missing file fails the suite.
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const doc = path.join(repoRoot, 'docs', 'migrations', 'claimed_at.md');
    expect(fs.existsSync(doc)).toBe(true);
    const content = fs.readFileSync(doc, 'utf-8');
    expect(content).toContain(MIGRATION_ID);
    expect(content).toContain('claimedAt = max(activityAt, updatedAt)');
  });

  it('adds the column and back-fills claimedAt = max(activityAt, updatedAt) on assigned rows only', () => {
    expect(claimedAtColumnPresent()).toBe(false);

    const { applied } = runMigrations({ confirm: true, logger: silentLogger() }, dbPath);

    expect(applied.map((migration) => migration.id)).toContain(MIGRATION_ID);
    expect(claimedAtColumnPresent()).toBe(true);

    const rows = storedRows();
    const byId = Object.fromEntries(rows.map((row) => [row.id, row]));

    // TEST-A: assigned, activityAt (10:00) is later than updatedAt (08:00)
    // -> claimedAt takes the later activity stamp.
    expect(byId['TEST-A'].claimedAt).toBe('2026-12-30T10:00:00.000Z');
    // TEST-B: assigned, updatedAt (09:00) is later than activityAt (07:00)
    // -> claimedAt takes updatedAt.
    expect(byId['TEST-B'].claimedAt).toBe('2026-12-30T09:00:00.000Z');
    // TEST-C: assigned, no activityAt at all -> claimedAt falls back to updatedAt.
    expect(byId['TEST-C'].claimedAt).toBe('2026-12-29T09:00:00.000Z');
    // TEST-D: unassigned -> claimedAt stays NULL.
    expect(byId['TEST-D'].claimedAt).toBeNull();

    expect(metadata('claimedAt_added')).toBe('1');
    expect(metadata('claimedAt_backfilled')).toBe('1');
    expect(metadata('schemaVersion')).toBe(CURRENT_SCHEMA_VERSION);
  });

  it('is idempotent: re-running changes nothing and never overwrites an existing claim instant', () => {
    runMigrations({ confirm: true, logger: silentLogger() }, dbPath);
    // A claim is re-stamped after the migration has run.
    const restamped = '2027-01-02T10:25:00.000Z';
    withDb((db) => {
      db.prepare('UPDATE workitems SET claimedAt = ? WHERE id = ?').run(restamped, 'TEST-A');
    });

    expect(listPendingMigrations(dbPath).map((migration) => migration.id)).not.toContain(
      MIGRATION_ID,
    );

    const second = runMigrations({ confirm: true, logger: silentLogger() }, dbPath);

    expect(second.applied.map((migration) => migration.id)).not.toContain(MIGRATION_ID);
    const byId = Object.fromEntries(storedRows().map((row) => [row.id, row]));
    expect(byId['TEST-A'].claimedAt).toBe(restamped);
    expect(byId['TEST-D'].claimedAt).toBeNull();
  });

  it('stays pending when only the column was added by the additive store repair', () => {
    // The persistent store adds a missing column on open (recording
    // `claimedAt_added`) but never back-fills. Keying the pending check on the
    // column would silently retire the back-fill; keying it on the back-fill
    // sentinel keeps the migration visible.
    withDb((db) => {
      db.exec('ALTER TABLE workitems ADD COLUMN claimedAt TEXT');
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
        'claimedAt_added',
        '1',
      );
    });

    expect(listPendingMigrations(dbPath).map((migration) => migration.id)).toContain(MIGRATION_ID);

    runMigrations({ confirm: true, logger: silentLogger() }, dbPath);

    const rows = storedRows();
    expect(rows.filter((row) => row.assignee !== '').every((row) => row.claimedAt !== null)).toBe(
      true,
    );
    expect(metadata('claimedAt_backfilled')).toBe('1');
  });
});

/** Collect migration output without polluting the test report. */
function silentLogger(): { info: (s: string) => void; error: (s: string) => void } {
  return { info: () => {}, error: () => {} };
}

/**
 * Create a prior-schema store: `workitems` without `claimedAt`, four legacy
 * rows exercising the back-fill branches (activityAt later, updatedAt later,
 * no activityAt, unassigned).
 */
function createPriorStore(dbPath: string): void {
  const db = new Database(dbPath);
  try {
    db.exec(`
      CREATE TABLE metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
      CREATE TABLE workitems (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        description TEXT NOT NULL,
        status TEXT NOT NULL,
        priority TEXT NOT NULL,
        sortIndex INTEGER NOT NULL DEFAULT 0,
        parentId TEXT,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        activityAt TEXT,
        startOn TEXT,
        findingKey TEXT,
        tags TEXT NOT NULL,
        assignee TEXT NOT NULL,
        stage TEXT NOT NULL,
        issueType TEXT NOT NULL,
        createdBy TEXT NOT NULL,
        deletedBy TEXT NOT NULL,
        deleteReason TEXT NOT NULL,
        risk TEXT NOT NULL,
        effort TEXT NOT NULL,
        githubIssueNumber INTEGER,
        githubIssueId INTEGER,
        githubIssueUpdatedAt TEXT,
        needsProducerReview INTEGER NOT NULL DEFAULT 0,
        auditWaiver TEXT
      );
      INSERT OR REPLACE INTO metadata (key, value) VALUES ('schemaVersion', '12');
    `);
    const insert = db.prepare(`
      INSERT INTO workitems (
        id, title, description, status, priority, sortIndex, parentId,
        createdAt, updatedAt, activityAt, startOn, findingKey, tags, assignee,
        stage, issueType, createdBy, deletedBy, deleteReason, risk, effort
      ) VALUES (?, ?, '', 'open', 'medium', 0, NULL, ?, ?, ?, ?, NULL, '[]', ?, 'idea', '', '', '', '', '', '')
    `);
    // Assigned: activityAt (10:00) later than updatedAt (08:00).
    insert.run(
      'TEST-A',
      'Item A',
      '2026-12-30T00:00:00.000Z',
      '2026-12-30T08:00:00.000Z',
      '2026-12-30T10:00:00.000Z',
      '2026-12-30T00:00:00.000Z',
      'Map',
    );
    // Assigned: updatedAt (09:00) later than activityAt (07:00).
    insert.run(
      'TEST-B',
      'Item B',
      '2026-12-30T00:00:00.000Z',
      '2026-12-30T09:00:00.000Z',
      '2026-12-30T07:00:00.000Z',
      '2026-12-30T00:00:00.000Z',
      'Rg',
    );
    // Assigned: no activityAt at all.
    insert.run(
      'TEST-C',
      'Item C',
      '2026-12-29T00:00:00.000Z',
      '2026-12-29T09:00:00.000Z',
      null,
      '2026-12-29T00:00:00.000Z',
      'Map',
    );
    // Unassigned: claimedAt must stay NULL.
    insert.run(
      'TEST-D',
      'Item D',
      '2026-12-28T00:00:00.000Z',
      '2026-12-28T08:00:00.000Z',
      '2026-12-28T08:00:00.000Z',
      '2026-12-28T00:00:00.000Z',
      '',
    );
  } finally {
    db.close();
  }
}