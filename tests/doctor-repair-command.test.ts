/**
 * Unit tests for the `wl doctor repair` registration seam
 * (`src/commands/doctor/repair.ts`, WL-0MX48CQ8F001PM09).
 *
 * Pins the module's own contract when driven through the narrow injected
 * context: report-by-default performs no database writes, `--dry-run` is an
 * alias for report and `--apply` heals hybrid rows (clearing the stale
 * attribution, bumping `updatedAt`, recording an audit comment) idempotently
 * without touching `status === 'deleted'` tombstones. The end-to-end CLI
 * behaviour (`wl update` succeeding after a heal, `wl show --json`) is covered
 * by `tests/cli/doctor-repair.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { Command } from 'commander';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { WorklogDatabase } from '../src/database.js';
import {
  registerRepairCommand,
  type RepairCommandContext,
} from '../src/commands/doctor/repair.js';
import { isSoftDeleted } from '@worklog/shared/predicates';
import { createTempDir, cleanupTempDir, createTempDbPath, createTempJsonlPath } from './test-utils.js';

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

/** A content+comment snapshot plus the raw SQLite bytes, for no-write proofs. */
function snapshotStore(db: WorklogDatabase, dbPath: string): string {
  const parts: string[] = [
    JSON.stringify(db.getAll()),
    JSON.stringify(db.getAllComments()),
  ];
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    if (!fs.existsSync(file)) {
      parts.push(`${file}:<absent>`);
      continue;
    }
    const bytes = fs.readFileSync(file);
    parts.push(`${file}:${crypto.createHash('sha256').update(bytes).digest('hex')}`);
  }
  return parts.join('\n');
}

describe('registerRepairCommand', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  function buildProgram(onJson: (data: unknown) => void): { program: Command } {
    const program = new Command();
    const doctor = program.command('doctor');
    const ctx: RepairCommandContext = {
      output: { json: onJson },
      dataPath: jsonlPath,
      utils: {
        requireInitialized: () => {},
        getDatabase: () => db,
        isJsonMode: () => true,
      },
    };
    registerRepairCommand(doctor, ctx);
    return { program };
  }

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  it('registers the repair subcommand with description and flags', () => {
    const program = new Command();
    const doctor = program.command('doctor');
    registerRepairCommand(doctor, {
      output: { json: () => {} },
      dataPath: jsonlPath,
      utils: {
        requireInitialized: () => {},
        getDatabase: () => db,
        isJsonMode: () => false,
      },
    });

    const repair = doctor.commands.find((c) => c.name() === 'repair');
    expect(repair).toBeDefined();
    expect(repair!.description()).toContain('hybrid');
    expect(repair!.options.map((o) => o.flags)).toEqual([
      '--dry-run',
      '--apply',
      '--repaired-by <repairedBy>',
      '--prefix <prefix>',
    ]);
  });

  it('report is the default and makes no database writes (byte-for-byte)', async () => {
    db.import(
      [
        makeItem('TEST-1', { status: 'completed', deletedBy: 'Map', deleteReason: "Won't fix" }),
        makeItem('TEST-2', { status: 'deleted', deletedBy: 'Map', deleteReason: 'gone' }),
        makeItem('TEST-3', { status: 'open' }),
      ],
      [],
      [],
    );
    const before = snapshotStore(db, dbPath);

    const payloads: any[] = [];
    const { program } = buildProgram((data) => payloads.push(data));
    await program.parseAsync(['node', 'wl', 'doctor', 'repair']);

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      success: true,
      dryRun: true,
      totalItems: 3,
      hybridCount: 1,
      byStatus: { completed: 1 },
      hybridIds: ['TEST-1'],
    });
    expect(payloads[0].rows[0]).toMatchObject({
      id: 'TEST-1',
      status: 'completed',
      deletedBy: 'Map',
      deleteReason: "Won't fix",
    });

    expect(snapshotStore(db, dbPath)).toBe(before);
  });

  it('--dry-run is an alias for report and mutates nothing', async () => {
    db.import([makeItem('TEST-1', { status: 'open', deletedBy: 'Map' })], [], []);
    const before = snapshotStore(db, dbPath);

    const payloads: any[] = [];
    const { program } = buildProgram((data) => payloads.push(data));
    await program.parseAsync(['node', 'wl', 'doctor', 'repair', '--dry-run']);

    expect(payloads[0]).toMatchObject({ dryRun: true, hybridCount: 1 });
    expect(snapshotStore(db, dbPath)).toBe(before);
  });

  it('--apply heals every hybrid row, leaving deleted tombstones untouched', async () => {
    db.import(
      [
        makeItem('TEST-1', {
          status: 'completed',
          deletedBy: 'Map',
          deleteReason: "Won't fix",
          stage: 'in_review',
        }),
        makeItem('TEST-2', { status: 'blocked', deletedBy: 'Map' }),
        makeItem('TEST-3', { status: 'deleted', deletedBy: 'Map', deleteReason: 'gone' }),
      ],
      [],
      [],
    );

    const payloads: any[] = [];
    const { program } = buildProgram((data) => payloads.push(data));
    await program.parseAsync(['node', 'wl', 'doctor', 'repair', '--apply', '--repaired-by', 'tester@example.com']);

    expect(payloads).toHaveLength(1);
    expect(payloads[0]).toMatchObject({
      success: true,
      apply: true,
      hybridBefore: 2,
      healedCount: 2,
      hybridAfter: 0,
    });
    expect(payloads[0].healedIds.sort()).toEqual(['TEST-1', 'TEST-2']);

    // Healed rows: attribution cleared, status/other fields unchanged.
    const healed = db.get('TEST-1')!;
    expect(healed.status).toBe('completed');
    expect(healed.stage).toBe('in_review');
    expect(healed.deletedBy).toBe('');
    expect(healed.deleteReason).toBe('');
    expect(isSoftDeleted(healed)).toBe(false);
    expect(Date.parse(healed.updatedAt)).toBeGreaterThan(
      Date.parse('2020-01-01T00:00:00.000Z'),
    );
    // One audit comment naming the previous attribution + the repairing identity.
    const comments = db.getCommentsForWorkItem('TEST-1');
    expect(comments).toHaveLength(1);
    expect(comments[0].author).toBe('tester@example.com');
    expect(comments[0].comment).toContain('Map');
    expect(comments[0].comment).toContain("Won't fix");

    // Genuine tombstone is untouched.
    const deleted = db.get('TEST-3')!;
    expect(deleted.status).toBe('deleted');
    expect(deleted.deletedBy).toBe('Map');
    expect(deleted.deleteReason).toBe('gone');
  });

  it('is idempotent: a second --apply heals nothing and a following report reports zero', async () => {
    db.import([makeItem('TEST-1', { status: 'open', deletedBy: 'Map' })], [], []);

    const first: any[] = [];
    await buildProgram((d) => first.push(d)).program.parseAsync([
      'node', 'wl', 'doctor', 'repair', '--apply', '--repaired-by', 'tester@example.com',
    ]);
    expect(first[0].healedCount).toBe(1);

    const second: any[] = [];
    await buildProgram((d) => second.push(d)).program.parseAsync([
      'node', 'wl', 'doctor', 'repair', '--apply', '--repaired-by', 'tester@example.com',
    ]);
    expect(second[0].healedCount).toBe(0);
    expect(second[0].hybridBefore).toBe(0);

    const report: any[] = [];
    await buildProgram((d) => report.push(d)).program.parseAsync([
      'node', 'wl', 'doctor', 'repair',
    ]);
    expect(report[0].hybridCount).toBe(0);
  });

  it('--dry-run wins over --apply and never mutates', async () => {
    db.import([makeItem('TEST-1', { status: 'open', deletedBy: 'Map' })], [], []);
    const before = snapshotStore(db, dbPath);

    const payloads: any[] = [];
    await buildProgram((d) => payloads.push(d)).program.parseAsync([
      'node', 'wl', 'doctor', 'repair', '--apply', '--dry-run',
    ]);

    expect(payloads[0]).toMatchObject({ dryRun: true, hybridCount: 1 });
    expect(snapshotStore(db, dbPath)).toBe(before);
  });
});
