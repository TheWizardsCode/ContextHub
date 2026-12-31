/**
 * packages/herdr/src/assignee-identities.ts — the work-item `assignee`
 * identities the plugin writes and interprets, defined exactly once.
 *
 * ## Why this module exists (WL-0MW51OB1Y0073TLG, child WL-0MW55V8PA000CD6P)
 *
 * Two concepts share the `assignee` field and must never collapse back into
 * one value:
 *
 * - **`Map` — the producer hold.** `AGENT_ASSIGNEE` is the sentinel the
 *   interactive agent-command path claims with. A non-empty assignee is a
 *   *scheduling hold* (`wl next` skips it), so a session that ends while the
 *   item still carries `Map` leaves a deliberate producer hold that the shared
 *   release predicate (`skill/shared/claim_release.py` → `is_producer_assignee`
 *   / `should_release_assignee`) preserves and the stale-claim reaper never
 *   reaps.
 * - **the dispatcher claim family — the auto-dispatch claim.** The herdr
 *   downtime dispatcher claims every item it auto-dispatches with the skill it
 *   started: `Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)` and
 *   `Risk-effort (D)` (`dispatcherClaimFor(kind)`), plus the legacy literal
 *   `dispatcher` still carried by in-flight items. Any member of that family
 *   means "an agent is on it", so it must be released on every terminal
 *   outcome, reaped when orphaned, and — critically — must never be read as a
 *   scheduling hold: the item stays dispatchable and is never attributed to an
 *   all-held window.
 *
 * The dispatcher used to claim with `Map`, which made an auto-dispatched claim
 * indistinguishable from a producer hold; the item was stranded the moment the
 * session ended (observed on WL-0MVR8GDJ3008WY3Y). Keeping both identities and
 * the whole claim family in this one leaf module (no runtime imports — the
 * skill-kind type is type-only, so it can be consumed by `index.*` and
 * `downtime-worker.*` alike without forming a runtime cycle) is what stops the
 * two concepts drifting apart again, and it mirrors
 * `DISPATCHER_ASSIGNEE_DEFAULT` / `PRODUCER_ASSIGNEE_DEFAULT` on the
 * SorraAgents side of the release predicate.
 *
 * ## The `(D)` marker and the single predicate (WL-0MXL32NYG009SOTL)
 *
 * The `(D)` suffix records *who set the claim*: a dispatcher claim. A skill
 * claims itself with its bare name once its session starts (`intake.py start
 * --assignee Intake`), which deliberately replaces the marker — by then the
 * claim is the session's, not the dispatcher's. Every hold decision in the
 * plugin therefore goes through {@link isDispatcherAssignee}; nothing may
 * re-derive "non-empty assignee = hold" or compare against a claim literal.
 */

import type { DowntimeSkillKind } from './downtime-worker.types.js';

/**
 * Assignee the INTERACTIVE agent-command path claims with (`Map`).
 *
 * Also the worklog producer-hold sentinel: it is the one assignee the agent-side
 * release paths preserve. Do not use it for a dispatcher claim — see
 * {@link DISPATCHER_ASSIGNEE}.
 */
export const AGENT_ASSIGNEE = 'Map';

/**
 * The LEGACY assignee the downtime dispatcher claims with (`dispatcher`).
 *
 * **Deprecated for new writes** (WL-0MXL32NYG009SOTL): the dispatcher now
 * writes {@link dispatcherClaimFor}`(kind)`. Items already carrying this value
 * are in flight in live databases, so it stays readable — a member of the
 * dispatcher claim family, recognised by {@link isDispatcherAssignee} — and the
 * release/reap/rollback paths keep treating it as a claim, until it ages out.
 */
export const DISPATCHER_ASSIGNEE = 'dispatcher';

/**
 * Skill-derived dispatcher claims, one per dispatched skill kind
 * (WL-0MXL32NYG009SOTL AC1): the skill name in title case, a single space, then
 * the `(D)` marker. Keyed by `DowntimeSkillKind`, so the family is closed and a
 * new tier cannot ship without a claim.
 */
export const dispatcherClaimAssignees: Readonly<Record<DowntimeSkillKind, string>> = {
  audit: 'Audit (D)',
  implement: 'Implement (D)',
  plan: 'Plan (D)',
  intake: 'Intake (D)',
  'risk-effort': 'Risk-effort (D)',
};

/**
 * The claim assignee the downtime dispatcher writes for *kind* — the ONLY
 * supported way to build a new dispatcher claim.
 */
export function dispatcherClaimFor(kind: DowntimeSkillKind): string {
  return dispatcherClaimAssignees[kind];
}

/**
 * Reverse lookup: the skill kind for one skill-derived dispatcher claim
 * (`Implement (D)` → `implement`). Returns `null` for a non-family assignee
 * (including the legacy `dispatcher` literal, which names no single tier).
 */
export function dispatcherKindForClaim(
  assignee: string | null | undefined,
): DowntimeSkillKind | null {
  if (typeof assignee !== 'string') return null;
  const wanted = normaliseClaim(assignee);
  for (const [kind, claim] of Object.entries(dispatcherClaimAssignees)) {
    if (normaliseClaim(claim) === wanted) return kind as DowntimeSkillKind;
  }
  return null;
}

/**
 * Normalise an assignee for family comparison: trim the ends, collapse internal
 * whitespace runs to one space, and casefold.
 */
function normaliseClaim(assignee: string): string {
  return assignee.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** The normalised dispatcher claim family: the legacy literal plus every `(D)` value. */
const DISPATCHER_CLAIMS: ReadonlySet<string> = new Set([
  normaliseClaim(DISPATCHER_ASSIGNEE),
  ...Object.values(dispatcherClaimAssignees).map(normaliseClaim),
]);

/**
 * Whether *assignee* is a downtime dispatcher claim — ANY member of the family
 * (legacy `dispatcher` or a skill-derived `* (D)` value), case-insensitive with
 * surrounding and internal whitespace tolerated.
 *
 * Callers use this to distinguish "an agent is on it" from "the producer parked
 * it": see `isAssigneeHeld` in `downtime-worker.selection.ts`. A dispatcher
 * claim is never a hold, and every mutating claim in the family releases and
 * reaps like any other agent claim.
 */
export function isDispatcherAssignee(
  assignee: string | null | undefined,
): boolean {
  if (typeof assignee !== 'string') return false;
  return DISPATCHER_CLAIMS.has(normaliseClaim(assignee));
}
