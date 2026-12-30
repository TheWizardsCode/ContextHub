/**
 * packages/herdr/src/downtime-worker.overnight-admission.test.ts — wiring
 * contract for the overnight audit-only admission gate on the dispatch path
 * (work item WL-0MY1N7QTK0082BHZ, parent WL-0MY1K4TY0004R02W AC2/AC3).
 *
 * The pure mode-resolution helper (`resolveOvernightAdmission`) and the
 * settings/band parsing are covered by `downtime-worker.overnight-band.test.ts`.
 * This suite pins the ONE additional sequential filter in each chain:
 *
 *   - inside the band with audit-eligible depth >= 1, non-critical non-audit
 *     candidates are held and the hold is recorded;
 *   - depth 0 leaves the chain unchanged (no hold);
 *   - critical candidates are exempt at every hour;
 *   - the audit-batch continuation (`kinds: ['audit']`) is unaffected.
 */

import { describe, it, expect } from 'vitest';

import { computeMostImportantItem } from './downtime-worker.coordination.js';
import { dispatchFromHerdrList } from './downtime-worker.dispatch-filter.js';
import { dispatchFromOwnHead } from './downtime-worker.head-scan.js';
import type { OvernightAdmissionSettings } from './downtime-worker.gates.js';
import {
  auditEligibleHerdrItem,
  featureWorkHerdrItem,
  makeDeps,
  ownHeadScanCtx,
} from './downtime-worker.fixtures.js';
import type { DowntimeHerdrItem } from './downtime-worker.types.js';

/** A one-hour [start, end) band containing the UTC hour of `now`. */
function bandFor(now: number, enabled = true): OvernightAdmissionSettings {
  const hour = new Date(now).getUTCHours();
  return {
    downtimeOvernightAuditOnly: enabled,
    downtimeOvernightStartHour: hour,
    downtimeOvernightEndHour: (hour + 1) % 24,
  };
}

type ListCtx = Parameters<typeof dispatchFromHerdrList>[2];
type ListFlags = Parameters<typeof dispatchFromHerdrList>[3];

function listCtx(settings?: OvernightAdmissionSettings, frozen = false): ListCtx {
  return {
    cwd: '/repo',
    model: 'plan',
    frozen,
    cpuSaturated: false,
    panesEligible: true,
    auditSlotBudget: undefined,
    reviewGate: null,
    markerStaleWindowMs: 2 * 60 * 60 * 1000,
    nonTerminalCooldownMs: 30 * 60 * 1000,
    maxAttempts: 3,
    inFlight: { available: true, itemIds: new Set<string>() },
    ...(settings !== undefined ? { overnightSettings: settings } : {}),
  };
}

function listFlags(): ListFlags {
  return {
    auditInFlight: false,
    auditCheckFailed: false,
    freshnessSkip: false,
    reviewHeld: false,
    cooldownHeld: false,
    budgetExhausted: false,
    cpuHeld: false,
    childrenHeld: false,
    auditHostSaturated: false,
  };
}

const NOW = Date.parse('2026-12-24T03:00:00Z');
const IN_BAND = bandFor(NOW);

describe('overnight admission gate — dispatchFromHerdrList', () => {
  // The dispatch filter reads `Date.now()` internally, so its fixtures and
  // band are anchored to the real clock (the offer/own-head suites inject
  // their own `now`).
  const realNow = Date.now();
  const realBand = bandFor(realNow);

  it('holds a non-critical non-audit candidate inside the band when audit depth >= 1', async () => {
    const deps = makeDeps({
      getActiveAudit: async () => ({ ok: true as const, active: true }),
    });
    const flags = listFlags();
    const head: DowntimeHerdrItem[] = [
      featureWorkHerdrItem('WL-FEAT', 'plan_complete'),
      auditEligibleHerdrItem('WL-AUD', {}, realNow),
    ];

    const outcome = await dispatchFromHerdrList(
      deps,
      head,
      listCtx(realBand),
      flags,
    );

    expect(outcome).toBeNull();
    expect(flags.overnightHeld).toBe(true);
  });

  it('holds every non-audit kind (plan) when the audit candidate is filtered by another gate', async () => {
    const deps = makeDeps();
    const flags = listFlags();
    const head = [
      featureWorkHerdrItem('WL-PLAN', 'intake_complete'),
      auditEligibleHerdrItem('WL-AUD', {}, realNow),
    ];

    const outcome = await dispatchFromHerdrList(deps, head, listCtx(realBand, true), flags);

    expect(outcome).toBeNull();
    expect(flags.overnightHeld).toBe(true);
  });

  it('with depth 0 leaves dispatch unchanged (no hold)', async () => {
    const deps = makeDeps();
    const flags = listFlags();
    const head = [featureWorkHerdrItem('WL-FEAT', 'plan_complete')];

    const outcome = await dispatchFromHerdrList(deps, head, listCtx(realBand), flags);

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.kind).toBe('implement');
    expect(flags.overnightHeld).toBeUndefined();
  });

  it('never holds a critical candidate at any hour', async () => {
    const deps = makeDeps();
    const flags = listFlags();
    const head = [
      auditEligibleHerdrItem('WL-AUD', {}, realNow),
      featureWorkHerdrItem('WL-CRIT', 'intake_complete', { priority: 'critical' }),
    ];

    const outcome = await dispatchFromHerdrList(deps, head, listCtx(realBand), flags);

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-CRIT');
    expect(flags.overnightHeld).toBeUndefined();
  });
});

describe('overnight admission gate — dispatchFromOwnHead', () => {
  it('holds a non-critical candidate while depth comes from the already-fetched window', async () => {
    const deps = makeDeps();
    const ctx = ownHeadScanCtx(
      {
        head: [
          featureWorkHerdrItem('WL-FEAT', 'plan_complete'),
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
        ],
        tail: [],
      },
      {
        // Exclude the audit candidate from selection while it still counts
        // toward the already-fetched window's audit-eligible depth.
        excludeIds: new Set(['WL-AUD']),
        overnightSettings: IN_BAND,
      },
    );

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, NOW);

    expect(outcome).toBeNull();
    expect(ctx.holds.overnight).toBe(true);
  });

  it('with depth 0 leaves dispatch unchanged', async () => {
    const deps = makeDeps();
    const ctx = ownHeadScanCtx(
      { head: [featureWorkHerdrItem('WL-FEAT', 'plan_complete')], tail: [] },
      { overnightSettings: IN_BAND },
    );

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, NOW);

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-FEAT');
    expect(ctx.holds.overnight).toBeUndefined();
  });

  it('critical candidates are exempt from the hold', async () => {
    const deps = makeDeps();
    const ctx = ownHeadScanCtx(
      {
        head: [
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
          featureWorkHerdrItem('WL-CRIT', 'intake_complete', { priority: 'critical' }),
        ],
        tail: [],
      },
      { overnightSettings: IN_BAND },
    );

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, NOW);

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-CRIT');
    expect(ctx.holds.overnight).toBeUndefined();
  });

  it('the audit-batch continuation (kinds: [audit]) is unaffected', async () => {
    const deps = makeDeps();
    const ctx = ownHeadScanCtx(
      {
        head: [
          featureWorkHerdrItem('WL-FEAT', 'plan_complete'),
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
        ],
        tail: [],
      },
      { kinds: ['audit'], overnightSettings: IN_BAND },
    );

    const outcome = await dispatchFromOwnHead(deps, { model: 'plan', cwd: '/repo' }, ctx, NOW);

    expect(outcome?.dispatched).toBe(true);
    expect(outcome?.candidate?.id).toBe('WL-AUD');
    expect(outcome?.kind).toBe('audit');
    expect(ctx.holds.overnight).toBeUndefined();
  });
});

describe('overnight admission gate — computeMostImportantItem (offer path)', () => {
  function offerArgs(settings: OvernightAdmissionSettings) {
    return [
      undefined, // markerStaleWindowMs (default)
      undefined, // nonTerminalCooldownMs (default)
      undefined, // maxAttempts (default)
      false, // stallScanEnabled (disabled — no side effects in this suite)
      undefined, // stallThresholdMs
      undefined, // cpuGatePercent
      undefined, // ledgerDir
      settings,
    ] as const;
  }

  it('inside the band with depth >= 1 offers only the audit bucket (non-audit nominees held)', async () => {
    const deps = makeDeps({
      getHerdrListHead: async () => ({
        ok: true as const,
        items: [
          featureWorkHerdrItem('WL-FEAT', 'plan_complete'),
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
        ],
      }),
    });

    const result = await computeMostImportantItem(deps, '/repo', NOW, 20, ...offerArgs(IN_BAND));

    expect(result.ok).toBe(true);
    if (!result.ok || !('candidate' in result)) {
      throw new Error('expected the audit offer');
    }
    expect(result.candidate.id).toBe('WL-AUD');
    expect(result.kind).toBe('audit');
    expect(result.nominees?.map((nominee) => nominee.kind)).toEqual(['audit']);
  });

  it('with depth 0 offers the feature candidate and its bucket normally', async () => {
    const deps = makeDeps({
      getHerdrListHead: async () => ({
        ok: true as const,
        items: [featureWorkHerdrItem('WL-FEAT', 'plan_complete')],
      }),
    });

    const result = await computeMostImportantItem(deps, '/repo', NOW, 20, ...offerArgs(IN_BAND));

    expect(result.ok).toBe(true);
    if (!result.ok || !('candidate' in result)) {
      throw new Error('expected the feature offer');
    }
    expect(result.candidate.id).toBe('WL-FEAT');
    expect(result.kind).toBe('implement');
    expect(result.nominees?.map((nominee) => nominee.kind)).toEqual(['implement']);
  });

  it('critical offers remain exempt inside the band', async () => {
    const deps = makeDeps({
      getHerdrListHead: async () => ({
        ok: true as const,
        items: [
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
          featureWorkHerdrItem('WL-CRIT', 'intake_complete', { priority: 'critical' }),
        ],
      }),
    });

    const result = await computeMostImportantItem(deps, '/repo', NOW, 20, ...offerArgs(IN_BAND));

    expect(result.ok).toBe(true);
    if (!result.ok || !('candidate' in result)) {
      throw new Error('expected the critical offer');
    }
    expect(result.candidate.id).toBe('WL-CRIT');
    expect(result.kind).toBe('plan');
  });
});
