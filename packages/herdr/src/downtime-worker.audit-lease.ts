/**
 * packages/herdr/src/downtime-worker.audit-lease.ts — the bounded
 * audit-lease client (WL-0MWFJH3NW006F5GN).
 *
 * Single responsibility: ONE bounded proxy call per verb — `acquire`, `renew`
 * and `release` — each resolved as a TYPED outcome. The counterpart of
 * `createAuditAvailabilityClient` (`downtime-worker.audit-availability.ts`):
 * the availability GET is a point-in-time OBSERVATION that can never arbitrate
 * a cross-host race, while the lease protocol is the proxy's ATOMIC arbiter
 * for the shared audit budget. Herdr's audit admission holds a lease before a
 * dispatch may proceed, maps refusals to the shared tokens, and releases on
 * every terminal path.
 *
 * ## The protocol (LP-0MW95FYMH006XYNK, shipped)
 *
 * ```
 * POST   {proxyUrl}/llama/local/audit/lease          -> 200 acquired/renewed
 *        { "session_id": "<session>" }                 429 { "reason":
 *           "audit-budget-saturated", "retry_after_s": <secs> } when a
 *          DIFFERENT session holds the budget
 *                                                      503 { "reason":
 *           "audit-budget-unavailable" } on a registry failure
 * POST   {proxyUrl}/llama/local/audit/lease/renew    -> 200 extended, 404 foreign/expired
 * DELETE {proxyUrl}/llama/local/audit/lease/{session_id} -> 200 released, 404 already gone
 * ```
 *
 * Session discipline: the session id is DERIVED from the dispatched
 * pane/item (`auditLeaseSessionId`), so it is stable for the lifetime of one
 * dispatch attempt — a retry of the same item ACQUIRES-AND-RENEWS the same
 * session instead of competing against itself, and every abort path can
 * re-derive the id from the item without threading state (the pane-close
 * release and the claim-pipeline release both do exactly that).
 *
 * ## Status-driven verdicts vs the availability read's fail-closed parser
 *
 * The availability GET carries the answer in the BODY (`available` never
 * derived locally), so its parser fails closed on a partial payload. The
 * lease protocol carries the answer in the STATUS (200 = held / renewed /
 * released, 429 = saturated, 503 = registry failure, 404 = absent): the body
 * is evidence only. A 2xx body that does not parse therefore does NOT flip a
 * grant into `unparsable` — a `200` on acquire IS the reservation, and
 * failing closed on a granted-but-odd body would leak a lease herdr never
 * releases. Expiry, when the body serves it, is read through the same
 * tolerant alias normaliser as the availability lease parser and pinned in
 * captured payloads.
 *
 * ## Trust rules
 *
 * The client never throws and never invents capacity. Non-2xx statuses are
 * classified before any body work: `404` -> `endpoint-absent` (acquire) or
 * `not-found` (renew/release), `429` -> `saturated` with the bounded
 * `retry_after_s` honoured as the refusal cooldown, `503` -> `unavailable`
 * (registry failure, distinct from the local fail-closed token), every other
 * status -> `unreachable/http-<status>`. A transport error fails close as
 * `unreachable/timeout|network`. Every arm is usable downstream without
 * further parsing — the audit admission (WL-0MWFJH3NW006F5GN) maps `ok` to
 * admit and every other arm to a named refusal.
 *
 * Layering: imports `./downtime-worker.constants.js`,
 * `./downtime-worker.audit-availability.contract.js` (the shared budget
 * vocabulary), `./downtime-log-budget.js` (the renewal lifecycle
 * vocabulary — a pure leaf module) and `./downtime-worker.poller.js` (the
 * shared poll timeout) only — never the barrel, so no runtime cycle can form.
 *
 * ## Renewal decision (WL-0MXMH5P790053EKZ)
 *
 * `decideAuditLeaseRenewal` is the PURE policy half of the same module: given
 * the clock, the lease numbers and the caller's trusted live-pane projection it
 * answers `renew` / `skip` / `escalate`. It performs no I/O, never throws and
 * never expresses a release — renewing a genuinely-held lease is the only
 * action it can authorise. `classifyAuditLeaseRenewFailure` maps a failed
 * {@link AuditLeaseRenewOutcome} to the decision log's failure evidence.
 */

import {
  AUDIT_BUDGET_SATURATED_REASON,
  AUDIT_BUDGET_UNAVAILABLE_REASON,
} from './downtime-worker.audit-availability.contract.js';
import { AUDIT_LEASE_PATH, AUDIT_LEASE_RENEW_PATH } from './downtime-worker.constants.js';
import type { AuditLeaseRenewFailureEvidence } from './downtime-log-budget.js';
import { DEFAULT_DOWNTIME_POLL_TIMEOUT_MS } from './downtime-worker.poller.js';

// ── Session id discipline ─────────────────────────────────────────────

/**
 * Session-id prefix for a herdr-held audit lease
 * (WL-0MX1V0KT00086GWB): the inverse of {@link auditLeaseSessionId}, so the
 * leaked-slot detector can derive the work-item id from a lease the proxy
 * serves without duplicating the spelling.
 */
export const AUDIT_LEASE_SESSION_PREFIX = 'herdr-audit-';

/**
 * Derive the audit-lease session id from the dispatched pane/item.
 *
 * Stable for one dispatch attempt (and across retries of the same item): a
 * re-dispatch ACQUIRES-AND-RENEWS the prior session instead of competing with
 * it, and every release path — claim-pipeline abort and pane-close — can
 * re-derive the session id from the item id without threading state
 * (WL-0MWFJH3NW006F5GN AC1).
 */
export function auditLeaseSessionId(itemId: string): string {
  return `${AUDIT_LEASE_SESSION_PREFIX}${itemId}`;
}

// ── Wire types ────────────────────────────────────────────────────────

/**
 * A held audit lease. `expiresAt` is the proxy's served expiry (epoch ms)
 * when the 2xx body carries one — read through the tolerant normaliser; the
 * 200 status itself is the reservation, so an absent/unparseable expiry never
 * degrades a held lease.
 */
export interface AuditLease {
  /** The session id the lease is keyed to (echoed when the body serves one). */
  sessionId: string;
  /** Absolute lease expiry as epoch milliseconds, when the proxy serves it. */
  expiresAt?: number;
}

/**
 * The outcome of one bounded `POST /llama/local/audit/lease` (acquire), the
 * admission gate's only usable acceptance:
 *
 *   - `ok` — the proxy granted or renewed the caller's session (200);
 *   - `saturated` — a DIFFERENT session holds the budget (429); carries the
 *     proxy's `retry_after_s` as the refusal cooldown;
 *   - `unavailable` — the proxy's registry failed (503, `audit-budget-
 *     unavailable`);
 *   - `endpoint-absent` — the proxy predates the endpoint (404, rollout
 *     state);
 *   - `unreachable` — transport fault / unusable status (`timeout` /
 *     `network` / `http-<status>`);
 *   - `unparsable` — reserved for future body-driven arms; the acquire is
 *     status-driven, so a 2xx body never lands here today.
 *
 * Every non-`ok` arm stands alone as the admission refusal evidence.
 */
export type AuditLeaseAcquireOutcome =
  | { status: 'ok'; lease: AuditLease }
  | { status: 'saturated'; reason: typeof AUDIT_BUDGET_SATURATED_REASON; retryAfterS?: number }
  | { status: 'unavailable'; reason: typeof AUDIT_BUDGET_UNAVAILABLE_REASON }
  | { status: 'endpoint-absent'; reason: 'http-404' }
  | { status: 'unreachable'; reason: 'timeout' | 'network' | `http-${number}` }
  | { status: 'unparsable'; reason: 'bad-body' };

/**
 * The outcome of one bounded `POST /llama/local/audit/lease/renew`:
 *
 *   - `ok` — the caller's own session was extended (200);
 *   - `not-found` — a foreign or already-expired session (404; renewing a
 *     foreign lease must never look like success);
 *   - `unreachable` / `unparsable` — as {@link AuditLeaseAcquireOutcome}.
 */
export type AuditLeaseRenewOutcome =
  | { status: 'ok'; lease: AuditLease }
  | { status: 'not-found'; reason: 'http-404' }
  | { status: 'unreachable'; reason: 'timeout' | 'network' | `http-${number}` }
  | { status: 'unparsable'; reason: 'bad-body' };

/**
 * The outcome of one bounded `DELETE /llama/local/audit/lease/{session_id}`:
 *
 *   - `ok` — the lease was released, or was already gone (200; idempotent),
 *   - `not-found` — the session is absent (404; a successful no-op),
 *   - `unreachable` / `unparsable` — as {@link AuditLeaseAcquireOutcome}.
 *
 * Every terminal dispatch path calls release unconditionally; the idempotent
 * `ok`/`not-found` arms make an unheld session a non-event.
 */
export type AuditLeaseReleaseOutcome =
  | { status: 'ok' }
  | { status: 'not-found'; reason: 'http-404' }
  | { status: 'unreachable'; reason: 'timeout' | 'network' | `http-${number}` }
  | { status: 'unparsable'; reason: 'bad-body' };

/**
 * Injectable fetch boundary for the lease client (mirrors
 * {@link AuditAvailabilityFetcher}, widened to the verbs the lease protocol
 * needs — `POST` with a JSON body and `DELETE`). Narrow enough that tests can
 * stub it with a plain object.
 */
export type AuditLeaseFetcher = (
  url: string,
  init: {
    method: 'POST' | 'DELETE';
    headers: Record<string, string>;
    body?: string;
    signal?: unknown;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/**
 * The audit-lease client: one call per verb, each bounded and resolved as a
 * typed outcome. NEVER throws — a broken or absent proxy endpoint is always
 * reported as a typed arm, so a dispatch tick cannot crash on it.
 */
export interface AuditLeaseClient {
  /** `POST {proxyUrl}{AUDIT_LEASE_PATH}` for `sessionId` (idempotent renew of the same session). */
  acquire(sessionId: string): Promise<AuditLeaseAcquireOutcome>;
  /** `POST {proxyUrl}{AUDIT_LEASE_RENEW_PATH}` for `sessionId`. */
  renew(sessionId: string): Promise<AuditLeaseRenewOutcome>;
  /** `DELETE {proxyUrl}{AUDIT_LEASE_PATH}/{sessionId}` (idempotent). */
  release(sessionId: string): Promise<AuditLeaseReleaseOutcome>;
}

/**
 * Default audit-lease renewal cadence (WL-0MXMH5P790053EKZ AC2): ten minutes,
 * used when the proxy serves no lease expiry and the caller passes no
 * override. At the shipped 1 h proxy TTL that is six renewals per hour per
 * live audit — negligible against the audit's own model traffic.
 */
export const DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS = 10 * 60_000;
/**
 * Defensive floor for the renewal interval (WL-0MXMH5P790053EKZ AC2): a
 * renewal can never be requested more often than once a minute, whatever the
 * caller or a future setting asks for, so a misconfigured cadence cannot turn
 * the sweep into a proxy hammer.
 */
export const AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS = 60_000;
/**
 * Default renewal-count bound for one audit episode
 * (WL-0MXMH5P790053EKZ AC4): 144 renewals, i.e. 24 h at the ten-minute
 * default cadence. Exceeding it does not release anything — the decision
 * escalates as EVIDENCE (`audit-lease-renewal-bounded`) so a wedged-but-alive
 * pane is operator-visible while its lease keeps being renewed.
 */
export const DEFAULT_AUDIT_LEASE_RENEWAL_BOUND = 144;

// ── Renewal decision (WL-0MXMH5P790053EKZ AC1–AC4) ────────────────────

/**
 * The renewal state of ONE audit EPISODE (one ledger entry's lifetime) —
 * WL-0MXMH5WB10025E19 AC3/AC5.
 *
 * The decision helper is pure; this is the small amount of state its caller
 * (`downtime-worker.audit-lease-renew.ts`) must remember across passes: the
 * episode renewal count (bounded evidence) and a lost-lease marker so a `404`
 * lapse re-acquires on the next pass instead of assuming the lease is held.
 * Everything else is re-derived from the ledger entry and the live-pane
 * projection each pass, so a closed pane needs no bookkeeping.
 */
export interface AuditLeaseRenewEpisode {
  /** Renewals (including re-acquisitions) performed in this episode. */
  renewCount: number;
  /** When this episode last held a lease (epoch ms). */
  lastRenewAt?: number;
  /** A renew answered `404`: the lease is LOST; the next pass re-acquires. */
  leaseLost: boolean;
  /** The `audit-lease-renewal-bounded` evidence was already emitted (AC5). */
  boundedEmitted: boolean;
}

/**
 * The policy inputs of one renewal decision. Everything the decision needs is
 * handed in — there is no clock read, no ledger read and no proxy call, so the
 * caller owns both the projection and the `now` the sweep observed.
 *
 * A partial projection is a first-class input, not an error: an absent
 * `leaseExpiresAt`/`lastRenewAt` (no lease evidence yet), an absent
 * `livePaneIds` (the projection could not be trusted) and an unknown `paneId`
 * each resolve a typed arm instead of throwing.
 */
export interface AuditLeaseRenewalInput {
  /** The work item whose audit lease this decision is about. */
  itemId?: string;
  /** The pane the audit was dispatched into; unknown ⇒ never renewed (AC3). */
  paneId?: string | undefined;
  /**
   * The dispatch's severity label, echoed as EVIDENCE only (the helper never
   * branches on it), so the decision log can quote it beside the outcome.
   */
  severity?: string;
  /** The instant the sweep observed (epoch ms) — injected, never read here. */
  now?: number;
  /** When this episode last renewed (epoch ms), when the caller tracks it. */
  lastRenewAt?: number | undefined;
  /** The proxy-served lease expiry (epoch ms), when it served one. */
  leaseExpiresAt?: number | undefined;
  /** Renewals already performed in this episode. */
  renewCount?: number;
  /** The proxy's lease TTL (epoch ms), when known — drives the due margin. */
  ttlMs?: number;
  /** Cadence to use when no expiry is served; floored at 60 s (AC2). */
  intervalMs?: number;
  /** Episode renewal bound; defaults to {@link DEFAULT_AUDIT_LEASE_RENEWAL_BOUND}. */
  renewBound?: number;
  /**
   * The caller's TRUSTED live-pane projection: a `Set` or an array of pane ids.
   * Absent, non-collection or a set without `paneId` ⇒ `pane-not-live`
   * (fail closed, AC3).
   */
  livePaneIds?: ReadonlySet<string> | readonly string[] | null;
}

/** Why a decision declined to renew. */
export type AuditLeaseSkipReason = 'pane-not-live' | 'not-due' | 'no-lease';

/** Evidence echoed on every arm so the decision log can explain the tick. */
interface AuditLeaseRenewalEvidence {
  /** The work item the decision is about, when it was usable. */
  itemId?: string;
  /** The pane the decision is about, when the projection named one. */
  paneId?: string;
  /** The dispatch's severity label, echoed through from the input. */
  severity?: string;
}

/**
 * Exactly one outcome of one renewal decision (AC1):
 *
 *  - `renew` — the lease is held, its pane is live and renewal is due; carries
 *    the item-derived session id and the next-due instant;
 *  - `skip` — nothing to do, with a named reason (`pane-not-live`, `not-due`,
 *    `no-lease`);
 *  - `escalate` — the episode crossed its renewal bound; EVIDENCE ONLY. There is
 *    deliberately no release arm: a genuinely-held lease is never released by
 *    this policy (AC4).
 */
export type AuditLeaseRenewalDecision =
  | ({
      action: 'renew';
      /** `herdr-audit-<itemId>` — the session id this attempt renews. */
      sessionId: string;
      /** When the sweep should next consider renewing (epoch ms). */
      nextDueAt: number;
    } & AuditLeaseRenewalEvidence)
  | ({
      action: 'skip';
      reason: AuditLeaseSkipReason;
      /** For `not-due`: the instant the renewal becomes due (epoch ms). */
      nextDueAt?: number;
    } & AuditLeaseRenewalEvidence)
  | ({
      action: 'escalate';
      reason: 'renewal-bound-exceeded';
      /** Renewals already performed in this episode. */
      renewCount: number;
      /** The bound that was crossed. */
      renewBound: number;
    } & AuditLeaseRenewalEvidence);

/** A finite number, or `undefined` for anything unusable (`NaN`, strings, …). */
function usableNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** A positive finite number, or `undefined` (a zero/negative lease figure is not usable). */
function usablePositive(value: unknown): number | undefined {
  const parsed = usableNumber(value);
  return parsed !== undefined && parsed > 0 ? parsed : undefined;
}

/**
 * Normalise the caller's trusted pane projection: a `Set` as-is, an array of
 * pane-id strings as a set, and `undefined` for anything else — so a projection
 * the caller could not read is INDISTINGUISHABLE from an empty one (AC3).
 */
function trustedPaneIds(
  source: unknown,
): ReadonlySet<string> | undefined {
  if (source instanceof Set) {
    return new Set(
      [...(source as ReadonlySet<unknown>)].filter(
        (paneId): paneId is string => typeof paneId === 'string',
      ),
    );
  }
  if (Array.isArray(source)) {
    return new Set(source.filter((paneId): paneId is string => typeof paneId === 'string'));
  }
  return undefined;
}

/**
 * Decide whether a dispatched audit's proxy lease is renewed this pass
 * (WL-0MXMH5P790053EKZ AC1–AC4).
 *
 * Policy, in order — every step is a pure comparison:
 *
 *  1. **Liveness (AC3).** `paneId` must be present in the caller's trusted
 *     `livePaneIds`; an absent projection, an absent `paneId` or a pane that is
 *     not in the set is `pane-not-live`. Renewal can therefore never keep a
 *     closed audit's lease alive, however long the sweep runs.
 *  2. **Lease evidence (AC2).** Renewal is due historically:
 *     - a served `leaseExpiresAt` plus a usable `ttlMs` ⇒ due when the
 *       remaining life is within one third of the TTL
 *       (`leaseExpiresAt - now <= ttlMs / 3`);
 *     - otherwise `lastRenewAt` ⇒ due when `now >= lastRenewAt + interval`
 *       (default {@link DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS}, floored at
 *       {@link AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS});
 *     - an expiry with neither a TTL nor a renewal history ⇒ due AT expiry (the
 *       last instant before the proxy may reclaim it);
 *     - neither an expiry nor a renewal history ⇒ `no-lease`.
 *  3. **Bound (AC4).** `renewCount >= renewBound` (default
 *     {@link DEFAULT_AUDIT_LEASE_RENEWAL_BOUND}) escalates as evidence — the
 *     lease is still renewed by the caller; nothing is released.
 *  4. **Due?** Not yet due ⇒ `not-due`; due ⇒ `renew` with the item-derived
 *     session id and the next-due instant (two thirds of a fresh TTL, or one
 *     cadence interval when no TTL is known).
 *
 * Never throws: unusable numbers are treated as absent, a non-finite `now`
 * cannot prove renewal is due (fail closed as `not-due`), and an unusable
 * `itemId` identifies no lease (`no-lease`).
 */
export function decideAuditLeaseRenewal(
  input: AuditLeaseRenewalInput | null | undefined,
): AuditLeaseRenewalDecision {
  const raw = (input ?? {}) as AuditLeaseRenewalInput;
  const itemId =
    typeof raw.itemId === 'string' && raw.itemId.length > 0 ? raw.itemId : undefined;
  const paneId = typeof raw.paneId === 'string' && raw.paneId.length > 0 ? raw.paneId : undefined;
  const severity =
    typeof raw.severity === 'string' && raw.severity.length > 0 ? raw.severity : undefined;
  const evidence: AuditLeaseRenewalEvidence = {
    ...(itemId !== undefined ? { itemId } : {}),
    ...(paneId !== undefined ? { paneId } : {}),
    ...(severity !== undefined ? { severity } : {}),
  };

  // 1. Liveness first: a pane we cannot prove is live is never renewed.
  const livePaneIds = trustedPaneIds(raw.livePaneIds);
  if (paneId === undefined || livePaneIds === undefined || !livePaneIds.has(paneId)) {
    return { action: 'skip', reason: 'pane-not-live', ...evidence };
  }

  // No identifiable item ⇒ no identifiable session ⇒ nothing to renew.
  if (itemId === undefined) return { action: 'skip', reason: 'no-lease', ...evidence };

  const now = usableNumber(raw.now);
  if (now === undefined) return { action: 'skip', reason: 'not-due', ...evidence };

  const leaseExpiresAt = usablePositive(raw.leaseExpiresAt);
  const lastRenewAt = usableNumber(raw.lastRenewAt);
  const ttlMs = usablePositive(raw.ttlMs);
  const intervalMs = Math.max(
    AUDIT_LEASE_RENEW_INTERVAL_FLOOR_MS,
    usablePositive(raw.intervalMs) ?? DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
  );

  // 2. Lease evidence: where does the due instant come from?
  let dueAt: number;
  let nextDueAt: number;
  if (leaseExpiresAt !== undefined && ttlMs !== undefined) {
    // Renew inside the last third of the served TTL.
    dueAt = leaseExpiresAt - ttlMs / 3;
    nextDueAt = now + (ttlMs * 2) / 3;
  } else if (lastRenewAt !== undefined) {
    // No expiry served: fall back to the fixed cadence.
    dueAt = lastRenewAt + intervalMs;
    nextDueAt = now + intervalMs;
  } else if (leaseExpiresAt !== undefined) {
    // Expiry without a TTL or history: act at the last safe instant.
    dueAt = leaseExpiresAt;
    nextDueAt = now + intervalMs;
  } else {
    return { action: 'skip', reason: 'no-lease', ...evidence };
  }

  // 3. Bound: escalation is evidence, never a release.
  const renewBound =
    usablePositive(raw.renewBound) !== undefined
      ? Math.floor(usablePositive(raw.renewBound)!)
      : DEFAULT_AUDIT_LEASE_RENEWAL_BOUND;
  const renewCount = Math.max(0, Math.floor(usablePositive(raw.renewCount) ?? 0));
  if (renewCount >= renewBound) {
    return {
      action: 'escalate',
      reason: 'renewal-bound-exceeded',
      renewCount,
      renewBound,
      ...evidence,
    };
  }

  // 4. Due?
  if (now < dueAt) {
    return { action: 'skip', reason: 'not-due', nextDueAt: dueAt, ...evidence };
  }
  return {
    action: 'renew',
    sessionId: auditLeaseSessionId(itemId),
    nextDueAt: Math.round(nextDueAt),
    ...evidence,
  };
}

/**
 * Map a failed renew to the decision log's failure evidence
 * (WL-0MXMH5P790053EKZ AC2/AC6).
 *
 * The mapping lives HERE, beside the renew verb and its outcome type, so the
 * renewal pass never re-derives failure vocabulary from a status code:
 *
 *  - `not-found` (`http-404`) ⇒ `http-404` — the session is lost, which the
 *    caller must treat as a lapse;
 *  - `unreachable/timeout` ⇒ `timeout`; `unreachable/network` ⇒ `unreachable`;
 *    any other `http-<status>` ⇒ verbatim, so a 5xx is distinguishable;
 *  - `unparsable` ⇒ `bad-body`;
 *  - `ok` (nothing failed) ⇒ `undefined`;
 *  - anything unrecognised ⇒ `unreachable` (fail closed, still nameable).
 */
export function classifyAuditLeaseRenewFailure(
  outcome: unknown,
): AuditLeaseRenewFailureEvidence | undefined {
  const status = (outcome as { status?: unknown } | null | undefined)?.status;
  if (status === 'ok') return undefined;
  if (status === 'not-found') return 'http-404';
  if (status === 'unparsable') return 'bad-body';
  if (status === 'unreachable') {
    const reason = (outcome as { reason?: unknown }).reason;
    if (reason === 'timeout') return 'timeout';
    if (typeof reason === 'string' && reason.startsWith('http-')) {
      return reason as `http-${number}`;
    }
    return 'unreachable';
  }
  return 'unreachable';
}

// ── Tolerant normaliser (acquire/renew 2xx body, evidence only) ───────

/** True for a plain JSON object (not `null`, not an array). */
function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Session-id aliases the proxy may echo (open vocabulary). */
const SESSION_ID_KEYS: readonly string[] = [
  'session_id',
  'sessionId',
  'lease_id',
  'ticket_id',
  'id',
  'owner',
];
/** Lease-expiry aliases (epoch ms number, or a `Date.parse`-able string). */
const LEASE_EXPIRY_KEYS: readonly string[] = [
  'expires_at',
  'expires_at_ms',
  'expiry',
  'expiresAt',
];
/** Retry-after aliases on a 429 body (seconds). */
const RETRY_AFTER_KEYS: readonly string[] = ['retry_after_s', 'retry_after_seconds'];

/** The value of the FIRST alias present as a non-empty `string`, else `undefined`. */
function firstNonEmptyString(
  source: Record<string, unknown>,
  keys: readonly string[],
): string | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return undefined;
}

/** The value of the FIRST alias present as a finite non-negative `number`, else `undefined`. */
function firstFiniteNumber(
  source: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  }
  return undefined;
}

/**
 * Parse the lease-expiry evidence from a 2xx acquire/renew body: a positive
 * finite epoch-ms number or a `Date.parse`-able ISO-8601 string, read through
 * the documented aliases (the same tolerant rule the availability lease
 * parser pins). `undefined` when the body carries no usable expiry — the 200
 * status is the reservation, so expiry is evidence only.
 */
function parseLeaseExpiry(source: Record<string, unknown>): number | undefined {
  for (const key of LEASE_EXPIRY_KEYS) {
    const value = source[key];
    if (typeof value === 'number') {
      if (Number.isFinite(value) && value > 0) return value;
      return undefined; // a malformed primary alias fails closed
    }
    if (typeof value === 'string' && value.length > 0) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
      return undefined; // an unparseable primary alias fails closed
    }
  }
  return undefined;
}

/**
 * Tolerant normaliser for a 2xx acquire/renew body (WL-0MWFJH3NW006F5GN AC1).
 *
 * The acquire response's expiry shape is UNVERIFIED, so it is read through
 * the same alias discipline as the availability read and pinned in captured
 * payloads. Never throws. Unlike the availability parser this is
 * EVIDENCE-ONLY: the status is the grant, so a non-object body resolves to
 * the fallback lease rather than flipping a `200` into `unparsable`.
 *
 * @param raw the parsed body (any JSON value).
 * @param fallbackSessionId the session this call asked for — used when the
 *   body does not echo one.
 */
export function parseAuditLeaseBody(
  raw: unknown,
  fallbackSessionId: string,
): AuditLease {
  const lease: AuditLease = { sessionId: fallbackSessionId };
  if (!isPlainObject(raw)) return lease;
  const echoed = firstNonEmptyString(raw, SESSION_ID_KEYS);
  if (echoed !== undefined) lease.sessionId = echoed;
  const expiresAt = parseLeaseExpiry(raw);
  if (expiresAt !== undefined) lease.expiresAt = expiresAt;
  return lease;
}

/**
 * Read the bounded `retry_after_s` cooldown from a 429 body (seconds).
 * `undefined` when absent/unusable — the refusal still stands (429 is
 * saturation by status), it simply carries no deferral advice.
 */
export function parseRetryAfterSeconds(raw: unknown): number | undefined {
  if (!isPlainObject(raw)) return undefined;
  return firstFiniteNumber(raw, RETRY_AFTER_KEYS);
}

// ── Client ────────────────────────────────────────────────────────────

/**
 * One bounded round trip with the shared poll timeout: on expiry the request
 * is ABORTED (never merely ignored) and the call resolves
 * `unreachable/timeout`; the abort timer is cleared on every path so a
 * resolved call never leaves an open handle behind.
 */
async function boundedCall(
  fetcher: AuditLeaseFetcher,
  url: string,
  init: { method: 'POST' | 'DELETE'; headers: Record<string, string>; body?: string },
  timeoutMs: number,
): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  try {
    return await fetcher(url, { ...init, signal: controller.signal });
  } catch (error) {
    // `timeout` names OUR abort; anything else (connection refused, DNS
    // failure, a synchronous throw from the fetcher) is a network fault.
    const aborted =
      timedOut ||
      controller.signal.aborted ||
      (error as { name?: unknown } | null | undefined)?.name === 'AbortError';
    throw Object.assign(new Error(aborted ? 'timeout' : 'network'), {
      leaseWireFault: aborted ? 'timeout' : 'network',
    });
  } finally {
    clearTimeout(timer);
  }
}

/** Classify a non-2xx status into the shared fail-closed reason vocabulary. */
function transportReason(status: number): `http-${number}` {
  return `http-${status}`;
}

/**
 * Create the audit-lease client for one `proxyUrl`.
 *
 * Defaults to the shipped `/llama/local/audit/lease` path (plus
 * `/renew` and `/{session_id}` built from it); the URL is normalised with the
 * same trailing-slash convention as `createAuditAvailabilityClient` and
 * `createLocalReserver`. Each call is bounded by `timeoutMs` (default
 * `DEFAULT_DOWNTIME_POLL_TIMEOUT_MS`).
 */
export function createAuditLeaseClient(
  proxyUrl: string,
  fetcher: AuditLeaseFetcher = globalThis.fetch as unknown as AuditLeaseFetcher,
  timeoutMs: number = DEFAULT_DOWNTIME_POLL_TIMEOUT_MS,
): AuditLeaseClient {
  const base = proxyUrl.replace(/\/+$/, '');
  return {
    async acquire(sessionId: string): Promise<AuditLeaseAcquireOutcome> {
      const url = `${base}${AUDIT_LEASE_PATH}`;
      try {
        const res = await boundedCall(
          fetcher,
          url,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ session_id: sessionId }),
          },
          timeoutMs,
        );
        if (res.status === 429) {
          let retryAfterS: number | undefined;
          try {
            retryAfterS = parseRetryAfterSeconds(await res.json());
          } catch {
            // no usable body -> no deferral advice; the refusal stands
          }
          return { status: 'saturated', reason: AUDIT_BUDGET_SATURATED_REASON, ...(retryAfterS !== undefined ? { retryAfterS } : {}) };
        }
        if (res.status === 503) return { status: 'unavailable', reason: AUDIT_BUDGET_UNAVAILABLE_REASON };
        if (res.status === 404) return { status: 'endpoint-absent', reason: 'http-404' };
        const isSuccess = Number.isFinite(res.status) && res.status >= 200 && res.status <= 299;
        if (!isSuccess) return { status: 'unreachable', reason: transportReason(res.status) };
        let raw: unknown;
        try {
          raw = await res.json();
        } catch {
          raw = undefined; // status-driven: a granted body that is not JSON stays usable
        }
        return { status: 'ok', lease: parseAuditLeaseBody(raw, sessionId) };
      } catch (error) {
        const fault = (error as { leaseWireFault?: string })?.leaseWireFault;
        return {
          status: 'unreachable',
          reason: fault === 'timeout' ? 'timeout' : 'network',
        };
      }
    },
    async renew(sessionId: string): Promise<AuditLeaseRenewOutcome> {
      const url = `${base}${AUDIT_LEASE_RENEW_PATH}`;
      try {
        const res = await boundedCall(
          fetcher,
          url,
          {
            method: 'POST',
            headers: {
              accept: 'application/json',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ session_id: sessionId }),
          },
          timeoutMs,
        );
        if (res.status === 404) return { status: 'not-found', reason: 'http-404' };
        const isSuccess = Number.isFinite(res.status) && res.status >= 200 && res.status <= 299;
        if (!isSuccess) return { status: 'unreachable', reason: transportReason(res.status) };
        let raw: unknown;
        try {
          raw = await res.json();
        } catch {
          raw = undefined;
        }
        return { status: 'ok', lease: parseAuditLeaseBody(raw, sessionId) };
      } catch (error) {
        const fault = (error as { leaseWireFault?: string })?.leaseWireFault;
        return {
          status: 'unreachable',
          reason: fault === 'timeout' ? 'timeout' : 'network',
        };
      }
    },
    async release(sessionId: string): Promise<AuditLeaseReleaseOutcome> {
      const url = `${base}${AUDIT_LEASE_PATH}/${encodeURIComponent(sessionId)}`;
      try {
        const res = await boundedCall(
          fetcher,
          url,
          { method: 'DELETE', headers: { accept: 'application/json' } },
          timeoutMs,
        );
        if (res.status === 404) return { status: 'not-found', reason: 'http-404' };
        const isSuccess = Number.isFinite(res.status) && res.status >= 200 && res.status <= 299;
        if (!isSuccess) return { status: 'unreachable', reason: transportReason(res.status) };
        return { status: 'ok' };
      } catch (error) {
        const fault = (error as { leaseWireFault?: string })?.leaseWireFault;
        return {
          status: 'unreachable',
          reason: fault === 'timeout' ? 'timeout' : 'network',
        };
      }
    },
  };
}
