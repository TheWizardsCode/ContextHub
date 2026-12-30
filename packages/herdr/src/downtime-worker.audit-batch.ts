/**
 * packages/herdr/src/downtime-worker.audit-batch.ts — depth-aware audit-batch
 * status + outcome finalisation, split out of `downtime-worker.gates.ts`
 * (work item WL-0MY1N7QTK0082BHZ) to keep that module under the 1,000-line
 * split-guard ceiling while the audit-precedence / overnight admission helpers
 * land beside `computeAuditEligibleDepth`.
 *
 * No behaviour change: the functions are the same verbatim implementations
 * `downtime-worker.gates.ts` re-exports for every existing caller.
 */

import type { DowntimeDispatchKind } from './downtime-worker.types.js';

/**
 * Depth-aware audit-batch status (parent WL-0MVEDM8OT007WDRS AC1/AC2/AC3).
 *
 * `depth` is the audit-eligible depth derived from the ALREADY-FETCHED Herdr
 * head (no extra `wl` subprocess); `cap` is the clamped
 * `downtimeAuditBatchMax`; `remaining` is the number of continuation audits
 * still available AFTER the dispatch that produced this status (0 when the
 * batch is inactive or its cap is consumed). `active` is true only while
 * batching is engaged: `depth >= browseItemCount`, `cap > 1` and a
 * continuation budget was available before the dispatch.
 */
export interface DowntimeAuditBatchStatus {
  active: boolean;
  depth: number;
  cap: number;
  remaining: number;
}

/**
 * The `DowntimeDispatchOutcome` slice {@link finalizeAuditBatchOutcome} reads
 * and writes, named structurally so this module never imports the barrel
 * (`DowntimeDispatchOutcome` lives in `downtime-worker.ts`). The generic
 * preserves the caller's full outcome type at every call site.
 */
export interface AuditBatchOutcomeShape {
  dispatched: boolean;
  kind?: DowntimeDispatchKind;
  reason?: string;
  auditBatch?: DowntimeAuditBatchStatus;
}

/**
 * Resolve the depth-aware audit-batch status for a DISPATCHED audit outcome
 * (parent WL-0MVEDM8OT007WDRS AC1). The batch is engaged only while the
 * audit-eligible depth is at/over `browseItemCount`, the clamped cap is above
 * 1 (`1` = legacy/off) and a continuation budget was available BEFORE this
 * dispatch (absent `auditBatchRemaining` initialises the budget to the cap —
 * the first dispatch of a batch). `remaining` is the budget AFTER this
 * dispatch; an inactive batch always reports `remaining: 0`.
 */
export function resolveAuditBatchStatus(
  cap: number,
  depth: number,
  threshold: number,
  remainingBefore: number,
): DowntimeAuditBatchStatus {
  const active = cap > 1 && depth >= threshold && remainingBefore > 0;
  return {
    active,
    depth,
    cap,
    remaining: active ? Math.max(0, remainingBefore - 1) : 0,
  };
}

// Hard post-selection failures that END an audit batch without a continuation
// surface (parent WL-0MVEDM8OT007WDRS AC3): the item was claimed/marked and
// the dispatch failed — the caller's strike/skip semantics decide. These
// outcomes keep the historical shape (no `auditBatch` field at all), the same
// signal a non-continuation dispatch uses.
const AUDIT_BATCH_HARD_FAILURE_REASONS = new Set([
  'spawn-failed',
  'wl-error',
  'marker-write-failed',
  'claim-rolled-back',
  'anchor-unavailable',
]);

/**
 * Attach the audit-batch surface to one dispatch outcome (parent
 * WL-0MVFE1BTB0084T17):
 *
 *  - a dispatched AUDIT outcome gets its resolved status (active only when
 *    the depth/cap/budget conditions hold);
 *  - a dispatched NON-audit outcome never carries `auditBatch` (regression
 *    safety — non-audit dispatch resets the tracker and never arms a batch);
 *  - a hard failure (spawn-failed / marker-write-failed / claim-rolled-back /
 *    anchor-unavailable / wl-error) keeps today's shape — no `auditBatch`;
 *  - every other non-dispatched outcome (a gate refused a continuation)
 *    reports an explicit INACTIVE status so the worker knows the batch is
 *    over without relaxing any gate.
 */
export function finalizeAuditBatchOutcome<Outcome extends AuditBatchOutcomeShape>(
  outcome: Outcome,
  ctx: { depth: number; cap: number; threshold: number; remainingBefore: number },
): Outcome {
  if (outcome.dispatched) {
    if (outcome.kind !== 'audit') return outcome;
    return {
      ...outcome,
      auditBatch: resolveAuditBatchStatus(
        ctx.cap,
        ctx.depth,
        ctx.threshold,
        ctx.remainingBefore,
      ),
    };
  }
  if (outcome.auditBatch !== undefined) return outcome;
  if (outcome.reason !== undefined && AUDIT_BATCH_HARD_FAILURE_REASONS.has(outcome.reason)) {
    return outcome;
  }
  return {
    ...outcome,
    auditBatch: { active: false, depth: ctx.depth, cap: ctx.cap, remaining: 0 },
  };
}
