/**
 * Acceptance-criteria back-fill migration (WL-0MWXJH4CC001V5G9).
 *
 * Pins the migration that populates `acceptance_criteria` from the
 * `## Acceptance Criteria` sections already present in work-item descriptions,
 * without touching a single description (so the description-based parse in the
 * skills keeps working while the table and prose coexist).
 *
 * Covered here:
 *  - one row per criterion, in document order, status `unmet`, position from 0
 *  - deleted work items insert zero rows
 *  - a section that parses to zero criteria inserts no rows and is counted as
 *    `skipped/unparseable` with its id listed
 *  - no description changes
 *  - idempotence on a real-world fixture (run twice, row-for-row equality)
 *  - the dry-run summary reports the same counts and writes nothing
 *  - the summary is reported through the runner's logger
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import Database from 'better-sqlite3';
import { WorklogDatabase } from '../../src/database.js';
import {
  runMigrations,
  listPendingMigrations,
  MIGRATION_CATALOG,
  acceptanceCriteriaBackfillSummary,
  backfillAcceptanceCriteria,
} from '../../src/migrations/index.js';
import { extractAcceptanceCriteria } from '../../packages/shared/src/acceptance-criteria.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempDbPath,
  createTempJsonlPath,
} from '../test-utils.js';

const MIGRATION_ID = '20261128-backfill-acceptance-criteria';
const SENTINEL = 'acceptanceCriteriaBackfilled';
const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'acceptance-criteria');

interface ItemSeed {
  id: string;
  description: string;
  deleted?: boolean;
}

interface StoredRow {
  id: string;
  work_item_id: string;
  position: number;
  text: string;
  status: string;
  original_text: string | null;
  modification_justification: string | null;
}

/** One real-world description shape, loaded from the parity fixtures. */
function loadRealWorldDescriptions(): string[] {
  return fs
    .readdirSync(FIXTURES_DIR)
    .filter((file) => file.endsWith('.json'))
    .sort()
    .map(
      (file) =>
        (JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, file), 'utf8')) as {
          description: string;
        }).description,
    );
}

/**
 * Build a store at the current schema (so the sibling table-creation migration
 * is already satisfied) whose descriptions are the supplied seeds. Soft-deleted
 * seeds are marked `status = 'deleted'` / `deletedBy = 'tester'`.
 */
function seedStore(
  seeds: ItemSeed[],
): { tempDir: string; dbPath: string; jsonlPath: string; ids: string[] } {
  const tempDir = createTempDir();
  const dbPath = createTempDbPath(tempDir);
  const jsonlPath = createTempJsonlPath(tempDir);
  const db = new WorklogDatabase('TEST', dbPath, jsonlPath, false, false);
  const ids: string[] = [];
  try {
    for (const seed of seeds) {
      const created = db.create({ title: `Item ${seed.id}`, description: seed.description });
      ids.push(created.id);
    }
  } finally {
    db.close();
  }

  // Soft-delete through raw SQL so both delete signals are exercised.
  const conn = new Database(dbPath);
  try {
    seeds.forEach((seed, index) => {
      if (!seed.deleted) return;
      conn
        .prepare("UPDATE workitems SET status = 'deleted', deletedBy = 'tester' WHERE id = ?")
        .run(ids[index]);
    });
    return { tempDir, dbPath, jsonlPath, ids };
  } finally {
    conn.close();
  }
}

function readRows(dbPath: string): StoredRow[] {
  const conn = new Database(dbPath, { readonly: true });
  try {
    return conn
      .prepare(
        `SELECT id, work_item_id, position, text, status, original_text, modification_justification
           FROM acceptance_criteria
          ORDER BY work_item_id ASC, position ASC`,
      )
      .all() as StoredRow[];
  } finally {
    conn.close();
  }
}

function readDescriptions(dbPath: string): Map<string, string> {
  const conn = new Database(dbPath, { readonly: true });
  try {
    const rows = conn.prepare('SELECT id, description FROM workitems').all() as {
      id: string;
      description: string;
    }[];
    return new Map(rows.map((row) => [row.id, row.description]));
  } finally {
    conn.close();
  }
}

function countRows(dbPath: string): number {
  const conn = new Database(dbPath, { readonly: true });
  try {
    return (conn.prepare('SELECT COUNT(*) AS n FROM acceptance_criteria').get() as { n: number }).n;
  } finally {
    conn.close();
  }
}

describe('acceptance-criteria back-fill migration', () => {
  it('is registered as a safe migration keyed on its own sentinel', () => {
    const entry = MIGRATION_CATALOG.find((m) => m.id === MIGRATION_ID);
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({
      id: MIGRATION_ID,
      safe: true,
      requiredColumn: `__meta:${SENTINEL}`,
    });
    // Not neutralised: it really does insert rows.
    expect(entry?.neutralised).toBeUndefined();
  });

  it('is pending on a current-schema store until it runs, then is satisfied', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'ONE', description: '## Acceptance Criteria\n\n- first\n- second\n' },
    ]);
    try {
      expect(listPendingMigrations(dbPath).map((m) => m.id)).toContain(MIGRATION_ID);

      const result = runMigrations({ confirm: true }, dbPath);
      expect(result.applied.map((m) => m.id)).toContain(MIGRATION_ID);

      expect(listPendingMigrations(dbPath).map((m) => m.id)).not.toContain(MIGRATION_ID);
      const conn = new Database(dbPath, { readonly: true });
      try {
        const meta = conn
          .prepare('SELECT value FROM metadata WHERE key = ?')
          .get(SENTINEL) as { value: string } | undefined;
        expect(meta?.value).toBe('1');
      } finally {
        conn.close();
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('inserts one unmet row per criterion in document order, positions from 0', () => {
    const description =
      '## Acceptance Criteria\n\n1. first criterion\n2. second criterion\n- third criterion\n\n## Notes\n\nnot a criterion\n';
    const { tempDir, dbPath, ids } = seedStore([{ id: 'ORDER', description }]);
    try {
      runMigrations({ confirm: true }, dbPath);
      const rows = readRows(dbPath);
      expect(rows).toHaveLength(3);
      expect(rows.map((row) => row.position)).toEqual([0, 1, 2]);
      expect(rows.map((row) => row.text)).toEqual([
        'first criterion',
        'second criterion',
        'third criterion',
      ]);
      expect(rows.every((row) => row.status === 'unmet')).toBe(true);
      expect(rows.every((row) => row.work_item_id === ids[0])).toBe(true);
      // Ids live in the `<prefix>-A<unique>` namespace.
      expect(rows.every((row) => /^TEST-A[0-9A-Z]+$/.test(row.id))).toBe(true);
      // No original wording/justification on a freshly back-filled row.
      expect(rows.every((row) => row.original_text === null)).toBe(true);
      expect(rows.every((row) => row.modification_justification === null)).toBe(true);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('leaves every description unchanged (the interim compatibility contract)', () => {
    const description = '## Acceptance Criteria\n\n- keep this heading and text\n';
    const { tempDir, dbPath, ids } = seedStore([{ id: 'UNCHANGED', description }]);
    try {
      const before = readDescriptions(dbPath);
      // Call the back-fill directly: a full `runMigrations` now also runs the
      // separately-runnable strip migration (WL-0MWXJHABR009PRVP), so the
      // back-fill's own no-description-change contract is pinned in isolation.
      const conn = new Database(dbPath);
      try {
        backfillAcceptanceCriteria(conn);
      } finally {
        conn.close();
      }
      const after = readDescriptions(dbPath);
      expect(after).toEqual(before);
      expect(after.get(ids[0])).toContain('## Acceptance Criteria');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('inserts zero rows for a deleted work item', () => {
    const live = '## Acceptance Criteria\n\n- live criterion\n';
    const deleted = '## Acceptance Criteria\n\n- deleted criterion\n';
    const { tempDir, dbPath, ids } = seedStore([
      { id: 'LIVE', description: live },
      { id: 'DELETED', description: deleted, deleted: true },
    ]);
    try {
      const summary = (() => {
        let captured: any = null;
        runMigrations(
          {
            confirm: true,
            logger: {
              info: (line: string) => {
                if (line.startsWith('Acceptance-criteria back-fill:')) captured = line;
              },
              error: () => {},
            },
          },
          dbPath,
        );
        return captured as string | null;
      })();

      const rows = readRows(dbPath);
      expect(rows.map((row) => row.work_item_id)).toEqual([ids[0]]);
      expect(rows.map((row) => row.text)).toEqual(['live criterion']);
      // The deleted item was not even scanned.
      expect(summary).toContain('scanned 1 item(s)');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('records a section that parses to zero criteria as skipped/unparseable', () => {
    const emptySection = '## Acceptance Criteria\n\n## Next heading\n\n- not a criterion\n';
    const { tempDir, dbPath, ids } = seedStore([
      { id: 'EMPTY', description: emptySection },
      { id: 'PARSES', description: '## Acceptance Criteria\n\n- one\n' },
    ]);
    try {
      let logged = '';
      runMigrations(
        {
          confirm: true,
          logger: { info: (line: string) => (logged += line + '\n'), error: () => {} },
        },
        dbPath,
      );

      const rows = readRows(dbPath);
      expect(rows).toHaveLength(1);
      expect(rows[0].work_item_id).toBe(ids[1]);
      // The empty-section item's id is listed so the gap is visible.
      expect(logged).toContain('skipped/unparseable 1');
      expect(logged).toContain(ids[0]);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('logs the full summary through the runner logger', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'A', description: '## Acceptance Criteria\n\n- one\n- two\n' },
      { id: 'B', description: '## Acceptance Criteria\n\n- three\n' },
    ]);
    try {
      const info: string[] = [];
      runMigrations(
        { confirm: true, logger: { info: (line) => info.push(line), error: () => {} } },
        dbPath,
      );
      const summaryLine = info.find((line) =>
        line.startsWith('Acceptance-criteria back-fill:'),
      );
      expect(summaryLine).toBeDefined();
      expect(summaryLine).toContain('scanned 2 item(s)');
      expect(summaryLine).toContain('2 with an AC section');
      expect(summaryLine).toContain('inserted 3 criterion/criteria');
      expect(summaryLine).toContain('stripped 0 description(s)');
      expect(summaryLine).toContain('skipped/unparseable none');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('is idempotent on a real-world fixture: running twice is row-for-row equal', () => {
    const descriptions = loadRealWorldDescriptions();
    expect(descriptions.length).toBeGreaterThanOrEqual(6);
    const seeds: ItemSeed[] = descriptions.map((description, index) => ({
      id: `REAL-${index}`,
      description,
    }));
    seeds.push({ id: 'NO-SECTION', description: 'Just prose, no criteria.\n' });
    seeds.push({ id: 'DELETED', description: descriptions[0], deleted: true });

    const { tempDir, dbPath } = seedStore(seeds);
    try {
      runMigrations({ confirm: true }, dbPath);
      const first = readRows(dbPath);
      // One row per criterion for every real description, nothing for the
      // no-section or deleted items.
      const expectedCriteria = descriptions.reduce(
        (total, description) => total + extractAcceptanceCriteria(description).length,
        0,
      );
      expect(first).toHaveLength(expectedCriteria);

      runMigrations({ confirm: true }, dbPath);
      const second = readRows(dbPath);
      expect(second).toEqual(first);

      // Row-level idempotence too: calling the back-fill directly (bypassing
      // the sentinel the runner checks) inserts nothing and leaves the rows
      // byte-for-byte equal.
      const conn = new Database(dbPath);
      try {
        const direct = backfillAcceptanceCriteria(conn);
        expect(direct.criteriaInserted).toBe(0);
        expect(readRows(dbPath)).toEqual(first);
      } finally {
        conn.close();
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('dry-run reports the same counts and writes nothing', () => {
    const descriptions = loadRealWorldDescriptions();
    const seeds: ItemSeed[] = descriptions.map((description, index) => ({
      id: `REAL-${index}`,
      description,
    }));
    const { tempDir, dbPath } = seedStore(seeds);
    try {
      const before = countRows(dbPath);
      expect(before).toBe(0);

      const dry = acceptanceCriteriaBackfillSummary(dbPath);
      expect(dry).not.toBeNull();
      expect(dry!.itemsScanned).toBe(seeds.length);
      expect(dry!.itemsWithSection).toBe(descriptions.length);

      // Nothing was written by the read-only summary.
      expect(countRows(dbPath)).toBe(0);

      // The applying run reports the same counts.
      let inserted = 0;
      runMigrations(
        {
          confirm: true,
          logger: {
            info: (line) => {
              // Scope to the back-fill line: the strip migration logs its own
              // four-count summary (`inserted 0 criterion/criteria`) later in
              // the same run.
              if (!line.startsWith('Acceptance-criteria back-fill:')) return;
              const match = /inserted (\d+) criterion/.exec(line);
              if (match) inserted = Number(match[1]);
            },
            error: () => {},
          },
        },
        dbPath,
      );
      expect(inserted).toBe(dry!.criteriaInserted);
      expect(countRows(dbPath)).toBe(dry!.criteriaInserted);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('the write helper honours dryRun and leaves the table untouched', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'ONE', description: '## Acceptance Criteria\n\n- only criterion\n' },
    ]);
    try {
      const conn = new Database(dbPath);
      try {
        const dry = backfillAcceptanceCriteria(conn, { dryRun: true });
        expect(dry.criteriaInserted).toBe(1);
        const rows = conn.prepare('SELECT COUNT(*) AS n FROM acceptance_criteria').get() as {
          n: number;
        };
        expect(rows.n).toBe(0);

        const wet = backfillAcceptanceCriteria(conn);
        expect(wet.criteriaInserted).toBe(1);
        const after = conn.prepare('SELECT COUNT(*) AS n FROM acceptance_criteria').get() as {
          n: number;
        };
        expect(after.n).toBe(1);
      } finally {
        conn.close();
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});
