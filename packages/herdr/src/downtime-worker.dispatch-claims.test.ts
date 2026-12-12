/**
 * packages/herdr/src/downtime-worker.dispatch-claims.test.ts — the admission
 * probe's verdict evidence at the claim → spawn pipeline boundary
 * (WL-0MXARIE8T009A6GN, child of WL-0MXANPQKI002I9EY; evidence retired by
 * WL-0MXARIGRV009VZBV).
 *
 * ## What this pins
 *
 *  - the one-off ADMITTED-verdict evidence was RETIRED: an admitted probe
 *    outcome reaches the dispatch outcome with NO `capacityProbe` and still
 *    dispatches, but it never refuses or changes `dispatched`, `reason`, the
 *    claim or the spawn path (shadow mode was a one-off migration step, not a
 *    standing requirement — parent option 2'a, Q2=A).
 *  - AC3: the existing REFUSAL contract is unchanged — a `429` still refuses
 *    with the mapped decision-log token, still sets
 *    `capacityProbe.verdict === 'refused'` and still preserves `proxyReason`.
 *  - AC4: the existing FAIL-OPEN contract is unchanged — `timeout` / `network`
 *    / `bad-body` / `http-<status>` / `legacy` still resolve
 *    `verdict: 'unavailable'` and still dispatch.
 *  - AC5: NO ContextHub-side numeric budget, floor or default is introduced —
 *    an extreme admitted verdict still dispatches.
 */

import { describe, it, expect, vi } from 'vitest';

import { dispatchClaimedTier } from './downtime-worker.dispatch-claims.js';
import { makeDeps } from './downtime-worker.fixtures.js';
import type { DowntimeCandidate } from './downtime-worker.types.js';

// ── Fixtures ──────────────────────────────────────────────────────────

/** An implement-tier candidate (plan_complete → claimed then spawned). */
const CANDIDATE: DowntimeCandidate = {
  id: 'WL-PROBE',
  title: 'Admitted probe candidate',
  stage: 'plan_complete',
  status: 'open',
  priority: 'high',
  sortIndex: 100,
};

/** Run the REAL claim → marker → spawn pipeline for the fixture candidate. */
function dispatch(deps: ReturnType<typeof makeDeps>) {
  return dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd: '/repo' });
}

// ── Admitted verdict: evidence RETIRED, dispatch unchanged ──

describe('dispatchClaimedTier — admitted verdict records no evidence (WL-0MXARIGRV009VZBV)', () => {
  it(
    'an ADMITTED probe outcome reaches the dispatch outcome with NO capacityProbe, and still dispatches',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        projectedWaitS: 12.5,
        budgetS: 180,
        busySlots: 1,
      }));
      const outcome = await dispatch(makeDeps({ probeLocalAdmission }));
      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toBeUndefined();
    },
  );

  it(
    'an admitted verdict is NOT a gate — dispatched/reason/claim/spawn match a no-probe control',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
      }));
      const withProbe = makeDeps({ probeLocalAdmission });
      const withoutProbe = makeDeps();
      const [admitted, control] = await Promise.all([
        dispatch(withProbe),
        dispatch(withoutProbe),
      ]);

      // The dispatch DECISION is identical to the no-probe control…
      expect(admitted.dispatched).toBe(control.dispatched);
      expect(admitted.dispatched).toBe(true);
      expect(admitted.reason).toBe(control.reason);
      expect(admitted.reason).toBeUndefined();
      // …the claim → spawn path runs exactly once and is never rolled back…
      expect(withProbe.claimItem).toHaveBeenCalledTimes(1);
      expect(withProbe.spawnAgentPane).toHaveBeenCalledTimes(1);
      expect(withProbe.rollbackClaim).not.toHaveBeenCalled();
      // …and no admitted evidence is carried (it was a one-off instrument).
      expect(admitted.capacityProbe).toBeUndefined();
    },
  );

  it(
    'an extreme admitted verdict (zero budget, enormous wait) still dispatches — no ContextHub-side comparison',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        budgetS: 0,
        projectedWaitS: 1_000_000,
      }));
      const outcome = await dispatch(makeDeps({ probeLocalAdmission }));
      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toBeUndefined();
    },
  );
});

// ── AC3: the refusal contract is unchanged ────────────────────────────

describe('dispatchClaimedTier — refusal contract unchanged (WL-0MXARIE8T009A6GN AC3)', () => {
  it('a 429 still refuses with the mapped token and preserves the proxy reason', async () => {
    const probeLocalAdmission = vi.fn(async () => ({
      status: 'refused' as const,
      reason: 'prefill_budget_exceeded',
      retryAfterS: 30,
    }));
    const deps = makeDeps({ probeLocalAdmission });
    const outcome = await dispatch(deps);

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('prefill-cap');
    expect(outcome.capacityProbe).toMatchObject({
      verdict: 'refused',
      proxyReason: 'prefill_budget_exceeded',
      retryAfterS: 30,
    });
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});

// ── AC4: the fail-open contract is unchanged ──────────────────────────

describe('dispatchClaimedTier — fail-open contract unchanged (WL-0MXARIE8T009A6GN AC4)', () => {
  it.each(['timeout', 'network', 'bad-body', 'http-503', 'legacy'] as const)(
    'a %s probe still resolves unavailable and still dispatches',
    async (reason) => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'unavailable' as const,
        reason,
      }));
      const deps = makeDeps({ probeLocalAdmission });
      const outcome = await dispatch(deps);

      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toMatchObject({ verdict: 'unavailable', reason });
      expect(deps.claimItem).toHaveBeenCalledTimes(1);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    },
  );
});
