/**
 * packages/herdr/src/downtime-worker.terminal-reason.ts — the leader's
 * terminal-reason precedence chain.
 *
 * Extracted verbatim from `downtime-worker.coordination-leader.ts` (work item
 * WL-0MWDVN2HN004CQ1O) so the tier-aware offer iteration fits inside the
 * 1,000-line split-guard ceiling. Responsibility: ONE pure decision — when
 * nothing dispatched, why? It reads only the hold flags the tick already
 * recorded; it never fetches, gates or dispatches anything, and it is a
 * sibling of the offer-selection module rather than a second gate definition.
 *
 * Precedence (module contract; WL-0MWBT76WY00298AY AC5, extended by
 * WL-0MWDDHVF2004PTYX AC2, WL-0MWJE9MIR005SBQK AC4, WL-0MXFE9MVF002AX4Y AC3
 * and WL-0MY1N7RMH000PCOR): `code-freeze` → CPU → overnight-audit-hold →
 * review-queue → non-terminal cooldown → attempt budget → in-flight →
 * leaf-audit pin → AUDIT budget → host budget → dependency lookup →
 * lease-capability-absent → `no-candidate`.
 * The overnight hold is NEUTRAL: it names the audit-eligible depth that armed
 * it and never collapses into `no-candidate` or a cooldown reason.
 * The audit-budget rung sits ABOVE the host-budget
 * rung because an audit refusal with `detail: 'http-404'` is a BROKEN PROXY
 * CONTRACT, not the weakest ambient statement — it must never be masked by
 * `host-budget-implement`. The host-budget rung stays below it: it is the
 * weakest budget statement ("some budgeted candidate was refused this tick").
 * The dependency-lookup rung sits just above `no-candidate`: a failed
 * `wl dep list` read is item-scoped, so it only reports when nothing else
 * dispatched — but it must never be read as an empty backlog (no cooldown).
 * Any stronger hold that also fired keeps its own reason; with no other hold,
 * the neutral refusal (its `{live, max}` evidence, and the failing exchange on
 * `detail` for an audit-budget refusal) is reported instead of `no-candidate`,
 * so no cooldown/strike is recorded.
 */

import { LEAF_AUDIT_PIN_HOLD_REASON } from './downtime-worker.constants.js';
import { LEASE_CAPABILITY_ABSENT_REASON } from './downtime-worker.offer-attribution.js';
import { collectAuditBudgetClarity } from './downtime-worker.audit-budget-clarity.js';
import type { CoordinationEntry } from './coordination.js';
import type { DowntimeDispatchOutcome } from './downtime-worker.dispatch-contract.js';
import { CPU_SATURATED_REASON } from './downtime-worker.dispatch-cpu-gate.js';
import {
  OVERNIGHT_AUDIT_HOLD_REASON,
  REVIEW_QUEUE_HOLD_REASON,
} from './downtime-worker.gates.js';
import { DEPENDENCY_BLOCKED_REASON } from './downtime-worker.claim-dependency-guard.js';
import type { HeadScanHolds } from './downtime-worker.head-scan.js';

/** Everything the precedence chain reads: the flags + evidence a tick recorded. */
export interface TerminalReasonInput {
  frozen: boolean;
  cpuHold: boolean;
  /** CPU gate evidence spread into the refusal (empty when the gate is open). */
  cpuEvidence: object;
  /** Overnight audit-only hold recorded on the offer/held-entry path. */
  overnightHold?: boolean;
  /** Audit-eligible depth that armed the overnight hold (evidence). */
  overnightAuditDepth?: number;
  /** Holds recorded by the own-head scan (fallback, sweep, batch continuation). */
  ownHeadHolds: HeadScanHolds;
  reviewHold: boolean;
  cooldownHold: boolean;
  budgetHold: boolean;
  inFlightHold: boolean;
  pinHeld: boolean;
  /** `undefined` = no relaxed leaf-audit tick, so the pin rung is not armed. */
  pinnedAuditItemId: string | undefined;
  /**
   * True when an AUDIT offer was refused because its peer entry does not
   * advertise the audit-lease capability (WL-0MWJE9MIR005SBQK AC4). Neutral
   * rung, sits just above `no-candidate` so a fleet-level capability refusal
   * is never reported as an empty backlog (which would arm the cooldown).
   */
  leaseCapabilityHold: boolean;
  /** First audit-budget refusal recorded by this tick's offer path. */
  auditBudgetHold: DowntimeDispatchOutcome | undefined;
  /** First host-budget refusal recorded by this tick's offer path. */
  hostBudgetHold: DowntimeDispatchOutcome | undefined;
  /**
   * The first offer refused by the claim-boundary dependency guard with a LIVE
   * outbound dependency (WL-0MXYKKJGH000TMMS): the neutral rung names the
   * blocked item instead of collapsing into `no-candidate`.
   */
  dependencyBlockedItemId?: string;
  /**
   * The tick's head read (WL-0MX1UYPAH006C0BU): projected into the audit rung's
   * clarity evidence so the log distinguishes "no non-audit nominee was
   * advertised" from "one was refused by gate X". Absent for callers with no
   * offer snapshot (the evidence then names no advertised offers).
   */
  advertisedEntries?: readonly CoordinationEntry[];
}

/**
 * Attach the audit-rung clarity evidence (WL-0MX1UYPAH006C0BU). Applied ONLY to
 * the audit-budget rung — the silent `host-budget-implement` hold is invisible
 * there because the audit rung outranks it, and that is exactly the tick the
 * evidence must explain. Verdicts are untouched.
 */
function withAuditBudgetClarity(
  outcome: DowntimeDispatchOutcome,
  input: TerminalReasonInput,
): DowntimeDispatchOutcome {
  return {
    ...outcome,
    auditBudgetClarity: collectAuditBudgetClarity(input.advertisedEntries ?? [], {
      ownHeadHolds: input.ownHeadHolds,
      hostBudgetHold: input.hostBudgetHold,
    }),
  };
}

/**
 * Resolve the neutral terminal outcome for a tick that dispatched nothing.
 * Pure: same input, same output — no I/O, no side effects.
 */
export function resolveTerminalOutcome(input: TerminalReasonInput): DowntimeDispatchOutcome {
  const { ownHeadHolds } = input;
  if (input.frozen) return { dispatched: false, reason: 'code-freeze' };
  if (input.cpuHold || ownHeadHolds.cpu) {
    return { ...input.cpuEvidence, dispatched: false, reason: CPU_SATURATED_REASON };
  }
  // Overnight audit-only admission hold (WL-0MY1N7RMH000PCOR AC1/AC3): ONE
  // documented rung below the safety gates (code-freeze/CPU) and above the
  // review-queue hold and every later neutral rung. Neutral: names the
  // audit-eligible depth that armed it; never `no-candidate` / cooldown.
  if (input.overnightHold || ownHeadHolds.overnight) {
    const depth = input.overnightAuditDepth ?? ownHeadHolds.overnightAuditDepth;
    return {
      dispatched: false,
      reason: OVERNIGHT_AUDIT_HOLD_REASON,
      ...(depth !== undefined ? { auditEligibleDepth: depth } : {}),
    };
  }
  if (input.reviewHold || ownHeadHolds.review) {
    return { dispatched: false, reason: REVIEW_QUEUE_HOLD_REASON };
  }
  if (input.cooldownHold || ownHeadHolds.cooldown) {
    return { dispatched: false, reason: 'non-terminal-cooldown' };
  }
  if (input.budgetHold || ownHeadHolds.budget) {
    return { dispatched: false, reason: 'attempt-budget-exhausted' };
  }
  if (input.inFlightHold || ownHeadHolds.inFlight) {
    return { dispatched: false, reason: 'in-flight-pane' };
  }
  // A relaxed leaf-audit tick reserved its single free slot for the pinned
  // audit item: that reservation — not an empty backlog — is the reason
  // (parity with the direct path, C4/C5). Neutral, so no no-candidate
  // cooldown and no strike.
  if (input.pinHeld || input.pinnedAuditItemId !== undefined) {
    return { dispatched: false, reason: LEAF_AUDIT_PIN_HOLD_REASON };
  }
  // AUDIT-budget refusal (WL-0MWDDHVF2004PTYX AC1/AC2): the proxy-owned audit
  // budget stopped the audit tier. Neutral — no cooldown, no strike; the next
  // idle tick re-checks. Reported BEFORE any implement/host-budget hold so a
  // broken proxy contract (`audit-budget-unknown` + `detail: 'http-404'`) is
  // never masked by `host-budget-implement`.
  if (input.auditBudgetHold !== undefined) return withAuditBudgetClarity(input.auditBudgetHold, input);
  const ownAudit = ownHeadHolds.auditBudget;
  if (ownAudit !== undefined) {
    return withAuditBudgetClarity(
      {
        dispatched: false,
        reason: ownAudit.reason,
        ...(ownAudit.budget !== undefined ? { budget: ownAudit.budget } : {}),
        ...(ownAudit.detail !== undefined ? { detail: ownAudit.detail } : {}),
      },
      input,
    );
  }
  // Host-budget refusal (F3 AC5): a machine-wide cap, not an empty backlog,
  // stopped the budgeted tier. Neutral — no cooldown, no strike; the next idle
  // tick re-checks the ledger.
  if (input.hostBudgetHold !== undefined) return input.hostBudgetHold;
  const ownHost = ownHeadHolds.hostBudget;
  if (ownHost !== undefined) {
    return {
      dispatched: false,
      reason: ownHost.reason,
      ...(ownHost.budget !== undefined ? { budget: ownHost.budget } : {}),
    };
  }
  // Fleet capability refusal (WL-0MWJE9MIR005SBQK AC4): an AUDIT offer from a
  // peer that does not advertise audit-lease support. Neutral — the offer is
  // kept, no strike, no no-candidate cooldown — but reported as its own token
  // so the operator can see WHY the audit was not dispatched.
  if (input.leaseCapabilityHold) {
    return { dispatched: false, reason: LEASE_CAPABILITY_ABSENT_REASON };
  }
  // Live outbound dependency (WL-0MXYKKJGH000TMMS AC1): an offer was refused by
  // the claim-boundary dependency guard and quarantined for the TTL. Neutral —
  // never `no-candidate` (no cooldown) — and the decision names the blocked item.
  if (input.dependencyBlockedItemId !== undefined) {
    return {
      dispatched: false,
      reason: DEPENDENCY_BLOCKED_REASON,
      workItemId: input.dependencyBlockedItemId,
    };
  }
  // Failed dependency read (WL-0MXFE9MVF002AX4Y AC3): one candidate's outbound
  // `depends-on` lookup could not be trusted, so it was refused (fail closed)
  // and the tick stepped on. With nothing else dispatched, report the stable
  // token — never `no-candidate` (which would arm the empty-backlog cooldown
  // for a broken read). Item-scoped, so it sits just above `no-candidate`.
  const ownDependency = ownHeadHolds.dependencyLookup;
  if (ownDependency !== undefined) {
    return { dispatched: false, reason: ownDependency.reason };
  }
  return { dispatched: false, reason: 'no-candidate' };
}
