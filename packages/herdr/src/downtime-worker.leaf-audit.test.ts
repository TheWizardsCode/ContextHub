/**
 * packages/herdr/src/downtime-worker.leaf-audit.test.ts — leaf-aware audit
 * dispatch: the scope-classification half of the test contract.
 *
 * Parent: WL-0MSORQ8Y4004YT63 (leaf-aware downtime dispatch: leaf audits
 * dispatch on fewer free slots). Work item: WL-0MVV1EYM5008CY4G (C1 — the
 * failing-first harness every later slice builds on).
 *
 * ## Scope of THIS suite
 *
 * Parent AC6 names four test obligations: leaf-vs-parent classification,
 * children-query failure → parent gate, per-slot idle tracking integration
 * (reuses the WL-0MSG7P9N8009PCKG tracker) and the race-accepting variant
 * toggle. Every slice added its half here, and the closing verification slice
 * (C8, WL-0MVV1F2W5001883R) adds the three end-to-end obligations: the
 * pre-change baseline parity for parent-audit and non-audit dispatch (AC2),
 * the scripted decision-log scenario (AC3) and an explicit traceability group
 * that asserts every parent AC6 obligation (AC5).
 *
 * ## The boundary this suite pins
 *
 * `classifyAuditScope` maps the *dependency result* (`getAuditCandidateScope`,
 * `wl show <id> --children --json`) to `'leaf' | 'parent'`; it never parses
 * CLI output. Everything that can make the lookup untrustworthy — a CLI
 * error, a timeout, an unparseable payload, a missing `children` field, a
 * non-root candidate — collapses to `{ ok: false }` at the dep boundary
 * (C2/`index.ts`), and `{ ok: false }` must classify as `'parent'` so the
 * conservative all-slots-style gate is restored (parent AC1/AC3,
 * fail-closed). The parse-side cases ("absent/malformed `children` payload")
 * are therefore exercised here through their dep-result shape, which is the
 * only input the classifier has; C2 owns the parse-to-`{ok:false}` mapping
 * and asserts it against the real `wl` payloads.
 *
 * ## Red → green provenance
 *
 * Written **before** `classifyAuditScope` existed: the run recorded in the
 * work item shows this suite failing (the classifier export and the new
 * fixture builders were absent), then passing once the pure classifier and
 * the fixtures landed. Production behaviour is untouched by this slice: the
 * classifier has no call site yet (C3/C4 wire it), so every existing suite
 * keeps its current behaviour byte-for-byte.
 */

import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

import {
  ago,
  jsonResponseFixture,
  perSlotOneOfThreeFree,
  perSlotTwoOfThreeFree,
  makeDeps,
  threeSlotPoolStatus,
} from './downtime-worker.fixtures.js';
import {
  auditItemEligible,
  auditPinAdmits,
  classifyAuditScope,
  isLeafAuditSlotBand,
  probeLeafAuditAdmission,
  type AuditCandidateScopeResult,
} from './downtime-worker.gates.js';
import {
  createDowntimePoller,
  createDowntimeWorker,
  dispatchDowntimeWork,
  type DowntimeCandidate,
  type DowntimeHerdrItem,
  type DowntimeWorkerDeps,
} from './downtime-worker.js';
import { runLeafAuditDecisionLogScenario } from '../scripts/leaf-audit-decision-log-scenario.js';
import { defaultSettings } from './settings.js';
import {
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE,
  DOWNTIME_AUDIT_MIN_FREE_SLOTS,
  DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS,
  LEAF_AUDIT_PIN_HOLD_REASON,
} from './downtime-worker.constants.js';
import type { CoordinationLogEntry } from './downtime-log.js';

describe('classifyAuditScope — leaf vs parent classification', () => {
  it.each<[string, AuditCandidateScopeResult, 'leaf' | 'parent']>([
    ['a root with an EMPTY children array is a leaf', { ok: true, scope: 'leaf' }, 'leaf'],
    ['a root with at least one child is a parent', { ok: true, scope: 'parent' }, 'parent'],
  ])('%s', (_name, result, expected) => {
    expect(classifyAuditScope(result)).toBe(expected);
  });

  it('classifies a leaf and a parent differently from the same-shaped result', () => {
    // Guard against a classifier that ignores `scope` entirely (e.g. always
    // returning the fail-closed default would pass the parent case alone).
    const leaf = classifyAuditScope({ ok: true, scope: 'leaf' });
    const parent = classifyAuditScope({ ok: true, scope: 'parent' });
    expect(leaf).not.toBe(parent);
  });
});

describe('classifyAuditScope — fail-closed defaults (children-query failure → parent gate)', () => {
  it.each<[string, AuditCandidateScopeResult]>([
    ['a CLI error / timeout / parse failure ({ ok: false })', { ok: false }],
    ['an absent `children` payload ({ ok: true } with no scope)', { ok: true }],
  ])('treats %s as a parent', (_name, result) => {
    expect(classifyAuditScope(result)).toBe('parent');
  });

  it('treats an explicit `{ ok: false }` carrying a leaf scope as a parent', () => {
    // The lookup failed, so any scope it claims is untrustworthy.
    expect(classifyAuditScope({ ok: false, scope: 'leaf' })).toBe('parent');
  });

  it.each<[string, unknown]>([
    ['a malformed scope value', 'LEAF'],
    ['an unexpected scope token', 'child'],
  ])('treats %s as a parent', (_name, scope) => {
    expect(
      classifyAuditScope({ ok: true, scope } as unknown as AuditCandidateScopeResult),
    ).toBe('parent');
  });

  it.each<[string, null | undefined]>([
    ['null', null],
    ['undefined', undefined],
  ])('treats a %s result as a parent', (_name, result) => {
    expect(classifyAuditScope(result as AuditCandidateScopeResult | null | undefined)).toBe(
      'parent',
    );
  });
});

describe('getAuditCandidateScope dep — neutral fixture default', () => {
  it('exposes the new dep with a neutral parent default', async () => {
    const deps = makeDeps();
    const lookup = deps.getAuditCandidateScope;
    expect(lookup).toBeDefined();
    // Neutral default = today's behaviour: every existing suite keeps the
    // conservative parent gate without opting in to the new dep.
    await expect(lookup!('WL-LEAF-OR-PARENT', '/repo')).resolves.toEqual({
      ok: true,
      scope: 'parent',
    });
  });

  it('lets a suite override the scope result for its own candidate', async () => {
    const getAuditCandidateScope = vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' });
    const deps = makeDeps({ getAuditCandidateScope });

    const result = await deps.getAuditCandidateScope!('WL-LEAF', '/repo');

    expect(getAuditCandidateScope).toHaveBeenCalledWith('WL-LEAF', '/repo');
    expect(classifyAuditScope(result)).toBe('leaf');
  });
});

describe('three-slot partial-idle pool fixtures', () => {
  it.each<[1 | 2]>([[1], [2]])(
    'builds a 3-slot pool with exactly %i free slot(s) in per-slot form',
    (freeSlots) => {
      const status = threeSlotPoolStatus(freeSlots);

      expect(status.total_slots).toBe(3);
      expect(status.available_slots).toBe(freeSlots);
      expect(status.slots).toHaveLength(3);
      expect(status.slots?.filter((slot) => slot.is_processing === false)).toHaveLength(freeSlots);
      expect(status.slots?.map((slot) => slot.slot_id)).toEqual(['slot-1', 'slot-2', 'slot-3']);
    },
  );

  it('derives the reused 1-free fixture without drifting from it', () => {
    // The 1-of-3 pool already existed (spare-capacity work). The builder must
    // reproduce it exactly rather than introduce a second, divergent fixture.
    expect(threeSlotPoolStatus(1)).toEqual(perSlotOneOfThreeFree);
  });

  it('exposes the 2-free pool the later slices dispatch on', () => {
    expect(perSlotTwoOfThreeFree.available_slots).toBe(2);
    expect(perSlotTwoOfThreeFree.total_slots).toBe(3);
    // The operator's session keeps slot-1; the trailing two slots are free.
    expect(perSlotTwoOfThreeFree.slots?.map((slot) => slot.is_processing)).toEqual([
      true,
      false,
      false,
    ]);
  });
});

describe('DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS — the leaf audit slot budget', () => {
  it('requires exactly one free slot for a leaf audit and strictly fewer than a parent audit', () => {
    // A leaf audit is a single Pi session; a parent audit fans out to
    // parent + up to 2 children (AUDIT_PHASE2_PARALLELISM=1). The two budgets
    // must stay distinct, or the leaf-aware gate degrades into the parent
    // gate (or, worse, admits a parent audit on a single free slot).
    expect(DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS).toBe(1);
    expect(DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS).toBeLessThan(DOWNTIME_AUDIT_MIN_FREE_SLOTS);
    // A leaf audit still needs a slot — 0 would mean "dispatch with none".
    expect(DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS).toBeGreaterThan(0);
  });
});

// ── Per-item leaf-aware audit slot minimum (C3, WL-0MVV1EZVB007M1LR) ──
//
// The audit slot minimum became a PER-CANDIDATE decision (parent
// WL-0MSORQ8Y4004YT63 AC2/AC3): at/above the parent minimum everything is
// unchanged and NO scope lookup happens; in the single-free-slot band only a
// trusted `leaf` may consume the slot, while a parent — or any untrustworthy
// `{ ok: false }` lookup — is skipped exactly as before (fail-closed). The
// same helper decides on the legacy tier chain and every Herdr-head scan, so
// the same candidate/free-slot pair can never produce two decisions.

describe('isLeafAuditSlotBand', () => {
  it.each<[number, boolean]>([
    [0, false],
    [1, true],
    [2, false],
    [3, false],
  ])('reports %i free slot(s) as in-band = %s', (freeSlots, expected) => {
    expect(isLeafAuditSlotBand(freeSlots)).toBe(expected);
  });

  it('never places an unknown slot count in the leaf band', () => {
    // Direct-API callers pass no count: fail-open, unchanged — and never a
    // "band" that would demand a scope lookup.
    expect(isLeafAuditSlotBand(undefined)).toBe(false);
  });
});

describe('auditItemEligible — per-item audit slot minimum', () => {
  const leafLookup = () => vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' });

  it('is eligible at/above the PARENT minimum without any scope lookup (AC1)', async () => {
    const getAuditCandidateScope = vi.fn();

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, DOWNTIME_AUDIT_MIN_FREE_SLOTS, '/repo'),
    ).resolves.toBe(true);
    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, 3, '/repo'),
    ).resolves.toBe(true);

    // Zero extra `wl` calls in the normal case — the parent minimum is the
    // ceiling and short-circuits before classification.
    expect(getAuditCandidateScope).not.toHaveBeenCalled();
  });

  it('is eligible for a direct-API caller (no slot count) without a lookup', async () => {
    const getAuditCandidateScope = vi.fn();

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, undefined, '/repo'),
    ).resolves.toBe(true);
    expect(getAuditCandidateScope).not.toHaveBeenCalled();
  });

  it('admits a trusted LEAF in the single-free-slot band', async () => {
    const getAuditCandidateScope = leafLookup();

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-LEAF' }, DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS, '/repo'),
    ).resolves.toBe(true);
    expect(getAuditCandidateScope).toHaveBeenCalledWith('WL-LEAF', '/repo');
  });

  it.each<[string, AuditCandidateScopeResult]>([
    ['a parent', { ok: true, scope: 'parent' }],
    ['an untrustworthy { ok: false } lookup', { ok: false }],
    ['a lookup with no scope', { ok: true }],
  ])('skips %s in the single-free-slot band (fail-closed)', async (_name, result) => {
    const getAuditCandidateScope = vi.fn().mockResolvedValue(result);

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, 1, '/repo'),
    ).resolves.toBe(false);
  });

  it('fails closed (parent gate) when the scope lookup throws', async () => {
    const getAuditCandidateScope = vi.fn().mockRejectedValue(new Error('wl timeout'));

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, 1, '/repo'),
    ).resolves.toBe(false);
  });

  it('fails closed (parent gate) when the deps object has no scope lookup at all', async () => {
    await expect(auditItemEligible({}, { id: 'WL-AUD' }, 1, '/repo')).resolves.toBe(false);
  });

  it('is ineligible with no free slot and performs no lookup', async () => {
    const getAuditCandidateScope = leafLookup();

    await expect(
      auditItemEligible({ getAuditCandidateScope }, { id: 'WL-AUD' }, 0, '/repo'),
    ).resolves.toBe(false);
    expect(getAuditCandidateScope).not.toHaveBeenCalled();
  });
});

describe('dispatchDowntimeWork — per-item audit minimum on the legacy tier chain', () => {
  const auditCandidate: DowntimeCandidate = { id: 'WL-AUD', title: 'Audit me', stage: 'audit' };
  const planCandidate: DowntimeCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };

  it('dispatches a LEAF audit with exactly 1 free slot', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('audit');
    expect(outcome.candidate?.id).toBe('WL-AUD');
    expect(deps.getAuditCandidateScope).toHaveBeenCalledWith('WL-AUD', '/repo');
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:audit WL-AUD'),
      expect.anything(),
    );
  });

  it('skips a PARENT audit with exactly 1 free slot and falls through to the plan tier', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    // Unchanged behaviour for a parent: ineligible, not a strike, no audit
    // pane — the single-pane plan tier takes the slot.
    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('plan');
    expect(deps.spawnAgentPane).not.toHaveBeenCalledWith(
      expect.stringContaining('/skill:audit'),
      expect.anything(),
    );
  });

  it('skips an untrustworthy { ok: false } scope with exactly 1 free slot', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: false }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    expect(outcome.kind).toBe('plan');
  });

  it('performs NO scope lookup at the parent minimum (AC1)', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: DOWNTIME_AUDIT_MIN_FREE_SLOTS,
    });

    expect(outcome.kind).toBe('audit');
    expect(deps.getAuditCandidateScope).not.toHaveBeenCalled();
  });
});

describe('dispatchDowntimeWork — per-item audit minimum on the Herdr head filter', () => {
  /** A root completed/in_review item with no fresh audit (audit-eligible). */
  const auditHead = (id: string): DowntimeHerdrItem => ({
    id,
    title: `Audit ${id}`,
    status: 'completed',
    stage: 'in_review',
    updatedAt: ago(60_000),
    sortIndex: 10,
  });
  const planHead = (id: string): DowntimeHerdrItem => ({
    id,
    title: `Plan ${id}`,
    status: 'open',
    stage: 'intake_complete',
    sortIndex: 20,
  });

  it('dispatches a LEAF audit from the Herdr head with exactly 1 free slot', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [auditHead('WL-AUD')] }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('audit');
    expect(outcome.candidate?.id).toBe('WL-AUD');
    expect(deps.getAuditCandidateScope).toHaveBeenCalledWith('WL-AUD', '/repo');
  });

  it('skips a PARENT audit from the Herdr head with exactly 1 free slot', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi
        .fn()
        .mockResolvedValue({ ok: true, items: [auditHead('WL-AUD'), planHead('WL-PLAN')] }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    // Unchanged for a parent: the audit head is filtered and the plan head
    // (single pane, ≥1 slot) dispatches.
    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('plan');
    expect(outcome.candidate?.id).toBe('WL-PLAN');
  });

  it('performs NO scope lookup on the Herdr head at the parent minimum (AC1)', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi
        .fn()
        .mockResolvedValue({ ok: true, items: [auditHead('WL-AUD'), planHead('WL-PLAN')] }),
      getAuditCandidateScope: vi.fn(),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: DOWNTIME_AUDIT_MIN_FREE_SLOTS,
    });

    expect(outcome.kind).toBe('audit');
    expect(deps.getAuditCandidateScope).not.toHaveBeenCalled();
  });
});

describe('per-item audit minimum — the selection paths agree (AC3)', () => {
  const auditCandidate: DowntimeCandidate = { id: 'WL-AUD', title: 'Audit me', stage: 'audit' };
  const auditHead: DowntimeHerdrItem = {
    id: 'WL-AUD',
    title: 'Audit WL-AUD',
    status: 'completed',
    stage: 'in_review',
    updatedAt: ago(60_000),
    sortIndex: 10,
  };
  const planCandidate: DowntimeCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const planHead: DowntimeHerdrItem = {
    id: 'WL-PLAN',
    title: 'Plan WL-PLAN',
    status: 'open',
    stage: 'intake_complete',
    sortIndex: 20,
  };

  /** Dispatch the same candidate through the legacy tier chain (empty head). */
  const viaLegacy = (scope: AuditCandidateScopeResult, freeSlots: number) =>
    dispatchDowntimeWork(
      makeDeps({
        getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
        getAuditCandidateScope: vi.fn().mockResolvedValue(scope),
        getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
      }),
      { model: 'plan', cwd: '/repo', freeSlots },
    );

  /** Dispatch the same candidate through the Herdr head filter. */
  const viaHerdrHead = (scope: AuditCandidateScopeResult, freeSlots: number) =>
    dispatchDowntimeWork(
      makeDeps({
        getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [auditHead, planHead] }),
        getAuditCandidateScope: vi.fn().mockResolvedValue(scope),
      }),
      { model: 'plan', cwd: '/repo', freeSlots },
    );

  it.each<[string, AuditCandidateScopeResult, string]>([
    ['a leaf', { ok: true, scope: 'leaf' }, 'audit'],
    ['a parent', { ok: true, scope: 'parent' }, 'plan'],
    ['an untrustworthy lookup', { ok: false }, 'plan'],
  ])('takes the same decision for %s on the legacy chain and the Herdr head', async (_name, scope, expectedKind) => {
    const freeSlots = 1; // the leaf-audit band
    const legacy = await viaLegacy(scope, freeSlots);
    const herdr = await viaHerdrHead(scope, freeSlots);

    expect(legacy.kind).toBe(expectedKind);
    expect(herdr.kind).toBe(expectedKind);
  });
});

// ── Relaxed leaf-audit TICK admission (C4, WL-0MVV1F0HK009JQAP) ────────
//
// The tick normally requires `downtimeRequiredFreeSlots` (resolved against the
// live pool as `min(configured, N-1)`: 2-of-4 at the shipped N=4 — the ceiling
// 2 binding below N−1=3 — 1-of-2 at N=2, 2-of-3 at N=3)
// continuously-free slots before ANY dispatch. C4 relaxes that requirement for
// ONE positively classified LEAF audit candidate and pins the relaxed slot to
// that item. The suite below pins: the admission itself (AC1), the single-tier
// pin (AC2), every fail-closed case (AC3), the decision-log observations (AC4)
// and the same-slot identity the per-slot tracker supplies (AC5).

describe('probeLeafAuditAdmission — the leaf-band audit peek', () => {
  const evidence = { freeSlots: 1, thresholdMetCount: 1, requiredFreeSlots: 2 };
  const leafCandidate = { id: 'WL-LEAF', title: 'Leaf', stage: 'audit' as const };

  const leafDeps = (overrides: Partial<Parameters<typeof probeLeafAuditAdmission>[0]> = {}) => ({
    getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: false }),
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: leafCandidate }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' as const }),
    ...overrides,
  });

  it('admits a trusted LEAF and carries the slot/threshold evidence', async () => {
    const deps = leafDeps();

    await expect(probeLeafAuditAdmission(deps, '/repo', evidence)).resolves.toEqual({
      kind: 'admitted',
      admission: { itemId: 'WL-LEAF', ...evidence },
    });
    expect(deps.getActiveAudit).toHaveBeenCalledWith('/repo');
    expect(deps.getNextAuditCandidate).toHaveBeenCalledWith('/repo');
    expect(deps.getAuditCandidateScope).toHaveBeenCalledWith('WL-LEAF', '/repo');
  });

  it.each<[string, AuditCandidateScopeResult]>([
    ['a parent', { ok: true, scope: 'parent' }],
    ['an untrustworthy { ok: false } lookup', { ok: false }],
    ['a lookup with no scope', { ok: true }],
  ])('reports %s as non-leaf (fail-closed)', async (_name, result) => {
    const deps = leafDeps({ getAuditCandidateScope: vi.fn().mockResolvedValue(result) });

    await expect(probeLeafAuditAdmission(deps, '/repo', evidence)).resolves.toEqual({
      kind: 'non-leaf',
      itemId: 'WL-LEAF',
      scope: 'parent',
    });
  });

  it('treats a throwing or absent scope lookup as a parent', async () => {
    await expect(
      probeLeafAuditAdmission(
        leafDeps({ getAuditCandidateScope: vi.fn().mockRejectedValue(new Error('wl timeout')) }),
        '/repo',
        evidence,
      ),
    ).resolves.toEqual({ kind: 'non-leaf', itemId: 'WL-LEAF', scope: 'parent' });

    await expect(
      probeLeafAuditAdmission(
        leafDeps({ getAuditCandidateScope: undefined }),
        '/repo',
        evidence,
      ),
    ).resolves.toEqual({ kind: 'non-leaf', itemId: 'WL-LEAF', scope: 'parent' });
  });

  it('reports no candidate when the audit tier is genuinely empty', async () => {
    const deps = leafDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    });

    await expect(probeLeafAuditAdmission(deps, '/repo', evidence)).resolves.toEqual({
      kind: 'no-candidate',
    });
    // No candidate → no scope lookup, no relaxation.
    expect(deps.getAuditCandidateScope).not.toHaveBeenCalled();
  });

  it('never relaxes for a budget-exhausted (needsProducerReview) candidate', async () => {
    const deps = leafDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { ...leafCandidate, needsProducerReview: true },
      }),
    });

    await expect(probeLeafAuditAdmission(deps, '/repo', evidence)).resolves.toEqual({
      kind: 'no-candidate',
    });
  });

  it('honours the active-audit single-flight check (no candidate lookup)', async () => {
    const deps = leafDeps({
      getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: true }),
    });

    await expect(probeLeafAuditAdmission(deps, '/repo', evidence)).resolves.toEqual({
      kind: 'unavailable',
    });
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['a failed active-audit lookup', { getActiveAudit: vi.fn().mockResolvedValue({ ok: false }) }],
    [
      'a failed candidate lookup',
      { getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: false, error: 'wl' }) },
    ],
    [
      'a throwing candidate lookup',
      { getNextAuditCandidate: vi.fn().mockRejectedValue(new Error('wl timeout')) },
    ],
  ])('fails closed on %s', async (_name, overrides) => {
    await expect(
      probeLeafAuditAdmission(leafDeps(overrides as never), '/repo', evidence),
    ).resolves.toEqual({ kind: 'unavailable' });
  });
});

describe('auditPinAdmits — the single-tier pin', () => {
  it('admits every candidate when no pin is in play', () => {
    expect(auditPinAdmits(undefined, 'WL-ANY')).toBe(true);
  });

  it('admits only the pinned candidate when a relaxed tick pinned one', () => {
    expect(auditPinAdmits('WL-LEAF', 'WL-LEAF')).toBe(true);
    expect(auditPinAdmits('WL-LEAF', 'WL-OTHER')).toBe(false);
  });
});

describe('dispatchDowntimeWork — the relaxed slot is pinned to one audit item', () => {
  const auditCandidate: DowntimeCandidate = { id: 'WL-AUD', title: 'Audit me', stage: 'audit' };
  const planCandidate: DowntimeCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const planHead: DowntimeHerdrItem = {
    id: 'WL-PLAN',
    title: 'Plan WL-PLAN',
    status: 'open',
    stage: 'intake_complete',
    sortIndex: 20,
  };

  it('dispatches the pinned LEAF audit on the legacy chain with 1 free slot', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      pinnedAuditItemId: 'WL-AUD',
    });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('audit');
    expect(outcome.candidate?.id).toBe('WL-AUD');
  });

  it('never dispatches another tier under the pin — the slot stays reserved', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [planHead] }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      pinnedAuditItemId: 'WL-AUD',
    });

    // plan/intake/implement are ineligible: the relaxed slot belongs to the
    // pinned audit item only.
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe(LEAF_AUDIT_PIN_HOLD_REASON);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.getNextItem).not.toHaveBeenCalled();
  });

  it('does not dispatch a DIFFERENT audit candidate than the pinned one', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: 1,
      pinnedAuditItemId: 'WL-SOMEONE-ELSE',
    });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe(LEAF_AUDIT_PIN_HOLD_REASON);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('leaves the unpinned behaviour byte-for-byte (plan still dispatches at 1 free slot)', async () => {
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo', freeSlots: 1 });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('plan');
  });
});

describe('worker tick — leaf-aware admission with a single-tier pin (AC1/AC2)', () => {
  /** Deterministic per-slot worker over a 3-slot pool. */
  function makeLeafWorker(opts: {
    requiredFreeSlots?: number;
    thresholdMs?: number;
    status?: unknown;
    deps?: Partial<DowntimeWorkerDeps>;
    recordDecision?: (entry: CoordinationLogEntry, cwd: string) => Promise<void>;
  } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: opts.thresholdMs ?? DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: opts.requiredFreeSlots ?? 2,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: 3_600_000,
      browseItemCount: 20,
    };
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(opts.status ?? threeSlotPoolStatus(1)));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      ...(opts.recordDecision ? { recordDecision: opts.recordDecision } : {}),
      ...opts.deps,
    });
    const worker = createDowntimeWorker({ poller, deps, config: () => ({ ...cfg }) });
    return { worker, deps, cfg, fetcher };
  }

  const leafCandidate = { id: 'WL-LEAF', title: 'Leaf', stage: 'audit' as const };
  const planCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const leafDeps = (overrides: Partial<DowntimeWorkerDeps> = {}): Partial<DowntimeWorkerDeps> => ({
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: leafCandidate }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    ...overrides,
  });

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('dispatches a leaf audit with only 1 of 3 slots continuously free, and nothing else', async () => {
    const { worker, deps, cfg } = makeLeafWorker({ requiredFreeSlots: 2, deps: leafDeps() });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // the single free slot's run starts

    vi.setSystemTime(start + cfg.thresholdMs - 1);
    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();

    expect(at.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    expect((deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain(
      '/skill:audit WL-LEAF',
    );
    // The relaxed single slot was NOT offered to the plan tier.
    expect(deps.getNextItem).not.toHaveBeenCalled();
  });

  it('still requires the full threshold in the relaxed band (no early admission)', async () => {
    const { worker, deps, cfg } = makeLeafWorker({ requiredFreeSlots: 2, deps: leafDeps() });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();

    vi.setSystemTime(start + cfg.thresholdMs / 2);
    const mid = await worker.tick();

    expect(mid.dispatched).toBe(false);
    expect(mid.idle).toBe(true);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('does not relax when the per-slot band is not reached (2 slots free → unchanged path)', async () => {
    const { worker, deps, cfg } = makeLeafWorker({
      requiredFreeSlots: 2,
      // 2 of 3 free = the configured minimum, so the relaxed band is never
      // entered: no peek, and the audit dispatches on the normal path.
      status: threeSlotPoolStatus(2),
      deps: leafDeps(),
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // slot-2 + slot-3 free
    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();

    // 2 continuously-free slots already satisfy the configured minimum: the
    // relaxed band is never consulted (no peek) and the audit dispatches.
    expect(at.dispatched).toBe(true);
    expect(deps.getNextAuditCandidate).toHaveBeenCalledTimes(1); // the dispatch lookup only
    expect((deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0]).toContain(
      '/skill:audit WL-LEAF',
    );
  });

  it('resets only the timer of a slot that starts processing (same-slot identity, AC5)', async () => {
    const { worker, deps, cfg, fetcher } = makeLeafWorker({
      requiredFreeSlots: 2,
      deps: leafDeps(),
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick(); // slot-3 free at t0

    // slot-3 starts processing and slot-2 frees up 5 s before the threshold:
    // the free COUNT stays 1, but no single slot has been free the full run.
    const swapAt = start + cfg.thresholdMs - 5_000;
    fetcher.mockResolvedValue(
      jsonResponseFixture({
        ...threeSlotPoolStatus(1),
        slots: [
          { slot_id: 'slot-1', is_processing: true },
          { slot_id: 'slot-2', is_processing: false },
          { slot_id: 'slot-3', is_processing: true },
        ],
      }),
    );
    vi.setSystemTime(swapAt);
    await worker.tick();

    vi.setSystemTime(start + cfg.thresholdMs + 4_000);
    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    // slot-2 must now complete its OWN full run before anything dispatches.
    vi.setSystemTime(swapAt + cfg.thresholdMs);
    expect((await worker.tick()).dispatched).toBe(true);
  });

  it('records a non-blocking leaf-audit-admission observation (AC4)', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker, cfg } = makeLeafWorker({
      requiredFreeSlots: 2,
      deps: leafDeps(),
      recordDecision,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + cfg.thresholdMs);
    await worker.tick();

    const admission = recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .find((entry) => entry.reason === 'leaf-audit-admission');

    expect(admission).toMatchObject({
      reason: 'leaf-audit-admission',
      freeSlots: 1, // the live free-slot count
      thresholdMetCount: 1, // the same slot, free for the full threshold
      requiredFreeSlots: 2,
      leafAuditItemId: 'WL-LEAF',
      leafAuditScope: 'leaf',
    });
    // An observation, never a refusal: the header token is untouched.
    expect(worker.blockReason).toBeNull();
  });
});

describe('worker tick — every fail-closed case restores today\'s behaviour (AC3)', () => {
  const leafCandidate = { id: 'WL-LEAF', title: 'Leaf', stage: 'audit' as const };
  const planCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const baseDeps = (overrides: Partial<DowntimeWorkerDeps> = {}): Partial<DowntimeWorkerDeps> => ({
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: leafCandidate }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    ...overrides,
  });

  /** Run the 3-slot band to the threshold and return the tick result + deps. */
  async function tickThroughBand(opts: {
    status?: unknown;
    deps?: Partial<DowntimeWorkerDeps>;
    recordDecision?: (entry: CoordinationLogEntry, cwd: string) => Promise<void>;
  }) {
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(opts.status ?? threeSlotPoolStatus(1)));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      ...(opts.recordDecision ? { recordDecision: opts.recordDecision } : {}),
      ...opts.deps,
    });
    const thresholdMs = DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS;
    const worker = createDowntimeWorker({
      poller,
      deps,
      config: () => ({
        enabled: true,
        thresholdMs,
        requiredFreeSlots: 2,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
        browseItemCount: 20,
      }),
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + thresholdMs);
    const result = await worker.tick();
    return { result, deps, worker };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('no candidate: no relaxation and no plan dispatch', async () => {
    const { result, deps } = await tickThroughBand({
      deps: baseDeps({
        getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
      }),
    });

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.getNextItem).not.toHaveBeenCalled();
  });

  it.each<[string, AuditCandidateScopeResult]>([
    ['a parent candidate', { ok: true, scope: 'parent' }],
    ['an untrustworthy scope lookup', { ok: false }],
  ])('%s: no relaxation, a plan pane never takes the slot', async (_name, scopeResult) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { result, deps } = await tickThroughBand({
      deps: baseDeps({ getAuditCandidateScope: vi.fn().mockResolvedValue(scopeResult) }),
      recordDecision,
    });

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.getNextItem).not.toHaveBeenCalled();
    // The relaxed band still reports WHY the audit tier was skipped.
    const skip = recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .find((entry) => entry.reason === 'audit-tier-budget-skipped');
    expect(skip).toMatchObject({
      reason: 'audit-tier-budget-skipped',
      skippedTier: 'audit',
      freeSlots: 1,
      thresholdMetCount: 1,
      requiredFreeSlots: 2,
      leafAuditItemId: 'WL-LEAF',
      leafAuditScope: 'parent',
    });
    // ...and never claims an admission it did not make.
    expect(
      recordDecision.mock.calls
        .map((call) => call[0] as CoordinationLogEntry)
        .some((entry) => entry.reason === 'leaf-audit-admission'),
    ).toBe(false);
  });

  it('an active audit (single-flight) blocks the relaxation', async () => {
    const { result, deps } = await tickThroughBand({
      deps: baseDeps({
        getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: true }),
      }),
    });

    expect(result.dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('live contention blocks the relaxation (never relax past a refusal)', async () => {
    const { result, deps } = await tickThroughBand({
      status: { ...threeSlotPoolStatus(1), contention_queue_depth: 1 },
      deps: baseDeps(),
    });

    expect(result.dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('a saturated prefill gate refuses at the proxy probe (capacity is never relaxed)', async () => {
    // WL-0MXAH6G4V004B6GN: capacity is the proxy's verdict, enforced by the
    // dry-run probe before the claim. The relaxed eligibility band may still
    // select the pinned audit candidate, but the probe refusal stops the
    // spawn — the relaxation never bypasses capacity.
    const { result, deps } = await tickThroughBand({
      status: { ...threeSlotPoolStatus(1), local_max_concurrent_prefills: 1, local_prefills_in_flight: 1 },
      deps: baseDeps({
        probeLocalAdmission: vi
          .fn()
          .mockResolvedValue({ status: 'refused', reason: 'prefill_budget_exceeded', retryAfterS: 30 }),
      }),
    });

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it.each<[string, Record<string, unknown>]>([
    ['an empty slots array', { slots: [] }],
    ['stale slot detail', { slots_stale: true }],
    ['a saturated pool', { capacity_hint: 'saturated' }],
  ])('%s fails closed before any relaxation', async (_name, overrides) => {
    const { result, deps, worker } = await tickThroughBand({
      status: { ...threeSlotPoolStatus(1), ...overrides },
      deps: baseDeps(),
    });

    expect(result.dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(worker.blockReason).not.toBeNull();
  });

  it('a relaxed tick whose pinned candidate disappears stays neutral (no cooldown, no strike)', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    // The peek sees the leaf; the dispatch re-selection returns a different
    // (also leaf) candidate, which the pin refuses.
    const getNextAuditCandidate = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, candidate: leafCandidate })
      .mockResolvedValueOnce({ ok: true, candidate: { ...leafCandidate, id: 'WL-OTHER' } });
    const { result, deps } = await tickThroughBand({
      deps: baseDeps({ getNextAuditCandidate }),
      recordDecision,
    });

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    const reasons = recordDecision.mock.calls.map((call) => (call[0] as CoordinationLogEntry).reason);
    expect(reasons).toContain('leaf-audit-admission');
    expect(reasons).toContain(LEAF_AUDIT_PIN_HOLD_REASON);
    expect(reasons).not.toContain('no-candidate');
  });
});

// ── Opt-in race-accepting leaf variant (WL-0MVV1F1P1005PO5M) ───────────
//
// Parent AC5's OPTIONAL variant: `downtimeLeafAuditImmediate` (default OFF)
// lets a POSITIVELY classified leaf audit dispatch on ONE trusted free unowned
// slot without waiting the full idle threshold. The toggle removes the WAIT
// only — every fail-closed refusal (untrustworthy per-slot detail, saturated
// pool, live contention, the prefill gate, an owned slot, an unclassifiable or
// parent candidate, the active-audit single flight) is untouched, and the
// relaxed slot stays pinned to the leaf audit so no other tier can take it.
describe('downtimeLeafAuditImmediate — opt-in race-accepting leaf admission', () => {
  const leafCandidate = { id: 'WL-LEAF', title: 'Leaf', stage: 'audit' as const };
  const planCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const leafDeps = (overrides: Partial<DowntimeWorkerDeps> = {}): Partial<DowntimeWorkerDeps> => ({
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: leafCandidate }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    ...overrides,
  });

  /** A 3-slot per-slot-mode worker whose config is mutable between ticks. */
  function makeWorker(opts: {
    status?: unknown;
    deps?: Partial<DowntimeWorkerDeps>;
    recordDecision?: (entry: CoordinationLogEntry, cwd: string) => Promise<void>;
    leafAuditImmediate?: boolean;
  } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 2,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: 3_600_000,
      browseItemCount: 20,
      leafAuditImmediate: opts.leafAuditImmediate ?? false,
    };
    const fetcher = vi
      .fn()
      .mockResolvedValue(jsonResponseFixture(opts.status ?? threeSlotPoolStatus(1)));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      ...(opts.recordDecision ? { recordDecision: opts.recordDecision } : {}),
      ...opts.deps,
    });
    const worker = createDowntimeWorker({ poller, deps, config: () => ({ ...cfg }) });
    return { worker, deps, cfg };
  }

  const promptOf = (deps: ReturnType<typeof makeDeps>, index = 0): string =>
    (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[index][0] as string;

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('OFF (default) keeps C4: the first poll of a fresh idle window never dispatches', async () => {
    const { worker, deps } = makeWorker({ deps: leafDeps() });
    vi.setSystemTime(1_000_000);

    const first = await worker.tick();

    expect(first.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    // The duration guard refuses BEFORE the candidate peek: on the default
    // path a fresh idle window costs no extra `wl` audit lookup.
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
  });

  it('ON dispatches a classified leaf audit on the FIRST poll of a 1-of-3-free pool', async () => {
    const { worker, deps } = makeWorker({ deps: leafDeps(), leafAuditImmediate: true });
    vi.setSystemTime(1_000_000);

    const first = await worker.tick();

    expect(first.dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    expect(promptOf(deps)).toContain('/skill:audit WL-LEAF');
    // The relaxed slot stayed pinned: no other tier was ever offered it.
    expect(deps.getNextItem).not.toHaveBeenCalled();
  });

  it('is read live per tick — switching OFF → ON applies without a restart', async () => {
    const { worker, deps, cfg } = makeWorker({ deps: leafDeps() });
    vi.setSystemTime(1_000_000);
    expect((await worker.tick()).dispatched).toBe(false);

    cfg.leafAuditImmediate = true;
    vi.setSystemTime(1_000_050); // still far below the idle threshold

    expect((await worker.tick()).dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('records the toggle state and slot evidence on leaf-audit-admission', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker } = makeWorker({ deps: leafDeps(), recordDecision, leafAuditImmediate: true });
    vi.setSystemTime(1_000_000);

    await worker.tick();

    const admission = recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .find((entry) => entry.reason === 'leaf-audit-admission');
    expect(admission).toMatchObject({
      reason: 'leaf-audit-admission',
      leafAuditItemId: 'WL-LEAF',
      leafAuditScope: 'leaf',
      leafAuditImmediate: true,
      freeSlots: 1,
      thresholdMetCount: 0, // no wait: the slot was free on this very poll
      requiredFreeSlots: 2,
    });
    // Still an observation, never a refusal.
    expect(worker.blockReason).toBeNull();
  });

  it('records leafAuditImmediate: false on the C4 admission when the toggle is OFF', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker, cfg } = makeWorker({ deps: leafDeps(), recordDecision });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + cfg.thresholdMs);

    await worker.tick();

    const admission = recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .find((entry) => entry.reason === 'leaf-audit-admission');
    expect(admission).toMatchObject({
      reason: 'leaf-audit-admission',
      leafAuditImmediate: false,
      thresholdMetCount: 1,
      freeSlots: 1,
    });
  });

  it('ON bypasses the proxy idle-age wait as well (all free, idle age below the threshold)', async () => {
    const youngIdle = { ...threeSlotPoolStatus(3), local_idle_seconds: 5 };

    const off = makeWorker({ status: youngIdle, deps: leafDeps() });
    vi.setSystemTime(1_000_000);
    expect((await off.worker.tick()).dispatched).toBe(false);
    expect(off.deps.spawnAgentPane).not.toHaveBeenCalled();

    const on = makeWorker({ status: youngIdle, deps: leafDeps(), leafAuditImmediate: true });
    vi.setSystemTime(1_000_000);
    expect((await on.worker.tick()).dispatched).toBe(true);
    expect(promptOf(on.deps)).toContain('/skill:audit WL-LEAF');
  });

  it.each<[string, Record<string, unknown>]>([
    ['an empty slots array', { slots: [] }],
    ['stale slot detail', { slots_stale: true }],
    ['a saturated pool', { capacity_hint: 'saturated' }],
  ])('ON still fails closed on %s', async (_name, overrides) => {
    const { worker, deps } = makeWorker({
      status: { ...threeSlotPoolStatus(1), ...overrides },
      deps: leafDeps(),
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(worker.blockReason).not.toBeNull();
  });

  it.each<[string, Record<string, unknown>]>([
    ['live contention', { contention_queue_depth: 1 }],
  ])('ON never relaxes past %s', async (_name, overrides) => {
    const { worker, deps } = makeWorker({
      status: { ...threeSlotPoolStatus(1), ...overrides },
      deps: leafDeps(),
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('ON still refuses an OWNED free slot (no unowned capacity)', async () => {
    const ownedOnly = {
      ...threeSlotPoolStatus(1),
      slots: [
        { slot_id: 'slot-1', is_processing: true },
        { slot_id: 'slot-2', is_processing: true },
        { slot_id: 'slot-3', is_processing: false, owner_session_id: 'session-live-pane' },
      ],
    };
    const { worker, deps } = makeWorker({
      status: ownedOnly,
      deps: leafDeps(),
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('ON still refuses a parent candidate and never gives the slot to another tier', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker, deps } = makeWorker({
      deps: leafDeps({
        getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
      }),
      recordDecision,
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(deps.getNextItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    const skip = recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .find((entry) => entry.reason === 'audit-tier-budget-skipped');
    expect(skip).toMatchObject({
      reason: 'audit-tier-budget-skipped',
      skippedTier: 'audit',
      leafAuditScope: 'parent',
      leafAuditImmediate: true,
    });
  });

  it('ON never dispatches a non-audit tier on the relaxed slot', async () => {
    const { worker, deps } = makeWorker({
      deps: leafDeps({
        getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
      }),
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.getNextItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('ON still honours the active-audit single flight', async () => {
    const { worker, deps } = makeWorker({
      deps: leafDeps({ getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: true }) }),
      leafAuditImmediate: true,
    });
    vi.setSystemTime(1_000_000);

    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});

// ── Closing verification: pre-change baseline parity ───────────────────
//
// Parent AC2 says the leaf-aware feature relaxes the audit gate ONLY in the
// single-free-slot band. At the configured parent minimum (2 of 3) and on an
// all-free pool every dispatch decision must therefore be identical to the
// PRE-CHANGE dispatcher: a PARENT audit still dispatches as an audit, and a
// non-audit candidate still dispatches through its own tier — same action,
// same reason, and (AC1) zero extra `wl show --children` lookups.
//
// The baseline below is the action+reason pair the pre-feature dispatcher
// produced for each fixture set, recorded from `dev` before C4 wired the
// relaxed band. Asserting the literal pair (rather than re-running the old
// build) is the AC's "asserted by tests rather than inspection": a future
// change that silently re-ranks or re-reasons a parent/non-audit dispatch
// fails here instead of in production.
describe('pre-change baseline parity — parent-audit and non-audit dispatch (AC2)', () => {
  interface BaselineDecision {
    dispatched: boolean;
    kind: string | null;
    reason: string | null;
  }
  interface BaselineRow {
    name: string;
    fixture: '2-of-3 free' | 'all free';
    freeSlots: 2 | 3;
    candidate: 'parent audit' | 'non-audit (plan)';
    expected: BaselineDecision;
    prompt: RegExp;
  }

  const auditCandidate: DowntimeCandidate = {
    id: 'WL-PARENT',
    title: 'Parent audit',
    stage: 'audit',
  };
  const planCandidate: DowntimeCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };

  const BASELINE: BaselineRow[] = [
    {
      name: '2 of 3 free + parent audit',
      fixture: '2-of-3 free',
      freeSlots: 2,
      candidate: 'parent audit',
      expected: { dispatched: true, kind: 'audit', reason: null },
      prompt: /\/skill:audit WL-PARENT/,
    },
    {
      name: '2 of 3 free + non-audit (plan)',
      fixture: '2-of-3 free',
      freeSlots: 2,
      candidate: 'non-audit (plan)',
      expected: { dispatched: true, kind: 'plan', reason: null },
      prompt: /\/skill:plan WL-PLAN/,
    },
    {
      name: 'all free + parent audit',
      fixture: 'all free',
      freeSlots: 3,
      candidate: 'parent audit',
      expected: { dispatched: true, kind: 'audit', reason: null },
      prompt: /\/skill:audit WL-PARENT/,
    },
    {
      name: 'all free + non-audit (plan)',
      fixture: 'all free',
      freeSlots: 3,
      candidate: 'non-audit (plan)',
      expected: { dispatched: true, kind: 'plan', reason: null },
      prompt: /\/skill:plan WL-PLAN/,
    },
  ];

  it('builds the baseline from the real 2-of-3 and all-free fixtures', () => {
    // Both availability states are the shipped fixtures, not ad-hoc literals:
    // a drifted fixture fails the baseline rows below rather than the point.
    expect(perSlotTwoOfThreeFree.available_slots).toBe(2);
    expect(perSlotTwoOfThreeFree.total_slots).toBe(3);
    const allFree = threeSlotPoolStatus(3);
    expect(allFree.available_slots).toBe(3);
    expect(allFree.total_slots).toBe(3);
    expect(new Set(BASELINE.map((row) => row.freeSlots))).toEqual(new Set([2, 3]));
  });

  it.each(BASELINE)('$name — action + reason match the pre-change baseline', async (row) => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({
        ok: true,
        candidate: row.candidate === 'parent audit' ? auditCandidate : null,
      }),
      // The pre-change conservative gate: the parent scope is the neutral
      // default. It must never be consulted at/above the parent minimum.
      getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      freeSlots: row.freeSlots,
    });

    expect({
      dispatched: outcome.dispatched,
      kind: outcome.kind ?? null,
      reason: outcome.reason ?? null,
    }).toEqual(row.expected);
    expect((deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.calls[0][0]).toMatch(row.prompt);
    // AC1 parity: the normal-case dispatch costs ZERO extra `wl` scope lookups.
    expect(deps.getAuditCandidateScope).not.toHaveBeenCalled();
  });
});

// ── Closing verification: scripted decision-log scenario ───────────────
//
// AC3 requires a scripted scenario that captures the decision-log output for
// (a) 1 free slot + leaf → dispatch, (b) 1 free slot + parent →
// `audit-tier-budget-skipped`, (c) 1 free slot + `slots_stale` → no dispatch.
// The scenario lives in `scripts/leaf-audit-decision-log-scenario.ts` so the
// excerpts reported on the parent work item are reproducible; this test pins
// exactly what that script reports.
describe('scripted decision-log scenario — dispatch / budget-skip / stale slots (AC3)', () => {
  it('captures the three decision-log excerpts attached to the parent work item', async () => {
    const captures = await runLeafAuditDecisionLogScenario();

    expect(captures.map((capture) => capture.name)).toEqual([
      '1-free-slot-leaf',
      '1-free-slot-parent',
      '1-free-slot-slots-stale',
    ]);

    // (a) a leaf audit consumes the single free slot and nothing else.
    expect(captures[0]).toMatchObject({
      dispatched: true,
      tier: 'audit',
      spawnedItemId: 'WL-LEAF',
      blockReason: null,
    });
    expect(captures[0].decisions).toEqual([
      {
        reason: 'leaf-audit-admission',
        freeSlots: 1,
        totalSlots: 3,
        thresholdMetCount: 1,
        requiredFreeSlots: 2,
        leafAuditItemId: 'WL-LEAF',
        leafAuditScope: 'leaf',
        leafAuditImmediate: false,
      },
      // A successful dispatch is now a decision too (WL-0MWKY141H002LULI):
      // the fairness metric records the slot evidence for the dispatch.
      { reason: 'dispatched', freeSlots: 1, totalSlots: 3 },
    ]);

    // (b) a parent audit is skipped (fail-closed) with the budget-skip token.
    expect(captures[1]).toMatchObject({
      dispatched: false,
      tier: 'none',
      spawnedItemId: null,
      blockReason: null, // an observation, never a refusal token
    });
    expect(captures[1].decisions).toEqual([
      {
        reason: 'audit-tier-budget-skipped',
        freeSlots: 1,
        totalSlots: 3,
        thresholdMetCount: 1,
        requiredFreeSlots: 2,
        leafAuditItemId: 'WL-PARENT',
        leafAuditScope: 'parent',
        leafAuditImmediate: false,
        skippedTier: 'audit',
      },
    ]);

    // (c) stale slot detail is unusable availability → no dispatch at all.
    expect(captures[2]).toMatchObject({
      dispatched: false,
      tier: 'none',
      spawnedItemId: null,
      blockReason: 'no-slots',
    });
    expect(captures[2].decisions).toEqual([
      // The resolved branch is attached to every polled entry
      // (WL-0MX4TH1IZ002M5DU AC5): 2-of-3 here (no slot continuously free yet).
      {
        reason: 'slots-unavailable',
        freeSlots: 0,
        totalSlots: 3,
        thresholdMetCount: 0,
        requiredFreeSlots: 2,
      },
    ]);
  });

  it('captures the decisions when a saturated host delays every log append', async () => {
    // Regression pin (WL-0MW0YD2T6004FRDJ): decision entries are written
    // fire-and-forget, so the scenario used to read the log back after a
    // fixed 25 ms sleep. On a saturated host that append landed later and
    // the captures came back EMPTY — red on the same tree that passed on
    // `--rerun-failures`. The scenario now awaits the in-flight appends, so
    // a slow append only makes it slower, never emptier.
    const delayed = await runLeafAuditDecisionLogScenario({ decisionLogDelayMs: 150 });

    expect(delayed.map((capture) => capture.decisions.map((entry) => entry.reason))).toEqual([
      ['leaf-audit-admission', 'dispatched'],
      ['audit-tier-budget-skipped'],
      ['slots-unavailable'],
    ]);
    // The dispatch outcomes are unchanged by the delay — only the wait is.
    expect(delayed.map((capture) => capture.dispatched)).toEqual([true, false, false]);
  });
});

// ── Closing verification: parent AC6 traceability ─────────────────────
//
// AC5 requires the closing slice to assert every test obligation parent AC6
// names — leaf-vs-parent classification, children-query failure → parent
// gate, per-slot idle tracking integration and the race-accepting toggle.
// The deep coverage lives in the groups above (C1/C3/C4/C6); this group is
// the closing traceability gate: one targeted assertion per obligation,
// through the exact seam the AC names.
describe('parent AC6 traceability — every listed test obligation is asserted (AC5)', () => {
  const leafCandidate = { id: 'WL-LEAF', title: 'Leaf', stage: 'audit' as const };
  const planCandidate = {
    id: 'WL-PLAN',
    title: 'Prep task',
    stage: 'intake_complete',
    status: 'open',
  };
  const leafDeps = (overrides: Partial<DowntimeWorkerDeps> = {}): Partial<DowntimeWorkerDeps> => ({
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: leafCandidate }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'leaf' }),
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: planCandidate }),
    ...overrides,
  });

  /** A 3-slot, 1-free band worker with a mutable config (per-slot identity). */
  function makeBandWorker(opts: {
    deps?: Partial<DowntimeWorkerDeps>;
    recordDecision?: (entry: CoordinationLogEntry, cwd: string) => Promise<void>;
    leafAuditImmediate?: boolean;
  } = {}) {
    const cfg = {
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: 2,
      model: 'plan',
      cwd: '/repo',
      noCandidateCooldownMs: 3_600_000,
      browseItemCount: 20,
      leafAuditImmediate: opts.leafAuditImmediate ?? false,
    };
    const fetcher = vi.fn().mockResolvedValue(jsonResponseFixture(threeSlotPoolStatus(1)));
    const poller = createDowntimePoller('http://proxy:8000', fetcher);
    const deps = makeDeps({
      ...(opts.recordDecision ? { recordDecision: opts.recordDecision } : {}),
      ...opts.deps,
    });
    const worker = createDowntimeWorker({ poller, deps, config: () => ({ ...cfg }) });
    return { worker, deps, cfg, fetcher };
  }

  const decisionsOf = (
    recordDecision: ReturnType<typeof vi.fn>,
    reason: string,
  ): CoordinationLogEntry[] =>
    recordDecision.mock.calls
      .map((call) => call[0] as CoordinationLogEntry)
      .filter((entry) => entry.reason === reason);

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('obligation 1 — leaf vs parent classification decides only inside the single-slot band', async () => {
    const scopes: Record<string, AuditCandidateScopeResult> = {
      'WL-LEAF': { ok: true, scope: 'leaf' },
      'WL-PARENT': { ok: true, scope: 'parent' },
    };
    const getAuditCandidateScope = vi.fn(
      async (itemId: string): Promise<AuditCandidateScopeResult> => scopes[itemId],
    );
    const deps = { getAuditCandidateScope };

    // At the parent minimum classification is irrelevant: both are eligible,
    // and the lookup is never made (pre-change behaviour byte-for-byte).
    await expect(
      auditItemEligible(deps, { id: 'WL-LEAF' }, DOWNTIME_AUDIT_MIN_FREE_SLOTS, '/repo'),
    ).resolves.toBe(true);
    await expect(
      auditItemEligible(deps, { id: 'WL-PARENT' }, DOWNTIME_AUDIT_MIN_FREE_SLOTS, '/repo'),
    ).resolves.toBe(true);
    expect(getAuditCandidateScope).not.toHaveBeenCalled();

    // In the band the classification is the ONLY difference between the two.
    await expect(auditItemEligible(deps, { id: 'WL-LEAF' }, 1, '/repo')).resolves.toBe(true);
    await expect(auditItemEligible(deps, { id: 'WL-PARENT' }, 1, '/repo')).resolves.toBe(false);
  });

  it.each<[string, ReturnType<typeof vi.fn>]>([
    ['an explicit { ok: false } children query', vi.fn().mockResolvedValue({ ok: false })],
    ['a throwing children query', vi.fn().mockRejectedValue(new Error('wl show failed'))],
  ])('obligation 2 — %s restores the parent gate in the band', async (_name, getAuditCandidateScope) => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker, deps, cfg } = makeBandWorker({
      deps: leafDeps({ getAuditCandidateScope }),
      recordDecision,
    });
    const start = 1_000_000;
    vi.setSystemTime(start);
    await worker.tick();
    vi.setSystemTime(start + cfg.thresholdMs);

    const result = await worker.tick();

    expect(result.dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    // A parent-gate skip is a neutral fall-through, never another tier on
    // the reserved slot.
    expect(deps.getNextItem).not.toHaveBeenCalled();
    expect(decisionsOf(recordDecision, 'audit-tier-budget-skipped')).toHaveLength(1);
    expect(decisionsOf(recordDecision, 'audit-tier-budget-skipped')[0]).toMatchObject({
      skippedTier: 'audit',
      leafAuditScope: 'parent',
    });
    expect(decisionsOf(recordDecision, 'leaf-audit-admission')).toHaveLength(0);
  });

  it('obligation 3 — the per-slot idle tracker feeds the admission evidence', async () => {
    const recordDecision = vi.fn().mockResolvedValue(undefined);
    const { worker, cfg } = makeBandWorker({ deps: leafDeps(), recordDecision });
    const start = 1_000_000;
    vi.setSystemTime(start);

    // The same slot has not yet been free for the full threshold: no admission.
    await worker.tick();
    expect(decisionsOf(recordDecision, 'leaf-audit-admission')).toHaveLength(0);

    vi.setSystemTime(start + cfg.thresholdMs);
    const at = await worker.tick();

    expect(at.dispatched).toBe(true);
    const admissions = decisionsOf(recordDecision, 'leaf-audit-admission');
    expect(admissions).toHaveLength(1);
    // `thresholdMetCount` is the per-slot tracker's count of slots free for
    // the FULL threshold (WL-0MSG7P9N8009PCKG) — the integration AC6 names.
    expect(admissions[0]).toMatchObject({
      thresholdMetCount: 1,
      freeSlots: 1,
      requiredFreeSlots: 2,
      leafAuditItemId: 'WL-LEAF',
      leafAuditImmediate: false,
    });
  });

  it('obligation 4 — the race-accepting toggle is opt-in (OFF by default) and read live', async () => {
    // Default OFF is the fail-closed policy: the duration wait is unchanged.
    expect(DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE).toBe(false);
    expect(defaultSettings.downtimeLeafAuditImmediate).toBe(false);

    const { worker, deps, cfg } = makeBandWorker({ deps: leafDeps() });
    vi.setSystemTime(1_000_000);

    // OFF: a fresh idle window never dispatches on the first poll.
    expect((await worker.tick()).dispatched).toBe(false);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();

    // ON (read live, no restart): the same first poll admits the leaf audit.
    cfg.leafAuditImmediate = true;
    vi.setSystemTime(1_000_050);
    expect((await worker.tick()).dispatched).toBe(true);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });
});
