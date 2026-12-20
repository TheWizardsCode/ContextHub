/**
 * packages/herdr/src/quiet-hour-supply-report.ts — R4 quiet-hour supply
 * reduction (WL-0MXP2AJVD001MHRD, child of epic WL-0MXP29HVV009D883).
 *
 * R1 (`quiet-hour-gate-report.ts`) measured WHEN the gate was open and how
 * much dispatch it carried. R4 asks what the open gate was waiting FOR:
 *
 *   AC1 — every `idle-age-qualified` observation (the idle-age gate ADMITTED
 *         the poll — `downtime-worker.orchestrator-tick.ts` records it before
 *         the dispatch attempt) is attributed to what actually stopped the
 *         tick: a dispatch, an offer-window check-in (the offer rejection /
 *         freshness gate mix), a genuine `no-candidate`, a `wl-error`, another
 *         refusal reason, or nothing observable in the look-ahead.
 *   AC3 — the no-candidate cooldown (`downtimeNoCandidateCooldownMs`, default
 *         1 h) shows up as a PAUSE GAP in the decision-sample timeline; this
 *         reducer counts the quiet-band gaps, flags the ones preceded by a
 *         `no-candidate` row (the cooldown arm) and counts the quiet windows
 *         they swallowed.
 *   AC3/AC4 — scheduled-prompts dispatch share per band, and the quiet-band
 *         dispatch baseline R5's before/after comparison re-runs against.
 *
 * Pure and total: entries without a parseable `at` are ignored, malformed
 * dispatch rows are skipped by `parseDispatchLogText`, and every count is
 * derived from the input arrays alone. Off-log: never runs in a dispatch
 * tick, never spawns `wl`, never writes to the coordination dir.
 */

import {
  parseCoordinationLogText,
  parseDispatchLogText,
  hourOfDay,
  inQuietBand,
  type QuietHourDispatchRecord,
  type QuietHourGateOptions,
  type ReasonCount,
} from './quiet-hour-gate-report.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';
import type {
  RootedCoordinationEntry,
} from './quiet-hour-gate-report.js';

export { parseCoordinationLogText, parseDispatchLogText };
export type { RootedCoordinationEntry, QuietHourDispatchRecord };

/**
 * The named outcomes a gate-open (`idle-age-qualified`) tick is attributed
 * to. Any OTHER first follow-up reason (e.g. `review-queue-hold`,
 * `dependency-blocked`) is recorded under its own name — the breakdown is
 * only more informative that way; the named ones get stable labels.
 */
export type GateOpenOutcome =
  | 'dispatched'
  | 'offer-gated'
  | 'no-candidate'
  | 'wl-error'
  | 'unattributed'
  | (string & {});

/**
 * Decision reasons that are gate OBSERVATIONS rather than dispatch
 * outcomes: they describe a poll's gate state, not what stopped a tick.
 * Skipped by the follow-up scan so a later tick's gate observation is never
 * mis-attributed as this tick's outcome.
 */
const GATE_OBSERVATION_REASONS = new Set(['idle-age-qualified', 'idle-age-pending']);

/** Operations that are pure observations, never a dispatch outcome. */
const OBSERVATION_OPERATIONS = new Set(['audit-budget-divergence']);

/** True when a decision row can stand in as a dispatch-outcome follow-up. */
function isOutcomeFollowUp(entry: CoordinationLogEntry): boolean {
  if (entry.kind !== 'decision') return false;
  if (typeof entry.reason === 'string' && GATE_OBSERVATION_REASONS.has(entry.reason)) return false;
  if (typeof entry.operation === 'string' && OBSERVATION_OPERATIONS.has(entry.operation)) return false;
  return true;
}

/** R4-specific options on top of the shared R1 gate options. */
export interface QuietHourSupplyOptions extends QuietHourGateOptions {
  /**
   * How long after a qualified observation the follow-up evidence (decision
   * row, check-in row or dispatch-log launch) must appear to be attributed
   * to it. Default 120 000 ms.
   */
  attributionLookaheadMs?: number;
  /**
   * A gap between consecutive decision samples longer than this many minutes
   * is a pause (worker paused / cooldown / leader lost). Default 30.
   */
  pauseGapMinutes?: number;
}

/** Validate the R4-only numeric options (positive, finite). */
export function parseSupplyLookaheadOptions(options: {
  attributionLookaheadMs?: number;
  pauseGapMinutes?: number;
} = {}): { attributionLookaheadMs: number; pauseGapMinutes: number } {
  const attributionLookaheadMs = options.attributionLookaheadMs ?? 120_000;
  const pauseGapMinutes = options.pauseGapMinutes ?? 30;
  if (!Number.isFinite(attributionLookaheadMs) || attributionLookaheadMs <= 0) {
    throw new Error(`attributionLookaheadMs must be a positive finite number (got ${attributionLookaheadMs})`);
  }
  if (!Number.isFinite(pauseGapMinutes) || pauseGapMinutes <= 0) {
    throw new Error(`pauseGapMinutes must be a positive finite number (got ${pauseGapMinutes})`);
  }
  return { attributionLookaheadMs, pauseGapMinutes };
}

/** One detected pause gap in a root's decision-sample timeline. */
export interface SupplyPauseGap {
  root: string;
  /** `at` of the sample before the gap. */
  start: string;
  /** `at` of the sample after the gap. */
  end: string;
  /** Gap length in minutes (1 decimal place). */
  minutes: number;
  /** True when the sample before the gap was a `no-candidate` refusal — the cooldown arm. */
  cooldownSuspect: boolean;
}

/** Per-root R4 supply summary. */
export interface SupplyRootSummary {
  root: string;
  /** Decision/coordination samples kept after the host/window filters. */
  samples: number;
  firstSample: string | null;
  lastSample: string | null;
  /** `idle-age-qualified` observations, split by band. */
  quietQualified: number;
  otherQualified: number;
  /** Attribution of the quiet-band observations, by outcome. */
  quietOutcomes: ReasonCount[];
  /** Attribution of the other-band observations, by outcome. */
  otherOutcomes: ReasonCount[];
  /** Dominant gate of the quiet-band `offer-gated` outcomes. */
  quietOfferGates: ReasonCount[];
  /** Quiet-band check-in `gateCounts` — the offer-rejection / freshness mix. */
  quietCheckinGates: ReasonCount[];
  /** Quiet-band check-in dominant gates. */
  quietCheckinDominant: ReasonCount[];
  /** Quiet-band check-in outcome reasons (e.g. `all-window-items-gated`). */
  quietCheckinReasons: ReasonCount[];
  /** Quiet-band `no-candidate` decision rows. */
  quietNoCandidateRows: number;
  /** Pause gaps ≥ the threshold starting inside the quiet band. */
  quietPauseGaps: SupplyPauseGap[];
  /** Total minutes of those gaps. */
  quietPauseGapMinutes: number;
  /** Distinct quiet-band root-days carrying ≥1 pause gap (windows swallowed). */
  quietWindowsLost: number;
  /** Distinct quiet-band root-days with ≥1 sample (windows observed). */
  quietWindowsSampled: number;
  /** Dispatch-log events (all kinds) per band — the AC4 baseline. */
  quietDispatches: number;
  otherDispatches: number;
  /** Scheduled-prompts dispatches per band. */
  quietScheduledDispatches: number;
  otherScheduledDispatches: number;
  /** Quiet-band dispatch kind mix (baseline composition). */
  quietDispatchKinds: ReasonCount[];
}

/** The full R4 supply report. */
export interface QuietHourSupplyReport {
  window: {
    /** Earliest sample `at` across roots, or null with no samples. */
    from: string | null;
    /** Latest sample `at` across roots, or null with no samples. */
    to: string | null;
    /** Distinct UTC day(s) the samples span. */
    days: number;
  };
  roots: SupplyRootSummary[];
  totals: {
    qualifiedQuiet: number;
    qualifiedOther: number;
    outcomesQuiet: ReasonCount[];
    outcomesOther: ReasonCount[];
    offerGatesQuiet: ReasonCount[];
    checkinGatesQuiet: ReasonCount[];
    checkinDominantQuiet: ReasonCount[];
    checkinReasonsQuiet: ReasonCount[];
    noCandidateRowsQuiet: number;
    pauseGapsQuiet: number;
    cooldownSuspectGapsQuiet: number;
    pauseGapMinutesQuiet: number;
    quietWindowsLost: number;
    quietWindowsSampled: number;
    quietDispatches: number;
    otherDispatches: number;
    quietScheduledDispatches: number;
    otherScheduledDispatches: number;
  };
}

function bump(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

function tally(map: Map<string, number>): ReasonCount[] {
  return [...map.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

function epoch(at: string | undefined): number {
  if (typeof at !== 'string') return Number.NaN;
  const t = Date.parse(at);
  return Number.isNaN(t) ? Number.NaN : t;
}

interface PlacedEntry {
  root: string;
  entry: CoordinationLogEntry;
  t: number;
  at: string;
}

/**
 * Reduce coordination decisions + dispatch records into the R4 supply
 * measurement.
 */
export function reduceQuietHourSupplyReport(input: {
  records: readonly RootedCoordinationEntry[];
  dispatches: readonly QuietHourDispatchRecord[];
} & QuietHourSupplyOptions): QuietHourSupplyReport {
  const {
    quietStartHour = 0,
    quietEndHour = 7,
    hostName,
    from,
    to,
  } = input;
  const { attributionLookaheadMs, pauseGapMinutes } = parseSupplyLookaheadOptions(input);
  const band = { startHour: quietStartHour, endHour: quietEndHour };
  const fromT = from !== undefined ? Date.parse(from) : Number.NaN;
  const toT = to !== undefined ? Date.parse(to) : Number.NaN;

  // ── place every sample on the time axis (host/window filters applied) ──
  const placed: PlacedEntry[] = [];
  for (const { root, entry } of input.records) {
    if (hostName !== undefined && entry.hostName !== undefined && entry.hostName !== hostName) continue;
    const t = epoch(entry.at);
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(fromT) && t < fromT) continue;
    if (!Number.isNaN(toT) && t >= toT) continue;
    placed.push({ root, entry, t, at: entry.at as string });
  }
  placed.sort((a, b) => a.t - b.t || a.root.localeCompare(b.root));

  const rootNames = new Map<string, PlacedEntry[]>();
  for (const item of placed) {
    const list = rootNames.get(item.root);
    if (list) list.push(item);
    else rootNames.set(item.root, [item]);
  }

  // Dispatch log placed the same way (per-root, time-ordered).
  const dispatchesByRoot = new Map<string, QuietHourDispatchRecord[]>();
  for (const record of input.dispatches) {
    if (hostName !== undefined && record.hostName !== undefined && record.hostName !== hostName) continue;
    const t = epoch(record.dispatchedAt);
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(fromT) && t < fromT) continue;
    if (!Number.isNaN(toT) && t >= toT) continue;
    const list = dispatchesByRoot.get(record.root);
    if (list) list.push(record);
    else dispatchesByRoot.set(record.root, [record]);
  }
  for (const list of dispatchesByRoot.values()) {
    list.sort((a, b) => epoch(a.dispatchedAt) - epoch(b.dispatchedAt));
  }

  const roots: SupplyRootSummary[] = [];
  const totalsOutcomesQuiet = new Map<string, number>();
  const totalsOutcomesOther = new Map<string, number>();
  const totalsOfferGates = new Map<string, number>();
  const totalsCheckinGates = new Map<string, number>();
  const totalsCheckinDominant = new Map<string, number>();
  const totalsCheckinReasons = new Map<string, number>();
  let qualifiedQuiet = 0;
  let qualifiedOther = 0;
  let noCandidateRowsQuiet = 0;
  let pauseGapsQuiet = 0;
  let cooldownSuspectGapsQuiet = 0;
  let pauseGapMinutesQuiet = 0;
  let quietWindowsLost = 0;
  let quietWindowsSampled = 0;
  let quietDispatches = 0;
  let otherDispatches = 0;
  let quietScheduledDispatches = 0;
  let otherScheduledDispatches = 0;
  let windowFrom: string | null = null;
  let windowTo: string | null = null;
  const days = new Set<string>();

  // Roots from EITHER log: a root whose coordination log rotated away can
  // still carry dispatch-log evidence, and the AC4 baseline needs it.
  const allRootNames = [...new Set([...rootNames.keys(), ...dispatchesByRoot.keys()])].sort((a, b) => a.localeCompare(b));
  for (const root of allRootNames) {
    const items = rootNames.get(root) ?? [];
    const first = items[0];
    const last = items[items.length - 1];
    if (first !== undefined && last !== undefined) {
      if (windowFrom === null || first.at < windowFrom) windowFrom = first.at;
      if (windowTo === null || last.at > windowTo) windowTo = last.at;
    }

    const outcomesQuiet = new Map<string, number>();
    const outcomesOther = new Map<string, number>();
    const offerGates = new Map<string, number>();
    const checkinGates = new Map<string, number>();
    const checkinDominant = new Map<string, number>();
    const checkinReasons = new Map<string, number>();
    const quietDispatchKinds = new Map<string, number>();
    const pauseGaps: SupplyPauseGap[] = [];
    const lostWindows = new Set<string>();
    const sampledWindows = new Set<string>();

    let rootQuietQualified = 0;
    let rootOtherQualified = 0;
    let rootNoCandidateRows = 0;
    let rootQuietDispatches = 0;
    let rootOtherDispatches = 0;
    let rootQuietScheduled = 0;
    let rootOtherScheduled = 0;

    for (let i = 0; i < items.length; i += 1) {
      const item = items[i]!;
      const hour = hourOfDay(item.at);
      const quiet = hour !== null && inQuietBand(hour, band);
      const day = item.at.slice(0, 10);
      days.add(day);
      if (quiet) {
        sampledWindows.add(day);
      }

      const entry = item.entry;
      const isCheckin = entry.kind === 'coordination' && entry.operation === 'checkin';
      const isDecision = entry.kind === 'decision';

      // ── check-in gate mix (quiet band) ──
      if (isCheckin && quiet) {
        for (const [gate, count] of Object.entries(entry.gateCounts ?? {})) {
          if (typeof count !== 'number') continue;
          bump(checkinGates, gate, count);
          bump(totalsCheckinGates, gate, count);
        }
        if (typeof entry.dominantGate === 'string') {
          bump(checkinDominant, entry.dominantGate);
          bump(totalsCheckinDominant, entry.dominantGate);
        }
        if (typeof entry.reason === 'string') {
          bump(checkinReasons, entry.reason);
          bump(totalsCheckinReasons, entry.reason);
        }
      }

      if (isDecision && quiet && entry.reason === 'no-candidate') {
        rootNoCandidateRows += 1;
      }

      // ── AC1: attribute gate-open observations ──
      if (isDecision && entry.reason === 'idle-age-qualified') {
        if (quiet) rootQuietQualified += 1;
        else rootOtherQualified += 1;

        const horizon = item.t + attributionLookaheadMs;
        // First follow-up row (outcome decision or check-in) after this
        // observation; gate observations and pure-observation rows are
        // skipped (they are not what stopped the tick).
        let followUp: PlacedEntry | null = null;
        for (let j = i + 1; j < items.length; j += 1) {
          const candidate = items[j]!;
          if (candidate.t <= item.t) continue;
          if (candidate.t > horizon) break;
          if (candidate.entry.kind === 'coordination' && candidate.entry.operation === 'checkin') {
            followUp = candidate;
            break;
          }
          if (isOutcomeFollowUp(candidate.entry)) {
            followUp = candidate;
            break;
          }
        }
        // Dispatch-log launches inside the look-ahead; only the ones up to
        // (or without) the first follow-up row belong to THIS tick.
        let launched = false;
        for (const record of dispatchesByRoot.get(root) ?? []) {
          const t = epoch(record.dispatchedAt);
          if (t <= item.t) continue;
          if (t > horizon) break;
          if (followUp !== null && t > followUp.t) break;
          launched = true;
          break;
        }

        let outcome: GateOpenOutcome;
        if (launched) {
          outcome = 'dispatched';
        } else if (followUp === null) {
          outcome = 'unattributed';
        } else if (followUp.entry.kind === 'coordination') {
          outcome = 'offer-gated';
        } else {
          // Named outcomes keep stable labels; every other refusal reason
          // (review-queue-hold, dependency-blocked, …) stands under its own
          // name in the breakdown.
          outcome = followUp.entry.reason ?? 'unattributed';
        }
        if (outcome === 'offer-gated' && typeof followUp?.entry.dominantGate === 'string') {
          bump(offerGates, followUp.entry.dominantGate);
          bump(totalsOfferGates, followUp.entry.dominantGate);
        }
        bump(quiet ? outcomesQuiet : outcomesOther, outcome);
        if (quiet) bump(totalsOutcomesQuiet, outcome);
        else bump(totalsOutcomesOther, outcome);
      }

      // ── AC3: pause gaps ──
      const next = items[i + 1];
      if (next !== undefined && next.root === root) {
        const minutes = (next.t - item.t) / 60_000;
        if (minutes > pauseGapMinutes && hour !== null && inQuietBand(hour, band)) {
          pauseGaps.push({
            root,
            start: item.at,
            end: next.at,
            minutes: Math.round(minutes * 10) / 10,
            cooldownSuspect: item.entry.reason === 'no-candidate',
          });
          lostWindows.add(day);
          if (item.entry.reason === 'no-candidate') {
            cooldownSuspectGapsQuiet += 1;
          }
        }
      }
    }

    // ── dispatch join (per root) ──
    for (const record of dispatchesByRoot.get(root) ?? []) {
      const hour = hourOfDay(record.dispatchedAt);
      if (hour === null) continue;
      const quiet = inQuietBand(hour, band);
      if (quiet) {
        rootQuietDispatches += 1;
        bump(quietDispatchKinds, record.kind ?? '(unknown)');
        if (record.kind === 'scheduled') rootQuietScheduled += 1;
      } else {
        rootOtherDispatches += 1;
        if (record.kind === 'scheduled') rootOtherScheduled += 1;
      }
    }

    const summary: SupplyRootSummary = {
      root,
      samples: items.length,
      firstSample: first?.at ?? null,
      lastSample: last?.at ?? null,
      quietQualified: rootQuietQualified,
      otherQualified: rootOtherQualified,
      quietOutcomes: tally(outcomesQuiet),
      otherOutcomes: tally(outcomesOther),
      quietOfferGates: tally(offerGates),
      quietCheckinGates: tally(checkinGates),
      quietCheckinDominant: tally(checkinDominant),
      quietCheckinReasons: tally(checkinReasons),
      quietNoCandidateRows: rootNoCandidateRows,
      quietPauseGaps: pauseGaps,
      quietPauseGapMinutes: Math.round(pauseGaps.reduce((sum, g) => sum + g.minutes, 0) * 10) / 10,
      quietWindowsLost: lostWindows.size,
      quietWindowsSampled: sampledWindows.size,
      quietDispatches: rootQuietDispatches,
      otherDispatches: rootOtherDispatches,
      quietScheduledDispatches: rootQuietScheduled,
      otherScheduledDispatches: rootOtherScheduled,
      quietDispatchKinds: tally(quietDispatchKinds),
    };
    roots.push(summary);

    qualifiedQuiet += rootQuietQualified;
    qualifiedOther += rootOtherQualified;
    noCandidateRowsQuiet += rootNoCandidateRows;
    pauseGapsQuiet += pauseGaps.length;
    pauseGapMinutesQuiet += summary.quietPauseGapMinutes;
    quietWindowsLost += lostWindows.size;
    quietWindowsSampled += sampledWindows.size;
    quietDispatches += rootQuietDispatches;
    otherDispatches += rootOtherDispatches;
    quietScheduledDispatches += rootQuietScheduled;
    otherScheduledDispatches += rootOtherScheduled;
  }

  return {
    window: { from: windowFrom, to: windowTo, days: days.size },
    roots,
    totals: {
      qualifiedQuiet,
      qualifiedOther,
      outcomesQuiet: tally(totalsOutcomesQuiet),
      outcomesOther: tally(totalsOutcomesOther),
      offerGatesQuiet: tally(totalsOfferGates),
      checkinGatesQuiet: tally(totalsCheckinGates),
      checkinDominantQuiet: tally(totalsCheckinDominant),
      checkinReasonsQuiet: tally(totalsCheckinReasons),
      noCandidateRowsQuiet,
      pauseGapsQuiet,
      cooldownSuspectGapsQuiet,
      pauseGapMinutesQuiet: Math.round(pauseGapMinutesQuiet * 10) / 10,
      quietWindowsLost,
      quietWindowsSampled,
      quietDispatches,
      otherDispatches,
      quietScheduledDispatches,
      otherScheduledDispatches,
    },
  };
}

function reasonTable(rows: readonly ReasonCount[], header: string[]): string {
  if (rows.length === 0) return '_none_\n';
  const lines = [`| ${header.join(' | ')} |`, `|${header.map(() => '---').join('|')}|`];
  for (const row of rows) {
    lines.push(`| \`${row.reason}\` | ${row.count} |`);
  }
  return `${lines.join('\n')}\n`;
}

/** Render the R4 supply report as Markdown. */
export function formatQuietHourSupplyReport(report: QuietHourSupplyReport): string {
  const { window: win, roots, totals } = report;
  const lines: string[] = [];
  lines.push('# R4 quiet-hour supply report — gate-open attribution, cooldown and scheduled prompts');
  lines.push('');
  lines.push('Generated by `scripts/quiet-hour-supply-report.ts` (reducer:');
  lines.push('`packages/herdr/src/quiet-hour-supply-report.ts`) from the rolling downtime logs.');
  lines.push('');
  lines.push('## Window and coverage');
  lines.push('');
  lines.push(`- Samples: **${roots.reduce((s, r) => s + r.samples, 0)}** across ${roots.length} root(s), ${win.days} distinct UTC day(s).`);
  lines.push(`- Window: **${win.from ?? '—'}** → **${win.to ?? '—'}**.`);
  lines.push('');
  lines.push('| Root | Samples | First sample | Last sample | Qualified (quiet/other) |');
  lines.push('|---|---:|---|---|---:|');
  for (const r of roots) {
    lines.push(`| \`${r.root}\` | ${r.samples} | ${r.firstSample ?? '—'} | ${r.lastSample ?? '—'} | ${r.quietQualified}/${r.otherQualified} |`);
  }
  lines.push('');

  lines.push('## AC1 — What stopped the gate-open ticks (`idle-age-qualified` attribution)');
  lines.push('');
  lines.push(`- Quiet-band observations: **${totals.qualifiedQuiet}**; other bands: **${totals.qualifiedOther}**.`);
  lines.push('');
  if (totals.outcomesQuiet.length > 0 || totals.outcomesOther.length > 0) {
    lines.push(reasonTable(totals.outcomesQuiet, ['Outcome', 'Quiet']).trimEnd());
    lines.push('');
    lines.push('Other-band outcomes: ' + (totals.outcomesOther.length === 0
      ? '—'
      : totals.outcomesOther.map((r) => `\`${r.reason}\` ${r.count}`).join(', ')) + '.');
  } else {
    lines.push('_No qualified observations in the window._');
  }
  lines.push('');
  lines.push('### Offer-window gate mix (quiet-band check-ins)');
  lines.push('');
  if (totals.checkinGatesQuiet.length > 0) {
    lines.push(reasonTable(totals.checkinGatesQuiet, ['Check-in gate', 'Rejected candidates']).trimEnd());
  } else {
    lines.push('_No quiet-band check-ins with gate counts in the window._');
  }
  lines.push('');
  if (totals.checkinReasonsQuiet.length > 0) {
    lines.push(`Check-in outcomes: ${totals.checkinReasonsQuiet.map((r) => `\`${r.reason}\` ${r.count}`).join(', ')}. Dominant gate: ${totals.checkinDominantQuiet.map((r) => `\`${r.reason}\` ${r.count}`).join(', ') || '—'}.`);
  }
  if (totals.offerGatesQuiet.length > 0) {
    lines.push('');
    lines.push(`Dominant gate of the \`offer-gated\` outcomes: ${totals.offerGatesQuiet.map((r) => `\`${r.reason}\` ${r.count}`).join(', ')}.`);
  }
  lines.push('');

  lines.push('## AC3 — No-candidate cooldown');
  lines.push('');
  lines.push(`- Quiet-band \`no-candidate\` decision rows: **${totals.noCandidateRowsQuiet}**.`);
  lines.push(`- Pause gaps (≥ threshold, starting in the quiet band): **${totals.pauseGapsQuiet}** (${totals.cooldownSuspectGapsQuiet} preceded by a \`no-candidate\` row — the cooldown arm), **${totals.pauseGapMinutesQuiet}** minutes in total.`);
  lines.push(`- Quiet windows observed: **${totals.quietWindowsSampled}**; quiet windows carrying ≥1 pause gap (lost): **${totals.quietWindowsLost}**.`);
  const gapRows = roots.flatMap((r) => r.quietPauseGaps);
  if (gapRows.length > 0) {
    lines.push('');
    lines.push('| Root | Gap start | Gap end | Minutes | Cooldown-suspect |');
    lines.push('|---|---|---|---:|---|');
    for (const g of gapRows) {
      lines.push(`| \`${g.root}\` | ${g.start} | ${g.end} | ${g.minutes} | ${g.cooldownSuspect ? 'yes' : 'no'} |`);
    }
  }
  lines.push('');

  lines.push('## AC3/AC4 — Scheduled prompts and dispatch baseline');
  lines.push('');
  lines.push(`- Scheduled-prompts dispatches — quiet band: **${totals.quietScheduledDispatches}**, other bands: **${totals.otherScheduledDispatches}**.`);
  lines.push(`- All-kind dispatches — quiet band: **${totals.quietDispatches}**, other bands: **${totals.otherDispatches}** (the AC4 baseline R5 re-runs against).`);
  const kindTotals = new Map<string, number>();
  for (const r of roots) {
    for (const k of r.quietDispatchKinds) bump(kindTotals, k.reason, k.count);
  }
  if (kindTotals.size > 0) {
    lines.push('');
    lines.push('Quiet-band dispatch kind mix:');
    lines.push('');
    lines.push(reasonTable(tally(kindTotals), ['Dispatch kind', 'Count']).trimEnd());
  }
  lines.push('');
  lines.push('| Root | Quiet dispatches | Other dispatches | Quiet scheduled | Other scheduled |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const r of roots) {
    lines.push(`| \`${r.root}\` | ${r.quietDispatches} | ${r.otherDispatches} | ${r.quietScheduledDispatches} | ${r.otherScheduledDispatches} |`);
  }
  lines.push('');
  return lines.join('\n');
}