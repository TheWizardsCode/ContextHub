/**
 * packages/herdr/src/downtime-worker.fairness-selfcheck.test.ts — the periodic
 * fairness self-check (WL-0MXPE9D5Y001G1F1, parent WL-0MXPCY08O002C0EQ R6/AC7).
 *
 * The self-check reads the EXISTING decision rows (read-only) and emits one
 * `fairness-violation` decision record per breached documented threshold:
 *
 *  1. even share — a root's dispatch share exceeds 2× the even share across
 *     the active roots in the window;
 *  2. run length — any `consecutiveRunLength > 2` (RUN_LENGTH_CEILING);
 *  3. selection override — the `selectedRoot != dispatchingRoot` ratio exceeds
 *     its ceiling on a sufficient sample of dispatches.
 *
 * Both pass and breach cases run against synthetic decision rows; the wiring
 * tests drive the real pass over a temporary coordination log so the emitted
 * record's reason, fields and non-blocking contract are pinned.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { CoordinationLogEntry } from './downtime-log-coordination.js';
import { createTempDirTracker } from './downtime-worker.fixtures.js';
import {
  DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES,
  FAIRNESS_VIOLATION_REASON,
  evaluateFairnessSelfCheck,
  maybeRunFairnessSelfCheckPass,
  runFairnessSelfCheckPass,
} from './downtime-worker.fairness-selfcheck.js';
import type { OrchestratorConfig } from './downtime-worker.orchestrator-dispatch.js';
import { buildOrchestratorContext } from './downtime-worker.orchestrator.js';
import type { DowntimeWorkerConfig } from './downtime-worker.worker-contract.js';
import type { DowntimePoller } from './downtime-worker.types.js';

const NOW = Date.parse('2026-12-16T12:00:00Z');
const IN_WINDOW = new Date(NOW - 60 * 60_000).toISOString();

/** One synthetic successful dispatch decision row. */
function dispatchRow(
  root: string,
  at: string,
  opts: { selectedRoot?: string | null; run?: number } = {},
): CoordinationLogEntry {
  return {
    kind: 'decision',
    operation: 'dispatch',
    outcome: 'dispatched',
    dispatchingRoot: root,
    ...(opts.selectedRoot !== undefined ? { selectedRoot: opts.selectedRoot } : {}),
    ...(opts.run !== undefined ? { consecutiveRunLength: opts.run } : {}),
    at,
  };
}

/** Build `n` balanced dispatch rows spread evenly over `roots`. */
function balancedRows(roots: readonly string[], n: number, at = IN_WINDOW): CoordinationLogEntry[] {
  return Array.from({ length: n }, (_, i) =>
    dispatchRow(roots[i % roots.length], at, { selectedRoot: roots[i % roots.length], run: 1 }),
  );
}

describe('evaluateFairnessSelfCheck (pure)', () => {
  it('passes balanced decision rows (no threshold breached)', () => {
    // 10 dispatches over three roots (4/3/3): even share 3.33, 2× = 6.67 — all
    // roots within it; runs are 1; every dispatch served the selected root.
    const rows = [
      ...balancedRows(['alpha', 'beta', 'gamma'], 9),
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha', run: 1 }),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.pass).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.dispatches).toBe(10);
    expect(result.activeRoots).toEqual(['alpha', 'beta', 'gamma']);
  });

  it('passes at exactly twice the even share (the breach is strictly greater)', () => {
    // Three roots, total 9 → even share 3; root A has exactly 6 = 2×3 → pass.
    const rows = [
      ...Array.from({ length: 6 }, () => dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha' })),
      ...Array.from({ length: 2 }, () => dispatchRow('beta', IN_WINDOW, { selectedRoot: 'beta' })),
      dispatchRow('gamma', IN_WINDOW, { selectedRoot: 'gamma' }),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.violations.filter((v) => v.threshold === 'even-share')).toEqual([]);
  });

  it('flags a root whose share exceeds twice the even share, naming it', () => {
    // The 2026-12-15 live shape: 65 dispatches over 4 roots,
    // SorraAgents 39 / ContextHub 15 / AI_Hell 6 / tce-the-rising 5.
    // Even share 16.25 → 2× limit 32.5 → SorraAgents 39 breaches.
    const counts: Array<[string, number]> = [
      ['sorra', 39],
      ['context', 15],
      ['aihell', 6],
      ['tce', 5],
    ];
    const rows = counts.flatMap(([root, n]) =>
      Array.from({ length: n }, () => dispatchRow(root, IN_WINDOW, { selectedRoot: root })),
    );
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.pass).toBe(false);
    const share = result.violations.find((v) => v.threshold === 'even-share');
    expect(share).toBeDefined();
    expect(share?.roots).toEqual(['sorra']);
    expect(share?.detail).toContain('39/65');
    expect(share?.detail).toContain('32.5');
    // No spurious run-length or override violation on this balanced-selection data.
    expect(result.violations.map((v) => v.threshold)).toEqual(['even-share']);
  });

  it('flags consecutiveRunLength above the ceiling, naming the offending root', () => {
    const rows = [
      ...balancedRows(['alpha', 'beta'], 6),
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha', run: 3 }),
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha', run: 8 }),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    const run = result.violations.find((v) => v.threshold === 'run-length');
    expect(run).toBeDefined();
    expect(run?.roots).toEqual(['alpha']);
    expect(run?.detail).toContain('8');
    expect(run?.detail).toContain('2');
  });

  it('does not flag a run length of exactly the ceiling (2)', () => {
    const rows = Array.from({ length: 4 }, () =>
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha', run: 2 }),
    );
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.violations.filter((v) => v.threshold === 'run-length')).toEqual([]);
  });

  it('flags a selection-override ratio above its ceiling on a sufficient sample', () => {
    // 10 dispatches, 7 of which dispatched a root other than selectedRoot (70% > 50%).
    const dispatchCounts: Array<[string, number]> = [
      ['alpha', 7],
      ['beta', 3],
    ];
    const rows = dispatchCounts.flatMap(([root, n]) =>
      Array.from({ length: n }, () =>
        dispatchRow(root, IN_WINDOW, { selectedRoot: root === 'alpha' ? 'beta' : root }),
      ),
    );
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    const override = result.violations.find((v) => v.threshold === 'selection-override');
    expect(override).toBeDefined();
    expect(override?.roots).toEqual(['alpha']);
    expect(override?.detail).toContain('7/10');
    // 7/10 is also within the even-share limit? even share 5, 2× = 10 → 7 ≤ 10 → no share breach.
    expect(result.violations.map((v) => v.threshold)).toEqual(['selection-override']);
  });

  it('does not judge the override ratio below the minimum sample size', () => {
    // Two dispatches, both overridden (100%) — below the default 8-sample floor.
    const rows = [
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'beta' }),
      dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'beta' }),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(DEFAULT_FAIRNESS_MIN_SELECTION_SAMPLES).toBeGreaterThan(2);
    expect(result.violations.filter((v) => v.threshold === 'selection-override')).toEqual([]);
  });

  it('ignores rows outside the evaluation window', () => {
    const old = new Date(NOW - 7 * 60 * 60_000).toISOString();
    // A run-length breach and an unbalanced share that both fall outside the 6 h window.
    const rows = [
      ...balancedRows(['alpha', 'beta'], 6),
      ...Array.from({ length: 30 }, () =>
        dispatchRow('alpha', old, { selectedRoot: 'alpha', run: 9 }),
      ),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.pass).toBe(true);
    expect(result.dispatches).toBe(6);
  });

  it('skips non-decision, header-only and malformed rows', () => {
    const rows: CoordinationLogEntry[] = [
      { kind: 'coordination', operation: 'checkin', instanceId: 'i1', at: IN_WINDOW },
      { kind: 'coordination', operation: 'prune', at: IN_WINDOW },
      { kind: 'decision', operation: 'no-dispatch', reason: 'review-queue-hold', selectedRoot: 'alpha', at: IN_WINDOW },
      // A decision row with a malformed run length is ignored for that check.
      { ...dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha' }), consecutiveRunLength: Number.NaN },
      ...balancedRows(['alpha', 'beta'], 4),
    ];
    const result = evaluateFairnessSelfCheck(rows, { now: NOW });
    expect(result.pass).toBe(true);
    expect(result.dispatches).toBe(5); // 4 balanced + 1 NaN-run dispatch row
    expect(result.activeRoots).toEqual(['alpha', 'beta']);
  });

  it('returns pass with zero violations for an empty history', () => {
    const result = evaluateFairnessSelfCheck([], { now: NOW });
    expect(result.pass).toBe(true);
    expect(result.violations).toEqual([]);
    expect(result.dispatches).toBe(0);
  });
});

describe('runFairnessSelfCheckPass (worker writer)', () => {
  let tmp: ReturnType<typeof createTempDirTracker>;

  beforeEach(() => {
    tmp = createTempDirTracker();
  });
  afterEach(() => {
    tmp.cleanup();
  });

  function buildWorker(cwd: string, recordDecisionSpy = vi.fn().mockResolvedValue(undefined)) {
    const poller = {
      poll: vi.fn().mockResolvedValue(null),
      isPolling: vi.fn().mockReturnValue(false),
    } as unknown as DowntimePoller;
    const config = {
      enabled: true,
      thresholdMs: 1_000,
      requiredFreeSlots: 1,
      model: 'test-model',
      cwd,
      noCandidateCooldownMs: 60_000,
    };
    const opts: DowntimeWorkerConfig = {
      poller,
      deps: { recordDecision: recordDecisionSpy } as unknown as DowntimeWorkerConfig['deps'],
      config: () => config,
    };
    const ctx = buildOrchestratorContext(opts);
    const cfg = config as unknown as OrchestratorConfig;
    return { ctx, cfg, recordDecisionSpy };
  }

  function writeLog(cwd: string, rows: CoordinationLogEntry[]): void {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      join(cwd, '.worklog', 'downtime-coordination.log'),
      rows.map((row) => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    );
  }

  it('emits a fairness-violation record per breached threshold, non-blocking', async () => {
    const cwd = tmp.make('fairness-selfcheck-');
    writeLog(cwd, [
      ...Array.from({ length: 12 }, () => dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'beta', run: 4 })),
      ...Array.from({ length: 3 }, () => dispatchRow('beta', IN_WINDOW, { selectedRoot: 'beta', run: 1 })),
      ...Array.from({ length: 2 }, () => dispatchRow('gamma', IN_WINDOW, { selectedRoot: 'gamma', run: 1 })),
    ]);
    const { ctx, cfg, recordDecisionSpy } = buildWorker(cwd);

    const result = await runFairnessSelfCheckPass(ctx, cfg, NOW);

    expect(result.pass).toBe(false);
    const thresholds = result.violations.map((v) => v.threshold).sort();
    expect(thresholds).toContain('even-share');
    expect(thresholds).toContain('run-length');
    expect(recordDecisionSpy).toHaveBeenCalledTimes(thresholds.length);

    const [entry, writtenCwd] = recordDecisionSpy.mock.calls[0] as [CoordinationLogEntry, string];
    expect(writtenCwd).toBe(cwd);
    expect(entry.kind).toBe('decision');
    expect(entry.reason).toBe(FAIRNESS_VIOLATION_REASON);
    expect(typeof entry.fairnessThreshold).toBe('string');
    expect(Array.isArray(entry.fairnessRoots)).toBe(true);
    expect(entry.fairnessRoots?.length).toBeGreaterThan(0);
    expect(typeof entry.fairnessDetail).toBe('string');
    // Alert, not a refusal: the header blocking token is untouched.
    expect(ctx.blockReason).toBeNull();

    const runRecord = (recordDecisionSpy.mock.calls as Array<[CoordinationLogEntry]>)
      .map(([row]) => row)
      .find((row) => row.fairnessThreshold === 'run-length');
    expect(runRecord?.fairnessRoots).toEqual(['alpha']);
  });

  it('writes nothing when the window passes', async () => {
    const cwd = tmp.make('fairness-selfcheck-pass-');
    writeLog(cwd, balancedRows(['alpha', 'beta', 'gamma'], 9));
    const { ctx, cfg, recordDecisionSpy } = buildWorker(cwd);

    const result = await runFairnessSelfCheckPass(ctx, cfg, NOW);

    expect(result.pass).toBe(true);
    expect(recordDecisionSpy).not.toHaveBeenCalled();
  });

  it('maybeRunFairnessSelfCheckPass is cadence-limited per interval', async () => {
    const cwd = tmp.make('fairness-selfcheck-cadence-');
    writeLog(cwd, [
      ...Array.from({ length: 10 }, () => dispatchRow('alpha', IN_WINDOW, { selectedRoot: 'alpha', run: 5 })),
    ]);
    const { ctx, cfg, recordDecisionSpy } = buildWorker(cwd);
    const warn = vi.fn();

    maybeRunFairnessSelfCheckPass(ctx, cfg, NOW, warn);
    // The pass is fire-and-forget over async file reads: wait for its record.
    await vi.waitFor(() => expect(recordDecisionSpy).toHaveBeenCalled());
    const firstCalls = recordDecisionSpy.mock.calls.length;
    expect(firstCalls).toBeGreaterThan(0);

    // A second tick inside the 30-minute cadence does not re-run the pass.
    maybeRunFairnessSelfCheckPass(ctx, cfg, NOW + 60_000, warn);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(recordDecisionSpy.mock.calls.length).toBe(firstCalls);

    // Past the cadence the pass runs again.
    maybeRunFairnessSelfCheckPass(ctx, cfg, NOW + 31 * 60_000, warn);
    await vi.waitFor(() =>
      expect(recordDecisionSpy.mock.calls.length).toBeGreaterThan(firstCalls),
    );
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails open on an unreadable coordination log', async () => {
    const cwd = tmp.make('fairness-selfcheck-missing-');
    const { ctx, cfg, recordDecisionSpy } = buildWorker(cwd);

    const result = await runFairnessSelfCheckPass(ctx, cfg, NOW);
    expect(result.pass).toBe(true);
    expect(recordDecisionSpy).not.toHaveBeenCalled();
  });
});
