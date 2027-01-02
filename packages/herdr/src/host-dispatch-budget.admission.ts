/**
 * packages/herdr/src/host-dispatch-budget.admission.ts — the dispatcher's
 * host-wide admission read for every capped dispatch kind
 * (WL-0MVXY0YG7009JMHI F3, WL-0MVXY0XPF006YUHA F2, parent WL-0MVXWQFGV000D2AB;
 * kind-generalised by WL-0MWF34932000SNTX F2, parent WL-0MW50EHZ6007QBPB).
 *
 * Single responsibility: turn the machine-scoped ledger (F1,
 * `host-dispatch-budget.ts`) plus the live pane list into exactly ONE
 * admission decision for a dispatch — admit (and reserve), refuse because the
 * tier is at/over its cap, or refuse because the ledger cannot be trusted
 * (fail closed; repair is an explicit operator action, never a read side
 * effect). The ledger contract itself
 * (read/reserve/release/reap, configuration, liveness table) lives in
 * `host-dispatch-budget.ts` and is not restated here.
 *
 * ## Proxy-derived audit admission (WL-0MWAMSK9H005BOHD, parent
 * ## WL-0MW95GBEG005ERHS; lease gate WL-0MWFJH3NW006F5GN)
 *
 * The **audit** tier's capacity decision is the proxy's shared-local-resource
 * arbitration, NOT the per-host `budget.json` `maxAudit` cap. Since
 * WL-0MWFJH3NW006F5GN admission is TWO steps, never one:
 *
 *  1. the availability read is the PRE-CHECK ({@link decideAuditAvailability}
 *     — the same helper the dispatcher's `getActiveAudit` pre-check uses, so
 *     the pre-check and admission can never disagree). Its result alone can
 *     never admit: it only gates HOW EARLY an acquire is attempted and stays
 *     the divergence/evidence signal. A proxy read that cannot be trusted
 *     fails CLOSED as `audit-budget-unknown` with the failing exchange
 *     recorded;
 *  2. the proxy audit-LEASE acquire ({@link decideAuditLeaseAdmission}) is
 *     THE admission decision: dispatch proceeds only on `200`, a `429` maps
 *     to `audit-budget-saturated` with the proxy's `retry_after_s` honoured
 *     as the cooldown, a `503` maps to `audit-budget-unavailable` (proxy
 *     registry fault, distinct from the local unknown token) and a transport
 *     failure still fails closed as `audit-budget-unknown`. The caller
 *     acquires only when the pre-check admits, so a refused read never
 *     churns or leaks a lease.
 *
 * The local `dispatch-budget.json` ledger is **observability only** for the
 * audit tier: an admitted audit is still reserved (and confirmed/released on
 * the existing paths) so the worklist header, the interactive dialog, the
 * closed-pane sweep and every release path keep working unchanged — but a
 * local entry is NEVER read to refuse an audit, and a reservation failure
 * never turns a proxy admission into a refusal.
 *
 * When the proxy and the local ledger disagree (proxy admits while the local
 * fresh count is at/over `maxAudit`, or proxy refuses while the local count is
 * below it) ONE decision entry is emitted with both sides' evidence; an
 * agreeing state emits none (no log noise). The proxy always wins.
 *
 * `HERDR_AUDIT_LOCAL_BUDGET=1` restores the pre-change local decision for ONE
 * RELEASE (read per tick, documented in `host-dispatch-budget.ts`) and marks
 * the legacy path in the decision log.
 *
 * ## Per-kind counting (deliberate asymmetry)
 *
 *  - **every kind except audit** counts entries whose pane is in the live
 *    pane list (`liveCount`) — pane-derived freshness since
 *    WL-0MW9VQ08W000SN63: a confirmed entry with a live pane counts regardless
 *    of heartbeat age, and its slot frees when the pane leaves the live list.
 *    A reserved-but-unspawned entry is invisible until its pane id is
 *    confirmed.
 *  - **audit** ALONE counts fresh entries with NO live-pane requirement
 *    (`freshCount`), the over-hold the retired host-wide `active-audit` marker
 *    used: the slot is held from the reservation until a release point fires
 *    (audit pane close, dispatch/spawn failure, claim rollback) and is released
 *    by the 2 h staleness window, so `maxAudit: 1` behaves exactly as the
 *    marker did.
 *
 * ## Uncapped kinds admit without bookkeeping (parent AC2)
 *
 * A kind ABSENT from `budget.json` (and from the default map — every kind
 * except `implement` / `audit`) is unlimited (WL-0MWF34932000SNTX F2):
 * `admitHostDispatch` admits it with `capped: false` and touches no ledger
 * entry, so no reserve/release/confirm bookkeeping runs for it and it can
 * never produce a budget refusal token.
 *
 * ## Fail directions (deliberate, parent AC9)
 *
 *  - **Unresolvable coordination dir** (`no-coordination-dir`): ADMIT. With no
 *    machine dir there is no ledger and no new failure mode — behaviour
 *    degrades exactly as before the budget existed (parent AC11).
 *  - **Ledger exists but cannot be trusted** (`unknown: true` — corrupt bytes,
 *    an invalid document, an unreadable file): REFUSE with
 *    `host-budget-corrupt` and leave the ledger BYTE-IDENTICAL
 *    (WL-0MWFJD8ZO000J1R8). An admission read never rewrites the document: the
 *    old automatic whole-ledger repair reconstructed entries only from panes
 *    whose title started with `Downtime`, so it silently dropped decorated
 *    (`⚠️`/`🚫`) and `Manually triggered` panes — 6 of 10 live implements on
 *    2026-11-13. Recovery is the explicit, complete, operator-initiated
 *    `host-dispatch-budget.repair.ts`. A dropped/ignored unknown read would
 *    still under-count, hence the refusal.
 *  - **Lock contention / I/O failure while reserving**: REFUSE with
 *    `host-budget-unknown`. The reservation could not be recorded, so the
 *    dispatcher cannot prove the host is within budget — the fail-closed arm.
 *
 * ## Reserve, confirm, release
 *
 * `admitHostDispatch` is the ONLY admission reader, so both dispatcher paths
 * (`dispatchDowntimeWork` and `dispatchFromCoordination`) funnel through it
 * exactly once per dispatch attempt via the claim→marker→spawn choke point
 * (`dispatchClaimedTier`, AC1). The entry is reserved immediately after the
 * CAS claim succeeds (AC3), confirmed with the pane id once the pane exists,
 * and released (idempotently) on every abort path and on pane close; stale
 * entries are reaped by the ledger's own `liveCount` read (AC8).
 *
 * scope: every capped kind enforces here — the implement family (F3), the audit
 * tier (F2) and the generalised plan/intake/risk-effort kinds
 * (WL-0MWF34932000SNTX F2); an uncapped kind is admitted without a reservation.
 * The audit tier's pre-check (`readAuditBudgetState`, consumed by
 * `getActiveAudit`) is a READ, never a reservation: the authoritative
 * reservation still happens once, in the claim→marker→spawn choke point, so a
 * refusal before selection and a refusal at admission agree.
 *
 * Layering: the decision is a thin orchestration over F1's pure helpers and
 * fs-backed ledger API; all arithmetic (caps, staleness, counting) stays in
 * `host-dispatch-budget.ts`.
 */

import {
  DEFAULT_HOST_BUDGET_CONFIG,
  HOST_BUDGET_STALE_WINDOW_MS,
  countAuditLocalEvidence,
  freshCount,
  HERDR_AUDIT_LOCAL_BUDGET_ENV,
  isLegacyAuditBudgetEnabled,
  readBudget,
  readBudgetConfig,
  release,
  replaceBudget,
  reserve,
  type HostBudgetEntry,
  type HostBudgetKind,
  type HostBudgetLivePane,
  type HostBudgetOptions,
  type HostBudgetReleaseInput,
} from './host-dispatch-budget.js';
import { readHostBudgetLiveWork } from './host-dispatch-budget.counting.js';
import {
  observeRemoteSessions,
  type HostBudgetRemoteState,
} from './host-dispatch-budget.remote.js';
import {
  resolveEffectiveHostBudgetCap,
  resolveModelBlockedPanes,
  type BudgetReliefEvidence,
  type ModelBlockedPane,
} from './host-budget-relief.js';
import type { ModelCooldownEntry } from '@worklog/shared/model-cooldown';
import {
  HOST_BUDGET_AUDIT_REASON,
  HOST_BUDGET_CORRUPT_REASON,
  HOST_BUDGET_IMPLEMENT_REASON,
  HOST_BUDGET_UNKNOWN_REASON,
} from './downtime-log.js';
import {
  AUDIT_BUDGET_SATURATED_REASON,
  AUDIT_BUDGET_UNKNOWN_REASON,
  AUDIT_BUDGET_UNAVAILABLE_REASON,
} from './downtime-worker.audit-availability.contract.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.js';
import type { AuditAvailability } from './downtime-worker.audit-availability.contract.js';
import type { AuditLeaseAcquireOutcome } from './downtime-worker.audit-lease.js';
import {
  AUDIT_BUDGET_DIVERGENCE_REASON,
  AUDIT_BUDGET_LEAK_ESCALATED_REASON,
  AUDIT_BUDGET_LEAK_HEALED_REASON,
  AUDIT_BUDGET_LEGACY_REASON,
  HOST_BUDGET_KIND_REASONS,
  type AuditBudgetDivergence,
  type AuditBudgetLocalEvidence,
} from './downtime-log-budget.js';
import {
  observeAuditLeak,
  shouldEmitAuditLeakEntry,
  withAuditLeakEvidence,
} from './host-dispatch-budget.audit-leak.js';
import { resolveAuditLeakGraceWindowMs } from './downtime-worker.constants.js';

export type { HostBudgetLivePane, HostBudgetLivePanesResult } from './host-dispatch-budget.js';

/**
 * Refusal reason: the kind is at/over its machine-wide cap.
 *
 * The budget tokens are defined by the decision log's vocabulary of record
 * (`downtime-log-budget.ts`, WL-0MVXY0ZYW009NEJD F5) and re-exported here under
 * the names admission has always used — one spelling, so the decision entry,
 * the header token and the stderr skip line can never drift.
 *
 * Since WL-0MWF34932000SNTX F2 every capped kind has its own token via
 * {@link HOST_BUDGET_KIND_REASONS}; {@link HOST_BUDGET_IMPLEMENT_REFUSAL} and
 * {@link HOST_BUDGET_AUDIT_REFUSAL} remain the two long-standing aliases.
 */
export const HOST_BUDGET_IMPLEMENT_REFUSAL = HOST_BUDGET_IMPLEMENT_REASON;

/** Refusal reason: the audit tier is at/over its machine-wide cap. */
export const HOST_BUDGET_AUDIT_REFUSAL = HOST_BUDGET_AUDIT_REASON;

/** Refusal reason: the ledger could not be trusted (lock/I-O failure). */
export const HOST_BUDGET_UNKNOWN_REFUSAL = HOST_BUDGET_UNKNOWN_REASON;

/**
 * Refusal reason: the ledger EXISTS but cannot be trusted (corrupt/unreadable
 * bytes). Distinct from {@link HOST_BUDGET_UNKNOWN_REFUSAL} so the decision log
 * names the damage rather than a generic unknown, and so an operator knows a
 * repair (`host-dispatch-budget.repair.ts`) is what is needed
 * (WL-0MWFJD8ZO000J1R8).
 */
export const HOST_BUDGET_CORRUPT_REFUSAL = HOST_BUDGET_CORRUPT_REASON;

/** The refusal tokens this module can return. */
export type HostBudgetRefusalReason =
  | typeof HOST_BUDGET_IMPLEMENT_REFUSAL
  | typeof HOST_BUDGET_AUDIT_REFUSAL
  | (typeof HOST_BUDGET_KIND_REASONS)[keyof typeof HOST_BUDGET_KIND_REASONS]
  | typeof HOST_BUDGET_UNKNOWN_REFUSAL
  | typeof HOST_BUDGET_CORRUPT_REFUSAL
  | typeof AUDIT_BUDGET_SATURATED_REASON
  | typeof AUDIT_BUDGET_UNAVAILABLE_REASON
  | typeof AUDIT_BUDGET_UNKNOWN_REASON;

/** The refusal tokens the AUDIT tier can report (never `host-budget-implement`). */
export type HostBudgetAuditRefusalReason =
  | typeof HOST_BUDGET_AUDIT_REFUSAL
  | typeof HOST_BUDGET_UNKNOWN_REFUSAL
  | typeof HOST_BUDGET_CORRUPT_REFUSAL
  | typeof AUDIT_BUDGET_SATURATED_REASON
  | typeof AUDIT_BUDGET_UNKNOWN_REASON;

/** One dispatch asking the host for a slot. */
export interface HostBudgetAdmissionInput {
  kind: HostBudgetKind;
  itemId: string;
  /** Instance identity recorded on the entry (diagnostics only). */
  instanceId: string;
  /** Absolute worklog root the dispatch operates on. */
  root: string;
  /** Pane id when one already exists (absent at admission time). */
  paneId?: string;
}

/** Admission options: the machine-dir/clock seams plus the live pane list. */
export interface HostBudgetAdmissionOptions extends HostBudgetOptions {
  /**
   * The caller's live pane list. Only panes whose `paneId` appears here make a
   * reserved implement entry count (the F1 liveness table), so the caller must
   * pass the machine-wide downtime pane list, not a per-root subset. The audit
   * tier uses the same list only to REPAIR an unreadable ledger (AC6).
   *
   * `undefined` = pane liveness UNKNOWN (a failed/unparseable pane read,
   * WL-0MW9VQX5T001GCUP): the implement tier counts by the freshness rule and
   * NEVER reaps or repairs on this state, and the audit repair is skipped — an
   * unknown read must never rewrite a ledger or delete live entries.
   */
  livePanes: readonly HostBudgetLivePane[] | undefined;
  /**
   * Instance identity recorded on entries reconstructed by a repair
   * (diagnostics only). Defaults to this plugin process.
   */
  instanceId?: string;
  /** Worklog root recorded on entries reconstructed by a repair. */
  root?: string;
  /**
   * The proxy's audit-availability read for THIS dispatch attempt
   * (WL-0MWAMSK9H005BOHD). Consumed ONLY by the audit branch's proxy path: the
   * caller awaits the availability client and passes its typed outcome, so the
   * pre-check ({@link decideAuditAvailability}) and admission reach the SAME
   * decision from the SAME state and can never disagree.
   *
   * `undefined` means the read is unavailable (seam absent or the legacy path
   * skipped the proxy) and fails CLOSED with `audit-budget-unknown`.
   */
  auditAvailability?: AuditAvailabilityOutcome;
  /**
   * The proxy's audit-lease ACQUIRE outcome for THIS dispatch attempt
   * (WL-0MWFJH3NW006F5GN). Acquired by the caller ONLY when the availability
   * pre-check admitted (see {@link decideAuditAvailability}) and the legacy
   * flag is off, so the admission sees the lease outcome exactly when it is
   * the deciding gate — the availability read alone can never admit.
   *
   * `undefined` on the proxy path means the lease seam was not provided and
   * ADMISSION FAILS CLOSED as `audit-budget-unknown` with
   * `detail: 'lease-seam-absent'` (availability-only admission is the exact
   * race this item removes).
   */
  auditLease?: AuditLeaseAcquireOutcome;
  /**
   * Audit-budget decision-log sink (WL-0MWAMSK9H005BOHD). Invoked at most once
   * per admission: a `divergence` event when the proxy and the local ledger
   * disagree about audit capacity, and a `legacy` event when the one-release
   * `HERDR_AUDIT_LOCAL_BUDGET=1` path is active. Production wires this to the
   * coordination/decision log; tests inject a spy. Never throws into the
   * admission (a throwing sink is swallowed — logging is not a gate).
   */
  onAuditBudgetEvent?: (event: AuditBudgetLogEvent) => void;
  /**
   * The machine-wide active model cooldowns for THIS admission read
   * (WL-0MWTAD9NV000IVK5). `[]`/absent = nothing recorded (no relief); `null` =
   * unreadable/corrupt (no relief, evidence names the broken signal — fail
   * closed). Relief is scoped to the implement tier and, for audit, the
   * one-release legacy local-budget path only; the proxy lease stays
   * authoritative.
   */
  modelCooldowns?: readonly ModelCooldownEntry[] | null;
  /**
   * Relay kill switch (`downtimeBudgetReliefEnabled`, default `true`). When
   * `false` the configured cap is always used. The 2x multiplier is fixed and
   * is NOT controlled here.
   */
  budgetReliefEnabled?: boolean;
}

/**
 * One audit-budget decision-log event (WL-0MWAMSK9H005BOHD).
 *
 *  - `divergence` — the proxy and the local (observability-only) audit ledger
 *    disagree; carries both sides' evidence. The proxy always wins.
 *  - `legacy` — the one-release `HERDR_AUDIT_LOCAL_BUDGET=1` path decided the
 *    audit tier locally and the proxy was NOT consulted.
 *  - `leak-healed` — the bounded self-heal released a leaked stale lease
 *    (WL-0MX1V0QWV001ZOMY AC2); emitted at most once per episode.
 *  - `leak-escalated` — the bounded self-heal could not release the stale
 *    lease and the tier escalates with a distinct token (fail closed).
 */
export type AuditBudgetLogEvent =
  | {
      event: 'divergence';
      reason: typeof AUDIT_BUDGET_DIVERGENCE_REASON;
      divergence: AuditBudgetDivergence;
    }
  | {
      event: 'legacy';
      reason: typeof AUDIT_BUDGET_LEGACY_REASON;
      message: string;
    }
  | {
      event: 'leak-healed';
      reason: typeof AUDIT_BUDGET_LEAK_HEALED_REASON;
      /** The work-item ids whose stale lease(s) were released. */
      itemIds: string[];
    }
  | {
      event: 'leak-escalated';
      reason: typeof AUDIT_BUDGET_LEAK_ESCALATED_REASON;
      /** Machine-readable reason the heal could not proceed. */
      detail: string;
      /** The work-item ids the blocked lease(s) belong to (may be empty). */
      itemIds: string[];
    };

/** The admission verdict. `live`/`max` are the evidence the caller reports. */
export interface HostBudgetAdmission {
  admitted: boolean;
  /**
   * `false` on an UNCAPPED kind's admission (WL-0MWF34932000SNTX F2): the kind
   * has no configured cap, so it was admitted without a reservation and the
   * caller must not confirm/release a ledger entry for it. Absent on a capped
   * kind (or a refusal), preserving the pre-generalisation verdict shape.
   */
  capped?: boolean;
  /** Live dispatches of this kind (before this dispatch starts). */
  live: number;
  /** The tier's configured cap (`0` on an uncapped kind — see `capped`). */
  max: number;
  /** Present only on a refusal. */
  reason?: HostBudgetRefusalReason;
  /**
   * The failing exchange on a fail-closed AUDIT refusal
   * (`audit-budget-unknown`): `http-404`, `timeout`, `network`,
   * `http-<status>`, `bad-body` or `seam-absent` — verbatim from
   * {@link AuditAvailabilityDecision.detail}, so the decision entry can name
   * the broken proxy contract (WL-0MWDDHVF2004PTYX AC3). Absent on an
   * implement refusal and on a `saturated` (proxy answered) audit refusal.
   */
  detail?: string;
  /**
   * Always absent from this version: an admission read never rewrites the
   * ledger (WL-0MWFJD8ZO000J1R8). Kept on the wire so an older consumer's
   * optional check keeps compiling.
   */
  repaired?: boolean;
  /**
   * The attempt token of the reservation this admission created
   * (WL-0MWFJD5T4003OM91). Every abort path of the dispatch attempt releases
   * with THIS token, so it can only ever remove its own entry — never one
   * belonging to an earlier, still-running dispatch of the same item.
   */
  attemptId?: string;
  /**
   * The PROXY AUDIT LEASE this admission holds (WL-0MWFJH3NW006F5GN AC1):
   * present on an AUDIT admission whose acquire answered `200`. The caller
   * releases with `auditLeaseSessionId(itemId)` on every terminal path (the
   * id is derived from the item, so it never needs threading).
   */
  lease?: { sessionId: string; expiresAt?: number };
  /**
   * The proxy's bounded `retry_after_s` cooldown on a `429` lease refusal
   * (WL-0MWFJH3NW006F5GN AC2): carried on the `audit-budget-saturated`
   * refusal so the dispatcher honours the proxy's advice instead of
   * re-attempting immediately. Absent when the proxy did not serve one or the
   * refusal was not a 429.
   */
  retryAfterS?: number;
  /**
   * Budget-relief evidence (WL-0MWTAD9NV000IVK5 AC9): present when a
   * model-blocked pane raised this kind's cap (`reason: 'model-blocked'`) or
   * when the cooldown signal was unreadable (`reason:
   * 'model-cooldown-unreadable'`, no relief). Absent when no relief applies.
   */
  budgetRelief?: BudgetReliefEvidence;
}

function refuseReason(kind: HostBudgetKind): HostBudgetRefusalReason {
  return HOST_BUDGET_KIND_REASONS[kind];
}

/**
 * Resolve the effective cap for one capped kind, including budget relief
 * (WL-0MWTAD9NV000IVK5). The predicate and the arithmetic live in
 * `host-budget-relief.ts`; this helper only supplies the admission seams (the
 * injected clock, the live pane projection and the cooldown read result) so
 * admission never re-derives the cap.
 *
 * The live pane list is `undefined` when the pane read failed — relief then
 * has no panes to match and grants nothing (fail closed), exactly like the
 * counting rule.
 */
function resolveReliefForKind(
  kind: HostBudgetKind,
  baseCap: number,
  opts: HostBudgetAdmissionOptions,
): ReturnType<typeof resolveEffectiveHostBudgetCap> {
  const now = opts.now ?? Date.now();
  const blocked = resolveModelBlockedPanes({
    cooldowns: opts.modelCooldowns,
    panes: opts.livePanes ?? [],
    now,
  });
  const blockedPanes: ModelBlockedPane[] =
    kind === 'implement' ? blocked.implement : kind === 'audit' ? blocked.audit : [];
  return resolveEffectiveHostBudgetCap({
    kind,
    baseCap,
    blockedPanes,
    ...(opts.budgetReliefEnabled === false ? { reliefEnabled: false } : {}),
    ...(blocked.unreadable && blocked.reason !== undefined
      ? { unreadableReason: blocked.reason }
      : {}),
  });
}

/**
 * Options for the audit tier's admission pre-check ({@link readAuditBudgetState}).
 *
 * `livePanes` is accepted for call-site compatibility but NO LONGER triggers a
 * repair: an admission read never rewrites the ledger
 * (WL-0MWFJD8ZO000J1R8). A damaged ledger fails closed with
 * `host-budget-corrupt` and the operator runs the explicit repair in
 * `host-dispatch-budget.repair.ts`.
 */
export interface HostBudgetAuditStateOptions extends HostBudgetOptions {
  /** Accepted but unused: admission never repairs (WL-0MWFJD8ZO000J1R8). */
  livePanes?: readonly HostBudgetLivePane[];
  /** Instance identity recorded on repaired entries (diagnostics only). */
  instanceId?: string;
  /** Worklog root recorded on repaired entries. */
  root?: string;
}

/**
 * The audit tier's budget state (WL-0MVXY0XPF006YUHA F2).
 *
 * `atCap` is the single admission answer: `true` means the audit tier admits no
 * further dispatch this tick. `reason` is the token the dispatcher reports —
 * `host-budget-audit` at EVERY cap (WL-0MWF34932000SNTX F2 removed the
 * `maxAudit: 1` special-case; WL-0MWF34IEP00221NU deleted the retired token) and
 * `host-budget-unknown` / `host-budget-corrupt` for an untrustworthy ledger.
 * `live`/`max` are the reported evidence (`0/0` for a disabled tier).
 */
export interface HostBudgetAuditState {
  atCap: boolean;
  live: number;
  max: number;
  reason?: HostBudgetAuditRefusalReason;
  /** True when an unreadable ledger was rewritten from live state (AC6). */
  repaired?: boolean;
}

/**
 * The audit tier's proxy-derived admission decision (WL-0MWAMSK9H005BOHD).
 *
 * The SINGLE mapping from the proxy's audit-availability read to an admission
 * answer. Both the dispatcher's pre-check (`getActiveAudit`) and
 * `admitHostDispatch` consume it, so a refusal before selection and a refusal
 * at admission agree and quote the SAME token (parent AC2).
 *
 *  - `undefined` (seam absent / legacy path) ⇒ refuse `audit-budget-unknown`
 *    with `detail: 'seam-absent'` (fail closed, never permissive).
 *  - a non-`ok` outcome (`endpoint-absent` / `unreachable` / `unparsable`) ⇒
 *    refuse `audit-budget-unknown` naming the failing exchange in `detail`
 *    (AC3 fail-safe).
 *  - `available: false` ⇒ refuse `audit-budget-saturated` with the proxy's
 *    `live`/`cap` as evidence.
 *  - `available: true` ⇒ admit with the proxy's `live`/`cap` as evidence.
 */
export interface AuditAvailabilityDecision {
  /** `true` when the audit tier is refused. */
  active: boolean;
  /** The proxy's refusal token (absent when admitted). */
  reason?: typeof AUDIT_BUDGET_SATURATED_REASON | typeof AUDIT_BUDGET_UNKNOWN_REASON;
  /** The proxy's `live`/`cap` evidence (absent when the read failed closed). */
  budget?: { live: number; max: number };
  /** The failing exchange when the read failed closed. */
  detail?: string;
}

/** Map one proxy audit-availability read to the shared admission decision. */
export function decideAuditAvailability(
  outcome: AuditAvailabilityOutcome | undefined,
): AuditAvailabilityDecision {
  if (outcome === undefined) {
    return { active: true, reason: AUDIT_BUDGET_UNKNOWN_REASON, detail: 'seam-absent' };
  }
  if (outcome.status !== 'ok') {
    return { active: true, reason: AUDIT_BUDGET_UNKNOWN_REASON, detail: outcome.reason };
  }
  const { availability } = outcome;
  const budget = { live: availability.live, max: availability.cap };
  if (availability.available === false) {
    return { active: true, reason: AUDIT_BUDGET_SATURATED_REASON, budget };
  }
  return { active: false, budget };
}

/**
 * Derive the audit tier's cooldown (seconds) from the availability payload's
 * held lease (WL-0MWJE9N7L001V6XI, parent WL-0MWJ7QYX0001KAQX AC3).
 *
 * The pre-check refuses BEFORE admission whenever the proxy answers
 * `available: false` — exactly the state a held foreign lease produces — so
 * the admission `429` arm's `retry_after_s` rarely runs and its refusal named
 * no cooldown at all. The availability contract already pins
 * `leases[].expiresAt` as epoch milliseconds, so the cooldown is derivable
 * from the observation the pre-check already made (no extra proxy call).
 *
 * Rules (the pre-check path must never throw):
 *  - only a REFUSED availability (`available === false`) yields a cooldown —
 *    a granted read names none, and the refusal path still never churns a
 *    lease (the acquire is only attempted when the pre-check admits);
 *  - the EARLIEST usable expiry wins: that is the first lease release, i.e.
 *    when the tier can next admit;
 *  - the delta is rounded UP (a partial second still means "not yet") and
 *    clamped to `>= 0`, so an already-past expiry reports `0` ("re-check
 *    now") rather than a negative deferral;
 *  - a missing/empty `leases` array (the shipped proxy serves `leases: []`
 *    while idle) or an entry with no finite expiry degrades to `undefined` —
 *    "no cooldown named" — and is never silently invented.
 */
export function deriveAuditRetryAfterS(
  availability: AuditAvailability | undefined,
  now: number = Date.now(),
): number | undefined {
  if (availability === undefined || availability.available !== false) return undefined;
  const leases = availability.leases;
  if (leases === undefined || leases.length === 0) return undefined;
  let earliest: number | undefined;
  for (const lease of leases) {
    const expiresAt = lease?.expiresAt;
    if (typeof expiresAt !== 'number' || !Number.isFinite(expiresAt)) continue;
    if (earliest === undefined || expiresAt < earliest) earliest = expiresAt;
  }
  if (earliest === undefined) return undefined;
  const reference = Number.isFinite(now) ? now : Date.now();
  const seconds = Math.ceil((earliest - reference) / 1000);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
}

/**
 * The audit tier's lease-map leading decision (WL-0MWFJH3NW006F5GN AC2).
 *
 * The SINGLE mapping from one proxy audit-lease ACQUIRE outcome to an
 * admission answer — the step that makes the availability read a PRE-CHECK
 * that can never admit on its own:
 *
 *  - `undefined` (no lease seam on the proxy path) ⇒ refuse
 *    `audit-budget-unknown` with `detail: 'lease-seam-absent'`
 *    (fail closed — availability-only admission is the race being removed);
 *  - `ok` (200) ⇒ admit, carrying the held lease for the release discipline;
 *  - `saturated` (429) ⇒ refuse `audit-budget-saturated` with the proxy's
 *    bounded `retry_after_s` honoured as the cooldown;
 *  - `unavailable` (503) ⇒ refuse `audit-budget-unavailable` (a proxy
 *    registry fault, NOT a local unknown) and fall back per the documented
 *    bounded wait — the next idle tick re-checks;
 *  - `endpoint-absent` / `unreachable` / `unparsable` ⇒ refuse
 *    `audit-budget-unknown` naming the failing exchange in `detail`
 *    (fail closed).
 */
export function decideAuditLeaseAdmission(
  lease: AuditLeaseAcquireOutcome | undefined,
): AuditLeaseAdmissionDecision {
  if (lease === undefined) {
    return {
      admitted: false,
      reason: AUDIT_BUDGET_UNKNOWN_REASON,
      detail: 'lease-seam-absent',
    };
  }
  switch (lease.status) {
    case 'ok':
      return {
        admitted: true,
        lease: { sessionId: lease.lease.sessionId, ...(lease.lease.expiresAt !== undefined ? { expiresAt: lease.lease.expiresAt } : {}) },
      };
    case 'saturated':
      return {
        admitted: false,
        reason: AUDIT_BUDGET_SATURATED_REASON,
        ...(lease.retryAfterS !== undefined ? { retryAfterS: lease.retryAfterS } : {}),
      };
    case 'unavailable':
      return { admitted: false, reason: AUDIT_BUDGET_UNAVAILABLE_REASON };
    case 'endpoint-absent':
    case 'unreachable':
    case 'unparsable':
      return {
        admitted: false,
        reason: AUDIT_BUDGET_UNKNOWN_REASON,
        detail: lease.reason,
      };
  }
}

/**
 * The audit-lease admission answer ({@link decideAuditLeaseAdmission}):
 * `admitted: true` with the held {@link HostBudgetAdmission.lease} evidence;
 * `admitted: false` with the shared refusal token, the proxy's `retry_after_s`
 * cooldown (on a `saturated` refusal) and/or the failing exchange `detail`.
 */
export interface AuditLeaseAdmissionDecision {
  admitted: boolean;
  reason?: typeof AUDIT_BUDGET_SATURATED_REASON | typeof AUDIT_BUDGET_UNAVAILABLE_REASON | typeof AUDIT_BUDGET_UNKNOWN_REASON;
  detail?: string;
  retryAfterS?: number;
  lease?: { sessionId: string; expiresAt?: number };
}

/**
 * Inputs to {@link readAuditLocalEvidence}.
 *
 * `livePanes` is the trusted, machine-wide live-pane projection (the SAME list
 * admission counts against). OMITTED means pane liveness is UNKNOWN — a
 * failed/unwired/unparseable `herdr pane list` — which is never treated as "no
 * panes": the read falls back to the freshness rule instead
 * (WL-0MW9VQX5T001GCUP).
 */
export interface AuditLocalEvidenceOptions extends HostBudgetOptions {
  livePanes?: readonly HostBudgetLivePane[];
}

/**
 * Read the LOCAL audit ledger for divergence evidence only (parent AC2).
 *
 * Returns `null` when the local ledger cannot be trusted, so a divergence is
 * only reported when both sides are actually observable (never a fabricated
 * zero). The callers use this ONLY to decide whether to log; the value never
 * changes the admission answer — the proxy is authoritative.
 *
 * Pane-aware since WL-0MXMH6G3N008JNCU (parent WL-0MXM21EC800532WG AC5): with a
 * trusted `livePanes` projection the audit figure is
 * {@link countAuditLocalEvidence}'s pane-liveness rule, so a multi-hour audit
 * whose pane is alive is NOT reported as `live: 0`. Without one the read keeps
 * its historical freshness-only behaviour. `source` records which rule ran, so
 * the emitted `audit-budget-divergence` entry is self-describing.
 */
export function readAuditLocalEvidence(
  opts: AuditLocalEvidenceOptions = {},
): AuditBudgetLocalEvidence | null {
  const { config } = readBudgetConfig(opts);
  const maxAudit = config.audit ?? DEFAULT_HOST_BUDGET_CONFIG.audit;
  if (opts.livePanes !== undefined) {
    // Pure read: the evidence path owns no ledger mutation (no stale reap), so
    // an observability read can never rewrite machine state.
    const read = readBudget(opts);
    if (!read.ok) return null;
    const now = opts.now ?? Date.now();
    const windowMs = opts.staleWindowMs ?? HOST_BUDGET_STALE_WINDOW_MS;
    const remote = observeRemoteSessions({
      dir: opts.dir,
      ...(opts.root !== undefined ? { root: opts.root } : {}),
      entries: read.ledger.entries,
      livePanes: opts.livePanes,
      now,
    });
    return {
      live: countAuditLocalEvidence(
        read.ledger.entries,
        opts.livePanes,
        now,
        windowMs,
        remote,
      ),
      maxAudit,
      source: 'pane-aware',
    };
  }
  const count = freshCount('audit', opts);
  if (!count.ok) return null;
  return { live: count.count, maxAudit, source: 'freshness' };
}

/**
 * Compare a proxy verdict with the local (observability-only) ledger and
 * return the evidence when they DISAGREE about audit capacity (parent AC2).
 *
 * `null` for an agreeing state, a failed-closed proxy read (no proxy evidence
 * to compare) or an untrustworthy local ledger (no local evidence). The proxy
 * always wins; this is the evidence trail only.
 */
export function detectAuditDivergence(
  outcome: AuditAvailabilityOutcome | undefined,
  local: AuditBudgetLocalEvidence | null,
  decision: AuditAvailabilityDecision,
): AuditBudgetDivergence | null {
  if (outcome === undefined || outcome.status !== 'ok' || local === null) return null;
  const localAtCap = local.live >= local.maxAudit;
  // `decision.active` = the proxy refuses. One side at saturation and the
  // other not is exactly the disagreement the log must record.
  if (decision.active === localAtCap) return null;
  return {
    proxy: {
      live: outcome.availability.live,
      cap: outcome.availability.cap,
      available: outcome.availability.available,
    },
    local,
  };
}

/**
 * Invoke the audit-budget log sink, swallowing a throwing sink: a decision log
 * must never turn into a dispatch failure.
 */
function emitAuditBudgetEvent(
  opts: HostBudgetAdmissionOptions,
  event: AuditBudgetLogEvent,
): void {
  try {
    opts.onAuditBudgetEvent?.(event);
  } catch {
    // fail-closed: logging must never crash the admission path
  }
}

/**
 * The audit tier's LEGACY budget read (WL-0MVXY0XPF006YUHA F2) — the one-release
 * `HERDR_AUDIT_LOCAL_BUDGET=1` pre-check and the local evidence source.
 *
 * Since WL-0MW95GBEG005ERHS the DEFAULT audit pre-check is the proxy's
 * availability read (`decideAuditAvailability`); this local read is no longer
 * consulted on that path. It remains the legacy decision when the flag is set,
 * and `readAuditLocalEvidence` still uses its count for divergence evidence.
 *
 * Never throws and never reserves. The order is significant:
 *
 *  1. resolve the effective cap (`budget.json` + env, default `maxAudit: 1`);
 *  2. `max === 0` ⇒ at cap with `live`/`max` `0/0` and `host-budget-audit`
 *     (AC3 — a disabled tier is refused whatever the ledger holds);
 *  3. count fresh audit entries (no live-pane requirement);
 *  4. unreadable ledger ⇒ report `host-budget-corrupt` (bytes untouched, no
 *     repair — WL-0MWFJD8ZO000J1R8); a lock/I-O failure reports
 *     `host-budget-unknown`;
 *  5. unresolvable coordination dir ⇒ not at cap: with no machine dir there is
 *     no ledger and no new failure mode (parent AC11);
 *  6. at/over cap ⇒ `host-budget-audit` at EVERY cap, including the
 *     `maxAudit: 1` default (WL-0MWF34932000SNTX F2 removed the retired
 *     marker's saturated-token special-case).
 */
export function readAuditBudgetState(
  opts: HostBudgetAuditStateOptions,
): HostBudgetAuditState {
  const ledgerOptions: HostBudgetOptions = {
    dir: opts.dir,
    now: opts.now,
    staleWindowMs: opts.staleWindowMs,
    env: opts.env,
    ...(opts.root !== undefined ? { root: opts.root } : {}),
  };
  const { config } = readBudgetConfig(ledgerOptions);
  const max = config.audit ?? DEFAULT_HOST_BUDGET_CONFIG.audit;
  if (max === 0) {
    // AC3: disabled tier — refused host-wide with the documented 0/0 evidence.
    return { atCap: true, live: 0, max: 0, reason: HOST_BUDGET_AUDIT_REFUSAL };
  }

  // A trusted pane list lets the legacy read observe current remote sessions
  // from the route log (WL-0MY7IEXX50099YJB); without one no route-log
  // classification runs and the count fails open.
  let remote: HostBudgetRemoteState | undefined;
  if (opts.livePanes !== undefined) {
    const read = readBudget(opts);
    if (read.ok) {
      remote = observeRemoteSessions({
        dir: opts.dir,
        ...(opts.root !== undefined ? { root: opts.root } : {}),
        entries: read.ledger.entries,
        livePanes: opts.livePanes,
        now: opts.now,
      });
    }
  }

  const count = freshCount('audit', ledgerOptions, remote);
  if (!count.ok) {
    if (!count.unknown && count.reason === 'no-coordination-dir') {
      // Parent AC11: no machine dir ⇒ no ledger, no new failure mode.
      return { atCap: false, live: 0, max };
    }
    // NO repair (WL-0MWFJD8ZO000J1R8): an admission read never rewrites the
    // ledger. A damaged document fails closed and is left byte-identical, and
    // the refusal token names the corruption so the operator can act.
    return {
      atCap: true,
      live: 0,
      max,
      reason: count.unknown ? HOST_BUDGET_CORRUPT_REFUSAL : HOST_BUDGET_UNKNOWN_REFUSAL,
    };
  }

  if (count.count >= max) {
    return {
      atCap: true,
      live: count.count,
      max,
      // WL-0MWF34932000SNTX F2: ONE token for every cap. The retired marker's
      // saturated-token special-case at `max === 1` is gone, so the audit tier
      // and the three other capped kinds share the same `host-budget-<kind>`
      // vocabulary.
      reason: HOST_BUDGET_AUDIT_REFUSAL,
    };
  }
  return { atCap: false, live: count.count, max };
}

/**
 * Reserve one audit entry for OBSERVABILITY (WL-0MWAMSK9H005BOHD).
 *
 * The audit tier's admission answer comes from the proxy; the local entry only
 * feeds the header, the interactive dialog, the closed-pane sweep and the
 * release paths. A failure to record it is therefore swallowed and NEVER
 * turns a proxy admission into a refusal.
 */
function reserveAuditForObservability(
  input: HostBudgetAdmissionInput,
  ledgerOptions: HostBudgetOptions,
): string | undefined {
  const reserved = reserve(
    {
      kind: 'audit',
      itemId: input.itemId,
      instanceId: input.instanceId,
      root: input.root,
      ...(input.paneId !== undefined ? { paneId: input.paneId } : {}),
    },
    ledgerOptions,
  );
  return reserved.ok ? reserved.entry.attemptId : undefined;
}

/**
 * The ONE-RELEASE legacy audit decision (`HERDR_AUDIT_LOCAL_BUDGET=1`).
 *
 * Byte-for-byte the pre-proxy behaviour: {@link readAuditBudgetState} decides
 * from `budget.json` `maxAudit` + the local ledger, the refusal tokens are the
 * legacy ones, an unreadable ledger fails closed without being rewritten, and
 * the slot is
 * reserved only when the state admits. The proxy is never consulted, and a
 * reservation failure fails CLOSED exactly as before (the ledger could not
 * prove the host is within budget). An unreadable ledger is NOT repaired here
 * either (WL-0MWFJD8ZO000J1R8): the legacy path fails closed and reports the
 * corruption.
 */
function admitAuditLegacy(
  input: HostBudgetAdmissionInput,
  opts: HostBudgetAdmissionOptions,
): HostBudgetAdmission {
  const state = readAuditBudgetState({ ...opts, root: input.root });
  // Budget relief is scoped to this one-release legacy path
  // (WL-0MWTAD9NV000IVK5 AC6, option 2): the proxy lease remains authoritative
  // on the default path, so herdr never invents a second audit lease. Here the
  // local cap is the only gate, so a model-blocked audit pane may raise it to
  // exactly 2x.
  const reliefCap = resolveReliefForKind('audit', state.max, opts);
  const effectiveMax = reliefCap.effectiveCap;
  const reliefEvidence =
    reliefCap.relief !== null ? { budgetRelief: reliefCap.relief } : {};
  if (state.atCap) {
    // Relief can lift a SATURATED-cap refusal only. A disabled tier, a corrupt
    // ledger or an unknown read keeps its documented refusal — relief must
    // never revive a disabled tier or paper over an unreadable ledger.
    const saturated = state.reason === undefined || state.reason === HOST_BUDGET_AUDIT_REFUSAL;
    if (!(saturated && state.live < effectiveMax)) {
      return {
        admitted: false,
        live: state.live,
        max: effectiveMax,
        reason: state.reason ?? HOST_BUDGET_AUDIT_REFUSAL,
        ...(state.repaired === true ? { repaired: true } : {}),
        ...reliefEvidence,
      };
    }
  }
  const reserved = reserve(
    {
      kind: input.kind,
      itemId: input.itemId,
      instanceId: input.instanceId,
      root: input.root,
      ...(input.paneId !== undefined ? { paneId: input.paneId } : {}),
    },
    { dir: opts.dir, now: opts.now, staleWindowMs: opts.staleWindowMs, env: opts.env },
  );
  if (!reserved.ok) {
    if (!reserved.unknown && reserved.reason === 'no-coordination-dir') {
      // Parent AC11 (WL-0MVXY11IL0032S07): an unresolvable machine dir means
      // there is no ledger and no new failure mode — exactly as before the
      // budget existed. The audit tier must therefore admit without a
      // reservation (mirroring the implement tier's early no-dir return).
      return { admitted: true, live: state.live, max: effectiveMax, ...reliefEvidence };
    }
    // The reservation could not be recorded — the host's in-flight audits can
    // no longer be proven within budget, so fail closed (legacy semantics).
    return {
      admitted: false,
      live: state.live,
      max: effectiveMax,
      reason: HOST_BUDGET_UNKNOWN_REFUSAL,
      ...reliefEvidence,
    };
  }
  return {
    admitted: true,
    live: state.live,
    max: effectiveMax,
    ...(reserved.entry.attemptId !== undefined ? { attemptId: reserved.entry.attemptId } : {}),
    ...reliefEvidence,
  };
}

/**
 * The audit branch: proxy-derived by default, local behind the one-release
 * flag (WL-0MWAMSK9H005BOHD, WL-0MWFJH3NW006F5GN).
 *
 * The proxy verdict decides — TWO steps, never one (WL-0MWFJH3NW006F5GN):
 *
 *  1. the availability read is the PRE-CHECK ({@link decideAuditAvailability});
 *     it gates HOW EARLY an acquire is attempted and stays the divergence
 *     evidence, but its result alone can never admit;
 *  2. the lease ACQUIRE outcome ({@link decideAuditLeaseAdmission}) is THE
 *     admission decision: the dispatch proceeds only on `200`, and a `429` /
 *     `503` / transport error maps to the shared refusal token with the
 *     proxy's `retry_after_s` honoured.
 *
 * The local ledger is read only to detect a DIVERGENCE (and to reserve an
 * observability entry after an admission); an entry can never cause a refusal
 * and a reservation failure never changes the answer.
 */
function admitAuditDispatch(
  input: HostBudgetAdmissionInput,
  opts: HostBudgetAdmissionOptions,
  ledgerOptions: HostBudgetOptions,
): HostBudgetAdmission {
  // AUDIT RELIEF SCOPING (WL-0MWTAD9NV000IVK5 AC6, option 2): budget relief
  // for the audit tier is LEGACY-LOCAL-MODE ONLY (`HERDR_AUDIT_LOCAL_BUDGET=1`).
  // The proxy-derived branch below MUST NOT call `resolveReliefForKind`: the
  // lease is the only admission decision and herdr never invents a second
  // lease, so a proxy `cap: 1` verdict must still refuse `audit-budget-saturated`
  // while an audit is model-blocked. A future proxy contract that grants a
  // relief cap via `/llama/local/audit/availability` + the atomic lease is the
  // ONLY thing that may lift this; it needs no blocking work item on this repo
  // (recorded as a documented dependency on WL-0MWTAD9NV000IVK5).
  if (isLegacyAuditBudgetEnabled(ledgerOptions.env ?? process.env)) {
    emitAuditBudgetEvent(opts, {
      event: 'legacy',
      reason: AUDIT_BUDGET_LEGACY_REASON,
      message:
        `${HERDR_AUDIT_LOCAL_BUDGET_ENV}=1 — audit admission uses the per-host ` +
        'budget.json maxAudit cap and local ledger (one-release legacy path; ' +
        'remove the flag to return to the proxy-managed budget) — no proxy ' +
        'read and no audit lease',
    });
    return admitAuditLegacy(input, opts);
  }

  const decision = decideAuditAvailability(opts.auditAvailability);

  // AC2: log a divergence ONLY when both sides are observable and disagree.
  // A failed-closed proxy read has no proxy evidence to compare, and an
  // unreadable local ledger has no local evidence — neither is a divergence.
  // The evidence stays FRESHNESS-based on this path (`source: 'freshness'`):
  // admission's job here is the leak detector, whose `local.live === 0`
  // predicate must not start treating a fresh-but-pane-closed entry as a
  // released slot (a heal/escalation behaviour change no AC authorises). The
  // PREFERRED lane is read-only: the dispatcher's `getActiveAudit` pre-check
  // threads the trusted pane projection (WL-0MXMH6G3N008JNCU AC6).
  const localEvidence = readAuditLocalEvidence(ledgerOptions);
  const divergence = detectAuditDivergence(opts.auditAvailability, localEvidence, decision);
  // Leaked-slot detector (WL-0MX1V0KT00086GWB AC1): the divergence shape only
  // becomes a LEAK claim once it has persisted for the documented grace
  // window. Evidence only — the proxy verdict above already decided, so this
  // can never admit a dispatch or release a lease (AC4).
  const leak = observeAuditLeak(
    ledgerOptions.dir,
    opts.auditAvailability !== undefined && opts.auditAvailability.status === 'ok'
      ? opts.auditAvailability.availability
      : undefined,
    localEvidence,
    ledgerOptions.now ?? Date.now(),
    resolveAuditLeakGraceWindowMs(ledgerOptions.env ?? process.env),
  );
  if (divergence !== null && shouldEmitAuditLeakEntry(leak)) {
    emitAuditBudgetEvent(opts, {
      event: 'divergence',
      reason: AUDIT_BUDGET_DIVERGENCE_REASON,
      divergence: withAuditLeakEvidence(divergence, leak),
    });
  }

  // Step 1 — the PRE-CHECK: an availability refusal stops the attempt before
  // any lease churn; the caller only ever acquires when this admits, so the
  // admission and the caller reach the same decision from the same state.
  if (decision.active) {
    return {
      admitted: false,
      live: decision.budget?.live ?? 0,
      max: decision.budget?.max ?? 0,
      reason: decision.reason ?? AUDIT_BUDGET_UNKNOWN_REASON,
      // The failing exchange on a fail-closed read (`audit-budget-unknown`):
      // carried so the terminal reason and the decision entry can name the
      // broken proxy contract (WL-0MWDDHVF2004PTYX AC3).
      ...(decision.detail !== undefined ? { detail: decision.detail } : {}),
    };
  }

  // Step 2 — the LEASE is the admission decision (WL-0MWFJH3NW006F5GN AC2):
  // only a `200` admit; every refusal maps to the shared token and, on a
  // `429`, carries the proxy's bounded `retry_after_s` as the cooldown.
  const leaseDecision = decideAuditLeaseAdmission(opts.auditLease);
  if (!leaseDecision.admitted) {
    return {
      admitted: false,
      live: decision.budget?.live ?? 0,
      max: decision.budget?.max ?? 0,
      reason: leaseDecision.reason ?? AUDIT_BUDGET_UNKNOWN_REASON,
      ...(leaseDecision.detail !== undefined ? { detail: leaseDecision.detail } : {}),
      ...(leaseDecision.retryAfterS !== undefined ? { retryAfterS: leaseDecision.retryAfterS } : {}),
    };
  }

  const attemptId = reserveAuditForObservability(input, ledgerOptions);
  return {
    admitted: true,
    live: decision.budget?.live ?? 0,
    max: decision.budget?.max ?? 0,
    ...(attemptId !== undefined ? { attemptId } : {}),
    ...(leaseDecision.lease !== undefined ? { lease: leaseDecision.lease } : {}),
  };
}

/**
 * One admission decision for one dispatch attempt, for EVERY dispatch kind
 * (WL-0MWF34932000SNTX F2).
 *
 * Never throws; every outcome is expressed as `admitted` plus the `live`/`max`
 * evidence. The order for a capped, non-audit kind is the original one:
 *
 *  1. resolve the kind's effective cap (config + env; defaults apply only to
 *     `implement` / `audit`, so every other kind is ABSENT ⇒ uncapped);
 *  2. an ABSENT cap ⇒ admit WITHOUT a reservation and with `capped: false`
 *     (parent AC2: no ledger bookkeeping for an uncapped kind);
 *  3. `max === 0` ⇒ refuse immediately with `live`/`max` `0/0` (AC4 — a
 *     disabled kind is refused regardless of what the ledger holds);
 *  4. count live dispatches by the kind's counting rule — `liveCount` for
 *     every kind except `audit` (parent AC4: pane-derived freshness) —
 *     reaping stale, pane-less entries on read, but with an UNKNOWN pane list
 *     (`livePanes: undefined`) the freshness rule counts and nothing is
 *     reaped (WL-0MW9VQX5T001GCUP);
 *  5. unreadable ledger ⇒ refuse `host-budget-corrupt` with the bytes
 *     untouched (never repaired from a read — WL-0MWFJD8ZO000J1R8); a
 *     lock/I-O failure is `host-budget-unknown`;
 *  6. at/over cap ⇒ refuse with the observed `live`/`max` and the kind's
 *     unified `host-budget-<kind>` token (AC2);
 *  7. otherwise reserve the slot and admit.
 *
 * The audit tier is proxy-derived (WL-0MWAMSK9H005BOHD): it maps the
 * availability read through {@link decideAuditAvailability}, the same helper
 * the dispatcher's pre-check uses, and reserves locally ONLY for observability
 * — never to refuse. The one-release `HERDR_AUDIT_LOCAL_BUDGET=1` path keeps
 * the pre-change local decision and is the only path that compares
 * `freshCount` with a cap.
 */
export function admitHostDispatch(
  input: HostBudgetAdmissionInput,
  opts: HostBudgetAdmissionOptions,
): HostBudgetAdmission {
  const ledgerOptions: HostBudgetOptions = {
    dir: opts.dir,
    now: opts.now,
    staleWindowMs: opts.staleWindowMs,
    env: opts.env,
    // Fallback route-log location for live panes that carry no cwd
    // (WL-0MY7IEXX50099YJB).
    root: input.root,
  };
  const { config } = readBudgetConfig(ledgerOptions);
  // Parent AC2: a kind absent from the config is UNLIMITED. Admit it without
  // touching the ledger — never reserve/release/confirm bookkeeping.
  const configured = config[input.kind];
  if (configured === undefined) {
    return { admitted: true, live: 0, max: 0, capped: false };
  }
  if (input.kind === 'audit') {
    return admitAuditDispatch(input, opts, ledgerOptions);
  }

  const max = configured;
  // Budget relief (WL-0MWTAD9NV000IVK5): a model-blocked pane of this kind
  // raises the cap to exactly 2x while its cooldown is active. The configured
  // cap is the base; relief never revives a disabled tier and never touches
  // any other gate.
  const reliefCap = resolveReliefForKind(input.kind, configured, opts);
  const effectiveMax = reliefCap.effectiveCap;
  const reliefEvidence =
    reliefCap.relief !== null ? { budgetRelief: reliefCap.relief } : {};
  if (max === 0) {
    // AC4: disabled tier — refused host-wide with the documented 0/0 evidence.
    return {
      admitted: false,
      live: 0,
      max: 0,
      reason: refuseReason(input.kind),
      ...reliefEvidence,
    };
  }

  // The ONE in-flight rule (WL-0MWFJDD8R005F5BV): ledger entries PLUS live
  // dispatcher panes that no entry accounts for. Admission and the worklist
  // header quote the same figure, so the cap can no longer be enforced against
  // a ledger that has drifted from the panes actually running.
  const count = readHostBudgetLiveWork(input.kind, opts.livePanes, ledgerOptions);
  if (!count.ok) {
    if (!count.unknown && count.reason === 'no-coordination-dir') {
      // Parent AC11: no machine dir ⇒ no ledger, no new failure mode.
      return { admitted: true, live: 0, max: effectiveMax, ...reliefEvidence };
    }
    // NO repair (WL-0MWFJD8ZO000J1R8): an admission read never rewrites the
    // ledger. Repairs are an explicit operator action
    // (`host-dispatch-budget.repair.ts`), because a reconstruction from the
    // live pane list used to drop decorated and manually-triggered panes —
    // 6 of the 10 running implements on 2026-11-13. The tick fails closed and
    // the ledger stays byte-identical; `host-budget-corrupt` names the damage
    // so the decision log carries it.
    return {
      admitted: false,
      live: 0,
      max: effectiveMax,
      reason: count.unknown ? HOST_BUDGET_CORRUPT_REFUSAL : HOST_BUDGET_UNKNOWN_REFUSAL,
      ...reliefEvidence,
    };
  }

  if (count.live >= effectiveMax) {
    return {
      admitted: false,
      live: count.live,
      max: effectiveMax,
      reason: refuseReason(input.kind),
      ...reliefEvidence,
    };
  }

  const reserved = reserve(
    {
      kind: input.kind,
      itemId: input.itemId,
      instanceId: input.instanceId,
      root: input.root,
      ...(input.paneId !== undefined ? { paneId: input.paneId } : {}),
    },
    ledgerOptions,
  );
  if (!reserved.ok) {
    // The reservation could not be recorded — the host's in-flight work can no
    // longer be proven within budget, so fail closed.
    return {
      admitted: false,
      live: count.live,
      max: effectiveMax,
      reason: HOST_BUDGET_UNKNOWN_REFUSAL,
      ...reliefEvidence,
    };
  }
  // The union figure (WL-0MWFJDD8R005F5BV) AND the release identity
  // (WL-0MWFJD5T4003OM91) belong on the same verdict. `capped` stays absent
  // so a capped admission keeps its pre-generalisation shape.
  return {
    admitted: true,
    live: count.live,
    max: effectiveMax,
    ...(reserved.entry.attemptId !== undefined ? { attemptId: reserved.entry.attemptId } : {}),
    ...reliefEvidence,
  };
}

/**
 * Confirm a reserved entry with the spawned pane's id.
 *
 * For the implement tier, counted = a pane id in the live pane list
 * (pane-derived freshness since WL-0MW9VQ08W000SN63 — a live pane counts
 * regardless of heartbeat age; a reserved-but-unspawned entry is invisible to
 * admission until the pane id is known). The audit tier counts a fresh entry
 * regardless (the marker semantics), so the confirmation only records the
 * pane id for observability. Best-effort: a failing seam never affects the
 * dispatch, and the release-by-pane-id on pane close (or the stale reap)
 * remains the backstop.
 *
 * The confirmation is keyed on (itemId, kind) and keeps the reservation's
 * attempt token, so it can only ever annotate the caller's own entry — it never
 * overwrites a different tier's or a different attempt's entry
 * (WL-0MWFJD5T4003OM91).
 */
export function confirmHostDispatch(
  input: HostBudgetAdmissionInput,
  opts: HostBudgetOptions = {},
): boolean {
  return reserve(
    {
      kind: input.kind,
      itemId: input.itemId,
      instanceId: input.instanceId,
      root: input.root,
      ...(input.paneId !== undefined ? { paneId: input.paneId } : {}),
      // Distinguished in the audit trail from the first reservation, so an RCA
      // can see when the pane id was written back (WL-0MWFJDGXQ001OXP8).
      op: 'confirm',
    },
    opts,
  ).ok;
}

/**
 * Release a dispatch's reservation (pane close, abort path, failed claim
 * rollback) by FULL IDENTITY.
 *
 * Idempotent and best-effort: never throws, and a missing entry is a successful
 * no-op, so every release path may call it unconditionally. The identity is the
 * entry key (`itemId` + optional `kind`) plus the attempt token from admission
 * or the confirmed pane id — a caller that proves neither is refused, and one
 * that proves a different identity leaves the entry alone
 * (WL-0MWFJD5T4003OM91).
 *
 * `opts.reason` / `opts.actor` are forwarded to the audit trail, so a deletion
 * records WHY it happened (`anchor-unavailable`, `pane-close`, …) and who did
 * it — the attribution the 2026-11-13 RCA lacked (WL-0MWFJDGXQ001OXP8).
 */
export function releaseHostDispatch(
  identity: HostBudgetReleaseInput,
  opts: HostBudgetOptions = {},
): boolean {
  try {
    return release(identity, opts).ok;
  } catch {
    return false;
  }
}
