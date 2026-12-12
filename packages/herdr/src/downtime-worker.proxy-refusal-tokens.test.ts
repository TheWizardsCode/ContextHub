/**
 * packages/herdr/src/downtime-worker.proxy-refusal-tokens.test.ts — pins the
 * proxy refusal-reason → decision-log token mapping (WL-0MXAH6GUU001FIXL).
 *
 * The mapping exists so the dispatcher can start trusting the proxy's
 * admission verdict WITHOUT rewriting the decision log's vocabulary of
 * record. These tests are the pin:
 *
 *  - AC2 — the table covers the proxy's FULL documented refusal vocabulary,
 *    and the historical `prefill-gate` / `prefill-cap` / `prefill-eta` /
 *    `capacity-saturated` situations still emit those exact tokens.
 *  - AC3 — an unmapped/new proxy reason falls back to the documented neutral
 *    token (never a crash, never a silent drop) and is reported at a
 *    discoverable severity.
 *  - AC4 — `decisionHeaderToken` returns a stable short token for every
 *    mapped reason.
 *  - AC6 — the decision-log line shape for the three existing prefill tokens
 *    is unchanged (no new evidence field on an identity mapping), so
 *    historical log queries keep matching.
 */

import { describe, expect, it, vi } from 'vitest';

import type { CoordinationLogEntry } from './downtime-log.js';
import { isCapacityRefusal } from './capacity-starvation.js';
import { decisionHeaderToken } from './downtime-worker.decision-token.js';
import {
  DOCUMENTED_PROXY_ADMIT_REASONS,
  NEUTRAL_PROXY_REFUSAL_TOKEN,
  PROXY_REFUSAL_TOKEN_MAP,
  isDocumentedProxyAdmitReason,
  mapProxyRefusalReason,
  pinKnownProxyRefusalReason,
  pinProxyRefusalReason,
} from './downtime-worker.proxy-refusal-tokens.js';
import {
  recordDecision,
  type OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';

// ── The proxy's FULL documented refusal vocabulary ────────────────────
//
// Source of record (llm-manager, READ-ONLY from here):
//   - `proxy/docs/routing.md` → "Exit from the local route" reason table
//     (`eta_exceeds_budget`, `eta_exceeds_budget_direct`,
//     `prefill_eta_exceeds_deadline`, `prefill_eta_exceeds_safety_budget`,
//     `prefill_budget_exceeded`, `prefill_eta_exceeds_capacity`,
//     `context_too_large`);
//   - `proxy/proxy/prefill_eta.evaluate_admission` (the `/llama/local/reserve`
//     verdict's reason tokens, including the `/reserve` 429 body);
//   - the reserve-handshake reasons ContextHub already documents
//     (`prefill-gate`, `queue-full`, `reserved-fallback`).
//
// A NEW proxy reason must be added here (and to the table + the docs table),
// never silently absorbed: the "every row is expected" assertion turns an
// intentional vocabulary change into a test update instead of an unnoticed
// log-vocabulary drift.
const DOCUMENTED_PROXY_REFUSAL_TOKENS: ReadonlyArray<readonly [string, string]> = [
  // Identity rows — already decision-log tokens of record.
  ['prefill-gate', 'prefill-gate'],
  ['queue-full', 'queue-full'],
  ['reserved-fallback', 'reserved-fallback'],
  // Temporal (ETA/time-bound) refusals → `prefill-eta`.
  ['eta_exceeds_budget', 'prefill-eta'],
  ['eta_exceeds_budget_direct', 'prefill-eta'],
  ['prefill_eta_exceeds_deadline', 'prefill-eta'],
  ['prefill_eta_exceeds_safety_budget', 'prefill-eta'],
  // Capacity (`too_large`) refusals → `prefill-cap` / `capacity-saturated`.
  ['prefill_budget_exceeded', 'prefill-cap'],
  ['prefill_eta_exceeds_capacity', 'capacity-saturated'],
  ['context_too_large', 'capacity-saturated'],
];

/** The decision-log tokens a mapped reason may emit (the vocabulary of record). */
const DECISION_LOG_REFUSAL_TOKENS: ReadonlySet<string> = new Set([
  'prefill-gate',
  'prefill-cap',
  'prefill-eta',
  'capacity-saturated',
  'queue-full',
  'reserved-fallback',
  NEUTRAL_PROXY_REFUSAL_TOKEN,
]);

// ── AC2 — the table covers the documented set ────────────────────────

describe('proxy reason → decision-log token table (AC2)', () => {
  it.each(DOCUMENTED_PROXY_REFUSAL_TOKENS)(
    'maps the proxy reason %s onto %s',
    (proxyReason, expectedToken) => {
      const mapping = mapProxyRefusalReason(proxyReason);
      expect(mapping.token).toBe(expectedToken);
      expect(mapping.unmapped).toBe(false);
      // The proxy's own reason is never lost.
      expect(mapping.proxyReason).toBe(proxyReason);
    },
  );

  it('covers the FULL documented proxy refusal vocabulary, with no stray rows', () => {
    expect([...PROXY_REFUSAL_TOKEN_MAP.map((row) => row.reason)].sort()).toEqual(
      DOCUMENTED_PROXY_REFUSAL_TOKENS.map(([reason]) => reason).sort(),
    );
  });

  it('emits only decision-log tokens of record — never a bare proxy token', () => {
    for (const row of PROXY_REFUSAL_TOKEN_MAP) {
      expect(DECISION_LOG_REFUSAL_TOKENS).toContain(row.token);
    }
  });

  it('keeps every identity row byte-identical (historical queries keep matching)', () => {
    const identityReasons = ['prefill-gate', 'queue-full', 'reserved-fallback'];
    for (const reason of identityReasons) {
      expect(mapProxyRefusalReason(reason).token).toBe(reason);
    }
  });

  it('still emits every historical capacity token for the equivalent verdict', () => {
    // AC2's literal claim: a proxied capacity situation that used to emit one
    // of these four tokens still emits it.
    const emitted = new Set(
      DOCUMENTED_PROXY_REFUSAL_TOKENS.map(([, token]) => token),
    );
    for (const token of ['prefill-gate', 'prefill-cap', 'prefill-eta', 'capacity-saturated']) {
      expect(emitted).toContain(token);
    }
  });

  it('classifies the proxy admit (inert) reasons as NON-refusal, never mapped', () => {
    for (const reason of DOCUMENTED_PROXY_ADMIT_REASONS) {
      expect(isDocumentedProxyAdmitReason(reason)).toBe(true);
      expect(PROXY_REFUSAL_TOKEN_MAP.some((row) => row.reason === reason)).toBe(false);
    }
    // A refusal reason is not silently reclassified as an admit reason.
    for (const [reason] of DOCUMENTED_PROXY_REFUSAL_TOKENS) {
      expect(isDocumentedProxyAdmitReason(reason)).toBe(false);
    }
  });
});

// ── AC3 — neutral fallback + discoverable gap ────────────────────────

describe('unmapped proxy reasons (AC3)', () => {
  it.each([
    'a_reason_invented_tomorrow',
    // Exact matching: a suffixed variant is a vocabulary change, not a guess.
    'prefill_eta_exceeds_deadline_v2',
    'eta_exceeds_budget ',
    '',
  ])('falls back to the neutral token for %j, never throwing', (reason) => {
    let mapping: ReturnType<typeof mapProxyRefusalReason> | undefined;
    expect(() => {
      mapping = mapProxyRefusalReason(reason);
    }).not.toThrow();
    expect(mapping?.token).toBe(NEUTRAL_PROXY_REFUSAL_TOKEN);
    expect(mapping?.unmapped).toBe(true);
    // Never silently dropped: the caller still has the verbatim reason.
    expect(mapping?.proxyReason).toBe(reason);
  });

  it('keeps the neutral token out of the capacity-refusal set', () => {
    // An unknown reason must not be able to fake a capacity-starvation
    // episode (capacity-starvation.ts documents that conservative rule).
    expect(isCapacityRefusal(NEUTRAL_PROXY_REFUSAL_TOKEN)).toBe(false);
  });

  it('reports the gap through the dispatcher diagnostic sink at record time', () => {
    const diagnostics = vi.fn();
    const deps = { diagnostics };

    const pinned = pinProxyRefusalReason('brand_new_proxy_reason', { freeSlots: 1 }, deps);

    expect(pinned.reason).toBe(NEUTRAL_PROXY_REFUSAL_TOKEN);
    expect(pinned.fields).toMatchObject({
      proxyReason: 'brand_new_proxy_reason',
      proxyReasonUnmapped: true,
      // The caller's evidence survives the rewrite.
      freeSlots: 1,
    });
    // Severity that makes the gap discoverable, naming the reason and the fix.
    expect(diagnostics).toHaveBeenCalledTimes(1);
    const line = diagnostics.mock.calls[0]?.[0] as string;
    expect(line).toMatch(/WARN/);
    expect(line).toContain('brand_new_proxy_reason');
    expect(line).toContain('downtime-worker.proxy-refusal-tokens.ts');
  });

  it('does not warn when every reason maps', () => {
    const diagnostics = vi.fn();

    pinProxyRefusalReason('eta_exceeds_budget', {}, { diagnostics });

    expect(diagnostics).not.toHaveBeenCalled();
  });

  it('leaves herdr\'s OWN vocabulary untouched at the decision-log writer', () => {
    // The writer sees herdr tokens (`no-candidate`, `slots-unavailable`, …) as
    // well as proxy reasons: a herdr token must never be renamed to the
    // neutral proxy token nor flagged as a proxy vocabulary gap.
    for (const reason of ['no-candidate', 'slots-unavailable', 'review-queue-hold']) {
      const pinned = pinKnownProxyRefusalReason(reason, { freeSlots: 0 });
      expect(pinned.reason).toBe(reason);
      expect(pinned.unmapped).toBe(false);
      expect(pinned.fields).toEqual({ freeSlots: 0 });
    }
  });

  it('still rewrites a KNOWN proxy reason at the decision-log writer', () => {
    const pinned = pinKnownProxyRefusalReason('prefill_eta_exceeds_deadline', {});

    expect(pinned.reason).toBe('prefill-eta');
    expect(pinned.fields).toEqual({ proxyReason: 'prefill_eta_exceeds_deadline' });
    expect(pinned.unmapped).toBe(false);
  });
});

// ── AC4 — a stable short header token for every mapped reason ─────────

describe('decisionHeaderToken for every mapped reason (AC4)', () => {
  it.each(DOCUMENTED_PROXY_REFUSAL_TOKENS)(
    'gives %s a stable, non-empty header token',
    (proxyReason) => {
      const mapping = mapProxyRefusalReason(proxyReason);
      const header = decisionHeaderToken(mapping.token);

      expect(header.length).toBeGreaterThan(0);
      // Short enough for the worklist's `[downtime held: …]` label.
      expect(header.length).toBeLessThanOrEqual(24);
      // Stable across calls, and identical to the mapping's own projection.
      expect(decisionHeaderToken(mapping.token)).toBe(header);
      expect(mapping.headerToken).toBe(header);
      // The header segment carries no whitespace (single label segment).
      expect(header).not.toMatch(/\s/);
    },
  );

  it('keeps the historical capacity tokens distinguishable in the header', () => {
    const historical = ['prefill-gate', 'prefill-cap', 'prefill-eta', 'capacity-saturated'];
    const headers = new Set(historical.map((token) => decisionHeaderToken(token)));
    expect(headers.size).toBe(historical.length);
    // Every one of them is reachable from the mapping table (AC2).
    const emitted = new Set(PROXY_REFUSAL_TOKEN_MAP.map((row) => row.token));
    for (const token of historical) expect(emitted).toContain(token);
  });
});

// ── AC6 — the decision-log line shape is unchanged for the old tokens ──

describe('decision-log line shape (AC6)', () => {
  it.each(['prefill-gate', 'prefill-cap', 'prefill-eta'])(
    'records %s with no new evidence field (identity mapping)',
    async (reason) => {
      const { ctx, entries } = makeRecordHarness();

      await recordDecision(ctx, '/repo', reason, { freeSlots: 1 }, {});

      expect(entries).toHaveLength(1);
      const entry = entries[0] as unknown as Record<string, unknown>;
      expect(entry.reason).toBe(reason);
      // The historical line shape is byte-shape-identical: no mapping evidence.
      expect(entry).not.toHaveProperty('proxyReason');
      expect(entry).not.toHaveProperty('proxyReasonUnmapped');
      // And the header blocking token is the historical one.
      expect(decisionHeaderToken(reason)).toBe(reason);
    },
  );

  it('records a mapped (non-identity) reason with the verbatim proxy evidence', async () => {
    const { ctx, entries } = makeRecordHarness();

    await recordDecision(ctx, '/repo', 'prefill_eta_exceeds_deadline', { freeSlots: 1 }, {});

    expect(entries).toHaveLength(1);
    const entry = entries[0] as unknown as Record<string, unknown>;
    expect(entry.reason).toBe('prefill-eta');
    expect(entry.proxyReason).toBe('prefill_eta_exceeds_deadline');
    expect(entry).not.toHaveProperty('proxyReasonUnmapped');
    // `freeSlots` evidence survives the rewrite.
    expect(entry.freeSlots).toBe(1);
  });

  it('records an UNKNOWN (non-proxy) reason verbatim, with no mapping evidence', async () => {
    const { ctx, entries } = makeRecordHarness();

    await recordDecision(ctx, '/repo', 'no-candidate', { freeSlots: 0 }, {});

    expect(entries).toHaveLength(1);
    const entry = entries[0] as unknown as Record<string, unknown>;
    // herdr's own vocabulary is never renamed and never flagged as a gap.
    expect(entry.reason).toBe('no-candidate');
    expect(entry).not.toHaveProperty('proxyReason');
    expect(entry).not.toHaveProperty('proxyReasonUnmapped');
  });

  it('sets the header blocking token from the MAPPED reason', async () => {
    const { ctx } = makeRecordHarness();

    await recordDecision(ctx, '/repo', 'prefill_eta_exceeds_capacity', {}, {});

    expect(ctx.blockReason).toBe('saturated');
  });

  it('rate-limits on the mapped token, so two different proxy reasons for the same situation collapse', async () => {
    const { ctx, entries } = makeRecordHarness();

    await recordDecision(ctx, '/repo', 'eta_exceeds_budget', {}, {});
    await recordDecision(ctx, '/repo', 'prefill_eta_exceeds_deadline', {}, {});

    // Same decision-log situation (`prefill-eta`) inside the rate-limit window:
    // the historical "identical reason" suppression still applies.
    expect(entries).toHaveLength(1);
    expect(ctx.lastDecisionReason).toBe('prefill-eta');
  });
});

// ── Harness ──────────────────────────────────────────────────────────

/**
 * Minimal `OrchestratorContext` for `recordDecision`: the real decision-log
 * path and a capturing `recordDecision` seam.
 */
function makeRecordHarness(): {
  ctx: OrchestratorContext;
  entries: CoordinationLogEntry[];
} {
  const entries: CoordinationLogEntry[] = [];
  const ctx = {
    opts: {
      deps: {
        recordDecision: async (entry: CoordinationLogEntry) => {
          entries.push(entry);
        },
      },
      config: () => ({}),
      coordinationDir: undefined,
    },
    starvationTracker: { observe: () => null },
    instanceId: 'inst-1',
    leaderState: false,
    lastDecisionReason: null,
    lastDecisionAt: 0,
    blockReason: null,
  } as unknown as OrchestratorContext;
  return { ctx, entries };
}
