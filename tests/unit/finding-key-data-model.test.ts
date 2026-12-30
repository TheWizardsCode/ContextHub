/**
 * `findingKey` data model — persistence, null/legacy back-compat, indexed
 * lookup and the additive migration paths
 * (WL-0MYA7R6O3005XA23, parent WL-0MY632TU8006N7W7, AC1/AC5).
 *
 * Contract pinned here for the sibling implementation items:
 *  - `WorklogDatabase.create({ findingKey })` / `update(id, { findingKey })`
 *    persist the value; `get()` / `wl show --json` return it;
 *  - an item created without the flag reads `findingKey` as `null`/absent;
 *  - `update(id, { findingKey: '' })` clears it to `null`;
 *  - title/description updates never touch an existing `findingKey`;
 *  - `VALID_FIELDS` / `pickFields` accept `findingKey`;
 *  - `db.list({ findingKey })` filters by exact key and
 *    `db.getByFindingKey(key)` returns the matching item(s) via the
 *    `idx_workitems_findingKey` index;
 *  - opening a pre-migration store adds the column additively without
 *    rewriting existing rows, and the `wl doctor upgrade` migration path adds
 *    the column + index too.
 *
 * Test-first: new-behaviour specs are RED-pinned with `it.fails` until the
 * schema/store/CLI children land; each implementation child flips the
 * applicable `it.fails(` -> `it(`. The schema and store specs are green; the
 * `wl show --json` CLI spec stays `it.fails` until the CLI child
 * (WL-0MYA7R9K1006P6UQ) lands. Legacy-compatibility specs that already
 * hold stay normal `it` so a regression is caught immediately.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import Database from 'better-sqlite3';
import { WorklogDatabase } from '../../src/database.js';
import { CURRENT_SCHEMA_VERSION, runMigrations } from '../../src/migrations/index.js';
import { SqlitePersistentStore } from '@worklog/shared/persistent-store';
import type { WorkItem } from '@worklog/shared/types';
import { VALID_FIELDS, pickFields } from '@worklog/shared/fields';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from '../cli/cli-helpers.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempJsonlPath,
  createTempDbPath,
} from '../test-utils.js';

const KEY = 'complexity:src/app/foo.ts';
const KEY_DIGEST = 'complexity:src/app/foo.ts:a1b2c3d4';

/** Collect migration output without polluting the test report. */
function silentLogger(): { info: (s: string) => void; error: (s: string) => void } {
  return { info: () => {}, error: () => {} };
}

describe('findingKey data model', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;
  let previousCacheEnv: string | undefined;

  beforeEach(() => {
    // Raw SQL edits below simulate a pre-migration store; only uncached reads
    // observe those, so disable the read cache like a fresh `wl` process.
    previousCacheEnv = process.env.WL_CACHE_ENABLED;
    process.env.WL_CACHE_ENABLED = '0';
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, false, false);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
    if (previousCacheEnv === undefined) delete process.env.WL_CACHE_ENABLED;
    else process.env.WL_CACHE_ENABLED = previousCacheEnv;
  });

  /** Raw SQL read/write, bypassing the store's read-path mapping. */
  function raw<T>(fn: (conn: Database.Database) => T): T {
    const conn = new Database(dbPath);
    try {
      return fn(conn);
    } finally {
      conn.close();
    }
  }

  function hasFindingKeyColumn(): boolean {
    return raw((conn) =>
      (conn.prepare(`PRAGMA table_info('workitems')`).all() as Array<{ name: string }>).some(
        (column) => column.name === 'findingKey',
      ),
    );
  }

  function hasFindingKeyIndex(): boolean {
    return raw(
      (conn) =>
        (
          conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
            .all('idx_workitems_findingKey') as Array<{ name: string }>
        ).length > 0,
    );
  }

  /**
   * Simulate a store written before `findingKey` existed: drop any index and
   * the column itself, clear finding sentinels and rewind the recorded schema
   * version.
   */
  function rewindToPreFindingKeyStore(conn: Database.Database): void {
    const indexes = conn.prepare(`PRAGMA index_list('workitems')`).all() as Array<{ name: string }>;
    for (const idx of indexes) {
      const cols = conn.prepare(`PRAGMA index_info('${idx.name}')`).all() as Array<{
        name: string;
      }>;
      if (cols.some((c) => c.name === 'findingKey')) {
        conn.exec(`DROP INDEX IF EXISTS "${idx.name}"`);
      }
    }
    conn.exec('ALTER TABLE workitems DROP COLUMN findingKey');
    conn.prepare("DELETE FROM metadata WHERE lower(key) LIKE '%finding%'").run();
    conn.prepare("UPDATE metadata SET value = '11' WHERE key = 'schemaVersion'").run();
  }

  it('round-trips findingKey through create and get', () => {
    const item = db.create({ title: 'Keyed finding', findingKey: KEY } as any);

    expect((item as any).findingKey).toBe(KEY);
    expect((db.get(item.id) as any)?.findingKey).toBe(KEY);
  });

  it('creates an item without the flag with findingKey null/absent', () => {
    const item = db.create({ title: 'Legacy item' });

    expect((item as any).findingKey ?? null).toBeNull();
    expect((db.get(item.id) as any)?.findingKey ?? null).toBeNull();
  });

  it('round-trips findingKey through the persistent-store row mapping and reads legacy rows as absent', () => {
    const storeDbPath = path.join(tempDir, 'finding-key-store.db');
    const fixed = '2026-01-01T00:00:00.000Z';
    const base: WorkItem = {
      id: 'TEST-FK-KEYED',
      title: 'Stored finding',
      description: '',
      status: 'open',
      priority: 'medium',
      sortIndex: 0,
      parentId: null,
      createdAt: fixed,
      updatedAt: fixed,
      tags: [],
      assignee: '',
      stage: 'idea',
      issueType: '',
      createdBy: '',
      deletedBy: '',
      deleteReason: '',
      risk: '',
      effort: '',
    };

    const store = new SqlitePersistentStore(storeDbPath);
    try {
      store.saveWorkItem({ ...base, findingKey: KEY });
      store.saveWorkItem({ ...base, id: 'TEST-FK-LEGACY' });
    } finally {
      store.close();
    }

    const rawConn = new Database(storeDbPath);
    let storedValue: string | null | undefined;
    try {
      storedValue = (rawConn
        .prepare('SELECT findingKey FROM workitems WHERE id = ?')
        .get('TEST-FK-KEYED') as { findingKey: string | null } | undefined)?.findingKey;
    } finally {
      rawConn.close();
    }
    expect(storedValue).toBe(KEY);

    const reader = new SqlitePersistentStore(storeDbPath);
    try {
      expect(reader.getWorkItem('TEST-FK-KEYED')?.findingKey).toBe(KEY);
      expect(reader.getWorkItem('TEST-FK-LEGACY')?.findingKey ?? null).toBeNull();
    } finally {
      reader.close();
    }

    // A legacy row with SQL NULL in the additive column reads as null/absent.
    const nullConn = new Database(storeDbPath);
    try {
      nullConn.prepare('UPDATE workitems SET findingKey = NULL WHERE id = ?').run('TEST-FK-KEYED');
    } finally {
      nullConn.close();
    }
    const legacyReader = new SqlitePersistentStore(storeDbPath);
    try {
      expect(legacyReader.getWorkItem('TEST-FK-KEYED')?.findingKey ?? null).toBeNull();
    } finally {
      legacyReader.close();
    }
  });

  it('updates findingKey explicitly and clears it to null with an empty string', () => {
    const item = db.create({ title: 'Mutable finding' });

    const updated = db.update(item.id, { findingKey: KEY } as any);
    expect((updated as any)?.findingKey).toBe(KEY);
    expect((db.get(item.id) as any)?.findingKey).toBe(KEY);

    const cleared = db.update(item.id, { findingKey: '' } as any);
    expect((cleared as any)?.findingKey ?? null).toBeNull();
    expect((db.get(item.id) as any)?.findingKey ?? null).toBeNull();
  });

  it('leaves findingKey byte-identical across title and description updates', () => {
    const item = db.create({ title: 'Immutable finding', findingKey: KEY_DIGEST } as any);

    db.update(item.id, { title: 'Renamed finding' });
    db.update(item.id, { description: 'A completely replaced description.' });
    db.update(item.id, { title: 'Renamed again', description: 'Second rewrite.' });

    const stored = db.get(item.id) as any;
    expect(stored.title).toBe('Renamed again');
    expect(stored.description).toBe('Second rewrite.');
    expect(Buffer.from(stored.findingKey).equals(Buffer.from(KEY_DIGEST))).toBe(true);
  });

  it('exposes findingKey through VALID_FIELDS and pickFields', () => {
    expect(VALID_FIELDS).toContain('findingKey');

    const item = db.create({ title: 'Projected finding', findingKey: KEY } as any);
    const projected = pickFields(item, ['id', 'findingKey']);

    expect(projected).toEqual({ id: item.id, findingKey: KEY });
  });

  it('filters db.list by findingKey', () => {
    const keyed = db.create({ title: 'Keyed', findingKey: KEY } as any);
    db.create({ title: 'Unkeyed' });
    const other = db.create({ title: 'Other keyed', findingKey: KEY_DIGEST } as any);

    const matches = db.list({ findingKey: KEY } as any);
    expect(matches.map((item) => item.id)).toEqual([keyed.id]);
    expect(matches.map((item) => item.id)).not.toContain(other.id);
  });

  it('getByFindingKey returns matching items through idx_workitems_findingKey', () => {
    const first = db.create({ title: 'First keyed', findingKey: KEY } as any);
    const second = db.create({ title: 'Second keyed', findingKey: KEY } as any);
    const other = db.create({ title: 'Other keyed', findingKey: KEY_DIGEST } as any);

    const matches = (db as any).getByFindingKey(KEY);
    expect(Array.isArray(matches)).toBe(true);
    expect(matches.map((item: any) => item.id).sort()).toEqual([first.id, second.id].sort());
    expect(matches.map((item: any) => item.id)).not.toContain(other.id);

    const indexes = raw((conn) =>
      (conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'workitems'")
        .all() as Array<{ name: string }>).map((row) => row.name),
    );
    expect(indexes).toContain('idx_workitems_findingKey');

    const plan = raw((conn) =>
      (conn
        .prepare('EXPLAIN QUERY PLAN SELECT id FROM workitems WHERE findingKey = ?')
        .all(KEY) as Array<{ detail: string }>).map((row) => row.detail),
    );
    expect(plan.join(' | ')).toContain('idx_workitems_findingKey');
  });

  it('adds findingKey additively on store open, preserving every other column', () => {
    const created = db.create({
      title: 'Pre-migration finding',
      description: 'Original description',
      status: 'in-progress',
      priority: 'high',
      tags: ['finding-identity', 'worklog'],
      assignee: 'Implement (D)',
      stage: 'intake_complete',
      issueType: 'bug',
      createdBy: 'scanner',
      risk: 'High',
      effort: 'M',
      startOn: '2026-11-19T10:25:00.000Z',
      needsProducerReview: true,
    } as any);
    db.close();

    raw((conn) => rewindToPreFindingKeyStore(conn));
    expect(
      raw((conn) =>
        (conn.prepare(`PRAGMA table_info('workitems')`).all() as Array<{ name: string }>).some(
          (column) => column.name === 'findingKey',
        ),
      ),
    ).toBe(false);

    // Opening the store repairs the additive column.
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, false, false);
    expect(hasFindingKeyColumn()).toBe(true);
    expect(hasFindingKeyIndex()).toBe(true);
    expect(
      raw(
        (conn) =>
          (conn
            .prepare("SELECT value FROM metadata WHERE key = 'findingKey_added'")
            .get() as { value?: string } | undefined)?.value,
      ),
    ).toBe('1');

    const reloaded = db.get(created.id) as any;
    expect(reloaded).toBeTruthy();
    expect(reloaded.findingKey ?? null).toBeNull();
    // Every other stored column is intact — the repair never rewrites rows.
    expect(reloaded.title).toBe('Pre-migration finding');
    expect(reloaded.description).toBe('Original description');
    expect(reloaded.status).toBe('in-progress');
    expect(reloaded.priority).toBe('high');
    expect(reloaded.tags).toEqual(['finding-identity', 'worklog']);
    expect(reloaded.assignee).toBe('Implement (D)');
    expect(reloaded.stage).toBe('intake_complete');
    expect(reloaded.issueType).toBe('bug');
    expect(reloaded.createdBy).toBe('scanner');
    expect(reloaded.risk).toBe('High');
    expect(reloaded.effort).toBe('M');
    expect(reloaded.startOn).toBe('2026-11-19T10:25:00.000Z');
    expect(reloaded.needsProducerReview).toBe(true);
    expect(reloaded.createdAt).toBe(created.createdAt);
    expect(reloaded.updatedAt).toBe(created.updatedAt);
  });

  it('adds findingKey and its index via the wl doctor upgrade migration path', () => {
    const created = db.create({
      title: 'Doctor-migrated finding',
      description: 'Kept intact',
      tags: ['finding-identity'],
      startOn: '2026-11-19T10:25:00.000Z',
    } as any);
    db.close();

    raw((conn) => rewindToPreFindingKeyStore(conn));
    // Exercise the doctor migration path alone (no store-open repair first).
    runMigrations({ confirm: true, logger: silentLogger() }, dbPath);

    expect(hasFindingKeyColumn()).toBe(true);
    const indexPresent = raw((conn) =>
      (conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = ?")
        .all('idx_workitems_findingKey') as Array<{ name: string }>).length > 0,
    );
    expect(indexPresent).toBe(true);
    const schemaVersion = raw((conn) =>
      (conn.prepare("SELECT value FROM metadata WHERE key = 'schemaVersion'").get() as any)?.value,
    );
    expect(schemaVersion).toBe(CURRENT_SCHEMA_VERSION);

    db = new WorklogDatabase('TEST', dbPath, jsonlPath, false, false);
    const reloaded = db.get(created.id) as any;
    expect(reloaded).toBeTruthy();
    expect(reloaded.title).toBe('Doctor-migrated finding');
    expect(reloaded.description).toBe('Kept intact');
    expect(reloaded.tags).toEqual(['finding-identity']);
    expect(reloaded.startOn).toBe('2026-11-19T10:25:00.000Z');
    expect(reloaded.findingKey ?? null).toBeNull();
  });
});

describe('findingKey on wl show --json', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Finding key data model', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it.fails('returns findingKey from wl show --json for a created item', async () => {
    const created = JSON.parse(
      (await execAsync(
        `tsx ${cliPath} --json create -t "Keyed finding" --finding-key "${KEY}"`,
      )).stdout,
    );
    expect(created.success).toBe(true);
    expect(created.workItem.findingKey).toBe(KEY);

    const shown = JSON.parse(
      (await execAsync(`tsx ${cliPath} --json show ${created.workItem.id}`)).stdout,
    );
    expect(shown.success).toBe(true);
    expect(shown.workItem.findingKey).toBe(KEY);
  });
});
