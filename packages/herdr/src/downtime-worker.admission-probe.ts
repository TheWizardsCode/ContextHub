/**
 * packages/herdr/src/downtime-worker.admission-probe.ts — the DRY-RUN local
 * admission probe (WL-0MXAH6G4V004B6GN, child of WL-0MXAH6CKM009F96K).
 *
 * Single responsibility: ask the llama-proxy for its OWN local-admission
 * verdict WITHOUT claiming a ticket, and resolve that verdict as a typed
 * outcome. This replaces the dispatcher's re-derived prefill-ETA / capacity
 * arithmetic: the proxy already owns the verdict
 * (`POST /llama/local/reserve` with `dry_run: true`,
 * `llm-manager/proxy/proxy/admission_reserve.py`), so the dispatcher asks
 * instead of re-computing it from advisory `/llama/local/status` fields.
 *
 * ## Why a probe and not the reserve ticket
 *
 * The reserve handshake (`downtime-worker.local-reservation.ts`) remains the
 * authority at spawn time: it CLAIMS the single-use ticket the pane's first
 * request honours. The probe answers the identical admission question but
 * claims nothing, so it is a cheap PRE-FILTER that can run before the claim
 * (a refusal then costs no claim/rollback churn) and whose staleness (the
 * pane's first request lands 20–60 s later) never weakens the ticket, which
 * is re-evaluated at spawn time.
 *
 * ## Fail-open contract (this item's AC3/AC5)
 *
 * The client NEVER throws and NEVER re-derives a number. An unusable exchange
 * resolves a typed `unavailable` outcome naming the failing exchange:
 *
 *  - `timeout` / `network` — the call failed or was aborted;
 *  - `bad-body` — a 2xx/429 body the tolerant parser rejects;
 *  - `http-<status>` — a non-2xx/non-429 status;
 *  - `legacy` — a 2xx body that does NOT echo `dry_run: true`, i.e. a proxy
 *    that predates dry-run support and created a real ticket instead. The
 *    client best-effort cancels that leaked ticket (it is TTL-bound anyway)
 *    and the caller dispatches exactly as today.
 *
 * The caller (the dispatch claim seam) fails OPEN on every `unavailable`
 * outcome — dispatch proceeds exactly as before the feature — and records an
 * `unavailable`-style reason so a broken/legacy proxy is observable. No
 * numeric capacity budget, floor or default exists here: the proxy's own
 * numbers are carried as evidence only.
 *
 * Layering: imports the reserve wire path/constant and its request builder,
 * never the barrel (`downtime-worker.ts`), so no runtime cycle can form.
 */

import { LOCAL_RESERVE_PATH } from './downtime-worker.constants.js';
import { DEFAULT_DOWNTIME_POLL_TIMEOUT_MS } from './downtime-worker.poller.js';
import { buildLocalReservationRequest } from './downtime-worker.local-reservation.js';
import { mapProxyRefusalReason } from './downtime-worker.proxy-refusal-tokens.js';
import type { LocalReservationRequest, DowntimeCandidate, LocalReservationSizing } from './downtime-worker.types.js';

// ── Wire types ────────────────────────────────────────────────────────

/**
 * Request body for a DRY-RUN admission probe: the reserve body plus the
 * documented `dry_run: true` flag. The proxy returns the admission verdict
 * (and the same reason vocabulary a refusal would carry) without minting a
 * ticket (`admission_reserve.py` `if dry_run: return 200, {...}`).
 */
export interface AdmissionProbeRequest extends LocalReservationRequest {
  dry_run: true;
}

/**
 * The proxy's ADMITTED verdict (dry-run `200`). `reason` is the proxy's
 * admission reason (`within_budget`, …); `projectedWaitS` / `budgetS` /
 * `busySlots` are the proxy's own evidence, carried verbatim and never
 * compared against a ContextHub-side budget.
 */
export interface AdmissionProbeAdmitted {
  status: 'admitted';
  reason: string;
  projectedWaitS?: number;
  budgetS?: number | null;
  busySlots?: number;
}

/**
 * The proxy's REFUSED verdict (dry-run `429`). `reason` is the proxy's OPEN
 * refusal vocabulary (mapped to the decision-log token of record by
 * `downtime-worker.proxy-refusal-tokens.ts`); `retryAfterS` is its deferral
 * advice.
 */
export interface AdmissionProbeRefused {
  status: 'refused';
  reason: string;
  retryAfterS: number;
  projectedWaitS?: number;
  budgetS?: number | null;
}

/**
 * An unusable probe exchange the caller fails OPEN on. `reason` names the
 * failing exchange (`timeout` / `network` / `bad-body` / `http-<status>` /
 * `legacy`) so a broken contract can never look like a legacy proxy.
 */
export interface AdmissionProbeUnavailable {
  status: 'unavailable';
  reason: string;
}

/** Parsed dry-run probe outcome: admitted, refused, or unusable (fail open). */
export type AdmissionProbeOutcome =
  | AdmissionProbeAdmitted
  | AdmissionProbeRefused
  | AdmissionProbeUnavailable;

/** Injectable probe boundary (POST for the probe, DELETE for a legacy leak). */
export type AdmissionProbeFetcher = (
  url: string,
  init: {
    method: 'POST' | 'DELETE';
    headers: Record<string, string>;
    body?: string;
    signal?: unknown;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

/** The probe client: one call = one dry-run admission question, never throws. */
export type AdmissionProbeClient = (
  request: AdmissionProbeRequest,
) => Promise<AdmissionProbeOutcome>;

/**
 * Probe evidence carried onto the dispatch outcome and the decision entry
 * (WL-0MXAH6G4V004B6GN, extended by WL-0MXARIF250069VH4). `proxyReason` is
 * the proxy's own refusal reason verbatim; `reason` names the admitted reason
 * or an unusable exchange. Purely observational — no gate reads it and no
 * numeric field is ever compared against a ContextHub-side budget.
 */
export interface CapacityProbeEvidence {
  verdict: 'admitted' | 'refused' | 'unavailable';
  /** The proxy's own refusal reason (refused only), verbatim. */
  proxyReason?: string;
  /** True when the refusal reason had no decision-log mapping row. */
  proxyReasonUnmapped?: boolean;
  /** The admitted reason (admitted) or the failing exchange (unavailable). */
  reason?: string;
  retryAfterS?: number;
  /** The proxy's own projected wait (admitted/refused), verbatim. */
  projectedWaitS?: number;
  /** The proxy's own budget (admitted), verbatim — never compared. */
  budgetS?: number | null;
  /** The proxy's own busy-slot count (admitted), verbatim. */
  busySlots?: number;
}

/** The result of the pre-claim probe gate. */
export interface AdmissionProbeGateResult {
  /**
   * Set when the proxy REFUSED: the final no-dispatch outcome. The `reason` is
   * the decision-log token of record (the proxy's own reason mapped through
   * `downtime-worker.proxy-refusal-tokens.ts`) and `capacityProbe` carries the
   * proxy reason verbatim for diagnosis.
   */
  refusal?: { dispatched: false; reason: string; capacityProbe: CapacityProbeEvidence };
  /**
   * Set when the probe ADMITTED (evidence only — the dispatch proceeds) or
   * could not answer (fail-open evidence). Absent on a refusal (which carries
   * `refusal.capacityProbe` instead) and when no probe ran.
   */
  evidence?: CapacityProbeEvidence;
}

/**
 * The single pre-claim probe gate: ask the proxy for its own capacity verdict,
 * map a refusal onto the decision-log vocabulary of record, carry an ADMITTED
 * verdict as evidence only, and fail OPEN on every unusable exchange. Kept
 * here (not in the dispatch seam) so the 1,000-line split ceiling on the
 * dispatch modules is not breached.
 *
 * `remote-ok` dispatches never probe (their first request goes remote, so they
 * cannot consume the local capacity the probe measures), and an absent client
 * is today's behaviour byte-for-byte.
 */
export async function evaluateAdmissionProbe(
  probe: AdmissionProbeClient | undefined,
  localPreference: string | undefined,
  /** The candidate the probe is pricing (its priority reaches the proxy). */
  candidate?: Pick<DowntimeCandidate, 'priority'>,
  /** Proxy-published sizing, shared with the reserve ticket request. */
  sizing?: LocalReservationSizing,
): Promise<AdmissionProbeGateResult> {
  if (probe === undefined || localPreference === 'remote-ok') return {};
  let outcome: AdmissionProbeOutcome;
  try {
    outcome = await probe(buildAdmissionProbeRequest(candidate, sizing));
  } catch {
    outcome = { status: 'unavailable', reason: 'network' }; // throwing client → fail open
  }
  if (outcome.status === 'refused') {
    const mapped = mapProxyRefusalReason(outcome.reason);
    return {
      refusal: {
        dispatched: false,
        reason: mapped.token,
        capacityProbe: {
          verdict: 'refused',
          proxyReason: outcome.reason,
          ...(mapped.unmapped ? { proxyReasonUnmapped: true } : {}),
          retryAfterS: outcome.retryAfterS,
          ...(outcome.projectedWaitS !== undefined
            ? { projectedWaitS: outcome.projectedWaitS }
            : {}),
        },
      },
    };
  }
  if (outcome.status === 'unavailable') {
    return { evidence: { verdict: 'unavailable', reason: outcome.reason } };
  }
  // ADMITTED: carry the proxy's own verdict and numbers as evidence only. The
  // dispatch proceeds exactly as before; nothing here gates, compares or
  // substitutes a default.
  return {
    evidence: {
      verdict: 'admitted',
      reason: outcome.reason,
      ...(outcome.projectedWaitS !== undefined
        ? { projectedWaitS: outcome.projectedWaitS }
        : {}),
      ...(outcome.budgetS !== undefined ? { budgetS: outcome.budgetS } : {}),
      ...(outcome.busySlots !== undefined ? { busySlots: outcome.busySlots } : {}),
    },
  };
}

// ── Helpers ───────────────────────────────────────────────────────────

/** First non-empty string among `keys` (the tolerant alias reader). */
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

/** First finite number among `keys`; `undefined` when none is usable. */
function firstFiniteNumber(
  source: Record<string, unknown>,
  keys: readonly string[],
): number | undefined {
  for (const key of keys) {
    const value = source[key];
    if (typeof value === 'number' && Number.isFinite(value)) return value;
  }
  return undefined;
}

/**
 * Build the dry-run probe request. Sizing and priority mirror the reserve
 * handshake EXACTLY (`buildLocalReservationRequest`), so the probe prices the
 * same request the reserve ticket will: the proxy-published reference prompt
 * size (WL-0MXAH6HKX003DBQP) and the pane's actual priority. No budget field is
 * added — the proxy owns the verdict.
 */
export function buildAdmissionProbeRequest(
  candidate?: Pick<DowntimeCandidate, 'priority'>,
  sizing?: LocalReservationSizing,
): AdmissionProbeRequest {
  return { ...buildLocalReservationRequest(candidate ?? {}, sizing), dry_run: true };
}

/**
 * Fail-open parse of a dry-run probe response.
 *
 *  - `429` with a non-empty `reason` and a finite non-negative `retry_after_s`
 *    → `refused`;
 *  - `2xx` that echoes `dry_run: true` → `admitted` (the proxy answered the
 *    dry-run question; still never a refusal — a `2xx` cannot carry the
 *    deferred advice a refusal needs);
 *  - `2xx` that does NOT echo `dry_run: true` → `legacy` (a proxy that
 *    predates dry-run support and may have claimed a real ticket);
 *  - anything else → `null` (the caller classifies it `bad-body`).
 *
 * Returns `null` for unparseable bodies so the client can name the failure.
 */
export function parseAdmissionProbeResponse(
  raw: unknown,
  httpStatus: number,
): AdmissionProbeOutcome | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const body = raw as Record<string, unknown>;

  if (httpStatus === 429) {
    const reason = firstNonEmptyString(body, ['reason']);
    const retryAfterS = firstFiniteNumber(body, ['retry_after_s', 'retry_after_seconds']);
    if (reason === undefined || retryAfterS === undefined || retryAfterS < 0) return null;
    const projectedWaitS = firstFiniteNumber(body, ['projected_wait_s', 'queue_eta_s']);
    const budgetS = firstFiniteNumber(body, ['budget_s']);
    return {
      status: 'refused',
      reason,
      retryAfterS,
      ...(projectedWaitS !== undefined ? { projectedWaitS } : {}),
      ...(budgetS !== undefined ? { budgetS } : {}),
    };
  }

  if (!Number.isFinite(httpStatus) || httpStatus < 200 || httpStatus > 299) return null;

  // A legacy proxy ignores the unknown `dry_run` field and mints a real
  // ticket: its 2xx body carries `reservation_id`/`ttl_s` (or an alias) and
  // NO `dry_run` echo. Never read a legacy grant as an admission verdict.
  if (body.dry_run !== true) return { status: 'unavailable', reason: 'legacy' };

  const reason = firstNonEmptyString(body, ['reason']) ?? 'within_budget';
  const projectedWaitS = firstFiniteNumber(body, ['projected_wait_s']);
  const budgetS = firstFiniteNumber(body, ['budget_s']);
  const busySlots = firstFiniteNumber(body, ['busy_slots']);
  return {
    status: 'admitted',
    reason,
    ...(projectedWaitS !== undefined ? { projectedWaitS } : {}),
    ...(budgetS !== undefined ? { budgetS } : {}),
    ...(busySlots !== undefined ? { busySlots } : {}),
  };
}

/**
 * Create the dry-run admission probe for
 * `POST {proxyUrl}/llama/local/reserve` with `dry_run: true`.
 *
 * One call = one bounded POST. Every failure mode resolves a typed
 * `unavailable` outcome (never a throw, never a fabricated verdict), so a
 * broken or legacy proxy leaves the dispatch exactly as it was before this
 * feature. Trailing slashes are normalised exactly as `createLocalReserver`
 * does, so both clients form ONE documented request URL.
 */
export function createLocalAdmissionProbe(
  proxyUrl: string,
  fetcher: AdmissionProbeFetcher = globalThis.fetch as unknown as AdmissionProbeFetcher,
  timeoutMs: number = DEFAULT_DOWNTIME_POLL_TIMEOUT_MS,
): AdmissionProbeClient {
  const url = `${proxyUrl.replace(/\/+$/, '')}${LOCAL_RESERVE_PATH}`;
  return async (request) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetcher(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(request),
        signal: controller.signal,
      });
      if (!res.ok && res.status !== 429) {
        return { status: 'unavailable', reason: `http-${res.status}` };
      }
      let raw: unknown;
      try {
        raw = await res.json();
      } catch {
        return { status: 'unavailable', reason: 'bad-body' }; // non-JSON body
      }
      const parsed = parseAdmissionProbeResponse(raw, res.status);
      if (parsed === null) return { status: 'unavailable', reason: 'bad-body' };
      // A legacy proxy created a real ticket for this dry-run request:
      // best-effort cancel it so the probe does not hold capacity the
      // dispatcher did not use (the ticket is TTL-bound regardless).
      if (parsed.status === 'unavailable' && parsed.reason === 'legacy') {
        await cancelLeakedTicket(url, raw, fetcher, timeoutMs);
      }
      return parsed;
    } catch {
      // Network error / timeout / abort → fail open, named exchange.
      return { status: 'unavailable', reason: 'timeout' };
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * Best-effort cancel of a ticket a legacy (dry-run-unaware) proxy minted for
 * the probe request. Never throws and never changes the probe verdict: the
 * leaked ticket is TTL-bound (`DEFAULT_RESERVATION_TTL_SECONDS`) regardless.
 */
async function cancelLeakedTicket(
  baseUrl: string,
  raw: unknown,
  fetcher: AdmissionProbeFetcher,
  timeoutMs: number,
): Promise<void> {
  if (typeof raw !== 'object' || raw === null) return;
  const ticketId = firstNonEmptyString(raw as Record<string, unknown>, [
    'reservation_id',
    'ticket_id',
    'ticket',
  ]);
  if (ticketId === undefined) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    await fetcher(`${baseUrl}/${encodeURIComponent(ticketId)}`, {
      method: 'DELETE',
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
  } catch {
    // fail-closed: a failed cancel never affects the dispatch decision
  } finally {
    clearTimeout(timer);
  }
}
