/**
 * packages/herdr/src/downtime-worker.orchestrator.test.ts — worker
 * orchestration, cooldowns, per-slot routing, rotation and probe-jitter
 * tests
 *
 * Split out of the monolithic `downtime-worker.test.ts`
 * (WL-0MV28X3SL005R5KX / WL-0MV4VJE8V00478ZF) to keep each test file focused
 * on one concern. Covers:
 *   - the `createDowntimeWorker` orchestrator and its dispatch loop,
 *   - the no-candidate cooldown,
 *   - the three-strike rule on CLI errors,
 *   - `parseLlamaStatus` optional per-slot `slots` parsing,
 *   - the per-slot idle-tracking / routing modes,
 *   - `selectWithRotation` round-robin tie-break and its tier wiring,
 *   - the worker probe jitter (`jitterPollIntervalMs`).
 *
 * Shared scaffolding (`makeDeps`, status fixtures, etc.) is imported from
 * `downtime-worker.fixtures.ts`; no setup logic is re-implemented here.
 */

import { writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  evaluateIdle,
  parseLlamaStatus,
  createDowntimePoller,
  dispatchDowntimeWork,
  dispatchFromCoordination,
  createDowntimeWorker,
  selectImplementCandidate,
  selectNextCandidate,
  selectAuditCandidate,
  selectWithRotation,
  DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  type LlamaStatus,
  type DowntimeCandidate,
  type DowntimeWorkerDeps,
  type AuditCandidate,
  type ImplementCandidate,
  type DowntimeHerdrItem,
} from './downtime-worker.js';
import { createRoundRobinRegistry } from './downtime-round-robin.js';
import { LEASE_FILE, LEADER_LOCK_FILE, isLeaseValid } from './leader-election.js';
import { writeCoordinationFile, getEntry, COORDINATION_FILE_VERSION } from './coordination.js';
import {
  DEFAULT_COORDINATION_CHECK_IN_MS,
  DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
} from './downtime-worker.constants.js';
import { readCoordinationLogEntries } from './downtime-log.js';
import { writeDisableMarker } from './downtime-disable-marker.js';
import {
  idleAllSlotsFree,
  perSlotAllFree,
  perSlotTwoFree,
  perSlotOneProcessing,
  jsonResponseFixture,
  ago,
  makeDeps,
  createTempDirTracker,
  writeDowntimeLog,
} from './downtime-worker.fixtures.js';

// ── releaseLeadership() spy (parent WL-0MVP7QHUB003ZA2A AC1) ────────────
// The worker owns the leader-election manager, so the worker loop is the
// only layer that can observe a voluntary `releaseLeadership()` hand-off.
// Wrap `createLeaderElectionManager` (the real implementation still runs —
// the rest of the module is spread through) so the empty-own-backlog
// step-down specs can count releases per dispatch cycle without reaching
// into the worker's private closure.
const { releaseLeadershipSpy } = vi.hoisted(() => ({ releaseLeadershipSpy: vi.fn() }));

vi.mock('./leader-election.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./leader-election.js')>();
  return {
    ...actual,
    createLeaderElectionManager: (
      opts: Parameters<typeof actual.createLeaderElectionManager>[0],
    ) => {
      const manager = actual.createLeaderElectionManager(opts);
      const release = manager.releaseLeadership.bind(manager);
      manager.releaseLeadership = () => {
        releaseLeadershipSpy(manager.getInstanceId());
        release();
      };
      return manager;
    },
  };
});

// ── Worker orchestrator (AC1/AC5) ─────────────────────────────────────

describe('downtime worker orchestrator (createDowntimeWorker)', () => {
  function makeWorker(overrides: {
    enabled?: boolean;
    offerOnly?: boolean;
    thresholdMs?: number;
    cooldownMs?: number;
    status?: unknown;
    deps?: Partial<DowntimeWorkerDeps>;
  } = {}) {
    const cfg = {
      enabled: overrides.enabled ?? true,
      offerOnly: overrides.offerOnly,
      thresholdMs: overrides.thresholdMs ?? DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 0,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: overrides.cooldownMs ?? 3_600_000,
    };
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(overrides.status ?? idleAllSlotsFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete' },
      }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does nothing (no poll, no dispatch) when disabled', async () => {
    const { worker, deps, fetcher } = makeWorker({ enabled: false });
    const result = await worker.tick();
    expect(result).toEqual({ polled: false, dispatched: false, idle: false });
    expect(fetcher).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('treats a busy status as busy and never dispatches', async () => {
    const { worker, deps } = makeWorker({ status: { ...idleAllSlotsFree, local_active_query: true } });
    const result = await worker.tick();
    expect(result.idle).toBe(false);
    expect(worker.idleSince).toBeNull();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('treats remote-only traffic as idle and dispatches after the threshold (local_active_query=false)', async () => {
    // Integration (AC2): a stub status with local_active_query=false
    // (remote streams in flight, local slots free) must be treated as idle
    // and dispatch after the idle threshold.
    const { worker, deps, cfg } = makeWorker({
      status: { ...idleAllSlotsFree, local_active_query: false },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince).toBe(start);

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('does not dispatch until the idle duration reaches the threshold (AC1)', async () => {
    const { worker, deps, cfg } = makeWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince).toBe(start);

    vi.setSystemTime(start + cfg.thresholdMs - 1);
    const before = await worker.tick();
    expect(before.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    expect(worker.lastDispatchAt).toBe(start + cfg.thresholdMs);
  });

  it('requires a fresh full idle period after a dispatch (AC5)', async () => {
    const { worker, deps, cfg } = makeWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + cfg.thresholdMs);
    await worker.tick();
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);

    // Still idle at the next tick: the tracker was reset after dispatch, so
    // no second dispatch until another full idle period has elapsed.
    vi.setSystemTime(start + cfg.thresholdMs + DEFAULT_DOWNTIME_POLL_INTERVAL_MS);
    const next = await worker.tick();
    expect(next.dispatched).toBe(false);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    expect(worker.idleSince).toBe(start + cfg.thresholdMs + DEFAULT_DOWNTIME_POLL_INTERVAL_MS);

    vi.setSystemTime(start + cfg.thresholdMs + DEFAULT_DOWNTIME_POLL_INTERVAL_MS + cfg.thresholdMs);
    const after = await worker.tick();
    expect(after.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(2);
  });

  it('a busy poll (proxy busy after dispatch) resets the idle run', async () => {
    const { worker, deps, cfg, fetcher } = makeWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + cfg.thresholdMs);
    await worker.tick();
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);

    fetcher.mockResolvedValueOnce(jsonResponseFixture({ ...idleAllSlotsFree, local_active_query: true }));
    vi.setSystemTime(start + cfg.thresholdMs + DEFAULT_DOWNTIME_POLL_INTERVAL_MS);
    const busy = await worker.tick();
    expect(busy.idle).toBe(false);
    expect(worker.idleSince).toBeNull();

    // Back to idle: a full new run is required before the next dispatch.
    vi.setSystemTime(start + cfg.thresholdMs + 60_000);
    const reIdle = await worker.tick();
    expect(reIdle.idle).toBe(true);
    expect(reIdle.dispatched).toBe(false);
    vi.setSystemTime(start + cfg.thresholdMs + 60_000 + cfg.thresholdMs);
    const reDispatch = await worker.tick();
    expect(reDispatch.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(2);
  });

  it('re-reads settings each tick so changes apply without a restart', async () => {
    const { worker, deps, cfg } = makeWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();

    cfg.thresholdMs = 60_000; // operator changes the setting live
    vi.setSystemTime(start + 60_000);
    const result = await worker.tick();
    expect(result.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('does not start a second dispatch while one is in flight (worker single-flight)', async () => {
    let release!: () => void;
    const gate = new Promise<{ ok: true }>((resolve) => {
      release = () => resolve({ ok: true });
    });
    const { worker, deps } = makeWorker({
      deps: { spawnAgentPane: vi.fn().mockImplementation(() => gate) },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    const first = worker.tick();
    const second = await worker.tick();
    expect(second.dispatched).toBe(false);

    release();
    const firstResult = await first;
    expect(firstResult.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });
});

// ── No-candidate cooldown (WL-0MSI7DQL10016QYX) ──────────────────────

describe('downtime no-candidate cooldown (createDowntimeWorker)', () => {
  /** Empty backlog in BOTH stages → the worker should pause. */
  function makeEmptyBacklogWorker(overrides: {
    cooldownMs?: number;
    deps?: Partial<DowntimeWorkerDeps>;
  } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 0,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: overrides.cooldownMs ?? 3_600_000,
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher };
  }

  // ── Coordination-dir worker fixture (F2 — cooldown lease maintenance) ──

  /** Tmp dirs created by makeCoordinationWorker — cleaned up in afterEach. */
  const coordinationTmpDirs = createTempDirTracker();

  function makeCoordinationWorker(overrides: {
    instanceId?: string;
    leaseTtlSeconds?: number;
    cooldownMs?: number;
    /** Real tmp cwd for coordination-log assertions (default '/repo'). */
    cwd?: string;
    deps?: Partial<DowntimeWorkerDeps>;
    /** Pre-seed another instance's valid lease BEFORE the worker is created. */
    seedLease?: { instanceId: string; atMs: number };
    /** Leader-tick dead-entry staleness window (WL-0MWFJTULD005DTQI). */
    coordinationEntryStaleMs?: number;
  } = {}) {
    const coordDir = coordinationTmpDirs.make('cd-wl-0MTF4A4V3-');
    const instanceId = overrides.instanceId ?? 'inst-a';
    const leaseTtlSeconds = overrides.leaseTtlSeconds ?? 300;
    if (overrides.seedLease) {
      writeLease(coordDir, overrides.seedLease.instanceId, leaseTtlSeconds, overrides.seedLease.atMs);
    }
    const cfg = {
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 0,
      model: 'plan',
      cwd: overrides.cwd ?? '/repo',
      noCandidateCooldownMs: overrides.cooldownMs ?? 3_600_000,
      ...(overrides.coordinationEntryStaleMs !== undefined
        ? { coordinationEntryStaleMs: overrides.coordinationEntryStaleMs }
        : {}),
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
      // fetchItem is REQUIRED for coordination dispatch (dispatchFromCoordination).
      // Default: returns dispatchable info for any item id.
      fetchItem: vi.fn().mockResolvedValue({
        ok: true,
        info: { id: 'WL-FAKE', title: 'Fake', status: 'open', stage: 'intake_complete' },
      }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      coordinationDir: coordDir,
      instanceId,
      leaseTtlSeconds,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher, coordDir, instanceId, leaseTtlSeconds };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    coordinationTmpDirs.cleanup();
  });

  it('enters the cooldown only after a genuine no-candidate outcome', async () => {
    const { worker, deps } = makeEmptyBacklogWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // idle run starts
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS); // threshold met → dispatch attempt

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(worker.paused).toBe(true);
  });

  it('dispatches a due scheduled prompt instead of entering the no-candidate cooldown (AC6)', async () => {
    // Scheduled tier first (WL-0MSS1Q5ER007QDKX): even with a genuinely
    // empty backlog behind it, a DUE prompt dispatches — it never reaches
    // the backlog tiers, so it never triggers the no-candidate cooldown.
    const { worker, deps } = makeEmptyBacklogWorker({
      deps: {
        getDueScheduledPrompt: vi.fn().mockResolvedValue({
          id: '/skill:refactor',
          prompt: '/skill:refactor',
          intervalDays: 3,
          lastTriggeredAt: null,
        }),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // idle run starts
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS); // threshold met → dispatch attempt

    const result = await worker.tick();

    expect(result.dispatched).toBe(true);
    // Observable contract: spawnAgentPane boundary call
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      '/skill:refactor',
      expect.objectContaining({ paneName: 'Downtime /skill:refactor' }),
    );
    expect(worker.paused).toBe(false); // a dispatch — not the empty-backlog pause
    expect(worker.errorStrikes).toBe(0);
  });

  it('performs no proxy polling, no idle tracking and no dispatch while paused', async () => {
    const { worker, deps, fetcher } = makeEmptyBacklogWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick(); // enters cooldown
    expect(worker.paused).toBe(true);

    const pollsBefore = fetcher.mock.calls.length;
    const idleBefore = worker.idleSince;
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 60_000); // still within the pause
    const result = await worker.tick();

    expect(result).toEqual({ polled: false, dispatched: false, idle: false });
    expect(fetcher.mock.calls.length).toBe(pollsBefore); // no poll
    expect(worker.idleSince).toBe(idleBefore); // no idle tracking
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(worker.paused).toBe(true);
  });

  it('resumes polling once the cooldown expires and requires a fresh full idle period', async () => {
    let backlogEmpty = true;
    const { worker, deps } = makeEmptyBacklogWorker({
      deps: {
        getNextItem: vi.fn().mockImplementation(() =>
          Promise.resolve(
            backlogEmpty
              ? { ok: true, candidate: null }
              : { ok: true, candidate: { id: 'WL-NEW', title: 'New item', stage: 'intake_complete' } },
          ),
        ),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick(); // empty backlog → cooldown
    expect(worker.paused).toBe(true);

    // The project's backlog fills back up while the worker is paused.
    backlogEmpty = false;
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000); // pause expires
    const resumed = await worker.tick();
    expect(resumed.polled).toBe(true);
    expect(resumed.dispatched).toBe(false); // fresh idle run — no stale credit
    expect(worker.paused).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    // A full new idle period must elapse before the next dispatch.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    const afterFreshIdle = await worker.tick();
    expect(afterFreshIdle.dispatched).toBe(true); // candidate now available
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('does not enter the cooldown on a transient wl error (fail closed to busy)', async () => {
    const { worker, deps } = makeEmptyBacklogWorker({
      deps: { getNextItem: vi.fn().mockResolvedValue({ ok: false }) },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(worker.paused).toBe(false); // a single error is NOT an empty backlog
    expect(worker.errorStrikes).toBe(1); // ...but it IS the first strike
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    // WL-0MTJPYM53003ORCV: every strike is logged (per-strike observability).
    expect(deps.recordError).toHaveBeenCalledTimes(1);
  });

  it('does not enter the cooldown when the dispatch guard reports in-flight', async () => {
    // Hold the module-level dispatch single-flight guard with an outer
    // in-flight dispatch; the worker's own dispatch call then returns
    // `dispatch-in-flight`, which must NOT trigger the cooldown.
    let release!: () => void;
    const gate = new Promise<{ ok: true }>((resolve) => {
      release = () => resolve({ ok: true });
    });
    const outerDeps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-X', title: 'Outer', stage: 'intake_complete' },
      }),
      spawnAgentPane: vi.fn().mockImplementation(() => gate),
    });
    const outer = dispatchDowntimeWork(outerDeps, { model: 'plan', cwd: '/repo' });

    const { worker } = makeEmptyBacklogWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    const result = await worker.tick();
    expect(result.dispatched).toBe(false);
    expect(worker.paused).toBe(false); // in-flight guard is not an empty backlog

    release();
    await outer;
  });

  it('does not enter the cooldown on a code-freeze skip (the freeze never pauses the worker)', async () => {
    // Frozen + empty plan/intake backlog → reason 'code-freeze' (never
    // 'no-candidate'): the worker must keep polling so implement/audit
    // dispatch resumes immediately when the freeze lifts (WL-0MSQ0RPQP00636JY).
    const { worker, deps } = makeEmptyBacklogWorker({
      deps: {
        readCodeFreezeStatus: vi.fn().mockReturnValue('frozen'),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(worker.paused).toBe(false); // a freeze skip is NOT an empty backlog
    expect(worker.errorStrikes).toBe(0); // ...and not a CLI-error strike either
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('re-reads the cooldown setting each tick so a change applies on the next cooldown entry', async () => {
    const { worker, cfg } = makeEmptyBacklogWorker({ cooldownMs: 3_600_000 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick(); // enters cooldown with 3_600_000 (expires at 4_840_000)
    expect(worker.paused).toBe(true);

    // Operator lowers the cooldown live; the in-progress pause keeps its
    // original expiry, but the NEXT cooldown entry uses the new value.
    cfg.noCandidateCooldownMs = 60_000;
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000); // original pause expires
    await worker.tick(); // resumes, starts a fresh idle run

    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS); // fresh threshold met
    await worker.tick(); // empty backlog again → 60s cooldown (new value)
    expect(worker.paused).toBe(true);

    // With the NEW 60s value the pause expires long before the old 60-min
    // default would have: at +61s the worker has resumed polling.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 61_000);
    const resumed = await worker.tick();
    expect(resumed.polled).toBe(true);
    expect(worker.paused).toBe(false);
  });

  // ── Cooldown lease maintenance (parent F2 — holes A & B regression) ──

  /** Read the current lease file from the coordination directory. */
  function readLease(coordDir: string) {
    const raw = readFileSync(join(coordDir, LEASE_FILE), 'utf-8');
    return JSON.parse(raw) as { leaderId: string; acquiredAt: string; ttlSeconds: number };
  }

  /** Write a lease file directly (simulates another instance winning election). */
  function writeLease(coordDir: string, instanceId: string, ttlSeconds: number, nowMs: number) {
    const lease = {
      leaderId: instanceId,
      acquiredAt: new Date(nowMs).toISOString(),
      ttlSeconds,
    };
    writeFileSync(join(coordDir, LEASE_FILE), JSON.stringify(lease));
    // Also write the lock file so hasLease() returns true.
    writeFileSync(join(coordDir, LEADER_LOCK_FILE), instanceId);
  }

  it('keeps refreshing the lease during the no-candidate cooldown pause (AC1)', async () => {
    // While a leader is paused in the no-candidate cooldown, the lease file
    // mtime/content keeps advancing (refresh continues during the pause).
    // Sibling fix (e842208580) already runs the leader block BEFORE the
    // cooldown gate, so lease refreshes each tick during the pause.
    const { worker, coordDir } = makeCoordinationWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);

    // Tick 1: election → A wins lease, refreshLease
    await worker.tick();
    expect(worker.isLeader).toBe(true);
    expect(worker.paused).toBe(false);

    const leaseAfterElection = readLease(coordDir);
    expect(leaseAfterElection.leaderId).toBe('inst-a');

    // Tick 2: threshold met → dispatch attempt → no-candidate → cooldown
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick();
    expect(worker.paused).toBe(true);
    // Empty-leader hand-off (parent WL-0MVP7QHUB003ZA2A AC1): a genuinely
    // empty cycle releases leadership, so `leaderState` is false here. With
    // no peer competing, the leader block at the START of the next tick
    // re-elects this instance (asserted below).
    expect(worker.isLeader).toBe(false);

    // Tick 3 during cooldown: the leader block runs first → re-election wins
    // (no peer) → the lease is refreshed during the pause.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 60_000);
    await worker.tick();
    expect(worker.isLeader).toBe(true);

    const leaseDuringPause = readLease(coordDir);
    expect(leaseDuringPause.leaderId).toBe('inst-a');
    // Content-based pin (fake timers control Date.now — robust vs fs mtime
    // granularity): the lease acquiredAt must have ADVANCED during the pause.
    expect(new Date(leaseDuringPause.acquiredAt).getTime()).toBeGreaterThan(
      new Date(leaseAfterElection.acquiredAt).getTime(),
    );
    // Belt: the pause itself is still in effect (no premature resume).
    expect(worker.paused).toBe(true);
  });

  it('renews the lease on cooldown exit BEFORE dispatch (even if expired mid-pause) (AC2)', async () => {
    // On cooldown exit, the lease is renewed BEFORE any dispatch decision
    // (belt: even if tick loop stalled mid-pause, the lease expired).
    const { worker, coordDir } = makeCoordinationWorker({
      leaseTtlSeconds: 300, // 5 min TTL
    });
    const start = 1_000_000;
    vi.setSystemTime(start);

    // Tick 1: election → A wins lease
    await worker.tick();
    expect(worker.isLeader).toBe(true);

    // Tick 2: threshold met → dispatch attempt → no-candidate → cooldown
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick();
    expect(worker.paused).toBe(true);
    // Empty-leader hand-off (parent WL-0MVP7QHUB003ZA2A AC1): the genuinely
    // empty cycle released leadership. Re-acquire it with one paused tick
    // (no peer holds the lease) so this spec still exercises lease renewal
    // while `leaderState === true`.
    expect(worker.isLeader).toBe(false);
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 60_000);
    await worker.tick();
    expect(worker.isLeader).toBe(true);
    expect(worker.paused).toBe(true);

    // Stalled tick loop: advance time PAST lease TTL (300s) but still within
    // the cooldown (3.6M ms) — simulate a frozen tick loop mid-pause.
    // Lease TTL = 300s; we advance 400s into the cooldown → lease expired.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 400_000);
    // Do NOT tick — simulate the loop being frozen.

    // Now advance to cooldown expiry.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + 1_000);

    // The resume tick: leader block runs (cached leaderState=true)
    // but refreshLease no-ops on our expired lease (Hole A — isLeader returns
    // false because lease expired).
    // Cooldown gate clears. Then poll/dispatch.
    await worker.tick();

    // AC2 assertion: lease must be VALID after the exit tick (renewed BEFORE
    // any dispatch decision). On current code the lease is still expired
    // (refreshLease no-oped), so this FAILS — proving Hole A.
    const leaseAfterExit = readLease(coordDir);
    const leaseValid = isLeaseValid(leaseAfterExit);
    expect(leaseValid).toBe(true);
    expect(leaseAfterExit.leaderId).toBe('inst-a');
    // Belt: the lease was RENEWED at exit — its acquiredAt must postdate the
    // stalled period (current code keeps the stale acquiredAt → FAILS).
    expect(new Date(leaseAfterExit.acquiredAt).getTime()).toBeGreaterThan(
      start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 400_000,
    );
  });

  it('re-derives leadership every tick: expired lease routes to election, no zombie dispatch (AC3)', async () => {
    // leaderState is re-derived every tick: an expired lease while
    // leaderState === true routes into the election/takeover path instead of
    // zombie dispatch.
    const { worker, deps, coordDir } = makeCoordinationWorker({
      leaseTtlSeconds: 300,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);

    // Tick 1: election → A wins lease
    await worker.tick();
    expect(worker.isLeader).toBe(true);

    // Tick 2: threshold met → dispatch attempt → no-candidate → cooldown
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick();
    expect(worker.paused).toBe(true);
    // Empty-leader hand-off (parent WL-0MVP7QHUB003ZA2A AC1): the genuinely
    // empty cycle released leadership. Re-acquire it with one paused tick
    // (no peer holds the lease yet) so this spec still exercises the
    // per-tick re-derivation from a CACHED `leaderState === true`.
    expect(worker.isLeader).toBe(false);
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 60_000);
    await worker.tick();
    expect(worker.isLeader).toBe(true);
    expect(worker.paused).toBe(true);

    // Mid-pause, B wins the election with a FRESH lease and a FRESH
    // coordination entry (a live instance refreshes its entry on its own
    // check-in cadence — write it at resume time so pruneStaleEntries does
    // NOT delete it before A's dispatch tick; the entry must be present for
    // the zombie dispatch to be observable).
    const resumeTime = start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + 1_000;
    vi.setSystemTime(resumeTime);
    writeLease(coordDir, 'inst-b', 300, resumeTime);

    const entryB = {
      instanceId: 'inst-b',
      workItemId: 'WL-B1',
      directory: '/repo-b',
      assignedAt: new Date(resumeTime).toISOString(),
      lastUpdated: new Date(resumeTime).toISOString(),
    };
    writeCoordinationFile(coordDir, { version: 1, entries: [entryB] });

    // Resume tick at cooldown expiry: leader block runs (cached
    // leaderState=true) → refreshLease no-ops (B holds the lease → isLeader
    // false) → leaderState STAYS true (Hole B). Cooldown gate clears → a
    // FRESH idle run starts (tracker was reset on cooldown entry), so no
    // dispatch happens on THIS tick — the zombie dispatch is decided on the
    // NEXT tick after the idle threshold.
    await worker.tick();

    // Second tick: idle threshold met → dispatch decision. On current code
    // (leaderState cached true) A reads B's entry and spawns A PANE — the
    // zombie. After F5 (per-tick re-derivation) leaderState=false → the
    // non-leader short-circuit returns BEFORE poll/dispatch.
    vi.setSystemTime(resumeTime + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick();

    // AC3 assertion: A must NOT dispatch B's item (B is the live leader).
    // On current code (cached leaderState=true): spawnAgentPane IS called →
    // FAIL (RED). After F5: leaderState re-derived false → GREEN.
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    // Also assert A is no longer leader (re-derived state).
    expect(worker.isLeader).toBe(false);
  });

  it('stays silent when a valid foreign lease is held by another instance (AC4)', async () => {
    // Non-leader with a valid lease held by another live instance stays
    // silent (existing AC3 behavior preserved — regression guard). B's lease
    // is pre-seeded BEFORE worker creation, so leaderState=false at startup
    // (fixture passes coordination opts TOP-LEVEL as required).
    const start = 1_000_000;
    vi.setSystemTime(start);
    const { worker, deps, fetcher } = makeCoordinationWorker({
      seedLease: { instanceId: 'inst-b', atMs: start },
    });

    // Tick: leaderState at creation = isLeader() → false (lease owned by B).
    // Leader block: leaderState false → hasLease=true, detectStaleLeader=false
    // (B's lease is valid) → no election. Then: if (!leaderState) return.
    const result = await worker.tick();

    expect(result.polled).toBe(false);
    expect(result.dispatched).toBe(false);
    expect(result.idle).toBe(false);
    expect(worker.isLeader).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(fetcher).not.toHaveBeenCalled(); // no poll
  });

  // ── Empty-own-backlog leadership step-down (parent WL-0MVP7QHUB003ZA2A AC1) ──
  //
  // In coordination mode the leader must release leadership (existing
  // `releaseLeadership()`, exactly once per cycle) when a dispatch cycle
  // yields NO dispatchable candidate from its own head/backlog AND the
  // coordination offer scan also yielded none. The step-down must never fire
  // on cycles that DID dispatch, nor on any non-empty terminal reason (hold /
  // gate / fail-closed probe path) — and legacy mode has no manager to
  // release.
  //
  // RED WITNESS (now GREEN): the pre-fix worker loop called
  // `releaseLeadership()` ONLY for `outcome.ownBacklogDispatch === true`, so
  // the positive spec below was committed as `it.fails` while the assertion
  // was RED; the implementation child (WL-0MVP9UHCF005XHR2) added the
  // empty-own-backlog trigger and flipped it to `it`. The negative specs are
  // regression pins that hold in both states and must stay green.
  describe('empty-own-backlog leadership step-down (WL-0MVP7QHUB003ZA2A AC1)', () => {
    const START = 900_000_000;

    /** An eligible non-critical implement head (plan_complete tier). */
    const implementItem = () => ({
      id: 'WL-PEER',
      title: 'Peer implement item',
      status: 'open',
      stage: 'plan_complete',
      priority: 'high',
      risk: 'Low',
      effort: 'S',
    });

    /** An eligible plan-tier head (intake_complete). */
    const planItem = () => ({
      id: 'WL-PEER',
      title: 'Peer plan item',
      status: 'open',
      stage: 'intake_complete',
      priority: 'medium',
    });

    /** A peer instance's coordination entry (another root's offer). */
    function peerEntry(workItemId: string, directory: string) {
      const at = new Date(START).toISOString();
      return {
        instanceId: 'inst-b',
        workItemId,
        directory,
        assignedAt: at,
        lastUpdated: at,
      };
    }

    const fetchItemReturning = (info: Record<string, unknown>) =>
      vi.fn().mockResolvedValue({ ok: true, info });

    /** A non-terminal pane-close log entry (dispatch cooldown gate). */
    const paneClose = () => ({
      entryType: 'pane-close',
      itemId: 'WL-PEER',
      kind: 'implement',
      stage: 'plan_complete',
      reasonCode: 'agent-ended-no-terminal',
      outcome: 'requires-attention',
      timestamp: new Date(START).toISOString(),
      closed: true,
    });

    /** One dispatch-attempt marker (per-item/per-kind attempt budget). */
    const dispatchMarker = () => ({
      itemId: 'WL-PEER',
      kind: 'implement',
      stage: 'plan_complete',
      dispatchedAt: new Date(START).toISOString(),
    });

    it(
      'steps down exactly once when the own head and the offer list are both genuinely empty (AC1)',
      async () => {
        const { worker, coordDir } = makeCoordinationWorker();
        vi.setSystemTime(START);
        releaseLeadershipSpy.mockClear();

        await worker.tick(); // election: inst-a becomes leader
        expect(worker.isLeader).toBe(true);

        // Idle threshold met → dispatch attempt → empty offer list + empty
        // own head + empty probe → the genuine empty-own-backlog cycle.
        vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
        const cycle = await worker.tick();

        expect(cycle.dispatched).toBe(false);
        // The voluntary step-down fired exactly once for this cycle.
        expect(releaseLeadershipSpy).toHaveBeenCalledTimes(1);
        expect(releaseLeadershipSpy).toHaveBeenCalledWith('inst-a');
        // leaderState is false after the tick, so the same tick cannot
        // immediately re-elect itself (one step-down per empty cycle).
        expect(worker.isLeader).toBe(false);
        // The lease was actually released so another instance can win.
        expect(existsSync(join(coordDir, LEASE_FILE))).toBe(false);

        // Idempotent within the cycle: the next tick runs no dispatch cycle
        // (the cooldown pause), so no second release is issued.
        vi.setSystemTime(
          START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
        );
        await worker.tick();
        expect(releaseLeadershipSpy).toHaveBeenCalledTimes(1);
      },
    );

    it('never steps down when the own-root probe still finds a candidate (transiently empty coordination file)', async () => {
      const { worker, deps } = makeCoordinationWorker();
      vi.setSystemTime(START);
      releaseLeadershipSpy.mockClear();

      await worker.tick(); // election
      expect(worker.isLeader).toBe(true);

      // The dispatch-time window is momentarily empty (the offer list was
      // just drained), but the probe re-read still finds dispatchable work.
      (deps.getHerdrListHead as ReturnType<typeof vi.fn>)
        .mockResolvedValueOnce({ ok: true, items: [] }) // dispatch head
        .mockResolvedValueOnce({ ok: true, items: [] }) // extended window
        .mockResolvedValue({ ok: true, items: [planItem()] }); // probe re-read

      vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      expect(releaseLeadershipSpy).not.toHaveBeenCalled();
      expect(worker.isLeader).toBe(true);
      // The probe found work → no pause either (existing contract).
      expect(worker.paused).toBe(false);
    });

    it('never steps down when the own-root probe fails (fail-closed three-strike path unchanged)', async () => {
      const { worker, deps } = makeCoordinationWorker();
      vi.setSystemTime(START);
      releaseLeadershipSpy.mockClear();

      await worker.tick(); // election
      expect(worker.isLeader).toBe(true);

      (deps.getHerdrListHead as ReturnType<typeof vi.fn>).mockResolvedValue({
        ok: false,
        error: 'wl CLI failed',
      });

      vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      expect(releaseLeadershipSpy).not.toHaveBeenCalled();
      expect(worker.isLeader).toBe(true);
      // Fail-closed: a broken lookup is a strike (never a genuine-empty
      // step-down) and never a cooldown pause on the first strike.
      expect(deps.recordError).toHaveBeenCalledTimes(1);
      expect(worker.paused).toBe(false);
    });

    it('never steps down on a cycle that DID dispatch an in-view/offer item', async () => {
      const peerRoot = coordinationTmpDirs.make('peer-root-');
      const { worker, deps, coordDir } = makeCoordinationWorker({
        deps: { fetchItem: fetchItemReturning(planItem()) },
      });
      writeCoordinationFile(coordDir, { version: 1, entries: [peerEntry('WL-PEER', peerRoot)] });
      vi.setSystemTime(START);
      releaseLeadershipSpy.mockClear();

      await worker.tick(); // election
      vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick(); // dispatches the peer offer

      expect(cycle.dispatched).toBe(true);
      expect(deps.spawnAgentPane).toHaveBeenCalledWith(
        expect.stringContaining('WL-PEER'),
        expect.objectContaining({ cwd: peerRoot }),
      );
      // The new empty-cycle trigger must never be confused with a dispatch.
      expect(releaseLeadershipSpy).not.toHaveBeenCalled();
      expect(worker.isLeader).toBe(true);
    });

    // Every non-empty terminal reason is a NEUTRAL hold/skip: no cooldown,
    // no strike, and — critically — no empty-cycle step-down.
    const HOLD_CASES: Array<{
      reason: string;
      info: Record<string, unknown>;
      deps?: Partial<DowntimeWorkerDeps>;
      prepare?: (peerRoot: string) => void;
    }> = [
      {
        reason: 'review-queue-hold',
        info: implementItem(),
        deps: { getReviewQueueCount: vi.fn().mockResolvedValue(999) },
      },
      {
        reason: 'in-flight-pane',
        info: { ...implementItem(), priority: 'critical' },
        deps: {
          getRunningDowntimePanes: vi.fn().mockResolvedValue({
            ok: true,
            count: 1,
            paneIds: ['w1:p1'],
            records: [
              {
                paneId: 'w1:p1',
                label: 'Downtime triggered implement Peer item - WL-PEER',
                agent: 'pi',
                agentStatus: 'working',
              },
            ],
          }),
        },
      },
      {
        reason: 'non-terminal-cooldown',
        info: implementItem(),
        prepare: (peerRoot) => writeDowntimeLog(peerRoot, [paneClose()]),
      },
      {
        reason: 'attempt-budget-exhausted',
        info: implementItem(),
        prepare: (peerRoot) =>
          writeDowntimeLog(peerRoot, [dispatchMarker(), dispatchMarker(), dispatchMarker()]),
      },
      {
        reason: 'cpu-saturated',
        info: implementItem(),
        deps: {
          readHostCpu: () => ({ ok: true, percent: 100, source: 'proc-stat' as const }),
        },
      },
    ];

    for (const holdCase of HOLD_CASES) {
      it(`never steps down for the non-empty terminal reason '${holdCase.reason}'`, async () => {
        const peerRoot = coordinationTmpDirs.make('peer-root-');
        const { worker, coordDir } = makeCoordinationWorker({
          deps: {
            fetchItem: fetchItemReturning(holdCase.info),
            ...holdCase.deps,
          },
        });
        writeCoordinationFile(coordDir, { version: 1, entries: [peerEntry('WL-PEER', peerRoot)] });
        holdCase.prepare?.(peerRoot);
        vi.setSystemTime(START);
        releaseLeadershipSpy.mockClear();

        await worker.tick(); // election
        vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
        const cycle = await worker.tick();

        expect(cycle.dispatched).toBe(false);
        expect(releaseLeadershipSpy).not.toHaveBeenCalled();
        expect(worker.isLeader).toBe(true);
        // Neutral hold: the backlog is not empty, so no cooldown pause.
        expect(worker.paused).toBe(false);
        // The offered entry is KEPT (still a valid offer once the hold
        // lifts) — the chance that this cycle was a genuine no-candidate
        // (which would arm the pause) is excluded by `paused` above, and a
        // removal would mean the offer was consumed, not held.
        expect(getEntry(coordDir, 'inst-b')).not.toBeNull();
      });
    }

    it("never steps down for the non-empty terminal reason 'code-freeze'", async () => {
      const { worker } = makeCoordinationWorker({
        deps: { readCodeFreezeStatus: vi.fn().mockReturnValue('frozen') },
      });
      vi.setSystemTime(START);
      releaseLeadershipSpy.mockClear();

      await worker.tick(); // election
      vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      expect(releaseLeadershipSpy).not.toHaveBeenCalled();
      expect(worker.isLeader).toBe(true);
      expect(worker.paused).toBe(false);
    });

    it('legacy mode (no coordinationDir) never calls releaseLeadership() and leaves leaderState unchanged', async () => {
      const { worker } = makeEmptyBacklogWorker();
      vi.setSystemTime(START);
      releaseLeadershipSpy.mockClear();

      await worker.tick(); // idle run starts
      vi.setSystemTime(START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      expect(releaseLeadershipSpy).not.toHaveBeenCalled();
      // Legacy mode has no manager: the worker is unconditionally leader.
      expect(worker.isLeader).toBe(true);
      // The legacy no-candidate cooldown is unchanged.
      expect(worker.paused).toBe(true);
    });
  });

  // ── Dead-entry prune on the leader check-in path
  // (WL-0MWFJTKGM006BHLQ) ──────────────────────────────────────────────
  //
  // `pruneDeadEntries` runs EXACTLY ONCE per LEADER tick, inside
  // `runLeaderElectionAndCheckIn`, BEFORE the check-in and therefore before
  // the dispatch phase reads `entries` later in the same tick (so the
  // dispatch walk's `entryRoots`/round-robin/cursor see the pruned set).
  // Followers never prune. One coordination-log `operation: 'prune'` record
  // is written per pruned entry naming the entry's instanceId, worklogRoot
  // and last-seen timestamp, with prunedCount 1, the window used and
  // reason 'staleness-window'.
  describe('dead-entry prune on the leader tick (WL-0MWFJTKGM006BHLQ)', () => {
    const PRUNE_START = 1_000_000_000;
    const DEFAULT_WINDOW_MS = 2 * 5 * 60_000; // 2 × DEFAULT_COORDINATION_CHECK_IN_MS

    /** A peer entry directly seeded into the coordination file. */
    function seededEntry(instanceId: string, workItemId: string, root: string, atIso: string) {
      return {
        instanceId,
        workItemId,
        directory: root,
        worklogRoot: root,
        assignedAt: atIso,
        lastUpdated: atIso,
      };
    }

    it('a leader tick prunes a stale peer entry and logs one prune record per entry (end-to-end)', async () => {
      const cwd = coordinationTmpDirs.make('cd-wl-prune-log-');
      const { worker, coordDir } = makeCoordinationWorker({ cwd });
      vi.setSystemTime(PRUNE_START);
      const staleIso = new Date(PRUNE_START - DEFAULT_WINDOW_MS - 1_000).toISOString();
      const liveIso = new Date(PRUNE_START - 60_000).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [
          seededEntry('dead-1', 'WL-DEAD', '/repo-dead', staleIso),
          seededEntry('live-1', 'WL-LIVE', '/repo-live', liveIso),
        ],
      });

      await worker.tick(); // election → this instance wins → leader prune runs
      expect(worker.isLeader).toBe(true);
      expect(getEntry(coordDir, 'dead-1')).toBeNull();
      expect(getEntry(coordDir, 'live-1')).not.toBeNull();

      const pruneRecords = (await readCoordinationLogEntries(cwd)).filter(
        (e) => e.operation === 'prune',
      );
      expect(pruneRecords).toHaveLength(1);
      expect(pruneRecords[0]).toMatchObject({
        kind: 'coordination',
        operation: 'prune',
        instanceId: 'dead-1',
        worklogRoot: '/repo-dead',
        lastSeen: staleIso,
        prunedCount: 1,
        reason: 'staleness-window',
        staleWindowMs: DEFAULT_WINDOW_MS,
        at: new Date(PRUNE_START).toISOString(),
      });
    });

    it('a follower tick never prunes (leader-only trigger)', async () => {
      const { worker, coordDir } = makeCoordinationWorker({
        // Pre-seed ANOTHER instance's valid lease so this instance is a
        // follower: it checks in but must not touch a peer's stale entry.
        seedLease: { instanceId: 'inst-b', atMs: PRUNE_START },
      });
      vi.setSystemTime(PRUNE_START);
      const staleIso = new Date(PRUNE_START - DEFAULT_WINDOW_MS - 1_000).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [seededEntry('dead-1', 'WL-DEAD', '/repo-dead', staleIso)],
      });

      await worker.tick();
      expect(worker.isLeader).toBe(false);
      // The stale peer entry survived the follower tick untouched.
      expect(getEntry(coordDir, 'dead-1')).not.toBeNull();
    });

    it('the same tick dispatch snapshot sees the pruned set (no ghost fetch for a pruned offer)', async () => {
      const { worker, deps, coordDir } = makeCoordinationWorker({
        deps: {
          // Any fetched item is dispatchable — a ghost offer would be fetched.
          fetchItem: vi.fn().mockResolvedValue({
            ok: true,
            info: { id: 'WL-LIVE', title: 'Live', status: 'open', stage: 'intake_complete' },
          }),
        },
      });
      vi.setSystemTime(PRUNE_START);
      const staleIso = new Date(PRUNE_START - DEFAULT_WINDOW_MS - 1_000).toISOString();
      const liveIso = new Date(PRUNE_START - 60_000).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [
          // Stale entry FIRST in file order: before the prune it would be
          // the round-robin selection and would be fetched.
          seededEntry('dead-1', 'WL-DEAD', '/repo-dead', staleIso),
          seededEntry('live-1', 'WL-LIVE', '/repo-live', liveIso),
        ],
      });

      // Tick 1: leader prune runs; poll records the idle run start.
      await worker.tick();
      expect(getEntry(coordDir, 'dead-1')).toBeNull();
      // Tick 2 (threshold met): dispatch reads the post-prune snapshot — the
      // dead offer is gone before the offer walk, so only the live entry's
      // offer is re-fetched this tick.
      vi.setSystemTime(PRUNE_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      await worker.tick();

      const fetchedIds = deps.fetchItem.mock.calls.map((c) => c[0]);
      expect(fetchedIds).toContain('WL-LIVE');
      expect(fetchedIds).not.toContain('WL-DEAD');
    });

    // The window is configurable through `DowntimeWorkerConfig.config()`
    // (WL-0MWFJTULD005DTQI): a non-default in-range value is read live each
    // tick and actually applied by the leader prune — NOT the hard-coded
    // default constant. An absent config field falls back to the default
    // (covered by the tests above).
    it('uses a non-default configured window for the leader prune (shorter than the default)', async () => {
      const cwd = coordinationTmpDirs.make('cd-wl-entry-stale-short-');
      // In-clamp window BELOW the 10-min default: an entry that is 8 min old
      // (younger than the default, older than the configured window) must be
      // pruned — the default would have kept it.
      const SHORT_WINDOW_MS = 6 * 60_000;
      const { worker, coordDir } = makeCoordinationWorker({ cwd, coordinationEntryStaleMs: SHORT_WINDOW_MS });
      vi.setSystemTime(PRUNE_START);
      const staleIso = new Date(PRUNE_START - 8 * 60_000).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [seededEntry('dead-short', 'WL-DEAD', '/repo-dead-short', staleIso)],
      });

      await worker.tick(); // election → this instance wins → leader prune runs
      expect(worker.isLeader).toBe(true);
      expect(getEntry(coordDir, 'dead-short')).toBeNull();
    });

    it('keeps a peer entry that a longer configured window still considers live', async () => {
      const cwd = coordinationTmpDirs.make('cd-wl-entry-stale-long-');
      // In-clamp window ABOVE the 10-min default: an entry that is 20 min old
      // (staler than the default, fresher than the configured window) must
      // SURVIVE — the default would have pruned it.
      const LONG_WINDOW_MS = 60 * 60_000;
      const { worker, coordDir } = makeCoordinationWorker({ cwd, coordinationEntryStaleMs: LONG_WINDOW_MS });
      vi.setSystemTime(PRUNE_START);
      const staleIso = new Date(PRUNE_START - 20 * 60_000).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [seededEntry('live-long', 'WL-LIVE', '/repo-live-long', staleIso)],
      });

      await worker.tick(); // election → leader prune runs
      expect(worker.isLeader).toBe(true);
      expect(getEntry(coordDir, 'live-long')).not.toBeNull();
    });

    it('a window clamped down to the floor can never prune a cadence-refreshing follower (AC3/AC5)', async () => {
      const cwd = coordinationTmpDirs.make('cd-wl-entry-stale-floor-');
      // The tightest an operator may set the window is one full check-in
      // interval. An entry refreshed EXACTLY one check-in ago sits at the
      // window boundary (age ≤ window ⇒ keep) — it must survive, so the
      // prune can never remove a follower that refreshes on the cadence.
      const floor = DEFAULT_COORDINATION_CHECK_IN_MS;
      const { worker, coordDir } = makeCoordinationWorker({ cwd, coordinationEntryStaleMs: floor });
      vi.setSystemTime(PRUNE_START);
      const boundaryIso = new Date(PRUNE_START - floor).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [seededEntry('live-floor', 'WL-LIVE', '/repo-live-floor', boundaryIso)],
      });

      await worker.tick(); // election → leader prune runs
      expect(worker.isLeader).toBe(true);
      expect(getEntry(coordDir, 'live-floor')).not.toBeNull();
      // One microsecond past the floor (age > window): now it is dead.
      const justPastIso = new Date(PRUNE_START - floor - 1).toISOString();
      writeCoordinationFile(coordDir, {
        version: COORDINATION_FILE_VERSION,
        entries: [seededEntry('dead-past', 'WL-DEAD', '/repo-dead-past', justPastIso)],
      });
      await worker.tick();
      expect(worker.isLeader).toBe(true);
      expect(getEntry(coordDir, 'dead-past')).toBeNull();
    });
  });

  // ── Peer-offer presence cancels the no-candidate cooldown (parent
  // WL-0MVP7QHUB003ZA2A AC2/AC3) ────────────────────────────────────────
  //
  // The no-candidate probe answers only "is the LEADER's own backlog
  // empty?" (orchestrator-dispatch.ts). An empty own root must NOT arm the
  // 60-minute full-stop pause while a PEER's coordination entry holds a
  // dispatchable offer (non-empty workItemId, instanceId !== self) — the
  // pause suppresses the offer-list polling and starves that peer for up to
  // 60 minutes. RED WITNESS: the two `it.fails` specs below assert
  // post-implementation behaviour (pause not armed while a live peer offer
  // exists; pause cancelled by the next leader check-in once a peer offer
  // appears). Feature 4 (WL-0MVP9UJ6S009LLK4) flips them to `it`. The
  // remaining specs are regression pins that hold on today's code.
  describe('peer-offer presence cancels the no-candidate cooldown (WL-0MVP7QHUB003ZA2A AC2/AC3)', () => {
    const PEER_START = 900_000_000;

    /** A peer instance's coordination entry holding a stated offer. */
    function peerOffer(workItemId: string, directory: string) {
      const at = new Date(PEER_START).toISOString();
      return {
        instanceId: 'inst-b',
        workItemId,
        directory,
        worklogRoot: directory,
        assignedAt: at,
        lastUpdated: at,
      };
    }

    it(
      'does not arm the cooldown while a live peer offer exists (AC2)',
      async () => {
        const peerRoot = coordinationTmpDirs.make('peer-root-');
        const { worker, deps, coordDir } = makeCoordinationWorker({
          deps: {
            // The peer's offer is classified DISPATCHABLE, but the CAS
            // claim is lost this cycle — the offer is KEPT (still
            // valid) and the cycle ends 'no-candidate' (own head
            // empty). This is the exact starvation window: the entry is
            // live yet this cycle yielded nothing.
            claimItem: vi.fn()
              .mockResolvedValueOnce({ ok: false, reason: 'stale' })
              .mockResolvedValue({ ok: true }),
          },
        });
        writeCoordinationFile(coordDir, {
          version: 1,
          entries: [peerOffer('WL-PEER', peerRoot)],
        });
        vi.setSystemTime(PEER_START);

        await worker.tick(); // election + first check-in
        vi.setSystemTime(PEER_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
        const cycle = await worker.tick(); // dispatch attempt → no-candidate

        expect(cycle.dispatched).toBe(false);
        // The claim was lost, not the offer: the peer entry is still in
        // the file and must remain dispatchable.
        expect(getEntry(coordDir, 'inst-b')).not.toBeNull();
        // POST-FIX: a live peer offer means the cooldown must NOT arm
        // (today this cycle arms it → RED).
        expect(worker.paused).toBe(false);
        // The arming-time peer check reuses the entries already read
        // for the dispatch — no second full worklog CLI probe
        // (`fetchItem` was called exactly once, for the dispatch's own
        // classification read).
        expect((deps.fetchItem as ReturnType<typeof vi.fn>)).toHaveBeenCalledTimes(1);
      },
    );

    it(
      'cancels a live pause at the next leader check-in when a peer offer appears (AC3)',
      async () => {
        const peerRoot = coordinationTmpDirs.make('peer-root-');
        // Genuinely empty everywhere at first: the own root is empty AND
        // the offer list is empty → the 60-min pause arms exactly as
        // today.
        const { worker, deps, coordDir } = makeCoordinationWorker({
          deps: {
            // The leader classifies each offered entry by re-fetching its
            // item; echo the requested id so the spawned prompt names the
            // PEER's item.
            fetchItem: vi.fn().mockImplementation(async (id: string) => ({
              ok: true,
              info: {
                id,
                title: `Peer offer ${id}`,
                status: 'open',
                stage: 'intake_complete',
              },
            })),
          },
        });
        vi.setSystemTime(PEER_START);

        await worker.tick(); // election + empty check-in
        expect(worker.isLeader).toBe(true);
        vi.setSystemTime(PEER_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
        await worker.tick(); // genuine-empty → cooldown armed
        expect(worker.paused).toBe(true);

        // A peer's offer appears WHILE the leader is paused.
        writeCoordinationFile(coordDir, {
          version: 1,
          entries: [peerOffer('WL-PEER', peerRoot)],
        });

        // The leader's next check-in (4-min cadence, WL-0MTOCBP1D009P4U3)
        // runs BEFORE the cooldown gate — a live peer entry must cancel
        // the pause so the offer list keeps being polled (today the
        // check-in only inspects the leader's OWN entry → RED).
        vi.setSystemTime(
          PEER_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 4 * 60_000 + 1_000,
        );
        const resumed = await worker.tick();

        expect(resumed.polled).toBe(true);
        expect(worker.paused).toBe(false);

        // After a fresh full idle period the peer offer dispatches —
        // never a 60-minute pause (the dispatch may land on the resume tick
        // itself or on the next threshold tick).
        vi.setSystemTime(
          PEER_START +
            DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS +
            4 * 60_000 +
            DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS +
            2_000,
        );
        await worker.tick();
        expect(deps.spawnAgentPane).toHaveBeenCalledWith(
          expect.stringContaining('WL-PEER'),
          expect.objectContaining({ cwd: peerRoot }),
        );
      },
    );

    it('a self entry (instanceId === self) never counts as a peer offer — the genuine-empty cooldown still arms (AC2 discriminator)', async () => {
      // The leader's check-in writes/removes its OWN entry, so the self
      // entry is written AFTER tick 1 — it must then be present in the
      // dispatch-time entry snapshot. The own item's CAS claim is lost
      // (kept → no-candidate), exactly like the peer spec above.
      const { worker, coordDir } = makeCoordinationWorker({
        deps: {
          claimItem: vi.fn().mockResolvedValue({ ok: false, reason: 'stale' }),
        },
      });
      vi.setSystemTime(PEER_START);

      await worker.tick(); // election + check-in (own entry absent/removed)
      writeCoordinationFile(coordDir, {
        version: 1,
        entries: [
          {
            ...peerOffer('WL-OWN', coordinationTmpDirs.make('self-root-')),
            instanceId: 'inst-a',
          },
        ],
      });
      vi.setSystemTime(PEER_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      expect(getEntry(coordDir, 'inst-a')).not.toBeNull();
      // Only a PEER offer suppresses the arm — a self entry does not.
      expect(worker.paused).toBe(true);
    });

    it('an entry with an empty workItemId is not an offer — the cooldown still arms (AC2/AC5)', async () => {
      const { worker, coordDir } = makeCoordinationWorker();
      writeCoordinationFile(coordDir, {
        version: 1,
        entries: [peerOffer('', coordinationTmpDirs.make('null-root-'))],
      });
      vi.setSystemTime(PEER_START);

      await worker.tick(); // election
      vi.setSystemTime(PEER_START + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const cycle = await worker.tick();

      expect(cycle.dispatched).toBe(false);
      // Nothing dispatchable anywhere → the pause still arms as today.
      expect(worker.paused).toBe(true);
    });
  });
});

// ── Three-strike rule on CLI errors ───────────────────────────────────

describe('three-strike rule on CLI errors (createDowntimeWorker)', () => {
  /** Every dispatch attempt ends in a wl CLI error ({ok:false} both tiers). */
  function makeErrorWorker(overrides: { deps?: Partial<DowntimeWorkerDeps> } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 0,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: 3_600_000,
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({ ok: false }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher };
  }

  it('pauses and records the persistent error after 3 consecutive CLI errors', async () => {
    const { worker, deps } = makeErrorWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // idle run starts
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS); // threshold met

    const s1 = await worker.tick(); // strike 1
    expect(s1.dispatched).toBe(false);
    expect(worker.paused).toBe(false);
    expect(worker.errorStrikes).toBe(1);

    const s2 = await worker.tick(); // strike 2
    expect(s2.dispatched).toBe(false);
    expect(worker.paused).toBe(false);
    expect(worker.errorStrikes).toBe(2);

    const s3 = await worker.tick(); // strike 3 → pause + log
    expect(s3.dispatched).toBe(false);
    expect(worker.paused).toBe(true);
    expect(worker.errorStrikes).toBe(0); // counter reset once paused
    // WL-0MTJPYM53003ORCV: every strike is logged — 3 per-strike entries
    // (attempt 1/2/3), not just the pause marker at strike 3.
    expect(deps.recordError).toHaveBeenCalledTimes(3);
    const event3 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[2][0];
    expect(event3.cwd).toBe('/repo');
    expect(event3.message).toContain('3 consecutive');
    expect(event3.attempt).toBe(3);
    expect(Number.isNaN(Date.parse(event3.at))).toBe(false);
  });

  it('an audit-tier wl failure counts toward the three-strike rule (WL-0MSLWJ2KP0002SV0)', async () => {
    // The wl-error comes from the AUDIT tier ({ok:false}) while the
    // plan/intake tiers are GENUINELY empty ({ok:true, candidate:null}): the
    // only possible strike source is the audit lookup, proving a broken
    // audit query cannot silently pass as "no audit candidates" forever —
    // three consecutive failures pause the worker and log recordError.
    const { worker, deps } = makeErrorWorker({
      deps: {
        getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: false }),
        getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    const s1 = await worker.tick();
    expect(s1.dispatched).toBe(false);
    expect(worker.errorStrikes).toBe(1);
    expect(worker.paused).toBe(false);
    expect(deps.getNextAuditCandidate).toHaveBeenCalledTimes(1);

    const s2 = await worker.tick();
    expect(s2.dispatched).toBe(false);
    expect(worker.errorStrikes).toBe(2);
    // WL-0MTJPYM53003ORCV: strikes 1 and 2 are already logged per-strike.
    expect(deps.recordError).toHaveBeenCalledTimes(2);

    const s3 = await worker.tick(); // strike 3 → pause + durable trace
    expect(s3.dispatched).toBe(false);
    expect(worker.paused).toBe(true);
    expect(worker.errorStrikes).toBe(0);
    expect(deps.recordError).toHaveBeenCalledTimes(3);
    // Observable contract: recordError boundary dep — three-strike bookkeeping is the observable failure contract
    expect(deps.recordError).toHaveBeenCalledWith(
      expect.objectContaining({ cwd: '/repo' }),
    );
  });

  it('resumes with a fresh strike counter once the pause expires', async () => {
    const { worker, deps } = makeErrorWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick(); // strike 1
    await worker.tick(); // strike 2
    await worker.tick(); // strike 3 → paused
    expect(worker.paused).toBe(true);

    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000); // pause expires
    const resumed = await worker.tick();
    expect(resumed.polled).toBe(true);
    expect(worker.paused).toBe(false);
    expect(worker.errorStrikes).toBe(0);

    // A fresh error is strike 1 again — not a strike 4.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 3_600_000 + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick();
    expect(worker.errorStrikes).toBe(1);
    expect(worker.paused).toBe(false);
  });

  it('resets the strike counter on a successful dispatch', async () => {
    const { worker, deps } = makeErrorWorker({
      deps: {
        getNextItem: vi
          .fn()
          .mockResolvedValueOnce({ ok: false }) // tier 2 error
          .mockResolvedValueOnce({ ok: false }) // tier 3 error → strike 1
          .mockResolvedValueOnce({ ok: true, candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete' } })
          .mockResolvedValue({ ok: false }), // errors afterwards
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    await worker.tick(); // strike 1
    expect(worker.errorStrikes).toBe(1);

    await worker.tick(); // successful dispatch → strikes reset
    expect(worker.errorStrikes).toBe(0);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);

    // A fresh full idle period is required after the dispatch (AC5) before
    // the next dispatch attempt.
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS); // fresh idle run starts
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 480_000); // fresh threshold met
    await worker.tick(); // strike 1 (fresh — not a strike 2)
    expect(worker.errorStrikes).toBe(1);
    await worker.tick(); // strike 2
    expect(worker.paused).toBe(false);
    expect(worker.errorStrikes).toBe(2);

    await worker.tick(); // strike 3 → paused
    expect(worker.paused).toBe(true);
    // WL-0MTJPYM53003ORCV: per-strike logging — 1 (pre-dispatch strike) +
    // 3 (fresh strikes 1-3) = 4 recordError calls.
    expect(deps.recordError).toHaveBeenCalledTimes(4);
  });

  it('does not strike on a no-candidate outcome (CLI answered — healthy)', async () => {
    const { worker, deps } = makeErrorWorker({
      deps: {
        getNextItem: vi
          .fn()
          .mockResolvedValueOnce({ ok: false })
          .mockResolvedValueOnce({ ok: false }) // strike 1
          .mockResolvedValue({ ok: true, candidate: null }), // genuine empty backlog
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    await worker.tick(); // strike 1 → recordError logged
    expect(worker.errorStrikes).toBe(1);
    expect(deps.recordError).toHaveBeenCalledTimes(1);

    const result = await worker.tick(); // no-candidate → cooldown, strikes reset
    expect(result.dispatched).toBe(false);
    expect(worker.paused).toBe(true); // genuine empty backlog pauses the worker
    expect(worker.errorStrikes).toBe(0);
    // recordError was called for strike 1; no-candidate does NOT add a strike
    expect(deps.recordError).toHaveBeenCalledTimes(1);
  });

  // ── Per-strike logging (WL-0MTJPYM53003ORCV) ────────────────────────

  it('records a persistent error on EVERY strike (1, 2, and 3), not just strike 3', async () => {
    const { worker, deps } = makeErrorWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    await worker.tick(); // strike 1
    expect(worker.errorStrikes).toBe(1);
    expect(deps.recordError).toHaveBeenCalledTimes(1);

    await worker.tick(); // strike 2
    expect(worker.errorStrikes).toBe(2);
    expect(deps.recordError).toHaveBeenCalledTimes(2);

    await worker.tick(); // strike 3 → pause + log
    expect(worker.errorStrikes).toBe(0);
    expect(deps.recordError).toHaveBeenCalledTimes(3);
  });

  it('per-strike log entries carry attempt/probeContext/timeoutMs on every strike (WL-0MTJPYM53003ORCV)', async () => {
    const { worker, deps } = makeErrorWorker({
      deps: {
        // Carry a stderr-ish message so stderrExcerpt is populated from the
        // error string (fetcher.ts builds error from stderr||stdout||message).
        getNextItem: vi.fn().mockResolvedValue({ ok: false, error: 'SQLITE_BUSY: database is locked' }),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    await worker.tick(); // strike 1
    const event1 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(event1.cwd).toBe('/repo');
    expect(event1.attempt).toBe(1);
    expect(event1.probeContext).toBe('dispatch-cli');
    expect(event1.timeoutMs).toBe(10_000);
    expect(event1.stderrExcerpt).toBe('SQLITE_BUSY: database is locked');
    expect(Number.isNaN(Date.parse(event1.at))).toBe(false);

    await worker.tick(); // strike 2
    const event2 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(event2.attempt).toBe(2);
    expect(event2.probeContext).toBe('dispatch-cli');
    expect(event2.stderrExcerpt).toBe('SQLITE_BUSY: database is locked');

    await worker.tick(); // strike 3
    const event3 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[2][0];
    expect(event3.attempt).toBe(3);
    expect(event3.probeContext).toBe('dispatch-cli');
  });

  it('stderr excerpt is truncated to 200 chars with [truncated] marker (WL-0MTJPYM53003ORCV)', async () => {
    const longStderr = 'database is locked '.repeat(50); // > 200 chars
    const { worker, deps } = makeErrorWorker({
      deps: {
        getNextItem: vi.fn().mockResolvedValue({ ok: false, error: longStderr }),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    await worker.tick(); // strike 1
    const event = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(event.stderrExcerpt.length).toBeLessThanOrEqual(200 + '[truncated]'.length);
    expect(event.stderrExcerpt.endsWith('[truncated]')).toBe(true);
    expect(event.stderrExcerpt.length).toBe(200 + '[truncated]'.length);
  });

  it('probeContext is dispatch-cli for the legacy dispatch path (WL-0MTJPYM53003ORCV)', async () => {
    // The makeErrorWorker fixture runs in legacy (non-coordination) mode,
    // so all errors flow through the dispatch-cli path.
    const { worker, deps } = makeErrorWorker();
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);

    await worker.tick(); // strike 1
    const event1 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(event1.probeContext).toBe('dispatch-cli');

    await worker.tick(); // strike 2
    const event2 = (deps.recordError as ReturnType<typeof vi.fn>).mock.calls[1][0];
    expect(event2.probeContext).toBe('dispatch-cli');
  });
});

// ── Per-slot idle tracking (WL-0MSP28F5Z008DAUA, parent WL-0MSG7P9N8009PCKG) ──
// Test-first suite for same-slot idle tracking, deferred follow-up Q7 of
// WL-0MSF49FMW009M06K. The proxy feature LP-0MSG5TA7Y002GN39 serves per-slot
// details (`slots: [{slot_id, is_processing}]`) in GET /llama/local/status;
// when `downtimeRequiredFreeSlots` N < total slots, the worker must track idle
// duration PER SLOT IDENTITY so the SAME N slots are free for the full
// threshold — never any-N transient availability.
//
// The proxy (observability.py) serves `slot_id` as an INTEGER
// (`slot.get("id", i)`); `parseLlamaStatus` coerces numeric ids to strings
// and clamps negatives to 0 (WL-0MSVRMAWM007QNR5 — the Aug 15-16
// zero-dispatch regression fix). Regression tests mirror the live payload
// at parse level and end-to-end through the worker tick.

// ── parseLlamaStatus: optional per-slot fields (AC1/AC2) ───────────────

describe('parseLlamaStatus per-slot slots array', () => {
  const base = {
    llama_server_running: true,
    model_switch_in_progress: false,
    available_slots: 4,
    total_slots: 4,
  };

  it('exposes the slots array when the payload serves it', () => {
    const status = parseLlamaStatus({
      ...base,
      slots: [
        { slot_id: 'slot-1', is_processing: false },
        { slot_id: 'slot-2', is_processing: true },
      ],
    });
    expect(status).not.toBeNull();
    expect(status!.slots).toEqual([
      { slot_id: 'slot-1', is_processing: false },
      { slot_id: 'slot-2', is_processing: true },
    ]);
  });

  it('leaves slots undefined when the payload does not serve it (backward compatible)', () => {
    const status = parseLlamaStatus(base);
    expect(status).not.toBeNull();
    expect(status!.slots).toBeUndefined();
  });

  it('parses an empty slots array as valid (zero free slots — never dispatches)', () => {
    const status = parseLlamaStatus({ ...base, slots: [] });
    expect(status).not.toBeNull();
    expect(status!.slots).toEqual([]);
  });

  it('treats a non-array slots field as ambiguous → null (busy, fail-closed)', () => {
    expect(parseLlamaStatus({ ...base, slots: 'not-an-array' })).toBeNull();
    expect(parseLlamaStatus({ ...base, slots: { slot_id: 'x', is_processing: false } })).toBeNull();
  });

  it('treats an entry missing slot_id as malformed → null', () => {
    expect(parseLlamaStatus({ ...base, slots: [{ is_processing: false }] })).toBeNull();
  });

  it('treats an empty-string slot_id as malformed → null (zero-length guard preserved)', () => {
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: '', is_processing: false }] })).toBeNull();
  });

  it('coerces numeric slot_ids to strings (proxy contract: int, WL-0MSVRMAWM007QNR5)', () => {
    const status = parseLlamaStatus({
      ...base,
      slots: [
        { slot_id: 0, is_processing: false },
        { slot_id: 3, is_processing: true },
      ],
    });
    expect(status).not.toBeNull();
    expect(status!.slots).toEqual([
      { slot_id: '0', is_processing: false },
      { slot_id: '3', is_processing: true },
    ]);
  });

  it('clamps negative numeric slot_ids to 0 (WL-0MSVRMAWM007QNR5)', () => {
    const status = parseLlamaStatus({
      ...base,
      slots: [{ slot_id: -2, is_processing: false }],
    });
    expect(status).not.toBeNull();
    expect(status!.slots).toEqual([{ slot_id: '0', is_processing: false }]);
  });

  it('treats a non-finite or non-integer numeric slot_id as malformed → null (fail-closed)', () => {
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: Number.NaN, is_processing: false }] })).toBeNull();
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: Number.POSITIVE_INFINITY, is_processing: false }] })).toBeNull();
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: 1.5, is_processing: false }] })).toBeNull();
  });

  it('regression: parses the live proxy payload (integer slot_ids, WL-0MSVRMAWM007QNR5)', () => {
    // observability.py serves `"slot_id": slot.get("id", i)` — an integer —
    // per slot. Before the fix, parseLlamaStatus rejected the numeric
    // slot_id and every 30s poll failed closed to busy — the Aug 15-16
    // zero-dispatch regression. Mirror the live payload exactly.
    const livePayload = {
      llama_server_running: true,
      local_active_query: false,
      model_switch_in_progress: false,
      available_slots: 4,
      total_slots: 4,
      slots: [
        { slot_id: 0, is_processing: false },
        { slot_id: 1, is_processing: false },
        { slot_id: 2, is_processing: false },
        { slot_id: 3, is_processing: false },
      ],
    };
    const status = parseLlamaStatus(livePayload);
    expect(status).not.toBeNull();
    expect(status!.slots!.map((s) => s.slot_id)).toEqual(['0', '1', '2', '3']);
    // The coerced payload is a valid idle status for the default N=0 AND
    // for per-slot mode (0 < N < total) — dispatch can resume.
    expect(evaluateIdle(status!, 0)).toBe(true);
    expect(evaluateIdle(status!, 2)).toBe(true);
  });

  it('treats a non-boolean or missing is_processing as malformed → null', () => {
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: 'slot-1', is_processing: 'yes' }] })).toBeNull();
    expect(parseLlamaStatus({ ...base, slots: [{ slot_id: 'slot-1' }] })).toBeNull();
  });

  it('treats duplicate slot_ids as malformed → null', () => {
    expect(
      parseLlamaStatus({
        ...base,
        slots: [
          { slot_id: 'slot-1', is_processing: false },
          { slot_id: 'slot-1', is_processing: true },
        ],
      }),
    ).toBeNull();
  });
});

// ── Worker routing: per-slot mode vs fallback (WL-0MSG7P9N8009PCKG AC) ─
describe('downtime worker per-slot routing (createDowntimeWorker)', () => {
  function makePerSlotWorker(overrides: {
    requiredFreeSlots?: number;
    thresholdMs?: number;
    status?: unknown;
    deps?: Partial<DowntimeWorkerDeps>;
  } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: overrides.thresholdMs ?? DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: overrides.requiredFreeSlots ?? 2,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: 3_600_000,
    };
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(overrides.status ?? perSlotTwoFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete' },
      }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('routes to per-slot mode: dispatches with only N of total slots free (same slots, full threshold)', async () => {
    // perSlotTwoFree: 2 of 4 slots free. Legacy all-slots-free mode would
    // NEVER dispatch (available 2 < 4); per-slot mode dispatches after the
    // threshold because the SAME 2 slots have been free throughout.
    const { worker, deps, cfg } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    // idleSince is null because slots 3,4 are processing — the title bar
    // must show "busy", not "idle". Dispatch is unaffected (perSlotTracker
    // still counts the 2 free slots for spare-capacity dispatch).
    expect(worker.idleSince).toBeNull();

    vi.setSystemTime(start + cfg.thresholdMs - 1);
    const before = await worker.tick();
    expect(before.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  // ── Shipped-geometry regression (WL-0MX4TH1IZ002M5DU) ──────────────
  // N=2 is now a PARAMETERISED fixture: the shipped pool was N=2 from
  // 2026-10-17 to 2026-12-22 and has been N=4 since (llm-manager
  // `LP-0MXXWGOKK004NA6U`), where the resolved default is 2-of-4 (the
  // configured ceiling 2 binding below N−1=3). The spare-capacity dispatch
  // must fire with ONE of two slots free at the N=2 fixture: with the
  // pre-fix literal default (2 required) `requiredFreeSlots < total_slots`
  // is `2 < 2` = false, so the tick falls back to all-slots-free and
  // spare-capacity dispatch is inert. This test therefore encodes the
  // DECIDED behaviour (N-1 -> 1-of-2 at N=2); committed red (as `it.fails`)
  // by WL-0MX4ZFPYV000OSGR and flipped to a real pass here, where the
  // default is resolved as `min(configured, total_slots - 1)`
  // (WL-0MX4ZFUPI004W6OW).
  it('regression (WL-0MX4TH1IZ002M5DU): the N=2 parameterised fixture pool dispatches with 1 of 2 slots continuously free', async () => {
    const oneOfTwo = {
      llama_server_running: true,
      local_active_query: true,
      model_switch_in_progress: false,
      local_lease_active: true,
      available_slots: 1,
      total_slots: 2,
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: false },
      ],
    };
    const { worker, deps, cfg } = makePerSlotWorker({
      requiredFreeSlots: DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
      status: oneOfTwo,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // slot-2 free -> per-slot idle run starts
    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('records the RESOLVED branch on polled decision entries at the shipped N=4 pool (WL-0MX4TH1IZ002M5DU AC5)', async () => {
    // Every polled decision entry names `requiredFreeSlots` (the resolved
    // requirement, 2-of-4 at the shipped N=4 — the configured ceiling 2
    // binding below N−1=3), the live `totalSlots` and the per-slot
    // `thresholdMetCount`, so the branch the tick took is answerable from
    // `.worklog/downtime-*.log` alone.
    const saturatedFourSlots = {
      llama_server_running: true,
      local_active_query: true,
      model_switch_in_progress: false,
      local_lease_active: true,
      available_slots: 0,
      total_slots: 4,
      capacity_hint: 'saturated',
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: true },
        { slot_id: 'slot-3', is_processing: true },
        { slot_id: 'slot-4', is_processing: true },
      ],
    };
    const recorded: Array<Record<string, unknown>> = [];
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(saturatedFourSlots));
    const worker = createDowntimeWorker({
      poller: createDowntimePoller('http://proxy:8000', fetcher),
      deps: makeDeps({
        recordDecision: vi.fn().mockImplementation(async (entry: Record<string, unknown>) => {
          recorded.push(entry);
        }),
      }),
      config: () => ({
        enabled: true,
        thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
        requiredFreeSlots: DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      }),
    });
    await worker.tick();
    const entry = recorded.find((e) => e.reason === 'capacity-saturated');
    expect(entry).toMatchObject({
      requiredFreeSlots: 2, // resolved 2-of-4: ceiling 2 binds below N−1=3
      totalSlots: 4,
      thresholdMetCount: 0,
    });
  });

  it('records the RESOLVED branch at the N=2 parameterised fixture pool (1-of-2) (WL-0MX4TH1IZ002M5DU AC5)', async () => {
    // The same decision-entry evidence at the N=2 fixture geometry: the
    // resolved requirement there is 1-of-2 (N−1 binding).
    const saturatedTwoSlots = {
      llama_server_running: true,
      local_active_query: true,
      model_switch_in_progress: false,
      local_lease_active: true,
      available_slots: 0,
      total_slots: 2,
      capacity_hint: 'saturated',
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: true },
      ],
    };
    const recorded: Array<Record<string, unknown>> = [];
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(saturatedTwoSlots));
    const worker = createDowntimeWorker({
      poller: createDowntimePoller('http://proxy:8000', fetcher),
      deps: makeDeps({
        recordDecision: vi.fn().mockImplementation(async (entry: Record<string, unknown>) => {
          recorded.push(entry);
        }),
      }),
      config: () => ({
        enabled: true,
        thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
        requiredFreeSlots: DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      }),
    });
    await worker.tick();
    const entry = recorded.find((e) => e.reason === 'capacity-saturated');
    expect(entry).toMatchObject({
      requiredFreeSlots: 1,
      totalSlots: 2,
      thresholdMetCount: 0,
    });
  });

  it('AC1 spare-capacity: 3 slots/1 busy with the operator session active (query+lease) still dispatches into the 2 free slots', async () => {
    // parent ACL1: 2 of 3 slots continuously free for the full threshold →
    // dispatch fires even though 1 slot is occupied by an active
    // (query + lease) session — exactly the operator working in the TUI
    // while the downtime worker uses the spare capacity.
    const operatorSessionPayload = {
      llama_server_running: true,
      local_active_query: true,
      model_switch_in_progress: false,
      local_lease_active: true,
      available_slots: 2,
      total_slots: 3,
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: false },
        { slot_id: 'slot-3', is_processing: false },
      ],
    };
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({
      requiredFreeSlots: 2,
      status: operatorSessionPayload,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // 2 free → per-slot idle run starts
    // idleSince is null because slot-1 is processing — title bar shows
    // "busy" even though dispatch fires into free slots.
    expect(worker.idleSince).toBeNull();

    vi.setSystemTime(start + cfg.thresholdMs - 1);
    const before = await worker.tick();
    expect(before.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true); // dispatch into the 2 free slots
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    expect(fetcher).toHaveBeenCalled();
  });

  it('AC2 spare-capacity: a mid-query (processing) busy slot does NOT reset the free slots\' timers', async () => {
    // parent AC2: with N free of total in per-slot mode, idle is evaluated
    // from the free slots only. A processing slot 1 does not reset slot-2 /
    // slot-3 timers — dispatch still fires once the free slots have been
    // continuously free for the full threshold (the busy slot is the
    // operator's own mid-query session).
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // perSlotTwoFree (slot-1, slot-2 free) → timers start

    // slot-1 goes mid-query while slot-2 stays free; the global query signal
    // also fires. Spare-capacity relaxation: only slot-1's timer resets.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotTwoFree));
    vi.setSystemTime(start + cfg.thresholdMs - 10_000);
    const mid = await worker.tick();
    expect(mid.idle).toBe(true); // free count still ≥ N=2 (slot-1 busy)

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true); // slot-2 ran the full threshold
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('AC3 per-item tier minimums flow from the poll: 1 free slot skips a PARENT audit, plan dispatches (worker end-to-end)', async () => {
    // N=1 with a single free slot: the idle gate is satisfied (1 ≥ N). The
    // audit tier's minimum is per-CANDIDATE (parent WL-0MSORQ8Y4004YT63 C3):
    // at 1 free slot the candidate is consulted and scope-classified, and a
    // parent (the fixture default) still needs ≥2 slots — so it is skipped
    // and the plan pane dispatches instead.
    const oneFreePayload = {
      llama_server_running: true,
      model_switch_in_progress: false,
      local_lease_active: true,
      available_slots: 1,
      total_slots: 3,
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: true },
        { slot_id: 'slot-3', is_processing: false },
      ],
    };
    const { worker, deps, cfg } = makePerSlotWorker({
      requiredFreeSlots: 1,
      status: oneFreePayload,
      deps: {
        getNextAuditCandidate: vi.fn().mockResolvedValue({
          ok: true,
          candidate: { id: 'WL-AUD', title: 'Audit me', stage: 'audit' },
        }),
        getNextItem: vi.fn().mockResolvedValue({
          ok: true,
          candidate: { id: 'WL-PLAN', title: 'Prep task', stage: 'intake_complete', status: 'open' },
        }),
      },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // 1 free slot ≥ N=1 → per-slot idle run starts
    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();

    // The worker saw freeSlots=1: the parent audit candidate was consulted,
    // classified parent, and skipped — the plan pane dispatched.
    expect(deps.getNextAuditCandidate).toHaveBeenCalledTimes(1);
    expect(deps.getAuditCandidateScope).toHaveBeenCalledWith('WL-AUD', expect.any(String));
    expect(at.dispatched).toBe(true);
    expect((deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain('/skill:plan WL-PLAN');
  });

  it('regression: a live proxy payload (integer slot_ids) idles and dispatches (WL-0MSVRMAWM007QNR5)', async () => {
    // observability.py serves `"slot_id": slot.get("id", i)` — an integer —
    // for each slot. Before the fix, parseLlamaStatus rejected the numeric
    // slot_id, so every poll failed closed to busy and the worker never
    // dispatched (the Aug 15-16 zero-dispatch regression). This mirrors the
    // live payload end-to-end: poll → parse → idle run → threshold → dispatch.
    const livePayload = {
      llama_server_running: true,
      local_active_query: false,
      model_switch_in_progress: false,
      available_slots: 4,
      total_slots: 4,
      slots: [
        { slot_id: 0, is_processing: false },
        { slot_id: 1, is_processing: false },
        { slot_id: 2, is_processing: false },
        { slot_id: 3, is_processing: false },
      ],
    };
    const { worker, deps, cfg } = makePerSlotWorker({ status: livePayload });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince ?? null).not.toBeNull(); // idle run starts

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('a slot starting processing resets only its own timer: other slots keep their run and can dispatch', async () => {
    // N=1. slot-1 goes processing at +10s while slot-2 stays free. The poll
    // stays per-slot idle (free count 3 ≥ 1), slot-2's timer continues, and
    // dispatch fires at the original threshold — not delayed by slot-1.
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({ requiredFreeSlots: 1 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // all 4 free → timers start

    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotOneProcessing));
    vi.setSystemTime(start + 10_000);
    const mid = await worker.tick();
    expect(mid.idle).toBe(true); // free count 3 ≥ N=1 → still idle

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('a processing slot that must count toward N delays dispatch by its own fresh run', async () => {
    // Per-slot mode with 4 slots, N=2: slot-1 is processing from +10s to
    // +20s while slot-2 stays free. slot-1's OWN timer resets, so dispatch
    // cannot fire at the original threshold (only slot-2 has a full
    // continuous run); it fires only after slot-1's fresh run completes.
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // slot-1, slot-2 free → their timers start

    const fourSlots = (s1: boolean): LlamaStatus => ({
      ...perSlotAllFree,
      available_slots: (s1 ? 0 : 1) + 1, // slot-2 free + slot-1 free
      total_slots: 4,
      slots: [
        { slot_id: 'slot-1', is_processing: s1 },
        { slot_id: 'slot-2', is_processing: false },
        { slot_id: 'slot-3', is_processing: true },
        { slot_id: 'slot-4', is_processing: true },
      ],
    });
    fetcher.mockResolvedValueOnce(jsonResponseFixture(fourSlots(true)));
    vi.setSystemTime(start + 10_000);
    await worker.tick(); // slot-1 processing → its own timer resets

    fetcher.mockResolvedValueOnce(jsonResponseFixture(fourSlots(false)));
    vi.setSystemTime(start + 20_000);
    await worker.tick(); // slot-1 free again → restarts its run

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(false); // only slot-2 has a full continuous run

    vi.setSystemTime(start + 20_000 + cfg.thresholdMs);
    const after = await worker.tick();
    expect(after.dispatched).toBe(true); // slot-1 completed its fresh run
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('a global busy poll resets ALL per-slot timers (fresh full idle period required)', async () => {
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // all free → timers start

    // model_switch_in_progress is a GLOBAL gate in per-slot mode (spare-
    // capacity relaxation, parent WL-0MT32F90V008UAD2 AC2) — it resets
    // every slot timer. A per-slot query/lease signal is NOT global
    // anymore and is covered by the dedicated spare-capacity tests.
    fetcher.mockResolvedValueOnce(jsonResponseFixture({ ...perSlotAllFree, model_switch_in_progress: true }));
    vi.setSystemTime(start + 10_000);
    await worker.tick(); // global busy → every slot timer reset

    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + 20_000);
    await worker.tick(); // free again → timers restart at +20s

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(false); // no slot has a full run since +20s

    vi.setSystemTime(start + 20_000 + cfg.thresholdMs);
    const after = await worker.tick();
    expect(after.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('an ambiguous poll (null status) resets ALL per-slot timers (fail-closed)', async () => {
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // all free → timers start

    fetcher.mockResolvedValueOnce(jsonResponseFixture(null));
    vi.setSystemTime(start + 10_000);
    await worker.tick(); // ambiguous → busy → every slot timer reset

    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + 20_000);
    await worker.tick(); // free again → timers restart at +20s

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(false);

    vi.setSystemTime(start + 20_000 + cfg.thresholdMs);
    const after = await worker.tick();
    expect(after.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('without usable per-slot data, fails closed (never dispatches on any-N availability)', async () => {
    // No usable per-slot detail + 0 < N < total: the worker fails closed
    // (WL-0MUXVPXAZ005RESW) — never dispatching on the untrusted count —
    // and records the distinct `slots-unavailable` reason.
    const { worker, deps, cfg, fetcher } = makePerSlotWorker({
      requiredFreeSlots: 2,
      status: { ...idleAllSlotsFree, slots: undefined, available_slots: 4 },
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    const first = await worker.tick();
    expect(first.idle).toBe(false);
    expect(worker.blockReason).toBe('no-slots');

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalled(); // still polling — just never dispatching
  });

  it('with per-slot data but N=0, falls back to all-slots-free (per-slot mode only when 0 < N < total)', async () => {
    // Slots are present but N=0 (all slots): per-slot mode is NOT active —
    // all-slots-free applies, so 2 of 4 free is busy and never dispatches.
    const { worker, deps, cfg } = makePerSlotWorker({
      requiredFreeSlots: 0,
      status: perSlotTwoFree,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    const first = await worker.tick();
    expect(first.idle).toBe(false);

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  // ── Title bar idle display (parent WL-0MT65T14L002HTWB) ────────────
  // The global idle tracker (`worker.idleSince`) drives the title bar
  // `[⏳ downtime idle Xs]` indicator. In per-slot mode the relaxed
  // per-slot global gate deliberately ignores query/busy signals for
  // DISPATCH; the DISPLAY must still reflect actual per-slot activity.
  // idleSince (the display signal) is null whenever ANY slot is
  // processing — the title bar shows `[downtime busy]` — while dispatch
  // into free slots is unaffected.

  it('display: title bar shows busy when ANY slot is processing (incl. the operator\'s)', async () => {
    // perSlotTwoFree: slots 3,4 processing. The title-bar display must show
    // "busy" (idleSince null) even though the per-slot dispatch gate (2
    // free slots) is satisfied.
    const { worker, cfg } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince).toBeNull(); // → `[downtime busy]` in the title bar

    // Even after the dispatch threshold elapses, the display stays busy
    // while a slot is processing (dispatch itself fires per usual).
    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true); // dispatch still fires (spare capacity)
    expect(worker.idleSince).toBeNull(); // display never flips to idle mid-query
  });

  it('display: title bar shows idle ONLY when every slot is free', async () => {
    // perSlotAllFree: all 4 slots free — no active processing anywhere, so
    // the display can honestly show the idle counter.
    const { worker, fetcher, cfg } = makePerSlotWorker({
      requiredFreeSlots: 2,
      status: perSlotAllFree,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince).toBe(start); // → `[⏳ downtime idle 0:00]`

    // Keep the status for the second tick (default is perSlotTwoFree which
    // has processing slots). Check BELOW the dispatch threshold so the tick
    // does not dispatch (which would reset idleSince by design).
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + cfg.thresholdMs - 10_000);
    await worker.tick();
    expect(worker.idleSince).toBe(start); // run start stays fixed while free
  });

  it('display: a slot starting processing resets the idle counter; freeing it restarts a fresh run', async () => {
    // Demonstrates that the display (idleSince) tracks actual per-slot
    // processing state — completely independent of dispatch logic.
    const { worker, fetcher, cfg } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // perSlotTwoFree: slots 3,4 processing → display busy
    expect(worker.idleSince).toBeNull();

    // All slots free → the idle counter starts.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + 10_000);
    await worker.tick();
    expect(worker.idleSince).toBe(start + 10_000); // → `[⏳ downtime idle 0:00]`

    // slot-1 goes processing → display flips back to busy.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotOneProcessing));
    vi.setSystemTime(start + 20_000);
    await worker.tick();
    expect(worker.idleSince).toBeNull(); // → `[downtime busy]`

    // Free slots (3) ≥ N=2 and their timers (since +10s) exceed threshold.
    // Dispatch fires into the 3 free slots while display shows busy.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotOneProcessing));
    vi.setSystemTime(start + 20_000 + cfg.thresholdMs);
    const at = await worker.tick();
    expect(worker.idleSince).toBeNull(); // display stays busy (slot still processing)
    expect(at.dispatched).toBe(true); // dispatch fires (3 ≥ 2 free)
  });

  it('display: transition back to all-free after processing restarts the idle counter', async () => {
    // After a busy period, the display should start counting again once
    // all slots are free.
    const { worker, fetcher } = makePerSlotWorker({ requiredFreeSlots: 2 });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // perSlotTwoFree: slots 3,4 processing → busy
    expect(worker.idleSince).toBeNull();

    // All slots free → idle counter starts at current time.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + 10_000);
    await worker.tick();
    expect(worker.idleSince).toBe(start + 10_000);

    // slot-1 goes processing → display resets to busy.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotOneProcessing));
    vi.setSystemTime(start + 20_000);
    await worker.tick();
    expect(worker.idleSince).toBeNull();

    // All slots free again → display should now count from +20s.
    fetcher.mockResolvedValueOnce(jsonResponseFixture(perSlotAllFree));
    vi.setSystemTime(start + 30_000);
    await worker.tick();
    expect(worker.idleSince).toBe(start + 30_000); // fresh count from +30s
  });

  it('display: global busy (server down / model switch) also resets idleSince to busy', async () => {
    const { worker, fetcher } = makePerSlotWorker({
      requiredFreeSlots: 2,
      status: perSlotAllFree,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    expect(worker.idleSince).toBe(start);

    // model_switch_in_progress is a GLOBAL gate — display shows busy.
    fetcher.mockResolvedValueOnce(
      jsonResponseFixture({ ...perSlotAllFree, model_switch_in_progress: true }),
    );
    vi.setSystemTime(start + 10_000);
    await worker.tick();
    expect(worker.idleSince).toBeNull(); // → `[downtime busy]`
  });
});

// ── Rotation-aware selection (WL-0MSSRED76008LGB6 / WL-0MSW6CKBY007RB7O) ──

describe('selectWithRotation (round-robin tie-break)', () => {
  const mk = (id: string, priority: string, sortIndex: number) => ({
    id, priority, sortIndex,
  });

  it('empty list → null', () => {
    expect(selectWithRotation([])).toBeNull();
  });

  it('single candidate → that candidate (no rotation)', () => {
    const c = mk('a', 'high', 1);
    expect(selectWithRotation([c])?.id).toBe('a');
  });

  it('no registry → first by sortIndex (fail-open pre-rotation behaviour)', () => {
    const items = [mk('a', 'high', 2), mk('b', 'high', 1)];
    expect(selectWithRotation(items)?.id).toBe('b'); // lowest sortIndex
  });

  it('candidates without priority → first by sortIndex (fail-open)', () => {
    const items = [{ id: 'x', sortIndex: 5 }, { id: 'y', sortIndex: 3 }];
    expect(selectWithRotation(items)?.id).toBe('y');
  });

  it('rotates through tied top-priority group, skipping lower priority', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-worker-rotation', rng: () => 0.5 });
    const items = [
      mk('low1', 'low', 10),
      mk('high1', 'high', 1),
      mk('high2', 'high', 2),
      mk('medium1', 'medium', 5),
    ];
    // Cursor starts at 0 → selects high1; advances to 1 → high2; then back to high1
    expect(selectWithRotation(items, registry)?.id).toBe('high1');
    expect(selectWithRotation(items, registry)?.id).toBe('high2');
    expect(selectWithRotation(items, registry)?.id).toBe('high1');
  });

  it('single-member top group → no rotation (higher priority still wins)', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-worker-single', rng: () => 0.5 });
    const items = [mk('crit1', 'critical', 1), mk('high1', 'high', 2), mk('high2', 'high', 3)];
    // critical group has 1 member → always crit1, regardless of cursor
    expect(selectWithRotation(items, registry)?.id).toBe('crit1');
    expect(selectWithRotation(items, registry)?.id).toBe('crit1');
  });

  it('priority-first preserved: lower-priority candidate never selected while higher tier has members', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-worker-priority', rng: () => 0.5 });
    const items = [
      mk('med1', 'medium', 10),
      mk('med2', 'medium', 11),
      mk('low1', 'low', 20),
    ];
    // Only medium group has members → rotation within medium only
    expect(selectWithRotation(items, registry)?.id).toBe('med1');
    expect(selectWithRotation(items, registry)?.id).toBe('med2');
    expect(selectWithRotation(items, registry)?.id).toBe('med1');
  });
});

describe('rotation-aware selection wired into tiers', () => {
  it('selectImplementCandidate rotates within tied priority when registry given', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-implement', rng: () => 0.5 });
    const candidates: ImplementCandidate[] = [
      { id: 'A', title: 'A', status: 'open', priority: 'high', sortIndex: 1, risk: 'low', effort: 'small' },
      { id: 'B', title: 'B', status: 'open', priority: 'high', sortIndex: 2, risk: 'low', effort: 'small' },
    ];
    expect(selectImplementCandidate(candidates, undefined, registry)?.id).toBe('A');
    expect(selectImplementCandidate(candidates, undefined, registry)?.id).toBe('B');
    expect(selectImplementCandidate(candidates, undefined, registry)?.id).toBe('A');
  });

  it('selectNextCandidate rotates within tied priority when registry given', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-next', rng: () => 0.5 });
    const candidates: DowntimeCandidate[] = [
      { id: 'X', title: 'X', stage: 'plan', status: 'open', priority: 'high', sortIndex: 1 },
      { id: 'Y', title: 'Y', stage: 'plan', status: 'open', priority: 'high', sortIndex: 2 },
    ];
    expect(selectNextCandidate(candidates, undefined, registry)?.id).toBe('X');
    expect(selectNextCandidate(candidates, undefined, registry)?.id).toBe('Y');
  });

  it('selectAuditCandidate rotates within tied priority when registry given', () => {
        const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-audit', rng: () => 0.5 });
    const now = Date.now();
    const candidates: AuditCandidate[] = [
      { id: 'P', title: 'P', priority: 'high', sortIndex: 1, updatedAt: new Date(now).toISOString() },
      { id: 'Q', title: 'Q', priority: 'high', sortIndex: 2, updatedAt: new Date(now).toISOString() },
    ];
    expect(selectAuditCandidate(candidates, now, undefined, registry)?.id).toBe('P');
    expect(selectAuditCandidate(candidates, now, undefined, registry)?.id).toBe('Q');
  });
});

// ── Probe jitter (WL-0MSSRED76008LGB6 / WL-0MSW6DEI9005XH8Q) ──────────

describe('worker probe jitter (jitterPollIntervalMs)', () => {
  it('returns jittered interval within ±50% when a registry is provided', () => {
    const registry = createRoundRobinRegistry({ worklogDir: '/tmp/rr-jitter-deps', rng: () => 0.75 });
    const { worker } = (() => {
      const cfg = {
        enabled: true,
        thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
        requiredFreeSlots: 0,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      };
      const w = createDowntimeWorker({
        poller: createDowntimePoller('http://proxy:8000'),
        deps: makeDeps(),
        registry,
        config: () => ({ ...cfg }),
      });
      return { worker: w };
    })();
    // rng 0.75 → factor 1.25 → 10_000 * 1.25 = 12_500
    expect(worker.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS)).toBe(12_500);
  });

  it('returns the static interval when no registry is provided (fail-open)', () => {
    const { worker } = (() => {
      const cfg = {
        enabled: true,
        thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
        requiredFreeSlots: 0,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      };
      const w = createDowntimeWorker({
        poller: createDowntimePoller('http://proxy:8000'),
        deps: makeDeps(),
        config: () => ({ ...cfg }),
      });
      return { worker: w };
    })();
    expect(worker.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS)).toBe(10_000);
  });

  it('two workers with different RNG produce different jitter values', () => {
    const r1 = createRoundRobinRegistry({ worklogDir: '/tmp/rr-jitter-a', rng: () => 0.1 });
    const r2 = createRoundRobinRegistry({ worklogDir: '/tmp/rr-jitter-b', rng: () => 0.9 });
    const mk = (registry: typeof r1) => createDowntimeWorker({
      poller: createDowntimePoller('http://proxy:8000'),
      deps: makeDeps(),
      registry,
      config: () => ({ enabled: true, thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS, requiredFreeSlots: 0, model: 'plan', cwd: '/repo', noCandidateCooldownMs: 3_600_000 }),
    });
    const w1 = mk(r1);
    const w2 = mk(r2);
    // rng 0.1 → 0.6× = 6_000; rng 0.9 → 1.4× = 14_000
    expect(w1.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS)).toBe(6_000);
    expect(w2.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS)).toBe(14_000);
    expect(w1.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS)).not.toBe(w2.jitterPollIntervalMs(DEFAULT_DOWNTIME_POLL_INTERVAL_MS));
  });
});

// ── Audit-batch worker loop: cap / depth-drop / non-audit reset ──────
//
// Test-first specs for the worker-loop half of the depth-aware audit batch
// (parent WL-0MVEDM8OT007WDRS AC1/AC2/AC6e):
//
//  - AC6e: the batch CAP ends the batch and restores single-dispatch
//    behaviour (a fresh full idle period is required for the next audit);
//  - AC6e: a DEPTH DROP below `browseItemCount` ends the batch — the next
//    audit is a normal single dispatch (no continuation token);
//  - AC5 (regression pin): the conditional idle reset is scoped to AUDIT
//    dispatches — every non-audit dispatch keeps today's full reset.
//
// The worker owns the continuation budget: it passes `auditBatchRemaining`
// to the dispatcher, records an `audit-batch-continue` decision (with
// `auditBatchDepth` / `auditBatchCap` / `auditBatchRemaining` metadata) for
// each continuation, and defers the tracker reset only while the outcome
// reports `kind: 'audit'` with batch budget remaining.
//
// RED WITNESS. See `downtime-worker.audit-tier.test.ts` for the shared
// `it.fails` convention; implementation child WL-0MVFE1BTB0084T17 flips the
// `it.fails` bodies to `it`.
describe('audit-batch worker loop (parent AC6e)', () => {
  const tmp = createTempDirTracker();
  afterEach(() => tmp.cleanup());

  /** A root completed/in_review item with no fresh audit (audit-eligible). */
  const auditItem = (id: string, sortIndex = 0): DowntimeHerdrItem => ({
    id,
    title: `Audit ${id}`,
    status: 'completed',
    stage: 'in_review',
    updatedAt: ago(60_000),
    sortIndex,
  });

  it('AC6e: the cap ends the batch and restores single-dispatch behaviour', async () => {
    vi.useFakeTimers();
    try {
      const cwd = tmp.make('herdr-audit-batch-cap-');
      const markers: Array<Record<string, unknown>> = [];
      const recordDecision = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        getHerdrListHead: vi
          .fn()
          .mockResolvedValue({
            ok: true,
            items: [auditItem('WL-AUD-1', 0), auditItem('WL-AUD-2', 1), auditItem('WL-AUD-3', 2)],
          }),
        // Persist a success marker so the next tick's dispatched-marker
        // exclusion selects a DISTINCT target (mirrors the real dep).
        recordDispatch: vi.fn(async (event) => {
          markers.push(event as unknown as Record<string, unknown>);
          writeDowntimeLog(cwd, markers);
          return true;
        }),
        recordDecision,
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 2,
          auditBatchMax: 2, // cap = 2 sequential audits per window
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick();
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const first = await worker.tick();
      expect(first.dispatched).toBe(true);
      // The post-dispatch reset is DEFERRED for a batch continuation.
      expect(worker.idleSince).not.toBeNull();

      // Continuation #1 inside the SAME continuous idle window.
      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      const second = await worker.tick();
      expect(second.dispatched).toBe(true);

      // Two distinct audits, cap reached -> the batch ends and the reset
      // is restored (a fresh full idle period is required from now on).
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(2);
      const prompts = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls.map(
        (call) => call[0] as string,
      );
      expect(prompts[0]).toContain('WL-AUD-1');
      expect(prompts[1]).toContain('WL-AUD-2');
      expect(worker.idleSince).toBeNull();

      // Continuation decisions are observable in the decision log.
      const batchDecisions = recordDecision.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((entry) => entry.reason === 'audit-batch-continue');
      expect(batchDecisions.length).toBeGreaterThan(0);
      expect(batchDecisions[0].auditBatchDepth).toBe(3);
      expect(batchDecisions[0].auditBatchCap).toBe(2);
      expect(typeof batchDecisions[0].auditBatchRemaining).toBe('number');

      // Cap exhausted: the next tick inside the old window cannot dispatch.
      vi.setSystemTime(
        start +
          DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS +
          2 * DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      const third = await worker.tick();
      expect(third.dispatched).toBe(false);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('AC6e: a depth drop below browseItemCount ends the batch (normal single dispatch)', async () => {
    const getHerdrListHead = vi
      .fn()
      // Deep enough to start a batch (depth 2 >= browseItemCount 2).
      .mockResolvedValueOnce({ ok: true, items: [auditItem('WL-AUD-1'), auditItem('WL-AUD-2', 1)] })
      // Depth dropped to 1 (< 2): the batch is over; the candidate is a
      // NORMAL single dispatch again.
      .mockResolvedValueOnce({ ok: true, items: [auditItem('WL-AUD-2', 1)] });
    const deps = makeDeps({ getHerdrListHead });

    const first = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 2,
      auditBatchMax: 5,
    });
    expect(first.dispatched).toBe(true);
    expect(first.auditBatch?.active).toBe(true);
    expect(first.auditBatch?.remaining).toBe(4);

    const dropped = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 2,
      auditBatchMax: 5,
      auditBatchRemaining: 4, // a continuation was pending
    });
    expect(dropped.dispatched).toBe(true);
    expect(dropped.candidate?.id).toBe('WL-AUD-2');
    // The batch ended: this is a normal single dispatch, not a continuation.
    expect(dropped.auditBatch?.active).toBe(false);
    expect(dropped.auditBatch?.remaining).toBe(0);
  });

  it('AC5 regression: a NON-audit dispatch still resets the idle tracker (batch off for other kinds)', async () => {
    vi.useFakeTimers();
    try {
      const deps = makeDeps({
        getNextItem: vi.fn().mockResolvedValue({
          ok: true,
          candidate: { id: 'WL-PLAN', title: 'Plan me', stage: 'intake_complete', status: 'open' },
        }),
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd: '/repo',
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 2,
          auditBatchMax: 3,
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick();
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const first = await worker.tick();
      expect(first.dispatched).toBe(true);
      // Non-audit kinds never engage the batch: today's full reset stands.
      expect(worker.idleSince).toBeNull();

      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      const second = await worker.tick();
      expect(second.dispatched).toBe(false);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  // ── AC5 observability: blocked continuations, batch end, header ─────

  it('AC5: a HELD continuation reuses the existing token and carries batch metadata', async () => {
    vi.useFakeTimers();
    try {
      const cwd = tmp.make('herdr-audit-batch-held-');
      const markers: Array<Record<string, unknown>> = [];
      // The first dispatch sees no active audit; the continuation is blocked
      // by the HOST-WIDE budget (the previous audit is still running).
      const getActiveAudit = vi
        .fn()
        .mockResolvedValueOnce({ ok: true, active: false })
        .mockResolvedValue({ ok: true, active: true, source: 'host-wide' });
      const recordDecision = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        getHerdrListHead: vi.fn().mockResolvedValue({
          ok: true,
          items: [auditItem('WL-AUD-1', 0), auditItem('WL-AUD-2', 1), auditItem('WL-AUD-3', 2)],
        }),
        getActiveAudit,
        recordDispatch: vi.fn(async (event) => {
          markers.push(event as unknown as Record<string, unknown>);
          writeDowntimeLog(cwd, markers);
          return true;
        }),
        recordDecision,
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 2,
          auditBatchMax: 3,
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick();
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const first = await worker.tick();
      expect(first.dispatched).toBe(true);
      // Batch armed: depth 3 >= browseItemCount 2, cap 3 -> remaining 2.

      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      const held = await worker.tick();
      expect(held.dispatched).toBe(false);

      const heldDecisions = recordDecision.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((entry) => entry.reason === 'host-budget-audit');
      expect(heldDecisions).toHaveLength(1);
      // The unified `host-budget-audit` token is reported; the batch metadata
      // is additive.
      expect(heldDecisions[0]).toMatchObject({
        reason: 'host-budget-audit',
        auditBatchDepth: 3,
        auditBatchCap: 3,
        auditBatchRemaining: 2,
      });
      expect(heldDecisions[0].freeSlots).toBe(4);
      expect(heldDecisions[0].totalSlots).toBe(4);
      expect(heldDecisions[0].ownerPresent).toBe(false);
      // A refusal still drives the header blocking token (the unified
      // `host-budget-audit` reason maps to `budget-audit`).
      expect(worker.blockReason).toBe('budget-audit');
      // A refusal is the signal: no extra `audit-batch-end` line for it.
      const endDecisions = recordDecision.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((entry) => entry.reason === 'audit-batch-end');
      expect(endDecisions).toHaveLength(0);

      // Rate limiting is unchanged: the same refusal inside the window is
      // suppressed (the batch already ended, so no metadata is re-attached).
      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + 2 * DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      await worker.tick();
      const heldAfter = recordDecision.mock.calls
        .map((call) => call[0] as Record<string, unknown>)
        .filter((entry) => entry.reason === 'host-budget-audit');
      expect(heldAfter).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('AC5: reaching the cap records audit-batch-continue then one audit-batch-end (cap)', async () => {
    vi.useFakeTimers();
    try {
      const cwd = tmp.make('herdr-audit-batch-end-cap-');
      const markers: Array<Record<string, unknown>> = [];
      const recordDecision = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        getHerdrListHead: vi.fn().mockResolvedValue({
          ok: true,
          items: [auditItem('WL-AUD-1', 0), auditItem('WL-AUD-2', 1)],
        }),
        recordDispatch: vi.fn(async (event) => {
          markers.push(event as unknown as Record<string, unknown>);
          writeDowntimeLog(cwd, markers);
          return true;
        }),
        recordDecision,
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 2,
          auditBatchMax: 2,
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick();
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      expect((await worker.tick()).dispatched).toBe(true); // arms: remaining 1

      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      const second = await worker.tick();
      expect(second.dispatched).toBe(true); // consumes the last continuation

      const decisions = recordDecision.mock.calls.map(
        (call) => call[0] as Record<string, unknown>,
      );
      const continues = decisions.filter((entry) => entry.reason === 'audit-batch-continue');
      expect(continues).toHaveLength(1);
      expect(continues[0]).toMatchObject({
        auditBatchDepth: 2,
        auditBatchCap: 2,
        auditBatchRemaining: 0,
      });
      const ends = decisions.filter((entry) => entry.reason === 'audit-batch-end');
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({
        auditBatchDepth: 2,
        auditBatchCap: 2,
        auditBatchRemaining: 0,
        auditBatchEndReason: 'cap',
      });
      // Batch observability tokens are NOT refusals: the header stays clear.
      expect(worker.blockReason).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('AC5: a depth drop ends the batch with audit-batch-end (depth) and no continue token', async () => {
    vi.useFakeTimers();
    try {
      const cwd = tmp.make('herdr-audit-batch-end-depth-');
      const markers: Array<Record<string, unknown>> = [];
      const recordDecision = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        getHerdrListHead: vi
          .fn()
          // Depth 2 (>= browseItemCount 2) arms the batch…
          .mockResolvedValueOnce({
            ok: true,
            items: [auditItem('WL-AUD-1', 0), auditItem('WL-AUD-2', 1)],
          })
          // …depth drops to 1 for the continuation tick.
          .mockResolvedValue({ ok: true, items: [auditItem('WL-AUD-2', 0)] }),
        recordDispatch: vi.fn(async (event) => {
          markers.push(event as unknown as Record<string, unknown>);
          writeDowntimeLog(cwd, markers);
          return true;
        }),
        recordDecision,
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 2,
          auditBatchMax: 2,
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick();
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      expect((await worker.tick()).dispatched).toBe(true); // arms

      vi.setSystemTime(
        start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
      );
      // The second item still dispatches, but as a NORMAL single dispatch
      // (the batch is over: depth < threshold) — never a continuation.
      expect((await worker.tick()).dispatched).toBe(true);

      const decisions = recordDecision.mock.calls.map(
        (call) => call[0] as Record<string, unknown>,
      );
      expect(decisions.filter((entry) => entry.reason === 'audit-batch-continue')).toHaveLength(0);
      const ends = decisions.filter((entry) => entry.reason === 'audit-batch-end');
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({
        auditBatchDepth: 1,
        auditBatchCap: 2,
        auditBatchRemaining: 0,
        auditBatchEndReason: 'depth',
      });
      expect(worker.blockReason).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Offer-only mode (downtimeOfferOnly, WL-0MWDDHOK6009GJCC) ──────────
//
// A dispatch-DISABLED instance (`downtimeEnabled: false` or a live manual
// disable marker) still performs the coordination check-in and offers its
// most-important item to the fleet leader when `downtimeOfferOnly` is on —
// without ever polling the proxy, taking the leader lease, claiming an item,
// reserving capacity or spawning a pane. OFF by default: a disabled instance
// stays silent (no check-in, no entry) exactly as before.

describe('downtime offer-only mode (downtimeOfferOnly, WL-0MWDDHOK6009GJCC)', () => {
  const offerTmpDirs = createTempDirTracker();

  /**
   * One coordination-mode worker with a real (tmp) worklog root, so the
   * disable marker and the coordination file both have a place to live.
   */
  function makeOfferWorker(overrides: {
    enabled?: boolean;
    offerOnly?: boolean;
    /** Write the durable `.herdr-downtime-disabled` marker BEFORE construction. */
    marker?: boolean;
    deps?: Partial<DowntimeWorkerDeps>;
  } = {}) {
    const coordDir = offerTmpDirs.make('oo-coord-');
    const cwd = offerTmpDirs.make('oo-cwd-');
    const instanceId = 'inst-oo';
    if (overrides.marker) writeDisableMarker(cwd);
    const cfg = {
      enabled: overrides.enabled ?? false,
      offerOnly: overrides.offerOnly,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 0,
      model: 'plan',
      cwd,
      noCandidateCooldownMs: 3_600_000,
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      // The check-in offers from the Herdr list head: default ONE dispatchable
      // item so an offer-only tick demonstrably writes its offer.
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [{ id: 'WL-O1', title: 'Offer one', status: 'open', stage: 'intake_complete' }],
      }),
      // fetchItem is REQUIRED for the leader's coordination dispatch
      // (dispatchFromCoordination re-validates every offer at dispatch
      // time — the AC6 leader-side contract under test).
      fetchItem: vi.fn().mockResolvedValue({
        ok: true,
        info: { id: 'WL-O1', title: 'Offer one', status: 'open', stage: 'intake_complete' },
      }),
      ...overrides.deps,
    });
    const worker = createDowntimeWorker({
      poller,
      deps,
      coordinationDir: coordDir,
      instanceId,
      config: () => ({ ...cfg }),
    });
    return { worker, deps, cfg, fetcher, coordDir, cwd, instanceId };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
    offerTmpDirs.cleanup();
  });

  const STOPPED = { polled: false, dispatched: false, idle: false };

  it('combination (enabled, offerOnly absent): dispatches exactly as before', async () => {
    // AC4a — dispatch enabled ⇒ unchanged, whatever `downtimeOfferOnly` says
    // (absent here = the default false).
    const { worker, deps, fetcher } = makeOfferWorker({ enabled: true });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // election + check-in + first poll (idle run starts)
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalled();
  });

  it('combination (enabled, offerOnly true): offerOnly never gates an enabled worker (AC4a)', async () => {
    const { worker, deps, fetcher } = makeOfferWorker({ enabled: true, offerOnly: true });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
    const at = await worker.tick();
    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalled();
    expect(fetcher).toHaveBeenCalled();
  });

  it('combination (disabled, offerOnly absent): no check-in, no entry, no poll (unchanged)', async () => {
    // AC4b — dispatch disabled + offerOnly off ⇒ today's behaviour exactly.
    const { worker, deps, fetcher, coordDir, instanceId } = makeOfferWorker({ enabled: false });
    const result = await worker.tick();
    expect(result).toEqual(STOPPED);
    expect(fetcher).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(getEntry(coordDir, instanceId)).toBeNull();
  });

  it('combination (disabled, offerOnly true): checks in, writes its offer, never dispatches (AC2/AC3)', async () => {
    const { worker, deps, fetcher, coordDir, instanceId } = makeOfferWorker({
      enabled: false,
      offerOnly: true,
      deps: { reserveLocalCapacity: vi.fn().mockResolvedValue(null) },
    });
    const result = await worker.tick();
    expect(result).toEqual(STOPPED);
    // AC2 — the coordination entry carries this instance's computed offer.
    expect(getEntry(coordDir, instanceId)?.workItemId).toBe('WL-O1');
    // AC3 — none of the dispatch side effects ran (structural, not early
    // returns: the tick returned before poll/election/dispatch).
    expect(fetcher).not.toHaveBeenCalled(); // no proxy capacity poll
    expect(deps.spawnAgentPane).not.toHaveBeenCalled(); // no pane spawn
    expect(deps.claimItem).not.toHaveBeenCalled(); // no CAS claim
    expect(deps.recordDispatch).not.toHaveBeenCalled(); // no dispatch marker
    expect(deps.reserveLocalCapacity).not.toHaveBeenCalled(); // no reservation
    expect(existsSync(join(coordDir, LEASE_FILE))).toBe(false); // no leader lease
    expect(worker.isLeader).toBe(false);
  });

  it('offer-only refreshes the entry on the normal check-in cadence, not every tick (AC2)', async () => {
    const { worker, coordDir, instanceId } = makeOfferWorker({ enabled: false, offerOnly: true });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    const first = getEntry(coordDir, instanceId)!;
    expect(first.lastUpdated).toBe(new Date(start).toISOString());

    // A tick inside the check-in interval must NOT rewrite the entry.
    vi.setSystemTime(start + 60_000);
    await worker.tick();
    expect(getEntry(coordDir, instanceId)?.lastUpdated).toBe(first.lastUpdated);

    // After the 5-minute check-in interval elapses the entry is refreshed.
    vi.setSystemTime(start + 5 * 60_000 + 1_000);
    await worker.tick();
    expect(getEntry(coordDir, instanceId)?.lastUpdated).toBe(
      new Date(start + 5 * 60_000 + 1_000).toISOString(),
    );
  });

  it('a live manual disable marker also enters offer-only mode (AC2)', async () => {
    // A marker toggled by ANOTHER process while this worker runs — no
    // in-memory override, so the marker gate decides — still offers when
    // offerOnly is on.
    const { worker, deps, fetcher, coordDir, instanceId, cwd } = makeOfferWorker({
      enabled: true, // the marker, not the setting, disables dispatch here
      offerOnly: true,
    });
    writeDisableMarker(cwd); // live marker appears mid-run
    const result = await worker.tick();
    expect(result).toEqual(STOPPED);
    expect(getEntry(coordDir, instanceId)?.workItemId).toBe('WL-O1');
    expect(fetcher).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('a construction-time durable marker + offerOnly still offers (AC2)', async () => {
    const { worker, coordDir, instanceId } = makeOfferWorker({
      enabled: true,
      offerOnly: true,
      marker: true,
    });
    await worker.tick();
    expect(getEntry(coordDir, instanceId)?.workItemId).toBe('WL-O1');
  });

  it('re-reads the offerOnly knob every tick — applies without a plugin restart (AC1)', async () => {
    const { worker, cfg, coordDir, instanceId } = makeOfferWorker({ enabled: false });
    // Disabled + offerOnly off (default): silent, no entry.
    await worker.tick();
    expect(getEntry(coordDir, instanceId)).toBeNull();
    // The operator flips the setting live...
    cfg.offerOnly = true;
    // ...and the very next tick checks in and offers.
    await worker.tick();
    expect(getEntry(coordDir, instanceId)?.workItemId).toBe('WL-O1');
  });

  it('fail-open: a failed offer computation keeps the previous entry and never removes a peer (AC5)', async () => {
    const { worker, coordDir, instanceId } = makeOfferWorker({
      enabled: false,
      offerOnly: true,
      deps: {
        getHerdrListHead: vi.fn().mockResolvedValue({ ok: false, error: 'wl CLI failed' }),
      },
    });
    const at = new Date(1_000_000 - 60_000).toISOString();
    writeCoordinationFile(coordDir, {
      version: 1,
      entries: [
        { instanceId, workItemId: 'WL-PREV', directory: '/repo', assignedAt: at, lastUpdated: at },
        {
          instanceId: 'inst-peer',
          workItemId: 'WL-PEER',
          directory: '/repo-peer',
          assignedAt: at,
          lastUpdated: at,
        },
      ],
    });
    // The tick never throws, never removes this instance's entry (fail-open
    // on the `{ok:false}` computation) and never touches another's.
    await expect(worker.tick()).resolves.toEqual(STOPPED);
    expect(getEntry(coordDir, instanceId)?.workItemId).toBe('WL-PREV');
    expect(getEntry(coordDir, 'inst-peer')?.workItemId).toBe('WL-PEER');
  });

  it('offer-only without a coordination dir (legacy mode) is a no-op stop', async () => {
    // Legacy mode (no coordinationDir) has no shared file to check in to —
    // an offer-only disabled tick is a pure stop, never a poll/dispatch.
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const deps = makeDeps();
    const worker = createDowntimeWorker({
      poller: createDowntimePoller('http://proxy:8000', fetcher),
      deps,
      config: () => ({
        enabled: false,
        offerOnly: true,
        thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
        requiredFreeSlots: 0,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      }),
    });
    const result = await worker.tick();
    expect(result).toEqual(STOPPED);
    expect(fetcher).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});
