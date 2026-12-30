/**
 * packages/herdr/src/downtime-worker.decision-token.ts — the short, stable
 * header token for a no-dispatch reason (`decisionHeaderToken`).
 *
 * Extracted verbatim from `downtime-worker.constants.ts` (WL-0MX1V0KT00086GWB):
 * that registry is held to the split family's 1,000-line ceiling
 * (`downtime-worker.split-guard.test.ts`), and the audit-leak grace window this
 * item adds there needed the room. Behaviour is unchanged; `constants.ts`
 * re-exports the function (`export { decisionHeaderToken } from
 * './downtime-worker.decision-token.js'`), so every existing consumer that
 * imports it from the constants registry keeps working untouched.
 *
 * Layering: a pure leaf module — it imports only the refusal-token vocabulary
 * (`downtime-log.ts` / `downtime-log-budget.ts`), never the barrel, so no
 * runtime cycle can form.
 */

import {
  HOST_BUDGET_AUDIT_REASON,
  HOST_BUDGET_CORRUPT_REASON,
  HOST_BUDGET_IMPLEMENT_REASON,
  HOST_BUDGET_UNKNOWN_REASON,
} from './downtime-log.js';
import {
  HOST_BUDGET_INTAKE_REASON,
  HOST_BUDGET_PLAN_REASON,
  HOST_BUDGET_RISK_EFFORT_REASON,
} from './downtime-log-budget.js';

/**
 * Short, stable header token for a no-dispatch reason (WL-0MU8808ZY0091JIA
 * AC4). Distinct from the plain idle/busy labels so "idle slots but no
 * dispatches" is visible in the herdr header. The RAW reason is what gets
 * logged; only the header label is abbreviated.
 */
export function decisionHeaderToken(reason: string): string {
  switch (reason) {
    case 'slot-owned':
      return 'slot-owner';
    case 'proxy-contention':
      return 'contention';
    case 'review-queue-hold':
      return 'review-queue';
    case 'overnight-audit-hold':
      // Mirrors OVERNIGHT_AUDIT_HOLD_REASON in downtime-worker.gates.ts (a
      // leaf module cannot import the gate module without a cycle). The raw
      // reason is logged; only the header segment is abbreviated.
      return 'overnight';
    case 'slots-unavailable':
      // ONE token for every unusable per-slot detail, deliberately
      // (WL-0MW1VITA8009RLHQ AC4, recorded in follow-up WL-0MW2F2B5W004V57W).
      // A stale-detail snapshot (`slots_detail_stale` / `slot_counts_stale`)
      // is NOT split into its own header token, because:
      //  - the header blocking token answers one question — "can this worker
      //    dispatch right now?" — and the answer, and the operator's action
      //    (fix or wait out the proxy's `/slots` path), are identical whether
      //    the detail is stale or plainly unusable;
      //  - the *why* is per-tick, multi-valued evidence (three independent
      //    staleness flags plus the proxy's abandoned-slot count) that a short,
      //    stable header segment cannot carry without overflowing the
      //    worklist's `[downtime held: …]` label or drifting from the decision
      //    log's vocabulary of record.
      // The distinction that AC4 asks for IS recorded, on the very same
      // `slots-unavailable` decision entry, as `slotsStale`,
      // `slotsDetailStale`, `slotCountsStale` and `localAbandonedSlots`
      // (see `capacityEvidence` below), so a refusal caused by a frozen
      // snapshot is attributable from the decision log alone. Documented in
      // docs/dev/downtime-dispatcher.md → "Why the header keeps a single
      // `no-slots` token" and pinned by downtime-worker.stale-detail.test.ts.
      return 'no-slots';
    case 'capacity-saturated':
      return 'saturated';
    case 'proxy-status-unusable':
      // Unusable PRE-parse poll (WL-0MXVT6IVJ001J18E): the proxy answer
      // itself could not be used (unreachable / timeout / HTTP error /
      // invalid JSON / parse rejection). Distinct from the post-parse
      // `no-slots` refusal; the failure class travels as `proxyFailureClass`
      // evidence on the decision entry.
      return 'proxy-unusable';
    // Host-wide dispatch-budget refusals (WL-0MVXY0ZYW009NEJD F5 AC2): each
    // token gets its own header segment so the operator can tell an
    // OPERATOR-IMPOSED machine budget stop (`budget-implement` /
    // `budget-audit` / `budget-unknown`) from a capacity-shaped stop
    // (`contention` / `slot-owner` / `saturated`). The tokens themselves come
    // from the decision log's vocabulary of record, never a local copy.
    case HOST_BUDGET_IMPLEMENT_REASON:
      return 'budget-implement';
    case HOST_BUDGET_AUDIT_REASON:
      // The AUDIT tier's proxy-derived token `audit-budget-saturated` quotes
      // the same header segment `budget-audit` as the ledger's
      // `host-budget-audit` (the documented decision-reason table,
      // WL-0MWDDHVF2004PTYX AC8).
    case 'audit-budget-saturated':
      return 'budget-audit';
    // Every other capped kind has its own `budget-<kind>` segment
    // (WL-0MWF34932000SNTX F2): the operator can tell WHICH kind's host cap
    // stopped the tick.
    case HOST_BUDGET_PLAN_REASON:
      return 'budget-plan';
    case HOST_BUDGET_INTAKE_REASON:
      return 'budget-intake';
    case HOST_BUDGET_RISK_EFFORT_REASON:
      return 'budget-risk-effort';
    case HOST_BUDGET_UNKNOWN_REASON:
    // A corrupt/unreadable ledger is a ledger-trust failure like the lock/I-O
    // arm, so it quotes the same header segment (WL-0MWFJD8ZO000J1R8).
    case HOST_BUDGET_CORRUPT_REASON:
    case 'audit-budget-unknown':
      // `audit-budget-unknown` (a fail-closed proxy read) is a budget stop
      // like `host-budget-unknown`, so both quote `budget-unknown`.
      return 'budget-unknown';
    case 'prefill-gate':
    case 'prefill-cap':
    case 'prefill-eta':
      // Prefill pacing refusals (WL-0MVHSZRZQ00482QX): each keeps its own
      // distinct header token so a paced stop is distinguishable from
      // `contention`, `slot-owner` and `no-slots` in the herdr header.
      return reason;
    case 'reserved-fallback':
    case 'queue-full':
      // Reserve-handshake refusals (parent WL-0MVIKRFP0005JDL8, slice C2):
      // each reason keeps its own distinct token, so a reservation deferral
      // is never collapsed into `no-slots` / `contention` and the operator
      // can tell WHY no ticket was granted from the herdr header alone.
      return reason;
    case 'idle-window-spent':
      // Idle-window launch fence (parent AC3, slice C3): this instance
      // already launched from this idle window and the proxy has not yet
      // reported that launch, so its headroom cannot be trusted yet. Distinct
      // from every paced stop (`prefill-gate` / `prefill-cap` / `prefill-eta`)
      // and from `reservation-lost` below.
      return 'window-spent';
    case 'reservation-refused':
      // Reserve-handshake refusal observed on the DISPATCH path (slice C3):
      // the proxy declined the admission ticket. The proxy's own vocabulary
      // (`prefill-gate` / `queue-full` / …) is carried as `reservationReason`
      // evidence, but the header token must NOT collapse into the paced-stop
      // tokens — an operator has to be able to tell a lost reservation race
      // (`reservation-lost`) from herdr's own pacing (`prefill-gate` /
      // `prefill-cap`).
      return 'reservation-lost';
    default:
      return reason;
  }
}
