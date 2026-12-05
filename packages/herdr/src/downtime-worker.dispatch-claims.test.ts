/**
 * packages/herdr/src/downtime-worker.dispatch-claims.test.ts — the admission
 * probe's verdict evidence at the claim → spawn pipeline boundary
 * (WL-0MXARIE8T009A6GN, test-first child of WL-0MXANPQKI002I9EY).
 *
 * ## What this pins
 *
 *  - AC1: an ADMITTED probe outcome reaches the dispatch outcome as typed
 *    `capacityProbe` evidence — `verdict: 'admitted'` with the proxy's own
 *    `reason` and numbers carried verbatim.
 *  - AC2: admitted evidence is EVIDENCE ONLY — it never refuses a dispatch and
 *    never changes `dispatched`, `reason`, the claim or the spawn path.
 *  - AC3: the existing REFUSAL contract is unchanged — a `429` still refuses
 *    with the mapped decision-log token, still sets
 *    `capacityProbe.verdict === 'refused'` and still preserves `proxyReason`.
 *  - AC4: the existing FAIL-OPEN contract is unchanged — `timeout` / `network`
 *    / `bad-body` / `http-<status>` / `legacy` still resolve
 *    `verdict: 'unavailable'` and still dispatch.
 *  - AC5: NO ContextHub-side numeric budget, floor or default is introduced by
 *    the admitted evidence — the proxy's `budget_s` / `projected_wait_s` are
 *    carried, never compared.
 *
 * ## RED WITNESS (AC6)
 *
 * `evaluateAdmissionProbe` currently returns `{}` on an admitted outcome, so an
 * admission is invisible and `dispatchClaimedTier` forwards no `capacityProbe`
 * for it. The admitted-evidence bodies below therefore assert POST-CHANGE
 * behaviour and are committed with `it.fails` — the repo's documented
 * test-first pattern (see WL-0MVFE0T0M009ZCPM and
 * `docs/dev/downtime-dispatcher-post-fix-verification.md`). Each `it.fails`
 * body genuinely FAILS today, which is what keeps the suite GREEN; the
 * implementation child WL-0MXARIF250069VH4 flips each `it.fails` to `it` once
 * the admitted evidence lands.
 *
 * The refusal / fail-open bodies use plain `it`: they must keep passing both
 * before and after, pinning the contracts the change must not disturb.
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

// ── AC1/AC2/AC5: admitted evidence reaches the outcome, evidence only ──

describe('dispatchClaimedTier — admitted probe evidence (WL-0MXARIE8T009A6GN)', () => {
  it.fails(
    'AC1: an ADMITTED probe outcome reaches the dispatch outcome as capacityProbe evidence',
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
      expect(outcome.capacityProbe).toMatchObject({
        verdict: 'admitted',
        reason: 'within_budget',
        projectedWaitS: 12.5,
        budgetS: 180,
        busySlots: 1,
      });
    },
  );

  it.fails(
    'AC2: admitted evidence is EVIDENCE ONLY — dispatched/reason/claim/spawn are unchanged',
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
      // …and the admitted verdict is carried as evidence, never as a gate.
      expect(admitted.capacityProbe).toMatchObject({
        verdict: 'admitted',
        reason: 'within_budget',
      });
    },
  );

  it.fails(
    'AC5: a proxy budget/projected wait is carried, never compared — an extreme admitted verdict still dispatches',
    async () => {
      // A zero budget and an enormous projected wait would trip any
      // ContextHub-side comparison. They are carried verbatim instead.
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        budgetS: 0,
        projectedWaitS: 1_000_000,
      }));
      const outcome = await dispatch(makeDeps({ probeLocalAdmission }));
      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toMatchObject({
        verdict: 'admitted',
        budgetS: 0,
        projectedWaitS: 1_000_000,
      });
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
