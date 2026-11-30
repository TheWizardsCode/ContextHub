/**
 * packages/herdr/src/downtime-worker.audit-budget-clarity.types.ts — the
 * shapes of the audit-budget clarity evidence (WL-0MX1UYPAH006C0BU).
 *
 * A dependency-free leaf module: `downtime-worker.constants.ts` needs the
 * evidence type on `DecisionEntryFields` and `downtime-worker.dispatch-contract.ts`
 * needs it on `DowntimeDispatchOutcome`. Declaring it here (rather than in
 * either) keeps those two modules from importing each other — the split guard's
 * cycle gates stay satisfied — exactly as `host-budget-relief.types.ts` does
 * for the budget-relief evidence. Types only, no runtime value.
 */

/**
 * One offer an instance advertised on the dispatch tick's head read
 * (WL-0MX1UYPAH006C0BU). `bucket` is the offer's DECLARED bucket — `implement`
 * / `audit` / `prep` — or `unclassified` for a legacy v1 entry, which
 * advertises a bare head whose bucket only the classifier knows. Evidence
 * only: the declared bucket is never a gate verdict (parent AC4).
 */
export interface AuditBudgetAdvertisedOffer {
  worklogRoot: string;
  workItemId: string;
  bucket: 'implement' | 'audit' | 'prep' | 'unclassified';
}

/**
 * A non-audit hold the tick recorded OUTSIDE `offerRejections` — the silent
 * half of an `audit-budget-saturated` tick (WL-0MX1UYPAH006C0BU). `reason` is
 * the hold's own gate token (`host-budget-implement` / `host-budget-unknown`)
 * and `budget` its `{live, max}` at admission time, so the decision log can
 * state "the implement cap was full" beside the audit rung.
 */
export interface AuditBudgetSilentHold {
  /** Which scan recorded the hold: the leader's offer path or an own-head scan. */
  source: 'offer-path' | 'own-head';
  /** The tier the hold applies to (host-budget refusals are implement-tier). */
  bucket: 'implement';
  reason: string;
  budget?: { live: number; max: number };
}

/**
 * Audit-budget clarity evidence (WL-0MX1UYPAH006C0BU, parent
 * WL-0MX1QP135005CZ0I branch 2): present on the AUDIT-budget terminal rung so
 * the no-dispatch decision entry distinguishes "no non-audit nominee was
 * advertised" (`silentHolds` empty, `advertisedOffers` audit-only) from "a
 * non-audit nominee was refused by gate X" (`silentHolds` names the gate and
 * its `live`/`max`; a non-audit `offerRejections` token names the gate
 * otherwise). Additive evidence only — no verdict, ordering or attribution
 * changes.
 */
export interface AuditBudgetClarityEvidence {
  advertisedOffers: AuditBudgetAdvertisedOffer[];
  silentHolds: AuditBudgetSilentHold[];
}

