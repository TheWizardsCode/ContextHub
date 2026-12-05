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
 *
 * Delivered-evidence gate (WL-0MX8WKH1S0068QZ9, implemented by
 * WL-0MX9EE6SA0078FCP): a `No` verdict must not demote work that has
 * demonstrably shipped. A v1.4.0 ship-audit drain demoted a delivered parent
 * and dropped its whole chain out of the release scope. Delivered evidence has
 * two documented forms — a positive merge-gate marker in the audited report
 * and a fully delivered direct-child chain — either withholds the demotion
 * unless `demoteDelivered` deliberately overrides it. Anything unparsable is
 * *no evidence* (fail-safe → today's demotion).
 */

import type { Comment, CreateCommentInput, RevertedItem } from './types.js';

/** Direct child state used by the parent-scope delivered rule. */
export interface DirectChildState {
  status: string;
  stage: string;
}

/** Evidence that the audited item is already delivered. */
export interface DeliveredEvidence {
  /** Persisted audit report text carrying `## Merge Gate Evidence (Phase 1)`. */
  mergeGateReport?: string | null;
  /** Direct children; all delivered ⇒ a delivered chain exists. */
  children?: DirectChildState[];
}

/** Why an audit verdict left the lifecycle untouched. */
export type AuditLifecyclePreservedReason = 'preserve-lifecycle' | 'delivered';

/** Which form of delivered evidence withheld the demotion. */
type DeliveredEvidenceKind = 'merge-gate' | 'children';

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
  /**
   * Delivered evidence for the audited item: a positive merge-gate marker in
   * the persisted report and/or its direct children. Present ⇒ the demotion
   * is withheld (unless `demoteDelivered` overrides it).
   */
  deliveredEvidence?: DeliveredEvidence;
  /**
   * Escape hatch: deliberately demote delivered work. The only way to demote
   * an item that carries delivered evidence.
   */
  demoteDelivered?: boolean;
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
  /** Why the lifecycle was preserved (`null` when it was not). */
  preservedReason: AuditLifecyclePreservedReason | null;
  /** The provenance comment written (if any). */
  comment: Comment | null;
  /** Set when the reversion itself could not be applied/confirmed. */
  failure: string | null;
}

const COMMENT_AUTHOR = 'wl-audit-set';

/**
 * The documented positive Phase-1 merge-gate markers emitted by
 * `skill/audit/scripts/audit_runner.py` (`_verify_merged_in_dev`). Matching
 * only these exact phrases keeps unrelated prose ("work NOT present …") from
 * being read as delivery.
 */
const MERGE_GATE_DELIVERED_MARKERS = [
  'item work verified merged into origin/dev',
  'integration completed; item work now present in origin/dev',
] as const;

/**
 * True when the persisted audit report carries a positive merge-gate marker.
 * Tolerates surrounding prose and collapsed/re-wrapped whitespace; a missing
 * or unparsable report is *no evidence* (fail-safe → demotion).
 */
export function mergeGateDeliveredFromReport(rawOutput: string | null): boolean {
  if (!rawOutput) return false;
  const normalised = rawOutput.replace(/\s+/g, ' ').toLowerCase();
  return MERGE_GATE_DELIVERED_MARKERS.some((marker) => normalised.includes(marker));
}

/** A direct child is delivered when it is `completed` or staged `in_review`/`done`. */
function isDirectChildDelivered(child: DirectChildState): boolean {
  return (
    child.status === 'completed' ||
    child.stage === 'in_review' ||
    child.stage === 'done'
  );
}

/**
 * True when the item has at least one direct child and every one is delivered.
 * A mixed chain is *not* a delivered chain, so it yields no parent evidence
 * and the parent still demotes (the parent scope rule).
 */
export function allDirectChildrenDelivered(
  children: Array<{ status: string; stage: string }>,
): boolean {
  if (!children || children.length === 0) return false;
  return children.every((child) => isDirectChildDelivered(child));
}

/** Resolve which delivered-evidence form is present, if any. */
function deliveredEvidenceKind(
  evidence: DeliveredEvidence | undefined,
): DeliveredEvidenceKind | null {
  if (!evidence) return null;
  if (mergeGateDeliveredFromReport(evidence.mergeGateReport ?? null)) {
    return 'merge-gate';
  }
  if (allDirectChildrenDelivered(evidence.children ?? [])) {
    return 'children';
  }
  return null;
}

function describeLifecycle(status: string, stage: string): string {
  return `${status}/${stage}`;
}

function demotionCommentBody(
  input: AuditLifecycleInput,
  revert: RevertedItem,
  acRows: number,
  deliberate: boolean,
): string {
  const prior = describeLifecycle(revert.from.status, revert.from.stage);
  const after = describeLifecycle(revert.to.status, revert.to.stage);
  const lines = [
    `Audit lifecycle reversion: this item was moved from ${prior} to ${after}.`,
    '',
    `Reason: audit verdict "not ready to close" persisted by \`wl audit-set --ready-to-close no\` (audit author: ${input.author}).`,
  ];
  if (deliberate) {
    lines.push(
      `This demotion was deliberate: ${input.author} explicitly set \`demoteDelivered\` (the escape hatch) even though the item carries delivered evidence, so it was moved anyway.`,
    );
  }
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

function preservedBecauseDeliveredCommentBody(
  input: AuditLifecycleInput,
  kind: DeliveredEvidenceKind,
): string {
  const prior = describeLifecycle(input.priorStatus, input.priorStage);
  const lines = [
    `Audit lifecycle preserved: this delivered item stays at ${prior}.`,
    '',
    `Reason: audit verdict "not ready to close" persisted by \`wl audit-set --ready-to-close no\` (audit author: ${input.author}). The demotion was withheld because the item is demonstrably delivered:`,
  ];
  if (kind === 'merge-gate') {
    lines.push(
      '- the persisted audit report records a positive merge gate verification (item work verified merged into origin/dev).',
    );
  } else {
    lines.push(
      '- every direct child is already completed/in_review (or done), so the delivered chain exists.',
    );
  }
  lines.push(
    '',
    'Delivered work is never demoted by an audit verdict unless deliberately requested with `--demote-delivered`. If the lifecycle must change anyway, move it explicitly with `wl update` and record why.',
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
 * - verdict `no` on a demonstrably delivered item → the demotion is withheld
 *   and a persisted comment records the prior lifecycle and the evidence;
 *   `demoteDelivered` is the only way to demote it deliberately.
 * - verdict `no` whose demotion fails → a persisted comment records the prior
 *   lifecycle and the failure; nothing is thrown (persisting the verdict
 *   itself must not be rolled back by a lifecycle side effect).
 */
export function applyAuditLifecycle(input: AuditLifecycleInput): AuditLifecycleOutcome {
  if (input.readyToClose) {
    return {
      reverted: null,
      lifecyclePreserved: false,
      preservedReason: null,
      comment: null,
      failure: null,
    };
  }
  if (input.preserveLifecycle) {
    return {
      reverted: null,
      lifecyclePreserved: true,
      preservedReason: 'preserve-lifecycle',
      comment: null,
      failure: null,
    };
  }

  // Delivered-evidence gate: withhold the demotion for demonstrably delivered
  // work, but still persist the verdict's provenance. `demoteDelivered` is the
  // only way to demote a delivered item.
  const delivered = deliveredEvidenceKind(input.deliveredEvidence);
  const deliberate = delivered !== null && input.demoteDelivered === true;
  if (delivered !== null && !deliberate) {
    const posted = postComment(input, preservedBecauseDeliveredCommentBody(input, delivered));
    if (posted.failure) {
      input.onWarning?.(
        `Audit lifecycle for ${input.itemId} preserved (delivered) but could not record provenance: ${posted.failure}`,
      );
    }
    return {
      reverted: null,
      lifecyclePreserved: true,
      preservedReason: 'delivered',
      comment: posted.comment,
      failure: posted.failure,
    };
  }

  let revert: RevertedItem | null;
  try {
    revert = input.store.revertToPlanComplete(input.itemId);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    const posted = postComment(input, failedReversionCommentBody(input, message));
    const failure = posted.failure ? `${message}; ${posted.failure}` : message;
    input.onWarning?.(`Audit lifecycle reversion failed for ${input.itemId}: ${message}`);
    return {
      reverted: null,
      lifecyclePreserved: false,
      preservedReason: null,
      comment: posted.comment,
      failure,
    };
  }
  if (!revert) {
    return {
      reverted: null,
      lifecyclePreserved: false,
      preservedReason: null,
      comment: null,
      failure: null,
    };
  }

  let acRows = 0;
  try {
    acRows = input.store.countAcceptanceCriteria(input.itemId);
  } catch {
    // The row count is explanatory only — never block the provenance record.
    acRows = 0;
  }
  const posted = postComment(input, demotionCommentBody(input, revert, acRows, deliberate));
  if (posted.failure) {
    input.onWarning?.(
      `Audit lifecycle reversion for ${input.itemId} could not record provenance: ${posted.failure}`,
    );
  }
  return {
    reverted: revert,
    lifecyclePreserved: false,
    preservedReason: null,
    comment: posted.comment,
    failure: posted.failure,
  };
}
