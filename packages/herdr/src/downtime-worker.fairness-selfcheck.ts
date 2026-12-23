/**
 * packages/herdr/src/downtime-worker.fairness-selfcheck.ts — the periodic
 * fairness SELF-CHECK (WL-0MXPE9D5Y001G1F1, parent WL-0MXPCY08O002C0EQ R6/AC7).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The dispatch decision log already RECORDS the fairness evidence —
 * `selectedRoot`, `dispatchingRoot`, `consecutiveRunLength` (see
 * `downtime-worker.fairness.ts`) — but nothing CHECKED it: the live logs of
 * 2026-12-15 recorded their own invariant violations (a root at 60% of a
 * night's dispatches, runs up to 8 against a ceiling of 2, 54% of dispatches
 * to a root other than the one selected) without a single alert (parent RC7).
 *
 * This module closes that observability loop. A cadence-gated pass reads the
 * EXISTING decision rows (READ-ONLY over
 * `.worklog/downtime-coordination.log`, via `readCoordinationLogAllEntries`),
 * evaluates the three documented thresholds over a sliding window, and emits
 * one `fairness-violation` decision record per BREACHED threshold, naming the
 * threshold and the offending root(s):
 *
 *  1. **even share** — a root's dispatch count exceeds
 *     {@link FAIRNESS_SHARE_BREACH_MULTIPLIER} × the even share
 *     (total dispatches ÷ active roots). The 2026-12-15 evidence: 39 of 65
 *     dispatches over 4 roots — even share 16.25, 2× limit 32.5, breach.
 *  2. **run length** — any decision row with
 *     `consecutiveRunLength > 2` (the documented {@link RUN_LENGTH_CEILING}).
 *  3. **selection override** — the ratio of dispatches whose
 *     `dispatchingRoot` differs from the row's `selectedRoot` exceeds
 *     {@link DEFAULT_FAIRNESS_OVERRIDE_RATIO_CEILING} (50%) on at least
 *     {@link DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES} selection-carrying
 *     dispatch rows (the sample floor keeps tiny windows from alerting on
 *     one unlucky tick).
 *
 * ## Where it runs
 *
 * `maybeRunFairnessSelfCheckPass` is cadence-gated (default 30 min,
 * override `fairnessSelfCheckIntervalMs`) and FIRE-AND-FORGET from
 * `runPaneMaintenance` — the leader-only periodic maintenance path (a
 * non-leader tick returns before it), so NO new scheduler process is
 * introduced and the single-flight dispatch guard keeps its "no extra
 * pre-dispatch await" contract, exactly like
 * `downtime-worker.budget-reconcile.ts` and
 * `downtime-worker.audit-lease-renew.ts`.
 *
 * ## Fail-open, read-only
 *
 * The evaluator is PURE over the entry list; the pass reads the log through
 * the fail-safe reader (missing/unreadable → `[]`), never throws and never
 * gates a dispatch: a violation record is an OBSERVATION
 * (`blocking: false` — the header blocking token is untouched) with the
 * identical-reason rate limit disabled (the cadence + window already bound
 * the repeats). The evaluator's own `fairness-violation` rows carry no
 * `dispatchingRoot`, so they are never mistaken for dispatch evidence on the
 * next pass — no self-amplification.
 */

import {
  readCoordinationLogAllEntries,
  type CoordinationLogEntry,
} from './downtime-log-coordination.js';
import { RUN_LENGTH_CEILING } from './downtime-worker.fairness.js';
import {
  recordDecision,
  type OrchestratorConfig,
  type OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';
import type { DecisionEntryFields } from './downtime-worker.constants.js';

/** The decision reason token every violation record carries. */
export const FAIRNESS_VIOLATION_REASON = 'fairness-violation';

/**
 * Default evaluation window: the last 6 hours of decision rows. Chosen to
 * cover a night's rotation while staying inside the coordination log's
 * measured retention (≥ 12 h at tick cadence / ≈ 24 h at the observed rate
 * since WL-0MXZCT8FC001QXYT's 5,000-entry default).
 */
export const DEFAULT_FAIRNESS_SELFCHECK_WINDOW_MS = 6 * 60 * 60_000;

/**
 * Default cadence of the self-check pass: 30 minutes. The cadence IS the
 * per-window rate limit — one evaluation (and at most one record per
 * breached threshold) per interval, whatever the tick rate.
 */
export const DEFAULT_FAIRNESS_SELFCHECK_INTERVAL_MS = 30 * 60_000;

/**
 * Share breach multiplier: a root above `2 × even share` breaches. Matches
 * the parent RCA's documented "twice the even share" threshold (2026-12-15
 * evidence: 39 of 65 over 4 roots, limit 32.5).
 */
export const FAIRNESS_SHARE_BREACH_MULTIPLIER = 2;

/**
 * Selection-override ratio ceiling: more than half of the selection-carrying
 * dispatches went to a root other than `selectedRoot` (the 2026-12-15
 * evidence measured 54%).
 */
export const DEFAULT_FAIRNESS_OVERRIDE_RATIO_CEILING = 0.5;

/**
 * Minimum selection-carrying dispatch rows before the override ratio is
 * judged: a 1–2 row window where the single dispatch fell through is noise,
 * not evidence.
 */
export const DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES = 8;

/** The three documented thresholds the self-check evaluates. */
export type FairnessViolationThreshold =
  | 'even-share'
  | 'run-length'
  | 'selection-override';

/** One breached threshold as the evaluator reports it. */
export interface FairnessViolation {
  /** Which documented threshold was breached. */
  threshold: FairnessViolationThreshold;
  /**
   * The offending root(s): the share breachers, the over-ceiling run roots
   * or the overridden dispatch roots — most-offending first, ties
   * alphabetical, so a record is stable across passes.
   */
  roots: string[];
  /** One-line numeric evidence (observed vs threshold) for the record. */
  detail: string;
}

/** Options of one pure evaluation. */
export interface FairnessSelfCheckOptions {
  /** The instant the check observes (epoch ms) — never read from the clock. */
  now: number;
  /** Evaluation window (default {@link DEFAULT_FAIRNESS_SELFCHECK_WINDOW_MS}). */
  windowMs?: number;
  /** Run-length ceiling (default the documented {@link RUN_LENGTH_CEILING}). */
  runLengthCeiling?: number;
  /** Override-ratio ceiling (default {@link DEFAULT_FAIRNESS_OVERRIDE_RATIO_CEILING}). */
  overrideRatioCeiling?: number;
  /** Sample floor for the override ratio (default {@link DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES}). */
  minSelectionSamples?: number;
}

/** What one evaluation found — telemetry for the writer and for tests. */
export interface FairnessSelfCheckResult {
  /** True when no documented threshold was breached. */
  pass: boolean;
  /** One entry per BREACHED threshold (empty on a pass). */
  violations: FairnessViolation[];
  /** Dispatch decision rows inside the window (rows carrying `dispatchingRoot`). */
  dispatches: number;
  /** Distinct roots that dispatched inside the window, sorted. */
  activeRoots: string[];
  /** Epoch ms start of the evaluation window. */
  windowStart: number;
}

// ── Defensive reads ────────────────────────────────────────────────────

/** A usable positive finite number, else `undefined`. */
function usablePositive(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

/** A usable non-negative finite integer, else `undefined`. */
function usableCount(value: number | undefined): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? Math.trunc(value)
    : undefined;
}

/** True when a decision row's `at` falls inside the window. A missing or
 * unparseable `at` counts as IN-window: the evidence is recent enough to
 * judge, and dropping it could hide a breach. */
function rowInWindow(entry: CoordinationLogEntry, windowStart: number): boolean {
  if (typeof entry.at !== 'string' || entry.at.length === 0) return true;
  const ms = Date.parse(entry.at);
  return !Number.isFinite(ms) || ms >= windowStart;
}

/** A dispatch decision row as the evaluator sees it (defensive read). */
function dispatchEvidence(entry: CoordinationLogEntry): {
  root: string;
  selectedRoot: string | null;
  runLength: number | null;
} | null {
  if (entry.kind !== 'decision') return null;
  const root = entry.dispatchingRoot;
  // `dispatchingRoot` is present ONLY on a successful dispatch decision and
  // is never fabricated — its presence is the dispatch marker.
  if (typeof root !== 'string' || root.length === 0) return null;
  const selectedRoot =
    typeof entry.selectedRoot === 'string' && entry.selectedRoot.length > 0
      ? entry.selectedRoot
      : null;
  const runLength =
    typeof entry.consecutiveRunLength === 'number' &&
    Number.isFinite(entry.consecutiveRunLength) &&
    entry.consecutiveRunLength > 0
      ? Math.trunc(entry.consecutiveRunLength)
      : null;
  return { root, selectedRoot, runLength };
}

/** Sort [root, count] pairs: most-offending first, ties alphabetical. */
function byCountDesc(a: [string, number], b: [string, number]): number {
  return b[1] - a[1] || a[0].localeCompare(b[0]);
}

/** One decimal place without trailing-zero noise (evidence formatting). */
function fmt(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(1);
}

// ── The pure evaluator ─────────────────────────────────────────────────

/**
 * Evaluate the three documented fairness thresholds over a decision-log
 * history, read-only and PURE (no I/O, never throws):
 *
 *  1. even share — a root above {@link FAIRNESS_SHARE_BREACH_MULTIPLIER} ×
 *     the even share across the window's active roots;
 *  2. run length — any `consecutiveRunLength` above the ceiling;
 *  3. selection override — the `selectedRoot != dispatchingRoot` ratio above
 *     its ceiling on a sufficient sample.
 *
 * Rows outside the window (by their `at`) are ignored; non-decision rows and
 * rows without a `dispatchingRoot` are not dispatch evidence. An empty
 * history passes with zero violations.
 */
export function evaluateFairnessSelfCheck(
  entries: readonly CoordinationLogEntry[],
  opts: FairnessSelfCheckOptions,
): FairnessSelfCheckResult {
  const windowMs = usablePositive(opts.windowMs) ?? DEFAULT_FAIRNESS_SELFCHECK_WINDOW_MS;
  const runLengthCeiling = usableCount(opts.runLengthCeiling) ?? RUN_LENGTH_CEILING;
  const overrideRatioCeiling =
    usablePositive(opts.overrideRatioCeiling) ?? DEFAULT_FAIRNESS_OVERRIDE_RATIO_CEILING;
  const minSelectionSamples =
    usableCount(opts.minSelectionSamples) ?? DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES;
  const windowStart = opts.now - windowMs;

  const rows = entries
    .filter((entry) => rowInWindow(entry, windowStart))
    .map(dispatchEvidence)
    .filter((row): row is NonNullable<typeof row> => row !== null);

  const violations: FairnessViolation[] = [];

  // ── 1. Even share across the active roots ────────────────────────────
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.root, (counts.get(row.root) ?? 0) + 1);
  const activeRoots = [...counts.keys()].sort();
  if (activeRoots.length >= 2) {
    const total = rows.length;
    const evenShare = total / activeRoots.length;
    const limit = evenShare * FAIRNESS_SHARE_BREACH_MULTIPLIER;
    const offending = [...counts.entries()].filter(([, count]) => count > limit).sort(byCountDesc);
    if (offending.length > 0) {
      violations.push({
        threshold: 'even-share',
        roots: offending.map(([root]) => root),
        detail:
          `share ${offending.map(([root, count]) => `${root}=${count}/${total}`).join(', ')} ` +
          `exceeds ${FAIRNESS_SHARE_BREACH_MULTIPLIER}x even share ${fmt(evenShare)} ` +
          `(limit ${fmt(limit)} over ${activeRoots.length} active roots)`,
      });
    }
  }

  // ── 2. Run-length ceiling ────────────────────────────────────────────
  const worstRun = new Map<string, number>();
  for (const row of rows) {
    if (row.runLength !== null && row.runLength > runLengthCeiling) {
      worstRun.set(row.root, Math.max(worstRun.get(row.root) ?? 0, row.runLength));
    }
  }
  if (worstRun.size > 0) {
    const offending = [...worstRun.entries()].sort(byCountDesc);
    const maxRun = offending[0][1];
    violations.push({
      threshold: 'run-length',
      roots: offending.map(([root]) => root),
      detail:
        `consecutiveRunLength ${maxRun} exceeds ceiling ${runLengthCeiling} ` +
        `(${offending.map(([root, run]) => `${root}=${run}`).join(', ')})`,
    });
  }

  // ── 3. Selection-override ratio ──────────────────────────────────────
  const selectionRows = rows.filter((row) => row.selectedRoot !== null);
  if (selectionRows.length >= Math.max(minSelectionSamples, 1)) {
    const overridden = selectionRows.filter((row) => row.selectedRoot !== row.root);
    const ratio = overridden.length / selectionRows.length;
    if (ratio > overrideRatioCeiling) {
      const byRoot = new Map<string, number>();
      for (const row of overridden) byRoot.set(row.root, (byRoot.get(row.root) ?? 0) + 1);
      const offending = [...byRoot.entries()].sort(byCountDesc);
      violations.push({
        threshold: 'selection-override',
        roots: offending.map(([root]) => root),
        detail:
          `selectedRoot != dispatchingRoot on ${overridden.length}/${selectionRows.length} ` +
          `dispatches (${fmt(ratio * 100)}% > ${fmt(overrideRatioCeiling * 100)}%)`,
      });
    }
  }

  return {
    pass: violations.length === 0,
    violations,
    dispatches: rows.length,
    activeRoots,
    windowStart,
  };
}

// ── The worker pass ────────────────────────────────────────────────────

/**
 * Run ONE self-check pass: read the decision history READ-ONLY, evaluate the
 * documented thresholds and emit one non-blocking `fairness-violation` record
 * per breached threshold. Never throws — a read failure is an empty history
 * (a pass), and the records ride the existing decision-log writer.
 */
export async function runFairnessSelfCheckPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  now: number,
): Promise<FairnessSelfCheckResult> {
  let entries: CoordinationLogEntry[] = [];
  try {
    entries = await readCoordinationLogAllEntries(cfg.cwd);
  } catch {
    entries = []; // fail-open: an unreadable log is "no evidence", never a gate
  }
  const result = evaluateFairnessSelfCheck(entries, { now });
  for (const violation of result.violations) {
    // Observation, not refusal: `blocking: false` leaves the header blocking
    // token alone, and the identical-reason rate limit is disabled because
    // the cadence + window already bound the repeats (each breached
    // threshold must be visible, not collapsed into one row).
    await recordDecision(
      ctx,
      cfg.cwd,
      FAIRNESS_VIOLATION_REASON,
      {
        freeSlots: 0,
        totalSlots: 0,
        ownerPresent: false,
        runningPanes: null,
        contentionDepth: 0,
        fairnessThreshold: violation.threshold,
        fairnessRoots: violation.roots,
        fairnessDetail: violation.detail,
        fairnessDispatches: result.dispatches,
        fairnessWindowStart: new Date(result.windowStart).toISOString(),
      } as DecisionEntryFields,
      { blocking: false, rateLimit: false },
    );
  }
  return result;
}

/**
 * Cadence-gated, fire-and-forget self-check pass for the worker's
 * pane-maintenance phase (the leader-only periodic path).
 *
 * The caller must NOT await it: the single-flight dispatch guard relies on no
 * extra pre-dispatch await, exactly the
 * {@link import('./downtime-worker.budget-reconcile.js').maybeRunBudgetReconcilePass}
 * contract. The cadence (`ctx.lastFairnessSelfCheckAt`, default 30 min) is
 * the per-window rate limit.
 */
export function maybeRunFairnessSelfCheckPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  warn: (message: string) => void,
): void {
  const intervalMs =
    usablePositive(cfg.fairnessSelfCheckIntervalMs) ?? DEFAULT_FAIRNESS_SELFCHECK_INTERVAL_MS;
  if (tickNow - ctx.lastFairnessSelfCheckAt < intervalMs) return;
  ctx.lastFairnessSelfCheckAt = tickNow;
  void runFairnessSelfCheckPass(ctx, cfg, tickNow).catch((error: unknown) => {
    warn(
      `fairness self-check pass threw: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
}
