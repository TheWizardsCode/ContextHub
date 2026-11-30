/**
 * packages/herdr/src/downtime-worker.provenance-audit-source.ts — the
 * ACQUISITION half of the producer-review provenance audit
 * (WL-0MWU734IB008Y9VX, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * Single responsibility: turn a worklog root into the plain data the pure
 * provenance assembly (child 2, `downtime-worker.provenance-audit.ts`)
 * classifies. It is the ONLY place in the audit path that spawns `wl` or reads
 * a log, which is what keeps the measurement read-only by construction. The
 * read pattern, the per-root `--worklog-dir` argument vector and the
 * dependency-edge acquisition mirror
 * `downtime-worker.prep-supply-source.ts`; this seam adds the two reads that
 * one has no equivalent of — comments and the stored audit record.
 *
 * ## The reads (one per root)
 *
 * 1. `wl list --json --needs-producer-review --include-not-started` — the
 *    flagged set. `--include-not-started` is required: the CLI hides future
 *    `startOn` items by default, and a hidden flagged item is exactly the
 *    stale-flag case this audit exists to expose. Rows are then filtered to
 *    the IMPORTED `PREP_SUPPLY_STAGES` constant (`idea`, `intake_complete`) —
 *    never a local copy — and a row that explicitly reports
 *    `needsProducerReview === false` is dropped, so a payload that ignored the
 *    flag cannot smuggle an unflagged item into the audited set.
 * 2. Per flagged item, `wl show <id> --json` — its `comments[]`, mapped onto
 *    `ProducerReviewComment` (the rule's own input type). The bound is the
 *    flagged prep set (18 rows across four roots in the 2026-11-23 audit), so
 *    per-item reads never fan out to the whole prep population.
 * 3. Per flagged item, `wl audit-show <id> --json` — the stored record, mapped
 *    onto `ProducerReviewAuditRecord`. `audit: null` means "no stored record"
 *    (a fact the rule reasons about), never an error.
 * 4. The root's rolling dispatch-log entries (`readDowntimeLogEntries`), which
 *    carry the attempt markers and pane-close cooldowns the holds derivation
 *    needs.
 *
 * ## Dependency edges
 *
 * `wl list` carries no edges, so the flagged ids are read through the
 * hydrator's batched in-process reader first (`withInProcessDb` +
 * `readOutboundDepsInProcess` — one read-only pass, no per-item spawn),
 * falling back to one `wl dep list <id> --json` spawn per item. The fallback is
 * filtered by the existing `parseDepListBlockersOutput`, whose
 * `direction === 'depends-on'` predicate is what keeps the INBOUND
 * `depended-on-by` edges out: the 2026-11-23 audit treated six inbound edges
 * as dependencies for `AH-0MWLLPA1Q0006U2P`, regrading the row, and that
 * misread must be impossible here. An edge without a status keeps an empty
 * status (`''`), which the dispatcher's hold predicates treat as unresolved —
 * fail-closed.
 *
 * ## Fail closed, per root
 *
 * An unreadable or unparseable payload is that root's error, named with the
 * root path (and the item id where a per-item read failed). It is never
 * rendered as an empty, healthy set. {@link ProvenanceAuditDeps.readRoots}
 * collects those per-root outcomes, so one broken root cannot suppress the
 * other roots' rows.
 *
 * ## Read-only, not asserted
 *
 * Every operation here is a read: no `wl update`, no `wl reviewed`, no marker
 * append, no flag or assignee mutation, and the in-process connection is opened
 * READONLY by the shared leaf. Per-root scope is applied with the per-call
 * `--worklog-dir` argument vector (never the module-global override), so
 * reading one root can never redirect another root's read.
 */

import { join } from 'node:path';

import {
  CLI_BINARIES,
  DEFAULT_CLI_TIMEOUT_MS,
  spawnCliStdout,
  type CliExecFile,
} from './cli-spawn.js';
import { readDowntimeLogEntries, type DowntimeLogEntry } from './downtime-log-entries.js';
import { PREP_SUPPLY_STAGES } from './downtime-worker.prep-supply.js';
import { parseDepListBlockersOutput } from './downtime-worker.parsers.js';
import type {
  ProducerReviewAuditRecord,
  ProducerReviewComment,
  ProducerReviewProvenanceItem,
} from './downtime-worker.producer-review-provenance.js';
import { buildWlArgsForRoot, getExecFileAsync } from './fetcher.args.js';
import { readOutboundDepsInProcess, withInProcessDb } from './fetcher.inprocess.js';
import type { DependencyTargetRef } from './fetcher.types.js';

/** Upper bound for one `wl` read (a large root's `wl list` can exceed 1 MB). */
export const PROVENANCE_AUDIT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/**
 * The flags the flagged-set read always carries. `--needs-producer-review`
 * filters to flagged items; `--include-not-started` is required because a
 * future `startOn` must not hide a stale flag from the audit.
 */
export const PROVENANCE_AUDIT_READ_FLAGS = [
  '--needs-producer-review',
  '--include-not-started',
] as const;

/**
 * One flagged prep item: the item fields the provenance rule and the
 * dispatcher's hold predicates read. Structurally a
 * {@link ProducerReviewProvenanceItem}, so it can be handed to
 * `classifyProducerReviewProvenance` unchanged.
 */
export interface ProvenanceAuditFlaggedItem extends ProducerReviewProvenanceItem {
  createdAt?: string;
  updatedAt?: string;
  needsProducerReview?: boolean;
}

/**
 * One outbound dependency edge (`depends-on` only). An empty `status` means the
 * edge carried none, i.e. the blocker could not be resolved — the dispatcher's
 * hold predicates treat that as UNMET (fail-closed).
 */
export interface ProvenanceAuditOutboundBlocker {
  id: string;
  status: string;
}

/** One flagged item plus everything the rule reads for it. */
export interface ProvenanceAuditItemRead {
  item: ProvenanceAuditFlaggedItem;
  comments: ProducerReviewComment[];
  /** The stored audit record; `null` when none is stored (`audit: null`). */
  audit: ProducerReviewAuditRecord | null;
  /** Outbound `depends-on` edges only (inbound `depended-on-by` never appears). */
  blockers: ProvenanceAuditOutboundBlocker[];
}

/** One root's read: the flagged set (with its evidence) and the dispatch log. */
export interface ProvenanceAuditRootRead {
  items: ProvenanceAuditItemRead[];
  logEntries: ReadonlyArray<DowntimeLogEntry>;
}

/** One root's outcome: its read, or the fail-closed error naming the root. */
export interface ProvenanceAuditRootResult {
  root: string;
  /** Present only when the root was read successfully. */
  read?: ProvenanceAuditRootRead;
  /** The root's read failure (fail-closed); the other roots still report. */
  error?: string;
}

/**
 * The injectable seam. Every operation is a read; tests override all three so
 * no live worklog, `wl` subprocess or filesystem is touched.
 */
export interface ProvenanceAuditSourceIo {
  exec: CliExecFile;
  readLogEntries(root: string): Promise<ReadonlyArray<DowntimeLogEntry>>;
  /**
   * Batched outbound dependency targets per item; `undefined` means "not
   * available in-process" and triggers the `wl dep list` fallback.
   */
  readDependencyTargets(
    root: string,
    ids: ReadonlyArray<string>,
  ): Promise<Map<string, DependencyTargetRef[]> | undefined>;
}

/** The read seam the audit command consumes. */
export interface ProvenanceAuditDeps {
  /** Read ONE root; throws a root-named error when the read is unparseable. */
  readRoot(root: string): Promise<ProvenanceAuditRootRead>;
  /** Read every root, isolating a failure to the root that produced it. */
  readRoots(roots: ReadonlyArray<string>): Promise<ProvenanceAuditRootResult[]>;
}

/** The item fields copied verbatim from a `wl list` record. */
const ITEM_STRING_FIELDS = [
  'title',
  'stage',
  'status',
  'description',
  'assignee',
  'startOn',
  'createdAt',
  'updatedAt',
] as const;

/** Map one `wl` JSON record onto the audited item shape; no id ⇒ no item. */
function toFlaggedItem(raw: unknown): ProvenanceAuditFlaggedItem | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.id !== 'string' || record.id.length === 0) return null;

  const item: ProvenanceAuditFlaggedItem = { id: record.id };
  for (const field of ITEM_STRING_FIELDS) {
    const value = record[field];
    if (typeof value === 'string') item[field] = value;
  }
  if (typeof record.needsProducerReview === 'boolean') {
    item.needsProducerReview = record.needsProducerReview;
  }
  return item;
}

/** True for an item in one of the IMPORTED `PREP_SUPPLY_STAGES`. */
function isPrepStage(item: ProvenanceAuditFlaggedItem): boolean {
  const stage = typeof item.stage === 'string' ? item.stage : '';
  return (PREP_SUPPLY_STAGES as ReadonlyArray<string>).includes(stage);
}

/**
 * Parse the flagged-set read (`wl list --json --needs-producer-review
 * --include-not-started`). Malformed JSON or a payload without a `workItems`
 * array yields `null` (fail-closed, so a broken read can never look like an
 * empty healthy set); a valid empty list yields `[]`.
 *
 * Rows are narrowed to the imported `PREP_SUPPLY_STAGES` and to items that do
 * not explicitly report `needsProducerReview === false`.
 */
export function parseFlaggedPrepItems(stdout: string): ProvenanceAuditFlaggedItem[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const workItems = (parsed as { workItems?: unknown }).workItems;
  if (!Array.isArray(workItems)) return null;

  const byId = new Map<string, ProvenanceAuditFlaggedItem>();
  for (const raw of workItems) {
    const item = toFlaggedItem(raw);
    if (item === null) continue;
    if (item.needsProducerReview === false) continue;
    if (!isPrepStage(item)) continue;
    if (!byId.has(item.id)) byId.set(item.id, item);
  }
  return [...byId.values()];
}

/**
 * Parse `wl show <id> --json`'s `comments[]` onto {@link ProducerReviewComment}.
 * Extra CLI fields (`workItemId`, `references`) are dropped — the rule reads a
 * fixed vocabulary. Malformed JSON, a payload without a `comments` array, or a
 * comment with no usable id yields `null` (fail-closed: a comment that cannot
 * be referenced cannot be cited as evidence).
 */
export function parseShowComments(stdout: string): ProducerReviewComment[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const rawComments = (parsed as { comments?: unknown }).comments;
  if (!Array.isArray(rawComments)) return null;

  const comments: ProducerReviewComment[] = [];
  for (const raw of rawComments) {
    if (typeof raw !== 'object' || raw === null) continue;
    const record = raw as Record<string, unknown>;
    if (typeof record.id !== 'string' || record.id.length === 0) return null;
    comments.push({
      id: record.id,
      author: typeof record.author === 'string' ? record.author : '',
      comment: typeof record.comment === 'string' ? record.comment : '',
      createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    });
  }
  return comments;
}

/** The outcome of reading a stored audit record. */
export interface ProvenanceAuditRecordParse {
  /** `false` when the payload was unparseable (fail-closed). */
  ok: boolean;
  /** The stored record, or `null` when none is stored (`audit: null`). */
  audit: ProducerReviewAuditRecord | null;
}

/** The audit report's own instant, when its raw output carries one. */
function generatedAtFromRawOutput(rawOutput: unknown): string | null {
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) return null;
  try {
    const parsed: unknown = JSON.parse(rawOutput);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const generatedAt = (parsed as { generatedAt?: unknown }).generatedAt;
    return typeof generatedAt === 'string' ? generatedAt : null;
  } catch {
    return null;
  }
}

/**
 * Parse `wl audit-show <id> --json`. `audit: null` maps to "no stored record"
 * (`{ ok: true, audit: null }`) — the rule reasons about that fact, so it is
 * not an error. A malformed payload, or one without an `audit` key (e.g. the
 * CLI's error shape), is `{ ok: false, audit: null }`: fail-closed.
 */
export function parseAuditRecord(stdout: string): ProvenanceAuditRecordParse {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return { ok: false, audit: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, audit: null };
  }
  if (!('audit' in parsed)) return { ok: false, audit: null };
  const record = (parsed as { audit?: unknown }).audit;
  if (record === null) return { ok: true, audit: null };
  if (typeof record !== 'object' || Array.isArray(record)) return { ok: false, audit: null };

  const fields = record as Record<string, unknown>;
  return {
    ok: true,
    audit: {
      readyToClose: typeof fields.readyToClose === 'boolean' ? fields.readyToClose : null,
      generatedAt: generatedAtFromRawOutput(fields.rawOutput),
      auditedAt: typeof fields.auditedAt === 'string' ? fields.auditedAt : null,
    },
  };
}

/**
 * Parse `wl dep list <id> --json` through the existing
 * `parseDepListBlockersOutput`, keeping only its outbound `depends-on` edges.
 * This is the ONE edge-direction predicate in the audit path: an inbound
 * `depended-on-by` row can never become a blocker. Malformed output yields
 * `null` (fail-closed).
 */
export function parseOutboundBlockers(
  stdout: string,
): ProvenanceAuditOutboundBlocker[] | null {
  const blockers = parseDepListBlockersOutput(stdout);
  if (blockers === null) return null;
  return blockers.map((blocker) => ({ id: blocker.id, status: blocker.status }));
}

/** The default batched dependency read: one read-only in-process pass. */
async function readDependencyTargetsInProcess(
  root: string,
  ids: ReadonlyArray<string>,
): Promise<Map<string, DependencyTargetRef[]> | undefined> {
  return withInProcessDb(
    (db) => readOutboundDepsInProcess(db, [...ids]),
    join(root, '.worklog'),
  );
}

function wlReadArgs(root: string, args: string[]): string[] {
  return buildWlArgsForRoot(root, args);
}

async function spawnRead(
  exec: CliExecFile,
  root: string,
  args: string[],
): Promise<string> {
  return spawnCliStdout(exec, CLI_BINARIES, wlReadArgs(root, args), {
    timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
    maxBuffer: PROVENANCE_AUDIT_MAX_BUFFER_BYTES,
  });
}

/**
 * Read the outbound blockers of every flagged item. The batched in-process read
 * is preferred (one pass); when it is unavailable the CLI fallback spawns one
 * `wl dep list <id> --json` per flagged item and filters it through
 * {@link parseOutboundBlockers}. An unparseable fallback payload is this root's
 * error, named with the item id.
 */
async function readBlockersByItem(
  root: string,
  ids: ReadonlyArray<string>,
  io: Pick<ProvenanceAuditSourceIo, 'exec' | 'readDependencyTargets'>,
): Promise<Map<string, ProvenanceAuditOutboundBlocker[]>> {
  const byItem = new Map<string, ProvenanceAuditOutboundBlocker[]>();
  if (ids.length === 0) return byItem;

  const targets = await io.readDependencyTargets(root, ids);
  if (targets !== undefined) {
    for (const id of ids) {
      const refs = targets.get(id) ?? [];
      byItem.set(
        id,
        refs.map((ref) => ({ id: ref.id, status: typeof ref.status === 'string' ? ref.status : '' })),
      );
    }
    return byItem;
  }

  for (const id of ids) {
    const stdout = await spawnRead(io.exec, root, ['dep', 'list', id, '--json']);
    const blockers = parseOutboundBlockers(stdout);
    if (blockers === null) {
      throw new Error(`unparseable wl dep list output for ${root} (item ${id})`);
    }
    byItem.set(id, blockers);
  }
  return byItem;
}

/**
 * Read ONE root: the flagged prep set, then per flagged item its comments and
 * stored audit record, the outbound blockers of the whole set, and the rolling
 * dispatch log. Throws a root-named error on any unparseable payload — a broken
 * read must surface as this root's error, never as an empty healthy set.
 */
async function readRoot(
  root: string,
  io: ProvenanceAuditSourceIo,
): Promise<ProvenanceAuditRootRead> {
  const listStdout = await spawnRead(io.exec, root, [
    'list',
    '--json',
    ...PROVENANCE_AUDIT_READ_FLAGS,
  ]);
  const flagged = parseFlaggedPrepItems(listStdout);
  if (flagged === null) {
    throw new Error(`unparseable wl list --json output for ${root}`);
  }

  const logEntries = await io.readLogEntries(root);
  const blockersByItem = await readBlockersByItem(
    root,
    flagged.map((item) => item.id),
    io,
  );

  const items: ProvenanceAuditItemRead[] = [];
  for (const item of flagged) {
    const showStdout = await spawnRead(io.exec, root, ['show', item.id, '--json']);
    const comments = parseShowComments(showStdout);
    if (comments === null) {
      throw new Error(`unparseable wl show --json output for ${root} (item ${item.id})`);
    }

    const auditStdout = await spawnRead(io.exec, root, ['audit-show', item.id, '--json']);
    const parsedAudit = parseAuditRecord(auditStdout);
    if (!parsedAudit.ok) {
      throw new Error(`unparseable wl audit-show --json output for ${root} (item ${item.id})`);
    }

    items.push({
      item,
      comments,
      audit: parsedAudit.audit,
      blockers: blockersByItem.get(item.id) ?? [],
    });
  }

  return { items, logEntries };
}

/**
 * Wire the production reads (flagged set, per-item comments and stored audit,
 * batched dependency edges, rolling dispatch log) into the audit's read-only
 * seam. Tests override every operation.
 */
export function createProvenanceAuditDeps(
  io: Partial<ProvenanceAuditSourceIo> = {},
): ProvenanceAuditDeps {
  const sources: ProvenanceAuditSourceIo = {
    exec: io.exec ?? getExecFileAsync(),
    readLogEntries: io.readLogEntries ?? ((root: string) => readDowntimeLogEntries(root)),
    readDependencyTargets: io.readDependencyTargets ?? readDependencyTargetsInProcess,
  };

  return {
    readRoot: (root: string) => readRoot(root, sources),
    async readRoots(roots: ReadonlyArray<string>) {
      const uniqueRoots = [...new Set(roots)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      const results: ProvenanceAuditRootResult[] = [];
      for (const root of uniqueRoots) {
        try {
          results.push({ root, read: await readRoot(root, sources) });
        } catch (error) {
          results.push({
            root,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      return results;
    },
  };
}
