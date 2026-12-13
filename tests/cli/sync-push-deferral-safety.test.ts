/**
 * Push-deferral safety (WL-0MXIHZ55M008MNSL, parent WL-0MXI99AT7009BWO3 AC2).
 *
 * A deferred push must be a *skip*, not a loss: the export watermarks stay
 * put and the local JSONL survives, so the next uncontended sync publishes
 * the same data. The push itself is stubbed (see
 * `push-single-flight-harness.ts`), so the assertions are about observable
 * state — the retained JSONL, the bare remote's `refs/worklog/data`, and the
 * deferral in `wl sync --json` — not about internal bookkeeping.
 *
 * RED-pinned with `it.fails(...)` (repo convention, e.g. WL-0MWKY0ZQI004UZXR):
 * on the pre-semaphore tree the second sync pushes immediately, so there is no
 * deferral to be safe about and the scenario fails as expected. The
 * implementation item (WL-0MXIHZJ6T003L3I3) flips `it.fails(` → `it(`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  addPushStore,
  cleanupPushHarness,
  createPushHarness,
  createStoreItem,
  holdPush,
  pushCount,
  readPushEvents,
  readRemoteDataFile,
  releasePush,
  startSync,
  waitForPushStart,
  type PushHarness,
  type RunningWl,
  type WlRun,
} from './push-single-flight-harness.js';

const HOST = 'push-host-deferral.invalid';

function deferredOf(run: WlRun): unknown {
  const sync = run.json?.sync as { summary?: { pushDeferred?: unknown } } | undefined;
  return sync?.summary?.pushDeferred;
}

describe('deferred push safety', () => {
  let harness: PushHarness;
  let running: RunningWl[];

  beforeEach(() => {
    harness = createPushHarness();
    running = [];
  });

  afterEach(async () => {
    await cleanupPushHarness(harness, running);
  });

  it.fails('a deferred push keeps its JSONL and publishes on the next sync', async () => {
    const storeA = addPushStore(harness, 'A', HOST);
    const storeB = addPushStore(harness, 'B', HOST);
    await createStoreItem(harness, storeA, 'Item A');
    const itemB = await createStoreItem(harness, storeB, 'Item B');
    const dataFile = path.join(storeB.worklogDir, 'worklog-data.jsonl');

    holdPush(harness, 'A');
    const aRun = startSync(harness, storeA);
    running.push(aRun);
    await waitForPushStart(harness, 'A');

    const deferred = await startSync(harness, storeB).done;

    releasePush(harness, 'A');
    const aResult = await aRun.done;

    expect(aResult.code).toBe(0);
    expect(deferred.code).toBe(0);
    expect(deferredOf(deferred), 'the contended sync must defer').toBeDefined();

    // AC2: the deferral skipped the push only — the exported data survives and
    // nothing reached the remote, so the next sync still has work to publish.
    expect(fs.existsSync(dataFile), 'the deferred sync must keep the local JSONL').toBe(true);
    expect(fs.readFileSync(dataFile, 'utf-8')).toContain(itemB);
    expect(pushCount(readPushEvents(harness), 'B')).toBe(0);
    expect(readRemoteDataFile(storeB), 'a deferred push must publish nothing').toBeNull();

    // The next sync (uncontended) publishes the retained data, then cleans up.
    const retry = await startSync(harness, storeB).done;
    expect(retry.code).toBe(0);
    expect(deferredOf(retry), 'the uncontended sync must not defer').toBeUndefined();
    expect(pushCount(readPushEvents(harness), 'B')).toBe(1);
    expect(fs.existsSync(dataFile), 'a successful push deletes the ephemeral JSONL').toBe(false);
    const remote = readRemoteDataFile(storeB);
    expect(remote, "the retry must publish the worklog ref").not.toBeNull();
    expect(remote).toContain(itemB);
  });
});
