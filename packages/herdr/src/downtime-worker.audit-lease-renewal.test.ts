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
 * This spec was committed as `it.fails` by F1 because NOTHING renewed the
 * lease on the pre-fix tree: at simulated hour 2 the project-A lease had
 * expired (acquired at hour 0, TTL one hour, last live at exactly hour 1), so
 * availability reported `available: 1`, the project-B acquire succeeded and
 * the candidate was ADMITTED — contradicting the assertion that it is refused
 * `audit-budget-saturated`. The failure was a BEHAVIOUR failure, never a
 * missing module or a setup error.
 *
 * Feature F3 (WL-0MXMH5WB10025E19) wired a cadence-bounded renewal sweep into
 * `runPaneMaintenance`, so `worker.tick()` renews the live pane's lease before
 * each hourly expiry; the spec is now GREEN and F3 flipped `it.fails` → `it`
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

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  AUDIT_LEASE_PATH,
  AUDIT_LEASE_RENEW_PATH,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
} from './downtime-worker.constants.js';
import {
  createAuditAvailabilityClient,
  type AuditAvailability,
  type AuditAvailabilityFetcher,
  type AuditAvailabilityOutcome,
} from './downtime-worker.audit-availability.js';
import {
  AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS,
  DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
  DEFAULT_AUDIT_LEASE_RENEWAL_BOUND,
  auditLeaseSessionId,
  classifyAuditLeaseRenewFailure,
  createAuditLeaseClient,
  decideAuditLeaseRenewal,
  type AuditLeaseAcquireOutcome,
  type AuditLeaseFetcher,
  type AuditLeaseRenewOutcome,
} from './downtime-worker.audit-lease.js';
import {
  AUDIT_LEASE_LAPSE_OBSERVED_REASON,
  AUDIT_LEASE_LIFECYCLE_REASONS,
  AUDIT_LEASE_RENEW_FAILED_REASON,
  AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
  AUDIT_LEASE_RENEWED_REASON,
  isAuditLeaseLifecycleReason,
  type AuditLeaseLifecycleLogEvent,
} from './downtime-log-budget.js';
import {
  createDowntimeWorker,
  createDowntimePoller,
  dispatchDowntimeWork,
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
  readAuditLocalEvidence,
} from './host-dispatch-budget.admission.js';
import {
  HOST_BUDGET_STALE_WINDOW_MS,
  readBudget,
  reap,
  reduceLedgerCounts,
  release,
  reserve,
  type HostBudgetLivePane,
} from './host-dispatch-budget.js';
import {
  maybeRunAuditLeaseRenewPass,
  resetAuditLeaseRenewEpisodes,
  runAuditLeaseRenewPass,
  type AuditLeaseRenewEpisode,
} from './downtime-worker.audit-lease-renew.js';
import type {
  OrchestratorConfig,
  OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';
import { finishedSessionPaneIds } from './host-dispatch-budget.finished-sessions.js';
import { liveBudgetPaneIdsFromRecords } from './host-dispatch-budget.live-panes.js';
import type { HerdrPaneRecord } from './pane-discovery.js';
import { runReaper, type PaneStatus, type ReaperDeps } from './pane-close-reaper.js';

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

  it(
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

// ── Outcomes owned by the implementation items (F1 AC5) ───────────────
//
// F2 (renewal decision + reason tokens) has LANDED: its contracts are asserted
// below. The remaining F4 skeleton is still SKIPPED with an explicit TODO
// naming the item that implements it; that item removes its `it.skip` and keeps
// the body.

// ── Renewal decision (F2 WL-0MXMH5P790053EKZ) ─────────────────────────
//
// `decideAuditLeaseRenewal` is the PURE policy half of the audit-lease module:
// it takes the clock, the lease numbers and the caller's trusted live-pane
// projection, and answers `renew` / `skip` / `escalate`. No I/O, no throw, and
// no arm that can release a genuinely-held lease.

describe('renewal decision (F2 AC1–AC4)', () => {
  /** The canonical input: a live pane, a fresh 1 h lease, 50 min in. */
  const base = {
    itemId: ITEM_A,
    paneId: PANE_A,
    severity: 'high',
    now: WINDOW_START + 50 * 60_000,
    lastRenewAt: WINDOW_START,
    leaseExpiresAt: WINDOW_START + PROXY_LEASE_TTL_MS,
    renewCount: 0,
    ttlMs: PROXY_LEASE_TTL_MS,
    livePaneIds: new Set([PANE_A]),
  };

  it('renews a live, due audit under the TTL margin (AC1/AC2)', () => {
    const decision = decideAuditLeaseRenewal(base);
    expect(decision).toMatchObject({
      action: 'renew',
      sessionId: auditLeaseSessionId(ITEM_A),
      itemId: ITEM_A,
      paneId: PANE_A,
      severity: 'high',
    });
    // A renewal now buys a fresh TTL; the next sweep is due two thirds in.
    expect(decision).toMatchObject({ nextDueAt: base.now + (2 * PROXY_LEASE_TTL_MS) / 3 });
  });

  it('is due exactly at the last-third margin, and not a millisecond before (AC2)', () => {
    // dueAt = expiresAt - ttl/3 = acquired + 40 min.
    const dueAt = WINDOW_START + 40 * 60_000;
    expect(
      decideAuditLeaseRenewal({ ...base, now: dueAt - 1 }),
    ).toMatchObject({ action: 'skip', reason: 'not-due', nextDueAt: dueAt });
    expect(decideAuditLeaseRenewal({ ...base, now: dueAt })).toMatchObject({
      action: 'renew',
      nextDueAt: dueAt + (2 * PROXY_LEASE_TTL_MS) / 3,
    });
  });

  it('falls back to the 10 min cadence when no expiry is served (AC2)', () => {
    const noExpiry = { ...base, leaseExpiresAt: undefined };
    expect(decideAuditLeaseRenewal({ ...noExpiry, now: WINDOW_START + 9 * 60_000 })).toMatchObject({
      action: 'skip',
      reason: 'not-due',
      nextDueAt: WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
    });
    expect(decideAuditLeaseRenewal({ ...noExpiry, now: WINDOW_START + 10 * 60_000 })).toMatchObject({
      action: 'renew',
      sessionId: auditLeaseSessionId(ITEM_A),
      nextDueAt: WINDOW_START + 20 * 60_000,
    });
  });

  it('floors the caller-supplied interval at 60 s (AC2)', () => {
    const noExpiry = { ...base, leaseExpiresAt: undefined, intervalMs: 1 };
    expect(
      decideAuditLeaseRenewal({ ...noExpiry, now: WINDOW_START + AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS - 1 }),
    ).toMatchObject({ action: 'skip', reason: 'not-due' });
    expect(
      decideAuditLeaseRenewal({ ...noExpiry, now: WINDOW_START + AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS }),
    ).toMatchObject({ action: 'renew' });
  });

  it('renews a served expiry that carries no TTL at the expiry instant (AC2)', () => {
    const noTtl = { ...base, ttlMs: undefined, lastRenewAt: undefined };
    expect(
      decideAuditLeaseRenewal({ ...noTtl, now: WINDOW_START + PROXY_LEASE_TTL_MS - 1 }),
    ).toMatchObject({ action: 'skip', reason: 'not-due' });
    expect(
      decideAuditLeaseRenewal({ ...noTtl, now: WINDOW_START + PROXY_LEASE_TTL_MS }),
    ).toMatchObject({ action: 'renew' });
  });

  it('skips pane-not-live for an empty, absent, non-collection or mismatched projection (AC3)', () => {
    const live: Array<ReadonlySet<string> | readonly string[] | null> = [
      new Set<string>(),
      new Set(['w1:p-other']),
      [],
      null,
      // A projection the caller could not read is indistinguishable from none.
      undefined as unknown as Set<string>,
      'w1:p-audit-a' as unknown as Set<string>,
    ];
    for (const livePaneIds of live) {
      expect(decideAuditLeaseRenewal({ ...base, livePaneIds })).toMatchObject({
        action: 'skip',
        reason: 'pane-not-live',
      });
    }
    // An UNKNOWN pane projection (no pane id at all) also fails closed.
    expect(decideAuditLeaseRenewal({ ...base, paneId: undefined })).toMatchObject({
      action: 'skip',
      reason: 'pane-not-live',
    });
  });

  it('accepts the trusted projection as an array of pane ids (AC3)', () => {
    expect(decideAuditLeaseRenewal({ ...base, livePaneIds: [PANE_A] })).toMatchObject({
      action: 'renew',
    });
  });

  it('skips no-lease when neither an expiry nor a renewal history exists (AC1/AC2)', () => {
    expect(
      decideAuditLeaseRenewal({ ...base, leaseExpiresAt: undefined, lastRenewAt: undefined }),
    ).toMatchObject({ action: 'skip', reason: 'no-lease' });
  });

  it('escalates past the renewal bound and expresses NO release (AC4)', () => {
    const decision = decideAuditLeaseRenewal({ ...base, renewCount: 1_000, renewBound: 100 });
    expect(decision).toMatchObject({
      action: 'escalate',
      reason: 'renewal-bound-exceeded',
      renewCount: 1_000,
      renewBound: 100,
    });
    // The arm carries no session to release and no release action at all: the
    // return type cannot express "drop a genuinely-held lease".
    expect(decision).not.toHaveProperty('sessionId');
    expect(JSON.stringify(decision)).not.toMatch(/release/);
  });

  it('escalates at the default bound when the caller passes none (AC4)', () => {
    expect(
      decideAuditLeaseRenewal({ ...base, renewCount: DEFAULT_AUDIT_LEASE_RENEWAL_BOUND }),
    ).toMatchObject({ action: 'escalate', renewBound: DEFAULT_AUDIT_LEASE_RENEWAL_BOUND });
    // One renewal short of the default bound the live, due audit still renews.
    expect(
      decideAuditLeaseRenewal({ ...base, renewCount: DEFAULT_AUDIT_LEASE_RENEWAL_BOUND - 1 }),
    ).toMatchObject({ action: 'renew' });
  });

  it('never throws on partial input and always answers with one typed arm (AC1)', () => {
    const partials: unknown[] = [
      undefined,
      null,
      {},
      { now: Number.NaN },
      { now: Number.POSITIVE_INFINITY },
      { leaseExpiresAt: Number.NaN, lastRenewAt: Number.NaN, ttlMs: Number.NaN },
      { itemId: '', paneId: '', livePaneIds: null },
      { renewCount: -5, renewBound: 0, intervalMs: -1 },
      { livePaneIds: [PANE_A], now: WINDOW_START },
    ];
    for (const partial of partials) {
      const decision = decideAuditLeaseRenewal(partial as never);
      expect(['renew', 'skip', 'escalate']).toContain(decision.action);
    }
    // A broken clock can never prove a renewal is due: fail closed.
    expect(decideAuditLeaseRenewal({ ...base, now: Number.NaN })).toMatchObject({
      action: 'skip',
      reason: 'not-due',
    });
    // No item id ⇒ no identifiable session ⇒ nothing to renew.
    expect(decideAuditLeaseRenewal({ ...base, itemId: '' })).toMatchObject({
      action: 'skip',
      reason: 'no-lease',
    });
  });
});

describe('classifyAuditLeaseRenewFailure (F2 AC6)', () => {
  it('maps every renew outcome to the decision log failure evidence', () => {
    expect(classifyAuditLeaseRenewFailure({ status: 'unreachable', reason: 'network' })).toBe(
      'unreachable',
    );
    expect(classifyAuditLeaseRenewFailure({ status: 'unreachable', reason: 'timeout' })).toBe(
      'timeout',
    );
    // A non-404 HTTP fault keeps its own status so a 5xx stays distinguishable.
    expect(classifyAuditLeaseRenewFailure({ status: 'unreachable', reason: 'http-500' })).toBe(
      'http-500',
    );
    expect(classifyAuditLeaseRenewFailure({ status: 'not-found', reason: 'http-404' })).toBe(
      'http-404',
    );
    expect(classifyAuditLeaseRenewFailure({ status: 'unparsable', reason: 'bad-body' })).toBe(
      'bad-body',
    );
    // Nothing failed ⇒ no failure evidence.
    expect(
      classifyAuditLeaseRenewFailure({ status: 'ok', lease: { sessionId: 'herdr-audit-WL-X' } }),
    ).toBeUndefined();
    // Unrecognised/partial input still names something (fail closed).
    expect(classifyAuditLeaseRenewFailure(null)).toBe('unreachable');
    expect(classifyAuditLeaseRenewFailure({})).toBe('unreachable');
    expect(classifyAuditLeaseRenewFailure({ status: 'unreachable' })).toBe('unreachable');
  });

  it('classifies the REAL renew outcome produced by the client (AC6)', async () => {
    const notFound = createAuditLeaseClient(
      PROXY_URL,
      vi.fn().mockResolvedValue(jsonResponseFixture({ reason: 'not-found' }, 404)),
    );
    const lost = await notFound.renew(auditLeaseSessionId(ITEM_A));
    expect(lost).toEqual({ status: 'not-found', reason: 'http-404' });
    expect(classifyAuditLeaseRenewFailure(lost)).toBe('http-404');

    const broken = createAuditLeaseClient(
      PROXY_URL,
      vi.fn().mockRejectedValue(new Error('connect ECONNREFUSED')),
    );
    const lostConnection = await broken.renew(auditLeaseSessionId(ITEM_A));
    expect(lostConnection).toEqual({ status: 'unreachable', reason: 'network' });
    expect(classifyAuditLeaseRenewFailure(lostConnection)).toBe('unreachable');
  });
});

describe('audit lease renewal reason tokens (F2 AC5)', () => {
  it('pins the exact token strings and the documented order', () => {
    expect(AUDIT_LEASE_RENEWED_REASON).toBe('audit-lease-renewed');
    expect(AUDIT_LEASE_RENEW_FAILED_REASON).toBe('audit-lease-renew-failed');
    expect(AUDIT_LEASE_RENEWAL_BOUNDED_REASON).toBe('audit-lease-renewal-bounded');
    expect(AUDIT_LEASE_LAPSE_OBSERVED_REASON).toBe('audit-lease-lapse-observed');
    expect(AUDIT_LEASE_LIFECYCLE_REASONS).toEqual([
      'audit-lease-renewed',
      'audit-lease-renew-failed',
      'audit-lease-renewal-bounded',
      'audit-lease-lapse-observed',
    ]);
    // The guard recognises exactly the lease tokens, never a budget token.
    for (const reason of AUDIT_LEASE_LIFECYCLE_REASONS) {
      expect(isAuditLeaseLifecycleReason(reason)).toBe(true);
    }
    expect(isAuditLeaseLifecycleReason('audit-budget-divergence')).toBe(false);
    expect(isAuditLeaseLifecycleReason('audit-budget-saturated')).toBe(false);
    expect(isAuditLeaseLifecycleReason(undefined)).toBe(false);
  });

  it('accepts each token on the decision-log event union', () => {
    const events: AuditLeaseLifecycleLogEvent[] = [
      {
        event: 'renewed',
        reason: AUDIT_LEASE_RENEWED_REASON,
        itemId: ITEM_A,
        paneId: PANE_A,
        severity: 'high',
        nextDueAt: WINDOW_START + 40 * 60_000,
        renewCount: 1,
      },
      {
        event: 'renew-failed',
        reason: AUDIT_LEASE_RENEW_FAILED_REASON,
        itemId: ITEM_A,
        paneId: PANE_A,
        detail: 'timeout',
      },
      {
        event: 'renewal-bounded',
        reason: AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
        itemId: ITEM_A,
        paneId: PANE_A,
        renewCount: 145,
        renewBound: DEFAULT_AUDIT_LEASE_RENEWAL_BOUND,
      },
      {
        event: 'lapse-observed',
        reason: AUDIT_LEASE_LAPSE_OBSERVED_REASON,
        itemId: ITEM_A,
        paneId: PANE_A,
        observedAt: WINDOW_START,
      },
    ];
    expect(events.map((event) => event.reason)).toEqual([
      'audit-lease-renewed',
      'audit-lease-renew-failed',
      'audit-lease-renewal-bounded',
      'audit-lease-lapse-observed',
    ]);
    expect(events.map((event) => event.event)).toEqual([
      'renewed',
      'renew-failed',
      'renewal-bounded',
      'lapse-observed',
    ]);
  });
});

describe('pane-aware live-audit evidence (F4 WL-0MXMH6G3N008JNCU)', () => {
  // The 2026-12-13 report: the divergence log claimed `local {live: 0}` while
  // audit panes were alive for hours. A multi-hour audit's heartbeat is written
  // once at dispatch, so the freshness rule drops it after 2 h — the pane is
  // the only conclusive liveness signal.
  it('counts a multi-hour audit whose pane is live, and drops it once the pane closes (parent AC5)', () => {
    const dir = tempDirs.make('wl-audit-pane-aware-');
    // Seeded five hours before the observation: well past the 2 h stale window.
    seedLiveAuditLedger(dir, WINDOW_START - 5 * 60 * 60 * 1000, 'instance-a');

    // Pane-aware: the live pane is conclusive, so the audit still counts.
    expect(
      readAuditLocalEvidence({ dir, now: WINDOW_START, livePanes: [AUDIT_PANE_A] }),
    ).toMatchObject({ live: 1, maxAudit: 1, source: 'pane-aware' });

    // UNKNOWN pane read (a failed `herdr pane list`) falls back to freshness —
    // the same tri-state contract `readHostBudgetStatus` obeys — and records
    // which rule produced the figure.
    expect(readAuditLocalEvidence({ dir, now: WINDOW_START })).toMatchObject({
      live: 0,
      maxAudit: 1,
      source: 'freshness',
    });

    // Pane closed: the audit is dead, so the figure returns to zero rather than
    // holding the slot for the rest of the staleness window.
    expect(
      readAuditLocalEvidence({ dir, now: WINDOW_START, livePanes: [] }),
    ).toMatchObject({ live: 0, maxAudit: 1, source: 'pane-aware' });
  });
});

// ── The renewal SWEEP (F3 WL-0MXMH5WB10025E19 AC1/AC3–AC6) ─────────────
//
// The regression spec above proves the wiring end to end (a worker tick renews
// a live pane's lease through the pane-maintenance cadence). The specs below
// pin the sweep's own contract: what it does per ledger entry, what it records
// when the proxy refuses, and what it must NEVER do (release, close a pane,
// change a dispatch outcome). The pass is driven directly with an injected
// ledger dir, pane projection, episode map and evidence sink, so each AC is
// observable without a worker tick.

const RENEW_ITEM = 'WL-AUDIT-RENEW';
const RENEW_ITEM_B = 'WL-AUDIT-RENEW-B';
const RENEW_ITEM_C = 'WL-AUDIT-RENEW-C';
const RENEW_PANE = 'w1:p-renew';

/** A recording lease client: every verb is captured, renew/acquire succeed. */
interface LeaseStub {
  client: NonNullable<DowntimeWorkerDeps['auditLeaseClient']>;
  renews: string[];
  acquires: string[];
  releases: string[];
}

function makeLeaseStub(
  handlers: {
    renew?: (sessionId: string) => AuditLeaseRenewOutcome;
    acquire?: (sessionId: string) => AuditLeaseAcquireOutcome;
  } = {},
): LeaseStub {
  const renews: string[] = [];
  const acquires: string[] = [];
  const releases: string[] = [];
  return {
    renews,
    acquires,
    releases,
    client: {
      acquire: async (sessionId: string) => {
        acquires.push(sessionId);
        return handlers.acquire?.(sessionId) ?? { status: 'ok' as const, lease: { sessionId } };
      },
      renew: async (sessionId: string) => {
        renews.push(sessionId);
        return handlers.renew?.(sessionId) ?? { status: 'ok' as const, lease: { sessionId } };
      },
      release: async (sessionId: string) => {
        releases.push(sessionId);
        return { status: 'ok' as const };
      },
    },
  };
}

/** Seed one live AUDIT ledger entry (heartbeat at `at`). */
function seedAuditEntry(
  dir: string,
  itemId: string,
  at: number,
  paneId = RENEW_PANE,
): void {
  const seeded = reserve(
    { kind: 'audit', itemId, instanceId: 'instance-renew', root: PROJECT_A, paneId },
    { dir, now: at, env: {} },
  );
  if (!seeded.ok) throw new Error(`audit ledger seed failed: ${seeded.reason}`);
}

/** Run one pass and collect its lifecycle evidence. */
async function runRenewPass(
  stub: LeaseStub,
  input: {
    now: number;
    dir: string;
    livePaneIds?: readonly string[];
    episodes?: Map<string, AuditLeaseRenewEpisode>;
    renewBound?: number;
  },
): Promise<{
  result: Awaited<ReturnType<typeof runAuditLeaseRenewPass>>;
  events: AuditLeaseLifecycleLogEvent[];
}> {
  const events: AuditLeaseLifecycleLogEvent[] = [];
  const result = await runAuditLeaseRenewPass(
    { auditLeaseClient: stub.client },
    {
      now: input.now,
      dir: input.dir,
      livePaneIds: new Set(input.livePaneIds ?? [RENEW_PANE]),
      ...(input.episodes !== undefined ? { episodes: input.episodes } : {}),
      emit: (event) => events.push(event),
      ...(input.renewBound !== undefined ? { renewBound: input.renewBound } : {}),
    },
  );
  return { result, events };
}

describe('renewal sweep (F3 AC1/AC3–AC6)', () => {
  let dir: string;

  beforeEach(() => {
    dir = tempDirs.make('wl-audit-lease-renew-');
  });

  // The default episode map (the two-argument call) is exercised by the AC6
  // spec; every other spec injects its own map for isolation.
  afterEach(() => {
    resetAuditLeaseRenewEpisodes();
  });

  it('renews only once due, logs audit-lease-renewed and keeps the ledger entry fresh past the 2 h stale window (AC1/AC4)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    const stub = makeLeaseStub();
    const episodes = new Map<string, AuditLeaseRenewEpisode>();

    // Nine minutes in: nothing is due yet, so nothing is renewed.
    const early = await runRenewPass(stub, {
      now: WINDOW_START + 9 * 60_000,
      dir,
      episodes,
    });
    expect(early.result).toMatchObject({ examined: 1, renewed: 0, skipped: 1 });
    expect(stub.renews).toEqual([]);
    expect(early.events).toEqual([]);

    // Ten minutes in: the entry (heartbeated at the dispatch) is due.
    const renewedAt = WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;
    const due = await runRenewPass(stub, { now: renewedAt, dir, episodes });
    expect(due.result).toMatchObject({ examined: 1, renewed: 1, skipped: 0 });
    expect(stub.renews).toEqual([auditLeaseSessionId(RENEW_ITEM)]);
    // One `audit-lease-renewed` entry per successful renewal, carrying the
    // next-due instant and the episode renewal count (AC4).
    expect(due.events).toEqual([
      {
        event: 'renewed',
        reason: AUDIT_LEASE_RENEWED_REASON,
        itemId: RENEW_ITEM,
        paneId: RENEW_PANE,
        nextDueAt: renewedAt + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
        renewCount: 1,
      },
    ]);
    // Never a release: renewal is the only verb the sweep issues (AC3/AC6).
    expect(stub.releases).toEqual([]);

    // Two hours and a minute after the window opened: the heartbeat refresh
    // keeps the entry inside the 2 h stale window…
    const afterWindow = WINDOW_START + HOST_BUDGET_STALE_WINDOW_MS + 60_000;
    const read = readBudget({ dir, now: afterWindow });
    expect(read.ok).toBe(true);
    if (!read.ok) return;
    const renewedEntry = read.ledger.entries.find((entry) => entry.itemId === RENEW_ITEM);
    expect(renewedEntry).toBeDefined();
    if (renewedEntry === undefined) return;
    expect(renewedEntry.heartbeatAt).toBe(new Date(renewedAt).toISOString());

    // …which is what makes a live multi-hour audit still COUNT: the audit
    // freshness rule requires a fresh heartbeat even when its pane is live, so
    // the same entry with its ORIGINAL heartbeat would drop out of the local
    // evidence (and be reaped). This is the AC4 counterfactual.
    const livePaneIds = new Set([RENEW_PANE]);
    expect(reduceLedgerCounts([renewedEntry], livePaneIds, afterWindow).counts.audit).toBe(1);
    const unrefreshed = { ...renewedEntry, heartbeatAt: new Date(WINDOW_START).toISOString() };
    expect(reduceLedgerCounts([unrefreshed], livePaneIds, afterWindow).counts.audit).toBe(0);

    // The 2 h stale reap therefore cannot drop the renewed entry.
    const swept = reap(undefined, { dir, now: afterWindow });
    expect(swept).toMatchObject({ ok: true, reaped: 0 });
    const afterReap = readBudget({ dir, now: afterWindow });
    expect(afterReap.ok && afterReap.ledger.entries.map((entry) => entry.itemId)).toEqual([
      RENEW_ITEM,
    ]);
  });

  it('records every failed renew as audit-lease-renew-failed evidence and leaves the audits running (AC3)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    seedAuditEntry(dir, RENEW_ITEM_B, WINDOW_START);
    seedAuditEntry(dir, RENEW_ITEM_C, WINDOW_START);
    const arms: Record<string, AuditLeaseRenewOutcome> = {
      [auditLeaseSessionId(RENEW_ITEM)]: { status: 'unreachable', reason: 'timeout' },
      [auditLeaseSessionId(RENEW_ITEM_B)]: { status: 'unreachable', reason: 'network' },
      [auditLeaseSessionId(RENEW_ITEM_C)]: { status: 'unreachable', reason: 'http-500' },
    };
    const stub = makeLeaseStub({ renew: (sessionId) => arms[sessionId]! });

    const { result, events } = await runRenewPass(stub, {
      now: WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
      dir,
      episodes: new Map(),
    });

    expect(result).toMatchObject({ examined: 3, renewed: 0, failed: 3, lapsed: 0 });
    // The failure arm rides along as `detail`, never collapsed into a release.
    expect(events).toEqual([
      { event: 'renew-failed', reason: AUDIT_LEASE_RENEW_FAILED_REASON, itemId: RENEW_ITEM, paneId: RENEW_PANE, detail: 'timeout' },
      { event: 'renew-failed', reason: AUDIT_LEASE_RENEW_FAILED_REASON, itemId: RENEW_ITEM_B, paneId: RENEW_PANE, detail: 'unreachable' },
      { event: 'renew-failed', reason: AUDIT_LEASE_RENEW_FAILED_REASON, itemId: RENEW_ITEM_C, paneId: RENEW_PANE, detail: 'http-500' },
    ]);
    // No release, no pane action, no re-acquisition: the audits keep running.
    expect(stub.releases).toEqual([]);
    expect(stub.acquires).toEqual([]);
    const read = readBudget({ dir });
    expect(read.ok && read.ledger.entries.filter((entry) => entry.kind === 'audit')).toHaveLength(3);
  });

  it('observes a 404 as a lapse and re-acquires on the next pass instead of assuming the lease is held (AC3)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    let firstRenew = true;
    const stub = makeLeaseStub({
      renew: (sessionId) => {
        if (firstRenew) {
          firstRenew = false;
          return { status: 'not-found', reason: 'http-404' };
        }
        return { status: 'ok', lease: { sessionId } };
      },
    });
    const episodes = new Map<string, AuditLeaseRenewEpisode>();
    const t1 = WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;

    const lapsed = await runRenewPass(stub, { now: t1, dir, episodes });
    expect(lapsed.result).toMatchObject({ failed: 1, lapsed: 1, renewed: 0 });
    // The lapse is explainable from the decision log alone (parent AC6).
    expect(lapsed.events).toEqual([
      { event: 'renew-failed', reason: AUDIT_LEASE_RENEW_FAILED_REASON, itemId: RENEW_ITEM, paneId: RENEW_PANE, detail: 'http-404' },
      { event: 'lapse-observed', reason: AUDIT_LEASE_LAPSE_OBSERVED_REASON, itemId: RENEW_ITEM, paneId: RENEW_PANE, observedAt: t1 },
    ]);
    expect(stub.releases).toEqual([]); // a lapse is evidence, never a release
    expect(episodes.get(RENEW_ITEM)?.leaseLost).toBe(true);

    // The next pass re-acquires the item-derived session.
    const t2 = t1 + 60_000;
    const recovered = await runRenewPass(stub, { now: t2, dir, episodes });
    expect(stub.acquires).toEqual([auditLeaseSessionId(RENEW_ITEM)]);
    expect(recovered.result).toMatchObject({ reacquired: 1, failed: 0 });
    expect(recovered.events.map((event) => event.reason)).toEqual([AUDIT_LEASE_RENEWED_REASON]);
    expect(episodes.get(RENEW_ITEM)?.leaseLost).toBe(false);

    // …and resumes the ordinary cadence: due one interval after the recovery.
    const resumed = await runRenewPass(stub, {
      now: t2 + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
      dir,
      episodes,
    });
    expect(resumed.result).toMatchObject({ renewed: 1, reacquired: 0 });
    expect(stub.acquires).toHaveLength(1);
    expect(stub.renews).toHaveLength(2);
  });

  it('keeps a lost lease lost when re-acquisition is refused, retrying on a later pass (AC3)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    const stub = makeLeaseStub({
      renew: () => ({ status: 'not-found', reason: 'http-404' }),
      acquire: () => ({
        status: 'saturated',
        reason: 'audit-budget-saturated',
        retryAfterS: 30,
      }),
    });
    const episodes = new Map<string, AuditLeaseRenewEpisode>();
    const t1 = WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;

    await runRenewPass(stub, { now: t1, dir, episodes });
    const refused = await runRenewPass(stub, { now: t1 + 60_000, dir, episodes });
    expect(refused.result).toMatchObject({ reacquired: 0, failed: 1 });
    expect(episodes.get(RENEW_ITEM)?.leaseLost).toBe(true);
    // The audit keeps running: no release, no pane action, the entry survives.
    expect(stub.releases).toEqual([]);
    const read = readBudget({ dir });
    expect(read.ok && read.ledger.entries).toHaveLength(1);

    // One bounded attempt per pass — a later pass retries, never a loop.
    await runRenewPass(stub, { now: t1 + 2 * 60_000, dir, episodes });
    expect(stub.acquires).toHaveLength(2);
  });

  it('escalates once per episode past the renewal bound and keeps renewing (AC5)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    const stub = makeLeaseStub();
    const episodes = new Map<string, AuditLeaseRenewEpisode>();
    const interval = DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;

    // 0 renewals < bound 1 ⇒ renew #1.
    const first = await runRenewPass(stub, { now: WINDOW_START + interval, dir, episodes, renewBound: 1 });
    expect(first.result).toMatchObject({ renewed: 1, bounded: 0 });

    // 1 renewal >= bound ⇒ bounded evidence ONCE, and the lease is STILL renewed.
    const second = await runRenewPass(stub, { now: WINDOW_START + 2 * interval, dir, episodes, renewBound: 1 });
    expect(second.result).toMatchObject({ renewed: 1, bounded: 1 });
    expect(second.events).toEqual([
      {
        event: 'renewal-bounded',
        reason: AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
        itemId: RENEW_ITEM,
        paneId: RENEW_PANE,
        renewCount: 1,
        renewBound: 1,
      },
      {
        event: 'renewed',
        reason: AUDIT_LEASE_RENEWED_REASON,
        itemId: RENEW_ITEM,
        paneId: RENEW_PANE,
        nextDueAt: WINDOW_START + 3 * interval,
        renewCount: 2,
      },
    ]);

    // Still past the bound ⇒ no second bounded evidence, still renewing.
    const third = await runRenewPass(stub, { now: WINDOW_START + 3 * interval, dir, episodes, renewBound: 1 });
    expect(third.result).toMatchObject({ renewed: 1, bounded: 0 });
    expect(third.events.map((event) => event.event)).toEqual(['renewed']);
    // A wedged-but-alive pane is never punished with a release.
    expect(stub.releases).toEqual([]);
    expect(stub.renews).toHaveLength(3);
  });

  it('stops renewing once the pane closes, without touching the lease itself (AC6)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    const stub = makeLeaseStub();
    const interval = DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;

    // No injected episode map here: the pass's own default state is used, so
    // the two-argument call is covered too.
    await runRenewPass(stub, { now: WINDOW_START + interval, dir });
    expect(stub.renews).toHaveLength(1);

    // The pane is closed: two further passes issue no renewal for that item.
    const closed = await runRenewPass(stub, {
      now: WINDOW_START + 2 * interval,
      dir,
      livePaneIds: [],
    });
    const stillClosed = await runRenewPass(stub, {
      now: WINDOW_START + 3 * interval,
      dir,
      livePaneIds: [],
    });
    expect(closed.result).toMatchObject({ renewed: 0, skipped: 1 });
    expect(stillClosed.result).toMatchObject({ renewed: 0, skipped: 1 });
    expect(stub.renews).toHaveLength(1);
    // The release path is the only caller that ends a lease; the sweep never
    // releases and never re-acquires behind it.
    expect(stub.releases).toEqual([]);
    expect(stub.acquires).toEqual([]);
  });

  it('stops renewing an audit whose release path already removed its ledger entry (AC6)', async () => {
    seedAuditEntry(dir, RENEW_ITEM, WINDOW_START);
    const stub = makeLeaseStub();
    const episodes = new Map<string, AuditLeaseRenewEpisode>();
    await runRenewPass(stub, {
      now: WINDOW_START + DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
      dir,
      episodes,
    });
    expect(stub.renews).toHaveLength(1);
    expect(episodes.size).toBe(1);

    // The claim-pipeline/pane-close release removes the entry.
    expect(
      release({ itemId: RENEW_ITEM, kind: 'audit', paneId: RENEW_PANE }, { dir }).ok,
    ).toBe(true);
    const after = await runRenewPass(stub, {
      now: WINDOW_START + 2 * DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
      dir,
      episodes,
    });
    expect(after.result).toMatchObject({ examined: 0, renewed: 0 });
    expect(stub.renews).toHaveLength(1);
    // The episode state is pruned with its entry (no leak, no stale renewal).
    expect(episodes.size).toBe(0);
  });
});

// ── TERMINAL PATHS (F5 WL-0MXMH6LZG0060SFY) ───────────────────────────
//
// Parent AC3: every way an audit ENDS must give the budget back promptly, and
// the renewal sweep must stop BEFORE the release so a later pass cannot
// resurrect a lease for an audit nobody is running.
//
// Each row below re-creates the same world — a lease the proxy granted at
// admission, a live audit pane, one renewal — then performs ONE terminal event
// through its REAL production seam and asserts:
//
//   - no further renew is issued for that session (the sweep re-reads the
//     trusted live-pane projection every pass, so nothing survives the pane);
//   - the lease is released immediately, or expires within one TTL when the
//     ending path cannot release (a crashed process has no code to run);
//   - the proxy reports the budget AVAILABLE again afterwards.
//
// The rows drive `dispatchDowntimeWork` (claim-pipeline rollback), `runReaper`
// (the only active pane-close path) and the lease client against the
// shipped-contract proxy stub. Only the "process is gone" row skips a release,
// because a crash by definition runs no code — that is exactly what it pins.

const TERMINAL_ITEM = 'WL-TERMINAL';
const TERMINAL_PANE = 'w1:p-terminal';
const TERMINAL_LABEL = `Downtime triggered audit Terminal - ${TERMINAL_ITEM}`;

interface TerminalHarness {
  dir: string;
  clock: FakeClock;
  stub: ProxyStub;
  leaseClient: ReturnType<typeof createAuditLeaseClient>;
  /** The proxy's OWN availability verdict at the clock's instant. */
  availability(): Promise<AuditAvailabilityOutcome>;
  /** Renew exchanges the proxy stub has answered so far. */
  renewCount(): number;
  /** One renewal sweep pass against a trusted projection. */
  pass(
    now: number,
    livePaneIds: readonly string[],
    episodes?: Map<string, AuditLeaseRenewEpisode>,
  ): ReturnType<typeof runAuditLeaseRenewPass>;
}

describe('terminal paths stop renewal then release the lease (F5 WL-0MXMH6LZG0060SFY)', () => {
  const interval = DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    resetAuditLeaseRenewEpisodes();
    tempDirs.cleanup();
  });

  function createTerminalHarness(): TerminalHarness {
    const dir = tempDirs.make('wl-audit-terminal-');
    const clock = createClock(WINDOW_START);
    const stub = createProxyStub(clock);
    const leaseClient = createAuditLeaseClient(PROXY_URL, stub.fetcher);
    const availabilityClient = createAuditAvailabilityClient(
      PROXY_URL,
      stub.fetcher as unknown as AuditAvailabilityFetcher,
    );
    return {
      dir,
      clock,
      stub,
      leaseClient,
      availability: () => availabilityClient(),
      renewCount: () => stub.requests.filter((request) => request.verb === 'renew').length,
      // A FRESH episode map per call: liveness is re-derived from the pane
      // projection every pass, so nothing here depends on remembered state.
      pass: (now, livePaneIds, episodes = new Map()) =>
        runAuditLeaseRenewPass(
          { auditLeaseClient: leaseClient },
          { now, dir, livePaneIds: new Set(livePaneIds), episodes },
        ),
    };
  }

  /** The proxy's availability figure, asserting the read itself succeeded. */
  async function availabilityOf(h: TerminalHarness): Promise<AuditAvailability> {
    const read = await h.availability();
    if (read.status !== 'ok') throw new Error(`availability read failed: ${read.status}`);
    return read.availability;
  }

  /** The world every row starts from: a held lease, a live pane, one renewal. */
  async function arrange(h: TerminalHarness): Promise<{ renewedAt: number }> {
    expect((await h.leaseClient.acquire(auditLeaseSessionId(TERMINAL_ITEM))).status).toBe('ok');
    seedAuditEntry(h.dir, TERMINAL_ITEM, WINDOW_START, TERMINAL_PANE);
    const renewedAt = WINDOW_START + interval;
    h.clock.set(renewedAt);
    // The pane is live and the lease is due, so the sweep renews it: this is
    // the pre-terminal state the bug's five-audit symptom produced.
    expect(await h.pass(renewedAt, [TERMINAL_PANE])).toMatchObject({ examined: 1, renewed: 1 });
    expect(h.renewCount()).toBe(1);
    expect(await availabilityOf(h)).toMatchObject({ live: 1, available: false });
    return { renewedAt };
  }

  /** The active pane-close path: `runReaper` with its own release seam. */
  async function closePaneWithReaper(h: TerminalHarness): Promise<ReaperDeps> {
    const pane: PaneStatus = {
      id: TERMINAL_PANE,
      kind: 'audit',
      itemId: TERMINAL_ITEM,
      title: TERMINAL_LABEL,
      lastAssistantText: 'Audit complete.\n\n</end_session>',
      agentProcessAlive: false,
      idleMs: 120_000,
      needsProducerReview: false,
      isInvokingPane: false,
      childProcessCount: 0,
    };
    const deps: ReaperDeps = {
      listPanes: vi.fn().mockResolvedValue([pane]),
      closePane: vi.fn().mockResolvedValue({ success: true }),
      terminateProcessGroup: vi.fn().mockResolvedValue({ terminated: true }),
      // Wired exactly as `index.ts` wires it: the pane-close release is the
      // session-id-derived DELETE, so no state is threaded.
      releaseAuditLease: vi.fn(async () => {
        await h.leaseClient.release(auditLeaseSessionId(TERMINAL_ITEM));
      }),
    };
    const results = await runReaper(deps, { idleThresholdMs: 30 * 60 * 1000 });
    expect(results).toHaveLength(1);
    expect(results[0]).toMatchObject({ success: true });
    expect(results[0].decision.close).toBe(true);
    expect(deps.releaseAuditLease).toHaveBeenCalledTimes(1);
    return deps;
  }

  /** The claim pipeline's abort path: `dispatchDowntimeWork` + a failed spawn. */
  async function abortDispatchWithClaimRollback(h: TerminalHarness): Promise<DowntimeWorkerDeps> {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: TERMINAL_ITEM, title: 'Audit terminal', stage: 'audit' },
      }),
      // The REAL admission mapping, wired as `index.ts` wires it: the
      // availability read is the pre-check and the acquire is the decision.
      admitHostDispatch: vi.fn(
        async (input: { itemId: string; kind: string; cwd: string }) =>
          admitHostDispatch(
            {
              kind: input.kind === 'audit' ? 'audit' : 'implement',
              itemId: input.itemId,
              instanceId: 'instance-terminal',
              root: input.cwd,
            },
            {
              dir: h.dir,
              livePanes: [{ paneId: TERMINAL_PANE, title: TERMINAL_LABEL }],
              env: {},
              auditAvailability: { status: 'ok', availability: { cap: 1, live: 0, available: true } },
              // The same item-derived session the arrange step holds: an
              // idempotent re-acquire, exactly like a real dispatch.
              auditLease: await h.leaseClient.acquire(auditLeaseSessionId(input.itemId)),
            },
          ),
      ),
      // The abort path's release seam (index.ts shape).
      releaseAuditLease: vi.fn(async (itemId: string) => {
        await h.leaseClient.release(auditLeaseSessionId(itemId));
      }),
      // The spawn fails, so the dispatch aborts AFTER the lease was held.
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'boom', exitCode: 1 } as never),
    });
    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: h.dir });
    expect(outcome).toMatchObject({ dispatched: false, reason: 'spawn-failed' });
    expect(deps.releaseAuditLease).toHaveBeenCalledTimes(1);
    return deps;
  }

  const rows: ReadonlyArray<{
    name: string;
    /** How the lease ends: released by the path, or spent within one TTL. */
    leaseEnds: 'released' | 'expires';
    /** The trusted live-pane projection the NEXT pass observes. */
    liveAfter: readonly string[];
    /** Acquire exchanges expected: the arrange hold, plus the row's own. */
    acquires: number;
    /** Perform the terminal event through its real production seam. */
    terminal: (h: TerminalHarness, renewedAt: number) => Promise<void>;
  }> = [
    {
      name: 'audit completes: the pane exits, so the sweep stops renewing and the lease expires within one TTL',
      leaseEnds: 'expires',
      liveAfter: [],
      acquires: 1,
      // Nothing to run: a completed pane simply leaves the trusted projection
      // the reaper's own pane read feeds (`sweepClosedPanes` closes it).
      terminal: async () => undefined,
    },
    {
      name: 'claim-pipeline abort: the rollback releases the lease before the next pass',
      leaseEnds: 'released',
      liveAfter: [],
      // The pipeline's admission re-acquires the item's own session.
      acquires: 2,
      terminal: async (h) => {
        await abortDispatchWithClaimRollback(h);
      },
    },
    {
      name: 'pane close: the reaper releases the lease in the same tick',
      leaseEnds: 'released',
      liveAfter: [],
      acquires: 1,
      terminal: async (h) => {
        await closePaneWithReaper(h);
      },
    },
    {
      name: 'process crash: the restarted pass issues no renewal at all',
      leaseEnds: 'expires',
      liveAfter: [],
      acquires: 1,
      terminal: async (h, renewedAt) => {
        // The crash ran no code: the ledger entry and the proxy lease survive,
        // and NOTHING persisted a timer/daemon (the pass is a stateless
        // sweep). A restarted process re-reads the stale entry with a FRESH
        // episode map and an empty projection — and renews nothing (AC4).
        const restarted = await h.pass(renewedAt + 60_000, [], new Map());
        expect(restarted).toMatchObject({ examined: 1, renewed: 0, skipped: 1 });
        expect(h.renewCount()).toBe(1);
        const read = readBudget({ dir: h.dir, now: renewedAt + 60_000 });
        expect(read.ok && read.ledger.entries.map((entry) => entry.itemId)).toEqual([
          TERMINAL_ITEM,
        ]);
      },
    },
  ];

  for (const row of rows) {
    it(row.name, async () => {
      const h = createTerminalHarness();
      const { renewedAt } = await arrange(h);

      await row.terminal(h, renewedAt);

      // AC2 ordering: the renewal pass issued in the SAME tick (unchanged
      // clock) cannot re-renew the ended session, and neither can the next.
      const sameTick = await h.pass(renewedAt, row.liveAfter);
      expect(sameTick).toMatchObject({ renewed: 0 });
      const nextTick = await h.pass(renewedAt + interval, row.liveAfter);
      expect(nextTick).toMatchObject({ renewed: 0 });
      expect(h.renewCount()).toBe(1);

      const releases = h.stub.requests.filter((request) => request.verb === 'release');
      if (row.leaseEnds === 'released') {
        // Released: the budget is free at once — never held for the TTL.
        expect(releases.map((request) => request.sessionId)).toEqual([
          auditLeaseSessionId(TERMINAL_ITEM),
        ]);
        expect(await availabilityOf(h)).toMatchObject({ live: 0, available: true });
      } else {
        // No release path ran: the proxy reclaims the session one TTL after
        // its LAST renewal — the outer bound the renewal sweep tightened.
        expect(releases).toEqual([]);
        h.clock.set(renewedAt + PROXY_LEASE_TTL_MS + 1);
        expect(await availabilityOf(h)).toMatchObject({ live: 0, available: true });
      }
      // Either way the lease is gone and the sweep never released or
      // re-acquired behind the terminal path.
      expect(h.stub.liveSessionIds()).toEqual([]);
      // The sweep never invents a session: only the arrange hold (plus, for
      // the claim-abort row, the pipeline's own admission) ever acquired.
      expect(h.stub.requests.filter((request) => request.verb === 'acquire')).toHaveLength(
        row.acquires,
      );
    });
  }

  it('AC2: a pane close in the same tick stops renewal before the release, with the ledger entry still present', async () => {
    const h = createTerminalHarness();
    expect((await h.leaseClient.acquire(auditLeaseSessionId(TERMINAL_ITEM))).status).toBe('ok');
    seedAuditEntry(h.dir, TERMINAL_ITEM, WINDOW_START, TERMINAL_PANE);
    const dueAt = WINDOW_START + interval;
    h.clock.set(dueAt);

    // The counterfactual that makes the assertions below non-vacuous: with the
    // pane LIVE at this exact clock instant, the pass renews.
    expect(await h.pass(dueAt, [TERMINAL_PANE])).toMatchObject({ renewed: 1 });
    expect(h.renewCount()).toBe(1);

    // The reaper closes the pane (releasing the proxy lease). The host-budget
    // release is deliberately NOT wired: the ledger entry survives, so the only
    // thing that can stop the renewal is the trusted pane projection — which
    // is the ordering this AC pins.
    await closePaneWithReaper(h);
    const read = readBudget({ dir: h.dir, now: dueAt });
    expect(read.ok && read.ledger.entries.map((entry) => entry.itemId)).toEqual([TERMINAL_ITEM]);

    // Two further passes at the UNCHANGED clock issue no renew call at all.
    const first = await h.pass(dueAt, []);
    const second = await h.pass(dueAt, []);
    expect(first).toMatchObject({ examined: 1, renewed: 0, skipped: 1 });
    expect(second).toMatchObject({ examined: 1, renewed: 0, skipped: 1 });
    expect(h.renewCount()).toBe(1);
    // The sweep's only verb is renew: the release stayed where it is (the
    // reaper's seam), never reordered into or duplicated by the renewal pass.
    expect(h.stub.requests.filter((request) => request.verb === 'release')).toHaveLength(1);
  });

  it('AC5: an abandoned claim is not renewed indefinitely — the trusted live-pane projection wins over the ledger', async () => {
    const h = createTerminalHarness();
    expect((await h.leaseClient.acquire(auditLeaseSessionId(TERMINAL_ITEM))).status).toBe('ok');

    // The ledger entry looks perfectly healthy: its heartbeat was refreshed a
    // minute ago (an abandoned dispatch left it behind) and the pane is live.
    seedAuditEntry(h.dir, TERMINAL_ITEM, WINDOW_START + interval, TERMINAL_PANE);
    const liveRecord = {
      paneId: TERMINAL_PANE,
      label: TERMINAL_LABEL,
      agent: 'pi',
      agentStatus: 'working',
    };
    // The SAME projection rule the sweep applies — and the one
    // `sweepClosedPanes` reads: non-terminal status, marker-finished excluded.
    const projectionOf = (record: typeof liveRecord): ReadonlySet<string> =>
      liveBudgetPaneIdsFromRecords([record], finishedSessionPaneIds([record], () => ''));
    expect([...projectionOf(liveRecord)]).toEqual([TERMINAL_PANE]);

    const t1 = WINDOW_START + 2 * interval;
    h.clock.set(t1);
    expect(await h.pass(t1, [...projectionOf(liveRecord)])).toMatchObject({ renewed: 1 });
    expect(h.renewCount()).toBe(1);

    // The reaper closes the pane: the SAME pane read now reports it exited, so
    // the projection — not the ledger — stops the renewal on the next pass.
    const closedRecord = { ...liveRecord, agentStatus: 'exited' };
    expect([...projectionOf(closedRecord)]).toEqual([]);
    const read = readBudget({ dir: h.dir, now: t1 + interval });
    expect(read.ok && read.ledger.entries.map((entry) => entry.itemId)).toEqual([TERMINAL_ITEM]);
    expect(await h.pass(t1 + interval, [...projectionOf(closedRecord)])).toMatchObject({
      examined: 1,
      renewed: 0,
      skipped: 1,
    });
    expect(h.renewCount()).toBe(1);
  });
});

// ── maybeRunAuditLeaseRenewPass: finished panes stop renewal ───────────
// (WL-0MXP8W0Q5004MTSW / parent AC3). The tick pass re-reads the trusted pane
// projection: a marker-finished pane must leave it so the sweep stops renewing
// its lease, while a genuinely live pane keeps its renewal. The tolerant marker
// placement expectation is committed RED as `it.fails(...)` (repo TDD pattern
// used by WL-0MXP8VWB1004QOFR); implementation child WL-0MXP8W67C002WS2P flips
// it to plain `it(...)`.

describe('maybeRunAuditLeaseRenewPass — finished panes stop renewal (parent AC3)', () => {
  const interval = DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;
  // A work-item-ID-shaped id (`paneItemIdFromLabel` accepts `<PREFIX>-<TOKEN>`),
  // so the pane label decodes for finished-session detection.
  const ITEM = 'WL-RENEW';
  const tolerantFinishedText = `Audit complete.\n\n</end_session>\n\n${ITEM}: audit finished`;

  function writeSessionLog(dir: string, name: string, finalText: string): string {
    const path = join(dir, name);
    writeFileSync(
      path,
      JSON.stringify({
        type: 'message',
        message: { role: 'assistant', content: [{ type: 'text', text: finalText }] },
      }) + '\n',
      'utf-8',
    );
    return path;
  }

  function auditPaneRecord(
    paneId: string,
    itemId: string,
    agentStatus: string,
    sessionPath: string,
  ): HerdrPaneRecord {
    return {
      paneId,
      label: `Downtime triggered audit Audit it - ${itemId}`,
      agent: 'pi',
      agentStatus,
      agentSession: { agent: 'pi', kind: 'path', value: sessionPath },
    };
  }

  /** Minimal orchestrator context for the cadence-gated renewal pass. */
  function makeRefreshContext(
    records: readonly HerdrPaneRecord[],
    auditLeaseClient: LeaseStub['client'],
  ): OrchestratorContext {
    return {
      opts: {
        deps: makeDeps({
          auditLeaseClient,
          getRunningDowntimePanes: vi.fn().mockResolvedValue({
            ok: true,
            count: records.length,
            records,
          }),
        }),
      },
      auditLeaseRenewal: { lastPassAt: 0, episodes: new Map() },
    } as unknown as OrchestratorContext;
  }

  it('keeps renewing a genuinely live audit pane whose text has no marker', async () => {
    const dir = tempDirs.make('wl-audit-renew-live-');
    seedAuditEntry(dir, ITEM, WINDOW_START);
    const session = writeSessionLog(dir, 'live.jsonl', 'Audit still running…');
    const stub = makeLeaseStub();
    const ctx = makeRefreshContext(
      [auditPaneRecord(RENEW_PANE, ITEM, 'working', session)],
      stub.client,
    );

    maybeRunAuditLeaseRenewPass(
      ctx,
      { cwd: dir } as unknown as OrchestratorConfig,
      WINDOW_START + interval,
      () => {},
    );

    await vi.waitFor(() =>
      expect(stub.renews).toEqual([auditLeaseSessionId(ITEM)]),
    );
  });

  it('stops renewing a marker-finished audit pane when the marker is the last line', async () => {
    const dir = tempDirs.make('wl-audit-renew-marker-');
    seedAuditEntry(dir, ITEM, WINDOW_START);
    const session = writeSessionLog(dir, 'finished.jsonl', 'Audit complete.\n\n</end_session>');
    const stub = makeLeaseStub();
    const ctx = makeRefreshContext(
      [auditPaneRecord(RENEW_PANE, ITEM, 'idle', session)],
      stub.client,
    );

    maybeRunAuditLeaseRenewPass(
      ctx,
      { cwd: dir } as unknown as OrchestratorConfig,
      WINDOW_START + interval,
      () => {},
    );
    // Flush the fire-and-forget pass (it reads the pane list, then settles).
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(stub.renews).toEqual([]);
  });

  it.fails(
    'stops renewing an audit pane finished by the marker plus a trailing closing summary',
    async () => {
      const dir = tempDirs.make('wl-audit-renew-tolerant-');
      seedAuditEntry(dir, ITEM, WINDOW_START);
      const session = writeSessionLog(dir, 'finished.jsonl', tolerantFinishedText);
      const stub = makeLeaseStub();
      const ctx = makeRefreshContext(
        [auditPaneRecord(RENEW_PANE, ITEM, 'idle', session)],
        stub.client,
      );

      maybeRunAuditLeaseRenewPass(
        ctx,
        { cwd: dir } as unknown as OrchestratorConfig,
        WINDOW_START + interval,
        () => {},
      );
      // Flush the fire-and-forget pass (it reads the pane list, then settles).
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(stub.renews).toEqual([]);
    },
  );
});

// Every temp dir in this file is owned by the module-level tracker; sweep any
// residue after the final spec (the per-describe cleanup above is the norm).
afterEach(() => {
  tempDirs.cleanup();
});
