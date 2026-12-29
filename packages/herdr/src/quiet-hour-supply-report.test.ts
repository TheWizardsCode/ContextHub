/**
 * packages/herdr/src/quiet-hour-supply-report.test.ts — unit tests for the R4
 * quiet-hour supply reduction (WL-0MXP2AJVD001MHRD, child of epic
 * WL-0MXP29HVV009D883 AC1/AC3/AC4).
 *
 * The reducer answers three questions from the rolling downtime logs alone:
 *   1. What stopped a gate-open tick? (AC1 — attribution of every
 *      `idle-age-qualified` observation to dispatched / offer-gated /
 *      no-candidate / wl-error / other / unattributed.)
 *   2. How many quiet windows did the no-candidate cooldown swallow?
 *      (AC3 — pause gaps in the decision-sample timeline.)
 *   3. How much of the quiet-band dispatch supply is the scheduled-prompts
 *      tier, and what is the before/after baseline? (AC3/AC4.)
 *
 * Every fixture is an inline log record: the reducer is a pure leaf that
 * never touches the filesystem, the dispatch loop or the coordination dir,
 * so the suite is deterministic and offline (same convention as
 * `quiet-hour-gate-report.test.ts`).
 */

import { describe, it, expect } from 'vitest';
import {
  parseSupplyLookaheadOptions,
  reduceQuietHourSupplyReport,
  formatQuietHourSupplyReport,
  type RootedCoordinationEntry,
  type QuietHourDispatchRecord,
} from './quiet-hour-supply-report.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';

/** A `kind: decision` entry with the fields the reducer reads. */
function decision(at: string, extra: Partial<CoordinationLogEntry> = {}): CoordinationLogEntry {
  return {
    kind: 'decision',
    operation: 'no-dispatch',
    reason: 'idle-age-qualified',
    hostName: 'test-host',
    freeSlots: 2,
    totalSlots: 2,
    requiredFreeSlots: 1,
    thresholdMetCount: 1,
    at,
    ...extra,
  };
}

/** A leader check-in row carrying the offer-window gate mix. */
function checkin(at: string, extra: Partial<CoordinationLogEntry> = {}): CoordinationLogEntry {
  return {
    kind: 'coordination',
    operation: 'checkin',
    hostName: 'test-host',
    at,
    ...extra,
  };
}

function rooted(root: string, entry: CoordinationLogEntry): RootedCoordinationEntry {
  return { root, entry };
}

function dispatch(
  root: string,
  dispatchedAt: string,
  extra: Partial<QuietHourDispatchRecord> = {},
): QuietHourDispatchRecord {
  return { root, kind: 'implement', dispatchedAt, itemId: `WL-${dispatchedAt}`, ...extra };
}

/** Quiet band is 00:00–07:00 UTC by default; these instants sit inside it. */
const Q = '2026-12-19T02:00:00.000Z'; // quiet-band base instant
const D = '2026-12-19T10:00:00.000Z'; // daytime base instant

// ── AC1: gate-open attribution ────────────────────────────────────────

describe('reduceQuietHourSupplyReport — AC1 attribution', () => {
  it('attributes a qualified observation to `dispatched` when a dispatched decision follows within the look-ahead', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q, { reason: 'idle-age-qualified' })),
        rooted('R', decision('2026-12-19T02:00:05.000Z', { reason: 'dispatched', operation: 'dispatch' })),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'dispatched', count: 1 }]);
    expect(report.totals.outcomesQuiet).toEqual([{ reason: 'dispatched', count: 1 }]);
  });

  it('attributes to `offer-gated` when a check-in row is the first follow-up, and tallies its dominant gate', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', checkin('2026-12-19T02:00:10.000Z', {
          reason: 'all-window-items-gated',
          dominantGate: 'audit-fresh',
          gateCounts: { 'audit-fresh': 3, 'producer-review': 1 },
        })),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'offer-gated', count: 1 }]);
    expect(report.roots[0]!.quietOfferGates).toEqual([{ reason: 'audit-fresh', count: 1 }]);
    expect(report.roots[0]!.quietCheckinGates).toEqual([
      { reason: 'audit-fresh', count: 3 },
      { reason: 'producer-review', count: 1 },
    ]);
    expect(report.roots[0]!.quietCheckinReasons).toEqual([{ reason: 'all-window-items-gated', count: 1 }]);
  });

  it('attributes to `no-candidate` / `wl-error` by the first follow-up reason and keeps other refusal reasons under their own name', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T02:00:04.000Z', { reason: 'no-candidate' })),
        rooted('R', decision('2026-12-19T02:10:00.000Z')),
        rooted('R', decision('2026-12-19T02:10:03.000Z', { reason: 'wl-error' })),
        rooted('R', decision('2026-12-19T02:20:00.000Z')),
        rooted('R', decision('2026-12-19T02:20:02.000Z', { reason: 'dependency-blocked' })),
      ],
      dispatches: [],
    });
    // tally() orders by count desc, then reason asc — all counts are 1 here.
    expect(report.roots[0]!.quietOutcomes).toEqual([
      { reason: 'dependency-blocked', count: 1 },
      { reason: 'no-candidate', count: 1 },
      { reason: 'wl-error', count: 1 },
    ]);
  });

  it('skips gate observations and pure-observation rows when scanning for the follow-up', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        // A later tick's gate observation and a divergence observation are
        // not outcomes of THIS tick — the no-candidate row after them is.
        rooted('R', decision('2026-12-19T02:00:03.000Z', { reason: 'idle-age-pending' })),
        rooted('R', decision('2026-12-19T02:00:05.000Z', {
          reason: 'audit-budget-divergence',
          operation: 'audit-budget-divergence',
        })),
        rooted('R', decision('2026-12-19T02:00:08.000Z', { reason: 'no-candidate' })),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'no-candidate', count: 1 }]);
  });

  it('attributes to `unattributed` when nothing follows within the look-ahead', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T03:00:00.000Z', { reason: 'no-candidate' })),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'unattributed', count: 1 }]);
  });

  it('honours a custom look-ahead: a follow-up beyond it stays `unattributed`', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T02:05:00.000Z', { reason: 'dispatched', operation: 'dispatch' })),
      ],
      dispatches: [],
      attributionLookaheadMs: 60_000,
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'unattributed', count: 1 }]);
  });

  it('takes the FIRST follow-up in time, whichever kind it is (a check-in before a dispatched row wins offer-gated)', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T02:00:20.000Z', { reason: 'dispatched', operation: 'dispatch' })),
        rooted('R', checkin('2026-12-19T02:00:06.000Z', { dominantGate: 'producer-review' })),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'offer-gated', count: 1 }]);
  });

  it('upgrades an otherwise unattributed observation to `dispatched` via the dispatch log', () => {
    const report = reduceQuietHourSupplyReport({
      records: [rooted('R', decision(Q))],
      dispatches: [dispatch('R', '2026-12-19T02:00:09.000Z')],
    });
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'dispatched', count: 1 }]);
  });

  it('never upgrades past a real follow-up outcome with a dispatch-log row', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T02:00:04.000Z', { reason: 'no-candidate' })),
      ],
      dispatches: [dispatch('R', '2026-12-19T02:00:09.000Z')],
    });
    // A launch 9 s after the qualified row but 5 s after the no-candidate row:
    // the no-candidate outcome stands — the launch belongs to a later tick.
    expect(report.roots[0]!.quietOutcomes).toEqual([{ reason: 'no-candidate', count: 1 }]);
  });

  it('splits observations by band and filters by host/window', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision(D, { reason: 'idle-age-qualified', hostName: 'other-host' })),
        rooted('R', decision('2026-12-19T09:00:00.000Z')),
      ],
      dispatches: [],
      hostName: 'test-host',
      to: '2026-12-19T08:00:00.000Z',
    });
    expect(report.roots[0]!.quietQualified).toBe(1);
    expect(report.roots[0]!.otherQualified).toBe(0);
    expect(report.totals.qualifiedQuiet).toBe(1);
    expect(report.totals.qualifiedOther).toBe(0);
  });

  it('ignores entries without a parseable `at`', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', { kind: 'decision', reason: 'idle-age-qualified' }),
        rooted('R', decision(Q)),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietQualified).toBe(1);
    expect(report.roots[0]!.samples).toBe(1);
  });
});

// ── AC3: cooldown pause gaps ──────────────────────────────────────────

describe('reduceQuietHourSupplyReport — AC3 cooldown', () => {
  it('counts a quiet-band pause gap, its minutes, and the lost quiet window', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision('2026-12-19T01:00:00.000Z', { reason: 'no-candidate' })),
        rooted('R', decision('2026-12-19T02:15:00.000Z', { reason: 'idle-age-qualified' })),
      ],
      dispatches: [],
      pauseGapMinutes: 30,
    });
    const root = report.roots[0]!;
    expect(root.quietPauseGaps).toEqual([
      {
        root: 'R',
        start: '2026-12-19T01:00:00.000Z',
        end: '2026-12-19T02:15:00.000Z',
        minutes: 75,
        cooldownSuspect: true,
      },
    ]);
    expect(root.quietPauseGapMinutes).toBe(75);
    expect(root.quietWindowsLost).toBe(1);
    // One quiet-band root-day (2026-12-19) observed — both samples sit in it.
    expect(root.quietWindowsSampled).toBe(1);
    expect(report.totals.cooldownSuspectGapsQuiet).toBe(1);
  });

  it('ignores gaps below the threshold and gaps starting outside the quiet band', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        // Quiet-band root: 20 min gap, below the 30 min threshold.
        rooted('Q', decision('2026-12-19T02:00:00.000Z')),
        rooted('Q', decision('2026-12-19T02:20:00.000Z')),
        // Daytime root: 120 min gap starting at 10:00, outside the quiet band.
        rooted('D', decision('2026-12-19T10:00:00.000Z')),
        rooted('D', decision('2026-12-19T12:00:00.000Z')),
      ],
      dispatches: [],
      pauseGapMinutes: 30,
    });
    const q = report.roots.find((r) => r.root === 'Q')!;
    const d = report.roots.find((r) => r.root === 'D')!;
    expect(q.quietPauseGaps).toEqual([]);
    expect(q.quietWindowsLost).toBe(0);
    expect(d.quietPauseGaps).toEqual([]);
    expect(d.quietWindowsLost).toBe(0);
  });

  it('marks a gap as NOT cooldown-suspect when the preceding sample is not no-candidate', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision('2026-12-19T01:00:00.000Z', { reason: 'cpu-saturated' })),
        rooted('R', decision('2026-12-19T02:15:00.000Z')),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietPauseGaps[0]!.cooldownSuspect).toBe(false);
  });

  it('counts quiet windows lost per root-day, never double-counting two gaps in one window', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision('2026-12-19T01:00:00.000Z')),
        rooted('R', decision('2026-12-19T02:15:00.000Z')),
        rooted('R', decision('2026-12-19T02:30:00.000Z')),
        rooted('R', decision('2026-12-19T04:30:00.000Z')),
      ],
      dispatches: [],
    });
    expect(report.roots[0]!.quietPauseGaps.length).toBe(2);
    expect(report.roots[0]!.quietWindowsLost).toBe(1); // one quiet window (2026-12-19)
  });
});

// ── AC3/AC4: scheduled prompts and dispatch baseline ──────────────────

describe('reduceQuietHourSupplyReport — AC3/AC4 dispatch supply', () => {
  it('counts scheduled and all-kind dispatches per band and per root', () => {
    const report = reduceQuietHourSupplyReport({
      records: [rooted('R', decision(Q))],
      dispatches: [
        dispatch('R', '2026-12-19T02:30:00.000Z', { kind: 'scheduled' }),
        dispatch('R', '2026-12-19T03:30:00.000Z', { kind: 'audit' }),
        dispatch('R', '2026-12-19T11:30:00.000Z', { kind: 'scheduled' }),
        dispatch('S', '2026-12-19T02:30:00.000Z', { kind: 'implement' }),
      ],
    });
    expect(report.roots[0]!.quietDispatches).toBe(2);
    expect(report.roots[0]!.otherDispatches).toBe(1);
    expect(report.roots[0]!.quietScheduledDispatches).toBe(1);
    expect(report.roots[0]!.otherScheduledDispatches).toBe(1);
    expect(report.roots[0]!.quietDispatchKinds).toEqual([
      { reason: 'audit', count: 1 },
      { reason: 'scheduled', count: 1 },
    ]);
    expect(report.roots[1]!.quietDispatches).toBe(1);
    expect(report.totals.quietDispatches).toBe(3);
    expect(report.totals.otherDispatches).toBe(1);
    expect(report.totals.quietScheduledDispatches).toBe(1);
    expect(report.totals.otherScheduledDispatches).toBe(1);
  });

  it('reports the window, per-root coverage and distinct days', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision('2026-12-18T23:00:00.000Z')),
        rooted('R', decision('2026-12-19T02:00:00.000Z')),
        rooted('S', decision('2026-12-19T02:00:00.000Z')),
      ],
      dispatches: [],
    });
    expect(report.window.from).toBe('2026-12-18T23:00:00.000Z');
    expect(report.window.to).toBe('2026-12-19T02:00:00.000Z');
    expect(report.window.days).toBe(2);
    expect(report.roots.map((r) => r.root)).toEqual(['R', 'S']);
    expect(report.roots[0]!.firstSample).toBe('2026-12-18T23:00:00.000Z');
    expect(report.roots[0]!.lastSample).toBe('2026-12-19T02:00:00.000Z');
  });

  it('tallies totals across roots', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', decision('2026-12-19T02:00:04.000Z', { reason: 'dispatched', operation: 'dispatch' })),
        rooted('S', decision(Q)),
        rooted('S', decision('2026-12-19T02:00:04.000Z', { reason: 'no-candidate' })),
      ],
      dispatches: [],
    });
    expect(report.totals.outcomesQuiet).toEqual([
      { reason: 'dispatched', count: 1 },
      { reason: 'no-candidate', count: 1 },
    ]);
    expect(report.totals.qualifiedQuiet).toBe(2);
  });
});

// ── option parsing ────────────────────────────────────────────────────

describe('parseSupplyLookaheadOptions', () => {
  it('defaults the look-ahead to 120 s and the pause gap to 30 min', () => {
    const opts = parseSupplyLookaheadOptions({});
    expect(opts.attributionLookaheadMs).toBe(120_000);
    expect(opts.pauseGapMinutes).toBe(30);
  });

  it('validates positive numbers and rejects non-positive or non-finite ones', () => {
    expect(parseSupplyLookaheadOptions({ attributionLookaheadMs: 5_000 }).attributionLookaheadMs).toBe(5_000);
    expect(parseSupplyLookaheadOptions({ pauseGapMinutes: 10 }).pauseGapMinutes).toBe(10);
    expect(() => parseSupplyLookaheadOptions({ attributionLookaheadMs: 0 })).toThrow();
    expect(() => parseSupplyLookaheadOptions({ attributionLookaheadMs: -1 })).toThrow();
    expect(() => parseSupplyLookaheadOptions({ attributionLookaheadMs: Number.NaN })).toThrow();
    expect(() => parseSupplyLookaheadOptions({ pauseGapMinutes: 0 })).toThrow();
    expect(() => parseSupplyLookaheadOptions({ pauseGapMinutes: Number.POSITIVE_INFINITY })).toThrow();
  });
});

// ── formatter ─────────────────────────────────────────────────────────

describe('formatQuietHourSupplyReport', () => {
  it('renders the AC sections with the tallies', () => {
    const report = reduceQuietHourSupplyReport({
      records: [
        rooted('R', decision(Q)),
        rooted('R', checkin('2026-12-19T02:00:10.000Z', {
          reason: 'all-window-items-gated',
          dominantGate: 'audit-fresh',
          gateCounts: { 'audit-fresh': 2 },
        })),
        rooted('R', decision('2026-12-19T01:00:00.000Z', { reason: 'no-candidate' })),
      ],
      dispatches: [dispatch('R', '2026-12-19T02:30:00.000Z', { kind: 'scheduled' })],
    });
    const md = formatQuietHourSupplyReport(report);
    expect(md).toContain('AC1');
    expect(md).toContain('offer-gated');
    expect(md).toContain('audit-fresh');
    expect(md).toContain('AC3');
    expect(md).toContain('AC4');
    expect(md).toContain('| Root |');
  });
});