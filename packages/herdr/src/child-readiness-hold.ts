/**
 * packages/herdr/src/child-readiness-hold.ts — the derived child-readiness
 * hold as the downtime dispatcher consumes it (WL-0MXHSMXF8006QFDL).
 *
 * Parent: WL-0MXHSMQH40011TG4 ("`wl next`: an epic with no startable child
 * must not be offered"). Cross-repo reference: Phonon `PH-0MXHS851J001QF4G`.
 *
 * The shared `wl next` pipeline derives an epic's readiness from its children
 * at read time: when every non-closed child is itself held, the epic is
 * excluded from the default selection and reported under `held_items`; the
 * per-item `child_readiness` view names the holding children and their edge
 * targets. The Herdr worklist browse feed deliberately includes blocked work,
 * so the dispatch head STILL lists the held epic — carrying that evidence.
 *
 * This module is the dispatcher's single definition of "the evidence says the
 * epic is held": the evidence carrier mixed into the fetcher's `WorkItem` and
 * the downtime item shapes, the predicate the dispatch classifier gates on,
 * and the neutral terminal reason a hold-only window reports (never
 * `no-candidate`, which would arm the empty-backlog cooldown).
 *
 * Layering: a neutral leaf. It imports nothing, so the fetcher family (which
 * carries the evidence) and the downtime family (which gates on it) can both
 * depend on it without a cycle. The wire shape is the subset of the shared
 * `ChildReadinessView` the dispatcher actually reads; a full view is
 * assignable to it.
 */

/** One child holding its parent, as the CLI's `child_readiness` names it. */
export interface HeldChildEvidence {
  /** The holding child's work-item id. */
  id: string;
  /** The child's worklog status (`blocked` in every observed case). */
  status?: string;
  /** Dependency-edge target ids holding the child (local or foreign). */
  blockers?: string[];
}

/**
 * The derived child-readiness evidence for a held parent (epic).
 *
 * Present only when the shared pipeline derived a hold; an epic with a
 * startable child (or a leaf) carries no evidence at all.
 */
export interface ChildReadinessEvidence {
  /** The held parent (epic) work-item id. */
  id: string;
  /** Every child still holding the parent. */
  holding_children: HeldChildEvidence[];
}

/**
 * Mix-in for every item shape that can carry the derived evidence: the
 * fetcher's `WorkItem` (the head items the dispatcher consumes) and the
 * downtime item shapes that feed the dispatch classifier.
 */
export interface ChildReadinessCarrier {
  /**
   * The CLI's derived child-readiness hold. Absent when the item has no
   * child-derived hold, so the evidence never widens ordinary selection.
   */
  childReadiness?: ChildReadinessEvidence;
}

/**
 * Stable reason when every remaining dispatch candidate was a held epic
 * (WL-0MXHSMXF8006QFDL). Neutral — like `review-queue-hold` and
 * `non-terminal-cooldown` — because the backlog is not empty: parked work is
 * still in it, so the tick must not enter the `no-candidate` cooldown.
 */
export const CHILD_READINESS_HOLD_REASON = 'child-readiness-hold';

/**
 * True when the item carries a non-empty derived child-readiness hold.
 *
 * Fail-open: an absent, malformed or empty evidence never holds an item — the
 * CLI only attaches the key when it derived a hold, and a garbled payload must
 * not silently narrow dispatch.
 */
export function hasChildReadinessHold(item: ChildReadinessCarrier): boolean {
  const holding = item.childReadiness?.holding_children;
  return Array.isArray(holding) && holding.length > 0;
}
