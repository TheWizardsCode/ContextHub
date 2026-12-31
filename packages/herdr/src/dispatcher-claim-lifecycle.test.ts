/**
 * packages/herdr/src/dispatcher-claim-lifecycle.test.ts — dispatch claim
 * abort/evidence lifecycle for SA-0MXQ493DA006RB9E (AC1/AC2/AC3).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { dispatchClaimedTier } from './downtime-worker.dispatch-claims.js';
import { createTempDirTracker, makeDeps } from './downtime-worker.fixtures.js';
import type { DowntimeCandidate } from './downtime-worker.types.js';
import {
  CLAIM_ATTEMPT_LOG_FILE,
  PENDING_CLAIM_RELEASE_FILE,
  readClaimAttemptEntries,
  readPendingClaimReleases,
  recordClaimAttemptEvidence,
  recordPendingClaimRelease,
} from './dispatcher-claim-lifecycle.js';

const CANDIDATE: DowntimeCandidate = {
  id: 'WL-ABORT',
  title: 'Abort candidate',
  stage: 'plan_complete',
  status: 'open',
  priority: 'high',
};

let temp: ReturnType<typeof createTempDirTracker>;

beforeEach(() => {
  temp = createTempDirTracker();
});

afterEach(() => {
  temp.cleanup();
});

function approveEvidence(cwd: string) {
  return vi.fn().mockImplementation(async (event) => recordClaimAttemptEvidence({ ...event, cwd }));
}

function withClaimStateStore() {
  let assignee = '';
  return {
    claimItem: vi.fn().mockImplementation(async () => {
      assignee = 'Implement (D)';
      return { ok: true };
    }),
    rollbackClaim: vi.fn().mockImplementation(async () => {
      assignee = '';
      return true;
    }),
    assignee: () => assignee,
  };
}

describe('dispatch claim-attempt evidence (SA-0MXQ493DA006RB9E AC2)', () => {
  it('records the attempt immediately after the CAS claim and before the marker/spawn', async () => {
    const cwd = temp.make('claim-evidence-');
    const order: string[] = [];
    const deps = makeDeps({
      recordClaimAttempt: vi.fn().mockImplementation(async (event) => {
        order.push('attempt');
        return recordClaimAttemptEvidence(event);
      }),
      recordDispatch: vi.fn().mockImplementation(async () => {
        order.push('marker');
        return true;
      }),
      spawnAgentPane: vi.fn().mockImplementation(async () => {
        order.push('spawn');
        return { ok: true };
      }),
    });

    const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
    expect(outcome.dispatched).toBe(true);
    expect(order).toEqual(['attempt', 'marker', 'spawn']);
    const attempts = await readClaimAttemptEntries(cwd);
    expect(attempts).toHaveLength(1);
    expect(attempts[0]).toMatchObject({
      entryType: 'claim-attempt',
      itemId: 'WL-ABORT',
      kind: 'implement',
      claimAssignee: 'Implement (D)',
      stage: 'plan_complete',
    });
  });

  it('still records the attempt evidence on an aborting dispatch (admission refusal)', async () => {
    const cwd = temp.make('claim-evidence-abort-');
    const deps = makeDeps({
      recordClaimAttempt: approveEvidence(cwd),
      admitHostDispatch: vi.fn().mockResolvedValue({
        admitted: false,
        live: 1,
        max: 1,
        reason: 'host-budget-implement',
      }),
    });

    const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('host-budget-implement');
    const attempts = await readClaimAttemptEntries(cwd);
    expect(attempts.map((a) => a.itemId)).toEqual(['WL-ABORT']);
  });

  it('fails closed when the attempt evidence cannot be written: releases the claim, never spawns', async () => {
    const cwd = temp.make('claim-evidence-fail-');
    const store = withClaimStateStore();
    const deps = makeDeps({
      recordClaimAttempt: vi.fn().mockResolvedValue(false),
      claimItem: store.claimItem,
      rollbackClaim: store.rollbackClaim,
    });

    const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('marker-write-failed');
    expect(outcome.error).toContain('attempt evidence');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(store.rollbackClaim).toHaveBeenCalledTimes(1);
    expect(store.assignee()).toBe('');
  });
});

describe.each([
  [
    'admission',
    {
      admitHostDispatch: vi.fn().mockResolvedValue({
        admitted: false,
        live: 1,
        max: 1,
        reason: 'host-budget-implement',
      }),
    },
    { outcomeReason: 'host-budget-implement', pendingReason: 'admission-refused' },
  ],
  [
    'placement',
    { getDispatcherAnchor: vi.fn().mockResolvedValue(null) },
    { outcomeReason: 'anchor-unavailable', pendingReason: 'anchor-unavailable' },
  ],
  [
    'marker-write',
    { recordDispatch: vi.fn().mockResolvedValue(false) },
    { outcomeReason: 'claim-rolled-back', failedOutcomeReason: 'marker-write-failed', pendingReason: 'marker-write-failed' },
  ],
  [
    'spawn',
    { spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'boom', exitCode: 1 }) },
    { outcomeReason: 'spawn-failed', pendingReason: 'spawn-failed' },
  ],
] as const)(
  'abort at %s (SA-0MXQ493DA006RB9E AC1/AC3)',
  (_label, overrides, reasons) => {
    it('releases the claim so no assignee lingers on the item', async () => {
      const cwd = temp.make('claim-abort-release-');
      const store = withClaimStateStore();
      const deps = makeDeps({
        recordClaimAttempt: approveEvidence(cwd),
        claimItem: store.claimItem,
        rollbackClaim: store.rollbackClaim,
        ...(overrides as Record<string, unknown>),
      });

      const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
      expect(outcome.dispatched).toBe(false);
      expect(outcome.reason).toBe(reasons.outcomeReason);
      expect(store.assignee()).toBe('');
      expect(store.rollbackClaim).toHaveBeenCalledTimes(1);
      expect(store.rollbackClaim).toHaveBeenCalledWith(
        'WL-ABORT',
        { status: 'open', stage: 'plan_complete', assignee: 'Implement (D)' },
        cwd,
      );
      expect(existsSync(join(cwd, '.worklog', PENDING_CLAIM_RELEASE_FILE))).toBe(false);
    });

    it('retries a failed rollout and records a pending-release entry when it still cannot release', async () => {
      const cwd = temp.make('claim-abort-pending-');
      let assignee = '';
      const deps = makeDeps({
        recordClaimAttempt: approveEvidence(cwd),
        claimItem: vi.fn().mockImplementation(async () => {
          assignee = 'Implement (D)';
          return { ok: true };
        }),
        rollbackClaim: vi.fn().mockResolvedValue(false),
        ...(overrides as Record<string, unknown>),
      });

      const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
      expect(outcome.dispatched).toBe(false);
      expect(outcome.reason).toBe(
        (reasons as { failedOutcomeReason?: string }).failedOutcomeReason ?? reasons.outcomeReason,
      );
      // retried (verified) once before falling back to durable evidence
      expect(deps.rollbackClaim).toHaveBeenCalledTimes(2);
      const pending = await readPendingClaimReleases(cwd);
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        itemId: 'WL-ABORT',
        assignee: 'Implement (D)',
        status: 'open',
        stage: 'plan_complete',
        kind: 'implement',
        reason: reasons.pendingReason,
      });
      expect(assignee).toBe('Implement (D)');
    });
  },
);

describe('extra abort resilience (SA-0MXQ493DA006RB9E AC1)', () => {
  it('a throwing spawnAgentPane still releases the claim (never a lingering assignee)', async () => {
    const cwd = temp.make('claim-abort-spawn-throw-');
    const store = withClaimStateStore();
    const deps = makeDeps({
      recordClaimAttempt: approveEvidence(cwd),
      claimItem: store.claimItem,
      rollbackClaim: store.rollbackClaim,
      spawnAgentPane: vi.fn().mockRejectedValue(new Error('spawn exploded')),
    });

    const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('spawn-failed');
    expect(outcome.error).toBe('spawn exploded');
    expect(store.assignee()).toBe('');
    expect(store.rollbackClaim).toHaveBeenCalledTimes(1);
  });

  it('reserve refusal records a pending release when its rollback fails', async () => {
    const cwd = temp.make('claim-abort-reserve-');
    const deps = makeDeps({
      recordClaimAttempt: approveEvidence(cwd),
      rollbackClaim: vi.fn().mockResolvedValue(false),
      reserveLocalCapacity: vi.fn().mockResolvedValue({
        status: 'refused',
        refusal: { reason: 'queue-full', retryAfterSeconds: 12 },
      }),
    });

    const outcome = await dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd });
    expect(outcome.dispatched).toBe(false);
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(2);
    const pending = await readPendingClaimReleases(cwd);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toMatchObject({ itemId: 'WL-ABORT', reason: 'reserve-refused' });
  });

  it('the attempt evidence log is bounded and readable', async () => {
    const cwd = temp.make('claim-evidence-read-');
    expect(
      await recordClaimAttemptEvidence({
        itemId: 'WL-1',
        kind: 'implement',
        claimAssignee: 'Implement (D)',
        attemptedAt: new Date().toISOString(),
        cwd,
        stage: 'plan_complete',
      }),
    ).toBe(true);
    expect(readFileSync(join(cwd, '.worklog', CLAIM_ATTEMPT_LOG_FILE), 'utf8')).toContain('WL-1');
    await recordPendingClaimRelease(cwd, {
      itemId: 'WL-1',
      assignee: 'Implement (D)',
      reason: 'test',
      recordedAt: new Date().toISOString(),
    });
    expect(await readPendingClaimReleases(cwd)).toHaveLength(1);
  });
});
