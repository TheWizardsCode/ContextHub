/**
 * Unit tests for the one-off shadow-window measurement
 * (`scripts/downtime-shadow-window.ts`, WL-0MXANPQKI002I9EY option 2'a,
 * child WL-0MXARIFVC008BVDF).
 *
 * The measurement is only reproducible if its counting logic is pinned: the
 * legacy `evaluatePrefillPacing` replay, the classification of a decision into
 * the disagreement matrix, and the invariant that every comparable decision is
 * accounted for (agreements + disagreements == comparable; nothing silently
 * dropped).
 */
import { describe, it, expect } from 'vitest';
import {
  type DecisionEntry,
  classifyDecision,
  measureShadowWindow,
  parseDecisionLogLines,
  replayLegacyPrefillVerdict,
} from '../../scripts/downtime-shadow-window.js';

// ── Legacy evaluatePrefillPacing replay ──────────────────────────────

describe('replayLegacyPrefillVerdict — faithful replay of the deleted gate', () => {
  const base: DecisionEntry = {
    kind: 'decision',
    prefillBudgetSeconds: 30,
    maxConcurrentPrefills: 1,
    prefillsInFlight: 0,
    prefillsGateWaiters: 0,
    prefillGateWaiters: 0,
    queueEtaSeconds: 40,
    prefillEtaCalibrated: true,
    generatingSlots: 0,
  };

  it('defers prefill-gate when gate waiters are queued', () => {
    expect(replayLegacyPrefillVerdict({ ...base, prefillGateWaiters: 2 })).toEqual({
      verdict: 'defer',
      reason: 'prefill-gate',
    });
  });

  it('defers prefill-cap when a prefill is in flight at the cap', () => {
    expect(replayLegacyPrefillVerdict({ ...base, prefillsInFlight: 1 })).toEqual({
      verdict: 'defer',
      reason: 'prefill-cap',
    });
  });

  it('defers prefill-eta when occupancy exists and the queue ETA exceeds the budget', () => {
    expect(
      replayLegacyPrefillVerdict({
        ...base,
        prefillsInFlight: 1,
        maxConcurrentPrefills: 4, // capacity not saturated → ETA term decides
        queueEtaSeconds: 146.2,
      }),
    ).toEqual({ verdict: 'defer', reason: 'prefill-eta' });
  });

  it('admits when there is no occupancy evidence (queue term is zero)', () => {
    expect(
      replayLegacyPrefillVerdict({ ...base, prefillsInFlight: 0, generatingSlots: 0, queueEtaSeconds: 999 }),
    ).toEqual({ verdict: 'admit', reason: null });
  });

  it('admits when the queue ETA is within budget', () => {
    expect(
      replayLegacyPrefillVerdict({
        ...base,
        prefillsInFlight: 1,
        maxConcurrentPrefills: 4,
        queueEtaSeconds: 10,
      }),
    ).toEqual({ verdict: 'admit', reason: null });
  });

  it('fails open (admits) while the proxy is uncalibrated', () => {
    expect(
      replayLegacyPrefillVerdict({
        ...base,
        prefillEtaCalibrated: false,
        prefillsInFlight: 1,
        maxConcurrentPrefills: 4,
        queueEtaSeconds: 999,
      }),
    ).toEqual({ verdict: 'admit', reason: null });
  });

  it('admits when no budget is served (cannot judge)', () => {
    expect(replayLegacyPrefillVerdict({ ...base, prefillBudgetSeconds: undefined })).toEqual({
      verdict: 'admit',
      reason: null,
    });
  });
});

// ── Classification into the disagreement matrix ──────────────────────

describe('classifyDecision — the four directions', () => {
  const legacy = (overrides: Partial<DecisionEntry>): DecisionEntry => ({
    kind: 'decision',
    prefillBudgetSeconds: 30,
    maxConcurrentPrefills: 1,
    prefillsInFlight: 0,
    prefillGateWaiters: 0,
    queueEtaSeconds: 40,
    prefillEtaCalibrated: true,
    ...overrides,
  });

  it('both-admit: legacy would dispatch and the proxy admitted', () => {
    expect(classifyDecision(legacy({ capacityProbeVerdict: 'admitted' }))?.direction).toBe('both-admit');
  });

  it('both-refuse: legacy would defer (cap) and the proxy refused', () => {
    expect(
      classifyDecision(legacy({ prefillsInFlight: 1, capacityProbeVerdict: 'refused' }))?.direction,
    ).toBe('both-refuse');
  });

  it('dispatcher-refused-but-proxy-admitted: legacy would defer but the proxy admitted', () => {
    expect(
      classifyDecision(legacy({ prefillsInFlight: 1, capacityProbeVerdict: 'admitted' }))?.direction,
    ).toBe('dispatcher-refused-but-proxy-admitted');
  });

  it('dispatcher-admitted-but-proxy-refused: legacy would dispatch but the proxy refused', () => {
    expect(classifyDecision(legacy({ capacityProbeVerdict: 'refused' }))?.direction).toBe(
      'dispatcher-admitted-but-proxy-refused',
    );
  });

  it('is not comparable when the proxy verdict is unobserved', () => {
    expect(classifyDecision(legacy({}))).toBeNull();
  });

  it('ignores non-decision entries', () => {
    expect(classifyDecision(legacy({ kind: 'coordination', capacityProbeVerdict: 'admitted' }))).toBeNull();
  });
});

// ── Whole-window accounting ──────────────────────────────────────────

describe('measureShadowWindow — accounting and no silent drops', () => {
  function entry(overrides: Partial<DecisionEntry>): DecisionEntry {
    return {
      kind: 'decision',
      operation: 'no-dispatch',
      reason: 'prefill-eta',
      at: '2026-12-06T02:00:00.000Z',
      sourceCommit: 'deadbeef',
      prefillBudgetSeconds: 30,
      maxConcurrentPrefills: 1,
      prefillsInFlight: 0,
      prefillGateWaiters: 0,
      queueEtaSeconds: 40,
      prefillEtaCalibrated: true,
      ...overrides,
    };
  }

  it('accounts for every comparable decision (agreements + disagreements == comparable)', () => {
    const report = measureShadowWindow([
      entry({ capacityProbeVerdict: 'admitted' }), // both-admit
      entry({ prefillsInFlight: 1, capacityProbeVerdict: 'refused' }), // both-refuse
      entry({ prefillsInFlight: 1, capacityProbeVerdict: 'admitted' }), // motivating class
      entry({ capacityProbeVerdict: 'refused' }), // reverse
    ]);
    expect(report.comparable).toBe(4);
    expect(report.agreements).toBe(2);
    expect(report.disagreements).toBe(2);
    expect(report.accounted).toBe(report.comparable);
    expect(report.matrix['dispatcher-refused-but-proxy-admitted']).toBe(1);
    expect(report.matrix['dispatcher-admitted-but-proxy-refused']).toBe(1);
  });

  it('names the reservation-refused class explicitly instead of dropping it', () => {
    const report = measureShadowWindow([
      entry({ reason: 'reservation-refused' }),
      entry({ capacityProbeVerdict: 'admitted' }),
    ]);
    const key = Object.keys(report.excluded).find((k) => k.startsWith('reservation-refused'));
    expect(key).toBeDefined();
    expect(report.excluded[key!]).toBe(1);
    expect(report.comparable).toBe(1);
  });

  it('records the comparable timestamp bounds and source commits', () => {
    const report = measureShadowWindow([
      entry({ at: '2026-12-06T01:00:00.000Z', capacityProbeVerdict: 'admitted', sourceCommit: 'aaa' }),
      entry({ at: '2026-12-06T05:00:00.000Z', capacityProbeVerdict: 'refused', sourceCommit: 'bbb' }),
    ]);
    expect(report.firstComparableAt).toBe('2026-12-06T01:00:00.000Z');
    expect(report.lastComparableAt).toBe('2026-12-06T05:00:00.000Z');
    expect(report.sourceCommits).toEqual(['aaa', 'bbb']);
  });

  it('a window with no comparable decisions reports zero, not a false success', () => {
    const report = measureShadowWindow([entry({})]);
    expect(report.comparable).toBe(0);
    expect(report.accounted).toBe(0);
    expect(report.firstComparableAt).toBeNull();
  });
});

// ── Log parsing ──────────────────────────────────────────────────────

describe('parseDecisionLogLines', () => {
  it('parses JSON lines and skips blanks and noise', () => {
    const parsed = parseDecisionLogLines([
      '{"kind":"decision","reason":"x"}',
      '',
      'not json',
      '  {"kind":"coordination"}  ',
    ]);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].reason).toBe('x');
    expect(parsed[1].kind).toBe('coordination');
  });
});
