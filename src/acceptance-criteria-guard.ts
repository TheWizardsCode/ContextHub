/**
 * In-review acceptance-criteria guard (WL-0MX9I8TPS00127GV).
 *
 * ## Problem
 *
 * The audit skill reads acceptance criteria from the `acceptance_criteria`
 * table (`wl ac show`), never from the description prose. An item that reaches
 * `in_review` without rows therefore cannot be audited — every audit returns
 * "No acceptance criteria defined" — and becomes a stale release candidate
 * that blocks a release until a human triages it.
 *
 * ## Guard
 *
 * A *transition* into the `in_review` stage must leave the item with at least
 * one addressable criterion row. The transition is checked exactly once, at
 * the CLI write paths where every workflow stage advance funnels:
 * `wl update --stage in_review` (the CLI, `StatusLifecycle.update_status` and
 * `skill/shared/tree_coverage._advance_stage` all shell into it) and
 * `wl create --stage in_review`. Keeping the rule here — rather than in each
 * skill — means a new caller cannot bypass it.
 *
 * | target stage | already `in_review` | AC rows | extractable prose | outcome |
 * |---|---|---|---|---|
 * | not `in_review` | — | — | — | proceed (guard does not apply) |
 * | `in_review` | yes | — | — | proceed (not a transition) |
 * | `in_review` | no | ≥ 1 | — | proceed |
 * | `in_review` | no | 0 | ≥ 1 | proceed, back-fill rows from prose |
 * | `in_review` | no | 0 | 0 | **blocked**, with an actionable comment |
 *
 * The back-fill leg keeps the pipeline moving for the common case: most items
 * author their criteria as an `## Acceptance Criteria` section in the
 * description, and the shared extractor
 * (`@worklog/shared/acceptance-criteria`) already defines exactly which lines
 * are criteria. An item with neither rows nor parseable prose is genuinely
 * unauditable, so it is refused rather than admitted with a vacuous criterion.
 *
 * Items that already sit at `in_review`/`done` without rows are deliberately
 * *not* blocked here (a repeat write must not deadlock them); they are
 * surfaced read-only by `wl doctor acceptance-criteria` for triage.
 *
 * Read-only except for `backfillCriteriaFromProse`, which writes the rows the
 * caller asks for through the caller's store facade.
 */

import { extractAcceptanceCriteria } from '@worklog/shared/acceptance-criteria';

/** The review stage the guard protects. */
export const IN_REVIEW_STAGE = 'in_review';

/** Machine-readable error / reason code a blocked write reports. */
export const ACCEPTANCE_CRITERIA_REQUIRED = 'acceptance-criteria-required';

/** The inputs the guard decision depends on. Nothing else is consulted. */
export interface InReviewAcceptanceCriteriaInput {
  /** The stage the write would persist (`undefined` when no stage is written). */
  targetStage: string | undefined;
  /** The item's current stage; `null`/`undefined` for a creation. */
  currentStage?: string | null;
  /** The description the transition will leave in place. */
  description?: string | null;
  /** How many acceptance-criteria rows the item already has. */
  existingCriteriaCount: number;
  /** The item id, used only to make the blocked message actionable. */
  itemId?: string;
}

/**
 * The guard's verdict.
 *
 * - `blocked: false` with an empty `backfill` — proceed, nothing to do.
 * - `blocked: false` with a non-empty `backfill` — proceed, and create those
 *   rows before/with the transition.
 * - `blocked: true` with a `message` — refuse the transition; the message is
 *   recorded as a comment so the requirement is visible on the item.
 */
export type InReviewAcceptanceCriteriaDecision =
  | { blocked: false; backfill: string[] }
  | { blocked: true; message: string };

/**
 * Decide whether a write that targets `in_review` may proceed.
 *
 * See the module header for the decision table. The check is a simple count
 * when rows exist; prose extraction only runs on the (rare) empty-row path.
 */
export function evaluateInReviewAcceptanceCriteriaGuard(
  input: InReviewAcceptanceCriteriaInput,
): InReviewAcceptanceCriteriaDecision {
  const targetStage = (input.targetStage ?? '').trim();
  if (targetStage !== IN_REVIEW_STAGE) {
    return { blocked: false, backfill: [] };
  }
  // A write that repeats `in_review` is not a transition: never deadlock an
  // item that is already there (the doctor report covers those).
  if ((input.currentStage ?? '').trim() === IN_REVIEW_STAGE) {
    return { blocked: false, backfill: [] };
  }
  if (Number(input.existingCriteriaCount) > 0) {
    return { blocked: false, backfill: [] };
  }
  const extracted = extractAcceptanceCriteria(input.description ?? '');
  if (extracted.length > 0) {
    return { blocked: false, backfill: extracted };
  }
  return { blocked: true, message: buildAcceptanceCriteriaBlockedMessage(input.itemId) };
}

/**
 * The actionable refusal message recorded as a comment on the item (AC2).
 *
 * It names the requirement, why prose alone is not enough, and both remedies
 * (`wl ac add`, or an `## Acceptance Criteria` section that the next
 * transition back-fills).
 */
export function buildAcceptanceCriteriaBlockedMessage(itemId?: string): string {
  const subject = itemId ? `Work item ${itemId}` : 'A work item';
  const id = itemId ?? '<id>';
  return [
    `${subject} cannot be moved to the in_review stage: it has no acceptance criteria.`,
    '',
    'Acceptance criteria must be addressable rows in the acceptance_criteria table —',
    'audits read them with `wl ac show`, so prose in the description alone is not',
    'sufficient. Add at least one criterion and retry:',
    '',
    `  wl ac add ${id} "<criterion>"`,
    '',
    'Alternatively, add an "## Acceptance Criteria" section with bullet points to the',
    'description; the next in_review transition back-fills the table from it.',
  ].join('\n');
}

/**
 * The comment recorded when a transition back-filled criteria rows from prose.
 * Traceability only: the rows themselves are the authoritative record.
 */
export function buildAcceptanceCriteriaBackfillComment(count: number): string {
  const noun = count === 1 ? 'criterion' : 'criteria';
  return [
    `Acceptance criteria back-filled: ${count} ${noun} created from the description's`,
    '"## Acceptance Criteria" section when the item entered the in_review stage.',
    'Edit them with `wl ac update <criterion-id>`.',
  ].join(' ');
}

/** The minimal store surface the back-fill needs (satisfied by `WorklogDatabase`). */
export interface AcceptanceCriteriaWriter {
  addAcceptanceCriterion(input: { workItemId: string; text: string }): unknown;
}

/**
 * Create one `unmet` acceptance-criteria row per extracted criterion, in
 * document order (appended after any existing rows).
 *
 * @returns the number of rows created.
 */
export function backfillCriteriaFromProse(
  store: AcceptanceCriteriaWriter,
  workItemId: string,
  criteria: readonly string[],
): number {
  let created = 0;
  for (const text of criteria) {
    const trimmed = text.trim();
    if (!trimmed) continue;
    if (store.addAcceptanceCriterion({ workItemId, text: trimmed })) {
      created += 1;
    }
  }
  return created;
}
