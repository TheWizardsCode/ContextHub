/**
 * packages/herdr/src/dispatcher-claim-sweep-pass.ts — cadence-gated worker
 * pass for the dispatcher-claim sweep (SA-0MXQ493DA006RB9E AC1/AC4).
 *
 * Runs on the FIRST tick of a worker (startup sweep) and then every
 * {@link DISPATCHER_CLAIM_SWEEP_INTERVAL_MS}. Fire-and-forget from
 * `runPaneMaintenance`, like the host-budget reconcile and audit-lease-renew
 * passes: no extra pre-dispatch await, and the pass never gates a dispatch.
 * When the worker deps do not wire the sweep seams it is a silent no-op.
 */

import { runDispatcherClaimSweep, type DispatcherClaimSweepResult } from './dispatcher-claim-sweep.js';
import { sinkFromDeps } from './downtime-worker.diagnostic-sink.js';
import type {
  OrchestratorConfig,
  OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';

/** Default sweep cadence: 5 minutes (the first tick always runs it). */
export const DISPATCHER_CLAIM_SWEEP_INTERVAL_MS = 5 * 60_000;

/** Per-context last-pass timestamps (kept out of the shared context shape). */
const lastPassAtByContext = new WeakMap<object, number>();

/** Pure cadence gate (first tick always due: `lastPassAt === 0`). */
export function dispatcherClaimSweepDue(lastPassAt: number, tickNow: number): boolean {
  return lastPassAt === 0 || tickNow - lastPassAt >= DISPATCHER_CLAIM_SWEEP_INTERVAL_MS;
}

/** Cadence-gated, fire-and-forget sweep pass for the worker tick. */
export function maybeRunDispatcherClaimSweepPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  warn: (message: string) => void,
): void {
  if (typeof ctx.opts.deps.listDispatcherClaimItems !== 'function') return;
  const last = lastPassAtByContext.get(ctx) ?? 0;
  if (!dispatcherClaimSweepDue(last, tickNow)) return;
  lastPassAtByContext.set(ctx, tickNow);
  void runDispatcherClaimSweepPass(ctx, cfg, warn);
}

/** Run one pass directly (exported for tests and explicit startup runs). */
export async function runDispatcherClaimSweepPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  warn: (message: string) => void,
): Promise<DispatcherClaimSweepResult | null> {
  const deps = ctx.opts.deps;
  if (typeof deps.listDispatcherClaimItems !== 'function') return null;
  let result: DispatcherClaimSweepResult;
  try {
    result = await runDispatcherClaimSweep(
      {
        listDispatcherClaimItems: deps.listDispatcherClaimItems.bind(deps),
        ...(deps.getRunningDowntimePanes !== undefined
          ? { getRunningDowntimePanes: deps.getRunningDowntimePanes.bind(deps) }
          : {}),
        ...(deps.hasLiveClaimHolder !== undefined
          ? { hasLiveClaimHolder: deps.hasLiveClaimHolder.bind(deps) }
          : {}),
        rollbackClaim: deps.rollbackClaim.bind(deps),
      },
      cfg.cwd,
    );
  } catch (err) {
    warn(
      `dispatcher claim sweep threw: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
  if (result.released.length > 0 || result.pendingReleased.length > 0) {
    try {
      sinkFromDeps(deps)(
        `Downtime dispatcher-claim sweep released ${result.released.length} ` +
          `stranded claim(s), executed ${result.pendingReleased.length} pending release(s)`,
      );
    } catch {
      // fail-safe: a diagnostic-sink throw must never crash the worker
    }
  }
  if (result.failed.length > 0 || !result.ok) {
    warn(
      `dispatcher claim sweep incomplete: ${result.failed.length} release failure(s)` +
        `${result.reason !== undefined ? ` (${result.reason})` : ''}`,
    );
  }
  return result;
}
