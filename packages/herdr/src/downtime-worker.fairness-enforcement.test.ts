/**
 * packages/herdr/src/downtime-worker.fairness-enforcement.test.ts — regression
 * suite for the fair-share bound in the 2026-12-18 breach configuration.
 *
 * Parent: WL-0MXSI72TJ002NNH5 (fairness enforcement gap, post-fix window
 * 2026-12-18).
 * Work item: WL-0MXSUU6PB0062R4A (Fair-share enforcement regression tests).
 *
 * Verdict 1 of the analysis child (WL-0MXSUU5P3002XZNZ, recorded on the parent
 * in comment WL-C0MYBQT4BW006OPMT) is **documented fall-through + measurement
 * artefact — NOT an enforcement gap**. The allocator is deliberately
 * ORDERING-ONLY (`downtime-round-robin-by-root.ts`), and the twice-in-succession
 * run-length ceiling (`downtime-worker.fairness.ts`) defers the ceiling root
 * behind peers and explicitly falls through with the `fairness-run-exceeded`
 * token when every peer is gate-refused. The even-share threshold is a
 * non-blocking SELF-CHECK measurement whose denominator is the projects with at
 * least one dispatch (served projects).
 *
 * These specs therefore pin the DOCUMENTED COUNTING CONTRACT in the breach
 * configuration — an over-share root with a deep admissible backlog while every
 * peer offer is gate-refused — plus the fail-open invariant. They are
 * characterisation tests, not a request for a new hard even-share bound:
 *
 *  1. in the breach configuration the over-share root keeps dispatching while
 *     its peers are gate-refused; the run-length ceiling defers it behind its
 *     peers in the order, but falls through explicitly once the run exceeds the
 *     ceiling (no silent breach, no blocking gate);
 *  2. the fairness self-check flags the even-share and run-length thresholds on
 *     the produced decision rows using the served-project denominator — the
 *     measured breach that is the documented measurement artefact;
 *  3. fail-open: fairness enforcement never blocks, fails or delays a dispatch
 *     (a lone admissible over-share offer still dispatches over the ceiling, and
 *     corrupt fairness state still dispatches and recreates the ledger).
 *
 * Deterministic: injected clock, per-test temp coordination directory, no live
 * `~/.herdr` reads, no live `wl` spawns.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  dispatchFromCoordination,
  type DowntimeWorkerDeps,
  type DowntimeItemInfo,
} from './downtime-worker.js';
import {
  ROUND_ROBIN_BY_ROOT_FILE_NAME,
  fairShareCredit,
  loadFairShareState,
  orderRootsFairShare,
  type FairShareCursorState,
} from './downtime-round-robin-by-root.js';
import { RUN_LEDGER_FILE_NAME } from './downtime-run-ledger.js';
import {
  FAIRNESS_RUN_EXCEEDED_TOKEN,
  RUN_LENGTH_CEILING,
  dispatchDecisionFairness,
  orderCoordinationEntriesForDispatchWithCeiling,
} from './downtime-worker.fairness.js';
import { evaluateFairnessSelfCheck } from './downtime-worker.fairness-selfcheck.js';
import {
  appendCoordinationLogEntry,
  readCoordinationLogEntries,
  type CoordinationLogEntry,
} from './downtime-log-coordination.js';
import { type CoordinationEntry } from './coordination.js';

// ── Fixtures ──────────────────────────────────────────────────────────

const OVER = '/repo/sorra';
const PEERS = ['/repo/context', '/repo/aihell', '/repo/tce'] as const;
const ALL_ROOTS = [OVER, ...PEERS];
const BASE_NOW = Date.UTC(2026, 11, 18, 1, 0, 0); // 2026-12-18T01:00:00Z
const TICK_MS = 60_000;

let testDir: string;
let coordinationDir: string;
let leaderCwd: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'herdr-fairness-enforcement-'));
  coordinationDir = join(testDir, 'coord');
  leaderCwd = join(testDir, 'leader');
  mkdirSync(coordinationDir, { recursive: true });
  mkdirSync(join(leaderCwd, '.worklog'), { recursive: true });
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

/** A dispatchable prep (`plan`) candidate — the over-share root's backlog. */
function planItem(id: string): DowntimeItemInfo {
  return itemInfo({ id, status: 'open', stage: 'intake_complete' });
}

/** A non-critical implement candidate — held by the review-queue gate. */
function implementItem(id: string): DowntimeItemInfo {
  return itemInfo({ id, status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S' });
}

function makeEntry(instanceId: string, workItemId: string, root: string): CoordinationEntry {
  const at = new Date(BASE_NOW - 60_000).toISOString();
  return {
    instanceId,
    workItemId,
    directory: root,
    worklogRoot: root,
    assignedAt: at,
    lastUpdated: at,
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
    fetchItem: vi.fn().mockResolvedValue({
      ok: true,
      info: itemInfo({ id: 'WL-X', stage: 'idea' }),
    }),
    getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: false }),
    getReviewQueueCount: vi.fn().mockResolvedValue(0),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({
      ok: true,
      count: 0,
      paneIds: [],
      records: [],
    }),
    ...overrides,
  } as DowntimeWorkerDeps;
}

/**
 * Seed the v2 cursor so the OVER-SHARE root is the most-served root for the
 * fair-share allocator (highest count in the sliding window → lowest credit →
 * ordered LAST) while every peer is less served and sorts ahead of it. The
 * peers' lastServed timestamps are distinct so the tie-break order is fixed.
 */
function seedOverShareCursor(): FairShareCursorState {
  const history: FairShareCursorState['history'] = [];
  const roots: FairShareCursorState['roots'] = {};
  PEERS.forEach((peer, index) => {
    history.push({
      root: peer,
      at: new Date(BASE_NOW - (50 - index * 10) * 60_000).toISOString(),
    });
    roots[peer] = { lastServed: new Date(BASE_NOW - (50 - index * 10) * 60_000).toISOString() };
  });
  for (let i = 0; i < 6; i += 1) {
    const at = new Date(BASE_NOW - (40 - i * 5) * 60_000).toISOString();
    history.push({ root: OVER, at });
    roots[OVER] = { lastServed: at };
  }
  const state: FairShareCursorState = { version: 2, roots, history };
  writeFileSync(
    join(coordinationDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
    JSON.stringify(state),
    'utf-8',
  );
  return state;
}

/** Seed the machine run ledger (the single run-length source) for one root. */
function seedRunLedger(root: string, runLength: number): void {
  writeFileSync(
    join(coordinationDir, RUN_LEDGER_FILE_NAME),
    JSON.stringify({
      root,
      runLength,
      at: new Date(BASE_NOW - 60_000).toISOString(),
    }),
    'utf-8',
  );
}

/** The breach configuration's deps: peers gate-refused, over-share admissible. */
function breachDeps(): DowntimeWorkerDeps {
  return makeDeps({
    // Deep review queue on every peer: their implement offers are gate-refused.
    getReviewQueueCount: vi.fn().mockImplementation(async (root: string) =>
      root === OVER ? 0 : 999,
    ),
    fetchItem: vi.fn().mockImplementation(async (id: string) => {
      if (id.startsWith('WL-OVER-')) return { ok: true, info: planItem(id) };
      if (id.startsWith('WL-PEER-')) return { ok: true, info: implementItem(id) };
      return { ok: false, error: `unexpected fetch ${id}` };
    }),
  });
}

/** One tick's offer snapshot: the over-share head plus every held peer offer. */
function breachEntries(overItemId: string): CoordinationEntry[] {
  return [
    makeEntry('inst-over', overItemId, OVER),
    ...PEERS.map((peer, index) =>
      makeEntry(`inst-peer-${index}`, `WL-PEER-${index}`, peer),
    ),
  ];
}

/** Persist one dispatch decision row exactly as `performDispatch` does. */
async function recordOutcomeDecision(
  outcome: Awaited<ReturnType<typeof dispatchFromCoordination>>,
  entries: readonly CoordinationEntry[],
  now: number,
): Promise<CoordinationLogEntry> {
  const fairness = await dispatchDecisionFairness({
    coordinationDir,
    countingCwd: leaderCwd,
    tickSelectedRoot: outcome.selectedRoot ?? null,
    selectedRootOverride: outcome.selectedRoot,
    dispatchingRoot: outcome.attemptedRoot,
    dispatched: outcome.dispatched,
    entries,
  });
  const reason = outcome.dispatched
    ? outcome.reason === FAIRNESS_RUN_EXCEEDED_TOKEN
      ? FAIRNESS_RUN_EXCEEDED_TOKEN
      : 'dispatched'
    : outcome.reason;
  const entry = {
    kind: 'decision',
    operation: outcome.dispatched ? 'dispatch' : 'no-dispatch',
    outcome: outcome.dispatched ? 'dispatched' : 'no-dispatch',
    instanceId: 'inst-over',
    reason,
    ...fairness,
    at: new Date(now).toISOString(),
  } as CoordinationLogEntry;
  await appendCoordinationLogEntry(leaderCwd, entry);
  return entry;
}

interface BreachRun {
  rows: CoordinationLogEntry[];
  prompts: string[];
  lastOutcome: Awaited<ReturnType<typeof dispatchFromCoordination>>;
}

/**
 * Drive `tickCount` ticks of the breach configuration: the over-share root
 * re-offers the next head of its deep admissible backlog while every peer
 * offer is gate-refused by a deep review queue. Returns the decision rows the
 * production writer path would record (with the injected clock).
 */
async function runBreachTicks(tickCount: number): Promise<BreachRun> {
  seedOverShareCursor();
  const rows: CoordinationLogEntry[] = [];
  const prompts: string[] = [];
  let lastOutcome!: Awaited<ReturnType<typeof dispatchFromCoordination>>;
  for (let tick = 0; tick < tickCount; tick += 1) {
    const now = BASE_NOW + tick * TICK_MS;
    const deps = breachDeps();
    const entries = breachEntries(`WL-OVER-${tick + 1}`);
    const outcome = await dispatchFromCoordination(
      deps,
      entries,
      {
        model: 'plan',
        cwd: leaderCwd,
        coordinationDir,
        browseItemCount: 20,
        // Surplus capacity: no slot gate can be blamed for a peer refusal.
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      now,
    );
    lastOutcome = outcome;
    const spawned = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls;
    for (const call of spawned) prompts.push(call[0] as string);
    rows.push(await recordOutcomeDecision(outcome, entries, now));
  }
  return { rows, prompts, lastOutcome };
}

// ── 1. Breach configuration: the documented ordering-only contract ────

describe('breach configuration — documented fall-through counting contract', () => {
  it('the allocator ranks the over-share root last yet falls through to it while every peer is gate-refused', async () => {
    const cursor = seedOverShareCursor();

    // Documented ordering contract: the over-share root has the LOWEST accrued
    // credit (highest served count) and is therefore ordered behind every peer.
    const overCredit = fairShareCredit(cursor, OVER, ALL_ROOTS);
    for (const peer of PEERS) {
      expect(overCredit).toBeLessThan(fairShareCredit(cursor, peer, ALL_ROOTS));
    }
    expect(orderRootsFairShare(coordinationDir, ALL_ROOTS)).toEqual([...PEERS, OVER]);

    // The ceiling is ARMED after two consecutive dispatches: with a previous
    // run of RUN_LENGTH_CEILING the ordering still names the over-share root
    // as the ceiling root, deferred behind its peers.
    seedRunLedger(OVER, RUN_LENGTH_CEILING);
    const entries = breachEntries('WL-OVER-1');
    const { entries: orderedEntries, ceilingRoot } =
      await orderCoordinationEntriesForDispatchWithCeiling(entries, {
        coordinationDir,
        countingCwd: leaderCwd,
      });
    const orderedRoots = orderedEntries.map((entry) => entry.worklogRoot);
    expect(orderedRoots.indexOf(OVER)).toBe(orderedRoots.length - 1);
    expect(ceilingRoot).toBe(OVER);

    // Remove the seeded ledger so the ticks start from "no previous dispatch":
    // the first two dispatches are inside the ceiling, the third exceeds it.
    rmSync(join(coordinationDir, RUN_LEDGER_FILE_NAME), { force: true });

    const TICKS = 8;
    const run = await runBreachTicks(TICKS);

    // Every tick dispatched the over-share root's NEXT backlog item — the
    // deep admissible backlog drains while every peer is refused at the gate.
    expect(run.prompts).toHaveLength(TICKS);
    for (let tick = 0; tick < TICKS; tick += 1) {
      expect(run.prompts[tick]).toContain(`WL-OVER-${tick + 1}`);
      for (const peer of PEERS) expect(run.prompts[tick]).not.toContain(peer);
    }
    expect(run.rows.map((row) => row.dispatchingRoot)).toEqual(
      Array.from({ length: TICKS }, () => OVER),
    );
    expect(run.rows.map((row) => row.consecutiveRunLength)).toEqual(
      Array.from({ length: TICKS }, (_, index) => index + 1),
    );

    // Documented fall-through is EXPLICIT, not silent: runs of 1 and 2 are
    // within the ceiling; from the third consecutive dispatch (run > 2) every
    // decision row carries `fairness-run-exceeded`.
    expect(run.rows.map((row) => row.reason)).toEqual([
      'dispatched',
      'dispatched',
      ...Array.from({ length: TICKS - RUN_LENGTH_CEILING }, () => FAIRNESS_RUN_EXCEEDED_TOKEN),
    ]);
    expect(run.lastOutcome.reason).toBe(FAIRNESS_RUN_EXCEEDED_TOKEN);

    // The allocator's deficit state reflects the over-service (credit drops
    // far below every peer) — it is a ranking, never a gate: dispatch continued.
    const after = loadFairShareState(coordinationDir);
    const overAfter = fairShareCredit(after, OVER, ALL_ROOTS);
    for (const peer of PEERS) {
      expect(overAfter).toBeLessThan(fairShareCredit(after, peer, ALL_ROOTS));
    }
    expect(orderRootsFairShare(coordinationDir, ALL_ROOTS)).toEqual([...PEERS, OVER]);
    expect(after.history.filter((entry) => entry.root === OVER)).toHaveLength(6 + TICKS);
  });

  it('the breach window trips the documented even-share and run-length measurements on the served-project denominator', async () => {
    const TICKS = 12;

    // Each peer was served ONCE earlier in the window (the 2026-12-18 window
    // had 4 served projects), then was gate-refused on every breach tick. The
    // documented even-share measurement counts projects with at least one
    // dispatch — so these one-off dispatches put each peer in the denominator.
    for (let index = 0; index < PEERS.length; index += 1) {
      const peer = PEERS[index];
      const at = new Date(BASE_NOW - (30 - index * 10) * 60_000).toISOString();
      await appendCoordinationLogEntry(leaderCwd, {
        kind: 'decision',
        operation: 'dispatch',
        outcome: 'dispatched',
        instanceId: `inst-peer-${index}`,
        reason: 'dispatched',
        selectedRoot: peer,
        dispatchingRoot: peer,
        consecutiveRunLength: 1,
        at,
      } as CoordinationLogEntry);
    }

    const run = await runBreachTicks(TICKS);
    expect(run.rows).toHaveLength(TICKS);

    // Measure from the decision log alone — the documented counting rules.
    const log = await readCoordinationLogEntries(leaderCwd);
    const result = evaluateFairnessSelfCheck(log, { now: BASE_NOW + TICKS * TICK_MS });

    // The denominator is the four SERVED projects (one peer dispatch each plus
    // the over-share root's TICKS dispatches) — the documented measurement
    // convention, not the runtime candidate-hold denominator.
    const totalDispatches = TICKS + PEERS.length; // 12 over-share + 1 per peer
    expect(result.activeRoots).toEqual([...ALL_ROOTS].sort());
    expect(result.dispatches).toBe(totalDispatches);

    const evenShare = result.violations.find((violation) => violation.threshold === 'even-share');
    expect(evenShare).toBeDefined();
    expect(evenShare?.roots).toEqual([OVER]);
    expect(evenShare?.detail).toContain(`${OVER}=${TICKS}/${totalDispatches}`);
    expect(evenShare?.detail).toContain('over 4 active roots');

    // The run-length threshold is measured on the recorded consecutiveRunLength
    // (the machine run ledger's cross-check), on the same documented ceiling.
    const runLength = result.violations.find((violation) => violation.threshold === 'run-length');
    expect(runLength).toBeDefined();
    expect(runLength?.roots).toEqual([OVER]);
    expect(runLength?.detail).toContain(`consecutiveRunLength ${TICKS} exceeds ceiling ${RUN_LENGTH_CEILING}`);

    // Selection carried the served root on every dispatch (selectedRoot ==
    // dispatchingRoot), so the override-ratio threshold is not tripped.
    expect(result.violations.map((violation) => violation.threshold)).toEqual([
      'even-share',
      'run-length',
    ]);
  });
});

// ── 2. Fail-open invariant ─────────────────────────────────────────────

describe('fail-open invariant — fairness never blocks, fails or delays a dispatch', () => {
  it('a lone admissible over-share offer still dispatches over the ceiling', async () => {
    seedOverShareCursor();
    seedRunLedger(OVER, 5);

    const deps = breachDeps();
    const entries = [makeEntry('inst-over', 'WL-OVER-1', OVER)];
    const outcome = await dispatchFromCoordination(
      deps,
      entries,
      {
        model: 'plan',
        cwd: leaderCwd,
        coordinationDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    expect(outcome.attemptedRoot).toBe(OVER);
    expect(outcome.reason).toBe(FAIRNESS_RUN_EXCEEDED_TOKEN);
    const prompts = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('WL-OVER-1');

    // The charge still happened (run 5 → 6): the bound records the fall-through
    // instead of refusing the only admissible work.
    const row = await recordOutcomeDecision(outcome, entries, BASE_NOW);
    expect(row.consecutiveRunLength).toBe(6);
    expect(row.dispatchingRoot).toBe(OVER);
  });

  it('dispatches and recreates the run ledger even when the fairness state is corrupt', async () => {
    // Corrupt cursor + ledger: every fairness read fails open to "no history".
    writeFileSync(join(coordinationDir, ROUND_ROBIN_BY_ROOT_FILE_NAME), '{not-json', 'utf-8');
    writeFileSync(join(coordinationDir, RUN_LEDGER_FILE_NAME), '{not-json', 'utf-8');

    const deps = breachDeps();
    const entries = [makeEntry('inst-over', 'WL-OVER-1', OVER)];
    const outcome = await dispatchFromCoordination(
      deps,
      entries,
      {
        model: 'plan',
        cwd: leaderCwd,
        coordinationDir,
        browseItemCount: 20,
        freeSlots: 8,
        effectiveFreeSlots: 8,
      },
      BASE_NOW,
    );

    expect(outcome.dispatched).toBe(true);
    expect(outcome.attemptedRoot).toBe(OVER);
    expect(outcome.reason).not.toBe(FAIRNESS_RUN_EXCEEDED_TOKEN);
    const prompts = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls.map(
      (call) => call[0] as string,
    );
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('WL-OVER-1');

    // The next consumed charge recreates the ledger from a fresh run of 1.
    const row = await recordOutcomeDecision(outcome, entries, BASE_NOW);
    expect(row.consecutiveRunLength).toBe(1);
    expect(row.dispatchingRoot).toBe(OVER);
  });
});
