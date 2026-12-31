/**
 * packages/herdr/src/downtime-worker.reserve-gate.ts — the dispatch-time
 * local-capacity reservation gate and its per-candidate pending-ticket guard
 * (extracted from `downtime-worker.dispatch-claims.ts` by WL-0MXSIH134009QTG6
 * to keep every split-family module under the line ceiling).
 *
 * Single responsibility: given a dispatch that has ALREADY passed the CAS
 * claim, host-budget admission and placement, ask the proxy for ONE local
 * admission ticket immediately before the success marker/spawn and resolve
 * what the caller should record.
 *
 * The gate runs LAST (WL-0MXSIH134009QTG6 root cause 2): a dispatch that an
 * earlier gate refuses or rolls back can never mint a ticket that then sits
 * unused until its 10 s TTL expires — the old claim → reserve → rollback cycle
 * minted a fresh ticket on every retry tick (hundreds of `admit=true` grants
 * per hour with zero `local_admission_reserve_claimed` lines on the proxy,
 * 2026-12-18).
 *
 *   - granted → the ticket id is forwarded to the pane, so the session's
 *     first request carries `X-Local-Reservation` (AC1); a grant whose TTL
 *     is below the documented bound is NOT treated as capacity (AC9,
 *     WL-0MVWEZF4Z004UNYT) — it fails open and is recorded `unavailable`;
 *   - refused (`429`) → DEFER with the proxy's `retry_after_s`, roll the
 *     claim back (the item must become selectable again), close the
 *     provisioned placeholder root pane and never write a marker or run the
 *     spawn path (AC2);
 *   - `remote-ok` dispatch (AC8, WL-0MVWEZF4Z004UNYT) → the reserve call is
 *     SKIPPED and the decision recorded: a remote-ok pane's first request
 *     goes remote, so a granted ticket could never be consumed — reserving
 *     would only reserve capacity the dispatch never uses;
 *   - `unavailable` / throwing client → fail OPEN: proceed exactly as
 *     today, with no ticket, but record WHICH exchange failed (AC4) so a
 *     broken contract can never look like an old proxy (AC3 preserved).
 *
 * A granted ticket is single-use: a marker/spawn failure releases it; while
 * it is still outstanding the per-candidate pending-ticket guard REUSES it on
 * the next tick instead of minting a fresh one (AC2), and once it has expired
 * the next idle period asks afresh.
 */

import {
  DEFAULT_RESERVATION_TTL_SECONDS,
  buildLocalReservationRequest,
} from './downtime-worker.local-reservation.js';
import { closePlaceholderRootPaneBestEffort } from './downtime-worker.dispatch-placement.js';
import { releaseClaimWithPendingFallback } from './dispatcher-claim-lifecycle.js';
import type {
  DowntimeDispatchDeps,
  DowntimeDispatchOutcome,
  DowntimeReservationEvidence,
} from './downtime-worker.dispatch-contract.js';
import type { LocalPreference } from './local-preference.js';
import type {
  DowntimeCandidate,
  DowntimeClaimExpected,
  LocalReservationResult,
  LocalReservationSizing,
} from './downtime-worker.types.js';

// ── Per-candidate pending-ticket guard (WL-0MXSIH134009QTG6 AC2) ────────
//
// A granted ticket is single-use with a ~10 s TTL. When a dispatch grants a
// ticket but the marker/spawn then fails, the next tick for the SAME candidate
// must not mint a fresh ticket while the previous one is still outstanding
// (unused but live on the proxy): it REUSES the outstanding ticket instead.
// The ledger is keyed by the dispatch deps object (WeakMap), so it lives
// exactly as long as one worker's wiring — a fresh worker (or test) starts
// with an empty ledger, and two workers never share pending tickets.

/** A granted ticket that has not yet reached a pane. */
interface PendingReservationTicket {
  ticketId: string;
  /** `Date.now()` at grant — the reuse window is `ttlSeconds` from here. */
  grantedAtMs: number;
  ttlSeconds: number;
}

/** Per-deps pending-ticket ledgers (one map per worker wiring). */
const pendingReservationTickets = new WeakMap<object, Map<string, PendingReservationTicket>>();

/** The ledger key: the worklog root + the candidate's id. */
function pendingTicketKey(cwd: string, itemId: string): string {
  return `${cwd}\u0000${itemId}`;
}

function pendingTicketMap(deps: object): Map<string, PendingReservationTicket> {
  let map = pendingReservationTickets.get(deps);
  if (map === undefined) {
    map = new Map<string, PendingReservationTicket>();
    pendingReservationTickets.set(deps, map);
  }
  return map;
}

/**
 * Return the candidate's outstanding ticket when it is still within its TTL
 * (and drop it when expired), so the caller can forward it instead of minting
 * a fresh one. The entry is KEPT while outstanding: a failed re-dispatch must
 * not let the next tick re-reserve either.
 */
function takePendingReservationTicket(
  deps: object,
  cwd: string,
  itemId: string,
  nowMs: number = Date.now(),
): PendingReservationTicket | undefined {
  const map = pendingTicketMap(deps);
  const key = pendingTicketKey(cwd, itemId);
  const entry = map.get(key);
  if (entry === undefined) return undefined;
  if (nowMs - entry.grantedAtMs >= entry.ttlSeconds * 1000) {
    map.delete(key); // expired — the proxy would not honour it; mint afresh
    return undefined;
  }
  return entry;
}

/** Record a freshly granted ticket as outstanding for this candidate. */
function rememberPendingReservationTicket(
  deps: object,
  cwd: string,
  itemId: string,
  ticket: PendingReservationTicket,
): void {
  pendingTicketMap(deps).set(pendingTicketKey(cwd, itemId), ticket);
}

/**
 * The pane spawned with the ticket: it is consumed — clear the ledger. Called
 * by the dispatch entry once the spawn succeeds (a marker-write or spawn
 * failure deliberately leaves the entry outstanding for the next tick).
 */
export function discardPendingReservationTicket(
  deps: object,
  cwd: string,
  itemId: string,
): void {
  pendingTicketMap(deps).delete(pendingTicketKey(cwd, itemId));
}

// ── The gate ────────────────────────────────────────────────────────────

/** Everything the reserve gate needs from a post-placement dispatch. */
export interface LocalReservationGateContext {
  deps: DowntimeDispatchDeps;
  candidate: DowntimeCandidate;
  claimExpected: DowntimeClaimExpected;
  cwd: string;
  /** Resolved per-turn locality preference (`remote-ok` skips the reserve). */
  localPreference: LocalPreference | undefined;
  /** Proxy-published sizing for the reserve request (absent → default). */
  sizing: LocalReservationSizing | undefined;
  /** Placement anchors (placeholder cleanup on a refusal). */
  anchorId: string | undefined;
  anchorIsTabRoot: boolean;
}

/** What the gate resolved for the marker/spawn, or the abort outcome. */
export interface LocalReservationGateResult {
  /** Set when the proxy refused: the dispatch aborts with this outcome. */
  abortOutcome?: DowntimeDispatchOutcome;
  reservation?: DowntimeReservationEvidence;
  reservationTicketId?: string;
  reservationUnavailableReason?: string;
  reservationSkippedReason?: string;
}

/**
 * Roll the claim back after a reserve refusal, retrying once and recording a
 * pending-release entry when the rollback still fails (shared lifecycle
 * helper — no import cycle with the dispatch entry).
 */
async function rollbackClaimSafely(
  deps: DowntimeDispatchDeps,
  itemId: string,
  expected: DowntimeClaimExpected,
  cwd: string,
): Promise<boolean> {
  const result = await releaseClaimWithPendingFallback(deps, {
    itemId,
    expected,
    cwd,
    reason: 'reserve-refused',
  });
  return result.released;
}

/**
 * Run the local-capacity reservation gate for one post-placement dispatch.
 * Fail-open in every direction: a missing client, a throwing client, an
 * unavailable exchange or a `remote-ok` preference never blocks a dispatch.
 */
export async function runLocalReservationGate(
  ctx: LocalReservationGateContext,
): Promise<LocalReservationGateResult> {
  const { deps, candidate, claimExpected, cwd } = ctx;
  const result: LocalReservationGateResult = {};
  if (typeof deps.reserveLocalCapacity !== 'function') return result;

  if (ctx.localPreference === 'remote-ok') {
    // AC8: a remote-ok pane cannot consume local capacity (its first
    // request goes remote) — reserve NOTHING and record the decision so
    // the dispatch record explains the missing ticket. `undefined`
    // preference (legacy callers) still reserves (AC3 backcompat).
    result.reservationSkippedReason = 'remote-ok';
    return result;
  }

  // AC2 (WL-0MXSIH134009QTG6): an outstanding, unexpired ticket for this
  // candidate is REUSED instead of minted again — repeated ticks must not
  // produce a stream of unused 10 s tickets.
  const pending = takePendingReservationTicket(deps, cwd, candidate.id);
  if (pending !== undefined) {
    result.reservationTicketId = pending.ticketId;
    result.reservation = {
      admit: true,
      reservationTicket: {
        id: pending.ticketId,
        grantedAt: new Date(pending.grantedAtMs).toISOString(),
      },
      projectedWaitS: 0,
    };
    return result;
  }

  let reserveResult: LocalReservationResult | null = null;
  try {
    reserveResult = await deps.reserveLocalCapacity(buildLocalReservationRequest(candidate, ctx.sizing));
  } catch {
    reserveResult = null; // fail-open: a throwing client never blocks dispatch
  }

  if (reserveResult?.status === 'refused') {
    // The proxy's OPEN-vocabulary reason becomes the decision reason (its
    // own distinct header token via decisionHeaderToken) and the deferral
    // advice is carried in the evidence fields (AC2/AC4). Placement ran
    // before the reserve gate, so the provisioned tab's placeholder root
    // pane is closed here too (defence in depth, WL-0MW5JE0SZ0057K30).
    await closePlaceholderRootPaneBestEffort(deps, {
      cwd,
      anchorId: ctx.anchorId,
      anchorIsTabRoot: ctx.anchorIsTabRoot,
    });
    const rollbackOk = await rollbackClaimSafely(deps, candidate.id, claimExpected, cwd);
    result.abortOutcome = {
      dispatched: false,
      reason: reserveResult.refusal.reason,
      // A failed rollback leaves the item claimed (no worse than the
      // pre-fix state) — it is still not a spawn.
      ...(rollbackOk ? {} : { error: 'claim rollback failed after reserve refusal' }),
      reservation: {
        admit: false,
        retryAfterS: reserveResult.refusal.retryAfterSeconds,
        projectedWaitS: reserveResult.refusal.retryAfterSeconds,
      },
    };
    return result;
  }

  if (reserveResult?.status === 'granted') {
    if (reserveResult.ticket.ttlSeconds < DEFAULT_RESERVATION_TTL_SECONDS) {
      // AC9: a ticket with less than the documented usable window is
      // already-expired-by-construction — never treated as capacity.
      // Fail open (no ticket forwarded) and name the exchange.
      result.reservationUnavailableReason = 'ttl-below-bound';
      return result;
    }
    result.reservationTicketId = reserveResult.ticket.ticketId;
    const grantedAtMs = Date.now();
    result.reservation = {
      admit: true,
      reservationTicket: {
        id: reserveResult.ticket.ticketId,
        grantedAt: new Date(grantedAtMs).toISOString(),
      },
      projectedWaitS: 0,
    };
    // AC2: outstanding until the pane spawns with it (or it expires).
    rememberPendingReservationTicket(deps, cwd, candidate.id, {
      ticketId: reserveResult.ticket.ticketId,
      grantedAtMs,
      ttlSeconds: reserveResult.ticket.ttlSeconds,
    });
    return result;
  }

  if (reserveResult?.status === 'unavailable') {
    // AC4: the proxy answered unusably (wire-contract 400, absent
    // endpoint, server error, timeout, bad body) — fail open but NAME
    // the failing exchange so the record can never again read "plain
    // fail-open" while the contract is broken.
    result.reservationUnavailableReason = reserveResult.reason;
  }
  // `null` (rare: client without a usable outcome) → plain fail-open,
  // no marker field (AC3: older wiring, today's byte-identical launch).
  return result;
}
