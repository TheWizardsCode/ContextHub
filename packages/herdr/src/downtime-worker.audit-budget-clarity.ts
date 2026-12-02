/**
 * packages/herdr/src/downtime-worker.audit-budget-clarity.ts — the evidence a
 * no-dispatch tick records alongside the AUDIT-budget rung, so the decision log
 * alone can say WHY no non-audit offer dispatched.
 *
 * Work item: WL-0MX1UYPAH006C0BU (parent WL-0MX1QP135005CZ0I, branch 2 of the
 * AC1 replay finding WL-C0MX2ICYV30053IMU). The problem it closes is
 * observability only: the audit rung sits ABOVE the host/implement rung in
 * `resolveTerminalOutcome` (deliberately — WL-0MWDDHVF2004PTYX), and a
 * non-audit offer refused by the machine-wide IMPLEMENT cap is recorded on
 * `hostBudgetHold`, which writes NO `offerRejections` token. A tick therefore
 * reads `audit-budget-saturated` while the implement cap is the real reason
 * nothing else dispatched, and the retained log cannot tell that apart from
 * "no implement/prep nominee was advertised at all" or from "a nominee was
 * refused by gate X".
 *
 * Responsibility: ONE pure projection — the advertised offers of this tick's
 * head read plus the non-audit holds recorded OUTSIDE `offerRejections`. It
 * never gates, ranks, classifies or dispatches anything, and it changes no
 * verdict: the audit refusal stays an `offerRejections` entry with the
 * `audit-budget` gate token, and the terminal-reason precedence is untouched.
 * Fail-open by construction: a missing hold simply yields no silent-hold entry.
 */

import type { CoordinationEntry } from './coordination.js';
import { toOfferBucket } from './coordination.js';
import type {
  AuditBudgetAdvertisedOffer,
  AuditBudgetClarityEvidence,
  AuditBudgetSilentHold,
} from './downtime-worker.audit-budget-clarity.types.js';
import type { DowntimeDispatchOutcome } from './downtime-worker.dispatch-contract.js';
import type { HeadScanHolds } from './downtime-worker.head-scan.js';
import { entryOffers } from './downtime-worker.offer-selection.js';

/** The holds the collector reads: the offer path's and the own-head scans'. */
export interface AuditBudgetHolds {
  /** Hold recorded by the own-head fallback / registered-root sweep. */
  ownHeadHolds: Pick<HeadScanHolds, 'hostBudget'>;
  /** First offer-path host-budget refusal recorded by this tick. */
  hostBudgetHold: DowntimeDispatchOutcome | undefined;
}

/**
 * Project the tick's head read into the ADVERTISED bucket evidence. A v2
 * entry's declared buckets are authoritative (the owner computed one nominee
 * per bucket); a legacy v1 entry advertises a bare head whose bucket is only
 * known after the classifier runs, so it is recorded as `unclassified` rather
 * than mistaken for an implement nominee.
 */
function advertisedOffers(
  entries: readonly CoordinationEntry[],
): AuditBudgetAdvertisedOffer[] {
  return entries.flatMap((entry) => {
    const worklogRoot = entry.worklogRoot ?? entry.directory;
    const legacy = !(Array.isArray(entry.offers) && entry.offers.length > 0);
    return entryOffers(entry).map((offer) => ({
      worklogRoot,
      workItemId: offer.workItemId,
      bucket: legacy ? ('unclassified' as const) : (toOfferBucket(offer.kind) ?? 'unclassified'),
    }));
  });
}

/**
 * Collect the audit-rung clarity evidence for a tick that dispatched nothing.
 * `silentHolds` is named as such because `hostBudgetHold` (and the own-head
 * scans' `HeadScanHolds.hostBudget`) is the ONLY non-audit refusal the offer
 * loop records without a matching `offerRejections` token — surfacing it here
 * is the whole point. Host-budget refusals are implement-tier by construction
 * (`host-budget-implement` / `host-budget-unknown` from the implement
 * admission), so the bucket is a constant, never a second classification.
 */
export function collectAuditBudgetClarity(
  entries: readonly CoordinationEntry[],
  holds: AuditBudgetHolds,
): AuditBudgetClarityEvidence {
  const silentHolds: AuditBudgetSilentHold[] = [];
  const pathHold = holds.hostBudgetHold;
  if (pathHold !== undefined) {
    silentHolds.push({
      source: 'offer-path',
      bucket: 'implement',
      reason: pathHold.reason ?? 'host-budget-unknown',
      ...(pathHold.budget !== undefined ? { budget: pathHold.budget } : {}),
    });
  }
  const ownHeadHold = holds.ownHeadHolds.hostBudget;
  if (ownHeadHold !== undefined) {
    silentHolds.push({
      source: 'own-head',
      bucket: 'implement',
      reason: ownHeadHold.reason,
      ...(ownHeadHold.budget !== undefined ? { budget: ownHeadHold.budget } : {}),
    });
  }
  return { advertisedOffers: advertisedOffers(entries), silentHolds };
}
