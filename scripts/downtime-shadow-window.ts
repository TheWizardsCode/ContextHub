/**
 * One-off shadow-window disagreement measurement (WL-0MXANPQKI002I9EY option
 * 2'a, child WL-0MXARIFVC008BVDF).
 *
 * The parent epic (WL-0MXAH6CKM009F96K, AC3) asked for "both verdicts logged
 * side by side for a documented window, with the disagreement count recorded".
 * Option 2'a made the dry-run admission probe's ADMITTED verdict observable as
 * ordinary decision evidence (WL-0MXARIF250069VH4) so that the two verdicts can
 * be compared over a live window.
 *
 * The two verdicts
 * ----------------
 *  1. LEGACY dispatcher verdict — the deleted `evaluatePrefillPacing`
 *     (`packages/herdr/src/downtime-worker.idle.ts`, removed by the flip
 *     WL-0MXAH6G4V004B6GN at e0d6b83c4). It is replayed faithfully from the
 *     legacy capacity fields that the decision log still records
 *     (`queueEtaSeconds`, `prefillsInFlight`, `maxConcurrentPrefills`,
 *     `prefillGateWaiters`, `prefillBudgetSeconds`, `prefillEtaCalibrated`,
 *     occupancy evidence from `prefillsInFlight`/`generatingSlots`). This is
 *     the FAITHFUL side — a field replay of the legacy arithmetic, explicitly
 *     the one side research finding F2 called trustworthy.
 *  2. OBSERVED proxy verdict — the dry-run probe's recorded
 *     `capacityProbeVerdict` (`admitted` / `refused`). This is the side that is
 *     OBSERVED, not modelled (the reason a field model of the proxy is unsound:
 *     it reproduced only 2 of 6 recorded ground truths, finding F2).
 *
 * A decision is COMPARABLE when BOTH are observable: the legacy fields are
 * present and a `capacityProbeVerdict` is recorded. Non-comparable decision
 * classes are counted and named (never silently dropped) — see
 * `measureShadowWindow`.
 *
 * Run: `npx tsx scripts/downtime-shadow-window.ts [<worklog-root>]`
 * (defaults to the repo you run it in; reads `.worklog/downtime-coordination.log*`).
 *
 * This tool is the reproducible extraction method for the one-off window. It is
 * NOT production code and emits nothing to the decision log.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** The subset of a decision-log entry this measurement reads. */
export interface DecisionEntry {
  kind?: string;
  operation?: string;
  outcome?: string;
  reason?: string;
  capacityProbeVerdict?: string;
  proxyReason?: string;
  capacityProbeReason?: string;
  prefillBudgetSeconds?: number;
  queueEtaSeconds?: number;
  prefillsInFlight?: number;
  maxConcurrentPrefills?: number;
  prefillGateWaiters?: number;
  prefillEtaCalibrated?: boolean;
  generatingSlots?: number;
  at?: string;
  [key: string]: unknown;
}

export type LegacyVerdict = 'admit' | 'defer';
export type ProxyVerdict = 'admitted' | 'refused';
export type Direction =
  | 'both-admit'
  | 'both-refuse'
  | 'dispatcher-refused-but-proxy-admitted'
  | 'dispatcher-admitted-but-proxy-refused';

export interface ComparableClassification {
  /** The legacy `evaluatePrefillPacing` verdict, replayed. */
  legacy: LegacyVerdict;
  /** The legacy defer reason (`prefill-gate` / `prefill-cap` / `prefill-eta`) or null. */
  legacyReason: string | null;
  /** The OBSERVED dry-run probe verdict. */
  proxy: ProxyVerdict;
  direction: Direction;
}

function isNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

/**
 * Whether the poll carried evidence of OTHER in-flight prefills a newcomer
 * would queue behind — the deleted `hasOccupancyEvidence`: the proxy's own
 * in-flight counter above zero, or a busy/generating slot. The decision log
 * does not retain the per-slot detail, but `generatingSlots` is the recorded
 * count of generating slots, which is exactly the busy-slot set.
 */
function hasOccupancyEvidence(entry: DecisionEntry): boolean {
  if (isNumber(entry.prefillsInFlight) && entry.prefillsInFlight > 0) return true;
  if (isNumber(entry.generatingSlots) && entry.generatingSlots > 0) return true;
  return false;
}

/**
 * Replay the deleted `evaluatePrefillPacing` over the legacy fields recorded on
 * a decision entry. Returns the verdict and, when it defers, the reason.
 *
 * This mirrors the removed function faithfully:
 *  - occupancy fields (`queue_eta_occupancy_seconds` / `queue_eta_busy_slots`)
 *    are not retained in the decision log, so they are treated as absent; the
 *    deleted code's own fallback then uses the total `queue_eta_seconds` only
 *    when calibration is known and occupancy evidence exists;
 *  - a `prefill-cap` / `prefill-gate` stop takes precedence over the ETA term;
 *  - calibration `=== false` fails open (no ETA deferral);
 *  - per-slot `prefill_eta_seconds` is not retained, so the per-slot ETA term
 *    contributes nothing.
 */
export function replayLegacyPrefillVerdict(entry: DecisionEntry): {
  verdict: LegacyVerdict;
  reason: string | null;
} {
  const inFlight = entry.prefillsInFlight;
  const cap = entry.maxConcurrentPrefills;
  const gateWaiters = entry.prefillGateWaiters;
  const budget = entry.prefillBudgetSeconds;
  const queueEta = entry.queueEtaSeconds;
  const calibrated = entry.prefillEtaCalibrated;

  // Prefill capacity budget (unbounded unless a positive cap and a known
  // in-flight count are both served).
  let capacityBudget: number | undefined;
  if (isNumber(cap) && cap > 0 && isNumber(inFlight)) {
    capacityBudget = inFlight >= cap ? 0 : cap - inFlight;
  }

  // Deferral precedence: gate waiters (contention) → cap saturated → ETA.
  if (isNumber(gateWaiters) && gateWaiters > 0) return { verdict: 'defer', reason: 'prefill-gate' };
  if (capacityBudget === 0) return { verdict: 'defer', reason: 'prefill-cap' };
  if (!isNumber(budget)) return { verdict: 'admit', reason: null };
  if (calibrated === false) return { verdict: 'admit', reason: null }; // AC1: fail open while uncalibrated

  // The queue ETA term (occupancy-only). Occupancy fields are absent from the
  // log, so this is the deleted code's documented fallback: use the total ETA
  // only when occupancy evidence exists, else zero occupancy.
  let queueTerm = 0;
  if (isNumber(queueEta)) {
    if (calibrated === undefined) queueTerm = queueEta; // legacy proxy: total ETA
    else if (hasOccupancyEvidence(entry)) queueTerm = queueEta;
  }
  if (queueTerm > budget) return { verdict: 'defer', reason: 'prefill-eta' };
  return { verdict: 'admit', reason: null };
}

/** The observed proxy verdict on an entry, or null when unobserved. */
export function observedProxyVerdict(entry: DecisionEntry): ProxyVerdict | null {
  const v = entry.capacityProbeVerdict;
  return v === 'admitted' || v === 'refused' ? v : null;
}

/**
 * Classify one decision entry into the disagreement matrix, or return null when
 * the decision is not comparable (either verdict unobservable). Used by the
 * tests and the CLI so both share exactly one definition.
 */
export function classifyDecision(entry: DecisionEntry): ComparableClassification | null {
  if (entry.kind !== undefined && entry.kind !== 'decision') return null;
  const proxy = observedProxyVerdict(entry);
  if (proxy === null) return null;
  const legacyFields = ['queueEtaSeconds', 'prefillsInFlight', 'maxConcurrentPrefills', 'prefillBudgetSeconds'];
  // A comparable decision must carry the legacy capacity fields the replay
  // reads; an entry that never reached the prefill gate is not comparable.
  if (!legacyFields.some((f) => isNumber(entry[f]))) return null;
  const { verdict: legacy, reason: legacyReason } = replayLegacyPrefillVerdict(entry);
  let direction: Direction;
  if (legacy === 'admit' && proxy === 'admitted') direction = 'both-admit';
  else if (legacy === 'defer' && proxy === 'refused') direction = 'both-refuse';
  else if (legacy === 'defer' && proxy === 'admitted') direction = 'dispatcher-refused-but-proxy-admitted';
  else direction = 'dispatcher-admitted-but-proxy-refused';
  return { legacy, legacyReason, proxy, direction };
}

export interface ShadowWindowReport {
  /** Decision entries read across all retained log files. */
  decisions: number;
  /** Entries usable for the legacy-vs-proxy comparison. */
  comparable: number;
  /** agreements + disagreements (must equal `comparable`). */
  accounted: number;
  agreements: number;
  disagreements: number;
  matrix: Record<string, number>;
  /** Non-comparable decision classes, named explicitly (no silent drops). */
  excluded: Record<string, number>;
  /** First/last comparable decision timestamp (ISO) or null. */
  firstComparableAt: string | null;
  lastComparableAt: string | null;
  /** First/last decision timestamp across the whole log (ISO) or null. */
  firstDecisionAt: string | null;
  lastDecisionAt: string | null;
  sourceCommits: string[];
}

/**
 * Measure the legacy-vs-proxy disagreement matrix over decision entries.
 *
 * Comparable = both verdicts observable. Everything else is bucketed into a
 * named `excluded` class so agreements + disagreements + excluded == decisions.
 */
export function measureShadowWindow(entries: DecisionEntry[]): ShadowWindowReport {
  const decisions = entries.filter((e) => e.kind === 'decision');
  const matrix: Record<string, number> = {
    'both-admit': 0,
    'both-refuse': 0,
    'dispatcher-refused-but-proxy-admitted': 0,
    'dispatcher-admitted-but-proxy-refused': 0,
  };
  const excluded: Record<string, number> = {};
  const comparableTimes: string[] = [];
  const allTimes: string[] = [];
  const commits = new Set<string>();
  let comparable = 0;

  for (const entry of decisions) {
    if (typeof entry.at === 'string') allTimes.push(entry.at);
    if (typeof entry.sourceCommit === 'string') commits.add(entry.sourceCommit);
    const cls = classifyDecision(entry);
    if (cls !== null) {
      matrix[cls.direction] += 1;
      comparable += 1;
      if (typeof entry.at === 'string') comparableTimes.push(entry.at);
      continue;
    }
    // Non-comparable: name the class. `reservation-refused` is the one that
    // reaches the probe but drops the admitted verdict (the evidence is only
    // attached to a dispatched outcome), so its proxy side is unobserved.
    const key =
      entry.reason === 'reservation-refused'
        ? 'reservation-refused (probe verdict not retained on this no-dispatch path)'
        : entry.operation === 'dispatch'
          ? `dispatch:${String(entry.reason)} (no probe / remote-ok)`
          : `no-dispatch:${String(entry.reason)} (never reached the claim seam)`;
    excluded[key] = (excluded[key] ?? 0) + 1;
  }

  const firstComparableAt = comparableTimes.length ? comparableTimes.slice().sort()[0] : null;
  const lastComparableAt = comparableTimes.length
    ? comparableTimes.slice().sort()[comparableTimes.length - 1]
    : null;
  const sortedAll = allTimes.length ? allTimes.slice().sort() : [];
  const agreements = matrix['both-admit'] + matrix['both-refuse'];
  const disagreements =
    matrix['dispatcher-refused-but-proxy-admitted'] + matrix['dispatcher-admitted-but-proxy-refused'];

  return {
    decisions: decisions.length,
    comparable,
    accounted: agreements + disagreements,
    agreements,
    disagreements,
    matrix,
    excluded,
    firstComparableAt,
    lastComparableAt,
    firstDecisionAt: sortedAll[0] ?? null,
    lastDecisionAt: sortedAll[sortedAll.length - 1] ?? null,
    sourceCommits: [...commits].sort(),
  };
}

/** Parse `*.jsonl`-style decision-log lines, ignoring non-JSON noise. */
export function parseDecisionLogLines(lines: string[]): DecisionEntry[] {
  const out: DecisionEntry[] = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed) as DecisionEntry;
      if (parsed !== null && typeof parsed === 'object') out.push(parsed);
    } catch {
      // Non-JSON line (rotation banner, partial write) — skip.
    }
  }
  return out;
}

/** Every retained `.worklog/downtime-coordination.log*` file under a root. */
function readDecisionLogs(root: string): DecisionEntry[] {
  const worklog = join(root, '.worklog');
  const files = [
    join(worklog, 'downtime-coordination.log'),
    join(worklog, 'downtime-coordination.log.1'),
    join(worklog, 'downtime-coordination.log.2'),
    join(worklog, 'downtime-coordination.log.3'),
  ].filter((p) => existsSync(p));
  const entries: DecisionEntry[] = [];
  for (const file of files) {
    entries.push(...parseDecisionLogLines(readFileSync(file, 'utf8').split('\n')));
  }
  return entries;
}

function findWorklogRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.worklog'))) return dir;
    const parent = join(dir, '..');
    if (parent === dir) throw new Error(`no .worklog found upward from ${start}`);
    dir = parent;
  }
}

function main(): number {
  const root = findWorklogRoot(process.argv[2] ?? process.cwd());
  const report = measureShadowWindow(readDecisionLogs(root));
  console.log(JSON.stringify({ worklogRoot: root, ...report }, null, 2));
  // Fail only on an internal accounting invariant (never on a "high" count).
  if (report.accounted !== report.comparable) {
    console.error(
      `[shadow-window] INVARIANT BROKEN: accounted ${report.accounted} !== comparable ${report.comparable}`,
    );
    return 1;
  }
  return 0;
}

// Only run the CLI when invoked directly (not when imported by tests).
if (process.argv[1] && resolve(process.argv[1]).endsWith('downtime-shadow-window.ts')) {
  process.exitCode = main();
}
