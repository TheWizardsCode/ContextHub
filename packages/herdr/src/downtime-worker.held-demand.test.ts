/**
 * packages/herdr/src/downtime-worker.held-demand.test.ts — held-demand roots
 * stay in the fairness rotation (WL-0MXPE7FAE006263S, parent AC3 / R2).
 *
 * Pins:
 *  - check-in retains a gate-held root as `{offers: [], heldReason,
 *    windowSize, heldUntil}` and reverts to removal once the bounded TTL
 *    elapses;
 *  - `eligibleOfferRoots` / the fairness evidence count held roots in the
 *    denominator and surface the gate-hold reason in the decision record;
 *  - the leader orders a retained held root with admissible roots and reports
 *    the gate hold (never `no-candidate`) when nothing dispatches.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDowntimeWorker,
  createDowntimePoller,
  dispatchFromCoordination,
  runCoordinationCheckIn,
  type DowntimeWorkerDeps,
  type DowntimeItemInfo,
} from './downtime-worker.js';
import {
  dispatchDecisionFairness,
  eligibleOfferRoots,
  heldDemandFairnessFields,
  orderCoordinationEntriesForDispatch,
} from './downtime-worker.fairness.js';
import { entryOffers } from './downtime-worker.offer-selection.js';
import { ROUND_ROBIN_BY_ROOT_FILE_NAME } from './downtime-round-robin-by-root.js';
import {
  getEntry,
  pruneDeadEntries,
  writeCoordinationFile,
  type CoordinationEntry,
} from './coordination.js';
import type { CoordinationLogEntry } from './downtime-log-coordination.js';
import type { DowntimeHerdrItem } from './downtime-worker.types.js';

let testDir: string;

beforeEach(() => {
  testDir = mkdtempSync(join(tmpdir(), 'herdr-held-demand-'));
});

afterEach(() => {
  rmSync(testDir, { recursive: true, force: true });
});

const ISO = '2026-01-01T00:00:00.000Z';

function itemInfo(overrides: Partial<DowntimeItemInfo> & { id: string }): DowntimeItemInfo {
  return {
    id: overrides.id,
    title: overrides.title ?? `Item ${overrides.id}`,
    status: overrides.status ?? 'open',
    stage: overrides.stage ?? 'plan_complete',
    priority: overrides.priority,
    risk: overrides.risk ?? 'Low',
    effort: overrides.effort ?? 'S',
    auditedAt: overrides.auditedAt,
    updatedAt: overrides.updatedAt,
    sortIndex: overrides.sortIndex,
    needsProducerReview: overrides.needsProducerReview,
    assignee: overrides.assignee,
    deletedBy: overrides.deletedBy,
  };
}

function headItem(overrides: Partial<DowntimeHerdrItem> & { id: string }): DowntimeHerdrItem {
  return {
    id: overrides.id,
    title: overrides.title ?? `Head ${overrides.id}`,
    status: overrides.status ?? 'open',
    stage: overrides.stage ?? 'plan_complete',
    priority: overrides.priority,
    risk: overrides.risk ?? 'Low',
    effort: overrides.effort ?? 'S',
    auditedAt: overrides.auditedAt,
    updatedAt: overrides.updatedAt,
    sortIndex: overrides.sortIndex,
    needsProducerReview: overrides.needsProducerReview,
    assignee: overrides.assignee,
    deletedBy: overrides.deletedBy,
  };
}

function makeEntry(instanceId: string, workItemId: string, root: string): CoordinationEntry {
  return {
    instanceId,
    workItemId,
    directory: root,
    worklogRoot: root,
    assignedAt: ISO,
    lastUpdated: ISO,
  };
}

function heldEntry(root: string, heldReason = 'review-queue-hold'): CoordinationEntry {
  return {
    instanceId: `inst-${root.split('/').pop()}`,
    workItemId: '',
    directory: root,
    worklogRoot: root,
    assignedAt: ISO,
    lastUpdated: new Date().toISOString(),
    offers: [],
    heldReason,
    windowSize: 3,
    heldUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
  };
}

function makeDeps(overrides: Partial<DowntimeWorkerDeps> = {}): DowntimeWorkerDeps {
  return {
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
    getNextImplementCandidate: vi.fn().mockResolvedValue(null),
    getNextCriticalCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [] }),
    fetchItem: vi.fn().mockResolvedValue({ ok: true, info: itemInfo({ id: 'WL-X' }) }),
    claimItem: vi.fn().mockResolvedValue({ ok: true }),
    spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
    recordDispatch: vi.fn().mockResolvedValue(true),
    recordDispatchFailure: vi.fn().mockResolvedValue(undefined),
    rollbackClaim: vi.fn().mockResolvedValue(true),
    recordError: vi.fn().mockResolvedValue(undefined),
    getDueScheduledPrompt: vi.fn().mockResolvedValue(null),
    recordScheduledPromptTrigger: vi.fn().mockResolvedValue(true),
    readCodeFreezeStatus: vi.fn().mockReturnValue('not-frozen'),
    getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: false }),
    getReviewQueueCount: vi.fn().mockResolvedValue(0),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({ ok: true, count: 0, paneIds: [], records: [] }),
    ...overrides,
  } as DowntimeWorkerDeps;
}

describe('held-demand check-in retention (R2)', () => {
  it('retains a held-demand entry and reverts to removal after the bounded TTL', async () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [headItem({ id: 'WL-HELD' })] }),
      getReviewQueueCount: vi.fn().mockResolvedValue(999),
    });
    const coordinator = {
      cwd: '/repo/held',
      coordinationDir: testDir,
      instanceId: 'inst-held',
      browseItemCount: 20,
      heldEntryTtlMs: 60_000,
    };

    const first = await runCoordinationCheckIn(deps, coordinator, now);
    expect(first).toEqual({ offered: null, updated: true });
    const entry = getEntry(testDir, 'inst-held')!;
    expect(entry.offers).toEqual([]);
    expect(entry.workItemId).toBe('');
    expect(entry.heldReason).toBe('review-queue-hold');
    expect(entry.windowSize).toBeGreaterThan(0);
    expect(entry.heldUntil).toBe(new Date(now + 60_000).toISOString());
    // Held entries advertise no offers, so the leader can never dispatch one.
    expect(entryOffers(entry)).toEqual([]);

    // Still held within the TTL: retained, with the original deadline kept.
    const second = await runCoordinationCheckIn(deps, coordinator, now + 30_000);
    expect(second.updated).toBe(true);
    expect(getEntry(testDir, 'inst-held')?.heldUntil).toBe(new Date(now + 60_000).toISOString());

    // Past the TTL: reverts to removal.
    const expired = await runCoordinationCheckIn(deps, coordinator, now + 60_001);
    expect(expired).toEqual({ offered: null, updated: true });
    expect(getEntry(testDir, 'inst-held')).toBeNull();
  });

  it('pruneDeadEntries also removes an expired held entry even with a fresh lastUpdated', () => {
    const now = Date.UTC(2026, 5, 1, 12, 0, 0);
    const expired: CoordinationEntry = {
      ...heldEntry('/repo/held'),
      lastUpdated: new Date(now).toISOString(),
      heldUntil: new Date(now - 1).toISOString(),
    };
    writeCoordinationFile(testDir, { version: 2, entries: [expired] });
    const result = pruneDeadEntries(testDir, { nowMs: now });
    expect(result.pruned).toHaveLength(1);
    expect(result.pruned[0].instanceId).toBe('inst-held');
    expect(getEntry(testDir, 'inst-held')).toBeNull();
  });
});

describe('held-demand fairness denominator and decision evidence (R2)', () => {
  it('counts a held root in eligibleOfferRoots and reports candidateRootCount + heldReason', async () => {
    const held = heldEntry('/repo/held');
    const admissible = makeEntry('inst-adm', 'WL-ADM', '/repo/adm');
    expect(eligibleOfferRoots([held, admissible])).toEqual(['/repo/held', '/repo/adm']);
    // A held root is in the denominator, never an offer.
    expect(entryOffers(held)).toEqual([]);

    const fields = heldDemandFairnessFields([held, admissible]);
    expect(fields.candidateRootCount).toBe(2);
    expect(fields.heldReason).toBe('review-queue-hold');
    expect(fields.heldRoots).toEqual([
      {
        root: '/repo/held',
        heldReason: 'review-queue-hold',
        windowSize: 3,
        heldUntil: held.heldUntil,
      },
    ]);
    // No held root -> no additive fields (earlier decision shape unchanged).
    expect(heldDemandFairnessFields([admissible])).toEqual({});

    const fairness = await dispatchDecisionFairness({
      coordinationDir: testDir,
      countingCwd: testDir,
      tickSelectedRoot: '/repo/held',
      dispatched: false,
      entries: [held, admissible],
    });
    expect(fairness).toMatchObject({
      selectedRoot: '/repo/held',
      candidateRootCount: 2,
      heldReason: 'review-queue-hold',
    });
  });

  it('orders a retained held root alongside admissible roots in the rotation', async () => {
    writeFileSync(
      join(testDir, ROUND_ROBIN_BY_ROOT_FILE_NAME),
      JSON.stringify({
        '/repo/held': '2026-01-01T00:00:00.000Z', // oldest (due)
        '/repo/a': '2026-01-02T00:00:00.000Z',
        '/repo/b': '2026-01-03T00:00:00.000Z',
      }),
      'utf-8',
    );
    const held = heldEntry('/repo/held');
    const admissibleA = makeEntry('inst-a', 'WL-A', '/repo/a');
    const admissibleB = makeEntry('inst-b', 'WL-B', '/repo/b');

    const ordered = await orderCoordinationEntriesForDispatch(
      [admissibleA, admissibleB, held],
      { coordinationDir: testDir, countingCwd: testDir, surplusCapacity: false },
    );
    // The due held root keeps its place in the fair rotation (it is skipped
    // for dispatch because it has no offers, not dropped from the ordering).
    expect(ordered.map((entry) => entry.instanceId)).toEqual(['inst-held', 'inst-a', 'inst-b']);
  });

  it('reports the gate hold — not no-candidate — when only a retained held root remains', async () => {
    const deps = makeDeps({ spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }) });
    const held = heldEntry('/repo/held');
    writeCoordinationFile(testDir, { version: 2, entries: [held] });
    const outcome = await dispatchFromCoordination(
      deps,
      [held],
      { model: 'plan', cwd: '/repo', coordinationDir: testDir, browseItemCount: 20 },
    );
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('review-queue-hold');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    // The retained entry is untouched by the dispatch attempt.
    expect(getEntry(testDir, 'inst-held')?.heldReason).toBe('review-queue-hold');
  });
});

describe('held-demand reason rides the decision record (R2)', () => {
  function statusPayload(): Record<string, unknown> {
    return {
      llama_server_running: true,
      local_active_query: false,
      model_switch_in_progress: false,
      local_lease_active: false,
      available_slots: 4,
      total_slots: 4,
      slots: [{ slot_id: 'slot-1', is_processing: false }],
    };
  }

  it('records heldRoots/heldReason on a no-dispatch decision row', async () => {
    const coordDir = join(testDir, 'coord');
    const leaderCwd = join(testDir, 'leader');
    writeCoordinationFile(coordDir, { version: 2, entries: [heldEntry('/repo/held')] });

    const recordDecisionSpy = vi.fn().mockResolvedValue(undefined);
    const deps = makeDeps({ recordDecision: recordDecisionSpy });
    const fetcher = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => statusPayload(),
    }));
    const worker = createDowntimeWorker({
      coordinationDir: coordDir,
      instanceId: 'inst-leader',
      poller: createDowntimePoller('http://localhost:8000', fetcher as never, 5000),
      deps,
      config: () => ({
        enabled: true,
        thresholdMs: 60_000,
        requiredFreeSlots: 1,
        model: 'plan',
        cwd: leaderCwd,
        noCandidateCooldownMs: 3_600_000,
      }),
      leaseTtlSeconds: 300,
      checkInIntervalMs: 30 * 60 * 1000,
      leaderCheckInIntervalMs: 4 * 60 * 1000,
    });

    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    try {
      await worker.tick();
      vi.setSystemTime(10_000_000 + 60_001);
      const result = await worker.tick();
      expect(result.dispatched).toBe(false);
    } finally {
      vi.useRealTimers();
    }

    const decisions = recordDecisionSpy.mock.calls
      .map((call) => (call as [CoordinationLogEntry])[0])
      .filter((entry) => entry.kind === 'decision' && entry.reason === 'review-queue-hold');
    expect(decisions.length).toBeGreaterThan(0);
    const row = decisions[decisions.length - 1];
    expect(row.heldReason).toBe('review-queue-hold');
    expect(row.candidateRootCount).toBe(1);
    expect(row.heldRoots).toEqual([
      expect.objectContaining({ root: '/repo/held', heldReason: 'review-queue-hold' }),
    ]);
  });
});
