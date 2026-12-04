/**
 * Lifecycle side effect of persisting an audit verdict.
 *
 * Work item: WL-0MX58L8GA003HXM6.
 *
 * `wl audit-set --ready-to-close no` reverts a `completed`/`in_review` item to
 * `open`/`plan_complete` (WL-0MSKHYI5U0069FVV) so it drops out of the
 * ready-to-close queue. Doing that unconditionally produced two problems:
 *
 * 1. A **cascade** audit — a parent audit persisting a child audit — is a
 *    read-only side effect on the child. Demoting the child is wrong. The
 *    audit runner used to undo the demotion afterwards, which raced: a lost
 *    restore left a delivered child parked at `open`/`plan_complete` and made
 *    its epic permanently un-auditable. `--preserve-lifecycle` is the
 *    race-free primitive — the verdict is persisted, the lifecycle is never
 *    touched.
 * 2. When a demotion *does* happen it must not be silent. A delivered child
 *    with no acceptance-criteria rows can never produce an acceptable verdict
 *    (and would be demoted by any audit that touched it), so the demotion is
 *    recorded as a persisted comment naming the reason and the prior
 *    lifecycle, and telling a producer how to recover the item. A demotion
 *    that *fails* (or a reversion that cannot be confirmed) is recorded the
 *    same way — never only as ephemeral stderr.
 */

import type { Comment, CreateCommentInput, RevertedItem } from './types.js';

export interface AuditLifecycleStore {
  /** Revert `completed`/`in_review` → `open`/`plan_complete`; null when not eligible. */
  revertToPlanComplete(itemId: string): RevertedItem | null;
  /** Persist a provenance comment on the item. */
  createComment(input: CreateCommentInput): Comment | null;
  /** Number of acceptance-criteria rows on the item. */
  countAcceptanceCriteria(itemId: string): number;
}

export interface AuditLifecycleInput {
  store: AuditLifecycleStore;
  itemId: string;
  /** The item's lifecycle *before* the audit result is applied. */
  priorStatus: string;
  priorStage: string;
  /** The verdict being persisted (`ready-to-close`). */
  readyToClose: boolean;
  /**
   * Persist the verdict without touching the lifecycle — used when the audit
   * is a read-only side effect of another item's audit (parent → child).
   */
  preserveLifecycle?: boolean;
  /** Audit author, recorded in any provenance comment. */
  author: string;
  /** Test seam: report an error instead of writing to the console. */
  onWarning?: (message: string) => void;
}

export interface AuditLifecycleOutcome {
  /** Set when the item was demoted. */
  reverted: RevertedItem | null;
  /** True when the caller asked for, and got, lifecycle neutrality. */
  lifecyclePreserved: boolean;
  /** The provenance comment written (if any). */
  comment: Comment | null;
  /** Set when the reversion itself could not be applied/confirmed. */
  failure: string | null;
}

const COMMENT_AUTHOR = 'wl-audit-set';

function describeLifecycle(status: string, stage: string): string {
  return `${status}/${stage}`;
}

function demotionCommentBody(
  input: AuditLifecycleInput,
  revert: RevertedItem,
  acRows: number,
): string {
  const prior = describeLifecycle(revert.from.status, revert.from.stage);
  const after = describeLifecycle(revert.to.status, revert.to.stage);
  const lines = [
    `Audit lifecycle reversion: this item was moved from ${prior} to ${after}.`,
    '',
    `Reason: audit verdict "not ready to close" persisted by \`wl audit-set --ready-to-close no\` (audit author: ${input.author}).`,
  ];
  if (acRows === 0) {
    lines.push(
      'Acceptance criteria rows: 0 — an audit with no acceptance-criteria rows can never return an acceptable verdict, so this demotion may be spurious.',
    );
  } else {
    lines.push(`Acceptance criteria rows: ${acRows}.`);
  }
  lines.push(
    '',
    `Recovery: if the work is already delivered, restore the lifecycle with \`wl update ${input.itemId} --status ${revert.from.status} --stage ${revert.from.stage}\`.`,
    'Cascade (parent → child) audits must persist with `wl audit-set --preserve-lifecycle`, which never moves the child.',
  );
  return lines.join('\n');
}

function failedReversionCommentBody(input: AuditLifecycleInput, error: string): string {
  const prior = describeLifecycle(input.priorStatus, input.priorStage);
  return [
    `Audit lifecycle reversion FAILED: the audit verdict "not ready to close" could not move this item, which is still at ${prior}.`,
    '',
    `Reason: ${error}`,
    '',
    `Recovery: re-run \`wl audit-set ${input.itemId} --ready-to-close no\`, or move it deliberately with \`wl update ${input.itemId} --status open --stage plan_complete\`.`,
  ].join('\n');
}

function postComment(
  input: AuditLifecycleInput,
  body: string,
): { comment: Comment | null; failure: string | null } {
  try {
    const comment = input.store.createComment({
      workItemId: input.itemId,
      author: COMMENT_AUTHOR,
      comment: body,
    });
    if (!comment) {
      return { comment: null, failure: 'provenance comment was not persisted' };
    }
    return { comment, failure: null };
  } catch (err) {
    return {
      comment: null,
      failure: `provenance comment failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Apply the lifecycle side effect of an audit verdict.
 *
 * - verdict `yes` → nothing happens.
 * - `preserveLifecycle` → nothing happens (and the caller can report that the
 *   lifecycle was preserved).
 * - verdict `no` on an eligible item → the item is demoted **and** a
 *   persisted comment records the reason, the prior lifecycle and the
 *   recovery command.
 * - verdict `no` whose demotion fails → a persisted comment records the prior
 *   lifecycle and the failure; nothing is thrown (persisting the verdict
 *   itself must not be rolled back by a lifecycle side effect).
 */
export function applyAuditLifecycle(input: AuditLifecycleInput): AuditLifecycleOutcome {
  if (input.readyToClose) {
    return { reverted: null, lifecyclePreserved: false, comment: null, failure: null };
  }
  if (input.preserveLifecycle) {
    return { reverted: null, lifecyclePreserved: true, comment: null, failure: null };
  }

  let revert: RevertedItem | null;
  try {
    revert = input.store.revertToPlanComplete(input.itemId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const posted = postComment(input, failedReversionCommentBody(input, message));
    const failure = posted.failure ? `${message}; ${posted.failure}` : message;
    input.onWarning?.(`Audit lifecycle reversion failed for ${input.itemId}: ${message}`);
    return { reverted: null, lifecyclePreserved: false, comment: posted.comment, failure };
  }
  if (!revert) {
    return { reverted: null, lifecyclePreserved: false, comment: null, failure: null };
  }

  let acRows = 0;
  try {
    acRows = input.store.countAcceptanceCriteria(input.itemId);
  } catch {
    // The row count is explanatory only — never block the provenance record.
    acRows = 0;
  }
  const posted = postComment(input, demotionCommentBody(input, revert, acRows));
  if (posted.failure) {
    input.onWarning?.(
      `Audit lifecycle reversion for ${input.itemId} could not record provenance: ${posted.failure}`,
    );
  }
  return {
    reverted: revert,
    lifecyclePreserved: false,
    comment: posted.comment,
    failure: posted.failure,
  };
}
