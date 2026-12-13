/**
 * The audit record must declare which content-digest formula its stored
 * `fingerprint` uses (WL-0MXLZN6E1000Z8UE).
 *
 * `wl` hashes the item's title, description and ordered acceptance-criteria
 * rows (schema 3) but historically never recorded that schema. The audit
 * skill's session-persisted reuse fallback
 * (`audit_runner._resolve_stored_content_fingerprint`) therefore defaulted a
 * schema-less record to schema 2 and recomputed the description-only digest,
 * which can never equal a stored schema-3 digest — so an unchanged child was
 * reported `stale` and the in-main-slot screen never converged.
 *
 * The digest's formula is not derivable from the digest itself, so the
 * producer (`wl`) records it:
 *
 *  - a digest `wl` computes during this write records the current schema (3),
 *    exposed as `audit.fingerprintSchema` by `wl audit-show --json`;
 *  - an explicit `--fingerprint` (or an embedded `Audit content fingerprint:`
 *    line) has no provenance, so the schema stays unset and the runner fails
 *    safe to a re-audit;
 *  - existing stores migrate additively: old rows keep their fingerprint and
 *    fail safe because their schema is unset.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import {
  cliPath,
  enterTempDir,
  execAsync,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from '../cli/cli-helpers.js';
import {
  AUDIT_CONTENT_FINGERPRINT_SCHEMA,
  computeContentFingerprint,
  resolveFingerprintAcceptanceCriteria,
} from '../../src/audit-fingerprint.js';
import { listPendingMigrations, runMigrations } from '../../src/migrations/index.js';
import { WorklogDatabase } from '../../src/database.js';
import { cleanupTempDir, createTempDir } from '../test-utils.js';

/** The catalog id of the migration this feature adds. */
const MIGRATION_ID = '20261213-add-audit-fingerprint-schema';

const CHILD_TITLE = 'Recorded digest schema fixture';

/** A child whose criteria live only in the `## Acceptance Criteria` prose. */
const CHILD_DESCRIPTION = [
  '## Summary',
  'A description-only child.',
  '',
  '## Acceptance Criteria',
  '',
  '1. The first prose criterion.',
  '2. The second prose criterion.',
].join('\n');

interface AuditShowResult {
  audit: {
    fingerprint: string | null;
    fingerprintSchema: number | null;
    rawOutput: string | null;
  } | null;
}

async function createDescriptionOnlyChild(): Promise<string> {
  const descriptionFile = path.join(process.cwd(), 'child-description.md');
  fs.writeFileSync(descriptionFile, CHILD_DESCRIPTION);
  const created = JSON.parse(
    (
      await execAsync(
        `tsx ${cliPath} --json create -t "${CHILD_TITLE}" --description-file ${descriptionFile}`,
      )
    ).stdout,
  ) as { workItem: { id: string } };
  return created.workItem.id;
}

async function auditShow(id: string): Promise<AuditShowResult> {
  return JSON.parse(
    (await execAsync(`tsx ${cliPath} --json audit-show ${id}`)).stdout,
  ) as AuditShowResult;
}

describe('audit record records the digest schema (WL-0MXLZN6E1000Z8UE)', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Recorded digest schema', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('records schema 3 for a digest wl computes and exposes it on audit-show (AC1)', async () => {
    const id = await createDescriptionOnlyChild();

    // Premise: the criteria are prose only, so schema 3 hashes the parsed rows.
    const acTable = JSON.parse(
      (await execAsync(`tsx ${cliPath} --json ac show ${id}`)).stdout,
    ) as { count: number };
    expect(acTable.count).toBe(0);

    const reportFile = path.join(state.tempDir, 'audit-report.md');
    fs.writeFileSync(reportFile, 'Ready to close: Yes\n\nThe child is complete.\n');
    const set = JSON.parse(
      (
        await execAsync(
          `tsx ${cliPath} --json audit-set ${id} --ready-to-close yes --audit-file ${reportFile}`,
        )
      ).stdout,
    ) as { audit: { fingerprint: string | null; fingerprintSchema: number | null } };

    const expected = computeContentFingerprint({
      title: CHILD_TITLE,
      description: CHILD_DESCRIPTION,
      acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
        description: CHILD_DESCRIPTION,
      }),
    });
    expect(expected).toMatch(/^[0-9a-f]{64}$/);
    expect(AUDIT_CONTENT_FINGERPRINT_SCHEMA).toBe(3);

    // The write result and the persisted read both declare the schema.
    expect(set.audit.fingerprintSchema).toBe(3);
    expect(set.audit.fingerprint).toBe(expected);

    const shown = await auditShow(id);
    expect(shown.audit).not.toBeNull();
    expect(shown.audit!.fingerprintSchema).toBe(3);
    expect(shown.audit!.fingerprint).toBe(expected);
  });

  it('leaves the schema unset for an explicit --fingerprint so the runner fails safe (AC3)', async () => {
    const id = await createDescriptionOnlyChild();
    const explicit = 'a'.repeat(64);

    await execAsync(
      `tsx ${cliPath} --json audit-set ${id} --ready-to-close yes --fingerprint ${explicit} --summary "Ready to close: Yes"`,
    );

    const shown = await auditShow(id);
    expect(shown.audit!.fingerprint).toBe(explicit);
    expect(shown.audit!.fingerprintSchema).toBeNull();
  });

  it('leaves the schema unset for an embedded fingerprint line (AC3)', async () => {
    const id = await createDescriptionOnlyChild();
    const embedded = 'b'.repeat(64);
    const reportFile = path.join(state.tempDir, 'embedded-report.md');
    fs.writeFileSync(
      reportFile,
      `Ready to close: Yes\nAudit content fingerprint: ${embedded}\n`,
    );

    await execAsync(
      `tsx ${cliPath} --json audit-set ${id} --ready-to-close yes --audit-file ${reportFile}`,
    );

    const shown = await auditShow(id);
    expect(shown.audit!.fingerprint).toBe(embedded);
    expect(shown.audit!.fingerprintSchema).toBeNull();
  });
});

describe('audit fingerprint-schema migration (WL-0MXLZN6E1000Z8UE AC4)', () => {
  let tempDir: string;
  let dbPath: string;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = path.join(tempDir, 'worklog.db');
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  /** Current store, then downgraded to the pre-schema-column shape. */
  function createLegacyStoreWithoutSchema(): { id: string; fingerprint: string } {
    const jsonlPath = path.join(tempDir, 'worklog-data.jsonl');
    const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
    const item = db.create({ title: 'Legacy audited item', description: 'x', priority: 'high' });
    const fingerprint = 'c'.repeat(64);
    db.saveAuditResult({
      workItemId: item.id,
      readyToClose: true,
      auditedAt: '2026-12-01T00:00:00.000Z',
      summary: 'Ready to close: Yes',
      rawOutput: 'Ready to close: Yes',
      author: 'tester',
      fingerprint,
    });
    db.close();

    const raw = new Database(dbPath);
    try {
      raw.exec('ALTER TABLE audit_results DROP COLUMN fingerprint_schema');
      raw.prepare("DELETE FROM metadata WHERE key = 'audit_fingerprint_schema_added'").run();
    } finally {
      raw.close();
    }
    return { id: item.id, fingerprint };
  }

  it('is listed as pending for a store without the column', () => {
    createLegacyStoreWithoutSchema();
    expect(listPendingMigrations(dbPath).map((m) => m.id)).toContain(MIGRATION_ID);
  });

  it('adds the column additively and preserves existing rows (AC4)', () => {
    const { id, fingerprint } = createLegacyStoreWithoutSchema();

    const applied = runMigrations({ confirm: true }, dbPath);
    expect(applied.applied.map((m) => m.id)).toContain(MIGRATION_ID);

    const raw = new Database(dbPath, { readonly: true });
    try {
      const cols = raw.prepare("PRAGMA table_info('audit_results')").all() as Array<{
        name: string;
      }>;
      const schemaCol = cols.find((c) => c.name === 'fingerprint_schema');
      expect(schemaCol).toBeDefined();
      // Nullable: legacy rows have no schema and must remain valid.
      expect((schemaCol as { notnull?: number }).notnull ?? 0).toBe(0);

      const row = raw
        .prepare('SELECT fingerprint, fingerprint_schema FROM audit_results WHERE work_item_id = ?')
        .get(id) as { fingerprint: string | null; fingerprint_schema: number | null };
      expect(row.fingerprint).toBe(fingerprint);
      expect(row.fingerprint_schema).toBeNull();
    } finally {
      raw.close();
    }

    // Re-running applies nothing (idempotent) and the migration is satisfied.
    const second = runMigrations({ confirm: true }, dbPath);
    expect(second.applied.map((m) => m.id)).not.toContain(MIGRATION_ID);
    expect(listPendingMigrations(dbPath).map((m) => m.id)).not.toContain(MIGRATION_ID);
  });

  it('reads a migrated legacy row as fingerprint-bearing but schema-unset (fail-safe)', () => {
    const { id, fingerprint } = createLegacyStoreWithoutSchema();
    runMigrations({ confirm: true }, dbPath);

    const jsonlPath = path.join(tempDir, 'worklog-data.jsonl');
    const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
    try {
      const audit = db.getAuditResult(id);
      expect(audit).not.toBeNull();
      expect(audit!.fingerprint).toBe(fingerprint);
      // Unset schema = the runner fails safe to a re-audit.
      expect(audit!.fingerprintSchema).toBeNull();
    } finally {
      db.close();
    }
  });
});
