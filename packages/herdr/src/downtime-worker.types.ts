/**
 * packages/herdr/src/downtime-worker.types.ts — downtime-worker core data
 * types.
 *
 * Single responsibility: the pure-data type surface (status/slot/poller,
 * candidates, results, panes, stalled-work scan/resume shapes) shared by the
 * idle, poller, selection and dispatch modules. Dispatch-event/outcome types
 * live in `downtime-worker.dispatch-contract.ts`; the worker's own contract
 * (`DowntimeWorkerDeps` + the config/result/handle types) lives in
 * `downtime-worker.worker-contract.ts`.
 * Moved verbatim out of `downtime-worker.ts` (parent WL-0MVF3F9A7000HKP7;
 * promised deliverable of WL-0MVLIHXD1004L0UO, falsely marked complete —
 * landed via WL-0MVN6UUEH009GID8). No behaviour change.
 */

import type { ModelCooldownEntry } from '@worklog/shared/model-cooldown';
// `startOn` fields (`startOn ?? createdAt`) adopt the shared predicate's own shape (WL-0MWMGEWH7004VUFI).
import type { StartOnFields } from '@worklog/shared/predicates';
// Derived child-readiness evidence carrier (WL-0MXHSMXF8006QFDL).
import type { ChildReadinessCarrier } from './child-readiness-hold.js';
import type { EmptyOfferAttribution } from './downtime-worker.offer-attribution.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.contract.js';
// Canonical homes (WL-0MWHWH6XL0025YX2): the discovery-facing pane record
// and the raw `agent_session` shape live in `pane-discovery.ts` (one
// discovery module — parse, predicates, in-flight set, safe-close,
// blocking filter). Imported for local use and re-exported so every existing
// consumer keeps resolving them from the types module.
import type { HerdrPaneRecord, HerdrAgentSession } from './pane-discovery.js';
export type { HerdrPaneRecord, HerdrAgentSession } from './pane-discovery.js';

// ── Types ─────────────────────────────────────────────────────────────

/** Shape of `GET /llama/local/status` as served by the llama-proxy. */
export interface LlamaStatus {
  llama_server_running: boolean;
  /**
   * LOCAL-only query activity (served by proxies exposing the
   * `local_active_queries` counter, LP-0MSL2ZLLS009RVKR). This is the
   * SOLE busy signal for idle detection: `local_active_query=true` means
   * busy (dispatch inhibited), `local_active_query=false` means idle.
   * ABSENT on pre-fix proxies — absence is treated as busy (fail-closed)
   * to prevent silent degraded dispatch on unverifiable signals.
   */
  local_active_query?: boolean;
  model_switch_in_progress: boolean;
  local_lease_active: boolean;
  available_slots: number;
  total_slots: number;
  current_model?: string;
  local_owner_session_id?: string | null;
  /**
   * Every owner session id reported by the proxy, normalised across the
   * legacy string form and the current array form (WL-0MU88086A0089US4):
   * array elements that are HTTP(S) URLs (the proxy's own base URL, e.g.
   * `"http://localhost:8080"`) are excluded, and a legacy string yields a
   * single-element array. Empty when no owner is reported. Kept alongside
   * `local_owner_session_id` (the first id) for backward compatibility.
   */
  local_owner_session_ids?: string[];
  local_owner_lease_remaining_seconds?: number | null;
  /**
   * Proxy-reported LIVE contention queue depth (AC6, parent
   * WL-0MTYZXSLN008HZOW): the number of requests CURRENTLY queued behind a
   * busy local slot. A positive value means dispatched panes are already
   * contending for the slot — the dispatcher backs off until the queue
   * drains. ABSENT on pre-feature proxies (treated as 0 — no contention
   * evidence). This is the SOLE contention gate signal
   * (WL-0MU1DWXO600153OI).
   */
  contention_queue_depth?: number;
  /**
   * Proxy-reported CUMULATIVE queue metric: the number of requests that have
   * EVER queued on this proxy process (never decremented; resets only on a
   * proxy restart). Telemetry only — it MUST NOT gate dispatch
   * (WL-0MU1DWXO600153OI): a past queue event leaves this > 0 forever, which
   * would keep the dispatcher backed off even with an empty queue. ABSENT on
   * pre-feature proxies.
   */
  contention_queued_count?: number;
  /**
   * Proxy degradation flag (LP-0MSVP7XJ6008QPKX; fail-closed contract
   * WL-0MUXVPXAZ005RESW): `true` when the served slot COUNTS came from the
   * proxy's last-known cache because the fresh `/slots` query failed. The
   * per-slot `slots` detail then cannot be trusted/paired with the counts,
   * so per-slot detail is UNUSABLE and the worker fails closed (no
   * dispatch) rather than falling back to the untrusted count. ABSENT on
   * pre-feature proxies (treated as not stale).
   */
  slots_stale?: boolean;
  /**
   * Proxy degradation flag (WL-0MW1VITA8009RLHQ): `true` when the per-slot
   * `slots` DETAIL itself is a last-known snapshot, independent of whether the
   * COUNTS are fresh. Served alongside `slots_stale`; ABSENT on pre-feature
   * proxies. EVIDENCE ONLY — availability continues to be governed solely by
   * `slots_stale` + the per-slot detail (WL-0MUXVPXAZ005RESW). Its purpose is
   * attribution: a refusal caused by a frozen snapshot must be distinguishable
   * from one caused by an unreadable payload.
   */
  slots_detail_stale?: boolean;
  /**
   * Proxy degradation flag (WL-0MW1VITA8009RLHQ): `true` when the served slot
   * COUNTS (`available_slots`/`total_slots`) are last-known. Absent on
   * pre-feature proxies. EVIDENCE ONLY — `available_slots` is never a dispatch
   * budget (WL-0MUXVPXAZ005RESW removed the count-based fallback).
   */
  slot_counts_stale?: boolean;
  /**
   * Proxy-reported count of abandoned local slots (WL-0MW1VITA8009RLHQ).
   * Advisory EVIDENCE ONLY: it exposes a self-contradictory snapshot (counts say
   * capacity is free while the cached per-slot detail says every slot is busy)
   * in the decision record. Absent on pre-feature proxies.
   */
  local_abandoned_slots?: number;
  /**
   * Per-slot identity (LP-0MSG5TA7Y002GN39): served by proxies that expose
   * slot-level detail, and the ONLY trusted availability source
   * (WL-0MUXVPXAZ005RESW). When present and non-stale, the downtime worker
   * tracks idle duration PER SLOT ID so a configured N requires the SAME N
   * slots continuously free. ABSENT on pre-feature proxies, and an EMPTY
   * array means "no per-slot detail available" (WL-0MUFP30T2003OX1F) —
   * never "zero free slots"; in both cases the worker fails closed (no
   * dispatch) rather than falling back to the count.
   */
  slots?: LlamaSlot[];
  /**
   * Schema-v2 payload version (LP-0MVGDUVGE0024YAI). ABSENT on pre-v2
   * proxies. Consumers must gate new behaviour on a value >= 2.
   */
  status_schema_version?: number;
  /**
   * Schema-v2 pool summary (LP-0MVGDUVGE0024YAI). Defensive: `saturated`
   * never admits a dispatch, even when the per-slot detail looks free
   * (inconsistent payloads fail closed). ABSENT on pre-v2 proxies.
   */
  capacity_hint?: LlamaCapacityHint;
  /**
   * Schema-v2 admission-guard wait budget in seconds; advisory/observability
   * only in this consumer. ABSENT on pre-v2 proxies.
   */
  prefill_budget_seconds?: number | null;
  /**
   * Prefill serialisation gate (LP-0MVGDUUV3001XFRJ, WL-0MVHSZRZQ00482QX):
   * the number of local prefills CURRENTLY in flight. Availability-affecting:
   * a malformed (non-finite / negative) value rejects the poll (fail-closed),
   * mirroring `contention_queue_depth`. ABSENT on pre-feature proxies (no
   * prefill pacing — today's behaviour exactly).
   */
  local_prefills_in_flight?: number;
  /**
   * The proxy's effective prefill concurrency cap: `1` = serialised (the
   * default), `0` = gate disabled (the cap becomes the slot pool). When
   * `> 0` and `local_prefills_in_flight >= local_max_concurrent_prefills`
   * the prefill capacity budget is 0 for that tick. Availability-affecting
   * (malformed → poll rejected). ABSENT on pre-feature proxies.
   */
  local_max_concurrent_prefills?: number;
  /**
   * Requests waiting on the proxy's prefill gate — the live
   * contention-queue depth for the gate. `> 0` is contention evidence,
   * equivalent to a non-empty `contention_queue_depth`
   * (WL-0MVHSZRZQ00482QX AC3). Availability-affecting (malformed → poll
   * rejected). ABSENT on pre-feature proxies.
   */
  prefill_gate_waiters?: number;
  /**
   * Prefill-ETA guard's projected queue wait in seconds
   * (LP-0MVGDUV5E005UWBQ): when present and finite together with
   * `prefill_budget_seconds` and above it, the dispatcher defers rather than
   * parking a pane behind a doomed wait. Advisory (a malformed value
   * degrades to undefined and never blocks dispatch). ABSENT on pre-feature
   * proxies.
   */
  queue_eta_seconds?: number | null;
  /**
   * Prefill-ETA guard's OCCUPANCY term in seconds
   * (LP-0MVGDUV5E005UWBQ, WL-0MVPUE4SE004QYUT): the wait a newcomer faces
   * behind OTHER in-flight prefills, with its own cold-prefill cost
   * EXCLUDED. `queue_eta_seconds` is the sum of this term and the
   * newcomer's own prefill, so on an idle pool this is `0` while the total
   * ETA is still the own-prefill cost. This is the only term that expresses
   * genuine contention. ADVISORY: absent → undefined (legacy proxy) and a
   * malformed (non-finite / negative / wrong type) value degrades to
   * `undefined` — it never rejects an otherwise usable poll.
   */
  queue_eta_occupancy_seconds?: number | null;
  /**
   * Number of slots occupied by the in-flight prefills that make up
   * `queue_eta_occupancy_seconds` (LP-0MVGDUV5E005UWBQ): the evidence that
   * tells "waiting behind other prefills" apart from "waiting on my own
   * cold prefill". ADVISORY: absent → undefined; malformed → `undefined`,
   * never rejects the poll.
   */
  queue_eta_busy_slots?: number | null;
  /**
   * Whether the proxy's prefill-ETA estimate has enough samples to be
   * actionable (LP-0MVGDUV5E005UWBQ): `false` while the observed sample
   * count is below the proxy's `MIN_CALIBRATION_SAMPLES` threshold (5). The
   * proxy's own admission guard is inert in that state, so an actionable
   * consumer must not pace on an uncalibrated estimate. ADVISORY: absent →
   * undefined (legacy proxy: no calibration signal, today's behaviour); a
   * malformed (non-boolean) value degrades to `undefined`, never rejects the
   * poll.
   */
  prefill_eta_calibrated?: boolean | null;
  /**
   * The proxy's published REFERENCE prompt size in tokens
   * (LP-0MVSD5RJW008F1IB, WL-0MXAH6HKX003DBQP): the median of its recent
   * observed dispatch prompts, and the size its published
   * `prefill_eta_seconds` cold bound is priced from. This is the principled
   * input for a dispatcher that must send `estimated_tokens` before it knows
   * the pane's prompt: it prices the same prompt class the proxy prices.
   *
   * ADVISORY wire-shape parsing only (never a ContextHub-side gate): absent
   * on a legacy proxy → `undefined`; explicit `null` (the proxy's "not
   * computable" marker) is preserved; a malformed (non-finite / negative /
   * non-numeric) value degrades to `undefined` and never rejects the poll.
   * `localReservationSizingFromStatus` only trusts a positive finite value and
   * otherwise keeps the documented fallback constant.
   */
  prefill_eta_reference_tokens?: number | null;
  /**
   * PROXY-AUTHORITATIVE local idle age in SECONDS (LP-0MVGD9Z8Z0055Y5J,
   * WL-0MVHSZR9C0012NQY): the monotonic idle age of the local backend,
   * updated by the proxy on dispatch start, on every forwarded SSE chunk and
   * on request finish. Its baseline is the PROXY PROCESS start, so a freshly
   * restarted proxy reports its true idle age rather than "unknown".
   *
   * When present and finite it is the AUTHORITATIVE idle-age signal for
   * threshold qualification: `>= thresholdSeconds` satisfies the duration
   * requirement on this poll (no local accumulation needed — the GPU may have
   * been idle for hours before this worker started polling), and
   * `< thresholdSeconds` refuses regardless of an older local tracker run.
   * ABSENT on pre-feature proxies (or malformed/non-finite) → the local
   * tracker decides exactly as before.
   */
  local_idle_seconds?: number;
  /**
   * Wall-clock timestamp (ISO string) of the last local activity
   * (LP-0MVGD9Z8Z0055Y5J): operator-facing evidence recorded in the decision
   * log. Never a gate. ABSENT on pre-feature proxies; malformed values
   * degrade to undefined (never reject the poll).
   */
  local_last_activity_at?: string;
  /**
   * What last touched the local backend (LP-0MVGD9Z8Z0055Y5J): `dispatch` /
   * `chunk` / `finish` / startup … Operator-facing evidence in the decision
   * log — it explains WHY the backend is busy/idle. Never a gate. ABSENT on
   * pre-feature proxies; malformed values degrade to undefined.
   */
  local_last_activity_source?: string;
}
/**
 * Per-slot detail served inside `LlamaStatus.slots` (NORMALIZED by
 * `parseLlamaStatus`). The proxy (observability.py) serves `slot_id` as an
 * INTEGER (`slot.get("id", i)`); the parser coerces numeric ids to strings
 * and clamps negatives to 0 (WL-0MSVRMAWM007QNR5), so the normalized
 * `slot_id` is always a non-empty string — the per-slot idle tracker keys
 * its timers by it.
 *
 * Schema v2 (LP-0MVGDUVGE0024YAI) adds `lease_state`, `phase`,
 * `context_tokens` and `prefill_eta_seconds`; all are additive, so a pre-v2
 * payload parses exactly as before.
 */
export interface LlamaSlot {
  slot_id: string;
  is_processing: boolean;
  /**
   * Per-slot Local Proxy owner session id (AC5, parent WL-0MTYZXSLN008HZOW):
   * the pi session currently holding this slot's lease, or undefined/null
   * when the slot is unowned. ABSENT on pre-feature proxies. On pre-v2
   * payloads (no `lease_state`) a non-null owner is NEVER considered free
   * for a new dispatch; with schema-v2 `lease_state` the lease state is
   * authoritative and `idle_leased` IS dispatchable capacity
   * (LP-0MVGDUVGE0024YAI).
   */
  owner_session_id?: string | null;
  /**
   * Schema-v2 lease state (LP-0MVGDUVGE0024YAI). ABSENT on pre-v2 proxies.
   * Availability uses this when present: only `generating` is busy.
   */
  lease_state?: LlamaSlotLeaseState;
  /** Schema-v2 phase inference; advisory only (never gates dispatch). */
  phase?: LlamaSlotPhase | null;
  /** Schema-v2 prompt progress; advisory only. */
  context_tokens?: number | null;
  /** Schema-v2 calibrated prefill cost; advisory only. */
  prefill_eta_seconds?: number | null;
}
/**
 * Per-slot lease state served by schema-v2 proxies (LP-0MVGDUVGE0024YAI):
 * `generating` while a prefill/decode is in flight, `idle_leased` when the
 * slot is not processing but a live lease still reserves it (including the
 * post-stream cooldown), and `free` otherwise. Only `generating` is
 * genuinely busy; `idle_leased` is the reserved-but-idle case the upstream
 * change removes from the false-busy set.
 */
export type LlamaSlotLeaseState = 'generating' | 'idle_leased' | 'free';
/** Proxy-side per-slot phase inference (schema v2; null when not processing). */
export type LlamaSlotPhase = 'prefill' | 'decode';
/**
 * One-field summary of whether the local pool is genuinely working
 * (schema v2): `idle` = at least one free slot or every occupied slot is
 * `idle_leased`; `prefill_bound` = no free slot and at least one prefill;
 * `saturated` = no free slot and every occupied slot is decoding.
 */
export type LlamaCapacityHint = 'idle' | 'prefill_bound' | 'saturated';
export interface IdleTracker {
  /** Idle-since timestamp (ms), or null when not currently in an idle run. */
  readonly idleSince: number | null;
  /**
   * Record one poll result. `isIdle` true starts (or continues) the idle
   * run; false resets it (idleSince = null).
   */
  record(isIdle: boolean, now?: number): void;
  /**
   * True once the current idle run has lasted `thresholdMs` or longer
   * continuously.
   */
  isThresholdMet(thresholdMs: number, now?: number): boolean;
}
/**
 * Per-slot idle-duration tracker: one timer per `slot_id` so a configured
 * N < total requires the SAME N slots continuously free for the full
 * threshold (LP-0MSG5TA7Y002GN39) — never transient any-N availability.
 */
export interface PerSlotIdleTracker {
  /** idle-since timestamp per slot_id; null = slot busy / timer reset. */
  readonly idleSince: ReadonlyMap<string, number | null>;
  /**
   * Record one per-slot poll. A free slot starts (first free poll) or
   * continues (subsequent free polls) its OWN timer; a processing slot
   * resets ONLY its own timer; a slot absent from the payload is
   * fail-closed to busy (its timer resets). An empty payload resets every
   * known slot timer (the global-busy reset path).
   */
  record(slots: LlamaSlot[], now?: number): void;
  /**
   * Number of slots continuously free for `thresholdMs` or longer.
   */
  thresholdMetCount(thresholdMs: number, now?: number): number;
}
/**
 * Minimal structural fetch signature (the DOM `fetch` type is not part of
 * this project's tsconfig lib). Node's global `fetch` satisfies it at
 * runtime.
 */
export type LlamaStatusFetcher = (
  url: string,
  init?: { signal?: unknown },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
/**
 * Local-capacity reservation handshake wire types (parent WL-0MVIKRFP0005JDL8,
 * slice C1). Defined in `downtime-worker.local-reservation.contract.ts` to
 * keep this module under the split guard's 1000-line ceiling; re-exported
 * here so every existing `./downtime-worker.types.js` import is unchanged.
 */
export type {
  LocalReservationCacheState,
  LocalReservationGrantedBody,
  LocalReservationPriority,
  LocalReservationRefusal,
  LocalReservationRefusedBody,
  LocalReservationRequest,
  LocalReservationResult,
  LocalReservationSizing,
  LocalReservationTicket,
  LocalReservationUnavailable,
  LocalReserveClient,
  LocalReserveFetcher,
} from './downtime-worker.local-reservation.contract.js';
/** Observation-fed state for the one-per-idle-window launch fence. */
export interface IdleWindowLaunchObservation {
  /** True when the poll reports a continuous idle window (started/ongoing). */
  idle: boolean;
  /** `local_prefills_in_flight` when served (undefined = pre-feature proxy). */
  inFlight?: number;
  /** `local_max_concurrent_prefills` when served (0 = gate disabled). */
  cap?: number;
}
/** Verdict of {@link IdleWindowLaunchFence.admit}. */
export interface IdleWindowLaunchVerdict {
  ok: boolean;
  /** Refusal reason when `ok` is false (never a paced-stop token). */
  reason?: 'idle-window-spent';
}
/**
 * Per-instance one-per-idle-window launch fence (parent AC3, slice C3).
 * Holds once a successful launch has been recorded and releases when a
 * later observation proves the launched prefill has REGISTERED in the
 * proxy's counter, or the window ended, or the bounded grace elapsed.
 */
export interface IdleWindowLaunchFence {
  /** Record a successful launch from the CURRENT observation (instance state). */
  recordLaunch(now: number): void;
  /**
   * Observe one status ticket. Releases the fence when the launched pane's
   * prefill has advanced past the admission count (fresh headroom is
   * trustworthy again), when the window ends, or after the grace window.
   */
  observePoll(observation: IdleWindowLaunchObservation): void;
  /**
   * May a new launch be attempted now? Holds while launches recorded in the
   * current window are still unobserved (the status is stale).
   */
  admit(now: number): IdleWindowLaunchVerdict;
  /** Number of recorded-but-unobserved launches (decision-log evidence). */
  readonly pendingLaunches: number;
}
export interface DowntimePoller {
  /**
   * Poll `GET {proxyUrl}/llama/local/status` once. Resolves to the parsed
   * status, or null when the endpoint failed/timed out or the payload was
   * ambiguous (both cases are treated as busy by the caller). Overlapping
   * calls coalesce onto the in-flight poll (single-flight).
   */
  poll(): Promise<LlamaStatus | null>;
  /** True while a poll is in flight (single-flight guard for the loop). */
  isPolling(): boolean;
  /**
   * The most recent USABLE status this poller observed, or `null` before the
   * first successful poll (WL-0MXAH6HKX003DBQP). Used to price the reserve
   * handshake from proxy-published data without a second status request: a
   * dispatch runs in the same tick as the poll that admitted it, so this is at
   * most one poll interval old. A FAILED poll leaves the last usable status in
   * place (the tick refuses to dispatch on an unusable poll anyway).
   *
   * Optional so existing poller doubles stay assignable; production
   * `createDowntimePoller` implements it.
   */
  lastStatus?(): LlamaStatus | null;
}
export type DowntimeStage = 'intake_complete' | 'idea' | 'audit' | 'implement';
/** Ordered Herdr list head item (canonical ranking: fetcher → smart-selection → grouping). */
export interface DowntimeHerdrItem extends StartOnFields, ChildReadinessCarrier {
  id: string;
  title: string;
  stage?: string;
  status?: string;
  priority?: string;
  risk?: string;
  effort?: string;
  auditedAt?: string | null;
  updatedAt?: string;
  sortIndex?: number;
  parentId?: string | null;
  /**
   * Soft-delete attribution (`wl delete` sets it; SA-0MUJBLZC60085DI9): a
   * non-empty value excludes the item from every dispatch path. Carried by
   * the fetcher's `WorkItem`.
   */
  deletedBy?: string;
  /**
   * Needs-producer-review flag (WL-0MTIAL65N004T22F): carried by the
   * fetcher's `WorkItem`; when `true` the item is not dispatchable — the
   * producer-review gate is a sequential filter on the Herdr sequence
   * (via `classifyItemForDispatch`) for both the direct dispatcher and
   * the check-in offer computation.
   */
  needsProducerReview?: boolean;
  /**
   * Current assignee (empty/absent = unassigned). A non-empty assignee is a
   * scheduling hold: the item is held by a human/agent and must not be
   * dispatched at any tier (WL-0MV85WCJJ0087VMP).
   */
  assignee?: string;
}
export type DowntimeHerdrListResult =
  | { ok: true; items: DowntimeHerdrItem[] }
  | { ok: false; error?: string };
export type DowntimeSkillKind = 'plan' | 'intake' | 'audit' | 'implement' | 'risk-effort';
/**
 * Every dispatch kind recorded in the rolling audit log: the worklog tiers
 * plus the scheduled-prompts tier (WL-0MSS1Q5ER007QDKX), which has no work
 * item (kind `scheduled`, log-only markers), plus the risk-effort evaluation
 * tier (WL-0MTTSWCJR003OMN7) that populates missing risk/effort on plan_complete
 * items so they become implement-dispatchable.
 */
export type DowntimeDispatchKind = DowntimeSkillKind | 'scheduled';
export interface DowntimeCandidate {
  id: string;
  title: string;
  stage: DowntimeStage;
  /**
   * Worklog status of the candidate (`open` or `blocked` for selectable
   * plan/intake/implement items; `completed` for audit candidates). The
   * plan/intake/implement selection filters client-side to `status` being
   * `open` or `blocked` (RCA WL-0MSRBFFLN005W3VT amplifier fix): `wl next
   * --stage X` keeps completed items under a stage filter, so without this
   * guard a completed/in_review item whose stage matches could be dispatched
   * for /skill:plan or /skill:intake.
   */
  status?: string;
  /** wl next priority order preserved for deterministic selection. */
  sortIndex?: number;
  /** Worklog priority level (critical/high/medium/low) — round-robin grouping key. */
  priority?: string;
  /**
   * Soft-delete attribution (SA-0MUJBLZC60085DI9): a non-empty `deletedBy`
   * marks the item as deleted and excludes it from every `select*` filter.
   */
  deletedBy?: string;
  /**
   * Needs producer review flag (parent WL-0MTIAL65N004T22F): when `true`,
   * the item must NOT be auto-dispatched by the downtime worker — a human
   * producer must review it first. Absent/false/undefined → dispatchable.
   * Filtered in every `select*` function (AC1).
   */
  needsProducerReview?: boolean;
  /**
   * Current assignee (empty/absent = unassigned). A non-empty assignee is a
   * scheduling hold — the item is held by a human/agent and is excluded from
   * every `select*` filter (WL-0MV85WCJJ0087VMP).
   */
  assignee?: string;
}
/**
 * A candidate for the implement tier, parsed from
 * `wl next --stage plan_complete --risk low --effort small -n N --json`.
 * The `status` field distinguishes open items from completed epics that
 * `wl next` keeps under a stage filter (the implement tier must filter
 * client-side to `status === 'open'`, AC2). `sortIndex` preserves wl next's
 * priority order for deterministic selection.
 */
export interface ImplementCandidate {
  id: string;
  title: string;
  status: string;
  risk?: string;
  effort?: string;
  sortIndex?: number;
  /** Worklog priority level (critical/high/medium/low) — round-robin grouping key. */
  priority?: string;
  /** Soft-delete attribution (SA-0MUJBLZC60085DI9): non-empty ⇒ excluded from selection. */
  deletedBy?: string;
  /** Assignee hold (WL-0MV85WCJJ0087VMP): non-empty ⇒ excluded from selection. */
  assignee?: string;
  /**
   * Needs producer review flag (parent WL-0MTIAL65N004T22F): when `true`,
   * exclude from implement-tier selection (AC1).
   */
  needsProducerReview?: boolean;
}
/**
 * A completed/in_review item candidate for the downtime audit tier.
 * Parsed from `wl list --status completed --stage in_review --root-only
 * --json` — root-only (WL-0MSTLFW14000KPEC): only parent items (no
 * parentId) can be audit candidates; children are never dispatched
 * independently.
 */
export interface AuditCandidate {
  id: string;
  title: string;
  auditedAt?: string | null;
  updatedAt?: string;
  /** Stored content fingerprint from the audit result (optional). */
  fingerprint?: string | null;
  /** Current content fingerprint for the item, when the caller can compute it. */
  currentFingerprint?: string | null;
  sortIndex?: number;
  /** Worklog priority level (critical/high/medium/low) — round-robin grouping key. */
  priority?: string;
  /** Soft-delete attribution (SA-0MUJBLZC60085DI9): non-empty ⇒ excluded from selection. */
  deletedBy?: string;
  /**
   * Needs producer review flag (parent WL-0MTIAL65N004T22F): when `true`,
   * exclude from audit-tier selection (AC1).
   */
  needsProducerReview?: boolean;
  /**
   * Parent work item id when present. The audit-tier query is root-only
   * (`--root-only`, WL-0MSTLFW14000KPEC) so children never reach selection;
   * this field powers a belt-and-suspenders client-side guard that excludes
   * any child that would otherwise slip through (WL-0MUBVH8QG0020H9L AC2).
   */
  parentId?: string | null;
  /**
   * Current assignee (empty/absent = unassigned). A non-empty assignee is a
   * scheduling hold — the audit tier excludes it so a producer-held item is
   * never claimed (the claim's `--if-assignee ""` CAS would fail stale)
   * (WL-0MV85WCJJ0087VMP).
   */
  assignee?: string;
}
/**
 * Outcome of one `wl next --stage <stage> --json` lookup.
 *
 * `ok: true` means the CLI answered (candidate may still be null when the
 * stage is genuinely empty); `ok: false` means a transient wl/CLI failure
 * (fail-closed to busy — never a candidate). The distinction matters: an
 * empty backlog pauses the worker immediately, while a CLI failure counts
 * as one strike and only pauses after `DOWNTIME_ERROR_STRIKE_LIMIT`
 * consecutive failures (three-strike rule).
 */
export type DowntimeNextResult =
  | { ok: true; candidate: DowntimeCandidate | null }
  | { ok: false; error?: string };
/**
 * Enriched single-item view fetched by the leader for a coordination entry
 * (via `deps.fetchItem` — `wl show <id>` enriched with the audit timestamp
 * from the completed/in_review list query). Carries the fields the
 * coordinator needs to classify an item into its dispatch tier.
 */
export interface DowntimeItemInfo extends StartOnFields, ChildReadinessCarrier {
  id: string;
  title?: string;
  /** Worklog status (`open` | `completed` | `in_progress` | …). */
  status?: string;
  /** Worklog stage (idea | intake_complete | plan_complete | in_review | …). */
  stage?: string;
  /** Worklog priority level (critical/high/medium/low). */
  priority?: string;
  /** Risk level (Low/Medium/High/…). */
  risk?: string;
  /** Effort level (XS/S/M/L/XL). */
  effort?: string;
  /**
   * Current assignee (empty/absent = unassigned). A non-empty assignee is a
   * scheduling hold: the item is held by a human/agent and must not be
   * dispatched at any tier (WL-0MV85WCJJ0087VMP).
   */
  assignee?: string;
  /** Latest audit timestamp (enriched; absent on show-only items). */
  auditedAt?: string | null;
  /** Item update timestamp (audit-tier recency window). */
  updatedAt?: string;
  /** Stored content fingerprint from the audit result (optional). */
  fingerprint?: string | null;
  /** Current content fingerprint for the item, when the caller can compute it. */
  currentFingerprint?: string | null;
  /** wl priority order preserved for deterministic ordering. */
  sortIndex?: number;
  /**
   * Soft-delete attribution such as parsed from `wl show --json`
   * (SA-0MUJBLZC60085DI9): a non-empty `deletedBy` makes the item
   * non-dispatchable (`classifyItemForDispatch` returns null).
   */
  deletedBy?: string;
  /**
   * Needs producer review flag (parent WL-0MTIAL65N004T22F): when `true`,
   * exclude from classification (the item is not dispatchable) and the
   * coordination leader path skips it (AC3).
   */
  needsProducerReview?: boolean;
  /**
   * Recorded audit verdict (`auditResult.readyToClose` from `wl show
   * --json`, WL-0MU308WSF0002JWN): `false` means the audit FAILED; `true`
   * means it passed. Absent when the item has no recorded audit result.
   */
  auditResult?: boolean | null;
}
/**
 * Outcome of one `fetchItem` lookup: `{ok:true}` with the item info, or
 * `{ok:false}` on a wl/CLI failure or an unparseable item (fail-closed —
 * never a silent skip).
 */
export type DowntimeItemResult =
  | { ok: true; info: DowntimeItemInfo }
  | { ok: false; error?: string };
/** v2 per-bucket nominee (parent AC2/AC3): canonical first offerable item of a dispatch bucket; mirrors `CoordinationOffer` (types.ts cannot import the coordination module). */
export interface CoordinationNominee { kind: 'implement' | 'audit' | 'prep'; workItemId: string }

/**
 * Outcome of the check-in most-important-item computation. `{ok:true,
 * kind/candidate}` — a dispatchable item was found (plus `nominees`, the
 * per-bucket candidates); `{ok:true, noCandidate:true}`
 * — nothing dispatchable (the own entry may be removed); `{ok:false}` —
 * wl/CLI errors (fail-open: keep the entry, retry at the next check-in).
 */
export type MostImportantItemResult =
  | {
      ok: true;
      kind: DowntimeSkillKind;
      candidate: DowntimeCandidate;
      /** Per-bucket nominees (canonical first offerable item of each bucket, bucket order; buckets fill from the whole ranked backlog since WL-0MWFJ8R1P005G1H1). Widening: buckets filled beyond the window + items read; absent when window-sourced (byte-identical). */
      nominees: CoordinationNominee[];
      filledBeyondWindow?: {
        buckets: Array<'implement' | 'audit' | 'prep'>;
        itemsRead: number;
      };
      /**
       * Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC6): present only
       * when this project already had a LIVE implement/audit dispatch AND an
       * offerable plan/intake item, so this cycle's implement/audit candidates
       * were suppressed in favour of prep. `gate` is the stable attribution
       * token; `itemIds` names the suppressed candidates. Additive — the
       * dispatch decision and the `offers` payload shape are unchanged.
       */
      suppressedImplementOrAudit?: {
        gate: 'active-implement-or-audit-in-project';
        itemIds: string[];
      };
    }
  /**
   * `attribution` (WL-0MVR8FKMU009XTED AC1) names WHY nothing was offered —
   * `empty-window` / `all-window-items-held` (+ sentinels) /
   * `all-window-items-gated` (+ dominant gate). Additive: the discriminants
   * (and therefore every dispatch decision and cooldown) are unchanged.
   */
  | { ok: true; noCandidate: true; attribution?: EmptyOfferAttribution }
  /** Deep review queue + only held non-critical implements remain: nothing offerable NOW, but the backlog is NOT empty — the caller must not pause (WL-0MTTSWC1X005P4VD AC2). */
  | { ok: true; reviewQueueHold: true; attribution?: EmptyOfferAttribution }
  | { ok: true; overnightAuditHold: true; attribution?: EmptyOfferAttribution }
  /** Every remaining offerable candidate is a critical item already in flight (live working pane): nothing offerable NOW, but the backlog is NOT empty — the caller must not pause or drop the entry (WL-0MUBVKYH5009CGBI / F4). */
  | { ok: true; inFlightHold: true; attribution?: EmptyOfferAttribution }
  /** The only remaining offerable candidates are held by the non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5): nothing offerable NOW, but the backlog is NOT empty — the caller must not pause or drop the entry. */
  | { ok: true; nonTerminalCooldownHold: true; attribution?: EmptyOfferAttribution }
  /** The only remaining offerable candidates have exhausted their per-item/per-kind attempt budget (WL-0MUKYEXMK0033MFK): nothing offerable NOW, but the backlog is NOT empty — the caller must not pause or drop the entry. */
  | { ok: true; attemptBudgetHold: true; attribution?: EmptyOfferAttribution }
  /** A stalled pane was resumed in place this cycle (WL-0MUYMBSA90092QV2): the instance must NOT offer new work — the resumed pane is the preferred work. Neutral: not an error, not a CLI strike, not a no-candidate cooldown. */
  | { ok: true; stalledResume: true; attribution?: EmptyOfferAttribution }
  | { ok: false; error?: string };
/**
 * Expected state for the pre-dispatch claim (compare-and-swap, RCA
 * WL-0MSRBFFLN005W3VT design point 1): the claim transition to
 * `in_progress` only applies while the item is still in the state the tier
 * selected it in. `status` matches the stored hyphenated status
 * (`open`/`completed`/...); `stage` matches the worklog stage.
 */
export interface DowntimeClaimExpected {
  status?: string;
  stage?: string;
  /**
   * The claiming agent's assignee (WL-0MV85WD400091OZ6). Carried from the
   * claim to the failure rollback so the recovery can clear ONLY this claim's
   * assignee (guarded by `--if-assignee <agent>`) — a failed dispatch must
   * never leave a non-empty assignee (a non-empty assignee acts as a
   * scheduling hold and would make the item permanently undispatchable).
   */
  assignee?: string;
}
/**
 * Outcome of a pre-dispatch claim. `ok:true` means THIS pane won the
 * claim; `ok:false` with reason `stale` means another pane claimed the item
 * first (or its state changed since selection) — the dispatch MUST abort;
 * `ok:false` with reason `error` is a wl CLI failure (counted as a
 * wl-error strike).
 */
export type DowntimeClaimResult =
  | { ok: true }
  | { ok: false; reason: 'stale' | 'error'; error?: string };
/**
 * Result of the active-audit single-flight check (WL-0MT3PHW4I002SNOV),
 * generalised to the host-wide dispatch budget by WL-0MVXY0XPF006YUHA F2 and
 * made proxy-derived for the audit tier by WL-0MWAMSDNW000SL0E.
 *  - `{ok:true, active:true}` — the audit tier is skipped this tick; `source`
 *    says why: `'proxy'` (the proxy refuses or the read failed closed),
 *    `'host-wide'` (the legacy machine ledger is at/over `maxAudit`, or
 *    unreadable — `HERDR_AUDIT_LOCAL_BUDGET=1`, WL-0MWAMSK9H005BOHD), or
 *    `'per-worklog'` (a non-stale `kind=audit` marker maps to an
 *    `in_progress` item).
 *  - `{ok:true, active:false, source:'proxy'}` — the proxy reports capacity and
 *    no per-worklog audit is in flight; the audit tier may proceed.
 *  - `{ok:false}` — the check could not complete (e.g. worklog query
 *    failure): fail-open — the audit tier is skipped and dispatch falls
 *    through to the next tier; all dispatch is never blocked by an
 *    unanswerable check.
 * `reason`/`budget` carry the refusal token and its `live`/`cap` evidence. The
 * proxy path uses the proxy's own vocabulary (`audit-budget-saturated` /
 * `audit-budget-unknown`), never `host-budget-*`; the retained host-wide source
 * uses `host-budget-audit` / `-unknown` / `-corrupt` (a corrupt ledger is never
 * repaired by a read). `detail` names the failing exchange on a fail-closed
 * proxy read; both are absent on a per-worklog skip.
 */
export type DowntimeActiveAuditResult =
  | {
      ok: true;
      active: boolean;
      source?: 'host-wide' | 'per-worklog' | 'proxy';
      reason?:
        | 'host-budget-audit'
        | 'host-budget-unknown'
        | 'host-budget-corrupt'
        | 'audit-budget-saturated'
        | 'audit-budget-unknown';
      budget?: { live: number; max: number };
      /**
       * Failing-exchange evidence on a fail-closed proxy read (decision log):
       * `timeout` / `network` / `http-<status>` / `bad-body` / `seam-absent`.
       */
      detail?: string;
      /** The pre-check's derived cooldown in seconds (WL-0MWJE9N7L001V6XI); absent when no lease was named. */
      retryAfterS?: number;
      /**
       * The RAW proxy observation the pre-check mapped; the attempt threads it
       * into admission so ONE read answers it (WL-0MWJE9IEH001R3P1 AC1).
       * Absent on the legacy host-wide source and when no read happened.
       */
      availability?: AuditAvailabilityOutcome;
    }
  | { ok: false; error?: string };
/**
 * Result of the running-downtime-panes liveness query (AC1/AC3, parent
 * WL-0MTYZXSLN008HZOW). `count` is the number of dispatched downtime panes
 * that are STILL ALIVE (their pi agent session is live in a Herdr pane),
 * machine-wide and therefore across roots and leader/instance restarts.
 *
 *  - `{ok:true, count}` — the query succeeded; `count` is authoritative.
 *  - `{ok:false}` — the query could not complete (herdr unavailable):
 *    fail-closed — the dispatcher treats the running-pane bound as reached
 *    (no dispatch) rather than risk over-dispatch on unknown state.
 */
export type RunningPanesResult =
  | { ok: true; count: number; paneIds?: string[]; records?: HerdrPaneRecord[] }
  | { ok: false; error?: string };
/**
 * Item-scoped in-flight state, resolved ONCE per idle cycle and threaded into
 * the dispatch loops (WL-0MUBEZ6PE002WLP4 / F3 WL-0MUBVKXQJ000L8EO).
 *
 * Tri-state, not a boolean, because the correct behaviour differs between
 * "no live pane" and "could not find out":
 *
 *  - `available: true`  — the pane query succeeded; `itemIds` is authoritatively
 *    the set of items with a live working pane. A candidate in the set is
 *    skipped; a candidate outside it is escalated.
 *  - `available: false` — the query failed/was unparseable, OR the dep is not
 *    wired. The caller falls back to the dispatched-marker TTL so escalation
 *    is never permanently starved and a duplicate is never permitted while an
 *    item is proven in-flight.
 */
export interface InFlightPanes {
  available: boolean;
  itemIds: Set<string>;
  /**
   * The pane records the SAME read returned, when the query succeeded and the
   * result carried them (WL-0MXBZ1O7K001WI0X). Optional and purely additive:
   * consumers that need the machine-wide LIVE-pane projection (the host-budget
   * ledger join) derive it from these records instead of performing a second
   * `herdr pane list` read.
   */
  records?: HerdrPaneRecord[];
}
/** The shared "nothing is provably in flight" value (also the fail-open fallback). */
export const NO_IN_FLIGHT_PANES: InFlightPanes = { available: true, itemIds: new Set() };
/** Why the critical-first guard reached its escalate/skip decision (WL-0MUBEZ6PE002WLP4). */
export type CriticalFirstGuardReason =
  | 'in-flight-pane'
  | 'no-live-pane'
  | 'in-flight-unverified'
  | 'marker-stale-escalation';
/** The critical-first guard's verdict for one candidate. */
export interface CriticalFirstGuardDecision {
  /** True when the candidate may be escalated; false when a live/unverified pane holds it. */
  escalate: boolean;
  /** Machine-readable reason (also the AC6 selectionReason vocabulary). */
  reason: CriticalFirstGuardReason;
}

// ── Stalled-work scan/resume shapes (WL-0MVLII0NO007JJBA) ─────────────
//
// Moved verbatim out of `stalled-work.ts` so the extracted dispatch pipeline
// and its stalled-resume helper can type the scan/resume seams without
// importing a module that sits inside the split guard's cycle baseline.
// `stalled-work.ts` re-exports both, so its public surface is unchanged.
/**
 * Options threaded through the stalled-work scan and resume. Re-read from the
 * plugin settings on every idle tick (never cached) so a settings change —
 * `downtimeStallScanEnabled` / `downtimeStallThresholdMs` — applies live.
 */
export interface StalledScanOptions {
  /** Master switch (`downtimeStallScanEnabled`). False → no scan at all. */
  enabled: boolean;
  /** True while the code-freeze marker is frozen/ambiguous (split-by-skill). */
  frozen: boolean;
  /**
   * True while the host-CPU dispatch gate is active (WL-0MVK0UO3Q002TXW6
   * AC3): a gated tick must NOT resume a stalled pane in place — waking an
   * agent adds load to an already saturated host. Absent/false leaves the
   * scan unchanged.
   */
  cpuSaturated?: boolean;
  /** Minimum continuous not-working duration (`downtimeStallThresholdMs`). */
  thresholdMs: number;
  /** Non-terminal pane-close cooldown window (ms). */
  nonTerminalCooldownMs: number;
  /** Per-item/per-kind dispatch attempt cap. */
  maxAttempts: number;
  /** Injectable clock (defaults to `Date.now`). */
  now?: number;
}

/**
 * A stalled pane the scan is willing to resume, carrying the item's OWN
 * worklog root so a foreign-root pane is resumed against that root — never
 * the leader's (parent AC5).
 */
export interface StalledPaneCandidate {
  pane: HerdrPaneRecord;
  item: DowntimeItemInfo;
  /** The item's worklog root (resolved from the pane's cwd / agent_session). */
  cwd: string;
  kind: DowntimeSkillKind;
  /**
   * The machine-wide model-cooldown entry whose expiry made this candidate
   * (WL-0MV5639GG00085Q7), or `null` for a generic stall candidate. Non-null
   * always means the entry was DUE (`cooldownUntil <= now`); an active entry
   * is never a candidate (strictness).
   */
  modelCooldown: ModelCooldownEntry | null;
}

// ── Long-running pane scan shapes (WL-0MVLII2080074S5L) ───────────────
//
// Moved verbatim out of `long-running-panes.ts` so the extracted downtime-
// worker orchestrator (the capacity-starvation signal) can type the scan/run
// seams without importing a module that sits inside the split guard's cycle
// baseline. `long-running-panes.ts` re-exports both, so its public surface is
// unchanged.

/** One flagged pane, carrying its OWN worklog root. */
export interface LongRunningPaneObservation {
  paneId: string;
  itemId: string;
  /** The item's worklog root (resolved from the pane's cwd / agent_session). */
  cwd: string;
  kind: DowntimeSkillKind;
  lastActivityAt: number;
  stalledForMs: number;
  agentStatus: string;
  stage: string;
  title?: string;
}

/** Options for {@link scanLongRunningPanes}. */
export interface LongRunningScanOptions {
  /** Progress window before a pane is reported (ms). */
  thresholdMs: number;
  /** Injectable clock (defaults to `Date.now`). */
  now?: number;
  /** Upper bound on returned observations (default 10; `0` = unlimited). */
  maxObservations?: number;
}

// ── Stalled-resume outcome shapes (WL-0MVLII2080074S5L) ────────────────
//
// Moved verbatim out of `stalled-work.ts` so the extracted worker contract
// (`DowntimeWorkerDeps.resumeStalledPane`) can name the outcome without
// importing a module that sits inside the split guard's cycle baseline.
// `stalled-work.ts` re-exports every alias, so its public surface is
// unchanged.

/**
 * Machine-readable reason a stalled pane was NOT resumed. Every value is a
 * neutral "not this cycle" outcome — never a strike, never a crash.
 *
 * The three turn-end/attendance skips (WL-0MXKTZHWN003SW8X): `operator-pane`
 * (not a downtime dispatched pane), `awaiting-operator` (the last turn ended
 * cleanly or was cancelled — control is with the producer) and
 * `last-turn-unknown` (no readable evidence). See `stalled-work.ts`.
 */
export type StalledPaneReason =
  | 'no-agent'
  | 'no-item-id'
  | 'operator-pane'
  | 'kind-unknown'
  | 'item-terminal'
  | 'needs-producer-review'
  | 'agent-working'
  | 'agent-blocked'
  | 'kind-stale'
  | 'cooldown-active'
  | 'model-cooldown-active'
  | 'attempt-cap-exhausted'
  | 'last-activity-unknown'
  | 'awaiting-operator'
  | 'last-turn-unknown'
  | 'stall-threshold-not-elapsed';

/** The seven documented resume failure modes. */
export type StalledResumeFailureReason =
  | 'agent-blocked'
  | 'agent-prompt-stalled'
  | 'pane-vanished'
  | 'cli-error';

/**
 * Outcome of one {@link resumeStalledPane} attempt. `resumed:false` is ALWAYS
 * a neutral "not resumed this cycle" result — never a strike, never a crash,
 * never a duplicate. Includes every classifier reason plus the in-process
 * concurrency guard and the herdr CLI failures.
 */
export type StalledResumeOutcomeReason =
  | StalledPaneReason
  | 'concurrent-resume'
  | StalledResumeFailureReason;

export type StalledResumeOutcome =
  | {
      resumed: true;
      via: 'prompt' | 'start';
      paneId: string;
      itemId: string;
      kind: DowntimeSkillKind;
    }
  | {
      resumed: false;
      reason: StalledResumeOutcomeReason;
      paneId: string;
      itemId: string;
      kind: DowntimeSkillKind;
    };
