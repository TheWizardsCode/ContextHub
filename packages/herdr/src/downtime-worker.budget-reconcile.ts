/**
 * packages/herdr/src/downtime-worker.budget-reconcile.ts — the worker tick's
 * host-budget reconciliation PASS (WL-0MWFJDEY5002FBRE, parent
 * WL-0MWFJD1RV008FCCR).
 *
 * Split out of `downtime-worker.orchestrator-tick.ts` to keep that module
 * inside the split-family line ceiling: the tick only owns the cadence GATE,
 * this module owns the pass itself.
 *
 * The pass reads the machine-wide trusted pane list and hands it to
 * {@link reconcileBudgetLedger}: a confirmed entry whose pane has closed is
 * dropped within one cadence, a stale pane-less entry is reaped, a confirmed
 * entry whose pane's Pi session is FINISHED while the pane is still open is
 * released (WL-0MX7TX1VN003O3OM — independent of `paneCloseEnabled`, covering
 * the implement AND audit tiers), and a pane-less entry whose pane has since
 * appeared is re-confirmed (adopted). A FAILED pane read is UNKNOWN — never
 * "no panes" — so nothing is written.
 *
 * Failures are SURFACED (one stderr line + one non-blocking decision entry)
 * instead of swallowed, and nothing here can change a dispatch decision: the
 * pass never gates and never throws.
 *
 * Test isolation (WL-0MWJPVWB6002208H): the ledger is resolved through the
 * SAME policy as the coordination file (`resolveEffectiveDir`) — a tmp-root
 * worker (every unit-test harness) reconciles its OWN root ledger, so the
 * first-tick pass can never contend with the real worker or parallel vitest
 * workers on the shared `~/.herdr/downtime` lock, and never sweeps real
 * entries against the test mocks' pane list. Production worklog roots
 * resolve to the machine dir exactly as before.
 */

import { HOST_BUDGET_RECONCILE_INTERVAL_MS } from './host-dispatch-budget.reconcile.js';
import { recordDecision } from './downtime-worker.orchestrator-dispatch.js';
import { sinkFromDeps } from './downtime-worker.diagnostic-sink.js';
import type {
  OrchestratorConfig,
  OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';
import { reconcileBudgetLedger } from './host-dispatch-budget.reconcile.js';
import type { HostBudgetLivePane } from './host-dispatch-budget.js';
import { liveBudgetPanesFromRecords } from './host-dispatch-budget.live-panes.js';
import {
  finishedSessionPaneIds,
  type FinalAssistantTextReader,
} from './host-dispatch-budget.finished-sessions.js';
import { readFinalAssistantEntries } from './pane-close-herdr.js';
import { extractFinalAssistantText } from './pane-close.js';
import { resolveEffectiveDir } from './coordination.js';

/**
 * Default session-file reader for finished-session detection: the bounded tail
 * of the pi session log, reduced to the final assistant message text. Fail-open
 * — `readFinalAssistantEntries` already returns `[]` on an unreadable file, so
 * an absent/missing session reads as "no text" (NOT finished).
 */
const defaultFinalAssistantTextReader: FinalAssistantTextReader = (sessionPath) =>
  extractFinalAssistantText(readFinalAssistantEntries(sessionPath));

/**
 * Cadence-gated, fire-and-forget reconciliation pass for the worker tick.
 *
 * The caller must NOT await it (the single-flight dispatch guard relies on the
 * first in-flight tick setting `dispatching` before a second tick reaches its
 * check). Returns whether the pass ran, so callers can keep their own
 * timestamps if they do not use `ctx.lastBudgetReconcileAt`.
 */
export function maybeRunBudgetReconcilePass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  warn: (message: string) => void,
): void {
  if (tickNow - ctx.lastBudgetReconcileAt < HOST_BUDGET_RECONCILE_INTERVAL_MS) return;
  ctx.lastBudgetReconcileAt = tickNow;
  void reconcileHostBudgetPass(ctx, cfg, warn);
}
export async function reconcileHostBudgetPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  warn: (message: string) => void,
): Promise<void> {
  const deps = ctx.opts.deps;
  let panes: HostBudgetLivePane[] | undefined;
  let presentPaneIds: Set<string> | undefined;
  let finishedPaneIds: Set<string> | undefined;
  if (typeof deps.getRunningDowntimePanes === 'function') {
    try {
      const read = await deps.getRunningDowntimePanes(cfg.cwd);
      // Only an authoritative read is usable: `ok:false` is the tri-state
      // UNKNOWN that the ledger must never treat as an empty list (an empty
      // list would sweep every confirmed entry off the ledger).
      if (read.ok) {
        const records = read.records ?? [];
        // Finished-session detection (WL-0MX7TX1VN003O3OM) reads the raw record
        // set (which carries each pane's agent status + session path). The
        // marker-finished panes are excluded from the live-count feed so a
        // finished-but-open implement pane no longer counts (WL-0MX7YDJUT006W9YI).
        finishedPaneIds = finishedSessionPaneIds(records, defaultFinalAssistantTextReader);
        panes = liveBudgetPanesFromRecords(records, finishedPaneIds);
        // The RAW presence set (every listed pane id, any status): the sweep's
        // "pane closed" test, so a freshly-spawned pane transiently reporting
        // `done`/`exited` is never treated as closed (WL-0MX7YDJUT006W9YI).
        presentPaneIds = new Set(records.map((record) => record.paneId));
      } else {
        panes = undefined;
        presentPaneIds = undefined;
        finishedPaneIds = undefined;
      }
    } catch {
      panes = undefined;
      presentPaneIds = undefined;
      finishedPaneIds = undefined;
    }
  }

  let outcome;
  try {
    // Target the SAME dir the coordination file resolves to, not the machine
    // ledger unconditionally: a tmp-root worker (every unit-test harness) is
    // sandboxed to its own root, so the first-tick pass can never contend
    // with the real worker / parallel vitest workers on the shared
    // `~/.herdr/downtime` lock and never sweeps real ledger entries against
    // the test mocks' pane list (WL-0MWJPVWB6002208H). Production worklog
    // roots resolve to the machine dir exactly as before.
    outcome = reconcileBudgetLedger(
      panes,
      {
        dir: resolveEffectiveDir(cfg.cwd),
        actor: `herdr:${process.pid}`,
      },
      finishedPaneIds,
      presentPaneIds,
    );
  } catch (err) {
    warn(`budget reconcile pass threw: ${err instanceof Error ? err.message : String(err)}`);
    return;
  }
  if (outcome.failures.length === 0) return;

  const summary = outcome.failures.map((failure) => `${failure.op}:${failure.message}`).join(', ');
  try {
    (sinkFromDeps(deps))(
      `Downtime budget reconciliation failed — ${summary}`,
    );
  } catch {
    // fail-safe: a stderr failure must never crash the worker
  }
  // Non-blocking observation: the capacity fields are inert here, so the entry
  // exists purely so the failure is queryable from the decision log.
  void recordDecision(
    ctx,
    cfg.cwd,
    'host-budget-reconcile-failed',
    {
      freeSlots: 0,
      totalSlots: 0,
      ownerPresent: false,
      runningPanes: null,
      contentionDepth: 0,
      detail:
        `${summary} (swept=${outcome.swept}, reaped=${outcome.reaped}, ` +
        `released=${outcome.released}, adopted=${outcome.adopted.length})`,
    },
    { blocking: false },
  );
}
