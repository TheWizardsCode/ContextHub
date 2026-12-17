/**
 * packages/herdr/src/downtime-worker.dispatch-claims.ts — the claim → marker →
 * spawn pipeline a dispatch runs once a candidate is selected.
 *
 * Single responsibility: run ONE already-selected candidate (or one due
 * scheduled prompt) through the fixed, fail-closed pipeline — CAS claim,
 * dependency re-check, local-capacity reservation, host-budget admission,
 * placement/item-tab provisioning, marker write before spawn, spawn, claim
 * rollback on failure, placeholder root-pane cleanup and best-effort enrichment.
 *
 * Parent: WL-0MVF3F9A7000HKP7 (decompose the `downtime-worker.ts` god class).
 * Moved verbatim out of `downtime-worker.ts` by WL-0MVLII0NO007JJBA. Internal to
 * the dispatch entry: not re-exported by the barrel (only consumer-used symbols
 * are public). Claim CAS semantics, rollback rules, marker fields, spawn call
 * sites and log lines are unchanged.
 */

import {
  BACKGROUND_LOCAL_PREFERENCE,
  resolveDispatchLocalPreferenceDecision,
  type LocalPreference,
  type LocalPreferenceMode,
  type LocalPreferenceReason,
} from './local-preference.js';
import {
  DEFAULT_RESERVATION_TTL_SECONDS,
  buildLocalReservationRequest,
  readLocalReservationSizing,
} from './downtime-worker.local-reservation.js';
import { evaluateAdmissionProbe } from './downtime-worker.admission-probe.js';
import { buildDowntimePrompt } from './downtime-worker.prompts.js';
import { TIER_EXPECTED } from './downtime-worker.gates.js';
import {
  recheckDependenciesForClaim,
  type DependencyRecheckMemo,
} from './downtime-worker.claim-dependency-guard.js';
import {
  isDowntimePaneLabel,
  paneItemIdFromLabel,
} from './pane-label.js';
import { resolveScheduledPromptPriority, type ScheduledPrompt } from './scheduled-prompts.js';
import { withHostIdentity } from './host-identity.js';
import { sinkFromDeps } from './downtime-worker.diagnostic-sink.js';
import type { DispatcherAnchor } from './dispatcher-anchor.js';
import type { BudgetReliefEvidence } from './host-budget-relief.types.js';
import {
  closePlaceholderRootPaneBestEffort,
  placementAttribution,
  resolveDispatchPlacement,
  retireDispatcherInitialTerminalBestEffort,
  runningDowntimePaneIdsBestEffort,
} from './downtime-worker.dispatch-placement.js';
import type {
  DowntimeDispatchDeps,
  DowntimeDispatchOutcome,
  DowntimeHostBudgetAdmissionInput,
  DowntimeReservationEvidence,
  ProjectWorkspaceMismatch,
} from './downtime-worker.dispatch-contract.js';
import type {
  DowntimeCandidate,
  DowntimeClaimExpected,
  DowntimeSkillKind,
  LocalReservationResult,
} from './downtime-worker.types.js';

/**
 * Roll back a failed dispatch's CAS claim (WL-0MT32F908002YFFA), swallowing a
 * throwing stub (fail-closed: the item simply stays claimed).
 */
export async function rollbackClaimForFailure(
  deps: DowntimeDispatchDeps,
  itemId: string,
  original: DowntimeClaimExpected,
  cwd: string,
): Promise<boolean> {
  try {
    return await deps.rollbackClaim(itemId, original, cwd);
  } catch {
    return false;
  }
}

/**
 * Release a dispatch's host-budget reservation (WL-0MVXY0YG7009JMHI F3 AC3).
 *
 * Called on every abort path of the claim pipeline — admission refusal (the
 * claim is rolled back), marker-write failure and spawn failure — so a
 * reservation can never outlive a dispatch that never produced an agent.
 * Idempotent and best-effort: a missing entry, an unwired seam or a throwing
 * stub is a non-event (the staleness rule is the backstop).
 */
async function releaseHostBudgetForFailure(
  deps: DowntimeDispatchDeps,
  kind: DowntimeSkillKind,
  itemId: string,
  cwd: string,
  reason: string,
  attemptId: string | undefined,
  // Proxy audit lease (WL-0MWFJH3NW006F5GN AC3): true once an audit admission
  // held one — the shared GPU goes back with the slot.
  leaseHeld: boolean = false,
  // WL-0MWF34932000SNTX F2: an uncapped kind never reserved (parent AC2).
  capped: boolean = true,
): Promise<void> {
  if (!capped) return;
  if (typeof deps.releaseHostDispatch === 'function') {
    try {
      // Identity, not just the item id (WL-0MWFJD5T4003OM91): the release can
      // only remove THIS attempt's entry. An abort that named only the item
      // used to delete a still-running dispatch's slot — the 2026-11-13
      // under-count. `reason` labels the abort path in the ledger's audit
      // trail (WL-0MWFJDGXQ001OXP8).
      await deps.releaseHostDispatch(itemId, cwd, {
        kind,
        ...(attemptId !== undefined ? { attemptId } : {}),
        reason,
      });
    } catch {
      // best-effort: a release failure must never mask the dispatch outcome
    }
  }
  // Proxy audit lease (WL-0MWFJH3NW006F5GN AC3): idempotent and best-effort
  // — the session id is re-derived from the item id (`auditLeaseSessionId`),
  // so nothing threads; a leak is NOT bounded by the proxy expiry (WL-0MXMH6LZG0060SFY — the renewal sweep keeps a live audit's lease fresh, so it ends when the sweep stops with the pane; reaper + bounded self-heal are the real backstops).
  if (leaseHeld && typeof deps.releaseAuditLease === 'function') {
    try {
      await deps.releaseAuditLease(itemId, cwd, { reason });
    } catch {
      // best-effort: a release failure must never mask the dispatch outcome
    }
  }
}

/**
 * Abort a dispatch whose placement anchor could not be provisioned
 * (WL-0MW5JE0SZ0057K30).
 *
 * Placement/provisioning runs AFTER the CAS claim and AFTER host-budget
 * admission (so a refused tick can never leave an orphaned placeholder pane),
 * which means an `anchor-unavailable` failure now happens on an item that is
 * already claimed. This restores the pre-claim fail-safe semantics exactly:
 *
 *  - the host-budget reservation is released (a dispatch that never spawns
 *    must not hold a machine slot);
 *  - the CAS claim is rolled back to its pre-claim status+stage so the item is
 *    re-selectable on the next idle period;
 *  - a granted local-capacity ticket is recorded released/expired (single-use
 *    — never reused, never leaked).
 *
 * Fail-closed: a failed rollback leaves the item claimed (no worse than the
 * pre-fix state) and is reported in `error`; the outcome is never success.
 */
async function abortForAnchorUnavailable(
  deps: DowntimeDispatchDeps,
  kind: DowntimeSkillKind,
  itemId: string,
  claimExpected: DowntimeClaimExpected,
  cwd: string,
  reservation: DowntimeReservationEvidence | undefined,
  attemptId: string | undefined,
  leaseHeld: boolean,
  detail: string | undefined,
  projectWorkspaceMismatch?: ProjectWorkspaceMismatch,
  // WL-0MWF34932000SNTX F2: whether this attempt held a reservation.
  capped: boolean = true,
): Promise<DowntimeDispatchOutcome> {
  const releasedReservation: DowntimeReservationEvidence | undefined =
    reservation === undefined ? undefined : { ...reservation, reservationReleased: true };
  await releaseHostBudgetForFailure(
    deps,
    kind,
    itemId,
    cwd,
    'anchor-unavailable',
    attemptId,
    leaseHeld,
    capped,
  );
  const rollbackOk = await rollbackClaimForFailure(deps, itemId, claimExpected, cwd);
  return {
    dispatched: false,
    reason: 'anchor-unavailable',
    // Diagnosable refusal (WL-0MWHCUZ5C000I7S6): the boundary rides on the outcome/decision entry; `reason` unchanged.
    // Primary-path near-miss (WL-0MWHCV3PR002WSQM AC4) — never hidden by a fallback failure.
    ...(detail !== undefined ? { detail } : {}),
    ...(projectWorkspaceMismatch !== undefined ? { projectWorkspaceMismatch } : {}),
    ...(releasedReservation !== undefined ? { reservation: releasedReservation } : {}),
    ...(rollbackOk ? {} : { error: 'claim rollback failed after anchor-unavailable' }),
  };
}

/**
 * Dispatch one already-selected candidate through the fixed pipeline:
 * CAS claim → local-capacity reservation → host-budget admission →
 * project-workspace/item-tab placement → marker write (before spawn) → spawn.
 *
 *  - Project workspace + item-ID tab (WL-0MU321YK70035AYT): AFTER the CAS
 *    claim and AFTER host-budget admission (WL-0MW5JE0SZ0057K30, so a refused
 *    tick never leaves an orphaned placeholder pane), resolve the candidate's
 *    project workspace from `opts.cwd` via `deps.resolveProjectWorkspace`,
 *    ensure/reuse the tab labelled with the exact work-item id via
 *    `deps.getItemTabAnchor`, and forward that tab's root pane as `anchorId`.
 *    This is the PRIMARY placement path; when no project workspace resolves it
 *    falls back to the per-prefix `Dispatcher` tab (C1, WL-0MTRQT482001SNXC),
 *    then to the retained machine-wide `deps.getDispatcherAnchor` (AC4). A
 *    failed item-tab provision aborts with reason 'anchor-unavailable' — never
 *    the leader's pane, never another project's workspace — rolling the claim
 *    back (plus host-budget entry/ticket) like every other pre-spawn abort.
 *  - Claim (compare-and-swap): exactly one concurrent pane wins; a loser (or a
 *    wl claim failure) ABORTS the dispatch — no pane, no marker, no success
 *    record. A lost race resolves 'claim-failed' (neutral); a wl claim failure
 *    resolves 'wl-error' (three-strike). Neither is silently discarded
 *    (WL-0MSLWJ310000ND0X absorbed).
 *  - Marker write BEFORE the pane spawns: if the marker cannot be written
 *    the dispatch aborts BEFORE spawning (fail-closed — an unmarked item is
 *    never dispatched). The claim is then rolled back to its pre-claim
 *    status+stage (WL-0MT32F908002YFFA AC1) so the item is re-selectable on
 *    the next idle period instead of being stranded in `in_progress` with no
 *    marker and no pane.
 *  - Spawn: a handled spawn `error` or non-zero script exit resolves reason
 *    'spawn-failed' — NOT success: a failure trace is appended to the rolling
 *    audit log (which therefore never claims success for a pane that never
 *    appeared, WL-0MSLWJ3I70031Z8U absorbed), spawn-failed entries are excluded
 *    from the dispatched-marker readers (AC2, WL-0MT32F908002YFFA) AND the
 *    claim is rolled back so the item is re-eligible next idle period.
 */
export async function dispatchClaimedTier(
  deps: DowntimeDispatchDeps,
  kind: DowntimeSkillKind,
  candidate: DowntimeCandidate,
  opts: {
    model: string;
    cwd: string;
    selectionPath?: string;
    selectionReason?: string;
    /** Per-turn locality preference forwarded to the pane (C4-AC1). */
    localPreference?: LocalPreference;
    /**
     * Locality-preference precedence opt-in (WL-0MVNUIW77000VYAX AC4). Set by
     * the plugin's `config()` only: `operator-setting` keeps a persisted
     * setting verbatim, `priority-rule` lets a `low`-priority candidate
     * resolve to `local-preferred`. Absent → legacy caller: forward
     * `localPreference` verbatim and add no marker fields.
     */
    localPreferenceMode?: LocalPreferenceMode;
    /** The attempt's proxy observation, threaded into admission (WL-0MWJE9IEH001R3P1). */
    auditAvailability?: DowntimeHostBudgetAdmissionInput['auditAvailability'];
    /** One tick's blocker-read memo, shared with the selection guard (F3 WL-0MWWMPCD2008HSSP). */
    dependencyRecheckMemo?: DependencyRecheckMemo;
  },
): Promise<DowntimeDispatchOutcome> {
  // Claim-boundary dependency re-check (F3, WL-0MWWMPCD2008HSSP): the LAST gate
  // before the CAS claim, so a peer instance's offer, a resumed/stale selection
  // or any permissive selection path can never claim a dependency-blocked item.
  // Neutral refusal (no strike, no cooldown, no pane) with a stable reason token.
  const dependency = await recheckDependenciesForClaim(
    deps, kind, candidate.id, opts.cwd, opts.dependencyRecheckMemo,
  );
  if (!dependency.ok) return { dispatched: false, reason: dependency.reason };
  const expected = TIER_EXPECTED[kind];
  // Locality preference (WL-0MVNUIW77000VYAX AC4): resolved ONCE at this
  // dispatch boundary — coordination offers, own-backlog fallback, audit-batch
  // continuation, critical-first/normal scans and the legacy tier chain all
  // funnel through here with the candidate in hand, so the priority rule can
  // never diverge between paths. `undefined` = legacy caller (forward
  // `opts.localPreference` verbatim, no marker fields).
  const resolvedLocalPreference = resolveDispatchLocalPreferenceDecision(
    candidate.priority,
    opts.localPreference,
    opts.localPreferenceMode,
  );
  const localPreference = resolvedLocalPreference?.preference ?? opts.localPreference;
  const reservationSizing = readLocalReservationSizing(deps);
  const probeGate = await evaluateAdmissionProbe(deps.probeLocalAdmission, localPreference, candidate, reservationSizing);
  if (probeGate.refusal !== undefined) return probeGate.refusal;
  // Cross-root claim (WL-0MTQ14W7L003II5A): opts.cwd is the item's worklog
  // root — the coordination leader passes the OFFER's root so the CAS claim
  // lands in the item's own database (never the leader's module override).
  //
  // Retired-stage recovery (WL-0MTYL7DX9000MZOH): a candidate stuck on the
  // removed `in_progress` stage never matches the tier's normalised CAS. Claim
  // with its ACTUAL stage as the race-safe guard while atomically migrating to
  // the tier's target — else the validator rejects the claim (wl-error strike).
  const retiredStage = (candidate.stage as string) === 'in_progress';
  // Blocked-status claim (operator change: 'blocked' is an allowable dispatch
  // status). The tier's nominal CAS expects `open`, but a blocked item is
  // selected while `blocked` — the guard must match its ACTUAL status or the
  // claim aborts as stale (`claim-failed`) and the item is never dispatched.
  const claimStatus = candidate.status === 'blocked' ? 'blocked' : expected.status;
  const claimExpected: DowntimeClaimExpected = retiredStage
    ? { status: claimStatus, stage: candidate.stage, assignee: expected.assignee }
    : { ...expected, status: claimStatus };
  // The claim's assignee is the skill-derived dispatcher claim for this tier
  // (`Implement (D)`, …), so the worklist shows WHICH skill is running
  // (WL-0MXL32NYG009SOTL); the retired-stage recovery also migrates the stage.
  const claim = retiredStage
    ? await deps.claimItem(candidate.id, claimExpected, opts.cwd, expected.stage, kind)
    : await deps.claimItem(candidate.id, claimExpected, opts.cwd, undefined, kind);
  if (!claim.ok) {
    return claim.reason === 'stale'
      ? { dispatched: false, reason: 'claim-failed' }
      : { dispatched: false, reason: 'wl-error', error: claim.error ?? 'claim failed' };
  }

  // ── Local capacity reservation gate (parent WL-0MVIKRFP0005JDL8, slice C2) ──
  //
  // The dispatcher never launches without a ticket: it ASKS the proxy for an
  // admission ticket after winning the CAS claim and BEFORE the success
  // marker/spawn — never poll-then-hope. The call rides the existing
  // single-flight poll cadence (this function is reached at most once per
  // tick with a won claim, so there is no second request and no new timer).
  //
  //   - granted → the ticket id is forwarded to the pane, so the session's
  //     first request carries `X-Local-Reservation` (AC1); a grant whose TTL
  //     is below the documented bound is NOT treated as capacity (AC9,
  //     WL-0MVWEZF4Z004UNYT) — it fails open and is recorded `unavailable`;
  //   - refused (`429`) → DEFER with the proxy's `retry_after_s`, roll the
  //     claim back (the item must become selectable again) and never write a
  //     marker or run the spawn path (AC2);
  //   - `remote-ok` dispatch (AC8, WL-0MVWEZF4Z004UNYT) → the reserve call is
  //     SKIPPED and the decision recorded: a remote-ok pane's first request
  //     goes remote, so a granted ticket could never be consumed — reserving
  //     would only reserve capacity the dispatch never uses;
  //   - `unavailable` / throwing client → fail OPEN: proceed exactly as
  //     today, with no ticket, but record WHICH exchange failed (AC4) so a
  //     broken contract can never look like an old proxy (AC3 preserved).
  //
  // A granted ticket is single-use: a marker/spawn failure releases it; the next idle period asks afresh.
  let reservation: DowntimeReservationEvidence | undefined;
  let reservationTicketId: string | undefined;
  let reservationUnavailableReason: string | undefined;
  let reservationSkippedReason: string | undefined;
  if (typeof deps.reserveLocalCapacity === 'function') {
    if (localPreference === 'remote-ok') {
      // AC8: a remote-ok pane cannot consume local capacity (its first
      // request goes remote) — reserve NOTHING and record the decision so
      // the dispatch record explains the missing ticket. `undefined`
      // preference (legacy callers) still reserves (AC3 backcompat).
      reservationSkippedReason = 'remote-ok';
    } else {
      let reserveResult: LocalReservationResult | null = null;
      try {
        reserveResult = await deps.reserveLocalCapacity(buildLocalReservationRequest(candidate, reservationSizing));
      } catch {
        reserveResult = null; // fail-open: a throwing client never blocks dispatch
      }
      if (reserveResult?.status === 'refused') {
        // The proxy's OPEN-vocabulary reason becomes the decision reason (its
        // own distinct header token via decisionHeaderToken) and the deferral
        // advice is carried in the evidence fields (AC2/AC4).
        const rollbackOk = await rollbackClaimForFailure(deps, candidate.id, expected, opts.cwd);
        return {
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
      }
      if (reserveResult?.status === 'granted') {
        if (reserveResult.ticket.ttlSeconds < DEFAULT_RESERVATION_TTL_SECONDS) {
          // AC9: a ticket with less than the documented usable window is
          // already-expired-by-construction — never treated as capacity.
          // Fail open (no ticket forwarded) and name the exchange.
          reservationUnavailableReason = 'ttl-below-bound';
        } else {
          reservationTicketId = reserveResult.ticket.ticketId;
          reservation = {
            admit: true,
            reservationTicket: {
              id: reserveResult.ticket.ticketId,
              grantedAt: new Date().toISOString(),
            },
            projectedWaitS: 0,
          };
        }
      } else if (reserveResult?.status === 'unavailable') {
        // AC4: the proxy answered unusably (wire-contract 400, absent
        // endpoint, server error, timeout, bad body) — fail open but NAME
        // the failing exchange so the record can never again read "plain
        // fail-open" while the contract is broken.
        reservationUnavailableReason = reserveResult.reason;
      }
      // `null` (rare: client without a usable outcome) → plain fail-open,
      // no marker field (AC3: older wiring, today's byte-identical launch).
    }
  }
  // ── Host-wide dispatch-budget admission (WL-0MVXY0YG7009JMHI F3,
  //    audit tier WL-0MVXY0XPF006YUHA F2) ────────────────────────────────
  //
  // ONE ledger read per dispatch attempt, IMMEDIATELY BEFORE the marker is
  // written: both dispatcher paths reach it through `dispatchClaimedTier`, so
  // neither bypasses the machine-wide cap (F3 AC1). EVERY kind is offered to
  // the generic admission (WL-0MWF34932000SNTX F2), and a refusal is a
  // NEUTRAL skip (AC5) with the claim rolled back (AC2/AC3).
  let budgetEvidence: { live: number; max: number } | undefined;
  let budgetReliefEvidence: BudgetReliefEvidence | undefined;
  // The attempt token of THIS dispatch's reservation (WL-0MWFJD5T4003OM91):
  // every later abort path releases with it, never another attempt's entry.
  let budgetAttemptId: string | undefined;
  // Whether this kind RESERVED a slot (WL-0MWF34932000SNTX F2): an uncapped
  // kind is admitted without one, so confirm/abort release are skipped (the
  // historical budgeted kinds keep their release when no admission seam is wired).
  let budgetCapped = kind === 'implement' || kind === 'audit';
  // Audit lease (WL-0MWFJH3NW006F5GN AC3): true once admission ADMITS an
  // AUDIT with a held proxy lease; every terminal path releases the shared GPU.
  let leaseHeld = false;
  if (typeof deps.admitHostDispatch === 'function') {
    let admission: Awaited<ReturnType<NonNullable<DowntimeDispatchDeps['admitHostDispatch']>>> | null = null;
    try {
      admission = await deps.admitHostDispatch({
        itemId: candidate.id,
        kind,
        cwd: opts.cwd,
        auditAvailability: opts.auditAvailability,
      });
    } catch {
      // Fail closed: an admission reader that throws is refused, never admitted.
      admission = null;
    }
    if (admission === null) {
      admission = { admitted: false, live: 0, max: 0, reason: 'host-budget-unknown' };
    }
    budgetEvidence = { live: admission.live, max: admission.max };
    budgetReliefEvidence = admission.budgetRelief;
    budgetAttemptId = admission.attemptId;
    budgetCapped = admission.capped !== false;
    if (!admission.admitted) {
      // Round trip: a granted local-capacity ticket can no longer reach a pane
      // (single-use — recorded released/expired, never reused or leaked), the
      // host-budget entry is released, and the claim is rolled back to its
      // pre-claim status+stage so the item is re-selectable the moment the host
      // frees a slot (AC2/AC3).
      const releasedReservation: DowntimeReservationEvidence | undefined =
        reservation === undefined ? undefined : { ...reservation, reservationReleased: true };
      await releaseHostBudgetForFailure(
        deps,
        kind,
        candidate.id,
        opts.cwd,
        'admission-refused',
        admission.attemptId,
        false,
        budgetCapped,
      );
      const rollbackOk = await rollbackClaimForFailure(deps, candidate.id, expected, opts.cwd);
      return {
        dispatched: false,
        // Never a bare `undefined` reason: an admission seam that refuses
        // without a token still has to report why the tick stopped.
        reason: admission.reason ?? 'host-budget-unknown',
        // The refused tier (WL-0MWDDHVF2004PTYX AC2): lets the caller split a
        // tier-ambiguous `host-budget-unknown` between the audit and the
        // implement rungs of the terminal-reason precedence.
        kind,
        budget: budgetEvidence,
        ...(budgetReliefEvidence !== undefined ? { budgetRelief: budgetReliefEvidence } : {}),
        // The failing exchange on a fail-closed audit read
        // (`audit-budget-unknown`): carried so the hold and the decision entry
        // can name the broken proxy contract (AC3).
        ...(admission.detail !== undefined ? { detail: admission.detail } : {}),
        // The proxy's bounded deferral advice on a 429 audit-lease refusal
        // (WL-0MWFJH3NW006F5GN AC2): honoured as the cooldown carried on the
        // decision entry — the audit tier re-checks after `retry_after_s`.
        ...(admission.retryAfterS !== undefined ? { retryAfterS: admission.retryAfterS } : {}),
        ...(releasedReservation !== undefined ? { reservation: releasedReservation } : {}),
        // A failed rollback leaves the item claimed (no worse than the
        // pre-fix state) — it is still not a spawn.
        ...(rollbackOk ? {} : { error: 'claim rollback failed after host-budget refusal' }),
      };
    }
    if (admission.lease !== undefined) leaseHeld = true;
  }
  // ── Placement: project workspace + item-ID tab, then the fallbacks ──────
  // Resolved HERE, after the last admission gate and immediately before the
  // marker write (WL-0MW5JE0SZ0057K30): provisioning the item-ID tab earlier
  // left an orphaned placeholder pane whenever a gate refused the tick. A
  // provisioning failure happens on an already-claimed item, so it rolls the
  // claim back (and releases the host-budget entry/ticket) through
  // `abortForAnchorUnavailable`, so no orphaned `in_progress` item is left.
  const placement = await resolveDispatchPlacement(deps, {
    cwd: opts.cwd,
    itemId: candidate.id,
  });
  if (!placement.ok) {
    return abortForAnchorUnavailable(
      deps, kind, candidate.id, expected, opts.cwd, reservation, budgetAttemptId,
      leaseHeld, placement.detail, placement.projectWorkspaceMismatch, budgetCapped,
    );
  }
  const anchorId = placement.anchorId;
  const anchorIsTabRoot = placement.anchorIsTabRoot;
  let marked = false;
  // Capture ONE timestamp shared by the success marker and its post-spawn
  // enrichment entry (WL-0MUBVL251006JAQ0 / F6 AC6.2) so the marker readers
  // (last-entry-wins) see an unchanged `dispatchedAt`.
  const dispatchedAt = new Date().toISOString();
  try {
    marked = await deps.recordDispatch(withHostIdentity({
      itemId: candidate.id,
      kind,
      dispatchedAt,
      cwd: opts.cwd,
      title: candidate.title,
      // The worklog stage at dispatch powers the plan/intake change-guard
      // (exclude while the item is still at this stage; release on advancement).
      stage: expected.stage,
      // Selection provenance (WL-0MUBVL251006JAQ0 / F6 AC6.1): which loop
      // selected this candidate and why — makes the log self-explanatory.
      ...(opts.selectionPath !== undefined ? { selectionPath: opts.selectionPath } : {}),
      ...(opts.selectionReason !== undefined ? { selectionReason: opts.selectionReason } : {}),
      // Locality-preference evidence (WL-0MVNUIW77000VYAX AC5): the resolved
      // preference and its machine-readable reason, so an operator can confirm
      // whether the priority rule, the deployment default or an explicit
      // operator setting decided the route. Absent for legacy callers.
      ...(resolvedLocalPreference !== undefined
        ? {
            localPreference: resolvedLocalPreference.preference,
            localPreferenceReason: resolvedLocalPreference.reason,
          }
        : {}),
      // Reservation provenance (parent WL-0MVIKRFP0005JDL8 AC4, slice C2):
      // the marker records the granted ticket so the dispatch can be
      // correlated with the pane's route log. Absent on a fail-open dispatch.
      ...(reservationTicketId !== undefined
        ? {
            reservationTicketId,
            ...(reservation?.reservationTicket !== undefined
              ? { reservationGrantedAt: reservation.reservationTicket.grantedAt }
              : {}),
          }
        : {}),
      // AC4 (WL-0MVWEZF4Z004UNYT): a reserve that was ATTEMPTED but produced
      // no usable outcome is recorded with the failing exchange's name — a
      // broken contract (400) can never look like an old proxy again.
      // Absent when no client is wired or the reserve succeeded/refused.
      ...(reservationUnavailableReason !== undefined
        ? { reservationUnavailable: reservationUnavailableReason }
        : {}),
      // AC8 (WL-0MVWEZF4Z004UNYT): a `remote-ok` dispatch SKIPS the reserve
      // (it could never consume a ticket) and records the decision.
      ...(reservationSkippedReason !== undefined
        ? { reservationSkipped: reservationSkippedReason }
        : {}),
      // Placement attribution (WL-0MWHW3PKX0048ZYL AC3 fallback reason +
      // WL-0MWHCV3PR002WSQM AC4 near-miss): a successful Dispatcher fallback
      // names why the primary path was not used, never hiding a mismatch.
      ...placementAttribution(placement),
    }));
  } catch {
    // Fail-closed: a throwing recordDispatch (stub or regression) is a marker
    // write failure — abort before spawn.
    marked = false;
  }
  if (!marked) {
    // Host-budget release (F3 AC3): a claimed-but-unmarked dispatch never
    // spawns, so its reservation must not outlive it.
    await releaseHostBudgetForFailure(
      deps,
      kind,
      candidate.id,
      opts.cwd,
      'marker-write-failed',
      budgetAttemptId,
      leaseHeld,
      budgetCapped,
    );
    // Marker-write recovery (WL-0MT32F908002YFFA AC1): the CAS claim
    // succeeded but the marker write failed — the item is stranded in
    // `in_progress` with no marker, invisible to all future tiers.
    // Roll back the claim so the next idle period can re-select it.
    //
    // A granted reservation ticket can no longer reach a pane here: record
    // it as released/expired (single-use, never leaked) on the outcome.
    const releasedReservation: DowntimeReservationEvidence | undefined =
      reservation === undefined ? undefined : { ...reservation, reservationReleased: true };
    const rollbackOk = await rollbackClaimForFailure(deps, candidate.id, expected, opts.cwd);
    // Placeholder root-pane cleanup (WL-0MW5JE0SZ0057K30, defence in depth):
    // the item tab WAS provisioned above, but no pane will ever use it. Close
    // the empty root pane (fail-safe — a reused tab's live anchor survives)
    // so the abandoned tab is not left showing a blank pane.
    await closePlaceholderRootPaneBestEffort(deps, {
      cwd: opts.cwd,
      anchorId,
      anchorIsTabRoot,
    });
    if (!rollbackOk) {
      // The item was already moved by a concurrent agent/human — nothing
      // to roll back; report marker-write-failed so the caller can fall
      // through to the next candidate.
      return {
        dispatched: false,
        reason: 'marker-write-failed',
        ...(releasedReservation !== undefined ? { reservation: releasedReservation } : {}),
      };
    }
    return {
      dispatched: false,
      reason: 'claim-rolled-back',
      ...(releasedReservation !== undefined ? { reservation: releasedReservation } : {}),
    };
  }

  const spawn = await deps.spawnAgentPane(
    buildDowntimePrompt(kind, candidate),
    {
      model: opts.model,
      cwd: opts.cwd,
      // Descriptive pane title (WL-0MSJ4E8UA005KG9Y): thread the candidate's
      // title/id so buildDowntimePaneArgs can name the pane
      // `Downtime triggered <kind> <title> - <id>`.
      itemTitle: candidate.title,
      itemId: candidate.id,
      // Request priority (parent AC3): the candidate's raw work-item
      // priority, mapped through the downtime table by the spawn boundary.
      priority: candidate.priority,
      // Dispatcher anchor (C0): split from the dedicated Dispatcher anchor
      // pane so this pane lands in the Dispatcher workspace regardless of
      // leadership. Only set when the anchor resolved (never a bare
      // undefined key — legacy callers keep their exact opts shape).
      ...(anchorId !== undefined ? { anchorId } : {}),
      // Granted reservation ticket (slice C2 AC1): forwarded to the pane so
      // its first request carries `X-Local-Reservation`. Absent on a
      // fail-open (older proxy) dispatch.
      ...(reservationTicketId !== undefined ? { reservationTicketId } : {}),
      // Per-turn locality preference (slice C4 AC1): forwarded to the pane so
      // the extension sends `X-Local-Preference` and writes the route log.
      // WL-0MVNUIW77000VYAX: the value resolved above (priority rule /
      // explicit setting) is what reaches the wire. Absent → today's
      // byte-identical launch (fail-open C4-AC3).
      ...(localPreference !== undefined ? { localPreference } : {}),
    },
  );
  if (!spawn.ok) {
    // Host-budget release (F3 AC3): the pane never appeared, so the reserved
    // slot is given back before the (long) failure-trace path below.
    await releaseHostBudgetForFailure(
      deps,
      kind,
      candidate.id,
      opts.cwd,
      'spawn-failed',
      budgetAttemptId,
      leaseHeld,
      budgetCapped,
    );
    // Placeholder root-pane cleanup (WL-0MW5JE0SZ0057K30, defence in depth):
    // the item tab was provisioned but the split failed, so the blank root
    // pane is the only thing left in the tab. Close it (fail-safe — a live
    // anchor is never closed) before the failure-trace path returns.
    await closePlaceholderRootPaneBestEffort(deps, {
      cwd: opts.cwd,
      anchorId,
      anchorIsTabRoot,
    });
    // The granted ticket could not be forwarded to a pane: it is single-use,
    // so it is DROPPED here (the next idle period asks for a fresh one) and
    // recorded as released/expired — never leaked or reused.
    const released: DowntimeReservationEvidence | undefined =
      reservation === undefined ? undefined : { ...reservation, reservationReleased: true };
    // Spawn-failure freshness re-check (WL-0MT8KSTOE00871E7): between
    // selection and spawn, a valid audit may have been recorded. If so, the
    // pane is moot — do NOT record a failure trace or comment. The failure
    // was against a stale/unaudited state that no longer exists.
    if (kind === 'audit') {
      try {
        const fresh = await deps.hasFreshAudit(candidate.id, opts.cwd);
        if (fresh) {
          sinkFromDeps(deps)(`Downtime spawn-failed skip: fresh audit recorded during interim (item ${candidate.id})`);
          await rollbackClaimForFailure(deps, candidate.id, expected, opts.cwd); // WL-0MXRJ6TI3007W4YV
          // Skip the failure trace — the pane was dispatched against a stale
          // candidate; do NOT log as a failure.
          return {
            dispatched: false,
            reason: 'spawn-failed',
            error: spawn.error,
            exitCode: spawn.exitCode,
            ...(released !== undefined ? { reservation: released } : {}),
          };
        }
      } catch {
        // Fail-open on the freshness check: if we can't verify, log the
        // failure trace as normal (conservative default).
      }
    }
    // Failure trace (WL-0MSLWJ3I70031Z8U AC2): the audit log distinguishes
    // "attempted" (failed spawn) from "opened" (success marker) — append
    // an outcome:'spawn-failed' entry with the error/exit trace. Fail-
    // closed: audit logging must never crash the worker, so a throwing
    // trace is swallowed (the stderr line in spawnDowntimePane is the
    // transient trail; the marker already stands).
    try {
      await deps.recordDispatchFailure(withHostIdentity({
        itemId: candidate.id,
        kind,
        dispatchedAt: new Date().toISOString(),
        cwd: opts.cwd,
        title: candidate.title,
        stage: expected.stage,
        error: spawn.error,
        exitCode: spawn.exitCode,
      }));
    } catch {
      // fail-closed: audit logging must never crash the worker
    }
    // Spawn-failure recovery (WL-0MT32F908002YFFA AC2/AC4): the pane never
    // appeared, so the claim left the item in `in_progress` with no agent.
    // Roll the claim back to its pre-claim status+stage (audit → completed/
    // in_review, every other tier → open at the same stage). Combined with
    // the non-excluding spawn-failed marker, the item is re-selectable on the
    // next idle period (immediate re-dispatch, the documented decision); the
    // failure trace stays in the rolling log and the outcome is not success.
    // Fail-closed: a rollback failure leaves the item claimed (no worse than
    // the pre-fix state).
    await rollbackClaimForFailure(deps, candidate.id, expected, opts.cwd);
    return {
      dispatched: false,
      reason: 'spawn-failed',
      error: spawn.error,
      exitCode: spawn.exitCode,
      ...(released !== undefined ? { reservation: released } : {}),
    };
  }

  // Root-pane cleanup (WL-0MU2EOHK900425VU): a project-workspace item tab is
  // provisioned with herdr's initial root pane that is only used as the split
  // anchor for the FIRST dispatch. Close that root pane once the dispatch pane
  // has spawned, but never one already carrying a downtime label (a live
  // agent). Best-effort; shared with the pre-spawn abort paths.
  await closePlaceholderRootPaneBestEffort(deps, {
    cwd: opts.cwd,
    anchorId,
    anchorIsTabRoot,
  });

  // Post-spawn enrichment (WL-0MUBVL251006JAQ0 / F6 AC6.2/AC6.3): best-effort
  // resolve the spawned pane's id and append a second entry copying the marker
  // fields. Fail-open: any failure never blocks the dispatch; an unresolved
  // pane is recorded as `paneId: null`.
  await recordDispatchEnrichmentBestEffort(deps, withHostIdentity({
    itemId: candidate.id,
    kind,
    dispatchedAt,
    cwd: opts.cwd,
    title: candidate.title,
    stage: expected.stage,
    // WL-0MWF34932000SNTX F2: an uncapped kind reserved nothing, so it must
    // not be confirmed into the ledger.
    budgetCapped,
    ...(opts.selectionPath !== undefined ? { selectionPath: opts.selectionPath } : {}),
    ...(opts.selectionReason !== undefined ? { selectionReason: opts.selectionReason } : {}),
    // Copy the locality evidence onto the enrichment entry too
    // (WL-0MVNUIW77000VYAX AC5) so the last-entry-wins readers never lose it.
    ...(resolvedLocalPreference !== undefined
      ? {
          localPreference: resolvedLocalPreference.preference,
          localPreferenceReason: resolvedLocalPreference.reason,
        }
      : {}),
  }));

  return { dispatched: true, candidate, kind, ...(budgetReliefEvidence !== undefined ? { budgetRelief: budgetReliefEvidence } : {}), ...(probeGate.evidence !== undefined ? { capacityProbe: probeGate.evidence } : {}) };
}

/**
 * Best-effort pane-id resolution + enrichment append (WL-0MUBVL251006JAQ0 /
 * F6). Never throws and never affects the dispatch outcome. Resolves the pane
 * by matching a live downtime pane's label suffix to the item id; a missing
 * dep or any failure records `paneId: null`.
 */
export async function recordDispatchEnrichmentBestEffort(
  deps: DowntimeDispatchDeps,
  base: {
    itemId: string;
    kind: DowntimeSkillKind;
    dispatchedAt: string;
    cwd: string;
    title?: string;
    stage?: string;
    /** Whether this dispatch reserved a ledger slot (`false` ⇒ never record). */
    budgetCapped?: boolean;
    selectionPath?: string;
    selectionReason?: string;
    /** Resolved locality preference + reason copied from the success marker. */
    localPreference?: LocalPreference;
    localPreferenceReason?: LocalPreferenceReason;
  },
): Promise<void> {
  if (typeof deps.recordDispatchEnrichment !== 'function') return; // legacy callers
  let paneId: string | null = null;
  try {
    if (typeof deps.getRunningDowntimePanes === 'function') {
      const panes = await deps.getRunningDowntimePanes(base.cwd);
      if (panes.ok && Array.isArray(panes.records)) {
        const match = panes.records.find(
          (rec) => isDowntimePaneLabel(rec.label) && paneItemIdFromLabel(rec.label) === base.itemId,
        );
        paneId = match?.paneId ?? null;
      }
    }
  } catch {
    paneId = null; // fail-open — never block the dispatch on a pane lookup
  }
  // Host-budget confirm (WL-0MVXY0YG7009JMHI F3 AC3): a reserved entry only
  // counts toward the machine-wide cap once its pane id is known (the ledger's
  // fresh-pane liveness rule), so the resolved id is written back before the
  // enrichment entry. Best-effort — an unresolved pane id (null) or a failing
  // seam never affects the dispatch, and the pane-close release remains the
  // backstop so no entry leaks permanently.
  if (
    paneId !== null &&
    base.budgetCapped !== false &&
    typeof deps.confirmHostDispatch === 'function'
  ) {
    try {
      await deps.confirmHostDispatch(base.itemId, base.kind, paneId, base.cwd);
    } catch {
      // fail-open: the reservation is still released when the pane closes
    }
  }
  try {
    await deps.recordDispatchEnrichment({
      ...base,
      paneId,
      enrichment: true,
      // Never comment twice for one dispatch (the success marker already did).
      noItemComment: true,
    });
  } catch {
    // fail-open: enrichment logging must never crash the worker
  }
}

/**
 * Dispatch one due scheduled prompt (WL-0MSS1Q5ER007QDKX). Unlike the
 * worklog tiers there is NO work item: no pre-dispatch claim, no wl item
 * comment. Fixed pipeline, fail-closed at every boundary:
 *
 *  1. PERSIST first: `lastTriggeredAt` is written to the config (atomic
 *     tmp+rename) BEFORE anything else. A persist failure ABORTS the
 *     dispatch — an unrecorded dispatch never runs (AC4) — and the entry
 *     stays due for the next idle slot.
 *  2. Rolling-log MARKER (kind `scheduled`) before the pane spawns: a
 *     marker failure ALSO aborts before the spawn (fail-closed).
 *  3. SPAWN the pane through the existing send-to-pi.sh path running the
 *     prompt text, named `Downtime <entryId>` (--no-focus, --cwd, --model).
 *     The entry's `priority` (default `high`, see `scheduled-prompts.ts`) is
 *     forwarded so the pane runs with `HERDR_REQUEST_PRIORITY=high` (→
 *     `X-Priority: high`): maintenance routines must not be starved behind
 *     peak-period contention (WL-0MVIDWJ090090J3Q AC3).
 *     A handled spawn failure appends an outcome:'spawn-failed' trace and
 *     resolves 'spawn-failed' (the outcome is NOT success); the marker and
 *     the persisted lastTriggeredAt stand (the entry is not re-selected
 *     until its frequency elapses — a best-effort cadence tolerates the
 *     failed run).
 */
export async function dispatchScheduledPrompt(
  deps: DowntimeDispatchDeps,
  prompt: ScheduledPrompt,
  opts: {
    model: string;
    cwd: string;
    localPreference?: LocalPreference;
    /**
     * Locality-preference precedence opt-in (WL-0MVNUIW77000VYAX AC4/AC5).
     * A scheduled prompt has no WORK ITEM and therefore no work-item
     * priority, so the locality rule yields the deployment default
     * (`default`) or the explicit operator setting (`operator-setting`).
     * (Its per-entry request `priority` is a separate field — see
     * `scheduled-prompts.ts` — and does not feed the locality rule.)
     */
    localPreferenceMode?: LocalPreferenceMode;
  },
): Promise<DowntimeDispatchOutcome> {
  const at = new Date().toISOString();
  // Scheduled prompts have no WORK-ITEM priority: the locality rule can only
  // leave the deployment default in place (or honour an explicit operator
  // setting).
  const resolvedLocalPreference = resolveDispatchLocalPreferenceDecision(
    undefined, opts.localPreference, opts.localPreferenceMode, BACKGROUND_LOCAL_PREFERENCE,
  );

  // Dispatcher anchor (C0 WL-0MTR01EU7005SYZG): scheduled-prompt panes are
  // downtime-worker spawns too — resolve the dedicated Dispatcher anchor
  // BEFORE the trigger persist so a provisioning failure degrades to "no
  // dispatch this cycle" without consuming the scheduled entry (it stays
  // due for the next idle slot). Absent dep (legacy/test callers) → no
  // anchor, legacy current-pane behavior.
  let anchor: DispatcherAnchor | null = null;
  if (typeof deps.getDispatcherAnchor === 'function') {
    try {
      anchor = await deps.getDispatcherAnchor(opts.cwd);
    } catch {
      anchor = null; // fail-closed on any anchor error
    }
    if (anchor === null) {
      return { dispatched: false, reason: 'anchor-unavailable' };
    }
  }
  const anchorId = anchor?.paneId;

  // 1. Persist lastTriggeredAt (atomic tmp+rename). A failure aborts BEFORE
  // the log marker or the spawn — an unrecorded dispatch never runs and the
  // entry remains due (AC4 fail-closed).
  const persisted = await deps.recordScheduledPromptTrigger(opts.cwd, prompt.id, at);
  if (!persisted) {
    return { dispatched: false, reason: 'marker-write-failed' };
  }

  // 2. Rolling-log marker (kind `scheduled`, noItemComment — there is no
  // work item to comment). A marker failure aborts BEFORE the spawn.
  let marked = false;
  try {
    marked = await deps.recordDispatch(withHostIdentity({
      itemId: prompt.id,
      kind: 'scheduled',
      dispatchedAt: at,
      cwd: opts.cwd,
      title: `Scheduled prompt: ${prompt.prompt}`,
      noItemComment: true,
      selectionPath: 'scheduled-prompt',
      selectionReason: 'scheduled-due',
      // Locality evidence (WL-0MVNUIW77000VYAX AC5): scheduled prompts have no
      // priority, so the reason is `default` (deployment default) or
      // `operator-setting`. Absent for legacy callers.
      ...(resolvedLocalPreference !== undefined
        ? {
            localPreference: resolvedLocalPreference.preference,
            localPreferenceReason: resolvedLocalPreference.reason,
          }
        : {}),
    }));
  } catch {
    // Fail-closed: a throwing recordDispatch (stub or regression) is a
    // marker write failure — abort before spawn.
    marked = false;
  }
  if (!marked) {
    return { dispatched: false, reason: 'marker-write-failed' };
  }

  // 3. Spawn the pane running the prompt text, named `Downtime <entryId>`.
  // Snapshot the live dispatch panes so the success path can name the new pane.
  const panesBeforeSpawn = await runningDowntimePaneIdsBestEffort(deps, opts.cwd);
  const spawn = await deps.spawnAgentPane(prompt.prompt, {
    model: opts.model,
    cwd: opts.cwd,
    paneName: `Downtime ${prompt.id}`,
    // Per-entry request priority (WL-0MVIDWJ090090J3Q AC3): `high` unless the
    // entry declares otherwise, so the maintenance routines are served during
    // peak periods. `spawnAgentPane` forwards it to
    // `buildDowntimeSpawnOptions` → `HERDR_REQUEST_PRIORITY` (the downtime
    // table maps `high` → `high`, `critical` → `high`).
    priority: resolveScheduledPromptPriority(prompt),
    ...(anchorId !== undefined ? { anchorId } : {}),
    // Scheduled/background work defaults to `remote-ok` (C4-AC1): it must
    // never queue local capacity the operator may need for interactive work.
    // WL-0MVNUIW77000VYAX: an explicit operator setting still wins; otherwise
    // the resolved deployment default is forwarded.
    localPreference:
      resolvedLocalPreference?.preference ?? opts.localPreference ?? BACKGROUND_LOCAL_PREFERENCE,
  });
  if (!spawn.ok) {
    // Failure trace (WL-0MSLWJ3I70031Z8U AC2 pattern): the audit log
    // distinguishes "attempted" (failed spawn) from "opened" (success
    // marker). Fail-closed: audit logging must never crash the worker, so a
    // throwing trace is swallowed (the marker + persisted trigger already
    // stand).
    try {
      await deps.recordDispatchFailure({
        itemId: prompt.id,
        kind: 'scheduled',
        dispatchedAt: new Date().toISOString(),
        cwd: opts.cwd,
        title: `Scheduled prompt: ${prompt.prompt}`,
        noItemComment: true,
        error: spawn.error,
        exitCode: spawn.exitCode,
      });
    } catch {
      // fail-closed: audit logging must never crash the worker
    }
    return {
      dispatched: false,
      reason: 'spawn-failed',
      error: spawn.error,
      exitCode: spawn.exitCode,
    };
  }
  // Repoint the Dispatcher anchor, then retire the workspace's initial terminal.
  await retireDispatcherInitialTerminalBestEffort(
    deps, opts.cwd, anchor, panesBeforeSpawn, spawn.paneId);
  return { dispatched: true, kind: 'scheduled' };
}
