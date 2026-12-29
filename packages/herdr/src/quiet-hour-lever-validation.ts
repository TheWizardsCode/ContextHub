/**
 * packages/herdr/src/quiet-hour-lever-validation.ts — R5 before/after
 * validation reduction (WL-0MXP2ANE4009UY08, child of epic
 * WL-0MXP29HVV009D883 AC1–AC3).
 *
 * R1 (`quiet-hour-gate-report.ts`) measured WHEN the idle gate is open and R4
 * (`quiet-hour-supply-report.ts`) measured WHAT stopped gate-open ticks. R5
 * instruments the before/after validation of each applied idle-capacity lever
 * from the EXISTING decision/dispatch-log fields only:
 *
 *   `reason`, `freeSlots`, `totalSlots`, `thresholdMetCount`,
 *   `requiredFreeSlots`, `skippedTier`, `budget`, `hostCpuPercent`,
 *   `localIdleSeconds`
 *
 * No new runtime metric, no dispatch-tick change: the reducer is a pure,
 * offline leaf over the rolling logs:
 *   AC1 — baseline hourly slot occupancy (idle / one-slot / two-slot) plus
 *         quiet-hour dispatch counts, no-dispatch reason mix and named hosts
 *         over a dated window.
 *   AC2 — a pre-declared success threshold and rollback trigger per candidate
 *         lever (LEVER_CATALOGUE), and a keep/rollback verdict for each
 *         applied lever over a comparable after window.
 *   AC3 — the rollback action (documented default restore) per lever so a
 *         failed lever can be reverted and recorded.
 *
 * Pure and total: entries without a parseable `at` are ignored, malformed
 * dispatch rows are skipped by `parseDispatchLogText`, and every count is
 * derived from the input arrays alone. Off-log: never runs in a dispatch tick,
 * never spawns `wl`, never writes to the coordination dir.
 */

import {
  classifyGateEvidence,
  classifyQuietHourConstraint,
  hourOfDay,
  inQuietBand,
  parseCoordinationLogText,
  parseDispatchLogText,
  type QuietHourConstraint,
  type QuietHourDispatchRecord,
  type ReasonCount,
  type RootedCoordinationEntry,
} from './quiet-hour-gate-report.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';

export { parseCoordinationLogText, parseDispatchLogText };
export type { RootedCoordinationEntry, QuietHourDispatchRecord };

/**
 * Decision-log fields written by the dispatcher after the original
 * CoordinationLogEntry shape was declared (typed here only for the fields R5
 * reads).
 */
export interface LeverLogEntry extends CoordinationLogEntry {
  skippedTier?: string;
  hostCpuPercent?: number;
  hostCpuSource?: string;
  cpuGatePercent?: number;
  effectiveFreeSlots?: number;
  capacityBudget?: number;
}

/** Slot-occupancy class from `freeSlots`/`totalSlots`: occupied = total − free. */
export type OccupancyClass = 'idle' | 'one-slot' | 'two-slot' | 'multi-slot' | 'unknown';

export interface OccupancyCounts {
  idle: number;
  oneSlot: number;
  twoSlot: number;
  multiSlot: number;
  unknown: number;
}

export interface HourlyOccupancyRow extends OccupancyCounts {
  /** UTC hour, 0–23. */
  hour: number;
  samples: number;
}

export interface NumericStats {
  samples: number;
  median: number | null;
  p95: number | null;
  max: number | null;
}

export interface QuietLeverMetrics {
  decisionSamples: number;
  noDispatchSamples: number;
  gateEvidenceSamples: number;
  gateOpenSamples: number;
  gateOpenShare: number | null;
  dispatchedDecisions: number;
  dispatchEvents: number;
  scheduledDispatches: number;
  /** Quiet-band dispatch-log events per quiet decision sample. */
  dispatchRatePerSample: number | null;
  reasons: ReasonCount[];
  constraints: Array<{ category: QuietHourConstraint; count: number; share: number }>;
  occupancy: OccupancyCounts;
  idleAgePending: number;
  idleAgeQualified: number;
  cpuSaturated: number;
  auditCapRefusals: number;
  noCandidate: number;
  wlError: number;
  skippedTiers: ReasonCount[];
  budgetSamples: number;
  budgetSaturatedSamples: number;
  hostCpuPercent: NumericStats;
  localIdleSeconds: NumericStats;
}

export interface LeverWindowSummary {
  window: { from: string | null; to: string | null; spanDays: number | null };
  decisionSamples: number;
  noDispatchSamples: number;
  dispatchEvents: number;
  hosts: string[];
  hourlyOccupancy: HourlyOccupancyRow[];
  quiet: QuietLeverMetrics;
  totalOccupancy: OccupancyCounts;
}

export type LeverPrimarySignal =
  | 'dispatch-rate'
  | 'idle-age-pending-share'
  | 'audit-cap-share'
  | 'cpu-saturated-share'
  | 'no-candidate-share'
  | 'scheduled-share';

/** A candidate lever with its pre-declared validation contract. */
export interface LeverDefinition {
  id: string;
  workItem: 'R2' | 'R4' | 'R4/R2';
  configKey: string;
  documentedDefault: string;
  expectedEffect: string;
  successThreshold: string;
  rollbackTrigger: string;
  rollbackAction: string;
  primarySignal: LeverPrimarySignal;
}

/**
 * Pre-declared validation contract for every candidate lever. The uniform
 * threshold is a ≥10 % rise in the quiet-band dispatch rate (dispatch-log
 * events per quiet decision sample) over a comparable window, plus the lever's
 * primary signal moving in the expected direction (or not regressing, for a
 * guardrail such as the CPU gate). The rollback trigger is failing either.
 */
export const LEVER_CATALOGUE: readonly LeverDefinition[] = [
  {
    id: 'offer-only',
    workItem: 'R4',
    configKey: 'downtimeOfferOnly',
    documentedDefault: 'false',
    expectedEffect:
      'Dispatch-disabled roots with wanted supply become offerable to the enabled leader, raising quiet-hour dispatches',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline over a comparable window (≥30 quiet decision samples per window)',
    rollbackTrigger: 'Quiet-band dispatch rate rises <10%',
    rollbackAction:
      'Remove "downtimeOfferOnly" from ~/.config/herdr/worklog-plugin.json (documented default: false)',
    primarySignal: 'dispatch-rate',
  },
  {
    id: 'worklog-roots',
    workItem: 'R4',
    configKey: 'downtimeWorklogRoots',
    documentedDefault: '[]',
    expectedEffect:
      'Roots registered in the downtimeWorklogRoots registry become offerable to the enabled leader, raising quiet-hour dispatches',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline over a comparable window (≥30 quiet decision samples per window)',
    rollbackTrigger: 'Quiet-band dispatch rate rises <10%',
    rollbackAction:
      'Remove "downtimeWorklogRoots" from ~/.config/herdr/worklog-plugin.json (documented default: [])',
    primarySignal: 'dispatch-rate',
  },
  {
    id: 'no-candidate-cooldown',
    workItem: 'R4/R2',
    configKey: 'downtimeNoCandidateCooldownMs',
    documentedDefault: '3600000 (1 h)',
    expectedEffect:
      'A shorter no-candidate cooldown recovers quiet windows lost after a momentarily empty offer',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet no-candidate refusal share does not increase',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the quiet no-candidate refusal share increases',
    rollbackAction:
      'Remove "downtimeNoCandidateCooldownMs" from ~/.config/herdr/worklog-plugin.json (documented default: 3600000 ms / 1 h)',
    primarySignal: 'no-candidate-share',
  },
  {
    id: 'scheduled-prompts',
    workItem: 'R4',
    configKey: '<cwd>/.worklog/scheduled-prompts.json',
    documentedDefault: 'no added nightly tier (existing defaults)',
    expectedEffect:
      'Scheduled prompts drawn in the quiet band raise quiet-band scheduled dispatches',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet scheduled-dispatch rate per quiet decision sample increases',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the scheduled-dispatch rate does not increase',
    rollbackAction:
      'Restore <cwd>/.worklog/scheduled-prompts.json to the pre-change entries (no added nightly tier)',
    primarySignal: 'scheduled-share',
  },
  {
    id: 'idle-threshold',
    workItem: 'R2',
    configKey: 'downtimeIdleThresholdMs',
    documentedDefault: '60000 (60 s)',
    expectedEffect:
      'A shorter idle threshold admits quiet-band ticks sooner, so idle-age-pending refusals fall',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the idle-age-pending share of quiet no-dispatch refusals falls',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the idle-age-pending share does not fall',
    rollbackAction:
      'Remove "downtimeIdleThresholdMs" from ~/.config/herdr/worklog-plugin.json (documented default: 60000 ms / 60 s)',
    primarySignal: 'idle-age-pending-share',
  },
  {
    id: 'leaf-audit-immediate',
    workItem: 'R2',
    configKey: 'downtimeLeafAuditImmediate',
    documentedDefault: 'false',
    expectedEffect:
      'Leaf-audit work admitted immediately without the idle-threshold wait; audit-cap refusals fall',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall',
    rollbackAction:
      'Remove "downtimeLeafAuditImmediate" from ~/.config/herdr/worklog-plugin.json (documented default: false)',
    primarySignal: 'audit-cap-share',
  },
  {
    id: 'audit-batch-max',
    workItem: 'R2',
    configKey: 'downtimeAuditBatchMax',
    documentedDefault: '2',
    expectedEffect:
      'A higher audit batch cap admits more audit work per idle window, so audit-cap refusals fall',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall',
    rollbackAction:
      'Remove "downtimeAuditBatchMax" from ~/.config/herdr/worklog-plugin.json (documented default: 2)',
    primarySignal: 'audit-cap-share',
  },
  {
    id: 'night-audit-cap',
    workItem: 'R2',
    configKey: '~/.herdr/downtime/budget.json maxAudit',
    documentedDefault: '1',
    expectedEffect: 'More than one audit per overnight window; audit-cap refusals fall',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the audit-cap refusal share (audit-tier-budget-skipped + audit-budget-saturated) falls',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the audit-cap refusal share does not fall',
    rollbackAction: 'Restore "maxAudit": 1 in ~/.herdr/downtime/budget.json (documented default: 1)',
    primarySignal: 'audit-cap-share',
  },
  {
    id: 'cpu-gate-percent',
    workItem: 'R2',
    configKey: 'downtimeCpuGatePercent',
    documentedDefault: '75',
    expectedEffect:
      'A relaxed CPU gate admits more quiet-band ticks without regressing CPU saturation',
    successThreshold:
      'Quiet-band dispatch rate rises ≥10% vs the baseline AND the quiet cpu-saturated refusal share does not increase',
    rollbackTrigger:
      'Quiet-band dispatch rate rises <10% OR the quiet cpu-saturated refusal share increases',
    rollbackAction:
      'Remove "downtimeCpuGatePercent" from ~/.config/herdr/worklog-plugin.json (documented default: 75)',
    primarySignal: 'cpu-saturated-share',
  },
];

/** Look up a pre-declared lever definition by id. */
export function leverById(id: string): LeverDefinition | undefined {
  return LEVER_CATALOGUE.find((lever) => lever.id === id);
}

export interface ValidationWindowBounds {
  from?: string;
  to?: string;
}

export interface QuietHourLeverValidationOptions {
  /** Keep only entries/dispatches whose `hostName` matches (unlabelled rows kept). */
  hostName?: string;
  quietStartHour?: number;
  quietEndHour?: number;
  baseline?: ValidationWindowBounds;
  after?: ValidationWindowBounds;
  /** Applied lever ids to judge against their pre-declared contract. */
  levers?: readonly string[];
  /** Timestamp of the report run (optional, echoed into JSON/Markdown). */
  generatedAt?: string;
}

export interface LeverCheck {
  name: string;
  passed: boolean;
  detail: string;
}

export type LeverVerdictKind = 'keep' | 'rollback' | 'pending' | 'insufficient-evidence';

export interface LeverVerdict {
  lever: LeverDefinition;
  verdict: LeverVerdictKind;
  reason: string;
  checks: LeverCheck[];
}

export interface QuietHourLeverValidationReport {
  generatedAt?: string;
  quietStartHour: number;
  quietEndHour: number;
  hostName?: string;
  hosts: string[];
  baseline: LeverWindowSummary;
  after: LeverWindowSummary | null;
  definitions: readonly LeverDefinition[];
  comparison: {
    implementedLevers: string[];
    verdicts: LeverVerdict[];
    overall: LeverVerdictKind;
    summary: string;
  };
}

const MIN_QUIET_SAMPLES = 30;
const RATE_INCREASE_THRESHOLD = 0.1;
const MIN_SPAN_RATIO = 0.5;
const MAX_SPAN_RATIO = 2;
const HOURS_PER_DAY = 24;

/** Classify a sample's slot occupancy from `freeSlots`/`totalSlots`. */
export function classifySlotOccupancy(entry: {
  freeSlots?: unknown;
  totalSlots?: unknown;
}): OccupancyClass {
  const free = entry.freeSlots;
  const total = entry.totalSlots;
  if (
    typeof free !== 'number' ||
    typeof total !== 'number' ||
    !Number.isFinite(free) ||
    !Number.isFinite(total) ||
    total <= 0 ||
    free < 0 ||
    free > total
  ) {
    return 'unknown';
  }
  const occupied = total - free;
  if (occupied === 0) return 'idle';
  if (occupied === 1) return 'one-slot';
  if (occupied === 2) return 'two-slot';
  return 'multi-slot';
}

function emptyOccupancy(): OccupancyCounts {
  return { idle: 0, oneSlot: 0, twoSlot: 0, multiSlot: 0, unknown: 0 };
}

function bumpOccupancy(counts: OccupancyCounts, cls: OccupancyClass): void {
  switch (cls) {
    case 'idle':
      counts.idle += 1;
      break;
    case 'one-slot':
      counts.oneSlot += 1;
      break;
    case 'two-slot':
      counts.twoSlot += 1;
      break;
    case 'multi-slot':
      counts.multiSlot += 1;
      break;
    default:
      counts.unknown += 1;
  }
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function tally(map: Map<string, number>): ReasonCount[] {
  return [...map.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

function round(value: number, places = 2): number {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function numericStats(values: readonly number[]): NumericStats {
  if (values.length === 0) return { samples: 0, median: null, p95: null, max: null };
  const sorted = [...values].sort((a, b) => a - b);
  const n = sorted.length;
  const median =
    n % 2 === 1 ? sorted[(n - 1) / 2]! : (sorted[n / 2 - 1]! + sorted[n / 2]!) / 2;
  const p95 = sorted[Math.max(0, Math.ceil(0.95 * n) - 1)]!;
  return {
    samples: n,
    median: round(median),
    p95: round(p95),
    max: round(sorted[n - 1]!),
  };
}

function isDecision(entry: LeverLogEntry): boolean {
  return entry.kind === 'decision';
}

/** A no-dispatch decision row (observations and successful dispatches excluded). */
function isNoDispatchDecision(entry: LeverLogEntry): boolean {
  if (!isDecision(entry)) return false;
  if (entry.operation === 'dispatch') return false;
  if (entry.operation === 'audit-budget-divergence') return false;
  return true;
}

function parseBound(value: string | undefined, label: string): number {
  if (value === undefined) return Number.NaN;
  const t = Date.parse(value);
  if (Number.isNaN(t)) {
    throw new Error(`${label} is not a valid ISO timestamp: ${value}`);
  }
  return t;
}

function resolveBounds(
  bounds: ValidationWindowBounds | undefined,
  label: string,
): { fromT: number; toT: number } {
  if (bounds === undefined) return { fromT: Number.NaN, toT: Number.NaN };
  const fromT = parseBound(bounds.from, `${label}.from`);
  const toT = parseBound(bounds.to, `${label}.to`);
  if (!Number.isNaN(fromT) && !Number.isNaN(toT) && toT <= fromT) {
    throw new Error(`${label} window is empty or inverted: from=${bounds.from} to=${bounds.to}`);
  }
  return { fromT, toT };
}

function resolveQuietBand(options: QuietHourLeverValidationOptions): {
  startHour: number;
  endHour: number;
} {
  const startHour = options.quietStartHour ?? 0;
  const endHour = options.quietEndHour ?? 7;
  if (!Number.isInteger(startHour) || startHour < 0 || startHour > 24) {
    throw new Error('quietStartHour must be an integer hour in 0..24');
  }
  if (!Number.isInteger(endHour) || endHour < 0 || endHour > 24) {
    throw new Error('quietEndHour must be an integer hour in 0..24');
  }
  if (startHour === endHour) {
    throw new Error('quiet-hour band is empty (quietStartHour === quietEndHour)');
  }
  return { startHour, endHour };
}

function resolveLevers(ids: readonly string[] | undefined): LeverDefinition[] {
  if (ids === undefined) return [];
  const seen = new Set<string>();
  const out: LeverDefinition[] = [];
  for (const id of ids) {
    const definition = leverById(id);
    if (definition === undefined) {
      throw new Error(
        `unknown lever "${id}" (known: ${LEVER_CATALOGUE.map((lever) => lever.id).join(', ')})`,
      );
    }
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(definition);
  }
  return out;
}

interface PlacedDecision {
  entry: LeverLogEntry;
  at: string;
  t: number;
  hour: number;
}

interface PlacedDispatch {
  record: QuietHourDispatchRecord;
  t: number;
  hour: number;
}

function captureWindow(args: {
  records: readonly RootedCoordinationEntry[];
  dispatches: readonly QuietHourDispatchRecord[];
  fromT: number;
  toT: number;
  hostName: string | undefined;
  band: { startHour: number; endHour: number };
}): LeverWindowSummary {
  const { records, dispatches, fromT, toT, hostName, band } = args;
  const decisions: PlacedDecision[] = [];
  const placedDispatches: PlacedDispatch[] = [];
  const hosts = new Set<string>();

  for (const { entry } of records) {
    if (!isDecision(entry)) continue;
    if (hostName !== undefined && entry.hostName !== undefined && entry.hostName !== hostName) {
      continue;
    }
    if (typeof entry.at !== 'string') continue;
    const t = Date.parse(entry.at);
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(fromT) && t < fromT) continue;
    if (!Number.isNaN(toT) && t >= toT) continue;
    const hour = hourOfDay(entry.at);
    if (hour === null) continue;
    decisions.push({ entry, at: entry.at, t, hour });
    if (typeof entry.hostName === 'string' && entry.hostName !== '') hosts.add(entry.hostName);
  }

  for (const record of dispatches) {
    if (hostName !== undefined && record.hostName !== undefined && record.hostName !== hostName) {
      continue;
    }
    const t = Date.parse(record.dispatchedAt);
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(fromT) && t < fromT) continue;
    if (!Number.isNaN(toT) && t >= toT) continue;
    const hour = hourOfDay(record.dispatchedAt);
    if (hour === null) continue;
    placedDispatches.push({ record, t, hour });
    if (typeof record.hostName === 'string' && record.hostName !== '') hosts.add(record.hostName);
  }

  decisions.sort((a, b) => a.t - b.t);
  const first = decisions[0];
  const last = decisions[decisions.length - 1];
  const spanDays =
    first !== undefined && last !== undefined
      ? round((last.t - first.t) / 86_400_000, 4)
      : null;

  const hourlyOccupancy: HourlyOccupancyRow[] = Array.from(
    { length: HOURS_PER_DAY },
    (_, hour) => ({ hour, samples: 0, ...emptyOccupancy() }),
  );
  const totalOccupancy = emptyOccupancy();
  const quietOccupancy = emptyOccupancy();
  const reasonsMap = new Map<string, number>();
  const skippedTierMap = new Map<string, number>();
  const hostCpuValues: number[] = [];
  const localIdleValues: number[] = [];

  let noDispatchSamples = 0;
  let quietDecisionSamples = 0;
  let quietNoDispatchSamples = 0;
  let gateEvidenceSamples = 0;
  let gateOpenSamples = 0;
  let dispatchedDecisions = 0;
  let idleAgePending = 0;
  let idleAgeQualified = 0;
  let cpuSaturated = 0;
  let auditCapRefusals = 0;
  let noCandidate = 0;
  let wlError = 0;
  let budgetSamples = 0;
  let budgetSaturatedSamples = 0;

  for (const placed of decisions) {
    const { entry, hour } = placed;
    const cls = classifySlotOccupancy(entry);
    const row = hourlyOccupancy[hour]!;
    row.samples += 1;
    bumpOccupancy(row, cls);
    bumpOccupancy(totalOccupancy, cls);

    if (isNoDispatchDecision(entry)) noDispatchSamples += 1;

    if (!inQuietBand(hour, band)) continue;
    quietDecisionSamples += 1;
    bumpOccupancy(quietOccupancy, cls);

    if (typeof entry.reason === 'string' && entry.reason === 'dispatched') {
      dispatchedDecisions += 1;
    }
    const gateState = classifyGateEvidence(entry);
    if (gateState !== 'unknown') gateEvidenceSamples += 1;
    if (gateState === 'open') gateOpenSamples += 1;

    if (isNoDispatchDecision(entry)) {
      quietNoDispatchSamples += 1;
      const reason = typeof entry.reason === 'string' ? entry.reason : 'unlabelled';
      bump(reasonsMap, reason);
      if (reason === 'idle-age-pending') idleAgePending += 1;
      else if (reason === 'idle-age-qualified') idleAgeQualified += 1;
      else if (reason === 'cpu-saturated') cpuSaturated += 1;
      else if (reason === 'audit-tier-budget-skipped' || reason === 'audit-budget-saturated') {
        auditCapRefusals += 1;
      } else if (reason === 'no-candidate') noCandidate += 1;
      else if (reason === 'wl-error') wlError += 1;
    }

    // Existing decision-log evidence fields used by the lever contracts.
    const extra = entry as LeverLogEntry;
    if (typeof extra.skippedTier === 'string' && extra.skippedTier !== '') {
      bump(skippedTierMap, extra.skippedTier);
    }
    if (
      entry.budget !== undefined &&
      typeof entry.budget.live === 'number' &&
      typeof entry.budget.max === 'number'
    ) {
      budgetSamples += 1;
      if (entry.budget.live >= entry.budget.max) budgetSaturatedSamples += 1;
    }
    if (typeof extra.hostCpuPercent === 'number' && Number.isFinite(extra.hostCpuPercent)) {
      hostCpuValues.push(extra.hostCpuPercent);
    }
    if (typeof entry.localIdleSeconds === 'number' && Number.isFinite(entry.localIdleSeconds)) {
      localIdleValues.push(entry.localIdleSeconds);
    }
  }

  let dispatchEventCount = 0;
  let quietDispatchEvents = 0;
  let quietScheduledDispatches = 0;
  for (const placed of placedDispatches) {
    dispatchEventCount += 1;
    if (!inQuietBand(placed.hour, band)) continue;
    quietDispatchEvents += 1;
    if (placed.record.kind === 'scheduled') quietScheduledDispatches += 1;
  }

  const reasons = tally(reasonsMap);
  const constraintMap = new Map<QuietHourConstraint, number>();
  for (const row of reasons) {
    const category = classifyQuietHourConstraint(row.reason);
    constraintMap.set(category, (constraintMap.get(category) ?? 0) + row.count);
  }
  const constraints = [...constraintMap.entries()]
    .map(([category, count]) => ({
      category,
      count,
      share: quietNoDispatchSamples > 0 ? round(count / quietNoDispatchSamples, 4) : 0,
    }))
    .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category));

  return {
    window: {
      from: first?.at ?? null,
      to: last?.at ?? null,
      spanDays,
    },
    decisionSamples: decisions.length,
    noDispatchSamples,
    dispatchEvents: dispatchEventCount,
    hosts: [...hosts].sort((a, b) => a.localeCompare(b)),
    hourlyOccupancy,
    totalOccupancy,
    quiet: {
      decisionSamples: quietDecisionSamples,
      noDispatchSamples: quietNoDispatchSamples,
      gateEvidenceSamples,
      gateOpenSamples,
      gateOpenShare:
        gateEvidenceSamples > 0 ? round(gateOpenSamples / gateEvidenceSamples, 4) : null,
      dispatchedDecisions,
      dispatchEvents: quietDispatchEvents,
      scheduledDispatches: quietScheduledDispatches,
      dispatchRatePerSample:
        quietDecisionSamples > 0 ? round(quietDispatchEvents / quietDecisionSamples, 6) : null,
      reasons,
      constraints,
      occupancy: quietOccupancy,
      idleAgePending,
      idleAgeQualified,
      cpuSaturated,
      auditCapRefusals,
      noCandidate,
      wlError,
      skippedTiers: tally(skippedTierMap),
      budgetSamples,
      budgetSaturatedSamples,
      hostCpuPercent: numericStats(hostCpuValues),
      localIdleSeconds: numericStats(localIdleValues),
    },
  };
}

function rawDispatchRate(window: LeverWindowSummary): number | null {
  return window.quiet.decisionSamples > 0
    ? window.quiet.dispatchEvents / window.quiet.decisionSamples
    : null;
}

function refusalShare(window: LeverWindowSummary, count: number): number {
  return window.quiet.noDispatchSamples > 0 ? count / window.quiet.noDispatchSamples : 0;
}

function scheduledRate(window: LeverWindowSummary): number {
  return window.quiet.decisionSamples > 0
    ? window.quiet.scheduledDispatches / window.quiet.decisionSamples
    : 0;
}

function fmtPct(value: number | null): string {
  return value === null ? '—' : `${(value * 100).toFixed(1)}%`;
}

function fmtDays(value: number | null): string {
  return value === null ? '—' : `${value.toFixed(2)} d`;
}

function fmtRatePer1000(rate: number | null): string {
  return rate === null ? '—' : (rate * 1000).toFixed(1);
}

function evaluateLever(
  lever: LeverDefinition,
  baseline: LeverWindowSummary,
  after: LeverWindowSummary | null,
): LeverVerdict {
  if (after === null) {
    return {
      lever,
      verdict: 'pending',
      reason: 'no after window supplied — comparison follows once the lever is applied',
      checks: [],
    };
  }

  const coverageChecks: LeverCheck[] = [
    {
      name: 'baseline-quiet-samples',
      passed: baseline.quiet.decisionSamples >= MIN_QUIET_SAMPLES,
      detail: `baseline quiet decision samples ${baseline.quiet.decisionSamples} (need ≥ ${MIN_QUIET_SAMPLES})`,
    },
    {
      name: 'after-quiet-samples',
      passed: after.quiet.decisionSamples >= MIN_QUIET_SAMPLES,
      detail: `after quiet decision samples ${after.quiet.decisionSamples} (need ≥ ${MIN_QUIET_SAMPLES})`,
    },
  ];
  const bSpan = baseline.window.spanDays;
  const aSpan = after.window.spanDays;
  const comparable =
    bSpan !== null &&
    aSpan !== null &&
    bSpan > 0 &&
    aSpan >= bSpan * MIN_SPAN_RATIO &&
    aSpan <= bSpan * MAX_SPAN_RATIO;
  coverageChecks.push({
    name: 'window-comparability',
    passed: comparable,
    detail: `observed span baseline ${fmtDays(bSpan)} → after ${fmtDays(aSpan)} (need ${MIN_SPAN_RATIO}×–${MAX_SPAN_RATIO}× baseline)`,
  });
  if (coverageChecks.some((check) => !check.passed)) {
    return {
      lever,
      verdict: 'insufficient-evidence',
      reason: 'after window is not comparable to the baseline (coverage or span out of range)',
      checks: coverageChecks,
    };
  }

  const checks: LeverCheck[] = [];
  const bRate = rawDispatchRate(baseline);
  const aRate = rawDispatchRate(after);
  const ratePassed =
    bRate !== null &&
    aRate !== null &&
    (bRate === 0 ? aRate > 0 : aRate >= bRate * (1 + RATE_INCREASE_THRESHOLD));
  checks.push({
    name: 'dispatch-rate',
    passed: ratePassed,
    detail: `quiet dispatch rate ${fmtRatePer1000(bRate)} → ${fmtRatePer1000(aRate)} events/1000 quiet decision samples (need ≥ +${Math.round(RATE_INCREASE_THRESHOLD * 100)}%)`,
  });

  switch (lever.primarySignal) {
    case 'dispatch-rate':
      break;
    case 'idle-age-pending-share': {
      const b = refusalShare(baseline, baseline.quiet.idleAgePending);
      const a = refusalShare(after, after.quiet.idleAgePending);
      checks.push({
        name: 'idle-age-pending-share',
        passed: a < b,
        detail: `quiet idle-age-pending refusal share ${fmtPct(b)} → ${fmtPct(a)} (need to fall)`,
      });
      break;
    }
    case 'audit-cap-share': {
      const b = refusalShare(baseline, baseline.quiet.auditCapRefusals);
      const a = refusalShare(after, after.quiet.auditCapRefusals);
      checks.push({
        name: 'audit-cap-share',
        passed: a < b,
        detail: `quiet audit-cap refusal share ${fmtPct(b)} → ${fmtPct(a)} (need to fall)`,
      });
      break;
    }
    case 'cpu-saturated-share': {
      const b = refusalShare(baseline, baseline.quiet.cpuSaturated);
      const a = refusalShare(after, after.quiet.cpuSaturated);
      checks.push({
        name: 'cpu-saturated-share',
        passed: a <= b,
        detail: `quiet cpu-saturated refusal share ${fmtPct(b)} → ${fmtPct(a)} (must not increase)`,
      });
      break;
    }
    case 'no-candidate-share': {
      const b = refusalShare(baseline, baseline.quiet.noCandidate);
      const a = refusalShare(after, after.quiet.noCandidate);
      checks.push({
        name: 'no-candidate-share',
        passed: a <= b,
        detail: `quiet no-candidate refusal share ${fmtPct(b)} → ${fmtPct(a)} (must not increase)`,
      });
      break;
    }
    case 'scheduled-share': {
      const b = scheduledRate(baseline);
      const a = scheduledRate(after);
      checks.push({
        name: 'scheduled-share',
        passed: a > b,
        detail: `quiet scheduled dispatches per quiet decision sample ${fmtRatePer1000(b)} → ${fmtRatePer1000(a)} (need to increase)`,
      });
      break;
    }
  }

  const passed = checks.every((check) => check.passed);
  const failed = checks.filter((check) => !check.passed).map((check) => check.name);
  return {
    lever,
    verdict: passed ? 'keep' : 'rollback',
    reason: passed
      ? 'cleared every pre-declared success check'
      : `failed pre-declared check(s): ${failed.join(', ')}`,
    checks,
  };
}

/**
 * Reduce coordination decisions + dispatch records into the R5 before/after
 * validation report. Pure: no filesystem access, no runtime side effects.
 */
export function reduceQuietHourLeverValidationReport(
  input: {
    records: readonly RootedCoordinationEntry[];
    dispatches: readonly QuietHourDispatchRecord[];
  } & QuietHourLeverValidationOptions,
): QuietHourLeverValidationReport {
  const band = resolveQuietBand(input);
  const levers = resolveLevers(input.levers);
  const baselineBounds = resolveBounds(input.baseline, 'baseline');
  const afterBounds = resolveBounds(input.after, 'after');

  const baseline = captureWindow({
    records: input.records,
    dispatches: input.dispatches,
    fromT: baselineBounds.fromT,
    toT: baselineBounds.toT,
    hostName: input.hostName,
    band,
  });
  const after =
    input.after === undefined
      ? null
      : captureWindow({
          records: input.records,
          dispatches: input.dispatches,
          fromT: afterBounds.fromT,
          toT: afterBounds.toT,
          hostName: input.hostName,
          band,
        });

  const hosts = [...new Set([...baseline.hosts, ...(after?.hosts ?? [])])].sort((a, b) =>
    a.localeCompare(b),
  );

  const verdicts = levers.map((lever) => evaluateLever(lever, baseline, after));
  const implementedLevers = levers.map((lever) => lever.id);

  let overall: LeverVerdictKind;
  let summary: string;
  if (levers.length === 0) {
    overall = 'keep';
    summary =
      'No lever implemented — keep documented defaults (no-change control); the after-window comparison follows once a lever is applied.';
  } else if (verdicts.some((v) => v.verdict === 'rollback')) {
    overall = 'rollback';
    summary = `Rollback required for: ${verdicts
      .filter((v) => v.verdict === 'rollback')
      .map((v) => v.lever.id)
      .join(', ')}.`;
  } else if (verdicts.some((v) => v.verdict === 'pending')) {
    overall = 'pending';
    summary = `After-window evidence pending for: ${verdicts
      .filter((v) => v.verdict === 'pending')
      .map((v) => v.lever.id)
      .join(', ')}.`;
  } else if (verdicts.some((v) => v.verdict === 'insufficient-evidence')) {
    overall = 'insufficient-evidence';
    summary = `Insufficient comparable after-window evidence for: ${verdicts
      .filter((v) => v.verdict === 'insufficient-evidence')
      .map((v) => v.lever.id)
      .join(', ')}.`;
  } else {
    overall = 'keep';
    summary = `All ${levers.length} implemented lever(s) cleared their pre-declared success threshold — keep.`;
  }

  return {
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
    quietStartHour: band.startHour,
    quietEndHour: band.endHour,
    ...(input.hostName !== undefined ? { hostName: input.hostName } : {}),
    hosts,
    baseline,
    after,
    definitions: LEVER_CATALOGUE,
    comparison: {
      implementedLevers,
      verdicts,
      overall,
      summary,
    },
  };
}

// ── Markdown rendering ───────────────────────────────────────────────

function reasonTable(rows: readonly ReasonCount[], header: string): string {
  if (rows.length === 0) return '_none_\n';
  const lines = [`| ${header} | Count |`, '|---|---:|'];
  for (const row of rows) {
    lines.push(`| \`${row.reason}\` | ${row.count} |`);
  }
  return `${lines.join('\n')}\n`;
}

function statsCell(stats: NumericStats, unit: string): string {
  if (stats.samples === 0) return '0 samples';
  return `${stats.samples} samples; median ${stats.median}${unit}, p95 ${stats.p95}${unit}, max ${stats.max}${unit}`;
}

function renderOccupancyTable(rows: readonly HourlyOccupancyRow[]): string {
  const lines = [
    '| Hour (UTC) | Samples | idle | one-slot | two-slot | multi-slot | unknown |',
    '|---:|---:|---:|---:|---:|---:|---:|',
  ];
  for (const row of rows) {
    lines.push(
      `| ${String(row.hour).padStart(2, '0')} | ${row.samples} | ${row.idle} | ${row.oneSlot} | ${row.twoSlot} | ${row.multiSlot} | ${row.unknown} |`,
    );
  }
  return `${lines.join('\n')}\n`;
}

function renderWindowSummary(title: string, summary: LeverWindowSummary): string {
  const lines: string[] = [];
  lines.push(`## ${title}`);
  lines.push('');
  lines.push(
    `- Observed window: **${summary.window.from ?? '—'}** → **${summary.window.to ?? '—'}** (${fmtDays(summary.window.spanDays)})`,
  );
  lines.push(
    `- Decision samples: **${summary.decisionSamples}** (no-dispatch **${summary.noDispatchSamples}**); dispatch events: **${summary.dispatchEvents}** (quiet **${summary.quiet.dispatchEvents}**, scheduled **${summary.quiet.scheduledDispatches}**)`,
  );
  lines.push(
    `- Hosts observed: ${
      summary.hosts.length > 0 ? summary.hosts.map((h) => `\`${h}\``).join(', ') : '—'
    }`,
  );
  lines.push('');
  lines.push('### Hourly slot occupancy (UTC)');
  lines.push('');
  lines.push(
    'Occupancy class from `freeSlots`/`totalSlots` (occupied = total − free): `idle` = 0 busy, `one-slot` = 1 busy, `two-slot` = 2 busy, `multi-slot` = ≥3 busy.',
  );
  lines.push('');
  lines.push(renderOccupancyTable(summary.hourlyOccupancy).trimEnd());
  lines.push('');
  lines.push('### Quiet-hour baseline');
  lines.push('');
  lines.push(
    `- Quiet decision samples: **${summary.quiet.decisionSamples}** (no-dispatch **${summary.quiet.noDispatchSamples}**, gate evidence **${summary.quiet.gateEvidenceSamples}**, gate-open share **${fmtPct(summary.quiet.gateOpenShare)}**)`,
  );
  lines.push(
    `- Quiet dispatch events: **${summary.quiet.dispatchEvents}** (scheduled **${summary.quiet.scheduledDispatches}**; dispatched decisions **${summary.quiet.dispatchedDecisions}**); rate **${fmtRatePer1000(rawDispatchRate(summary))}** events/1000 quiet decision samples`,
  );
  lines.push(
    `- Quiet slot occupancy: idle **${summary.quiet.occupancy.idle}**, one-slot **${summary.quiet.occupancy.oneSlot}**, two-slot **${summary.quiet.occupancy.twoSlot}**, multi-slot **${summary.quiet.occupancy.multiSlot}**, unknown **${summary.quiet.occupancy.unknown}**`,
  );
  lines.push('');
  lines.push('### Quiet-hour no-dispatch reason mix');
  lines.push('');
  lines.push(reasonTable(summary.quiet.reasons, 'Reason').trimEnd());
  lines.push('');
  if (summary.quiet.constraints.length > 0) {
    lines.push(
      `Constraint families: ${summary.quiet.constraints
        .map((c) => `\`${c.category}\` ${c.count} (${fmtPct(c.share)})`)
        .join(', ')}.`,
    );
    lines.push('');
  }
  lines.push('### Existing-field evidence (quiet band)');
  lines.push('');
  lines.push('| Field | Evidence |');
  lines.push('|---|---|');
  lines.push(
    `| \`skippedTier\` | ${
      summary.quiet.skippedTiers.length > 0
        ? summary.quiet.skippedTiers.map((r) => `\`${r.reason}\` ${r.count}`).join(', ')
        : '—'
    } |`,
  );
  lines.push(
    `| \`budget\` | ${summary.quiet.budgetSamples} samples, ${summary.quiet.budgetSaturatedSamples} at/over cap |`,
  );
  lines.push(`| \`hostCpuPercent\` | ${statsCell(summary.quiet.hostCpuPercent, '%')} |`);
  lines.push(`| \`localIdleSeconds\` | ${statsCell(summary.quiet.localIdleSeconds, ' s')} |`);
  lines.push('');
  return lines.join('\n');
}

function escapeCell(value: string): string {
  return value.replace(/\|/g, '\\|');
}

const VERDICT_LABEL: Record<LeverVerdictKind, string> = {
  keep: 'KEEP',
  rollback: 'ROLLBACK',
  pending: 'PENDING',
  'insufficient-evidence': 'INSUFFICIENT EVIDENCE',
};

/** Render the R5 before/after validation report as Markdown. */
export function formatQuietHourLeverValidationReport(
  report: QuietHourLeverValidationReport,
): string {
  const lines: string[] = [];
  lines.push('# R5 quiet-hour before/after lever validation');
  lines.push('');
  lines.push('Generated by `scripts/quiet-hour-lever-validation-report.ts` (reducer:');
  lines.push('`packages/herdr/src/quiet-hour-lever-validation.ts`) from the rolling downtime logs.');
  lines.push('');
  lines.push(`- Generated at: ${report.generatedAt ?? '—'}`);
  lines.push(
    `- Host filter: ${
      report.hostName !== undefined ? `\`${report.hostName}\`` : '—'
    }; hosts observed: ${
      report.hosts.length > 0 ? report.hosts.map((h) => `\`${h}\``).join(', ') : '—'
    }`,
  );
  lines.push(
    `- Quiet band: ${String(report.quietStartHour).padStart(2, '0')}:00–${String(report.quietEndHour).padStart(2, '0')}:00 UTC`,
  );
  lines.push('');

  lines.push(renderWindowSummary('Baseline', report.baseline));

  lines.push('## Pre-declared success thresholds and rollback triggers');
  lines.push('');
  lines.push(
    'Uniform success bar: a ≥10% rise in the quiet-band dispatch rate (dispatch-log events per quiet decision sample) over a comparable window (≥30 quiet decision samples each, observed window span 0.5×–2× the baseline), plus the lever-specific signal. Failing any check triggers rollback.',
  );
  lines.push('');
  lines.push(
    '| Lever | Work item | Config key | Documented default | Expected effect | Success threshold | Rollback trigger | Rollback action |',
  );
  lines.push('|---|---|---|---|---|---|---|---|');
  for (const lever of report.definitions) {
    lines.push(
      `| \`${lever.id}\` | ${lever.workItem} | \`${escapeCell(lever.configKey)}\` | ${escapeCell(lever.documentedDefault)} | ${escapeCell(lever.expectedEffect)} | ${escapeCell(lever.successThreshold)} | ${escapeCell(lever.rollbackTrigger)} | ${escapeCell(lever.rollbackAction)} |`,
    );
  }
  lines.push('');

  lines.push('## Applied levers and verdict');
  lines.push('');
  const implemented = report.comparison.implementedLevers;
  lines.push(
    `- Implemented levers: ${
      implemented.length > 0 ? implemented.map((id) => `\`${id}\``).join(', ') : 'none (no-change control)'
    }`,
  );
  lines.push(`- Overall verdict: **${VERDICT_LABEL[report.comparison.overall]}**`);
  lines.push(`- Summary: ${report.comparison.summary}`);
  lines.push('');
  if (report.comparison.verdicts.length > 0) {
    lines.push('| Lever | Verdict | Reason |');
    lines.push('|---|---|---|');
    for (const verdict of report.comparison.verdicts) {
      lines.push(
        `| \`${verdict.lever.id}\` | **${VERDICT_LABEL[verdict.verdict]}** | ${escapeCell(verdict.reason)} |`,
      );
    }
    lines.push('');
    for (const verdict of report.comparison.verdicts) {
      lines.push(`### \`${verdict.lever.id}\` checks`);
      lines.push('');
      if (verdict.checks.length === 0) {
        lines.push('_No checks — after window pending._');
      } else {
        for (const check of verdict.checks) {
          lines.push(
            `- \`${check.name}\`: ${check.passed ? 'pass' : 'FAIL'} — ${check.detail}`,
          );
        }
      }
      lines.push('');
    }
  }

  if (report.after !== null) {
    lines.push(renderWindowSummary('After', report.after));
    const b = report.baseline;
    const a = report.after;
    const bRate = rawDispatchRate(b);
    const aRate = rawDispatchRate(a);
    const delta = (afterValue: number, before: number): string =>
      `${afterValue - before >= 0 ? '+' : ''}${afterValue - before}`;
    const rows: Array<[string, string, string, string]> = [
      [
        'Quiet decision samples',
        String(b.quiet.decisionSamples),
        String(a.quiet.decisionSamples),
        delta(a.quiet.decisionSamples, b.quiet.decisionSamples),
      ],
      [
        'Quiet dispatch events',
        String(b.quiet.dispatchEvents),
        String(a.quiet.dispatchEvents),
        delta(a.quiet.dispatchEvents, b.quiet.dispatchEvents),
      ],
      [
        'Quiet dispatch rate (events/1000 samples)',
        fmtRatePer1000(bRate),
        fmtRatePer1000(aRate),
        bRate !== null && aRate !== null
          ? `${(aRate - bRate) * 1000 >= 0 ? '+' : ''}${((aRate - bRate) * 1000).toFixed(1)}`
          : '—',
      ],
      [
        'Quiet no-dispatch samples',
        String(b.quiet.noDispatchSamples),
        String(a.quiet.noDispatchSamples),
        delta(a.quiet.noDispatchSamples, b.quiet.noDispatchSamples),
      ],
      [
        'Quiet dispatched decisions',
        String(b.quiet.dispatchedDecisions),
        String(a.quiet.dispatchedDecisions),
        delta(a.quiet.dispatchedDecisions, b.quiet.dispatchedDecisions),
      ],
      [
        'Quiet scheduled dispatches',
        String(b.quiet.scheduledDispatches),
        String(a.quiet.scheduledDispatches),
        delta(a.quiet.scheduledDispatches, b.quiet.scheduledDispatches),
      ],
    ];
    lines.push('## Before/after comparison');
    lines.push('');
    lines.push('| Metric | Baseline | After | Delta |');
    lines.push('|---|---:|---:|---:|');
    for (const [metric, before, afterValue, deltaValue] of rows) {
      lines.push(`| ${metric} | ${before} | ${afterValue} | ${deltaValue} |`);
    }
    lines.push('');
  } else {
    lines.push('## After window');
    lines.push('');
    lines.push('No after window supplied — the comparison follows once a lever is applied.');
    lines.push('');
  }

  return lines.join('\n');
}
