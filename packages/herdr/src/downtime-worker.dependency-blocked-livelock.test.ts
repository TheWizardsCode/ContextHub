/**
 * packages/herdr/src/downtime-worker.dependency-blocked-livelock.test.ts — the
 * `dependency-blocked` livelock regression (WL-0MXYKKJGH000TMMS).
 *
 * ## The regression
 *
 * The leader treated a `dependency-blocked` claim refusal as terminal for the
 * WHOLE tick: it returned immediately, dropping `offerRejections` and carrying
 * no `itemId`, never trying the entry's remaining offers, the remaining
 * entries, or the own-backlog fallback. Because no offer was consumed the
 * round-robin cursor never advanced, so the first fair-share root (whose only
 * remaining admissible offer was dependency-blocked) was selected first on
 * every tick forever — no project dispatched for 12 hours. The same blocked
 * offer was re-attempted every ~6 s tick.
 *
 * ## What this pins
 *
 *  AC1 — a tick whose entry yields `dependency-blocked` continues to the
 *        entry's remaining offers and the remaining entries; when nothing
 *        dispatches, the terminal outcome names the blocked offer's `itemId`
 *        and keeps the `offerRejections` attribution.
 *  AC2 — a persistently dependency-blocked offer is quarantined: a later tick
 *        inside the TTL steps over it WITHOUT re-running the dispatch attempt,
 *        and it is re-attempted once after the TTL lifts.
 *  AC3 — (a) root A dependency-blocked + root B admissible → B dispatches on
 *        the first tick; (b) audit offer refusal + prep dependency-blocked →
 *        both refusals are attributed on the decision evidence (`offerRejections`).
 *  AC4 — the decision log rate-limits PER REASON, so alternating reasons
 *        (`dependency-blocked` / `idle-age-qualified`) can no longer defeat the
 *        rate limit and rotate 12 h of history away.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';

import {
  dispatchFromCoordination,
  type DowntimeWorkerDeps,
} from './downtime-worker.js';
import type { CoordinationLogEntry } from './downtime-log.js';
import {
  DEFAULT_DEPENDENCY_QUARANTINE_MS,
  isDependencyOfferQuarantined,
} from './downtime-worker.dependency-blocked.js';
import {
  DEPENDENCY_BLOCKED_REASON,
} from './downtime-worker.claim-dependency-guard.js';
import {
  recordDecision,
  type OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';
import { refusalDecisionFields } from './downtime-worker.orchestrator-signals.js';
import { DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS } from './downtime-worker.constants.js';
import { createTempDirTracker, makeDeps } from './downtime-worker.fixtures.js';
import { AUDIT_LEASE_CAPABILITY, type CoordinationEntry } from './coordination.js';

const disposer = createTempDirTracker();

afterEach(() => {
  disposer.cleanup();
});

/** A live outbound blocker: open at a non-terminal stage (`isActiveBlocker` true). */
const LIVE_BLOCKER = [{ id: 'WL-BLOCKER', title: 'Blocker', status: 'open', stage: 'plan_complete' }];

function entry(
  instanceId: string,
  worklogRoot: string,
  offers: Array<{ kind: 'implement' | 'audit' | 'prep'; workItemId: string }>,
  capabilities: string[] = [AUDIT_LEASE_CAPABILITY],
): CoordinationEntry {
  const now = new Date().toISOString();
  return {
    instanceId,
    workItemId: offers[0]?.workItemId ?? '',
    directory: worklogRoot,
    worklogRoot,
    assignedAt: now,
    lastUpdated: now,
    capabilities,
    offers,
  };
}

function leaderDeps(overrides: Partial<DowntimeWorkerDeps> = {}): DowntimeWorkerDeps {
  return makeDeps({
    getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [] }),
    ...overrides,
  });
}

const prepInfo = (id: string) => ({
  ok: true as const,
  info: { id, title: `Item ${id}`, status: 'open', stage: 'intake_complete' },
});

// ── AC3(a): a blocked root never starves another root ────────────────

describe('dependency-blocked livelock — root continuation (AC1/AC3a)', () => {
  it('AC3a: root A dependency-blocked + root B admissible → root B dispatches on the first tick', async () => {
    const coordinationDir = disposer.make('herdr-dep-livelock-roots-');
    const fetchCriticalBlockers = vi.fn(async (cwd: string, id: string) =>
      cwd === '/root-a' && id === 'WL-A-BAD' ? LIVE_BLOCKER : [],
    );
    const claimItem = vi.fn().mockResolvedValue({ ok: true });
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) => prepInfo(id)),
      fetchCriticalBlockers,
      claimItem,
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });

    const outcome = await dispatchFromCoordination(
      deps,
      [
        entry('inst-a', '/root-a', [{ kind: 'prep', workItemId: 'WL-A-BAD' }]),
        entry('inst-b', '/root-b', [{ kind: 'prep', workItemId: 'WL-B-OK' }]),
      ],
      { model: 'plan', cwd: '/leader-root', coordinationDir },
    );

    expect(outcome.dispatched).toBe(true);
    expect(outcome.candidate?.id).toBe('WL-B-OK');
    expect(claimItem).toHaveBeenCalledWith(
      'WL-B-OK',
      expect.anything(),
      '/root-b',
      undefined,
      'plan',
    );
  });

  it('AC1: steps to the same entry’s next admissible offer after a blocked one', async () => {
    const coordinationDir = disposer.make('herdr-dep-livelock-same-entry-');
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) => prepInfo(id)),
      fetchCriticalBlockers: vi.fn(async (_cwd: string, id: string) =>
        id === 'WL-BAD' ? LIVE_BLOCKER : [],
      ),
      claimItem: vi.fn().mockResolvedValue({ ok: true }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      recordDispatch: vi.fn().mockResolvedValue(true),
    });

    const outcome = await dispatchFromCoordination(
      deps,
      [
        entry('inst-a', '/root-a', [
          { kind: 'prep', workItemId: 'WL-BAD' },
          { kind: 'prep', workItemId: 'WL-OK' },
        ]),
      ],
      { model: 'plan', cwd: '/leader-root', coordinationDir },
    );

    expect(outcome.dispatched).toBe(true);
    expect(outcome.candidate?.id).toBe('WL-OK');
  });

  it('AC1: when nothing dispatches the terminal outcome names the blocked item and keeps attribution', async () => {
    const coordinationDir = disposer.make('herdr-dep-livelock-terminal-');
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) => prepInfo(id)),
      fetchCriticalBlockers: vi.fn(async () => LIVE_BLOCKER),
    });

    const outcome = await dispatchFromCoordination(
      deps,
      [entry('inst-a', '/root-a', [{ kind: 'prep', workItemId: 'WL-A-BAD' }])],
      { model: 'plan', cwd: '/leader-root', coordinationDir },
    );

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe(DEPENDENCY_BLOCKED_REASON);
    expect(outcome.reason).not.toBe('no-candidate');
    expect(outcome.workItemId).toBe('WL-A-BAD');
    expect(outcome.offerRejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workItemId: 'WL-A-BAD',
          worklogRoot: '/root-a',
          gate: DEPENDENCY_BLOCKED_REASON,
        }),
      ]),
    );
    // WL-0MXZCT8FC001QXYT: the terminal refusal ROW carries the item id as
    // `itemId` (the watchdog's decision-log reader keys on it), while an
    // unscoped refusal leaves the field absent.
    const base = { freeSlots: 0, totalSlots: 2, ownerPresent: false, runningPanes: null, contentionDepth: 0 };
    expect(refusalDecisionFields(outcome, base, {}, false).itemId).toBe('WL-A-BAD');
    const unscoped = refusalDecisionFields({ dispatched: false, reason: 'no-candidate' }, base, {}, false);
    expect('itemId' in unscoped).toBe(false);
  });
});

// ── AC2: the blocked offer is quarantined for a TTL ──────────────────

describe('dependency-blocked livelock — quarantine (AC2)', () => {
  it('does not re-attempt a blocked offer inside the TTL, then re-attempts once after it lifts', async () => {
    const coordinationDir = disposer.make('herdr-dep-livelock-quarantine-');
    const fetchCriticalBlockers = vi.fn(async () => LIVE_BLOCKER);
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) => prepInfo(id)),
      fetchCriticalBlockers,
    });
    const entries = [entry('inst-a', '/root-a', [{ kind: 'prep', workItemId: 'WL-A-BAD' }])];
    const opts = { model: 'plan', cwd: '/leader-root', coordinationDir };
    const t0 = 2_000_000_000_000;

    const first = await dispatchFromCoordination(deps, entries, opts, t0);
    expect(first.reason).toBe(DEPENDENCY_BLOCKED_REASON);
    expect(fetchCriticalBlockers).toHaveBeenCalledTimes(1);
    await expect(isDependencyOfferQuarantined(coordinationDir, '/root-a', 'WL-A-BAD', t0)).resolves.toBe(true);

    // Inside the TTL: the offer is attributed and stepped over WITHOUT a dispatch attempt.
    const second = await dispatchFromCoordination(deps, entries, opts, t0 + 60_000);
    expect(second.reason).toBe(DEPENDENCY_BLOCKED_REASON);
    expect(second.workItemId).toBe('WL-A-BAD');
    expect(second.offerRejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workItemId: 'WL-A-BAD', gate: DEPENDENCY_BLOCKED_REASON }),
      ]),
    );
    expect(fetchCriticalBlockers).toHaveBeenCalledTimes(1);

    // Past the TTL: the offer is re-attempted (and re-quarantined if still blocked).
    const third = await dispatchFromCoordination(
      deps,
      entries,
      opts,
      t0 + DEFAULT_DEPENDENCY_QUARANTINE_MS + 1,
    );
    expect(third.reason).toBe(DEPENDENCY_BLOCKED_REASON);
    expect(fetchCriticalBlockers).toHaveBeenCalledTimes(2);
  });
});

// ── AC3(b): every refusal is attributed ──────────────────────────────

describe('dependency-blocked livelock — per-offer attribution (AC3b)', () => {
  it('attributes both the refused audit offer and the dependency-blocked prep offer', async () => {
    const coordinationDir = disposer.make('herdr-dep-livelock-attribution-');
    const deps = leaderDeps({
      fetchItem: vi.fn(async (id: string) =>
        id === 'WL-AUDIT'
          ? {
              ok: true as const,
              info: { id, title: 'Audit', status: 'completed', stage: 'in_review' },
            }
          : prepInfo(id),
      ),
      fetchCriticalBlockers: vi.fn(async (_cwd: string, id: string) =>
        id === 'WL-PREP-BAD' ? LIVE_BLOCKER : [],
      ),
    });

    // One free slot: the parent-scoped audit offer is refused by the audit
    // slot minimum (a silent refusal before the incident) while the prep offer
    // is admitted to the claim boundary and hits the dependency guard.
    const outcome = await dispatchFromCoordination(
      deps,
      [
        entry(
          'inst-a',
          '/root-a',
          [
            { kind: 'audit', workItemId: 'WL-AUDIT' },
            { kind: 'prep', workItemId: 'WL-PREP-BAD' },
          ],
        ),
      ],
      { model: 'plan', cwd: '/leader-root', coordinationDir, freeSlots: 1 },
    );

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe(DEPENDENCY_BLOCKED_REASON);
    expect(outcome.workItemId).toBe('WL-PREP-BAD');
    expect(outcome.offerRejections).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workItemId: 'WL-AUDIT', gate: 'audit-slot-min' }),
        expect.objectContaining({ workItemId: 'WL-PREP-BAD', gate: DEPENDENCY_BLOCKED_REASON }),
      ]),
    );
  });
});

// ── AC4: per-reason decision-log rate limiting ──────────────────────

describe('decision-log dedupe — per-reason rate limit (AC4)', () => {
  it('rate-limits each reason independently so alternating reasons cannot flood the log', async () => {
    const root = disposer.make('herdr-decision-dedupe-');
    const recorded: CoordinationLogEntry[] = [];
    const ctx = {
      opts: {
        deps: {
          recordDecision: async (entry: CoordinationLogEntry) => {
            recorded.push(entry);
          },
        },
        config: () => ({}),
        coordinationDir: undefined,
      },
      starvationTracker: { observe: () => null },
      instanceId: 'inst-1',
      leaderState: false,
      lastDecisionReason: null,
      lastDecisionAt: 0,
      decisionReasonWrittenAt: new Map<string, number>(),
      blockReason: null,
    } as unknown as OrchestratorContext;

    const t0 = 3_000_000_000_000;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(t0);
      await recordDecision(ctx, root, 'dependency-blocked', {}, { blocking: false });
      vi.setSystemTime(t0 + 1_000);
      await recordDecision(ctx, root, 'idle-age-qualified', {}, { blocking: false });
      expect(recorded.map((e) => e.reason)).toEqual(['dependency-blocked', 'idle-age-qualified']);

      // Alternating back to a ALREADY-WRITTEN reason inside the window is suppressed.
      vi.setSystemTime(t0 + 2_000);
      await recordDecision(ctx, root, 'dependency-blocked', {}, { blocking: false });
      vi.setSystemTime(t0 + 3_000);
      await recordDecision(ctx, root, 'idle-age-qualified', {}, { blocking: false });
      expect(recorded).toHaveLength(2);

      // A first-seen reason still writes immediately.
      vi.setSystemTime(t0 + 4_000);
      await recordDecision(ctx, root, 'review-queue-hold', {}, { blocking: false });
      expect(recorded).toHaveLength(3);

      // Once the window has elapsed for a reason, it is written again.
      vi.setSystemTime(t0 + DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS + 1);
      await recordDecision(ctx, root, 'dependency-blocked', {}, { blocking: false });
      expect(recorded.map((e) => e.reason)).toEqual([
        'dependency-blocked',
        'idle-age-qualified',
        'review-queue-hold',
        'dependency-blocked',
      ]);
    } finally {
      vi.useRealTimers();
    }
  });
});
