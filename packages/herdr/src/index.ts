/**
 * packages/herdr/src/index.ts — Herdr Worklog plugin entry point
 *
 * This is the main program for the Herdr work item selection list pane.
 * It is invoked as a pane command by Herdr and provides a keyboard-navigable
 * TUI for browsing, filtering, and selecting Worklog work items.
 *
 * Usage:
 *   npx tsx packages/herdr/src/index.ts
 *   node packages/herdr/dist/index.js
 *
 * Environment:
 *   HERDR_PANE_ID  - Set by Herdr when running in a pane (optional)
 *   HERDR_TAB_ID   - Set by Herdr when running in a pane; the tab-focus
 *                    visibility signal for pause-when-hidden (optional)
 *   WL_COUNT       - Number of items to fetch (default: 20, now superseded by browseItemCount setting)
 *
 * Exit codes:
 *   0 - Normal exit (user quit or selected an item)
 *   1 - wl CLI not found
 */

import { spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { dirname, resolve, join } from 'path';
import { tmpdir } from 'node:os';
import { isAuditFresh } from '@worklog/shared/icons';
import {
  checkWlAvailable,
  fetchNextItems,
  fetchItemsByStage,
  claimWorkItem,
  rollbackClaimWorkItem,
  markNeedsProducerReviewWorkItem,
  getExecFileAsync,
  getWorklogDir,
  buildWlArgs,
  buildWlArgsForRoot,
  extractJson,
  extractItems,
} from './fetcher.js';
import { REQUEST_PRIORITY_ENV_VAR } from './request-priority.js';
import type { LocalPreference } from './local-preference.js';
import { AgentTracker, AGENT_PANES_FILE } from './agent-tracker.js';
import {
  buildManuallyTriggeredPaneTitle,
  buildShellPaneTitle,
  stripSkillName,
} from './pane-title.js';
import { applyActivePaneMarkers, createProductionHydratorDeps } from './hydrator.js';
import { resolveHerdrBin } from './herdr-bin.js';
import { probeClaimHolders } from './claim-lock.js';
import { dispatcherClaimAssignees, isDispatcherAssignee } from './assignee-identities.js';
import {
  recordClaimAttemptEvidence,
  type DowntimeClaimAttemptEvent,
} from './dispatcher-claim-lifecycle.js';
import type { DispatcherClaimItem } from './dispatcher-claim-sweep.js';
import { HerdrEventSubscriber, resolveSocketPath } from './events.js';
import { runWorklistTui, getTermSize, SHIP_IT_COMMAND } from './worklist.js';
import { loadShortcutConfig } from './shortcut-config.js';
import { readCodeFreezeStatusForRoot } from './code-freeze.js';
import {
  getMachineCoordinationDir,
  readStoredModelCooldowns,
  readActiveModelCooldowns,
  clearStoredModelCooldown,
} from './machine-coordination.js';
import { loadSettings, getDefaultSettingsPath, clampBrowseItemCount, defaultSettings } from './settings.js';
// Host-wide dispatch budget (WL-0MVXY0YG7009JMHI F3, audit tier
// WL-0MVXY0XPF006YUHA F2): the dispatcher's machine-scoped admission for BOTH
// tiers. The ledger/config module (`host-dispatch-budget.ts`, F1) is consumed
// through this admission module so the wiring reads the live pane list from the
// SAME machine-wide resolver the rest of the dispatcher uses.
import {
  admitHostDispatch as admitHostBudgetDispatch,
  confirmHostDispatch as confirmHostBudgetDispatch,
  decideAuditAvailability,
  deriveAuditRetryAfterS,
  detectAuditDivergence,
  readAuditBudgetState,
  readAuditLocalEvidence,
  releaseHostDispatch as releaseHostBudgetDispatch,
  type AuditBudgetLogEvent,
  type HostBudgetLivePanesResult,
} from './host-dispatch-budget.admission.js';
import {
  isHostBudgetKind,
  isLegacyAuditBudgetEnabled,
  readBudgetConfig,
  sweepClosedPanes,
} from './host-dispatch-budget.js';
// The budget's LIVE-pane projection (WL-0MWJVY6NR001E0FS): trims terminal-status
// agents AND marker-finished panes from the FULL pane-record set so a finished
// session whose pane stays open stops counting against its tier
// (WL-0MX7YDJUT006W9YI).
import { liveBudgetPanesFromRecords } from './host-dispatch-budget.live-panes.js';
import {
  defaultFinalAssistantTextReader,
  finishedSessionPaneIds,
} from './host-dispatch-budget.finished-sessions.js';
import {
  auditLeaseSessionId,
  createAuditLeaseClient,
  type AuditLeaseAcquireOutcome,
} from './downtime-worker.audit-lease.js';
import {
  AUDIT_BUDGET_DIVERGENCE_REASON,
  AUDIT_BUDGET_LEAK_ESCALATED_REASON,
  AUDIT_BUDGET_LEAK_HEALED_REASON,
} from './downtime-log-budget.js';
// Leaked-audit-slot detector (WL-0MX1V0KT00086GWB, parent WL-0MX1QOWNX003CO98):
// the persisted grace-window evidence the pre-check adds to its divergence
// entry. Evidence only — it never admits an audit or releases a lease.
import {
  markAuditLeakHealAttempt,
  observeAuditLeak,
  shouldEmitAuditLeakEntry,
  withAuditLeakEvidence,
} from './host-dispatch-budget.audit-leak.js';
// Bounded self-heal for a leaked audit lease (WL-0MX1V0QWV001ZOMY): once the
// persisted episode clock is past the grace window, release the SAME still-
// served stale lease via the shared DELETE verb, or escalate with a distinct
// token. Fail closed — it never admits a dispatch.
import { performAuditLeakHeal } from './host-dispatch-budget.audit-leak-heal.js';
import { resolveAuditLeakGraceWindowMs } from './downtime-worker.constants.js';
// User-fired (interactive) host-budget gate (WL-0MVXY0Z93002HKCZ F4): the
// counterpart of the dispatcher's admission. At/over cap it asks first — with
// the bottom-anchored dialog the worklist renders — and only a deliberate
// proceed records `override: { by: 'user' }`. Below quota it is a silent
// no-op, and an unreadable ledger fails OPEN with a visible notice (a human
// is present and owns the decision).
import { createHostBudgetPromptHost } from './host-budget-dialog.js';
import {
  prepareInteractiveAgentDispatch,
  type InteractiveAgentDispatchPreparation,
} from './host-dispatch-budget.interactive.js';
// Read-only host-budget summary for the worklist header counter
// (WL-0MVXY0ZYW009NEJD F5 AC4): the SAME ledger/rules the dispatcher admits
// with, read without writing, reaping or reserving, so the header can never
// disagree with the refusal the dispatcher logs.
import { readHostBudgetStatus } from './host-budget-status.js';
import {
  countSpawnedChildProcesses,
  createHerdrReaperDeps,
  dirHasRecentModifications,
  parsePaneProcessInfo,
} from './pane-close-herdr.js';
import { observeDispatchedPaneOutcome } from './downtime-worker.route-outcome.js';
import { runScheduledPaneClose } from './pane-close-scheduler.js';
import { finishedSessionReleaseIdentity } from './pane-close-reaper.js';
import {
  createDowntimeWorker,
  createDowntimePoller,
  buildDowntimePaneArgs,
  spawnDowntimePane,
  parseNextCandidatesOutput,
  parseAuditCandidatesOutput,
  parseAuditCandidateScopeOutput,
  parseImplementCandidatesOutput,
  parseCriticalCandidatesOutput,
  selectAuditCandidate,
  selectImplementCandidate,
  selectCriticalCandidate,
  selectNextCandidate,
  resolveDependencyFrontier,
  toDowntimeCandidate,
  toImplementCandidate,
  skillKindFromPrompt,
  type DowntimeWorker,
  type DowntimeWorkerDeps,
  type DowntimeStage,
  type DowntimeCandidate,
  type DowntimeDispatchEvent,
  type DowntimeDispatchFailureEvent,
  type DowntimeDispatchEnrichmentEvent,
  type DowntimeErrorEvent,
  type DowntimeNextResult,
  type DowntimeClaimExpected,
  type DowntimeClaimResult,
  type DowntimeSkillKind,
  type DowntimeSpawn,
  type DowntimeSpawnResult,
  type ScheduledPrompt,
  type DowntimeItemResult,
  parseShowItemOutput,
  defaultDowntimeSpawn,
  buildDowntimeDispatchComment,
  DOWNTIME_WL_TIMEOUT_MS,
  DOWNTIME_AUDIT_STALE_WINDOW_MS,
  parseInProgressOutput,
  type DowntimeActiveAuditResult,
  createAuditAvailabilityClient,
  withTransientRetry,
  parseHerdrPaneListOutput,
  isSafeDowntimePaneToClose,
  createLocalReserver,
  createLocalAdmissionProbe,
  localReservationSizingFromStatus,
} from './downtime-worker.js';
import { createRoundRobinRegistry, type RoundRobinRegistry } from './downtime-round-robin.js';
import {
  createBoundedLogSink,
  singleLineDiagnostic,
  sinkFromDeps,
  type DispatcherDiagnosticSink,
} from './downtime-worker.diagnostic-sink.js';
import type { AuditCandidateScopeResult } from './downtime-worker.gates.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.js';
import {
  appendCoordinationLogEntry,
  appendDowntimeLogEntry,
  appendPaneCloseLogEntry,
  auditDispatchedItemIds,
  implementDispatchedItemIds,
  planDispatchedItemStages,
  intakeDispatchedItemStages,
  dispatchedItemStages,
  readDowntimeLogEntries,
  recentAuditDispatchedItemIds,
  type CoordinationLogEntry,
} from './downtime-log.js';
import { logDispatcherStart } from './dispatcher-start-log.js';
import {
  configureDispatcherSourceIdentity,
  resolveSourceIdentity,
} from './source-identity.js';
import {
  configureDispatcherHostIdentity,
  resolveHostIdentity,
} from './host-identity.js';
import {
  resumeStalledPane,
  scanStalledPanes,
  type StalledPaneCandidate,
  type StalledScanOptions,
} from './stalled-work.js';
import {
  scanLongRunningPanes,
  type LongRunningPaneObservation,
  type LongRunningScanOptions,
} from './long-running-panes.js';
import {
  getDueScheduledPrompt as getFirstDuePrompt,
  loadScheduledPrompts,
  migrateScheduledPromptState,
  updateScheduledPromptLastTriggered,
} from './scheduled-prompts.js';
import type { ItemTabAnchor } from './dispatcher-anchor.js';
import { listPanesInWorkspace } from './dispatcher-anchor.herdr-cli.js';
import { listLiveWorklistPanes } from './project-workspaces.live-panes.js';
import {
  buildRunInPaneArgs,
  buildSendToPiArgs,
  parsePaneIdFile,
  routeCommand,
  stripAgentPromptPrefix,
  stripCommandPrefix,
} from './index.commands.js';

// Resolve path to the send-to-pi.sh script (relative to this source file)
// At runtime (tsx or dist), __dirname equivalent from import.meta.url
const _currentDir = dirname(fileURLToPath(import.meta.url));
const SEND_TO_PI_SCRIPT = resolve(_currentDir, '..', 'scripts', 'send-to-pi.sh');
const RUN_IN_PANE_SCRIPT = resolve(_currentDir, '..', 'scripts', 'run-in-pane.sh');

// ── Command routing and pane-argument builders (index.commands.ts) ─────
// Extracted verbatim (move-only, WL-0MVOA0HYY005RG06): re-exported so the
// barrel keeps the surface index.test.ts and other consumers import.

export {
  buildRunInPaneArgs,
  buildSendToPiArgs,
  parsePaneIdFile,
  routeCommand,
  stripAgentPromptPrefix,
  stripCommandPrefix,
} from './index.commands.js';

// ── Background (no-pane) dispatch (index.background.ts) ──────────────
// Extracted verbatim (move-only, WL-0MVOA0K6T009KTN1): re-exported so the
// barrel keeps the surface index.test.ts and other consumers import. The
// TUI dispatch path (`main()`) also imports the helpers directly for its
// internal calls (same pattern as the index.commands.js value import above).

import {
  buildBackgroundLogPath,
  readBackgroundLogExcerpt,
  retryBackgroundShell,
  spawnBackgroundPi,
} from './index.background.js';
// `spawnBackgroundShell` is re-exported below (frozen public surface) but the
// TUI dispatch path now goes through `retryBackgroundShell`, which wraps it.
import {
  classifyBackgroundFailure,
  createBackgroundFailureNotice,
} from './background-failure.js';
import type { BackgroundFailureNotice } from './worklist.types.js';

export {
  buildBackgroundLogPath,
  formatBackgroundFailure,
  spawnBackgroundPi,
  spawnBackgroundShell,
} from './index.background.js';

// ── Pane-ID capture + work-item extraction (index.pane-capture.ts) ──
// Extracted verbatim (move-only, WL-0MVOA0MBH004KKL0): the pane-ID
// association capture and work-item extraction helpers moved to
// `index.pane-capture.ts`. Re-exported so the barrel keeps the surface
// index.test.ts/claim.test.ts import (`CAPTURE_TIMEOUT_MS`,
// `capturePaneIdFromFile`, `extractWorkItemId`); `CAPTURE_POLL_INTERVAL_MS`
// and `PaneIdFileDeps` become internal to the new module. The dispatch
// paths below value-import the helpers (same pattern as the
// index.commands.js import above). `AGENT_ASSIGNEE` moved with the claim
// section (phase 5, `index.claim.ts`).

import {
  capturePaneIdFromFile,
  extractWorkItemId,
} from './index.pane-capture.js';

export {
  CAPTURE_TIMEOUT_MS,
  capturePaneIdFromFile,
  extractWorkItemId,
} from './index.pane-capture.js';

// ── Claim + interactive priority (index.claim.ts) ────────────────────
// Extracted verbatim (move-only, WL-0MVOA0ODW002W5C4): the claim and
// interactive-priority section (AGENT_ASSIGNEE, claimItemForAgentCommand,
// lookupWorkItemPriority, resolveInteractiveDispatchPriority,
// fetchCriticalBlockers) moved to `index.claim.ts`. Value-imported so
// the barrel's dispatch paths / createDowntimeDeps can keep calling the
// helpers internally (same pattern as the index.background.js
// `buildBackgroundLogPath` value import; AC6 — the claim module imports
// only concrete siblings). Re-exported so the barrel keeps the surface
// index.test.ts/claim.test.ts import (`claimItemForAgentCommand`,
// `resolveInteractiveDispatchPriority`); `AGENT_ASSIGNEE`,
// `DISPATCHER_ASSIGNEE` and `fetchCriticalBlockers` stay OUT of the consumed
// public surface. The two claim identities are deliberately distinct
// (WL-0MW55V82X009JYRV): interactive agent commands claim `Map`
// (AGENT_ASSIGNEE, the producer sentinel), the downtime dispatcher claims a
// skill-derived `* (D)` member of the claim family (DISPATCHER_ASSIGNEE is
// the legacy member, still readable; WL-0MXL32NYG009SOTL).

import {
  DISPATCHER_ASSIGNEE,
  claimItemForAgentCommand,
  dispatcherClaimFor,
  fetchCriticalBlockers,
  resolveInteractiveDispatchPriority,
} from './index.claim.js';

export {
  claimItemForAgentCommand,
  resolveInteractiveDispatchPriority,
} from './index.claim.js';

import {
  defaultDispatcherAnchorResolver,
  defaultDispatcherTabAnchorResolver,
  defaultItemTabAnchorResolver,
  defaultProjectWorkspaceResolver,
} from './index.anchor-resolvers.js';

// ── Interactive placement + root-pane cleanup (index.interactive.ts) ──
// Extracted verbatim (move-only, WL-0MVOA0S1E0022UV7): the interactive
// workspace/item-anchor resolution and fail-safe tab root-pane cleanup
// moved to `index.interactive.ts`. Value-imported so `main()` can keep
// calling the helpers internally (same pattern as the index.claim.js
// value import; AC6 — the interactive module imports only concrete
// siblings). Re-exported so the barrel keeps the surface index.test.ts
// imports via dynamic `import('./index.js')` casts
// (`resolveInteractiveWorkspaceId`, `resolveInteractiveItemAnchor`,
// `closeInteractiveTabRootPane`, `defaultInteractiveLiveTrackedPanesResolver`);
// `InteractiveLiveTrackedPanesResult`, `InteractiveRootPaneCleanupDeps`,
// `isLiveTrackedPane` and `defaultInteractiveClosePane` stay OUT of the
// consumed public surface — `main` (phase 11) imports the internal defaults
// directly from `index.interactive.ts`.

import {
  closeInteractiveTabRootPane,
  defaultInteractiveClosePane,
  defaultInteractiveLiveTrackedPanesResolver,
  interactiveTabLabel,
  resolveInteractiveItemAnchor,
  resolveInteractiveItemAnchorAfterAdmission,
  resolveInteractiveWorkspaceId,
} from './index.interactive.js';

export {
  closeInteractiveTabRootPane,
  defaultInteractiveLiveTrackedPanesResolver,
  interactiveTabLabel,
  resolveInteractiveItemAnchor,
  resolveInteractiveItemAnchorAfterAdmission,
  resolveInteractiveWorkspaceId,
} from './index.interactive.js';

// ── Downtime resolvers (index.downtime-resolvers.ts) ─────────────────
// Extracted verbatim (move-only, WL-0MVOA0U84003EXVK): the running-pane
// liveness resolver, the stalled-work resume seams, the pane lister, the
// pi-session-log root decoder and the closed-pane log reader moved to
// `index.downtime-resolvers.ts`. Value-imported so `createDowntimeDeps` and
// the pane-close reaper keep calling the helpers internally (same pattern as
// the index.claim.js value import; AC6 — the module imports only concrete
// siblings). Re-exported so the barrel keeps the surface index.test.ts
// imports (`defaultStalledPaneRootResolver`, `defaultStalledPanesLister`,
// `worklogRootFromPiSessionPath`); `defaultRunningDowntimePanesResolver`,
// `defaultStalledResumePromptAgent`, `defaultStalledResumeStartAgent` and
// `readClosedPaneIds` stay OUT of the consumed public surface.

import {
  defaultRunningDowntimePanesResolver,
  defaultStalledLastTurnReader,
  defaultStalledPaneRootResolver,
  defaultStalledPanesLister,
  defaultStalledResumePromptAgent,
  defaultStalledResumeStartAgent,
  readClosedPaneIds,
} from './index.downtime-resolvers.js';

export {
  defaultStalledPaneRootResolver,
  defaultStalledPanesLister,
  worklogRootFromPiSessionPath,
} from './index.downtime-resolvers.js';

// ── Host-CPU sampler (index.host-cpu.ts) ─────────────────────────────
// Extracted verbatim (move-only, WL-0MVOA0U84003EXVK): the module-level
// host-CPU sampler and its test seam moved to `index.host-cpu.js` so the
// singleton state lives in exactly one module (AC5). `readHostCpu` is the
// internal read path `createDowntimeDeps` wires into the worker;
// `setHostCpuSamplerForTests` is re-exported for `index.test.ts`.

import { readHostCpu } from './index.host-cpu.js';

export { setHostCpuSamplerForTests } from './index.host-cpu.js';

// ── Settings bootstrap + worklog-target (index.settings.ts) ─────────
// Extracted verbatim (move-only, WL-0MVOA0W1P000IZKK): the single module-level
// `const settings = loadSettings()` side effect and the two worklog-target
// bootstrap functions moved to `index.settings.ts` so the settings singleton
// lives in exactly one module (AC5). Value-imported so `createDowntimeDeps` and
// `main()` keep sharing the same instance (settings is NOT re-exported — no
// consumer imports it from the barrel, AC2). Re-exported so the barrel keeps
// the surface index.test.ts imports via dynamic `import('./index.js')` casts
// (`configureWorklogTarget`, `uninitializedReport`).

import {
  configureWorklogTarget,
  refreshWorklogTarget,
  settings,
  uninitializedReport,
} from './index.settings.js';

export { configureWorklogTarget, uninitializedReport };

/**
 * Live pane list for the host dispatch budget (WL-0MVXY0YG7009JMHI F3).
 *
 * Built from the SAME machine-wide `herdr pane list` read the rest of the
 * dispatcher uses, so the ledger's liveness rule never sees a second pane
 * inventory. `records` (with labels) are preferred because the ledger's repair
 * path needs the work-item id suffix to reconstruct entries; a `paneIds`-only
 * payload still counts reserved entries, it just cannot repair a corrupt
 * ledger.
 *
 * Tri-state (WL-0MW9VQX5T001GCUP): a failed, unwired or UNPARSEABLE read
 * (a malformed-but-`ok` payload with neither `records` nor `paneIds`) yields
 * `{ ok: false }` — pane liveness is UNKNOWN, never "no panes". The fail-open
 * *decision* is kept (admission degrades to the freshness rule instead of
 * wedging dispatch), but the reason is no longer lost: the reap-bearing paths
 * must NOT delete ledger state from an unknown read.
 */
async function hostBudgetLivePanes(
  readRunningPanes: NonNullable<DowntimeWorkerDeps['getRunningDowntimePanes']>,
  cwd: string,
): Promise<HostBudgetLivePanesResult> {
  try {
    const running = await readRunningPanes(cwd);
    if (!running.ok) return { ok: false };
    if (Array.isArray(running.records)) {
      // Count only LIVE panes (WL-0MWJVY6NR001E0FS): a finished session whose
      // pane stays open (implement is never auto-closed) is not in-flight WORK
      // and must not hold a dispatch-budget slot. `records` is the FULL pane set
      // (other consumers need every label suffix); the budget projection trims
      // terminal-status agents AND marker-finished panes (`finishedSessionPaneIds`
      // — the `</end_session>` marker / `exited`) so the header and admission
      // stop counting a finished-but-open implement pane (WL-0MX7YDJUT006W9YI).
      const finishedPaneIds = finishedSessionPaneIds(
        running.records,
        defaultFinalAssistantTextReader,
      );
      return {
        ok: true,
        panes: liveBudgetPanesFromRecords(running.records, finishedPaneIds),
      };
    }
    if (Array.isArray(running.paneIds)) {
      return { ok: true, panes: running.paneIds.map((paneId) => ({ paneId })) };
    }
    return { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * Append one audit-budget decision entry (WL-0MWAMSK9H005BOHD).
 *
 * The admission module emits an `AuditBudgetLogEvent` on a proxy/local
 * divergence (both sides' evidence) or on the one-release legacy path; this
 * adapter turns it into the decision-log entry the operator sees. Fire-and-forget
 * and fail-closed: the append helper itself never throws, and logging must never
 * affect a dispatch.
 */
function appendAuditBudgetLogEntry(cwd: string, event: AuditBudgetLogEvent): void {
  const at = new Date().toISOString();
  let entry: CoordinationLogEntry;
  switch (event.event) {
    case 'divergence':
      entry = {
        kind: 'decision',
        operation: 'audit-budget-divergence',
        reason: event.reason,
        auditBudget: event.divergence,
        at,
      };
      break;
    case 'legacy':
      entry = {
        kind: 'decision',
        operation: 'audit-budget-legacy',
        reason: event.reason,
        error: event.message,
        at,
      };
      break;
    case 'leak-healed':
      // Recovery evidence (WL-0MX1V0QWV001ZOMY AC2): the distinct healed token,
      // once per episode, naming the released lease's work-item ids.
      entry = {
        kind: 'decision',
        operation: 'audit-budget-leak-healed',
        reason: event.reason,
        auditLeakHeal: { itemIds: [...event.itemIds] },
        at,
      };
      break;
    case 'leak-escalated':
      // Fail-closed escalation (AC3): a DISTINCT token so an operator can tell
      // a leaked slot herdr could not clear from a genuinely busy proxy.
      entry = {
        kind: 'decision',
        operation: 'audit-budget-leak-escalated',
        reason: event.reason,
        detail: event.detail,
        auditLeakHeal: { itemIds: [...event.itemIds], detail: event.detail },
        at,
      };
      break;
  }
  void appendCoordinationLogEntry(cwd, entry);
}

/**
 * Build the real downtime-worker dependencies (WL-0MSF49FMW009M06K):
 * `wl next --stage <stage> --json` for dispatch selection, `wl update
 * <id> --status in_progress` for the pre-dispatch claim, and
 * `send-to-pi.sh` for the visible (non-focus-stealing) agent pane. Every
 * boundary is fail-closed: a wl failure yields no candidate (no dispatch)
 * rather than an exception.
 *
 * @param anchorResolver Dispatcher-anchor resolver (C0 WL-0MTR01EU7005SYZG).
 *   Defaults to the real herdr-CLI-backed resolver; injectable for tests that
 *   build real deps without a live herdr session. Retained as the AC4
 *   fallback (no project workspace) and for scheduled-prompt spawns.
 * @param projectWorkspaceResolver Project-workspace resolver
 *   (WL-0MU321YK70035AYT). Defaults to the real herdr-CLI-backed resolver;
 *   injectable for tests.
 * @param itemTabAnchorResolver Item-ID tab-anchor resolver
 *   (WL-0MU321YK70035AYT). Defaults to the real herdr-CLI-backed resolver;
 *   injectable for tests.
 * @param dispatcherTabAnchorResolver Per-prefix Dispatcher tab-anchor
 *   resolver (C1, WL-0MTRQT482001SNXC). Defaults to the real herdr-CLI-backed
 *   resolver; injectable for tests. This is the FALLBACK placement path, used
 *   only when no project workspace resolves for the item's root
 *   (WL-0MUR5FUWD00024XN).
 */
export function createDowntimeDeps(
  scriptPath: string,
  assignee: string,
  spawnFn: DowntimeSpawn = defaultDowntimeSpawn,
  anchorResolver: DowntimeWorkerDeps['getDispatcherAnchor'] = defaultDispatcherAnchorResolver,
  runningPanesResolver: NonNullable<DowntimeWorkerDeps['getRunningDowntimePanes']> =
    defaultRunningDowntimePanesResolver,
  projectWorkspaceResolver: DowntimeWorkerDeps['resolveProjectWorkspace'] =
    defaultProjectWorkspaceResolver,
  itemTabAnchorResolver: DowntimeWorkerDeps['getItemTabAnchor'] =
    defaultItemTabAnchorResolver,
  dispatcherTabAnchorResolver: DowntimeWorkerDeps['getDispatcherTabAnchor'] =
    defaultDispatcherTabAnchorResolver,
): DowntimeWorkerDeps {
  // Shared round-robin registry (WL-0MSSRED76008LGB6): one per worklog root
  // (`<cwd>/.worklog/downtime-round-robin.json`), created lazily so each
  // selection re-reads the durable cursor from disk — cross-instance
  // rotation works because the file is the source of truth. Fail-open: a
  // missing/unreadable file degrades to no rotation (cursor 0).
  const registries = new Map<string, RoundRobinRegistry>();
  const registryFor = (cwd: string): RoundRobinRegistry => {
    const worklogDir = join(cwd, '.worklog');
    let registry = registries.get(worklogDir);
    if (!registry) {
      registry = createRoundRobinRegistry({ worklogDir });
      registries.set(worklogDir, registry);
    }
    return registry;
  };
  // Leader-coordination item fetch (parent WL-0MST3OJ8S0001ROL AC4):
  // resolve ONE item by id. `wl show` does not serve the audit timestamp, so
  // for completed/in_review items the audit tier's list query (which DOES
  // enrich auditedAt) is run against the worklog root to attach the
  // freshness signal — otherwise an item with a valid audit could be
  // re-audited on classification alone. Fail-closed: {ok:false} on any wl
  // failure or unparseable output.
  //
  // Cross-root (WL-0MTQ14W7L003II5A): BOTH lookups resolve against the
  // PASSED-IN `cwd` (the offer's own worklog root) via stateless
  // `buildWlArgsForRoot` — never the leader pane's module-level
  // `_worklogDir`. The pre-fix code ignored `cwd` and fired `wl show` at
  // the leader's database, so a foreign offer (AH- in AI_Hell, CG- in
  // Tableau-Card-Engine) produced "Work item not found" → 3 strikes →
  // 60-minute pause with idle slots unused.
  const fetchAuditItemById = async (itemId: string, cwd: string): Promise<DowntimeItemResult> => {
    try {
      const { stdout } = await withTransientRetry(() => getExecFileAsync()(
        'wl',
        buildWlArgsForRoot(cwd, ['show', itemId, '--json']),
        { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
      ));
      const info = parseShowItemOutput(stdout);
      if (info === null) return { ok: false, error: 'show parse error' };
      if (info.status === 'completed' && info.stage === 'in_review') {
        const { stdout: listOut } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgsForRoot(cwd, ['list', '--status', 'completed', '--stage', 'in_review', '--root-only', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const audits = parseAuditCandidatesOutput(listOut);
        if (audits === null) return { ok: false, error: 'audit list parse error' };
        const found = audits.find((a) => a.id === itemId);
        info.auditedAt = found?.auditedAt ?? null;
        info.fingerprint = found?.fingerprint ?? null;
        info.currentFingerprint = found?.currentFingerprint ?? null;
      }
      return { ok: true, info };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
  return {
    // Dispatcher anchor (C0 WL-0MTR01EU7005SYZG): the machine-wide dedicated
    // Dispatcher workspace/pane resolver. Retained ONLY as the AC4 fallback
    // (no resolvable project plugin pane for the item's root,
    // WL-0MU321YK70035AYT) and for scheduled-prompt spawns (no work-item id).
    // Null → dispatch degrades to "no dispatch this cycle". Injected
    // (default = real herdr CLI) so tests can stub it.
    getDispatcherAnchor: anchorResolver,
    // Per-prefix Dispatcher tab (C1, WL-0MTRQT482001SNXC): a FALLBACK worklog
    // placement path, consulted only when `resolveProjectWorkspace` does not
    // resolve a project workspace for the item's root (AC3,
    // WL-0MUR5FUWD00024XN). Resolves/creates the tab labelled with the
    // work-item id prefix (`WL`, `TCE`) inside the machine-wide Dispatcher
    // workspace and anchors the pane to that tab's root pane. A null result
    // fails closed ('anchor-unavailable') — never a legacy fallback. Injected
    // (default = real herdr CLI).
    getDispatcherTabAnchor: dispatcherTabAnchorResolver,
    // Project workspace + item-ID tab (WL-0MU321YK70035AYT): the PRIMARY
    // worklog placement path (AC2, WL-0MUR5FUWD00024XN). When a project
    // plugin pane resolves for the item's root, the pane lands in that
    // project's workspace under the exact work-item id tab; the Dispatcher
    // workspace is not used. Injected (default = real herdr CLI).
    resolveProjectWorkspace: projectWorkspaceResolver,
    getItemTabAnchor: itemTabAnchorResolver,
    // Running-downtime-panes liveness (AC1/AC3, WL-0MTYZXSLN008HZOW): counts
    // live dispatched downtime panes from `herdr pane list` so the
    // running-pane bound is enforced machine-wide (across roots and
    // leader/instance restarts). Injected (default = real herdr CLI) so tests
    // can stub it without a live herdr session.
    getRunningDowntimePanes: runningPanesResolver,
    // Workspace-scoped pane list (`herdr pane list --workspace <id>`): names
    // the pane a scheduled dispatch's fire-and-forget spawn created without
    // depending on herdr's lagging agent detection (WL-0MXBWWW9K007ROBM).
    listWorkspacePanes: (cwd: string, workspaceId: string) =>
      listPanesInWorkspace(cwd, workspaceId, resolveHerdrBin()),
    // Live `Work Items` pane discovery for leader-tick registration reconciliation.
    listWorklistPanes: (cwd: string) => listLiveWorklistPanes(cwd),
    // Herdr list head (WL-0MTK1ILM2009QYB2): canonical ranking via fetcher → smart-selection → grouping.
    // The dispatcher treats this as the single ranking source; remaining safety gates are filters.
    // Callers pass the live sprint-view window (`browseItemCount`, clamped 1–50) so the head
    // equals the rendered worklist (WL-0MUNS8X97007C9H9 AC1). The fallback applies only to a
    // caller that passes no limit; it defaults to the sprint-view default so an unwindowed head
    // is never produced. `fetchNextItems` applies mandatory-always, browseItemCount windowing,
    // and regroupWorkItems grouping — the sole ranking path.
    //
    // DISPATCH-HEAD EFFECT OF BLOCKER PINNING (WL-0MW7YJYS5009H7WC AC10): pinning runs INSIDE
    // fetchNextItems, so the head is the SAME pinned selection the worklist renders. A pinned
    // blocker of a visible blocked item is therefore a dispatch candidate from the list head —
    // deliberate, not incidental: the ordering change is covered by
    // `index.downtime-select.test.ts` ('getHerdrListHead surfaces the pinned blockers of a
    // visible blocked item (AC10)'). Default-view only; stage-filtered reads never pin.
    //
    // ROOT-AWARE (WL-0MVR8GDJ3008WY3Y AC3): `cwd` is the worklog ROOT whose head is
    // read. The read targets `<cwd>/.worklog` explicitly (`--worklog-dir`) so the
    // registered-root sweep ranks a FOREIGN root through the SAME canonical path
    // instead of the leader pane's module-configured database. When `cwd` already
    // resolves to the module root the override is omitted, keeping the leader's own
    // read byte-for-byte unchanged (including the bundle/snapshot cache keys).
    getHerdrListHead: async (cwd: string, limit?: number): Promise<import('./downtime-worker.js').DowntimeHerdrListResult> => {
      try {
        const ownDir = getWorklogDir();
        const rootDir = join(cwd, '.worklog');
        const dirOverride = ownDir === rootDir ? undefined : rootDir;
        const items = await fetchNextItems(limit ?? defaultSettings.browseItemCount, dirOverride);
        return { ok: true, items };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    },
    async getNextItem(stage: DowntimeStage, cwd: string): Promise<DowntimeNextResult> {
      try {
        // buildWlArgs() prepends the tab's resolved --worklog-dir override
        // (WL-0MSI7DQL10016QYX): the downtime worker must select candidates
        // from the SAME worklog root the worklist uses, not the plugin
        // process's own cwd. Without the override the vector is unchanged.
        // A generous batch (-n 10) is fetched so a marker-excluded top
        // candidate does not starve selection of the next one. The bounded
        // timeout (WL-0MSJIPHD0001L1J9) kills a hung wl child so the lookup
        // fails closed to a strike instead of wedging the dispatch task
        // until the pane restarts.
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgs(['next', '--stage', stage, '-n', '10', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const candidates = parseNextCandidatesOutput(stdout, stage);
        if (candidates === null) return { ok: false, error: `${stage} parse error` };
        // Plan/intake dispatched-marker exclusion with change-guard (RCA
        // WL-0MSRBFFLN005W3VT design point 3, RC-2): read the shared rolling
        // dispatch log for THIS worklog root and exclude any candidate the
        // downtime worker already dispatched for its tier (kind plan at
        // intake_complete / kind intake at idea) while the item is still at
        // its dispatched-at stage. A stage advancement releases it (the item
        // leaves the stage filter anyway). Fail-safe: readDowntimeLogEntries
        // never throws — a missing or unreadable log is treated as empty.
        const entries = await readDowntimeLogEntries(cwd);
        const dispatched =
          stage === 'intake_complete'
            ? planDispatchedItemStages(entries)
            : stage === 'idea'
              ? intakeDispatchedItemStages(entries)
              : new Map<string, string>();
        const selected = selectNextCandidate(candidates, dispatched, registryFor(cwd));
        return { ok: true, candidate: selected };
      } catch (err) {
        // Transient wl failure → fail closed to busy: no dispatch, and the
        // worker must NOT treat it as an empty backlog (no cooldown).
        // Capture error details for the three-strike pause log (WL-0MTL4PC0Y005GXTI).
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    // Code-freeze gate (WL-0MSQ0RPQP00636JY): fresh tri-state read of the
    // ship-it marker at `<cwd>/.worklog/code-freeze.json` on EVERY dispatch
    // (never cached). The dispatcher treats 'frozen' and 'ambiguous'
    // (fail-closed) identically: no audit/implement dispatch during a
    // release; plan/intake continue.
    readCodeFreezeStatus: (cwd: string) => readCodeFreezeStatusForRoot(cwd),
    // Host-CPU gate seam (WL-0MVK0UO3Q002TXW6 AC1/AC2): `/proc/stat` delta
    // utilisation with a 1-min load-average fallback, read fresh on every
    // dispatch tick. Fail-open: an unreadable/unparseable `/proc` resolves
    // `{ ok: false }` (via the sampler), so the gate never blocks a tick it
    // cannot evaluate.
    readHostCpu,
    async getNextAuditCandidate(cwd: string): Promise<DowntimeNextResult> {
      try {
        // Audit tier (WL-0MSI8H3HP000K0RG): select the first completed /
        // in_review item WITHOUT a valid audit so the producer-review queue
        // (the release gate) is drained during idle time. --root-only
        // (WL-0MSTLFW14000KPEC): only PARENT items are audit candidates —
        // completed/in_review children (sub-tasks) are never dispatched
        // independently; the producer reviews deliverable units (parents),
        // whose audits cover their children. Derived coverage
        // (WL-0MUBVH8QG0020H9L) is display-only and computed at read time by
        // isCoveredByParent/stageDisplayIcon; it never relaxes this root-only
        // dispatch contract. selectAuditCandidate adds a belt-and-suspenders
        // parentId exclusion so a leaking response can never dispatch a
        // child either. Same fail-closed semantics as
        // getNextItem, with the same error channel
        // (WL-0MSLWJ2KP0002SV0): a wl/parse failure resolves {ok:false} — a
        // CLI-error strike — NOT a null that is indistinguishable from a
        // genuinely empty audit tier. The bounded timeout
        // (WL-0MSJIPHD0001L1J9) applies here too.
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgs(['list', '--status', 'completed', '--stage', 'in_review', '--root-only', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const candidates = parseAuditCandidatesOutput(stdout);
        if (candidates === null) return { ok: false, error: `audit parse error` };
        // Dispatched-marker exclusion (WL-0MSLIY8ZR004QUSY): read the shared
        // rolling dispatch log for THIS worklog root (the same <cwd> that
        // recordDispatch writes) and exclude any candidate the downtime
        // worker has already dispatched for /skill:audit unless a fresh
        // audit exists since (the composition lives in selectAuditCandidate).
        // Fail-safe: readDowntimeLogEntries never throws — a missing or
        // unreadable log is treated as empty, so audit-tier dispatch still
        // works on a fresh worklog (a corrupted log cannot silently disable
        // the audit tier).
        const entries = await readDowntimeLogEntries(cwd);
        const dispatchedAuditIds = auditDispatchedItemIds(entries);
        const selected = selectAuditCandidate(candidates, Date.now(), dispatchedAuditIds, registryFor(cwd));
        // Genuinely empty audit tier → ok:true with no candidate (unchanged
        // empty behaviour); a selected item → ok:true with the candidate.
        return selected === null
          ? { ok: true, candidate: null }
          : { ok: true, candidate: toDowntimeCandidate(selected) };
      } catch (err) {
        // Fail-closed: a wl failure yields a CLI-error outcome, never a
        // candidate and never a null that looks like an empty tier — the
        // caller counts it as a strike (WL-0MSLWJ2KP0002SV0).
        // Capture error details for the three-strike pause log (WL-0MTL4PC0Y005GXTI).
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    // Leaf-vs-parent audit scope (parent WL-0MSORQ8Y4004YT63 AC1, child C2
    // WL-0MVV1EZ8G006PSBE): `wl show <id> --children --json` is the only
    // trustworthy signal for whether the audit candidate is a single-session
    // LEAF (1 free slot) or a PARENT whose Phase 2 fans out (all-slots-style
    // gate). Same wl discipline as every other wl-backed seam: per-root
    // targeting (`<cwd>/.worklog`, WL-0MTQ14W7L003II5A — the candidate lives
    // in ITS OWN worklog root), transient retry, and the bounded timeout
    // (WL-0MSJIPHD0001L1J9) that kills a hung wl child. Fail-closed: any
    // untrustworthy result (CLI error, timeout, parse failure, missing /
    // non-array `children`, non-root candidate) resolves `{ok:false}`, which
    // `classifyAuditScope` maps to `'parent'` — the gate can be relaxed only
    // on a positively confirmed leaf, never by an unanswered lookup.
    async getAuditCandidateScope(
      itemId: string,
      cwd: string,
    ): Promise<AuditCandidateScopeResult> {
      try {
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgsForRoot(cwd, ['show', itemId, '--children', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        return parseAuditCandidateScopeOutput(stdout);
      } catch {
        // Fail-closed: an unanswerable lookup is never a leaf.
        return { ok: false };
      }
    },
    async getActiveAudit(
      this: DowntimeWorkerDeps,
      cwd: string,
    ): Promise<DowntimeActiveAuditResult> {
      try {
        // Proxy-derived audit admission (WL-0MWAMSDNW000SL0E, WL-0MWAMSK9H005BOHD,
        // parent AC1/AC2/AC3): the audit tier's capacity decision is the proxy's
        // shared local resource, NOT the per-host `budget.json` `maxAudit` cap.
        // The proxy owns the audit budget and the live audit-lease registry, so
        // two ContextHub hosts can no longer each believe they are under their
        // own cap while contending for the single local llama-server GPU
        // (2026-11-03 incident).
        //
        // The pre-check maps the availability read through the SAME helper
        // (`decideAuditAvailability`) that `admitHostDispatch` uses, so a
        // refusal before selection and a refusal at admission agree and quote
        // the SAME token (parent AC2). `readAuditBudgetState` is deliberately
        // NOT called on this path.
        //
        // Fail closed on every non-`ok` outcome (AC3): `endpoint-absent` /
        // `unreachable` / `unparsable` stops audit dispatch with the named
        // `audit-budget-unknown` reason and the failing exchange (`detail`)
        // rather than silently reverting to the per-host cap. A missing seam
        // fails closed too, never open.
        //
        // ONE-RELEASE legacy escape hatch (parent AC3): `HERDR_AUDIT_LOCAL_BUDGET=1`
        // restores the pre-change `budget.json` + local-ledger decision for the
        // audit tier and never consults the proxy.
        //
        // The proxy observation (when taken) is carried out of this block on
        // every return (WL-0MWJE9IEH001R3P1): the dispatch attempt threads it
        // into admission so ONE read answers the whole attempt.
        let proxyAvailability: AuditAvailabilityOutcome | undefined;
        // ONE pane-list subprocess per `getActiveAudit` call
        // (WL-0MXMH6G3N008JNCU AC6): the divergence evidence and the legacy
        // repair read the SAME `hostBudgetLivePanes(...)` projection the
        // dispatch-admission path counts against, memoised here so neither can
        // pay for a second `herdr pane list`. It is still read LAZILY — the
        // admitting pre-check (which runs once per audit candidate) never
        // touches it; only the refusing/repair paths do.
        let livePaneRead: HostBudgetLivePanesResult | undefined;
        const readLivePanes = async (): Promise<HostBudgetLivePanesResult> => {
          livePaneRead ??= await hostBudgetLivePanes(runningPanesResolver, cwd);
          return livePaneRead;
        };
        if (isLegacyAuditBudgetEnabled()) {
          const coordinationDir = getMachineCoordinationDir();
          if (coordinationDir !== null) {
            // Cheap read first: the ledger + cap only, NO pane-list subprocess
            // (the dispatch loop runs this check once per audit candidate). A
            // pane list is read only on the rare unreadable-ledger path, to
            // self-heal.
            let state = readAuditBudgetState({ dir: coordinationDir, root: cwd });
            if (state.reason === 'host-budget-unknown') {
              // Repair only when the pane read SUCCEEDED; a failed read is
              // UNKNOWN and must not rewrite the corrupt ledger from nothing
              // (WL-0MW9VQX5T001GCUP AC1c — the audit repair half).
              const livePanes = await readLivePanes();
              state = readAuditBudgetState({
                dir: coordinationDir,
                root: cwd,
                ...(livePanes.ok ? { livePanes: livePanes.panes } : {}),
              });
            }
            if (state.atCap) {
              // Legacy host-wide budget refusal: an audit is already in flight
              // (dispatched by this or another instance/project), or the tier
              // is disabled/unreadable. Report with the legacy host-wide source
              // so the worker logs the legacy reason token specifically.
              return {
                ok: true,
                active: true,
                source: 'host-wide',
                ...(state.reason !== undefined ? { reason: state.reason } : {}),
                budget: { live: state.live, max: state.max },
              };
            }
          }
        } else {
          const outcome =
            this.readAuditAvailability === undefined
              ? undefined
              : await this.readAuditAvailability();
          // ONE observation per gate evaluation (WL-0MWJE9IEH001R3P1 AC1):
          // the SAME typed outcome is reported on every proxy return, so the
          // dispatch attempt can thread it into admission instead of paying a
          // second proxy GET that could race this one.
          proxyAvailability = outcome;
          const decision = decideAuditAvailability(outcome);
          // Leaked-slot detector (WL-0MX1V0KT00086GWB AC1): observed on EVERY
          // gate evaluation, so a recovery (the proxy stops reporting a live
          // audit, or serves a genuinely live lease) clears the persisted
          // episode clock even when the tier then waits for a candidate. The
          // local ledger is read only when the proxy refuses — the only case
          // in which the leak shape can exist — so an admitting pre-check pays
          // no ledger read for evidence it cannot use.
          const availability =
            outcome !== undefined && outcome.status === 'ok' ? outcome.availability : undefined;
          // AC6: the SAME pane projection admission counts against, read
          // LAZILY — only the refusing path needs local evidence, so the
          // admitting pre-check (once per audit candidate) pays nothing. An
          // UNKNOWN read (a failed pane list) passes NO projection, which
          // degrades the evidence to the freshness rule — never to "no
          // panes".
          const paneRead = decision.active ? await readLivePanes() : undefined;
          const localEvidence =
            paneRead === undefined
              ? null
              : readAuditLocalEvidence(
                  paneRead.ok ? { livePanes: paneRead.panes, root: cwd } : { root: cwd },
                );
          const coordinationDir = getMachineCoordinationDir();
          const leak = observeAuditLeak(
            coordinationDir,
            availability,
            localEvidence,
            Date.now(),
            resolveAuditLeakGraceWindowMs(),
          );
          if (decision.active) {
            // AC2 inverse divergence: the proxy REFUSES while the local ledger
            // is below its cap. Admission will not run (the tier is skipped
            // before selection), so the pre-check records the evidence here.
            // The forward case (proxy admits / local at cap) is logged by
            // admission when the candidate is actually dispatched, so the
            // two cannot double-log.
            const divergence = detectAuditDivergence(outcome, localEvidence, decision);
            // A proxy/live-local-empty disagreement only counts as a leak
            // after the documented grace window, and the enriched entry is
            // written ONCE per episode (no per-admission flooding). A
            // genuinely live lease (expiry in the future) keeps it silent.
            if (divergence !== null && shouldEmitAuditLeakEntry(leak)) {
              appendAuditBudgetLogEntry(cwd, {
                event: 'divergence',
                reason: AUDIT_BUDGET_DIVERGENCE_REASON,
                divergence: withAuditLeakEvidence(divergence, leak),
              });
            }
            // Bounded, idempotent self-heal (WL-0MX1V0QWV001ZOMY AC2/AC3):
            // once the persisted episode clock is past the grace window and no
            // heal/escalation has been attempted yet, release the SAME still-
            // served stale lease via the shared DELETE verb. It NEVER admits a
            // dispatch — the refusal below is unchanged — and a genuinely live
            // lease (future expiry) is skipped (AC4). The tick's own pre-check
            // read IS the fresh proxy audit-count observation that confirms the
            // stale lease is still served, so no second GET is paid (the
            // single-read contract for one audit attempt).
            if (leak !== null && leak.leaking && !leak.healAttempted) {
              const heal = await performAuditLeakHeal(leak, {
                reQuery: async () => outcome,
                ...(this.auditLeaseClient !== undefined
                  ? {
                      release: (sessionId: string) =>
                        this.auditLeaseClient!.release(sessionId),
                    }
                  : {}),
              });
              if (heal.outcome === 'healed' || heal.outcome === 'escalated') {
                // Persist the attempt BEFORE emitting, so a crash between the
                // release and the marker write cannot release twice.
                markAuditLeakHealAttempt(coordinationDir, leak);
                if (heal.outcome === 'healed') {
                  appendAuditBudgetLogEntry(cwd, {
                    event: 'leak-healed',
                    reason: AUDIT_BUDGET_LEAK_HEALED_REASON,
                    itemIds: heal.itemIds,
                  });
                } else {
                  appendAuditBudgetLogEntry(cwd, {
                    event: 'leak-escalated',
                    reason: AUDIT_BUDGET_LEAK_ESCALATED_REASON,
                    detail: heal.reason,
                    itemIds: heal.itemIds,
                  });
                }
              }
            }
            // The pre-check refusal names its cooldown (WL-0MWJE9N7L001V6XI):
            // derived from the held lease's `expiresAt` in the SAME availability
            // observation admission would have seen. A refused availability
            // still never acquires a lease, so nothing is churned; a payload
            // without a usable lease leaves the field absent rather than
            // inventing a deferral.
            const retryAfterS = deriveAuditRetryAfterS(availability);
            return {
              ok: true,
              active: true,
              source: 'proxy',
              ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
              ...(decision.budget !== undefined ? { budget: decision.budget } : {}),
              ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
              ...(retryAfterS !== undefined ? { retryAfterS } : {}),
              ...(proxyAvailability !== undefined ? { availability: proxyAvailability } : {}),
            };
          }
        }
        // Active-audit single-flight (WL-0MT3PHW4I002SNOV): does any
        // non-stale kind=audit dispatch marker map to an item still
        // `in_progress`? Dispatch-log-first (per plan decision Q2): read the
        // shared rolling dispatch log — the cross-instance source of truth
        // (an audit dispatched by ANY instance, leader or not, is seen
        // here) — and keep only markers within the 2h stale window
        // (DOWNTIME_AUDIT_STALE_WINDOW_MS). A marker older than the window
        // is treated as stale (the audit pane may have crashed without
        // updating the work item) and ignored. Fail-safe: readDowntimeLog
        // Entries never throws — a missing or unreadable log is empty, so
        // a fresh worklog never reports a phantom active audit.
        const entries = await readDowntimeLogEntries(cwd);
        const auditCandidateIds = recentAuditDispatchedItemIds(
          entries,
          DOWNTIME_AUDIT_STALE_WINDOW_MS,
        );
        if (auditCandidateIds.size === 0) {
          // Cheap fast-path: no non-stale audit markers → no active audit.
          return {
            ok: true,
            active: false,
            source: 'proxy',
            ...(proxyAvailability !== undefined ? { availability: proxyAvailability } : {}),
          };
        }
        // Intersect with the worklog's in_progress items: a marker only
        // counts as an ACTIVE audit while its item is still in_progress
        // (dispatched but not yet completed/reviewed — the audit pane
        // transitions the item when it finishes). The bounded timeout
        // (WL-0MSJIPHD0001L1J9) kills a hung wl child.
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgs(['list', '--status', 'in_progress', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const inProgress = parseInProgressOutput(stdout);
        if (inProgress === null) {
          // Unparseable query → the check cannot complete → fail-open.
          return { ok: false, error: 'in_progress parse error' } as const;
        }
        const active = [...auditCandidateIds].some((id) => inProgress.has(id));
        return {
          ok: true,
          active,
          source: 'per-worklog',
          ...(proxyAvailability !== undefined ? { availability: proxyAvailability } : {}),
        };
      } catch (err) {
        // Fail-open: a wl failure yields {ok:false} — the dispatcher skips
        // the audit tier and falls through to the next tier; dispatch is
        // never blocked by an unanswerable check (fail-safe).
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async getReviewQueueCount(cwd: string): Promise<number | null> {
      // Review-queue depth gate (WL-0MT2UQWOR007CYY9): count completed/in_review
      // root items via `wl list --status completed --stage in_review
      // --root-only --json`. Bounded by DOWNTIME_WL_TIMEOUT_MS so a hung wl
      // child fails closed (gate active → only critical implements). A
      // failure or unparseable output resolves to null (gate active),
      // consistent with the code-freeze "ambiguous ⇒ frozen" convention.
      //
      // Per-root targeting (WL-0MTTSWC1X005P4VD): the coordination leader
      // applies the gate to EACH offer's OWN worklog root — the count must
      // resolve against `cwd`'s database (stateless buildWlArgsForRoot), the
      // same convention as fetchItem, never the leader pane's module override.
      try {
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgsForRoot(cwd, [
            'list',
            '--status',
            'completed',
            '--stage',
            'in_review',
            '--root-only',
            '--json',
          ]),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const items = extractItems(extractJson(stdout));
        return items.length;
      } catch {
        // Fail-closed: a wl error means the gate is active (only critical
        // implements remain eligible).
        return null;
      }
    },
    async getNextImplementCandidate(cwd: string): Promise<DowntimeCandidate | null> {
      try {
        // Implement tier (WL-0MSMAYPQP001FLR6): select the highest-priority
        // open plan_complete item with risk ≤ Medium / effort ≤ Medium. The wl
        // next server-side at-most filters (--risk medium --effort medium,
        // delivered by WL-0MSMAIP5F003WAGG) do the heavy lifting; a
        // generous batch (-n 10) is fetched so completed epics (which wl
        // next keeps under a stage filter) can be filtered out client-side
        // without starving selection. The bounded timeout
        // (WL-0MSJIPHD0001L1J9) kills a hung wl child. Fail-closed: a wl
        // failure yields no candidate (no dispatch) and never short-circuits
        // the plan/intake fallback (AC6).
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgs([
            'next',
            '--stage',
            'plan_complete',
            '--risk',
            'medium',
            '--effort',
            'medium',
            '-n',
            '10',
            '--json',
          ]),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const candidates = parseImplementCandidatesOutput(stdout);
        if (candidates === null) return null;
        // Dispatched-marker exclusion (AC6): read the shared rolling
        // dispatch log for THIS worklog root and exclude any candidate the
        // downtime worker has already dispatched for /skill:implement
        // (kind implement markers). Fail-safe: readDowntimeLogEntries never
        // throws — a missing or unreadable log is treated as empty, so
        // implement-tier dispatch still works on a fresh worklog.
        const entries = await readDowntimeLogEntries(cwd);
        const dispatchedImplementIds = implementDispatchedItemIds(entries);
        const selected = selectImplementCandidate(candidates, dispatchedImplementIds, registryFor(cwd));
        return selected === null ? null : toImplementCandidate(selected);
      } catch {
        // Fail-closed: a wl failure yields no candidate (no dispatch).
        return null;
      }
    },
    async getNextCriticalCandidate(cwd: string): Promise<DowntimeNextResult> {
      try {
        // Critical-first tier (WL-0MT3FM8VA005XBHE): enumerate open
        // critical items across ALL stages via `wl list --priority critical
        // --status open -n 10 --json`. Unlike `wl next --stage X` (which
        // excludes dependency-blocked items by default), `wl list` returns
        // blocked critical items too — the looked-up candidate may be
        // dependency-blocked, and the frontier resolution (F3) decides the
        // dispatch target if it is. A generous batch (-n 10) is fetched so
        // a change-guard-excluded top candidate does not starve selection
        // of the next one. The bounded timeout (WL-0MSJIPHD0001L1J9) kills
        // a hung wl child so the lookup fails closed to a strike instead
        // of wedging the dispatch task.
        const { stdout } = await withTransientRetry(() => getExecFileAsync()(
          'wl',
          buildWlArgs(['list', '--priority', 'critical', '--status', 'open', '-n', '10', '--json']),
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        ));
        const candidates = parseCriticalCandidatesOutput(stdout);
        if (candidates === null) return { ok: false, error: `critical parse error` };
        // Dispatched-marker change-guard (WL-0MSRBFFLN005W3VT design point
        // 3 semantics): read the shared rolling dispatch log for THIS
        // worklog root and exclude any critical item the downtime worker
        // has already dispatched for its stage-appropriate skill (kind
        // intake/plan/implement markers) while the item is still at its
        // dispatched-at stage; a stage advancement releases it. Fail-safe:
        // readDowntimeLogEntries never throws — a missing or unreadable
        // log is treated as empty.
        const entries = await readDowntimeLogEntries(cwd);
        // Any dispatched kind (intake/plan/implement) guards the critical
        // item while it is still at its dispatched-at stage.
        const dispatched = new Map<string, string>();
        for (const kind of ['intake', 'plan', 'implement'] as const) {
          for (const [id, stageAt] of dispatchedItemStages(entries, kind)) {
            dispatched.set(id, stageAt);
          }
        }
        const selected = selectCriticalCandidate(candidates, dispatched, registryFor(cwd));
        if (selected === null) return { ok: true, candidate: null };
        // Dependency-frontier resolution (F3, decision Q3): when the
        // selected critical candidate is dependency-blocked, the dispatch
        // target is the NEAREST OPEN blocker (with the blocker's own
        // stage-appropriate skill). The lookup returns that frontier
        // blocker — the same contract the dispatch tier already consumes
        // (like getNextItem returns a wl next candidate).
        const frontier = await resolveDependencyFrontier(selected, (itemId) =>
          fetchCriticalBlockers(cwd, itemId),
        );
        if (frontier === null) {
          // Chain bottomed in closed / non-dispatchable items (or a
          // cycle): no critical dispatch this tick — fall through to the
          // normal tier order. A wl failure NEVER lands here: the fetcher
          // throws and the catch below fails closed to a strike.
          return { ok: true, candidate: null };
        }
        return {
          ok: true,
          candidate: {
            id: frontier.id,
            title: frontier.title,
            // The frontier blocker's WORKLOG stage (idea / intake_complete
            // / plan_complete) rides on the field the tier maps through
            // `criticalSkillKind` — the blocker is dispatched with ITS
            // stage-appropriate skill (Q3).
            stage: frontier.stage as DowntimeStage,
          },
        };
      } catch (err) {
        // Fail-closed: a wl failure yields a CLI-error outcome, never a
        // candidate and never a null that looks like an empty tier — the
        // caller counts it as a strike. Capture error for pause log.
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    // Dependency-frontier blocker lookup for the Herdr-head dispatch/offer
    // paths (F2, WL-0MWWMPBL8003X59M): the SAME `wl dep list` seam the legacy
    // critical tier uses, so the head paths can resolve a dependency-blocked
    // critical item to its nearest open blocker (or nothing) without a second
    // worklog query surface.
    fetchCriticalBlockers,
    // Leader-coordination item fetch (parent WL-0MST3OJ8S0001ROL AC4):
    // resolve ONE item by id for the leader's per-entry tier
    // classification. `wl show` does not serve the audit timestamp, so for
    // completed/in_review items the audit tier's list query (which DOES
    // enrich auditedAt) is run against the entry's worklog root to attach
    // the freshness signal — otherwise an item with a valid audit could
    // be re-audited on classification alone. Fail-closed: {ok:false} on
    // any wl failure or unparseable output — the coordinator treats it as
    // a strike (never a silent skip).
    async fetchItem(itemId: string, cwd: string): Promise<DowntimeItemResult> {
      return fetchAuditItemById(itemId, cwd);
    },
    // Interim freshness re-check (WL-0MT8KSTOE00871E7): fetch the item and
    // check isAuditFresh to detect whether a valid audit was recorded in the
    // interim between candidate selection and dispatch.
    async hasFreshAudit(itemId: string, cwd: string): Promise<boolean> {
      try {
        const result = await fetchAuditItemById(itemId, cwd);
        if (!result.ok || !result.info) return false;
        return isAuditFresh(result.info.auditedAt, result.info.updatedAt);
      } catch {
        // Fail-closed: on any error, treat as "not fresh" (dispatch proceeds).
        return false;
      }
    },
    // Scheduled-prompts tier (WL-0MSS1Q5ER007QDKX): read the project-local
    // SCHEDULE at <cwd>/.worklog/scheduled-prompts.json plus the ignored RUN
    // DATA at <cwd>/.worklog/scheduled-prompts.state.json and select the first
    // DUE entry in config order (WL-0MYA3QORU00430W0). First-run migration:
    // legacy `lastTriggeredAt` values in the tracked schedule are seeded into
    // the state file (writing only the state file) before selection. Fail-closed:
    // an absent or malformed config, or an ABSENT or malformed state, resolves
    // null (logged error) — no scheduled dispatch and the existing tiers are
    // unaffected; `wl init` provisions the schedule and the empty state file
    // (AC2). Missing run data never dispatches.
    async getDueScheduledPrompt(cwd: string): Promise<ScheduledPrompt | null> {
      // The loader's logger is a dispatcher diagnostic
      // (WL-0MXLS9FW3006IFMN AC1): route it through the bound sink so an
      // unreadable/malformed config never writes to the interactive pane's
      // pty. Absent sink ⇒ the loader's own stderr default (byte-identical).
      const log = sinkFromDeps(this);
      const migration = await migrateScheduledPromptState(cwd, log);
      if (!migration.ok) return null; // fail-closed before any dispatch
      const { entries } = loadScheduledPrompts(cwd, log);
      return getFirstDuePrompt(entries);
    },
    // Scheduled-prompts persist (WL-0MSS1Q5ER007QDKX): atomic tmp+rename
    // write of the prompt's lastTriggeredAt to the ignored RUN-DATA state file
    // AFTER a successful dispatch so a delayed dispatch never fires more often
    // than its frequency (the tracked schedule file is never written). Resolves
    // false on any failure (absent/malformed schedule or state, unknown id, I/O
    // error) — the dispatcher ABORTS the spawn (an unrecorded dispatch never
    // runs) and the entry stays due for the next idle slot (AC4). Never throws.
    async recordScheduledPromptTrigger(cwd: string, promptId: string, at: string): Promise<boolean> {
      return updateScheduledPromptLastTriggered(cwd, promptId, at);
    },
    async claimItem(
      itemId: string,
      expected: DowntimeClaimExpected,
      cwd?: string,
      migrateStage?: string,
      kind?: DowntimeSkillKind,
    ): Promise<DowntimeClaimResult> {
      // CAS claim (RCA WL-0MSRBFFLN005W3VT design point 1): the transition
      // only applies while the item is still in the state the tier selected
      // it in — exactly one concurrent pane wins. A stale result (another
      // pane claimed first) or any other claim failure ABORTS the dispatch
      // (no pane, no marker, no success record) and is never silently
      // discarded (WL-0MSLWJ310000ND0X absorbed): the outcome reason
      // ('claim-failed' / 'wl-error') is the durable observable, and the
      // failure detail goes to the dispatcher DIAGNOSTIC SINK
      // (WL-0MXLS9FW3006IFMN AC1) — in the interactive TUI that is the bounded
      // `downtime-console.log`, so a `wl` error blob can never corrupt the
      // rendered worklist frame; standalone/CLI keeps the stderr default. The
      // body is collapsed to one bounded line (AC3) because a raw
      // pretty-printed JSON error would otherwise span lines.
      //
      // Cross-root (WL-0MTQ14W7L003II5A): `cwd` is the offer's worklog root
      // — the coordination leader claims offers in the offering instance's
      // OWN database. Without it the update fired at the leader's database
      // and a dispatchable foreign offer struck at claim time (the same
      // wrong-root failure as the fetch). Undefined → legacy behavior.
      // Retired-stage migration (WL-0MTYL7DX9000MZOH): `migrateStage`
      // advances a retired `in_progress`-stage item to the tier's target
      // stage atomically with the claim (see claimWorkItem).
      //
      // Skill-derived claim (WL-0MXL32NYG009SOTL): the dispatcher names the
      // skill it started (`Implement (D)`, `Audit (D)`, …) instead of the
      // opaque legacy literal, so the worklist shows WHAT is running. A caller
      // with no tier (tests, scheduled prompts) keeps the legacy `assignee`.
      const claimAssignee = kind === undefined ? assignee : dispatcherClaimFor(kind);
      const result = await claimWorkItem(itemId, claimAssignee, expected, cwd, migrateStage);
      if (result.success) return { ok: true };
      sinkFromDeps(this)(
        singleLineDiagnostic(
          `Downtime claim failed for ${itemId}: ` +
            `${result.error ?? 'unknown error'}` +
            `${result.stale ? ' (another pane won the claim race — dispatch aborted)' : ''}`,
        ),
      );
      return result.stale
        ? { ok: false, reason: 'stale', error: result.error }
        : { ok: false, reason: 'error', error: result.error ?? 'claim failed' };
    },
    async spawnAgentPane(
      prompt: string,
      opts: {
        model: string;
        cwd: string;
        paneName?: string;
        itemTitle?: string;
        itemId?: string;
        anchorId?: string;
        priority?: string | null;
        reservationTicketId?: string;
        /** Per-turn locality preference forwarded to the pane (C4-AC1). */
        localPreference?: LocalPreference;
      },
    ): Promise<DowntimeSpawnResult> {
      const kind = skillKindFromPrompt(prompt);
      return spawnDowntimePane(
        scriptPath,
        buildDowntimePaneArgs(kind, prompt, opts),
        {
          cwd: opts.cwd,
          priority: opts.priority,
          // Granted reservation ticket (slice C2 AC1): forwarded into the
          // pane process env beside the `--reservation-ticket` arg.
          ...(opts.reservationTicketId !== undefined
            ? { reservationTicketId: opts.reservationTicketId }
            : {}),
        },
        spawnFn,
      );
    },
    // Claim-attempt evidence (SA-0MXQ493DA006RB9E AC2): persisted immediately
    // after a successful CAS claim so a claim without a dispatch record is
    // mechanically detectable by the sweep.
    async recordClaimAttempt(event: DowntimeClaimAttemptEvent): Promise<boolean> {
      return recordClaimAttemptEvidence(event);
    },
    // Stranded-claim sweep seams (SA-0MXQ493DA006RB9E AC4): list every item
    // carrying a dispatcher-family claim across the family's assignee values
    // (fail-closed null on any wl failure), and the local claim-lock probe.
    async listDispatcherClaimItems(cwd: string): Promise<DispatcherClaimItem[] | null> {
      try {
        const byId = new Map<string, DispatcherClaimItem>();
        const assignees = [DISPATCHER_ASSIGNEE, ...Object.values(dispatcherClaimAssignees)];
        for (const assignee of assignees) {
          const { stdout } = await withTransientRetry(() => getExecFileAsync()(
            'wl',
            buildWlArgsForRoot(cwd, ['list', '--assignee', assignee, '--json']),
            { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
          ));
          const payload = extractJson(stdout) as { workItems?: unknown } | unknown[] | null;
          const raw = Array.isArray(payload) ? payload : payload?.workItems;
          if (!Array.isArray(raw)) return null;
          for (const entry of raw) {
            if (typeof entry !== 'object' || entry === null) continue;
            const wrapped = entry as { workItem?: unknown };
            const o = (typeof wrapped.workItem === 'object' && wrapped.workItem !== null
              ? wrapped.workItem
              : entry) as Record<string, unknown>;
            const id = typeof o.id === 'string' ? o.id : '';
            const observed = typeof o.assignee === 'string' ? o.assignee : '';
            if (id.length === 0 || !isDispatcherAssignee(observed) || byId.has(id)) continue;
            byId.set(id, {
              id,
              ...(typeof o.title === 'string' ? { title: o.title } : {}),
              ...(typeof o.status === 'string' ? { status: o.status } : {}),
              ...(typeof o.stage === 'string' ? { stage: o.stage } : {}),
              assignee: observed,
            });
          }
        }
        return [...byId.values()];
      } catch {
        return null;
      }
    },
    async hasLiveClaimHolder(itemIds: string[], cwd: string) {
      return probeClaimHolders(itemIds, { worklogDir: join(cwd, '.worklog') });
    },
    async recordDispatch(event: DowntimeDispatchEvent): Promise<boolean> {
      // 1. Durable trail: a comment on the item itself (survives wl sync).
      // The comment lands on the item in ITS OWN project's DB — targeted at
      // `event.cwd` (the dispatch root) via stateless buildWlArgsForRoot
      // (WL-0MTQ14W7L003II5A). The pre-fix code resolved via the module
      // override, so a coordination leader's foreign dispatch (cwd = the
      // offer's root ≠ the leader pane's root) commented the WRONG database
      // — the comment failed silently on a foreign prefix and the durable
      // item trail was lost. A comment failure is tolerated — the comment is
      // the durable cross-machine trail, not the marker. Scheduled-prompt
      // dispatches (noItemComment, AC4) have no work item — the comment is
      // skipped entirely (there is no item to comment on).
      if (!event.noItemComment) {
        try {
          await getExecFileAsync()(
            'wl',
            buildWlArgsForRoot(event.cwd, [
              'comment',
              'add',
              event.itemId,
              '--comment',
              buildDowntimeDispatchComment(event.itemId, event.kind, event.dispatchedAt),
              '--author',
              'herdr-downtime',
              '--json',
            ]),
            { timeout: 5000 },
          );
        } catch {
          // fail-closed: audit logging must never crash the worker
        }
      }
      // 2. Rolling local log (bounded JSONL under <cwd>/.worklog) — the
      // dispatched MARKER. Written BEFORE the pane spawns (RCA design point
      // 2): a write failure resolves false so the dispatcher aborts rather
      // than dispatching an unmarked item.
      try {
        await appendDowntimeLogEntry(event.cwd, JSON.stringify(event));
      } catch {
        // fail-closed: the marker could not be written → abort the dispatch
        return false;
      }
      // 3. Host-wide audit serialisation is RETIRED (WL-0MVXY0XPF006YUHA F2
      // AC2) and its marker surface is DELETED (WL-0MWF34IEP00221NU AC5): the
      // machine-scoped dispatch-budget ledger is the audit-tier authority,
      // reserved in the claim→marker→spawn choke point. Nothing reads, writes
      // or removes a legacy `active-audit` file any more.
      return true;
    },
    async recordError(event: DowntimeErrorEvent): Promise<void> {
      // Persistent CLI-error trail (three-strike rule): rolling JSONL log
      // under <cwd>/.worklog — the same bounded log as dispatch audit
      // entries (WL-0MSGPI4AR000YOK8). Fail-closed: never crash the worker.
      try {
        await appendDowntimeLogEntry(event.cwd, JSON.stringify(event));
      } catch {
        // fail-closed
      }
    },
    async recordDispatchFailure(event: DowntimeDispatchFailureEvent): Promise<void> {
      // Spawn-failure trace (WL-0MSLWJ3I70031Z8U AC2): append an
      // outcome:'spawn-failed' entry with the error/exit details to the
      // rolling dispatch log, so the log distinguishes "attempted" (failed
      // spawn) from "opened" (success marker) and never claims success for
      // a pane that never appeared. The trace is a durable record but NOT an
      // exclusion marker: the dispatched-marker readers skip spawn-failed
      // entries (WL-0MT32F908002YFFA AC2), so the item becomes re-eligible
      // once its rolled-back claim lands it back in a selectable state.
      // Fail-closed: never crash the worker.
      try {
        await appendDowntimeLogEntry(
          event.cwd,
          JSON.stringify({ ...event, outcome: 'spawn-failed' }),
        );
      } catch {
        // fail-closed: audit logging must never crash the worker
      }
      // Host-wide audit serialisation is RETIRED (WL-0MVXY0XPF006YUHA F2
      // AC2) and its marker surface is DELETED (WL-0MWF34IEP00221NU AC5): a
      // failed audit spawn releases the machine-scoped LEDGER entry in the
      // claim pipeline's spawn-failure path (`releaseHostBudgetForFailure`).
    },
    async recordDispatchEnrichment(event: DowntimeDispatchEnrichmentEvent): Promise<void> {
      // Post-spawn enrichment (WL-0MUBVL251006JAQ0 / F6): append a second
      // rolling-log entry recording the resolved pane id, copying the marker
      // fields so the dispatched-marker readers see an unchanged marker. A
      // write failure is swallowed (fail-open) — the success marker already
      // stands; enrichment must never block or un-mark a dispatch.
      try {
        const { noItemComment: _omit, ...rest } = event;
        await appendDowntimeLogEntry(event.cwd, JSON.stringify(rest));
      } catch {
        // fail-open: enrichment logging must never crash the worker
      }
    },
    // Pane-lifecycle item state (WL-0MU308WSF0002JWN): resolve the current
    // state of a dispatched pane's item so the monitor can classify its
    // lifecycle outcome. Reuses the enriched `wl show` fetch (which now also
    // carries the top-level audit verdict). Fail-closed: a wl failure or an
    // unparseable item resolves null (the monitor then takes no action for
    // that pane). Never throws.
    async getItemLifecycleState(itemId: string, cwd: string) {
      try {
        const result = await fetchAuditItemById(itemId, cwd);
        if (!result.ok || !result.info) return null;
        const info = result.info;
        return {
          id: info.id,
          title: info.title,
          status: info.status,
          stage: info.stage,
          risk: info.risk,
          effort: info.effort,
          auditedAt: info.auditedAt,
          auditResult: info.auditResult,
          needsProducerReview: info.needsProducerReview,
        };
      } catch {
        return null; // fail-closed: an unreadable item is never acted upon
      }
    },
    // Close a dispatched pane (WL-0MU308WSF0002JWN): `herdr pane close
    // <paneId>`. Fail-closed: any herdr failure resolves false and the
    // monitor still records the lifecycle outcome with `closed:false`.
    //
    // Safety (WL-0MU4US5MP001JFEN AC7): when the dispatch context is
    // supplied, verify the LIVE pane's label is a downtime pane whose
    // item-id suffix matches THIS dispatch BEFORE closing — a stale entry
    // must never close an unrelated/operator pane whose pane id collides.
    async closePane(
      paneId: string,
      _cwd: string,
      expected?: { itemId: string; kind: string },
    ): Promise<boolean> {
      try {
        const herdrBin = resolveHerdrBin();
        if (expected) {
          const { stdout } = await getExecFileAsync()(
            herdrBin,
            ['pane', 'list'],
            { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024 },
          );
          const panes = parseHerdrPaneListOutput(stdout);
          // Only ever close a downtime pane for THIS item (AC7). A missing
          // record (pane already gone) or a mismatched label means we must
          // NOT close (never an unrelated/operator pane id collision).
          if (panes === null || !isSafeDowntimePaneToClose(panes, paneId, expected.itemId)) {
            return false;
          }
        }
        await getExecFileAsync()(
          herdrBin,
          ['pane', 'close', paneId],
          { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS },
        );
        return true;
      } catch {
        return false; // fail-closed: a failed close must never crash the worker
      }
    },
    // Record a pane-close lifecycle entry in the rolling dispatch log
    // (WL-0MU308WSF0002JWN). Fail-closed: `appendPaneCloseLogEntry` never
    // throws.
    //
    // INTENTIONALLY RETAINED FOR REDESIGN (WL-0MWJ7QYX0001KAQX AC1, following
    // the WL-0MWHWH6XL0025YX2 AC2 precedent): this writer is reachable only
    // from the DISABLED pane-lifecycle monitor (`PANE_LIFECYCLE_MONITOR_ENABLED
    // === false`), so it never runs in production. The reaper — the only ACTIVE
    // close path — now owns the single rolling-log pane-close record
    // (`recordPaneCloseEntry` in `runPaneCloseReaper`), together with the
    // host-budget and proxy audit-lease releases, so the record and the
    // releases cannot drift apart. Do NOT re-enable the monitor to use this
    // path; fold any future monitor redesign onto the reaper instead.
    async recordPaneClose(entry, cwd: string): Promise<void> {
      // Host-wide audit serialisation is RETIRED (WL-0MVXY0XPF006YUHA F2
      // AC2) and its marker surface is DELETED (WL-0MWF34IEP00221NU AC5): the
      // audit slot is released by the dispatch-budget ledger release below.
      //
      // Host-wide dispatch budget (WL-0MVXY0YG7009JMHI F3 AC3): a closed pane
      // gives its OWN machine-wide slot back. Since WL-0MWFJD5T4003OM91 the
      // release carries the closed pane id (and its kind), so closing an item's
      // finished `intake`/`plan`/`audit` pane can no longer delete the entry of
      // a still-running `implement` dispatch for the same item. Best-effort: a
      // failed release never blocks the pane-close record, and the ledger's
      // stale reap remains the backstop.
      try {
        releaseHostBudgetDispatch(
          {
            itemId: entry.itemId,
            ...(entry.kind === 'implement' || entry.kind === 'audit'
              ? { kind: entry.kind }
              : {}),
            paneId: entry.paneId,
          },
          { reason: 'pane-close', actor: `herdr:${process.pid}` },
        );
      } catch {
        // fail-safe: a release failure must never crash worker
      }
      // Proxy audit lease (WL-0MWFJH3NW006F5GN AC3): the pane-close terminal
      // path of an AUDIT pane gives the shared GPU back. Idempotent and
      // best-effort — this must never block the pane-close record, and the
      // proxy's own lease expiry remains the backstop. NOTE: this method is
      // reachable only from the DISABLED pane-lifecycle monitor
      // (`PANE_LIFECYCLE_MONITOR_ENABLED = false`); the reaper — the only
      // active auto-close path — releases through its own seam wired in
      // `runPaneCloseReaper` (WL-0MWJ7QONS0052HXX).
      if (entry.kind === 'audit' && typeof this.releaseAuditLease === 'function') {
        try {
          await this.releaseAuditLease(entry.itemId, cwd, { reason: 'pane-close' });
        } catch {
          // fail-safe: a release failure must never crash worker
        }
      }
      await appendPaneCloseLogEntry(cwd, entry);
    },
    // Scheduled pane-close reaper (WL-0MUJL1NAH0042GOS): classify and close
    // settled/abandoned pi panes out-of-process. Fail-closed: the runner
    // never throws (the worker catches anyway); settings gate it upstream.
    async runPaneCloseReaper(
      cwd: string,
      opts: { idleThresholdMinutes: number; ledgerPath?: string },
    ): Promise<void> {
      const herdrBin = resolveHerdrBin();
      const invokingPaneId =
        process.env.HERDR_PANE_ID ?? process.env.HERDR_PANE ?? undefined;
      // AC10 (WL-0MVWEZF4Z004UNYT): after the pane's work window closes the
      // dispatch record gains its OBSERVED local/remote split (from the
      // bounded route log, correlated by ticket/session — never inferred
      // from the ticket). Fail-open: a route-outcome failure never blocks a
      // pane close.
      const deps = createHerdrReaperDeps({
        listPanesRaw: async () => {
          const { stdout } = await getExecFileAsync()(herdrBin, ['pane', 'list'], {
            encoding: 'utf8',
            timeout: DOWNTIME_WL_TIMEOUT_MS,
            maxBuffer: 8 * 1024 * 1024,
          });
          return stdout;
        },
        closePane: async (paneId: string) => {
          try {
            await getExecFileAsync()(herdrBin, ['pane', 'close', paneId], {
              encoding: 'utf8',
              timeout: DOWNTIME_WL_TIMEOUT_MS,
            });
            return true;
          } catch {
            return false; // fail-closed: a failed close is recorded, never thrown
          }
        },
        // AC10: observed-routing-outcome recorder for a closed pane.
        recordDispatchedPaneOutcome: (pane) =>
          observeDispatchedPaneOutcome(cwd, {
            itemId: pane.itemId,
            paneId: pane.id,
            sessionId: pane.sessionId,
            kind: pane.kind,
          }),
        invokingPaneId,
        // Item lookup (parent AC2/AC6): fetch both the producer-review flag
        // and the work-item stage so the close-decision snapshot records the
        // stage. Fail-closed: an unreadable item stays review-blocked.
        getItemInfo: async (itemId: string) => {
          const { stdout } = await getExecFileAsync()(
            'wl',
            ['show', itemId, '--json'],
            { encoding: 'utf8', timeout: DOWNTIME_WL_TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, cwd },
          );
          const parsed = extractJson(stdout) as {
            workItem?: { needsProducerReview?: boolean; stage?: string; title?: string };
          };
          return {
            needsProducerReview: parsed?.workItem?.needsProducerReview === true,
            stage: parsed?.workItem?.stage,
            // Recorded as the pane-close record's `itemTitle`
            // (WL-0MWJ7QYX0001KAQX AC1). Tolerant: absent → pane title.
            title: parsed?.workItem?.title,
          };
        },
        // Live-child probe (parent AC1/AC3): count foreground processes in
        // the pane other than the agent itself via `herdr pane process-info`.
        // Fail-closed: an unreadable/failed lookup yields 0.
        childProcessCount: async (pane) => {
          try {
            const { stdout } = await getExecFileAsync()(
              herdrBin,
              ['pane', 'process-info', '--pane', pane.paneId],
              {
                encoding: 'utf8',
                timeout: DOWNTIME_WL_TIMEOUT_MS,
                maxBuffer: 4 * 1024 * 1024,
                cwd,
              },
            );
            return countSpawnedChildProcesses(parsePaneProcessInfo(stdout));
          } catch {
            return 0; // fail-closed: no evidence of spawned children
          }
        },
        // Recent file-modification probe (parent AC3): scan the pane's
        // workspace for files changed within the activity window. Fail-closed
        // on an unreadable directory.
        hasRecentFileModifications: (pane) =>
          dirHasRecentModifications(pane.foregroundCwd ?? pane.cwd),
        // Host-wide dispatch budget (WL-0MW5KC8J300942EA): a pane the reaper
        // closes gives its machine-wide ledger slot back immediately, and the
        // once-per-run sweep drops CONFIRMED entries whose pane the trusted
        // pane read no longer lists (operator/herdr close, crashed session).
        // Both are best-effort — the reaper wraps them fail-open.
        releasePaneBudget: async (pane) => {
          if (pane.itemId !== '') {
            // Identity is the CLOSED PANE, not the item (WL-0MWFJD5T4003OM91):
            // closing an item's finished `intake`/`plan`/`audit` pane must not
            // delete the entry of a still-running dispatch for the same item.
            // `pane-close` labels it in the audit trail
            // (WL-0MWFJDGXQ001OXP8).
            releaseHostBudgetDispatch(
              {
                itemId: pane.itemId,
                ...(pane.kind === 'implement' || pane.kind === 'audit'
                  ? { kind: pane.kind }
                  : {}),
                paneId: pane.id,
              },
              { reason: 'pane-close', actor: `herdr:${process.pid}` },
            );
          }
        },
        // Proxy audit lease (WL-0MWJ7QONS0052HXX): the reaper is the ONLY
        // active auto-close path — the `recordPaneClose` release above sits
        // behind the DISABLED pane-lifecycle monitor and never runs in
        // production — so a closed audit pane returns its shared GPU lease
        // here, re-deriving the session id from the item id
        // (`auditLeaseSessionId`) exactly as `recordPaneClose` does. Wired
        // only when the worker has the release method; a worker without it
        // keeps the seam absent (legacy callers unchanged, the lease expires
        // on the proxy's own TTL). Best-effort: the reaper wraps it fail-open.
        ...(typeof this.releaseAuditLease === 'function'
          ? {
              releaseAuditLease: async (pane) => {
                if (pane.itemId !== '') {
                  await this.releaseAuditLease!(pane.itemId, cwd, { reason: 'pane-close' });
                }
              },
            }
          : {}),
        sweepBudgetLedger: async (panes) => {
          sweepClosedPanes(panes.map((pane) => ({ paneId: pane.paneId })), {
            actor: `herdr:${process.pid}`,
          });
        },
        // Single close record (WL-0MWJ7QYX0001KAQX AC1): the reaper is the
        // only ACTIVE auto-close path, so it — not the disabled monitor's
        // `recordPaneClose` — writes the rolling-log `entryType:'pane-close'`
        // record that `isNonTerminalCooldownActive` and the recent-dispatch
        // view read. The reaper writes it in the same block as the host-budget
        // and proxy audit-lease releases. Idempotent across runs: the same
        // record is what `readClosedPaneIds` feeds back as
        // `alreadyClosedPaneIds` below. Fail-closed inside
        // `appendPaneCloseLogEntry`; the reaper also wraps it fail-open.
        recordPaneCloseEntry: (entry) => appendPaneCloseLogEntry(cwd, entry),
        // Finished-session budget release (WL-0MWJVY6NR001E0FS): a pane whose
        // Pi session is FINISHED gives its tier slot back even when the close
        // policy leaves the pane OPEN (an `implement` pane is never
        // auto-closed; a terminal-status `audit` pane is caught by the
        // dead-agent guard). The release identity omits `kind`, so the
        // ledger entry's OWN kind keys it — a future capped skill kind is
        // covered with no change here — and the finished PANE id is the
        // ownership proof, so a sibling dispatch for the same item keeps its
        // entry (WL-0MWFJD5T4003OM91). Best-effort: the reaper wraps it
        // fail-open; the close-path release, dead-pane sweep and 2 h stale
        // reap remain as backstops.
        releaseFinishedSessionBudget: async (pane) => {
          if (pane.itemId !== '') {
            releaseHostBudgetDispatch(finishedSessionReleaseIdentity(pane), {
              reason: 'session-finished',
              actor: `herdr:${process.pid}`,
            });
          }
        },
      });
      const result = await runScheduledPaneClose(
        deps,
        {
          paneCloseEnabled: true,
          paneCloseIdleThresholdMinutes: opts.idleThresholdMinutes,
          paneCloseGracePeriodMinutes: settings.paneCloseGracePeriodMinutes,
        },
        {
          ledgerPath: opts.ledgerPath ?? join(cwd, '.worklog', 'pane-close-ledger.jsonl'),
          // Diagnostics route through the dispatcher sink
          // (WL-0MXLS9FW3006IFMN AC1): both the pass's own warnings and the
          // error line below are tick-driven diagnostics, so neither may land
          // on the interactive pane's pty. Absent sink ⇒ stderr default.
          onWarn: (message) => sinkFromDeps(this)(singleLineDiagnostic(message)),
          // Idempotency across runs (WL-0MWJ7QYX0001KAQX AC1): the reaper
          // itself now writes the rolling-log pane-close record, so this read
          // of the SAME single record is a real cross-run guard (it also
          // still carries any historical disabled-monitor entries).
          // `readDowntimeLogEntries` is fail-safe (returns [] on any error).
          alreadyClosedPaneIds: await readClosedPaneIds(cwd),
        },
      );
      if (result.error) {
        sinkFromDeps(this)(singleLineDiagnostic(`Pane-close reaper: ${result.error}`));
      }
    },
    async rollbackClaim(
      itemId: string,
      original: DowntimeClaimExpected,
      cwd: string,
    ): Promise<boolean> {
      // Marker-write / spawn recovery (WL-0MT32F908002YFFA AC1/AC2): reverse
      // a CAS claim whose dispatch never completed — restore the item to its
      // pre-claim status+stage so a future idle period can re-select it.
      // Race-safe (--if-status in_progress) and fail-closed (never throws).
      //
      // Status-neutral audit-tier rollback (WL-0MV85WCJJ0087VMP): the audit
      // claim never flips status/stage, so the rollback must not rewrite
      // them either — it clears only the claiming agent's assignee, guarded
      // by `--if-assignee <agent>`. Every other tier keeps the legacy
      // status/stage restore and ALSO clears this claim's assignee
      // (WL-0MV85WD400091OZ6), so a failed dispatch never leaves a non-empty
      // assignee (a scheduling hold) behind.
      // Claim-identity threading (WL-0MXRJ6TI3007W4YV): the dispatch's
      // rollback carries the ACTUAL claim identity it wrote
      // (`original.assignee` — `Audit (D)`, `Implement (D)`, …), so the
      // guarded clear matches the stored assignee. A caller that carries no
      // claim identity falls back to the configured legacy assignee.
      return rollbackClaimWorkItem(
        itemId,
        { ...original, assignee: original.assignee ?? assignee },
        cwd,
      );
    },
    // ── Host-wide dispatch budget (WL-0MVXY0YG7009JMHI F3) ─────────────
    // Machine-scoped ledger admission for the implement tier (F1's
    // `host-dispatch-budget.ts`, consumed through the admission module). The
    // live pane list comes from the machine-wide `herdr pane list` resolver;
    // `instanceId` is a per-process diagnostic label only (the ledger's
    // single-flight semantics never depend on it). Every seam is best-effort
    // and must never throw into the claim pipeline.
    async admitHostDispatch(
      this: DowntimeWorkerDeps,
      input,
    ) {
      // WL-0MWF34932000SNTX F2: an uncapped kind (or a non-budget kind)
      // admits WITHOUT a reservation and without reading the live pane list —
      // no ledger bookkeeping, no budget refusal token (parent AC2).
      if (!isHostBudgetKind(input.kind)) {
        return { admitted: true, live: 0, max: 0, capped: false };
      }
      if (readBudgetConfig().config[input.kind] === undefined) {
        return { admitted: true, live: 0, max: 0, capped: false };
      }
      const livePanes = await hostBudgetLivePanes(runningPanesResolver, input.cwd);
      // Budget relief (WL-0MWTAD9NV000IVK5): ONE active-cooldown read per
      // admission attempt. `null` (unreadable/corrupt) grants no relief and is
      // named in the evidence; the relay kill switch restores the configured
      // cap without a restart.
      const modelCooldowns = readActiveModelCooldowns();
      const budgetReliefEnabled = loadSettings().downtimeBudgetReliefEnabled !== false;
      const audit = input.kind === 'audit';
      // Proxy-derived audit admission (WL-0MWAMSK9H005BOHD, WL-0MWFJH3NW006F5GN):
      // answer from the SAME availability observation the dispatcher's
      // pre-check made for THIS attempt (WL-0MWJE9IEH001R3P1 AC1/AC2). The
      // caller threads `input.auditAvailability`, so no second proxy GET is
      // issued (the two racing reads this item removes). Only when no
      // pre-check ran (a path without one) does admission take its single
      // fail-closed fallback read. The one-release legacy flag skips the
      // proxy entirely, threaded outcome or not.
      const auditAvailability =
        audit && !isLegacyAuditBudgetEnabled()
          ? (input.auditAvailability ??
            (this.readAuditAvailability === undefined
              ? undefined
              : await this.readAuditAvailability()))
          : undefined;
      // Audit-lease ACQUIRE (WL-0MWFJH3NW006F5GN AC2): the availability read
      // is a PRE-CHECK that can never admit on its own — the admission
      // decision is the proxy's atomic lease. The acquire is attempted ONLY
      // when the pre-check admits (gating on the SAME helper admission uses,
      // so the caller and admission can never disagree), so a refused
      // availability read never churns or leaks a lease. The session id is
      // stable per dispatch attempt (`auditLeaseSessionId(itemId)`), so a
      // retry of this item renews rather than competes.
      let auditLease: AuditLeaseAcquireOutcome | undefined;
      if (
        audit &&
        !isLegacyAuditBudgetEnabled() &&
        this.auditLeaseClient !== undefined &&
        auditAvailability !== undefined
      ) {
        const preCheck = decideAuditAvailability(auditAvailability);
        if (!preCheck.active) {
          auditLease = await this.auditLeaseClient.acquire(auditLeaseSessionId(input.itemId));
        }
      }
      return admitHostBudgetDispatch(
        {
          kind: input.kind,
          itemId: input.itemId,
          instanceId: `herdr:${process.pid}`,
          root: input.cwd,
        },
        {
          // The tri-state is threaded through: on a failed pane read the
          // admission sees `undefined` (UNKNOWN) — freshness counting, never
          // reap, never repair (WL-0MW9VQX5T001GCUP).
          livePanes: livePanes.ok ? livePanes.panes : undefined,
          modelCooldowns,
          budgetReliefEnabled,
          ...(audit
            ? {
                onAuditBudgetEvent: (event: AuditBudgetLogEvent) =>
                  appendAuditBudgetLogEntry(input.cwd, event),
                ...(auditAvailability !== undefined ? { auditAvailability } : {}),
                ...(auditLease !== undefined ? { auditLease } : {}),
              }
            : {}),
        },
      );
    },
    async confirmHostDispatch(itemId, kind, paneId, cwd): Promise<void> {
      if (!isHostBudgetKind(kind)) return;
      try {
        confirmHostBudgetDispatch({
          kind,
          itemId,
          instanceId: `herdr:${process.pid}`,
          root: cwd,
          paneId,
        });
      } catch {
        // best-effort: the pane-close release remains the backstop
      }
    },
    async releaseHostDispatch(itemId, _cwd, release): Promise<void> {
      // Full identity (WL-0MWFJD5T4003OM91): the kind and the attempt token (or
      // the closed pane) restrict the removal to the caller's own entry.
      releaseHostBudgetDispatch(
        {
          itemId,
          ...(release?.kind !== undefined && isHostBudgetKind(release.kind)
            ? { kind: release.kind }
            : {}),
          ...(release?.paneId !== undefined ? { paneId: release.paneId } : {}),
          ...(release?.attemptId !== undefined ? { attemptId: release.attemptId } : {}),
        },
        {
          ...(release?.reason !== undefined ? { reason: release.reason } : {}),
          actor: `herdr:${process.pid}`,
        },
      );
    },
    // Audit lease release (WL-0MWFJH3NW006F5GN AC3): release the proxy lease
    // an ADMITTED audit holds, re-deriving the session id from the item id
    // (`auditLeaseSessionId`) so no state is threaded. Idempotent and
    // best-effort: an unwired client, an unheld session or a throwing release
    // is a non-event.
    //
    // Corrected assumption (WL-0MXMH5WB10025E19, documented by
    // WL-0MXMH6RVU003YZY6): a leaked lease is NO LONGER 'bounded by the
    // proxy's own expiry' as a matter of course — the pane sweep renews a live
    // audit's lease for as long as its pane is up
    // (`downtime-worker.audit-lease-renew.ts`), precisely so a multi-hour audit
    // keeps the proxy's `cap`. Expiry therefore bounds only a crashed/aborted
    // dispatch whose release could not run (the proxy reclaims it one TTL
    // after the last renewal); this terminal path is the only call that ends a
    // healthy audit's lease, and the renewal sweep is the only call that
    // extends it. The real backstops for an unreleased lease are the
    // pane-close reaper's release, the tick reconciliation pass and the
    // bounded leak self-heal/escalation (WL-0MXMH6LZG0060SFY).
    async releaseAuditLease(this: DowntimeWorkerDeps, itemId: string, cwd: string, release): Promise<void> {
      if (this.auditLeaseClient === undefined) return;
      try {
        await this.auditLeaseClient.release(auditLeaseSessionId(itemId));
      } catch {
        // best-effort: a release failure must never change a dispatch outcome
      }
    },
    // Producer-review flag (WL-0MUKYEXMK0033MFK AC3): set
    // `needsProducerReview = true` when an item exhausts its automatic
    // dispatch-attempt budget so it surfaces for human triage. Cross-root
    // (`cwd` is the item's worklog root) and fail-closed (never throws).
    async markNeedsProducerReview(itemId: string, cwd: string): Promise<boolean> {
      return markNeedsProducerReviewWorkItem(itemId, cwd);
    },
    // Stalled-work scan + in-place resume (WL-0MUYMBSA90092QV2): production
    // wiring reuses the machine-wide `herdr pane list` read, the `wl show`
    // fetch and the rolling dispatch log. The scan returns resumable
    // candidates in pane-list order (each carrying its OWN root); the resume
    // prompts/relaunches in place and records an attempt. Both seams are
    // fail-safe — an unreadable scan or a thrown resume degrades to normal
    // dispatch (never a crash, never a duplicate).
    async scanStalledPanes(
      cwd: string,
      opts: StalledScanOptions,
    ): Promise<StalledPaneCandidate[]> {
      return scanStalledPanes(
        {
          listPanes: defaultStalledPanesLister,
          fetchItem: fetchAuditItemById,
          readEntries: readDowntimeLogEntries,
          resolveRoot: defaultStalledPaneRootResolver,
          // Turn-end evidence (WL-0MXKTZHWN003SW8X AC4): the pane's own pi
          // session log decides whether a resume is justified. Without this
          // seam a pane that merely ended its turn to ask the producer a
          // question would be nudged with `continue` once the stall threshold
          // elapsed — the misfire this gate exists for.
          readLastTurn: async (sessionPath) => defaultStalledLastTurnReader(sessionPath),
          // Bounded model-cooldown wake (WL-0MV5639GG00085Q7): the machine-wide
          // signal is read once per scan; a due entry lets the scan offer a
          // cooldown candidate that bypasses the generic stall threshold.
          readStoredModelCooldowns: async () => readStoredModelCooldowns(),
        },
        cwd,
        opts,
      );
    },
    // Long-running pane detection (WL-0MVKNC2N50025HXE AC2): reuses the same
    // machine-wide seams as the stalled scan (pane list, wl show, rolling
    // log, root resolver). Used ONLY to annotate a capacity-starvation signal
    // with the panes holding the local model — observation only, never a
    // resume/close. Fail-safe: the scan resolves [] on any failure.
    async scanLongRunningPanes(
      cwd: string,
      opts: LongRunningScanOptions,
    ): Promise<LongRunningPaneObservation[]> {
      return scanLongRunningPanes(
        {
          listPanes: defaultStalledPanesLister,
          fetchItem: fetchAuditItemById,
          readEntries: readDowntimeLogEntries,
          resolveRoot: defaultStalledPaneRootResolver,
        },
        cwd,
        opts,
      );
    },
    async resumeStalledPane(candidate: StalledPaneCandidate, opts: StalledScanOptions) {
      return resumeStalledPane(
        {
          pane: candidate.pane,
          item: candidate.item,
          cwd: candidate.cwd,
          kind: candidate.kind,
          nonTerminalCooldownMs: opts.nonTerminalCooldownMs,
          thresholdMs: opts.thresholdMs,
          modelCooldown: candidate.modelCooldown,
        },
        {
          promptAgent: defaultStalledResumePromptAgent,
          startAgent: defaultStalledResumeStartAgent,
          readEntries: readDowntimeLogEntries,
          // Re-read the turn end here too (WL-0MXKTZHWN003SW8X): the resume
          // decides, not the scan's snapshot.
          readLastTurn: async (sessionPath) => defaultStalledLastTurnReader(sessionPath),
          recordAttempt: async (root, entry) => {
            await appendDowntimeLogEntry(root, JSON.stringify(entry));
          },
          markNeedsProducerReview: async (itemId, root) =>
            markNeedsProducerReviewWorkItem(itemId, root),
          // Consume the marker on a successful resume so the same pane is
          // not re-woken on the next cycle (WL-0MV5639GG00085Q7).
          clearCooldown: async (paneId) => clearStoredModelCooldown(paneId),
          maxAttempts: opts.maxAttempts,
        },
      );
    },
  };
}

export async function main(): Promise<void> {
  // Check if wl is available
  const wlAvailable = await checkWlAvailable();
  if (!wlAvailable) {
    console.error('');
    console.error('  ⚠ Worklog CLI (wl) not found on PATH');
    console.error('');
    console.error('  The Worklog Herdr plugin requires the `wl` CLI to be installed');
    console.error('  and accessible from the Herdr pane environment.');
    console.error('');
    console.error('  Install it with: npm install -g worklog');
    console.error('  Or ensure it is in your PATH.');
    console.error('');
    process.exit(1);
  }

  // Use HERDR_RESOLVED_CWD when set (passed via --env from open.sh)
  // as the starting directory for worklog discovery. The resolved root
  // is passed to child `wl` processes via --worklog-dir (setWorklogDir),
  // so we do NOT rely on a fragile process.chdir().
  const resolvedCwd = process.env.HERDR_RESOLVED_CWD;
  process.stderr.write(`[worklog-plugin] HERDR_RESOLVED_CWD='${resolvedCwd ?? '(not set)'}'\n`);

  const startDir = resolvedCwd ?? process.cwd();
  let wlRoot = configureWorklogTarget(startDir);
  // Persistent in-pane uninitialised notice (WL-0MVTDEOOA003PLIV /
  // WL-0MW4P52LB009J0DX): when no valid `.worklog/` resolves, the selection
  // list renders this as a persistent error line naming the path and the
  // `wl init` fix, so the pane is never a silent blank list. It is emitted to
  // stderr as well for non-interactive / TUI-unavailable runs (same wording).
  // Kept mutable so the fetcher can clear it once a `wl init` resolves the
  // root on a subsequent refresh, without a plugin restart (AC1).
  let uninitialisedNotice: string | null = wlRoot ? null : uninitializedReport(startDir);
  // Durable background-failure notice (WL-0MXF5H3OE00106SL): a no-pane
  // (`open_pane: false`) dispatch has no pane and no exit status the operator
  // can see, so a failure is recorded here and painted by the worklist as a
  // modal that stays until dismissed — replacing the transient toast that the
  // 2026-12-08 lock-timeout report showed was easy to miss entirely. Mutable so
  // a later dispatch can replace it and dismissal can clear it.
  let backgroundFailureNotice: BackgroundFailureNotice | null = null;
  if (wlRoot) {
    process.stderr.write(`[worklog-plugin] wlRoot resolved: ${wlRoot}\n`);
  } else if (uninitialisedNotice) {
    process.stderr.write(uninitialisedNotice);
  }

  // Load shortcut config: bundled defaults merged with a project-local
  // <worklog-root>/shortcuts.json when present (local wins on chord+view,
  // WL-0MSHUMX5C004NC4O). Loaded AFTER configureWorklogTarget so the
  // resolved wlRoot (when found) is available for local override discovery;
  // without a worklog root the registry is the bundled-only default.
  const shortcutRegistry = loadShortcutConfig(wlRoot);

  // Agent tracker (WL-0MSBQUJQX005RAT9): records which worklist-spawned
  // agent pane is attached to each work item. The state file lives in the
  // project's gitignored .worklog/ directory and is shared across worklist
  // panes/tabs. Fail-open: without a valid worklog root the tracker runs
  // in-memory only (no persistence).
  const agentTracker = new AgentTracker({
    stateFile: wlRoot ? join(wlRoot, '.worklog', AGENT_PANES_FILE) : undefined,
  });

  /**
   * Host-budget prompt bridge (WL-0MVXY0Z93002HKCZ F4): the worklist registers
   * the renderer that paints the over-quota dialog; the agent-dispatch path in
   * `onCommand` awaits `ask()`. With no renderer registered (no TUI) an ask
   * resolves `cancel`, so a dispatch can never silently proceed over quota.
   */
  const hostBudgetPrompt = createHostBudgetPromptHost();

  // Production deps for the selection list's tab-based active marker
  // (WL-0MV1BWETT005GSUJ): an item with an exact-match tab in this workspace
  // is rendered as in-progress even when its worklog status is still `open`.
  // Uses the same `herdr tab list --workspace <id>` lookup as the hydrator.
  const hydratorDeps = createProductionHydratorDeps();
  const hydratorWorkspaceId = process.env.HERDR_WORKSPACE_ID ?? undefined;

  // Event subscriber (WL-0MSHB7DHO004RHBJ): subscribes to herdr window
  // events (pane focus/visibility + agent status) over the herdr socket so
  // the worklist reacts immediately instead of polling. Fail-open: an
  // unreachable socket keeps today's polling cadence (the worklist gates
  // the resume-poll and icon updates behind the events-health flag). The
  // subscriber is constructed here (once per plugin instance) and handed to
  // the worklist, which wires the event callbacks to its internal state and
  // closes it on TUI exit. Initial per-pane subscriptions are synced from
  // the tracker's shared state file when the subscription starts.
  const socketPath = resolveSocketPath();
  const eventSubscriber = socketPath
    ? new HerdrEventSubscriber({
        socketPath,
        callbacks: {},
        trackedPaneIds: agentTracker.snapshot().map((e) => e.paneId),
      })
    : null;

  // Create a fetcher that loads items using the current browseItemCount setting
  // Each call reads from settings so changes take effect on next auto-refresh
  // Smart selection (see fetchNextItems) guarantees all critical,
  // in_review and actively-worked in-progress items are always shown,
  // regardless of the count (WL-0MV6KV22S004NYIU).
  const fetcher = async () => {
    // When no valid .worklog/ exists in the tab directory, do NOT fetch from
    // the plugin's own CWD (which would show an unrelated project's items).
    // Return an empty list so the TUI shows the uninitialized/empty state.
    if (!wlRoot) {
      // Re-resolve on refresh so a `wl init` run after the pane opened is
      // picked up without a plugin restart (WL-0MVTDEOOA003PLIV /
      // WL-0MW4P52LB009J0DX AC1). Presentation-only: same shared resolver, no
      // semantics change.
      wlRoot = refreshWorklogTarget(startDir);
      if (!wlRoot) {
        return [];
      }
      // A valid root now exists — clear the in-pane uninitialised notice so
      // the renderer drops the error banner on this refresh.
      uninitialisedNotice = null;
    }
    try {
      const currentSettings = loadSettings();
      const count = clampBrowseItemCount(currentSettings.browseItemCount ?? defaultSettings.browseItemCount);
      // The WORKLIST default view shows only work that can start today
      // (WL-0MX1T2Q3B008070E): the fetch deliberately does NOT opt in to
      // not-yet-started items, so a scheduled item is hidden here and appears
      // in the dedicated future view (`f-f` → `/wl --future`) instead. The
      // DISPATCH head below also does not opt in, so a future item is never
      // dispatched or claimed.
      const items = await fetchNextItems(count);
      // The pane-existence marker (in-progress status + green-circle icon)
      // is applied by the worklist's `applyPaneMarkers` seam on the initial
      // load and every refresh (WL-0MV1BWETT005GSUJ); no separate
      // agent-state merge runs here.
      return items;
    } catch {
      return [];
    }
  };

  // Run the TUI with settings
  // onCommand is invoked when a command resolves to a non-/wl command,
  // with <id> placeholders replaced by the selected item's ID.
  // The command is written to stdout with a CMD: prefix so the calling
  // framework (Herdr) can execute it. The TUI stays alive after sending
  // the command — the user can continue browsing or quit normally.
  // Settings are re-read so browseItemCount (per fetch) and showHelpText
  // (per render) changes apply without a plugin restart.
  const runSettings = loadSettings();
  // Downtime worker (local-LLM idle dispatch, WL-0MSF49FMW009M06K): created
  // UNCONDITIONALLY (parent WL-0MSZ4NSOE007AQEF) so the `d` shortcut can also
  // force dispatch on for one pane when the global setting is off — the
  // per-instance in-memory override gates the effective enabled state, and
  // `tick()` short-circuits (no proxy polling, no idle tracking, no dispatch)
  // while the effective state is off. Settings are re-read every tick via
  // `config()` so changes apply without a plugin restart. The dispatch panes
  // open in the resolved worklog root (--cwd).
  const targetCwd = wlRoot ?? resolvedCwd ?? process.cwd();

  // Machine-wide coordination directory shared by the downtime leader
  // election (WL-0MU6MXCZZ007ZXT9, AC2). HERDR_COORDINATION_DIR override
  // wins; default ~/.herdr/downtime/.
  const coordinationDir = getMachineCoordinationDir() ?? join(targetCwd, '.worklog');

  // Local capacity reservation client (parent WL-0MVIKRFP0005JDL8, slice
  // C2): `POST {proxyUrl}/llama/local/reserve` on the existing poll cadence.
  // Wired here rather than into `createDowntimeDeps` so the proxy URL comes
  // from the SAME `runSettings` snapshot as the status poller (a settings
  // change applies on restart, exactly like the poller). Fail-open by
  // construction: an older proxy answers 404 → the client resolves null and
  // dispatch behaves exactly as before.
  // Dispatcher claim identity (WL-0MW55V82X009JYRV, family WL-0MXL32NYG009SOTL):
  // the downtime dispatcher is an AGENT working the item, so it claims with the
  // skill it started — `Implement (D)`, `Audit (D)`, … (`dispatcherClaimFor`) —
  // a releasable claim, released on every terminal outcome and never treated
  // as a scheduling hold. The legacy `dispatcher` literal below is only the
  // fallback for a caller with no tier (kept readable for in-flight items). It
  // must NOT use `AGENT_ASSIGNEE` (`Map`), the producer sentinel: a `Map` claim
  // is preserved at session exit and skipped by the stale-claim reaper, which
  // strands auto-dispatched items forever (WL-0MW51OB1Y0073TLG). Interactive
  // agent commands keep claiming `Map` via `claimItemForAgentCommand`.
  const downtimeDeps = createDowntimeDeps(SEND_TO_PI_SCRIPT, DISPATCHER_ASSIGNEE);
  // TUI-owned diagnostic sink (parent WL-0MX7YMCBH002L1LQ child 3): main() is
  // the interactive worklist entry (herdr launches `src/start.ts` → main() →
  // runWorklistTui below), so the dispatcher shares this process's pty. Route
  // every dispatcher diagnostic to a BOUNDED durable log instead of that pty,
  // so stray lines never corrupt the rendered frame while the pane is hidden.
  // CLI/standalone entrypoints never reach main() and keep the default stderr
  // sink (createBoundedLogSink is fail-closed: an unwritable log never blocks a
  // dispatch, and the decision/dispatch logs remain the record of record).
  (downtimeDeps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics =
    createBoundedLogSink(join(targetCwd, '.worklog', 'downtime-console.log'));
  downtimeDeps.reserveLocalCapacity = createLocalReserver(runSettings.downtimeProxyUrl);
  // Dry-run local admission probe (WL-0MXAH6G4V004B6GN): same wiring point
  // and proxy URL as the reserve client, so the dispatcher's capacity verdict
  // is the proxy's OWN (`POST /llama/local/reserve` with `dry_run: true`)
  // rather than re-derived prefill-ETA / capacity arithmetic. A legacy proxy
  // (no dry-run support) or an unreachable one fails OPEN exactly as the
  // reserve path already does.
  downtimeDeps.probeLocalAdmission = createLocalAdmissionProbe(runSettings.downtimeProxyUrl);
  // Reserve sizing (WL-0MXAH6HKX003DBQP): price the dry-run probe and the
  // reserve ticket from the proxy's OWN published reference prompt size
  // (`prefill_eta_reference_tokens`) read off the last usable poll, instead of
  // a dispatcher-private constant. The poller is constructed just below so the
  // snapshot is the one this worker's tick just used; the dispatch runs in the
  // same tick, so it is at most one poll interval old. A legacy proxy (no
  // reference field) resolves `undefined` → the documented fallback constant.
  const downtimePoller = createDowntimePoller(runSettings.downtimeProxyUrl);
  downtimeDeps.getLocalReservationSizing = () =>
    localReservationSizingFromStatus(downtimePoller.lastStatus?.() ?? null);
  // Proxy-derived audit admission (WL-0MWAMSDNW000SL0E): same wiring point as
  // the reserve client, so the audit gate reads the proxy URL from the SAME
  // `runSettings` snapshot. A missing/older proxy answers 404 → the client
  // resolves `endpoint-absent` → the audit gate fails CLOSED as
  // `audit-budget-unknown` (never a silent revert to the per-host cap).
  downtimeDeps.readAuditAvailability = createAuditAvailabilityClient(
    runSettings.downtimeProxyUrl,
  );
  // Audit-lease client (WL-0MWFJH3NW006F5GN): same wiring point as the
  // availability client, so BOTH reads use the proxy URL from the SAME
  // `runSettings` snapshot. A missing/older proxy answers 404 → acquire
  // resolves `endpoint-absent` → admission fails CLOSED as
  // `audit-budget-unknown` (never a silent revert to availability-only
  // admission). The session id is derived per item by the admission seam.
  downtimeDeps.auditLeaseClient = createAuditLeaseClient(
    runSettings.downtimeProxyUrl,
  );

  const downtimeWorker: DowntimeWorker = createDowntimeWorker({
    poller: downtimePoller,
    deps: downtimeDeps,
    registry: createRoundRobinRegistry({
      worklogDir: join(targetCwd, '.worklog'),
    }),
    // Leader-election + coordination refactor (parent WL-0MTF0KLO10043YAN
    // F3): single machine-wide coordination dir — one election, one lease
    // machine-wide. HERDR_COORDINATION_DIR override wins; default is
    // ~/.herdr/downtime/. The per-worklog join(targetCwd, '.worklog')
    // coupling is retired (F6). The instance id is auto-generated at
    // worker construction (stable for the process lifetime).
    coordinationDir,
    config: () => {
      const s = loadSettings();
      return {
        enabled: s.downtimeEnabled,
        thresholdMs: s.downtimeIdleThresholdMs,
        requiredFreeSlots: s.downtimeRequiredFreeSlots,
        // NOTE (WL-0MU2EP6JL006A1U3): no `maxRunningPanes` — there is no
        // client-side cap on dispatched panes. Panes stay open until an
        // operator closes them and the local LLM idle / free-slot check is
        // the concurrency limiter.
        model: s.downtimeModel,
        cwd: targetCwd,
        // Per-turn locality preference (slice C4 AC1), forwarded to every
        // dispatched pane as `HERDR_LOCAL_PREFERENCE`. The extension turns it
        // into the `X-Local-Preference` header and records the route log.
        //
        // WL-0MXNWTM1O000V03P: forward the value ONLY when the operator
        // persisted it. With no persisted key the dispatch boundary resolves
        // against its own default (downtime backlog → DOWNTIME_LOCAL_PREFERENCE
        // `local-preferred`, scheduled/background → BACKGROUND_LOCAL_PREFERENCE
        // `remote-ok`). Forwarding the non-explicit default here would drag
        // scheduled/background panes onto the backlog default and break the
        // background policy (unattended work never queues local capacity).
        ...(s.downtimeLocalPreferenceExplicit
          ? { localPreference: s.downtimeLocalPreference }
          : {}),
        // Locality precedence (WL-0MVNUIW77000VYAX AC2/AC4): an explicitly
        // persisted `downtimeLocalPreference` is the operator's policy and
        // wins for every dispatch; when the key is absent the dispatch
        // boundary may apply the low-priority rule (`low` → `local-preferred`,
        // everything else → the deployment default). Explicitness is derived
        // by `loadSettings` and never persisted (AC3).
        localPreferenceMode: s.downtimeLocalPreferenceExplicit
          ? 'operator-setting'
          : 'priority-rule',
        noCandidateCooldownMs: s.downtimeNoCandidateCooldownMs,
        // Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5).
        nonTerminalCooldownMs: s.downtimeNonTerminalCooldownMs,
        // Per-item/per-kind dispatch-attempt cap (WL-0MUKYEXMK0033MFK).
        maxAttempts: s.downtimeMaxAttempts,
        // Depth-aware audit-batch cap (parent WL-0MVEDM8OT007WDRS AC1):
        // re-read each tick like browseItemCount/maxAttempts so a settings
        // change applies without a plugin restart.
        auditBatchMax: s.downtimeAuditBatchMax,
        // Dispatched success-marker staleness window (WL-0MU6UL0RJ008IHGT).
        markerStaleWindowMs: s.downtimeMarkerStaleWindowMs,
        // Dead-coordination-entry staleness window (WL-0MWFJTULD005DTQI):
        // re-read each tick like markerStaleWindowMs, so a settings change
        // applies without a plugin restart.
        coordinationEntryStaleMs: s.downtimeCoordinationEntryStaleMs,
        // Stalled-work scan before new-item selection (WL-0MUYMBSA90092QV2).
        stallScanEnabled: s.downtimeStallScanEnabled,
        stallScanThresholdMs: s.downtimeStallThresholdMs,
        // Capacity-starvation observability (WL-0MVKNC2N50025HXE): the window
        // of continuous capacity refusal before a `capacity-starved` signal is
        // written, and the progress window used to name the panes holding the
        // model. Both are re-read each tick (live).
        capacityStarvationAlertMs: s.downtimeCapacityStarvationAlertMs,
        longRunningThresholdMs: s.downtimeLongRunningThresholdMs,
        // Host-CPU dispatch gate (WL-0MVK0UO3Q002TXW6 AC5): re-read each tick
        // like the other downtime settings, so a threshold change (or `0` to
        // disable) applies without a plugin restart.
        cpuGatePercent: s.downtimeCpuGatePercent,
        // OPT-IN race-accepting leaf-audit variant (WL-0MVV1F1P1005PO5M):
        // re-read each tick like the other downtime settings, so turning the
        // escape hatch on/off applies without a plugin restart. Default OFF —
        // the fail-closed C4 admission (full idle threshold) is unchanged.
        leafAuditImmediate: s.downtimeLeafAuditImmediate,
        // Offer-only mode (WL-0MWDDHOK6009GJCC): re-read each tick like the
        // other downtime settings, so a settings change applies without a
        // plugin restart. When dispatch is disabled and this is ON the
        // instance still checks in and offers its root to the fleet leader
        // (never polling/claiming/spawning).
        offerOnly: s.downtimeOfferOnly,
        // Overnight audit-only admission gate (parent WL-0MY1K4TY0004R02W
        // AC4, work item WL-0MY1N7QTK0082BHZ): re-read each tick like the
        // other downtime settings so band/switch edits apply live.
        overnightSettings: {
          downtimeOvernightAuditOnly: s.downtimeOvernightAuditOnly,
          downtimeOvernightStartHour: s.downtimeOvernightStartHour,
          downtimeOvernightEndHour: s.downtimeOvernightEndHour,
        },
        browseItemCount: s.browseItemCount,
        // Registered-root discovery (parent WL-0MVR8GDJ3008WY3Y O1): the
        // already-clamped/validated `downtimeWorklogRoots` registry, re-read
        // each tick like the other downtime settings so registry edits apply
        // without a plugin restart. Absent/empty ⇒ no sweep (AC6).
        registeredRoots: s.downtimeWorklogRoots,
        // Registration reconciliation cadence (WL-0MXH1A2BP002OBCX): re-read live.
        registrationReconcileMinutes: s.downtimeRegistrationReconcileMinutes,
        // Scheduled pane-close reaper (WL-0MUJL1NAH0042GOS): gated by the
        // `paneCloseEnabled` setting (default on) with a configurable
        // `paneCloseIdleThresholdMinutes` (default 30). The worker only
        // invokes the reaper when enabled; disabling yields zero closes.
        paneClose: {
          enabled: s.paneCloseEnabled ?? true,
          idleThresholdMinutes: s.paneCloseIdleThresholdMinutes ?? 30,
        },
      };
    },
  });

  // Running-code freshness (WL-0MWWMPDVM009LTQR): resolve the checkout commit
  // this process is actually running and record it ONCE per dispatcher start
  // (`.worklog/downtime-coordination.log` → `kind: 'dispatcher-start'`).
  // Configuring the ambient identity also attaches `sourceCommit` /
  // `sourceStartedAt` / `sourceStale` to every subsequent decision entry, so a
  // dispatch record can be tied to a source commit without `ps` archaeology.
  // Fail-open: an unresolvable checkout writes the start record without source
  // fields and emits no warning. A runtime that predates checkout HEAD gets
  // one actionable stderr warning naming the restart remedy.
  const sourceIdentity = resolveSourceIdentity();
  configureDispatcherSourceIdentity(sourceIdentity);
  await logDispatcherStart(downtimeWorker.instanceId, targetCwd, sourceIdentity);

  // Stable host identity (WL-0MX3LR5JE002Z4PS): resolve ONCE per process — the
  // persisted UUID under `~/.herdr/downtime/host-id`, else a hostname-derived
  // id, else absent — and attach it to every decision entry and dispatch marker
  // written by this pane. Fail-open: a resolution failure leaves the fields
  // absent and never blocks a dispatch. Resolving here (not per tick) keeps the
  // dispatch hot path free of filesystem work.
  configureDispatcherHostIdentity(resolveHostIdentity());

  const selectedItem = await runWorklistTui(
    fetcher,
    undefined,
    shortcutRegistry,
    {
      autoRefresh: runSettings.autoRefresh,
      refreshIntervalMs: runSettings.refreshIntervalMs,
      autoSync: runSettings.autoSync,
      syncIntervalMs: runSettings.syncIntervalMs,
      browseItemCount: clampBrowseItemCount(runSettings.browseItemCount ?? defaultSettings.browseItemCount),
      cwd: targetCwd,
      showHelpText: runSettings.showHelpText,
      showIcons: runSettings.showIcons,
      // Uninitialised-worklog notice (WL-0MVTDEOOA003PLIV /
      // WL-0MW4P52LB009J0DX): read through a getter so the banner clears on
      // the first refresh after a `wl init` resolves the root.
      getUninitialisedNotice: () => uninitialisedNotice,
      // Durable background-failure notice (WL-0MXF5H3OE00106SL): read through
      // a getter so a notice set by a child-process exit callback on the next
      // refresh paints without restarting the view; dismissal clears the state
      // here (the view additionally remembers the dismissed key).
      getBackgroundFailureNotice: () => backgroundFailureNotice,
      onDismissBackgroundFailureNotice: () => {
        backgroundFailureNotice = null;
      },
      downtimeWorker,
      downtimePollIntervalMs: runSettings.downtimePollIntervalMs,
      // Per-instance downtime toggle (`d` shortcut, parent WL-0MSZ4NSOE007AQEF):
      // flips the in-memory worker override; the header re-renders via the
      // worker's enabled state on the next render (internal action, no pane).
      onDowntimeToggle: () => downtimeWorker.toggle(),
      // Re-read on every render so a showHelpText change applies on the next
      // refresh (no plugin restart needed), matching browseItemCount behavior.
      getShowHelpText: () => loadSettings().showHelpText ?? true,
      // Re-read on every render so a showIcons change applies on the next
      // refresh (no plugin restart needed), matching showHelpText behavior.
      getShowIcons: () => loadSettings().showIcons ?? true,
      // Pane-based active marker (WL-0MV1BWETT005GSUJ): stamp `in-progress`
      // AND the green-circle icon on items whose work-item ID appears in a
      // current-workspace pane title, so the selection list's marker and
      // green circle both reflect pane existence (the producer's rule: a
      // pane with the work item id as the title means the item is being
      // worked; the green circle appears exactly when such a pane is open
      // and never otherwise). The event-driven agent-state merge
      // (WL-0MSBQUJQX005RAT9) is no longer used for row icons. Fail-open.
      applyActivePaneMarkers: (items) =>
        applyActivePaneMarkers(items, hydratorDeps.listActivePanes, hydratorWorkspaceId),
      subscriber: eventSubscriber,
      agentTracker,
      hostBudgetPrompt,
      // Host-budget header counter (WL-0MVXY0ZYW009NEJD F5 AC4): derived on
      // the pane-marker cadence from the machine ledger plus the SAME
      // machine-wide pane list the dispatcher's admission uses. Read-only —
      // no `wl` spawn, no reservation, no dispatch change — and `null` (no
      // header segment) whenever the budget is unavailable.
      readHostBudgetStatus: async () => {
        const livePanes = await hostBudgetLivePanes(
          defaultRunningDowntimePanesResolver,
          targetCwd,
        );
        // Budget relief (WL-0MWTAD9NV000IVK5 AC9): read the SAME machine-wide
        // cooldown signal admission uses plus the live kill switch, so the
        // header counter renders `n/effectiveCap (budget-relief)` while a pane
        // of that kind is model-blocked instead of the configured cap.
        const modelCooldowns = readActiveModelCooldowns();
        const budgetReliefEnabled = loadSettings().downtimeBudgetReliefEnabled !== false;
        // Tri-state threaded through (WL-0MW9VQX5T001GCUP): on a failed read
        // the display gets NO pane list (UNKNOWN) and both figures fall back
        // to the freshness rule instead of folding unknown into an empty set.
        return readHostBudgetStatus(
          livePanes.ok
            ? { livePanes: livePanes.panes, root: targetCwd, modelCooldowns, budgetReliefEnabled }
            : { root: targetCwd, modelCooldowns, budgetReliefEnabled },
        );
      },
      maxSyncStalenessMs: runSettings.maxSyncStalenessMs,
      onCommand: async (command: string, model?: string, openPane?: boolean, onRefresh?: () => Promise<void>, paneTitle?: string, focus?: boolean) => {
        // Agent commands (/skill:*, /intake, /plan) are routed to a new pi agent
        // pane opened to the right. Commands prefixed with `!!`/`!` (shell-executed
        // shortcuts like audit approve/reject, priority updates, close/delete) are
        // routed to a new herdr pane that runs them visibly; the wrapper keeps
        // the pane's process alive so the pane stays open for inspection — the
        // user dismisses it with Enter or herdr prefix+x (close_pane).
        // Everything else is written to stdout with the CMD: prefix for
        // the calling framework (Herdr) to execute.
        //
        // A shortcut entry with `open_pane: false` (WL-0MSJLD1I70045ZUL)
        // opts out of the visible pane entirely: the command runs in the
        // background (headless `pi -p --mode json` for agent commands,
        // `bash -c` for shell commands) with stdout/stderr captured to a
        // per-run log file whose path is logged to stderr for inspection.
        // The work-item ↔ pane association is skipped when no pane opens.
        const shouldOpenPane = openPane ?? true;
        const route = routeCommand(command);
        // The new pane must start in the correct project root.  herdr's
        // "follow" CWD policy would otherwise inherit the source pane's CWD
        // (the plugin directory), so we pass the resolved project root
        // (wlRoot) explicitly to the pane-spawning scripts via --cwd.
        // Fallback order: resolved worklog root, then HERDR_RESOLVED_CWD
        // (the directory the user ran the plugin from), then process.cwd().
        // resolvedCwd is preferred over process.cwd() because it reflects
        // the user's intended project, which may differ when the plugin
        // process CWD is the herdr extension directory.
        const targetCwd = wlRoot ?? resolvedCwd ?? process.cwd();
        // Interactive item-ID tab placement (WL-0MUYI3JAO002BTNL, parent
        // WL-0MUKZGEQ2007FECS): when a pane will open for a command that
        // carries a work-item ID, resolve the item-ID tab anchor ONCE — the
        // tab labelled exactly `<itemId>` in the invoking pane's current
        // workspace — and forward it to the pane-spawning scripts so the pane
        // is co-located with that item's other panes. Resolution is fail-open:
        // no ID, no workspace, or any resolution/creation failure yields
        // `undefined`, so the scripts keep today's current-pane split (AC5).
        const interactiveItemId = shouldOpenPane ? extractWorkItemId(command) : undefined;
        // Ship It dispatch placement (WL-0MW6FIZYI0003QEU): `/skill:ship
        // release` is a GLOBAL command carrying no work-item ID, so the
        // item-ID anchor lookup would return null and split the CURRENT
        // pane/tab. Substituting the `Ship` tab label on this path only
        // places the release pane in its dedicated tab (created on first
        // use, reused thereafter) through the SAME `getItemTabAnchor`
        // machinery — no parallel tab-provisioning path. Fail-open: an
        // unresolvable tab still falls back to the current-pane split.
        const shipDispatch = shouldOpenPane && command.trim() === SHIP_IT_COMMAND;
        const interactiveAnchorLabel = shouldOpenPane
          ? interactiveTabLabel(interactiveItemId, shipDispatch)
          : undefined;
        // Create-vs-reuse signal (WL-0MUYI3K8H007MPKF, AC7): populated only
        // when the item tab is PROVISIONED. A reused tab leaves this null, so a
        // reused live anchor is never considered for cleanup. Combined with the
        // fail-safe liveness gate below, a live pane is never closed.
        let createdItemTabAnchor: ItemTabAnchor | null = null;
        const onCreateItemTabAnchor = (anchor: ItemTabAnchor): void => {
          createdItemTabAnchor = anchor;
        };
        // The anchor is resolved per dispatch, but NEVER before the dispatch
        // is admitted (WL-0MW5JE0SZ0057K30): provisioning the item tab up
        // front left an orphaned placeholder pane whenever the host-budget
        // gate refused the tick. The agent route resolves it after
        // `prepareInteractiveAgentDispatch` decides (via
        // `resolveInteractiveItemAnchorAfterAdmission`); the shell/plain routes
        // have no admission gate and resolve it directly in their branch.
        const interactiveWorkspaceId = resolveInteractiveWorkspaceId(process.env) ?? '';
        const resolveInteractiveAnchorForShellRoute =
          async (): Promise<ItemTabAnchor | null> =>
            interactiveAnchorLabel !== undefined
              ? resolveInteractiveItemAnchor(
                  targetCwd,
                  interactiveWorkspaceId,
                  interactiveAnchorLabel,
                  undefined,
                  onCreateItemTabAnchor,
                  'left-of-extensions',
                )
              : null;
        // Fail-safe placeholder root-pane cleanup (WL-0MUYI3K8H007MPKF, AC7):
        // only ever runs after a CONFIRMED successful split (the spawning
        // script writes its pane-id file right after the split) and only when
        // THIS dispatch provisioned the item tab. All errors are swallowed by
        // closeInteractiveTabRootPane — the dispatch outcome never changes.
        const runInteractiveRootPaneCleanup = (): Promise<void> =>
          createdItemTabAnchor !== null
            ? closeInteractiveTabRootPane(
                createdItemTabAnchor.paneId,
                { cwd: targetCwd },
                {
                  getLiveTrackedPanes: defaultInteractiveLiveTrackedPanesResolver,
                  closePane: defaultInteractiveClosePane,
                },
              )
            : Promise.resolve();
        if (route === 'agent') {
          // Host-wide budget gate for USER-FIRED dispatches
          // (WL-0MVXY0Z93002HKCZ F4). Runs BEFORE the claim and before any
          // pane/background spawn, for BOTH branches of this route:
          //  - below quota  → silent no-op (reserve the ledger entry, claim as
          //                   before): the common path gains no keypress;
          //  - at/over cap  → the worklist shows the bottom-anchored dialog;
          //                   cancel returns here with NO claim, NO pane and
          //                   NO ledger entry; proceed reserves the entry with
          //                   `override: { by: 'user' }`;
          //  - unreadable ledger → fails OPEN with a visible stderr notice.
          // Dispatcher-fired work never reaches this path (its admission
          // refuses the tick instead of prompting).
          // Fail-open: a gate/claim failure must never prevent the dispatch
          // (the pre-F4 claim path had the same guarantee).
          const budgetPreparation = await prepareInteractiveAgentDispatch(command, {
            confirm: (request) => hostBudgetPrompt.ask(request),
            notify: (message) => process.stderr.write(`[worklog-plugin] ${message}\n`),
            // The SAME machine-wide pane read the dispatcher's admission uses
            // (`herdr pane list` for the whole host, not this instance's panes).
            // The tri-state (WL-0MW9VQX5T001GCUP) is threaded straight through:
            // the gate derives trust from `{ok:true}` and treats `{ok:false}`
            // as UNKNOWN — never as "no panes".
            readLivePanes: () => hostBudgetLivePanes(defaultRunningDowntimePanesResolver, targetCwd),
            claim: (agentCommand) => claimItemForAgentCommand(agentCommand),
            root: targetCwd,
            // Budget relief (WL-0MWTAD9NV000IVK5 AC9): the hand-fired
            // over-quota threshold uses the SAME effective cap admission uses,
            // so the header `n/effectiveCap` and the dialog cannot disagree.
            modelCooldowns: readActiveModelCooldowns(),
            budgetReliefEnabled: loadSettings().downtimeBudgetReliefEnabled !== false,
          }).catch((error: unknown) => {
            process.stderr.write(
              `[worklog-plugin] Host budget gate failed (proceeding): ${
                error instanceof Error ? error.message : String(error)
              }\n`,
            );
            return { proceed: true, reserved: false } satisfies InteractiveAgentDispatchPreparation;
          });
          if (!budgetPreparation.proceed) {
            // Cancel: no claim, no pane, no background dispatch, no ledger
            // entry. The item stays exactly as it was. The item-ID tab was
            // NOT provisioned (the anchor is resolved only after this gate,
            // WL-0MW5JE0SZ0057K30), so no placeholder pane can be orphaned;
            // the cleanup call is retained as defence in depth (a no-op
            // because `createdItemTabAnchor` is still null).
            await runInteractiveRootPaneCleanup();
            return;
          }
          // Request priority (WL-0MVE1NZ4J000H5NH AC2): resolve the
          // dispatched work item's priority and map it through the
          // interactive table. Fail-open — unresolvable (no id / lookup
          // error / timeout) → `high` — and bounded (2 s max) so a slow wl
          // call can never stall a dispatch.
          const requestPriority = await resolveInteractiveDispatchPriority(
            extractWorkItemId(command),
          );
          if (!shouldOpenPane) {
            // Background (no-pane) agent dispatch: run pi headless with the
            // entry's model, output captured to a per-run log file. No pane
            // is created, so the work-item ↔ pane association
            // (WL-0MSBQUJQX005RAT9) is skipped entirely.
            const prompt = stripAgentPromptPrefix(command);
            const logPath = buildBackgroundLogPath(command);
            process.stderr.write(
              `[worklog-plugin] Background dispatch (no pane): ${command}\n` +
                `[worklog-plugin] Log file: ${logPath}\n`,
            );
            spawnBackgroundPi(
              prompt,
              targetCwd,
              model,
              logPath,
              {
                onExit: (code, signal) => {
                  // Fail fast (an agent dispatch is never retried) but surface
                  // the failure durably: the same notice the shell routes use.
                  const failure = classifyBackgroundFailure(
                    command,
                    code,
                    signal,
                    readBackgroundLogExcerpt(logPath),
                    logPath,
                  );
                  if (failure) {
                    backgroundFailureNotice = createBackgroundFailureNotice(command, failure, logPath);
                  }
                  onRefresh?.();
                },
                requestPriority,
              },
            );
            return;
          }
          // Interactive item-ID tab placement (WL-0MUYI3JAO002BTNL): resolve
          // ONLY now — after the host-budget gate has admitted this dispatch
          // (WL-0MW5JE0SZ0057K30) and after the background (no-pane) branch
          // above has returned, so a refused or pane-less dispatch can never
          // leave an empty placeholder tab behind. Fail-open: any failure
          // yields `null` → the legacy current-pane split.
          const interactiveAnchor = await resolveInteractiveItemAnchorAfterAdmission(
            budgetPreparation.proceed,
            targetCwd,
            interactiveWorkspaceId,
            interactiveAnchorLabel,
            undefined,
            onCreateItemTabAnchor,
            'left-of-extensions',
          );
          // Agent-pane association capture (WL-0MSBQUJQX005RAT9): when the
          // command carries a work-item ID, ask send-to-pi.sh to write the
          // new pane ID to a temp file (--pane-id-file) right after the split
          // succeeds, then record the work-item ↔ pane association
          // fire-and-forget. Commands without an ID are not tracked (AC6).
          const itemId = extractWorkItemId(command);
          // Pane-ID capture (WL-0MSBQUJQX005RAT9) also drives the fail-safe
          // placeholder root-pane cleanup (WL-0MUYI3K8H007MPKF): capture
          // whenever the dispatch carries an item ID OR this dispatch
          // provisioned a FRESH tab. The ship dispatch has no item ID but
          // creates the `Ship` tab on first use, so its placeholder root pane
          // must be closed too (WL-0MW6FIZYI0003QEU). The closure keeps the
          // create-vs-reuse read out of TypeScript's stale `null` narrowing.
          const needsPaneIdCapture = (): boolean =>
            itemId !== undefined || createdItemTabAnchor !== null;
          const paneIdFile = needsPaneIdCapture()
            ? join(tmpdir(), `herdr-pane-${process.pid}-${Date.now()}.json`)
            : undefined;
          // Descriptive pane title (WL-0MSJ4E8UA005KG9Y): build the pane
          // name from the action descriptor + skill + selected item's
          // title/id, then pass it via --pane-name so the pi pane is
          // identifiable among other panes.
          const paneName = buildManuallyTriggeredPaneTitle(command, paneTitle, itemId);
          // Focus (WL-0MT70LC6B009TL3Q): the Ship It release is normally
          // dispatched with `focus: true` (the operator wants to watch the
          // release run). Force it here as well so any ship dispatch that
          // reaches this path is focused (WL-0MW6FIZYI0003QEU AC3).
          const effectiveFocus = shipDispatch ? true : focus;
          // Spawn send-to-pi.sh asynchronously — detached and with stdio ignored
          // so the TUI loop is not blocked or affected by the script's output.
          // The `model` from the shortcut entry (if any) is forwarded as
          // `--model <pattern>` so the pi CLI opens with the right model.
          const child = spawn(
            SEND_TO_PI_SCRIPT,
            buildSendToPiArgs(
              command,
              targetCwd,
              model,
              paneIdFile,
              paneName,
              effectiveFocus,
              interactiveAnchor?.paneId,
              requestPriority,
            ),
            {
              detached: true,
              stdio: 'ignore',
              cwd: targetCwd,
              // The priority is forwarded via `--request-priority` and
              // injected by send-to-pi.sh with `exec env …`; setting it on
              // the script's own env is harmless belt-and-braces.
              env: {
                ...process.env,
                HERDR_RESOLVED_CWD: targetCwd,
                [REQUEST_PRIORITY_ENV_VAR]: requestPriority,
              },
            },
          );
          child.unref(); // Allow the parent to exit independently
          if (paneIdFile) {
            // Fire-and-forget: polling must never block the TUI loop. A
            // missing file (split failed) is a no-op — no entry recorded.
            // Once the pane id is captured (proving the split succeeded) the
            // freshly-created item tab's placeholder root pane is closed
            // (fail-safe; WL-0MUYI3K8H007MPKF, AC7).
            //
            // Only item-carrying dispatches record a work-item ↔ pane
            // association; the ship dispatch's capture exists solely for the
            // root-pane cleanup (WL-0MW6FIZYI0003QEU).
            void capturePaneIdFromFile(itemId ?? '', paneIdFile, (wid, pid) => {
              if (itemId === undefined) return;
              return agentTracker.recordAgentForWorkItem(wid, pid, command);
            }).then((capturedPaneId) => {
              if (capturedPaneId !== undefined) {
                // Confirm the reservation with the live pane id so the
                // implement tier counts this user-fired dispatch (its
                // liveness rule needs a pane in the machine-wide pane list).
                // Best-effort: a failing seam never affects the dispatch.
                if (
                  itemId !== undefined &&
                  budgetPreparation.reserved &&
                  budgetPreparation.kind !== undefined
                ) {
                  try {
                    confirmHostBudgetDispatch({
                      kind: budgetPreparation.kind,
                      itemId,
                      instanceId: `herdr:${process.pid}`,
                      root: targetCwd,
                      paneId: capturedPaneId,
                    });
                  } catch {
                    // Best-effort — the entry stays reserved without a pane.
                  }
                }
                return runInteractiveRootPaneCleanup();
              }
              return undefined;
            });
          }
        } else if (route === 'pane') {
          // Strip `!!` / `!` bash history-expansion prefixes, then run the
          // command visibly in a new herdr pane via run-in-pane.sh. The pane
          // opens WITHOUT stealing focus from the selection list (--no-focus,
          // WL-0MSHIA53D009DJOT) so the user can keep browsing/dispatching;
          // command-send feedback is surfaced via toast notifications.
          // With `open_pane: false` the command instead runs detached in the
          // background with output captured to a log file (no pane).
          const clean = stripCommandPrefix(command);
          if (!shouldOpenPane) {
            const logPath = buildBackgroundLogPath(command);
            process.stderr.write(
              `[worklog-plugin] Background dispatch (no pane): ${command}\n` +
                `[worklog-plugin] Log file: ${logPath}\n`,
            );
            retryBackgroundShell(clean, targetCwd, logPath, {
              // Terminal outcome only (success or exhausted retries): refresh
              // so the new value — or the failure notice — paints immediately
              // (WL-0MXF5H3OE00106SL AC4).
              onExit: () => {
                onRefresh?.();
              },
              // A final non-zero exit sets the durable notice (idempotent
              // `wl update` commands are retried first, AC3).
              onFinalFailure: (failure) => {
                backgroundFailureNotice = createBackgroundFailureNotice(clean, failure, logPath);
              },
            });
            return;
          }
          // Descriptive pane title (WL-0MSJ4E8UA005KG9Y): replace the
          // generic "Command Output" with something identifying the command
          // and its work item.
          const shellItemId = extractWorkItemId(clean);
          const shellPaneName = buildShellPaneTitle(clean, paneTitle, shellItemId);
          // Split-confirmation channel for the cleanup below: only requested
          // when a fresh item tab needs its placeholder root pane closed.
          const interactiveAnchor = await resolveInteractiveAnchorForShellRoute();
          const shellPaneIdFile = createdItemTabAnchor
            ? join(tmpdir(), `herdr-pane-${process.pid}-${Date.now()}-shell.json`)
            : undefined;
          const child = spawn(
            RUN_IN_PANE_SCRIPT,
            buildRunInPaneArgs(clean, targetCwd, shellPaneName, focus, interactiveAnchor?.paneId, shellPaneIdFile),
            {
              detached: true,
              stdio: 'ignore',
              cwd: targetCwd,
              env: { ...process.env, HERDR_RESOLVED_CWD: targetCwd },
            },
          );
          child.unref(); // Allow the parent to exit independently
          if (shellPaneIdFile) {
            void capturePaneIdFromFile(shellItemId ?? '', shellPaneIdFile, () => {}).then(
              (capturedPaneId) => {
                if (capturedPaneId !== undefined) return runInteractiveRootPaneCleanup();
              },
            );
          }
        } else {
          // Plain (non-!!) shell commands: run them visibly in a new herdr pane
          // from the resolved project root so they always execute in the tab's
          // working directory (herdr v0.7.5 has no CMD: handling, so the stdout
          // CMD: protocol is not a reliable execution path). Like the pane
          // route, the command-output pane opens without stealing focus
          // (--no-focus, WL-0MSHIA53D009DJOT). With `open_pane: false` the
          // command runs detached in the background with a log file instead.
          if (!shouldOpenPane) {
            const logPath = buildBackgroundLogPath(command);
            process.stderr.write(
              `[worklog-plugin] Background dispatch (no pane): ${command}\n` +
                `[worklog-plugin] Log file: ${logPath}\n`,
            );
            retryBackgroundShell(command, targetCwd, logPath, {
              // Same contract as the `!!` route above (WL-0MXF5H3OE00106SL):
              // refresh on the terminal outcome, durable notice on failure.
              onExit: () => {
                onRefresh?.();
              },
              onFinalFailure: (failure) => {
                backgroundFailureNotice = createBackgroundFailureNotice(command, failure, logPath);
              },
            });
            return;
          }
          const plainItemId = extractWorkItemId(command);
          const interactiveAnchor = await resolveInteractiveAnchorForShellRoute();
          const plainPaneIdFile = createdItemTabAnchor
            ? join(tmpdir(), `herdr-pane-${process.pid}-${Date.now()}-shell.json`)
            : undefined;
          const child = spawn(
            RUN_IN_PANE_SCRIPT,
            buildRunInPaneArgs(command, targetCwd, buildShellPaneTitle(command, paneTitle, plainItemId), focus, interactiveAnchor?.paneId, plainPaneIdFile),
            {
              detached: true,
              stdio: 'ignore',
              cwd: targetCwd,
              env: { ...process.env, HERDR_RESOLVED_CWD: targetCwd },
            },
          );
          child.unref();
          if (plainPaneIdFile) {
            void capturePaneIdFromFile(plainItemId ?? '', plainPaneIdFile, () => {}).then(
              (capturedPaneId) => {
                if (capturedPaneId !== undefined) return runInteractiveRootPaneCleanup();
              },
            );
          }
        }
      },
    },
  );

  if (selectedItem) {
    // Print the selected item ID to stdout for use by scripts/actions
    console.log(selectedItem.id);
  }
}

// Only auto-run main() when this module is the entry point (launched directly
// by herdr/tsx), not when it is imported by tests or other modules. Without
// this guard, importing index.js in a vitest worker triggers the TUI and can
// call process.exit(1) (e.g. wl not on PATH in CI), crashing the test runner.
const isEntryPoint = (() => {
  try {
    return !!process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  main().catch((err) => {
    console.error('Worklog plugin error:', err);
    process.exit(1);
  });
}
