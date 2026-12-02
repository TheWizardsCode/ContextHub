/**
 * packages/herdr/src/downtime-worker.provenance-audit.ts — the pure ASSEMBLY
 * half of the repeatable producer-review provenance audit
 * (WL-0MWU737BA004ZBUB, child 2 of WL-0MWTWQSN8005FK5P).
 *
 * ## Why this module exists
 *
 * The provenance rule (`downtime-worker.producer-review-provenance.ts`) turns
 * one item's evidence into a verdict, and the read seam
 * (`downtime-worker.provenance-audit-source.ts`) acquires that evidence. This
 * module is the join: it derives the item's **holds** from the dispatcher's own
 * gate predicates, hands them (unchanged) to the rule, and assembles one
 * deterministic report per root. It exists because the recorded 2026-11-23
 * audit got the holds wrong by hand — treating six INBOUND `depended-on-by`
 * edges as dependencies — so the holds must come from the same predicates the
 * dispatcher applies, never from a local restatement.
 *
 * ## One source of truth for the holds
 *
 * Every hold is delegated to its owning module; nothing is recomputed here:
 *
 *  - `dependency` — the outbound edges' terminality uses {@link isActiveBlocker}
 *    (the claim-boundary dependency predicate). An empty status means the
 *    blocker could not be resolved and is treated as UNMET (fail-closed).
 *  - `assignee-hold` / `startOn` — {@link classifyItemForDispatchDetail} with
 *    the flag masked, because that classifier reports `producer-review` FIRST
 *    and every audited item carries the flag. Masking a COPY (never the item)
 *    is what makes the two scheduling holds observable at all.
 *  - `attempt-budget` — {@link isAttemptBudgetExhausted}.
 *  - `cooldown` — {@link isNonTerminalCooldownActive}.
 *  - `dispatch-marker` — {@link dispatchedItemMarkers} +
 *    {@link markerStillExcludes} in the prep tiers' `stage-guard` mode.
 *
 * Holds are **additive**: a row reports every hold that applies, because the
 * audit answers "what holds this item", not "what is its primary bucket" (the
 * prep-supply classifier's exclusive precedence is deliberately not copied).
 * The ONE exception is evidence identity: an attempt IS a dispatch marker, so
 * once those markers exhaust the attempt budget the same dispatch-log evidence
 * is reported once, as `attempt-budget` (the corpus's attempt-budget fixture
 * pins exactly that, and reporting both would double-count one condition).
 * Their order is the published vocabulary order
 * ({@link PROVENANCE_HOLD_TOKENS}), so the payload is stable.
 *
 * ## Reuse of the rule, unchanged
 *
 * `classifyProducerReviewProvenance` decides the source, the deciding evidence
 * reference, the flag age and the open question; `assembleProducerReviewProvenance`
 * sorts and groups the rows. Neither is re-implemented here — rows are verdicts
 * plus their `root` (a row is per root, a verdict is per item).
 *
 * ## Read-only by construction
 *
 * Pure functions over plain data: no `node:fs`, no `node:child_process`, no
 * spawn seam (the module's import list is the proof, asserted by the suite).
 * Nothing here mutates an item, a marker, a flag or an assignee, and no
 * dispatch decision is taken — holds are measured, never applied.
 *
 * ## Stable and diffable
 *
 * Roots are sorted by path, rows by item id (via the rule's own assembly), so
 * the same inputs in a different order render byte-identically. A `null` flag
 * age renders `unknown`, never a fabricated age.
 */

import { isActiveBlocker } from './fetcher.blockers.js';
import type { DowntimeLogEntry } from './downtime-log-entries.js';
import {
  dispatchedItemMarkers,
  isNonTerminalCooldownActive,
  markerStillExcludes,
} from './downtime-log-markers.js';
import {
  DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
} from './downtime-worker.constants.js';
import {
  classifyItemForDispatchDetail,
  isAttemptBudgetExhausted,
} from './downtime-worker.gates.js';
import { PREP_SUPPLY_STAGES, prepSupplyKindForStage } from './downtime-worker.prep-supply.js';
import {
  PROVENANCE_HOLD_TOKENS,
  type ProvenanceHoldToken,
} from './downtime-worker.provenance-audit.fixtures.js';
import type {
  ProvenanceAuditFlaggedItem,
  ProvenanceAuditItemRead,
  ProvenanceAuditOutboundBlocker,
  ProvenanceAuditRootResult,
} from './downtime-worker.provenance-audit-source.js';
import {
  PRODUCER_REVIEW_GROUPS,
  assembleProducerReviewProvenance,
  classifyProducerReviewProvenance,
  formatProducerReviewAge,
  type ProducerReviewDispatchAttempt,
  type ProducerReviewGroup,
  type ProducerReviewProvenanceVerdict,
} from './downtime-worker.producer-review-provenance.js';

/** Payload version; bump only on a breaking shape change. */
export const PROVENANCE_AUDIT_REPORT_SCHEMA_VERSION = 1;

/**
 * Everything one hold derivation reads. The blockers are OUTBOUND `depends-on`
 * edges only — the read seam filters the direction, and that filtering is the
 * fix for the 2026-11-23 misread.
 */
export interface ProvenanceAuditHoldContext {
  /** Frozen evaluation instant (ms since epoch). */
  now: number;
  /** The root's rolling dispatch-log entries (markers, pane closes, attempts). */
  logEntries: ReadonlyArray<DowntimeLogEntry>;
  /** Outbound `depends-on` blockers; an empty `status` is unresolvable. */
  blockers: ReadonlyArray<ProvenanceAuditOutboundBlocker>;
  /** Per-item/per-kind attempt cap (defaults to the dispatcher's own). */
  maxAttempts?: number;
  /** Marker staleness window (defaults to the dispatcher's own). */
  markerStalenessMs?: number;
  /** Non-terminal pane-close cooldown (defaults to the dispatcher's own). */
  cooldownMs?: number;
}

/** Assembly options. `now` is REQUIRED: an age needs a frozen clock. */
export interface ProvenanceAuditOptions {
  /** Frozen evaluation instant (ms since epoch). */
  now: number;
  /** Optional dispatcher-limit overrides (tests / replays), never gates. */
  maxAttempts?: number;
  markerStalenessMs?: number;
  cooldownMs?: number;
}

/**
 * One audit row: the rule's verdict for the item plus the root it was read
 * from (`root` is the only field this assembly adds).
 */
export interface ProvenanceAuditRow extends ProducerReviewProvenanceVerdict {
  root: string;
}

/** One root's report. */
export interface ProvenanceAuditRootReport {
  root: string;
  /** A read failure for this root; every count is zero when set. */
  error?: string;
  /** Item rows, sorted by item id. */
  rows: ProvenanceAuditRow[];
  /** Item ids per group, sorted by item id. */
  groups: Record<ProducerReviewGroup, string[]>;
  /** Group counts, derivable from {@link groups}. */
  counts: Record<ProducerReviewGroup, number>;
  total: number;
}

/** One root's read failure, named with its root. */
export interface ProvenanceAuditError {
  root: string;
  error: string;
}

/** The whole report: per root, plus cross-root counts. */
export interface ProvenanceAuditReport {
  schemaVersion: number;
  /** The frozen evaluation instant, ISO-8601. */
  now: string;
  /** Per-root reports, sorted by root path. */
  roots: ProvenanceAuditRootReport[];
  /** Group counts summed across roots. */
  counts: Record<ProducerReviewGroup, number>;
  total: number;
  /** Failed roots, sorted by path; never rendered as an empty healthy set. */
  errors: ProvenanceAuditError[];
}

function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function emptyGroups(): Record<ProducerReviewGroup, string[]> {
  const groups = {} as Record<ProducerReviewGroup, string[]>;
  for (const group of PRODUCER_REVIEW_GROUPS) groups[group] = [];
  return groups;
}

function emptyCounts(): Record<ProducerReviewGroup, number> {
  const counts = {} as Record<ProducerReviewGroup, number>;
  for (const group of PRODUCER_REVIEW_GROUPS) counts[group] = 0;
  return counts;
}

/**
 * True when any outbound edge points at a blocker that still holds the item.
 * {@link isActiveBlocker} is the claim-boundary predicate; an unresolvable
 * (empty) status reads as active, so the audit fails closed rather than
 * over-reporting clearance.
 */
function hasUnmetOutboundDependency(
  blockers: ReadonlyArray<ProvenanceAuditOutboundBlocker>,
): boolean {
  return blockers.some((blocker) => isActiveBlocker({ id: blocker.id, status: blocker.status }));
}

/**
 * The scheduling holds the dispatch classifier reports, with the
 * producer-review flag masked on a COPY (the flag outranks both holds, and
 * every audited item carries it). The classifier reports one gate at a time, so
 * when `assignee-hold` wins the copy is re-probed without the assignee to
 * observe a simultaneous `startOn` hold — holds are additive.
 */
function schedulingHolds(item: ProvenanceAuditFlaggedItem, now: number): ProvenanceHoldToken[] {
  const masked = { ...item, needsProducerReview: false };
  const detail = classifyItemForDispatchDetail(masked, now);
  const holds: ProvenanceHoldToken[] = [];
  if (detail.gate === 'assignee-hold') {
    holds.push('assignee-hold');
    const withoutAssignee = classifyItemForDispatchDetail({ ...masked, assignee: '' }, now);
    if (withoutAssignee.gate === 'startOnNotReached') holds.push('startOn');
  } else if (detail.gate === 'startOnNotReached') {
    holds.push('startOn');
  }
  return holds;
}

/**
 * The dispatch attempts the rule reads for its `attempt-budget-exhaustion`
 * source: dispatch-marker log entries for this item only (pane-close and other
 * lifecycle entries are not attempts; an entry without a `dispatchedAt` cannot
 * be timed and is skipped by the rule anyway).
 */
function attemptsForItem(
  entries: ReadonlyArray<DowntimeLogEntry>,
  itemId: string,
): ProducerReviewDispatchAttempt[] {
  const attempts: ProducerReviewDispatchAttempt[] = [];
  for (const entry of entries) {
    if (entry.itemId !== itemId) continue;
    if (entry.entryType !== undefined) continue; // pane-close/lifecycle, not an attempt
    if (typeof entry.dispatchedAt !== 'string') continue;
    attempts.push({
      kind: entry.kind,
      stage: entry.stage,
      dispatchedAt: entry.dispatchedAt,
      enrichment: entry.enrichment,
      outcome: entry.outcome,
    });
  }
  return attempts;
}

/**
 * Derive ONE item's hold tokens from the dispatcher's own predicates
 * (AC3). Additive and deterministic: returned in the published vocabulary
 * order, empty when nothing holds the item. Read-only — the item is never
 * mutated.
 */
export function deriveProvenanceHolds(
  item: ProvenanceAuditFlaggedItem,
  ctx: ProvenanceAuditHoldContext,
): ProvenanceHoldToken[] {
  const applicable = new Set<ProvenanceHoldToken>();

  if (hasUnmetOutboundDependency(ctx.blockers)) applicable.add('dependency');
  for (const hold of schedulingHolds(item, ctx.now)) applicable.add(hold);

  const kind = prepSupplyKindForStage(item.stage);
  if (kind !== null) {
    const entries = [...ctx.logEntries];
    const stage = item.stage ?? undefined;
    const maxAttempts = ctx.maxAttempts ?? DEFAULT_DOWNTIME_MAX_ATTEMPTS;
    if (isAttemptBudgetExhausted(entries, item.id, kind, stage, maxAttempts)) {
      applicable.add('attempt-budget');
    }
    const cooldownMs = ctx.cooldownMs ?? DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS;
    if (isNonTerminalCooldownActive(entries, item.id, kind, stage, cooldownMs, ctx.now)) {
      applicable.add('cooldown');
    }
    const stalenessMs = ctx.markerStalenessMs ?? DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS;
    const marker = dispatchedItemMarkers(entries, kind).get(item.id);
    if (
      marker !== undefined &&
      markerStillExcludes(marker, stage, ctx.now, stalenessMs, 'stage-guard')
    ) {
      applicable.add('dispatch-marker');
    }
  }

  // The marker entries ARE the counted attempts: when they already exhaust the
  // budget, the same evidence is reported once (as the budget), matching the
  // frozen fixture corpus rather than double-counting one condition.
  if (applicable.has('attempt-budget')) applicable.delete('dispatch-marker');

  return PROVENANCE_HOLD_TOKENS.filter((token) => applicable.has(token));
}

/** True for an item inside the audit's prep-stage scope (defence in depth). */
function isAuditScopedItem(item: ProvenanceAuditFlaggedItem): boolean {
  if (item.needsProducerReview === false) return false;
  const stage = typeof item.stage === 'string' ? item.stage : '';
  return (PREP_SUPPLY_STAGES as ReadonlyArray<string>).includes(stage);
}

/**
 * Build ONE row: derive the holds, then let the unchanged provenance rule
 * decide the source, evidence, age, open question and group from them.
 */
export function buildProvenanceAuditRow(
  root: string,
  read: ProvenanceAuditItemRead,
  logEntries: ReadonlyArray<DowntimeLogEntry>,
  options: ProvenanceAuditOptions,
): ProvenanceAuditRow {
  const holds = deriveProvenanceHolds(read.item, {
    now: options.now,
    logEntries,
    blockers: read.blockers,
    maxAttempts: options.maxAttempts,
    markerStalenessMs: options.markerStalenessMs,
    cooldownMs: options.cooldownMs,
  });
  const verdict = classifyProducerReviewProvenance({
    item: read.item,
    comments: read.comments,
    audit: read.audit,
    attempts: attemptsForItem(logEntries, read.item.id),
    holds,
    now: options.now,
    maxAttempts: options.maxAttempts,
  });
  return { ...verdict, root };
}

/**
 * Re-attach the richer row objects to the rule's id-sorted verdict list. The
 * assembly copies (does not clone) its input rows, so the objects are the same;
 * the map only restores the `root` type the rule's signature does not carry.
 */
function reattachRoots(
  verdicts: ReadonlyArray<ProducerReviewProvenanceVerdict>,
  byId: ReadonlyMap<string, ProvenanceAuditRow>,
): ProvenanceAuditRow[] {
  return verdicts.map((verdict) => {
    const row = byId.get(verdict.id);
    if (row === undefined) {
      throw new Error(`provenance audit: assembled row ${verdict.id} lost its root`);
    }
    return row;
  });
}

/** Assemble one root's rows through the rule's own sort-and-group helper. */
function assembleRoot(root: string, rows: ProvenanceAuditRow[]): ProvenanceAuditRootReport {
  const table = assembleProducerReviewProvenance(rows);
  const byId = new Map(rows.map((row) => [row.id, row]));
  return {
    root,
    rows: reattachRoots(table.rows, byId),
    groups: table.groups,
    counts: table.counts,
    total: table.total,
  };
}

/**
 * Assemble the whole audit report from the read seam's per-root results
 * (AC1/AC4). Pure: no I/O, no mutation of `inputs` (the suite freezes them to
 * prove it), and a root read failure is reported as that root's `error` —
 * never as an empty, healthy row set. Roots are sorted by path and rows by item
 * id, so the inputs' order cannot change the payload.
 */
export function buildProvenanceAuditReport(
  inputs: ReadonlyArray<ProvenanceAuditRootResult>,
  options: ProvenanceAuditOptions,
): ProvenanceAuditReport {
  if (!Number.isFinite(options.now)) {
    throw new Error('provenance audit: `now` must be a finite epoch-ms instant');
  }

  const sortedInputs = [...inputs].sort((a, b) => compareStrings(a.root, b.root));
  const roots: ProvenanceAuditRootReport[] = [];
  const errors: ProvenanceAuditError[] = [];
  const allRows: ProvenanceAuditRow[] = [];

  for (const input of sortedInputs) {
    if (input.read === undefined) {
      const error = input.error ?? 'root read produced no data';
      errors.push({ root: input.root, error });
      roots.push({
        root: input.root,
        error,
        rows: [],
        groups: emptyGroups(),
        counts: emptyCounts(),
        total: 0,
      });
      continue;
    }
    const read = input.read;
    const rows = read.items
      .filter((itemRead) => isAuditScopedItem(itemRead.item))
      .map((itemRead) => buildProvenanceAuditRow(input.root, itemRead, read.logEntries, options));
    const rootReport = assembleRoot(input.root, rows);
    roots.push(rootReport);
    allRows.push(...rootReport.rows);
  }

  const table = assembleProducerReviewProvenance(allRows);
  const byId = new Map(allRows.map((row) => [row.id, row]));
  const rows = reattachRoots(table.rows, byId);
  const counts = emptyCounts();
  for (const group of PRODUCER_REVIEW_GROUPS) counts[group] = table.counts[group];

  return {
    schemaVersion: PROVENANCE_AUDIT_REPORT_SCHEMA_VERSION,
    now: new Date(options.now).toISOString(),
    roots,
    counts,
    total: rows.length,
    errors,
  };
}

/** The machine payload: stable JSON, key order fixed by construction. */
export function renderProvenanceAuditReportJson(report: ProvenanceAuditReport): string {
  return JSON.stringify(report, null, 2);
}

/** The human table's columns (one row per flagged item). */
export const PROVENANCE_AUDIT_TABLE_COLUMNS = [
  'id',
  'source',
  'evidence',
  'age',
  'open question',
  'holds',
  'group',
] as const;

/** Render an item's additively-derived holds for the table. */
export function formatProvenanceHolds(holds: ReadonlyArray<string>): string {
  return holds.length > 0 ? holds.join(', ') : 'none';
}

/** One table row's cells, in {@link PROVENANCE_AUDIT_TABLE_COLUMNS} order. */
export function formatProvenanceRowCells(row: ProvenanceAuditRow): string[] {
  return [
    row.id,
    row.source,
    row.evidence.reference,
    formatProducerReviewAge(row.flagAgeMs),
    row.openQuestion ? 'yes' : 'no',
    formatProvenanceHolds(row.holds),
    row.group,
  ];
}

function tableRow(cells: ReadonlyArray<string>): string {
  const escaped = cells.map((cell) => cell.replace(/\|/g, '\\|').replace(/\r?\n/g, ' '));
  return `| ${escaped.join(' | ')} |`;
}

/**
 * The human rendering: one section per root with a row per flagged item, plus
 * the cross-root counts and any read errors. Deterministic — the same report
 * always renders the same text.
 */
export function renderProvenanceAuditReportTable(report: ProvenanceAuditReport): string {
  const lines: string[] = [
    `# Producer-review provenance audit — now ${report.now} — ${report.roots.length} root(s)`,
    '',
    `can clear now: ${report.counts['can-clear-now']}; needs producer input: ${report.counts['needs-producer-input']}; total: ${report.total}`,
  ];

  for (const root of report.roots) {
    lines.push('', `## ${root.root}`);
    if (root.error !== undefined) {
      lines.push(`ERROR ${root.error}`);
      continue;
    }
    if (root.rows.length === 0) {
      lines.push('no flagged prep items');
      continue;
    }
    lines.push(
      tableRow(PROVENANCE_AUDIT_TABLE_COLUMNS),
      tableRow(PROVENANCE_AUDIT_TABLE_COLUMNS.map(() => '---')),
    );
    for (const row of root.rows) lines.push(tableRow(formatProvenanceRowCells(row)));
  }

  if (report.errors.length > 0) {
    lines.push('', `## Read errors (${report.errors.length})`);
    for (const failure of report.errors) lines.push(`ERROR ${failure.root}: ${failure.error}`);
  }

  return lines.join('\n');
}
