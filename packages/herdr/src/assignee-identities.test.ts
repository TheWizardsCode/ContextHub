/**
 * packages/herdr/src/assignee-identities.test.ts — the `dispatcher` claim
 * identity is an agent claim, never a scheduling hold (WL-0MW51OB1Y0073TLG,
 * child WL-0MW55V8PA000CD6P).
 *
 * The dispatcher used to claim with `Map`, the producer sentinel, so an
 * auto-dispatched item was treated as deliberately held: it was filtered out of
 * every dispatch candidate path and attributed to the all-held window even
 * after its session had ended. These tests pin the observable behaviour of the
 * public surface — the constants, the eligibility predicate, the selector
 * filters, the shared window classifier and the dispatch classifier — so the
 * two identities can never silently collapse back into one.
 */

import { describe, expect, it } from 'vitest';
import {
  AGENT_ASSIGNEE,
  DISPATCHER_ASSIGNEE,
  dispatcherClaimAssignees,
  dispatcherClaimFor,
  isDispatcherAssignee,
} from './assignee-identities.js';
import type { DowntimeSkillKind } from './downtime-worker.types.js';
import {
  classifyWindowHold,
  heldAssigneesOf,
  isAssigneeHeld,
  selectAuditCandidate,
  selectNextCandidate,
} from './downtime-worker.selection.js';
import {
  classifyItemForDispatch,
  classifyItemForDispatchDetail,
  isAttemptBudgetExhausted,
} from './downtime-worker.gates.js';
import { isNonTerminalCooldownActive } from './downtime-log-markers.js';
import type { DowntimeLogEntry } from './downtime-log-entries.js';
import type {
  AuditCandidate,
  DowntimeCandidate,
  DowntimeItemInfo,
} from './downtime-worker.types.js';

/** An audit-eligible candidate (recent, no fresh audit) held by *assignee*. */
function auditCandidate(id: string, assignee?: string): AuditCandidate {
  return {
    id,
    title: id,
    status: 'completed',
    stage: 'in_review',
    updatedAt: new Date().toISOString(),
    ...(assignee === undefined ? {} : { assignee }),
  } as AuditCandidate;
}

/** A `plan_complete` item the dispatcher would implement. */
function implementable(id: string, assignee?: string): DowntimeItemInfo {
  return {
    id,
    title: id,
    status: 'open',
    stage: 'plan_complete',
    risk: 'Low',
    effort: 'S',
    ...(assignee === undefined ? {} : { assignee }),
  };
}

describe('assignee identities (WL-0MW55V8PA000CD6P AC1)', () => {
  it('defines the producer sentinel and the dispatcher claim as distinct values', () => {
    expect(AGENT_ASSIGNEE).toBe('Map');
    expect(DISPATCHER_ASSIGNEE).toBe('dispatcher');
    expect(DISPATCHER_ASSIGNEE).not.toBe(AGENT_ASSIGNEE);
  });

  it('recognises the dispatcher identity case- and whitespace-insensitively', () => {
    expect(isDispatcherAssignee('dispatcher')).toBe(true);
    expect(isDispatcherAssignee('Dispatcher')).toBe(true);
    expect(isDispatcherAssignee('  dispatcher ')).toBe(true);
    expect(isDispatcherAssignee('dispatchers')).toBe(false);
    expect(isDispatcherAssignee('Map')).toBe(false);
    expect(isDispatcherAssignee('')).toBe(false);
    expect(isDispatcherAssignee(null)).toBe(false);
    expect(isDispatcherAssignee(undefined)).toBe(false);
  });
});

describe('dispatcher claim family (WL-0MXL32NYG009SOTL AC1/AC2)', () => {
  const KINDS: readonly DowntimeSkillKind[] = [
    'audit',
    'implement',
    'plan',
    'intake',
    'risk-effort',
  ];

  it('maps every downtime skill kind to a title-cased `* (D)` claim', () => {
    expect(dispatcherClaimAssignees).toEqual({
      audit: 'Audit (D)',
      implement: 'Implement (D)',
      plan: 'Plan (D)',
      intake: 'Intake (D)',
      'risk-effort': 'Risk-effort (D)',
    });
    // The map is closed over DowntimeSkillKind: every member has a claim.
    expect(KINDS.map((kind) => dispatcherClaimFor(kind))).toEqual([
      'Audit (D)',
      'Implement (D)',
      'Plan (D)',
      'Intake (D)',
      'Risk-effort (D)',
    ]);
  });

  it('keeps the legacy literal readable but outside the new claim family', () => {
    expect(DISPATCHER_ASSIGNEE).toBe('dispatcher');
    expect(KINDS.map((kind) => dispatcherClaimFor(kind))).not.toContain(DISPATCHER_ASSIGNEE);
  });

  it('recognises the whole family case-insensitively, tolerating whitespace', () => {
    const table: ReadonlyArray<[string, boolean]> = [
      // Accepted: the legacy literal and every `* (D)` claim, in any casing.
      ['dispatcher', true],
      ['Dispatcher', true],
      ['  dispatcher ', true],
      ['Audit (D)', true],
      ['Implement (D)', true],
      ['Plan (D)', true],
      ['Intake (D)', true],
      ['Risk-effort (D)', true],
      [' implement (d) ', true],
      ['IMPLEMENT   (D)', true],
      // Rejected: the producer sentinel, a bare skill name, a wrong marker
      // and the empty string are NOT dispatcher claims.
      ['Map', false],
      ['Implement', false],
      ['dispatcher (D)', false],
      ['', false],
      ['   ', false],
      ['implement (C)', false],
    ];

    for (const [value, accepted] of table) {
      expect(isDispatcherAssignee(value), value).toBe(accepted);
    }
    expect(isDispatcherAssignee(null)).toBe(false);
    expect(isDispatcherAssignee(undefined)).toBe(false);
  });

  it('treats every family claim as free in isAssigneeHeld, who/which classify it', () => {
    for (const kind of KINDS) {
      const claim = dispatcherClaimFor(kind);
      expect(isAssigneeHeld({ assignee: claim }), claim).toBe(false);
      expect(isAssigneeHeld({ assignee: claim.toUpperCase() }), claim).toBe(false);
    }
    // A bare skill name (the session's own claim) IS a hold.
    expect(isAssigneeHeld({ assignee: 'Implement' })).toBe(true);
  });

  it('does not attribute a window of family claims to the held set', () => {
    const window = KINDS.map((kind) => ({ assignee: dispatcherClaimFor(kind) }));
    expect(heldAssigneesOf(window)).toEqual([]);
    expect(classifyWindowHold(window)).toEqual({ allHeld: false, heldAssignees: [], count: 5 });
  });

  it('classifies every family claim as dispatchable, never `assignee-hold`', () => {
    for (const kind of KINDS) {
      expect(
        classifyItemForDispatchDetail(implementable(`WL-${kind}`, dispatcherClaimFor(kind))),
        kind,
      ).toEqual({ kind: 'implement' });
    }
  });
});

describe('isAssigneeHeld treats the dispatcher claim as free (AC1/AC3)', () => {
  it('does not hold an item claimed by the dispatcher', () => {
    expect(isAssigneeHeld({ assignee: DISPATCHER_ASSIGNEE })).toBe(false);
    expect(isAssigneeHeld({ assignee: ' Dispatcher ' })).toBe(false);
  });

  it('still holds an item carrying the producer sentinel or an agent identity', () => {
    expect(isAssigneeHeld({ assignee: AGENT_ASSIGNEE })).toBe(true);
    expect(isAssigneeHeld({ assignee: 'map' })).toBe(true);
    expect(isAssigneeHeld({ assignee: 'implement' })).toBe(true);
  });

  it('treats blank and absent assignees as free', () => {
    expect(isAssigneeHeld({ assignee: '' })).toBe(false);
    expect(isAssigneeHeld({ assignee: '   ' })).toBe(false);
    expect(isAssigneeHeld({})).toBe(false);
    expect(isAssigneeHeld(null)).toBe(false);
  });
});

describe('a dispatcher-held item stays dispatchable (AC2)', () => {
  it('selects a dispatcher-claimed audit candidate but not a producer-held one', () => {
    const candidates = [
      auditCandidate('WL-HELD', AGENT_ASSIGNEE),
      auditCandidate('WL-DISPATCHER', DISPATCHER_ASSIGNEE),
    ];

    const selected = selectAuditCandidate(candidates);

    expect(selected?.id).toBe('WL-DISPATCHER');
  });

  it('classifies a dispatcher-claimed item as dispatchable, not assignee-held', () => {
    expect(classifyItemForDispatch(implementable('WL-DISPATCHER', DISPATCHER_ASSIGNEE))).toBe(
      'implement',
    );
    expect(
      classifyItemForDispatchDetail(implementable('WL-HELD', AGENT_ASSIGNEE)),
    ).toEqual({ kind: null, gate: 'assignee-hold' });
  });
});

// ── Dispatch-decision parity across the rename (WL-0MXL32ULQ005QW0T AC2) ──
//
// The rename is ATTRIBUTION ONLY. This regression runs the whole decision
// surface twice over ONE fixed window — once with the legacy `dispatcher`
// claim, once with each tier's skill-derived `* (D)` claim — and asserts the
// two decision vectors are identical: the dispatchable set, the selection
// order, `classifyItemForDispatchDetail` (kind + refusal reason), the
// assignee-hold gate, the per-item attempt budget and the non-terminal
// cooldown. Any future change that makes dispatch economics depend on the
// claim VALUE (rather than on "this is a dispatcher claim") fails here.

describe('dispatch-decision parity: attribution only (WL-0MXL32ULQ005QW0T)', () => {
  const NOW = Date.parse('2026-02-01T12:00:00.000Z');
  const HOUR = 60 * 60 * 1000;
  const COOLDOWN_MS = 6 * HOUR;
  const MAX_ATTEMPTS = 2;

  /**
   * One fixed window covering every decision bucket. `claimKind` marks the
   * items a dispatcher has claimed — the ONLY values the rename touches — so
   * the "before" fixture carries the legacy `dispatcher` literal and the
   * "after" fixture carries `dispatcherClaimFor(kind)`. Every other field is
   * identical between the two runs.
   */
  interface WindowItem {
    id: string;
    claimKind?: DowntimeSkillKind;
    info: Omit<DowntimeItemInfo, 'id'>;
  }

  const RECENT = new Date(NOW - 1 * HOUR).toISOString();

  const WINDOW: readonly WindowItem[] = [
    // Dispatcher-claimed, one per tier: these are the renamed values.
    {
      id: 'WL-IMPL-CLAIMED',
      claimKind: 'implement',
      info: { status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S', updatedAt: RECENT },
    },
    {
      id: 'WL-IDEA-CLAIMED',
      claimKind: 'intake',
      info: { status: 'open', stage: 'idea', updatedAt: RECENT },
    },
    {
      id: 'WL-PLAN-CLAIMED',
      claimKind: 'plan',
      info: { status: 'open', stage: 'intake_complete', updatedAt: RECENT },
    },
    {
      id: 'WL-RISK-CLAIMED',
      claimKind: 'risk-effort',
      info: { status: 'open', stage: 'plan_complete', updatedAt: RECENT },
    },
    {
      id: 'WL-AUDIT-CLAIMED',
      claimKind: 'audit',
      info: { status: 'completed', stage: 'in_review', updatedAt: RECENT },
    },
    // Economic gates act on these two (see LOG): the assignee is free either
    // way, so only the budget / cooldown may exclude them.
    {
      id: 'WL-IMPL-READY',
      info: { status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S', updatedAt: RECENT },
    },
    {
      id: 'WL-IMPL-COOLING',
      info: { status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S', updatedAt: RECENT },
    },
    // Refusal buckets that must stay byte-identical across the rename.
    {
      id: 'WL-PRODUCER-HELD',
      info: { status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S', assignee: AGENT_ASSIGNEE },
    },
    {
      id: 'WL-AGENT-HELD',
      info: { status: 'open', stage: 'plan_complete', risk: 'Low', effort: 'S', assignee: 'Implement' },
    },
    {
      id: 'WL-PRODUCER-REVIEW',
      info: { status: 'open', stage: 'idea', needsProducerReview: true },
    },
    { id: 'WL-SOFT-DELETED', info: { status: 'open', stage: 'idea', deletedBy: 'operator' } },
    {
      id: 'WL-NOT-STARTED',
      info: { status: 'open', stage: 'idea', startOn: new Date(NOW + 24 * HOUR).toISOString() },
    },
    {
      id: 'WL-AUDIT-FRESH',
      info: { status: 'completed', stage: 'in_review', updatedAt: RECENT, auditedAt: RECENT },
    },
    { id: 'WL-NOT-DISPATCHABLE', info: { status: 'open', stage: 'done' } },
  ];

  /** Build the window with a claim builder; the rest of every item is fixed. */
  function buildWindow(claim: (kind: DowntimeSkillKind) => string): DowntimeItemInfo[] {
    return WINDOW.map(({ id, claimKind, info }) =>
      claimKind === undefined
        ? { id, ...info }
        : { id, ...info, assignee: claim(claimKind) },
    );
  }

  /** The legacy-claim fixture ("before") and the renamed fixture ("after"). */
  const BEFORE = buildWindow(() => DISPATCHER_ASSIGNEE);
  const AFTER = buildWindow((kind) => dispatcherClaimFor(kind));

  /**
   * Rolling-log fixture the economic gates read. It deliberately spends the
   * attempt budget for WL-IMPL-READY and arms a non-terminal cooldown for
   * WL-IMPL-COOLING, so the parity check below is not vacuous. Neither gate
   * reads the assignee; the assertion pins that the renamed claim does not
   * disturb them.
   */
  const LOG: DowntimeLogEntry[] = [
    {
      itemId: 'WL-IMPL-READY',
      kind: 'implement',
      stage: 'plan_complete',
      dispatchedAt: new Date(NOW - 3 * HOUR).toISOString(),
    },
    {
      itemId: 'WL-IMPL-READY',
      kind: 'implement',
      stage: 'plan_complete',
      dispatchedAt: new Date(NOW - 2 * HOUR).toISOString(),
    },
    {
      itemId: 'WL-IMPL-COOLING',
      kind: 'implement',
      stage: 'plan_complete',
      entryType: 'pane-close',
      reasonCode: 'pane-closed',
      timestamp: new Date(NOW - 1 * HOUR).toISOString(),
    },
  ];

  /** The full per-item decision the dispatcher takes for this window. */
  interface Decision {
    id: string;
    classification: { kind: string | null; gate?: string };
    assigneeHeld: boolean;
    attemptBudgetExhausted: boolean;
    coolingDown: boolean;
    dispatchable: boolean;
  }

  function decisions(items: readonly DowntimeItemInfo[]): Decision[] {
    return items.map((item) => {
      const detail = classifyItemForDispatchDetail(item, NOW);
      const attemptBudgetExhausted =
        detail.kind !== null &&
        isAttemptBudgetExhausted(LOG, item.id, detail.kind, item.stage, MAX_ATTEMPTS);
      const coolingDown =
        detail.kind !== null &&
        isNonTerminalCooldownActive(LOG, item.id, detail.kind, item.stage, COOLDOWN_MS, NOW);
      const held = isAssigneeHeld(item);
      return {
        id: item.id,
        classification:
          detail.kind === null
            ? { kind: null, gate: detail.gate }
            : { kind: detail.kind },
        assigneeHeld: held,
        attemptBudgetExhausted,
        coolingDown,
        dispatchable:
          detail.kind !== null && !held && !attemptBudgetExhausted && !coolingDown,
      };
    });
  }

  /** Candidate selection order for the open items (selection filters holds). */
  function selectionOrder(items: readonly DowntimeItemInfo[]): string[] {
    let remaining: DowntimeCandidate[] = items.map((item, index) => ({
      id: item.id,
      title: item.id,
      stage: (item.stage ?? 'idea') as DowntimeCandidate['stage'],
      status: item.status,
      sortIndex: index,
      priority: item.priority,
      deletedBy: item.deletedBy,
      needsProducerReview: item.needsProducerReview,
      assignee: item.assignee,
    }));
    const order: string[] = [];
    for (;;) {
      const next = selectNextCandidate(remaining);
      if (next === null) break;
      order.push(next.id);
      remaining = remaining.filter((candidate) => candidate.id !== next.id);
    }
    return order;
  }

  /** The audit-tier selection for the completed items. */
  function auditSelection(items: readonly DowntimeItemInfo[]): string | undefined {
    const candidates: AuditCandidate[] = items
      .filter((item) => item.status === 'completed')
      .map((item, index) => ({
        id: item.id,
        title: item.id,
        sortIndex: index,
        priority: item.priority,
        updatedAt: item.updatedAt,
        auditedAt: item.auditedAt,
        assignee: item.assignee,
      }));
    return selectAuditCandidate(candidates, NOW)?.id;
  }

  it('decides identically before and after the rename (whole decision vector)', () => {
    expect(decisions(AFTER)).toEqual(decisions(BEFORE));
  });

  it('keeps the dispatchable set and the selection order unchanged', () => {
    expect(decisions(AFTER).filter((d) => d.dispatchable).map((d) => d.id)).toEqual(
      decisions(BEFORE).filter((d) => d.dispatchable).map((d) => d.id),
    );
    expect(selectionOrder(AFTER)).toEqual(selectionOrder(BEFORE));
    expect(auditSelection(AFTER)).toBe(auditSelection(BEFORE));
  });

  it('keeps every refusal reason unchanged, including the assignee-hold gate', () => {
    const before = decisions(BEFORE).map((d) => [d.id, d.classification] as const);
    const after = decisions(AFTER).map((d) => [d.id, d.classification] as const);
    expect(after).toEqual(before);

    const byId = new Map(after);
    // The hold gate still refuses the producer sentinel and a bare skill name.
    expect(byId.get('WL-PRODUCER-HELD')).toEqual({ kind: null, gate: 'assignee-hold' });
    expect(byId.get('WL-AGENT-HELD')).toEqual({ kind: null, gate: 'assignee-hold' });
    // Every renamed claim is still free — never the assignee-hold gate.
    for (const id of [
      'WL-IMPL-CLAIMED',
      'WL-IDEA-CLAIMED',
      'WL-PLAN-CLAIMED',
      'WL-RISK-CLAIMED',
      'WL-AUDIT-CLAIMED',
    ]) {
      expect(byId.get(id)?.gate, id).toBeUndefined();
    }
  });

  it('keeps the attempt budget and the non-terminal cooldown economics unchanged', () => {
    const before = decisions(BEFORE).map(
      (d) => [d.id, d.attemptBudgetExhausted, d.coolingDown] as const,
    );
    const after = decisions(AFTER).map(
      (d) => [d.id, d.attemptBudgetExhausted, d.coolingDown] as const,
    );
    expect(after).toEqual(before);

    // Prove the gates ACT on this fixture, so the parity above is meaningful.
    const byId = new Map(decisions(AFTER).map((d) => [d.id, d]));
    expect(byId.get('WL-IMPL-READY')?.attemptBudgetExhausted).toBe(true);
    expect(byId.get('WL-IMPL-READY')?.dispatchable).toBe(false);
    expect(byId.get('WL-IMPL-COOLING')?.coolingDown).toBe(true);
    expect(byId.get('WL-IMPL-COOLING')?.dispatchable).toBe(false);
    expect(byId.get('WL-IMPL-CLAIMED')?.dispatchable).toBe(true);
  });
});

describe('window-hold attribution excludes the dispatcher claim (AC4/AC5)', () => {
  it('names only genuine holds in heldAssigneesOf', () => {
    expect(
      heldAssigneesOf([
        { assignee: DISPATCHER_ASSIGNEE },
        { assignee: AGENT_ASSIGNEE },
        { assignee: '' },
      ]),
    ).toEqual([AGENT_ASSIGNEE]);
  });

  it('does not call a window of dispatcher claims "all held"', () => {
    expect(
      classifyWindowHold([
        { assignee: DISPATCHER_ASSIGNEE },
        { assignee: DISPATCHER_ASSIGNEE },
      ]),
    ).toEqual({ allHeld: false, heldAssignees: [], count: 2 });
  });

  it('still reports an all-held window of producer holds', () => {
    expect(
      classifyWindowHold([{ assignee: AGENT_ASSIGNEE }, { assignee: AGENT_ASSIGNEE }]),
    ).toEqual({ allHeld: true, heldAssignees: [AGENT_ASSIGNEE], count: 2 });
  });
});
