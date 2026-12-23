/**
 * packages/herdr/src/quiet-hour-gate-report.test.ts — unit tests for the R1
 * quiet-hour gate-open versus dispatch-rate reduction
 * (WL-0MXP2AINO005N4UP, child of epic WL-0MXP29HVV009D883 AC1–AC3).
 *
 * Every fixture is an inline log record: the reducer is a pure leaf that never
 * touches the filesystem, the dispatch loop or the coordination dir, so the
 * suite is deterministic and offline (same convention as
 * `cross-host-slot-fairness.test.ts`).
 */

import { describe, it, expect } from 'vitest';
import {
  classifyGateEvidence,
  classifyQuietHourConstraint,
  parseCoordinationLogText,
  parseDispatchLogText,
  reduceQuietHourGateReport,
  formatQuietHourGateReport,
  hourOfDay,
  inQuietBand,
  type RootedCoordinationEntry,
  type QuietHourDispatchRecord,
} from './quiet-hour-gate-report.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';

/** A `kind: decision` entry with the gate-evidence fields the reducer reads. */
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

// ── hourOfDay / inQuietBand ───────────────────────────────────────────

describe('hourOfDay / inQuietBand', () => {
  it('reads the UTC hour from an ISO timestamp', () => {
    expect(hourOfDay('2026-12-18T23:59:59.000Z')).toBe(23);
    expect(hourOfDay('2026-12-18T00:00:00.000Z')).toBe(0);
  });

  it('returns null for an unparseable timestamp', () => {
    expect(hourOfDay('not-a-timestamp')).toBeNull();
    expect(hourOfDay(undefined)).toBeNull();
  });

  it('treats the quiet band as [start, end) hours', () => {
    expect(inQuietBand(0, { startHour: 0, endHour: 7 })).toBe(true);
    expect(inQuietBand(6, { startHour: 0, endHour: 7 })).toBe(true);
    expect(inQuietBand(7, { startHour: 0, endHour: 7 })).toBe(false);
    expect(inQuietBand(23, { startHour: 0, endHour: 7 })).toBe(false);
  });
});

// ── classifyGateEvidence ──────────────────────────────────────────────

describe('classifyGateEvidence', () => {
  it('is OPEN when a slot has been continuously free past the threshold', () => {
    expect(classifyGateEvidence(decision('2026-12-18T01:00:00.000Z'))).toBe('open');
    expect(
      classifyGateEvidence(
        decision('2026-12-18T01:00:00.000Z', { thresholdMetCount: 0, localIdleSeconds: 90, freeSlots: 1 }),
      ),
    ).toBe('open');
  });

  it('is OPEN on the proxy-authoritative idle-age path alone (no tracker count)', () => {
    expect(
      classifyGateEvidence(
        decision('2026-12-18T01:00:00.000Z', {
          thresholdMetCount: undefined,
          localIdleSeconds: 75,
          freeSlots: 2,
        }),
      ),
    ).toBe('open');
  });

  it('is CLOSED when the threshold is unmet, no slot is short, or the idle age is young', () => {
    const at = '2026-12-18T01:00:00.000Z';
    expect(classifyGateEvidence(decision(at, { thresholdMetCount: 0 }))).toBe('closed');
    expect(
      classifyGateEvidence(decision(at, { thresholdMetCount: 0, freeSlots: 0, localIdleSeconds: 5 })),
    ).toBe('closed');
    expect(classifyGateEvidence(decision(at, { thresholdMetCount: 0, localIdleSeconds: 5 }))).toBe(
      'closed',
    );
  });

  it('does not let a stale free-slot count override a met threshold', () => {
    // The two counts answer different questions (free+unowned NOW versus
    // continuously free for the threshold); the gate reads the latter.
    expect(classifyGateEvidence(decision('2026-12-18T01:00:00.000Z', { freeSlots: 0 }))).toBe('open');
  });

  it('is UNKNOWN when the entry carries no gate evidence at all', () => {
    expect(
      classifyGateEvidence(decision('2026-12-18T01:00:00.000Z', {
        thresholdMetCount: undefined,
        localIdleSeconds: undefined,
        freeSlots: undefined,
      })),
    ).toBe('unknown');
  });

  it('honours a non-default threshold', () => {
    const entry = decision('2026-12-18T01:00:00.000Z', {
      thresholdMetCount: 0,
      localIdleSeconds: 45,
      freeSlots: 1,
    });
    expect(classifyGateEvidence(entry, 60)).toBe('closed');
    expect(classifyGateEvidence(entry, 30)).toBe('open');
  });
});

// ── classifyQuietHourConstraint ───────────────────────────────────────

describe('classifyQuietHourConstraint', () => {
  it('maps the decision-log vocabulary onto the AC3 constraint families', () => {
    expect(classifyQuietHourConstraint('idle-age-qualified')).toBe('supply');
    expect(classifyQuietHourConstraint('dependency-blocked')).toBe('supply');
    expect(classifyQuietHourConstraint('idle-age-pending')).toBe('idle-threshold');
    expect(classifyQuietHourConstraint('cpu-saturated')).toBe('cpu-gate');
    expect(classifyQuietHourConstraint('audit-budget-saturated')).toBe('audit-cap');
    expect(classifyQuietHourConstraint('audit-tier-budget-skipped')).toBe('audit-cap');
    expect(classifyQuietHourConstraint('capacity-saturated')).toBe('capacity');
    expect(classifyQuietHourConstraint('host-budget-implement')).toBe('host-budget');
  });

  it('names a tooling failure instead of reading it as a scheduling refusal', () => {
    expect(classifyQuietHourConstraint('wl-error')).toBe('tooling');
    expect(classifyQuietHourConstraint('host-budget-reconcile-failed')).toBe('tooling');
  });

  it('separates an actual dispatch from a no-dispatch refusal', () => {
    expect(classifyQuietHourConstraint('dispatched')).toBe('dispatched');
  });

  it('never silently drops an unmapped reason', () => {
    expect(classifyQuietHourConstraint('brand-new-reason')).toBe('unclassified');
  });
});

// ── parse helpers ─────────────────────────────────────────────────────

describe('parseCoordinationLogText', () => {
  it('parses JSONL and skips malformed or blank lines', () => {
    const text = [
      JSON.stringify(decision('2026-12-18T01:00:00.000Z')),
      '',
      '{not json',
      JSON.stringify({ kind: 'coordination', operation: 'checkin', at: '2026-12-18T01:00:05.000Z' }),
    ].join('\n');
    expect(parseCoordinationLogText(text)).toHaveLength(2);
  });
});

describe('parseDispatchLogText', () => {
  it('keeps only real dispatch rows (kind + dispatchedAt)', () => {
    const text = [
      JSON.stringify({ kind: 'implement', dispatchedAt: '2026-12-18T01:00:00.000Z', itemId: 'WL-1' }),
      JSON.stringify({ at: '2026-12-18T01:00:01.000Z', message: 'reservation probe failed' }),
      '',
      'not json',
    ].join('\n');
    expect(parseDispatchLogText(text)).toHaveLength(1);
  });
});

// ── reduceQuietHourGateReport ─────────────────────────────────────────

describe('reduceQuietHourGateReport', () => {
  it('splits samples and dispatches into the quiet and other bands', () => {
    const records = [
      // 3 quiet-hour samples, 2 gate-open; 2 of them idle-age-qualified.
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-18T02:00:00.000Z', { reason: 'idle-age-qualified' })),
      rooted('ContextHub', decision('2026-12-18T03:00:00.000Z', { reason: 'cpu-saturated', thresholdMetCount: 0 })),
      // 2 day-time samples, both gate-open, one dispatched.
      rooted('ContextHub', decision('2026-12-18T10:00:00.000Z', { reason: 'dispatched' })),
      rooted('ContextHub', decision('2026-12-18T11:00:00.000Z')),
    ];
    const dispatches = [
      dispatch('ContextHub', '2026-12-18T02:30:00.000Z'),
      dispatch('ContextHub', '2026-12-18T10:30:00.000Z'),
    ];
    const report = reduceQuietHourGateReport({ records, dispatches });

    expect(report.quiet.decisionSamples).toBe(3);
    expect(report.quiet.gateOpenSamples).toBe(2);
    expect(report.quiet.gateEvidenceSamples).toBe(3);
    expect(report.quiet.gateOpenShare).toBeCloseTo(2 / 3);
    expect(report.quiet.dispatchEvents).toBe(1);
    // Reasons are tallied by count (descending), then name.
    expect(report.quiet.reasons).toEqual([
      { reason: 'idle-age-qualified', count: 2 },
      { reason: 'cpu-saturated', count: 1 },
    ]);
    expect(report.otherHours.decisionSamples).toBe(2);
    expect(report.otherHours.dispatchEvents).toBe(1);
    expect(report.window.decisionSamples).toBe(5);
    expect(report.window.dispatchEvents).toBe(2);
  });

  it('counts gate-open hours and dispatches per gate-open hour', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-18T01:30:00.000Z')),
      rooted('ContextHub', decision('2026-12-18T02:00:00.000Z', { thresholdMetCount: 0 })),
    ];
    const report = reduceQuietHourGateReport({
      records,
      dispatches: [
        dispatch('ContextHub', '2026-12-18T01:20:00.000Z'),
        dispatch('ContextHub', '2026-12-18T01:50:00.000Z'),
      ],
    });
    expect(report.quiet.gateOpenHours).toBe(1);
    expect(report.quiet.dispatchesPerGateOpenHour).toBe(2);
    // Two distinct root-hours sampled in the quiet band (01:00 and 02:00).
    expect(report.quiet.sampledHours).toBe(2);
  });

  it('reports the unknown-evidence share instead of dropping it', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z', {
        thresholdMetCount: undefined,
        localIdleSeconds: undefined,
        freeSlots: undefined,
        reason: 'audit-budget-divergence',
      })),
      rooted('ContextHub', decision('2026-12-18T02:00:00.000Z')),
    ];
    const report = reduceQuietHourGateReport({ records, dispatches: [] });
    expect(report.quiet.decisionSamples).toBe(2);
    expect(report.quiet.gateEvidenceSamples).toBe(1);
    expect(report.quiet.unknownEvidenceSamples).toBe(1);
    // Share is over the SAMPLES WITH EVIDENCE, never over all samples.
    expect(report.quiet.gateOpenShare).toBe(1);
  });

  it('yields null shares on an empty input rather than dividing by zero', () => {
    const report = reduceQuietHourGateReport({ records: [], dispatches: [] });
    expect(report.quiet.gateOpenShare).toBeNull();
    expect(report.quiet.dispatchesPerGateOpenHour).toBeNull();
    expect(report.bands).toHaveLength(24);
    expect(report.window.from).toBeNull();
  });

  it('ranks quiet-hour constraint families by count', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z', { reason: 'idle-age-qualified' })),
      rooted('ContextHub', decision('2026-12-18T02:00:00.000Z', { reason: 'idle-age-qualified' })),
      rooted('ContextHub', decision('2026-12-18T03:00:00.000Z', { reason: 'cpu-saturated' })),
    ];
    const report = reduceQuietHourGateReport({ records, dispatches: [] });
    expect(report.quiet.constraints.map((c) => [c.category, c.count])).toEqual([
      ['supply', 2],
      ['cpu-gate', 1],
    ]);
    expect(report.quiet.constraints[0]!.share).toBeCloseTo(2 / 3);
  });

  it('sums the check-in gate mix over the quiet band', () => {
    const records = [
      rooted('ContextHub', {
        kind: 'coordination',
        operation: 'checkin',
        reason: 'all-window-items-gated',
        dominantGate: 'producer-review',
        gateCounts: { 'producer-review': 3, 'audit-fresh': 1 },
        at: '2026-12-18T02:00:00.000Z',
      }),
      rooted('ContextHub', {
        kind: 'coordination',
        operation: 'checkin',
        dominantGate: 'audit-fresh',
        gateCounts: { 'audit-fresh': 2 },
        at: '2026-12-18T12:00:00.000Z',
      }),
    ];
    const report = reduceQuietHourGateReport({ records, dispatches: [] });
    expect(report.quiet.checkinGates).toEqual([
      { reason: 'producer-review', count: 3 },
      { reason: 'audit-fresh', count: 1 },
    ]);
    expect(report.quiet.checkinDominantGates).toEqual([{ reason: 'producer-review', count: 1 }]);
    expect(report.quiet.checkinReasons).toEqual([{ reason: 'all-window-items-gated', count: 1 }]);
    expect(report.otherHours.checkinGates).toEqual([{ reason: 'audit-fresh', count: 2 }]);
  });

  it('covers each root separately and reports its own window', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-19T01:00:00.000Z')),
      rooted('SorraAgents', decision('2026-12-18T09:00:00.000Z')),
    ];
    const report = reduceQuietHourGateReport({
      records,
      dispatches: [dispatch('ContextHub', '2026-12-18T01:30:00.000Z')],
    });
    expect(report.window.roots.map((r) => r.root)).toEqual(['ContextHub', 'SorraAgents']);
    const contextHub = report.window.roots[0]!;
    expect(contextHub.decisionSamples).toBe(2);
    expect(contextHub.daysCovered).toBe(2);
    expect(contextHub.firstAt).toBe('2026-12-18T01:00:00.000Z');
    expect(contextHub.lastAt).toBe('2026-12-19T01:00:00.000Z');
    expect(contextHub.dispatchEvents).toBe(1);
  });

  it('honours --from/--to bounds (from inclusive, to exclusive)', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-17T23:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-19T01:00:00.000Z')),
    ];
    const report = reduceQuietHourGateReport({
      records,
      dispatches: [],
      from: '2026-12-18T00:00:00.000Z',
      to: '2026-12-19T00:00:00.000Z',
    });
    expect(report.window.decisionSamples).toBe(1);
  });

  it('filters to a host when --host is given, and names the excluded rows', () => {
    const records = [
      rooted('ContextHub', decision('2026-12-18T01:00:00.000Z')),
      rooted('ContextHub', decision('2026-12-18T02:00:00.000Z', { hostName: 'other-host' })),
    ];
    const report = reduceQuietHourGateReport({ records, dispatches: [], hostName: 'test-host' });
    expect(report.window.decisionSamples).toBe(1);
    expect(report.window.excludedOtherHostSamples).toBe(1);
  });

  it('drops an out-of-window dispatch and attributes each kept one to its own root', () => {
    const records = [rooted('ContextHub', decision('2026-12-18T01:00:00.000Z'))];
    const report = reduceQuietHourGateReport({
      records,
      dispatches: [
        dispatch('SorraAgents', '2026-12-18T01:10:00.000Z'),
        dispatch('ContextHub', '2026-12-18T09:00:00.000Z'),
        dispatch('ContextHub', '2026-12-25T09:00:00.000Z'), // outside the window
      ],
      from: '2026-12-18T00:00:00.000Z',
      to: '2026-12-19T00:00:00.000Z',
    });
    expect(report.otherHours.dispatchEvents).toBe(1);
    expect(report.quiet.dispatchEvents).toBe(1);
    expect(report.window.dispatchEvents).toBe(2);
    expect(report.window.roots.find((r) => r.root === 'SorraAgents')?.dispatchEvents).toBe(1);
    expect(report.window.roots.find((r) => r.root === 'ContextHub')?.dispatchEvents).toBe(1);
  });

  it('records the retention budget that bounds the window', () => {
    const report = reduceQuietHourGateReport({ records: [], dispatches: [] });
    expect(report.retention.maxEntries).toBe(1000);
    expect(report.retention.maxRotatedFiles).toBe(4);
    expect(report.retention.retainedEntryBudget).toBe(5000);
    expect(report.caveats.length).toBeGreaterThan(0);
  });
});

// ── formatQuietHourGateReport ─────────────────────────────────────────

describe('formatQuietHourGateReport', () => {
  it('renders the window, the 24-band table and the quiet-hour reason mix', () => {
    const records = [rooted('ContextHub', decision('2026-12-18T01:00:00.000Z'))];
    const report = reduceQuietHourGateReport({
      records,
      dispatches: [dispatch('ContextHub', '2026-12-18T01:30:00.000Z')],
    });
    const md = formatQuietHourGateReport(report);
    expect(md).toContain('## Window and retention');
    expect(md).toContain('## Gate-open versus dispatch by hour of day');
    expect(md).toContain('## Quiet hour (00:00–07:00) no-dispatch mix');
    expect(md).toContain('ContextHub');
    expect(md).toContain('idle-age-qualified');
  });
});