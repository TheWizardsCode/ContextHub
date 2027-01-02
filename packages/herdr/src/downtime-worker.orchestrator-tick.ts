/**
 * packages/herdr/src/downtime-worker.orchestrator-tick.ts — the downtime
 * worker's per-tick state machine.
 *
 * Single responsibility: drive ONE tick — the enabled/disable-marker gates,
 * leader election + coordination check-in, the pane-lifecycle/reaper
 * maintenance passes, the no-candidate cooldown gate and the poll/evaluate
 * phase. Extracted from `downtime-worker.ts` by WL-0MVLII2080074S5L; every
 * tick phase takes the shared `OrchestratorContext` (plan option A); the
 * moved blocks are verbatim — no decision, threshold, ordering or log
 * message changed.
 *
 * Parent: WL-0MVF3F9A7000HKP7 (decompose the `downtime-worker.ts` god class).
 */
import { getEntry, hasPeerOffer, pruneDeadEntries, readCoordinationFile, upsertLeader } from './coordination.js';
import { appendCoordinationLogEntry, coordinationLogPolicyFromConfig } from './downtime-log.js';
import { logPrunedEntries } from './downtime-log-coordination.js';
import { DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS } from './capacity-starvation.js';
import { disableMarkerExists } from './downtime-disable-marker.js';
import { cleanupStaleElection } from './leader-election.js';
import { runCoordinationCheckIn } from './downtime-worker.coordination-checkin.js';
import {
  countFreeUnownedSlots,
  evaluateIdle,
  perSlotGlobalIdleChecks,
  pollShowsLocalActivity,
  usablePerSlotSlots,
} from './downtime-worker.idle.js';
import {
  DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS,
  DOWNTIME_AUDIT_MIN_FREE_SLOTS,
  DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS,
  DOWNTIME_PANE_LIFECYCLE_INTERVAL_MS,
  PANE_LIFECYCLE_MONITOR_ENABLED,
  capacityEvidence,
  reportedIdleSeconds, resolveRequiredFreeSlots,
} from './downtime-worker.constants.js';
import {
  monitorDispatchedPanes,
  paneLifecycleErrMsg,
  paneLifecycleWarn,
} from './downtime-worker.pane.js';
import {
  probeCoordinationLeafAuditAdmission,
  probeLeafAuditAdmission,
  type LeafAuditAdmission,
} from './downtime-worker.gates.js';
import { paneCloseReaperDue } from './pane-close-scheduler.js';
import { maybeRunBudgetReconcilePass } from './downtime-worker.budget-reconcile.js';
import { maybeRunDispatcherClaimSweepPass } from './dispatcher-claim-sweep-pass.js';
import { maybeRunAuditLeaseRenewPass } from './downtime-worker.audit-lease-renew.js';
import { maybeRunFairnessSelfCheckPass } from './downtime-worker.fairness-selfcheck.js';
import { capacityWithBranchEvidence } from './downtime-worker.branch-evidence.js';
import {
  admitDispatch,
  batchMetadata,
  performDispatch,
  recordDecision,
  type OrchestratorConfig,
  type OrchestratorContext,
  type PollEvaluation,
} from './downtime-worker.orchestrator-dispatch.js';
import type { OrchestratorTickResult } from './downtime-worker.orchestrator-dispatch.js';
import { recordUnusablePollTick } from './downtime-worker.unusable-poll.js';
import type { LlamaSlot, LlamaStatus } from './downtime-worker.types.js';
// ── Tick phases ────────────────────────────────────────────────────────

/**
 * The enabled/disable gate result: `null` = dispatch enabled (continue);
 * `{ offerOnly: true }` = dispatch disabled but offer-only mode is on
 * (WL-0MWDDHOK6009GJCC — the tick proceeds to the offer-only check-in, then
 * stops); `OrchestratorTickResult` = a fully stopped tick (disabled, no
 * offer). The decision is made HERE and nowhere else, so a passive instance
 * can never reach the election/dispatch phases by a refactor reordering.
 */
export type EnabledGateResult = OrchestratorTickResult | ({ offerOnly: true }) | null;

/**
 * The enabled / durable-disable-marker gates (WL-0MTTSWC1X005P4VD): return a
 * stopped tick when the worker is toggled off or a manual `d` marker is live,
 * else null. Offer-only mode (WL-0MWDDHOK6009GJCC): when dispatch is disabled
 * but `downtimeOfferOnly` is on, return `{ offerOnly: true }` so the tick
 * still checks in and offers this root to the fleet leader — it never polls,
 * claims or spawns (the offer-only path returns before those phases).
 */
export function applyEnabledGates(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
): EnabledGateResult {
  // Short-circuit on the EFFECTIVE enabled state (override ?? settings):
  // while toggled off the worker performs no proxy polling, no idle
  // tracking, and no dispatch — exactly the settings-disabled path.
  if (!(ctx.override ?? cfg.enabled)) {
    ctx.activeAuditBatch = null; // disabled → no carried batch window
    if (cfg.offerOnly === true) return { offerOnly: true };
    return { polled: false, dispatched: false, idle: false };
  }
  // ── Live marker gate (MANUAL `d`-toggle semantics only) ──────────
  // WL-0MTTSWC1X005P4VD removed the sprint-complete auto-disable that
  // used to write/clear this marker from queue depth (RCA root cause A:
  // `completed/in_review >= browseItemCount` halted ALL dispatch AND the
  // coordination check-in — the 21:53Z silence with no log lines). Queue
  // depth NEVER stops the worker here: the producer review policy only
  // holds non-critical implement dispatch (see the shared review-queue
  // gate in dispatchDowntimeWork / dispatchFromCoordination), so audits
  // (the queue drain), plan, intake, critical implements and the
  // coordination check-in all continue regardless of queue depth.
  //
  // The marker is now written ONLY by the manual `d` toggle; a live
  // gate respects a manually toggled marker immediately (not just at
  // construction) so a disable survives a pane/plugin restart and is
  // honoured cross-process.
  if (disableMarkerExists(cfg.cwd) && ctx.override === null) {
    ctx.activeAuditBatch = null; // disabled → no carried batch window
    if (cfg.offerOnly === true) return { offerOnly: true };
    return { polled: false, dispatched: false, idle: false };
  }
  return null;
}

/**
 * One coordination CHECK-IN cycle (WL-0MTMPSCL8000O45H, WL-0MTEZ4XZJ006Y9U7,
 * WL-0MW1VINII003IL7R): when the periodic cadence is due (or an immediate
 * re-offer is pending), recompute this instance's most-important item via
 * `runCoordinationCheckIn` and apply the cooldown-cancel semantics.
 *
 * Shared verbatim by the leader/peer path and the offer-only path
 * (WL-0MWDDHOK6009GJCC AC6) — a passive instance's entry is produced by
 * exactly the same computation, filters and staleness semantics as an active
 * one's, so the leader's dispatch-time re-validation sees a passive offer
 * indistinguishably from an active one (no leader change required).
 *
 * Immediate re-offer when the owner's entry was removed by the leader's
 * dispatch (WL-0MTMPSCL8000O45H AC2); fail-open on an unreadable file; never
 * while paused or while the last check-in offered nothing (churn guard).
 * Fail-safe: a throwing check-in never crashes the tick; a `{ok:false}`
 * computation keeps the existing entry and never touches a peer's (AC5).
 *
 * Returns whether the cadence was due (a check-in ran) so the leader path
 * can decide whether to write its leader-block heartbeat on the same cadence.
 */
async function runCheckInCycle(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  checkInIntervalMs: number,
): Promise<boolean> {
  let reOfferDue = false;
  try {
    const notPaused = ctx.cooldownUntil === null || Date.now() >= ctx.cooldownUntil;
    reOfferDue =
      notPaused
      && !disableMarkerExists(cfg.cwd)
      && !ctx.lastOfferEmpty
      && getEntry(ctx.opts.coordinationDir!, ctx.instanceId) === null;
  } catch {
    reOfferDue = false;
  }
  if (!(reOfferDue || ctx.lastCheckInAt === null || tickNow - ctx.lastCheckInAt >= checkInIntervalMs)) {
    return false;
  }
  ctx.lastCheckInAt = tickNow;
  try {
    const checkIn = await runCoordinationCheckIn(ctx.opts.deps, {
      cwd: cfg.cwd,
      coordinationDir: ctx.opts.coordinationDir!,
      instanceId: ctx.instanceId,
      browseItemCount: cfg.browseItemCount,
      markerStaleWindowMs: cfg.markerStaleWindowMs,
      nonTerminalCooldownMs: cfg.nonTerminalCooldownMs,
      maxAttempts: cfg.maxAttempts, ...(cfg.overnightSettings !== undefined ? { overnightSettings: cfg.overnightSettings } : {}),
      coordinationLogPolicy: coordinationLogPolicyFromConfig(cfg),
    }, tickNow);
    ctx.lastOfferEmpty = checkIn.offered === null;
    // WL-0MTEZ4XZJ006Y9U7 (AC2): any successful write (re-offer, emptied
    // entry or a CLI-healthy no-write) proves CLI health, and a peer entry
    // observed during the pause proves the backlog is not empty — either
    // cancels the no-candidate pause so polling/dispatch resumes this tick
    // (WL-0MVP7QHUB003ZA2A AC3; fail-safe: an unreadable file resolves no
    // peer and leaves the pause exactly as it is). A re-offer proves the
    // backlog is dispatchable again — the pause must never suppress the only
    // mechanism that re-offers work once the coordination file empties.
    if (checkIn.updated || checkIn.offered !== null) {
      ctx.cooldownUntil = null;
      ctx.errorStrikes = 0;
    } else if (ctx.cooldownUntil !== null && checkIn.offered !== null) {
      // File already holds the same entry (no write needed) but CLI healthy
      // — also cancel so stale-file probes don't keep the pause alive.
      ctx.cooldownUntil = null;
      ctx.errorStrikes = 0;
    } else if (ctx.cooldownUntil !== null && hasPeerOffer(
      readCoordinationFile(ctx.opts.coordinationDir!)?.entries ?? [],
      ctx.instanceId,
      { nowMs: Date.now() },
    )) {
      // Coordination check-in cancels, peer presence cancels (parent
      // WL-0MVP7QHUB003ZA2A AC3).
      ctx.cooldownUntil = null;
      ctx.errorStrikes = 0;
    }
  } catch {
    // Fail-safe: a throwing check-in (stub or regression) must never
    // crash the worker — retried at the next cadence.
  }
  return true;
}

/**
 * Leader election + coordination check-in (parent WL-0MST3OJ8S0001ROL
 * AC1/AC2/AC3): self-heal, re-derive leadership every tick, take over a
 * stale lease, then run this instance's check-in. Returns the tick's clock
 * reading plus a stop result when this instance is not the leader.
 */
export async function runLeaderElectionAndCheckIn(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
): Promise<{ tickNow: number; stop: OrchestratorTickResult | null }> {
  // ── Leader election + coordination check-in (parent
  // WL-0MST3OJ8S0001ROL AC1/AC2/AC3) ───────────────────────────────────
  // In legacy mode (no coordinationDir) this whole block is skipped: no
  // election, no check-in — the worker is always the leader and uses the
  // direct tier chain below (pre-refactor behavior).
  const tickNow = Date.now();
  if (ctx.leaderManager !== null) {
    // ── F5 (WL-0MTF4ABQN0043F4V): self-heal + re-derive EVERY tick ──
    // The pre-fix code derived `leaderState` ONCE at creation and only
    // updated it inside the takeover branch — a lease that expired
    // mid-pause (worker's tick loop stalled in the no-candidate
    // cooldown) left the worker dispatching with a cached leaderState
    // as a zombie. Two changes fix this:
    //
    //  AC2 — self-heal FIRST. refreshLease() now renews only an OWNED
    //  lease regardless of validity (F4 ownership check), so an
    //  owned-but-EXPIRED lease is renewed here instead of silently
    //  no-oped. This must run before the isLeader() re-derivation
    //  below: detectStaleLeader() returns false for our OWN lease, so
    //  without it an expired owned lease would fall through BOTH the
    //  leader branch (isLeader() false) AND the takeover branch
    //  (hasLease true, detectStaleLeader false) — the self-heal would
    //  be starved. Foreign/missing leases are untouched (refreshLease
    //  no-ops on those — F4 fail-safe).
    ctx.leaderManager.refreshLease();
    //  AC1 — re-derive leadership every tick (one cheap lease-file
    //  read): a lease that expired mid-pause routes this worker OUT of
    //  zombie dispatch; if ANOTHER instance won the lease during the
    //  pause, this re-derived state yields — never fights the new
    //  leader (AC4).
    ctx.leaderState = ctx.leaderManager.isLeader();
    if (ctx.leaderState) {
      // Leader: self-heal already ran above (fresh acquiredAt this
      // tick — each proxy-poll cycle extends the 5-minute lease,
      // AC2). A failed refresh (rename/IO) is fail-safe: the existing
      // lease stands until it expires, then a new election runs.
    } else if (!ctx.leaderManager.hasLease() || ctx.leaderManager.detectStaleLeader()) {
      // No leader exists yet (fresh election) OR the elected leader's
      // lease expired (crash / idle) — try to take over NOW. Stale
      // state is cleaned first (an expired lease, or an orphaned lock
      // without a lease, must not block the new election). On success
      // we become the leader this tick; on lock contention (another
      // instance won first — its cleanup+no-op or a valid lease) we
      // stay non-leader and retry on a later tick. Fail-safe: a failed
      // election leaves us non-leader (no dispatch).
      cleanupStaleElection({ worklogDir: ctx.opts.coordinationDir! });
      ctx.leaderManager.attemptElection();
      ctx.leaderState = ctx.leaderManager.isLeader();
      if (ctx.leaderState) ctx.leaderManager.refreshLease();
      // Audit trail (WL-0MSXHAE290067VAL): log the leadership win —
      // initial election or takeover after a stale-lease detection.
      if (ctx.leaderState) {
        void appendCoordinationLogEntry(
          cfg.cwd,
          {
            kind: 'coordination',
            operation: 'election',
            instanceId: ctx.instanceId,
            at: new Date(tickNow).toISOString(),
          },
          coordinationLogPolicyFromConfig(cfg),
        );
        // On a leadership win the block is written IMMEDIATELY rather than at
        // the next check-in: a takeover must name the new dispatcher at once,
        // and a fresh leader has no recorded decision yet (null token) so the
        // block can never inherit the previous holder's stale refusal
        // (WL-0MW1VINII003IL7R).
        upsertLeader(ctx.opts.coordinationDir!, {
          instanceId: ctx.instanceId,
          worklogRoot: cfg.cwd,
          lastDecisionReason: ctx.lastDecisionReason,
          lastDecisionAt:
            ctx.lastDecisionAt > 0 ? new Date(ctx.lastDecisionAt).toISOString() : null,
          lastUpdated: new Date(tickNow).toISOString(),
        });
      }
    }

    // Dead-entry prune (WL-0MWFJTKGM006BHLQ): leader-only, before check-in.
    // Window = live `downtimeCoordinationEntryStaleMs` (WL-0MWFJTULD005DTQI); absent → the default constant.
    if (ctx.leaderState) {
      const { pruned, staleWindowMs } = pruneDeadEntries(ctx.opts.coordinationDir!, { nowMs: tickNow, leaderInstanceId: ctx.instanceId, staleWindowMs: cfg.coordinationEntryStaleMs });
      await logPrunedEntries(cfg.cwd, pruned, staleWindowMs, new Date(tickNow).toISOString(), coordinationLogPolicyFromConfig(cfg));
    }

    // Coordination check-in (parent AC3 — first on startup, then every
    // 5 min, WL-0MTMPSCL8000O45H): recompute THIS instance's most-
    // important item and verify/update its entry in the shared
    // coordination file. Runs for leader AND non-leader alike — every
    // instance contributes its most important item; the single elected
    // leader dispatches from the list. Leader every 4 min
    // (WL-0MTOCBP1D009P4U3); clamp ≥ 60 s.
    //
    // Leader visibility (WL-0MW1VINII003IL7R): the elected leader's identity
    // and decision token are recorded in a separate `leader` block
    // (`upsertLeader`). The check-in removes the leader's OWN offer whenever
    // its window is empty ("no dead offers"), so before this the one instance
    // permitted to dispatch could be absent entirely — the 2026-11-04 outage
    // showed five offers and no dispatcher for eight hours. Evidence only.
    //
    // The check-in cycle itself (reOfferDue probe, cadence gate, the
    // `runCoordinationCheckIn` call and the cooldown-cancel semantics) now
    // lives in `runCheckInCycle` — shared verbatim with the offer-only path
    // (WL-0MWDDHOK6009GJCC AC6), so a passive instance's entry is produced by
    // exactly the same computation and staleness semantics as an active one's.
    const effectiveCheckInMs = ctx.leaderState ? ctx.leaderCheckInMs : ctx.checkInIntervalMs;
    const checkInRan = await runCheckInCycle(ctx, cfg, tickNow, effectiveCheckInMs);
    // Leader-block heartbeat (WL-0MW1VINII003IL7R): record the dispatcher
    // and its latest decision token regardless of the check-in's offer
    // outcome — the empty-window case is precisely the one that used to be
    // invisible. Written after the check-in so the block never races the
    // offer upsert for the lock, and OUTSIDE the check-in's try so a
    // throwing check-in cannot suppress it. `upsertLeader` is itself
    // fail-safe. Only on a due cycle (the heartbeat cadence is the check-in
    // cadence) and only while holding the lease — a passive offer-only
    // instance never presents as the dispatcher.
    if (checkInRan && ctx.leaderState) {
      upsertLeader(ctx.opts.coordinationDir!, {
        instanceId: ctx.instanceId,
        worklogRoot: cfg.cwd,
        lastDecisionReason: ctx.lastDecisionReason,
        lastDecisionAt:
          ctx.lastDecisionAt > 0 ? new Date(ctx.lastDecisionAt).toISOString() : null,
        lastUpdated: new Date(tickNow).toISOString(),
      });
    }

    // Non-leader short-circuit (AC4): no proxy polling, no idle
    // tracking, no dispatch — the check-in above is the instance's only
    // coordination activity. (Lease takeover was handled above.)
    if (!ctx.leaderState) {
      ctx.activeAuditBatch = null; // leadership lost → the batch window ends
      return { tickNow, stop: { polled: false, dispatched: false, idle: false } };
    }
  }
  return { tickNow, stop: null };
}

/**
 * Offer-only tick (WL-0MWDDHOK6009GJCC): the ENTIRE pre-dispatch portion of a
 * dispatch-DISABLED + `downtimeOfferOnly` tick. Runs only the coordination
 * check-in (the same computation/cadence/staleness semantics as the active
 * path — AC6) and then stops: leader election/lease, proxy poll, CAS claim,
 * dispatch-marker write, host-budget reservation and pane spawn are all
 * structurally unreachable because this function returns a stopped result
 * before `runLeaderElectionAndCheckIn`, `pollAndEvaluate` and
 * `performDispatch` are ever called on this path.
 *
 * The passive instance NEVER takes the leader lease and never writes the
 * leader-block heartbeat — it uses the non-leader check-in cadence
 * (`checkInIntervalMs`) regardless of any stale `leaderState` cache, so it
 * can never present as the dispatcher. Legacy mode (no coordinationDir) has
 * no shared file to check in to — a pure no-op stop. Fail-open (AC5): a
 * failed offer computation or write keeps the previous entry and never
 * throws out of the tick.
 */
async function runOfferOnlyCheckIn(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
): Promise<OrchestratorTickResult> {
  const tickNow = Date.now();
  if (ctx.leaderManager !== null) {
    await runCheckInCycle(ctx, cfg, tickNow, ctx.checkInIntervalMs);
  }
  ctx.activeAuditBatch = null; // no carried batch window in a stopped tick
  return { polled: false, dispatched: false, idle: false };
}
/**
 * Pane-lifecycle monitor + pane-close reaper passes (WL-0MU308WSF0002JWN,
 * WL-0MUJL1NAH0042GOS). Both are fire-and-forget: the single-flight dispatch
 * guard relies on `dispatching` being set before a second concurrent tick
 * reaches its check, so neither pass may add an await on the pre-dispatch
 * path.
 */
export function runPaneMaintenance(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
): void {
  // ── Pane-lifecycle monitor (WL-0MU308WSF0002JWN) — DISABLED ────────
  // Mechanism B is switched off (WL-0MUMEKDK0008LKH8):
  // `PANE_LIFECYCLE_MONITOR_ENABLED` is false, so the guard below never
  // runs the monitor and the scheduled reaper further down is the only
  // active auto-close path. The block is retained (and the pure
  // classifier + its tests kept) so the design can be revisited.
  //
  // When enabled it would run on the LEADER, BEFORE the cooldown gate, so
  // completed panes are tidied even while dispatch is paused. Cadence-bounded
  // (default 30 s) so the ~10 s tick does not re-query per open pane.
  //
  // FIRE-AND-FORGET (deliberately NOT awaited): the single-flight
  // dispatch guard relies on the first in-flight tick setting
  // `dispatching` before a second concurrent tick reaches its check — an
  // an extra pre-dispatch await would let a second tick win the race
  // (pinned by the worker single-flight test).
  // The monitor is internally fail-closed and idempotent, so running it
  // concurrently is safe; the `.catch` is belt-and-braces.
  const paneMonitorIntervalMs =
    cfg.paneLifecycleIntervalMs ?? DOWNTIME_PANE_LIFECYCLE_INTERVAL_MS;
  if (
    PANE_LIFECYCLE_MONITOR_ENABLED &&
    tickNow - ctx.lastPaneMonitorAt >= paneMonitorIntervalMs
  ) {
    ctx.lastPaneMonitorAt = tickNow;
    void monitorDispatchedPanes(ctx.opts.deps, cfg.cwd).catch((err) => {
      // fail-closed: pane-lifecycle monitoring must never crash the worker
      paneLifecycleWarn(`monitor pass threw: ${paneLifecycleErrMsg(err)}`, ctx.opts.deps);
    });
  }
  // ── Pane-close reaper (WL-0MUJL1NAH0042GOS) ────────────────────────
  // Scheduled, out-of-process closure of settled/abandoned panes.
  // Cadence-bounded (default 60 s) and gated by `paneClose.enabled`.
  // FIRE-AND-FORGET (like the monitor) so an extra await never lets a
  // concurrent tick win the single-flight dispatch race; the reaper is
  // internally fail-closed and idempotent, and its throw is caught here
  // so the worker continues. A pane already handled by the dispatch
  // monitor above is skipped by the reaper (shared classifier +
  // already-closed set), so the two mechanisms never double-close.
  // Host-budget ledger reconciliation pass (WL-0MWFJDEY5002FBRE). 
  maybeRunBudgetReconcilePass(ctx, cfg, tickNow, (m) => paneLifecycleWarn(m, ctx.opts.deps));
  maybeRunDispatcherClaimSweepPass(ctx, cfg, tickNow, (m) => paneLifecycleWarn(m, ctx.opts.deps));
  // Audit-lease renewal sweep (WL-0MXMH5WB10025E19 AC1): fire-and-forget + cadence-bounded, like the reconcile pass.
  maybeRunAuditLeaseRenewPass(ctx, cfg, tickNow, (m) => paneLifecycleWarn(m, ctx.opts.deps));
  maybeRunFairnessSelfCheckPass(ctx, cfg, tickNow, (m) => paneLifecycleWarn(m, ctx.opts.deps)); // WL-0MXPE9D5Y001G1F1: periodic fairness self-check (parent AC7)
  if (paneCloseReaperDue(cfg.paneClose, ctx.lastPaneCloseReaperAt, tickNow)) {
    ctx.lastPaneCloseReaperAt = tickNow;
    const paneClose = cfg.paneClose!;
    if (typeof ctx.opts.deps.runPaneCloseReaper === 'function') {
      try {
        void ctx.opts.deps
          .runPaneCloseReaper(cfg.cwd, {
            idleThresholdMinutes: paneClose.idleThresholdMinutes,
            ledgerPath: paneClose.ledgerPath,
          })
          .catch((err) => {
            // fail-closed: the reaper must never crash the worker
            paneLifecycleWarn(`pane-close reaper pass threw: ${paneLifecycleErrMsg(err)}`, ctx.opts.deps);
          });
      } catch (err) {
        // Synchronous throw from the injected runner — swallow and log.
        paneLifecycleWarn(`pane-close reaper pass threw synchronously: ${paneLifecycleErrMsg(err)}`, ctx.opts.deps);
      }
    }
  }
}

/**
 * No-candidate cooldown gate (WL-0MTEZ4XZJ006Y9U7 AC2): a live pause is a
 * full stop (no poll, no idle tracking, no dispatch); an expired pause is
 * cleared here, after the check-in block had its chance to cancel it.
 */
export function applyCooldownGate(ctx: OrchestratorContext): OrchestratorTickResult | null {
  // Cooldown gate (WL-0MTEZ4XZJ006Y9U7 AC2 — ordering): the check-in
  // block above runs FIRST, so a no-candidate pause never suppresses the
  // coordination check-in (the only mechanism that re-offers work once
  // the coordination file empties); a fresh re-offer cancels the pause
  // directly. While paused the worker performs NO proxy polling, NO
  // idle tracking, and NO dispatch. The pause is a full stop (user
  // confirmed "pause completely"); once it expires the idle tracker is
  // empty, so a fresh full idle period is required before the next
  // dispatch (no stale idle credit from before the pause).
  if (ctx.cooldownUntil !== null) {
    if (Date.now() < ctx.cooldownUntil) {
      ctx.activeAuditBatch = null; // paused → the idle window is over
      return { polled: false, dispatched: false, idle: false };
    }
    // ── F5 cooldown-exit hook (AC3) ──
    // Pause expired — resume normal polling. Nothing further is needed
    // here for leadership: the leader block at the top of THIS tick
    // already ran the self-heal refreshLease + per-tick re-derivation
    // BEFORE reaching this gate, so any dispatch decision on this
    // resume tick (or later ones) uses a lease-fresh leaderState — even
    // when the tick loop stalled mid-pause, the first tick after expiry
    // re-derives before poll/dispatch. Belt-and-braces guarantee that
    // the cooldown-exit path can never dispatch on stale leadership.
    ctx.cooldownUntil = null; // pause expired — resume normal polling
    ctx.errorStrikes = 0; // fresh strike counter after the pause
    ctx.activeAuditBatch = null; // no stale batch budget across a pause
  }
  return null;
}

/**
 * Poll the proxy and evaluate availability: per-slot routing, the
 * fail-closed `slots-unavailable`/`saturated` refusals, the
 * proxy-authoritative idle age (WL-0MVHSZR9C0012NQY), the launch-fence
 * observation and the idle/ready thresholds. Returns the tick result for a
 * refusing poll, otherwise the evidence the dispatch gates consume.
 */
export async function pollAndEvaluate(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
): Promise<OrchestratorTickResult | PollEvaluation> {
  if (ctx.opts.poller.isPolling()) return { polled: false, dispatched: false, idle: ctx.tracker.idleSince !== null };


  const status = await ctx.opts.poller.poll();
  if (status === null) {
    // WL-0MXVT6IVJ001J18E: the fail-closed resets, the observable
    // `proxy-status-unusable` no-dispatch decision and the sink line live in
    // `recordUnusablePollTick` (this file sits at the split guard's ceiling).
    return recordUnusablePollTick(ctx, cfg);
  }

  const requiredFreeSlots = resolveRequiredFreeSlots(cfg.requiredFreeSlots, status.total_slots);
  // Per-slot routing (LP-0MSG5TA7Y002GN39): when the proxy serves
  // per-slot identity AND the config asks for 0 < N < total, idle
  // duration is tracked PER SLOT so dispatch requires the SAME N slots
  // continuously free for the full threshold. The global gate in
  // per-slot mode is the per-slot-safe subset (server up + no model
  // switch): a query/lease tied to a busy slot is the operator's own
  // session and must not reset the free slots' timers (spare-capacity
  // dispatch, parent WL-0MT32F90V008UAD2). A slot reporting processing
  // resets only its own timer.
  const perSlotSlots = usablePerSlotSlots(status);
  // LIVE contention/gate-waiter depth (WL-0MU1DWXO600153OI): computed once
  // per poll for the decision entries, the idle-age activity check below
  // and the dispatch gate. The CUMULATIVE `contention_queued_count` is
  // telemetry only and never a gate.
  const contentionQueueDepth =
    typeof status.contention_queue_depth === 'number' ? status.contention_queue_depth : 0;
  // Prefill-gate contention evidence (WL-0MVHSZRZQ00482QX AC3): the
  // proxy's serialisation-gate queue depth. `> 0` is equivalent to a
  // non-empty `contention_queue_depth` for the pace/back-off decision
  // (and it feeds the idle-age activity check and reset below).
  const prefillGateWaiters =
    typeof status.prefill_gate_waiters === 'number' ? status.prefill_gate_waiters : 0;
  // Truthful-capacity evidence for every decision entry on this poll
  // (LP-0MVGDUVGE0024YAI). Computed once; purely observational.
  const capacity = capacityWithBranchEvidence(ctx, cfg, requiredFreeSlots, status, perSlotSlots);
  // Fail-closed precondition (WL-0MUXVPXAZ005RESW): unusable per-slot
  // detail — absent, empty (`slots: []`), or stale (`slots_stale: true`)
  // — means there is NO trustworthy availability signal. Refuse to
  // dispatch and record the distinct `slots-unavailable` reason so the
  // stop is observable in the decision log and header (never fall back
  // to the count-based path). NOTE: a large `local_idle_seconds` must
  // never bypass this contract — the idle age qualifies DURATION only,
  // never availability (WL-0MVHSZR9C0012NQY AC5).
  if (perSlotSlots === null) {
    ctx.tracker.record(false);
    ctx.perSlotTracker.record([]); // fail-closed: reset every slot timer
    ctx.launchWindow.observePoll({ idle: false }); // no trustworthy window → fence releases
    void recordDecision(ctx, cfg.cwd, 'slots-unavailable', {
      freeSlots: 0,
      totalSlots: status.total_slots,
      ownerPresent: status.local_lease_active === true,
      runningPanes: null,
      contentionDepth: contentionQueueDepth,
      ...capacity,
      // AC5: a batch that was armed is blocked by this fail-closed poll —
      // attach its metadata, then end it (no batch survives an unusable
      // availability signal).
      ...batchMetadata(ctx),
    });
    ctx.activeAuditBatch = null;
    return { polled: true, dispatched: false, idle: false };
  }
  // Schema-v2 saturated pool (LP-0MVGDUVGE0024YAI AC4): a defensive
  // cross-check that never admits a dispatch, even when the per-slot
  // detail looks inconsistent. Distinct reason/token so it is
  // distinguishable from slot-owner / contention / no-slots.
  if (status.capacity_hint === 'saturated') {
    ctx.tracker.record(false);
    ctx.perSlotTracker.record([]); // saturated → reset every slot timer
    ctx.launchWindow.observePoll({ idle: false }); // saturated pool → no window
    void recordDecision(ctx, cfg.cwd, 'capacity-saturated', {
      freeSlots: countFreeUnownedSlots(perSlotSlots),
      totalSlots: status.total_slots,
      ownerPresent: status.local_lease_active === true,
      runningPanes: null,
      contentionDepth: contentionQueueDepth,
      ...capacity,
      ...batchMetadata(ctx),
    });
    ctx.activeAuditBatch = null;
    return { polled: true, dispatched: false, idle: false };
  }

  // ── Proxy-authoritative idle age (WL-0MVHSZR9C0012NQY) ──
  // When the proxy reports a usable `local_idle_seconds` it OWNS the
  // DURATION qualification: the GPU may already have been idle for hours
  // before this worker started polling (plugin/pane restart, resumed
  // session), so waiting for the local tracker to accumulate a fresh
  // threshold would leave the local model idle when it could be working.
  // Two hard limits keep this surgical and fail-closed:
  //   - it qualifies DURATION only — the per-slot availability budget,
  //     the fail-closed `slots-unavailable`/`saturated` paths and
  //     `requiredFreeSlots` are unchanged;
  //   - LIVE activity evidence on the same poll (busy/owned slot, coarse
  //     live lease, or a contention/gate waiter) always outranks it →
  //     fall back to the local tracker (a contradictory payload never
  //     admits a dispatch).
  // Absent/non-finite → `null`, i.e. today's behaviour exactly.
  const idleAgeSeconds = reportedIdleSeconds(status);
  const activityOnPoll = pollShowsLocalActivity(
    status,
    perSlotSlots,
    contentionQueueDepth + prefillGateWaiters,
  );
  const idleAgeAuthority = idleAgeSeconds !== null && !activityOnPoll;
  const idleAgeQualifies = idleAgeAuthority && idleAgeSeconds * 1000 >= cfg.thresholdMs;

  const perSlotMode = requiredFreeSlots > 0 && requiredFreeSlots < status.total_slots;

  let idle: boolean;
  let ready: boolean;
  if (perSlotMode && perSlotSlots !== null) {
    const globalIdle = perSlotGlobalIdleChecks(status);
    // Display-only: the global idle tracker also reflects per-slot query
    // activity for the title bar idle indicator — when any slot is
    // processing (including the operator's), the title bar shows "busy",
    // not "idle". The dispatch logic (spare-capacity relaxation) is
    // unaffected because free-slot count comes from perSlotTracker, not
    // tracker.idleSince. (parent WL-0MT65T14L002HTWB)
    const anySlotProcessing = perSlotSlots.some(
      (s) => typeof s.is_processing === 'boolean' && s.is_processing,
    );
    ctx.tracker.record(globalIdle && !anySlotProcessing);
    if (globalIdle) {
      ctx.perSlotTracker.record(perSlotSlots);
      idle = true;
      // Same-slot identity (parent AC4): the count is of slots that have been
      // continuously free for the FULL threshold — a slot that starts
      // processing resets only its own timer (WL-0MSG7P9N8009PCKG).
      const freeSlots = countFreeUnownedSlots(perSlotSlots);
      const thresholdMetCount = ctx.perSlotTracker.thresholdMetCount(cfg.thresholdMs);
      // The per-tick poll evidence the relaxed leaf-audit admission reads
      // (C4). Built once so the timer-threshold path and the opt-in
      // idle-age path below admit on the SAME evidence.
      const bandEvidence: LeafAuditBandEvidence = {
        status,
        perSlotSlots,
        freeSlots,
        thresholdMetCount,
        contentionQueueDepth,
        prefillGateWaiters,
        capacity,
      };
      if (idleAgeAuthority) {
        // The proxy's idle age satisfies the duration requirement, so the
        // CURRENT free/unowned-slot budget is the only remaining check —
        // `requiredFreeSlots` (capacity) is deliberately NOT relaxed.
        ready = idleAgeQualifies && freeSlots >= requiredFreeSlots;
        if (!ready && cfg.leafAuditImmediate === true) {
          // Opt-in race-accepting variant (WL-0MVV1F1P1005PO5M): the toggle
          // bypasses the DURATION wait, so the leaf admission is consulted
          // even when the proxy's authoritative idle age is short. Every
          // fail-closed check inside the admission still applies.
          ctx.leafAuditAdmission = await admitLeafAuditBand(ctx, { ...cfg, requiredFreeSlots }, bandEvidence);
          if (ctx.leafAuditAdmission !== null) ready = true;
        }
      } else {
        ready = thresholdMetCount >= requiredFreeSlots;
        if (!ready) {
          // Relaxed leaf-audit band (WL-0MVV1F0HK009JQAP C4): with only the
          // leaf minimum continuously free, admit THIS tick for one positively
          // classified LEAF audit candidate and nothing else. The admission is
          // pinned, so the spare slot can never be consumed by another tier.
          // Only the threshold-tracker branch relaxes on the C4 path: the
          // idle-age-authority branch above deliberately keeps the configured
          // capacity (the opt-in toggle is the documented exception).
          ctx.leafAuditAdmission = await admitLeafAuditBand(ctx, { ...cfg, requiredFreeSlots }, bandEvidence);
          if (ctx.leafAuditAdmission !== null) ready = true;
        }
      }
    } else {
      ctx.perSlotTracker.record([]); // global busy → reset every slot timer
      idle = false;
      ready = false;
    }
  } else {
    // Single global tracker (no per-slot data, or N ≤ 0 / N ≥ total):
    // unchanged all-slots-free behaviour (parent AC2 parity).
    idle = evaluateIdle(status, requiredFreeSlots);
    ctx.tracker.record(idle);
    ready = idle && (idleAgeAuthority
      ? idleAgeQualifies
      : ctx.tracker.isThresholdMet(cfg.thresholdMs));
  }

  // AC3/AC4: an idle-age poll that reports a live contention/gate waiter
  // resets the run immediately instead of carrying an older idle credit
  // into the next poll — the backend is already working off that queue.
  // Runs AFTER the branches so it can never be re-seeded by them. Scoped
  // to the idle-age signal so a pre-feature proxy keeps today's
  // contention behaviour byte-for-byte.
  if (idleAgeSeconds !== null && (contentionQueueDepth > 0 || prefillGateWaiters > 0)) {
    ctx.tracker.record(false);
    ctx.perSlotTracker.record([]);
    ctx.activeAuditBatch = null;
  }

  // One-per-idle-window launch fence observation (parent AC3, slice C3):
  // feed every usable poll so a launch recorded earlier in this window is
  // released as soon as the proxy's own in-flight counter shows it
  // registered (or the window ends / counters are no longer servable).
  ctx.launchWindow.observePoll({
    idle,
    inFlight: status.local_prefills_in_flight,
    cap: status.local_max_concurrent_prefills,
  });

  if (!idle) {
    ctx.activeAuditBatch = null; // busy poll ends the continuous idle window
    return { polled: true, dispatched: false, idle: false };
  }
  if (!ready) {
    // Idle-age observability (WL-0MVHSZR9C0012NQY AC7): an idle tick
    // deferred by the proxy's authoritative idle age records the evidence
    // at the existing rate limit (non-blocking — the header blocking
    // token still reflects refusals only) so "why did it not dispatch?"
    // is answerable from the decision log. Scoped to the idle-age
    // authority: a pre-feature proxy OR a poll with live activity keeps
    // today's silent deferral byte-for-byte.
    if (idleAgeAuthority && !idleAgeQualifies) {
      void recordDecision(
        ctx,
        cfg.cwd,
        'idle-age-pending',
        {
          freeSlots: countFreeUnownedSlots(perSlotSlots),
          totalSlots: status.total_slots,
          ownerPresent: status.local_lease_active === true,
          runningPanes: null,
          contentionDepth: contentionQueueDepth,
          ...capacity,
        },
        { blocking: false },
      );
    }
    return { polled: true, dispatched: false, idle: true };
  }
  if (ctx.dispatching) return { polled: true, dispatched: false, idle: true };
  // Idle-age observability (AC7): when the proxy's elapsed idle age is
  // what admitted this poll, record it (non-blocking) so an admitted
  // dispatch carries the age/source evidence too. Rate-limited, so a
  // long idle window logs this at most once per interval.
  if (idleAgeAuthority && idleAgeQualifies) {
    void recordDecision(
      ctx,
      cfg.cwd,
      'idle-age-qualified',
      {
        freeSlots: countFreeUnownedSlots(perSlotSlots),
        totalSlots: status.total_slots,
        ownerPresent: status.local_lease_active === true,
        runningPanes: null,
        contentionDepth: contentionQueueDepth,
        ...capacity,
      },
      { blocking: false },
    );
  }

  return {
    status,
    perSlotSlots,
    contentionQueueDepth,
    prefillGateWaiters,
    capacity,
  };
}

// ── Relaxed leaf-audit tick admission (WL-0MVV1F0HK009JQAP C4) ─────────

/**
 * The poll evidence the leaf-band admission reads.
 */
interface LeafAuditBandEvidence {
  status: LlamaStatus;
  perSlotSlots: LlamaSlot[];
  /** Free unowned slots on this poll. */
  freeSlots: number;
  /** Slots continuously free for the FULL threshold (same-slot identity). */
  thresholdMetCount: number;
  contentionQueueDepth: number;
  prefillGateWaiters: number;
  capacity: ReturnType<typeof capacityEvidence>;
}

/**
 * Relaxed leaf-audit admission for the single-free-slot band
 * (WL-0MVV1F0HK009JQAP C4).
 *
 * Today's tick requires `downtimeRequiredFreeSlots` resolved as `min(configured, N−1)` (2-of-4 at the shipped N=4, the ceiling 2 binding below N−1=3; 1-of-2 at N=2, 2-of-3 at N=3)
 * continuously-free slots before ANY dispatch is considered; that gate is what
 * kept the per-item leaf-aware audit minimum (C3) unreachable in production.
 * When the band is `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS <= thresholdMetCount <
 * cfg.requiredFreeSlots` this peeks the audit candidate and admits the tick
 * ONLY for a positively classified LEAF, pinning the relaxed slot to that
 * item (`ctx.leafAuditAdmission`) so no implement/plan/intake or critical pane
 * can consume it.
 *
 * Every fail-closed case returns `null`, restoring today's behaviour exactly
 * (no admission, no relaxation): no candidate, an unanswerable
 * active-audit/candidate lookup, a `parent` or untrustworthy scope, too few
 * free slots, live contention and the prefill gate.
 *
 * Coordination mode is peeked through the OFFER list instead
 * (`probeCoordinationLeafAuditAdmission`, C5 WL-0MVV1F130009VZ1P): the leader
 * dispatches from the shared offers, so the pin must name an item that is
 * actually offered. The same decision-log tokens are emitted, and the pin is
 * threaded into `dispatchFromCoordination`, which reserves the relaxed slot
 * for that audit item exactly as the direct path does.
 *
 * The OPT-IN race-accepting variant (`downtimeLeafAuditImmediate`, default
 * OFF, WL-0MVV1F1P1005PO5M) changes ONE guard only: ON drops the
 * "continuously free for the FULL threshold" duration requirement, so the
 * admission is driven by the trusted free/unowned slot count alone. It never
 * relaxes a refusal — an untrustworthy poll, contention, the prefill gate, an
 * owned slot, an unclassifiable/parent candidate and the active-audit
 * single-flight all still return `null`.
 */
async function admitLeafAuditBand(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  evidence: LeafAuditBandEvidence,
): Promise<LeafAuditAdmission | null> {
  const coordinationMode =
    ctx.opts.coordinationDir !== undefined && typeof ctx.opts.deps.fetchItem === 'function';
  const immediate = cfg.leafAuditImmediate === true;
  if (immediate) {
    // Race-accepting variant (WL-0MVV1F1P1005PO5M): the threshold WAIT is the
    // only thing bypassed — the band condition reduces to "one trusted free
    // unowned slot" (checked below), and the evidence's `thresholdMetCount`
    // is recorded for diagnosis only.
    if (evidence.freeSlots < DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS) return null;
  } else {
    // The C4 band: only the relaxed leaf minimum is continuously free. At or
    // above the configured minimum the tick is already ready (no relaxation).
    if (evidence.thresholdMetCount < DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS) return null;
    if (evidence.thresholdMetCount >= cfg.requiredFreeSlots) return null;
    if (evidence.freeSlots < DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS) return null;
  }
  // Contention is a refusal: never relax past it (the admission gate would
  // refuse the dispatch anyway). Local-capacity admission is the proxy's
  // call (a dry-run probe in the claim seam, WL-0MXAH6G4V004B6GN), so this
  // eligibility band no longer re-derives a prefill-pacing verdict here.
  if (evidence.contentionQueueDepth > 0 || evidence.prefillGateWaiters > 0) return null;
  // Coordination mode peeks the SHARED OFFER list (never the leader's own
  // worklog): only an offered item can be dispatched by the leader, so the
  // relaxed slot is pinned to an offer the dispatch scan will actually see
  // (C5 WL-0MVV1F130009VZ1P).
  const probe = coordinationMode
    ? await probeCoordinationLeafAuditAdmission(
        ctx.opts.deps,
        (readCoordinationFile(ctx.opts.coordinationDir as string)?.entries ?? []).map(
          (entry) => ({
            workItemId: entry.workItemId,
            worklogRoot: entry.worklogRoot ?? entry.directory,
          }),
        ),
        {
          freeSlots: evidence.freeSlots,
          thresholdMetCount: evidence.thresholdMetCount,
          requiredFreeSlots: cfg.requiredFreeSlots,
        },
      )
    : await probeLeafAuditAdmission(ctx.opts.deps, cfg.cwd, {
        freeSlots: evidence.freeSlots,
        thresholdMetCount: evidence.thresholdMetCount,
        requiredFreeSlots: cfg.requiredFreeSlots,
      });
  const fields = {
    freeSlots: evidence.freeSlots,
    totalSlots: evidence.status.total_slots,
    ownerPresent: evidence.status.local_lease_active === true,
    runningPanes: null,
    contentionDepth: evidence.contentionQueueDepth,
    ...evidence.capacity,
    thresholdMetCount: evidence.thresholdMetCount,
    requiredFreeSlots: cfg.requiredFreeSlots,
    // AC4 (WL-0MVV1F1P1005PO5M): the toggle state that produced this
    // admission is recorded on the token, so an operator can tell a C4 wait
    // from the opt-in race-accepting bypass from the log alone.
    leafAuditImmediate: immediate,
  };
  if (probe.kind === 'admitted') {
    // Non-blocking observation (AC4): the relaxed admission is visible in the
    // decision log with its slot/threshold evidence and the pinned item.
    void recordDecision(
      ctx,
      cfg.cwd,
      'leaf-audit-admission',
      { ...fields, leafAuditItemId: probe.admission.itemId, leafAuditScope: 'leaf' },
      { blocking: false },
    );
    return probe.admission;
  }
  if (probe.kind === 'non-leaf') {
    // The audit tier's 2-slot minimum is exactly why this tick skipped it: keep
    // emitting the existing budget-skip token, annotated with the candidate.
    void recordDecision(
      ctx,
      cfg.cwd,
      'audit-tier-budget-skipped',
      {
        ...fields,
        skippedTier: 'audit',
        leafAuditItemId: probe.itemId,
        leafAuditScope: probe.scope,
      },
      { blocking: false },
    );
  }
  return null;
}

/**
 * Drive one tick of the downtime worker (the object returned by
 * `createDowntimeWorker` delegates here). Phase order is significant and
 * unchanged: gates → leader/check-in → pane maintenance → cooldown →
 * poll/evaluate → dispatch admission → dispatch attempt.
 */
export async function runOrchestratorTick(
  ctx: OrchestratorContext,
): Promise<OrchestratorTickResult> {
  const cfg = ctx.opts.config();
  // Capacity-starvation tracking (WL-0MVKNC2N50025HXE AC3): the window and
  // the long-running progress window are re-read from settings every tick,
  // so an operator change applies live without a plugin restart.
  ctx.starvationTracker.configure(
    cfg.capacityStarvationAlertMs ?? DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS,
  );
  ctx.longRunningThresholdMs =
    cfg.longRunningThresholdMs ?? DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS;
  // Fresh per-tick decision state: clear the header blocking reason; a
  // gate below re-sets it when this tick is refused (WL-0MU8808ZY0091JIA).
  ctx.blockReason = null;
  // Fresh per-tick leaf-audit admission (WL-0MVV1F0HK009JQAP C4): a relaxed
  // admission never outlives the tick that computed it.
  ctx.leafAuditAdmission = null;
  const enabledGate = applyEnabledGates(ctx, cfg);
  if (enabledGate !== null) {
    // Offer-only mode (WL-0MWDDHOK6009GJCC): dispatch is disabled but the
    // instance still checks in and offers. The offer-only decision was made
    // INSIDE `applyEnabledGates` (never re-derived here) — election (no
    // lease), proxy poll, CAS claim, reservation and spawn are all
    // structurally unreachable on this path.
    if ('offerOnly' in enabledGate) return runOfferOnlyCheckIn(ctx, cfg);
    return enabledGate;
  }
  const leader = await runLeaderElectionAndCheckIn(ctx, cfg);
  if (leader.stop !== null) return leader.stop;
  runPaneMaintenance(ctx, cfg, leader.tickNow);
  const cooldownGate = applyCooldownGate(ctx);
  if (cooldownGate !== null) return cooldownGate;
  const evaluated = await pollAndEvaluate(ctx, cfg);
  if ('polled' in evaluated) return evaluated;
  const admitted = await admitDispatch(ctx, cfg, evaluated);
  if ('polled' in admitted) return admitted;
  const outcome = await performDispatch(ctx, cfg, evaluated, admitted);
  // AC5 (WL-0MVR8FI4Q0007CGR): the audit tier's >= 2 minimum is a slot-count
  // requirement evaluated against the RAW slot budget. When that budget is
  // below it the audit tier was skipped this tick — record a distinct
  // NON-blocking observation (never collapsed into `no-candidate`) carrying
  // the three budgets and the skipped tier. The rate limiter bounds repeats.
  // AC3 (WL-0MVR8FKMU009XTED): the tick-level check covers BOTH the direct
  // and the coordination path (the leader evaluates the same raw slot budget
  // the tick admitted), so a leader-skipped audit tier is never silent.
  // A RELAXED leaf-audit tick is excluded (WL-0MVV1F0HK009JQAP C4): its single
  // free slot is a deliberate pin, already observed as `leaf-audit-admission`
  // (or as `audit-tier-budget-skipped` in the band when only a parent was
  // available), so emitting a budget-skip here would contradict the dispatch.
  if (ctx.leafAuditAdmission === null && admitted.freeSlots < DOWNTIME_AUDIT_MIN_FREE_SLOTS) {
    void recordDecision(
      ctx,
      cfg.cwd,
      'audit-tier-budget-skipped',
      {
        freeSlots: admitted.freeSlots,
        totalSlots: evaluated.status.total_slots,
        ownerPresent: admitted.ownerPresent,
        runningPanes: admitted.runningPanes,
        contentionDepth: admitted.contentionQueueDepth,
        effectiveFreeSlots: admitted.effectiveFreeSlots,
        skippedTier: 'audit',
      },
      { blocking: false },
    );
  }
  return { polled: true, dispatched: outcome.dispatched, idle: true };
}
