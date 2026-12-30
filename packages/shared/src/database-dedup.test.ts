/**
 * Tests for the `wl create` dedup guard query (WL-0MSTNG2QF0049B97).
 *
 * `WorklogDatabase.getRecentDuplicate()` finds the most recent non-terminal
 * work item whose title matches under case/whitespace normalization within
 * a recent time window. The `wl create` CLI uses it so that agent retries of
 * an identical create command become no-ops instead of producing
 * byte-identical twin items.
 *
 * All assertions go through the public API (`import`/`getRecentDuplicate`)
 * so the tests pin observable query behaviour, not implementation details.
 *
 * ## Identity-keyed dedupe contract (WL-0MY9AWD9T000NHYR)
 *
 * Test-first slice for parent WL-0MY632V5D0062V8D. The new-behaviour specs
 * below are **RED-pinned with `it.fails(...)`** (repo convention, cf.
 * `tests/unit/finding-key-data-model.test.ts`): they fail until the store
 * child (`WL-0MY9AWEOK00000HI`) lands, keeping the tree green for the finish
 * and dev-push gates. The implementation child flips `it.fails(` -> `it(`.
 *
 * Pinned store surface:
 *
 * - `db.findByFindingKey(key, prefix?)` -> `WorkItem | null`. Matches items
 *   in **every** status (open, blocked, in-progress, completed, deleted),
 *   scoped to ids starting `<prefix>-` (default: this database's prefix).
 *   Prefers the most recent non-deleted match over a deleted one; among the
 *   same class returns the newest by `createdAt`. Unknown/empty key -> null.
 *   NOTE: deliberately **not** the existing `db.getByFindingKey(key)` which
 *   returns `WorkItem[]` for the indexed `wl list --finding-key` filter
 *   (pinned by `tests/unit/finding-key-data-model.test.ts` and consumed by
 *   `src/commands/list.ts`); that array shape stays unchanged.
 * - `db.createWithDedupe(input, options?)` -> receipt
 *   `{ outcome: 'created' | 'reused' | 'duplicate-suppressed',
 *      workItem: WorkItem, duplicateOf?: string, matchedStatus?: WorkItemStatus }`
 *   with `options: { allowDuplicate?, dedupWindowMs?, prefix? }`. It runs the
 *   identity lookup, then the existing normalised-title guard, then the
 *   insert inside one `BEGIN IMMEDIATE` transaction (serialised across
 *   connections, so concurrent creates never mint twins).
 *
 * Run: npx vitest run packages/shared/src/database-dedup.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { WorklogDatabase, normalizeTitleForMatch } from './database.js';
import type { WorkItem, WorkItemStatus } from './types.js';

const NOW = Date.now();
const FIXED_TS = new Date(NOW).toISOString();
const FIVE_MINUTES = 5 * 60 * 1000;
/** A valid stable finding key (shape accepted by `parseFindingKeyOption`). */
const KEY = 'complexity:src/app/foo.ts';

/** Build a complete WorkItem with a fixed recent timestamp. */
function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'TEST-0001',
    title: 'Same Title',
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
    needsProducerReview: false,
    ...overrides,
  };
}

let tempDir: string;
let db: WorklogDatabase;

beforeEach(() => {
  tempDir = mkdtempSync(join(tmpdir(), 'wl-db-dedup-'));
  db = new WorklogDatabase('TEST', join(tempDir, 'worklog.db'), join(tempDir, 'data.jsonl'), true);
});

afterEach(() => {
  rmSync(tempDir, { recursive: true, force: true });
});

describe('normalizeTitleForMatch', () => {
  it('lowercases and strips all whitespace so title variants compare equal', () => {
    expect(normalizeTitleForMatch('Same Title')).toBe('sametitle');
    expect(normalizeTitleForMatch('same  title')).toBe('sametitle');
    expect(normalizeTitleForMatch(' same\t title \n')).toBe('sametitle');
    expect(normalizeTitleForMatch('')).toBe('');
  });
});

describe('WorklogDatabase.getRecentDuplicate', () => {
  it('returns a recent non-terminal item with a case/whitespace-normalized title match', () => {
    db.import([makeItem({ id: 'TEST-0001', title: 'Same Title' })]);
    expect(db.getRecentDuplicate('same  title', FIVE_MINUTES)?.id).toBe('TEST-0001');
  });

  it('returns null when no title matches', () => {
    db.import([makeItem({ id: 'TEST-0001', title: 'Other Title' })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('returns null when the only match is a completed (terminal) item', () => {
    db.import([makeItem({ id: 'TEST-0001', title: 'Same Title', status: 'completed' })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('returns null when the only match is a deleted (terminal) item', () => {
    db.import([makeItem({ id: 'TEST-0001', title: 'Same Title', status: 'deleted' })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('matches non-terminal in-progress and blocked items', () => {
    db.import([makeItem({ id: 'TEST-0001', title: 'In Progress Item', status: 'in-progress' })]);
    expect(db.getRecentDuplicate('In Progress Item', FIVE_MINUTES)?.id).toBe('TEST-0001');

    db.import([makeItem({ id: 'TEST-0002', title: 'Blocked Item', status: 'blocked' })]);
    expect(db.getRecentDuplicate('Blocked Item', FIVE_MINUTES)?.id).toBe('TEST-0002');
  });

  it('returns null when the match is older than the window', () => {
    const old = new Date(NOW - 10 * 60 * 1000).toISOString();
    db.import([makeItem({ id: 'TEST-0001', title: 'Same Title', createdAt: old })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('returns null when the match is exactly at the window cutoff', () => {
    const atCutoff = new Date(NOW - FIVE_MINUTES).toISOString();
    db.import([makeItem({ id: 'TEST-0001', title: 'Same Title', createdAt: atCutoff })]);
    // createdAt > cutoff is strictly greater — an item created exactly at the
    // cutoff (i.e. 5 minutes ago) is outside the window.
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('respects prefix scope: items under another prefix are not matched', () => {
    db.import([makeItem({ id: 'OTHER-0001', title: 'Same Title' })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)).toBeNull();
  });

  it('honours an explicit prefix override', () => {
    db.import([makeItem({ id: 'OTHER-0001', title: 'Same Title' })]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES, 'OTHER')?.id).toBe('OTHER-0001');
  });

  it('returns the newest matching item when several match', () => {
    db.import([
      makeItem({ id: 'TEST-0001', title: 'Same Title', createdAt: new Date(NOW - 60_000).toISOString() }),
      makeItem({ id: 'TEST-0002', title: 'same  title', createdAt: FIXED_TS }),
    ]);
    expect(db.getRecentDuplicate('Same Title', FIVE_MINUTES)?.id).toBe('TEST-0002');
  });
});

// ── Identity-keyed dedupe lookup (RED-pinned, WL-0MY9AWD9T000NHYR) ────────

describe('WorklogDatabase.findByFindingKey (status-agnostic identity lookup)', () => {
  const STATUSES: WorkItemStatus[] = ['open', 'blocked', 'in-progress', 'completed', 'deleted'];

  for (const status of STATUSES) {
    it.fails(`finds a ${status} item carrying the finding key`, () => {
      db.import([makeItem({ id: 'TEST-0001', status, findingKey: KEY })]);
      const match = (db as any).findByFindingKey(KEY);
      expect(match).not.toBeNull();
      expect(match.id).toBe('TEST-0001');
      expect(match.status).toBe(status);
    });
  }

  it.fails('returns null for an unknown finding key', () => {
    db.import([makeItem({ id: 'TEST-0001', findingKey: KEY })]);
    expect((db as any).findByFindingKey('complexity:src/app/unknown.ts')).toBeNull();
  });

  it.fails('returns null for an empty finding key', () => {
    db.import([makeItem({ id: 'TEST-0001', findingKey: KEY })]);
    expect((db as any).findByFindingKey('')).toBeNull();
  });

  it.fails('scopes the lookup to the database prefix by default', () => {
    db.import([makeItem({ id: 'OTHER-0001', findingKey: KEY })]);
    expect((db as any).findByFindingKey(KEY)).toBeNull();
  });

  it.fails('honours an explicit prefix override', () => {
    db.import([makeItem({ id: 'OTHER-0001', findingKey: KEY })]);
    expect((db as any).findByFindingKey(KEY, 'OTHER')?.id).toBe('OTHER-0001');
  });

  it.fails('prefers a non-deleted match over a newer deleted match', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        status: 'completed',
        findingKey: KEY,
        createdAt: new Date(NOW - 60_000).toISOString(),
      }),
      makeItem({ id: 'TEST-0002', status: 'deleted', findingKey: KEY, createdAt: FIXED_TS }),
    ]);
    expect((db as any).findByFindingKey(KEY)?.id).toBe('TEST-0001');
  });

  it.fails('returns the newest non-deleted match when several are live', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        status: 'open',
        findingKey: KEY,
        createdAt: new Date(NOW - 60_000).toISOString(),
      }),
      makeItem({ id: 'TEST-0002', status: 'in-progress', findingKey: KEY, createdAt: FIXED_TS }),
    ]);
    expect((db as any).findByFindingKey(KEY)?.id).toBe('TEST-0002');
  });

  it.fails('returns a deleted match when it is the only match', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        status: 'deleted',
        findingKey: KEY,
        createdAt: new Date(NOW - 60_000).toISOString(),
      }),
    ]);
    const match = (db as any).findByFindingKey(KEY);
    expect(match?.id).toBe('TEST-0001');
    expect(match?.status).toBe('deleted');
  });
});

// ── Atomic identity-first dedupe-and-create (RED-pinned) ──────────────────

interface SpawnedRun {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Spawn a tsx script and collect its exit code/output (killed after timeoutMs). */
function spawnTsx(tsxBin: string, args: string[], timeoutMs: number): Promise<SpawnedRun> {
  return new Promise((resolve) => {
    const child = spawn(tsxBin, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr: `${stderr}${err.message}` });
    });
  });
}

/**
 * Race `workers` separate processes, each opening its own SQLite connection
 * to the same store and calling `createWithDedupe` for the same finding key.
 * A barrier file releases all workers at once so the check-then-insert
 * windows overlap unless serialised by `BEGIN IMMEDIATE`.
 */
async function raceCreateWithDedupe(key: string, workers: number): Promise<SpawnedRun[]> {
  const sharedDatabaseSource = fileURLToPath(new URL('./database.ts', import.meta.url));
  const tsxBin = fileURLToPath(new URL('../../../node_modules/.bin/tsx', import.meta.url));
  const scriptPath = join(tempDir, 'race-create.mts');
  const goFile = join(tempDir, 'go');
  writeFileSync(
    scriptPath,
    [
      "import { existsSync, writeFileSync } from 'node:fs';",
      'const [dbPath, jsonlPath, key, goFile, readyFile, sharedDatabaseSource] = process.argv.slice(2);',
      "writeFileSync(readyFile, 'ready');",
      'while (!existsSync(goFile)) {',
      '  await new Promise((resolve) => setTimeout(resolve, 5));',
      '}',
      'const { WorklogDatabase } = await import(sharedDatabaseSource);',
      "const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true);",
      "const result = db.createWithDedupe({ title: 'Concurrent Finding', findingKey: key });",
      "console.log(JSON.stringify({ outcome: result.outcome, id: result.workItem.id }));",
      'db.close();',
      '',
    ].join('\n'),
    'utf8',
  );
  const dbPath = join(tempDir, 'worklog.db');
  const jsonlPath = join(tempDir, 'data.jsonl');
  const readyFiles = Array.from({ length: workers }, (_, i) => join(tempDir, `ready-${i}`));
  const runs = readyFiles.map((readyFile) =>
    spawnTsx(
      tsxBin,
      [scriptPath, dbPath, jsonlPath, key, goFile, readyFile, sharedDatabaseSource],
      20_000,
    ),
  );
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline && !readyFiles.every((file) => existsSync(file))) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  writeFileSync(goFile, 'go');
  return Promise.all(runs);
}

describe('WorklogDatabase.createWithDedupe (atomic identity-first create)', () => {
  it.fails('creates a new item when neither identity nor title matches', () => {
    const result = (db as any).createWithDedupe({ title: 'Fresh Finding', findingKey: KEY });
    expect(result.outcome).toBe('created');
    expect(result.workItem.title).toBe('Fresh Finding');
    expect(result.workItem.findingKey).toBe(KEY);
    expect(result.duplicateOf).toBeUndefined();
    expect(db.list({ findingKey: KEY })).toHaveLength(1);
  });

  it.fails('reuses a matching finding key without inserting a twin', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        title: 'Original Title',
        status: 'open',
        findingKey: KEY,
        createdAt: new Date(NOW - 10 * 60_000).toISOString(),
      }),
    ]);
    const result = (db as any).createWithDedupe({ title: 'Different Title', findingKey: KEY });
    expect(result.outcome).toBe('reused');
    expect(result.duplicateOf).toBe('TEST-0001');
    expect(result.matchedStatus).toBe('open');
    expect(result.workItem.id).toBe('TEST-0001');
    expect(db.getAll()).toHaveLength(1);
  });

  for (const status of ['open', 'blocked', 'in-progress', 'completed'] as WorkItemStatus[]) {
    it.fails(`reuses a ${status} identity match without inserting`, () => {
      db.import([
        makeItem({
          id: 'TEST-0001',
          title: 'Existing Finding',
          status,
          findingKey: KEY,
          createdAt: new Date(NOW - 10 * 60_000).toISOString(),
        }),
      ]);
      const result = (db as any).createWithDedupe({ title: 'Retry Title', findingKey: KEY });
      expect(result.outcome).toBe('reused');
      expect(result.duplicateOf).toBe('TEST-0001');
      expect(result.matchedStatus).toBe(status);
      expect(result.workItem.id).toBe('TEST-0001');
      expect(db.getAll()).toHaveLength(1);
    });
  }

  it.fails('suppresses a deleted identity match without inserting a twin', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        title: 'Deleted Finding',
        status: 'deleted',
        findingKey: KEY,
        createdAt: new Date(NOW - 10 * 60_000).toISOString(),
      }),
    ]);
    const result = (db as any).createWithDedupe({ title: 'Retry Title', findingKey: KEY });
    expect(result.outcome).toBe('duplicate-suppressed');
    expect(result.duplicateOf).toBe('TEST-0001');
    expect(result.matchedStatus).toBe('deleted');
    expect(result.workItem.id).toBe('TEST-0001');
    expect(db.getAll()).toHaveLength(1);
  });

  it.fails('creates deliberately when allowDuplicate is set', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        title: 'Same Finding',
        status: 'open',
        findingKey: KEY,
        createdAt: FIXED_TS,
      }),
    ]);
    const result = (db as any).createWithDedupe(
      { title: 'Same Finding', findingKey: KEY },
      { allowDuplicate: true },
    );
    expect(result.outcome).toBe('created');
    expect(result.workItem.id).not.toBe('TEST-0001');
    expect(db.getAll()).toHaveLength(2);
  });

  it.fails('prefers an identity match over a title match', () => {
    db.import([
      makeItem({
        id: 'TEST-0001',
        title: 'Shared Title',
        status: 'open',
        createdAt: new Date(NOW - 1_000).toISOString(),
      }),
      makeItem({
        id: 'TEST-0002',
        title: 'Other Title',
        status: 'open',
        findingKey: KEY,
        createdAt: new Date(NOW - 120_000).toISOString(),
      }),
    ]);
    const result = (db as any).createWithDedupe({ title: 'Shared Title', findingKey: KEY });
    expect(result.outcome).toBe('reused');
    expect(result.duplicateOf).toBe('TEST-0002');
    expect(result.workItem.id).toBe('TEST-0002');
    expect(db.getAll()).toHaveLength(2);
  });

  it.fails('keeps the title guard for creates without a finding key', () => {
    const first = (db as any).createWithDedupe({ title: 'Same Title' });
    expect(first.outcome).toBe('created');
    const second = (db as any).createWithDedupe({ title: 'same  title' });
    expect(second.outcome).toBe('reused');
    expect(second.duplicateOf).toBe(first.workItem.id);
    expect(second.matchedStatus).toBe('open');
    expect(db.getAll()).toHaveLength(1);
  });

  it.fails('scopes identity dedupe to the requested prefix', () => {
    db.import([makeItem({ id: 'OTHER-0001', title: 'Other Finding', findingKey: KEY })]);
    const created = (db as any).createWithDedupe({ title: 'Fresh Finding', findingKey: KEY });
    expect(created.outcome).toBe('created');
    expect(created.workItem.id.startsWith('TEST-')).toBe(true);
    const reused = (db as any).createWithDedupe(
      { title: 'Other Retry', findingKey: KEY },
      { prefix: 'OTHER' },
    );
    expect(reused.outcome).toBe('reused');
    expect(reused.duplicateOf).toBe('OTHER-0001');
    expect(db.getAll()).toHaveLength(2);
  });

  it.fails(
    'serialises concurrent creates so only one item is minted',
    async () => {
      const workers = 3;
      const runs = await raceCreateWithDedupe(KEY, workers);
      const failures = runs
        .filter((run) => run.code !== 0)
        .map((run) => run.stderr.trim() || run.stdout.trim());
      expect(failures).toEqual([]);
      const payloads = runs.map((run) => JSON.parse(run.stdout.trim()));
      expect(payloads.filter((p) => p.outcome === 'created')).toHaveLength(1);
      expect(payloads.filter((p) => p.outcome === 'reused')).toHaveLength(workers - 1);
      expect(new Set(payloads.map((p) => p.id)).size).toBe(1);
      expect(db.list({ findingKey: KEY })).toHaveLength(1);
    },
    45_000,
  );
});
