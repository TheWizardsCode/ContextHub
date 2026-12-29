/**
 * packages/herdr/src/downtime-worker.fairness-invariant.test.ts — the
 * failing-first fairness INVARIANT (four roots).
 *
 * Parent: WL-0MWKE9VF800101V9 (Dispatcher seems to unevenly distribute work).
 * Work item: WL-0MWKY0ZQI004UZXR (Failing-first fairness invariant test, four
 * roots; parent AC1).
 *
 * The invariant (parent AC1): when two or more roots have ADMISSIBLE offers and
 * surplus capacity exists, no root may be dispatched more than TWICE in
 * succession.
 *
 * This started RED-pinned with `it.fails(...)` (the repo's established
 * convention, e.g. WL-0MWGRKLLG0035PLG): it drives a four-root coordination
 * file whose offers are interleaved admissible/held and asserts the bound.
 * Against the old selection path it FAILED, because only the tick's selected
 * root was rotated and a held selected root was never charged, so the earliest
 * file-order admissible root won every slot (see
 * `downtime-worker.fairness-diagnosis.test.ts`). The fix item
 * (WL-0MWKY1839000JM5O) rotates the whole admissible candidate set and flipped
 * `it.fails(` → `it(` here — the scenario is unchanged.
 *
 * The run-length source is the MACHINE-scoped run ledger (WL-0MWT3Z9M9002Z9BF,
 * `downtime-run-by-root.json`), so the second describe below seeds it directly
 * to prove the twice-in-succession bound defers the ceiling root, that a
 * corrupt/absent ledger fails open to today's ordering, and that a run SPANS a
 * leadership hand-off (two dispatches to A by leader 1, then a leader-2 tick
 * reads the SAME machine ledger and still defers A).
 *
 * Deterministic: no live `wl`, no real coordination directory, injected clock.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dispatchFromCoordination,
  runCoordinationCheckIn,
  type DowntimeWorkerDeps,
  type DowntimeItemInfo,
} from './downtime-worker.js';
import {
  ROUND_ROBIN_BY_ROOT_FILE_NAME,
  loadRoundRobinCursor,
  type RoundRobinByRootData,
} from './downtime-round-robin-by-root.js';
import { RUN_LEDGER_FILE_NAME, writeDispatchRunLocked } from './downtime-run-ledger.js';
import { appendCoordinationLogEntry } from './downtime-log-coordination.js';
import {
  RUN_LENGTH_CEILING,
  deferRunLengthCeilingRoot,
  dispatchDecisionFairness,
  eligibleOfferRoots,
  selectedRootForTick,
} from './downtime-worker.fairness.js';
import { getEntry, withCoordLock, type CoordinationEntry } from './coordination.js';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'herdr-fairness-invariant-'));
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

function itemInfo(overrides: Partial<DowntimeItemInfo> & { id: string }): DowntimeItemInfo {
  return {
    id: overrides.id,
    title: overrides.title ?? `Item ${overrides.id}`,
    status: overrides.status ?? 'open',
    stage: overrides.stage ?? 'idea',
    priority: overrides.priority,
    risk: overrides.risk,
    effort: overrides.effort,
    auditedAt: overrides.auditedAt,
    updatedAt: overrides.updatedAt,
    sortIndex: overrides.sortIndex,
    needsProducerReview: overrides.needsProducerReview,
    assignee: overrides.assignee,
    deletedBy: overrides.deletedBy,
  };
}

/** A non-critical implement candidate (eligible unless a gate holds it). */
function implementItem(id: string): DowntimeItemInfo {
  return itemInfo({ id, status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S' });
}

/** A prep candidate (never held by the review / CPU / slot gates). */
function planItem(id: string): DowntimeItemInfo {
  return itemInfo({ id, status: 'open', stage: 'intake_complete' });
}

function makeEntry(instanceId: string, workItemId: string, root: string): CoordinationEntry {
  const now = new Date().toISOString();
  return {
    instanceId,
    workItemId,
    directory: root,
    worklogRoot: root,
    assignedAt: now,
    lastUpdated: now,
  };
}

function makeDeps(overrides: Partial<DowntimeWorkerDeps> = {}): DowntimeWorkerDeps {
  return {
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
    getNextImplementCandidate: vi.fn().mockResolvedValue(null),
    getNextCriticalCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [] }),
    claimItem: vi.fn().mockResolvedValue({ ok: true }),
    spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
    recordDispatch: vi.fn().mockResolvedValue(true),
    recordDispatchFailure: vi.fn().mockResolvedValue(undefined),
    rollbackClaim: vi.fn().mockResolvedValue(true),
    recordError: vi.fn().mockResolvedValue(undefined),
    getDueScheduledPrompt: vi.fn().mockResolvedValue(null),
    recordScheduledPromptTrigger: vi.fn().mockResolvedValue(true),
    readCodeFreezeStatus: vi.fn().mockReturnValue('not-frozen'),
    fetchItem: vi.fn().mockResolvedValue({ ok: true, info: itemInfo({ id: 'WL-X', stage: 'idea' }) }),
    getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: false }),
    getReviewQueueCount: vi.fn().mockResolvedValue(0),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({ ok: true, count: 0, paneIds: [], records: [] }),
    ...overrides,
  } as DowntimeWorkerDeps;
}

/** Longest run of the same root in a dispatch sequence. */
function maxConsecutiveRun(sequence: readonly string[]): number {
  let best = 0;
  let cur = 1;
  for (let i = 1; i < sequence.length; i += 1) {
    if (sequence[i] === sequence[i - 1]) {
      cur += 1;
    } else {
      best = Math.max(best, cur);
      cur = 1;
    }
  }
  return sequence.length === 0 ? 0 : Math.max(best, cur);
}

describe('fairness invariant — four roots (parent AC1)', () => {
  it(
    'no root is dispatched more than twice in succession while a peer has an admissible offer',
    async () => {
      // Four roots, file order [A, B, C, D]. A and B are HELD (deep review
      // queue); C and D have admissible prep offers. A is the least recently
      // served, so it is selected on every tick and (being held) never charged
      // — the residual defect. Today the fall-through lands on C, the earliest
      // file-order admissible root, on every tick.
      const seed: RoundRobinByRootData = {
        '/repo/a': '2026-01-01T00:00:00.000Z', // oldest, HELD
        '/repo/b': '2026-01-02T00:00:00.000Z', // HELD
        '/repo/c': '2026-01-03T00:00:00.000Z', // admissible
        '/repo/d': '2026-01-04T00:00:00.000Z', // admissible
      };
      writeFileSync(join(testDir, ROUND_ROBIN_BY_ROOT_FILE_NAME), JSON.stringify(seed), 'utf-8');

      const baseNow = Date.UTC(2026, 0, 10, 0, 0, 0);
      const dispatchedRoot: string[] = [];

      for (let tick = 0; tick < 6; tick += 1) {
        const deps = makeDeps({
          // A and B are deep (held); C and D are shallow (admissible).
          getReviewQueueCount: vi.fn().mockImplementation(async (root: string) =>
            root === '/repo/a' || root === '/repo/b' ? 999 : 0,
          ),
          fetchItem: vi.fn().mockImplementation(async (id: string) => {
            if (id === 'WL-A' || id === 'WL-B') return { ok: true, info: implementItem(id) };
            return { ok: true, info: planItem(id) };
          }),
        });
        const entries = [
          makeEntry('inst-a', 'WL-A', '/repo/a'),
          makeEntry('inst-b', 'WL-B', '/repo/b'),
          makeEntry('inst-c', 'WL-C', '/repo/c'),
          makeEntry('inst-d', 'WL-D', '/repo/d'),
        ];
        const outcome = await dispatchFromCoordination(
          deps,
          entries,
          {
            model: 'plan',
            cwd: '/repo',
            coordinationDir: testDir,
            browseItemCount: 20,
            // Surplus capacity: no slot gate may explain a hold.
            freeSlots: 8,
            effectiveFreeSlots: 8,
          },
          baseNow + tick * 60_000,
        );
        expect(outcome.dispatched).toBe(true);
        const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
        const root = prompt.includes('WL-C') ? '/repo/c' : prompt.includes('WL-D') ? '/repo/d' : 'other';
        dispatchedRoot.push(root);
      }

      // The bound under test: no root wins more than twice in succession.
      expect(maxConsecutiveRun(dispatchedRoot)).toBeLessThanOrEqual(2);
      // Both admissible roots must get a share (no starvation).
      expect(new Set(dispatchedRoot)).toEqual(new Set(['/repo/c', '/repo/d']));
    },
  );
});

// ── Run-length bound: the machine-scoped run ledger is the source ──
//
// Parent AC1's bound is enforced from the fairness metric's ONLY run-length
// source (the machine-scoped run ledger, WL-0MWT3Z9M9002Z9BF), never the
// leader's own decision log. These specs seed the ledger directly: with a
// twice-dispatched root due, the order defers it behind an admissible peer;
// with no/less/corrupt history, or in the single-slot band, ordering stays
// exactly as today (fail-open).

/** Seed the machine run ledger with `length` consecutive dispatches to `root`. */
function seedRunLedger(coordinationDir: string, root: string, length: number): void {
  mkdirSync(coordinationDir, { recursive: true });
  writeFileSync(
    join(coordinationDir, RUN_LEDGER_FILE_NAME),
    JSON.stringify({
      root,
      runLength: length,
      at: '2026-01-01T00:00:00.000Z',
    }),
    'utf-8',
  );
}

/**
 * Record a run the way the production charge does (lock held, write under it)
 * without touching the seeded cursor — used to simulate a PREVIOUS leader's
 * dispatches for the hand-off spec.
 */
function recordRun(root: string, now: number): void {
  const written = withCoordLock(testDir, () => writeDispatchRunLocked(testDir, root, now));
  if (written === null) throw new Error('coordination lock unavailable in test');
}

/** A dispatched decision row as the fallback scan reads it. */
function dispatchDecisionRow(root: string, runLength: number) {
  return {
    kind: 'decision' as const,
    operation: 'dispatch' as const,
    outcome: 'dispatched' as const,
    instanceId: 'inst-a',
    reason: 'dispatched',
    dispatchingRoot: root,
    consecutiveRunLength: runLength,
    at: '2026-01-01T00:00:00.000Z',
  };
}

/** Two plan-offering roots, `A` strictly due (oldest) and `B` newer. */
function twoPlanRootEntries(): CoordinationEntry[] {
  return [
    makeEntry('inst-a', 'WL-A', '/repo/a'),
    makeEntry('inst-b', 'WL-B', '/repo/b'),
  ];
}

function twoPlanRootDeps(): DowntimeWorkerDeps {
  return makeDeps({
    fetchItem: vi.fn().mockImplementation(async (id: string) => ({
      ok: true,
      info: planItem(id),
    })),
  });
}

const BASE_NOW = Date.UTC(2026, 0, 10, 0, 0, 0);

describe('run-length bound — machine run ledger is the only accounting source (parent AC1)', () => {
  it('defers a root that already dispatched twice in succession behind an admissible peer', async () => {
    seedCursorForDeferral();
    seedRunLedger(testDir, '/repo/a', 2);
    const deps = twoPlanRootDeps();

    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-B');
    expect(prompt).not.toContain('WL-A');
    // Only the dispatching peer is charged; the deferred root keeps its due time.
    const cursor = loadRoundRobinCursor(testDir);
    expect(cursor['/repo/b']).toBe(new Date(BASE_NOW).toISOString());
    expect(cursor['/repo/a']).toBe('2026-01-01T00:00:00.000Z');
  });

  it('does not defer before the ceiling: a single previous dispatch keeps the due root first', async () => {
    seedCursorForDeferral();
    seedRunLedger(testDir, '/repo/a', 1);
    const deps = twoPlanRootDeps();

    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-A');
  });

  it('fails open with no run ledger: the due root still dispatches (today’s ordering)', async () => {
    seedCursorForDeferral();
    const deps = twoPlanRootDeps();

    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-A');
  });

  it('fails open on a corrupt run ledger: ordering degrades and the tick still dispatches', async () => {
    seedCursorForDeferral();
    writeFileSync(
      join(testDir, RUN_LEDGER_FILE_NAME),
      'not-json{{{\n{"kind":\n',
      'utf-8',
    );
    const deps = twoPlanRootDeps();

    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-A');
  });

  it('applies the bound at any free-slot count: a single free slot defers the ceiling root behind an admissible peer', async () => {
    // WL-0MXPE6KG6009F689 (parent AC1/AC2) inverted the old precondition: the
    // bound is no longer disabled at a single free slot (`freeSlots > 1`). The
    // ceiling root IS deferred whenever a peer root has an admissible offer, so
    // the peer takes the single slot (the free-slot count plays no part).
    seedCursorForDeferral();
    seedRunLedger(testDir, '/repo/a', 2);
    const deps = twoPlanRootDeps();

    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 1,
        effectiveFreeSlots: 1,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-B');
    expect(prompt).not.toContain('WL-A');
  });

  it('selection stays a pure read: a held tick leaves the cursor file byte-identical', async () => {
    const cursorPath = join(testDir, ROUND_ROBIN_BY_ROOT_FILE_NAME);
    writeFileSync(
      cursorPath,
      JSON.stringify({
        '/repo/a': '2026-01-01T00:00:00.000Z',
        '/repo/b': '2026-01-02T00:00:00.000Z',
      }),
      'utf-8',
    );
    const before = readFileSync(cursorPath, 'utf-8');
    const deps = makeDeps({
      // Both non-critical implement offers are genuinely gate-held.
      getReviewQueueCount: vi.fn().mockResolvedValue(999),
      fetchItem: vi.fn().mockImplementation(async (id: string) => ({
        ok: true,
        info: implementItem(id),
      })),
    });

    const outcome = await dispatchFromCoordination(
      deps,
      [
        makeEntry('inst-a', 'WL-A', '/repo/a'),
        makeEntry('inst-b', 'WL-B', '/repo/b'),
      ],
      {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('review-queue-hold');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(readFileSync(cursorPath, 'utf-8')).toBe(before);
  });
});

/** Seed the cursor so `/repo/a` is due (oldest) and `/repo/b` is newer. */
function seedCursorForDeferral(): void {
  writeFileSync(
    join(testDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
    JSON.stringify({
      '/repo/a': '2026-01-01T00:00:00.000Z',
      '/repo/b': '2026-01-03T00:00:00.000Z',
    }),
    'utf-8',
  );
}

// ── Run spans a leadership hand-off (WL-0MWT3Z9M9002Z9BF AC2) ──────────
//
// The original defect: run length was derived from the LEADER'S OWN decision
// log, so after a hand-off to a different root the new leader saw an empty log
// and the ceiling failed open (a run could reach 3). This spec proves the fix:
// leader 2 reads the SAME machine ledger leader 1 wrote, so the bound survives
// the hand-off. (Against the old per-leader-log source, leader 2's own log is
// empty here, so A would NOT have been deferred and the run would have reset.)
describe('run-length bound — a run spans a leadership hand-off (parent AC1)', () => {
  it('defers the ceiling root for a NEW leader reading the machine ledger', async () => {
    const leaderOne = join(testDir, 'leader-1');
    const leaderTwo = join(testDir, 'leader-2');
    mkdirSync(join(leaderOne, '.worklog'), { recursive: true });
    mkdirSync(join(leaderTwo, '.worklog'), { recursive: true });
    seedCursorForDeferral();

    // Leader 1 dispatches to /repo/a twice (recorded under its own leadership).
    recordRun('/repo/a', BASE_NOW);
    recordRun('/repo/a', BASE_NOW + 1);

    // Leadership hands off: leader 2 runs a tick from a DIFFERENT root. Its own
    // decision log is empty, so only the shared machine ledger can enforce the
    // bound.
    expect(existsSync(join(leaderTwo, '.worklog', 'downtime-coordination.log'))).toBe(false);
    const deps = twoPlanRootDeps();
    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: leaderTwo,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW + 60_000,
    );

    // A has already run twice, so the admissible peer B must be served — the
    // run stays <= 2 across the hand-off.
    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-B');
    expect(prompt).not.toContain('WL-A');
  });

  it('a fresh run after a hand-off is NOT deferred (control: the ledger really is read)', async () => {
    const leaderTwo = join(testDir, 'leader-2-control');
    mkdirSync(join(leaderTwo, '.worklog'), { recursive: true });
    seedCursorForDeferral();

    // Leader 1's last two dispatches went to /repo/b (not the due root A), so
    // the ceiling root A has no run and must dispatch first.
    recordRun('/repo/b', BASE_NOW);
    recordRun('/repo/b', BASE_NOW + 1);

    const deps = twoPlanRootDeps();
    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: leaderTwo,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW + 60_000,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-A');
  });
});

// ── Fail-open fallback chain (WL-0MWT54AR8005LMKN AC4) ─────────────────
//
// The machine ledger is the primary source. When it is missing or unreadable
// (an upgrade / ledger-loss boundary) the read MUST fall back to the leader's
// own ROTATED decision log, then to `1` — never to a hard failure and never to
// a blocked dispatch.
describe('run-length source — decision-log fallback when the ledger is absent/unreadable', () => {
  it('falls back to the leader\'s rotated decision log when the ledger is missing', async () => {
    const leaderTwo = join(testDir, 'leader-2-fallback-missing');
    mkdirSync(join(leaderTwo, '.worklog'), { recursive: true });
    seedCursorForDeferral();
    // The leader's OWN log still shows A's run (older generations are included).
    await appendCoordinationLogEntry(leaderTwo, dispatchDecisionRow('/repo/a', 1));
    await appendCoordinationLogEntry(leaderTwo, dispatchDecisionRow('/repo/a', 2));
    expect(existsSync(join(testDir, RUN_LEDGER_FILE_NAME))).toBe(false);

    const deps = twoPlanRootDeps();
    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: leaderTwo,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW + 60_000,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-B');
    expect(prompt).not.toContain('WL-A');
    // The consumed dispatch recreated the ledger for the next tick.
    expect(existsSync(join(testDir, RUN_LEDGER_FILE_NAME))).toBe(true);
  });

  it('falls back to the decision log when the ledger is corrupt', async () => {
    const leaderTwo = join(testDir, 'leader-2-fallback-corrupt');
    mkdirSync(join(leaderTwo, '.worklog'), { recursive: true });
    seedCursorForDeferral();
    writeFileSync(join(testDir, RUN_LEDGER_FILE_NAME), 'not-json{{{\n', 'utf-8');
    await appendCoordinationLogEntry(leaderTwo, dispatchDecisionRow('/repo/a', 1));
    await appendCoordinationLogEntry(leaderTwo, dispatchDecisionRow('/repo/a', 2));

    const deps = twoPlanRootDeps();
    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: leaderTwo,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW + 60_000,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    expect(prompt).toContain('WL-B');
    expect(prompt).not.toContain('WL-A');
  });

  it('fails open to today\'s ordering when neither the ledger nor the log has a run', async () => {
    const leaderTwo = join(testDir, 'leader-2-no-history');
    mkdirSync(join(leaderTwo, '.worklog'), { recursive: true });
    seedCursorForDeferral();

    const deps = twoPlanRootDeps();
    const outcome = await dispatchFromCoordination(
      deps,
      twoPlanRootEntries(),
      {
        model: 'plan',
        cwd: leaderTwo,
        coordinationDir: testDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW + 60_000,
    );

    expect(outcome.dispatched).toBe(true);
    const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
    // No history anywhere → no deferral; the due root A still dispatches.
    expect(prompt).toContain('WL-A');
  });
});

describe('deferRunLengthCeilingRoot — pure ordering rule', () => {
  const order = ['/repo/a', '/repo/b', '/repo/c'];

  it('moves the ceiling root behind every peer', () => {
    expect(deferRunLengthCeilingRoot(order, { root: '/repo/a', length: 2 }, true)).toEqual([
      '/repo/b',
      '/repo/c',
      '/repo/a',
    ]);
  });

  it('defers a ceiling root found anywhere in the order (not just first)', () => {
    expect(deferRunLengthCeilingRoot(order, { root: '/repo/b', length: 3 }, true)).toEqual([
      '/repo/a',
      '/repo/c',
      '/repo/b',
    ]);
  });

  it('leaves the order untouched below the ceiling', () => {
    expect(deferRunLengthCeilingRoot(order, { root: '/repo/a', length: 1 }, true)).toEqual(order);
  });

  it('leaves the order untouched without surplus capacity', () => {
    expect(deferRunLengthCeilingRoot(order, { root: '/repo/a', length: 2 }, false)).toEqual(order);
  });

  it('leaves the order untouched when the ceiling root is not a candidate', () => {
    expect(
      deferRunLengthCeilingRoot(order, { root: '/repo/elsewhere', length: 2 }, true),
    ).toEqual(order);
  });

  it('leaves a single-candidate order untouched', () => {
    expect(deferRunLengthCeilingRoot(['/repo/a'], { root: '/repo/a', length: 2 }, true)).toEqual([
      '/repo/a',
    ]);
  });

  it('is pure: the input array is never mutated', () => {
    const input = [...order];
    deferRunLengthCeilingRoot(input, { root: '/repo/a', length: 2 }, true);
    expect(input).toEqual(order);
  });
});

// ── Fairness regression suite for the live RCA (WL-0MXPCY08O002C0EQ) ──
//
// Failing-first acceptance tests for the live fairness regression measured on
// 2026-12-15 (parent RCA WL-0MXPCY08O002C0EQ; this item's AC1–AC5). They are
// RED-PINNED with `it.fails(` — the repo's established convention for a
// red-first regression suite (see the file header / WL-0MWGRKLLG0035PLG): each
// inner assertion fails against current `dev`, so the suite stays green until a
// fix item lands and flips `it.fails(` → `it(`:
//
//   - WL-0MXPE6KG6009F689 (R1, parent AC1/AC2) → the live ceiling bypass and the
//     ceiling applying at one free slot — LANDED: these two cases were flipped
//     from `it.fails(` to `it(` and the contradictory single-slot spec was
//     inverted with them;
//   - WL-0MXPE7FAE006263S (R2, parent AC3) → held-demand retention +
//     fairness-denominator inclusion;
//   - WL-0MXPE8EC90057W3N (R3, parent AC4/AC5) → the four-root share bound and
//     the `selectedRoot` attribution — LANDED: both cases were flipped from
//     `it.fails(` to `it(`.
//
// No production code changes in this item.

/** A completed/in_review item that needs an audit (classified `audit`). */
function auditItem(id: string): DowntimeItemInfo {
  return itemInfo({
    id,
    status: 'completed',
    stage: 'in_review',
    // Within the 7-day audit recency window of the tick clock (BASE_NOW).
    updatedAt: new Date(BASE_NOW - 60_000).toISOString(),
  });
}

/** Seed the round-robin cursor with explicit last-served timestamps. */
function writeCursor(roots: Record<string, string>): void {
  writeFileSync(join(testDir, ROUND_ROBIN_BY_ROOT_FILE_NAME), JSON.stringify(roots), 'utf-8');
}

describe('fairness regression — live ceiling bypass at one free slot (parent AC1, R1)', () => {
  it(
    'records an explicit fairness-run-exceeded token instead of silently running the ceiling root a third time',
    async () => {
      // Live case (2026-12-15, window 11:29–12:06 / 16:23–18:51): /repo/a has
      // an always-admissible implement offer; every peer is held — /repo/b by
      // the review-queue depth gate and /repo/c's audit by `audit-slot-min`
      // (an audit pane needs two free slots). The tick runs in the normal
      // single-free-slot band (`freeSlots = 1`), where the old code disabled
      // the ceiling entirely (`surplusCapacity = freeSlots > 1`), so /repo/a
      // dispatched a third consecutive time with no signal. Fixed by
      // WL-0MXPE6KG6009F689: /repo/a still dispatches (no peer is admissible),
      // but the decision carries the explicit `fairness-run-exceeded` token.
      writeCursor({
        '/repo/a': '2026-01-01T00:00:00.000Z', // due, always admissible
        '/repo/b': '2026-01-02T00:00:00.000Z', // implement held by review-queue-hold
        '/repo/c': '2026-01-03T00:00:00.000Z', // audit held by audit-slot-min
      });
      seedRunLedger(testDir, '/repo/a', RUN_LENGTH_CEILING); // already ran twice
      const deps = makeDeps({
        getReviewQueueCount: vi.fn().mockImplementation(async (root: string) =>
          root === '/repo/b' ? 999 : 0,
        ),
        fetchItem: vi.fn().mockImplementation(async (id: string) =>
          id === 'WL-AUD-C'
            ? { ok: true, info: auditItem(id) }
            : { ok: true, info: implementItem(id) },
        ),
      });

      const outcome = await dispatchFromCoordination(
        deps,
        [
          makeEntry('inst-a', 'WL-A', '/repo/a'),
          makeEntry('inst-b', 'WL-B', '/repo/b'),
          makeEntry('inst-c', 'WL-AUD-C', '/repo/c'),
        ],
        {
          model: 'implement',
          cwd: '/repo',
          coordinationDir: testDir,
          browseItemCount: 20,
          freeSlots: 1,
          effectiveFreeSlots: 1,
        },
        BASE_NOW,
      );

      // No peer is admissible (both are gate-held), so the only admissible
      // root still dispatches — but at the ceiling the decision MUST say so:
      // an explicit `fairness-run-exceeded` token, never a silent third run.
      expect(outcome.dispatched).toBe(true);
      expect(outcome.attemptedRoot).toBe('/repo/a');
      const carriesToken =
        (outcome as { reason?: string }).reason === 'fairness-run-exceeded' ||
        JSON.stringify(outcome).includes('fairness-run-exceeded');
      expect(carriesToken).toBe(true);
    },
  );
});

describe('fairness regression — ceiling applies with an active peer, not only under surplus capacity (parent AC2, R1)', () => {
  it(
    'defers a ceiling root behind an admissible peer at freeSlots = 1',
    async () => {
      // Both roots advertise an admissible prep offer; /repo/a is due (oldest)
      // and has already dispatched twice in succession. `freeSlots = 1` is the
      // normal single-slot band (69 of 96 live dispatches) — the ceiling must
      // still apply because at least one peer root is active. Before
      // WL-0MXPE6KG6009F689 `surplusCapacity` was false at one free slot and
      // /repo/a dispatched a third time; the bound now applies at any
      // free-slot count.
      seedCursorForDeferral();
      seedRunLedger(testDir, '/repo/a', RUN_LENGTH_CEILING);
      const deps = twoPlanRootDeps();

      const outcome = await dispatchFromCoordination(
        deps,
        twoPlanRootEntries(),
        {
          model: 'plan',
          cwd: testDir,
          coordinationDir: testDir,
          browseItemCount: 20,
          freeSlots: 1,
          effectiveFreeSlots: 1,
        },
        BASE_NOW,
      );

      expect(outcome.dispatched).toBe(true);
      const prompt = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0] as string;
      expect(prompt).toContain('WL-B');
      expect(prompt).not.toContain('WL-A');
    },
  );
});

describe('fairness regression — held-demand roots stay in rotation (parent AC3, R2)', () => {
  it(
    'retains a held-demand entry on check-in with heldReason and a bounded TTL and counts it in the fairness denominator',
    async () => {
      // /repo/held has real demand — a non-critical implement whose review
      // queue is deep — so its check-in is `reviewQueueHold`, not an empty
      // backlog. Today the check-in removes the entry, so the root silently
      // vanishes from the candidate set (live case 16:23–18:51: only one
      // eligible root remained) and from any fairness denominator.
      const deps = makeDeps({
        getHerdrListHead: vi.fn().mockResolvedValue({
          ok: true,
          items: [implementItem('WL-HELD')],
        }),
        getReviewQueueCount: vi.fn().mockResolvedValue(999),
      });
      const now = Date.now();

      await runCoordinationCheckIn(
        deps,
        { cwd: '/repo/held', coordinationDir: testDir, instanceId: 'inst-held', browseItemCount: 20 },
        now,
      );

      const entry = getEntry(testDir, 'inst-held');
      expect(entry).not.toBeNull();
      const held = entry as unknown as {
        offers?: unknown[];
        heldReason?: string;
        windowSize?: number;
        heldUntil?: string;
      };
      // Held-demand retention schema: no offers advertised, the hold reason,
      // the window size, and a bounded TTL after which removal resumes.
      expect(held.offers ?? []).toEqual([]);
      expect(held.heldReason).toBe('review-queue-hold');
      expect(held.windowSize).toBeGreaterThan(0);
      const heldUntil = new Date(held.heldUntil ?? '').getTime();
      expect(Number.isFinite(heldUntil)).toBe(true);
      expect(heldUntil).toBeGreaterThan(now);
      expect(heldUntil - now).toBeLessThanOrEqual(24 * 60 * 60 * 1000);

      // Fairness denominator: a held root is still a candidate root
      // (distinguished from "no demand"), so it counts alongside an
      // admissible peer instead of silently leaving the rotation.
      const admissible = makeEntry('inst-adm', 'WL-ADM', '/repo/adm');
      const roots = eligibleOfferRoots([entry!, admissible]);
      expect(roots).toContain('/repo/held');
      expect(roots).toContain('/repo/adm');
    },
  );
});

describe('fairness regression — four-root interleaved share bound (parent AC4, R3)', () => {
  it(
    'keeps every root within twice its even share over an interleaved admissible/held dispatch sequence',
    async () => {
      // Four roots, 11 ticks. On ticks 0–4 roots A, C and D are held by the
      // review-queue depth gate while B (prep) is admissible, so B takes all
      // five. On ticks 5–10 every root is admissible (the interleaved half):
      // last-served ordering only rotates four ways from there, leaving
      // B = 6 of 11 — above twice the 2.75 even share — because the skipped
      // ticks accrue no credit for the held roots. A fair-share/deficit
      // allocator over the active roots keeps every root within its share.
      writeCursor({
        '/repo/a': '2026-01-01T00:00:00.000Z',
        '/repo/b': '2026-01-02T00:00:00.000Z',
        '/repo/c': '2026-01-03T00:00:00.000Z',
        '/repo/d': '2026-01-04T00:00:00.000Z',
      });
      const roots = ['/repo/a', '/repo/b', '/repo/c', '/repo/d'] as const;
      const entries = [
        makeEntry('inst-a', 'WL-A', '/repo/a'),
        makeEntry('inst-b', 'WL-B', '/repo/b'),
        makeEntry('inst-c', 'WL-C', '/repo/c'),
        makeEntry('inst-d', 'WL-D', '/repo/d'),
      ];
      const dispatched: string[] = [];

      for (let tick = 0; tick < 11; tick += 1) {
        const deps = makeDeps({
          // Ticks 0–4: A, C and D are deep-queued (implement offers held);
          // ticks 5–10: the queue drains and every root is admissible.
          getReviewQueueCount: vi.fn().mockImplementation(async (root: string) =>
            tick < 5 && root !== '/repo/b' ? 999 : 0,
          ),
          fetchItem: vi.fn().mockImplementation(async (id: string) =>
            id === 'WL-B' ? { ok: true, info: planItem(id) } : { ok: true, info: implementItem(id) },
          ),
        });
        const outcome = await dispatchFromCoordination(
          deps,
          entries,
          {
            model: 'plan',
            cwd: '/repo',
            coordinationDir: testDir,
            browseItemCount: 20,
            freeSlots: 8,
            effectiveFreeSlots: 8,
          },
          BASE_NOW + tick * 60_000,
        );
        expect(outcome.dispatched).toBe(true);
        dispatched.push(outcome.attemptedRoot ?? 'unknown');
      }

      const evenShare = dispatched.length / roots.length;
      for (const root of roots) {
        const count = dispatched.filter((served) => served === root).length;
        expect(count).toBeLessThanOrEqual(evenShare * 2);
      }
    },
  );
});

describe('fairness regression — selectedRoot names the first admissible root (parent AC5, R3)', () => {
  it(
    'does not pin selectedRoot to a held root that never dispatches',
    async () => {
      // /repo/a is the oldest (due) root but its implement offer is held by
      // the review-queue depth gate; /repo/b is admissible and dispatches.
      // Today the fairness evidence records selectedRoot = /repo/a — the
      // never-served root (live case: 554 AI_Hell selections, 10 dispatches).
      writeCursor({
        '/repo/a': '2026-01-01T00:00:00.000Z',
        '/repo/b': '2026-01-02T00:00:00.000Z',
      });
      const entries = [
        makeEntry('inst-a', 'WL-A', '/repo/a'),
        makeEntry('inst-b', 'WL-B', '/repo/b'),
      ];
      const deps = makeDeps({
        getReviewQueueCount: vi.fn().mockImplementation(async (root: string) =>
          root === '/repo/a' ? 999 : 0,
        ),
        fetchItem: vi.fn().mockImplementation(async (id: string) =>
          id === 'WL-A'
            ? { ok: true, info: implementItem(id) }
            : { ok: true, info: planItem(id) },
        ),
      });

      const outcome = await dispatchFromCoordination(
        deps,
        entries,
        {
          model: 'plan',
          cwd: '/repo',
          coordinationDir: testDir,
          browseItemCount: 20,
          freeSlots: 8,
          effectiveFreeSlots: 8,
        },
        BASE_NOW,
      );
      expect(outcome.dispatched).toBe(true);
      expect(outcome.attemptedRoot).toBe('/repo/b');

      // Compose the fairness evidence exactly as the orchestrator does:
      // `selectedRootForTick` over its offer snapshot, plus any leader-side
      // override carried on the outcome.
      const evidence = await dispatchDecisionFairness({
        coordinationDir: testDir,
        countingCwd: testDir,
        tickSelectedRoot: selectedRootForTick(testDir, entries),
        selectedRootOverride: outcome.selectedRoot,
        dispatchingRoot: outcome.attemptedRoot,
        dispatched: true,
      });

      // `selectedRoot` must name the first ADMISSIBLE root (/repo/b), or the
      // decision must carry an explicit why-skipped attribution for /repo/a —
      // never a bare pinned never-served root.
      const evidenceJson = JSON.stringify(evidence);
      const hasSkipAttribution =
        /why-?skipped|selectedRootSkipped|skippedRoots|skipAttribution/i.test(evidenceJson) &&
        evidenceJson.includes('/repo/a');
      expect(evidence.selectedRoot === '/repo/b' || hasSkipAttribution).toBe(true);
    },
  );
});
