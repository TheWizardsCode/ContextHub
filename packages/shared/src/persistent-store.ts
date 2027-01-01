/**
 * SQLite-based persistent storage for work items and comments
 */

import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import {
  WorkItem,
  Comment,
  DependencyEdge,
  AuditResult,
  AuditWaiver,
  AcceptanceCriterion,
  ACCEPTANCE_CRITERION_STATUSES,
} from './types.js';
import { normalizeStatusValue } from './status-stage-rules.js';
import { normalizeStartOn } from './start-on.js';
import { assessAuditInvalidate, type AuditInvalidationVerdict } from '@worklog/shared/icons';

/**
 * Info about a pending schema migration.
 */
export interface MigrationInfo {
  id: string;
  description: string;
  safe: boolean;
}

/**
 * Optional services for SqlitePersistentStore.
 */
export interface PersistentStoreServices {
  /**
   * Optional function to list pending migrations.
   * When not provided, the schema-version warning message omits the migration list.
   */
  listPendingMigrations?: (dbPath: string) => MigrationInfo[];
}

/**
 * Result from a full-text search query
 */
export interface FtsSearchResult {
  /** The work item ID */
  itemId: string;
  /** BM25 relevance score (lower = more relevant in SQLite FTS5) */
  rank: number;
  /** Snippet with highlighted matches */
  snippet: string;
  /** Which column the snippet was extracted from */
  matchedColumn: string;
}

interface DbMetadata {
  lastJsonlImportMtime?: number;
  lastJsonlImportAt?: string;
  schemaVersion: number;
}

/**
 * Per-record-type last-export timestamps used for delta-aware export
 * (WL-0MT2KWFUJ001OGHF / WL-0MSAKUBKW006FN8Q).
 *
 * Records whose `updatedAt` (or `createdAt` for comments) is strictly greater
 * than the corresponding timestamp are considered dirty and eligible for a
 * delta (incremental) export. An absent/missing type timestamp means "no
 * baseline" → treat all records of that type as dirty (full export).
 */
/**
 * How the SQLite file is opened.
 *
 * `readOnly` is the cheapest safe open for a reader that must never mutate the
 * store (the Herdr refresh scope, F6 — WL-0MVJV2PX4005JH8D):
 *
 *  - the file is opened with SQLite's READONLY flag and `fileMustExist`, so a
 *    missing store fails instead of being created;
 *  - the write-only pragmas (`journal_mode`, `foreign_keys`) are skipped;
 *  - when the store is already initialised (a `schemaVersion` metadata row
 *    exists — every store written by this code has one) ALL schema and FTS
 *    DDL is skipped, which removes the ~46–70 ms cold open cost (schema
 *    DDL + additive-column `PRAGMA table_info` probes + the FTS5 probe's
 *    virtual-table create/drop) from the refresh path. The FTS availability
 *    flag is derived from `sqlite_master` instead of a write probe.
 *
 * An uninitialised store cannot be served read-only (initialising it is a
 * write), so the constructor throws and the caller fails open.
 */
export interface PersistentStoreOpenOptions {
  /** Open the store read-only and skip DDL when already initialised. */
  readOnly?: boolean;
}

export interface LastExportTimestamps {
  workitems?: string; // ISO 8601 — items changed after this are dirty
  comments?: string;  // ISO 8601 — comments created after this are dirty
  edges?: string;     // ISO 8601 — dependency edges created after this are dirty
  audit_results?: string; // ISO 8601 — audit results after this are dirty
}

// NOTE: `audit_results.fingerprint` (WL-0MUBVH5S0008NQ9K) was added within
// schema version 8 without a version bump. Rather than bump the version — which
// would also require changing the value `src/migrations` writes, across the
// workspace build boundary — `initializeSchema` repairs the column additively
// on open; see REQUIRED_COLUMNS below (WL-0MUEBQLRD00288VV).
//
// Version 10 adds `workitems.startOn` (WL-0MWMGEPY2004EDZ8) and MUST stay in
// step with `CURRENT_SCHEMA_VERSION` in `src/migrations/index.ts`; the two are
// asserted equal by the `startOn` migration tests.
//
// Version 11 adds the `acceptance_criteria` table (WL-0MWXJGVOQ0068QWK): first-
// class acceptance-criteria rows with a stable id, status and ordering, instead
// of criteria living only as prose in `workitems.description`.
//
// `audit_results.fingerprint_schema` (WL-0MXLZN6E1000Z8UE) is likewise an
// in-version additive column: it declares the formula behind a stored
// `fingerprint` so a consumer can re-derive the digest under the same schema.
// It is repaired on open by REQUIRED_COLUMNS below and applied to older stores
// by the `20261213-add-audit-fingerprint-schema` doctor migration.
//
// Version 12 adds the nullable `workitems.findingKey` finding-identity column
// (WL-0MYA7R7E0002LAEW, parent WL-0MY632TU8006N7W7) and its index; it is
// repaired on open by REQUIRED_COLUMNS and applied by the
// `20261230-add-finding-key` doctor migration. Must stay in step with
// `CURRENT_SCHEMA_VERSION` in `src/migrations/index.ts`.
//
// `workitems.claimedAt` (WL-0MYBS242M0032F04) is likewise an in-version
// additive column within schema version 12: it is repaired on open by
// REQUIRED_COLUMNS and applied (with its one-time back-fill) by the
// `20270101-add-claimed-at` doctor migration. No version bump.
const SCHEMA_VERSION = 12;

/**
 * Tables the current code queries without a guard. A store whose `schemaVersion`
 * is current but which is missing one of these is not fully bootstrapped (e.g. a
 * legacy store that `wl doctor upgrade` migrated without the base schema), so it
 * must take the slow path and have the table created (WL-0MVWLBZG4003A803).
 */
const REQUIRED_TABLES = Object.freeze([
  'metadata',
  'workitems',
  'comments',
  'dependency_edges',
  'audit_results',
  'last_export_timestamps',
  'acceptance_criteria',
] as const);

/**
 * DDL for the `acceptance_criteria` table (WL-0MWXJGVOQ0068QWK).
 *
 * Exported so the `wl doctor upgrade` migration entry
 * (`20261128-add-acceptance-criteria` in `src/migrations/index.ts`) creates
 * exactly the table a fresh `wl init` gets — the store and the migration
 * cannot drift. `position` is `NOT NULL` and the status CHECK is generated
 * from {@link ACCEPTANCE_CRITERION_STATUSES}, so the vocabulary is declared
 * once.
 */
export const ACCEPTANCE_CRITERIA_DDL = `
  CREATE TABLE IF NOT EXISTS acceptance_criteria (
    id TEXT PRIMARY KEY NOT NULL,
    work_item_id TEXT NOT NULL,
    position INTEGER NOT NULL,
    text TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'unmet'
      CHECK (status IN (${ACCEPTANCE_CRITERION_STATUSES.map((s) => `'${s}'`).join(', ')})),
    original_text TEXT,
    modification_justification TEXT,
    FOREIGN KEY (work_item_id) REFERENCES workitems(id) ON DELETE CASCADE
  )
`;

/**
 * Indexes for `acceptance_criteria` — a criterion's stated order is unique
 * within its owning item, and `(work_item_id, position)` is the read order.
 */
export const ACCEPTANCE_CRITERIA_INDEXES_DDL = `
  CREATE UNIQUE INDEX IF NOT EXISTS idx_acceptance_criteria_work_item_position
    ON acceptance_criteria(work_item_id, position)
`;

/**
 * A column required by the current code that may be absent from databases
 * created by an older release. `CREATE TABLE IF NOT EXISTS` never alters an
 * existing table, so a column added to a CREATE statement in a later release
 * is missing from those databases and any statement referencing it fails at
 * runtime (e.g. `table audit_results has no column named fingerprint`). Each
 * entry is additive-only DDL (nullable columns only) and is applied
 * idempotently on open.
 */
interface RequiredColumn {
  table: string;
  column: string;
  ddl: string;
  /**
   * Metadata key set once the column has been added — mirrors the sentinel
   * used by the equivalent `src/migrations` entry so the two paths converge.
   */
  sentinel?: string;
}

const REQUIRED_COLUMNS: RequiredColumn[] = [
  {
    table: 'audit_results',
    column: 'fingerprint',
    ddl: 'ALTER TABLE audit_results ADD COLUMN fingerprint TEXT',
    sentinel: 'audit_fingerprint_added',
  },
  // fingerprint_schema (WL-0MXLZN6E1000Z8UE): the formula that produced the
  // stored `fingerprint`. Additive and nullable so an older database keeps
  // working the moment it is opened; a legacy row's NULL schema makes a
  // consumer fail safe to a re-audit. The sentinel mirrors the
  // `20261213-add-audit-fingerprint-schema` doctor migration so the two paths
  // converge.
  {
    table: 'audit_results',
    column: 'fingerprint_schema',
    ddl: 'ALTER TABLE audit_results ADD COLUMN fingerprint_schema INTEGER',
    sentinel: 'audit_fingerprint_schema_added',
  },
  // activityAt (WL-0MUBVH6JM0093KVM): a separate last-activity stamp so comment
  // writes no longer move the audit-relevant `updatedAt`. No sentinel here:
  // the plain column check is sufficient (the column lives on workitems) and
  // avoids leaving the doctor migration pending on freshly created databases.
  {
    table: 'workitems',
    column: 'activityAt',
    ddl: 'ALTER TABLE workitems ADD COLUMN activityAt TEXT',
  },
  // auditWaiver (WL-0MUBVH9FV0027COG): nullable JSON waiver record for the
  // no-audit gate. Additive-only, nullable, and idempotent so older databases
  // keep working; no sentinel (plain column check on workitems).
  {
    table: 'workitems',
    column: 'auditWaiver',
    ddl: 'ALTER TABLE workitems ADD COLUMN auditWaiver TEXT',
  },
  // startOn (WL-0MWMGEPY2004EDZ8): the stored scheduling instant. Additive and
  // nullable so an older database keeps working the moment it is opened; the
  // `startOn = createdAt` back-fill is the doctor migration
  // (`20261118-add-start-on`), which stays PENDING until it runs. The sentinel
  // therefore records only the column add — never the back-fill — so opening
  // the CLI can never silently retire the migration.
  {
    table: 'workitems',
    column: 'startOn',
    ddl: 'ALTER TABLE workitems ADD COLUMN startOn TEXT',
    sentinel: 'startOn_added',
  },
  // findingKey (WL-0MYA7R7E0002LAEW): nullable machine-readable finding
  // identity. Additive only — an older database keeps working the moment it
  // is opened, with legacy rows reading as `null`/absent and no bulk rewrite.
  // The sentinel mirrors the `20261230-add-finding-key` doctor migration so
  // the two paths converge.
  {
    table: 'workitems',
    column: 'findingKey',
    ddl: 'ALTER TABLE workitems ADD COLUMN findingKey TEXT',
    sentinel: 'findingKey_added',
  },
  // claimedAt (WL-0MYBS242M0032F04): the store-derived claim instant. Additive
  // and nullable so an older database keeps working the moment it is opened;
  // the `claimedAt = max(activityAt, updatedAt)` back-fill for already-assigned
  // rows is the doctor migration (`20270101-add-claimed-at`), which stays
  // PENDING until it runs. The sentinel therefore records only the column add
  // — never the back-fill — so opening the CLI can never silently retire the
  // migration.
  {
    table: 'workitems',
    column: 'claimedAt',
    ddl: 'ALTER TABLE workitems ADD COLUMN claimedAt TEXT',
    sentinel: 'claimedAt_added',
  },
];

// ── In-memory cache types (Phase 5) ────────────────────────────────

/**
 * A single entry in the in-memory query cache.
 */
interface CacheEntry {
  value: unknown;
  expiresAt: number;
}

/**
 * Optional caching configuration for SqlitePersistentStore.
 * When not provided, caching defaults are used.
 */
export interface PersistentStoreCacheOptions {
  /**
   * Enable/disable the in-memory query cache.
   * Default: true (enabled).
   */
  enabled?: boolean;
  /**
   * Time-to-live for cached entries in milliseconds.
   * Default: 5000 (5 seconds). Set to 0 to disable caching.
   */
  ttlMs?: number;
  /**
   * Maximum number of cache entries.
   * Default: 500. Oldest entries are evicted when the limit is exceeded.
   */
  maxEntries?: number;
}

/**
 * Normalize a single value for use as a better-sqlite3 binding parameter.
 * better-sqlite3 only accepts: number, string, bigint, Buffer, or null.
 * This function converts unsupported types:
 *  - undefined  -> null
 *  - null       -> null (passthrough)
 *  - boolean    -> 1 or 0
 *  - Date       -> ISO 8601 string via toISOString()
 *  - object/array -> JSON string via JSON.stringify (fallback to String())
 *  - number, string, bigint, Buffer -> passthrough
 */
export function normalizeSqliteValue(v: unknown): number | string | bigint | Buffer | null {
  if (v === undefined) return null;
  if (v === null) return null;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'bigint' || Buffer.isBuffer(v)) {
    return v as number | string | bigint | Buffer;
  }
  if (t === 'boolean') return (v as boolean) ? 1 : 0;
  if (v instanceof Date) return v.toISOString();
  // Fallback: stringify objects (arrays, plain objects, etc.)
  try {
    return JSON.stringify(v);
  } catch (_err) {
    return String(v);
  }
}

/**
 * Normalize an array of values for use as better-sqlite3 binding parameters.
 * Applies {@link normalizeSqliteValue} to each element.
 */
export function normalizeSqliteBindings(values: unknown[]): Array<number | string | bigint | Buffer | null> {
  return values.map(normalizeSqliteValue);
}

/**
 * Unescape backslash escape sequences in a plain-text string before persisting.
 * Converts common two-character escape artifacts (e.g. backslash-n from CLI
 * argument passing) into their actual character equivalents so stored text is
 * human-readable and free of accidental escape artifacts.
 *
 * Only the following sequences are converted (single-pass, left-to-right):
 *   \n  -> newline
 *   \t  -> tab
 *   \r  -> carriage return
 *   \\  -> single backslash
 *
 * All other characters (including quotes and backticks) are left unchanged.
 * This function must NOT be applied to JSON strings or structured fields.
 */
export function unescapeText(s: string): string {
  const map: Record<string, string> = { '\\': '\\', n: '\n', t: '\t', r: '\r' };
  return s.replace(/\\(\\|n|t|r)/g, (_, c: string) => map[c]);
}

/**
 * Parse the nullable JSON `auditWaiver` column into an {@link AuditWaiver}.
 *
 * Defensive: a missing/blank column or malformed JSON yields `null` (not
 * waived) so a corrupt value can never accidentally suppress the no-audit
 * gate (fail-safe). A value is only accepted when it carries a `reason`
 * string; `author`/`waivedAt` are normalised to strings.
 */
export function parseAuditWaiver(value: unknown): AuditWaiver | null {
  if (value === null || value === undefined || value === '') return null;
  try {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (parsed && typeof parsed === 'object' && typeof (parsed as any).reason === 'string') {
      const obj = parsed as any;
      return {
        reason: String(obj.reason),
        author: obj.author === undefined || obj.author === null ? '' : String(obj.author),
        waivedAt: obj.waivedAt === undefined || obj.waivedAt === null ? '' : String(obj.waivedAt),
      };
    }
  } catch (_err) {
    // fall through to null (fail-safe)
  }
  return null;
}

export class SqlitePersistentStore {
  private db: Database.Database;
  private dbPath: string;
  private verbose: boolean;
  /** True when this handle was opened with SQLite's READONLY flag (F6). */
  private _readOnly: boolean = false;
  /** True when this open skipped the schema/migration bootstrap (see the getter). */
  private _schemaBootstrapSkipped: boolean = false;
  private _ftsAvailable: boolean = false;
  /** Result of the single fast-path state query (see {@link readBootstrapState}). */
  private _bootstrapState: { skipDdl: boolean; ftsAvailable: boolean } | null = null;
  private _listPendingMigrations?: (dbPath: string) => MigrationInfo[];

  // ── In-memory cache state (Phase 5) ──────────────────────────────────
  private _cacheEnabled: boolean;
  private _cacheTtlMs: number;
  private _cacheMaxEntries: number;
  private _cache = new Map<string, CacheEntry>();

  constructor(
    dbPath: string,
    verbose: boolean = false,
    services?: PersistentStoreServices,
    cacheOptions?: PersistentStoreCacheOptions,
    openOptions: PersistentStoreOpenOptions = {},
  ) {
    this._listPendingMigrations = services?.listPendingMigrations;
    this.dbPath = dbPath;
    this.verbose = verbose;
    const readOnly = openOptions.readOnly === true;
    this._readOnly = readOnly;

    // Initialize cache settings (Phase 5)
    const envCache = process.env.WL_CACHE_ENABLED !== '0';
    this._cacheEnabled = cacheOptions?.enabled ?? envCache;
    const envTtl = parseInt(process.env.WL_CACHE_TTL_MS ?? '', 10);
    this._cacheTtlMs = cacheOptions?.ttlMs ?? (Number.isFinite(envTtl) ? envTtl : 5000);
    this._cacheMaxEntries = cacheOptions?.maxEntries ?? 500;
    
    // Ensure directory exists
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (error) {
        throw new Error(`Failed to create database directory ${dir}: ${(error as Error).message}`);
      }
    }

    // Open/create database
    try {
      this.db = readOnly
        ? new Database(dbPath, { readonly: true, fileMustExist: true })
        : new Database(dbPath);
      // `journal_mode`/`foreign_keys` are write-path pragmas: they are
      // meaningless on a read-only handle (and `journal_mode = WAL` can fail
      // on one), so the read-only open skips them entirely.
      if (!readOnly) {
        this.db.pragma('journal_mode = WAL'); // Better concurrency
        this.db.pragma('foreign_keys = ON');
      }
      // Keep TUI reads responsive under write contention by using a shorter
      // busy timeout in TUI mode. Override via WL_SQLITE_BUSY_TIMEOUT_MS.
      const configuredBusyTimeout = Number(process.env.WL_SQLITE_BUSY_TIMEOUT_MS);
      const busyTimeoutMs = Number.isFinite(configuredBusyTimeout)
        ? configuredBusyTimeout
        : (process.env.WL_TUI_MODE === '1' ? 250 : 5000);
      this.db.pragma(`busy_timeout = ${Math.max(0, Math.floor(busyTimeoutMs))}`);
    } catch (error) {
      throw new Error(`Failed to open database ${dbPath}: ${(error as Error).message}`);
    }

    // A read-only reader never initialises or repairs a store: that would be a
    // write. It is only usable against an already-initialised store (a
    // `schemaVersion` metadata row exists); otherwise the DDL below throws and
    // the constructor rejects, so callers fail open.
    const skipDdl = readOnly ? this.isSchemaInitialised() : this.readBootstrapState().skipDdl;
    const bootstrapState = readOnly ? null : this._bootstrapState;
    this._schemaBootstrapSkipped = skipDdl;

    if (!skipDdl) {
      // Initialize schema
      try {
        this.initializeSchema();
      } catch (error) {
        throw new Error(`Failed to initialize database schema: ${(error as Error).message}`);
      }
    }

    // Initialize FTS5 index (best-effort; falls back to app-level search if
    // unavailable). On the write fast path the bootstrap-state query already
    // reported whether `worklog_fts` exists, so no extra probe is needed; if
    // the table is genuinely absent (e.g. FTS5 was unavailable when the store
    // was created) the full create still runs, so a later-available FTS5 is
    // picked up. A read-only handle never writes.
    if (!skipDdl) {
      this._ftsAvailable = this.initializeFts();
    } else if (bootstrapState) {
      this._ftsAvailable = bootstrapState.ftsAvailable || this.initializeFts();
    } else {
      this._ftsAvailable = this.detectFtsAvailable();
    }
  }

  /**
   * Whether FTS5 full-text search is available in this SQLite build
   */
  get ftsAvailable(): boolean {
    return this._ftsAvailable;
  }

  /**
   * Whether this handle is read-only (no writes, no DDL — F6).
   */
  get readOnly(): boolean {
    return this._readOnly;
  }

  /**
   * Whether this open skipped the schema/migration bootstrap because the store
   * was already fully migrated (WL-0MVWLBZG4003A803). Exposed for tests and
   * diagnostics; read-only handles also report `true` when they skip DDL.
   */
  get schemaBootstrapSkipped(): boolean {
    return this._schemaBootstrapSkipped;
  }

  /**
   * True when the store has already been initialised: a `schemaVersion`
   * metadata row exists. `initializeSchema` writes that row, so its presence
   * implies every table/index the current code queries exists. A missing
   * `metadata` table (a brand-new or corrupt file) reads as uninitialised.
   */
  private isSchemaInitialised(): boolean {
    try {
      return this.getMetadata('schemaVersion') !== null;
    } catch (_err) {
      return false;
    }
  }

  /**
   * True when the store is fully bootstrapped at the current schema version:
   * `schemaVersion` equals {@link SCHEMA_VERSION}, every {@link REQUIRED_TABLES}
   * table exists, and every additive column the current code requires is
   * present — plus whether the FTS index table already exists. This is the
   * precondition for skipping the DDL bootstrap entirely (WL-0MVWLBZG4003A803).
   *
   * The extra table/column checks are deliberate: `schemaVersion` alone cannot
   * gate safely. The additive columns (`audit_results.fingerprint`,
   * `workitems.activityAt`, `workitems.auditWaiver`) were added *within* the
   * schema version, and a legacy store can be migrated to the current version
   * while still missing base tables (the previous unconditional
   * `CREATE TABLE IF NOT EXISTS` self-healed that). Checking them is one
   * `sqlite_master` read plus a handful of read-only `PRAGMA table_info` probes
   * (no DDL); anything missing falls through to the slow path, which creates or
   * repairs it exactly as before.
   *
   * A missing `metadata` table (a brand-new or corrupt file) makes the query
   * fail, which reads as "not current" and runs the slow path unchanged.
   */
  private readBootstrapState(): { skipDdl: boolean; ftsAvailable: boolean } {
    try {
      const lookedUpTables: readonly string[] = [...REQUIRED_TABLES, 'worklog_fts'];
      const rows = this.db
        .prepare(
          `SELECT 'schemaVersion' AS kind, value AS value FROM metadata WHERE key = 'schemaVersion'
           UNION ALL
           SELECT 'table' AS kind, name AS value FROM sqlite_master
            WHERE type = 'table' AND name IN (${lookedUpTables.map(() => '?').join(', ')})`,
        )
        .all(...lookedUpTables) as Array<{ kind: string; value: string }>;
      let schemaVersion: string | null = null;
      const presentTables = new Set<string>();
      for (const row of rows) {
        if (row.kind === 'schemaVersion') schemaVersion = row.value;
        else presentTables.add(row.value);
      }
      const current =
        schemaVersion !== null &&
        parseInt(schemaVersion, 10) === SCHEMA_VERSION &&
        REQUIRED_TABLES.every((table) => presentTables.has(table)) &&
        this.findMissingRequiredColumns().length === 0;
      this._bootstrapState = { skipDdl: current, ftsAvailable: presentTables.has('worklog_fts') };
      return this._bootstrapState;
    } catch (_err) {
      this._bootstrapState = { skipDdl: false, ftsAvailable: false };
      return this._bootstrapState;
    }
  }

  /**
   * The {@link REQUIRED_COLUMNS} entries absent from this store. Read-only
   * (one `PRAGMA table_info` per table), shared by the fast-path gate and
   * {@link repairRequiredColumns} so the check and the repair cannot drift.
   */
  private findMissingRequiredColumns(): RequiredColumn[] {
    const missing: RequiredColumn[] = [];
    for (const req of REQUIRED_COLUMNS) {
      const cols = this.db.prepare(`PRAGMA table_info('${req.table}')`).all() as Array<{ name: string }>;
      if (!cols.some((c) => String(c.name) === req.column)) missing.push(req);
    }
    return missing;
  }

  /**
   * Read-only FTS availability probe: the index table already exists when the
   * store is initialised, so this is a pure `sqlite_master` read (no virtual
   * table create/drop, unlike {@link initializeFts}).
   */
  private detectFtsAvailable(): boolean {
    try {
      const row = this.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'worklog_fts'")
        .get() as { name?: string } | undefined;
      return row !== undefined && row.name === 'worklog_fts';
    } catch (_err) {
      return false;
    }
  }

  /**
   * Initialize database schema
   */
  private initializeSchema(): void {
    // Create metadata table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS metadata (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      )
    `);

    // Create work items table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS workitems (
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
        claimedAt TEXT,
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
        githubIssueUpdatedAt TEXT
        ,needsProducerReview INTEGER NOT NULL DEFAULT 0
        ,auditWaiver TEXT
       )
    `);

    // NOTE: Historically this method performed non-destructive schema migrations
    // (ALTER TABLE ADD COLUMN ...) when opening an existing database. That caused
    // silent schema changes on first-run after upgrading the CLI with no backup
    // or audit trail, so migrations are centralized in src/migrations and
    // surfaced via `wl doctor upgrade`. The one exception is the additive
    // compatibility repair below: a column the current code requires but that is
    // absent from an older database is added with idempotent, additive-only DDL,
    // because leaving it missing breaks core writes (e.g. `table audit_results
    // has no column named fingerprint`) and background commands swallow the error.

    // If the database is newly created (no schemaVersion metadata present) set
    // the current schema version so the migration runner can detect pending
    // migrations on existing DBs.
    const schemaVersionRaw = this.getMetadata('schemaVersion');
    const isNewDb = !schemaVersionRaw;
    if (isNewDb) {
      this.setMetadata('schemaVersion', SCHEMA_VERSION.toString());
    }

    // Determine test environment early so we can suppress operator-facing
    // warnings during automated test runs.
    const runningInTest = process.env.NODE_ENV === 'test' || Boolean(process.env.JEST_WORKER_ID);

    // Create comments table
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS comments (
        id TEXT PRIMARY KEY,
        workItemId TEXT NOT NULL,
        author TEXT NOT NULL,
        comment TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        refs TEXT NOT NULL,
        githubCommentId INTEGER,
        githubCommentUpdatedAt TEXT,
      FOREIGN KEY (workItemId) REFERENCES workitems(id) ON DELETE CASCADE
      )
    `);

    // Note: Do not perform ALTERs to existing databases here. The CREATE TABLE
    // above includes the latest comment columns for newly created DBs; upgrades
    // must be performed via the migration runner (`wl doctor upgrade`).

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS dependency_edges (
        fromId TEXT NOT NULL,
        toId TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        PRIMARY KEY (fromId, toId),
        FOREIGN KEY (fromId) REFERENCES workitems(id) ON DELETE CASCADE
      )
    `);

    // `toId` deliberately carries **no** foreign key: a dependency edge may
    // target an item that lives in another project's store (cross-repo
    // dependencies, parent WL-0MVWABT2Z001XMSD, design constraint D2). The
    // local `fromId` endpoint stays constrained, and deleting an item still
    // removes every edge that references it explicitly (`deleteWorkItem`),
    // so the removed `ON DELETE CASCADE` behaviour is preserved in code.
    // Existing databases are migrated by
    // `20261102-drop-dependency-edge-target-fk`.

    // Record that migration's sentinel when the table already has the required
    // shape (a fresh database, or one already migrated), so the doctor
    // migration does not stay pending forever on healthy stores — the same
    // "converge with the repair path" rule the additive column repairs follow.
    try {
      const dependencyEdgeFks = this.db
        .prepare(`PRAGMA foreign_key_list('dependency_edges')`)
        .all() as Array<{ from?: unknown }>;
      if (
        !dependencyEdgeFks.some((fk) => String(fk.from) === 'toId') &&
        this.getMetadata('dependency_edges_foreign_target') !== '1'
      ) {
        this.setMetadata('dependency_edges_foreign_target', '1');
      }
    } catch (_e) {
      /* best-effort: never fail an open because a sentinel could not be written */
    }

    // Create audit_results table for storing the latest audit per work item
    // This table is the sole source of truth for audit state (see WL-0MPZNJVWT000IKG7).
    // Only one row per work item is kept (latest-only, upsert via INSERT OR REPLACE).
    // fingerprint: optional content-fingerprint for content-based freshness gate
    // (WL-0MUBVH5S0008NQ9K). Existing rows without a fingerprint fall back to the
    // legacy 60 s time gate.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS audit_results (
        work_item_id TEXT PRIMARY KEY,
        ready_to_close INTEGER NOT NULL DEFAULT 0,
        audited_at TEXT NOT NULL,
        summary TEXT,
        raw_output TEXT,
        author TEXT,
        fingerprint TEXT,
        fingerprint_schema INTEGER,
        FOREIGN KEY (work_item_id) REFERENCES workitems(id) ON DELETE CASCADE
      )
    `);

    // Create acceptance_criteria table: one row per acceptance criterion, with
    // its own stable id, status, stated order and (for `modified` rows) the
    // original wording plus the justification for the change
    // (WL-0MWXJGVOQ0068QWK). `ON DELETE CASCADE` ties a criterion's lifetime to
    // its owning work item; `(work_item_id, position)` is unique so the stated
    // order can never hold duplicates. DDL lives in
    // {@link ACCEPTANCE_CRITERIA_DDL} so the doctor migration reuses it.
    this.db.exec(ACCEPTANCE_CRITERIA_DDL);
    this.db.exec(ACCEPTANCE_CRITERIA_INDEXES_DDL);

    // Create last_export_timestamps table for tracking per-record-type
    // last-export watermarks used by delta (incremental) sync
    // (WL-0MT2KWFUJ001OGHF / WL-0MSAKUBKW006FN8Q). Only the four known
    // record types are stored; each holds a single ISO-8601 watermark.
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS last_export_timestamps (
        record_type TEXT PRIMARY KEY,
        exported_at TEXT NOT NULL
      )
    `);

    // Create indexes for common queries
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_workitems_status ON workitems(status);
      CREATE INDEX IF NOT EXISTS idx_workitems_priority ON workitems(priority);
      CREATE INDEX IF NOT EXISTS idx_workitems_sortIndex ON workitems(sortIndex);
      CREATE INDEX IF NOT EXISTS idx_workitems_parent_sortIndex ON workitems(parentId, sortIndex);
      CREATE INDEX IF NOT EXISTS idx_workitems_parentId ON workitems(parentId);
      CREATE INDEX IF NOT EXISTS idx_comments_workItemId ON comments(workItemId);
      CREATE INDEX IF NOT EXISTS idx_dependency_edges_fromId ON dependency_edges(fromId);
      CREATE INDEX IF NOT EXISTS idx_dependency_edges_toId ON dependency_edges(toId);
    `);

    // ── Additive schema repair (WL-0MUEBQLRD00288VV) ───────────────────
    // `CREATE TABLE IF NOT EXISTS` never alters an existing table, so a column
    // added to a CREATE statement in a later release is absent from databases
    // created by an older build. Ensure every column the current code requires
    // exists, using additive-only, idempotent DDL, so all consumers (CLI,
    // shared package, plugins) work without a manual migration step. A failure
    // is surfaced with a clear remediation rather than a raw SQLite error.
    if (!isNewDb) {
      try {
        this.repairRequiredColumns();
      } catch (err) {
        throw new Error(
          `Database at ${this.dbPath} is missing a column required by this version of Worklog, and it could not be added automatically: ${(err as Error).message}. ` +
          `Run 'wl doctor upgrade --confirm' to apply pending migrations, then retry.`
        );
      }
      // The repair records the same sentinel the `20260923-add-audit-fingerprint`
      // doctor migration uses, so the two paths converge and the migration
      // becomes a no-op once repaired. Legacy databases older than the current
      // schema still get the original advisory warning (unchanged behaviour);
      // the additive repair above has already fixed the columns the current
      // code needs.
      const existingVersion = schemaVersionRaw ? parseInt(schemaVersionRaw, 10) : 1;
      if (!runningInTest && existingVersion < SCHEMA_VERSION) {
        let pendingMsg = "see 'wl doctor upgrade' to list and apply pending migrations";
        try {
          const pending = this._listPendingMigrations?.(this.dbPath);
          if (pending && pending.length > 0) {
            const ids = pending.map(p => p.id).join(', ');
            pendingMsg = `pending migrations: ${ids}. Run 'wl doctor upgrade --dry-run' to preview and '--confirm' to apply`;
          }
        } catch (_err) {
          // Best-effort: listing migrations must never prevent opening the DB.
        }
        console.warn(
          `Worklog: database at ${this.dbPath} has schemaVersion=${existingVersion} but the application expects schemaVersion=${SCHEMA_VERSION}. ` +
          `Required columns were repaired automatically. ${pendingMsg} (migrations live in src/migrations)`
        );
      }
    }

    // startOn index (WL-0MWMGEPY2004EDZ8) — created AFTER the additive column
    // repair above: on a store that predates the column, `CREATE INDEX ... ON
    // workitems(startOn)` inside the batch above would fail with "no such
    // column", so the index has to follow the repair that adds it. Idempotent
    // and cheap; the doctor migration creates the same index so a store
    // upgraded by `wl doctor upgrade` alone is complete. The default-startOn
    // filter query uses this index instead of scanning the table.
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_workitems_startOn ON workitems(startOn)'
    );

    // findingKey index (WL-0MYA7R7E0002LAEW) — created AFTER the additive
    // column repair above, for the same reason as `startOn`: on a store that
    // predates the column, an index statement inside the earlier batch would
    // fail with "no such column". Idempotent and cheap; the doctor migration
    // creates the same index so a store upgraded by `wl doctor upgrade` alone
    // is complete. The finding-key lookup query uses this index instead of
    // scanning the table.
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS idx_workitems_findingKey ON workitems(findingKey)'
    );
  }

  /**
   * Ensure every column required by the current code exists on existing tables,
   * using additive-only, idempotent DDL. Returns the repairs actually applied.
   * Throws when a required column is missing and cannot be added (e.g. a
   * read-only database) — the caller wraps this in a clear, actionable error.
   */
  private repairRequiredColumns(): RequiredColumn[] {
    const applied: RequiredColumn[] = [];
    for (const req of this.findMissingRequiredColumns()) {
      this.db.exec(req.ddl);
      if (req.sentinel) {
        this.setMetadata(req.sentinel, '1');
      }
      applied.push(req);
    }
    return applied;
  }

  /**
   * Get metadata value
   */
  getMetadata(key: string): string | null {
    const stmt = this.db.prepare('SELECT value FROM metadata WHERE key = ?');
    const row = stmt.get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  /**
   * Set metadata value
   */
  setMetadata(key: string, value: string): void {
    const stmt = this.db.prepare(
      'INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)'
    );
    stmt.run(key, value);
  }

  /**
   * Get all metadata
   */
  getAllMetadata(): DbMetadata {
    const schemaVersion = parseInt(this.getMetadata('schemaVersion') || '1', 10);
    const lastJsonlImportAt = this.getMetadata('lastJsonlImportAt') || undefined;
    const lastJsonlImportMtimeStr = this.getMetadata('lastJsonlImportMtime');
    const lastJsonlImportMtime = lastJsonlImportMtimeStr 
      ? parseInt(lastJsonlImportMtimeStr, 10) 
      : undefined;

    return {
      schemaVersion,
      lastJsonlImportAt,
      lastJsonlImportMtime,
    };
  }

  /**
   * Read the per-record-type last-export watermarks used by delta (incremental)
   * sync (WL-0MT2KWFUJ001OGHF). Returns an object with the watermark timestamp
   * for each record type that has one; absent types are `undefined` (treated as
   * "no baseline" → full export by the caller).
   */
  getLastExportTimestamps(): LastExportTimestamps {
    const stmt = this.db.prepare('SELECT record_type, exported_at FROM last_export_timestamps');
    const rows = stmt.all() as Array<{ record_type: string; exported_at: string }>;
    const out: LastExportTimestamps = {};
    for (const row of rows) {
      if (row.record_type === 'workitems') out.workitems = row.exported_at;
      else if (row.record_type === 'comments') out.comments = row.exported_at;
      else if (row.record_type === 'edges') out.edges = row.exported_at;
      else if (row.record_type === 'audit_results') out.audit_results = row.exported_at;
    }
    return out;
  }

  /**
   * Upsert the per-record-type last-export watermarks. Passing `undefined` for
   * a type leaves that type's existing watermark untouched (or absent if never
   * set).
   */
  setLastExportTimestamps(ts: LastExportTimestamps): void {
    const upsert = this.db.prepare(
      'INSERT OR REPLACE INTO last_export_timestamps (record_type, exported_at) VALUES (?, ?)'
    );
    if (ts.workitems !== undefined) upsert.run('workitems', ts.workitems);
    if (ts.comments !== undefined) upsert.run('comments', ts.comments);
    if (ts.edges !== undefined) upsert.run('edges', ts.edges);
    if (ts.audit_results !== undefined) upsert.run('audit_results', ts.audit_results);
  }

  /**
   * Delta-sync cadence metadata (WL-0MT2KY0RQ008F50Q / WL-0MSAKUBKW006FN8Q),
   * persisted by the push path after each successful delta/full sync:
   *   - `deltaSyncCount` — number of consecutive delta syncs since the last
   *     full snapshot (full snapshots reset it to 0).
   *   - `deltaBytes`     — accumulated JSONL bytes pushed since the last full
   *     snapshot.
   *
   * Stored as dedicated rows in `last_export_timestamps` (special record
   * types `__delta_count__` / `__delta_bytes__`); the watermark reader
   * (`getLastExportTimestamps`) ignores these rows, so they never collide
   * with per-type watermarks. When no full-snapshot cadence policy is in
   * place the rows simply never appear and the default (0, 0) is returned.
   */
  getDeltaSyncMetadata(): { deltaSyncCount: number; deltaBytes: number } {
    const stmt = this.db.prepare('SELECT record_type, exported_at FROM last_export_timestamps WHERE record_type IN (?, ?)');
    const rows = stmt.all('__delta_count__', '__delta_bytes__') as Array<{ record_type: string; exported_at: string }>;
    let deltaSyncCount = 0;
    let deltaBytes = 0;
    for (const row of rows) {
      const parsed = Number(row.exported_at);
      if (Number.isFinite(parsed)) {
        if (row.record_type === '__delta_count__') deltaSyncCount = parsed;
        else deltaBytes = parsed;
      }
    }
    return { deltaSyncCount, deltaBytes };
  }

  /**
   * Persist the delta-sync cadence metadata ({@link getDeltaSyncMetadata}).
   */
  setDeltaSyncMetadata(deltaSyncCount: number, deltaBytes: number): void {
    const upsert = this.db.prepare(
      'INSERT OR REPLACE INTO last_export_timestamps (record_type, exported_at) VALUES (?, ?)'
    );
    upsert.run('__delta_count__', String(deltaSyncCount));
    upsert.run('__delta_bytes__', String(deltaBytes));
  }

  /**
   * Save a work item
   */
  saveWorkItem(item: WorkItem): void {
    // Use INSERT ... ON CONFLICT DO UPDATE to avoid triggering DELETE (which would cascade and remove comments)
    const stmt = this.db.prepare(`
      INSERT INTO workitems
      (id, title, description, status, priority, sortIndex, parentId, createdAt, updatedAt, activityAt, startOn, findingKey, claimedAt, tags, assignee, stage, issueType, createdBy, deletedBy, deleteReason, risk, effort, githubIssueNumber, githubIssueId, githubIssueUpdatedAt, needsProducerReview, auditWaiver)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        description = excluded.description,
        status = excluded.status,
        priority = excluded.priority,
        sortIndex = excluded.sortIndex,
        parentId = excluded.parentId,
        createdAt = excluded.createdAt,
        updatedAt = excluded.updatedAt,
        activityAt = excluded.activityAt,
        startOn = excluded.startOn,
        findingKey = excluded.findingKey,
        claimedAt = excluded.claimedAt,
        tags = excluded.tags,
        assignee = excluded.assignee,
        stage = excluded.stage,
        issueType = excluded.issueType,
        createdBy = excluded.createdBy,
        deletedBy = excluded.deletedBy,
        deleteReason = excluded.deleteReason,
        risk = excluded.risk,
        effort = excluded.effort,
        githubIssueNumber = excluded.githubIssueNumber,
        githubIssueId = excluded.githubIssueId,
        githubIssueUpdatedAt = excluded.githubIssueUpdatedAt,
        needsProducerReview = excluded.needsProducerReview,
        auditWaiver = excluded.auditWaiver
    `);

    // Normalize status to canonical hyphenated form on write (e.g. in_progress -> in-progress).
    // This ensures all stored data uses consistent status values, eliminating the need for
    // runtime normalization elsewhere.
    const normalizedStatus = normalizeStatusValue(item.status) ?? item.status;

    // Unescape plain-text fields so backslash escape artifacts (e.g. \n from
    // CLI argument passing) are stored as the intended characters.
    // Structured/JSON fields (tags, refs) must NOT be unescaped here.
    const titleVal = unescapeText(item.title ?? '');
    const descriptionVal = unescapeText(item.description ?? '');
    const deleteReasonVal = unescapeText(item.deleteReason ?? '');

    // Ensure we never pass `undefined` into better-sqlite3 bindings (it only
    // accepts numbers, strings, bigints, buffers and null). Normalize tags to
    // a JSON string and convert any undefined to null before running.
    const tagsVal = Array.isArray(item.tags) ? JSON.stringify(item.tags) : JSON.stringify([]);
    // activityAt tracks last activity and is always >= updatedAt. Comment
    // writes pass an explicit activityAt (>= updatedAt); every other write
    // only moves updatedAt, so taking the later of the two here keeps the
    // invariant without touching every write site (WL-0MUBVH6JM0093KVM).
    const activityAtVal = item.activityAt && item.activityAt > item.updatedAt
      ? item.activityAt
      : item.updatedAt;
    // The waiver is stored as a JSON object (machine-readable) in a single
    // nullable column; absent = null = not waived (fail-safe).
    const auditWaiverVal = item.auditWaiver ? JSON.stringify(item.auditWaiver) : null;
    // `startOn` is always populated with the effective instant
    // (`startOn ?? createdAt`, WL-0MWMGEPY2004EDZ8) so scheduling queries
    // compare one non-null column and never need COALESCE over two.
    const startOnVal = normalizeStartOn(item.startOn, item.createdAt);
    // `findingKey` is nullable: an absent or empty value stores NULL so
    // `--finding-key ""` clears it (WL-0MYA7R7E0002LAEW).
    const findingKeyVal = item.findingKey ? item.findingKey : null;
    // `claimedAt` is store-derived from the assignee transition
    // (WL-0MYBS242M0032F04): an empty assignee always clears it; a
    // transition to a different non-empty assignee re-stamps it with the
    // write's effective activity instant; an unchanged assignee keeps the
    // stored instant (so status/stage edits, comments, re-sort and sync
    // merges never move a claim). A brand-new row may carry an explicit
    // `claimedAt` (import); otherwise it is stamped like a transition.
    const existingForClaim = this.db
      .prepare('SELECT assignee, claimedAt FROM workitems WHERE id = ?')
      .get(item.id) as { assignee?: string; claimedAt?: string | null } | undefined;
    const nextAssignee = item.assignee ?? '';
    let claimedAtVal: string | null;
    if (!nextAssignee) {
      claimedAtVal = null;
    } else if (!existingForClaim) {
      claimedAtVal = item.claimedAt || activityAtVal;
    } else if ((existingForClaim.assignee ?? '') !== nextAssignee) {
      claimedAtVal = activityAtVal;
    } else {
      claimedAtVal = existingForClaim.claimedAt || null;
    }
    const values: any[] = [
      item.id,
      titleVal,
      descriptionVal,
      normalizedStatus,
      item.priority,
      item.sortIndex,
      item.parentId ?? null,
      item.createdAt,
      item.updatedAt,
      activityAtVal,
      startOnVal,
      findingKeyVal,
      claimedAtVal,
      tagsVal,
      item.assignee ?? '',
      item.stage ?? '',
      item.issueType ?? '',
      item.createdBy ?? '',
      item.deletedBy ?? '',
      deleteReasonVal,
      item.risk ?? '',
      item.effort ?? '',
      item.githubIssueNumber ?? null,
      item.githubIssueId ?? null,
      item.githubIssueUpdatedAt ?? null,
      item.needsProducerReview ? 1 : 0,
      auditWaiverVal,
    ];

    const normalized = normalizeSqliteBindings(values);

    // Diagnostic logging: when WL_DEBUG_SQL_BINDINGS is set print the type
    // and a safe representation of each binding before calling stmt.run.
    // This is temporary and intended to help identify unsupported binding
    // types during test runs (e.g. Date objects, functions, symbols).
    if (process.env.WL_DEBUG_SQL_BINDINGS) {
      try {
        // Log the incoming work item shape so we can see unexpected types on properties
        const itemRepr: any = {};
        for (const k of Object.keys(item)) {
          try {
            const v = (item as any)[k];
            itemRepr[k] = { type: v === null ? 'null' : typeof v, constructor: v && v.constructor ? v.constructor.name : null };
          } catch (_e) {
            itemRepr[k] = { type: 'unreadable' };
          }
        }
        console.error('WL_DEBUG_SQL_BINDINGS saveWorkItem incoming item keys:', JSON.stringify(itemRepr, null, 2));
        const rawRows = values.map((v, i) => ({ index: i, type: v === null ? 'null' : typeof v, constructor: v && v.constructor ? v.constructor.name : null, value: (() => { try { return v; } catch (_) { return '<unreadable>'; } })() }));
        console.error('WL_DEBUG_SQL_BINDINGS saveWorkItem raw values:', JSON.stringify(rawRows, null, 2));
      } catch (_err) {
        console.error('WL_DEBUG_SQL_BINDINGS saveWorkItem: failed to prepare raw values log');
      }
    }

    if (process.env.WL_DEBUG_SQL_BINDINGS) {
      const safeRepr = (x: any) => {
        try {
          if (x === null) return 'null';
          if (Buffer.isBuffer(x)) return `<Buffer length=${x.length}>`;
          const t = typeof x;
          if (t === 'string' || t === 'number' || t === 'boolean' || t === 'bigint') return String(x);
          // JSON.stringify may throw for circular structures
          return JSON.stringify(x);
        } catch (err) {
          try {
            return String(x);
          } catch (_e) {
            return '<unserializable>';
          }
        }
      };

      try {
        const rows = normalized.map((v, i) => ({ index: i, type: v === null ? 'null' : typeof v, value: safeRepr(v) }));
        // Use console.error so test runners capture the output even on failures
        console.error('WL_DEBUG_SQL_BINDINGS saveWorkItem bindings:', JSON.stringify(rows, null, 2));
      } catch (_err) {
        // best-effort logging; do not interfere with normal flow
        console.error('WL_DEBUG_SQL_BINDINGS saveWorkItem: failed to prepare bindings log');
      }
    }

    stmt.run(...normalized);
    this.invalidateWorkItemCaches();
    this.cacheInvalidate(`workitem_${item.id}`);
  }

  /**
   * Get a work item by ID
   */
  getWorkItem(id: string): WorkItem | null {
    const cacheKey = `workitem_${id}`;
    const cached = this.cacheGet<WorkItem | null>(cacheKey);
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM workitems WHERE id = ?');
    const row = stmt.get(id) as any;
    
    if (!row) {
      this.cacheSet(cacheKey, null);
      return null;
    }

    const result = this.rowToWorkItem(row);
    this.cacheSet(cacheKey, result);
    return result;
  }

  /**
   * Find the work items whose stored `findingKey` equals `findingKey`.
   *
   * Queries the indexed `findingKey` column directly (`idx_workitems_findingKey`)
   * rather than loading every row and filtering in memory, so the lookup stays
   * an index seek (WL-0MYA7R8UE000XEXW). Ordered by id for a deterministic
   * result. Soft-deleted rows are included — filtering those is a caller
   * policy (`isSoftDeleted`), not a property of the lookup.
   *
   * @param findingKey - Exact stored key; an empty string matches nothing.
   * @returns The matching work items (possibly more than one).
   */
  getByFindingKey(findingKey: string): WorkItem[] {
    if (!findingKey) return [];
    const stmt = this.db.prepare(
      'SELECT * FROM workitems WHERE findingKey = ? ORDER BY id'
    );
    const rows = stmt.all(findingKey) as any[];
    return rows.map(row => this.rowToWorkItem(row));
  }

  /**
   * Find the single work item carrying `findingKey` in ANY status (including
   * soft-deleted), optionally scoped to ids starting `<prefix>-`
   * (WL-0MY9AWEOK00000HI). A non-deleted match is preferred over a deleted
   * one; within the same class the newest `createdAt` wins. An empty key
   * matches nothing.
   *
   * @param findingKey - Exact stored key; an empty string matches nothing.
   * @param prefix - Optional id prefix scope (`<prefix>-`).
   * @returns The preferred matching item, or null when none matches.
   */
  findByFindingKey(findingKey: string, prefix?: string): WorkItem | null {
    if (!findingKey) return null;
    const params: string[] = [findingKey];
    let prefixClause = '';
    if (prefix) {
      prefixClause = " AND id LIKE ? ESCAPE '\\'";
      params.push(`${this.escapeLikePattern(prefix)}-%`);
    }
    const stmt = this.db.prepare(`
      SELECT * FROM workitems
      WHERE findingKey = ?${prefixClause}
      ORDER BY
        CASE WHEN status = 'deleted' OR COALESCE(deletedBy, '') != '' THEN 1 ELSE 0 END ASC,
        createdAt DESC,
        id DESC
      LIMIT 1
    `);
    const row = stmt.get(...params) as any;
    return row ? this.rowToWorkItem(row) : null;
  }

  /**
   * Count work items
   */
  countWorkItems(): number {
    const cached = this.cacheGet<number>('countWorkItems');
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT COUNT(*) as count FROM workitems');
    const row = stmt.get() as { count: number };
    this.cacheSet('countWorkItems', row.count);
    return row.count;
  }

  /**
   * Find the most recent non-terminal work item whose *normalized* title
   * equals `normalizedTitle` and whose creation time is strictly after
   * `now - windowMs`. Used by the `wl create` dedup guard
   * (WL-0MSTNG2QF0049B97) — see `WorklogDatabase.getRecentDuplicate`.
   *
   * The stored title is normalized in SQL the same way
   * `normalizeTitleForMatch` normalizes the query side: case-folded with
   * tab/CR/LF/space removed, so `"Same Title"` vs `"same  title"` compare
   * equal. A direct SQL query (rather than filtering `getAllWorkItems()` in
   * memory) keeps the guard cheap and always reads the freshest rows.
   *
   * @param normalizedTitle - Canonical key from `normalizeTitleForMatch()`.
   * @param windowMs - Look-back window in milliseconds.
   * @param prefix - Prefix scope; only ids starting with `<prefix>-` match.
   * @returns The newest matching `WorkItem`, or null when none matches.
   */
  getRecentDuplicateByNormalizedTitle(
    normalizedTitle: string,
    windowMs: number,
    prefix: string,
  ): WorkItem | null {
    const cutoff = new Date(Date.now() - windowMs).toISOString();
    const stmt = this.db.prepare(`
      SELECT * FROM workitems
      WHERE status IN ('open', 'in-progress', 'blocked')
        AND createdAt > ?
        AND LOWER(REPLACE(REPLACE(REPLACE(REPLACE(title, char(9), ''), char(10), ''), char(13), ''), ' ', '')) = ?
        AND id LIKE ? ESCAPE '\\'
      ORDER BY createdAt DESC
      LIMIT 1
    `);
    const row = stmt.get(
      cutoff,
      normalizedTitle,
      `${this.escapeLikePattern(prefix)}-%`,
    ) as any;
    if (!row) return null;
    return this.rowToWorkItem(row);
  }

  /**
   * Escape LIKE wildcards (`%`, `_`) and the escape character itself so a
   * user-supplied prefix cannot act as a wildcard in an `id LIKE ?` clause.
   */
  private escapeLikePattern(value: string): string {
    return value.replace(/[\\%_]/g, (ch) => `\\${ch}`);
  }

  /**
   * Ids of **live** rows whose stored `startOn` column is `NULL` or blank.
   *
   * The column's invariant is "always populated with the effective instant"
   * (`startOn ?? createdAt`, WL-0MWMGEPY2004EDZ8); a row that violates it is a
   * back-fill the `20261118-add-start-on` migration has not reached yet.
   *
   * A direct SQL read is deliberate: {@link rowToWorkItem} falls back to
   * `createdAt` for a `NULL` column (back-compat), so a loaded work item can no
   * longer reveal whether the value was stored or defaulted — `wl doctor`
   * needs the raw column to report the mismatch at all.
   *
   * Soft-deleted rows are excluded (the doctor findings are for live,
   * actionable rows; WL-0MW7S20IC001F3AP).
   */
  getItemIdsMissingStartOn(): string[] {
    try {
      const rows = this.db
        .prepare(
          `SELECT id FROM workitems
            WHERE (startOn IS NULL OR trim(startOn) = '')
              AND status <> 'deleted'
              AND trim(COALESCE(deletedBy, '')) = ''
            ORDER BY id`,
        )
        .all() as any[];
      return rows.map((row) => String(row.id));
    } catch (_err) {
      // A store whose `startOn` column has not been added yet cannot hold a
      // populated value either, but the migration notice already covers that
      // shape; never let the doctor check throw.
      return [];
    }
  }

  /**
   * Get all work items
   */
  getAllWorkItems(): WorkItem[] {
    const cached = this.cacheGet<WorkItem[]>('allWorkItems');
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM workitems');
    const rows = stmt.all() as any[];
    const result = rows.map(row => this.rowToWorkItem(row));
    this.cacheSet('allWorkItems', result);
    return result;
  }

  /**
   * Batch-update sortIndex values for a list of work items.
   * Uses a single transaction to reduce write overhead.
   * Each item at index i gets sortIndex = (i + 1) * gap.
   * Only updates items whose sortIndex actually changes.
   *
   * @returns The number of items whose sortIndex was changed.
   */
  batchUpdateSortIndices(orderedItems: WorkItem[], gap: number): number {
    const updateStmt = this.db.prepare(`
      UPDATE workitems SET sortIndex = ? WHERE id = ?
    `);

    let updated = 0;

    const doUpdates = this.db.transaction(() => {
      for (let index = 0; index < orderedItems.length; index += 1) {
        const item = orderedItems[index];
        const nextSortIndex = (index + 1) * gap;
        if (item.sortIndex !== nextSortIndex) {
          updateStmt.run(nextSortIndex, item.id);
          updated += 1;
        }
      }
    });

    doUpdates();
    this.invalidateWorkItemCaches();
    return updated;
  }

  getAllWorkItemsOrderedByHierarchySortIndex(): WorkItem[] {
    const items = this.getAllWorkItems();
    const childrenByParent = new Map<string | null, WorkItem[]>();

    for (const item of items) {
      const parentKey = item.parentId ?? null;
      const list = childrenByParent.get(parentKey);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(parentKey, [item]);
      }
    }

    const sortSiblings = (list: WorkItem[]): WorkItem[] => {
      return list.slice().sort((a, b) => {
        if (a.sortIndex !== b.sortIndex) {
          return a.sortIndex - b.sortIndex;
        }
        const createdDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });
    };

    const ordered: WorkItem[] = [];
    const traverse = (parentId: string | null) => {
      const children = childrenByParent.get(parentId) || [];
      const sorted = sortSiblings(children);
      for (const child of sorted) {
        ordered.push(child);
        traverse(child.id);
      }
    };

    traverse(null);
    return ordered;
  }

  /**
   * Get all work items ordered by hierarchy sort index, but skip completed/deleted
   * subtrees. Open children under completed/deleted parents are promoted to root
   * level so they don't inherit traversal priority from their completed ancestors.
   */
  getAllWorkItemsOrderedByHierarchySortIndexSkipCompleted(): WorkItem[] {
    const items = this.getAllWorkItems();
    const itemMap = new Map<string, WorkItem>();
    const childrenByParent = new Map<string | null, WorkItem[]>();

    for (const item of items) {
      itemMap.set(item.id, item);
    }

    // Build parent-child map but promote orphans: if an item's parent is
    // completed or deleted, treat the item as a root-level item.
    for (const item of items) {
      let effectiveParent: string | null = item.parentId ?? null;

      // Walk up the ancestor chain; if any ancestor is completed/deleted,
      // promote this item to root level. Cycle-safe: a corrupt parent chain
      // (e.g. a self-parented row leaked into the store, WL-0MXRJ6VVT004BVS9)
      // must never spin the selection pipeline forever — a cycle is promoted
      // to root level, deterministically, so the item stays visible.
      if (effectiveParent) {
        let cursor: string | null = effectiveParent;
        const seen = new Set<string>();
        while (cursor) {
          if (seen.has(cursor)) {
            effectiveParent = null;
            break;
          }
          seen.add(cursor);
          const parent = itemMap.get(cursor);
          if (!parent) break;
          if (parent.status === 'completed' || parent.status === 'deleted') {
            effectiveParent = null;
            break;
          }
          cursor = parent.parentId ?? null;
        }
      }

      const list = childrenByParent.get(effectiveParent);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(effectiveParent, [item]);
      }
    }

    const sortSiblings = (list: WorkItem[]): WorkItem[] => {
      return list.slice().sort((a, b) => {
        if (a.sortIndex !== b.sortIndex) {
          return a.sortIndex - b.sortIndex;
        }
        const createdDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });
    };

    const ordered: WorkItem[] = [];
    const traverse = (parentId: string | null) => {
      const children = childrenByParent.get(parentId) || [];
      const sorted = sortSiblings(children);
      for (const child of sorted) {
        ordered.push(child);
        // Don't descend into completed/deleted items' subtrees
        if (child.status !== 'completed' && child.status !== 'deleted') {
          traverse(child.id);
        }
      }
    };

    traverse(null);
    return ordered;
  }

  /**
   * Like getAllWorkItemsOrderedByHierarchySortIndexSkipCompleted(), but operates
   * on a pre-loaded items array instead of loading from the database.
   * This avoids redundant full-table scans when the caller already has items.
   */
  orderItemsByHierarchySortIndexSkipCompleted(items: WorkItem[]): WorkItem[] {
    const itemMap = new Map<string, WorkItem>();
    const childrenByParent = new Map<string | null, WorkItem[]>();

    for (const item of items) {
      itemMap.set(item.id, item);
    }

    for (const item of items) {
      let effectiveParent: string | null = item.parentId ?? null;

      // Cycle-safe ancestor walk (WL-0MXRJ6VVT004BVS9): a corrupt parent
      // cycle must never spin the selection pipeline forever; promote the
      // item to root level and continue deterministically.
      if (effectiveParent) {
        let cursor: string | null = effectiveParent;
        const seen = new Set<string>();
        while (cursor) {
          if (seen.has(cursor)) {
            effectiveParent = null;
            break;
          }
          seen.add(cursor);
          const parent = itemMap.get(cursor);
          if (!parent) break;
          if (parent.status === 'completed' || parent.status === 'deleted') {
            effectiveParent = null;
            break;
          }
          cursor = parent.parentId ?? null;
        }
      }

      const list = childrenByParent.get(effectiveParent);
      if (list) {
        list.push(item);
      } else {
        childrenByParent.set(effectiveParent, [item]);
      }
    }

    const sortSiblings = (list: WorkItem[]): WorkItem[] => {
      return list.slice().sort((a, b) => {
        if (a.sortIndex !== b.sortIndex) {
          return a.sortIndex - b.sortIndex;
        }
        const createdDiff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
        if (createdDiff !== 0) return createdDiff;
        return a.id.localeCompare(b.id);
      });
    };

    const ordered: WorkItem[] = [];
    const traverse = (parentId: string | null) => {
      const children = childrenByParent.get(parentId) || [];
      const sorted = sortSiblings(children);
      for (const child of sorted) {
        ordered.push(child);
        if (child.status !== 'completed' && child.status !== 'deleted') {
          traverse(child.id);
        }
      }
    };

    traverse(null);
    return ordered;
  }

  /**
   * Delete a work item
   */
  deleteWorkItem(id: string): boolean {
    const deleteTransaction = this.db.transaction(() => {
      const result = this.db.prepare('DELETE FROM workitems WHERE id = ?').run(id);
      if (result.changes === 0) {
        return false;
      }
      this.db.prepare('DELETE FROM dependency_edges WHERE fromId = ? OR toId = ?').run(id, id);
      this.db.prepare('DELETE FROM comments WHERE workItemId = ?').run(id);
      return true;
    });
    const result = deleteTransaction();
    this.invalidateWorkItemCaches();
    this.invalidateCommentCaches();
    this.invalidateDependencyEdgeCaches();
    this.cacheInvalidate(`workitem_${id}`);
    return result;
  }

  /**
   * Clear all work items
   */
  clearWorkItems(): void {
    this.db.prepare('DELETE FROM workitems').run();
    // Also clear FTS entries to avoid stale results after import
    this.db.prepare('DELETE FROM worklog_fts').run();
    this.invalidateWorkItemCaches();
    this.invalidateCommentCaches();
    this.invalidateDependencyEdgeCaches();
  }

  /**
   * Save a comment
   */
  saveComment(comment: Comment): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO comments 
      (id, workItemId, author, comment, createdAt, refs, githubCommentId, githubCommentUpdatedAt)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // Pre-construction: stringify references, coerce optional fields.
    // Preserve existing || behavior for githubCommentUpdatedAt so that
    // falsy values (including empty string) become null.
    // Unescape the comment body so backslash escape artifacts are stored as
    // the intended characters. The refs JSON and other structured fields are
    // intentionally left unchanged.
    const values: unknown[] = [
      comment.id,
      comment.workItemId,
      comment.author,
      unescapeText(comment.comment),
      comment.createdAt,
      JSON.stringify(comment.references),
      comment.githubCommentId ?? null,
      comment.githubCommentUpdatedAt || null,
    ];

    const normalized = normalizeSqliteBindings(values);
    stmt.run(...normalized);
    this.invalidateCommentCaches();
  }

  /**
   * Get a comment by ID
   */
  getComment(id: string): Comment | null {
    const stmt = this.db.prepare('SELECT * FROM comments WHERE id = ?');
    const row = stmt.get(id) as any;
    
    if (!row) {
      return null;
    }

    return this.rowToComment(row);
  }

  /**
   * Get all comments
   */
  getAllComments(): Comment[] {
    const cached = this.cacheGet<Comment[]>('allComments');
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM comments');
    const rows = stmt.all() as any[];
    const result = rows.map(row => this.rowToComment(row));
    this.cacheSet('allComments', result);
    return result;
  }

  /**
   * Get comments for a work item
   */
  getCommentsForWorkItem(workItemId: string): Comment[] {
    const cacheKey = `commentsForItem_${workItemId}`;
    const cached = this.cacheGet<Comment[]>(cacheKey);
    if (cached !== undefined) return cached;

    // Return comments newest-first (reverse chronological order) so clients
    // and CLI can display the most recent discussion first.
    const stmt = this.db.prepare('SELECT * FROM comments WHERE workItemId = ? ORDER BY createdAt DESC');
    const rows = stmt.all(workItemId) as any[];
    const result = rows.map(row => this.rowToComment(row));
    this.cacheSet(cacheKey, result);
    return result;
  }

  /**
   * Delete a comment
   */
  deleteComment(id: string): boolean {
    const stmt = this.db.prepare('DELETE FROM comments WHERE id = ?');
    const result = stmt.run(id);
    if (result.changes > 0) {
      this.invalidateCommentCaches();
    }
    return result.changes > 0;
  }

  /**
   * Clear all comments
   */
  clearComments(): void {
    this.db.prepare('DELETE FROM comments').run();
    // Clear all FTS entries — comments are embedded in item FTS rows,
    // so without a full rebuild we'd have stale comment data. The caller
    // (e.g. importComments) re-upserts FTS entries after this.
    this.db.prepare('DELETE FROM worklog_fts').run();
    this.invalidateCommentCaches();
  }

  // ── Acceptance criteria (WL-0MWXJGXSM009QA25) ────────────────────────

  /**
   * Save one acceptance criterion.
   *
   * `INSERT OR REPLACE` by id, so an existing row converges to the new value.
   * The unique `(work_item_id, position)` index means callers that insert or
   * reorder criteria must rewrite the owning item's rows together (see
   * `replaceAcceptanceCriteriaForWorkItem`), never mutate one position in
   * isolation.
   */
  saveAcceptanceCriterion(criterion: AcceptanceCriterion): void {
    const stmt = this.db.prepare(`
      INSERT OR REPLACE INTO acceptance_criteria
        (id, work_item_id, position, text, status, original_text, modification_justification)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    stmt.run(
      criterion.id,
      criterion.workItemId,
      criterion.position,
      criterion.text,
      criterion.status,
      criterion.originalText ?? null,
      criterion.modificationJustification ?? null,
    );
    this.invalidateAcceptanceCriterionCaches();
  }

  /** Write many acceptance criteria in one transaction. */
  saveAcceptanceCriteria(criteria: AcceptanceCriterion[]): void {
    const tx = this.db.transaction((rows: AcceptanceCriterion[]) => {
      for (const criterion of rows) {
        this.saveAcceptanceCriterion(criterion);
      }
    });
    tx(criteria);
    this.invalidateAcceptanceCriterionCaches();
  }

  /** Get an acceptance criterion by ID. */
  getAcceptanceCriterion(id: string): AcceptanceCriterion | null {
    const row = this.db
      .prepare('SELECT * FROM acceptance_criteria WHERE id = ?')
      .get(id) as any;
    return row ? this.rowToAcceptanceCriterion(row) : null;
  }

  /**
   * Get every acceptance criterion owned by a work item, in stated `position`
   * order (ties broken by id for determinism).
   */
  getAcceptanceCriteriaForWorkItem(workItemId: string): AcceptanceCriterion[] {
    const cacheKey = `acceptanceCriteriaForItem_${workItemId}`;
    const cached = this.cacheGet<AcceptanceCriterion[]>(cacheKey);
    if (cached !== undefined) return cached;

    const rows = this.db
      .prepare('SELECT * FROM acceptance_criteria WHERE work_item_id = ? ORDER BY position ASC, id ASC')
      .all(workItemId) as any[];
    const result = rows.map(row => this.rowToAcceptanceCriterion(row));
    this.cacheSet(cacheKey, result);
    return result;
  }

  /** Get every acceptance criterion, ordered by owning item then position. */
  getAllAcceptanceCriteria(): AcceptanceCriterion[] {
    const cached = this.cacheGet<AcceptanceCriterion[]>('allAcceptanceCriteria');
    if (cached !== undefined) return cached;

    const rows = this.db
      .prepare('SELECT * FROM acceptance_criteria ORDER BY work_item_id ASC, position ASC, id ASC')
      .all() as any[];
    const result = rows.map(row => this.rowToAcceptanceCriterion(row));
    this.cacheSet('allAcceptanceCriteria', result);
    return result;
  }

  /** Search acceptance criteria text (substring, case-insensitive). */
  searchAcceptanceCriteria(query: string): AcceptanceCriterion[] {
    const needle = query.trim();
    if (needle === '') return [];
    const like = `%${needle.replace(/[%_]/g, (c) => `\\${c}`)}%`;
    const rows = this.db
      .prepare(
        `SELECT * FROM acceptance_criteria
         WHERE text LIKE ? ESCAPE '\\' OR COALESCE(original_text, '') LIKE ? ESCAPE '\\'
         ORDER BY work_item_id ASC, position ASC, id ASC`,
      )
      .all(like, like) as any[];
    return rows.map(row => this.rowToAcceptanceCriterion(row));
  }

  /** Delete one acceptance criterion by ID. */
  deleteAcceptanceCriterion(id: string): boolean {
    const result = this.db.prepare('DELETE FROM acceptance_criteria WHERE id = ?').run(id);
    if (result.changes > 0) {
      this.invalidateAcceptanceCriterionCaches();
    }
    return result.changes > 0;
  }

  /** Delete every acceptance criterion owned by a work item. */
  deleteAcceptanceCriteriaForWorkItem(workItemId: string): number {
    const result = this.db
      .prepare('DELETE FROM acceptance_criteria WHERE work_item_id = ?')
      .run(workItemId);
    if (result.changes > 0) {
      this.invalidateAcceptanceCriterionCaches();
    }
    return result.changes;
  }

  /**
   * Rewrite an owning item's complete acceptance-criterion set in one
   * transaction.
   *
   * Deleting first and re-inserting avoids the unique
   * `(work_item_id, position)` constraint rejecting an insert/reorder that
   * temporarily reuses a position.
   */
  replaceAcceptanceCriteriaForWorkItem(
    workItemId: string,
    criteria: AcceptanceCriterion[],
  ): void {
    const tx = this.db.transaction((rows: AcceptanceCriterion[]) => {
      this.db.prepare('DELETE FROM acceptance_criteria WHERE work_item_id = ?').run(workItemId);
      for (const criterion of rows) {
        this.saveAcceptanceCriterion(criterion);
      }
    });
    tx(criteria);
    this.invalidateAcceptanceCriterionCaches();
  }

  /** Clear all acceptance criteria. */
  clearAcceptanceCriteria(): void {
    this.db.prepare('DELETE FROM acceptance_criteria').run();
    this.invalidateAcceptanceCriterionCaches();
  }

  /**
   * Clear all dependency edges
   */
  clearDependencyEdges(): void {
    this.db.prepare('DELETE FROM dependency_edges').run();
    this.invalidateDependencyEdgeCaches();
  }

  /**
   * Import work items and comments (replaces existing data)
   */
  importData(items: WorkItem[], comments: Comment[]): void {
    // Use a transaction for atomic import
    const importTransaction = this.db.transaction(() => {
      this.clearWorkItems();
      this.clearComments();
      this.db.prepare('DELETE FROM dependency_edges').run();
      
      for (const item of items) {
        this.saveWorkItem(item);
      }
      
      for (const comment of comments) {
        this.saveComment(comment);
      }
    });

    importTransaction();

    // Bounded WAL growth: importData() is the single largest write path
    // (wl sync / doctor / init bulk imports). A PASSIVE checkpoint merges
    // the WAL back into the main DB file right after the batch, so
    // concurrent readers don't scan a large WAL and the WAL doesn't grow
    // unboundedly across repeated imports (WL-0MSG8EG7P002MX2I /
    // WL-0MT5J4Q290025O0L). PASSIVE never blocks readers or writers.
    this.db.pragma('wal_checkpoint(PASSIVE)');
  }

  /**
   * Execute a function inside a database transaction.
   *
   * All write operations inside `fn` are committed atomically. If `fn`
   * throws, all changes are rolled back.  Nested transactions are
   * supported via SQLite savepoints (better-sqlite3 handles this
   * automatically when `this.db.transaction()` is called inside another
   * transaction).
   *
   * This is the same underlying transaction API used by {@link importData}.
   */
  transaction<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return tx();
  }

  /**
   * Execute a function inside a `BEGIN IMMEDIATE` transaction.
   *
   * The write lock is acquired BEFORE any read inside `fn` (deferred
   * transactions acquire it at the first write). This serializes
   * check-then-write sequences against OTHER processes' connections: a
   * concurrent writer blocks at `BEGIN IMMEDIATE` until this transaction
   * commits (busy_timeout), then observes the committed state — which is
   * exactly the atomicity the CAS claim (compare-and-swap, RCA
   * WL-0MSRBFFLN005W3VT design point 1) needs across herdr panes.
   */
  transactionImmediate<T>(fn: () => T): T {
    const tx = this.db.transaction(fn);
    return tx.immediate();
  }

  /**
   * Create or update a dependency edge
   */
  saveDependencyEdge(edge: DependencyEdge): void {
    const stmt = this.db.prepare(`
      INSERT INTO dependency_edges (fromId, toId, createdAt)
      VALUES (?, ?, ?)
      ON CONFLICT(fromId, toId) DO UPDATE SET
        createdAt = excluded.createdAt
    `);

    const normalized = normalizeSqliteBindings([edge.fromId, edge.toId, edge.createdAt]);
    stmt.run(...normalized);
    this.invalidateDependencyEdgeCaches();
  }

  /**
   * Remove a dependency edge
   */
  deleteDependencyEdge(fromId: string, toId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM dependency_edges WHERE fromId = ? AND toId = ?');
    const result = stmt.run(fromId, toId);
    if (result.changes > 0) {
      this.invalidateDependencyEdgeCaches();
    }
    return result.changes > 0;
  }

  /**
   * List all dependency edges
   */
  getAllDependencyEdges(): DependencyEdge[] {
    const cached = this.cacheGet<DependencyEdge[]>('allDependencyEdges');
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM dependency_edges');
    const rows = stmt.all() as any[];
    const result = rows.map(row => this.rowToDependencyEdge(row));
    this.cacheSet('allDependencyEdges', result);
    return result;
  }

  /**
   * List outbound dependency edges (fromId depends on toId)
   */
  getDependencyEdgesFrom(fromId: string): DependencyEdge[] {
    const cacheKey = `depEdgesFrom_${fromId}`;
    const cached = this.cacheGet<DependencyEdge[]>(cacheKey);
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM dependency_edges WHERE fromId = ?');
    const rows = stmt.all(fromId) as any[];
    const result = rows.map(row => this.rowToDependencyEdge(row));
    this.cacheSet(cacheKey, result);
    return result;
  }

  /**
   * List inbound dependency edges (items that depend on toId)
   */
  getDependencyEdgesTo(toId: string): DependencyEdge[] {
    const cacheKey = `depEdgesTo_${toId}`;
    const cached = this.cacheGet<DependencyEdge[]>(cacheKey);
    if (cached !== undefined) return cached;

    const stmt = this.db.prepare('SELECT * FROM dependency_edges WHERE toId = ?');
    const rows = stmt.all(toId) as any[];
    const result = rows.map(row => this.rowToDependencyEdge(row));
    this.cacheSet(cacheKey, result);
    return result;
  }

  /**
   * Remove all dependency edges for a work item
   */
  deleteDependencyEdgesForItem(itemId: string): number {
    const stmt = this.db.prepare('DELETE FROM dependency_edges WHERE fromId = ? OR toId = ?');
    const result = stmt.run(itemId, itemId);
    if (result.changes > 0) {
      this.invalidateDependencyEdgeCaches();
    }
    return result.changes;
  }

  // ── Audit Results ────────────────────────────────────────────────

  /**
   * Save or update an audit result for a work item (upsert).
   * Only the latest audit per work item is kept.
   *
   * This is the explicit single-item write path (backed by `wl audit-set`) and
   * is deliberately **not** monotonic: an explicit write may replace a row
   * with an older `auditedAt` (e.g. replaying a known-good report). The bulk
   * path used by sync imports (`saveAuditResults`) is monotonic — see there.
   */
  saveAuditResult(audit: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null }): void {
    const stmt = this.db.prepare(`
      INSERT INTO audit_results (work_item_id, ready_to_close, audited_at, summary, raw_output, author, fingerprint, fingerprint_schema)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_item_id) DO UPDATE SET
        ready_to_close = excluded.ready_to_close,
        audited_at = excluded.audited_at,
        summary = excluded.summary,
        raw_output = excluded.raw_output,
        author = excluded.author,
        fingerprint = excluded.fingerprint,
        fingerprint_schema = excluded.fingerprint_schema
    `);
    const values: unknown[] = [
      audit.workItemId,
      audit.readyToClose ? 1 : 0,
      audit.auditedAt,
      audit.summary ?? null,
      audit.rawOutput ?? null,
      audit.author ?? null,
      audit.fingerprint ?? null,
      audit.fingerprintSchema ?? null,
    ];
    const normalized = normalizeSqliteBindings(values);
    // Align the content timestamp with the audit and keep activityAt >= it.
    // MAX() is the scalar form (two arguments), so the earlier of the two
    // never overwrites a more recent comment activity stamp.
    const updateWorkItemUpdatedAt = this.db.prepare(
      `UPDATE workitems SET updatedAt = ?, activityAt = MAX(COALESCE(activityAt, ''), ?) WHERE id = ?`
    );
    // Both writes must be atomic so no intermediate read sees stale
    // auditedAt/updatedAt (AC2). A single better-sqlite3 transaction covers
    // this without exposing a window between the two UPDATEs.
    const saveTx = this.db.transaction(() => {
      const result = stmt.run(...normalized);
      if (result.changes === 0) {
        throw new Error(`Audit result could not be persisted for work item ${audit.workItemId}`);
      }
      const item = this.getWorkItem(audit.workItemId);
      if (item) {
        updateWorkItemUpdatedAt.run(audit.auditedAt, audit.auditedAt, audit.workItemId);
      }
    });
    saveTx();
    // Invalidate caches after the transaction commits so readers never
    // observe a half-committed state.
    this.invalidateWorkItemCaches();
    this.cacheInvalidate(`workitem_${audit.workItemId}`);
  }

  /**
   * Smart audit re-instatement (WL-0MU1EWMHN000YUCG): decide whether a stored
   * audit should be re-instated or re-run, and *automatically* re-instate it
   * when the only change since the audit was non-semantic.
   *
   * A stale-by-timestamp audit whose stored content fingerprint still matches
   * the item's current content fingerprint (supplied by the caller when it can
   * compute one — description/ACs/Key Files + touched-file git state) is
   * re-instated by resetting `updatedAt = auditedAt`, exactly like
   * {@link saveAuditResult}. This keeps consumers that lack the current
   * fingerprint (e.g. the `wl next` ordering path) from treating an unchanged
   * audit as stale after comment/metadata/sync timestamp churn.
   *
   * Returns the {@link AuditInvalidationVerdict} so callers can act on a
   * `re-audit` verdict (queue the item for re-audit) without a second read.
   *
   * Fail-safe: when there is no prior audit, or the content changed, or no
   * fingerprints are available to prove the content is unchanged, the verdict
   * is `re-audit` and nothing is written — an unchanged audit is never
   * claimed without evidence.
   *
   * @param workItemId The work item whose audit is being reconciled.
   * @param currentFingerprint The item's current content fingerprint, when the
   *   caller can compute it. Omit when unavailable (verdict degrades to
   *   `re-audit` for a stale timestamp gate).
   * @returns The invalidation verdict.
   */
  reconcileAuditInvalidation(
    workItemId: string,
    currentFingerprint?: string | null,
  ): AuditInvalidationVerdict {
    const audit = this.getAuditResult(workItemId);
    const item = this.getWorkItem(workItemId);
    if (!audit || !item) return 're-audit';

    const verdict = assessAuditInvalidate({
      auditedAt: audit.auditedAt,
      updatedAt: item.updatedAt,
      fingerprint: audit.fingerprint,
      currentFingerprint,
    });

    if (verdict === 'reinstate') {
      // Atomic with the read decision: reset the content timestamp to the
      // audit and keep activityAt >= it (same MAX pattern as saveAuditResult).
      const updateWorkItemUpdatedAt = this.db.prepare(
        `UPDATE workitems SET updatedAt = ?, activityAt = MAX(COALESCE(activityAt, ''), ?) WHERE id = ?`
      );
      updateWorkItemUpdatedAt.run(audit.auditedAt, audit.auditedAt, workItemId);
      this.invalidateWorkItemCaches();
      this.cacheInvalidate(`workitem_${workItemId}`);
    }

    return verdict;
  }

  /**
   * Get the audit result for a work item.
   * Returns null if no audit result exists.
   */
  getAuditResult(workItemId: string): { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint: string | null; fingerprintSchema: number | null } | null {
    const stmt = this.db.prepare('SELECT * FROM audit_results WHERE work_item_id = ?');
    const row = stmt.get(workItemId) as any;
    if (!row) return null;
    return {
      workItemId: row.work_item_id,
      readyToClose: Boolean(row.ready_to_close),
      auditedAt: row.audited_at,
      summary: row.summary ?? null,
      rawOutput: row.raw_output ?? null,
      author: row.author ?? null,
      fingerprint: row.fingerprint ?? null,
      fingerprintSchema: row.fingerprint_schema ?? null,
    };
  }

  /**
   * Delete the audit result for a work item.
   */
  deleteAuditResult(workItemId: string): boolean {
    const stmt = this.db.prepare('DELETE FROM audit_results WHERE work_item_id = ?');
    const result = stmt.run(workItemId);
    return result.changes > 0;
  }

  /**
   * Get all audit results (for JSONL export / sync).
   */
  getAllAuditResults(): AuditResult[] {
    const stmt = this.db.prepare('SELECT * FROM audit_results');
    const rows = stmt.all() as any[];
    return rows.map(row => ({
      workItemId: row.work_item_id,
      readyToClose: Boolean(row.ready_to_close),
      auditedAt: row.audited_at,
      summary: row.summary ?? null,
      rawOutput: row.raw_output ?? null,
      author: row.author ?? null,
      fingerprint: row.fingerprint ?? null,
      fingerprintSchema: row.fingerprint_schema ?? null,
    }));
  }

  /**
   * Save or update audit results (upsert, bulk).
   *
   * Monotonic guard (SA-0MUJNFF3K009BF03): an incoming audit whose
   * `auditedAt` is strictly older than the stored audit for the same work item
   * is silently skipped rather than overwriting it with a downgrade. Every
   * sync import path (pull merge, JSONL refresh, doctor/import bulk loads)
   * funnels through this method, so a stale snapshot can never revert a newer
   * audit — even when the merge layer above it was bypassed. Only strictly
   * older incoming audits are skipped: equal timestamps and newer audits apply
   * as before. Explicit single-item writes (`saveAuditResult`, backed by
   * `wl audit-set`) remain unrestricted.
   */
  saveAuditResults(audits: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null }[]): void {
    const stmt = this.db.prepare(`
      INSERT INTO audit_results (work_item_id, ready_to_close, audited_at, summary, raw_output, author, fingerprint, fingerprint_schema)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(work_item_id) DO UPDATE SET
        ready_to_close = excluded.ready_to_close,
        audited_at = excluded.audited_at,
        summary = excluded.summary,
        raw_output = excluded.raw_output,
        author = excluded.author,
        fingerprint = excluded.fingerprint,
        fingerprint_schema = excluded.fingerprint_schema
    `);
    const existingStmt = this.db.prepare('SELECT audited_at FROM audit_results WHERE work_item_id = ?');
    const normalized = audits.map(audit => {
      const values: unknown[] = [
        audit.workItemId,
        audit.readyToClose ? 1 : 0,
        audit.auditedAt,
        audit.summary ?? null,
        audit.rawOutput ?? null,
        audit.author ?? null,
        audit.fingerprint ?? null,
        audit.fingerprintSchema ?? null,
      ];
      return normalizeSqliteBindings(values);
    });
    const failed: string[] = [];
    this.db.transaction(() => {
      for (const values of normalized) {
        // Monotonic guard: never overwrite a newer stored audit with an
        // older incoming one (column order: workItemId=0, auditedAt=2).
        const existingRow = existingStmt.get(values[0]) as { audited_at: string } | undefined;
        if (existingRow) {
          const existingMs = Date.parse(existingRow.audited_at);
          const incomingMs = Date.parse(String(values[2]));
          if (Number.isFinite(existingMs) && Number.isFinite(incomingMs) && existingMs > incomingMs) {
            continue; // stale snapshot — keep the newer stored audit
          }
        }
        const result = stmt.run(...values);
        if (result.changes === 0) {
          failed.push(values[0] as string);
        }
      }
    })();
    if (failed.length > 0) {
      throw new Error(`Audit results could not be persisted for work items: ${failed.join(', ')}`);
    }
  }

  // ── FTS5 Full-Text Search ──────────────────────────────────────────

  /**
   * Detect whether FTS5 is available and create the virtual table if so.
   * Returns true when FTS5 is usable, false otherwise (caller should fall
   * back to application-level search).
   */
  private initializeFts(): boolean {
    try {
      // Creating the table directly is the availability check: a SQLite build
      // without the FTS5 module throws "no such module: fts5", which is caught
      // below. (This replaces the former per-open `_fts5_probe` create+drop,
      // which cost a virtual-table round trip on every first open —
      // WL-0MVWLBZG4003A803.)
      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS worklog_fts USING fts5(
          title,
          description,
          comments,
          tags,
          itemId UNINDEXED,
          status UNINDEXED,
          parentId UNINDEXED,
          tokenize = 'porter'
        )
      `);
      return true;
    } catch (_err) {
      return false;
    }
  }

  /**
   * Upsert a single work item into the FTS index.
   * Collects all comments for the item and concatenates them into a single
   * text blob so comment content is searchable.
   */
  upsertFtsEntry(item: WorkItem): void {
    if (!this._ftsAvailable) return;

    // Gather comment bodies for this item
    const comments = this.getCommentsForWorkItem(item.id);
    const commentText = comments.map(c => c.comment).join('\n');
    const tagsText = Array.isArray(item.tags) ? item.tags.join(' ') : '';

    // Delete any existing row then insert fresh (FTS5 content tables
    // don't support UPDATE in the same way as regular tables).
    const deleteFts = this.db.prepare(
      `DELETE FROM worklog_fts WHERE itemId = ?`
    );
    const insertFts = this.db.prepare(`
      INSERT INTO worklog_fts (title, description, comments, tags, itemId, status, parentId)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `);

    deleteFts.run(item.id);
    insertFts.run(
      item.title,
      item.description,
      commentText,
      tagsText,
      item.id,
      item.status,
      item.parentId ?? ''
    );
  }

  /**
   * Remove a work item from the FTS index
   */
  deleteFtsEntry(itemId: string): void {
    if (!this._ftsAvailable) return;
    this.db.prepare(`DELETE FROM worklog_fts WHERE itemId = ?`).run(itemId);
  }

  /**
   * Rebuild the entire FTS index from the current workitems and comments tables.
   * This drops and recreates the FTS table then inserts all items.
   */
  rebuildFtsIndex(): { indexed: number } {
    if (!this._ftsAvailable) {
      throw new Error('FTS5 is not available in this SQLite build. Cannot rebuild index.');
    }

    const rebuildTx = this.db.transaction(() => {
      // Drop and recreate
      this.db.exec(`DROP TABLE IF EXISTS worklog_fts`);
      this.db.exec(`
        CREATE VIRTUAL TABLE worklog_fts USING fts5(
          title,
          description,
          comments,
          tags,
          itemId UNINDEXED,
          status UNINDEXED,
          parentId UNINDEXED,
          tokenize = 'porter'
        )
      `);

      const items = this.getAllWorkItems();
      const allComments = this.getAllComments();

      // Group comments by work item id
      const commentsByItem = new Map<string, string[]>();
      for (const c of allComments) {
        const list = commentsByItem.get(c.workItemId);
        if (list) {
          list.push(c.comment);
        } else {
          commentsByItem.set(c.workItemId, [c.comment]);
        }
      }

      const insertFts = this.db.prepare(`
        INSERT INTO worklog_fts (title, description, comments, tags, itemId, status, parentId)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `);

      for (const item of items) {
        const commentText = (commentsByItem.get(item.id) || []).join('\n');
        const tagsText = Array.isArray(item.tags) ? item.tags.join(' ') : '';
        insertFts.run(
          item.title,
          item.description,
          commentText,
          tagsText,
          item.id,
          item.status,
          item.parentId ?? ''
        );
      }

      return items.length;
    });

    const indexed = rebuildTx();
    return { indexed };
  }

  /**
   * Search the FTS index using an FTS5 MATCH expression.
   * Returns results ranked by BM25 relevance (most relevant first).
   *
   * @param query - FTS5 query string (supports phrases, prefix*, OR, AND, NOT)
   * @param options - Optional filters and limits
   */
  searchFts(
    query: string,
    options?: {
      status?: string;
      parentId?: string;
      tags?: string[];
      limit?: number;
      priority?: string;
      assignee?: string;
      stage?: string;
      deleted?: boolean;
      needsProducerReview?: boolean;
      issueType?: string;
    }
  ): FtsSearchResult[] {
    if (!this._ftsAvailable) return [];

    // Sanitize and prepare the query
    const trimmed = query.trim();
    if (!trimmed) return [];

    const limit = options?.limit ?? 50;

    try {
      // Build the base query with BM25 ranking and snippets.
      // We extract snippets from each searchable column and pick the best one.
      // BM25 column weights: title=10, description=5, comments=2, tags=3
      // JOIN with workitems table to support filtering by priority, assignee,
      // stage, issueType, needsProducerReview, and deleted status.
      let sql = `
        SELECT
          worklog_fts.itemId,
          bm25(worklog_fts, 10.0, 5.0, 2.0, 3.0) AS rank,
          snippet(worklog_fts, 0, '<<', '>>', '...', 32) AS title_snippet,
          snippet(worklog_fts, 1, '<<', '>>', '...', 32) AS desc_snippet,
          snippet(worklog_fts, 2, '<<', '>>', '...', 32) AS comment_snippet,
          snippet(worklog_fts, 3, '<<', '>>', '...', 32) AS tags_snippet,
          worklog_fts.status,
          worklog_fts.parentId
        FROM worklog_fts
        JOIN workitems ON worklog_fts.itemId = workitems.id
        WHERE worklog_fts MATCH ?
      `;

      const params: (string | number)[] = [trimmed];

      if (options?.status) {
        sql += ` AND worklog_fts.status = ?`;
        params.push(options.status);
      }

      if (options?.parentId) {
        sql += ` AND worklog_fts.parentId = ?`;
        params.push(options.parentId);
      }

      if (options?.priority) {
        sql += ` AND workitems.priority = ?`;
        params.push(options.priority);
      }

      if (options?.assignee) {
        sql += ` AND workitems.assignee = ?`;
        params.push(options.assignee);
      }

      if (options?.stage) {
        sql += ` AND workitems.stage = ?`;
        params.push(options.stage);
      }

      if (options?.issueType) {
        sql += ` AND workitems.issueType = ?`;
        params.push(options.issueType);
      }

      if (options?.needsProducerReview !== undefined) {
        sql += ` AND workitems.needsProducerReview = ?`;
        params.push(options.needsProducerReview ? 1 : 0);
      }

      // By default exclude deleted items; include them when deleted: true
      if (!options?.deleted) {
        sql += ` AND workitems.status != 'deleted'`;
      }

      sql += ` ORDER BY rank LIMIT ?`;
      params.push(limit);

      const stmt = this.db.prepare(sql);
      const rows = stmt.all(...params) as any[];

      const results: FtsSearchResult[] = [];

      for (const row of rows) {
        // Pick the best snippet (the one with highlight markers)
        let snippet = '';
        let matchedColumn = 'title';

        if (row.title_snippet && row.title_snippet.includes('<<')) {
          snippet = row.title_snippet;
          matchedColumn = 'title';
        } else if (row.desc_snippet && row.desc_snippet.includes('<<')) {
          snippet = row.desc_snippet;
          matchedColumn = 'description';
        } else if (row.comment_snippet && row.comment_snippet.includes('<<')) {
          snippet = row.comment_snippet;
          matchedColumn = 'comments';
        } else if (row.tags_snippet && row.tags_snippet.includes('<<')) {
          snippet = row.tags_snippet;
          matchedColumn = 'tags';
        } else {
          // Fallback: use title snippet even without highlights
          snippet = row.title_snippet || '';
          matchedColumn = 'title';
        }

        results.push({
          itemId: row.itemId,
          rank: row.rank,
          snippet,
          matchedColumn,
        });
      }

      // Post-filter by tags (FTS5 can't efficiently filter JSON arrays,
      // so we do this in application code)
      if (options?.tags && options.tags.length > 0) {
        const tagSet = new Set(options.tags.map(t => t.toLowerCase()));
        const filtered: FtsSearchResult[] = [];
        for (const result of results) {
          const item = this.getWorkItem(result.itemId);
          if (item && item.tags.some(t => tagSet.has(t.toLowerCase()))) {
            filtered.push(result);
          }
        }
        return filtered;
      }

      return results;
    } catch (err) {
      // Never swallow FTS5 failures silently — the caller (WorklogDatabase.search)
      // classifies them: FTS5 syntax errors (e.g. unquoted punctuated terms like
      // `v0.1.11`, `path/to/file`) trigger an auto-quoted phrase retry, and only
      // when that also fails is the error surfaced to the user.
      const message = err instanceof Error ? err.message : String(err);
      throw new Error(message);
    }
  }

  /**
   * Perform a simple application-level text search as a fallback when FTS5
   * is not available. Searches title, description, tags and comment bodies
   * using case-insensitive substring matching with basic relevance scoring.
   */
  searchFallback(
    query: string,
    options?: {
      status?: string;
      parentId?: string;
      tags?: string[];
      limit?: number;
      priority?: string;
      assignee?: string;
      stage?: string;
      deleted?: boolean;
      needsProducerReview?: boolean;
      issueType?: string;
    }
  ): FtsSearchResult[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed) return [];

    const limit = options?.limit ?? 50;
    const terms = trimmed.split(/\s+/).filter(t => t.length > 0);
    if (terms.length === 0) return [];

    let items = this.getAllWorkItems();

    // Apply filters
    if (options?.status) {
      items = items.filter(i => i.status === options.status);
    }
    if (options?.parentId) {
      items = items.filter(i => i.parentId === options.parentId);
    }
    if (options?.tags && options.tags.length > 0) {
      const tagSet = new Set(options.tags.map(t => t.toLowerCase()));
      items = items.filter(i => i.tags.some(t => tagSet.has(t.toLowerCase())));
    }
    if (options?.priority) {
      items = items.filter(i => i.priority === options.priority);
    }
    if (options?.assignee) {
      items = items.filter(i => i.assignee === options.assignee);
    }
    if (options?.stage) {
      items = items.filter(i => i.stage === options.stage);
    }
    if (options?.issueType) {
      items = items.filter(i => i.issueType === options.issueType);
    }
    if (options?.needsProducerReview !== undefined) {
      items = items.filter(i => i.needsProducerReview === options.needsProducerReview);
    }
    // By default exclude deleted items; include them when deleted: true
    if (!options?.deleted) {
      items = items.filter(i => i.status !== 'deleted');
    }

    const allComments = this.getAllComments();
    const commentsByItem = new Map<string, string>();
    for (const c of allComments) {
      const existing = commentsByItem.get(c.workItemId) || '';
      commentsByItem.set(c.workItemId, existing + '\n' + c.comment);
    }

    const results: FtsSearchResult[] = [];

    for (const item of items) {
      const titleLower = item.title.toLowerCase();
      const descLower = item.description.toLowerCase();
      const tagsLower = (item.tags || []).join(' ').toLowerCase();
      const commentLower = (commentsByItem.get(item.id) || '').toLowerCase();

      // Count matching terms across fields (simple TF-like scoring)
      let score = 0;
      let bestField = 'title';
      let bestFieldScore = 0;

      for (const term of terms) {
        const titleHits = this.countOccurrences(titleLower, term) * 10;
        const descHits = this.countOccurrences(descLower, term) * 5;
        const tagHits = this.countOccurrences(tagsLower, term) * 3;
        const commentHits = this.countOccurrences(commentLower, term) * 2;

        score += titleHits + descHits + tagHits + commentHits;

        if (titleHits > bestFieldScore) { bestFieldScore = titleHits; bestField = 'title'; }
        if (descHits > bestFieldScore) { bestFieldScore = descHits; bestField = 'description'; }
        if (commentHits > bestFieldScore) { bestFieldScore = commentHits; bestField = 'comments'; }
        if (tagHits > bestFieldScore) { bestFieldScore = tagHits; bestField = 'tags'; }
      }

      if (score > 0) {
        // Generate a simple snippet from the best matching field
        const fieldText = bestField === 'title' ? item.title
          : bestField === 'description' ? item.description
          : bestField === 'tags' ? (item.tags || []).join(' ')
          : commentsByItem.get(item.id) || '';

        const snippet = this.generateSnippet(fieldText, terms[0], 64);

        results.push({
          itemId: item.id,
          rank: -score, // Negate so higher scores sort first (matching FTS5 BM25 convention)
          snippet,
          matchedColumn: bestField,
        });
      }
    }

    // Sort by rank (most relevant first - lowest rank value for BM25-like convention)
    results.sort((a, b) => a.rank - b.rank);

    return results.slice(0, limit);
  }

  /**
   * Count occurrences of a substring in a string
   */
  private countOccurrences(text: string, sub: string): number {
    if (!sub || !text) return 0;
    let count = 0;
    let pos = 0;
    while ((pos = text.indexOf(sub, pos)) !== -1) {
      count++;
      pos += sub.length;
    }
    return count;
  }

  /**
   * Generate a snippet around the first occurrence of a term
   */
  private generateSnippet(text: string, term: string, maxLen: number): string {
    if (!text) return '';
    const lower = text.toLowerCase();
    const termLower = term.toLowerCase();
    const idx = lower.indexOf(termLower);

    if (idx === -1) {
      // Term not found directly, return start of text
      return text.length > maxLen ? text.slice(0, maxLen) + '...' : text;
    }

    const halfWindow = Math.floor(maxLen / 2);
    let start = Math.max(0, idx - halfWindow);
    let end = Math.min(text.length, idx + term.length + halfWindow);

    let snippet = '';
    if (start > 0) snippet += '...';
    const raw = text.slice(start, end);
    // Add highlight markers around the term occurrence
    const matchStart = idx - start;
    snippet += raw.slice(0, matchStart) + '<<' + raw.slice(matchStart, matchStart + term.length) + '>>' + raw.slice(matchStart + term.length);
    if (end < text.length) snippet += '...';

    return snippet;
  }

  /**
   * Find work items whose ID contains the given substring (case-insensitive).
   * Used for partial-ID matching when the query token length is >= 8 characters.
   */
  findByIdSubstring(substr: string): WorkItem[] {
    if (!substr || substr.length < 8) return [];
    const upperSubstr = substr.toUpperCase();
    const stmt = this.db.prepare('SELECT * FROM workitems WHERE UPPER(id) LIKE ?');
    const rows = stmt.all(`%${upperSubstr}%`) as any[];
    return rows.map(row => this.rowToWorkItem(row));
  }

  /**
   * Close database connection
   */
  // ── In-memory cache helpers (Phase 5) ────────────────────────────

  /**
   * Get a value from the in-memory cache.
   * Returns undefined if the key is not cached or the entry has expired.
   */
  private cacheGet<T>(key: string): T | undefined {
    if (!this._cacheEnabled || this._cacheTtlMs <= 0) return undefined;
    const entry = this._cache.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this._cache.delete(key);
      return undefined;
    }
    return entry.value as T;
  }

  /**
   * Set a value in the in-memory cache with the configured TTL.
   * Evicts the oldest entry if the cache exceeds maxEntries.
   */
  private cacheSet(key: string, value: unknown): void {
    if (!this._cacheEnabled || this._cacheTtlMs <= 0) return;
    if (this._cache.size >= this._cacheMaxEntries) {
      // Evict oldest entry (first inserted)
      const oldestKey = this._cache.keys().next().value;
      if (oldestKey !== undefined) this._cache.delete(oldestKey);
    }
    this._cache.set(key, { value, expiresAt: Date.now() + this._cacheTtlMs });
  }

  /**
   * Invalidate a specific cache key.
   */
  private cacheInvalidate(key: string): void {
    this._cache.delete(key);
  }

  /**
   * Invalidate all cached entries that match a prefix.
   */
  private cacheInvalidatePrefix(prefix: string): void {
    for (const key of this._cache.keys()) {
      if (key.startsWith(prefix)) {
        this._cache.delete(key);
      }
    }
  }

  /**
   * Clear the entire in-memory cache.
   */
  private cacheClear(): void {
    this._cache.clear();
  }

  /**
   * Invalidate all caches that are affected by work item mutations.
   */
  private invalidateWorkItemCaches(): void {
    this.cacheInvalidatePrefix('workitem_');
    this.cacheInvalidatePrefix('commentsForItem_');
    this.cacheInvalidate('allWorkItems');
    this.cacheInvalidate('countWorkItems');
    this.cacheInvalidate('allChildren');
    this.cacheInvalidate('allComments');
    this.cacheInvalidate('allDependencyEdges');
    // Deleting a work item cascades its acceptance criteria (FK), so drop the
    // AC caches too (WL-0MWXJGXSM009QA25).
    this.cacheInvalidatePrefix('acceptanceCriteriaForItem_');
    this.cacheInvalidate('allAcceptanceCriteria');
  }

  /**
   * Invalidate all caches that are affected by comment mutations.
   */
  private invalidateCommentCaches(): void {
    this.cacheInvalidatePrefix('commentsForItem_');
    this.cacheInvalidate('allComments');
  }

  /**
   * Invalidate all caches that are affected by acceptance-criterion mutations.
   */
  private invalidateAcceptanceCriterionCaches(): void {
    this.cacheInvalidatePrefix('acceptanceCriteriaForItem_');
    this.cacheInvalidate('allAcceptanceCriteria');
  }

  /**
   * Invalidate all caches that are affected by dependency edge mutations.
   */
  private invalidateDependencyEdgeCaches(): void {
    this.cacheInvalidatePrefix('depEdgesFrom_');
    this.cacheInvalidatePrefix('depEdgesTo_');
    this.cacheInvalidate('allDependencyEdges');
  }

  /**
   * Public wrapper to clear comment-related caches.
   */
  clearCommentCaches(): void {
    this.invalidateCommentCaches();
  }

  close(): void {
    this.db.close();
    this.cacheClear();
  }

  /**
   * Convert database row to WorkItem
   */
  private rowToWorkItem(row: any): WorkItem {
    try {
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        status: row.status,
        priority: row.priority,
        sortIndex: row.sortIndex ?? 0,
        parentId: row.parentId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        activityAt: row.activityAt || row.updatedAt,
        // A NULL `startOn` (a row written before the field existed, or one the
        // back-fill migration has not reached) reads as `createdAt` —
        // back-compat is the default, never "blocked"
        // (WL-0MWMGEPY2004EDZ8).
        startOn: normalizeStartOn(row.startOn, row.createdAt) ?? undefined,
        findingKey: row.findingKey ?? undefined,
        claimedAt: row.claimedAt || null,
        tags: JSON.parse(row.tags),
        assignee: row.assignee,
        stage: row.stage,

        issueType: row.issueType || '',
        createdBy: row.createdBy || '',
        deletedBy: row.deletedBy || '',
        deleteReason: row.deleteReason || '',
        risk: row.risk || '',
        effort: row.effort || '',
        githubIssueNumber: row.githubIssueNumber ?? undefined,
        githubIssueId: row.githubIssueId ?? undefined,
        githubIssueUpdatedAt: row.githubIssueUpdatedAt || undefined,
        needsProducerReview: Boolean(row.needsProducerReview),
        auditWaiver: parseAuditWaiver(row.auditWaiver),
      };
    } catch (error) {
      console.error(`Error parsing work item ${row.id}:`, error);
      // Return item with empty tags if parsing fails
      return {
        id: row.id,
        title: row.title,
        description: row.description,
        status: row.status,
        priority: row.priority,
        sortIndex: row.sortIndex ?? 0,
        parentId: row.parentId,
        createdAt: row.createdAt,
        updatedAt: row.updatedAt,
        activityAt: row.activityAt || row.updatedAt,
        startOn: normalizeStartOn(row.startOn, row.createdAt) ?? undefined,
        findingKey: row.findingKey ?? undefined,
        claimedAt: row.claimedAt || null,
        tags: [],
        assignee: row.assignee,
        stage: row.stage,

        issueType: row.issueType || '',
        createdBy: row.createdBy || '',
        deletedBy: row.deletedBy || '',
        deleteReason: row.deleteReason || '',
        risk: row.risk || '',
        effort: row.effort || '',
        githubIssueNumber: row.githubIssueNumber ?? undefined,
        githubIssueId: row.githubIssueId ?? undefined,
        githubIssueUpdatedAt: row.githubIssueUpdatedAt || undefined,
        needsProducerReview: Boolean(row.needsProducerReview),
        auditWaiver: parseAuditWaiver(row.auditWaiver),
      };
    }
  }

  /**
   * Convert database row to Comment
   */
  private rowToComment(row: any): Comment {
    try {
      return {
        id: row.id,
        workItemId: row.workItemId,
        author: row.author,
        comment: row.comment,
        createdAt: row.createdAt,
        references: JSON.parse(row.refs),
        githubCommentId: row.githubCommentId ?? undefined,
        githubCommentUpdatedAt: row.githubCommentUpdatedAt || undefined,
      };
    } catch (error) {
      console.error(`Error parsing comment ${row.id}:`, error);
      // Return comment with empty references if parsing fails
      return {
        id: row.id,
        workItemId: row.workItemId,
        author: row.author,
        comment: row.comment,
        createdAt: row.createdAt,
        references: [],
      };
    }
  }

  /**
   * Convert database row to AcceptanceCriterion
   */
  private rowToAcceptanceCriterion(row: any): AcceptanceCriterion {
    return {
      id: row.id,
      workItemId: row.work_item_id,
      position: row.position,
      text: row.text,
      status: row.status,
      originalText: row.original_text ?? null,
      modificationJustification: row.modification_justification ?? null,
    };
  }

  /**
   * Convert database row to DependencyEdge
   */
  private rowToDependencyEdge(row: any): DependencyEdge {
    return {
      fromId: row.fromId,
      toId: row.toId,
      createdAt: row.createdAt,
    };
  }
}
