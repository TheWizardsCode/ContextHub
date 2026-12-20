/**
 * packages/herdr/src/quiet-hour-lever-validation.test.ts — unit tests for the
 * R5 before/after lever validation reduction (WL-0MXP2ANE4009UY08, child of
 * epic WL-0MXP29HVV009D883 AC1–AC3).
 *
 * The reducer answers three questions from the existing decision/dispatch logs
 * alone (no new metrics):
 *   1. What was the baseline hourly slot occupancy + quiet-hour dispatch and
 *      no-dispatch reason mix over a named window and host?
 *   2. Which success thresholds and rollback triggers were declared in
 *      advance for each candidate lever?
 *   3. For each applied lever, does a comparable after window clear the
 *      threshold (keep) or fail it (rollback)?
 *
 * Every fixture is an inline log record: the reducer is a pure leaf that never
 * touches the filesystem, the dispatch loop or the coordination dir, so the
 * suite is deterministic and offline (same convention as
 * `quiet-hour-gate-report.test.ts`).
 */

import { describe, it, expect } from 'vitest';
import {
  classifySlotOccupancy,
  LEVER_CATALOGUE,
  leverById,
  reduceQuietHourLeverValidationReport,
  formatQuietHourLeverValidationReport,
  type LeverLogEntry,
} from './quiet-hour-lever-validation.js';
import type { RootedCoordinationEntry, QuietHourDispatchRecord } from './quiet-hour-gate-report.js';

function decision(at: string, extra: Partial<LeverLogEntry> = {}): LeverLogEntry {
  return {
    kind: 'decision',
    operation: 'no-dispatch',
    reason: 'idle-age-qualified',
    hostName: 'host-a',
    freeSlots: 2,
    totalSlots: 2,
    requiredFreeSlots: 1,
    thresholdMetCount: 1,
    at,
    ...extra,
  };
}

function rooted(root: string, entry: LeverLogEntry): RootedCoordinationEntry {
  return { root, entry };
}

function dispatch(
  root: string,
  dispatchedAt: string,
  extra: Partial<QuietHourDispatchRecord> = {},
): QuietHourDispatchRecord {
  return { root, kind: 'implement', hostName: 'host-a', dispatchedAt, ...extra };
}

const DAY_MS = 86_400_000;

/**
 * `count` quiet-band (02:00–03:xx UTC) samples spread over `days` days, so a
 * window's observed span is (days - 1) days plus the per-day offsets.
 */
function quietSeries(
  startIso: string,
  days: number,
  perDay: number,
  make: (at: string, day: number, index: number) => LeverLogEntry,
): LeverLogEntry[] {
  const start = Date.parse(startIso);
  const out: LeverLogEntry[] = [];
  for (let d = 0; d < days; d += 1) {
    for (let i = 0; i < perDay; i += 1) {
      const at = new Date(start + d * DAY_MS + 2 * 3_600_000 + i * 60_000).toISOString();
      out.push(make(at, d, i));
    }
  }
  return out;
}

const BASE_FROM = '2026-12-01T00:00:00.000Z';
const BASE_TO = '2026-12-05T00:00:00.000Z';
const AFTER_FROM = '2026-12-05T00:00:00.000Z';
const AFTER_TO = '2026-12-09T00:00:00.000Z';

function baselineWindow() {
  return { from: BASE_FROM, to: BASE_TO };
}
function afterWindow() {
  return { from: AFTER_FROM, to: AFTER_TO };
}

function dispatchSeries(startIso: string, count: number): QuietHourDispatchRecord[] {
  const start = Date.parse(startIso);
  return Array.from({ length: count }, (_, i) =>
    dispatch('R', new Date(start + 2 * 3_600_000 + i * 60_000).toISOString()),
  );
}

// ── occupancy classification ─────────────────────────────────────────

describe('classifySlotOccupancy', () => {
  it('maps busy slots from freeSlots/totalSlots to idle / one-slot / two-slot', () => {
    expect(classifySlotOccupancy({ freeSlots: 2, totalSlots: 2 })).toBe('idle');
    expect(classifySlotOccupancy({ freeSlots: 1, totalSlots: 2 })).toBe('one-slot');
    expect(classifySlotOccupancy({ freeSlots: 0, totalSlots: 2 })).toBe('two-slot');
    expect(classifySlotOccupancy({ freeSlots: 0, totalSlots: 3 })).toBe('multi-slot');
  });

  it('returns unknown for missing, non-finite or impossible slot counts', () => {
    expect(classifySlotOccupancy({})).toBe('unknown');
    expect(classifySlotOccupancy({ freeSlots: 1 })).toBe('unknown');
    expect(classifySlotOccupancy({ freeSlots: Number.NaN, totalSlots: 2 })).toBe('unknown');
    expect(classifySlotOccupancy({ freeSlots: 3, totalSlots: 2 })).toBe('unknown');
    expect(classifySlotOccupancy({ freeSlots: 0, totalSlots: 0 })).toBe('unknown');
  });
});

// ── baseline report (AC1) ────────────────────────────────────────────

describe('reduceQuietHourLeverValidationReport — baseline capture', () => {
  it('captures hourly occupancy, hosts, quiet dispatch counts and no-dispatch reason mix', () => {
    const report = reduceQuietHourLeverValidationReport({
      records: [
        rooted('R', decision('2026-12-02T02:15:00.000Z', { freeSlots: 2, reason: 'idle-age-pending' })),
        rooted('R', decision('2026-12-02T02:20:00.000Z', { freeSlots: 1 })),
        rooted('R', decision('2026-12-02T10:05:00.000Z', { freeSlots: 0, reason: 'cpu-saturated' })),
      ],
      dispatches: [
        dispatch('R', '2026-12-02T02:30:00.000Z'),
        dispatch('R', '2026-12-02T06:30:00.000Z', { kind: 'scheduled' }),
        dispatch('R', '2026-12-02T11:00:00.000Z'),
      ],
      baseline: baselineWindow(),
      generatedAt: '2026-12-19T12:00:00.000Z',
    });

    expect(report.hosts).toEqual(['host-a']);
    expect(report.baseline.decisionSamples).toBe(3);
    expect(report.baseline.dispatchEvents).toBe(3);
    expect(report.baseline.window).toMatchObject({
      from: '2026-12-02T02:15:00.000Z',
      to: '2026-12-02T10:05:00.000Z',
    });

    // hourly occupancy includes the daytime hour and the quiet hour
    const hour2 = report.baseline.hourlyOccupancy[2]!;
    expect(hour2).toMatchObject({ hour: 2, samples: 2, idle: 1, oneSlot: 1, twoSlot: 0, unknown: 0 });
    const hour10 = report.baseline.hourlyOccupancy[10]!;
    expect(hour10).toMatchObject({ hour: 10, samples: 1, twoSlot: 1 });
    expect(report.baseline.totalOccupancy).toEqual({
      idle: 1,
      oneSlot: 1,
      twoSlot: 1,
      multiSlot: 0,
      unknown: 0,
    });

    // quiet band is 00:00–07:00 UTC; the 11:00 dispatch is outside it
    expect(report.baseline.quiet.decisionSamples).toBe(2);
    expect(report.baseline.quiet.noDispatchSamples).toBe(2);
    expect(report.baseline.quiet.dispatchEvents).toBe(2);
    expect(report.baseline.quiet.scheduledDispatches).toBe(1);
    expect(report.baseline.quiet.reasons).toEqual([
      { reason: 'idle-age-pending', count: 1 },
      { reason: 'idle-age-qualified', count: 1 },
    ]);
    expect(report.baseline.quiet.occupancy).toEqual({
      idle: 1,
      oneSlot: 1,
      twoSlot: 0,
      multiSlot: 0,
      unknown: 0,
    });
    expect(report.after).toBeNull();
    expect(report.comparison.implementedLevers).toEqual([]);
    expect(report.comparison.verdicts).toEqual([]);
    expect(report.comparison.overall).toBe('keep');
    expect(report.comparison.summary.toLowerCase()).toContain('no lever implemented');
  });

  it('filters by host and window (from inclusive, to exclusive) and names the observed hosts', () => {
    const report = reduceQuietHourLeverValidationReport({
      records: [
        rooted('R', decision('2026-12-01T00:00:00.000Z')), // inclusive lower bound
        rooted('R', decision('2026-12-02T02:00:00.000Z')),
        rooted('R', decision('2026-12-02T03:00:00.000Z', { hostName: 'host-b', reason: 'wl-error' })),
        rooted('R', decision('2026-12-05T00:00:00.000Z')), // exclusive upper bound
      ],
      dispatches: [
        dispatch('R', '2026-12-02T02:30:00.000Z'),
        dispatch('R', '2026-12-05T00:00:00.000Z', { hostName: 'host-a' }),
        dispatch('R', '2026-12-02T05:00:00.000Z', { hostName: 'host-b' }),
      ],
      hostName: 'host-a',
      baseline: baselineWindow(),
    });

    expect(report.baseline.decisionSamples).toBe(2);
    expect(report.baseline.dispatchEvents).toBe(1);
    expect(report.baseline.quiet.decisionSamples).toBe(2);
    expect(report.baseline.quiet.reasons.every((r) => r.reason !== 'wl-error')).toBe(true);
    expect(report.hosts).toEqual(['host-a']);
    expect(report.baseline.window).toMatchObject({
      from: '2026-12-01T00:00:00.000Z',
      to: '2026-12-02T02:00:00.000Z',
    });
  });

  it('extracts the existing evidence fields: skippedTier, budget, hostCpuPercent, localIdleSeconds', () => {
    const report = reduceQuietHourLeverValidationReport({
      records: [
        rooted('R', decision('2026-12-02T02:01:00.000Z', {
          skippedTier: 'audit',
          budget: { live: 1, max: 1 },
          hostCpuPercent: 90,
          localIdleSeconds: 65,
        })),
        rooted('R', decision('2026-12-02T02:02:00.000Z', {
          skippedTier: 'audit',
          budget: { live: 0, max: 1 },
          hostCpuPercent: 80,
          localIdleSeconds: 75,
        })),
        rooted('R', decision('2026-12-02T02:03:00.000Z', {
          budget: { live: 2, max: 1 },
          hostCpuPercent: 100,
          localIdleSeconds: 55,
        })),
      ],
      dispatches: [],
      baseline: baselineWindow(),
    });

    expect(report.baseline.quiet.skippedTiers).toEqual([{ reason: 'audit', count: 2 }]);
    expect(report.baseline.quiet.budgetSamples).toBe(3);
    expect(report.baseline.quiet.budgetSaturatedSamples).toBe(2);
    expect(report.baseline.quiet.hostCpuPercent).toEqual({
      samples: 3,
      median: 90,
      p95: 100,
      max: 100,
    });
    expect(report.baseline.quiet.localIdleSeconds).toEqual({
      samples: 3,
      median: 65,
      p95: 75,
      max: 75,
    });
  });
});

// ── lever catalogue and verdicts (AC2/AC3) ───────────────────────────

describe('lever catalogue', () => {
  it('declares a documented default, success threshold and rollback trigger for every lever', () => {
    expect(LEVER_CATALOGUE.length).toBeGreaterThanOrEqual(8);
    for (const lever of LEVER_CATALOGUE) {
      expect(lever.id).toBeTruthy();
      expect(lever.configKey).toBeTruthy();
      expect(lever.documentedDefault).toBeTruthy();
      expect(lever.expectedEffect).toBeTruthy();
      expect(lever.successThreshold).toBeTruthy();
      expect(lever.rollbackTrigger).toBeTruthy();
      expect(lever.rollbackAction).toBeTruthy();
    }
    expect(leverById('offer-only')?.configKey).toBe('downtimeOfferOnly');
    expect(leverById('idle-threshold')?.configKey).toBe('downtimeIdleThresholdMs');
    expect(leverById('nope')).toBeUndefined();
  });

  it('rejects an unknown lever id', () => {
    expect(() =>
      reduceQuietHourLeverValidationReport({
        records: [],
        dispatches: [],
        baseline: baselineWindow(),
        levers: ['not-a-lever'],
      }),
    ).toThrow(/unknown lever/i);
  });
});

describe('reduceQuietHourLeverValidationReport — before/after verdicts', () => {
  it('returns keep when the quiet dispatch rate rises ≥10% and the lever signal improves', () => {
    const baselineDecisions = quietSeries(BASE_FROM, 4, 10, (at) =>
      decision(at, { reason: 'idle-age-pending' }),
    );
    const afterDecisions = quietSeries(AFTER_FROM, 4, 10, (at, _d, i) =>
      decision(at, { reason: i < 3 ? 'idle-age-pending' : 'idle-age-qualified' }),
    );
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...baselineDecisions.map((e) => rooted('R', e)),
        ...afterDecisions.map((e) => rooted('R', e)),
      ],
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 4)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['idle-threshold'],
    });

    expect(report.after).not.toBeNull();
    expect(report.after!.quiet.decisionSamples).toBe(40);
    expect(report.comparison.verdicts).toHaveLength(1);
    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.lever.id).toBe('idle-threshold');
    expect(verdict.verdict).toBe('keep');
    expect(verdict.checks.map((c) => c.name)).toEqual(['dispatch-rate', 'idle-age-pending-share']);
    expect(verdict.checks.every((c) => c.passed)).toBe(true);
    expect(report.comparison.overall).toBe('keep');
  });

  it('returns rollback when the quiet dispatch rate does not rise by 10%', () => {
    const make = (startIso: string) =>
      quietSeries(startIso, 4, 10, (at) => decision(at, { reason: 'idle-age-pending' }));
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...make(BASE_FROM).map((e) => rooted('R', e)),
        ...make(AFTER_FROM).map((e) => rooted('R', e)),
      ],
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 2)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['offer-only'],
    });

    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.verdict).toBe('rollback');
    expect(verdict.checks.find((c) => c.name === 'dispatch-rate')?.passed).toBe(false);
    expect(report.comparison.overall).toBe('rollback');
  });

  it('returns rollback when the lever-specific signal does not move as expected', () => {
    const baselineDecisions = quietSeries(BASE_FROM, 4, 10, (at) =>
      decision(at, { reason: 'idle-age-qualified' }),
    );
    const afterDecisions = quietSeries(AFTER_FROM, 4, 10, (at) =>
      decision(at, { reason: 'idle-age-qualified' }),
    );
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...baselineDecisions.map((e) => rooted('R', e)),
        ...afterDecisions.map((e) => rooted('R', e)),
      ],
      // +100% dispatch rate, but audit-cap refusals did not fall
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 4)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['audit-batch-max'],
    });

    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.verdict).toBe('rollback');
    expect(verdict.checks.find((c) => c.name === 'dispatch-rate')?.passed).toBe(true);
    expect(verdict.checks.find((c) => c.name === 'audit-cap-share')?.passed).toBe(false);
  });

  it('treats a quiet cpu-saturated share regression as a rollback for the CPU gate lever', () => {
    const baselineDecisions = quietSeries(BASE_FROM, 4, 10, (at, _d, i) =>
      decision(at, { reason: i === 0 ? 'cpu-saturated' : 'idle-age-qualified' }),
    );
    const afterDecisions = quietSeries(AFTER_FROM, 4, 10, (at, _d, i) =>
      decision(at, { reason: i < 8 ? 'cpu-saturated' : 'idle-age-qualified' }),
    );
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...baselineDecisions.map((e) => rooted('R', e)),
        ...afterDecisions.map((e) => rooted('R', e)),
      ],
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 4)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['cpu-gate-percent'],
    });

    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.verdict).toBe('rollback');
    expect(verdict.checks.find((c) => c.name === 'cpu-saturated-share')?.passed).toBe(false);
  });

  it('reports pending when no after window is supplied for an applied lever', () => {
    const report = reduceQuietHourLeverValidationReport({
      records: quietSeries(BASE_FROM, 4, 10, (at) => decision(at)).map((e) => rooted('R', e)),
      dispatches: dispatchSeries(BASE_FROM, 2),
      baseline: baselineWindow(),
      levers: ['offer-only'],
    });
    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.verdict).toBe('pending');
    expect(report.after).toBeNull();
    expect(report.comparison.overall).toBe('pending');
  });

  it('reports insufficient-evidence when the after window has too few quiet samples or is not comparable', () => {
    const baselineDecisions = quietSeries(BASE_FROM, 4, 10, (at) => decision(at));
    const tenAfter = quietSeries(AFTER_FROM, 1, 10, (at) => decision(at));
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...baselineDecisions.map((e) => rooted('R', e)),
        ...tenAfter.map((e) => rooted('R', e)),
      ],
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 4)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['offer-only'],
    });
    const verdict = report.comparison.verdicts[0]!;
    expect(verdict.verdict).toBe('insufficient-evidence');
    expect(verdict.checks.some((c) => c.name === 'after-quiet-samples' && !c.passed)).toBe(true);
    expect(verdict.checks.some((c) => c.name === 'window-comparability' && !c.passed)).toBe(true);
    expect(report.comparison.overall).toBe('insufficient-evidence');
  });

  it('rejects an invalid quiet band or window bounds', () => {
    expect(() =>
      reduceQuietHourLeverValidationReport({
        records: [],
        dispatches: [],
        quietStartHour: 25,
      }),
    ).toThrow(/quietStartHour|quiet-hour/i);
    expect(() =>
      reduceQuietHourLeverValidationReport({
        records: [],
        dispatches: [],
        baseline: { from: '2026-12-05T00:00:00Z', to: '2026-12-01T00:00:00Z' },
      }),
    ).toThrow(/baseline/i);
    expect(() =>
      reduceQuietHourLeverValidationReport({
        records: [],
        dispatches: [],
        baseline: { from: 'not-a-date' },
      }),
    ).toThrow(/baseline/i);
  });
});

// ── Markdown rendering ───────────────────────────────────────────────

describe('formatQuietHourLeverValidationReport', () => {
  it('renders the baseline, pre-declared thresholds and the no-lever keep-defaults verdict', () => {
    const report = reduceQuietHourLeverValidationReport({
      records: [
        rooted('R', decision('2026-12-02T02:15:00.000Z', { reason: 'idle-age-qualified' })),
      ],
      dispatches: [dispatch('R', '2026-12-02T02:30:00.000Z')],
      hostName: 'host-a',
      baseline: baselineWindow(),
      generatedAt: '2026-12-19T12:00:00.000Z',
    });
    const text = formatQuietHourLeverValidationReport(report);
    expect(text).toContain('# R5 quiet-hour before/after lever validation');
    expect(text).toContain('host-a');
    expect(text).toContain('Pre-declared success thresholds and rollback triggers');
    expect(text).toContain('downtimeOfferOnly');
    expect(text).toContain('No lever implemented');
    expect(text).toContain('KEEP');
    expect(text).toContain('No after window supplied');
    expect(text).toContain('Hourly slot occupancy');
    expect(text).toContain('idle-age-qualified');
  });

  it('renders an applied lever verdict with its reason', () => {
    const baselineDecisions = quietSeries(BASE_FROM, 4, 10, (at) => decision(at));
    const afterDecisions = quietSeries(AFTER_FROM, 4, 10, (at) => decision(at));
    const report = reduceQuietHourLeverValidationReport({
      records: [
        ...baselineDecisions.map((e) => rooted('R', e)),
        ...afterDecisions.map((e) => rooted('R', e)),
      ],
      dispatches: [...dispatchSeries(BASE_FROM, 2), ...dispatchSeries(AFTER_FROM, 2)],
      baseline: baselineWindow(),
      after: afterWindow(),
      levers: ['offer-only'],
    });
    const text = formatQuietHourLeverValidationReport(report);
    expect(text).toContain('ROLLBACK');
    expect(text).toContain('offer-only');
    expect(text).toContain('dispatch-rate');
  });
});
