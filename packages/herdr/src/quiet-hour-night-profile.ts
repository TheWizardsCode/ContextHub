/**
 * packages/herdr/src/quiet-hour-night-profile.ts — R2 unattended night-only
 * downtime profile evaluation (WL-0MXP2AL3G00682F8, child of epic
 * WL-0MXP29HVV009D883).
 *
 * R1 (`quiet-hour-gate-report.ts`) measured WHEN the idle gate is open and
 * concluded the night-time binding constraint is supply, not the 60 s idle
 * gate and not the CPU gate. R4 (`quiet-hour-supply-report.ts`) attributed the
 * gate-open ticks and found the offer window gated by `producer-review`. R5
 * (`quiet-hour-lever-validation.ts`) pre-declared a success threshold and a
 * rollback contract for every candidate lever.
 *
 * R2 asks the remaining question: is a schedule profile (a night-only override
 * of any downtime knob) warranted at all? This reducer answers it from the
 * EXISTING decision-log fields only — no new runtime metric, no dispatch-tick
 * change, no schedule-profile mechanism:
 *
 *   AC1 — per candidate knob, the quiet-band blocks attributable to it and the
 *         quiet samples the candidate change would actually admit or relieve
 *         (the "opportunity" count), plus the 30 s idle-threshold exposure
 *         (quiet samples with a free slot whose proxy idle age sits in
 *         [30 s, 60 s) — the returning-interactive-session window).
 *   AC3 — a knob is `warranted` only when BOTH pre-declared bars are cleared:
 *         its attributable quiet blocks are ≥ 10 % of quiet decision samples
 *         and the opportunity count is ≥ 30 samples (the same ≥ 10 % bar and
 *         30-sample comparability floor R5 uses). Otherwise it is
 *         `not-warranted`. The overall decision is `warranted` iff any knob is.
 *   AC4 — each knob's documented rollback value comes from the source default
 *         constant (never a hand-copied literal) and its rollback action from
 *         the shared `LEVER_CATALOGUE`.
 *
 * Pure and total: entries without a parseable `at` are ignored and every count
 * is derived from the input arrays alone. Off-log: never runs in a dispatch
 * tick, never spawns `wl`, never writes to the coordination dir.
 */

import {
  DEFAULT_DOWNTIME_AUDIT_BATCH_MAX,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE,
  DOWNTIME_NO_CANDIDATE_COOLDOWN_FLOOR_MS,
  DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS,
  DOWNTIME_AUDIT_MIN_FREE_SLOTS,
  DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS,
} from './downtime-worker.constants.js';
import { DEFAULT_DOWNTIME_CPU_GATE_PERCENT } from './host-cpu.js';
import { DEFAULT_HOST_BUDGET_CONFIG } from './host-dispatch-budget.js';
import { leverById } from './quiet-hour-lever-validation.js';
import {
  hourOfDay,
  inQuietBand,
  type QuietHourGateOptions,
  type ReasonCount,
  type RootedCoordinationEntry,
} from './quiet-hour-gate-report.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';

export { parseCoordinationLogText, parseDispatchLogText } from './quiet-hour-gate-report.js';
export type { RootedCoordinationEntry };

/**
 * The idle threshold the night-only candidate would relax to (30 s), against
 * the 60 s default (`DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS`).
 */
export const NIGHT_PROFILE_RELAXED_IDLE_THRESHOLD_MS = 30_000;

/**
 * Pre-declared bar 1: a knob's attributable quiet blocks must be at least 10 %
 * of quiet decision samples (the same ≥ 10 % bar as R5's lever threshold).
 */
export const NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR = 0.1;

/**
 * Pre-declared bar 2: at least 30 quiet samples must actually be admitted or
 * relieved by the candidate change (the same ≥ 30-sample comparability floor
 * R5 uses for a comparable window).
 */
export const NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES = 30;

/** The decision-log fields this reducer reads beyond the base entry shape. */
export interface NightProfileLogEntry extends CoordinationLogEntry {
  leafAuditScope?: string;
  leafAuditImmediate?: boolean;
  hostCpuPercent?: number;
  skippedTier?: string;
}

/** One candidate knob from the R2 brief. */
export interface NightProfileKnobSpec {
  /** Lever id in the shared `LEVER_CATALOGUE`. */
  id: string;
  /** Human-readable candidate change from the R2 brief. */
  candidateChange: string;
}

/** The six candidate knobs from the R2 brief (candidate only). */
export const NIGHT_PROFILE_KNOBS: readonly NightProfileKnobSpec[] = [
  {
    id: 'idle-threshold',
    candidateChange: 'downtimeIdleThresholdMs 60000 → 30000 (night only)',
  },
  {
    id: 'leaf-audit-immediate',
    candidateChange: 'downtimeLeafAuditImmediate false → true',
  },
  {
    id: 'audit-batch-max',
    candidateChange: 'downtimeAuditBatchMax 2 → 3–5',
  },
  {
    id: 'no-candidate-cooldown',
    candidateChange: 'downtimeNoCandidateCooldownMs 3600000 → 300000 (floor 60000)',
  },
  {
    id: 'night-audit-cap',
    candidateChange: 'host audit cap maxAudit 1 → >1 overnight',
  },
  {
    id: 'cpu-gate-percent',
    candidateChange: 'downtimeCpuGatePercent 75 → relaxed overnight',
  },
];

/** One documented rollback constant (AC4). */
export interface NightProfileRollbackConstant {
  knobId: string;
  /** The named source constant / config key restored by the rollback. */
  constant: string;
  /** The default value, read from the source constant (never a literal copy). */
  value: string;
  /** Where the default lives. */
  source: string;
}

/** The six rollback values AC4 asks to be documented (60 s, false, 2, 3 600 000, audit 1, 75 %). */
export const NIGHT_PROFILE_ROLLBACK_VALUES: readonly NightProfileRollbackConstant[] = [
  {
    knobId: 'idle-threshold',
    constant: 'DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS',
    value: `${DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS} (${DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS / 1000} s)`,
    source: 'packages/herdr/src/downtime-worker.constants.ts',
  },
  {
    knobId: 'leaf-audit-immediate',
    constant: 'DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE',
    value: String(DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE),
    source: 'packages/herdr/src/downtime-worker.constants.ts',
  },
  {
    knobId: 'audit-batch-max',
    constant: 'DEFAULT_DOWNTIME_AUDIT_BATCH_MAX',
    value: String(DEFAULT_DOWNTIME_AUDIT_BATCH_MAX),
    source: 'packages/herdr/src/downtime-worker.constants.ts',
  },
  {
    knobId: 'no-candidate-cooldown',
    constant: 'DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS',
    value: `${DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS} (floor ${DOWNTIME_NO_CANDIDATE_COOLDOWN_FLOOR_MS})`,
    source: 'packages/herdr/src/downtime-worker.constants.ts',
  },
  {
    knobId: 'night-audit-cap',
    constant: 'DEFAULT_HOST_BUDGET_CONFIG.audit (budget.json maxAudit)',
    value: String(DEFAULT_HOST_BUDGET_CONFIG.audit),
    source: 'packages/herdr/src/host-dispatch-budget.ts',
  },
  {
    knobId: 'cpu-gate-percent',
    constant: 'DEFAULT_DOWNTIME_CPU_GATE_PERCENT',
    value: String(DEFAULT_DOWNTIME_CPU_GATE_PERCENT),
    source: 'packages/herdr/src/host-cpu.ts',
  },
];

/** R2-specific options on top of the shared R1 gate options. */
export interface QuietHourNightProfileOptions extends QuietHourGateOptions {
  /** A gap between consecutive decision samples longer than this many minutes is a pause. Default 30. */
  pauseGapMinutes?: number;
  /** Timestamp recorded in the report (set by the CLI; default none). */
  generatedAt?: string;
}

/** Validate the R2-only numeric options (positive, finite). */
export function parseNightProfileOptions(options: { pauseGapMinutes?: number } = {}): {
  pauseGapMinutes: number;
} {
  const pauseGapMinutes = options.pauseGapMinutes ?? 30;
  if (!Number.isFinite(pauseGapMinutes) || pauseGapMinutes <= 0) {
    throw new Error(`pauseGapMinutes must be a positive finite number (got ${pauseGapMinutes})`);
  }
  return { pauseGapMinutes };
}

export type NightProfileVerdict = 'warranted' | 'not-warranted';

/** Per-knob evidence row (AC1) with its rollback contract (AC4) and verdict (AC3). */
export interface NightProfileKnobEvidence {
  id: string;
  configKey: string;
  candidateChange: string;
  /** Documented default from the shared `LEVER_CATALOGUE`. */
  documentedDefault: string;
  /** Rollback action from the shared `LEVER_CATALOGUE`. */
  rollbackAction: string;
  /** Quiet-band decision rows attributable to this knob's block. */
  quietBlocksAttributable: number;
  /** `quietBlocksAttributable / quietDecisionSamples`, or null with no samples. */
  quietBlockShare: number | null;
  /** Quiet samples the candidate change would actually admit or relieve. */
  opportunitySamples: number;
  verdict: NightProfileVerdict;
  /** Names the unmet condition(s) when `not-warranted`. */
  verdictReason: string;
}

/** The 30 s idle-threshold exposure over returning interactive sessions (AC1). */
export interface IdleThresholdExposure {
  /** Quiet samples with a free slot whose proxy idle age sits in [30 s, 60 s). */
  samples: number;
  /** `samples / quietDecisionSamples`, or null with no quiet samples. */
  share: number | null;
}

/** The full R2 night-profile evaluation report. */
export interface QuietHourNightProfileReport {
  generatedAt?: string;
  hostName?: string;
  quietStartHour: number;
  quietEndHour: number;
  window: {
    from: string | null;
    to: string | null;
    /** Distinct UTC days the kept decision samples span. */
    days: number;
  };
  hosts: string[];
  quietDecisionSamples: number;
  quietNoDispatchSamples: number;
  quietReasons: ReasonCount[];
  idleThresholdExposure: IdleThresholdExposure;
  knobs: NightProfileKnobEvidence[];
  decision: NightProfileVerdict;
  rollbackValues: NightProfileRollbackConstant[];
}

function epoch(at: string | undefined): number {
  if (typeof at !== 'string') return Number.NaN;
  const t = Date.parse(at);
  return Number.isNaN(t) ? Number.NaN : t;
}

function tally(map: Map<string, number>): ReasonCount[] {
  return [...map.entries()]
    .map(([reason, count]) => ({ reason, count }))
    .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

interface PlacedDecision {
  root: string;
  entry: NightProfileLogEntry;
  t: number;
  at: string;
}

/** True when the row's gate evidence sits in the leaf-audit band (1 free slot, below the parent minimum). */
function inLeafAuditBand(entry: NightProfileLogEntry): boolean {
  const met = entry.thresholdMetCount;
  const required = entry.requiredFreeSlots;
  return (
    typeof met === 'number' &&
    typeof required === 'number' &&
    met >= DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS &&
    met < required
  );
}

/** True when the row is an audit-cap refusal (audit tier budget skip or host audit budget saturation). */
function isAuditTierSkip(entry: NightProfileLogEntry): boolean {
  return entry.reason === 'audit-tier-budget-skipped';
}

function isAuditBudgetSaturated(entry: NightProfileLogEntry): boolean {
  return entry.reason === 'audit-budget-saturated';
}

/** True when the row's budget evidence shows the host audit cap fully consumed. */
function isAtAuditBudgetCap(entry: NightProfileLogEntry): boolean {
  const budget = entry.budget;
  return (
    budget !== undefined &&
    typeof budget.live === 'number' &&
    typeof budget.max === 'number' &&
    budget.live >= budget.max
  );
}

interface KnobCounts {
  blocks: number;
  opportunity: number;
}

/**
 * Reduce quiet-band decision samples into the R2 night-profile evaluation
 * report.
 */
export function reduceQuietHourNightProfileReport(input: {
  records: readonly RootedCoordinationEntry[];
} & QuietHourNightProfileOptions): QuietHourNightProfileReport {
  const { quietStartHour = 0, quietEndHour = 7, hostName, from, to } = input;
  const { pauseGapMinutes } = parseNightProfileOptions(input);
  const band = { startHour: quietStartHour, endHour: quietEndHour };
  const fromT = from !== undefined ? Date.parse(from) : Number.NaN;
  const toT = to !== undefined ? Date.parse(to) : Number.NaN;
  const relaxedThresholdSeconds = NIGHT_PROFILE_RELAXED_IDLE_THRESHOLD_MS / 1000;
  const defaultThresholdSeconds = DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS / 1000;

  // ── place every decision sample on the time axis (host/window filters applied) ──
  const all: PlacedDecision[] = [];
  const hosts = new Set<string>();
  for (const { root, entry } of input.records) {
    const e = entry as NightProfileLogEntry;
    if (e.kind !== 'decision') continue;
    if (hostName !== undefined && e.hostName !== undefined && e.hostName !== hostName) continue;
    const t = epoch(e.at);
    if (Number.isNaN(t)) continue;
    if (!Number.isNaN(fromT) && t < fromT) continue;
    if (!Number.isNaN(toT) && t >= toT) continue;
    if (typeof e.hostName === 'string') hosts.add(e.hostName);
    all.push({ root, entry: e, t, at: e.at as string });
  }
  all.sort((a, b) => a.t - b.t || a.root.localeCompare(b.root));
  const quiet = all.filter((row) => {
    const hour = hourOfDay(row.at);
    return hour !== null && inQuietBand(hour, band);
  });

  const reasonMap = new Map<string, number>();
  for (const row of quiet) {
    const reason = row.entry.reason ?? 'unclassified';
    reasonMap.set(reason, (reasonMap.get(reason) ?? 0) + 1);
  }

  // ── per-knob attribution from the existing decision-log fields ──
  const counts: Record<string, KnobCounts> = {
    'idle-threshold': { blocks: 0, opportunity: 0 },
    'leaf-audit-immediate': { blocks: 0, opportunity: 0 },
    'audit-batch-max': { blocks: 0, opportunity: 0 },
    'no-candidate-cooldown': { blocks: 0, opportunity: 0 },
    'night-audit-cap': { blocks: 0, opportunity: 0 },
    'cpu-gate-percent': { blocks: 0, opportunity: 0 },
  };

  for (const row of quiet) {
    const e = row.entry;
    // idle-threshold: pending ticks + the 30 s proxy-idle admission band.
    if (e.reason === 'idle-age-pending') counts['idle-threshold']!.blocks += 1;
    if (
      typeof e.localIdleSeconds === 'number' &&
      typeof e.freeSlots === 'number' &&
      e.freeSlots >= 1 &&
      e.localIdleSeconds >= relaxedThresholdSeconds &&
      e.localIdleSeconds < defaultThresholdSeconds
    ) {
      counts['idle-threshold']!.opportunity += 1;
    }
    // leaf-audit-immediate: the leaf band (empty when requiredFreeSlots === 1).
    if (
      inLeafAuditBand(e) ||
      e.leafAuditScope === 'leaf' ||
      e.reason === 'leaf-audit-admission'
    ) {
      counts['leaf-audit-immediate']!.blocks += 1;
      counts['leaf-audit-immediate']!.opportunity += 1;
    }
    // audit-batch-max: audit-tier skips + batch-cap signals; an opportunity only
    // when the tick had enough free slots for an audit (>= the parent minimum)
    // or a batch actually ended on its cap.
    if (isAuditTierSkip(e)) counts['audit-batch-max']!.blocks += 1;
    if (
      e.auditBatchEndReason === 'cap' ||
      (isAuditTierSkip(e) &&
        typeof e.freeSlots === 'number' &&
        e.freeSlots >= DOWNTIME_AUDIT_MIN_FREE_SLOTS)
    ) {
      counts['audit-batch-max']!.opportunity += 1;
    }
    // night-audit-cap: host audit budget saturation + the budget evidence.
    if (isAuditBudgetSaturated(e)) {
      counts['night-audit-cap']!.blocks += 1;
      if (isAtAuditBudgetCap(e)) counts['night-audit-cap']!.opportunity += 1;
    }
    // cpu-gate-percent: CPU-gate refusals + samples at/above the documented default.
    if (e.reason === 'cpu-saturated') counts['cpu-gate-percent']!.blocks += 1;
    if (
      typeof e.hostCpuPercent === 'number' &&
      e.hostCpuPercent >= DEFAULT_DOWNTIME_CPU_GATE_PERCENT
    ) {
      counts['cpu-gate-percent']!.opportunity += 1;
    }
    // no-candidate-cooldown: no-candidate refusals (the cooldown arm).
    if (e.reason === 'no-candidate') counts['no-candidate-cooldown']!.blocks += 1;
  }

  // no-candidate-cooldown opportunity: quiet pause gaps preceded by a
  // no-candidate row (the cooldown arm swallowed the window).
  const byRoot = new Map<string, PlacedDecision[]>();
  for (const row of all) {
    const list = byRoot.get(row.root);
    if (list === undefined) byRoot.set(row.root, [row]);
    else list.push(row);
  }
  for (const list of byRoot.values()) {
    list.sort((a, b) => a.t - b.t);
    for (let i = 1; i < list.length; i += 1) {
      const prev = list[i - 1]!;
      const next = list[i]!;
      const prevHour = hourOfDay(prev.at);
      if (prevHour === null || !inQuietBand(prevHour, band)) continue;
      if (prev.entry.reason !== 'no-candidate') continue;
      const gapMinutes = (next.t - prev.t) / 60_000;
      if (gapMinutes >= pauseGapMinutes) counts['no-candidate-cooldown']!.opportunity += 1;
    }
  }

  // ── verdicts (pre-declared rule) ──
  const quietDecisionSamples = quiet.length;
  const quietNoDispatchSamples = quiet.filter((row) => row.entry.reason !== 'dispatched').length;
  const shareOf = (blocks: number): number | null =>
    quietDecisionSamples > 0 ? blocks / quietDecisionSamples : null;

  const knobs: NightProfileKnobEvidence[] = NIGHT_PROFILE_KNOBS.map((spec) => {
    const lever = leverById(spec.id);
    const c = counts[spec.id] ?? { blocks: 0, opportunity: 0 };
    const share = shareOf(c.blocks);
    const shareMet = share !== null && share >= NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR;
    const opportunityMet = c.opportunity >= NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES;
    let verdict: NightProfileVerdict;
    let verdictReason: string;
    if (shareMet && opportunityMet) {
      verdict = 'warranted';
      verdictReason = `attributable quiet blocks ${(share * 100).toFixed(1)}% ≥ ${(NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR * 100).toFixed(0)}% and ${c.opportunity} opportunity samples ≥ ${NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES}`;
    } else {
      verdict = 'not-warranted';
      const unmet: string[] = [];
      if (!shareMet) {
        unmet.push(
          share === null
            ? 'no quiet decision samples'
            : `attributable quiet blocks ${(share * 100).toFixed(1)}% < ${(NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR * 100).toFixed(0)}%`,
        );
      }
      if (!opportunityMet) {
        unmet.push(
          `${c.opportunity} opportunity samples < ${NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES}`,
        );
      }
      verdictReason = unmet.join('; ');
    }
    return {
      id: spec.id,
      configKey: lever?.configKey ?? '',
      candidateChange: spec.candidateChange,
      documentedDefault: lever?.documentedDefault ?? '',
      rollbackAction: lever?.rollbackAction ?? '',
      quietBlocksAttributable: c.blocks,
      quietBlockShare: share,
      opportunitySamples: c.opportunity,
      verdict,
      verdictReason,
    };
  });

  const days = new Set(all.map((row) => row.at.slice(0, 10))).size;

  return {
    ...(input.generatedAt !== undefined ? { generatedAt: input.generatedAt } : {}),
    ...(hostName !== undefined ? { hostName } : {}),
    quietStartHour,
    quietEndHour,
    window: {
      from: all.length > 0 ? all[0]!.at : null,
      to: all.length > 0 ? all[all.length - 1]!.at : null,
      days,
    },
    hosts: [...hosts].sort(),
    quietDecisionSamples,
    quietNoDispatchSamples,
    quietReasons: tally(reasonMap),
    idleThresholdExposure: {
      samples: counts['idle-threshold']!.opportunity,
      share: shareOf(counts['idle-threshold']!.opportunity),
    },
    knobs,
    decision: knobs.some((k) => k.verdict === 'warranted') ? 'warranted' : 'not-warranted',
    rollbackValues: [...NIGHT_PROFILE_ROLLBACK_VALUES],
  };
}

function escapeCell(text: string): string {
  return text.replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

function pct(share: number | null): string {
  return share === null ? '—' : `${(share * 100).toFixed(1)}%`;
}

/** Render the R2 night-profile evaluation report as Markdown. */
export function formatQuietHourNightProfileReport(report: QuietHourNightProfileReport): string {
  const lines: string[] = [];
  lines.push('# R2 quiet-hour night-profile evaluation');
  lines.push('');
  lines.push('Generated by `scripts/quiet-hour-night-profile-report.ts` (reducer:');
  lines.push('`packages/herdr/src/quiet-hour-night-profile.ts`) from the rolling downtime logs.');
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
    `- Window: ${report.window.from ?? '—'} → ${report.window.to ?? '—'} (${report.window.days} distinct UTC day(s))`,
  );
  lines.push(
    `- Quiet band: ${String(report.quietStartHour).padStart(2, '0')}:00–${String(report.quietEndHour).padStart(2, '0')}:00 UTC`,
  );
  lines.push(
    `- Quiet-band decision samples: **${report.quietDecisionSamples}** (no-dispatch **${report.quietNoDispatchSamples}**)`,
  );
  lines.push('');

  lines.push('## Quiet-band no-dispatch reasons');
  lines.push('');
  lines.push('| Reason | Count |');
  lines.push('|---|---:|');
  for (const row of report.quietReasons) {
    lines.push(`| \`${row.reason}\` | ${row.count} |`);
  }
  lines.push('');

  lines.push('## Per-knob evidence');
  lines.push('');
  lines.push(
    `Pre-declared warrant rule: a knob is **warranted** only when its attributable quiet blocks are ≥ ${(NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR * 100).toFixed(0)}% of quiet decision samples **and** its opportunity count is ≥ ${NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES} samples; otherwise **not-warranted**.`,
  );
  lines.push('');
  lines.push(
    '| Knob | Config key | Candidate change | Quiet blocks attributable | Share of quiet decisions | Opportunity samples | Verdict | Why |',
  );
  lines.push('|---|---|---|---:|---:|---:|---|---|');
  for (const k of report.knobs) {
    lines.push(
      `| \`${k.id}\` | \`${escapeCell(k.configKey)}\` | ${escapeCell(k.candidateChange)} | ${k.quietBlocksAttributable} | ${pct(k.quietBlockShare)} | ${k.opportunitySamples} | **${k.verdict}** | ${escapeCell(k.verdictReason)} |`,
    );
  }
  lines.push('');

  lines.push('### Idle-threshold interruption exposure (30 s)');
  lines.push('');
  lines.push(
    `Quiet samples with ≥ 1 free slot and a proxy idle age in [30 s, 60 s): **${report.idleThresholdExposure.samples}** (${pct(report.idleThresholdExposure.share)} of quiet decisions) — the returning-interactive-session window a 30 s threshold would admit a dispatch into.`,
  );
  lines.push('');

  lines.push('## Rollback values');
  lines.push('');
  lines.push('| Knob | Constant / key | Default (rollback) value | Source |');
  lines.push('|---|---|---|---|');
  for (const r of report.rollbackValues) {
    lines.push(
      `| \`${r.knobId}\` | \`${escapeCell(r.constant)}\` | ${escapeCell(r.value)} | \`${escapeCell(r.source)}\` |`,
    );
  }
  lines.push('');

  lines.push('## Decision');
  lines.push('');
  lines.push(
    report.decision === 'warranted'
      ? '**WARRANTED** — at least one knob cleared both pre-declared bars.'
      : '**NOT WARRANTED** — no knob cleared both pre-declared bars; keep the documented defaults and add no schedule profile.',
  );
  lines.push('');

  return lines.join('\n');
}
