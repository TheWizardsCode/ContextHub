/**
 * packages/herdr/src/downtime-worker.audit-precedence.test.ts — test-first
 * contract for the audit-first precedence rule (parent WL-0MY1K4TY0004R02W
 * AC1, producer decision (a); work item WL-0MY1N0PAV009GVEW).
 *
 * The rule pinned here:
 *
 *   - AUDIT-first: an audit-eligible item (`completed` + `in_review` + no
 *     fresh audit + inside the 7-day recency window) ranks ahead of every
 *     non-`critical` dispatchable item (plan / intake / risk-effort /
 *     non-critical implement).
 *   - CRITICAL-beats-audit (producer decision `a`): an audit-eligible item
 *     ranks BEHIND every `critical` item at every hour — critical work is
 *     never delayed by the review-queue drain.
 *   - Eligibility is the existing `classifyItemForDispatch` predicate — a
 *     fresh-audited, producer-review-held, assignee-held, soft-deleted or
 *     future-`startOn` item is NOT audit-eligible, so the precedence rule
 *     does not fire for it.
 *
 * Both halves are asserted on BOTH paths so offer and dispatch cannot drift:
 *
 *   - offer path:    `computeMostImportantItem` (the coordination check-in);
 *   - dispatch path: `dispatchFromHerdrList` (the Herdr list-head filter
 *                    chain) and `dispatchFromOwnHead` (own-backlog fallback /
 *                    audit-batch continuation / registered-root sweep).
 *
 * Head order: the non-audit candidate is deliberately listed FIRST in the
 * head. The canonical ranking (`selectWorkItems`) happens to float the review
 * band above the `others` slice, so a head-order-dependent test would pass
 * for the WRONG reason — it would be asserting the display window, not the
 * dispatch rule (the parent requires the rule to be explicit and tested, not
 * emergent). Listing the feature candidate first pins that the filter chain /
 * offer loop itself enforces the precedence rule regardless of arrival order.
 *
 * RED-FIRST: against the unmodified production code the `audit-beats-*`
 * tests fail (the feature candidate is dispatched / offered first). The
 * `critical-beats-audit` and "non-eligible item" cases are green regression
 * guards — invariants the implementation must NOT break.
 *
 * RED WITNESS (repo TDD pattern): every spec that pins missing behaviour is
 * committed under vitest `it.fails(...)` so the red baseline commits green.
 * The implementation child WL-0MY1N7QTK0082BHZ flips each `it.fails` to `it`
 * as its dispatch-path rule + overnight gate land (the green `it` bodies are
 * regression pins that must stay green throughout).
 */

import { describe, it, expect } from 'vitest';

import {
  computeAuditEligibleDepth,
  computeMostImportantItem,
  type DowntimeHerdrItem,
} from './downtime-worker.js';
import { dispatchFromHerdrList } from './downtime-worker.dispatch-filter.js';
import { dispatchFromOwnHead } from './downtime-worker.head-scan.js';
import {
  auditEligibleHerdrItem,
  featureWorkHerdrItem,
  makeDeps,
  ownHeadScanCtx,
} from './downtime-worker.fixtures.js';

// Fixed clock for the offer path (`computeMostImportantItem` takes `now`) and
// for the fixture `updatedAt` timestamps. The dispatch paths read `Date.now()`
// internally, so their audit fixtures default to the real clock (recent).
const NOW = Date.parse('2026-12-24T12:00:00Z');

// ── dispatchFromHerdrList scaffolding ─────────────────────────────────

type ListCtx = Parameters<typeof dispatchFromHerdrList>[2];
type ListFlags = Parameters<typeof dispatchFromHerdrList>[3];

function listCtx(): ListCtx {
  return {
    cwd: '/repo',
    model: 'plan',
    frozen: false,
    cpuSaturated: false,
    panesEligible: true,
    auditSlotBudget: undefined,
    reviewGate: null,
    markerStaleWindowMs: 2 * 60 * 60 * 1000,
    nonTerminalCooldownMs: 30 * 60 * 1000,
    maxAttempts: 3,
    inFlight: { available: true, itemIds: new Set<string>() },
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

// ── Feature-work candidate matrix ─────────────────────────────────────

/** One non-critical feature-work candidate of each non-audit dispatch kind. */
const FEATURE_CANDIDATES: Array<{
  kind: 'intake' | 'plan' | 'risk-effort' | 'implement';
  make: () => DowntimeHerdrItem;
}> = [
  { kind: 'intake', make: () => featureWorkHerdrItem('WL-FEAT', 'idea') },
  { kind: 'plan', make: () => featureWorkHerdrItem('WL-FEAT', 'intake_complete') },
  {
    kind: 'risk-effort',
    make: () =>
      featureWorkHerdrItem('WL-FEAT', 'plan_complete', { risk: undefined, effort: undefined }),
  },
  { kind: 'implement', make: () => featureWorkHerdrItem('WL-FEAT', 'plan_complete') },
];

// ── Dispatch path: dispatchFromHerdrList ──────────────────────────────

describe('audit-first precedence — dispatchFromHerdrList (filter chain)', () => {
  it.fails.each(FEATURE_CANDIDATES)(
    'audit-beats-feature-work: selects the audit-eligible item ahead of a $kind candidate listed first',
    async ({ kind, make }) => {
      const deps = makeDeps();
      const head = [make(), auditEligibleHerdrItem('WL-AUD')];

      const outcome = await dispatchFromHerdrList(deps, head, listCtx(), listFlags());

      // The feature candidate is listed first in the head, yet the filter
      // chain must select the audit-eligible item — never the ${kind} work.
      expect(
        outcome?.candidate?.id,
        `audit-first precedence violated: the ${kind} candidate was selected instead of the audit-eligible item`,
      ).toBe('WL-AUD');
      expect(outcome?.dispatched).toBe(true);
      expect(outcome?.kind).toBe('audit');
    },
  );

  it('critical-beats-audit: selects a critical candidate even when the audit-eligible item is listed first', async () => {
    const deps = makeDeps();
    const head = [
      auditEligibleHerdrItem('WL-AUD'),
      featureWorkHerdrItem('WL-CRIT', 'plan_complete', { priority: 'critical' }),
    ];

    const outcome = await dispatchFromHerdrList(deps, head, listCtx(), listFlags());

    expect(outcome?.dispatched).toBe(true);
    expect(
      outcome?.candidate?.id,
      'critical-beats-audit violated on the list-head scan: a critical candidate must outrank an audit-eligible item',
    ).toBe('WL-CRIT');
    expect(outcome?.kind).toBe('implement');
  });
});

// ── Dispatch path: dispatchFromOwnHead ────────────────────────────────

describe('audit-first precedence — dispatchFromOwnHead (own-head scan)', () => {
  it.fails.each(FEATURE_CANDIDATES)(
    'audit-beats-feature-work: selects the audit-eligible item ahead of a $kind candidate listed first',
    async ({ kind, make }) => {
      const deps = makeDeps();
      const ctx = ownHeadScanCtx({ head: [make(), auditEligibleHerdrItem('WL-AUD')], tail: [] });

      const outcome = await dispatchFromOwnHead(
        deps,
        { model: 'plan', cwd: '/repo' },
        ctx,
        Date.now(),
      );

      expect(
        outcome?.candidate?.id,
        `audit-first precedence violated on the own-head scan: the ${kind} candidate was selected instead of the audit-eligible item`,
      ).toBe('WL-AUD');
      expect(outcome?.dispatched).toBe(true);
      expect(outcome?.kind).toBe('audit');
    },
  );

  it.fails(
    'critical-beats-audit: selects a critical candidate even when the audit-eligible item is listed first',
    async () => {
      const deps = makeDeps();
      const ctx = ownHeadScanCtx({
      head: [
        auditEligibleHerdrItem('WL-AUD'),
        featureWorkHerdrItem('WL-CRIT', 'plan_complete', { priority: 'critical' }),
      ],
      tail: [],
    });

    const outcome = await dispatchFromOwnHead(
      deps,
      { model: 'plan', cwd: '/repo' },
      ctx,
      Date.now(),
    );

    expect(outcome?.dispatched).toBe(true);
    expect(
      outcome?.candidate?.id,
      'critical-beats-audit violated on the own-head scan: a critical candidate must outrank an audit-eligible item',
    ).toBe('WL-CRIT');
    expect(outcome?.kind).toBe('implement');
  });
});

// ── Offer path: computeMostImportantItem ──────────────────────────────

describe('audit-first precedence — computeMostImportantItem (offer path)', () => {
  it.fails.each(FEATURE_CANDIDATES)(
    'audit-beats-feature-work: offers the audit-eligible item ahead of a $kind candidate listed first',
    async ({ kind, make }) => {
      const deps = makeDeps({
        getHerdrListHead: async () => ({
          ok: true as const,
          items: [make(), auditEligibleHerdrItem('WL-AUD', {}, NOW)],
        }),
      });

      const result = await computeMostImportantItem(deps, '/repo', NOW, 20);

      expect(result.ok).toBe(true);
      if (!result.ok || 'noCandidate' in result) {
        throw new Error(
          `audit-first precedence violated on the offer path: the ${kind} candidate was offered instead of the audit-eligible item (no candidate offered)`,
        );
      }
      if (!('candidate' in result)) {
        throw new Error(
          `audit-first precedence violated on the offer path: expected the audit-eligible item, got a non-item offer result`,
        );
      }
      expect(
        result.candidate?.id,
        `audit-first precedence violated on the offer path: the ${kind} candidate was offered instead of the audit-eligible item`,
      ).toBe('WL-AUD');
      expect(result.kind).toBe('audit');
    },
  );

  it('critical-beats-audit: offers a critical candidate even when the audit-eligible item is listed first', async () => {
    const deps = makeDeps({
      getHerdrListHead: async () => ({
        ok: true as const,
        items: [
          auditEligibleHerdrItem('WL-AUD', {}, NOW),
          featureWorkHerdrItem('WL-CRIT', 'plan_complete', { priority: 'critical' }),
        ],
      }),
    });

    const result = await computeMostImportantItem(deps, '/repo', NOW, 20);

    expect(result.ok).toBe(true);
    if (!result.ok || !('candidate' in result)) {
      throw new Error('critical-beats-audit violated on the offer path: no critical candidate offered');
    }
    expect(
      result.candidate?.id,
      'critical-beats-audit violated on the offer path: a critical candidate must outrank an audit-eligible item',
    ).toBe('WL-CRIT');
    expect(result.kind).toBe('implement');
  });
});

// ── Eligibility reuse: the rule does not fire for non-eligible items ──

describe('audit-first precedence — eligibility reuse (non-eligible items do not trigger precedence)', () => {
  const now = Date.now();
  const futureStart = new Date(now + 2 * 24 * 60 * 60 * 1000).toISOString();
  const ineligibleCases: Array<{
    reason: string;
    overrides: Partial<DowntimeHerdrItem>;
  }> = [
    {
      reason: 'fresh-audited',
      overrides: {
        updatedAt: new Date(now - 60_000).toISOString(),
        auditedAt: new Date(now - 60_000).toISOString(),
      },
    },
    { reason: 'producer-review hold', overrides: { needsProducerReview: true } },
    { reason: 'assignee hold', overrides: { assignee: 'producer' } },
    { reason: 'soft-deleted', overrides: { deletedBy: 'operator' } },
    { reason: 'future startOn', overrides: { startOn: futureStart } },
  ];

  it.each(ineligibleCases)(
    'a $reason completed/in_review item is not audit-eligible (depth 0), so feature work still dispatches',
    async ({ reason, overrides }) => {
      const ineligible = auditEligibleHerdrItem('WL-AUD', overrides, now);

      // The single eligibility predicate defines depth — no second predicate.
      expect(
        computeAuditEligibleDepth([ineligible], now),
        `${reason} item must not count toward audit-eligible depth`,
      ).toBe(0);

      // Dispatch path: the rule must not fire — the feature work dispatches.
      const deps = makeDeps();
      const outcome = await dispatchFromHerdrList(
        deps,
        [ineligible, featureWorkHerdrItem('WL-FEAT', 'intake_complete')],
        listCtx(),
        listFlags(),
      );
      expect(
        outcome?.candidate?.id,
        `precedence rule fired for a ${reason} item: expected the feature candidate to dispatch`,
      ).toBe('WL-FEAT');
      expect(outcome?.kind).toBe('plan');

      // Offer path: same verdict — the feature work is offered.
      const offerDeps = makeDeps({
        getHerdrListHead: async () => ({
          ok: true as const,
          items: [ineligible, featureWorkHerdrItem('WL-FEAT', 'intake_complete')],
        }),
      });
      const offer = await computeMostImportantItem(offerDeps, '/repo', now, 20);
      expect(offer.ok).toBe(true);
      if (!offer.ok || !('candidate' in offer)) {
        throw new Error(
          `precedence rule fired for a ${reason} item on the offer path: no feature candidate offered`,
        );
      }
      expect(offer.candidate?.id).toBe('WL-FEAT');
      expect(offer.kind).toBe('plan');
    },
  );
});
