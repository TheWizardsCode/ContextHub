/**
 * packages/herdr/src/dispatcher-claim-sweep.test.ts — stranded dispatcher
 * claim sweep + pending-release execution (SA-0MXQ493DA006RB9E AC1/AC4).
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

import {
  runDispatcherClaimSweep,
  type DispatcherClaimItem,
  type DispatcherClaimSweepDeps,
} from './dispatcher-claim-sweep.js';
import {
  dispatcherClaimSweepDue,
  maybeRunDispatcherClaimSweepPass,
  runDispatcherClaimSweepPass,
} from './dispatcher-claim-sweep-pass.js';
import {
  recordClaimAttemptEvidence,
  recordPendingClaimRelease,
  readPendingClaimReleases,
} from './dispatcher-claim-lifecycle.js';
import { createTempDirTracker, makeDeps, writeDowntimeLog } from './downtime-worker.fixtures.js';

let temp: ReturnType<typeof createTempDirTracker>;

beforeEach(() => {
  temp = createTempDirTracker();
});

afterEach(() => {
  temp.cleanup();
});

const CLAIMED_ITEM: DispatcherClaimItem = {
  id: 'WL-STRANDED',
  title: 'Stranded item',
  status: 'in_progress',
  stage: 'plan_complete',
  assignee: 'Implement (D)',
};

function sweepDeps(overrides: Partial<DispatcherClaimSweepDeps> = {}): DispatcherClaimSweepDeps {
  return {
    listDispatcherClaimItems: vi.fn().mockResolvedValue([CLAIMED_ITEM]),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({
      ok: true,
      count: 0,
      paneIds: [],
      records: [],
    }),
    hasLiveClaimHolder: vi.fn().mockImplementation(async (ids: string[]) =>
      new Map(ids.map((id) => [id, { held: false, reason: 'no-lock-file' as const }])),
    ),
    rollbackClaim: vi.fn().mockResolvedValue(true),
    ...overrides,
  };
}

describe('runDispatcherClaimSweep — release stranded dispatcher claims (AC4)', () => {
  it('releases a dispatcher-family claim with no dispatch record, no pane and no live lock holder', async () => {
    const cwd = temp.make('sweep-release-');
    const deps = sweepDeps();
    const result = await runDispatcherClaimSweep(deps, cwd);

    expect(result.ok).toBe(true);
    expect(result.released).toEqual(['WL-STRANDED']);
    expect(deps.rollbackClaim).toHaveBeenCalledWith(
      'WL-STRANDED',
      { status: 'open', stage: 'plan_complete', assignee: 'Implement (D)' },
      cwd,
    );
  });

  it('does NOT release when claim-attempt evidence exists for the claim', async () => {
    const cwd = temp.make('sweep-attempt-');
    await recordClaimAttemptEvidence({
      itemId: 'WL-STRANDED',
      kind: 'implement',
      claimAssignee: 'Implement (D)',
      attemptedAt: new Date().toISOString(),
      cwd,
      stage: 'plan_complete',
    });
    const deps = sweepDeps();
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual([]);
    expect(deps.rollbackClaim).not.toHaveBeenCalled();
  });

  it('does NOT release when a success dispatch marker exists for the same tier kind/stage', async () => {
    const cwd = temp.make('sweep-marker-');
    writeDowntimeLog(cwd, [
      {
        itemId: 'WL-STRANDED',
        kind: 'implement',
        dispatchedAt: new Date().toISOString(),
        stage: 'plan_complete',
      },
    ]);
    const deps = sweepDeps();
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual([]);
  });

  it('releases when the dispatch log carries only another tier kind or a spawn-failed trace', async () => {
    const cwd = temp.make('sweep-other-kind-');
    writeDowntimeLog(cwd, [
      {
        itemId: 'WL-STRANDED',
        kind: 'plan',
        dispatchedAt: new Date().toISOString(),
        stage: 'intake_complete',
      },
      {
        itemId: 'WL-STRANDED',
        kind: 'implement',
        dispatchedAt: new Date().toISOString(),
        stage: 'plan_complete',
        outcome: 'spawn-failed',
      },
    ]);
    const deps = sweepDeps();
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual(['WL-STRANDED']);
  });

  it('does NOT release when a matching live pane is present', async () => {
    const cwd = temp.make('sweep-pane-');
    const deps = sweepDeps({
      getRunningDowntimePanes: vi.fn().mockResolvedValue({
        ok: true,
        count: 1,
        paneIds: ['p1'],
        records: [{ paneId: 'p1', label: 'Downtime triggered implement X - WL-STRANDED' }],
      }),
    });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual([]);
    expect(deps.hasLiveClaimHolder).not.toHaveBeenCalled();
  });

  it('does NOT release when a live lock holder exists or the verdict is missing (fail-closed)', async () => {
    const cwd = temp.make('sweep-lock-');
    const held = sweepDeps({
      hasLiveClaimHolder: vi.fn().mockImplementation(async (ids: string[]) =>
        new Map(ids.map((id) => [id, { held: true, reason: 'flock-held' as const }])),
      ),
    });
    expect((await runDispatcherClaimSweep(held, cwd)).released).toEqual([]);

    const missing = sweepDeps({
      hasLiveClaimHolder: vi.fn().mockResolvedValue(new Map()),
    });
    expect((await runDispatcherClaimSweep(missing, cwd)).released).toEqual([]);
  });

  it('ignores non-dispatcher assignees (producer hold Map, human names)', async () => {
    const cwd = temp.make('sweep-nonfamily-');
    const deps = sweepDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue([
        { id: 'WL-MAP', status: 'in_progress', stage: 'plan_complete', assignee: 'Map' },
        { id: 'WL-HUMAN', status: 'in_progress', stage: 'plan_complete', assignee: 'Alice' },
      ]),
    });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual([]);
    expect(deps.rollbackClaim).not.toHaveBeenCalled();
  });

  it('fails closed when the item list, pane list or lock probe is unavailable', async () => {
    const cwd = temp.make('sweep-failclosed-');
    const itemsUnavailable = sweepDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue(null),
    });
    const r1 = await runDispatcherClaimSweep(itemsUnavailable, cwd);
    expect(r1).toMatchObject({ ok: false, reason: 'items-unavailable' });
    expect(itemsUnavailable.rollbackClaim).not.toHaveBeenCalled();

    const panesUnavailable = sweepDeps({
      getRunningDowntimePanes: vi.fn().mockResolvedValue({ ok: false, error: 'herdr down' }),
    });
    const r2 = await runDispatcherClaimSweep(panesUnavailable, cwd);
    expect(r2).toMatchObject({ ok: false, reason: 'pane-list-unavailable' });
    expect(panesUnavailable.rollbackClaim).not.toHaveBeenCalled();

    const lockUnavailable = sweepDeps({
      hasLiveClaimHolder: vi.fn().mockResolvedValue(null),
    });
    const r3 = await runDispatcherClaimSweep(lockUnavailable, cwd);
    expect(r3).toMatchObject({ ok: false, reason: 'lock-probe-unavailable' });
    expect(lockUnavailable.rollbackClaim).not.toHaveBeenCalled();
  });

  it('records a pending-release entry when the sweep release itself fails', async () => {
    const cwd = temp.make('sweep-release-fail-');
    const deps = sweepDeps({ rollbackClaim: vi.fn().mockResolvedValue(false) });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual([]);
    expect(result.failed).toEqual([{ itemId: 'WL-STRANDED', pendingRecorded: true }]);
    const pending = await readPendingClaimReleases(cwd);
    expect(pending[0]).toMatchObject({ itemId: 'WL-STRANDED', reason: 'no-dispatch-record' });
  });
});

describe('runDispatcherClaimSweep — pending-release execution (AC1)', () => {
  it('executes a pending-release entry and clears it once released', async () => {
    const cwd = temp.make('sweep-pending-ok-');
    await recordPendingClaimRelease(cwd, {
      itemId: 'WL-PENDING',
      assignee: 'Implement (D)',
      kind: 'implement',
      status: 'open',
      stage: 'plan_complete',
      reason: 'admission-refused',
      recordedAt: new Date().toISOString(),
    });
    const deps = sweepDeps({ listDispatcherClaimItems: vi.fn().mockResolvedValue([]) });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.pendingReleased).toEqual(['WL-PENDING']);
    expect(deps.rollbackClaim).toHaveBeenCalledWith(
      'WL-PENDING',
      { status: 'open', stage: 'plan_complete', assignee: 'Implement (D)' },
      cwd,
    );
    expect(await readPendingClaimReleases(cwd)).toEqual([]);
  });

  it('keeps an unresolved pending-release entry for the next pass', async () => {
    const cwd = temp.make('sweep-pending-retry-');
    await recordPendingClaimRelease(cwd, {
      itemId: 'WL-PENDING',
      assignee: 'Implement (D)',
      status: 'open',
      stage: 'plan_complete',
      reason: 'admission-refused',
      recordedAt: new Date().toISOString(),
    });
    const deps = sweepDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue([]),
      rollbackClaim: vi.fn().mockResolvedValue(false),
    });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.pendingReleased).toEqual([]);
    expect(await readPendingClaimReleases(cwd)).toHaveLength(1);
  });

  it('drops a pending entry superseded by a newer claim-attempt record', async () => {
    const cwd = temp.make('sweep-pending-superseded-');
    const recordedAt = new Date(Date.now() - 10_000).toISOString();
    await recordPendingClaimRelease(cwd, {
      itemId: 'WL-PENDING',
      assignee: 'Implement (D)',
      status: 'open',
      stage: 'plan_complete',
      reason: 'spawn-failed',
      recordedAt,
    });
    await recordClaimAttemptEvidence({
      itemId: 'WL-PENDING',
      kind: 'implement',
      claimAssignee: 'Implement (D)',
      attemptedAt: new Date().toISOString(),
      cwd,
      stage: 'plan_complete',
    });
    const deps = sweepDeps({ listDispatcherClaimItems: vi.fn().mockResolvedValue([]) });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(deps.rollbackClaim).not.toHaveBeenCalled();
    expect(result.pendingReleased).toEqual([]);
    expect(await readPendingClaimReleases(cwd)).toEqual([]);
  });

  it('uses the status-neutral rollback branch for an audit claim on completed/in_review', async () => {
    const cwd = temp.make('sweep-audit-claim-');
    const deps = sweepDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue([
        {
          id: 'WL-AUD',
          status: 'completed',
          stage: 'in_review',
          assignee: 'Audit (D)',
        },
      ]),
    });
    const result = await runDispatcherClaimSweep(deps, cwd);
    expect(result.released).toEqual(['WL-AUD']);
    expect(deps.rollbackClaim).toHaveBeenCalledWith(
      'WL-AUD',
      { status: 'completed', stage: 'in_review', assignee: 'Audit (D)' },
      cwd,
    );
  });
});

describe('dispatcher claim sweep pass — startup + cadence (AC4)', () => {
  it('is due on the first tick (startup) and then only after the cadence', () => {
    expect(dispatcherClaimSweepDue(0, 1)).toBe(true);
    expect(dispatcherClaimSweepDue(1_000, 1_000 + 299_999)).toBe(false);
    expect(dispatcherClaimSweepDue(1_000, 1_000 + 300_000)).toBe(true);
  });

  it('runs the sweep on startup and suppresses a second run inside the cadence', async () => {
    const cwd = temp.make('sweep-pass-');
    const deps = makeDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue([CLAIMED_ITEM]),
      hasLiveClaimHolder: vi.fn().mockImplementation(async (ids: string[]) =>
        new Map(ids.map((id) => [id, { held: false, reason: 'no-lock-file' as const }])),
      ),
      rollbackClaim: vi.fn().mockResolvedValue(true),
    });
    const ctx = { opts: { deps } } as unknown as Parameters<typeof maybeRunDispatcherClaimSweepPass>[0];
    const cfg = { cwd } as unknown as Parameters<typeof maybeRunDispatcherClaimSweepPass>[1];
    const warn = vi.fn();

    maybeRunDispatcherClaimSweepPass(ctx, cfg, 1_000, warn);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(1);

    maybeRunDispatcherClaimSweepPass(ctx, cfg, 2_000, warn);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(1);
  });

  it('runDispatcherClaimSweepPass returns the sweep result for explicit startup runs', async () => {
    const cwd = temp.make('sweep-pass-direct-');
    const deps = makeDeps({
      listDispatcherClaimItems: vi.fn().mockResolvedValue([CLAIMED_ITEM]),
      hasLiveClaimHolder: vi.fn().mockImplementation(async (ids: string[]) =>
        new Map(ids.map((id) => [id, { held: false, reason: 'no-lock-file' as const }])),
      ),
    });
    const ctx = { opts: { deps } } as unknown as Parameters<typeof runDispatcherClaimSweepPass>[0];
    const cfg = { cwd } as unknown as Parameters<typeof runDispatcherClaimSweepPass>[1];
    const result = await runDispatcherClaimSweepPass(ctx, cfg, vi.fn());
    expect(result?.released).toEqual(['WL-STRANDED']);
  });
});
