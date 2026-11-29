/**
 * packages/herdr/src/host-dispatch-budget.audit-leak-heal.ts — the bounded,
 * idempotent self-heal for a leaked proxy audit lease
 * (WL-0MX1V0QWV001ZOMY, parent WL-0MX1QOWNX003CO98 AC2/AC3/AC4).
 *
 * Single responsibility: turn a CONFIRMED leak observation (the detector in
 * `host-dispatch-budget.audit-leak.ts`) plus a fresh availability observation
 * into ONE bounded recovery action — release the SAME stale lease, or escalate
 * with a distinct token. It is deliberately split into:
 *
 *  - {@link decideAuditLeakHeal} — the PURE decision (no I/O). It can only ever
 *    release a lease that (a) was already observed as stale in the leak
 *    episode, (b) is STILL served by the proxy, (c) has no expiry in the
 *    future (a genuinely live lease is never released, AC4) and (d) follows
 *    the `herdr-audit-<itemId>` session discipline so the shared
 *    {@link auditLeaseSessionId} release verb can address it. Everything else
 *    escalates (fail closed) or skips;
 *  - {@link performAuditLeakHeal} — the bounded executor over injected seams
 *    (a re-query and the shared lease `release`). It releases AT MOST the
 *    eligible stale lease(s), never a genuinely held one, and maps a failed or
 *    unsupported release to an escalation.
 *
 * ## Why this never weakens fail-closed behaviour
 *
 * The proxy stays authoritative: the self-heal does not admit a dispatch, and
 * the caller keeps refusing the audit tier on the same observation. The grace
 * window is a RECOVERY BUDGET, so a genuinely live lease (expiry in the
 * future) is skipped, not released, and a re-query that shows recovery is a
 * no-op. A failed release never falls back to admitting — it escalates.
 *
 * ## Idempotence
 *
 * The caller records the attempt with `markAuditLeakHealAttempt` so a repeated
 * tick neither releases again nor re-escalates; this module itself is pure of
 * persistence (it only reads the observation's `healAttempted` bit).
 *
 * ## Vocabulary
 *
 * The grace window that must elapse before this module runs is
 * `DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS` (default 10 minutes, overridable
 * with `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS`). A successful release records the
 * `audit-budget-leak-healed` token; every fail-closed path records the distinct
 * `audit-budget-leak-escalated` token instead. Both are emitted at most once per
 * episode and never replace the shared `audit-budget-saturated` refusal.
 *
 * Layering: imports the shared lease discipline (`auditLeaseSessionId`), the
 * detector's observation type and the availability/release wire types. It
 * imports neither the admission module nor the barrel, so no cycle can form.
 */

import type {
  AuditAvailabilityOutcome,
  AuditAvailabilityLease,
} from './downtime-worker.audit-availability.contract.js';
import {
  auditLeaseSessionId,
  type AuditLeaseReleaseOutcome,
} from './downtime-worker.audit-lease.js';
import {
  auditLeakItemIds,
  type AuditLeakObservation,
} from './host-dispatch-budget.audit-leak.js';

// ── Vocabulary ────────────────────────────────────────────────────────

/** Why a confirmed leak needed NO recovery action. */
export type AuditLeakHealSkipReason =
  | 'not-leaking'
  | 'already-attempted'
  | 'recovered';

/** Why the bounded self-heal could not release the stale lease (fail closed). */
export type AuditLeakHealEscalationReason =
  | 're-query-unavailable'
  | 'identity-unsupported'
  | 'release-failed';

/**
 * The pure heal decision.
 *
 *  - `release` — the SAME stale lease identity the leak episode observed is
 *    still served and still stale; release exactly these item-derived session
 *    ids;
 *  - `skip` — no action is warranted (nothing confirmed, already attempted, or
 *    the proxy recovered / serves a genuinely live lease);
 *  - `escalate` — fail closed with the distinct escalation token.
 */
export type AuditLeakHealPlan =
  | { action: 'release'; itemIds: string[]; sessionIds: string[] }
  | { action: 'skip'; reason: AuditLeakHealSkipReason }
  | { action: 'escalate'; reason: AuditLeakHealEscalationReason };

/** The executor's outcome, mirroring {@link AuditLeakHealPlan} plus the seam I/O. */
export type AuditLeakHealOutcome =
  | { outcome: 'healed'; itemIds: string[] }
  | { outcome: 'escalated'; reason: AuditLeakHealEscalationReason; itemIds: string[] }
  | { outcome: 'skipped'; reason: AuditLeakHealSkipReason };

// ── Pure decision ─────────────────────────────────────────────────────

/** True when a lease expiry is still in the future (a genuinely live audit). */
function isGenuinelyLive(lease: AuditAvailabilityLease, now: number): boolean {
  return Number.isFinite(lease.expiresAt) && lease.expiresAt > now;
}

/**
 * Decide the bounded recovery action for one confirmed leak, given a FRESH
 * availability observation and the injected clock (AC2/AC4).
 *
 * Rules, in order:
 *
 *  1. no observation, or the disagreement has not outlived the grace window ⇒
 *     skip (`not-leaking`);
 *  2. a heal/escalation was already attempted this episode ⇒ skip
 *     (`already-attempted`) — the idempotence guard;
 *  3. the re-query failed or was unavailable ⇒ escalate
 *     (`re-query-unavailable`) — fail closed, never release blind;
 *  4. the proxy recovered (it now reports availability, or serves a lease whose
 *     expiry is still in the future) ⇒ skip (`recovered`) — a genuinely live
 *     lease is NEVER released (AC4);
 *  5. the SAME stale lease identity the episode observed is still served and
 *     still stale ⇒ release its item-derived session id(s);
 *  6. no releasable identity (the proxy serves a foreign id, no id, or a
 *     different lease) ⇒ escalate (`identity-unsupported`).
 */
export function decideAuditLeakHeal(
  observation: AuditLeakObservation | null,
  reQueried: AuditAvailabilityOutcome | undefined,
  now: number,
): AuditLeakHealPlan {
  if (observation === null || !observation.leaking) {
    return { action: 'skip', reason: 'not-leaking' };
  }
  if (observation.healAttempted) {
    return { action: 'skip', reason: 'already-attempted' };
  }
  if (reQueried === undefined || reQueried.status !== 'ok') {
    return { action: 'escalate', reason: 're-query-unavailable' };
  }
  const availability = reQueried.availability;
  // Recovery: the proxy no longer refuses, so the slot is (about to be) free.
  if (availability.available) {
    return { action: 'skip', reason: 'recovered' };
  }
  const leases = availability.leases ?? [];
  // A genuinely live lease (expiry in the future) must never be released,
  // even if the same identity was stale at the first observation: a heartbeat
  // or renewal landed between the two reads (AC4).
  if (leases.some((lease) => isGenuinelyLive(lease, now))) {
    return { action: 'skip', reason: 'recovered' };
  }
  // Only the SAME stale lease identity the episode observed is eligible — a
  // new/foreign lease appearing after the window is never touched.
  const observedIds = new Set(observation.leaseIds);
  const eligible = leases.filter(
    (lease): lease is AuditAvailabilityLease & { id: string } =>
      typeof lease.id === 'string' && lease.id.length > 0 && observedIds.has(lease.id),
  );
  const itemIds = auditLeakItemIds(eligible.map((lease) => lease.id));
  if (itemIds.length === 0) {
    return { action: 'escalate', reason: 'identity-unsupported' };
  }
  return {
    action: 'release',
    itemIds,
    sessionIds: itemIds.map((itemId) => auditLeaseSessionId(itemId)),
  };
}

// ── Bounded executor ──────────────────────────────────────────────────

/** The injected I/O seams for one bounded heal attempt. */
export interface AuditLeakHealSeams {
  /**
   * The FRESH proxy audit-count read that confirms the stale lease is still
   * served. In the dispatcher tick this is the observation the pre-check just
   * made (no second GET); it may be a distinct client call elsewhere.
   */
  reQuery: () => Promise<AuditAvailabilityOutcome | undefined>;
  /**
   * The shared lease release verb (`DELETE /llama/local/audit/lease/{id}`),
   * addressed by the item-derived session id. Absent ⇒ `release-failed`
   * (fail closed): without the live wire contract the heal degrades to
   * escalation rather than to an unverified "released" claim.
   */
  release?: (sessionId: string) => Promise<AuditLeaseReleaseOutcome>;
  /** Injected clock for the staleness comparison (defaults to `Date.now()`). */
  now?: number;
}

/**
 * Perform ONE bounded self-heal attempt for a confirmed leak (AC2).
 *
 * Releases AT MOST the eligible stale lease(s) — `ok`/`not-found` both mean the
 * lease is gone (the verb is idempotent) and heal the episode; an
 * `unreachable`/`unparsable` release, a missing release seam or a rejected
 * re-query ESCALATES (fail closed) without ever admitting a dispatch. Never
 * throws: a throwing seam is treated as escalation.
 */
export async function performAuditLeakHeal(
  observation: AuditLeakObservation | null,
  seams: AuditLeakHealSeams,
): Promise<AuditLeakHealOutcome> {
  const now = seams.now ?? Date.now();
  // Cheap guards first: never touch the re-query for a non-actionable state.
  if (observation === null || !observation.leaking) {
    return { outcome: 'skipped', reason: 'not-leaking' };
  }
  if (observation.healAttempted) {
    return { outcome: 'skipped', reason: 'already-attempted' };
  }

  let reQueried: AuditAvailabilityOutcome | undefined;
  try {
    reQueried = await seams.reQuery();
  } catch {
    reQueried = undefined;
  }

  const plan = decideAuditLeakHeal(observation, reQueried, now);
  switch (plan.action) {
    case 'skip':
      return { outcome: 'skipped', reason: plan.reason };
    case 'escalate':
      return { outcome: 'escalated', reason: plan.reason, itemIds: [...observation.itemIds] };
    case 'release': {
      if (seams.release === undefined) {
        return { outcome: 'escalated', reason: 'release-failed', itemIds: plan.itemIds };
      }
      for (const sessionId of plan.sessionIds) {
        let released: AuditLeaseReleaseOutcome;
        try {
          released = await seams.release(sessionId);
        } catch {
          return { outcome: 'escalated', reason: 'release-failed', itemIds: plan.itemIds };
        }
        // The verb is idempotent: 200 (released) and 404 (already gone) both
        // mean the leaked slot is clear. Any other arm is a failed heal.
        if (released.status !== 'ok' && released.status !== 'not-found') {
          return { outcome: 'escalated', reason: 'release-failed', itemIds: plan.itemIds };
        }
      }
      return { outcome: 'healed', itemIds: plan.itemIds };
    }
  }
}
