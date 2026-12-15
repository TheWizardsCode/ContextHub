/**
 * packages/herdr/src/downtime-worker.dependency-lookup-hold.test.ts — the
 * continuable `dependency-lookup-failed` hold (WL-0MXFE9MVF002AX4Y).
 *
 * Parent: WL-0MXEYU9EW005P9GI (dispatcher fails closed on foreign
 * cross-project dependency edges, starving all scheduling).
 *
 * ## The regression
 *
 * A single candidate whose outbound `depends-on` read failed (`wl dep list`
 * threw or answered unparseably) aborted the whole dispatch tick with
 * `dependency-lookup-failed`, so ONE broken item starved every other offer,
 * root and tier.
 *
 * ## What this pins
 *
 *  AC1 — `isContinuableHoldOutcome` is true for `dependency-lookup-failed`
 *        while `dependency-blocked` keeps its non-continuable classification.
 *  AC2 — the leader's offer loop steps to the next admissible offer/root in
 *        the SAME tick and records the reason as a per-offer hold on the
 *        decision entry.
 *  AC3 — with nothing else dispatchable the terminal reason is still
 *        `dependency-lookup-failed`, never `no-candidate` (so no cooldown).
 *  AC4 — `dispatchFromOwnHead` (own-backlog fallback, audit-batch
 *        continuation, registered-root sweep) steps to the next candidate/
 *        root and records the hold on `HeadScanHolds.dependencyLookup`.
 *  AC5 — the other terminal outcomes keep returning immediately (pinned by
 *        the existing suites; a representative `wl-error` case here).
 *
 * The claim-boundary refusal itself (`dependency-lookup-failed` for the
 * affected item — fail closed) is pinned by
 * `downtime-worker.claim-dependency-guard.test.ts` and
 * `index.claim.foreign-blockers.test.ts`; this file pins the TICK's
 * continuation semantics.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  dispatchFromCoordination,
  type DowntimeHerdrItem,
  type DowntimeWorkerDeps,
} from './downtime-worker.js';
import { dispatchFromHerdrList } from './downtime-worker.dispatch-filter.js';
import {
  DEPENDENCY_BLOCKED_REASON,
  DEPENDENCY_LOOKUP_FAILED_REASON,
} from './downtime-worker.claim-dependency-guard.js';
import { isContinuableHoldOutcome } from './downtime-worker.dispatch-contract.js';
import {
  dispatchFromOwnHead,
  dispatchFromRegisteredRoots,
  type HeadScanBase,
  type HeadScanContext,
  type HeadScanHolds,
} from './downtime-worker.head-scan.js';
import {
  createTempDirTracker,
  makeDeps,
} from './downtime-worker.fixtures.js';
import {
  AUDIT_LEASE_CAPABILITY,
  type CoordinationEntry,
} from './coordination.js';

// ── Fixtures ──────────────────────────────────────────────────────────

const MARKER_STALE_WINDOW_MS = 2 * 60 * 60 * 1000;
const COOLDOWN_MS = 30 * 60 * 1000;
const MAX_ATTEMPTS = 3;
const disposer = createTempDirTracker();

afterEach(() => {
  disposer.cleanup();
});

/**
 * A blocker read that fails for `failingId` and answers an empty frontier for
 * every other item — the ONE broken item the regression is about.
 */
function failingBlockerRead(failingId: string) {
  return vi.fn(async (_cwd: string, id: string) => {
    if (id === failingId) throw new Error('wl dep list exploded');
    return [];
  });
}

function implementItem(id: string, overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem {
  return {
    id,
    title: `Implement ${id}`,
    status: 'open',
    stage: 'plan_complete',
    priority: 'high',
    risk: 'Low',
    effort: 'S',
    sortIndex: 1,
    ...overrides,
  };
}

function planItem(id: string, overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem {
  return {
    id,
    title: `Plan ${id}`,
    status: 'open',
    stage: 'intake_complete',
    priority: 'high',
    sortIndex: 2,
    ...overrides,
  };
}

function ownHeadHolds(): HeadScanHolds {
  return {
    budget: false,
    cooldown: false,
    inFlight: false,
    review: false,
    cpu: false,
  };
}

function ownHeadCtx(
  window: { head: DowntimeHerdrItem[]; tail: DowntimeHerdrItem[] },
  overrides: Partial<HeadScanContext> = {},
): HeadScanContext {
  return {
    root: '/repo',
    window,
    frozen: false,
    kinds: null,
    excludeIds: new Set<string>(),
    selectionPath: 'test-scan',
    selectionReason: 'test',
    skipOnLostClaim: true,
    includeHead: true,
    cpuSaturated: false,
    auditSlotBudget: undefined,
    panesEligible: true,
    pinnedAuditItemId: undefined,
    markerStaleWindowMs: MARKER_STALE_WINDOW_MS,
    maxAttempts: MAX_ATTEMPTS,
    cooldownMs: COOLDOWN_MS,
    cooldownEntriesForRoot: async () => [],
    inFlightForRoot: async () => ({ available: true, itemIds: new Set<string>() }),
    reviewGateForRoot: async () => null,
    holds: ownHeadHolds(),
    flaggedForBudget: new Set<string>(),
    ...overrides,
  };
}

// ── AC1: the shared allow-list predicate ──────────────────────────────

describe('dependency-lookup hold predicate (AC1)', () => {
  it('treats a failed dependency READ as continuable and a live edge as not', () => {
    expect(isContinuableHoldOutcome({ reason: DEPENDENCY_LOOKUP_FAILED_REASON })).toBe(true);

    // `dependency-blocked` is a fact about the item, not a broken read — it
    // keeps its unchanged terminal-for-the-tick classification (AC5).
    expect(isContinuableHoldOutcome({ reason: DEPENDENCY_BLOCKED_REASON })).toBe(false);
  });

  it('still refuses every strike-worthy outcome', () => {
    for (const reason of [
      'wl-error',
      'spawn-failed',
      'marker-write-failed',
      'anchor-unavailable',
      'no-candidate',
      undefined,
    ]) {
      expect(isContinuableHoldOutcome({ reason })).toBe(false);
    }
  });
});

// ── AC4: dispatchFromOwnHead steps to the next candidate ──────────────

describe('dispatchFromOwnHead — continuable dependency-lookup hold (AC4)', () => {
  it('records the hold and dispatches the plan behind a broken implement read', async () => {
    const deps = makeDeps({
      fetchCriticalBlockers: failingBlockerRead('WL-BAD'),
      claimItem: vi.fn().mockResolvedValue({ ok: true }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });
    const ctx = ownHeadCtx({ head: [], tail: [implementItem('WL-BAD'), planItem('WL-OK')] });

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, Date.now());

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-OK');
    expect(ctx.holds.dependencyLookup).toEqual({ reason: DEPENDENCY_LOOKUP_FAILED_REASON });
    // The broken item is never claimed; the plan behind it is.
    expect(deps.claimItem).toHaveBeenCalledTimes(1);
    expect(deps.claimItem).toHaveBeenCalledWith(
      'WL-OK',
      expect.anything(),
      '/repo',
      undefined,
      'plan',
    );
  });

  it('keeps the neutral hold (not null/no-candidate) when every candidate read fails', async () => {
    const deps = makeDeps({
      fetchCriticalBlockers: vi.fn().mockRejectedValue(new Error('wl dep list exploded')),
    });
    const ctx = ownHeadCtx({ head: [], tail: [implementItem('WL-BAD-1'), planItem('WL-BAD-2')] });

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, Date.now());

    expect(outcome).toBeNull();
    expect(ctx.holds.dependencyLookup).toEqual({ reason: DEPENDENCY_LOOKUP_FAILED_REASON });
    expect(deps.claimItem).not.toHaveBeenCalled();
  });

  it('crosses to the next registered root when the first root only has a broken read', async () => {
    const coordinationDir = disposer.make('herdr-dep-hold-sweep-');
    const firstRoot = disposer.make('herdr-dep-hold-root-a-');
    const secondRoot = disposer.make('herdr-dep-hold-root-b-');
    const fetchCriticalBlockers = vi.fn(async (cwd: string, id: string) => {
      if (cwd === firstRoot && id === 'WL-BAD') throw new Error('wl dep list exploded');
      return [];
    });
    const getHerdrListHead = vi.fn(async (cwd: string) => ({
      ok: true as const,
      items: cwd === firstRoot ? [implementItem('WL-BAD')] : cwd === secondRoot ? [planItem('WL-OK')] : [],
    }));
    const deps = makeDeps({
      fetchCriticalBlockers,
      getHerdrListHead,
      claimItem: vi.fn().mockResolvedValue({ ok: true }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });
    const base: HeadScanBase = {
      coordinationDir,
      cpuSaturated: false,
      auditSlotBudget: undefined,
      panesEligible: true,
      pinnedAuditItemId: undefined,
      markerStaleWindowMs: MARKER_STALE_WINDOW_MS,
      maxAttempts: MAX_ATTEMPTS,
      cooldownMs: COOLDOWN_MS,
      cooldownEntriesForRoot: async () => [],
      inFlightForRoot: async () => ({ available: true, itemIds: new Set<string>() }),
      reviewGateForRoot: async () => null,
      holds: ownHeadHolds(),
      flaggedForBudget: new Set<string>(),
    };

    const outcome = await dispatchFromRegisteredRoots(
      deps,
      {
        model: 'plan',
        cwd: '/leader-root',
        coordinationDir,
        registeredRoots: [firstRoot, secondRoot],
      },
      base,
      Date.now(),
    );

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-OK');
    expect(base.holds.dependencyLookup).toEqual({ reason: DEPENDENCY_LOOKUP_FAILED_REASON });
    expect(deps.claimItem).toHaveBeenCalledWith(
      'WL-OK',
      expect.anything(),
      secondRoot,
      undefined,
      'plan',
    );
  });
});

// ── AC4: the direct Herdr-list scan (both loops) ──────────────────────

type ListCtx = Parameters<typeof dispatchFromHerdrList>[2];
type ListFlags = Parameters<typeof dispatchFromHerdrList>[3];

function listCtx(): ListCtx {
  return {
    cwd: '/repo',
    model: 'plan',
    frozen: false,
    cpuSaturated: false,
    panesEligible: true,
    auditSlotBudget: undefined,
    reviewGate: null,
    markerStaleWindowMs: MARKER_STALE_WINDOW_MS,
    nonTerminalCooldownMs: COOLDOWN_MS,
    maxAttempts: MAX_ATTEMPTS,
    inFlight: { available: true, itemIds: new Set<string>() },
  };
}

function listFlags(): ListFlags {
  return {
    auditInFlight: false,
    auditCheckFailed: false,
    freshnessSkip: false,
    reviewHeld: false,
    cooldownHeld: false,
    budgetExhausted: false,
    cpuHeld: false,
    auditHostSaturated: false,
  };
}

describe('dispatchFromHerdrList — continuable dependency-lookup hold (AC4/AC5)', () => {
  it('dispatches the plan behind a broken critical read and records the hold', async () => {
    const deps = makeDeps({
      fetchCriticalBlockers: failingBlockerRead('WL-CRIT-BAD'),
      claimItem: vi.fn().mockResolvedValue({ ok: true }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });
    const flags = listFlags();

    const outcome = await dispatchFromHerdrList(
      deps,
      [
        implementItem('WL-CRIT-BAD', { priority: 'critical', sortIndex: 1 }),
        planItem('WL-OK', { sortIndex: 2 }),
      ],
      listCtx(),
      flags,
    );

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-OK');
    expect(flags.dependencyLookupReason).toBe(DEPENDENCY_LOOKUP_FAILED_REASON);
  });

  it('keeps `wl-error` terminal (the next candidate is never attempted)', async () => {
    const deps = makeDeps({
      claimItem: vi.fn().mockResolvedValue({ ok: false, error: 'wl exploded' }),
    });
    const flags = listFlags();

    const outcome = await dispatchFromHerdrList(
      deps,
      [planItem('WL-FAIL'), planItem('WL-NEXT')],
      listCtx(),
      flags,
    );

    expect(outcome).toMatchObject({ dispatched: false, reason: 'wl-error' });
    expect(deps.claimItem).toHaveBeenCalledTimes(1);
    expect(flags.dependencyLookupReason).toBeUndefined();
  });
});

// ── AC2/AC3: the leader offer loop ────────────────────────────────────

/** A two-offer prep entry so file order survives the drain-aware tie-break. */
function twoOfferEntry(offers: Array<{ kind: 'plan' | 'intake'; workItemId: string }>): CoordinationEntry {
  const now = new Date().toISOString();
  return {
    instanceId: 'inst-1',
    workItemId: offers[0]?.workItemId ?? '',
    directory: '/worklog/root',
    assignedAt: now,
    lastUpdated: now,
    capabilities: [AUDIT_LEASE_CAPABILITY],
    offers,
  };
}

function leaderDeps(overrides: Partial<DowntimeWorkerDeps> = {}): DowntimeWorkerDeps {
  return makeDeps({
    getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [] }),
    ...overrides,
  });
}

describe('leader offer loop — continuable dependency-lookup hold (AC2/AC3)', () => {
  it('AC2: steps to the next offer in the SAME tick and records the hold on the entry', async () => {
    const coordinationDir = disposer.make('herdr-dep-hold-leader-');
    const entry = twoOfferEntry([
      { kind: 'plan', workItemId: 'WL-BAD' },
      { kind: 'intake', workItemId: 'WL-INT' },
    ]);
    const fetchItem = vi.fn(async (id: string) => ({
      ok: true as const,
      info: {
        id,
        title: `Item ${id}`,
        status: 'open',
        stage: id === 'WL-BAD' ? 'intake_complete' : 'idea',
      },
    }));
    const deps = leaderDeps({
      fetchItem,
      fetchCriticalBlockers: failingBlockerRead('WL-BAD'),
      claimItem: vi.fn().mockResolvedValue({ ok: true }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });

    const outcome = await dispatchFromCoordination(deps, [entry], {
      model: 'plan',
      cwd: '/leader-root',
      coordinationDir,
    });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('intake');
    expect(outcome.candidate?.id).toBe('WL-INT');
    // The reason is recorded as a per-offer hold on the decision entry.
    expect(outcome.offerRejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workItemId: 'WL-BAD', gate: 'dependency-lookup-failed' }),
      ]),
    );
  });

  it('AC3: reports `dependency-lookup-failed` when nothing else can dispatch (never no-candidate)', async () => {
    const coordinationDir = disposer.make('herdr-dep-hold-terminal-');
    const entry = twoOfferEntry([{ kind: 'plan', workItemId: 'WL-BAD' }]);
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) => ({
        ok: true as const,
        info: { id, title: `Item ${id}`, status: 'open', stage: 'intake_complete' },
      })),
      fetchCriticalBlockers: failingBlockerRead('WL-BAD'),
    });

    const outcome = await dispatchFromCoordination(deps, [entry], {
      model: 'plan',
      cwd: '/leader-root',
      coordinationDir,
    });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe(DEPENDENCY_LOOKUP_FAILED_REASON);
    expect(outcome.reason).not.toBe('no-candidate');
    expect(outcome.offerRejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workItemId: 'WL-BAD', gate: 'dependency-lookup-failed' }),
      ]),
    );
  });
});
