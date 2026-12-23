/**
 * packages/herdr/src/downtime-watchdog.types.ts — shared vocabulary for the
 * machine-level downtime-dispatch watchdog snapshot and fault classifier
 * (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * Pure types + constants: no I/O, no subprocess, no network. Every external
 * read/write the watchdog performs goes through the injected `WatchdogDeps`
 * boundary (`downtime-watchdog.deps.ts`); the snapshot shape here is the plain
 * data that boundary produces and the classifier consumes.
 *
 * The snapshot shape is a SUPERSET of the golden-fixture snapshot
 * (`__fixtures__/watchdog-golden-corpus.ts`): every fixture field is present
 * with the same shape so a fixture is structurally a valid snapshot, plus
 * optional live-only evidence (`auditAvailability`, `budget`, `errorPause`,
 * `wlErrorCount`, `hostCpu`) that the fixtures omit.
 */

// ── Fault-class vocabulary (parent design §2, precedence order) ───────

/**
 * Exactly one fault class per watchdog run. Precedence order (the classifier
 * returns the FIRST matching class):
 *
 *   no-leader → instances-down → paused-errors → expected-hold →
 *   proxy-unavailable → proxy-not-idle → budget-full →
 *   audit-budget-saturated → all-offers-gated → root-starvation →
 *   wl-error → unknown-stall
 *
 * `none` means no fault class applies (healthy, legitimately idle, or a
 * legitimate non-stall state with no fault — e.g. a full implement cap).
 */
export type WatchdogFaultClass =
  | 'none'
  | 'no-leader'
  | 'instances-down'
  | 'paused-errors'
  | 'expected-hold'
  | 'proxy-unavailable'
  | 'proxy-not-idle'
  | 'budget-full'
  | 'audit-budget-saturated'
  | 'all-offers-gated'
  | 'root-starvation'
  | 'wl-error'
  | 'unknown-stall';

/** Fault classes that represent an ACTIONABLE stall (never notified when absent). */
export const WATCHDOG_STALL_FAULT_CLASSES: readonly WatchdogFaultClass[] = [
  'no-leader',
  'instances-down',
  'paused-errors',
  'proxy-unavailable',
  'root-starvation',
  'wl-error',
  'unknown-stall',
];

/** Fault classes that are legitimate "not dispatching" states (never a stall). */
export const WATCHDOG_LEGITIMATE_FAULT_CLASSES: readonly WatchdogFaultClass[] = [
  'none',
  'expected-hold',
  'proxy-not-idle',
  'budget-full',
  'audit-budget-saturated',
  'all-offers-gated',
];

/** True when `faultClass` is an actionable stall class (vs legitimate/none). */
export function isActionableFaultClass(faultClass: WatchdogFaultClass): boolean {
  return WATCHDOG_STALL_FAULT_CLASSES.includes(faultClass);
}

// ── Snapshot shapes ───────────────────────────────────────────────────

/** Bounded offer buckets (v2 coordination). */
export type WatchdogOfferKind = 'implement' | 'audit' | 'prep';

/** One advertised offer of a coordination entry (v2 `offers` payload). */
export interface WatchdogOffer {
  kind: WatchdogOfferKind;
  workItemId: string;
}

/** A gate refusal recorded against one offer (decision-log vocabulary). */
export interface WatchdogGateHold {
  workItemId: string;
  reason: string;
  detail?: string;
}

/** One coordination-file entry (a check-in) as the watchdog's read-state sees it. */
export interface WatchdogCoordinationEntry {
  instanceId: string;
  worklogRoot: string;
  directory: string;
  assignedAt: string;
  lastUpdated: string;
  offers: WatchdogOffer[];
  /** Per-offer gate refusals (empty when every offer is admissible). */
  gateHolds: WatchdogGateHold[];
  /** Retained held-demand entry marker (empty offers + stable heldReason). */
  heldReason?: string;
}

/** One leader decision-log row. */
export interface WatchdogDecisionRow {
  at: string;
  outcome: 'dispatched' | 'no-dispatch';
  selectedRoot: string | null;
  dispatchingRoot?: string;
  reason: string;
  itemId?: string;
}

/** Schema-v2 `downtime-round-robin-by-root.json` cursor file. */
export interface WatchdogCursorSnapshot {
  version: 2;
  roots: Record<string, { lastServed: string }>;
  history: Array<{ root: string; at: string }>;
}

/** `GET /llama/local/status` fields the watchdog's capacity read consumes. */
export interface WatchdogProxyStatus {
  llamaServerRunning: boolean;
  availableSlots: number;
  totalSlots: number;
  capacityHint: 'idle' | 'busy';
  idleAgeSeconds: number;
}

/** A pane from `herdr pane list` (liveness evidence). */
export interface WatchdogPane {
  paneId: string;
  label: string;
  kind: 'downtime' | 'operator';
  alive: boolean;
}

/** Leader-lease evidence (`downtime-leader-lease.json`). */
export interface WatchdogLeaderLease {
  leaderId: string;
  /** Root the leader operates on ('' when it could not be resolved). */
  root: string;
  /** Lease timestamp the validity check is measured from. */
  updatedAt: string;
  /** Lease TTL in seconds when the on-disk lease records one. */
  ttlSeconds?: number;
  /** Absolute expiry instant derived from the lease when available. */
  expiresAt?: string;
}

/** Holds/overrides evidence: code-freeze marker, manual disable, quiet hours. */
export interface WatchdogHolds {
  codeFreeze: 'frozen' | 'not-frozen' | 'ambiguous';
  manualDisable: boolean;
  quietHours: boolean;
}

/** Live-only audit-budget availability evidence (proxy endpoint). */
export interface WatchdogAuditAvailability {
  available: boolean;
  cap: number;
  live: number;
  reason?: string;
}

/** Live-only host dispatch-budget ledger evidence. */
export interface WatchdogBudgetEvidence {
  liveByKind: Record<string, number>;
  caps: Record<string, number>;
}

/** Live-only three-strike pause evidence (from a dispatch-log error entry). */
export interface WatchdogErrorPause {
  at: string;
  attempt?: number;
  message?: string;
}

/** Live-only host-CPU sample (1-min load average ÷ cores). */
export interface WatchdogHostCpu {
  load1: number;
  cores: number;
  percent: number | null;
}

/**
 * One complete read-only watchdog snapshot. Every field maps to a source the
 * parent design §1 (Observe) lists; the classifier consumes exactly these
 * shapes and the snapshot collector fills them exclusively through the
 * injected external boundary.
 */
export interface WatchdogSnapshot {
  name?: string;
  description?: string;
  /** The frozen evaluation instant of the snapshot (deterministic replay). */
  observedAt: string;
  leaderLease: WatchdogLeaderLease | null;
  /** Instance ids checking in every ~5 min (liveness evidence). */
  instancesCheckingIn: string[];
  coordinationEntries: WatchdogCoordinationEntry[];
  cursorFile: WatchdogCursorSnapshot;
  proxyStatus: WatchdogProxyStatus;
  panes: WatchdogPane[];
  /** Implement-cap evidence: cap and in-flight count (full cap ⇒ no slot). */
  implementCap: { cap: number; inFlight: number };
  /** Decision history of the current leader's coordination log (bounded excerpt). */
  decisionLogExcerpt: WatchdogDecisionRow[];
  /** Counts of the FULL window the excerpt stands for (evidence of scale). */
  decisionRowCounts: Record<string, number>;
  /** Last real work-item dispatch per root (`downtime-dispatches.log`). */
  lastDispatchByRoot: Record<string, string>;
  holds: WatchdogHolds;
  // ── Live-only optional evidence (absent on the golden fixtures) ──
  auditAvailability?: WatchdogAuditAvailability | null;
  budget?: WatchdogBudgetEvidence | null;
  errorPause?: WatchdogErrorPause | null;
  /** Count of recent `wl` error evidence (error entries + `wl-error` rows). */
  wlErrorCount?: number;
  hostCpu?: WatchdogHostCpu | null;
  /** Roots the collector inspected (evidence only). */
  roots?: string[];
  /** Fixture-only expectation fields (ignored by the classifier). */
  expectation?: { stall: boolean; faultClass: WatchdogFaultClass };
}

// ── Verdict + evidence ────────────────────────────────────────────────

/** Evidence attached to the single classified fault verdict. */
export interface WatchdogEvidence {
  freeSlots: number | null;
  totalSlots: number;
  implementCap: { cap: number; inFlight: number; full: boolean };
  admissibleOfferCount: number;
  totalOfferCount: number;
  gatedOfferCount: number;
  lastDispatchAt: string | null;
  lastDispatchAgeSeconds: number | null;
  dispatchOverdue: boolean;
  decisionWindowRowCount: number;
  dispatchRowCount: number;
  decisionRowCounts: Record<string, number>;
  /** Dominant `selectedRoot` across no-dispatch decision rows (if any). */
  dominantSelectedRoot?: string;
  dominantSelectedRootCount?: number;
  /** Dominant refusal reason token over the decision window. */
  dominantReason?: string;
  dominantReasonCount?: number;
  /** The stuck root — set only when the verdict is `root-starvation`. */
  stuckRoot?: string;
  /** Last fair-share cursor charge instant (evidence the cursor never moved). */
  cursorLastChargedAt?: string;
  /** Live downtime panes (in-flight evidence). */
  inFlightPanes: number;
  inFlightPaneIds: string[];
  leaderId: string | null;
  leaseValid: boolean;
  instancesCheckingIn: number;
  proxy: {
    running: boolean;
    availableSlots: number;
    totalSlots: number;
    capacityHint: 'idle' | 'busy';
    idleAgeSeconds: number;
    idleAgeThresholdSeconds: number;
  };
  holds: WatchdogHolds;
  activeHolds: string[];
  cooldownActive: boolean;
  wlErrorCount: number;
  errorPause?: WatchdogErrorPause | null;
  auditAvailability?: WatchdogAuditAvailability | null;
  budget?: WatchdogBudgetEvidence | null;
  hostCpu?: WatchdogHostCpu | null;
}

/** The single classified fault verdict a watchdog run emits. */
export interface WatchdogVerdict {
  faultClass: WatchdogFaultClass;
  /** True only when the fault is an actionable stall (opportunity + overdue). */
  stall: boolean;
  observedAt: string;
  summary: string;
  evidence: WatchdogEvidence;
}

// ── Production thresholds ────────────────────────────────────────────

/**
 * No-dispatch window after which a dispatch-overdue state is a stall
 * (parent design §5: 45 min).
 */
export const WATCHDOG_STALL_THRESHOLD_MS = 45 * 60 * 1000;

/**
 * Proxy idle-age wait the dispatcher requires before admitting work. Matches
 * the golden corpus's `WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS` (600 s).
 */
export const WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS = 600;

/** Default leader-lease TTL when a lease snapshot carries no explicit TTL. */
export const WATCHDOG_DEFAULT_LEASE_TTL_SECONDS = 300;

/** How long a three-strike error pause is considered active (60 min cooldown). */
export const WATCHDOG_ERROR_PAUSE_WINDOW_MS = 60 * 60 * 1000;

/** Decision reason token of the legitimate empty-backlog cooldown pause. */
export const WATCHDOG_COOLDOWN_REASON = 'no-candidate';

/** Decision/error reason token of a `wl` CLI failure. */
export const WATCHDOG_WL_ERROR_REASON = 'wl-error';

/** Minimum repeated rows for root-starvation evidence. */
export const WATCHDOG_STARVATION_MIN_ROWS = 2;

// ── Escalation bookkeeping (persisted in `watchdog-state.json`) ───────

/**
 * One Discord escalation episode: opened on the first alert for a fault
 * episode, closed (and recovered) once dispatch resumes. Persisted in the
 * shared watchdog state file alongside the remediation bookkeeping
 * (WL-0MXZCT7360028Q2J).
 */
export interface WatchdogEscalationEpisodeState {
  id: string;
  faultClass: WatchdogFaultClass;
  root: string | null;
  openedAt: string;
  active: boolean;
  /** Instant of the last delivered alert or daily reminder. */
  lastNotifiedAt?: string;
  reminderCount: number;
  /** Instant an "all clear" was delivered (episode recovered). */
  recoveredAt?: string;
  /** Instant the episode was superseded by a different fault episode. */
  closedAt?: string;
}

/** Escalation bookkeeping slice inside `watchdog-state.json`. */
export interface WatchdogEscalationState {
  /** Episodes keyed by `${faultClass}|${root ?? '-'}`. */
  episodes: Record<string, WatchdogEscalationEpisodeState>;
  /** Key of the currently alerted episode, or null when none is active. */
  activeKey: string | null;
}
