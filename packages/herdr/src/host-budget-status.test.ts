/**
 * packages/herdr/src/host-budget-status.test.ts — the read-only host-budget
 * summary and refusal copy (WL-0MVXY0ZYW009NEJD F5, parent WL-0MVXWQFGV000D2AB).
 *
 * Covers:
 *  - AC1/AC2 vocabulary: the three reason tokens are the decision log's, and
 *    each maps to its own header token;
 *  - AC3 copy: the `Downtime … tier skipped: <reason>` line carries the live
 *    count and the cap (and is `null` for every other reason);
 *  - AC4 summary: `implement n/max · audit n/max`, `null` when the
 *    budget/ledger is unavailable, and the header renders nothing then;
 *  - AC5 rules: the summary counts through the ledger's own reductions
 *    (implement = fresh + live pane, audit = pane-aware fresh — a confirmed
 *    entry whose pane is gone is not displayed, and an absent live-pane list
 *    falls back to the freshness rule — legacy marker included) and is
 *    strictly READ-ONLY — a display read never reaps or rewrites.
 */

import { readFileSync, writeFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import type { ModelCooldownEntry } from '@worklog/shared/model-cooldown';

import {
  HOST_BUDGET_CONFIG_FILE,
  HOST_BUDGET_STALE_WINDOW_MS,
  budgetConfigPath,
  budgetLedgerPath,
} from './host-dispatch-budget.js';
import {
  makeBudgetEntry,
  makeLivePaneList,
  withMachineDir,
  writeBudgetLedger,
  writeRawBudgetLedger,
} from './host-dispatch-budget.fixtures.js';
import {
  HOST_BUDGET_AUDIT_REASON,
  HOST_BUDGET_CORRUPT_REASON,
  HOST_BUDGET_DECISION_REASONS,
  HOST_BUDGET_IMPLEMENT_REASON,
  HOST_BUDGET_UNKNOWN_REASON,
  isHostBudgetDecisionReason,
} from './downtime-log.js';
import { decisionHeaderToken } from './downtime-worker.constants.js';
import {
  hostBudgetSkipLine,
  hostBudgetStatusText,
  readHostBudgetStatus,
  summariseHostBudget,
} from './host-budget-status.js';
import { finishedSessionPaneIds } from './host-dispatch-budget.finished-sessions.js';
import { liveBudgetPanesFromRecords } from './host-dispatch-budget.live-panes.js';
import type { HerdrPaneRecord } from './pane-discovery.js';

/** Deterministic clock: 2026-11-03T12:00:00.000Z. */
const NOW = Date.parse('2026-11-03T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;

const cleanEnv: Readonly<Record<string, string | undefined>> = {};

/** Write the machine `budget.json` caps. */
function writeCaps(dir: string, caps: Record<string, number>): void {
  writeFileSync(budgetConfigPath(dir), JSON.stringify(caps) + '\n', 'utf8');
}

// ── AC1/AC2: one vocabulary, one header token per reason ───────────────

describe('host-budget reason tokens and header mapping (AC1/AC2)', () => {
  it('accepts exactly the documented budget tokens', () => {
    expect([...HOST_BUDGET_DECISION_REASONS]).toEqual([
      'host-budget-implement',
      'host-budget-audit',
      'host-budget-plan',
      'host-budget-intake',
      'host-budget-risk-effort',
      'host-budget-unknown',
      // The ledger exists but cannot be trusted (WL-0MWFJD8ZO000J1R8): the
      // decision log names the corruption so an operator repair is actionable.
      'host-budget-corrupt',
    ]);
    for (const reason of HOST_BUDGET_DECISION_REASONS) {
      expect(isHostBudgetDecisionReason(reason)).toBe(true);
    }
    // Everything else — including the retired marker's old token — is not a
    // budget token, so no budget copy is emitted for it.
    for (const other of ['audit-budget-saturated', 'no-candidate', '', null, undefined, 1]) {
      expect(isHostBudgetDecisionReason(other)).toBe(false);
    }
  });

  it('maps each token to its own header token, distinct from capacity tokens', () => {
    expect(decisionHeaderToken(HOST_BUDGET_IMPLEMENT_REASON)).toBe('budget-implement');
    expect(decisionHeaderToken(HOST_BUDGET_AUDIT_REASON)).toBe('budget-audit');
    // Every other capped kind has its own segment (WL-0MWF34932000SNTX F2).
    expect(decisionHeaderToken('host-budget-plan')).toBe('budget-plan');
    expect(decisionHeaderToken('host-budget-intake')).toBe('budget-intake');
    expect(decisionHeaderToken('host-budget-risk-effort')).toBe('budget-risk-effort');
    expect(decisionHeaderToken(HOST_BUDGET_UNKNOWN_REASON)).toBe('budget-unknown');
    // A corrupt ledger is a whole-budget failure: same header segment as the
    // unknown arm, distinct decision-log token.
    expect(decisionHeaderToken(HOST_BUDGET_CORRUPT_REASON)).toBe('budget-unknown');
    // The AUDIT tier's proxy-derived tokens quote the SAME header segments
    // (`budget-audit` / `budget-unknown`) — the documented decision-reason
    // table, so the header says why the audit tier stopped without one
    // segment per source (WL-0MWDDHVF2004PTYX AC8).
    expect(decisionHeaderToken('audit-budget-saturated')).toBe('budget-audit');
    expect(decisionHeaderToken('audit-budget-unknown')).toBe('budget-unknown');
    // AC2 consistency: the capacity-shaped stops keep their tokens, so an
    // operator-imposed budget stop is never read as a capacity stop.
    expect(decisionHeaderToken('proxy-contention')).toBe('contention');
    expect(decisionHeaderToken('slot-owned')).toBe('slot-owner');
    expect(decisionHeaderToken('capacity-saturated')).toBe('saturated');
  });
});

// ── AC3: the stderr skip line carries the live count and the cap ───────

describe('hostBudgetSkipLine (AC3)', () => {
  it('names the tier, the reason, the live count and the cap', () => {
    expect(hostBudgetSkipLine(HOST_BUDGET_IMPLEMENT_REASON, { live: 2, max: 2 })).toBe(
      '[worklog-plugin] Downtime implement tier skipped: host-budget-implement (live=2, max=2)',
    );
    expect(hostBudgetSkipLine(HOST_BUDGET_AUDIT_REASON, { live: 1, max: 1 })).toBe(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit (live=1, max=1)',
    );
    // Any capped kind's unified token names that kind (WL-0MWF34932000SNTX F2).
    expect(hostBudgetSkipLine('host-budget-plan', { live: 1, max: 1 })).toBe(
      '[worklog-plugin] Downtime plan tier skipped: host-budget-plan (live=1, max=1)',
    );
    expect(hostBudgetSkipLine('host-budget-intake', { live: 1, max: 1 })).toBe(
      '[worklog-plugin] Downtime intake tier skipped: host-budget-intake (live=1, max=1)',
    );
    expect(hostBudgetSkipLine('host-budget-risk-effort', { live: 1, max: 1 })).toBe(
      '[worklog-plugin] Downtime risk-effort tier skipped: host-budget-risk-effort (live=1, max=1)',
    );
  });

  it('names the budget itself for the unknown ledger (tier cannot be inferred)', () => {
    expect(hostBudgetSkipLine(HOST_BUDGET_UNKNOWN_REASON, { live: 0, max: 0 })).toBe(
      '[worklog-plugin] Downtime budget tier skipped: host-budget-unknown (live=0, max=0)',
    );
  });

  it('is honest about missing evidence instead of inventing 0/0', () => {
    expect(hostBudgetSkipLine(HOST_BUDGET_IMPLEMENT_REASON)).toBe(
      '[worklog-plugin] Downtime implement tier skipped: host-budget-implement (live=unknown, max=unknown)',
    );
  });

  it('emits nothing for a non-budget reason (existing copy is unchanged)', () => {
    expect(hostBudgetSkipLine('audit-budget-saturated', { live: 1, max: 1 })).toBeNull();
    expect(hostBudgetSkipLine('no-candidate')).toBeNull();
  });
});

// ── AC4: the pure summary and its header text ──────────────────────────

describe('summariseHostBudget / hostBudgetStatusText (AC4)', () => {
  it('pairs the observed counts with the resolved caps', () => {
    expect(
      summariseHostBudget(
        { implement: 1, audit: 0, plan: 0, intake: 0, 'risk-effort': 0 },
        { implement: 2, audit: 1 },
      ),
    ).toEqual({
      implement: { live: 1, max: 2 },
      audit: { live: 0, max: 1 },
    });
  });

  it('is null when either half is unavailable (never a fabricated zero)', () => {
    expect(summariseHostBudget(null, { implement: 2, audit: 1 })).toBeNull();
    expect(
      summariseHostBudget(
        { implement: 0, audit: 0, plan: 0, intake: 0, 'risk-effort': 0 },
        null,
      ),
    ).toBeNull();
    expect(summariseHostBudget(undefined, undefined)).toBeNull();
  });

  it('lists only configured (capped) kinds — an uncapped kind is never listed', () => {
    expect(
      summariseHostBudget(
        { implement: 1, audit: 0, plan: 2, intake: 5, 'risk-effort': 4 },
        { implement: 2, audit: 1, plan: 3 },
      ),
    ).toEqual({
      implement: { live: 1, max: 2 },
      audit: { live: 0, max: 1 },
      plan: { live: 2, max: 3 },
    });
  });

  it('renders `implement n/max · audit n/max`, and nothing when unavailable', () => {
    expect(
      hostBudgetStatusText({
        implement: { live: 1, max: 2 },
        audit: { live: 0, max: 1 },
      }),
    ).toBe('[budget: implement 1/2 · audit 0/1]');
    expect(hostBudgetStatusText(null)).toBeNull();
    expect(hostBudgetStatusText(undefined)).toBeNull();
  });

  it('renders one segment per configured kind, in the canonical kind order', () => {
    expect(
      hostBudgetStatusText({
        implement: { live: 1, max: 2 },
        audit: { live: 0, max: 1 },
        plan: { live: 0, max: 3 },
        'risk-effort': { live: 1, max: 2 },
      }),
    ).toBe('[budget: implement 1/2 · audit 0/1 · plan 0/3 · risk-effort 1/2]');
    // A kind configured on its own renders alone — no implement/audit chrome is
    // invented for caps the operator never set.
    expect(hostBudgetStatusText({ plan: { live: 1, max: 2 } })).toBe('[budget: plan 1/2]');
    // No configured kind ⇒ no segment at all.
    expect(hostBudgetStatusText({})).toBeNull();
  });
});

// ── AC9 relief: the counter shows n/effectiveCap and marks relief ──────

describe('host-budget relief in the counter (AC9)', () => {
  const account = { implement: 0, audit: 0, plan: 0, intake: 0, 'risk-effort': 0 } as const;

  it('summariseHostBudget marks a relief-raised kind', () => {
    expect(
      summariseHostBudget(
        { ...account, implement: 1 },
        { implement: 4 },
        new Set(['implement']),
      ),
    ).toEqual({ implement: { live: 1, max: 4, relief: true } });
  });

  it('hostBudgetStatusText names the budget-relief token on a relieved segment', () => {
    expect(
      hostBudgetStatusText({
        implement: { live: 1, max: 4, relief: true },
        audit: { live: 0, max: 1 },
      }),
    ).toBe('[budget: implement 1/4 (budget-relief) · audit 0/1]');
    // No relief flag ⇒ the historical `n/max` shape is unchanged.
    expect(
      hostBudgetStatusText({ implement: { live: 1, max: 4 } }),
    ).toBe('[budget: implement 1/4]');
  });

  /** An active implement cooldown for `paneId`. */
  function cooldown(paneId: string): ModelCooldownEntry {
    return {
      paneId,
      sessionId: null,
      itemId: 'WL-LIVE',
      kind: 'implement',
      reason: 'provider exhaustion',
      createdAt: NOW - HOUR,
      cooldownUntil: NOW + HOUR,
    };
  }

  it('shows n/effectiveCap and marks relief while an implement pane is model-blocked', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 2 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LIVE',
          paneId: 'pane-1',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LIVE' }]),
        now: NOW,
        env: cleanEnv,
        modelCooldowns: [cooldown('pane-1')],
      });
      expect(status).toEqual({ implement: { live: 1, max: 4, relief: true } });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 1/4 (budget-relief)]');
    });
  });

  it('keeps the configured cap when the kill switch is off', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 2 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LIVE',
          paneId: 'pane-1',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LIVE' }]),
        now: NOW,
        env: cleanEnv,
        modelCooldowns: [cooldown('pane-1')],
        budgetReliefEnabled: false,
      });
      expect(status).toEqual({ implement: { live: 1, max: 2 } });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 1/2]');
    });
  });

  it('grants no relief when the cooldown signal is unreadable (null)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 2 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LIVE',
          paneId: 'pane-1',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LIVE' }]),
        now: NOW,
        env: cleanEnv,
        modelCooldowns: null,
      });
      expect(status).toEqual({ implement: { live: 1, max: 2 } });
    });
  });

  it('leaves the other kind at its configured cap (per-kind relief)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 2, audit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LIVE',
          paneId: 'pane-1',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LIVE' }]),
        now: NOW,
        env: cleanEnv,
        modelCooldowns: [cooldown('pane-1')],
      });
      expect(status).toEqual({
        implement: { live: 1, max: 4, relief: true },
        // The audit cap has no blocked audit pane: unchanged, unmarked.
        audit: { live: 0, max: 1 },
      });
    });
  });
});

// ── AC5: the read-only reader uses the ledger's own counting rules ─────

describe('readHostBudgetStatus — one read-only reader (AC5)', () => {
  it('renders nothing when the coordination dir is unresolvable', () => {
    expect(readHostBudgetStatus({ dir: null, now: NOW, env: cleanEnv })).toBeNull();
  });

  it('renders nothing when no ledger exists yet (the budget is not in use)', async () => {
    await withMachineDir((dir) => {
      // Caps may well be configured; with no ledger there is nothing in
      // flight to report and the header gains no chrome.
      writeCaps(dir, { maxImplement: 2, maxAudit: 1 });
      expect(readHostBudgetStatus({ dir, now: NOW, env: cleanEnv })).toBeNull();
    });
  });

  it('renders nothing for a corrupt ledger and never rewrites it', async () => {
    await withMachineDir((dir) => {
      writeRawBudgetLedger(dir, '{ not json');
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');
      expect(readHostBudgetStatus({ dir, now: NOW, env: cleanEnv })).toBeNull();
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('counts the implement tier by its live-pane rule and the audit tier pane-aware', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 2 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LIVE',
          paneId: 'pane-1',
          heartbeatAt: new Date(NOW - HOUR).toISOString(),
        }),
        // Fresh, but its pane is not in the live list: the implement tier does
        // not count it (the spawn/reconcile window of the ledger's own rule).
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-SPAWNING',
          paneId: 'pane-not-live',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
        // Unconfirmed audit (reserve→spawn window): counted while fresh.
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-AUDIT',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
        // Stale and pane-less: not counted.
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-CRASHED',
          paneId: 'pane-gone',
          heartbeatAt: new Date(NOW - HOST_BUDGET_STALE_WINDOW_MS - 1).toISOString(),
        }),
      ]);

      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LIVE' }]),
        now: NOW,
        env: cleanEnv,
      });
      expect(status).toEqual({
        implement: { live: 1, max: 2 },
        audit: { live: 1, max: 2 },
      });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 1/2 · audit 1/2]');
    });
  });

  it('does not count a fresh audit entry whose confirmed pane is gone', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 2 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-DEAD-AUDIT',
          paneId: 'pane-gone',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-LIVE-AUDIT',
          paneId: 'pane-live',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);

      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-live' }]),
        now: NOW,
        env: cleanEnv,
      });
      // The header must not claim the dead audit is in flight.
      expect(status).toEqual({
        implement: { live: 0, max: 2 },
        audit: { live: 1, max: 2 },
      });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 0/2 · audit 1/2]');
    });
  });

  it('falls back to the freshness rule when no live pane list is supplied', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-CONFIRMED',
          paneId: 'pane-unknown',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      // No `livePanes`: the display cannot distinguish "gone" from "unknown",
      // so it keeps the marker-compatible count rather than inventing a zero.
      expect(readHostBudgetStatus({ dir, now: NOW, env: cleanEnv })).toMatchObject({
        audit: { live: 1, max: 1 },
      });
    });
  });

  it('the implement figure also falls back to the freshness rule on unknown (never an invented zero)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 1 });
      writeBudgetLedger(dir, [
        // Fresh, no pane (reserve→spawn window): counted by the freshness rule.
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-FRESH',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
        // Stale and pane-less: excluded by the freshness rule, never reaped.
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-STALE',
          paneId: 'pane-gone',
          heartbeatAt: new Date(NOW - HOST_BUDGET_STALE_WINDOW_MS - 1).toISOString(),
        }),
      ]);

      // `livePanes` absent (undefined) = pane liveness UNKNOWN: the implement
      // figure counts fresh entries WITHOUT the pane requirement — a broken
      // herdr read must not report zero implements (C2/WL-0MW9VQX5T001GCUP).
      const unknown = readHostBudgetStatus({ dir, now: NOW, env: cleanEnv });
      expect(unknown?.implement).toEqual({ live: 1, max: 2 });

      // An authoritative empty list still reads as zero implements: the
      // empty-vs-unknown distinction is explicit on the display read too.
      const empty = readHostBudgetStatus({ dir, livePanes: [], now: NOW, env: cleanEnv });
      expect(empty?.implement).toEqual({ live: 0, max: 2 });
    });
  });

  it('counts a stale-but-live implement entry and stays byte-identical (AC1 display + AC3)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-LONG',
          paneId: 'pane-1',
          // Heartbeated 5 h ago — stale by the 2 h window, but the pane is
          // still in the live list: pane-derived freshness keeps it counted.
          heartbeatAt: new Date(NOW - 5 * HOUR).toISOString(),
        }),
      ]);
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([{ paneId: 'pane-1', itemId: 'WL-LONG' }]),
        now: NOW,
        env: cleanEnv,
      });
      expect(status).toEqual({
        implement: { live: 1, max: 2 },
        audit: { live: 0, max: 1 },
      });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 1/2 · audit 0/1]');
      // AC3: the display read that COUNTED the stale-but-live entry never
      // touched the ledger — it is a non-mutating read.
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('is strictly read-only: a display read never reaps the stale entry', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 2, maxAudit: 1 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'implement',
          itemId: 'WL-CRASHED',
          paneId: 'pane-gone',
          heartbeatAt: new Date(NOW - HOST_BUDGET_STALE_WINDOW_MS - 1).toISOString(),
        }),
      ]);
      const before = readFileSync(budgetLedgerPath(dir), 'utf8');
      expect(readHostBudgetStatus({ dir, livePanes: [], now: NOW, env: cleanEnv })).toEqual({
        implement: { live: 0, max: 2 },
        audit: { live: 0, max: 1 },
      });
      // Byte-identical: the display path did NOT reap, unlike the admission
      // read `liveCount` (which cleans up).
      expect(readFileSync(budgetLedgerPath(dir), 'utf8')).toBe(before);
    });
  });

  it('reports the configured caps, including a disabled tier', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 0, maxAudit: 3 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-AUDIT',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      expect(readHostBudgetStatus({ dir, livePanes: [], now: NOW, env: cleanEnv })).toEqual({
        implement: { live: 0, max: 0 },
        audit: { live: 1, max: 3 },
      });
    });
  });

  it('counts every configured kind by its own rule and omits uncapped kinds', async () => {
    await withMachineDir((dir) => {
      // plan is capped by the operator; intake/risk-effort are left uncapped.
      writeCaps(dir, { implement: 2, audit: 1, plan: 3 });
      writeBudgetLedger(dir, [
        // Stale heartbeat but a live pane: the non-audit live-pane rule counts
        // it regardless of age.
        makeBudgetEntry({
          kind: 'plan',
          itemId: 'WL-PLAN',
          paneId: 'pane-plan',
          heartbeatAt: new Date(NOW - 5 * HOUR).toISOString(),
        }),
        // An uncapped kind is never counted, even with a live pane.
        makeBudgetEntry({
          kind: 'intake',
          itemId: 'WL-INTAKE',
          paneId: 'pane-intake',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);

      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([
          { paneId: 'pane-plan', title: 'Downtime triggered plan - WL-PLAN' },
          { paneId: 'pane-intake', title: 'Downtime triggered intake - WL-INTAKE' },
        ]),
        now: NOW,
        env: cleanEnv,
      });
      expect(status).toEqual({
        implement: { live: 0, max: 2 },
        audit: { live: 0, max: 1 },
        plan: { live: 1, max: 3 },
      });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 0/2 · audit 0/1 · plan 1/3]');
    });
  });

  it('renders a per-kind kill switch as 0/0 and a kind-only config on its own', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { plan: 0 });
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'plan',
          itemId: 'WL-PLAN',
          paneId: 'pane-plan',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      const status = readHostBudgetStatus({
        dir,
        livePanes: makeLivePaneList([
          { paneId: 'pane-plan', title: 'Downtime triggered plan - WL-PLAN' },
        ]),
        now: NOW,
        env: cleanEnv,
      });
      // The kill switch is `plan: 0`; a budget.json that names only plan leaves
      // implement/audit uncapped, so the header names plan alone.
      expect(status).toEqual({ plan: { live: 0, max: 0 } });
      expect(hostBudgetStatusText(status)).toBe('[budget: plan 0/0]');
    });
  });

  it('resolves the machine coordination dir when no dir seam is supplied', async () => {
    await withMachineDir((dir) => {
      expect(readHostBudgetStatus({ now: NOW, env: cleanEnv })).toBeNull(); // no ledger yet
      writeBudgetLedger(dir, [
        makeBudgetEntry({
          kind: 'audit',
          itemId: 'WL-AUDIT',
          heartbeatAt: new Date(NOW).toISOString(),
        }),
      ]);
      // The fixture pins HERDR_COORDINATION_DIR, so the default resolution
      // reaches this isolated directory (never the real ~/.herdr/downtime).
      expect(readHostBudgetStatus({ now: NOW, env: cleanEnv })).toMatchObject({
        implement: { max: 2 },
        audit: { live: 1, max: 1 },
      });
    });
  });

  it('keeps the config file independent of the ledger (caps from budget.json)', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { maxImplement: 5 });
      writeBudgetLedger(dir, []);
      const status = readHostBudgetStatus({ dir, livePanes: [], now: NOW, env: cleanEnv });
      expect(status).toMatchObject({ implement: { live: 0, max: 5 } });
      expect(budgetConfigPath(dir)).toContain(HOST_BUDGET_CONFIG_FILE);
    });
  });
});

// ── Marker-finished panes leave the header count ───────────────────────
// (WL-0MXP8W0Q5004MTSW / parent AC4). The header quotes the same live-pane
// projection the worker feeds it; a marker-finished idle pane must not count
// in `implement n/max · audit n/max`. The tolerant marker placement expectation
// is committed RED as `it.fails(...)` (repo TDD pattern used by
// WL-0MXP8VWB1004QOFR); implementation child WL-0MXP8W67C002WS2P flips it.

const TOLERANT_FINISHED_TEXT =
  '## Summary\n\nWork complete.\n\n</end_session>\n\nWL-FIN: finished the task';

function budgetPaneRecord(
  paneId: string,
  kind: 'implement' | 'audit',
  itemId: string,
  agentStatus: string,
  sessionPath: string,
): HerdrPaneRecord {
  return {
    paneId,
    label:
      kind === 'implement'
        ? `Downtime triggered implement Do it - ${itemId}`
        : `Downtime triggered audit Audit it - ${itemId}`,
    agent: 'pi',
    agentStatus,
    agentSession: { agent: 'pi', kind: 'path', value: sessionPath },
  };
}

describe('readHostBudgetStatus — marker-finished idle panes are not counted (parent AC4)', () => {
  it('still counts a genuinely live idle pane', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 1, audit: 1 });
      writeBudgetLedger(dir, []);
      const records = [
        budgetPaneRecord('pane-live', 'implement', 'WL-LIVE', 'idle', '/sessions/live.jsonl'),
      ];
      const finished = finishedSessionPaneIds(records, () => 'Still working on it…');
      const livePanes = liveBudgetPanesFromRecords(records, finished);

      const status = readHostBudgetStatus({ dir, livePanes, now: NOW, env: cleanEnv });
      expect(status).toEqual({ implement: { live: 1, max: 1 }, audit: { live: 0, max: 1 } });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 1/1 · audit 0/1]');
    });
  });

  it('excludes an idle pane finished with the marker as the last line', async () => {
    await withMachineDir((dir) => {
      writeCaps(dir, { implement: 1, audit: 1 });
      writeBudgetLedger(dir, []);
      const records = [
        budgetPaneRecord('pane-fin', 'implement', 'WL-FIN', 'idle', '/sessions/fin.jsonl'),
      ];
      const finished = finishedSessionPaneIds(records, () => 'All done.\n\n</end_session>');
      const livePanes = liveBudgetPanesFromRecords(records, finished);

      const status = readHostBudgetStatus({ dir, livePanes, now: NOW, env: cleanEnv });
      expect(status).toEqual({ implement: { live: 0, max: 1 }, audit: { live: 0, max: 1 } });
      expect(hostBudgetStatusText(status)).toBe('[budget: implement 0/1 · audit 0/1]');
    });
  });

  it.fails(
    'excludes marker-finished idle implement and audit panes whose final message has a trailing closing summary',
    async () => {
      await withMachineDir((dir) => {
        writeCaps(dir, { implement: 1, audit: 1 });
        writeBudgetLedger(dir, []);
        const records = [
          budgetPaneRecord(
            'pane-fin-impl',
            'implement',
            'WL-IMPL',
            'idle',
            '/sessions/fin-impl.jsonl',
          ),
          budgetPaneRecord(
            'pane-fin-audit',
            'audit',
            'WL-AUD',
            'idle',
            '/sessions/fin-audit.jsonl',
          ),
        ];
        const finished = finishedSessionPaneIds(records, () => TOLERANT_FINISHED_TEXT);
        const livePanes = liveBudgetPanesFromRecords(records, finished);

        const status = readHostBudgetStatus({ dir, livePanes, now: NOW, env: cleanEnv });
        expect(status).toEqual({ implement: { live: 0, max: 1 }, audit: { live: 0, max: 1 } });
        expect(hostBudgetStatusText(status)).toBe('[budget: implement 0/1 · audit 0/1]');
      });
    },
  );
});
