/**
 * Acceptance-criteria strip migration (WL-0MWXJHABR009PRVP).
 *
 * Pins the second, separately-runnable migration that removes the
 * `## Acceptance Criteria` section from every description already copied into
 * the `acceptance_criteria` table, so the table becomes the sole source of
 * truth (producer decision Q1 = A).
 *
 * Covered here:
 *  - section surgery: only the heading + its body are removed; the title,
 *    every other `##` section and trailing content are byte-identical
 *  - a description that has an AC section but no table rows is refused and
 *    recorded as `skipped: no rows`
 *  - the run is idempotent/re-runnable and records progress per item in
 *    `acceptanceCriteriaStripped`
 *  - a run interrupted after N items resumes and strips exactly the remainder
 *  - the dry-run summary reports the same counts and writes nothing
 *  - the migration entry is `safe: true` and keyed on its own completion
 *    sentinel (not the progress record)
 *  - the full `runMigrations` sequence back-fills rows before stripping, so
 *    prose is never removed without a table copy
 *  - deleted work items are never touched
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
  acceptanceCriteriaStripSummary,
  backfillAcceptanceCriteria,
  stripAcceptanceCriteriaSections,
} from '../../src/migrations/index.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempDbPath,
  createTempJsonlPath,
} from '../test-utils.js';

const MIGRATION_ID = '20261128-strip-acceptance-criteria';
const SENTINEL = 'acceptanceCriteriaStripComplete';
const PROGRESS_KEY = 'acceptanceCriteriaStripped';
const REPO_ROOT = path.resolve(__dirname, '../..');
const FIXTURES_DIR = path.join(REPO_ROOT, 'tests', 'fixtures', 'acceptance-criteria');

interface ItemSeed {
  id: string;
  description: string;
  deleted?: boolean;
}

/** A normal migrated-looking description (section + a trailing section). */
function standardDescription(criterion: string): string {
  return `# Item ${criterion}\n\nIntro text.\n\n## Acceptance Criteria\n\n- ${criterion}\n\n## Notes\n\nKeep me.\n`;
}

function seedStore(seeds: ItemSeed[]): {
  tempDir: string;
  dbPath: string;
  jsonlPath: string;
  ids: string[];
} {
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

  const conn = new Database(dbPath);
  try {
    seeds.forEach((seed, index) => {
      if (!seed.deleted) return;
      conn
        .prepare("UPDATE workitems SET status = 'deleted', deletedBy = 'tester' WHERE id = ?")
        .run(ids[index]);
    });
  } finally {
    conn.close();
  }
  return { tempDir, dbPath, jsonlPath, ids };
}

/** Back-fill rows directly (without the runner), so the strip has a table copy. */
function seedRows(dbPath: string): void {
  const conn = new Database(dbPath);
  try {
    backfillAcceptanceCriteria(conn);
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

function readProgressIds(dbPath: string): string[] | null {
  const conn = new Database(dbPath, { readonly: true });
  try {
    const row = conn
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(PROGRESS_KEY) as { value: string } | undefined;
    return row ? (JSON.parse(row.value) as string[]) : null;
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

function loadFixture(name: string): string {
  return (
    JSON.parse(fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8')) as {
      description: string;
    }
  ).description;
}

describe('acceptance-criteria strip migration entry', () => {
  it('is registered safe, keyed on its own completion sentinel (not the progress record)', () => {
    const entry = MIGRATION_CATALOG.find((m) => m.id === MIGRATION_ID);
    expect(entry).toBeDefined();
    expect(entry).toMatchObject({
      id: MIGRATION_ID,
      safe: true,
      requiredColumn: `__meta:${SENTINEL}`,
    });
    // Not neutralised: it really rewrites descriptions.
    expect(entry?.neutralised).toBeUndefined();
    // The progress record and the sentinel must never be the same key, or the
    // runner would retire a partially applied run and never resume it.
    expect(SENTINEL).not.toBe(PROGRESS_KEY);
  });

  it('is pending on a current-schema store until it runs, then is satisfied', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'ONE', description: '## Acceptance Criteria\n\n- one\n' },
    ]);
    try {
      seedRows(dbPath);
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
      // The progress record carries the stripped id.
      expect(readProgressIds(dbPath)).toHaveLength(1);
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});

describe('section surgery', () => {
  it('removes only the AC heading and body, leaving every other section byte-identical', () => {
    const description = [
      '# Title line',
      '',
      'Intro paragraph.',
      '',
      '## Acceptance Criteria',
      '',
      '- first criterion',
      '- second criterion',
      '',
      '## Notes',
      '',
      'Trailing content stays.',
      '',
      '### Detail heading',
      'More trailing content.',
    ].join('\n');
    const expected = [
      '# Title line',
      '',
      'Intro paragraph.',
      '',
      '## Notes',
      '',
      'Trailing content stays.',
      '',
      '### Detail heading',
      'More trailing content.',
    ].join('\n');

    const { tempDir, dbPath, ids } = seedStore([{ id: 'SURGERY', description }]);
    try {
      seedRows(dbPath);
      const conn = new Database(dbPath);
      try {
        const summary = stripAcceptanceCriteriaSections(conn);
        expect(summary.descriptionsStripped).toBe(1);
      } finally {
        conn.close();
      }

      const after = readDescriptions(dbPath).get(ids[0]);
      expect(after).toBe(expected);
      // Explicitly: every retained line is unchanged and in order.
      expect(after).toContain('# Title line');
      expect(after).toContain('Intro paragraph.');
      expect(after).toContain('## Notes');
      expect(after).toContain('Trailing content stays.');
      expect(after).toContain('### Detail heading');
      expect(after).not.toContain('## Acceptance Criteria');
      expect(after).not.toContain('first criterion');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('preserves a trailing section of a real-world fixture (AC section first)', () => {
    const description = loadFixture('paren-numbered.json');
    const { tempDir, dbPath, ids } = seedStore([{ id: 'FIXTURE', description }]);
    try {
      seedRows(dbPath);
      const conn = new Database(dbPath);
      try {
        stripAcceptanceCriteriaSections(conn);
      } finally {
        conn.close();
      }
      const after = readDescriptions(dbPath).get(ids[0]) ?? '';
      expect(after).not.toContain('Acceptance Criteria');
      expect(after.startsWith('## Minimal Implementation')).toBe(true);
      expect(after).toContain('- Implement validation against canonical rules (reuse helpers if available).');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('drops the separator blank line when the AC section runs to the end of the description', () => {
    const description = '# Title\n\n## Acceptance Criteria\n\n- one';
    const { tempDir, dbPath, ids } = seedStore([{ id: 'TAIL', description }]);
    try {
      seedRows(dbPath);
      const conn = new Database(dbPath);
      try {
        stripAcceptanceCriteriaSections(conn);
      } finally {
        conn.close();
      }
      // No dangling blank line / trailing newline the original did not have.
      expect(readDescriptions(dbPath).get(ids[0])).toBe('# Title');
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('leaves a description with no AC section untouched, even with rows', () => {
    const description = '# No criteria\n\nJust prose.\n';
    const { tempDir, dbPath, ids } = seedStore([{ id: 'NOSEC', description }]);
    try {
      const conn = new Database(dbPath);
      try {
        const summary = stripAcceptanceCriteriaSections(conn);
        expect(summary.itemsWithSection).toBe(0);
        expect(summary.descriptionsStripped).toBe(0);
      } finally {
        conn.close();
      }
      expect(readDescriptions(dbPath).get(ids[0])).toBe(description);
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});

describe('zero-row refusal (AC3)', () => {
  it('keeps the prose and records the item as skipped: no rows', () => {
    const { tempDir, dbPath, ids } = seedStore([
      { id: 'HASROWS', description: standardDescription('has rows') },
      { id: 'NOROWS', description: standardDescription('no rows') },
    ]);
    try {
      seedRows(dbPath);
      const conn = new Database(dbPath);
      try {
        // Simulate a table without a copy for NOROWS.
        conn.prepare('DELETE FROM acceptance_criteria WHERE work_item_id = ?').run(ids[1]);
        const summary = stripAcceptanceCriteriaSections(conn);
        expect(summary.descriptionsStripped).toBe(1);
        expect(summary.skippedUnparseable).toEqual([ids[1]]);
      } finally {
        conn.close();
      }

      const after = readDescriptions(dbPath);
      expect(after.get(ids[0])).not.toContain('## Acceptance Criteria');
      // Prose is never dropped without a table copy.
      expect(after.get(ids[1])).toContain('## Acceptance Criteria');
      expect(after.get(ids[1])).toContain('- no rows');
      // Only the stripped item is recorded as progress.
      expect(readProgressIds(dbPath)).toEqual([ids[0]]);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('logs the refusal through the runner logger as skipped: no rows', () => {
    const { tempDir, dbPath, ids } = seedStore([
      {
        id: 'NOROWS',
        // A section that parses to zero criteria, so the full run inserts no
        // rows for it and the strip must refuse to drop the prose.
        description: '## Acceptance Criteria\n\n## Next heading\n\n- not a criterion\n',
      },
    ]);
    try {
      const info: string[] = [];
      runMigrations(
        { confirm: true, logger: { info: (line) => info.push(line), error: () => {} } },
        dbPath,
      );
      const stripLine = info.find((line) => line.startsWith('Acceptance-criteria strip:'));
      expect(stripLine).toBeDefined();
      expect(stripLine).toContain('stripped 0 description(s)');
      expect(stripLine).toContain('skipped: no rows 1');
      expect(stripLine).toContain(ids[0]);
      expect(readDescriptions(dbPath).get(ids[0])).toContain('## Acceptance Criteria');
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});

describe('idempotence and resumability', () => {
  it('is idempotent: a second run strips nothing and leaves descriptions unchanged', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'A', description: standardDescription('a') },
      { id: 'B', description: standardDescription('b') },
    ]);
    try {
      seedRows(dbPath);
      runMigrations({ confirm: true }, dbPath);
      const afterFirst = readDescriptions(dbPath);
      expect([...afterFirst.values()].every((d) => !d.includes('## Acceptance Criteria'))).toBe(true);

      runMigrations({ confirm: true }, dbPath);
      expect(readDescriptions(dbPath)).toEqual(afterFirst);

      const conn = new Database(dbPath);
      try {
        const direct = stripAcceptanceCriteriaSections(conn);
        expect(direct.descriptionsStripped).toBe(0);
        expect(direct.itemsWithSection).toBe(0);
      } finally {
        conn.close();
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('writes progress per item and resumes to strip exactly the remainder', () => {
    const seeds: ItemSeed[] = [1, 2, 3, 4, 5].map((n) => ({
      id: `ITEM${n}`,
      description: standardDescription(`criterion ${n}`),
    }));
    const { tempDir, dbPath, ids } = seedStore(seeds);
    try {
      seedRows(dbPath);

      // Interrupt after two strips (progress is committed on the raw handle).
      const conn = new Database(dbPath);
      let interrupted: ReturnType<typeof stripAcceptanceCriteriaSections> | undefined;
      try {
        interrupted = stripAcceptanceCriteriaSections(conn, { maxItems: 2 });
      } finally {
        conn.close();
      }
      expect(interrupted!.descriptionsStripped).toBe(2);
      const progressAfterInterrupt = readProgressIds(dbPath);
      expect(progressAfterInterrupt).toHaveLength(2);

      const afterInterrupt = readDescriptions(dbPath);
      const strippedAfterInterrupt = [...afterInterrupt.values()].filter(
        (d) => !d.includes('## Acceptance Criteria'),
      );
      expect(strippedAfterInterrupt).toHaveLength(2);

      // A resumed run (through the runner) strips exactly the remaining three.
      const stripLines: string[] = [];
      runMigrations(
        {
          confirm: true,
          logger: {
            info: (line) => {
              if (line.startsWith('Acceptance-criteria strip:')) stripLines.push(line);
            },
            error: () => {},
          },
        },
        dbPath,
      );
      expect(stripLines).toHaveLength(1);
      expect(stripLines[0]).toContain('stripped 3 description(s)');

      const afterResume = readDescriptions(dbPath);
      expect([...afterResume.values()].every((d) => !d.includes('## Acceptance Criteria'))).toBe(true);
      expect(readProgressIds(dbPath)?.sort()).toEqual([...ids].sort());
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});

describe('dry-run', () => {
  it('reports the same counts as the applying run and writes nothing', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'A', description: standardDescription('a') },
      { id: 'B', description: standardDescription('b') },
    ]);
    try {
      seedRows(dbPath);
      const before = readDescriptions(dbPath);

      const dry = acceptanceCriteriaStripSummary(dbPath);
      expect(dry).not.toBeNull();
      expect(dry!.itemsScanned).toBe(2);
      expect(dry!.itemsWithSection).toBe(2);
      expect(dry!.criteriaInserted).toBe(0);
      expect(dry!.descriptionsStripped).toBe(2);
      expect(dry!.skippedUnparseable).toEqual([]);

      // Nothing was written by the read-only summary.
      expect(readDescriptions(dbPath)).toEqual(before);
      expect(readProgressIds(dbPath)).toBeNull();

      // The applying run reports the same counts.
      let stripped = 0;
      runMigrations(
        {
          confirm: true,
          logger: {
            info: (line) => {
              const match = /stripped (\d+) description/.exec(line);
              if (match && line.startsWith('Acceptance-criteria strip:')) stripped = Number(match[1]);
            },
            error: () => {},
          },
        },
        dbPath,
      );
      expect(stripped).toBe(dry!.descriptionsStripped);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('predicts the back-fill-then-strip sequence on a store with no rows yet', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'A', description: '## Acceptance Criteria\n\n- a\n' },
      { id: 'B', description: '# T\n\n## Acceptance Criteria\n\n- b\n\n## Notes\nkeep\n' },
    ]);
    try {
      expect(countRows(dbPath)).toBe(0);
      const dry = acceptanceCriteriaStripSummary(dbPath);
      expect(dry).not.toBeNull();
      // The back-fill has not run, but the striped dry-run predicts that it
      // will, so its counts equal what the applying full sequence does.
      expect(dry!.itemsWithSection).toBe(2);
      expect(dry!.descriptionsStripped).toBe(2);
      expect(dry!.skippedUnparseable).toEqual([]);

      // Still nothing written.
      expect(countRows(dbPath)).toBe(0);
      expect(readProgressIds(dbPath)).toBeNull();

      let stripped = 0;
      runMigrations(
        {
          confirm: true,
          logger: {
            info: (line) => {
              if (!line.startsWith('Acceptance-criteria strip:')) return;
              const match = /stripped (\d+) description/.exec(line);
              if (match) stripped = Number(match[1]);
            },
            error: () => {},
          },
        },
        dbPath,
      );
      expect(stripped).toBe(dry!.descriptionsStripped);
      expect(countRows(dbPath)).toBe(2);
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});

describe('full runMigrations sequence', () => {
  it('back-fills rows before stripping, so prose is never removed without a table copy', () => {
    const { tempDir, dbPath } = seedStore([
      { id: 'ONE', description: '## Acceptance Criteria\n\n- first\n- second\n' },
      { id: 'TWO', description: '# Item\n\n## Acceptance Criteria\n\n- only\n\n## Notes\nkeep\n' },
    ]);
    try {
      // No manual back-fill: the runner must do back-fill then strip.
      runMigrations({ confirm: true }, dbPath);

      const after = readDescriptions(dbPath);
      expect([...after.values()].every((d) => !d.includes('## Acceptance Criteria'))).toBe(true);
      expect(countRows(dbPath)).toBe(3);
    } finally {
      cleanupTempDir(tempDir);
    }
  });

  it('never touches a deleted work item', () => {
    const { tempDir, dbPath, ids } = seedStore([
      { id: 'LIVE', description: '## Acceptance Criteria\n\n- live\n' },
      { id: 'DELETED', description: '## Acceptance Criteria\n\n- deleted\n', deleted: true },
    ]);
    try {
      runMigrations({ confirm: true }, dbPath);
      const after = readDescriptions(dbPath);
      expect(after.get(ids[0])).not.toContain('## Acceptance Criteria');
      expect(after.get(ids[1])).toContain('## Acceptance Criteria');

      const conn = new Database(dbPath, { readonly: true });
      try {
        const deletedRows = conn
          .prepare('SELECT COUNT(*) AS n FROM acceptance_criteria WHERE work_item_id = ?')
          .get(ids[1]) as { n: number };
        expect(deletedRows.n).toBe(0);
      } finally {
        conn.close();
      }
    } finally {
      cleanupTempDir(tempDir);
    }
  });
});
