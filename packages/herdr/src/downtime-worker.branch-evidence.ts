/**
 * packages/herdr/src/downtime-worker.branch-evidence.ts — resolved
 * dispatch-branch evidence for decision-log entries.
 *
 * Single responsibility: attach the RESOLVED free-slot requirement and the
 * continuously-free slot count to the per-poll capacity evidence, so the
 * branch the tick actually took is answerable from `.worklog/downtime-*.log`
 * alone (WL-0MX4TH1IZ002M5DU AC5).
 *
 * Why this is its own module: `downtime-worker.orchestrator-tick.ts` and
 * `downtime-worker.orchestrator-dispatch.ts` sit at the split-family's
 * 1,000-line ceiling (`downtime-worker.split-guard.test.ts`), so the merge is
 * a one-line call there rather than inline growth. No behaviour change: the
 * evidence is observational and no gate reads it.
 */
import { capacityEvidence } from './downtime-worker.constants.js';
import type { OrchestratorConfig, OrchestratorContext } from './downtime-worker.orchestrator-dispatch.js';
import type { LlamaSlot, LlamaStatus } from './downtime-worker.types.js';

/** Exactly what {@link capacityEvidence} returns (it is not exported). */
type CapacityEvidence = ReturnType<typeof capacityEvidence>;

/**
 * The branch evidence every polled decision entry carries.
 *
 * `requiredFreeSlots` is the RESOLVED requirement (the configured ceiling
 * capped at `total_slots - 1`, see `resolveRequiredFreeSlots`) — at the
 * shipped four-slot pool it is `2`, i.e. 2-of-4 spare capacity (the configured
 * ceiling 2 binding below N−1=3) — and
 * `thresholdMetCount` is how many slots have been continuously free for the
 * full idle threshold on this tick. Together with the entry's mandatory
 * `totalSlots` they make the resolved branch auditable without re-deriving
 * the pool geometry.
 */
export interface DispatchBranchEvidence {
  thresholdMetCount: number;
  requiredFreeSlots: number;
}

/** Capacity evidence plus the resolved dispatch branch. */
export type CapacityWithBranchEvidence = CapacityEvidence & DispatchBranchEvidence;

/**
 * Build the per-poll capacity evidence with the resolved branch attached.
 *
 * Pure and side-effect free (it only READS the per-slot tracker), so it is
 * safe to call once per poll before the tracker records this poll.
 */
export function capacityWithBranchEvidence(
  ctx: Pick<OrchestratorContext, 'perSlotTracker'>,
  cfg: Pick<OrchestratorConfig, 'thresholdMs'>,
  requiredFreeSlots: number,
  status: LlamaStatus,
  slots: LlamaSlot[] | null,
): CapacityWithBranchEvidence {
  return {
    ...capacityEvidence(status, slots),
    thresholdMetCount: ctx.perSlotTracker.thresholdMetCount(cfg.thresholdMs),
    requiredFreeSlots,
  };
}
