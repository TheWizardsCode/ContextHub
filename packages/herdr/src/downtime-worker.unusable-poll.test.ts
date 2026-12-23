/**
 * packages/herdr/src/downtime-worker.unusable-poll.test.ts — WL-0MXVT6IVJ001J18E:
 * an unusable or ambiguous proxy poll must be OBSERVABLE.
 *
 * The 2026-12-19/20 silent stall: `parseLlamaStatus` failed closed to `null`
 * (stale snapshot → `total_slots: 0`, `capacity_hint: "unknown"`) and
 * `pollAndEvaluate`'s null branch recorded NO decision entry and NO sink
 * line — every tick was discarded without a trace. These tests pin:
 *
 *  - AC1: the `proxy-status-unusable` no-dispatch decision entry with a
 *    stable reason token, failure-class evidence and the decision-log rate
 *    limit (header blocking token still updates on rate-limited repeats);
 *  - AC2: every failure class (total_slots 0, capacity_hint unknown, HTTP
 *    error, timeout, invalid JSON) records a decision entry and never
 *    dispatches;
 *  - AC3: the path stays fail-closed (no dispatch; the existing tracker
 *    resets are preserved — verified behaviourally via recovery timing);
 *  - AC4: a following usable poll dispatches normally; the failure reason
 *    does not stick;
 *  - AC5: the failure is surfaced through the diagnostic sink.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  createDowntimeWorker,
  createDowntimePoller,
} from './downtime-worker.js';
import {
  fetchLocalStatus,
  fetchLocalStatusDetailed,
  DEFAULT_DOWNTIME_POLL_TIMEOUT_MS,
  type LlamaStatusFetcher,
} from './downtime-worker.poller.js';
import {
  decisionHeaderToken,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
} from './downtime-worker.constants.js';
import {
  idleAllSlotsFree,
  jsonResponseFixture,
  httpErrorResponseFixture,
  makeDeps,
} from './downtime-worker.fixtures.js';
import { PROXY_STATUS_UNUSABLE_REASON } from './downtime-worker.unusable-poll.js';
import { classifyQuietHourConstraint } from './quiet-hour-gate-report.js';

const PROXY_URL = 'http://proxy:8000';

/** A fetch double whose request only settles when the abort signal fires. */
function hangingFetcher(): LlamaStatusFetcher {
  return vi.fn().mockImplementation(
    (_url: string, init?: { signal?: unknown }) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal as AbortSignal | undefined;
        signal?.addEventListener('abort', () => reject(new Error('aborted')));
      }),
  );
}

// ── Poller level: failure classification ──────────────────────────────

describe('fetchLocalStatusDetailed failure classes (WL-0MXVT6IVJ001J18E)', () => {
  it('classifies an HTTP error status and carries the code', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi.fn().mockResolvedValue(httpErrorResponseFixture),
    });
    expect(result).toEqual({
      status: null,
      failure: { class: 'http-error', httpStatus: 500 },
    });
  });

  it('classifies invalid JSON', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => {
          throw new Error('unexpected token');
        },
      }),
    });
    expect(result).toEqual({ status: null, failure: { class: 'invalid-json' } });
  });

  it('classifies a network error (never throws)', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    expect(result).toEqual({ status: null, failure: { class: 'network-error' } });
  });

  it('classifies a per-poll timeout (abort) distinctly from a network error', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      timeoutMs: 20,
      fetcher: hangingFetcher(),
    });
    expect(result).toEqual({ status: null, failure: { class: 'timeout' } });
  });

  it('classifies a parse rejection (total_slots: 0)', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi
        .fn()
        .mockResolvedValue(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 })),
    });
    expect(result).toEqual({ status: null, failure: { class: 'parse-rejected' } });
  });

  it('classifies a parse rejection (capacity_hint: "unknown" — the 2026-12-20 outage payload)', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi.fn().mockResolvedValue(
        jsonResponseFixture({
          ...idleAllSlotsFree,
          total_slots: 0,
          available_slots: 0,
          capacity_hint: 'unknown',
        }),
      ),
    });
    expect(result.status).toBeNull();
    expect(result.failure?.class).toBe('parse-rejected');
  });

  it('returns the parsed status with no failure on a usable poll', async () => {
    const result = await fetchLocalStatusDetailed(PROXY_URL, {
      fetcher: vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
    });
    expect(result.failure).toBeNull();
    expect(result.status?.total_slots).toBe(idleAllSlotsFree.total_slots);
  });

  it('fetchLocalStatus keeps its null-on-failure contract (wrapper)', async () => {
    const status = await fetchLocalStatus(PROXY_URL, {
      fetcher: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
    });
    expect(status).toBeNull();
  });

  it('createDowntimePoller exposes lastPollFailure and clears it on success', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 }))
      .mockResolvedValueOnce(jsonResponseFixture(idleAllSlotsFree));
    const poller = createDowntimePoller(PROXY_URL, fetcher);

    expect(await poller.poll()).toBeNull();
    expect(poller.lastPollFailure()?.class).toBe('parse-rejected');

    expect(await poller.poll()).not.toBeNull();
    expect(poller.lastPollFailure()).toBeNull();
  });

  it('decisionHeaderToken maps the new reason to a short stable header token', () => {
    expect(decisionHeaderToken(PROXY_STATUS_UNUSABLE_REASON)).toBe('proxy-unusable');
  });

  it('the reason classifies as a capacity-side constraint (not unclassified)', () => {
    expect(classifyQuietHourConstraint(PROXY_STATUS_UNUSABLE_REASON)).toBe('capacity');
  });
});

// ── Tick level: observable no-dispatch decision ───────────────────────

describe('pollAndEvaluate records the unusable-poll decision (AC1–AC5)', () => {
  function makeTickWorker(fetcher: ReturnType<typeof vi.fn>) {
    const recorded: Array<Record<string, unknown>> = [];
    const diagnostics = vi.fn();
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete' },
      }),
      recordDecision: vi
        .fn()
        .mockImplementation(async (entry: Record<string, unknown>) => {
          recorded.push(entry);
        }),
    });
    // The diagnostic sink is a structural seam (`sinkFromDeps`) — not every
    // deps form declares it, so attach it the same way the production
    // callers do.
    (deps as { diagnostics?: (message: string) => void }).diagnostics = diagnostics;
    const worker = createDowntimeWorker({
      poller: createDowntimePoller(PROXY_URL, fetcher, DEFAULT_DOWNTIME_POLL_TIMEOUT_MS),
      deps,
      config: () => ({
        enabled: true,
        thresholdMs: 0,
        requiredFreeSlots: 0,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      }),
    });
    return { worker, recorded, diagnostics };
  }

  const unusableEntries = (recorded: Array<Record<string, unknown>>) =>
    recorded.filter((e) => e.reason === PROXY_STATUS_UNUSABLE_REASON);

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('AC2: total_slots: 0 records a parse-rejected decision and never dispatches', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 }));
    const { worker, recorded, diagnostics } = makeTickWorker(fetcher);

    const result = await worker.tick();
    expect(result).toEqual({ polled: true, dispatched: false, idle: false });
    const entries = unusableEntries(recorded);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      operation: 'no-dispatch',
      outcome: 'no-dispatch',
      proxyFailureClass: 'parse-rejected',
    });
    // AC5: the sink line names the reason and the failure class.
    expect(diagnostics).toHaveBeenCalledTimes(1);
    expect(diagnostics.mock.calls[0][0]).toContain(PROXY_STATUS_UNUSABLE_REASON);
    expect(diagnostics.mock.calls[0][0]).toContain('parse-rejected');
    // Header blocking token updated on this refusal.
    expect(worker.blockReason).toBe('proxy-unusable');
  });

  it('AC2: capacity_hint: "unknown" records a parse-rejected decision (the outage payload)', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture({ ...idleAllSlotsFree, capacity_hint: 'unknown' }));
    const { worker, recorded } = makeTickWorker(fetcher);

    const result = await worker.tick();
    expect(result.dispatched).toBe(false);
    const entries = unusableEntries(recorded);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ proxyFailureClass: 'parse-rejected' });
  });

  it('AC2: an HTTP error records the http-error class with its status', async () => {
    const fetcher = vi.fn().mockResolvedValue(httpErrorResponseFixture);
    const { worker, recorded } = makeTickWorker(fetcher);

    const result = await worker.tick();
    expect(result.dispatched).toBe(false);
    const entries = unusableEntries(recorded);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      proxyFailureClass: 'http-error',
      httpStatus: 500,
    });
  });

  it('AC2: invalid JSON records the invalid-json class', async () => {
    const fetcher = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => {
        throw new Error('unexpected token');
      },
    });
    const { worker, recorded } = makeTickWorker(fetcher);

    const result = await worker.tick();
    expect(result.dispatched).toBe(false);
    const entries = unusableEntries(recorded);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ proxyFailureClass: 'invalid-json' });
  });

  it('AC2: a poll timeout records the timeout class', async () => {
    const { worker, recorded } = makeTickWorker(hangingFetcher());

    const pending = worker.tick();
    await vi.advanceTimersByTimeAsync(DEFAULT_DOWNTIME_POLL_TIMEOUT_MS + 10);
    const result = await pending;
    expect(result).toEqual({ polled: true, dispatched: false, idle: false });
    const entries = unusableEntries(recorded);
    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({ proxyFailureClass: 'timeout' });
  });

  it('AC1: repeats within the decision-log window are rate-limited but the header token still updates', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 }));
    const { worker, recorded, diagnostics } = makeTickWorker(fetcher);

    await worker.tick();
    vi.setSystemTime(Date.now() + 30_000); // 30 s later — same rate-limit window
    const second = await worker.tick();
    expect(second.dispatched).toBe(false);

    // One entry per 10-minute window, one sink line — but the refusal is
    // still observable in the header on EVERY tick.
    expect(unusableEntries(recorded)).toHaveLength(1);
    expect(diagnostics).toHaveBeenCalledTimes(1);
    expect(worker.blockReason).toBe('proxy-unusable');

    // After the window elapses, the next unusable poll records again.
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await worker.tick();
    expect(unusableEntries(recorded)).toHaveLength(2);
    expect(diagnostics).toHaveBeenCalledTimes(2);
  });

  it('AC3/AC4: the path stays fail-closed and a following usable poll dispatches normally', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 }))
      .mockResolvedValueOnce(jsonResponseFixture(idleAllSlotsFree));
    const { worker } = makeTickWorker(fetcher);

    // First tick: unusable poll → recorded refusal, no dispatch.
    const first = await worker.tick();
    expect(first).toEqual({ polled: true, dispatched: false, idle: false });

    // Second tick: the proxy recovers — the failure reason does not stick
    // and the very next usable poll dispatches (thresholdMs 0: an idle
    // poll with fresh trackers is immediately ready).
    const second = await worker.tick();
    expect(second.dispatched).toBe(true);
    expect(worker.blockReason).not.toBe('proxy-unusable');
  });

  it('AC5: the sink line is emitted once per decision write, never per silent repeat', async () => {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture({ ...idleAllSlotsFree, total_slots: 0 }));
    const { worker, diagnostics } = makeTickWorker(fetcher);

    await worker.tick();
    vi.setSystemTime(Date.now() + 60_000);
    await worker.tick();
    vi.setSystemTime(Date.now() + 60_000);
    await worker.tick();
    expect(diagnostics).toHaveBeenCalledTimes(1);
  });

  it('a usable poll never records the unusable-poll reason', async () => {
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree));
    const { worker, recorded } = makeTickWorker(fetcher);

    await worker.tick();
    expect(unusableEntries(recorded)).toHaveLength(0);
    expect(worker.blockReason).not.toBe('proxy-unusable');
  });
});