/**
 * packages/herdr/src/downtime-worker.unusable-poll.ts — the observable
 * handling of an UNUSABLE proxy poll (WL-0MXVT6IVJ001J18E).
 *
 * Single responsibility: turn the tick's `status === null` outcome — an
 * endpoint failure, timeout, HTTP error, invalid JSON or a fail-closed
 * parse rejection — into an observable no-dispatch decision: a rate-limited
 * `proxy-status-unusable` decision-log entry carrying the classified
 * failure, plus one diagnostic sink line per decision write. Before this
 * module the branch recorded NOTHING (the 2026-12-19/20 silent stall: the
 * dispatcher stopped machine-wide for hours with only `checkin` entries in
 * the coordination log).
 *
 * Fail-closed contract unchanged: every tracker reset the branch performed
 * before (global idle, per-slot, audit batch, launch fence) is preserved
 * verbatim, and no dispatch is ever admitted on an unusable poll. The
 * failure reason is evidence only — a following usable poll takes the
 * normal path and the reason never sticks.
 *
 * Layering: a leaf module — it imports the decision writer
 * (`downtime-worker.orchestrator-dispatch.js`), the sink seam, the poller's
 * failure TYPES (erased at runtime) and the constants registry; never the
 * barrel, so no runtime cycle can form. Extracted into its own module
 * because `downtime-worker.orchestrator-tick.ts` sits at the split guard's
 * 1,000-line ceiling.
 */

import { type DecisionEntryFields } from './downtime-worker.constants.js';
import { sinkFromDeps } from './downtime-worker.diagnostic-sink.js';
import type { LlamaPollFailure, LlamaPollFailureClass } from './downtime-worker.poller.js';
import type { DowntimePoller } from './downtime-worker.types.js';
import {
  recordDecision,
  type OrchestratorConfig,
  type OrchestratorContext,
  type OrchestratorTickResult,
} from './downtime-worker.orchestrator-dispatch.js';

/**
 * The stable decision-log reason token for an unusable proxy poll
 * (WL-0MXVT6IVJ001J18E AC1). Distinct from the POST-parse
 * `slots-unavailable` refusal (WL-0MUXVPXAZ005RESW): that one means the
 * payload parsed but its per-slot detail is untrustworthy; this one means
 * the poll produced NO usable payload at all. Header token:
 * `decisionHeaderToken('proxy-status-unusable')` → `proxy-unusable`.
 */
export const PROXY_STATUS_UNUSABLE_REASON = 'proxy-status-unusable';

/** The decision-entry evidence an unusable poll carries (AC1). */
interface UnusablePollFields extends DecisionEntryFields {
  /** The classified failure class; `unknown` when the poller exposes none. */
  proxyFailureClass: LlamaPollFailureClass | 'unknown';
  /** Present for `http-error`: the non-ok HTTP status code. */
  httpStatus?: number;
}

/**
 * Read the last poll's classified failure off a poller. The seam is
 * OPTIONAL on the `DowntimePoller` contract (test doubles and pre-feature
 * pollers do not implement it) — absent ⇒ `null`, and the decision entry
 * records `proxyFailureClass: 'unknown'` rather than throwing.
 */
export function readLastPollFailure(poller: DowntimePoller): LlamaPollFailure | null {
  const seam = (poller as { lastPollFailure?: () => LlamaPollFailure | null }).lastPollFailure;
  return typeof seam === 'function' ? seam.call(poller) : null;
}

/**
 * The whole `status === null` tick branch: fail-closed tracker resets
 * (verbatim from the pre-fix branch), the observable no-dispatch decision
 * and the sink line. Returns the stopped tick result — the caller never
 * reaches the dispatch gates on an unusable poll (AC3).
 */
export async function recordUnusablePollTick(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
): Promise<OrchestratorTickResult> {
  ctx.tracker.record(false); // endpoint failure/ambiguity → busy
  ctx.perSlotTracker.record([]); // fail-closed: ambiguous poll resets every slot timer
  ctx.activeAuditBatch = null; // an ambiguous poll ends the batch window
  ctx.launchWindow.observePoll({ idle: false }); // unusable poll → window over

  const failure = readLastPollFailure(ctx.opts.poller);
  // Sink piggyback gate: the diagnostic line (AC5) is written exactly when
  // the decision entry is written — `recordDecision` rate-limits per reason
  // (10 min) and updates `decisionReasonWrittenAt` synchronously before its
  // first await, so a changed timestamp means this tick's entry landed. A
  // rate-limited repeat stays visible in the header (recordDecision sets
  // `blockReason` on every refusal) without spamming the console log at the
  // ~10 s tick cadence.
  const writtenBefore = ctx.decisionReasonWrittenAt?.get(PROXY_STATUS_UNUSABLE_REASON);
  const fields: UnusablePollFields = {
    freeSlots: 0,
    totalSlots: 0,
    ownerPresent: false,
    runningPanes: null,
    contentionDepth: 0,
    proxyFailureClass: failure?.class ?? 'unknown',
    ...(failure?.httpStatus !== undefined ? { httpStatus: failure.httpStatus } : {}),
  };
  void recordDecision(ctx, cfg.cwd, PROXY_STATUS_UNUSABLE_REASON, fields);
  if (ctx.decisionReasonWrittenAt?.get(PROXY_STATUS_UNUSABLE_REASON) !== writtenBefore) {
    try {
      sinkFromDeps(ctx.opts.deps)(
        `Downtime dispatch paused: proxy status unusable ` +
          `(${fields.proxyFailureClass}${failure?.httpStatus !== undefined ? ` HTTP ${failure.httpStatus}` : ''}) — ` +
          `recording '${PROXY_STATUS_UNUSABLE_REASON}'; details in .worklog/downtime-coordination.log`,
      );
    } catch {
      // fail-closed: a broken sink must never affect the dispatch decision
    }
  }
  return { polled: true, dispatched: false, idle: false };
}