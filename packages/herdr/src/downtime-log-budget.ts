/**
 * packages/herdr/src/downtime-log-budget.ts — host-wide dispatch-budget
 * refusal vocabulary (WL-0MVGKHFT4003X6JW, split out of `downtime-log.ts`).
 *
 * Single responsibility: the **tokens and evidence shape** the decision log
 * uses to record a machine-scoped budget refusal, plus the guard that
 * recognises them. A pure leaf module — it imports nothing, so both the
 * decision-log writers and `host-dispatch-budget.admission.ts` can depend on
 * it without risking a cycle.
 *
 * Extracted verbatim from `downtime-log.ts`; behaviour is unchanged.
 */

/**
 * Host-wide dispatch-budget refusal tokens (WL-0MVXY0ZYW009NEJD F5, parent
 * WL-0MVXWQFGV000D2AB).
 *
 * The decision log is the VOCABULARY OF RECORD for the machine-scoped budget
 * (F1 ledger, admission F3/F2): the admission module imports these constants
 * instead of spelling its own strings, so the decision entry, the header token
 * (`decisionHeaderToken`) and the stderr skip line can never drift into a
 * second spelling of the same refusal.
 *
 *  - `host-budget-<kind>` — the kind is at/over its configured cap (or the
 *    kind is disabled with a `0` cap). One token per capped kind
 *    (WL-0MWF34932000SNTX F2): `host-budget-implement`, `host-budget-audit`,
 *    `host-budget-plan`, `host-budget-intake`, `host-budget-risk-effort`.
 *    The retired marker's saturated token was DELETED by the removal slice
 *    (WL-0MWF34IEP00221NU): the audit tier reports `host-budget-audit` at
 *    every cap, including the `maxAudit: 1` default;
 *  - `host-budget-unknown` — the ledger could not be trusted (lock contention
 *    or an I/O failure); the dispatcher failed closed;
 *  - `host-budget-corrupt` — the ledger EXISTS but cannot be read as a valid
 *    document. The tick fails closed, the bytes are left untouched and an
 *    operator repair (`host-dispatch-budget.repair.ts`) is the recovery
 *    (WL-0MWFJD8ZO000J1R8). An admission read never repairs.
 */
export const HOST_BUDGET_IMPLEMENT_REASON = 'host-budget-implement';
/** Audit-tier counterpart of {@link HOST_BUDGET_IMPLEMENT_REASON}. */
export const HOST_BUDGET_AUDIT_REASON = 'host-budget-audit';
/** Plan-tier counterpart of {@link HOST_BUDGET_IMPLEMENT_REASON}. */
export const HOST_BUDGET_PLAN_REASON = 'host-budget-plan';
/** Intake-tier counterpart of {@link HOST_BUDGET_IMPLEMENT_REASON}. */
export const HOST_BUDGET_INTAKE_REASON = 'host-budget-intake';
/** Risk-effort-tier counterpart of {@link HOST_BUDGET_IMPLEMENT_REASON}. */
export const HOST_BUDGET_RISK_EFFORT_REASON = 'host-budget-risk-effort';
/** The ledger could not be trusted (fail closed). */
export const HOST_BUDGET_UNKNOWN_REASON = 'host-budget-unknown';

/**
 * Header/decision token for a relief-raised budget cap (WL-0MWTAD9NV000IVK5
 * AC9). NOT a refusal token: it marks evidence (`budgetRelief`) that a
 * model-blocked pane raised a kind's cap to 2x, so a reader can tell a
 * `n/effectiveCap` header from a `n/configuredCap` one.
 */
export const BUDGET_RELIEF_DECISION_TOKEN = 'budget-relief';

/**
 * The per-kind budget refusal tokens (WL-0MWF34932000SNTX F2).
 *
 * One map so admission can name a kind's cap refusal without a two-kind
 * switch: a capped kind refuses with `host-budget-<kind>`, and an uncapped
 * kind can never produce one.
 */
export const HOST_BUDGET_KIND_REASONS = {
  implement: HOST_BUDGET_IMPLEMENT_REASON,
  audit: HOST_BUDGET_AUDIT_REASON,
  plan: HOST_BUDGET_PLAN_REASON,
  intake: HOST_BUDGET_INTAKE_REASON,
  'risk-effort': HOST_BUDGET_RISK_EFFORT_REASON,
} as const;

/** The dispatch kinds the budget covers, as a value union. */
export type HostBudgetReasonKind = keyof typeof HOST_BUDGET_KIND_REASONS;

/** The `host-budget-<kind>` refusal token for one budget kind. */
export type HostBudgetKindReason =
  (typeof HOST_BUDGET_KIND_REASONS)[HostBudgetReasonKind];

/**
 * The ledger exists but cannot be trusted (corrupt/unreadable bytes). Fail
 * closed, leave the bytes alone, and name the damage so the operator knows a
 * repair is what is needed (WL-0MWFJD8ZO000J1R8).
 */
export const HOST_BUDGET_CORRUPT_REASON = 'host-budget-corrupt';

/** Every host-budget decision reason, in the order they are documented. */
export const HOST_BUDGET_DECISION_REASONS = [
  HOST_BUDGET_IMPLEMENT_REASON,
  HOST_BUDGET_AUDIT_REASON,
  HOST_BUDGET_PLAN_REASON,
  HOST_BUDGET_INTAKE_REASON,
  HOST_BUDGET_RISK_EFFORT_REASON,
  HOST_BUDGET_UNKNOWN_REASON,
  HOST_BUDGET_CORRUPT_REASON,
] as const;

/** One of the host-budget refusal tokens. */
export type HostBudgetDecisionReason = (typeof HOST_BUDGET_DECISION_REASONS)[number];

/**
 * True when `reason` is a host-budget refusal token.
 *
 * Used by the dispatcher to decide whether a no-dispatch outcome is a budget
 * refusal (emit the `Downtime … tier skipped: <reason>` stderr line, attach
 * the `budget` evidence) and by the starvation tracker's feeder to keep an
 * operator-imposed budget stop OUT of the capacity-starvation episode
 * (WL-0MVXY0ZYW009NEJD AC6).
 */
export function isHostBudgetDecisionReason(
  reason: unknown,
): reason is HostBudgetDecisionReason {
  return (
    typeof reason === 'string' &&
    (HOST_BUDGET_DECISION_REASONS as readonly string[]).includes(reason)
  );
}

/**
 * Host-budget evidence figure carried on a decision entry (F5 AC1): the
 * tier's observed in-flight count and the cap it was compared against.
 *
 * The same `{ live, max }` shape the dispatcher's dispatch outcome reports, so
 * the decision log, the stderr skip line and the worklist counter quote one
 * set of numbers.
 */
export interface HostBudgetEvidence {
  live: number;
  max: number;
}

// ── Proxy-derived audit budget (WL-0MWAMSK9H005BOHD) ──────────────────

/**
 * Decision token marking a PROXY/LOCAL disagreement about audit capacity
 * (parent AC2, WL-0MWAMSK9H005BOHD).
 *
 * The proxy's verdict is authoritative for the audit tier; the local
 * `dispatch-budget.json` ledger is observability-only. When the two views
 * disagree (the proxy admits while the local fresh audit count is at/over
 * `maxAudit`, or the proxy refuses while the local count is below it) ONE
 * decision entry is written with both sides' evidence so a release decision
 * has an evidence trail. The entry never changes the admission answer.
 */
export const AUDIT_BUDGET_DIVERGENCE_REASON = 'audit-budget-divergence';

/**
 * Decision token marking the ONE-RELEASE legacy audit-budget path
 * (`HERDR_AUDIT_LOCAL_BUDGET=1`, parent AC3). The legacy path restores the
 * per-host `budget.json` `maxAudit` + local-ledger decision and never consults
 * the proxy; the warning entry makes a host still running it visible in the
 * log so it can be removed after the release.
 */
export const AUDIT_BUDGET_LEGACY_REASON = 'audit-budget-legacy';

/**
 * Decision token marking a leaked audit lease that could NOT be healed and was
 * therefore ESCALATED (WL-0MX1V0QWV001ZOMY, parent WL-0MX1QOWNX003CO98 AC3).
 *
 * Distinct from {@link AUDIT_BUDGET_DIVERGENCE_REASON} (the evidence entry that
 * reports the disagreement) and from the shared `audit-budget-saturated`
 * refusal token (which a genuinely busy proxy also produces): an operator can
 * tell "the audit tier is stuck on a leaked proxy slot herdr could not clear"
 * from "the proxy is genuinely busy". Emitted at most ONCE per leak episode,
 * after the bounded self-heal failed or the wire contract could not identify a
 * releasable lease. The proxy stays authoritative — escalation never admits a
 * dispatch.
 */
export const AUDIT_BUDGET_LEAK_ESCALATED_REASON = 'audit-budget-leak-escalated';

/**
 * Decision token marking a leaked audit lease the bounded self-heal RECOVERED
 * (WL-0MX1V0QWV001ZOMY, parent WL-0MX1QOWNX003CO98 AC2) — the recovery
 * counterpart of {@link AUDIT_BUDGET_LEAK_ESCALATED_REASON}. Emitted at most
 * ONCE per episode, after the stale lease was released (or confirmed already
 * gone) via the shared `DELETE /llama/local/audit/lease/{session_id}` verb.
 */
export const AUDIT_BUDGET_LEAK_HEALED_REASON = 'audit-budget-leak-healed';

/**
 * Additive evidence carried on a leak self-heal/escalation entry
 * (WL-0MX1V0QWV001ZOMY AC2/AC3): the work-item ids derived from the stuck
 * lease's `herdr-audit-<itemId>` session discipline, and — on an escalation —
 * the machine-readable reason the heal could not proceed. The proxy's own
 * `audit-budget-divergence` entry is untouched; this rides on the distinct
 * `audit-budget-leak-healed` / `audit-budget-leak-escalated` operation.
 */
export interface AuditLeakHealEvidence {
  /** The work-item ids the released/blocked lease(s) belong to (may be empty). */
  itemIds: string[];
  /** Why the heal escalated; absent on a successful heal. */
  detail?: string;
}

/** The proxy's side of a divergence: its verdict and the evidence behind it. */
export interface AuditBudgetProxyEvidence {
  /** Live audit leases the proxy reported. */
  live: number;
  /** The proxy's audit cap. */
  cap: number;
  /** The proxy's own availability verdict. */
  available: boolean;
}

/** The local ledger's side of a divergence: the observability-only view. */
export interface AuditBudgetLocalEvidence {
  /** Live audit entries the local ledger holds (see `source` for the rule). */
  live: number;
  /** The local `budget.json` `maxAudit` cap. */
  maxAudit: number;
  /**
   * Which counting rule produced `live` (WL-0MXMH6G3N008JNCU) — the evidence
   * is self-describing, so an operator reading the log knows whether the figure
   * came from a pane-aware read or from the fallback freshness rule.
   *
   *  - `pane-aware` — a TRUSTED live-pane projection was supplied and a
   *    confirmed audit entry was counted by pane liveness, so a multi-hour
   *    audit with a live pane is not reported as `live: 0`;
   *  - `freshness` — no pane projection was available (a failed `herdr pane
   *    list` is UNKNOWN, never "no panes", WL-0MW9VQX5T001GCUP) and the 2 h
   *    freshness rule produced the figure.
   *
   * Optional and additive: evidence a caller constructs itself (or that was
   * written before this field existed) keeps the exact pre-existing shape.
   */
  source?: 'pane-aware' | 'freshness';
}

/**
 * Leaked-audit-slot evidence (WL-0MX1V0KT00086GWB AC1, parent
 * WL-0MX1QOWNX003CO98) — ADDITIVE to {@link AuditBudgetDivergence}.
 *
 * A divergence alone cannot tell a genuinely busy proxy from a leaked lease:
 * both show `proxy.live > 0` with an empty local ledger. This evidence is
 * present only once the disagreement has PERSISTED for the documented grace
 * window (`DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS`), and it names what the
 * proxy believed was live so a human (or the bounded self-heal) can act:
 *
 *  - `proxyLive` — the proxy's live audit count at the confirming observation;
 *  - `localObservedAt` — when the local ledger was observed with zero live
 *    audits (epoch ms). The local ledger exposes no sweep timestamp today, so
 *    this is the admission observation time (documented deviation);
 *  - `leaseIds` — the lease ids the proxy served as live (open vocabulary;
 *    the detector never branches on the value);
 *  - `itemIds` — the work-item ids derived from the `herdr-audit-<itemId>`
 *    session discipline, so an operator can match a stuck lease to a work
 *    item. An id that does not follow the discipline yields no item id;
 *  - `persistedMs` — how long the disagreement had persisted;
 *  - `graceWindowMs` — the window that had to elapse first, so the evidence
 *    is self-describing even when the env override tuned it.
 *
 * Every field is additive evidence: nothing here changes the admission answer
 * (the proxy remains authoritative — AC4).
 */
export interface AuditBudgetLeakEvidence {
  proxyLive: number;
  localObservedAt: number;
  leaseIds: string[];
  itemIds: string[];
  persistedMs: number;
  graceWindowMs: number;
}

/**
 * Both sides' evidence for one proxy/local audit-budget divergence.
 *
 * Recorded on a `kind: 'decision'` entry whose `reason` is
 * {@link AUDIT_BUDGET_DIVERGENCE_REASON}. The proxy is authoritative; this
 * shape is the evidence trail, never a gate.
 */
export interface AuditBudgetDivergence {
  proxy: AuditBudgetProxyEvidence;
  local: AuditBudgetLocalEvidence;
  /**
   * Present ONLY when the divergence outlived the grace window
   * (WL-0MX1V0KT00086GWB AC1). Optional and additive: an entry written before
   * the detector existed keeps its exact shape, and a reader that does not
   * know the field still sees the divergence it already understood.
   */
  leak?: AuditBudgetLeakEvidence;
}

// ── Audit-lease renewal lifecycle (WL-0MXMH5P790053EKZ AC5) ────────────

/**
 * Decision token: a live audit's proxy lease was RENEWED this pass
 * (WL-0MXMH5P790053EKZ AC1, parent WL-0MXM21EC800532WG AC6).
 *
 * The lease lifecycle is the second family of audit-budget evidence beside the
 * divergence/leak tokens above: `audit-lease-renewed` says the dispatcher kept
 * an already-held lease alive, so an operator can tell "the lease is being
 * refreshed" from "the proxy granted a new admission". Emitted at most once per
 * renew, rate-limited by the decision log's own minimum interval.
 */
export const AUDIT_LEASE_RENEWED_REASON = 'audit-lease-renewed';
/**
 * Decision token: a renew attempt FAILED (WL-0MXMH5P790053EKZ AC1/AC6).
 *
 * Evidence only: the audit keeps running (a failed renew is never a release and
 * never a pane action) and the failing exchange rides along as `detail` —
 * `unreachable`, `timeout`, `http-404` or `bad-body`, the vocabulary
 * {@link AuditLeaseRenewFailureEvidence} fixes.
 */
export const AUDIT_LEASE_RENEW_FAILED_REASON = 'audit-lease-renew-failed';
/**
 * Decision token: one audit episode exceeded its renewal BOUND
 * (WL-0MXMH5P790053EKZ AC4).
 *
 * Escalation, not release: the parent constraint "never release a
 * genuinely-held lease" stands, so a wedged-but-alive audit keeps its lease and
 * is made operator-visible instead. Emitted once per episode.
 */
export const AUDIT_LEASE_RENEWAL_BOUNDED_REASON = 'audit-lease-renewal-bounded';
/**
 * Decision token: a renew answered `404` — the lease is LOST (WL-0MXMH5P790053EKZ
 * AC1). The proxy no longer holds the session, so the renewal state is reset and
 * the next pass re-acquires; the token makes that lapse explainable from the
 * log alone.
 */
export const AUDIT_LEASE_LAPSE_OBSERVED_REASON = 'audit-lease-lapse-observed';

/** Every audit-lease lifecycle token, in documentation order. */
export const AUDIT_LEASE_LIFECYCLE_REASONS = [
  AUDIT_LEASE_RENEWED_REASON,
  AUDIT_LEASE_RENEW_FAILED_REASON,
  AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
  AUDIT_LEASE_LAPSE_OBSERVED_REASON,
] as const;

/** One of the audit-lease lifecycle tokens. */
export type AuditLeaseLifecycleReason = (typeof AUDIT_LEASE_LIFECYCLE_REASONS)[number];

/**
 * True when `reason` is an audit-lease lifecycle token.
 *
 * The lease-lifecycle counterpart of {@link isHostBudgetDecisionReason}: used by
 * the decision-log readers to pick the lease-lifecycle entries out of the mixed
 * decision stream without re-spelling the tokens.
 */
export function isAuditLeaseLifecycleReason(
  reason: unknown,
): reason is AuditLeaseLifecycleReason {
  return (
    typeof reason === 'string' &&
    (AUDIT_LEASE_LIFECYCLE_REASONS as readonly string[]).includes(reason)
  );
}

/**
 * Why one renew attempt failed, as the decision log names it
 * (WL-0MXMH5P790053EKZ AC2/AC6).
 *
 * Produced by `classifyAuditLeaseRenewFailure` in
 * `downtime-worker.audit-lease.ts`: the mapping lives there (beside the renew
 * verb and its outcome type), the vocabulary lives here so a log reader can
 * recognise every arm without importing the wire client.
 */
export type AuditLeaseRenewFailureEvidence =
  | 'unreachable'
  | 'timeout'
  | 'http-404'
  | 'bad-body'
  | `http-${number}`;

/**
 * The four audit-lease lifecycle decision events
 * (WL-0MXMH5P790053EKZ AC5).
 *
 * A discriminated union over `event` whose `reason` is the matching exported
 * token, so the renewal pass (WL-0MXMH5WB10025E19) can append a decision entry
 * from a typed value and no caller can invent a fifth spelling. No schema or
 * file-format change: these are ordinary `kind: 'decision'` entries carrying a
 * named reason, exactly like the divergence/leak evidence above.
 */
export type AuditLeaseLifecycleLogEvent =
  | {
      event: 'renewed';
      reason: typeof AUDIT_LEASE_RENEWED_REASON;
      /** The work item whose lease was renewed. */
      itemId: string;
      /** The live pane the audit is still running in. */
      paneId: string;
      /** The dispatch's severity label, echoed from the decision input. */
      severity?: string;
      /** When the next renewal becomes due (epoch ms). */
      nextDueAt: number;
      /** Renewals already performed in this episode, after this one. */
      renewCount: number;
    }
  | {
      event: 'renew-failed';
      reason: typeof AUDIT_LEASE_RENEW_FAILED_REASON;
      itemId: string;
      paneId: string;
      /** The failing exchange, from {@link AuditLeaseRenewFailureEvidence}. */
      detail: AuditLeaseRenewFailureEvidence;
    }
  | {
      event: 'renewal-bounded';
      reason: typeof AUDIT_LEASE_RENEWAL_BOUNDED_REASON;
      itemId: string;
      paneId: string;
      /** Renewals performed in this episode when the bound was crossed. */
      renewCount: number;
      /** The bound that was crossed. */
      renewBound: number;
    }
  | {
      event: 'lapse-observed';
      reason: typeof AUDIT_LEASE_LAPSE_OBSERVED_REASON;
      itemId: string;
      paneId: string;
      /** When the lapsed lease was observed (epoch ms). */
      observedAt: number;
    };
