/**
 * packages/herdr/src/downtime-worker.audit-lease-renewal.test.ts — the RED
 * regression witness for the audit-lease lapse bug (parent
 * WL-0MXM21EC800532WG, feature F1 WL-0MXMH5GFK0072VBX).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THE SYMPTOM THIS FILE PINS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The dispatcher acquires a proxy audit lease at admission and never renews
 * it. The shipped proxy lease TTL is one hour, so a long-running audit's
 * lease LAPSES while its pane is still live; `GET …/audit/availability` then
 * flips back to `available: 1`, the next audit candidate (in ANY project) is
 * admitted, and audits accumulate past the proxy-owned `cap: 1`. Five
 * concurrent audit panes for a budget of one were observed on 2026-12-13.
 *
 * The scenario below reproduces that bug in miniature: `cap=1`, a live
 * project-A audit pane whose lease was acquired at the start of the window,
 * and a project-B audit candidate offered once per simulated hour. The
 * project-B candidate must stay refused `audit-budget-saturated` for as long
 * as the project-A pane is live — including past TWO lease TTLs.
 *
 * ─────────────────────────────────────────────────────────────────────────
 * RED / GREEN DISCIPLINE (F1 AC2, AC6)
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The main spec is committed as `it.fails` because NOTHING renews the lease
 * on today's tree. Expected on the pre-fix tree: at simulated hour 2 the
 * project-A lease has expired (acquired at hour 0, TTL one hour, last live at
 * exactly hour 1), so availability reports `available: 1`, the project-B
 * acquire succeeds and the candidate is ADMITTED — contradicting the
 * assertion that it is refused `audit-budget-saturated`. The failure is a
 * BEHAVIOUR failure, never a missing module or a setup error.
 *
 * Feature F3 (WL-0MXMH5WB10025E19) wires a cadence-bounded renewal sweep into
 * `runPaneMaintenance`, so `worker.tick()` renews the live pane's lease every
 * simulated hour; the spec then passes and F3 flips `it.fails` → `it`
 * (unchanged body, per the repo's documented TDD pattern).
 *
 * The proxy stub models the SHIPPED contract (F1 AC4):
 *
 *   - `POST …/audit/lease` grants `cap=1` with
 *     `expires_at = acquired_at + 3600 s` (a same-session acquire renews);
 *   - `GET …/audit/availability` derives `live`/`available` from the stub's
 *     OWN lease registry;
 *   - `POST …/audit/lease/renew` extends an EXISTING session only (404
 *     otherwise) and never invents one.
 *
 * A lease is live while `now <= expires_at` (the proxy expires lazily: the
 * first read strictly after `expires_at` reclaims it). The boundary matters:
 * an hourly tick lands exactly on the lease expiry, which is the instant the
 * renewal sweep is due — a renewal at that instant must still succeed.
 *
 * All time comes from ONE injected clock (F1 AC3): the dispatcher tick, the
 * admission adapter and the proxy stub read the same `now`, no spec sleeps on
 * real time, and the whole file runs in well under a second.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUDIT_LEASE_PATH,
  AUDIT_LEASE_RENEW_PATH,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
} from './downtime-worker.constants.js';
import {
  createAuditAvailabilityClient,
  type AuditAvailabilityFetcher,
} from './downtime-worker.audit-availability.js';
import {
  auditLeaseSessionId,
  createAuditLeaseClient,
  type AuditLeaseFetcher,
} from './downtime-worker.audit-lease.js';
import {
  createDowntimeWorker,
  createDowntimePoller,
  dispatchFromCoordination,
  type DowntimeItemInfo,
  type DowntimeWorkerDeps,
} from './downtime-worker.js';
import {
  AUDIT_LEASE_CAPABILITY,
  writeCoordinationFile,
  type CoordinationEntry,
} from './coordination.js';
import {
  createTempDirTracker,
  idleAllSlotsFree,
  jsonResponseFixture,
  makeDeps,
  type LlamaStatusHttpResponse,
} from './downtime-worker.fixtures.js';
import {
  admitHostDispatch,
  decideAuditAvailability,
} from './host-dispatch-budget.admission.js';
import { reserve, type HostBudgetLivePane } from './host-dispatch-budget.js';

// ── The shipped lease contract, as the stub models it ────────────────

/** The proxy's audit-lease TTL (the shipped `expires_at - acquired_at`). */
const PROXY_LEASE_TTL_MS = 3_600_000;
/** Unused in the URL: the stub routes on the path alone. */
const PROXY_URL = 'http://proxy.invalid:8000';
/** Project A owns the live audit pane; project B offers the second audit. */
const PROJECT_A = '/roots/project-a';
const PROJECT_B = '/roots/project-b';
const ITEM_A = 'WL-AUDIT-A';
const ITEM_B = 'WL-AUDIT-B';
const PANE_A = 'w1:p-audit-a';
/** A fixed, non-zero epoch so cadence arithmetic (`now - 0`) is realistic. */
const WINDOW_START = Date.parse('2026-12-13T09:00:00.000Z');

// ── Injected clock (F1 AC3) ───────────────────────────────────────────

interface FakeClock {
  now(): number;
  set(now: number): void;
}

/**
 * The ONE clock every participant reads: the vitest system clock (so the
 * dispatcher tick's `Date.now()` and its cadence timestamps see the simulated
 * hour) and the proxy stub's own arithmetic. Nothing in this file sleeps.
 */
function createClock(start: number): FakeClock {
  let current = start;
  vi.setSystemTime(current);
  return {
    now: () => current,
    set: (now: number) => {
      current = now;
      vi.setSystemTime(now);
    },
  };
}

// ── Proxy stub (F1 AC4) ───────────────────────────────────────────────

interface StubLease {
  sessionId: string;
  acquiredAt: number;
  expiresAt: number;
}

type StubVerb = 'acquire' | 'renew' | 'release' | 'availability';

interface StubRequest {
  verb: StubVerb;
  sessionId?: string;
  at: number;
}

interface ProxyStub {
  /** fetch boundary usable by BOTH typed clients (GET availability + lease verbs). */
  fetcher: (
    url: string,
    init: { method: 'GET' | 'POST' | 'DELETE'; headers: Record<string, string>; body?: string; signal?: unknown },
  ) => Promise<LlamaStatusHttpResponse>;
  /** Seed a lease as if an earlier, out-of-window dispatch had acquired it. */
  seed(sessionId: string, acquiredAt: number): void;
  /** Every exchange the stub answered, in order (renew evidence). */
  requests: StubRequest[];
  /** Leases the stub believes are live at the clock's current instant. */
  liveSessionIds(): string[];
}

/**
 * A tiny in-memory stand-in for the Local Proxy's audit-lease registry.
 *
 * Only the documented verbs exist and only the documented shapes are served;
 * an unknown path is a 404, exactly as an older proxy behaves. The registry
 * is the single source of truth for BOTH the availability read and the renew
 * verdict, so the stub cannot "admit" a second audit while its own registry
 * says a lease is held.
 */
function createProxyStub(clock: FakeClock, cap = 1): ProxyStub {
  const leases = new Map<string, StubLease>();
  const requests: StubRequest[] = [];

  /** Lazy expiry: a lease is reclaimed by the FIRST read strictly after it. */
  const prune = (now: number): void => {
    for (const [sessionId, lease] of leases) {
      if (now > lease.expiresAt) leases.delete(sessionId);
    }
  };

  const response = (body: unknown, status = 200): LlamaStatusHttpResponse =>
    jsonResponseFixture(body, status);

  const parseSession = (raw: string | undefined): string | undefined => {
    if (raw === undefined) return undefined;
    try {
      const parsed = JSON.parse(raw) as { session_id?: unknown };
      return typeof parsed.session_id === 'string' ? parsed.session_id : undefined;
    } catch {
      return undefined;
    }
  };

  const fetcher: ProxyStub['fetcher'] = async (url, init) => {
    const now = clock.now();
    prune(now);
    const path = new URL(url).pathname;
    const sessionId = parseSession(init.body);

    // Renew is checked BEFORE acquire: its path extends the acquire path.
    if (init.method === 'POST' && path === AUDIT_LEASE_RENEW_PATH) {
      requests.push({ verb: 'renew', ...(sessionId !== undefined ? { sessionId } : {}), at: now });
      const lease = sessionId !== undefined ? leases.get(sessionId) : undefined;
      // "extends an existing session only": never invent one, never adopt a
      // foreign/expired session as the caller's own.
      if (lease === undefined) return response({ reason: 'not-found' }, 404);
      lease.expiresAt = now + PROXY_LEASE_TTL_MS;
      return response({
        session_id: lease.sessionId,
        acquired_at: lease.acquiredAt,
        expires_at: lease.expiresAt,
      });
    }

    if (init.method === 'POST' && path === AUDIT_LEASE_PATH) {
      requests.push({ verb: 'acquire', ...(sessionId !== undefined ? { sessionId } : {}), at: now });
      if (sessionId === undefined) return response({ reason: 'bad-request' }, 400);
      const existing = leases.get(sessionId);
      if (existing !== undefined) {
        // Re-acquiring one's OWN session is the idempotent renew arm.
        existing.expiresAt = now + PROXY_LEASE_TTL_MS;
        return response({
          session_id: existing.sessionId,
          acquired_at: existing.acquiredAt,
          expires_at: existing.expiresAt,
        });
      }
      if (leases.size >= cap) {
        return response({ reason: 'audit-budget-saturated', retry_after_s: 30 }, 429);
      }
      leases.set(sessionId, {
        sessionId,
        acquiredAt: now,
        expiresAt: now + PROXY_LEASE_TTL_MS,
      });
      return response({
        session_id: sessionId,
        acquired_at: now,
        expires_at: now + PROXY_LEASE_TTL_MS,
      });
    }

    if (init.method === 'DELETE' && path.startsWith(`${AUDIT_LEASE_PATH}/`)) {
      const target = decodeURIComponent(path.slice(`${AUDIT_LEASE_PATH}/`.length));
      requests.push({ verb: 'release', sessionId: target, at: now });
      return leases.delete(target)
        ? response({ session_id: target })
        : response({ reason: 'not-found' }, 404);
    }

    if (init.method === 'GET' && path === '/llama/local/audit/availability') {
      requests.push({ verb: 'availability', at: now });
      const live = [...leases.values()];
      // Mirrors the shipped payload: numeric `available` (0/1) and the lease
      // registry's own expiries. `live` is never derived from `cap`.
      return response({
        cap,
        live: live.length,
        available: live.length < cap ? 1 : 0,
        leases: live.map((lease) => ({
          session_id: lease.sessionId,
          acquired_at: lease.acquiredAt,
          expires_at: lease.expiresAt,
        })),
      });
    }

    return response({ reason: 'not-found' }, 404);
  };

  return {
    fetcher,
    seed: (sessionId: string, acquiredAt: number) => {
      leases.set(sessionId, {
        sessionId,
        acquiredAt,
        expiresAt: acquiredAt + PROXY_LEASE_TTL_MS,
      });
    },
    requests,
    liveSessionIds: () => {
      prune(clock.now());
      return [...leases.keys()];
    },
  };
}

// ── Fixtures ──────────────────────────────────────────────────────────

/** Temp-dir registry for every spec in this file (created lazily). */
const tempDirs = createTempDirTracker();

/** The live project-A audit pane the dispatcher must keep renewing. */
const AUDIT_PANE_A: HostBudgetLivePane = {
  paneId: PANE_A,
  title: `Downtime triggered audit Project A - ${ITEM_A}`,
};

/** The project-A audit is genuinely in flight (fresh ledger entry). */
function seedLiveAuditLedger(dir: string, now: number, instanceId: string): void {
  const seeded = reserve(
    {
      kind: 'audit',
      itemId: ITEM_A,
      instanceId,
      root: PROJECT_A,
      paneId: PANE_A,
    },
    { dir, now, env: {} },
  );
  if (!seeded.ok) throw new Error(`audit ledger seed failed: ${seeded.reason}`);
}

/** The project-B audit candidate's fetched item (completed → audit tier). */
function auditCandidateInfo(id: string, now: number): DowntimeItemInfo {
  return {
    id,
    title: `Audit ${id}`,
    status: 'completed',
    stage: 'in_review',
    updatedAt: new Date(now).toISOString(),
  };
}

/** The peer offer that nominates the project-B audit this hour. */
function offerEntryB(now: number): CoordinationEntry {
  const at = new Date(now).toISOString();
  return {
    instanceId: 'instance-leader',
    workItemId: ITEM_B,
    directory: PROJECT_B,
    worklogRoot: PROJECT_B,
    assignedAt: at,
    lastUpdated: at,
    capabilities: [AUDIT_LEASE_CAPABILITY],
  };
}

// ── The RED regression witness (parent AC2, F1 AC1–AC4, AC6) ──────────

describe('audit lease renewal across TTLs (WL-0MXM21EC800532WG AC2)', () => {
  let testDir: string;
  let savedCoordinationDir: string | undefined;
  let clock: FakeClock;
  let stub: ProxyStub;

  beforeEach(() => {
    vi.useFakeTimers();
    testDir = tempDirs.make('wl-audit-lease-renewal-');
    // The host-budget ledger AND the renewal sweep must resolve the SAME
    // machine dir as the admission adapter. `HERDR_COORDINATION_DIR` is the
    // single resolver both consult (and keeps the test off `~/.herdr`).
    savedCoordinationDir = process.env.HERDR_COORDINATION_DIR;
    process.env.HERDR_COORDINATION_DIR = testDir;
    clock = createClock(WINDOW_START);
    stub = createProxyStub(clock);
  });

  afterEach(() => {
    vi.useRealTimers();
    if (savedCoordinationDir !== undefined) {
      process.env.HERDR_COORDINATION_DIR = savedCoordinationDir;
    } else {
      delete process.env.HERDR_COORDINATION_DIR;
    }
    tempDirs.cleanup();
  });

  it('stub models the shipped lease contract: TTL grant, registry-derived availability, renew-only-existing', async () => {
    const leaseClient = createAuditLeaseClient(PROXY_URL, stub.fetcher);
    const availability = createAuditAvailabilityClient(
      PROXY_URL,
      stub.fetcher as unknown as AuditAvailabilityFetcher,
    );

    // POST …/audit/lease grants cap=1 with expires_at = acquired_at + 3600 s.
    const acquired = await leaseClient.acquire(auditLeaseSessionId(ITEM_A));
    expect(acquired).toEqual({
      status: 'ok',
      lease: { sessionId: auditLeaseSessionId(ITEM_A), expiresAt: WINDOW_START + PROXY_LEASE_TTL_MS },
    });
    // GET …/audit/availability derives live/available from the registry.
    await expect(availability()).resolves.toEqual({
      status: 'ok',
      availability: {
        cap: 1,
        live: 1,
        available: false,
        leases: [
          { expiresAt: WINDOW_START + PROXY_LEASE_TTL_MS },
        ],
      },
    });

    // A DIFFERENT session is refused at cap 1 (429 + the proxy's token).
    const second = await leaseClient.acquire(auditLeaseSessionId(ITEM_B));
    expect(second).toMatchObject({
      status: 'saturated',
      reason: 'audit-budget-saturated',
      retryAfterS: 30,
    });

    // Renew never invents a session: an unknown one is 404.
    await expect(leaseClient.renew(auditLeaseSessionId(ITEM_B))).resolves.toEqual({
      status: 'not-found',
      reason: 'http-404',
    });

    // A renewal at the exact expiry instant still extends the held lease.
    clock.set(WINDOW_START + PROXY_LEASE_TTL_MS);
    const renewed = await leaseClient.renew(auditLeaseSessionId(ITEM_A));
    expect(renewed).toEqual({
      status: 'ok',
      lease: {
        sessionId: auditLeaseSessionId(ITEM_A),
        expiresAt: WINDOW_START + 2 * PROXY_LEASE_TTL_MS,
      },
    });

    // The registry still reports the budget saturated after the renewal…
    expect(stub.liveSessionIds()).toEqual([auditLeaseSessionId(ITEM_A)]);
    // …and reclaims the lease only once its SECOND TTL has elapsed.
    clock.set(WINDOW_START + 2 * PROXY_LEASE_TTL_MS + 1);
    expect(stub.liveSessionIds()).toEqual([]);
  });

  it.fails(
    'refuses the project-B audit while the project-A audit pane stays live past two lease TTLs',
    async () => {
      const leaseClient = createAuditLeaseClient(PROXY_URL, stub.fetcher);
      const availabilityClient = createAuditAvailabilityClient(
        PROXY_URL,
        stub.fetcher as unknown as AuditAvailabilityFetcher,
      );

      // The REAL admission mapping, wired exactly as index.ts wires it: the
      // availability read is the pre-check, the lease acquire is the decision,
      // and the acquire is attempted only when the pre-check admits.
      const proxyAdmission = async (input: { itemId: string; cwd: string }) => {
        const availability = await availabilityClient();
        const preCheck = decideAuditAvailability(availability);
        const auditLease = preCheck.active
          ? undefined
          : await leaseClient.acquire(auditLeaseSessionId(input.itemId));
        return admitHostDispatch(
          {
            kind: 'audit',
            itemId: input.itemId,
            instanceId: 'instance-test',
            root: input.cwd,
          },
          {
            dir: testDir,
            livePanes: [AUDIT_PANE_A],
            env: {},
            auditAvailability: availability,
            ...(auditLease !== undefined ? { auditLease } : {}),
          },
        );
      };

      const deps: DowntimeWorkerDeps = makeDeps({
        // The project-A audit pane is alive for the WHOLE window — the trusted
        // live-pane projection the renewal sweep (F3) must renew against.
        getRunningDowntimePanes: vi.fn().mockResolvedValue({
          ok: true,
          count: 1,
          paneIds: [PANE_A],
          records: [
            {
              paneId: PANE_A,
              label: AUDIT_PANE_A.title,
              agent: 'pi',
              agentStatus: 'working',
            },
          ],
        }),
        // The project-B candidate is the only item this window can fetch.
        fetchItem: vi.fn(async (itemId: string) =>
          itemId === ITEM_B
            ? { ok: true as const, info: auditCandidateInfo(ITEM_B, clock.now()) }
            : { ok: false as const },
        ),
        admitHostDispatch: vi.fn(proxyAdmission),
        auditLeaseClient: leaseClient,
      });

      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          PROXY_URL,
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd: testDir,
          // No-candidate cooldown must not leave a pause behind between hours.
          noCandidateCooldownMs: 0,
        }),
      });

      // Seed AFTER construction so the ledger entry carries this worker's own
      // instance id (a sweeper that filters by instance must still find it).
      seedLiveAuditLedger(testDir, clock.now(), worker.instanceId);
      // The project-A audit was admitted just before this window opened.
      stub.seed(auditLeaseSessionId(ITEM_A), clock.now());

      const dispatchOpts = {
        model: 'plan',
        cwd: testDir,
        coordinationDir: testDir,
        freeSlots: 4,
        effectiveFreeSlots: 4,
      } as const;

      const observations: Array<{ hour: number; dispatched: boolean; reason?: string }> = [];

      // One dispatch tick per simulated hour, across > 2 lease TTLs.
      for (const hour of [0, 1, 2, 3]) {
        const now = WINDOW_START + hour * PROXY_LEASE_TTL_MS;
        clock.set(now);
        // The dispatcher tick runs the pane-maintenance cadence — the place
        // F3 wires the renewal sweep into. Nothing else dispatches here; the
        // observable audit refusal comes from the offer dispatch below.
        await worker.tick();
        // Flush fire-and-forget maintenance passes (the renewal sweep is
        // deliberately not awaited on the pre-dispatch path).
        await vi.advanceTimersByTimeAsync(0);

        // Re-publish the peer offer: a refusal KEEPS it for the next hour.
        const entry = offerEntryB(now);
        writeCoordinationFile(testDir, { version: 1, entries: [entry] });
        const outcome = await dispatchFromCoordination(deps, [entry], dispatchOpts, now);
        observations.push({
          hour,
          dispatched: outcome.dispatched,
          ...(outcome.reason !== undefined ? { reason: outcome.reason } : {}),
        });

        // Executable RED evidence on the pre-fix tree (F1 AC2): on the fixed
        // tree this branch is unreachable (the candidate is always refused).
        if (outcome.dispatched) {
          console.error(
            `[audit-lease-renewal] RED hour ${hour}: expected refusal 'audit-budget-saturated' but the project-B audit was ADMITTED ` +
              `(dispatched=true, reason=${String(outcome.reason)}, liveSessionIds=${JSON.stringify(stub.liveSessionIds())})`,
          );
        }

        expect(
          outcome.dispatched,
          `hour ${hour}: a second audit was admitted while project A's audit pane is live ` +
            `(${JSON.stringify(observations)})`,
        ).toBe(false);
        expect(
          outcome.reason,
          `hour ${hour}: expected audit-budget-saturated, received ${String(outcome.reason)} ` +
            `(${JSON.stringify(observations)})`,
        ).toBe('audit-budget-saturated');
      }

      // The project-A lease survived > 2 TTLs because the sweep renewed it,
      // and the stub's own registry still names it as the sole live lease.
      expect(stub.liveSessionIds()).toEqual([auditLeaseSessionId(ITEM_A)]);
      expect(
        stub.requests.filter((request) => request.verb === 'renew').length,
        'the live audit lease must be renewed at least twice across the window',
      ).toBeGreaterThanOrEqual(2);
    },
  );
});

// ── Skeletons owned by the implementation items (F1 AC5) ──────────────
//
// Each body is a real skeleton (assertions included) but is SKIPPED with an
// explicit TODO naming the item that implements it. That item removes its
// `it.skip` (and keeps the body) as it lands, so the contract is written
// down here once, test-first.

describe('renewal-decision skeletons (F2 WL-0MXMH5P790053EKZ)', () => {
  /** The not-yet-existing helper, loaded dynamically so this file compiles today. */
  type RenewalModule = {
    decideAuditLeaseRenewal?: (input: unknown) => unknown;
    classifyAuditLeaseRenewFailure?: (outcome: unknown) => unknown;
  };

  it.skip('TODO(WL-0MXMH5P790053EKZ): renews a live, due audit under the TTL margin', async () => {
    const mod = (await import('./downtime-worker.audit-lease.js')) as unknown as RenewalModule;
    expect(mod.decideAuditLeaseRenewal).toBeTypeOf('function');
    const decision = mod.decideAuditLeaseRenewal!({
      itemId: ITEM_A,
      paneId: PANE_A,
      now: WINDOW_START + 50 * 60_000,
      lastRenewAt: WINDOW_START,
      leaseExpiresAt: WINDOW_START + 60 * 60_000,
      renewCount: 0,
      ttlMs: PROXY_LEASE_TTL_MS,
      livePaneIds: new Set([PANE_A]),
    });
    expect(decision).toMatchObject({ action: 'renew', sessionId: auditLeaseSessionId(ITEM_A) });
  });

  it.skip('TODO(WL-0MXMH5P790053EKZ): skips pane-not-live / not-due / no-lease without renewing', async () => {
    const mod = (await import('./downtime-worker.audit-lease.js')) as unknown as RenewalModule;
    expect(mod.decideAuditLeaseRenewal).toBeTypeOf('function');
    const base = {
      itemId: ITEM_A,
      paneId: PANE_A,
      now: WINDOW_START + 50 * 60_000,
      lastRenewAt: WINDOW_START,
      leaseExpiresAt: WINDOW_START + 60 * 60_000,
      renewCount: 0,
      ttlMs: PROXY_LEASE_TTL_MS,
    };
    expect(
      mod.decideAuditLeaseRenewal!({ ...base, livePaneIds: new Set<string>() }),
    ).toMatchObject({ action: 'skip', reason: 'pane-not-live' });
    expect(
      mod.decideAuditLeaseRenewal!({
        ...base,
        now: WINDOW_START + 5 * 60_000,
        leaseExpiresAt: WINDOW_START + 60 * 60_000,
        lastRenewAt: WINDOW_START,
        livePaneIds: new Set([PANE_A]),
      }),
    ).toMatchObject({ action: 'skip', reason: 'not-due' });
    expect(
      mod.decideAuditLeaseRenewal!({
        ...base,
        livePaneIds: new Set([PANE_A]),
        leaseExpiresAt: undefined,
        lastRenewAt: undefined,
      }),
    ).toMatchObject({ action: 'skip', reason: 'no-lease' });
  });

  it.skip('TODO(WL-0MXMH5P790053EKZ): escalates a genuine pane past the renewal bound (never releases)', async () => {
    const mod = (await import('./downtime-worker.audit-lease.js')) as unknown as RenewalModule;
    expect(mod.decideAuditLeaseRenewal).toBeTypeOf('function');
    expect(
      mod.decideAuditLeaseRenewal!({
        itemId: ITEM_A,
        paneId: PANE_A,
        now: WINDOW_START + 5 * 60 * 60_000,
        lastRenewAt: WINDOW_START + 5 * 60 * 60_000 - 60_000,
        leaseExpiresAt: WINDOW_START + 6 * 60 * 60_000,
        renewCount: 1_000,
        renewBound: 100,
        ttlMs: PROXY_LEASE_TTL_MS,
        livePaneIds: new Set([PANE_A]),
      }),
    ).toMatchObject({ action: 'escalate', reason: 'renewal-bound-exceeded' });
  });

  it.skip('TODO(WL-0MXMH5P790053EKZ): maps renew failures to unreachable / timeout / http-404 evidence', async () => {
    const mod = (await import('./downtime-worker.audit-lease.js')) as unknown as RenewalModule;
    expect(mod.classifyAuditLeaseRenewFailure).toBeTypeOf('function');
    expect(mod.classifyAuditLeaseRenewFailure!({ status: 'unreachable', reason: 'network' })).toBe(
      'unreachable',
    );
    expect(mod.classifyAuditLeaseRenewFailure!({ status: 'unreachable', reason: 'timeout' })).toBe(
      'timeout',
    );
    expect(mod.classifyAuditLeaseRenewFailure!({ status: 'not-found', reason: 'http-404' })).toBe(
      'http-404',
    );
  });
});

describe('pane-aware live-audit evidence skeleton (F4 WL-0MXMH6G3N008JNCU)', () => {
  it.skip('TODO(WL-0MXMH6G3N008JNCU): the divergence evidence counts a long-running audit whose pane is live', async () => {
    const mod = (await import('./host-dispatch-budget.admission.js')) as unknown as {
      readAuditLocalEvidence?: (opts: Record<string, unknown>) => { live: number } | null;
    };
    expect(mod.readAuditLocalEvidence).toBeTypeOf('function');
    const evidence = mod.readAuditLocalEvidence!({
      dir: tempDirs.make('wl-audit-pane-aware-'),
      now: WINDOW_START,
      freshWindowMs: PROXY_LEASE_TTL_MS,
      livePaneIds: [PANE_A],
    });
    expect(evidence?.live).toBe(1);
  });
});

// Every temp dir in this file is owned by the module-level tracker; sweep any
// residue after the final spec (the per-describe cleanup above is the norm).
afterEach(() => {
  tempDirs.cleanup();
});
