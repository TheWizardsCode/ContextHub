/**
 * Migration runner for Worklog
 * Exposes listPendingMigrations and runMigrations used by `wl doctor upgrade`
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import { randomBytes } from 'crypto';
import { getDefaultDataPath } from '../jsonl.js';
import { extractAcceptanceCriteria } from '@worklog/shared/acceptance-criteria';
import {
  ACCEPTANCE_CRITERIA_DDL,
  ACCEPTANCE_CRITERIA_INDEXES_DDL,
} from '@worklog/shared/persistent-store';

/** The schema version this build writes once every migration is applied. */
export const CURRENT_SCHEMA_VERSION = '12';

/**
 * The preservation store for legacy `workitems.audit` text that cannot be
 * mapped onto `audit_results` (WL-0MW1W61CG005K893). Deliberately a dedicated
 * table rather than `audit_results.raw_output`: `getAuditResult()` treats any
 * existing `audit_results` row as a real verdict (`readyToClose: false`), so
 * parking unmappable legacy text there would misrepresent those items as
 * "audited and rejected" in `wl next`, the audit gates and the JSONL export.
 */
const LEGACY_AUDIT_PRESERVED_TABLE = 'legacy_audit_preserved';

/**
 * Metadata key holding the JSON array of work-item ids whose
 * `## Acceptance Criteria` section has already been removed by the strip
 * migration (WL-0MWXJHABR009PRVP).
 *
 * This is a **progress record**, written per item as the run proceeds, so a
 * resumed run skips the items a previous run already handled (AC4). It is
 * deliberately distinct from {@link ACCEPTANCE_CRITERIA_STRIP_SENTINEL}: the
 * migration runner treats a `__meta:` sentinel key's mere existence as "this
 * migration is applied", so if the progress record were the sentinel, a
 * partially applied run would be silently retired and could never resume.
 */
const ACCEPTANCE_CRITERIA_STRIPPED_METADATA_KEY = 'acceptanceCriteriaStripped';

/**
 * Completion sentinel for the strip migration. Written only once the whole
 * run has finished, so a partially applied run (progress recorded, sentinel
 * absent) remains pending and is resumed rather than treated as done.
 */
const ACCEPTANCE_CRITERIA_STRIP_SENTINEL = 'acceptanceCriteriaStripComplete';

/** The heading that opens an acceptance-criteria section. */
const AC_SECTION_HEADER_RE = /^#+\s+Acceptance\s+Criteria/i;

/** The heading that closes an acceptance-criteria section (the extractor rule). */
const H2_HEADING_RE = /^##\s+/;

export interface MigrationInfo {
  id: string;
  description: string;
  safe: boolean; // non-destructive
  /**
   * True for a historical entry kept only for its metadata sentinel: it
   * performs no schema change (WL-0MW1W61CG005K893). Neutralised entries are
   * always `safe` and are rendered as `no-op (historical)` so a reader cannot
   * mistake one for a destructive migration.
   */
  neutralised?: boolean;
}

interface MigrationEntry {
  id: string;
  description: string;
  safe: boolean;
  neutralised?: boolean;
  requiredColumn: string;
  apply: (db: Database.Database, logger?: RunOptions['logger']) => void;
}

interface RunOptions {
  dryRun?: boolean;
  confirm?: boolean;
  logger?: { info: (s: string) => void; error: (s: string) => void };
}

/**
 * Raised when a migration refuses to run because doing so would destroy data
 * that has not been preserved. `runMigrations` applies every migration inside a
 * single transaction, so a throw rolls the whole run back: nothing is dropped,
 * the migration stays pending, `schemaVersion` is untouched.
 */
export class MigrationUnsafeError extends Error {
  readonly migrationId: string;
  readonly offendingIds: string[];

  constructor(migrationId: string, offendingIds: string[], detail?: string) {
    const shown = offendingIds.slice(0, 10).join(', ');
    const more = offendingIds.length > 10 ? `, +${offendingIds.length - 10} more` : '';
    super(
      `Refusing to run ${migrationId}: ${offendingIds.length} legacy audit value(s) would be destroyed ` +
        `(${detail ?? 'no preserved copy'}): ${shown}${more}. ` +
        'Nothing was changed — the migration stays pending.',
    );
    this.name = 'MigrationUnsafeError';
    this.migrationId = migrationId;
    this.offendingIds = offendingIds;
  }
}

/**
 * The full migration catalog. Exported for tooling and for the migration
 * invariant lint (destructiveness vs `safe`/`neutralised`); the CLI contract is
 * `listPendingMigrations` / `runMigrations`.
 */
export const MIGRATION_CATALOG: MigrationEntry[] = [
  {
    id: '20260210-add-needsProducerReview',
    description: 'Add needsProducerReview INTEGER column to workitems (default 0)',
    safe: true,
    neutralised: true,
    requiredColumn: '__meta:needsProducerReview_added',
    apply: (db: Database.Database) => {
      // Historical migration — preserved for history (WL-0MV85WFYU0071YQ9).
      // The column has been dropped by 20261015-drop-needsProducerReview;
      // this entry must never re-add it, so it only records completion via a
      // metadata sentinel (mirrors the add-audit migration's noop pattern).
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('needsProducerReview_added', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20260315-add-audit',
    description: 'Legacy: Add audit TEXT column to workitems (now replaced by audit_results table)',
    safe: true,
    neutralised: true,
    requiredColumn: '__meta:audit_migration_noop',
    apply: (db: Database.Database) => {
      // This migration is now a no-op. The audit column has been replaced by the
      // audit_results table. If the audit column doesn't exist, we skip adding it
      // since it will be dropped anyway by the 20260604-drop-audit-column migration.
      // If it already exists (legacy databases), we leave it in place for the
      // backfill migration to read from before the drop migration removes it.
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('audit_migration_noop', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20260604-add-audit-results',
    description: 'Add audit_results table for structured audit storage (latest-only per work item)',
    safe: true,
    requiredColumn: '__table:audit_results',
    apply: (db: Database.Database) => {
      // Check if audit_results table already exists
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='audit_results'").all() as any[];
      if (tables.length === 0) {
        db.exec(`
          CREATE TABLE audit_results (
            work_item_id TEXT PRIMARY KEY,
            ready_to_close INTEGER NOT NULL DEFAULT 0,
            audited_at TEXT NOT NULL,
            summary TEXT,
            raw_output TEXT,
            author TEXT,
            FOREIGN KEY (work_item_id) REFERENCES workitems(id) ON DELETE CASCADE
          )
        `);
      }
    }
  },
  {
    id: '20260604-backfill-audit-results',
    description: 'Backfill audit_results from existing workitems.audit JSON column (lossless: unmappable values are preserved verbatim)',
    safe: true,
    requiredColumn: '__meta:audit_backfill_complete',
    apply: (db: Database.Database) => {
      // Check if backfill has already been done
      let alreadyDone = false;
      try {
        const metaRow = db.prepare('SELECT value FROM metadata WHERE key = ?').get('audit_backfill_complete');
        if (metaRow && String((metaRow as any).value) === '1') {
          alreadyDone = true;
        }
      } catch (_e) { /* metadata table may not exist */ }

      if (!alreadyDone) {
        // Check if workitems table has an audit column
        const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
        const hasAuditColumn = cols.some(c => String(c.name) === 'audit');
        if (hasAuditColumn) {
          // Read all workitems that have non-empty audit data
          const rows = db.prepare(`SELECT id, audit FROM workitems WHERE audit IS NOT NULL AND trim(audit) != ''`).all() as any[];
          const insertStmt = db.prepare('INSERT OR REPLACE INTO audit_results (work_item_id, ready_to_close, audited_at, summary, raw_output, author) VALUES (?, ?, ?, ?, ?, ?)');

          let mapped = 0;
          for (const row of rows) {
            const mappedAudit = mapLegacyAudit(row.audit);
            // An unmappable value is NOT skipped: the preservation sweep below
            // stores it verbatim so the drop migration can never destroy it
            // (WL-0MW1W61CG005K893).
            if (mappedAudit === null) continue;
            // `raw_output` carries the verbatim source text as provenance for
            // every mapped row, so the legacy column is reproducible.
            insertStmt.run(
              row.id,
              mappedAudit.readyToClose,
              mappedAudit.auditedAt,
              mappedAudit.summary,
              String(row.audit),
              mappedAudit.author,
            );
            mapped += 1;
          }
          try {
            db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
              'audit_backfill_stats',
              JSON.stringify({ candidates: rows.length, mapped, unmappable: rows.length - mapped }),
            );
          } catch (_e) { /* best-effort observability */ }
        }

        // Mark backfill as complete
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('audit_backfill_complete', '1');
      }

      // Always sweep, even when the marker is already set: a database migrated
      // by the pre-fix runner has the marker but left unmappable values in
      // place, and only the sweep makes the drop gate converge.
      preserveLegacyAuditText(db);
    }
  },
  {
    id: '20260604-drop-audit-column',
    description: 'Drop legacy audit TEXT column from workitems table (replaced by audit_results)',
    safe: false,
    requiredColumn: '__meta:audit_column_dropped',
    apply: (db: Database.Database) => {
      // Safety gate (WL-0MW1W61CG005K893): the legacy column is the only copy of
      // any audit value the backfill could not map. Preserve whatever is left,
      // then refuse to drop while anything is unaccounted for. A throw aborts
      // the whole `runMigrations` transaction, so this migration stays pending
      // and no data is lost.
      if (auditColumnPresent(db)) {
        ensureLegacyAuditPreservedTable(db);
        preserveLegacyAuditText(db);
        assertAuditTextPreserved(db);
      }

      // SQLite 3.35.0+ supports ALTER TABLE DROP COLUMN
      // Check if the audit column still exists before dropping
      const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
      const existingCols = new Set(cols.map(c => String(c.name)));
      if (existingCols.has('audit')) {
        db.exec(`ALTER TABLE workitems DROP COLUMN audit`);
      }
      // Mark migration as complete
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('audit_column_dropped', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20260821-add-last-export-timestamps',
    description: 'Add last_export_timestamps table for per-record-type delta sync watermarks',
    safe: true,
    requiredColumn: '__table:last_export_timestamps',
    apply: (db: Database.Database) => {
      // Idempotent table creation for existing databases (new DBs get it in
      // initializeSchema). Row values are upserted at runtime by the store.
      db.exec(`
        CREATE TABLE IF NOT EXISTS last_export_timestamps (
          record_type TEXT PRIMARY KEY,
          exported_at TEXT NOT NULL
        )
      `);
    }
  },
  {
    id: '20260923-add-audit-fingerprint',
    description: 'Add nullable fingerprint column to audit_results for content-based freshness gate (WL-0MUBVH5S0008NQ9K)',
    safe: true,
    requiredColumn: '__meta:audit_fingerprint_added',
    apply: (db: Database.Database) => {
      const cols = db.prepare(`PRAGMA table_info('audit_results')`).all() as any[];
      const hasFingerprint = cols.some(c => String(c.name) === 'fingerprint');
      if (!hasFingerprint) {
        db.exec(`ALTER TABLE audit_results ADD COLUMN fingerprint TEXT`);
      }
      // Mark the migration complete so the runner treats it as idempotent even
      // though the target column lives in audit_results, not workitems (the
      // plain requiredColumn check only inspects workitems). Mirrors the
      // `drop-audit-column` migration's metadata sentinel pattern.
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('audit_fingerprint_added', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20261213-add-audit-fingerprint-schema',
    description: 'Add nullable fingerprint_schema column to audit_results so a stored digest declares its formula (WL-0MXLZN6E1000Z8UE)',
    safe: true,
    // The column lives in audit_results, not workitems, so the plain
    // requiredColumn check cannot see it; a `__meta:` sentinel is the
    // established pattern (mirrors 20260923-add-audit-fingerprint). The
    // additive store repair writes the same sentinel, so opening the CLI and
    // `wl doctor upgrade` converge.
    requiredColumn: '__meta:audit_fingerprint_schema_added',
    apply: (db: Database.Database) => {
      // The sibling `20260604-add-audit-results` migration creates the table
      // first in catalog order; guard anyway so a filtered run cannot fail on
      // a missing table (the store repair adds the column on next open).
      if (tablePresent(db, 'audit_results')) {
        const cols = db.prepare(`PRAGMA table_info('audit_results')`).all() as any[];
        if (!cols.some(c => String(c.name) === 'fingerprint_schema')) {
          db.exec(`ALTER TABLE audit_results ADD COLUMN fingerprint_schema INTEGER`);
        }
      }
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('audit_fingerprint_schema_added', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20260923-add-activity-at',
    description: 'Add nullable activityAt column to workitems so comment writes no longer bump updatedAt (WL-0MUBVH6JM0093KVM)',
    safe: true,
    requiredColumn: 'activityAt',
    apply: (db: Database.Database) => {
      const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
      if (!cols.some(c => String(c.name) === 'activityAt')) {
        db.exec(`ALTER TABLE workitems ADD COLUMN activityAt TEXT`);
      }
    }
  },
  {
    id: '20260928-add-audit-waiver',
    description: 'Add nullable auditWaiver JSON column to workitems for the explicit no-audit gate waiver (WL-0MUBVH9FV0027COG)',
    safe: true,
    requiredColumn: 'auditWaiver',
    apply: (db: Database.Database) => {
      const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
      if (!cols.some(c => String(c.name) === 'auditWaiver')) {
        db.exec(`ALTER TABLE workitems ADD COLUMN auditWaiver TEXT`);
      }
    }
  },
  {
    id: '20261015-drop-needsProducerReview',
    description: 'Legacy: Drop needsProducerReview column (reverted — the flag was restored by 20261016-restore-needsProducerReview)',
    // NEUTRALISED (WL-0MVAMS4RO000H3B0 F2), so it is NOT destructive and must
    // not be advertised as such: the entry only writes its sentinel
    // (WL-0MW1W61CG005K893).
    safe: true,
    neutralised: true,
    requiredColumn: '__meta:needsProducerReview_dropped',
    apply: (db: Database.Database) => {
      // NEUTRALISED (WL-0MVAMS4RO000H3B0 F2): the removal was a wrongful
      // deletion (RCA WL-0MVAOYBZM0065AEN); the flag is restored by
      // 20261016-restore-needsProducerReview. This historical entry must
      // never drop the column again, so it only records completion via a
      // metadata sentinel (mirrors the add-audit noop pattern). Existing
      // databases that already applied the original drop keep the sentinel
      // and the restore migration re-adds the column.
      try {
        db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run('needsProducerReview_dropped', '1');
      } catch (_e) { /* best-effort */ }
    }
  },
  {
    id: '20261016-restore-needsProducerReview',
    description: 'Restore needsProducerReview column (re-add after the reverted removal) and convert producer-hold assignees (WL-0MVAMS4RO000H3B0 F2)',
    safe: true,
    requiredColumn: 'needsProducerReview',
    apply: (db: Database.Database) => {
      // Re-add the column when it is missing (fresh databases get it from the
      // persistent-store schema; already-migrated databases lost it to the
      // now-neutralised drop migration). Idempotent.
      const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
      const existingCols = new Set(cols.map(c => String(c.name)));
      if (!existingCols.has('needsProducerReview')) {
        db.exec(`ALTER TABLE workitems ADD COLUMN needsProducerReview INTEGER NOT NULL DEFAULT 0`);
      }
      // Q3=A conversion: any surviving producer-hold item (assignee 'Map',
      // the retired assignee-hold convention) is marked as needing producer
      // review so the review queue is not silently emptied by the restore.
      try {
        db.exec(`UPDATE workitems SET needsProducerReview = 1 WHERE trim(assignee) = 'Map' AND needsProducerReview = 0`);
      } catch (_e) { /* best-effort: columns may be absent on partial schemas */ }
    }
  },
  {
    id: '20261102-drop-dependency-edge-target-fk',
    description:
      'Drop the dependency_edges.toId foreign key so an edge may target a foreign (cross-project) item (WL-0MVWABT2Z001XMSD D2)',
    safe: true,
    requiredColumn: '__meta:dependency_edges_foreign_target',
    apply: (db: Database.Database) => {
      // A cross-repo dependency edge is stored locally with a foreign id as
      // `toId` (D2), which the original `toId` foreign key rejected. Rebuild
      // the table without that key, keeping the local `fromId` constraint.
      // Idempotent: a database already created from the current schema has no
      // `toId` foreign key and is left untouched.
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='dependency_edges'")
        .all() as any[];
      if (tables.length > 0) {
        const fks = db.prepare(`PRAGMA foreign_key_list('dependency_edges')`).all() as any[];
        const hasTargetForeignKey = fks.some((fk) => String(fk.from) === 'toId');
        if (hasTargetForeignKey) {
          db.exec(`
            CREATE TABLE dependency_edges_new (
              fromId TEXT NOT NULL,
              toId TEXT NOT NULL,
              createdAt TEXT NOT NULL,
              PRIMARY KEY (fromId, toId),
              FOREIGN KEY (fromId) REFERENCES workitems(id) ON DELETE CASCADE
            );
            INSERT OR IGNORE INTO dependency_edges_new (fromId, toId, createdAt)
              SELECT fromId, toId, createdAt FROM dependency_edges;
            DROP TABLE dependency_edges;
            ALTER TABLE dependency_edges_new RENAME TO dependency_edges;
            CREATE INDEX IF NOT EXISTS idx_dependency_edges_fromId ON dependency_edges(fromId);
            CREATE INDEX IF NOT EXISTS idx_dependency_edges_toId ON dependency_edges(toId);
          `);
        }
      }
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
        'dependency_edges_foreign_target',
        '1',
      );
    }
  },
  {
    id: '20261118-add-start-on',
    description:
      'Add the workitems.startOn scheduling column, index it, and back-fill startOn = createdAt for existing rows (WL-0MWMGEPY2004EDZ8)',
    safe: true,
    // The pending check keys on the BACK-FILL sentinel, never on the column's
    // presence: the persistent store adds a missing `startOn` column
    // additively on open (recording `startOn_added`), and keying on the column
    // would let that repair silently retire the back-fill.
    requiredColumn: '__meta:startOn_backfilled',
    apply: (db: Database.Database) => {
      if (tablePresent(db, 'workitems')) {
        const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
        const columns = new Set(cols.map(c => String(c.name)));
        if (!columns.has('startOn')) {
          db.exec(`ALTER TABLE workitems ADD COLUMN startOn TEXT`);
        }
        // Idempotent back-fill: only rows with no stored instant are touched,
        // so re-running can never overwrite an explicitly scheduled item. A
        // partial/legacy `workitems` table without `createdAt` has nothing to
        // back-fill from (the column is still added above so writes work).
        if (columns.has('createdAt')) {
          db.exec(
            `UPDATE workitems SET startOn = createdAt WHERE startOn IS NULL OR trim(startOn) = ''`,
          );
        }
        // Same index the store creates, so a database upgraded by
        // `wl doctor upgrade` alone is complete (see docs/migrations/start_on.md).
        db.exec(`CREATE INDEX IF NOT EXISTS idx_workitems_startOn ON workitems(startOn)`);
      }
      const mark = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      mark.run('startOn_added', '1');
      mark.run('startOn_backfilled', '1');
    }
  },
  {
    id: '20261128-add-acceptance-criteria',
    description:
      'Add the acceptance_criteria table for first-class acceptance criteria rows (WL-0MWXJGVOQ0068QWK)',
    safe: true,
    // Keyed on the table itself, like `20260821-add-last-export-timestamps`: a
    // store opened by the current build already self-heals the missing table
    // (it is in REQUIRED_TABLES), and the doctor path creates exactly the same
    // table from the shared DDL, so the two can never drift.
    requiredColumn: '__table:acceptance_criteria',
    apply: (db: Database.Database) => {
      db.exec(ACCEPTANCE_CRITERIA_DDL);
      db.exec(ACCEPTANCE_CRITERIA_INDEXES_DDL);
    }
  },
  {
    id: '20261128-backfill-acceptance-criteria',
    description:
      'Back-fill acceptance_criteria rows from existing ## Acceptance Criteria sections, without changing any description (WL-0MWXJH4CC001V5G9)',
    safe: true,
    // Keyed on the back-fill sentinel, never on the table: the sibling
    // `20261128-add-acceptance-criteria` entry owns the table, so keying on it
    // would let the table's presence silently retire the back-fill.
    requiredColumn: '__meta:acceptanceCriteriaBackfilled',
    apply: (db: Database.Database, logger?: RunOptions['logger']) => {
      const summary = backfillAcceptanceCriteria(db);
      // Report through the runner's logger. The ids of items whose section
      // parsed to zero criteria are listed, not only counted, so a gap is
      // visible rather than silently dropped.
      logger?.info?.(formatAcceptanceCriteriaBackfillSummary(summary));
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
        'acceptanceCriteriaBackfilled',
        '1',
      );
    }
  },
  {
    id: '20261128-strip-acceptance-criteria',
    description:
      'Remove the ## Acceptance Criteria section from every migrated description so the acceptance_criteria table is the sole source of truth (WL-0MWXJHABR009PRVP)',
    safe: true,
    // Keyed on a dedicated completion sentinel, deliberately NOT on the
    // `acceptanceCriteriaStripped` progress record: the runner treats a
    // `__meta:` key's mere existence as "migration applied", so keying on the
    // progress record would let a partially applied run be retired and never
    // resumed (AC4).
    requiredColumn: `__meta:${ACCEPTANCE_CRITERIA_STRIP_SENTINEL}`,
    apply: (db: Database.Database, logger?: RunOptions['logger']) => {
      const summary = stripAcceptanceCriteriaSections(db);
      // Same four-count summary shape as the back-fill, so the operator can
      // compare the two landings directly.
      logger?.info?.(formatAcceptanceCriteriaStripSummary(summary));
      db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
        ACCEPTANCE_CRITERIA_STRIP_SENTINEL,
        '1',
      );
    }
  },
  {
    id: '20261230-add-finding-key',
    description:
      'Add the nullable workitems.findingKey finding-identity column and index it (WL-0MYA7R7E0002LAEW)',
    safe: true,
    // The column lives in `workitems`, but the pending check keys on the
    // sentinel: the persistent store adds a missing `findingKey` column
    // additively on open (recording `findingKey_added`), and the migration
    // writes the same sentinel so the two paths converge.
    requiredColumn: '__meta:findingKey_added',
    apply: (db: Database.Database) => {
      if (tablePresent(db, 'workitems')) {
        const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
        if (!cols.some((c) => String(c.name) === 'findingKey')) {
          db.exec(`ALTER TABLE workitems ADD COLUMN findingKey TEXT`);
        }
        // Same index the store creates, so a database upgraded by
        // `wl doctor upgrade` alone is complete.
        db.exec(`CREATE INDEX IF NOT EXISTS idx_workitems_findingKey ON workitems(findingKey)`);
      }
      const mark = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      mark.run('findingKey_added', '1');
    },
  },
  {
    id: '20270101-add-claimed-at',
    description:
      'Add the nullable workitems.claimedAt claim-timestamp column and back-fill claimedAt = max(activityAt, updatedAt) on already-assigned rows (WL-0MYBS242M0032F04)',
    safe: true,
    // The pending check keys on the BACK-FILL sentinel, never on the column's
    // presence: the persistent store adds a missing `claimedAt` column
    // additively on open (recording `claimedAt_added`), and keying on the
    // column would let that repair silently retire the back-fill.
    requiredColumn: '__meta:claimedAt_backfilled',
    apply: (db: Database.Database) => {
      if (tablePresent(db, 'workitems')) {
        const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
        const columns = new Set(cols.map(c => String(c.name)));
        if (!columns.has('claimedAt')) {
          db.exec(`ALTER TABLE workitems ADD COLUMN claimedAt TEXT`);
        }
        // Idempotent one-time back-fill: only rows with no stored claim
        // instant are touched, so re-running can never overwrite a live
        // claim. Assigned rows take the later of the two activity stamps
        // (`claimedAt = max(activityAt, updatedAt)`); unassigned rows stay
        // NULL. A partial/legacy `workitems` table without `updatedAt` has
        // nothing to back-fill from (the column is still added above so
        // writes work).
        if (columns.has('updatedAt')) {
          const source = columns.has('activityAt')
            ? `MAX(COALESCE(activityAt, ''), COALESCE(updatedAt, ''))`
            : `COALESCE(updatedAt, '')`;
          db.exec(
            `UPDATE workitems SET claimedAt = ${source} ` +
              `WHERE trim(assignee) != '' AND (claimedAt IS NULL OR trim(claimedAt) = '')`,
          );
        }
        // No index: no query filters on `claimedAt` (it is a read/expose
        // field only), unlike `startOn`/`findingKey` which have indexed
        // lookups.
      }
      const mark = db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
      mark.run('claimedAt_added', '1');
      mark.run('claimedAt_backfilled', '1');
    },
  }
];

// ── Acceptance-criteria back-fill (WL-0MWXJH4CC001V5G9) ──────────────────

/**
 * Summary of one acceptance-criteria back-fill run (or dry run).
 *
 * Shared by the back-fill and the later strip migration so the operator sees
 * the same four counts from either landing: items scanned, criteria inserted,
 * descriptions stripped, and items skipped/unparseable.
 */
export interface AcceptanceCriteriaBackfillSummary {
  /** Non-deleted work items examined. */
  itemsScanned: number;
  /** Items carrying an `## Acceptance Criteria` section. */
  itemsWithSection: number;
  /** Criterion rows inserted, or that a dry run would insert. */
  criteriaInserted: number;
  /**
   * Descriptions whose AC section was removed. Always `0` for the back-fill:
   * stripping is a separately-runnable landing, so the description-based parse
   * in the skills keeps working in the interim (compatibility contract).
   */
  descriptionsStripped: number;
  /**
   * Ids of items the run skipped rather than inserting into or stripping.
   *
   * For the back-fill, a section that parsed to zero criteria (no rows were
   * inserted). For the strip, an item whose section is **kept** because the
   * table holds zero rows for it (`skipped: no rows`), so prose is never
   * dropped without a table copy. Listed rather than only counted so the gap
   * is visible.
   */
  skippedUnparseable: string[];
}

/** Mutable state for the back-fill's unique-id generator. */
interface BackfillIdState {
  lastTime: number;
  sequence: number;
}

/**
 * True when the description carries a `## Acceptance Criteria` section.
 *
 * Mirrors the extractor's own header rule (a line whose trimmed form is
 * `#+ Acceptance Criteria`, case-insensitive) so an item whose section exists
 * but parses to zero criteria is still classified as parseable-but-empty
 * rather than as "no section".
 */
function hasAcceptanceCriteriaSection(description: string): boolean {
  return description
    .split('\n')
    .some((line) => /^#+\s+Acceptance\s+Criteria/i.test(line.trim()));
}

/**
 * The prefix for a criterion id derived from its owning work item.
 *
 * `generateAcceptanceCriterionId` uses the store's `<prefix>`; the migration
 * only holds a raw database handle, so it derives the same prefix from the
 * item id (`WL-<unique>` → `WL`), which also keeps criteria for imported
 * foreign items in their own namespace.
 */
function criterionPrefixFor(workItemId: string): string {
  const dash = workItemId.indexOf('-');
  return dash > 0 ? workItemId.slice(0, dash) : workItemId || 'WI';
}

/**
 * Generate a unique `<prefix>-A<unique>` criterion id.
 *
 * Mirrors the shape of the shared `generateUniqueId` (9-char base36 time +
 * 2-char base36 sequence + 5-char base36 random) and checks the caller's
 * `used` set, so an id can never collide with one already in the table or
 * generated earlier in the same run.
 */
function generateBackfillCriterionId(
  prefix: string,
  used: Set<string>,
  state: BackfillIdState,
): string {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const now = Date.now();
    if (now !== state.lastTime) {
      state.lastTime = now;
      state.sequence = 0;
    } else {
      state.sequence += 1;
    }
    const timePart = now.toString(36).toUpperCase().padStart(9, '0');
    const sequencePart = state.sequence.toString(36).toUpperCase().padStart(2, '0');
    const randomPart = randomBytes(3)
      .readUIntBE(0, 3)
      .toString(36)
      .toUpperCase()
      .padStart(5, '0');
    const id = `${prefix}-A${timePart}${sequencePart}${randomPart}`;
    if (!used.has(id)) {
      used.add(id);
      return id;
    }
  }
  throw new Error(`Unable to generate a unique acceptance-criterion id for prefix ${prefix}`);
}

/**
 * Back-fill `acceptance_criteria` rows from every non-deleted work item that
 * carries an `## Acceptance Criteria` section.
 *
 * Rows are written with the same statement as the CRUD layer's
 * `SqlitePersistentStore.saveAcceptanceCriterion` (the migration only holds a
 * raw `Database.Database` handle inside the runner's single transaction, so it
 * cannot open a second store connection). Criteria keep document order in
 * `position`, default to `unmet`, and every description is left untouched.
 *
 * When `write` is false the same counts are computed without mutating the
 * database, which is what `wl doctor upgrade --dry-run` reports.
 */
export function backfillAcceptanceCriteria(
  db: Database.Database,
  options: { dryRun?: boolean } = {},
): AcceptanceCriteriaBackfillSummary {
  const write = options.dryRun !== true;
  const summary: AcceptanceCriteriaBackfillSummary = {
    itemsScanned: 0,
    itemsWithSection: 0,
    criteriaInserted: 0,
    descriptionsStripped: 0,
    skippedUnparseable: [],
  };

  // The sibling migration owns the table; recreating it here (identical DDL)
  // is idempotent and keeps the back-fill runnable on its own.
  if (write) {
    db.exec(ACCEPTANCE_CRITERIA_DDL);
    db.exec(ACCEPTANCE_CRITERIA_INDEXES_DDL);
  }

  const itemsWithExistingRows = new Set<string>();
  const usedIds = new Set<string>();
  if (tablePresent(db, 'acceptance_criteria')) {
    const existing = db.prepare('SELECT id, work_item_id FROM acceptance_criteria').all() as any[];
    for (const row of existing) {
      usedIds.add(String(row.id));
      itemsWithExistingRows.add(String(row.work_item_id));
    }
  }

  const insert = write
    ? db.prepare(
        `INSERT OR IGNORE INTO acceptance_criteria
           (id, work_item_id, position, text, status, original_text, modification_justification)
         VALUES (?, ?, ?, ?, 'unmet', NULL, NULL)`,
      )
    : null;

  // A partial/legacy `workitems` table may not carry `description` (nothing to
  // back-fill from) and may lack the delete columns; tolerate both rather than
  // failing an upgrade on a store that cannot hold criteria prose.
  const workitemsColumns = new Set(
    (db.prepare(`PRAGMA table_info('workitems')`).all() as any[]).map((c) => String(c.name)),
  );
  if (!workitemsColumns.has('description')) {
    return summary;
  }
  const filters: string[] = [];
  if (workitemsColumns.has('status')) filters.push("status <> 'deleted'");
  if (workitemsColumns.has('deletedBy')) filters.push("trim(COALESCE(deletedBy, '')) = ''");
  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT id, description FROM workitems ${where} ORDER BY id`)
    .all() as any[];

  const idState: BackfillIdState = { lastTime: 0, sequence: 0 };

  for (const row of rows) {
    summary.itemsScanned += 1;
    const workItemId = String(row.id);
    const description = String(row.description ?? '');
    if (!hasAcceptanceCriteriaSection(description)) continue;
    summary.itemsWithSection += 1;

    const criteria = extractAcceptanceCriteria(description);
    if (criteria.length === 0) {
      summary.skippedUnparseable.push(workItemId);
      continue;
    }
    // Never clobber criteria that already exist for this item: idempotence at
    // the row level, in addition to the migration sentinel.
    if (itemsWithExistingRows.has(workItemId)) continue;

    for (let position = 0; position < criteria.length; position += 1) {
      const id = generateBackfillCriterionId(criterionPrefixFor(workItemId), usedIds, idState);
      if (insert) {
        insert.run(id, workItemId, position, criteria[position]);
      }
      summary.criteriaInserted += 1;
    }
  }

  return summary;
}

/**
 * Read-only back-fill summary for `wl doctor upgrade` (human and `--json`).
 * Returns `null` when the database does not exist or has no `workitems` table.
 */
export function acceptanceCriteriaBackfillSummary(
  dbPath?: string,
): AcceptanceCriteriaBackfillSummary | null {
  const file = resolveDbPath(dbPath);
  if (!fs.existsSync(file)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    if (!tablePresent(db, 'workitems')) return null;
    return backfillAcceptanceCriteria(db, { dryRun: true });
  } catch (_e) {
    return null;
  } finally {
    db?.close();
  }
}

/** One human-readable line summarising a back-fill run. */
export function formatAcceptanceCriteriaBackfillSummary(
  summary: AcceptanceCriteriaBackfillSummary,
): string {
  const skipped =
    summary.skippedUnparseable.length === 0
      ? 'none'
      : `${summary.skippedUnparseable.length} (${summary.skippedUnparseable.join(', ')})`;
  return (
    'Acceptance-criteria back-fill: ' +
    `scanned ${summary.itemsScanned} item(s), ` +
    `${summary.itemsWithSection} with an AC section, ` +
    `inserted ${summary.criteriaInserted} criterion/criteria, ` +
    `stripped ${summary.descriptionsStripped} description(s), ` +
    `skipped/unparseable ${skipped}`
  );
}

// ── Acceptance-criteria strip (WL-0MWXJHABR009PRVP) ──────────────────────

/** Read the ids a previous (possibly partial) strip run already handled. */
function readStrippedIds(db: Database.Database): Set<string> {
  try {
    const row = db
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(ACCEPTANCE_CRITERIA_STRIPPED_METADATA_KEY) as { value: string } | undefined;
    if (!row) return new Set();
    const parsed = JSON.parse(String(row.value));
    if (!Array.isArray(parsed)) return new Set();
    return new Set(parsed.map((id) => String(id)));
  } catch (_e) {
    // A corrupt progress record must not abort the migration: start fresh and
    // let the description check (no section left) make the run idempotent.
    return new Set();
  }
}

/** Persist the stripped-id progress record after each item (AC4). */
function writeStrippedIds(db: Database.Database, ids: Set<string>): void {
  db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
    ACCEPTANCE_CRITERIA_STRIPPED_METADATA_KEY,
    JSON.stringify(Array.from(ids)),
  );
}

/**
 * Remove the `## Acceptance Criteria` section from a description.
 *
 * Only the heading line and its body are removed: everything from the heading
 * to the next level-2 heading (`## …`) or the end of the description. That is
 * exactly the region the extractor treats as the section, so a criterion is
 * never removed that was not already copied into the table. Every other line —
 * the title, preceding content, other `##` sections and any trailing content —
 * is preserved byte for byte (AC5).
 *
 * Returns `null` when the description has no AC section.
 */
function stripAcceptanceCriteriaSection(description: string): string | null {
  const lines = description.split('\n');
  const headingIndex = lines.findIndex((line) => AC_SECTION_HEADER_RE.test(line.trim()));
  if (headingIndex < 0) return null;

  let endIndex = lines.length;
  for (let i = headingIndex + 1; i < lines.length; i += 1) {
    if (H2_HEADING_RE.test(lines[i].trim())) {
      endIndex = i;
      break;
    }
  }

  // When the section runs to the end of the description, drop the single blank
  // separator line before it too, so removal does not leave a dangling blank
  // line (or add a trailing newline the original did not have).
  let startIndex = headingIndex;
  if (endIndex === lines.length && startIndex > 0 && lines[startIndex - 1].trim() === '') {
    startIndex -= 1;
  }

  return [...lines.slice(0, startIndex), ...lines.slice(endIndex)].join('\n');
}

/**
 * Strip the `## Acceptance Criteria` section from every migrated description.
 *
 * The table becomes the sole source of truth once this runs (producer decision
 * Q1 = A). A description is rewritten only when the item already has at least
 * one `acceptance_criteria` row, so prose is never dropped without a table copy
 * (AC3): an item with a section but no rows is recorded in `skippedUnparseable`
 * (as `skipped: no rows`) and left untouched.
 *
 * Each stripped id is written to `acceptanceCriteriaStripped` as the run
 * proceeds (AC4), so a resumed run skips the items a previous run handled.
 * `maxItems` stops after that many strips, which tests use to simulate an
 * interruption; `dryRun` computes the same counts without writing anything.
 *
 * Runs on a raw `Database.Database` handle because the migration runs inside
 * the runner's single transaction and must not open a second store connection.
 */
export function stripAcceptanceCriteriaSections(
  db: Database.Database,
  options: { dryRun?: boolean; maxItems?: number } = {},
): AcceptanceCriteriaBackfillSummary {
  const dryRun = options.dryRun === true;
  const summary: AcceptanceCriteriaBackfillSummary = {
    itemsScanned: 0,
    itemsWithSection: 0,
    // The strip inserts nothing: the rows arrived with the back-fill.
    criteriaInserted: 0,
    descriptionsStripped: 0,
    skippedUnparseable: [],
  };

  // A partial/legacy `workitems` table may not carry `description`; there is
  // then nothing to strip and the run is a no-op.
  const workitemsColumns = new Set(
    (db.prepare(`PRAGMA table_info('workitems')`).all() as any[]).map((c) => String(c.name)),
  );
  if (!workitemsColumns.has('description')) return summary;

  // Row counts per item decide whether prose may be removed. The back-fill
  // runs before this migration in the catalog, so a normal upgrade already has
  // the rows; a direct call on a store without the table treats every item as
  // row-less and refuses to strip (AC3).
  const rowCounts = new Map<string, number>();
  if (tablePresent(db, 'acceptance_criteria')) {
    const rows = db
      .prepare('SELECT work_item_id, COUNT(*) AS n FROM acceptance_criteria GROUP BY work_item_id')
      .all() as any[];
    for (const row of rows) rowCounts.set(String(row.work_item_id), Number(row.n));
  }

  const filters: string[] = [];
  if (workitemsColumns.has('status')) filters.push("status <> 'deleted'");
  if (workitemsColumns.has('deletedBy')) filters.push("trim(COALESCE(deletedBy, '')) = ''");
  const where = filters.length > 0 ? `WHERE ${filters.join(' AND ')}` : '';
  const rows = db
    .prepare(`SELECT id, description FROM workitems ${where} ORDER BY id`)
    .all() as any[];

  const stripped = readStrippedIds(db);
  const update = dryRun
    ? null
    : db.prepare('UPDATE workitems SET description = ? WHERE id = ?');

  for (const row of rows) {
    summary.itemsScanned += 1;
    const workItemId = String(row.id);
    const description = String(row.description ?? '');
    const withoutSection = stripAcceptanceCriteriaSection(description);
    // No `## Acceptance Criteria` section: nothing to remove (a previously
    // stripped item lands here too, which is the natural resumability path).
    if (withoutSection === null) continue;
    summary.itemsWithSection += 1;

    // A recorded id whose prose still somehow carries a section is skipped so
    // the progress record is authoritative.
    if (stripped.has(workItemId)) continue;

    // A description may be rewritten only when the table holds a copy of its
    // criteria (AC3).
    //
    // A dry run predicts the outcome of the full `runMigrations` sequence, in
    // which the back-fill runs *before* this migration. So on a store that has
    // not been back-filled yet (no rows, but a section that parses), the dry
    // run treats the item as strip-eligible, matching what the applying run
    // will do. The applying run itself uses the real row counts, never the
    // prediction: a genuinely row-less item is refused.
    const hasRows = (rowCounts.get(workItemId) ?? 0) > 0;
    const wouldBeBackfilled = dryRun && extractAcceptanceCriteria(description).length > 0;
    if (!hasRows && !wouldBeBackfilled) {
      summary.skippedUnparseable.push(workItemId);
      continue;
    }

    summary.descriptionsStripped += 1;
    if (update) {
      update.run(withoutSection, workItemId);
      // Record progress per item so an interrupted run can resume (AC4).
      stripped.add(workItemId);
      writeStrippedIds(db, stripped);
    }

    if (options.maxItems !== undefined && summary.descriptionsStripped >= options.maxItems) break;
  }

  return summary;
}

/**
 * Read-only strip summary for `wl doctor upgrade` (human and `--json`), so
 * `--dry-run` prints the same counts the applying run logs without writing.
 * Returns `null` when the database does not exist or has no `workitems` table.
 */
export function acceptanceCriteriaStripSummary(
  dbPath?: string,
): AcceptanceCriteriaBackfillSummary | null {
  const file = resolveDbPath(dbPath);
  if (!fs.existsSync(file)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    if (!tablePresent(db, 'workitems')) return null;
    return stripAcceptanceCriteriaSections(db, { dryRun: true });
  } catch (_e) {
    return null;
  } finally {
    db?.close();
  }
}

/** One human-readable line summing a strip run (or dry run). */
export function formatAcceptanceCriteriaStripSummary(
  summary: AcceptanceCriteriaBackfillSummary,
): string {
  const skipped =
    summary.skippedUnparseable.length === 0
      ? 'none'
      : `${summary.skippedUnparseable.length} (${summary.skippedUnparseable.join(', ')})`;
  return (
    'Acceptance-criteria strip: ' +
    `scanned ${summary.itemsScanned} item(s), ` +
    `${summary.itemsWithSection} with an AC section, ` +
    `inserted ${summary.criteriaInserted} criterion/criteria, ` +
    `stripped ${summary.descriptionsStripped} description(s), ` +
    `skipped: no rows ${skipped}`
  );
}

function resolveDbPath(dbPath?: string): string {
  if (dbPath) return dbPath;
  const dataPath = getDefaultDataPath();
  return path.join(path.dirname(dataPath), 'worklog.db');
}

// ── Legacy audit-text preservation (WL-0MW1W61CG005K893) ────────────────

type MappedLegacyAudit = {
  readyToClose: number;
  auditedAt: string;
  summary: string;
  author: string;
};

/**
 * Map one legacy `workitems.audit` value onto the `audit_results` columns.
 * Returns `null` when the value cannot be represented (invalid JSON, a bare
 * string, an object without `.text`, an array): those values are preserved
 * verbatim instead of being dropped with the column.
 */
function mapLegacyAudit(raw: unknown): MappedLegacyAudit | null {
  try {
    const parsed = JSON.parse(String(raw));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    if (!(parsed as any).text) return null;
    return {
      readyToClose: (parsed as any).status === 'Complete' ? 1 : 0,
      auditedAt: (parsed as any).time || '',
      summary: String((parsed as any).text),
      author: (parsed as any).author || '',
    };
  } catch (_e) {
    return null;
  }
}

function tablePresent(db: Database.Database, name: string): boolean {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
    .all(name) as any[];
  return rows.length > 0;
}

/** True when `workitems` still carries the legacy `audit` TEXT column. */
function auditColumnPresent(db: Database.Database): boolean {
  try {
    const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
    return cols.some(c => String(c.name) === 'audit');
  } catch (_e) {
    return false;
  }
}

function ensureLegacyAuditPreservedTable(db: Database.Database): void {
  db.exec(`CREATE TABLE IF NOT EXISTS ${LEGACY_AUDIT_PRESERVED_TABLE} (
    work_item_id TEXT PRIMARY KEY,
    audit_text TEXT NOT NULL,
    preserved_at TEXT NOT NULL
  )`);
}

/**
 * Rows whose non-empty legacy audit text has no successor in `audit_results`
 * and no preservation row — i.e. text the drop would destroy.
 */
function orphanedLegacyAuditIds(db: Database.Database): string[] {
  if (!auditColumnPresent(db)) return [];
  const hasResults = tablePresent(db, 'audit_results');
  const hasPreserved = tablePresent(db, LEGACY_AUDIT_PRESERVED_TABLE);
  const rows = db
    .prepare(
      `SELECT w.id AS id FROM workitems w
        WHERE w.audit IS NOT NULL AND trim(w.audit) <> ''
        ${hasResults ? 'AND NOT EXISTS (SELECT 1 FROM audit_results a WHERE a.work_item_id = w.id)' : ''}
        ${hasPreserved ? `AND NOT EXISTS (SELECT 1 FROM ${LEGACY_AUDIT_PRESERVED_TABLE} p WHERE p.work_item_id = w.id)` : ''}
        ORDER BY w.id`,
    )
    .all() as any[];
  return rows.map(r => String(r.id));
}

/**
 * Store the verbatim text of every legacy audit value that has no
 * `audit_results` successor, so the column can be dropped without losing
 * anything. Idempotent (`INSERT OR IGNORE`). Returns the number of rows newly
 * preserved. Exported for tests and for the drop-migration gate.
 */
export function preserveLegacyAuditText(db: Database.Database): number {
  if (!auditColumnPresent(db)) return 0;
  ensureLegacyAuditPreservedTable(db);
  const hasResults = tablePresent(db, 'audit_results');
  const rows = db
    .prepare(
      `SELECT w.id AS id, w.audit AS audit FROM workitems w
        WHERE w.audit IS NOT NULL AND trim(w.audit) <> ''
        ${hasResults ? 'AND NOT EXISTS (SELECT 1 FROM audit_results a WHERE a.work_item_id = w.id)' : ''}`,
    )
    .all() as any[];
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO ${LEGACY_AUDIT_PRESERVED_TABLE} (work_item_id, audit_text, preserved_at) VALUES (?, ?, ?)`,
  );
  const now = new Date().toISOString();
  let preserved = 0;
  for (const row of rows) {
    preserved += stmt.run(String(row.id), String(row.audit), now).changes;
  }
  return preserved;
}

/**
 * Refuse to drop the legacy audit column while any non-empty value has no
 * preserved copy. Throws {@link MigrationUnsafeError}, which aborts the whole
 * `runMigrations` transaction.
 */
export function assertAuditTextPreserved(db: Database.Database): void {
  const orphans = orphanedLegacyAuditIds(db);
  if (orphans.length > 0) {
    throw new MigrationUnsafeError('20260604-drop-audit-column', orphans);
  }
}

/** Blast-radius report for `wl doctor upgrade --dry-run`. */
export interface AuditPreservationSummary {
  /** Items still carrying non-empty legacy audit text. */
  candidates: number;
  /** Candidates already represented in `audit_results`. */
  mappedToAuditResult: number;
  /** Candidates whose text would be (or was) preserved verbatim. */
  preserveOnly: number;
  /** Candidates with a preservation row already in place. */
  alreadyPreserved: number;
  /** Candidates the drop would currently destroy (the gate refuses). */
  orphaned: number;
}

/**
 * Read-only preservation summary for a worklog database. Returns `null` when
 * the database does not exist, has no `workitems` table, or no longer carries
 * the legacy `audit` column (nothing to lose).
 */
export function auditPreservationSummary(dbPath?: string): AuditPreservationSummary | null {
  const file = resolveDbPath(dbPath);
  if (!fs.existsSync(file)) return null;
  let db: Database.Database | null = null;
  try {
    db = new Database(file, { readonly: true });
    if (!tablePresent(db, 'workitems')) return null;
    if (!auditColumnPresent(db)) return null;
    const count = (sql: string): number => {
      try {
        const row = db!.prepare(sql).get() as any;
        return Number(row?.n ?? 0);
      } catch (_e) {
        return 0;
      }
    };
    const base = `FROM workitems w WHERE w.audit IS NOT NULL AND trim(w.audit) <> ''`;
    const candidates = count(`SELECT COUNT(*) AS n ${base}`);
    const hasResults = tablePresent(db, 'audit_results');
    const hasPreserved = tablePresent(db, LEGACY_AUDIT_PRESERVED_TABLE);
    const mappedToAuditResult = hasResults
      ? count(`SELECT COUNT(*) AS n ${base} AND EXISTS (SELECT 1 FROM audit_results a WHERE a.work_item_id = w.id)`)
      : 0;
    const alreadyPreserved = hasPreserved
      ? count(
          `SELECT COUNT(*) AS n ${base} AND EXISTS (SELECT 1 FROM ${LEGACY_AUDIT_PRESERVED_TABLE} p WHERE p.work_item_id = w.id)`,
        )
      : 0;
    return {
      candidates,
      mappedToAuditResult,
      preserveOnly: Math.max(0, candidates - mappedToAuditResult),
      alreadyPreserved,
      orphaned: orphanedLegacyAuditIds(db).length,
    };
  } catch (_e) {
    return null;
  } finally {
    db?.close();
  }
}

/**
 * Which migrations are still pending against an open database, by the same
 * `requiredColumn` contract `listPendingMigrations` uses.
 */
function computePending(db: Database.Database): MigrationInfo[] {
  let existingCols: Set<string>;
  try {
    const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
    existingCols = new Set(cols.map(c => String(c.name)));
  } catch (_e) {
    existingCols = new Set();
  }
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
  const existingTables = new Set(tables.map(t => String(t.name)));
  let existingMeta: Set<string>;
  try {
    const metaRows = db.prepare('SELECT key FROM metadata').all() as any[];
    existingMeta = new Set(metaRows.map(r => String(r.key)));
  } catch (_e) {
    existingMeta = new Set();
  }
  return MIGRATION_CATALOG.filter(m => {
    if (m.requiredColumn.startsWith('__table:')) {
      return !existingTables.has(m.requiredColumn.slice('__table:'.length));
    }
    if (m.requiredColumn.startsWith('__meta:')) {
      return !existingMeta.has(m.requiredColumn.slice('__meta:'.length));
    }
    return !existingCols.has(m.requiredColumn);
  }).map(m => toMigrationInfo(m));
}

function toMigrationInfo(m: MigrationEntry): MigrationInfo {
  const info: MigrationInfo = { id: m.id, description: m.description, safe: m.safe };
  if (m.neutralised === true) info.neutralised = true;
  return info;
}

export function listPendingMigrations(dbPath?: string): MigrationInfo[] {
  const file = resolveDbPath(dbPath);
  if (!fs.existsSync(file)) {
    // Nothing to migrate if DB doesn't exist
    return [];
  }

  const db = new Database(file, { readonly: true });
  try {
    return computePending(db);
  } finally {
    db.close();
  }
}

function makeBackup(dbPath: string, logger?: { info: (s: string) => void; error: (s: string) => void }): string {
  const dir = path.dirname(dbPath);
  const backupsDir = path.join(dir, 'backups');
  if (!fs.existsSync(backupsDir)) {
    fs.mkdirSync(backupsDir, { recursive: true });
  }

  const ts = new Date().toISOString().replace(/[:]/g, '').replace(/\..+/, '');
  const base = path.basename(dbPath);
  const out = path.join(backupsDir, `${base}.${ts}`);

  fs.copyFileSync(dbPath, out);
  // Prune to last 5 backups
  const files = fs.readdirSync(backupsDir)
    .map(f => ({ f, full: path.join(backupsDir, f), mtime: fs.statSync(path.join(backupsDir, f)).mtime.getTime() }))
    .sort((a, b) => b.mtime - a.mtime);
  const keep = 5;
  for (let i = keep; i < files.length; i += 1) {
    try {
      fs.unlinkSync(files[i].full);
    } catch (err) {
      // ignore errors while pruning
      logger?.error?.(`Failed to prune old backup ${files[i].full}: ${(err as Error).message}`);
    }
  }

  logger?.info?.(`Created backup: ${out}`);
  return out;
}

export function runMigrations(opts: RunOptions = {}, dbPath?: string, filter?: { safeOnly?: boolean }): { applied: MigrationInfo[]; backups: string[] } {
  const file = resolveDbPath(dbPath);
  const logger = opts.logger || { info: () => {}, error: () => {} };
  if (!fs.existsSync(file)) {
    return { applied: [], backups: [] };
  }

  const pending = listPendingMigrations(file);
  if (pending.length === 0) {
    // Nothing to migrate. The recorded version can still be stale (a database
    // whose columns were patched out-of-band, or one migrated by an older
    // build), and that state must be correctable — otherwise the
    // "schemaVersion=X but the application expects Y" warning is permanent
    // (WL-0MW1W61CG005K893).
    if (!opts.dryRun) advanceSchemaVersion(file, logger);
    return { applied: [], backups: [] };
  }

  const applicable = filter?.safeOnly ? pending.filter(p => p.safe) : pending;

  if (opts.dryRun) {
    return { applied: applicable, backups: [] };
  }

  if (applicable.length === 0) {
    // Only migrations the caller declined to run are pending: leave the
    // recorded version alone so the next full run is still advertised.
    return { applied: [], backups: [] };
  }

  // If any migrations are present and not confirmed, error.
  if (!opts.confirm) {
    throw new Error('Migrations present but not confirmed. Rerun with --confirm to apply.');
  }

  // Create backup before applying
  let backupPath = '';
  try {
    backupPath = makeBackup(file, logger);
  } catch (err) {
    throw new Error(`Failed to create backup before applying migrations: ${(err as Error).message}`);
  }

  const db = new Database(file);
  const applied: MigrationInfo[] = [];
  try {
    const tx = db.transaction(() => {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
      const existingTables = new Set(tables.map(t => t.name));
      let existingMeta: Set<string>;
      try {
        const metaRows = db.prepare('SELECT key FROM metadata').all() as any[];
        existingMeta = new Set(metaRows.map(r => String(r.key)));
      } catch (_e) {
        existingMeta = new Set();
      }
      for (const m of MIGRATION_CATALOG) {
        if (filter?.safeOnly && !m.safe) continue;
        // Sentinel values starting with __table: represent table-existence checks
        // Sentinel values starting with __meta: represent metadata-key checks
        let alreadyApplied: boolean;
        if (m.requiredColumn.startsWith('__table:')) {
          const tableName = m.requiredColumn.slice('__table:'.length);
          alreadyApplied = existingTables.has(tableName);
        } else if (m.requiredColumn.startsWith('__meta:')) {
          const metaKey = m.requiredColumn.slice('__meta:'.length);
          alreadyApplied = existingMeta.has(metaKey);
        } else {
          const cols = db.prepare(`PRAGMA table_info('workitems')`).all() as any[];
          const existingCols = new Set(cols.map(c => String(c.name)));
          alreadyApplied = existingCols.has(m.requiredColumn);
        }
        if (!alreadyApplied) {
          m.apply(db, logger);
          applied.push(toMigrationInfo(m));
          // Refresh metadata set after each migration in case a migration adds a metadata key
          try {
            const metaRows = db.prepare('SELECT key FROM metadata').all() as any[];
            existingMeta = new Set(metaRows.map(r => String(r.key)));
          } catch (_e) { /* best-effort */ }
          // Refresh tables set after each migration in case a migration creates a table
          const t = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as any[];
          existingTables.clear();
          for (const row of t) existingTables.add(row.name);
        }
      }

      // Record the version only when the schema is genuinely at HEAD. Writing
      // it unconditionally (the pre-fix behaviour) claimed HEAD while a
      // `safeOnly` filter had left unsafe migrations pending
      // (WL-0MW1W61CG005K893).
      try {
        const remaining = computePending(db);
        if (remaining.length === 0) {
          db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
            'schemaVersion',
            CURRENT_SCHEMA_VERSION,
          );
        } else {
          logger.info?.(
            `Not advancing metadata.schemaVersion: ${remaining.length} migration(s) still pending ` +
              `(${remaining.map(r => r.id).join(', ')})`,
          );
        }
      } catch (err) {
        // Best-effort: don't fail migration if metadata update fails, but log
        logger.error?.(`Failed to update metadata.schemaVersion: ${(err as Error).message}`);
      }
    });

    tx();
  } finally {
    db.close();
  }

  return { applied, backups: backupPath ? [backupPath] : [] };
}

/**
 * Best-effort write of the current schema version for a database that has no
 * pending migrations. Called on the zero-pending path so a stale recorded
 * version cannot produce a permanent "expects schemaVersion=9" warning
 * (WL-0MW1W61CG005K893).
 */
function advanceSchemaVersion(
  file: string,
  logger: { info: (s: string) => void; error: (s: string) => void },
): void {
  let db: Database.Database | null = null;
  try {
    db = new Database(file);
    const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get('schemaVersion') as any;
    if (row && String(row.value) === CURRENT_SCHEMA_VERSION) return;
    db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
      'schemaVersion',
      CURRENT_SCHEMA_VERSION,
    );
  } catch (err) {
    logger.error?.(`Failed to update metadata.schemaVersion: ${(err as Error).message}`);
  } finally {
    db?.close();
  }
}
