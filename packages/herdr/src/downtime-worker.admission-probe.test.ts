/**
 * packages/herdr/src/downtime-worker.admission-probe.test.ts — the dry-run
 * local admission probe (WL-0MXAH6G4V004B6GN).
 *
 * Covers the probe's wire contract (parser + client fail-open), the pre-claim
 * capacity gate it replaces the dispatcher's prefill arithmetic with, and the
 * two boundaries this item pins:
 *
 *  - AC4: the proxy's own refusal reason maps onto the EXISTING decision-log
 *    vocabulary (`prefill-gate` / `prefill-cap` / `prefill-eta` /
 *    `capacity-saturated`) with the proxy reason preserved alongside it.
 *  - AC5: timeout / non-2xx / garbage body / legacy payload each dispatch
 *    exactly as today, with an `unavailable`-style reason recorded.
 *  - AC6: eligibility-only refusals make NO proxy call (asserted for a held
 *    item and a `needsProducerReview` item).
 *  - AC3: no numeric capacity budget is introduced — a probe body with no
 *    `budget_s`/`projected_wait_s` still yields the proxy's verdict verbatim.
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildAdmissionProbeRequest,
  createLocalAdmissionProbe,
  evaluateAdmissionProbe,
  parseAdmissionProbeResponse,
  type AdmissionProbeFetcher,
} from './downtime-worker.admission-probe.js';
import { dispatchDowntimeWork } from './downtime-worker.dispatch.js';
import {
  createDowntimePoller,
  createDowntimeWorker,
  type DowntimeWorkerDeps,
  type LlamaStatus,
} from './downtime-worker.js';
import {
  createTempDirTracker,
  jsonResponseFixture,
  makeDeps,
  prefillPacingStatus,
} from './downtime-worker.fixtures.js';
import { readCoordinationLogEntries } from './downtime-log.js';
import type { DowntimeCandidate, DowntimeHerdrItem } from './downtime-worker.types.js';

// ── Wire contract ─────────────────────────────────────────────────────

describe('dry-run admission probe — wire contract (WL-0MXAH6G4V004B6GN)', () => {
  it('AC1: builds a dry-run request from the reserve sizing with no budget field', () => {
    const request = buildAdmissionProbeRequest();
    expect(request.dry_run).toBe(true);
    expect(request.estimated_tokens).toBeGreaterThan(0);
    expect(request.priority).toBe('medium');
    expect(request.cache_state).toBe('unknown');
    // AC3: no numeric capacity budget / floor is introduced on the request.
    expect(Object.keys(request)).not.toContain('budget_seconds');
    expect(Object.keys(request)).not.toContain('prefill_budget_seconds');
  });

  it('AC2/AC4/AC6: the probe prices the same candidate priority and published reference as the reserve ticket', () => {
    const request = buildAdmissionProbeRequest(
      { priority: 'critical' },
      { referenceTokens: 7_000 },
    );
    expect(request.estimated_tokens).toBe(7_000);
    expect(request.priority).toBe('high');
    expect(request.dry_run).toBe(true);
  });

  it('AC1: parses the proxy ADMITTED dry-run body (dry_run echo, no ticket)', () => {
    const parsed = parseAdmissionProbeResponse(
      { admit: true, dry_run: true, reason: 'within_budget', projected_wait_s: 12.5 },
      200,
    );
    expect(parsed).toEqual({
      status: 'admitted',
      reason: 'within_budget',
      projectedWaitS: 12.5,
    });
  });

  it('AC3/AC4: parses the proxy REFUSED body verbatim (no ContextHub-side comparison)', () => {
    const parsed = parseAdmissionProbeResponse(
      { admit: false, reason: 'prefill_eta_exceeds_deadline', retry_after_s: 45, budget_s: 180 },
      429,
    );
    expect(parsed).toEqual({
      status: 'refused',
      reason: 'prefill_eta_exceeds_deadline',
      retryAfterS: 45,
      budgetS: 180,
    });
  });

  it('AC3: an absent budget/wait is tolerated — the proxy verdict still stands', () => {
    const parsed = parseAdmissionProbeResponse({ admit: true, dry_run: true, reason: 'no_budget' }, 200);
    expect(parsed).toEqual({ status: 'admitted', reason: 'no_budget' });
  });

  it('AC7: tier minimums stay LOCAL — the probe body carries no tier/free-slot policy', () => {
    // The `DOWNTIME_*` tier minimums are documented eligibility policy (a
    // slot-count rule), never a capacity verdict: they are not shipped to the
    // proxy in the reserve/probe body. `downtime-worker.audit-tier.test.ts`
    // pins the audit-vs-single-pane application; this pins the boundary.
    const request = buildAdmissionProbeRequest();
    for (const key of ['tier_minimums', 'free_slots', 'required_free_slots', 'audit_min_free_slots']) {
      expect(Object.keys(request)).not.toContain(key);
    }
  });

  it('AC5: a 429 with no usable reason/retry advice is an unparseable (fail-open) body', () => {
    expect(parseAdmissionProbeResponse({ admit: false }, 429)).toBeNull();
    expect(parseAdmissionProbeResponse({ reason: 'x' }, 429)).toBeNull();
  });

  it('AC5: a legacy 2xx grant (no dry_run echo) is NOT read as an admission verdict', () => {
    const parsed = parseAdmissionProbeResponse(
      { admit: true, reservation_id: 'abc', ttl_s: 10 },
      200,
    );
    expect(parsed).toEqual({ status: 'unavailable', reason: 'legacy' });
  });
});

// ── Admitted-verdict evidence contract (WL-0MXARIE8T009A6GN) ──────────
//
// Flipped from the test-first `it.fails` witness by the implementation child
// WL-0MXARIF250069VH4 once the admitted evidence landed. These now pin the
// SHIPPED contract (verdict `'admitted'` carried onto the dispatch outcome as
// `capacityProbe` evidence). The unchanged refusal / fail-open contracts are
// pinned with plain `it`: they must keep passing before AND after the admitted
// evidence is added.
describe('dry-run admission probe — admitted verdict evidence (WL-0MXARIE8T009A6GN)', () => {
  it(
    'AC1: an ADMITTED probe outcome resolves admitted evidence with the proxy reason and numbers verbatim',
    async () => {
      const probe = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        projectedWaitS: 12.5,
        budgetS: 180,
        busySlots: 1,
      }));
      const gate = await evaluateAdmissionProbe(probe, undefined);
      // EVIDENCE ONLY: an admission is never a refusal.
      expect(gate.refusal).toBeUndefined();
      expect(gate.evidence).toMatchObject({
        verdict: 'admitted',
        reason: 'within_budget',
        projectedWaitS: 12.5,
        budgetS: 180,
        busySlots: 1,
      });
    },
  );

  it('AC1: parses an ADMITTED dry-run body carrying the proxy numbers verbatim', () => {
    const parsed = parseAdmissionProbeResponse(
      {
        admit: true,
        dry_run: true,
        reason: 'within_budget',
        projected_wait_s: 12.5,
        budget_s: 180,
        busy_slots: 1,
      },
      200,
    );
    expect(parsed).toEqual({
      status: 'admitted',
      reason: 'within_budget',
      projectedWaitS: 12.5,
      budgetS: 180,
      busySlots: 1,
    });
  });

  it(
    'AC5: an admitted verdict with no proxy numbers yields admitted evidence and fabricates no budget',
    async () => {
      const probe = vi.fn(async () => ({ status: 'admitted' as const, reason: 'within_budget' }));
      const gate = await evaluateAdmissionProbe(probe, undefined);
      expect(gate.evidence).toMatchObject({ verdict: 'admitted', reason: 'within_budget' });
      // No ContextHub-side default/floor is invented when the proxy omits them.
      expect(gate.evidence).not.toHaveProperty('budgetS');
      expect(gate.evidence).not.toHaveProperty('projectedWaitS');
      expect(gate.evidence).not.toHaveProperty('busySlots');
    },
  );
});

// ── Client fail-open paths ────────────────────────────────────────────

function fetcherReturning(status: number, body: unknown): AdmissionProbeFetcher {
  return vi.fn().mockResolvedValue({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
}

describe('dry-run admission probe — client fail-open (WL-0MXAH6G4V004B6GN AC5)', () => {
  it('posts to /llama/local/reserve with dry_run:true', async () => {
    const fetcher = fetcherReturning(200, { admit: true, dry_run: true, reason: 'within_budget' });
    const probe = createLocalAdmissionProbe('http://proxy:8000/', fetcher);
    const outcome = await probe(buildAdmissionProbeRequest());
    expect(outcome.status).toBe('admitted');
    const [url, init] = (fetcher as ReturnType<typeof vi.fn>).mock.calls[0];
    expect(url).toBe('http://proxy:8000/llama/local/reserve');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body).dry_run).toBe(true);
  });

  it('names a non-2xx/non-429 status (never throws)', async () => {
    const probe = createLocalAdmissionProbe('http://proxy:8000', fetcherReturning(500, {}));
    await expect(probe(buildAdmissionProbeRequest())).resolves.toEqual({
      status: 'unavailable',
      reason: 'http-500',
    });
  });

  it('names a garbage (non-JSON) body', async () => {
    const fetcher: AdmissionProbeFetcher = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('not json');
      },
    });
    const probe = createLocalAdmissionProbe('http://proxy:8000', fetcher);
    await expect(probe(buildAdmissionProbeRequest())).resolves.toEqual({
      status: 'unavailable',
      reason: 'bad-body',
    });
  });

  it('names a timeout / network fault', async () => {
    const fetcher: AdmissionProbeFetcher = vi.fn().mockRejectedValue(new Error('boom'));
    const probe = createLocalAdmissionProbe('http://proxy:8000', fetcher);
    await expect(probe(buildAdmissionProbeRequest())).resolves.toEqual({
      status: 'unavailable',
      reason: 'timeout',
    });
  });

  it('cancels a ticket a legacy proxy minted for the dry-run request', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ admit: true, reservation_id: 'legacy-ticket', ttl_s: 10 }),
    });
    const probe = createLocalAdmissionProbe('http://proxy:8000', fetcher as unknown as AdmissionProbeFetcher);
    const outcome = await probe(buildAdmissionProbeRequest());
    expect(outcome).toEqual({ status: 'unavailable', reason: 'legacy' });
    const deleteCall = (fetcher as ReturnType<typeof vi.fn>).mock.calls.find(
      ([, init]) => init.method === 'DELETE',
    );
    expect(deleteCall?.[0]).toBe('http://proxy:8000/llama/local/reserve/legacy-ticket');
  });
});

// ── Dispatch gate: the probe is the capacity pre-filter ───────────────

const PLAN_CANDIDATE: DowntimeCandidate = {
  id: 'WL-PLAN',
  title: 'Prep task',
  status: 'open',
  stage: 'intake_complete',
};

/** Head with one dispatchable plan-complete item (production ranking path). */
function headItem(overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem {
  return {
    id: 'WL-HEAD',
    title: 'Head item',
    status: 'open',
    stage: 'intake_complete',
    priority: 'high',
    risk: 'Medium',
    effort: 'S',
    sortIndex: 100,
    needsProducerReview: false,
    ...overrides,
  };
}

/** Legacy-chain deps that select a single plan candidate. */
function planDeps(overrides: Partial<DowntimeWorkerDeps> = {}): DowntimeWorkerDeps {
  return makeDeps({
    getNextItem: vi.fn().mockImplementation(async (stage: string) =>
      stage === 'intake_complete' ? { ok: true, candidate: PLAN_CANDIDATE } : { ok: true, candidate: null },
    ),
    ...overrides,
  });
}

describe('dry-run admission probe — dispatch gate (WL-0MXAH6G4V004B6GN)', () => {
  it('AC4: a probe refusal stops the dispatch BEFORE the claim with the proxy reason', async () => {
    const probeLocalAdmission = vi
      .fn()
      .mockResolvedValue({ status: 'refused', reason: 'prefill_budget_exceeded', retryAfterS: 30 });
    const deps = planDeps({ probeLocalAdmission });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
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

  it('AC4: a probe refusal with a temporal reason keeps the prefill-eta token', async () => {
    const probeLocalAdmission = vi
      .fn()
      .mockResolvedValue({ status: 'refused', reason: 'prefill_eta_exceeds_deadline', retryAfterS: 90 });
    const outcome = await dispatchDowntimeWork(planDeps({ probeLocalAdmission }), {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('prefill-eta');
    expect(outcome.capacityProbe).toMatchObject({
      verdict: 'refused',
      proxyReason: 'prefill_eta_exceeds_deadline',
    });
  });

  it('an admitted probe lets the dispatch proceed through claim + spawn', async () => {
    const probeLocalAdmission = vi.fn().mockResolvedValue({ status: 'admitted', reason: 'within_budget' });
    const deps = planDeps({ probeLocalAdmission });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(true);
    expect(deps.claimItem).toHaveBeenCalledTimes(1);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('AC2/AC4: the probe gate reads the proxy-published reference from the sizing dep', async () => {
    const probeLocalAdmission = vi.fn().mockResolvedValue({ status: 'admitted', reason: 'within_budget' });
    const deps = planDeps({
      probeLocalAdmission,
      getLocalReservationSizing: () => ({ referenceTokens: 7_000 }),
    });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(true);
    expect(probeLocalAdmission).toHaveBeenCalledTimes(1);
    expect(probeLocalAdmission.mock.calls[0][0]).toMatchObject({
      estimated_tokens: 7_000,
      priority: 'medium',
      dry_run: true,
    });
  });

  it.each([
    ['timeout', { status: 'unavailable', reason: 'timeout' }],
    ['http-500', { status: 'unavailable', reason: 'http-500' }],
    ['bad-body', { status: 'unavailable', reason: 'bad-body' }],
    ['legacy', { status: 'unavailable', reason: 'legacy' }],
  ])('AC5: a %s probe fails OPEN — dispatch proceeds and the exchange is recorded', async (_name, probeOutcome) => {
    const probeLocalAdmission = vi.fn().mockResolvedValue(probeOutcome);
    const deps = planDeps({ probeLocalAdmission });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(true);
    expect(outcome.capacityProbe).toMatchObject({
      verdict: 'unavailable',
      reason: (probeOutcome as { reason: string }).reason,
    });
    expect(deps.claimItem).toHaveBeenCalledTimes(1);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('a throwing probe client fails OPEN (never blocks a dispatch)', async () => {
    const probeLocalAdmission = vi.fn().mockRejectedValue(new Error('boom'));
    const outcome = await dispatchDowntimeWork(planDeps({ probeLocalAdmission }), {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(true);
    expect(outcome.capacityProbe).toMatchObject({ verdict: 'unavailable', reason: 'network' });
  });

  it('an ABSENT probe client keeps today\'s behaviour byte-for-byte', async () => {
    const deps = planDeps();
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(true);
    expect(outcome.capacityProbe).toBeUndefined();
  });

  it('a remote-ok dispatch never probes (it cannot consume local capacity)', async () => {
    const probeLocalAdmission = vi.fn().mockResolvedValue({ status: 'refused', reason: 'prefill-gate', retryAfterS: 1 });
    const outcome = await dispatchDowntimeWork(planDeps({ probeLocalAdmission }), {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
      localPreference: 'remote-ok',
    });
    expect(probeLocalAdmission).not.toHaveBeenCalled();
    expect(outcome.dispatched).toBe(true);
  });

  // ── AC6: eligibility-only refusals make no proxy call ────────────────

  it('AC6: a HELD item (non-empty assignee) makes no proxy call', async () => {
    const probeLocalAdmission = vi.fn();
    const deps = makeDeps({
      probeLocalAdmission,
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [headItem({ assignee: 'Map' })],
      }),
    });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(false);
    expect(probeLocalAdmission).not.toHaveBeenCalled();
  });

  it('AC6: a needsProducerReview item makes no proxy call', async () => {
    const probeLocalAdmission = vi.fn();
    const deps = makeDeps({
      probeLocalAdmission,
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [headItem({ needsProducerReview: true })],
      }),
    });
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      effectiveFreeSlots: 1,
    });
    expect(outcome.dispatched).toBe(false);
    expect(probeLocalAdmission).not.toHaveBeenCalled();
  });
});

// ── Tick-level decision-log evidence (AC4 + AC5) ──────────────────────

function makeProbeWorker(opts: {
  status: LlamaStatus;
  root: string;
  deps?: Partial<DowntimeWorkerDeps>;
}): { worker: ReturnType<typeof createDowntimeWorker>; deps: DowntimeWorkerDeps } {
  const cfg = {
    enabled: true,
    thresholdMs: 0,
    requiredFreeSlots: 1,
    model: 'plan',
    cwd: opts.root,
    noCandidateCooldownMs: 3_600_000,
    browseItemCount: 20,
  };
  const poller = createDowntimePoller(
    'http://proxy:8000',
    vi.fn().mockResolvedValue(jsonResponseFixture(opts.status)),
  );
  const deps = makeDeps({
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({
      ok: true,
      count: 0,
      paneIds: [],
      records: [],
    }),
    ...opts.deps,
  });
  return { worker: createDowntimeWorker({ poller, deps, config: () => ({ ...cfg }) }), deps };
}

describe('dry-run admission probe — decision-log vocabulary (WL-0MXAH6G4V004B6GN AC4/AC5)', () => {
  const tempDirs = createTempDirTracker();
  afterEach(() => tempDirs.cleanup());

  it('AC4: a probe refusal records the token of record AND the proxy reason', async () => {
    const root = tempDirs.make('dt-probe-eta-');
    const { worker } = makeProbeWorker({
      status: prefillPacingStatus({ local_prefills_in_flight: 0 }),
      root,
      deps: {
        // A flat prefill-budget refusal maps to the `prefill-cap` token.
        probeLocalAdmission: vi
          .fn()
          .mockResolvedValue({ status: 'refused', reason: 'prefill_budget_exceeded', retryAfterS: 30 }),
        getNextImplementCandidate: vi.fn().mockResolvedValue(PLAN_CANDIDATE),
      },
    });
    const outcome = await worker.tick();
    expect(outcome.dispatched).toBe(false);
    expect(worker.blockReason).toBe('prefill-cap');
    await vi.waitFor(async () => {
      const entries = (await readCoordinationLogEntries(root)).filter((e) => e.kind === 'decision');
      expect(entries[0]).toMatchObject({
        reason: 'prefill-cap',
        proxyReason: 'prefill_budget_exceeded',
        capacityProbeVerdict: 'refused',
      });
    });
  });

  it('AC4: a temporal refusal records `prefill-eta` with the proxy reason', async () => {
    const root = tempDirs.make('dt-probe-deadline-');
    const { worker } = makeProbeWorker({
      status: prefillPacingStatus({ local_prefills_in_flight: 0 }),
      root,
      deps: {
        probeLocalAdmission: vi
          .fn()
          .mockResolvedValue({ status: 'refused', reason: 'prefill_eta_exceeds_deadline', retryAfterS: 90 }),
        getNextImplementCandidate: vi.fn().mockResolvedValue(PLAN_CANDIDATE),
      },
    });
    const outcome = await worker.tick();
    expect(outcome.dispatched).toBe(false);
    expect(worker.blockReason).toBe('prefill-eta');
  });

  it('AC5: an unavailable probe dispatches and records an unavailable-style observation', async () => {
    const root = tempDirs.make('dt-probe-unavailable-');
    const { worker, deps } = makeProbeWorker({
      status: prefillPacingStatus({ local_prefills_in_flight: 0 }),
      root,
      deps: {
        probeLocalAdmission: vi.fn().mockResolvedValue({ status: 'unavailable', reason: 'timeout' }),
        getNextImplementCandidate: vi.fn().mockResolvedValue(PLAN_CANDIDATE),
      },
    });
    const outcome = await worker.tick();
    expect(outcome.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      const entries = (await readCoordinationLogEntries(root)).filter((e) => e.kind === 'decision');
      const observation = entries.find((e) => e.reason === 'capacity-probe-unavailable');
      expect(observation).toMatchObject({
        reason: 'capacity-probe-unavailable',
        capacityProbeVerdict: 'unavailable',
        capacityProbeReason: 'timeout',
      });
    });
  });

  it('AC3: an admitted probe dispatches and records the admitted verdict and numbers verbatim', async () => {
    const root = tempDirs.make('dt-probe-admitted-');
    const { worker, deps } = makeProbeWorker({
      status: prefillPacingStatus({ local_prefills_in_flight: 0 }),
      root,
      deps: {
        probeLocalAdmission: vi.fn().mockResolvedValue({
          status: 'admitted',
          reason: 'within_budget',
          projectedWaitS: 12.5,
          budgetS: 180,
          busySlots: 1,
        }),
        getNextImplementCandidate: vi.fn().mockResolvedValue(PLAN_CANDIDATE),
      },
    });
    const outcome = await worker.tick();
    // Admission is EVIDENCE ONLY: the dispatch proceeds exactly as before.
    expect(outcome.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    await vi.waitFor(async () => {
      const entries = (await readCoordinationLogEntries(root)).filter((e) => e.kind === 'decision');
      const observation = entries.find((e) => e.reason === 'capacity-probe-admitted');
      expect(observation).toMatchObject({
        reason: 'capacity-probe-admitted',
        capacityProbeVerdict: 'admitted',
        capacityProbeReason: 'within_budget',
        projectedWaitS: 12.5,
        capacityProbeBudgetS: 180,
        capacityProbeBusySlots: 1,
      });
    });
  });
});
