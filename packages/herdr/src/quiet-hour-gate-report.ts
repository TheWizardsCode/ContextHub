/**
 * packages/herdr/src/quiet-hour-gate-report.ts — off-log reduction of the
 * downtime coordination/decision logs into the R1 quiet-hour measurement
 * (WL-0MXP2AINO005N4UP, child of epic WL-0MXP29HVV009D883 AC1–AC3).
 *
 * The question the proxy team asked (R1): over a retained window, how much of
 * the time does the dispatcher hold a *continuously free* slot (the 60 s idle
 * gate open), and what actually stops it dispatching in the quiet hours
 * (00:00–07:00)? This module answers it from the two rolling logs the
 * downtime worker already writes — `downtime-coordination.log*` (`kind:
 * 'decision'` ticks plus `kind: 'coordination'` check-ins) and
 * `downtime-dispatches.log*` (one row per launched task).
 *
 * It is a **measurement leaf**: it never runs inside a dispatch tick, never
 * spawns `wl`, never touches the coordination dir, and holds no state beyond
 * the arrays handed to it (same convention as
 * `cross-host-slot-fairness.ts`).
 *
 * Honesty rules this module keeps (the decision log is evidence, not a
 * model):
 *   - a sample with NO gate evidence is counted and reported as
 *     `unknownEvidenceSamples`, never folded into "closed" and never silently
 *     dropped;
 *   - every share is taken over the samples that carry evidence, and is
 *     `null` (not 0) when there is no such sample;
 *   - an unmapped decision reason lands in `unclassified` rather than
 *     vanishing into a family;
 *   - the retention budget that bounds the window is reported beside the
 *     window, because rotation — not time — is what truncates the window.
 */

import {
  COORDINATION_LOG_MAX_ENTRIES,
  COORDINATION_LOG_MAX_ROTATED_FILES,
  DOWNTIME_LOG_MAX_ENTRIES,
} from './downtime-log-storage.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';

/** A coordination-log entry tagged with the worklog root that wrote it. */
export interface RootedCoordinationEntry {
  /** Worklog root label (the project directory name in the CLI). */
  root: string;
  entry: CoordinationLogEntry;
}

/**
 * One row of `downtime-dispatches.log` that records an actual launch. The
 * dispatch log also carries non-dispatch rows (reservation-probe failures and
 * similar, keyed by `at`/`message`); {@link parseDispatchLogText} keeps only
 * the rows with a task `kind` and a `dispatchedAt`.
 */
export interface QuietHourDispatchRecord {
  /** Worklog root label the dispatch belongs to. */
  root: string;
  /** Machine that dispatched (from the log row). */
  hostName?: string;
  /** Task kind launched: `implement` / `plan` / `audit` / `intake` / … */
  kind?: string;
  /** ISO launch instant. */
  dispatchedAt: string;
  itemId?: string;
}

/** Options for {@link reduceQuietHourGateReport}. */
export interface QuietHourGateOptions {
  /** Quiet band start hour, UTC, inclusive. Default 0. */
  quietStartHour?: number;
  /** Quiet band end hour, UTC, exclusive. Default 7. */
  quietEndHour?: number;
  /** Keep only entries/dispatches from this `hostName`. */
  hostName?: string;
  /** Inclusive lower bound on `at` / `dispatchedAt` (ISO). */
  from?: string;
  /** Exclusive upper bound on `at` / `dispatchedAt` (ISO). */
  to?: string;
  /** Idle-gate threshold in seconds the entries were judged against. Default 60. */
  thresholdSeconds?: number;
}

/** State of the 60 s idle gate at one decision sample. */
export type GateEvidenceState = 'open' | 'closed' | 'unknown';

/** Constraint family a no-dispatch reason belongs to (AC3). */
export type QuietHourConstraint =
  | 'supply'
  | 'idle-threshold'
  | 'cpu-gate'
  | 'audit-cap'
  | 'host-budget'
  | 'capacity'
  | 'tooling'
  | 'dispatched'
  | 'unclassified';

/** A `reason` (decision) or `gate` (check-in) with its count. */
export interface ReasonCount {
  reason: string;
  count: number;
}

/** One hour-of-day row of the gate-open versus dispatch table (AC2). */
export interface QuietHourBandRow {
  /** UTC hour, 0–23. */
  hour: number;
  /** Decision samples in this hour band across the window. */
  decisionSamples: number;
  /** Samples carrying gate evidence (the denominator of the shares). */
  gateEvidenceSamples: number;
  gateOpenSamples: number;
  gateClearedSamples: number;
  /** `gateOpenSamples / gateEvidenceSamples`, or null with no evidence. */
  gateOpenShare: number | null;
  /** Decision entries whose reason is `dispatched`. */
  dispatchedDecisions: number;
  /** Launches recorded in `downtime-dispatches.log` in this hour band. */
  dispatchEvents: number;
  /** Distinct `(root, day, hour)` slots sampled — the coverage denominator. */
  sampledHours: number;
}

/** Per-root coverage, so a truncated root is never read as a quiet host. */
export interface RootWindowCoverage {
  root: string;
  decisionSamples: number;
  dispatchEvents: number;
  firstAt: string | null;
  lastAt: string | null;
  /** Distinct UTC days with at least one decision sample. */
  daysCovered: number;
  /** Distinct hours with at least one gate-open sample. */
  gateOpenHours: number;
  dispatchEventsQuiet: number;
}

/** The measurement for one hour band (the quiet band and its complement). */
export interface QuietHourScopeSummary {
  startHour: number;
  endHour: number;
  decisionSamples: number;
  gateEvidenceSamples: number;
  unknownEvidenceSamples: number;
  gateOpenSamples: number;
  gateClearedSamples: number;
  /** `gateOpenSamples / gateEvidenceSamples`, or null with no evidence. */
  gateOpenShare: number | null;
  /** `gateClearedSamples / gateEvidenceSamples`, or null with no evidence. */
  gateClearedShare: number | null;
  dispatchedDecisions: number;
  dispatchEvents: number;
  /** Distinct hours with ≥1 gate-open sample (the free-capacity denominator). */
  gateOpenHours: number;
  /** `dispatchEvents / gateOpenHours`, or null when no gate-open hour. */
  dispatchesPerGateOpenHour: number | null;
  /** Distinct `(root, day, hour)` slots sampled in the band — its coverage. */
  sampledHours: number;
  reasons: ReasonCount[];
  constraints: Array<{ category: QuietHourConstraint; count: number; share: number }>;
  checkinGates: ReasonCount[];
  checkinDominantGates: ReasonCount[];
  checkinReasons: ReasonCount[];
}

/** The retention budget that bounds the analysed window. */
export interface RetentionBudget {
  maxEntries: number;
  maxRotatedFiles: number;
  /** `maxEntries × (1 + maxRotatedFiles)` — the documented upper bound. */
  retainedEntryBudget: number;
  /**
   * Entry cap of the DISPATCH log (`DOWNTIME_LOG_MAX_ENTRIES`, non-rotating):
   * a root whose dispatch log is full reports a count that is a FLOOR.
   */
  dispatchLogMaxEntries: number;
}

/** The whole R1 measurement for one input set. */
export interface QuietHourGateReport {
  window: {
    from: string | null;
    to: string | null;
    /** Wall-clock span of the union of the retained windows, in days. */
    spanDays: number | null;
    decisionSamples: number;
    dispatchEvents: number;
    /** Distinct UTC days with at least one decision sample. */
    daysCovered: number;
    /** Decision rows filtered out because they name another `hostName`. */
    excludedOtherHostSamples: number;
    roots: RootWindowCoverage[];
  };
  bands: QuietHourBandRow[];
  quiet: QuietHourScopeSummary;
  /** Every hour OUTSIDE the quiet band (the comparison scope). */
  otherHours: QuietHourScopeSummary;
  retention: RetentionBudget;
  caveats: string[];
}

/** UTC hour of an ISO timestamp, or null when unparseable. */
export function hourOfDay(at: string | undefined): number | null {
  if (typeof at !== 'string') return null;
  const hour = Number.parseInt(at.slice(11, 13), 10);
  return Number.isInteger(hour) && hour >= 0 && hour <= 23 ? hour : null;
}

/** True when the hour falls in the `[startHour, endHour)` band. */
export function inQuietBand(
  hour: number,
  band: { startHour: number; endHour: number },
): boolean {
  return hour >= band.startHour && hour < band.endHour;
}

/**
 * State of the idle gate at one decision sample.
 *
 * OPEN mirrors either arm of the real gate
 * (`downtime-worker.orchestrator-tick.ts`): the per-slot threshold tracker
 * counts a slot continuously free for the full threshold, or the
 * proxy-authoritative idle age clears the threshold while a slot is free.
 * CLOSED needs at least one piece of gate evidence to say so; with none
 * (older entry shapes, or an observation entry such as
 * `audit-budget-divergence`) the answer is UNKNOWN and is reported as such.
 */
export function classifyGateEvidence(
  entry: CoordinationLogEntry,
  thresholdSeconds = 60,
): GateEvidenceState {
  const thresholdMet = entry.thresholdMetCount;
  if (typeof thresholdMet === 'number' && thresholdMet >= 1) return 'open';
  const idle = entry.localIdleSeconds;
  const free = entry.freeSlots;
  if (typeof idle === 'number' && typeof free === 'number' && free >= 1) {
    return idle >= thresholdSeconds ? 'open' : 'closed';
  }
  if (typeof idle === 'number' || typeof free === 'number' || typeof thresholdMet === 'number') {
    return 'closed';
  }
  return 'unknown';
}

/**
 * The constraint family a no-dispatch reason belongs to (AC3). The map is the
 * decision log's own vocabulary — nothing here re-derives a refusal, it only
 * groups the reasons the worker already names.
 */
export function classifyQuietHourConstraint(reason: string): QuietHourConstraint {
  switch (reason) {
    case 'idle-age-qualified':
    case 'no-candidate':
    case 'dependency-blocked':
    case 'review-queue-hold':
    case 'fairness-violation':
    case 'fairness-run-exceeded':
    case 'idle-window-spent':
    case 'reservation-refused':
    case 'stalled-resume':
    case 'queued':
      // The gate is open and the tick is free to dispatch — what stopped it is
      // the CANDIDATE side (nothing dispatchable, held, or fenced).
      return 'supply';
    case 'idle-age-pending':
      return 'idle-threshold';
    case 'cpu-saturated':
      return 'cpu-gate';
    case 'audit-budget-saturated':
    case 'audit-tier-budget-skipped':
    case 'audit-budget-divergence':
    case 'audit-budget-unknown':
    case 'audit-lease-renewed':
      return 'audit-cap';
    case 'host-budget-implement':
    case 'host-budget-audit':
    case 'host-budget-plan':
    case 'host-budget-intake':
    case 'host-budget-risk-effort':
    case 'host-budget-unknown':
      return 'host-budget';
    case 'capacity-saturated':
    case 'prefill-eta':
    case 'prefill-cap':
    case 'prefill-gate':
    case 'queue-full':
    case 'slots-unavailable':
    // Unusable PRE-parse poll (WL-0MXVT6IVJ001J18E): the local capacity
    // signal itself could not be read, so it is a capacity-side stop, not
    // supply.
    case 'proxy-status-unusable':
    case 'slot-owned':
    case 'reserved-fallback':
    case 'capacity-starved':
      return 'capacity';
    case 'wl-error':
    case 'host-budget-reconcile-failed':
      // A tooling failure, not a capacity or supply decision: it names a
      // broken `wl` call, so it gets its own family instead of being read as
      // a scheduling refusal.
      return 'tooling';
    case 'dispatched':
      return 'dispatched';
    default:
      return 'unclassified';
  }
}

/** Parse coordination-log JSONL text; malformed and blank lines are skipped. */
export function parseCoordinationLogText(text: string): CoordinationLogEntry[] {
  const out: CoordinationLogEntry[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === 'object' && parsed !== null) out.push(parsed as CoordinationLogEntry);
    } catch {
      // malformed line → skip (fail-safe: a torn rotation line is not evidence)
    }
  }
  return out;
}

/** Parse dispatch-log JSONL text, keeping only real launch rows. */
export function parseDispatchLogText(text: string): QuietHourDispatchRecord[] {
  const out: QuietHourDispatchRecord[] = [];
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as Record<string, unknown>;
      if (typeof parsed !== 'object' || parsed === null) continue;
      const kind = parsed.kind;
      const dispatchedAt = parsed.dispatchedAt;
      if (typeof kind !== 'string' || typeof dispatchedAt !== 'string') continue;
      const hostName = parsed.hostName;
      const itemId = parsed.itemId;
      out.push({
        root: '',
        kind,
        dispatchedAt,
        ...(typeof hostName === 'string' ? { hostName } : {}),
        ...(typeof itemId === 'string' ? { itemId } : {}),
      });
    } catch {
      // malformed line → skip
    }
  }
  return out;
}

function share(numerator: number, denominator: number): number | null {
  return denominator > 0 ? numerator / denominator : null;
}

function round(value: number | null, places = 4): number | null {
  if (value === null) return null;
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function tally(map: Map<string, number>): ReasonCount[] {
  return [...map.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => (b.count === a.count ? a.reason.localeCompare(b.reason) : b.count - a.count));
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function resolveOptions(options: QuietHourGateOptions): {
  band: { startHour: number; endHour: number };
  fromT: number;
  toT: number;
  thresholdSeconds: number;
  hostName: string | undefined;
} {
  const quietStartHour = options.quietStartHour ?? 0;
  const quietEndHour = options.quietEndHour ?? 7;
  const fromT = options.from !== undefined ? Date.parse(options.from) : Number.NaN;
  const toT = options.to !== undefined ? Date.parse(options.to) : Number.NaN;
  return {
    band: { startHour: quietStartHour, endHour: quietEndHour },
    fromT,
    toT,
    thresholdSeconds: options.thresholdSeconds ?? 60,
    hostName: options.hostName,
  };
}

/**
 * Reduce coordination decisions + dispatch records into the R1 measurement.
 *
 * Pure and total: entries without a parseable `at` are ignored (they cannot be
 * placed on the time axis), dispatches are joined per root, and every count
 * below is derived from the input arrays alone.
 */
export function reduceQuietHourGateReport(input: {
  records: readonly RootedCoordinationEntry[];
  dispatches: readonly QuietHourDispatchRecord[];
} & QuietHourGateOptions): QuietHourGateReport {
  const { band, fromT, toT, thresholdSeconds, hostName } = resolveOptions(input);

  type Scope = {
    samples: number;
    evidence: number;
    unknown: number;
    open: number;
    cleared: number;
    dispatchedDecisions: number;
    openHours: Set<string>;
    reasons: Map<string, number>;
    checkinGates: Map<string, number>;
    checkinDominant: Map<string, number>;
    checkinReasons: Map<string, number>;
  };
  const newScope = (): Scope => ({
    samples: 0,
    evidence: 0,
    unknown: 0,
    open: 0,
    cleared: 0,
    dispatchedDecisions: 0,
    openHours: new Set<string>(),
    reasons: new Map<string, number>(),
    checkinGates: new Map<string, number>(),
    checkinDominant: new Map<string, number>(),
    checkinReasons: new Map<string, number>(),
  });

  const quiet = newScope();
  const other = newScope();
  const sampledHourKeys = { quiet: new Set<string>(), other: new Set<string>() };
  const bandRows: QuietHourBandRow[] = Array.from({ length: 24 }, (_, hour) => ({
    hour,
    decisionSamples: 0,
    gateEvidenceSamples: 0,
    gateOpenSamples: 0,
    gateClearedSamples: 0,
    gateOpenShare: null,
    dispatchedDecisions: 0,
    dispatchEvents: 0,
    sampledHours: 0,
  }));
  const sampledBandHours = new Map<number, Set<string>>();

  interface Coverage {
    decisionSamples: number;
    dispatchEvents: number;
    dispatchEventsQuiet: number;
    firstAt: string | null;
    lastAt: string | null;
    days: Set<string>;
    openHours: Set<string>;
  }
  const rootCoverage = new Map<string, Coverage>();
  const rootFor = (root: string): Coverage => {
    let row = rootCoverage.get(root);
    if (row === undefined) {
      row = {
        decisionSamples: 0,
        dispatchEvents: 0,
        dispatchEventsQuiet: 0,
        firstAt: null,
        lastAt: null,
        days: new Set<string>(),
        openHours: new Set<string>(),
      };
      rootCoverage.set(root, row);
    }
    return row;
  };

  const allDays = new Set<string>();
  let from: string | null = null;
  let to: string | null = null;
  let fromTSeen = Number.POSITIVE_INFINITY;
  let toTSeen = Number.NEGATIVE_INFINITY;
  let decisionSamples = 0;
  let excludedOtherHostSamples = 0;

  const inWindow = (at: string, t: number): boolean =>
    !Number.isNaN(fromT) && t < fromT ? false : !Number.isNaN(toT) && t >= toT ? false : true;

  for (const { root, entry } of input.records) {
    const at = entry.at;
    if (typeof at !== 'string') continue;
    const t = Date.parse(at);
    if (Number.isNaN(t)) continue;
    if (hostName !== undefined && entry.hostName !== undefined && entry.hostName !== hostName) {
      excludedOtherHostSamples += 1;
      continue;
    }
    if (!inWindow(at, t)) continue;
    fromTSeen = Math.min(fromTSeen, t);
    toTSeen = Math.max(toTSeen, t);

    const hour = hourOfDay(at);
    if (hour === null) continue;
    const scope = inQuietBand(hour, band) ? quiet : other;
    const row = bandRows[hour]!;

    if (entry.kind === 'decision') {
      decisionSamples += 1;
      scope.samples += 1;
      row.decisionSamples += 1;
      const coverage = rootFor(root);
      coverage.decisionSamples += 1;
      coverage.firstAt = coverage.firstAt === null || at < coverage.firstAt ? at : coverage.firstAt;
      coverage.lastAt = coverage.lastAt === null || at > coverage.lastAt ? at : coverage.lastAt;
      const day = at.slice(0, 10);
      coverage.days.add(day);
      allDays.add(day);

      const hourKey = `${root}\u0000${at.slice(0, 13)}`;
      let bandHours = sampledBandHours.get(hour);
      if (bandHours === undefined) {
        bandHours = new Set<string>();
        sampledBandHours.set(hour, bandHours);
      }
      bandHours.add(hourKey);
      sampledHourKeys[inQuietBand(hour, band) ? 'quiet' : 'other'].add(hourKey);

      const state = classifyGateEvidence(entry, thresholdSeconds);
      if (state === 'unknown') {
        scope.unknown += 1;
      } else {
        scope.evidence += 1;
        row.gateEvidenceSamples += 1;
        if (state === 'open') {
          scope.open += 1;
          scope.openHours.add(at.slice(0, 13));
          coverage.openHours.add(at.slice(0, 13));
          row.gateOpenSamples += 1;
          // The capacity arm of the real gate: the threshold count must cover
          // the tier's `requiredFreeSlots` (or the proxy idle age does).
          const required = typeof entry.requiredFreeSlots === 'number' ? entry.requiredFreeSlots : 0;
          const idleCleared =
            typeof entry.localIdleSeconds === 'number' &&
            entry.localIdleSeconds >= thresholdSeconds &&
            (entry.freeSlots ?? 0) >= Math.max(required, 1);
          if ((entry.thresholdMetCount ?? 0) >= required || idleCleared) {
            scope.cleared += 1;
            row.gateClearedSamples += 1;
          }
        }
      }

      const reason = typeof entry.reason === 'string' ? entry.reason : '(none)';
      bump(scope.reasons, reason);
      if (reason === 'dispatched') {
        scope.dispatchedDecisions += 1;
        row.dispatchedDecisions += 1;
      }
    } else if (entry.kind === 'coordination' && entry.operation === 'checkin') {
      for (const [gate, count] of Object.entries(entry.gateCounts ?? {})) {
        if (typeof count !== 'number') continue;
        bump(scope.checkinGates, gate, count);
      }
      if (typeof entry.dominantGate === 'string') bump(scope.checkinDominant, entry.dominantGate);
      if (typeof entry.reason === 'string') bump(scope.checkinReasons, entry.reason);
    }
  }

  // ── dispatch join (per root, same window/host filters) ──────────────
  let dispatchEvents = 0;
  for (const record of input.dispatches) {
    const at = record.dispatchedAt;
    if (typeof at !== 'string') continue;
    const t = Date.parse(at);
    if (Number.isNaN(t)) continue;
    if (hostName !== undefined && record.hostName !== undefined && record.hostName !== hostName) continue;
    if (!inWindow(at, t)) continue;
    const hour = hourOfDay(at);
    if (hour === null) continue;
    const scope = inQuietBand(hour, band) ? quiet : other;
    bandRows[hour]!.dispatchEvents += 1;
    dispatchEvents += 1;
    const coverage = rootFor(record.root);
    coverage.dispatchEvents += 1;
    if (inQuietBand(hour, band)) coverage.dispatchEventsQuiet += 1;
  }
  // Scope-level dispatch totals are counted here (they are not decision samples).
  const quietDispatches = bandRows
    .filter((row) => inQuietBand(row.hour, band))
    .reduce((sum, row) => sum + row.dispatchEvents, 0);
  const otherDispatches = dispatchEvents - quietDispatches;

  for (const row of bandRows) {
    row.gateOpenShare = round(share(row.gateOpenSamples, row.gateEvidenceSamples));
    row.sampledHours = sampledBandHours.get(row.hour)?.size ?? 0;
  }

  const summarise = (
    scope: Scope,
    startHour: number,
    endHour: number,
    dispatchEvents: number,
  ): QuietHourScopeSummary => {
    const constraints = new Map<string, number>();
    for (const [reason, count] of scope.reasons) {
      bump(constraints, classifyQuietHourConstraint(reason), count);
    }
    const total = [...constraints.values()].reduce((sum, n) => sum + n, 0);
    return {
      startHour,
      endHour,
      decisionSamples: scope.samples,
      gateEvidenceSamples: scope.evidence,
      unknownEvidenceSamples: scope.unknown,
      gateOpenSamples: scope.open,
      gateClearedSamples: scope.cleared,
      gateOpenShare: round(share(scope.open, scope.evidence)),
      gateClearedShare: round(share(scope.cleared, scope.evidence)),
      dispatchedDecisions: scope.dispatchedDecisions,
      dispatchEvents,
      gateOpenHours: scope.openHours.size,
      dispatchesPerGateOpenHour: round(share(dispatchEvents, scope.openHours.size), 3),
      sampledHours: inQuietBand(startHour, band) ? sampledHourKeys.quiet.size : sampledHourKeys.other.size,
      reasons: tally(scope.reasons),
      constraints: [...constraints.entries()]
        .map(([category, count]) => ({
          category: category as QuietHourConstraint,
          count,
          share: round(share(count, total)) ?? 0,
        }))
        .sort((a, b) => (b.count === a.count ? a.category.localeCompare(b.category) : b.count - a.count)),
      checkinGates: tally(scope.checkinGates),
      checkinDominantGates: tally(scope.checkinDominant),
      checkinReasons: tally(scope.checkinReasons),
    };
  };

  const spanDays =
    Number.isFinite(fromTSeen) && Number.isFinite(toTSeen) && toTSeen >= fromTSeen
      ? round((toTSeen - fromTSeen) / 86_400_000, 3)
      : null;

  return {
    window: {
      from: Number.isFinite(fromTSeen) ? new Date(fromTSeen).toISOString() : null,
      to: Number.isFinite(toTSeen) ? new Date(toTSeen).toISOString() : null,
      spanDays,
      decisionSamples,
      dispatchEvents,
      daysCovered: allDays.size,
      excludedOtherHostSamples,
      roots: [...rootCoverage.entries()]
        .map(([root, row]) => ({
          root,
          decisionSamples: row.decisionSamples,
          dispatchEvents: row.dispatchEvents,
          firstAt: row.firstAt,
          lastAt: row.lastAt,
          daysCovered: row.days.size,
          gateOpenHours: row.openHours.size,
          dispatchEventsQuiet: row.dispatchEventsQuiet,
        }))
        .sort((a, b) => b.decisionSamples - a.decisionSamples || a.root.localeCompare(b.root)),
    },
    bands: bandRows,
    quiet: summarise(quiet, band.startHour, band.endHour, quietDispatches),
    otherHours: summarise(other, band.endHour, band.startHour, otherDispatches),
    retention: {
      maxEntries: COORDINATION_LOG_MAX_ENTRIES,
      maxRotatedFiles: COORDINATION_LOG_MAX_ROTATED_FILES,
      retainedEntryBudget:
        COORDINATION_LOG_MAX_ENTRIES * (1 + COORDINATION_LOG_MAX_ROTATED_FILES),
      dispatchLogMaxEntries: DOWNTIME_LOG_MAX_ENTRIES,
    },
    caveats: [
      'Decision ticks are sampled per poll, so a share is a share of SAMPLES with gate evidence, not of wall-clock seconds; read `sampledHours` beside it as the coverage denominator.',
      'Each worklog root polls the same proxy pool, so gate-open samples from different roots are NOT additive host capacity.',
      `Rotation bounds the window at \`maxEntries × (1 + maxRotatedFiles)\` = ${COORDINATION_LOG_MAX_ENTRIES * (1 + COORDINATION_LOG_MAX_ROTATED_FILES)} entries per root; on a busy root that is hours, not days.`,
      `The dispatch log does not rotate and holds at most ${DOWNTIME_LOG_MAX_ENTRIES} entries, so a root with a full dispatch log reports a dispatch count that is a FLOOR; compare it with the \`dispatched\` decision reasons.`,
      'Hours are UTC; the analysis bands follow the configured quiet band, not a local-time profile.',
    ],
  };
}

function pct(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function bandLabel(startHour: number, endHour: number): string {
  const pad = (n: number): string => `${n}`.padStart(2, '0');
  return `${pad(startHour)}:00–${pad(endHour === 0 ? 24 : endHour)}:00`;
}

/** Render the measurement as the Markdown body of the R1 report. */
export function formatQuietHourGateReport(report: QuietHourGateReport): string {
  const lines: string[] = [];
  const { quiet, otherHours, window, bands } = report;

  lines.push('## Window and retention');
  lines.push('');
  lines.push(`- Decision samples: **${window.decisionSamples}** across ${window.roots.length} worklog root(s), ${window.daysCovered} distinct UTC day(s).`);
  lines.push(`- Window: **${window.from ?? '—'}** → **${window.to ?? '—'}**${window.spanDays === null ? '' : ` (${window.spanDays} days of wall clock, not contiguous — see the per-root rows)`}.`);
  lines.push(`- Dispatch events (joined per root): **${window.dispatchEvents}**.`);
  lines.push(
    `- Retention budget per root: \`${report.retention.maxEntries}\` entries × (1 + ${report.retention.maxRotatedFiles} rotated) = **${report.retention.retainedEntryBudget}** entries — rotation, not time, truncates the window. The dispatch log holds at most **${report.retention.dispatchLogMaxEntries}** entries and does not rotate, so a full dispatch log makes that root's dispatch count a floor.`,
  );
  if (window.excludedOtherHostSamples > 0) {
    lines.push(`- Excluded (other \`hostName\`): ${window.excludedOtherHostSamples} decision rows.`);
  }
  lines.push('');
  lines.push('| Worklog root | Decision samples | Days covered | Gate-open hours | Dispatches | Quiet-hour dispatches | First sample | Last sample |');
  lines.push('|---|---:|---:|---:|---:|---:|---|---|');
  for (const row of window.roots) {
    lines.push(
      `| \`${row.root}\` | ${row.decisionSamples} | ${row.daysCovered} | ${row.gateOpenHours} | ${row.dispatchEvents} | ${row.dispatchEventsQuiet} | ${row.firstAt ?? '—'} | ${row.lastAt ?? '—'} |`,
    );
  }
  lines.push('');

  lines.push(`## Gate-open versus dispatch by hour of day (UTC)`);
  lines.push('');
  lines.push('| Hour | Decision samples | Sampled root-hours | Gate evidence | Gate-open share | Gate-cleared share | Dispatch events | Dispatched decisions |');
  lines.push('|---:|---:|---:|---:|---:|---:|---:|---:|');
  for (const row of bands) {
    const clearedShare = share(row.gateClearedSamples, row.gateEvidenceSamples);
    const mark = inQuietBand(row.hour, { startHour: quiet.startHour, endHour: quiet.endHour }) ? '**' : '';
    lines.push(
      `| ${mark}${`${row.hour}`.padStart(2, '0')}${mark} | ${row.decisionSamples} | ${row.sampledHours} | ${row.gateEvidenceSamples} | ${pct(row.gateOpenShare)} | ${pct(clearedShare)} | ${row.dispatchEvents} | ${row.dispatchedDecisions} |`,
    );
  }
  lines.push('');

  for (const [label, scope] of [
    [`Quiet hour (${bandLabel(quiet.startHour, quiet.endHour)})`, quiet],
    [`Other hours (${bandLabel(otherHours.startHour, otherHours.endHour)})`, otherHours],
  ] as const) {
    lines.push(`## ${label} no-dispatch mix`);
    lines.push('');
    lines.push(
      `- Decision samples **${scope.decisionSamples}**; with gate evidence **${scope.gateEvidenceSamples}** (unknown evidence ${scope.unknownEvidenceSamples}); gate-open share **${pct(scope.gateOpenShare)}**, gate-cleared share **${pct(scope.gateClearedShare)}**.`,
    );
    lines.push(
      `- Dispatch events **${scope.dispatchEvents}** over **${scope.gateOpenHours}** gate-open hour(s) (of ${scope.sampledHours} sampled root-hour(s)) → **${scope.dispatchesPerGateOpenHour ?? '—'}** dispatches per gate-open hour.`,
    );
    lines.push('');
    lines.push('| Constraint family | Count | Share |');
    lines.push('|---|---:|---:|');
    for (const row of scope.constraints) {
      lines.push(`| \`${row.category}\` | ${row.count} | ${pct(row.share)} |`);
    }
    lines.push('');
    lines.push('| Decision reason | Count |');
    lines.push('|---|---:|');
    for (const row of scope.reasons) {
      lines.push(`| \`${row.reason}\` | ${row.count} |`);
    }
    lines.push('');
    lines.push('| Check-in gate | Rejected candidates |');
    lines.push('|---|---:|');
    for (const row of scope.checkinGates) {
      lines.push(`| \`${row.reason}\` | ${row.count} |`);
    }
    lines.push('');
    if (scope.checkinReasons.length > 0) {
      lines.push(
        `Check-in outcomes: ${scope.checkinReasons.map((r) => `\`${r.reason}\` ${r.count}`).join(', ')}. Dominant gate: ${scope.checkinDominantGates.map((r) => `\`${r.reason}\` ${r.count}`).join(', ') || '—'}.`,
      );
      lines.push('');
    }
  }

  lines.push('## Caveats');
  lines.push('');
  for (const caveat of report.caveats) lines.push(`- ${caveat}`);
  lines.push('');
  return lines.join('\n');
}