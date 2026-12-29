/**
 * packages/herdr/src/quiet-hour-night-profile.test.ts — unit tests for the R2
 * unattended night-only downtime profile evaluation
 * (WL-0MXP2AL3G00682F8, child of epic WL-0MXP29HVV009D883).
 *
 * The reducer answers two questions from the existing decision-log fields
 * alone (no new metrics, no runtime change):
 *   1. Per candidate knob, how many quiet-band blocks are attributable to it
 *      and how many quiet samples would the candidate change actually admit or
 *      relieve? (AC1)
 *   2. What is each knob's documented rollback value and rollback action, read
 *      from the source defaults and the shared lever catalogue? (AC4)
 *
 * Every fixture is an inline log record: the reducer is a pure leaf that never
 * touches the filesystem, the dispatch loop or the coordination dir, so the
 * suite is deterministic and offline (same convention as
 * `quiet-hour-gate-report.test.ts`).
 */

import { describe, it, expect } from 'vitest';
import {
  NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR,
  NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES,
  NIGHT_PROFILE_KNOBS,
  NIGHT_PROFILE_ROLLBACK_VALUES,
  parseNightProfileOptions,
  reduceQuietHourNightProfileReport,
  formatQuietHourNightProfileReport,
  type NightProfileLogEntry,
} from './quiet-hour-night-profile.js';
import { leverById } from './quiet-hour-lever-validation.js';
import type { RootedCoordinationEntry } from './quiet-hour-gate-report.js';

/** A `kind: decision` entry with the fields the reducer reads. */
function decision(at: string, extra: Partial<NightProfileLogEntry> = {}): NightProfileLogEntry {
  return {
    kind: 'decision',
    operation: 'no-dispatch',
    reason: 'idle-age-pending',
    hostName: 'host-a',
    freeSlots: 2,
    totalSlots: 2,
    requiredFreeSlots: 1,
    thresholdMetCount: 0,
    at,
    ...extra,
  };
}

function rooted(root: string, entry: NightProfileLogEntry): RootedCoordinationEntry {
  return { root, entry };
}

function knob(report: ReturnType<typeof reduceQuietHourNightProfileReport>, id: string) {
  const found = report.knobs.find((k) => k.id === id);
  if (found === undefined) throw new Error(`knob ${id} missing from report`);
  return found;
}

/** A quiet-band time: 02:00 UTC. */
const QUIET_AT = '2026-12-18T02:00:00.000Z';
/** An out-of-band time: 09:00 UTC. */
const OTHER_AT = '2026-12-18T09:00:00.000Z';

describe('quiet-hour-night-profile options', () => {
  it('defaults pauseGapMinutes to 30 and rejects non-positive values', () => {
    expect(parseNightProfileOptions()).toEqual({ pauseGapMinutes: 30 });
    expect(parseNightProfileOptions({ pauseGapMinutes: 15 })).toEqual({ pauseGapMinutes: 15 });
    expect(() => parseNightProfileOptions({ pauseGapMinutes: 0 })).toThrow(/pauseGapMinutes/);
    expect(() => parseNightProfileOptions({ pauseGapMinutes: Number.NaN })).toThrow(/pauseGapMinutes/);
  });
});

describe('per-knob evidence (AC1)', () => {
  it('attributes idle-age-pending blocks and the 30 s proxy-idle admission band to idle-threshold', () => {
    const report = reduceQuietHourNightProfileReport({
      records: [
        // pending and inside the 30–60 s band with a free slot → block + opportunity
        rooted('root-a', decision(QUIET_AT, { localIdleSeconds: 45, freeSlots: 2 })),
        // pending but only 5 s idle → block, not opportunity
        rooted('root-a', decision(QUIET_AT, { localIdleSeconds: 5, freeSlots: 2 })),
        // gate already qualified (80 s idle, above the 60 s default) → neither
        rooted('root-a', decision(QUIET_AT, { reason: 'idle-age-qualified', localIdleSeconds: 80 })),
        // in the band but no free slot → neither (no slot to dispatch into)
        rooted('root-a', decision(QUIET_AT, { localIdleSeconds: 45, freeSlots: 0 })),
        // other band → ignored entirely
        rooted('root-a', decision(OTHER_AT, { localIdleSeconds: 45, freeSlots: 2 })),
      ],
    });
    const k = knob(report, 'idle-threshold');
    expect(k.quietBlocksAttributable).toBe(3);
    expect(k.opportunitySamples).toBe(1);
    expect(report.idleThresholdExposure.samples).toBe(1);
    expect(report.quietDecisionSamples).toBe(4);
    expect(report.idleThresholdExposure.share).toBeCloseTo(1 / 4, 6);
    expect(k.verdict).toBe('not-warranted');
  });

  it('attributes leaf-audit-immediate to the leaf band and leaves the band empty when requiredFreeSlots is 1', () => {
    const report = reduceQuietHourNightProfileReport({
      records: [
        // requiredFreeSlots=1 → thresholdMetCount 1 is NOT in the leaf band (< 1 is impossible)
        rooted(
          'root-a',
          decision(QUIET_AT, {
            reason: 'idle-age-pending',
            freeSlots: 1,
            requiredFreeSlots: 1,
            thresholdMetCount: 1,
          }),
        ),
        // requiredFreeSlots=2, one slot continuously free → leaf band row
        rooted(
          'root-a',
          decision(QUIET_AT, {
            reason: 'idle-age-pending',
            freeSlots: 1,
            requiredFreeSlots: 2,
            thresholdMetCount: 1,
          }),
        ),
        // an observed leaf-audit admission carries the leaf scope
        rooted('root-a', decision(QUIET_AT, { reason: 'leaf-audit-admission', leafAuditScope: 'leaf' })),
        // same evidence in the other band does not count
        rooted(
          'root-a',
          decision(OTHER_AT, {
            reason: 'idle-age-pending',
            freeSlots: 1,
            requiredFreeSlots: 2,
            thresholdMetCount: 1,
          }),
        ),
      ],
    });
    const k = knob(report, 'leaf-audit-immediate');
    expect(k.quietBlocksAttributable).toBe(2);
    expect(k.opportunitySamples).toBe(2);

    const emptyBand = reduceQuietHourNightProfileReport({
      records: [
        rooted(
          'root-a',
          decision(QUIET_AT, {
            reason: 'idle-age-pending',
            freeSlots: 1,
            requiredFreeSlots: 1,
            thresholdMetCount: 1,
          }),
        ),
      ],
    });
    expect(knob(emptyBand, 'leaf-audit-immediate').quietBlocksAttributable).toBe(0);
    expect(knob(emptyBand, 'leaf-audit-immediate').opportunitySamples).toBe(0);
  });

  it('attributes audit-cap refusals to audit-batch-max and audit-budget-saturated to night-audit-cap', () => {
    const report = reduceQuietHourNightProfileReport({
      records: [
        // tick-level audit tier skip at one free slot: slot starvation, not batch depth
        rooted(
          'root-a',
          decision(QUIET_AT, { reason: 'audit-tier-budget-skipped', skippedTier: 'audit', freeSlots: 1 }),
        ),
        // audit tier skipped with two free slots: the batch/depth cap could relieve it
        rooted(
          'root-a',
          decision(QUIET_AT, { reason: 'audit-tier-budget-skipped', skippedTier: 'audit', freeSlots: 2 }),
        ),
        // a batch that ended because the continuation cap was consumed
        rooted(
          'root-a',
          decision(QUIET_AT, { reason: 'audit-batch-end', auditBatchEndReason: 'cap' }),
        ),
        // host audit budget saturated at maxAudit=1 with budget evidence
        rooted(
          'root-a',
          decision(QUIET_AT, {
            reason: 'audit-budget-saturated',
            freeSlots: 2,
            budget: { live: 1, max: 1 },
          }),
        ),
        // saturated without budget evidence: a block, not a proven opportunity
        rooted('root-a', decision(QUIET_AT, { reason: 'audit-budget-saturated', freeSlots: 2 })),
      ],
    });
    const batch = knob(report, 'audit-batch-max');
    expect(batch.quietBlocksAttributable).toBe(2);
    expect(batch.opportunitySamples).toBe(2);

    const cap = knob(report, 'night-audit-cap');
    expect(cap.quietBlocksAttributable).toBe(2);
    expect(cap.opportunitySamples).toBe(1);
  });

  it('attributes cpu-gate-percent and no-candidate-cooldown from their own reasons and signals', () => {
    const report = reduceQuietHourNightProfileReport({
      records: [
        rooted('root-a', decision(QUIET_AT, { reason: 'cpu-saturated', hostCpuPercent: 96.4 })),
        rooted('root-a', decision(QUIET_AT, { reason: 'cpu-saturated', hostCpuPercent: 70 })),
        rooted('root-a', decision('2026-12-18T02:01:00.000Z', { reason: 'no-candidate' })),
        // 60 min pause after the no-candidate row inside the quiet band → cooldown gap
        rooted('root-a', decision('2026-12-18T03:01:00.000Z', { reason: 'dispatched', freeSlots: 1 })),
        // same pattern in the other band → not counted
        rooted('root-b', decision('2026-12-18T09:00:00.000Z', { reason: 'no-candidate' })),
        rooted('root-b', decision('2026-12-18T10:00:00.000Z', { reason: 'dispatched' })),
      ],
    });
    const cpu = knob(report, 'cpu-gate-percent');
    expect(cpu.quietBlocksAttributable).toBe(2);
    expect(cpu.opportunitySamples).toBe(1);

    const cooldown = knob(report, 'no-candidate-cooldown');
    expect(cooldown.quietBlocksAttributable).toBe(1);
    expect(cooldown.opportunitySamples).toBe(1);
  });

  it('filters by host and ignores unparseable timestamps', () => {
    const report = reduceQuietHourNightProfileReport({
      hostName: 'host-a',
      records: [
        rooted('root-a', decision(QUIET_AT, { reason: 'idle-age-pending', localIdleSeconds: 45 })),
        rooted('root-a', decision(QUIET_AT, { hostName: 'host-b', reason: 'idle-age-pending' })),
        rooted('root-a', decision('not-a-timestamp', { reason: 'idle-age-pending' })),
      ],
    });
    expect(report.quietDecisionSamples).toBe(1);
    expect(report.hosts).toEqual(['host-a']);
    expect(knob(report, 'idle-threshold').quietBlocksAttributable).toBe(1);
  });

  it('treats the quiet band end as exclusive and respects a moved band', () => {
    const atHour7 = decision('2026-12-18T07:00:00.000Z');
    expect(
      reduceQuietHourNightProfileReport({ records: [rooted('root-a', atHour7)] }).quietDecisionSamples,
    ).toBe(0);
    const moved = reduceQuietHourNightProfileReport({
      records: [rooted('root-a', atHour7)],
      quietStartHour: 7,
      quietEndHour: 9,
    });
    expect(moved.quietStartHour).toBe(7);
    expect(moved.quietEndHour).toBe(9);
    expect(moved.quietDecisionSamples).toBe(1);
  });
});

describe('verdict rule (AC1/AC3)', () => {
  const quiet = (n: number, extra: Partial<NightProfileLogEntry> = {}) =>
    Array.from({ length: n }, () =>
      rooted('root-a', decision(QUIET_AT, { reason: 'idle-age-pending', localIdleSeconds: 45, ...extra })),
    );

  it('requires both the attributable-share bar and the opportunity floor', () => {
    // 100% share but only 10 opportunity samples (< 30) → not warranted
    const lowOpp = reduceQuietHourNightProfileReport({ records: quiet(10) });
    const lowOppKnob = knob(lowOpp, 'idle-threshold');
    expect(lowOppKnob.verdict).toBe('not-warranted');
    expect(lowOppKnob.verdictReason).toMatch(/opportunity/);
    expect(lowOpp.decision).toBe('not-warranted');
  });

  it('warrants a knob that clears both bars', () => {
    const report = reduceQuietHourNightProfileReport({
      records: quiet(NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES),
    });
    const k = knob(report, 'idle-threshold');
    expect(k.verdict).toBe('warranted');
    expect(report.decision).toBe('warranted');
    expect(NIGHT_PROFILE_ATTRIBUTABLE_SHARE_BAR).toBe(0.1);
    expect(NIGHT_PROFILE_MIN_OPPORTUNITY_SAMPLES).toBe(30);
  });

  it('rejects a large opportunity count when the attributable share is below the bar', () => {
    // 40 opportunity rows out of 500 quiet decisions → 8 % share (< 10 %)
    const records = [
      ...quiet(40),
      ...Array.from({ length: 460 }, () =>
        rooted('root-a', decision(QUIET_AT, { reason: 'idle-age-qualified', localIdleSeconds: 0 })),
      ),
    ];
    const report = reduceQuietHourNightProfileReport({ records });
    const k = knob(report, 'idle-threshold');
    expect(k.opportunitySamples).toBe(40);
    expect(k.quietBlockShare).toBeCloseTo(40 / 500, 6);
    expect(k.verdict).toBe('not-warranted');
    expect(k.verdictReason).toMatch(/< 10/);
  });

  it('reports every knob not-warranted on an empty window', () => {
    const report = reduceQuietHourNightProfileReport({ records: [] });
    expect(report.quietDecisionSamples).toBe(0);
    expect(report.decision).toBe('not-warranted');
    expect(report.knobs).toHaveLength(NIGHT_PROFILE_KNOBS.length);
    for (const k of report.knobs) {
      expect(k.verdict).toBe('not-warranted');
      expect(k.quietBlockShare).toBeNull();
    }
  });
});

describe('rollback constants (AC4)', () => {
  it('documents every candidate knob default and rollback value', () => {
    const report = reduceQuietHourNightProfileReport({ records: [] });
    const byKnob = new Map(report.rollbackValues.map((r) => [r.knobId, r]));
    expect(byKnob.get('idle-threshold')?.value).toContain('60000');
    expect(byKnob.get('idle-threshold')?.value).toContain('60 s');
    expect(byKnob.get('leaf-audit-immediate')?.value).toBe('false');
    expect(byKnob.get('audit-batch-max')?.value).toBe('2');
    expect(byKnob.get('no-candidate-cooldown')?.value).toContain('3600000');
    expect(byKnob.get('night-audit-cap')?.value).toBe('1');
    expect(byKnob.get('cpu-gate-percent')?.value).toBe('75');
    expect(NIGHT_PROFILE_ROLLBACK_VALUES).toHaveLength(NIGHT_PROFILE_KNOBS.length);
  });

  it('reads the documented default and rollback action from the shared lever catalogue', () => {
    const report = reduceQuietHourNightProfileReport({ records: [] });
    for (const k of report.knobs) {
      const lever = leverById(k.id);
      expect(lever).toBeDefined();
      expect(k.documentedDefault).toBe(lever?.documentedDefault);
      expect(k.rollbackAction).toBe(lever?.rollbackAction);
      expect(k.configKey).toBe(lever?.configKey);
    }
  });
});

describe('Markdown formatter', () => {
  it('renders the per-knob evidence, rollback table and decision', () => {
    const report = reduceQuietHourNightProfileReport({
      generatedAt: '2026-12-19T13:00:00.000Z',
      hostName: 'host-a',
      records: [
        rooted('root-a', decision(QUIET_AT, { reason: 'idle-age-pending', localIdleSeconds: 45 })),
      ],
    });
    const text = formatQuietHourNightProfileReport(report);
    expect(text).toContain('# R2 quiet-hour night-profile evaluation');
    expect(text).toContain('2026-12-19T13:00:00.000Z');
    expect(text).toContain('## Per-knob evidence');
    expect(text).toContain('`idle-threshold`');
    expect(text).toContain('`cpu-gate-percent`');
    expect(text).toContain('## Rollback values');
    expect(text).toContain('## Decision');
    expect(text).toContain('NOT WARRANTED');
  });
});
