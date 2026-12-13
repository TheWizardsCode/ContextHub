/**
 * Per-remote-host push single-flight contract (WL-0MXIHZ55M008MNSL).
 *
 * Parent: WL-0MXI99AT7009BWO3 "Serialise worklog pushes per remote host".
 * The 2026-12-10 RCA found four `wl` pushes to the same remote host in flight
 * at once, each crawling at single-digit KB/s. These tests pin the contract
 * the host-scoped push semaphore must satisfy, entirely offline:
 *
 * - AC1: with a limit of 1, two concurrent pushes to the same host never run
 *   simultaneously; the loser defers and reports the deferral.
 * - AC3: the limit is configurable (a limit of 2 allows two concurrent pushes
 *   and defers the third).
 * - AC4: different remote hosts do not block each other.
 * - AC5: the deferral is visible in `wl sync --json` and the sync log names
 *   the reason and the holder.
 *
 * The network push is stubbed by a git shim that records ordered start/end
 * events and can hold a push on an explicit signal (see
 * `push-single-flight-harness.ts`); no test performs a real network push and
 * no assertion depends on a fixed sleep-based race.
 *
 * RED-pinned with `it.fails(...)` (the repo's established convention, e.g.
 * WL-0MWGRKLLG0035PLG / WL-0MWKY0ZQI004UZXR): on the pre-semaphore tree the
 * losing sync pushes concurrently instead of deferring, so each scenario
 * fails as expected. The implementation item (WL-0MXIHZJ6T003L3I3) flips
 * `it.fails(` → `it(`; the scenarios must not be deleted or weakened.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  addPushStore,
  cleanupPushHarness,
  createPushHarness,
  createStoreItem,
  holdPush,
  overlappingPushWindows,
  pushCount,
  readPushEvents,
  readSyncLog,
  releasePush,
  startSync,
  waitForPushStart,
  type PushHarness,
  type RunningWl,
  type WlRun,
} from './push-single-flight-harness.js';

/** Fake, non-resolvable remote hosts: the harness's stub ssh keeps traffic local. */
const HOST_A = 'push-host-a.invalid';
const HOST_B = 'push-host-b.invalid';

interface SyncSummary {
  pushDeferred?: {
    reason?: unknown;
    host?: unknown;
    holder?: unknown;
    lockPath?: unknown;
  };
}

/** The `SyncResult` embedded in `wl sync --json`. */
function summaryOf(run: WlRun): SyncSummary {
  const sync = run.json?.sync as { summary?: SyncSummary } | undefined;
  return sync?.summary ?? {};
}

describe('per-remote-host push single-flight', () => {
  let harness: PushHarness;
  let running: RunningWl[];

  beforeEach(() => {
    harness = createPushHarness();
    running = [];
  });

  afterEach(async () => {
    await cleanupPushHarness(harness, running);
  });

  it.fails('N=1: a second same-host push defers instead of overlapping a slow push', async () => {
    const storeA = addPushStore(harness, 'A', HOST_A);
    const storeB = addPushStore(harness, 'B', HOST_A);
    await createStoreItem(harness, storeA, 'Item A');
    await createStoreItem(harness, storeB, 'Item B');

    // Hold A's stubbed push open, then start B only once A is demonstrably
    // publishing (an explicit signal, not a sleep).
    holdPush(harness, 'A');
    const aRun = startSync(harness, storeA);
    running.push(aRun);
    await waitForPushStart(harness, 'A');

    const bRun = await startSync(harness, storeB).done;

    // Release before asserting so a failing assertion never leaves a shim
    // waiting on its gate.
    releasePush(harness, 'A');
    const aResult = await aRun.done;

    expect(aResult.code).toBe(0);
    expect(bRun.code).toBe(0);
    expect(bRun.json?.success).toBe(true);

    // AC1: exactly one push ran; the same-host pushes never overlapped.
    const events = readPushEvents(harness);
    expect(overlappingPushWindows(events), 'same-host pushes must not overlap').toEqual([]);
    expect(pushCount(events, 'A')).toBe(1);
    expect(pushCount(events, 'B')).toBe(0);

    // AC1 + AC5: the loser reports the deferral (and its holder) in --json.
    const deferred = summaryOf(bRun).pushDeferred;
    expect(deferred, 'the losing sync must report pushDeferred').toBeDefined();
    expect(String(deferred?.reason)).toMatch(/defer/i);
    expect(deferred?.host).toBe(HOST_A);
    expect(JSON.stringify(deferred?.holder)).toContain(String(aRun.child.pid));

    // AC5: the sync log records why nothing was pushed, naming the holder.
    const log = readSyncLog(storeB);
    expect(log).toMatch(/defer/i);
    expect(log).toContain(String(aRun.child.pid));
  });

  it.fails('the semaphore is host-scoped: a held push defers its own host only', async () => {
    const held = addPushStore(harness, 'HX', HOST_A);
    const sameHost = addPushStore(harness, 'HY', HOST_A);
    const otherHost = addPushStore(harness, 'HZ', HOST_B);
    await createStoreItem(harness, held, 'Item HX');
    await createStoreItem(harness, sameHost, 'Item HY');
    await createStoreItem(harness, otherHost, 'Item HZ');

    holdPush(harness, 'HX');
    const heldRun = startSync(harness, held);
    running.push(heldRun);
    await waitForPushStart(harness, 'HX');

    // A same-host sync must defer; a different-host sync must push.
    const sameHostRun = await startSync(harness, sameHost).done;
    const otherHostRun = await startSync(harness, otherHost).done;

    releasePush(harness, 'HX');
    const heldResult = await heldRun.done;

    expect(heldResult.code).toBe(0);
    expect(sameHostRun.code).toBe(0);
    expect(otherHostRun.code).toBe(0);

    // AC1 on the contended host.
    expect(summaryOf(sameHostRun).pushDeferred, 'same-host sync must defer').toBeDefined();
    // AC4: the other host is independent — never deferred, and it pushed
    // while the first host was still held.
    expect(summaryOf(otherHostRun).pushDeferred, 'other-host sync must not defer').toBeUndefined();
    const events = readPushEvents(harness);
    expect(pushCount(events, 'HX')).toBe(1);
    expect(pushCount(events, 'HY')).toBe(0);
    expect(pushCount(events, 'HZ')).toBe(1);
    expect(overlappingPushWindows(events)).toEqual([]);
  });

  it.fails('syncMaxConcurrentPushes=2 allows two same-host pushes and defers the third', async () => {
    const config = { syncMaxConcurrentPushes: 2 };
    const first = addPushStore(harness, 'L1', HOST_A, { config });
    const second = addPushStore(harness, 'L2', HOST_A, { config });
    const third = addPushStore(harness, 'L3', HOST_A, { config });
    await createStoreItem(harness, first, 'Item L1');
    await createStoreItem(harness, second, 'Item L2');
    await createStoreItem(harness, third, 'Item L3');

    // Hold both of the first two pushes so the third sync deterministically
    // reaches its push phase while both slots are busy.
    holdPush(harness, 'L1');
    holdPush(harness, 'L2');
    const firstRun = startSync(harness, first);
    running.push(firstRun);
    await waitForPushStart(harness, 'L1');
    const secondRun = startSync(harness, second);
    running.push(secondRun);
    await waitForPushStart(harness, 'L2');

    const thirdRun = await startSync(harness, third).done;

    releasePush(harness, 'L1');
    releasePush(harness, 'L2');
    const firstResult = await firstRun.done;
    const secondResult = await secondRun.done;

    expect(firstResult.code).toBe(0);
    expect(secondResult.code).toBe(0);
    expect(thirdRun.code).toBe(0);

    // AC3: the third push defers at the configured limit of 2.
    expect(summaryOf(thirdRun).pushDeferred, 'the third same-host push must defer').toBeDefined();
    const events = readPushEvents(harness);
    expect(pushCount(events, 'L1')).toBe(1);
    expect(pushCount(events, 'L2')).toBe(1);
    expect(pushCount(events, 'L3')).toBe(0);
    // With two slots the first two pushes are allowed to overlap; exactly one
    // overlap window is therefore expected.
    expect(overlappingPushWindows(events)).toHaveLength(1);
  });
});
