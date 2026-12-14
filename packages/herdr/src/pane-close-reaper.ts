/**
 * packages/herdr/src/pane-close-reaper.ts — Closure reaper orchestration
 *
 * Map pointer: the single pane-creation architecture map + naming contract
 * lives in `docs/dev/downtime-dispatcher.md` → *Pane creation architecture*.
 *
 * Scans herdr panes, classifies each via the shared `classifySession`
 * classifier, closes eligible panes, and writes a per-run ledger.
 *
 * I/O is injected via the `ReaperDeps` interface so the core logic is fully
 * testable without real herdr calls.
 *
 * The reaper is idempotent against the existing `pane-lifecycle.ts` dispatch
 * monitor: a pane already closed by the dispatch monitor is simply gone from
 * `listPanes()` and is skipped. Both mechanisms use the same classifier,
 * so decisions cannot diverge (parent AC6). The dispatch monitor itself is
 * currently DISABLED (WL-0MUMEKDK0008LKH8), so the reaper is the only active
 * auto-close path; the `alreadyClosedPaneIds` guard remains for historical
 * monitor entries and a possible future re-enable. Because the reaper is the
 * only ACTIVE close path, it is also where a closed audit pane must release
 * its proxy audit lease (the `recordPaneClose` release behind the disabled
 * monitor never runs in production — WL-0MWJ7QONS0052HXX).
 *
 * Single close record (WL-0MWJ7QYX0001KAQX AC1): the SAME per-pane close
 * block writes the rolling-log `entryType:'pane-close'` record — the input to
 * `isNonTerminalCooldownActive` and the recent-dispatch view — alongside the
 * host-budget release and the proxy audit-lease release. Before this the
 * record was written only by the disabled monitor, so the cooldown input was
 * missing in production. The per-run `pane-close-ledger.jsonl` is retained as
 * the per-evaluation diagnostic snapshot (it also records failed closes and
 * dry runs, which deliberately write no close record), and the
 * `alreadyClosedPaneIds` guard is now fed by the reaper's own records — so the
 * one rolling-log record is also the cross-run idempotency key.
 */

import { classifySession, extractFinalAssistantText, isSessionFinished } from './pane-close.js';
import type { CloseDecision, CloseReasonSnapshot, SessionSample } from './pane-close.js';
import type { TerminateResult } from './process-group.js';
import type {
  PaneCloseLogEntry,
  PaneLifecycleKind,
  PaneLifecycleOutcome,
} from './downtime-log-entries.js';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

// ── Types ─────────────────────────────────────────────────────────────

/**
 * The injectable I/O interface for the reaper. Tests provide fakes;
 * production code provides real herdr/wl integrations.
 */
export interface ReaperDeps {
  /** List all currently active panes with their session state. */
  listPanes(): Promise<PaneStatus[]>;
  /** Close a pane by ID. Returns a result indicating success/failure. */
  closePane(paneId: string): Promise<{ success: boolean; error?: string }>;
  /** Terminate the session-scoped process group for a pane. */
  terminateProcessGroup(pid: number, opts?: { graceMs?: number }): Promise<TerminateResult>;
  /**
   * Best-effort observed-routing-outcome record (WL-0MVWEZF4Z004UNYT AC10):
   * called once per pane AFTER a successful close, so the dispatch record
   * gains its observed local/remote split at the work-window close. Must
   * never throw into the close loop (the caller wraps it fail-open). Absent
   * → legacy callers skip the outcome record entirely.
   */
  recordDispatchedPaneOutcome?(pane: PaneStatus): Promise<void>;
  /**
   * Host-wide dispatch-budget release (WL-0MW5KC8J300942EA): called once per
   * pane AFTER a successful close so the pane's machine-scoped ledger entry is
   * released immediately — a closed audit pane must not hold `maxAudit` for
   * the remainder of the 2 h staleness window. Idempotent and best-effort:
   * the caller wraps it fail-open, so a release failure never changes the
   * close outcome. Absent → legacy callers skip the release entirely.
   */
  releasePaneBudget?(pane: PaneStatus): Promise<void>;
  /**
   * Proxy audit-lease release (WL-0MWJ7QONS0052HXX): called once per closed
   * AUDIT pane AFTER a successful close so the shared GPU lease a completed
   * audit still holds is returned immediately. The success-path release wired
   * to the disabled pane-lifecycle monitor (`recordPaneClose`) never runs in
   * production, so the reaper — the only active auto-close path — is where
   * the audit tier gets its slot back. Idempotent and best-effort: the
   * caller wraps it fail-open, so a release failure never changes the close
   * outcome and the proxy's own lease expiry remains the backstop. Absent →
   * legacy callers skip the release entirely (the renewal sweep stops with the
   * pane, so the proxy reclaims the lease one TTL after that — never while the
   * audit is still running, WL-0MXMH6LZG0060SFY).
   */
  releaseAuditLease?(pane: PaneStatus): Promise<void>;
  /**
   * Dead-pane ledger sweep (WL-0MW5KC8J300942EA): called ONCE per reaper run
   * with the panes it listed, so CONFIRMED ledger entries whose pane is absent
   * are reaped even when no close path released them (operator/herdr close, a
   * crashed session). The production wiring only forwards a TRUSTED pane list
   * (see `createHerdrReaperDeps`), so a failed read never sweeps. Fail-open:
   * a sweep failure must never change the reaper outcome. Absent → legacy
   * callers skip the sweep entirely.
   */
  sweepBudgetLedger?(panes: readonly PaneStatus[]): Promise<void>;
  /**
   * The rolling-log pane-close record (WL-0MWJ7QYX0001KAQX AC1): called once
   * per successfully closed pane, in the same block as the host-budget and
   * proxy audit-lease releases, so the rolling dispatch log keeps the input
   * `isNonTerminalCooldownActive` and the recent-dispatch view read. The
   * reaper is the only ACTIVE close path, so this seam — not the disabled
   * monitor's `recordPaneClose` — is the production writer. Idempotent and
   * best-effort: the caller wraps it fail-open (a log write failure never
   * blocks, crashes or un-closes a pane). Absent → legacy callers write no
   * rolling-log record (the per-run ledger is still written).
   */
  recordPaneCloseEntry?(entry: PaneCloseLogEntry): Promise<void>;
  /**
   * Finished-session budget release (WL-0MWJVY6NR001E0FS): called once per
   * pane whose Pi session is authoritatively FINISHED (`</end_session>`
   * marker or a terminal `done`/`exited` agent status), INDEPENDENT of the
   * close decision. The whole point is the panes the close policy leaves
   * OPEN — an `implement` pane (never auto-closed) and a terminal-status
   * `audit` pane caught by the dead-agent guard — so a finished session hands
   * its tier slot back instead of holding it for the 2 h staleness window.
   *
   * Identity-safe and kind-generic: the caller releases by the finished
   * pane's id (see {@link finishedSessionReleaseIdentity}), so a sibling
   * dispatch for the same item keeps its entry and a future capped skill kind
   * is covered without another change. Idempotent and best-effort — the
   * reaper wraps it fail-open, and the close-path release / dead-pane sweep /
   * 2 h stale reap remain as backstops. Absent → legacy callers skip it.
   */
  releaseFinishedSessionBudget?(pane: PaneStatus): Promise<void>;
}

/**
 * The state of one pane as seen by the reaper. Populated from herdr's
 * agent list and session log.
 */
export interface PaneStatus {
  id: string;
  kind: 'plan' | 'intake' | 'audit' | 'risk-effort' | 'implement' | 'unknown';
  itemId: string;
  /** Work-item stage at decision time, when known (logging snapshot). */
  itemStage?: string;
  /**
   * Work item title, when the item lookup supplied it (WL-0MWJ7QYX0001KAQX
   * AC1): recorded as the pane-close record's `itemTitle`. Optional/tolerant:
   * absent → the pane title (`title`) is used, exactly like the monitor's
   * `item.title ?? dispatch.itemTitle` fallback.
   */
  itemTitle?: string;
  title: string;
  /**
   * The herdr workspace this pane belongs to, when known. Used by the
   * pane-triage skill to scope its report to the invoking workspace
   * (`WL-0MUJMXVPO0016DZM` AC1). Optional/tolerant: absent panes are not
   * filtered out.
   */
  workspaceId?: string;
  /** The herdr tab this pane belongs to, when known (AC3 report). */
  tabId?: string;
  /** Concatenated text of the final assistant message. */
  lastAssistantText: string;
  /**
   * Raw session-log entries. When provided, the reaper derives the final
   * assistant text via the shared `extractFinalAssistantText` helper
   * (parent AC6) instead of trusting `lastAssistantText`.
   */
  sessionEntries?: { type?: string; text?: string }[];
  /**
   * Last ~20 human-readable session lines, surfaced to the pane-triage skill
   * (`WL-0MUJMXVPO0016DZM`). Optional/tolerant: absent means no tail.
   */
  sessionTail?: string[];
  /** Whether the agent process is alive. */
  agentProcessAlive: boolean;
  /**
   * Pi session id of the pane (WL-0MVWEZF4Z004UNYT AC10), when it can be
   * derived from the session-log path. Used to attribute the pane's route
   * log entries when no reservation ticket was forwarded. Optional/tolerant:
   * absent → the outcome record falls back to ticket correlation or
   * `notObserved`.
   */
  sessionId?: string;
  /** Idle time in milliseconds. */
  idleMs: number;
  /** Whether the work item needs producer review. */
  needsProducerReview: boolean;
  /** Whether this pane is the invoking/launching pane. */
  isInvokingPane: boolean;
  /** Number of child processes spawned by this session. */
  childProcessCount: number;
  /**
   * Age since the pane's first dispatch, in milliseconds (parent AC5).
   * Optional/tolerant: when absent the grace-period guard cannot apply.
   */
  ageSinceDispatchMs?: number;
  /**
   * Active-agent signal (parent AC3): the pane shows recent file
   * modifications. Optional/tolerant: absent = no activity.
   */
  hasRecentFileModifications?: boolean;
  /**
   * Active-agent signal (parent AC3): the pane has active network
   * connections. Optional/tolerant: absent = no activity.
   */
  hasActiveNetworkConnections?: boolean;
  /** The PID of the agent process (for process-group teardown). */
  pid?: number;
  /**
   * Raw herdr agent status (`idle`, `work`, `done`, `unknown`, …), when
   * known. Surfaced in the close-decision snapshot and used as an activity
   * signal (parent AC3/AC6).
   */
  agentStatus?: string;
}

/** The result of classifying one pane. */
export interface ReaperResult {
  paneId: string;
  paneTitle: string;
  decision: CloseDecision;
  success: boolean;
  error?: string;
  /**
   * Trailing work-item id parsed from the pane label, when present
   * (`WL-0MUJMXVPO0016DZM` AC3). Additive: legacy callers may ignore it.
   */
  itemId?: string;
  /** The herdr workspace the pane belongs to, when known (AC1). */
  workspaceId?: string;
  /** The herdr tab the pane belongs to, when known (AC3). */
  tabId?: string;
  /** The pane kind (plan/intake/audit/implement/unknown), when known. */
  kind?: PaneStatus['kind'];
  /** Last ~20 session lines for the report's log tail (AC4). */
  sessionTail?: string[];
}

/** Options for the reaper run. */
export interface ReaperOptions {
  /** Idle threshold in milliseconds (default: 30 minutes). */
  idleThresholdMs?: number;
  /**
   * Grace period in milliseconds (parent AC5): no pane is eligible for close
   * within this window of its first dispatch. `0`/absent disables the guard
   * (backwards compatible). */
  gracePeriodMs?: number;
  /** If true, report decisions but do not close any panes. */
  dryRun?: boolean;
  /**
   * Ledger path (JSONL). When set, one row per evaluated pane is appended after
   * each run — including panes that were not closed, a failed close and a dry
   * run. Reconciliation (WL-0MWJ7QYX0001KAQX AC1): this per-run ledger is the
   * DIAGNOSTIC snapshot retained alongside the rolling-log pane-close record
   * (the shared record the cooldown and the recent-dispatch view read). When
   * omitted, no ledger is written (keeps the pure tests honest).
   */
  ledgerPath?: string;
  /**
   * Pane ids already recorded as closed — skipped so the two mechanisms never
   * double-handle the same pane (parent constraint) and so the reaper stays
   * idempotent across runs. Reconciliation (WL-0MWJ7QYX0001KAQX AC1): the
   * reaper is itself the writer of the rolling-log `pane-close` record that
   * `readClosedPaneIds` scrapes, so the same one record that feeds the
   * cooldown/recent-dispatch view is also the cross-run idempotency key. The
   * disabled dispatch monitor (WL-0MUMEKDK0008LKH8) may still contribute
   * historical entries.
   */
  alreadyClosedPaneIds?: ReadonlySet<string>;
  /**
   * Output results as JSON to stdout (for consumption by external tools).
   */
  json?: boolean;
  /**
   * Filter panes to the specified workspace id only. When absent, all
   * workspaces are included.
   */
  workspace?: string;
  /**
   * The invoking pane id (`HERDR_PANE_ID`), surfaced in the JSON envelope so
   * the pane-triage skill can exclude it (`WL-0MUJMXVPO0016DZM` AC5).
   */
  invokingPaneId?: string;
}

// ── Ledger ────────────────────────────────────────────────────────────

/** Default ledger path inside `.worklog/`. */
export const DEFAULT_LEDGER_PATH = '.worklog/pane-close-ledger.jsonl';

/**
 * One row in the closure ledger (JSONL format).
 */
export interface LedgerEntry {
  timestamp: string;
  paneId: string;
  paneTitle: string;
  decision: CloseDecision;
  /**
   * Detailed close-decision state snapshot (parent AC6 / AC4.1). Optional so
   * legacy rows and hand-built decisions remain valid.
   */
  reasonSnapshot?: CloseReasonSnapshot;
  success: boolean;
  error?: string;
}

/**
 * Defensive snapshot normaliser (AC4.3): returns the snapshot only when it is
 * a plain object, otherwise `undefined`. Never throws, so a malformed or
 * hand-built snapshot can never break the ledger write.
 */
function normaliseReasonSnapshot(value: unknown): CloseReasonSnapshot | undefined {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as CloseReasonSnapshot;
  }
  return undefined;
}

/**
 * Write a ledger row to a JSONL file. Creates parent directories if needed.
 * Fail-closed: never throws — a write failure is logged to stderr.
 */
export function writeLedgerRow(ledgerPath: string, result: ReaperResult): void {
  try {
    mkdirSync(dirname(ledgerPath), { recursive: true });
    const decision: CloseDecision = result.decision;
    // The snapshot is recorded once, at the row level, alongside the
    // decision and timestamp (AC4.2) — the nested copy is dropped to keep the
    // ledger compact.
    const reasonSnapshot = normaliseReasonSnapshot(decision?.reasonSnapshot);
    const entry: LedgerEntry = {
      timestamp: new Date().toISOString(),
      paneId: result.paneId,
      paneTitle: result.paneTitle,
      decision: {
        close: decision?.close === true,
        reasonCode: typeof decision?.reasonCode === 'string' ? decision.reasonCode : 'unknown',
      },
      reasonSnapshot,
      success: result.success,
      error: result.error,
    };
    appendFileSync(ledgerPath, JSON.stringify(entry) + '\n');
  } catch (err) {
    // Fail-closed: never crash the worker.
    console.error(
      `reaper: failed to write ledger row for ${result.paneId}: ${err}`,
    );
  }
}

// ── Rolling-log pane-close record ─────────────────────────────────────

/**
 * The rolling-log dispatch kind for a reaper-closed pane, or `null` when the
 * pane is not a recognised dispatch tier (`unknown`). The shared record's
 * `kind` is the dispatch-tier vocabulary, so an unknown pane must not be
 * folded into a tier it may not belong to — its close is still recorded in
 * the per-run ledger.
 */
function paneCloseKindFor(kind: PaneStatus['kind']): PaneLifecycleKind | null {
  return kind === 'unknown' ? null : kind;
}

/**
 * The pane-close `outcome` for a reaper close, from what the reaper can
 * actually observe (WL-0MWJ7QYX0001KAQX AC1).
 *
 * The disabled monitor derived a verdict from the live item (`auditedAt`,
 * risk/effort, stage); the reaper only knows WHY it closed the pane. So:
 *
 *  - a close backed by the session's own `</end_session>` marker of a
 *    terminal-capable tier names that tier (`intake` /
 *    `plan`/`risk-effort`);
 *  - `audit` deliberately stays `requires-attention`: the reaper must not
 *    invent an audit verdict (`audit-passed`/`audit-failed` render ✅/❌ in
 *    the recent-dispatch view and the audit icon);
 *  - an idle-threshold reap (no end marker) is an abandonment, never a
 *    completed tier.
 */
export function paneCloseOutcomeFor(
  kind: PaneLifecycleKind,
  decision: Pick<CloseDecision, 'reasonCode'>,
): PaneLifecycleOutcome {
  if (decision.reasonCode !== 'marker') return 'requires-attention';
  switch (kind) {
    case 'intake':
      return 'closed-as-intake-complete';
    case 'plan':
    case 'risk-effort':
      return 'closed-as-plan-complete';
    default:
      return 'requires-attention';
  }
}

/**
 * Build the rolling-log `entryType:'pane-close'` record for a successfully
 * closed pane (WL-0MWJ7QYX0001KAQX AC1). Returns `null` for a pane with no
 * dispatch tier (`unknown`).
 *
 * `reasonCode` is `'none'` for a terminal-capable outcome — matching the
 * monitor's terminal codes, so `isNonTerminalCooldownActive` does not arm a
 * cooldown for a clean close — and otherwise the reaper's own stable decision
 * code (`marker`/`idle-threshold`). Unknown codes are treated as NON-terminal
 * by the cooldown (fail-closed), which is the safe direction: a close the
 * reaper could not classify as terminal waits out the minimum cooldown, and a
 * later stage advance releases it via the recorded `stage`.
 */
export function buildPaneCloseLogEntry(
  pane: PaneStatus,
  decision: CloseDecision,
  now: Date = new Date(),
): PaneCloseLogEntry | null {
  const kind = paneCloseKindFor(pane.kind);
  if (kind === null) return null;
  const outcome = paneCloseOutcomeFor(kind, decision);
  const reasonCode = outcome === 'requires-attention' ? decision.reasonCode : 'none';
  return {
    entryType: 'pane-close',
    timestamp: now.toISOString(),
    itemId: pane.itemId,
    // Same fallback as the monitor: the item title when the lookup supplied
    // it, otherwise the pane title.
    itemTitle: pane.itemTitle ?? pane.title,
    paneId: pane.id,
    kind,
    outcome,
    reason:
      outcome === 'requires-attention'
        ? `pane closed by the pane-close reaper without a terminal outcome (${decision.reasonCode})`
        : `pane closed by the pane-close reaper (${decision.reasonCode})`,
    reasonCode,
    // The dispatched-at stage, so the non-terminal cooldown can be released
    // when the item advances (the monitor's parent AC4 contract).
    stage: pane.itemStage,
    closed: true,
  };
}

/**
 * Write the close record through the injected seam, fail-open. The record is
 * the primary artefact of a close; a sink failure must never block, crash or
 * un-close the pane (the per-run ledger still records the result).
 */
async function recordPaneCloseEntry(
  deps: ReaperDeps,
  entry: PaneCloseLogEntry | null,
): Promise<void> {
  if (entry === null || typeof deps.recordPaneCloseEntry !== 'function') return;
  try {
    await deps.recordPaneCloseEntry(entry);
  } catch (err) {
    console.error(
      `reaper: pane-close record failed for ${entry.paneId}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

// ── Constants ─────────────────────────────────────────────────────────

const DEFAULT_OPTIONS: ReaperOptions = {
  idleThresholdMs: 30 * 60 * 1000,
  gracePeriodMs: 0,
  dryRun: false,
};

// ── Finished-session release identity ─────────────────────────────────

/**
 * Build the identity-safe release request for a finished session's
 * dispatch-budget entry (WL-0MWJVY6NR001E0FS).
 *
 * Deliberately omits `kind`: `release` then keys off the ledger entry's OWN
 * kind, so a future capped skill kind is covered with no change here. The
 * pane id is the ownership proof (`WL-0MWFJD5T4003OM91`), so a sibling
 * dispatch for the same item — a different pane — keeps its entry.
 */
export function finishedSessionReleaseIdentity(
  pane: Pick<PaneStatus, 'itemId' | 'id'>,
): { itemId: string; paneId: string } {
  return { itemId: pane.itemId, paneId: pane.id };
}

// ── Classification ────────────────────────────────────────────────────

/**
 * Build a `SessionSample` from a `PaneStatus` for classification.
 */
function toSessionSample(ps: PaneStatus): SessionSample {
  const lastAssistantText =
    Array.isArray(ps.sessionEntries)
      ? extractFinalAssistantText(ps.sessionEntries)
      : ps.lastAssistantText;
  return {
    lastAssistantText,
    agentProcessAlive: ps.agentProcessAlive,
    idleMs: ps.idleMs,
    kind: ps.kind,
    needsProducerReview: ps.needsProducerReview,
    isInvokingPane: ps.isInvokingPane,
    childProcessCount: ps.childProcessCount,
    ageSinceDispatchMs: ps.ageSinceDispatchMs,
    hasRecentFileModifications: ps.hasRecentFileModifications,
    hasActiveNetworkConnections: ps.hasActiveNetworkConnections,
    itemStage: ps.itemStage,
    agentStatus: ps.agentStatus,
  };
}

// ── Orchestration ─────────────────────────────────────────────────────

/**
 * Run the closure reaper: enumerate panes, classify each, close eligible
 * panes, and return a ledger of results.
 *
 * A single pane close failure is recorded but does not abort the run.
 *
 * In dry-run mode, decisions are computed but no panes are closed.
 */
export async function runReaper(
  deps: ReaperDeps,
  opts?: ReaperOptions,
): Promise<ReaperResult[]> {
  const options = { ...DEFAULT_OPTIONS, ...opts };
  const results: ReaperResult[] = [];

  const panes = await deps.listPanes();

  for (const pane of panes) {
    // Workspace scoping (`WL-0MUJMXVPO0016DZM` AC1): when a workspace filter
    // is set, panes belonging to a different workspace are skipped. Panes
    // with an unknown workspace are retained (tolerant).
    if (
      options.workspace !== undefined &&
      pane.workspaceId !== undefined &&
      pane.workspaceId !== options.workspace
    ) {
      continue;
    }

    // Idempotency across runs (WL-0MWJ7QYX0001KAQX AC1): a pane already
    // present in `alreadyClosedPaneIds` is never handled again. The reaper is
    // the writer of the rolling-log record that `readClosedPaneIds` scrapes,
    // so this is the SAME single record reconciling idempotency with the
    // cooldown/recent-dispatch input; historical disabled-monitor entries may
    // still contribute.
    if (options.alreadyClosedPaneIds?.has(pane.id)) {
      continue;
    }

    const sample = toSessionSample(pane);
    const decision = classifySession(sample, {
      idleThresholdMs: options.idleThresholdMs,
      gracePeriodMs: options.gracePeriodMs,
    });

    // Finished-session budget release (WL-0MWJVY6NR001E0FS): a pane whose Pi
    // session is authoritatively FINISHED gives its host dispatch-budget slot
    // back even when the close policy deliberately leaves the pane OPEN. This
    // runs INDEPENDENT of `decision.close` — the `implement` guard and the
    // dead-agent guard mean the panes this targets never reach the close-path
    // release below. Fail-open: a release failure never blocks, crashes or
    // changes a close decision, and the close-path release / dead-pane sweep /
    // 2 h stale reap remain as backstops. A dry run mutates nothing.
    if (isSessionFinished(sample) && !options.dryRun) {
      try {
        await deps.releaseFinishedSessionBudget?.(pane);
      } catch (err) {
        console.error(
          `reaper: finished-session budget release failed for ${pane.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    let success = true;
    let error: string | undefined;

    if (decision.close && !options.dryRun) {
      try {
        // Terminate child processes first (AC5).
        if (pane.pid) {
          await deps.terminateProcessGroup(pane.pid, { graceMs: 5_000 });
        }
        // A close that RESOLVES with `{ success: false }` did not close the
        // pane. Honour it before anything acts on `success`: the host-budget
        // release below must never give a slot back for a pane that is still
        // live (WL-0MW5KC8J300942EA), and the ledger row must not claim a
        // close.
        const closeResult = await deps.closePane(pane.id);
        if (closeResult.success === false) {
          success = false;
          error = closeResult.error ?? 'close failed';
        }
      } catch (err) {
        success = false;
        error = err instanceof Error ? err.message : String(err);
      }
    }

    // The single pane-close block (WL-0MWJ7QYX0001KAQX AC1): a successfully
    // closed pane's record and releases are written in ONE place.
    // Only a real close is recorded (`closed:true`); a dry run or a failed
    // close writes no rolling-log record and releases nothing.
    if (decision.close && !options.dryRun && success) {
      // The rolling-log `entryType:'pane-close'` record: the input to
      // `isNonTerminalCooldownActive` and the recent-dispatch view, written
      // here because the disabled monitor's `recordPaneClose` never runs in
      // production. Best-effort and fail-open.
      await recordPaneCloseEntry(deps, buildPaneCloseLogEntry(pane, decision));
      // AC10 (WL-0MVWEZF4Z004UNYT): a successfully closed pane's work window
      // is over — record its observed local/remote split in the dispatch log.
      // Best-effort and fail-open: the outcome record must never block, crash
      // or un-close a pane.
      try {
        await deps.recordDispatchedPaneOutcome?.(pane);
      } catch (err) {
        // fail-open: observability must never break the close loop
        console.error(
          `reaper: route-outcome record failed for ${pane.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Host-wide dispatch budget (WL-0MW5KC8J300942EA): a closed pane gives
      // its machine-wide slot back immediately, whatever the lifecycle
      // outcome. Best-effort and fail-open — a release failure never blocks
      // the close loop and the dead-pane sweep below is the backstop.
      try {
        await deps.releasePaneBudget?.(pane);
      } catch (err) {
        console.error(
          `reaper: budget release failed for ${pane.id}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      // Proxy audit lease (WL-0MWJ7QONS0052HXX): a closed AUDIT pane returns
      // the shared GPU lease a completed audit still holds. This is the ONLY
      // active release in production — the `recordPaneClose` release sits
      // behind the DISABLED pane-lifecycle monitor and never runs. Best-effort
      // and fail-open: a release failure never blocks, crashes or un-closes a
      // pane, and the proxy's own lease expiry remains the backstop. Only
      // audit panes hold a lease, so other kinds never touch the seam.
      if (pane.kind === 'audit') {
        try {
          await deps.releaseAuditLease?.(pane);
        } catch (err) {
          console.error(
            `reaper: audit lease release failed for ${pane.id}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
    }

    const result: ReaperResult = {
      paneId: pane.id,
      paneTitle: pane.title,
      itemId: pane.itemId,
      workspaceId: pane.workspaceId,
      tabId: pane.tabId,
      kind: pane.kind,
      sessionTail: Array.isArray(pane.sessionTail) ? pane.sessionTail : [],
      decision,
      success,
      error,
    };
    results.push(result);

    if (options.ledgerPath) {
      writeLedgerRow(options.ledgerPath, result);
    }
  }

  // Host-wide dispatch budget (WL-0MW5KC8J300942EA): ONE dead-pane sweep per
  // run, using the pane list this pass already read. Panes this pass closed
  // are covered by the per-pane release above; this sweep catches entries
  // whose pane was closed outside every release path (operator/herdr close, a
  // crashed session). Never in a dry run (a report-only pass must not mutate
  // the ledger). Fail-open: a sweep failure never changes the result.
  if (!options.dryRun) {
    try {
      await deps.sweepBudgetLedger?.(panes);
    } catch (err) {
      console.error(
        `reaper: budget ledger sweep failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  return results;
}

// ── CLI ───────────────────────────────────────────────────────────────

/**
 * Parse the reaper CLI arguments into `ReaperOptions`.
 *
 * Supported flags:
 *  - `--dry-run`                report only, close nothing
 *  - `--threshold-minutes <n>`  idle threshold in minutes (default 30)
 *  - `--ledger <path>`          ledger output path (default `.worklog/pane-close-ledger.jsonl`)
 *  - `--json`                   output classification results as JSON (for external tools)
 *  - `--workspace <id>`         scope results to the given workspace id
 *  - `--invoking-pane <id>`     invoking pane id (echoed in JSON; never closed)
 */
export function parseReaperArgs(argv: string[]): ReaperOptions {
  const options: ReaperOptions = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--dry-run') {
      options.dryRun = true;
    } else if (arg === '--threshold-minutes') {
      const value = Number(argv[++i]);
      if (Number.isFinite(value) && value >= 0) {
        options.idleThresholdMs = value * 60 * 1000;
      }
    } else if (arg === '--ledger') {
      options.ledgerPath = argv[++i];
    } else if (arg === '--json') {
      options.json = true;
    } else if (arg === '--workspace') {
      options.workspace = argv[++i];
    } else if (arg === '--invoking-pane') {
      options.invokingPaneId = argv[++i];
    }
  }
  return options;
}

/**
 * CLI entrypoint. Wires the real `ReaperDeps` (herdr pane listing, pane
 * close, process-group teardown) and runs the reaper. Returns the process
 * exit code: 0 on success, 1 on any partial failure.
 *
 * In `--json` mode a single JSON document is written to stdout describing
 * every evaluated pane (decision + reason snapshot + success). This is the
 * cross-language bridge consumed by the Python `pane-triage` skill; the
 * human-readable output is suppressed so stdout stays machine-parseable.
 *
 * The real `ReaperDeps` implementation lives in the scheduling/wiring item
 * (WL-0MUJW9FFW009008M); this entrypoint accepts deps so the caller can
 * inject them and keeps the module free of direct herdr imports.
 */
export async function runReaperCli(
  deps: ReaperDeps,
  argv: string[] = process.argv.slice(2),
): Promise<number> {
  const options = parseReaperArgs(argv);
  const ledgerPath =
    options.ledgerPath ?? process.env.WORKLOG_PANE_CLOSE_LEDGER ?? DEFAULT_LEDGER_PATH;
  const results = await runReaper(deps, { ...options, ledgerPath });

  const failures = results.filter((r) => !r.success);
  if (options.json) {
    console.log(
      JSON.stringify(
        {
          panes: results.map((r) => ({
            paneId: r.paneId,
            paneTitle: r.paneTitle,
            itemId: r.itemId ?? '',
            workspaceId: r.workspaceId,
            tabId: r.tabId,
            kind: r.kind ?? 'unknown',
            close: r.decision.close === true,
            reasonCode: r.decision.reasonCode,
            reasonSnapshot: r.decision.reasonSnapshot,
            needsProducerReview: r.decision.reasonSnapshot?.needsProducerReview === true,
            sessionTail: Array.isArray(r.sessionTail) ? r.sessionTail : [],
            success: r.success,
            error: r.error,
          })),
          invokingPaneId: options.invokingPaneId ?? null,
          timestamp: new Date().toISOString(),
          evaluated: results.length,
          closeCount: results.filter((r) => r.decision.close).length,
          failureCount: failures.length,
          dryRun: options.dryRun === true,
        },
        null,
        2,
      ),
    );
  } else if (options.dryRun) {
    console.log(`reaper (dry-run): ${results.length} pane(s) evaluated, ${results.filter((r) => r.decision.close).length} would close`);
  } else {
    console.log(`reaper: ${results.length} pane(s) evaluated, ${results.filter((r) => r.decision.close).length} closed, ${failures.length} failed`);
  }
  return failures.length > 0 ? 1 : 0;
}
