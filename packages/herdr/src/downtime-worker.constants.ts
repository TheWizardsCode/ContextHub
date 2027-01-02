/**
 * packages/herdr/src/downtime-worker.constants.ts — downtime-worker tuning
 * constants and decision helpers.
 *
 * Single responsibility: the tuning constants, coordination tier ordering
 * and decision-entry helpers (`decisionHeaderToken`, `CapacityEvidence`,
 * `DecisionEntryFields`, `capacityEvidence`, `reportedIdleSeconds`).
 * Moved verbatim out of `downtime-worker.ts` (parent WL-0MVF3F9A7000HKP7;
 * promised deliverable of WL-0MVLIHXD1004L0UO, falsely marked complete —
 * landed via WL-0MVN6UUEH009GID8). No behaviour change.
 */

import type { HostCpuSource } from './host-cpu.js';
import type { LlamaSlot, LlamaStatus } from './downtime-worker.types.js';
import type { HostBudgetEvidence } from './downtime-log.js';
import type { BudgetReliefEvidence } from './host-budget-relief.types.js';
import type { AuditBudgetClarityEvidence } from './downtime-worker.audit-budget-clarity.types.js';

// ── Constants ─────────────────────────────────────────────────────────

/** Proxy status endpoint path. */
export const DOWNTIME_STATUS_PATH = '/llama/local/status';
/**
 * Local capacity reservation endpoint path (parent WL-0MVIKRFP0005JDL8):
 * `POST {proxyUrl}/llama/local/reserve`. ABSENT on older proxies — the
 * caller fails open to today's polling behaviour (AC2).
 */
export const LOCAL_RESERVE_PATH = '/llama/local/reserve';
/**
 * Proxy audit-availability endpoint path (parent WL-0MW95GBEG005ERHS):
 * `GET {proxyUrl}/llama/local/audit/availability`, the read the audit `tier`
 * uses instead of asserting a per-host `budget.json` cap.
 *
 * SHIPPED CONTRACT (LP-0MW95FYMH006XYNK landed; validated 2026-11-13 against
 * the live proxy at `http://192.168.0.199:8000`):
 *
 * ```
 * GET /llama/local/audit/availability -> 200
 * {"cap":1,"live":0,"available":1,"leases":[],"max_audits":1}
 * ```
 *
 * The proxy's `/openapi.json` lists exactly `/llama/local/audit/availability`,
 * `/llama/local/audit/lease`, `/llama/local/audit/lease/renew` and
 * `/llama/local/audit/lease/{session_id}` — there is no `/audit/status` (it
 * answers `404`). Note the shipped `available` verdict is the NUMBER `0`/`1`,
 * not a boolean; the fail-closed parser coerces exactly those two values.
 * {@link resolveAuditAvailabilityPath} keeps the path a config change rather
 * than a code edit. The availability read is a PRE-CHECK (WL-0MWFJH3NW006F5GN):
 * admission arbitrates the shared GPU through the audit-lease protocol
 * ({@link AUDIT_LEASE_PATH} / {@link AUDIT_LEASE_RENEW_PATH}), so this read
 * alone can never admit an audit.
 *
 * Override with {@link AUDIT_AVAILABILITY_PATH_ENV}, so a future proxy path
 * change is a config change rather than a code edit.
 */
export const AUDIT_AVAILABILITY_PATH = '/llama/local/audit/availability';
/**
 * Environment variable overriding {@link AUDIT_AVAILABILITY_PATH} (an env var,
 * not a persisted setting, so it can be reverted without editing a file — the
 * same one-release knob precedent as `HERDR_AUDIT_LOCAL_BUDGET`). A set,
 * non-empty value replaces the shipped path; unset/empty keeps the default.
 */
export const AUDIT_AVAILABILITY_PATH_ENV = 'HERDR_AUDIT_AVAILABILITY_PATH';
/**
 * Resolve the audit-availability path: the {@link AUDIT_AVAILABILITY_PATH_ENV}
 * override when set to a non-empty (trimmed) value, otherwise the shipped
 * {@link AUDIT_AVAILABILITY_PATH}. Read per call beside the constant so an
 * operator can point herdr at a renamed proxy endpoint without a rebuild.
 */
export function resolveAuditAvailabilityPath(
  env: Readonly<Record<string, string | undefined>> = process.env,
): string {
  const raw = env[AUDIT_AVAILABILITY_PATH_ENV];
  if (raw === undefined) return AUDIT_AVAILABILITY_PATH;
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : AUDIT_AVAILABILITY_PATH;
}
/**
 * Proxy audit-lease endpoint path (WL-0MWFJH3NW006F5GN): `POST
 * {proxyUrl}/llama/local/audit/lease`, the atomic cross-host arbiter for the
 * shared audit budget. A `200` answers a new idempotent acquire (or renew of
 * the caller's own session), `429` with `reason: audit-budget-saturated` and a
 * bounded `retry_after_s` when a *different* session holds the budget, `503`
 * with `audit-budget-unavailable` on a registry failure. The release verb is
 * `DELETE {proxyUrl}/llama/local/audit/lease/{session_id}` — the client builds
 * it from this constant plus the session id (see
 * {@link audit-lease|downtime-worker.audit-lease.ts}).
 */
export const AUDIT_LEASE_PATH = '/llama/local/audit/lease';
/**
 * Proxy audit-lease RENEW path (WL-0MWFJH3NW006F5GN): `POST
 * {proxyUrl}/llama/local/audit/lease/renew` extends the caller's held lease
 * (the proxy answers `200`/`404` for a foreign/expired session).
 */
export const AUDIT_LEASE_RENEW_PATH = '/llama/local/audit/lease/renew';
/**
 * Request/response header carrying the granted reservation ticket id
 * (`X-Local-Reservation: <ticketId>`), sent on the pane's FIRST request
 * (parent AC1).
 */
export const LOCAL_RESERVATION_HEADER = 'X-Local-Reservation';
/** Per-turn locality preference header (parent AC4, implemented in C4). */
export const LOCAL_PREFERENCE_HEADER = 'X-Local-Preference';
/**
 * Response header reporting the route the proxy actually took (parent AC4).
 * The per-turn preference itself travels on `X-Local-Preference`; the
 * pane-launch env var is `LOCAL_PREFERENCE_ENV_VAR` (re-exported above from
 * `./local-preference.ts`). Absent headers = no route-log entry and no
 * behaviour change (C4 fail-open contract).
 */
export const LOCAL_ROUTE_HEADER = 'X-Local-Route';
/** Response header reporting why a request fell back off the local route (parent AC4). */
export const LOCAL_FALLBACK_REASON_HEADER = 'X-Local-Fallback-Reason';
/**
 * Pane-launch environment variable carrying a granted reservation ticket id
 * from the dispatcher to the spawned pi session (`send-to-pi.sh` /
 * `run-pi-agent.sh`). The Worklog pi extension (parent slice C4) turns it
 * into `X-Local-Reservation` on the pane's FIRST provider request.
 */
export const LOCAL_RESERVATION_TICKET_ENV = 'PI_LOCAL_RESERVATION_TICKET';
/** Hard floor for the poll interval (must not hammer the proxy). */
export const DOWNTIME_POLL_INTERVAL_FLOOR_MS = 10_000;
/** Defensive floor for the idle threshold (prevents immediate dispatch). */
export const DOWNTIME_IDLE_THRESHOLD_FLOOR_MS = 1_000;
export const DEFAULT_DOWNTIME_POLL_INTERVAL_MS = 10_000;
/**
 * Default LLM idle threshold: 60 s — the top of the measured 45–60 s knee
 * (48 h local-Qwen study: 5,022 turns / 451 sessions, session
 * `herdr-1796134878-626685-23472`). Returning sessions still quiet / owner
 * still mid-task per threshold (a collision = a return reclaiming a just-taken
 * slot):
 * | threshold | still quiet | mid-task |
 * | --------- | ----------- | -------- |
 * | 30 s | 4.1 % | 61 % |
 * | 45 s | 3.3 % | 59 % |
 * | 60 s | 3.1 % | 59 % |
 * | 75 s (superseded default) | 2.1 % | 63 % |
 * | 180 s | 1.5 % | 64 % |
 *
 * Mid-task share is flat 30 s→600 s, so 75 s's extra 15 s bought only ~1 pp (3.1 % → 2.1 %)
 * while discarding ~half the quiet windows (pool ≥ 75 s 8.5 %, ≥ 60 s 10.1 %, ≥ 30 s 17.3 %);
 * a collision costs cold-prefill 8 % → 31 % on 16–32 k prompts and first byte 3.2 s → 14.6 s.
 * Re-measured 2026-12-14/15 under the current cache (WL-0MXNNWGP1005CFLF; `docs/dev/idle-gate-hazard-remeasurement-2026-12-14.md`): still-quiet 7.63 / 5.70 / 4.65 / 3.57 / 2.90 % at 30/45/60/90/180 s, mid-task 85–87 % flat, <1 interruption/day moved, collision cold-prefill penalty gone — keep 60 s.
 *
 * Superseded "1-minute slot-exhaustion cooldown + margin" rationale
 * (WL-0MUV0VEFW007ZBB7): refuted — the boundary is not a cliff; returns are
 * only marginally quieter at 75 s than 60 s, owner mid-task equally often.
 */
export const DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS = 60_000;
export const SHIPPED_POOL_SIZE = 4; // shipped N=4 (llm-manager `session_slot_pool_size: 4`, LP-0MXXWGOKK004NA6U, 2026-12-22); pinned by `downtime-worker.idle.test.ts` AC3
/**
 * Number of pool slots kept FREE for interactive/operator work
 * (spare-capacity dispatch, parent WL-0MT32F90V008UAD2). One slot is enough
 * to keep the TUI usable while downtime work uses the rest of the pool.
 */
export const DOWNTIME_SPARE_CAPACITY_SLOTS = 1;
/**
 * Configured default for `downtimeRequiredFreeSlots`.
 *
 * This is a CEILING, not an assertion about the shipped pool size
 * (WL-0MX4TH1IZ002M5DU). The EFFECTIVE requirement is resolved against the
 * live pool by {@link resolveRequiredFreeSlots} as
 * `min(configured, total_slots - DOWNTIME_SPARE_CAPACITY_SLOTS)`, so one slot
 * always stays reserved for interactive work:
 *
 *  - shipped `N=4` (2026-12-22, llm-manager `LP-0MXXWGOKK004NA6U`) → **2 of 4**
 *    free — the ceiling 2 binds BELOW N−1=3 (spare capacity)
 *  - `N=3` → 2 of 3 (original parent intent); `N=2` → 1 of 2 (shipped 2026-10-17..2026-12-22)
 *  - `N<=1` → all slots free (no slot can be reserved)
 *
 * An explicit `0` keeps the legacy "ALL slots must be free" meaning. The
 * pre-fix literal default of 2 made spare-capacity dispatch INERT at N=2:
 * `requiredFreeSlots < total_slots` was `2 < 2` = false, so the tick fell
 * back to all-slots-free while its doc comment claimed "2 of 3".
 */
export const DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS = 2;
/**
 * Resolve the EFFECTIVE required-free-slots count for a live pool
 * (WL-0MX4TH1IZ002M5DU AC2).
 *
 * The configured value is a ceiling: it is capped at
 * `total_slots - DOWNTIME_SPARE_CAPACITY_SLOTS`, so the dispatcher always
 * keeps at least one slot free for interactive work whatever the engine
 * serves. `0` (and any non-positive value) keeps the legacy all-slots-free
 * meaning, and a pool of one slot or fewer cannot reserve anything, so it is
 * all-slots-free too. An ambiguous/non-finite `total_slots` is treated as
 * all-slots-free (the fail-closed reading: require everything).
 */
export function resolveRequiredFreeSlots(configured: number, totalSlots: number): number {
  if (!(configured > 0)) return 0; // explicit all-free override (legacy meaning)
  if (!Number.isFinite(totalSlots) || totalSlots <= 1) return 0;
  const spareCapacity = Math.max(0, Math.floor(totalSlots) - DOWNTIME_SPARE_CAPACITY_SLOTS);
  return Math.min(Math.round(configured), spareCapacity);
}
/**
 * Minimum free slots required for an AUDIT dispatch (parent
 * WL-0MT32F90V008UAD2 AC3, machine-wide budget WL-0MTF0KLO10043YAN AC4 /
 * WL-0MTII48OV008P2QU F5): an audit pane needs a second slot for its
 * Phase 2 child deep-analysis (`AUDIT_PHASE2_PARALLELISM=1` — the child
 * runs strictly after the parent, so parent + one child = 2 local slots,
 * WL-0MSORQ1RG005DGUS). Applied as an ADDITIONAL selection-time check on
 * the latest polled status; the idle-duration gate (configured N) is
 * unchanged. Single machine-wide budget (one leader poll, one snapshot) -
 * see WL-0MT50LKAK001EF5Q bounded concurrent dispatches: the same cap
 * source, no per-worklog duplication. `AUDIT_PHASE2_PARALLELISM=1` → 2
 * slots minimum. Keep 2 (2026-12-15 re-measurement, WL-0MXNNWGP1005CFLF: the
 * 190 `audit-tier-budget-skipped` blocks at `freeSlots = 1` were the only free-slot blocks).
 */
export const DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2;
/**
 * Minimum free slots required for a LEAF audit dispatch (parent
 * WL-0MSORQ8Y4004YT63 AC2, WL-0MVV1EZ8G006PSBE): a candidate with **no
 * children** is audited by a single Pi session, so a single free slot
 * suffices — the `AUDIT_PHASE2_PARALLELISM=1` child fan-out that
 * `DOWNTIME_AUDIT_MIN_FREE_SLOTS = 2` reserves capacity for cannot happen.
 * Applied ONLY when the candidate's scope is a trusted `'leaf'`; a
 * `'parent'` or an untrustworthy scope lookup keeps the
 * `DOWNTIME_AUDIT_MIN_FREE_SLOTS` gate (fail-closed via
 * `classifyAuditScope`). Never larger than the parent audit minimum: a leaf
 * audit must not demand more slots than a parent audit.
 */
export const DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS = 1;
/**
 * Default for the OPT-IN race-accepting leaf-audit variant
 * (`downtimeLeafAuditImmediate`, WL-0MVV1F1P1005PO5M, parent
 * WL-0MSORQ8Y4004YT63 AC5): **off**. The fail-closed policy is the shipped
 * default — a leaf audit waits for the same free slot to stay free for the
 * full idle threshold (C4) unless an operator explicitly accepts the race
 * that an interactive request grabs the slot before the audit's first call.
 */
export const DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE = false;
/**
 * Default for the offer-only mode (`downtimeOfferOnly`, WL-0MWDDHOK6009GJCC):
 * **off**. A dispatch-disabled instance performs NO coordination check-in and
 * offers nothing by default — behaviour is unchanged. When explicitly enabled
 * a disabled instance still performs the coordination check-in and offer
 * computation without ever polling the proxy, taking the leader lease,
 * claiming an item, reserving capacity or spawning a pane.
 */
export const DEFAULT_DOWNTIME_OFFER_ONLY = false;
/**
 * Minimum free slots required for a single-pane dispatch (implement /
 * plan / intake / scheduled tiers, parent WL-0MT32F90V008UAD2 AC3, F5
 * WL-0MTII48OV008P2QU single budget): each pane consumes exactly one local
 * slot, so ≥1 free slot suffices. Machine-wide, not per-worklog — shares
 * the single leader snapshot with WL-0MT50LKAK001EF5Q (one cap source).
 */
export const DOWNTIME_PANE_MIN_FREE_SLOTS = 1;
/**
 * Minimum interval between identical no-dispatch decision-log entries
 * (WL-0MU8808ZY0091JIA AC3): a healthy idle/gate-blocked loop must not flood
 * `.worklog/downtime-coordination.log`. A repeated refusal with the SAME
 * reason is suppressed until this window elapses; a reason CHANGE is always
 * logged immediately. 10 minutes → at most 6 identical lines per hour.
 */
export const DOWNTIME_DECISION_LOG_MIN_INTERVAL_MS = 10 * 60_000;
// The header-token mapper now lives in its own module so this registry stays
// under the split family's 1,000-line ceiling (WL-0MX1V0KT00086GWB); re-exported
// here so every existing `./downtime-worker.constants.js` consumer is unchanged.
export { decisionHeaderToken } from './downtime-worker.decision-token.js';
/**
 * Neutral outcome reason for a relaxed leaf-audit tick whose pinned candidate
 * could not be dispatched (WL-0MVV1F0HK009JQAP C4): the slot was reserved for
 * the pinned audit item and nothing else may consume it, so the tick ends
 * WITHOUT a candidate rather than with a competing tier.
 *
 * Deliberately distinct from `no-candidate`: the backlog is not empty and the
 * relaxed slot is a reservation, so this must never enter the no-candidate
 * cooldown (or count as a strike) — polling resumes on the next idle band.
 */
export const LEAF_AUDIT_PIN_HOLD_REASON = 'leaf-audit-pin-hold';
/**
 * Schema-v2 capacity evidence attached to a no-dispatch decision entry
 * (LP-0MVGDUVGE0024YAI): the pool summary, payload version and the observed
 * per-slot lease/phase/ETA detail. Purely observability — no gate reads it.
 */
interface CapacityEvidence {
  capacityHint?: string;
  statusSchemaVersion?: number;
  idleLeasedSlots?: number;
  generatingSlots?: number;
  slotPhases?: Record<string, string>;
  slotPrefillEtaSeconds?: Record<string, number>;
  /**
   * Prefill serialisation-gate evidence (LP-0MVGDUUV3001XFRJ,
   * WL-0MVHSZRZQ00482QX): the in-flight/cap counters, the live gate waiters
   * and the prefill-ETA guard's queue ETA / admission budget. Attached to
   * every polled decision so a paced stop is diagnosable from the log alone.
   */
  prefillsInFlight?: number;
  maxConcurrentPrefills?: number;
  prefillGateWaiters?: number;
  prefillBudgetSeconds?: number;
  queueEtaSeconds?: number;
  /**
   * Occupancy/calibration evidence (parent WL-0MVPRZU0A000TSWD AC3): the
   * wait behind OTHER in-flight prefills, the busy-slot count that wait is
   * composed of, and whether the proxy's estimate is calibrated. Recorded
   * whenever served — on a legacy proxy (fields absent) they are simply
   * omitted — so a paced tick is diagnosable from the log alone.
   */
  queueEtaOccupancySeconds?: number;
  queueEtaBusySlots?: number;
  prefillEtaCalibrated?: boolean;
  /**
   * Authoritative local idle-age evidence (LP-0MVGD9Z8Z0055Y5J,
   * WL-0MVHSZR9C0012NQY): the proxy's reported idle age in seconds and the
   * source of the last local activity. Observability only — they let an
   * operator see WHY a tick was admitted or deferred without reading the
   * proxy. Absent on pre-feature proxies (and when malformed).
   */
  /**
   * Slot-snapshot staleness evidence (WL-0MW1VITA8009RLHQ): which part of the
   * proxy payload is last-known (`slots_stale`, `slots_detail_stale`,
   * `slot_counts_stale`) plus the proxy's abandoned-slot count. Recorded on
   * every polled decision when served, so a refusal caused by a frozen snapshot
   * is attributable from the decision log alone — the 2026-11-04 outage served
   * detail-stale/counts-fresh for eight hours and the distinction never reached
   * the log. Absent on pre-feature proxies (log shape unchanged). EVIDENCE
   * ONLY: these never admit or refuse a dispatch.
   */
  slotsStale?: boolean;
  slotsDetailStale?: boolean;
  slotCountsStale?: boolean;
  localAbandonedSlots?: number;
  localIdleSeconds?: number;
  localLastActivitySource?: string;
}
/**
 * Evidence fields shared by EVERY polled no-dispatch decision entry
 * (WL-0MU8808ZY0091JIA). Extracted from `recordDecision` so the
 * capacity-starvation observation (WL-0MVKNC2N50025HXE AC3) carries exactly
 * the same evidence schema as the refusal it extends — one shape, no
 * duplication, and an unchanged on-disk format for existing readers.
 */
export interface DecisionEntryFields extends CapacityEvidence {
  freeSlots: number;
  totalSlots: number;
  ownerPresent: boolean;
  runningPanes: number | null;
  contentionDepth: number;
  /**
   * Per-project fairness accounting (WL-0MWKY141H002LULI, parent
   * WL-0MWKE9VF800101V9 AC3): the root selection put first this tick, the root
   * whose offer was consumed (successful dispatches only) and that root's
   * consecutive run length including this dispatch. Additive and optional —
   * every non-fairness decision entry keeps its existing shape.
   */
  selectedRoot?: string | null;
  dispatchingRoot?: string;
  consecutiveRunLength?: number;
  candidateRootCount?: number; heldRoots?: Array<{ root: string; heldReason: string; windowSize?: number; heldUntil?: string }>; heldReason?: string; // WL-0MXPE7FAE006263S held-demand denominator evidence (absent when no root held)
  rootOfferSummary?: Array<{ root: string; offerCount: number; heldReason?: string }>; // WL-0MXSUUAVW0075ENX no-dispatch per-root offer summary (absent when no root known)
  /** Depth-aware audit-batch metadata (parent WL-0MVEDM8OT007WDRS AC5). */
  auditBatchDepth?: number;
  /** Overnight hold evidence (WL-0MY1N7RMH000PCOR): audit-eligible depth that armed the hold. */
  auditEligibleDepth?: number;
  auditBatchCap?: number;
  auditBatchRemaining?: number;
  /** Why an armed batch ended (`cap` reached / `depth` dropped, AC5). */
  auditBatchEndReason?: string;
  /**
   * Budget-relief evidence (WL-0MWTAD9NV000IVK5 AC9): present when a
   * model-blocked pane raised this kind's cap (`reason: 'model-blocked'`), or
   * when the cooldown signal was unreadable (`reason:
   * 'model-cooldown-unreadable'`, no relief). `budget.max` is the effective cap.
   */
  budgetRelief?: BudgetReliefEvidence;
  /**
   * Local-capacity reservation evidence (parent WL-0MVIKRFP0005JDL8 AC4,
   * slice C2): recorded on every polled decision entry produced by a
   * dispatch attempt that asked the proxy for a ticket. `reservationTicket`
   * is the granted gate ticket (id + grant time), `admit` is the proxy's
   * verdict for this poll, `projectedWaitS` its projected wait before local
   * capacity and `retryAfterS` its `retry_after_s` deferral advice (refusals
   * only). `reservationReleased` marks a granted ticket that could not be
   * forwarded to a pane (spawn failure) and is therefore treated as
   * released/expired — a ticket is never leaked or reused. Observability
   * only: no gate reads these fields, and an older proxy (fail-open)
   * records none of them.
   */
  reservationTicket?: { id: string; grantedAt: string };
  admit?: boolean;
  projectedWaitS?: number;
  retryAfterS?: number;
  reservationReleased?: boolean;
  /**
   * The proxy's OWN refusal reason (`reservation-refused` entries only,
   * parent AC3 slice C3). The entry's `reason` is the grouped
   * `reservation-refused` token (so the header reads `reservation-lost`,
   * distinct from a paced `prefill-gate`/`prefill-cap` stop) and this field
   * preserves the proxy's open vocabulary for diagnosis.
   */
  reservationReason?: string;
  /**
   * Launches this instance made in the current idle window that the proxy's
   * `local_prefills_in_flight` has not yet accounted for (parent AC3 slice
   * C3; the entry's reason is `idle-window-spent`). Evidence only — the
   * guard itself refuses the tick before any dispatch attempt.
   */
  pendingLaunches?: number;
  /**
   * Host-CPU gate evidence (WL-0MVK0UO3Q002TXW6 AC4): the measured host CPU
   * utilisation (0–100 %), its source (`proc-stat` delta vs `loadavg`
   * fallback) and the configured threshold. Present on a `cpu-saturated`
   * refusal so the hold is diagnosable from the decision log alone; absent on
   * every non-CPU decision, which keeps the existing log shape.
   */
  hostCpuPercent?: number;
  hostCpuSource?: HostCpuSource;
  cpuGatePercent?: number;
  /** Audit-tier budget-skip evidence (WL-0MVR8FI4Q0007CGR AC5): the local dispatch budget and the skipped tier. */
  capacityBudget?: number;
  effectiveFreeSlots?: number;
  skippedTier?: string;
  /** Failing exchange on a fail-closed audit-budget refusal (`audit-budget-unknown`): `http-404` / `timeout` / `network` / `http-<status>` / `bad-body` / `seam-absent` (WL-0MWDDHVF2004PTYX AC3). */
  detail?: string;
  /** Tooling-failure evidence on a `wl-error` row (WL-0MXTXVRDP000X9OK): the failing `wl` error text (same field the check-in rows use) and call (`command`). */
  error?: string; command?: string;
  /** Dry-run probe evidence (WL-0MXAH6G4V004B6GN): verdict + fail-open exchange. */
  capacityProbeVerdict?: string;
  capacityProbeReason?: string;
  /**
   * Leaf-audit tick-admission evidence (WL-0MVV1F0HK009JQAP C4). On the
   * non-blocking `leaf-audit-admission` observation: the pinned audit item and
   * its classified scope, the per-slot `thresholdMetCount` that admitted it and
   * the configured `downtimeRequiredFreeSlots` the tick relaxed. The same four
   * fields annotate the `audit-tier-budget-skipped` observation emitted when the
   * relaxed band held only a parent candidate. Together they make a relaxed
   * tick — and its fail-closed counterpart — diagnosable from the log alone.
   */
  leafAuditItemId?: string;
  leafAuditScope?: string;
  thresholdMetCount?: number;
  requiredFreeSlots?: number;
  /**
   * The `downtimeLeafAuditImmediate` toggle state that produced this decision
   * (WL-0MVV1F1P1005PO5M): `true` on the opt-in race-accepting variant (the
   * idle-threshold wait was bypassed), `false` on the default C4 admission.
   * Recorded on both the `leaf-audit-admission` observation and its
   * `audit-tier-budget-skipped` parent-only counterpart, so a relaxed tick —
   * or its absence — is attributable to the toggle from the log alone.
   */
  leafAuditImmediate?: boolean;
  /**
   * Per-offer dispatch-time rejections (WL-0MVR8FKMU009XTED AC2): present on a
   * coordination-mode refusal that rejected one or more offers, so each
   * rejected entry's work item, worklog root and gate are recoverable from the
   * decision log alone. Absent when the refusal came from another path.
   */
  offerRejections?: Array<{
    workItemId: string;
    worklogRoot: string;
    gate: string;
    assignee?: string;
  }>;
  /**
   * Host-budget evidence (WL-0MVXY0ZYW009NEJD F5 AC1/AC3): the refused tier's
   * observed in-flight count and cap, copied verbatim from the dispatch
   * outcome's `budget` field. Present only on a host-budget refusal, so the
   * decision log, the stderr skip line and the worklist counter quote the same
   * `live`/`max` figures and can never disagree.
   */
  budget?: HostBudgetEvidence;
  /**
   * Audit-budget clarity evidence (WL-0MX1UYPAH006C0BU): on an
   * `audit-budget-saturated` / `audit-budget-unknown` no-dispatch entry, the
   * head read's advertised buckets plus the non-audit holds recorded outside
   * `offerRejections` (the silent `host-budget-implement` hold with its
   * `live`/`max`). It states WHY no non-audit offer dispatched without
   * changing the terminal reason or the per-offer attribution.
   */
  auditBudgetClarity?: AuditBudgetClarityEvidence;
  /** Audit-lease renewal evidence (WL-0MXMH5WB10025E19 AC3–AC5) on the four lease-lifecycle observations; absent on every other entry. */
  itemId?: string; paneId?: string; nextDueAt?: number; renewCount?: number; renewBound?: number; observedAt?: number;
}
export function capacityEvidence(
  status: LlamaStatus,
  slots: LlamaSlot[] | null,
): CapacityEvidence {
  const evidence: CapacityEvidence = {};
  // Snapshot-staleness evidence (WL-0MW1VITA8009RLHQ): attached BEFORE the
  // `slots === null` early return below, because the unusable-detail case is
  // exactly when an operator needs to know which signal was stale.
  if (typeof status.slots_stale === 'boolean') evidence.slotsStale = status.slots_stale;
  if (typeof status.slots_detail_stale === 'boolean') {
    evidence.slotsDetailStale = status.slots_detail_stale;
  }
  if (typeof status.slot_counts_stale === 'boolean') {
    evidence.slotCountsStale = status.slot_counts_stale;
  }
  if (typeof status.local_abandoned_slots === 'number') {
    evidence.localAbandonedSlots = status.local_abandoned_slots;
  }
  if (status.capacity_hint !== undefined) evidence.capacityHint = status.capacity_hint;
  if (status.status_schema_version !== undefined) {
    evidence.statusSchemaVersion = status.status_schema_version;
  }
  // Prefill serialisation-gate evidence (WL-0MVHSZRZQ00482QX): recorded on
  // every polled decision (even when the per-slot detail is unusable) so a
  // paced tick always shows the proxy's own gate state.
  if (typeof status.local_prefills_in_flight === 'number') {
    evidence.prefillsInFlight = status.local_prefills_in_flight;
  }
  if (typeof status.local_max_concurrent_prefills === 'number') {
    evidence.maxConcurrentPrefills = status.local_max_concurrent_prefills;
  }
  if (typeof status.prefill_gate_waiters === 'number') {
    evidence.prefillGateWaiters = status.prefill_gate_waiters;
  }
  if (typeof status.prefill_budget_seconds === 'number') {
    evidence.prefillBudgetSeconds = status.prefill_budget_seconds;
  }
  if (typeof status.queue_eta_seconds === 'number') {
    evidence.queueEtaSeconds = status.queue_eta_seconds;
  }
  // Occupancy/calibration terms (parent WL-0MVPRZU0A000TSWD AC3): extracted
  // whenever served so a paced stop shows "waiting behind other prefills"
  // apart from "waiting on my own cold prefill"; absent on a legacy proxy.
  if (typeof status.queue_eta_occupancy_seconds === 'number') {
    evidence.queueEtaOccupancySeconds = status.queue_eta_occupancy_seconds;
  }
  if (typeof status.queue_eta_busy_slots === 'number') {
    evidence.queueEtaBusySlots = status.queue_eta_busy_slots;
  }
  if (typeof status.prefill_eta_calibrated === 'boolean') {
    evidence.prefillEtaCalibrated = status.prefill_eta_calibrated;
  }
  // Idle-age evidence is attached on EVERY polled decision (even when the
  // per-slot detail is unusable) so a refused/deferred tick always shows the
  // proxy's own idle-age answer (WL-0MVHSZR9C0012NQY AC7).
  const idleSeconds = reportedIdleSeconds(status);
  if (idleSeconds !== null) evidence.localIdleSeconds = idleSeconds;
  if (status.local_last_activity_source !== undefined) {
    evidence.localLastActivitySource = status.local_last_activity_source;
  }
  if (slots === null) return evidence;
  if (slots.some((slot) => slot.lease_state !== undefined)) {
    evidence.idleLeasedSlots = slots.filter(
      (slot) => slot.lease_state === 'idle_leased',
    ).length;
    evidence.generatingSlots = slots.filter(
      (slot) => slot.lease_state === 'generating',
    ).length;
  }
  const phases: Record<string, string> = {};
  const etas: Record<string, number> = {};
  for (const slot of slots) {
    if (slot.phase !== undefined && slot.phase !== null) phases[slot.slot_id] = slot.phase;
    if (typeof slot.prefill_eta_seconds === 'number') {
      etas[slot.slot_id] = slot.prefill_eta_seconds;
    }
  }
  if (Object.keys(phases).length > 0) evidence.slotPhases = phases;
  if (Object.keys(etas).length > 0) evidence.slotPrefillEtaSeconds = etas;
  return evidence;
}
/** Sane floor for the no-candidate cooldown (the pause cannot be disabled or set trivially small). */
export const DOWNTIME_NO_CANDIDATE_COOLDOWN_FLOOR_MS = 60_000;
/** Default pause after a genuine empty backlog: 60 minutes. */
export const DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS = 3_600_000;
/**
 * Default minimum cooldown (WL-0MUKYERLZ006ELL5) between successive downtime
 * dispatches of the same `(item, kind)` after a pane closed WITHOUT reaching a
 * terminal stage (`agent-ended-no-terminal`, `audit-ended-no-result`, or any
 * future non-terminal code). Prevents a repeatedly failing session from being
 * re-selected immediately and wasting local-LLM slots. Default 30 minutes.
 */
export const DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS = 30 * 60 * 1000;
/**
 * Hard floor for the non-terminal cooldown (1 minute): a defensive minimum so
 * the control cannot be disabled or set trivially small (no immediate retry).
 */
export const DOWNTIME_NON_TERMINAL_COOLDOWN_FLOOR_MS = 60 * 1000;
/**
 * Hard ceiling for the non-terminal cooldown (24 hours): above this a
 * repeatedly-failing item could be stranded indefinitely.
 */
export const DOWNTIME_NON_TERMINAL_COOLDOWN_MAX_MS = 24 * 60 * 60 * 1000;
/**
 * Default per-item, per-kind dispatch-ATTEMPT cap (WL-0MUKYEXMK0033MFK).
 *
 * After this many dispatch attempts (panes opened) for the same `(item,
 * kind)` at the SAME worklog stage, the item is excluded from further
 * automatic dispatch of that kind and flagged for producer review. Chosen
 * from the observed pattern (2–4 non-terminal retries before human
 * intervention is warranted).
 */
export { PRODUCER_REVIEW_DEFAULT_MAX_ATTEMPTS as DEFAULT_DOWNTIME_MAX_ATTEMPTS } from '@worklog/shared/producer-review-provenance';
/** Hard floor for `maxAttempts` (1): at least one automatic attempt is always allowed. */
export const DOWNTIME_MAX_ATTEMPTS_MIN = 1;
/** Hard ceiling for `maxAttempts` (10): above this the cap is effectively disabled. */
export const DOWNTIME_MAX_ATTEMPTS_MAX = 10;
/**
 * Default depth-aware audit-batch cap (`downtimeAuditBatchMax`, parent
 * WL-0MVEDM8OT007WDRS AC1).
 *
 * Bounds how many SEQUENTIAL audit dispatches one continuous idle window
 * may issue when the audit-eligible depth reaches `browseItemCount`. The
 * default `2` is conservative: batching is on (the queue drains without a
 * fresh full idle period between audits) but the per-window LLM load stays
 * small.
 */
export const DEFAULT_DOWNTIME_AUDIT_BATCH_MAX = 2;
/**
 * Hard floor for `downtimeAuditBatchMax` (1): `1` means batching OFF and
 * restores the legacy single-dispatch-per-idle-window behaviour.
 */
export const DOWNTIME_AUDIT_BATCH_MAX_MIN = 1;
/**
 * Hard ceiling for `downtimeAuditBatchMax` (5): mirrors the audit skill's
 * `AUDIT_BATCH_MAX_ITEMS` — above this the per-window LLM load is unbounded.
 */
export const DOWNTIME_AUDIT_BATCH_MAX_MAX = 5;
/**
 * Per-process dispatch-PIPELINE single-flight bound (WL-0MT50LKAK001EF5Q).
 *
 * This bounds PIPELINES (claim → marker → spawn), NOT live panes. There is
 * deliberately NO client-side limit on the number of dispatched panes
 * (WL-0MU2EP6JL006A1U3): panes stay open until an operator closes them, so a
 * pane count can never be the concurrency limiter — the local LLM idle /
 * free-slot check is (each running agent holds a proxy slot/lease).
 */
export const DISPATCH_PIPELINE_SINGLE_FLIGHT = 1;
/**
 * Default review-queue depth threshold (`browseItemCount`, parent
 * WL-0MT2UQWOR007CYY9): when the ROOT-ONLY `completed`/`in_review` count
 * reaches this, the review queue is "deep" and NON-CRITICAL implement
 * dispatch is held until audits / producer review drain it back below.
 * Re-read live from settings each tick (no restart); root-only counting
 * via `wl list --status completed --stage in_review --root-only --json`.
 *
 * The canonical definition lives in the leaf `browse-window.ts` module
 * (shared with the TUI sprint view without an import cycle,
 * WL-0MUNS8X97007C9H9 AC1); re-exported here for backward compatibility.
 */
export { DEFAULT_BROWSE_ITEM_COUNT } from './browse-window.js';
/**
 * Growth step (in items) for the dispatcher's whole-backlog window walk
 * (WL-0MU6UL3GQ0015AA5; widened to the whole backlog by WL-0MW9XS0XR007K1TH,
 * superseding the critical-only restriction of WL-0MUNS8X97007C9H9 AC2/AC4).
 *
 * The dispatcher's initial head is the rendered sprint view, so a window
 * EXTENSION re-reads the SAME ranking path with a larger window and scans only
 * the newly visible items. The window grows geometrically —
 * `max(current.length + DOWNTIME_DISPATCH_EXTEND_MAX, current.length * 2)` — so
 * a deep item is reached in O(log n) reads rather than one read per 30 items.
 *
 * EVERY ranked item beyond the head is eligible (critical and non-critical), so
 * any work item is dispatchable; the extension is a window, never a second
 * ranking. The TUI worklist still shows exactly `browseItemCount` items
 * (clamped 1–50) — the window bounds rendering only.
 */
export const DOWNTIME_DISPATCH_EXTEND_MAX = 30;
/**
 * Hard cap on the number of window-extension reads in one walk
 * (WL-0MW9XS0XR007K1TH AC8).
 *
 * Geometric growth means a realistic backlog is exhausted in a handful of
 * reads; this bound is a defensive stop so a pathological backing read (e.g. a
 * mocking/looping provider that keeps returning "new" items) can never wedge
 * the idle tick in an unbounded loop. At the cap the walk stops and the caller
 * proceeds with what it has collected.
 */
export const DOWNTIME_DISPATCH_EXTEND_MAX_ROUNDS = 20;
/**
 * Audit-tier recency window: a completed/in_review candidate is only
 * dispatched for audit when it was modified within the last 7 days.
 */
export const DOWNTIME_AUDIT_RECENCY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Stale-audit window (WL-0MT3PHW4I002SNOV): an audit dispatch marker older
 * than this is treated as stale — the audit pane may have crashed without
 * updating the work item — and is ignored by the active-audit single-flight
 * check, so a NEW audit dispatch can proceed. Only one audit is active at a
 * time during downtime dispatch.
 */
export const DOWNTIME_AUDIT_STALE_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours
/**
 * Leaked-audit-slot grace window (WL-0MX1V0KT00086GWB AC1, parent
 * WL-0MX1QOWNX003CO98): how long a proxy/local audit disagreement must PERSIST
 * before the dispatcher treats it as a leaked proxy lease rather than a
 * genuinely busy proxy. Default 10 minutes.
 *
 * Rationale for the default: the window must be longer than any plausible
 * dispatch/release race (a claim, spawn and abort all settle in seconds — an
 * enriched entry while a release is still in flight would be noise) and
 * shorter than {@link DOWNTIME_AUDIT_STALE_WINDOW_MS} (2 h), the local
 * ledger's own staleness bound. Ten minutes sits comfortably between the two:
 * short enough that a stuck slot costs a coffee break, not half a shift, and
 * long enough that no normal acquire→abort→release cycle can trip it.
 *
 * The window is a RECOVERY BUDGET, never an admission override: the proxy
 * stays authoritative, so a window that elapses only makes the divergence
 * EVIDENCE richer — it never admits a dispatch the proxy refused and never
 * releases a lease a genuinely live heartbeat/expiry still covers (AC4).
 *
 * Overridable with {@link AUDIT_LEAK_GRACE_WINDOW_ENV}, so an operator can
 * tune the sensitivity without a code edit.
 */
export const DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
/**
 * Environment variable overriding
 * {@link DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS} (a plain env knob, not a
 * persisted setting, so it reverts with the environment). A set, non-empty
 * value that parses as a positive integer number of milliseconds wins;
 * absent/blank/invalid values keep the default.
 */
export const AUDIT_LEAK_GRACE_WINDOW_ENV = 'HERDR_AUDIT_LEAK_GRACE_WINDOW_MS';
/**
 * Resolve the leaked-audit-slot grace window: the
 * {@link AUDIT_LEAK_GRACE_WINDOW_ENV} override when it parses as a positive
 * finite number of milliseconds, otherwise
 * {@link DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS}. Read per call beside the
 * constant so a tuning change needs no rebuild.
 */
export function resolveAuditLeakGraceWindowMs(
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const raw = env[AUDIT_LEAK_GRACE_WINDOW_ENV];
  if (raw === undefined) return DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS;
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS;
  }
  return parsed;
}
/**
 * Default dispatched success-marker staleness window (WL-0MU6UL0RJ008IHGT):
 * a SUCCESS dispatch marker whose item is STILL at the marker's dispatched-at
 * stage is released once its age exceeds this window — a pane that spawned
 * but whose agent never advanced the item (crash, manual close, silent
 * failure) must not strand the item permanently. Default 24 hours.
 *
 * Reused as the peer-entry liveness window by `hasPeerOffer`
 * (WL-0MVR8GDJ3008WY3Y AC7): a coordination entry older than this window is
 * treated as an absent peer. One number for both keeps a dispatched-but-dead
 * instance from lingering in either the marker ledger or the offer list.
 */
export const DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS = 24 * 60 * 60 * 1000;
/**
 * Pane-lifecycle monitor cadence (WL-0MU308WSF0002JWN): the worker re-checks
 * dispatched panes for terminal states at most once per this interval,
 * bounding the per-tick worklog queries ("reasonable polling cadence" —
 * parent Constraint) while still closing completed panes promptly. Overridable
 * per tick via the optional `paneLifecycleIntervalMs` config field.
 *
 * NOTE: the monitor itself is currently DISABLED — see
 * `PANE_LIFECYCLE_MONITOR_ENABLED` below.
 */
export const DOWNTIME_PANE_LIFECYCLE_INTERVAL_MS = 30_000;
/**
 * Mechanism B (dispatch-monitor pane auto-close, `pane-lifecycle.ts`) is
 * DISABLED (WL-0MUMEKDK0008LKH8).
 *
 * The classifier was observed to close panes prematurely (stage-propagation
 * lag; `requires-attention` outcomes still closing) and to race with the
 * scheduled reaper (Mechanism A) — the two mechanisms share only a
 * non-atomic idempotency key, so a pane could be closed twice. It is switched
 * off here until its design is revisited; the scheduled reaper
 * (`pane-close-scheduler.ts`) is the only active auto-close path. The
 * classifier and its unit tests are retained for that future redesign — do
 * not re-enable without reworking the double-close race. See
 * `docs/dev/downtime-dispatcher.md` and `packages/herdr/README.md`.
 *
 * Record ownership (WL-0MWJ7QYX0001KAQX AC1): because this monitor never runs,
 * its `recordPaneClose` writer (rolling-log `entryType:'pane-close'` record +
 * host-budget/audit-lease releases) is INTENTIONALLY RETAINED for the same
 * redesign — the scheduled reaper now owns that record in production, in one
 * close block with its own releases.
 */
export const PANE_LIFECYCLE_MONITOR_ENABLED: boolean = false;
/**
 * Hard floor for the success-marker staleness window (1 h): below this the
 * age release would fire while a dispatched pane is plausibly still running,
 * weakening duplicate-dispatch protection for genuinely in-flight work.
 */
export const DOWNTIME_MARKER_STALE_WINDOW_FLOOR_MS = 60 * 60 * 1000;
/**
 * Hard ceiling for the success-marker staleness window (7 days): above this
 * a stranded item could be excluded for a week, reintroducing the original
 * permanent-stranding failure mode at a large but bounded scale.
 */
export const DOWNTIME_MARKER_STALE_WINDOW_MAX_MS = 7 * 24 * 60 * 60 * 1000;
/**
 * Default for the pre-dispatch stalled-work scan (WL-0MUYMBK6H005PY16):
 * enabled. The scan prefers resuming an existing stalled pane over opening a
 * new one; it can be turned off without a code change.
 */
export const DEFAULT_DOWNTIME_STALL_SCAN_ENABLED = true;
/**
 * Default stall threshold (WL-0MUYMBK6H005PY16): 5 minutes, aligned with the
 * pane-closure reaper's grace period. A pane is a stall candidate only once
 * its not-`working` state has persisted at least this long.
 */
export const DEFAULT_DOWNTIME_STALL_THRESHOLD_MS = 5 * 60 * 1000;
/**
 * Hard floor for the stall threshold (60 s): below this the scan would resume
 * panes that are merely between tool calls, hijacking active sessions.
 */
export const MIN_DOWNTIME_STALL_THRESHOLD_MS = 60 * 1000;
/**
 * Hard ceiling for the stall threshold (60 min): above this a genuinely
 * stalled pane could sit unattended for over an hour, defeating the feature.
 */
export const MAX_DOWNTIME_STALL_THRESHOLD_MS = 60 * 60 * 1000;
/**
 * Default progress window before a live-agent pane is reported as
 * long-running (WL-0MVKNC2N50025HXE AC2): 3 hours. Comfortably longer than a
 * legitimate implement/audit session's normal stage transition, while short
 * enough that an overnight session making no progress surfaces the same night.
 *
 * Defined here (the dispatcher's settings owner) so `long-running-panes.ts`
 * imports it and the worker needs only a TYPE import of that module — no
 * runtime import cycle (the same layering as the stall threshold).
 */
export const DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS = 3 * 60 * 60 * 1000;
/** Hard floor for the long-running window (1 h) — below this, normal sessions alert. */
export const DOWNTIME_LONG_RUNNING_THRESHOLD_FLOOR_MS = 60 * 60 * 1000;
/** Hard ceiling for the long-running window (48 h). */
export const DOWNTIME_LONG_RUNNING_THRESHOLD_MAX_MS = 48 * 60 * 60 * 1000;
/**
 * Three-strike rule: this many consecutive CLI-error dispatch outcomes
 * pause the worker entirely (after logging the persistent error).
 */
export const DOWNTIME_ERROR_STRIKE_LIMIT = 3;
/**
 * Timeout for the downtime worker's `wl` CLI invocations (`getNextItem` /
 * `getNextAuditCandidate` in index.ts): a hung `wl` child must be killed
 * and the lookup fail closed (a CLI-error strike) within a bounded time
 * instead of wedging the dispatch task until the pane restarts
 * (WL-0MSJIPHD0001L1J9). 10s is comfortably above the healthy ~0.15s wl
 * latency and below the CLI's own 60s safety timeout (used as the upper
 * bound for this value).
 */
export const DOWNTIME_WL_TIMEOUT_MS = 10_000;
/**
 * Bounded transient-retry for `wl` CLI invocations (WL-0MTOTCETU004YYIU
 * AC3): a single `SQLITE_BUSY` / `database is locked` / timeout is a
 * transient contention that must not burn a strike. The caller retries
 * with exponential backoff within the same dispatch tick so one transient
 * does not cascade into the three-strike 60-min cooldown. Only the
 * patterns below are retried — parse/author-gate errors fail fast.
 */
export function isTransientDowntimeError(message: string): boolean {
  const m = message.toLowerCase();
  if (m.includes('sqlite_busy') || m.includes('sqlite busy')) return true;
  if (m.includes('database is locked') || m.includes('database table is locked')) return true;
  // "database busy" variants — better-sqlite3 busy_timeout contention
  if (m.includes('database') && m.includes('busy')) return true;
  return false;
}
/**
 * Execute `fn` with bounded retry on transient `wl` errors only.
 * Retries `retries` times (default 2 → up to 3 total attempts) with
 * exponential backoff `baseDelayMs * 2^attempt` (default 50ms → 50,100ms).
 * Non-transient errors throw immediately. The total extra wall-clock
 * added is < 200ms so the tick stays well inside DOWNTIME_RUN_TIMEOUT_MS.
 */
export async function withTransientRetry<T>(
  fn: () => Promise<T>,
  retries = 2,
  baseDelayMs = 50,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const transient = isTransientDowntimeError(msg);
      if (!transient || attempt === retries) throw err;
      const delay = baseDelayMs * (1 << attempt);
      await new Promise<void>((r) => setTimeout(r, delay));
    }
  }
  throw lastErr as Error;
}
/**
 * Scheduler-level watchdog bound for ONE downtime-worker tick run
 * (WL-0MSJIPHD0001L1J9): the maximum wall-clock time a scheduler run may
 * take before it is abandoned and the task's single-flight flag is reset so
 * the next tick retries — a hung run can never permanently wedge the
 * downtime task. Chosen comfortably above the worst-case bounded dispatch
 * path (5s proxy poll + up to three 10s wl lookups + 3s claim + 5s dispatch
 * comment ≈ 45s) so healthy runs never trip it, while a hung run still
 * recovers within a minute instead of wedging until a pane restart.
 */
export const DOWNTIME_RUN_TIMEOUT_MS = 60_000;
export const DEFAULT_DOWNTIME_PROXY_URL = 'http://192.168.0.199:8000';
export const DEFAULT_DOWNTIME_MODEL = 'plan';
/**
 * Default coordination check-in interval: 5 minutes (WL-0MTMPSCL8000O45H,
 * parent AC3 — was 30 min). Every instance re-verifies/updates its entry
 * in the shared coordination file at this cadence. The leader checks in
 * more often (WL-0MTOCBP1D009P4U3) — see DEFAULT_LEADER_CHECK_IN_MS.
 */
export const DEFAULT_COORDINATION_CHECK_IN_MS = 5 * 60 * 1000;
/**
 * Leader coordination check-in interval (WL-0MTOCBP1D009P4U3): the leader
 * re-offers every 4 minutes so offers stay fresh and the lease is renewed
 * inside the 5-minute TTL with ~1 min grace. Non-leaders use
 * DEFAULT_COORDINATION_CHECK_IN_MS (5 min, WL-0MTMPSCL8000O45H).
 */
export const DEFAULT_LEADER_CHECK_IN_MS = 4 * 60 * 1000;
/**
 * Default dead-coordination-entry staleness window (settings key
 * `downtimeCoordinationEntryStaleMs`, WL-0MWFJTULD005DTQI): twice the
 * coordination check-in cadence (2 × 5 min = 10 min), so ONE missed
 * check-in is tolerated while an instance that stopped checking in is
 * removed on the leader's next leader tick.
 *
 * Derived from {@link DEFAULT_COORDINATION_CHECK_IN_MS}, NEVER a hard-coded
 * 10-minute literal, so tightening/loosening the check-in cadence retunes
 * the default with it.
 *
 * WHY THE CADENCE AND NOT THE LEASE TTL: dead-entry pruning decides whether
 * a Follower stopped checking in. Followers hold NO dispatch lease — the
 * 5-minute lease TTL belongs to the elected leader only — so the lease TTL
 * says nothing about a follower's liveness. The check-in cadence is the one
 * interval every instance (leader and follower alike) promises to refresh
 * within, so staleness is measured against it: one missed check-in is
 * tolerated, a second one is a dead instance.
 */
export const DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS =
  2 * DEFAULT_COORDINATION_CHECK_IN_MS;
/**
 * Hard floor for the dead-entry staleness window: ONE full check-in interval
 * ({@link DEFAULT_COORDINATION_CHECK_IN_MS}). A follower that refreshes on
 * the cadence is never older than the floor, and `pruneDeadEntries` keeps an
 * entry whose age is ≤ the window (boundary inclusive), so a window clamped
 * down to the floor can never prune a live, cadence-refreshing follower —
 * anything below the floor would prune the very followers the leader needs
 * before their next check-in lands.
 */
export const DOWNTIME_COORDINATION_ENTRY_STALE_FLOOR_MS =
  DEFAULT_COORDINATION_CHECK_IN_MS;
/**
 * Hard ceiling for the dead-entry staleness window (24 h): above this a
 * crashed instance's ghost offer could linger for days, defeating the whole
 * purpose of dead-entry pruning.
 */
export const DOWNTIME_COORDINATION_ENTRY_STALE_MAX_MS = 24 * 60 * 60 * 1000;
/**
 * Default dead-entry staleness window (WL-0MWFJTKGM006BHLQ): twice the
 * coordination check-in cadence (2 × 5 min = 10 min), so ONE missed
 * check-in is tolerated while an instance that stopped checking in is
 * removed on the leader's next leader tick. Landed hard-coded in that
 * child; the settings key and clamp arrived in the sibling settings child
 * (WL-0MWFJTULD005DTQI), so this is now an alias of
 * {@link DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS} — the configurable
 * default that the leader tick resolves before calling
 * {@link pruneDeadEntries} — keeping `pruneDeadEntries`' own fallback a
 * single source of truth.
 */
export const DEFAULT_COORDINATION_STALE_WINDOW_MS =
  DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS;
/**
 * Maximum local DISPATCH-lease TTL (seconds) the llama-proxy can hold a
 * local slot — the cross-repo contract from `llm-manager`
 * (`proxy/proxy/router_helpers.py`, WL-0MU8809SZ0022VZG).
 *
 * The lease is ADAPTIVE, not a fixed ~180 s: a static base plus
 * generation-proportional extension, capped at
 * `local_dispatch_lease_max_seconds` (default 1500 s), with chunk/prefill
 * refresh buffers that keep it alive while a stream is active. A long agent
 * generation therefore holds the lease for its WHOLE run — the RCA observed a
 * dispatched-pane lease run 836 s → 0 (WL-0MU87ZGPP0029V28).
 *
 * The dispatcher MUST NOT assume leases expire after ~180 s. It does not WAIT
 * OUT a lease: it dispatches into genuinely free UNOWNED slots (the per-slot
 * gate, WL-0MU8807BI008C9ME) and only the count-based single-slot path treats
 * a held lease as blocking. If `llm-manager` changes the default, revisit
 * this constant and `docs/dev/downtime-dispatcher.md`.
 */
export const LOCAL_DISPATCH_LEASE_MAX_SECONDS = 1500;
/**
 * Retired coordination tier ordering (parent AC4 → WL-0MTK1ILM2009QYB2).
 * The coordination leader no longer re-ranks offers by tier: it dispatches
 * the OFFER list in file order (each offer is its root's Herdr list head,
 * WL-0MTK1ILM2009QYB2 "dispatcher == Herdr list head"; see
 * `dispatchFromCoordination`). This constant and `coordinationTierRank`
 * are kept exported only for the module's tier-rank unit tests — nothing
 * on the dispatch path calls them.
 */
export const COORDINATION_TIER_ORDER = ['audit', 'critical', 'implement', 'plan', 'risk-effort', 'intake'] as const;
export type CoordinationTierKind = (typeof COORDINATION_TIER_ORDER)[number];
/**
 * The proxy-reported local idle age in SECONDS when it is usable, else
 * `null` (WL-0MVHSZR9C0012NQY). Fail-closed/backward compatible: an absent,
 * non-finite or negative value is never treated as "idle forever" — it
 * returns `null` so the caller falls back to the local idle tracker exactly
 * as a pre-feature proxy would.
 */
export function reportedIdleSeconds(status: LlamaStatus): number | null {
  const seconds = status.local_idle_seconds;
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds < 0) return null;
  return seconds;
}
