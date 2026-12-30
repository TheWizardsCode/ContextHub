/**
 * packages/herdr/src/downtime-worker.overnight-hold-reason.test.ts — the
 * distinct, stable `overnight-audit-hold` decision reason (work item
 * WL-0MY1N7RMH000PCOR, parent WL-0MY1K4TY0004R02W AC5).
 *
 * Pins:
 *  - the exported token + short stable header token;
 *  - ONE documented rung in the terminal-reason precedence chain
 *    (below code-freeze/CPU, above review-queue and every cooldown rung);
 *  - the dispatch path outcome carries the reason and audit-eligible depth;
 *  - the offer path (check-in held entry + coordination log) carries the
 *    reason and depth, never `no-candidate`;
 *  - the reason is distinct from `review-queue-hold`, `no-candidate` and every
 *    neutral hold/cooldown reason.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { getEntry, writeCoordinationFile, type CoordinationEntry } from './coordination.js';
import { readCoordinationLogEntries } from './downtime-log.js';
import { computeMostImportantItem } from './downtime-worker.coordination.js';
import { runCoordinationCheckIn } from './downtime-worker.coordination-checkin.js';
import { dispatchFromCoordination } from './downtime-worker.coordination-leader.js';
import { decisionHeaderToken } from './downtime-worker.decision-token.js';
import { dispatchDowntimeWork } from './downtime-worker.dispatch.js';
import {
  createTempDirTracker,
  makeDeps,
  auditEligibleHerdrItem,
  featureWorkHerdrItem,
  writeDowntimeLog,
} from './downtime-worker.fixtures.js';
import {
  OVERNIGHT_AUDIT_HOLD_REASON,
  type OvernightAdmissionSettings,
} from './downtime-worker.gates.js';
import { refusalDecisionFields } from './downtime-worker.orchestrator-signals.js';
import { resolveTerminalOutcome } from './downtime-worker.terminal-reason.js';
import type { HeadScanHolds } from './downtime-worker.head-scan.js';

const tracker = createTempDirTracker();

afterEach(() => {
  tracker.cleanup();
});

function bandAt(now: number): OvernightAdmissionSettings {
  const hour = new Date(now).getUTCHours();
  return {
    downtimeOvernightAuditOnly: true,
    downtimeOvernightStartHour: hour,
    downtimeOvernightEndHour: (hour + 1) % 24,
  };
}

const EMPTY_HOLDS: HeadScanHolds = {
  budget: false,
  cooldown: false,
  inFlight: false,
  review: false,
  cpu: false,
};

function terminalInput(overrides: Record<string, unknown> = {}) {
  return {
    frozen: false,
    cpuHold: false,
    cpuEvidence: {},
    ownHeadHolds: { ...EMPTY_HOLDS },
    reviewHold: false,
    cooldownHold: false,
    budgetHold: false,
    inFlightHold: false,
    pinHeld: false,
    pinnedAuditItemId: undefined,
    leaseCapabilityHold: false,
    auditBudgetHold: undefined,
    hostBudgetHold: undefined,
    overnightHold: true,
    overnightAuditDepth: 2,
    ...overrides,
  };
}

describe('overnight-audit-hold — stable token + header token', () => {
  it('exports the stable reason token', () => {
    expect(OVERNIGHT_AUDIT_HOLD_REASON).toBe('overnight-audit-hold');
  });

  it('maps to a short, stable, distinct header token', () => {
    const header = decisionHeaderToken(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(header).toBe('overnight');
    expect(header.length).toBeLessThanOrEqual(16);
    expect(decisionHeaderToken(OVERNIGHT_AUDIT_HOLD_REASON)).toBe(header);
    for (const other of [
      'review-queue-hold',
      'no-candidate',
      'non-terminal-cooldown',
      'code-freeze',
      'cpu-saturated',
    ]) {
      expect(decisionHeaderToken(other)).not.toBe(header);
    }
  });
});

describe('overnight-audit-hold — terminal-reason precedence rung', () => {
  it('reports the reason with the audit-eligible depth when held solely by overnight', () => {
    const outcome = resolveTerminalOutcome(terminalInput() as never);
    expect(outcome).toMatchObject({
      dispatched: false,
      reason: OVERNIGHT_AUDIT_HOLD_REASON,
      auditEligibleDepth: 2,
    });
    expect(outcome.reason).not.toBe('review-queue-hold');
    expect(outcome.reason).not.toBe('no-candidate');
    expect(outcome.reason).not.toBe('non-terminal-cooldown');
  });

  it('sits below code-freeze and CPU, above review-queue and every later rung', () => {
    // Safety gates above it keep their reason.
    expect(resolveTerminalOutcome(terminalInput({ frozen: true }) as never).reason).toBe('code-freeze');
    expect(resolveTerminalOutcome(terminalInput({ cpuHold: true }) as never).reason).toBe('cpu-saturated');
    // Overnight outranks the review-queue hold and every later neutral rung.
    expect(
      resolveTerminalOutcome(terminalInput({ reviewHold: true }) as never).reason,
    ).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(
      resolveTerminalOutcome(terminalInput({ cooldownHold: true }) as never).reason,
    ).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(
      resolveTerminalOutcome(terminalInput({ budgetHold: true }) as never).reason,
    ).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(
      resolveTerminalOutcome(terminalInput({ inFlightHold: true }) as never).reason,
    ).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
  });

  it('reads the hold and depth from the own-head scan holds as well', () => {
    const outcome = resolveTerminalOutcome(
      terminalInput({
        overnightHold: false,
        overnightAuditDepth: undefined,
        ownHeadHolds: {
          ...EMPTY_HOLDS,
          overnight: true,
          overnightAuditDepth: 3,
        },
      }) as never,
    );
    expect(outcome).toMatchObject({
      dispatched: false,
      reason: OVERNIGHT_AUDIT_HOLD_REASON,
      auditEligibleDepth: 3,
    });
  });
});

describe('overnight-audit-hold — dispatch path', () => {
  it('logs the reason with the audit-eligible depth and never no-candidate or a cooldown', async () => {
    const now = Date.now();
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [
          auditEligibleHerdrItem('WL-AUD', {}, now),
          featureWorkHerdrItem('WL-PLAN', 'intake_complete'),
        ],
      }),
    });

    // freeSlots 1 + default parent audit scope filters the audit candidate
    // silently (slot minimum), so the ONLY hold is the overnight gate on the
    // non-audit plan candidate; audit depth is still 1 (eligibility excludes
    // slot minimums).
    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      browseItemCount: 20,
      overnightSettings: bandAt(now),
    });

    expect(outcome).toMatchObject({
      dispatched: false,
      reason: OVERNIGHT_AUDIT_HOLD_REASON,
      auditEligibleDepth: 1,
    });
    expect(outcome.reason).not.toBe('review-queue-hold');
    expect(outcome.reason).not.toBe('no-candidate');
    expect(outcome.reason).not.toBe('non-terminal-cooldown');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    // The decision-entry projection carries the depth evidence onto the row.
    const fields = refusalDecisionFields(
      outcome,
      {
        freeSlots: 1,
        totalSlots: 4,
        ownerPresent: false,
        runningPanes: 0,
        contentionDepth: 0,
      },
      {},
      false,
    );
    expect(fields.auditEligibleDepth).toBe(1);
  });
});

describe('overnight-audit-hold — offer path (check-in held entry + log)', () => {
  it('records the reason and audit-eligible depth on the empty-offer result and check-in log', async () => {
    const now = Date.now();
    const root = tracker.make('herdr-overnight-hold-offer-');
    const coordDir = tracker.make('herdr-overnight-hold-coord-');
    // The audit candidate supplies the audit-eligible depth but is already
    // dispatched (a success marker excludes it), so the overnight gate is the
    // ONLY hold on the plan candidate.
    writeDowntimeLog(root, [
      {
        kind: 'audit',
        itemId: 'WL-AUD',
        stage: 'in_review',
        dispatchedAt: new Date(now - 60_000).toISOString(),
      },
    ]);
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [
          featureWorkHerdrItem('WL-PLAN', 'intake_complete'),
          auditEligibleHerdrItem('WL-AUD', {}, now),
        ],
      }),
    });

    const result = await computeMostImportantItem(
      deps,
      root,
      now,
      20,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      bandAt(now),
    );
    expect(result).toMatchObject({
      ok: true,
      overnightAuditHold: true,
      attribution: {
        reason: OVERNIGHT_AUDIT_HOLD_REASON,
        auditEligibleDepth: 1,
      },
    });

    const checkIn = await runCoordinationCheckIn(
      deps,
      {
        cwd: root,
        coordinationDir: coordDir,
        instanceId: 'inst-overnight',
        browseItemCount: 20,
        overnightSettings: bandAt(now),
      },
      now,
    );
    expect(checkIn).toEqual({ offered: null, updated: true });
    const entry = getEntry(coordDir, 'inst-overnight');
    expect(entry?.heldReason).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(entry?.auditEligibleDepth).toBe(1);

    // The check-in log append is fire-and-forget; let it flush before reading.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const log = await readCoordinationLogEntries(root);
    const row = log.find(
      (e) => e.kind === 'coordination' && e.operation === 'checkin' && e.instanceId === 'inst-overnight',
    );
    expect(row?.reason).toBe(OVERNIGHT_AUDIT_HOLD_REASON);
    expect(row?.reason).not.toBe('no-candidate');
    expect(row?.auditEligibleDepth).toBe(1);
  });

  it('reports the held-demand overnight entry as the leader terminal reason with depth', async () => {
    const coordDir = tracker.make('herdr-overnight-hold-leader-');
    const held: CoordinationEntry = {
      instanceId: 'inst-held',
      workItemId: '',
      directory: '/repo/held',
      worklogRoot: '/repo/held',
      assignedAt: '2026-01-01T00:00:00.000Z',
      lastUpdated: new Date().toISOString(),
      offers: [],
      heldReason: OVERNIGHT_AUDIT_HOLD_REASON,
      windowSize: 3,
      auditEligibleDepth: 1,
      heldUntil: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
    };
    writeCoordinationFile(coordDir, { version: 2, entries: [held] });
    const deps = makeDeps({
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
      fetchItem: vi.fn().mockResolvedValue({
        ok: true,
        info: { id: 'WL-X', title: 'X', status: 'open', stage: 'idea' },
      }),
    });

    const outcome = await dispatchFromCoordination(deps, [held], {
      model: 'plan',
      cwd: '/repo',
      coordinationDir: coordDir,
      browseItemCount: 20,
    });

    expect(outcome).toMatchObject({
      dispatched: false,
      reason: OVERNIGHT_AUDIT_HOLD_REASON,
      auditEligibleDepth: 1,
    });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});
