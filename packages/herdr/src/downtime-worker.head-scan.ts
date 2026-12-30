/**
 * packages/herdr/src/downtime-worker.head-scan.ts — bounded head/extension
 * candidate scan and the registered-root sweep it powers.
 *
 * Single responsibility: apply the leader's FULL sequential filter chain to a
 * canonical-ranking window (`dispatchFromOwnHead`), and drive that same scan
 * across the resolved `downtimeWorklogRoots` registry in round-robin order
 * (`dispatchFromRegisteredRoots`, parent WL-0MVR8GDJ3008WY3Y option O1).
 *
 * Parent: WL-0MVF3F9A7000HKP7 (decompose the `downtime-worker.ts` god class).
 * `dispatchFromOwnHead` was moved here VERBATIM from
 * `downtime-worker.coordination-leader.ts` by WL-0MW4ZOSD6004SAVD (registered-
 * root sweep) for two reasons: the leader module sits on the 1,000-line split
 * ceiling, and the sweep must reuse the filter chain byte-for-byte instead of
 * duplicating it. Behaviour is unchanged for the own-backlog fallback and the
 * audit-batch continuation; the sweep is an additional caller.
 *
 * Layering: the dependency seam is declared STRUCTURALLY (the dispatch and
 * gate slices) rather than importing `CoordinationLeaderDeps` from the leader
 * — that would be a module cycle. The gate closures the leader owns
 * (`cooldownEntriesForRoot`, `inFlightForRoot`, `reviewGateForRoot`) are passed
 * in through the scan context, so each root is inspected against ITS OWN
 * worklog state.
 *
 * Continuable holds (WL-0MWBT76WY00298AY): a scan may only step past a
 * non-dispatched outcome when `isContinuableHoldOutcome` says so — a lost
 * claim (`claim-failed` / `claim-rolled-back`) or a neutral host-budget
 * refusal. A budget refusal is recorded on `HeadScanHolds.hostBudget`
 * (IMPLEMENT tier) or `HeadScanHolds.auditBudget` (AUDIT tier, carrying the
 * failing exchange on `detail`, WL-0MWDDHVF2004PTYX) and the scan
 * continues, so `dispatchFromRegisteredRoots` crosses to the next root when
 * a root only offers refused candidates. A failed dependency READ
 * (`dependency-lookup-failed`, WL-0MXFE9MVF002AX4Y) is likewise recorded on
 * `HeadScanHolds.dependencyLookup` and stepped over: the ITEM still fails
 * closed, but one broken read can never abort the tick. The audit-batch
 * continuation is the one exception: it records the hold and ends the batch
 * (never hops). Every other outcome (`wl-error`, `spawn-failed`,
 * `marker-write-failed`, `anchor-unavailable`, `dependency-blocked`, …)
 * returns immediately, preserving the caller's strike/skip semantics. In the
 * caller's terminal-reason composition `HeadScanHolds.auditBudget` sits ABOVE
 * `HeadScanHolds.hostBudget` (after code-freeze → CPU → review → cooldown →
 * attempt-budget → in-flight → leaf-audit pin), `hostBudget` comes next, and
 * `dependencyLookup` is LAST (before `no-candidate`).
 */

import { orderRootsFairShare } from './downtime-round-robin-by-root.js';
import {
  advanceRoundRobinCursor,
  isConsumedDispatchOutcome,
} from './downtime-worker.selection.js';
import {
  applyRunLengthCeiling,
  readPreviousDispatchRun,
  withRunExceeded,
} from './downtime-worker.fairness.js';
import { readOwnHeadWindow } from './downtime-worker.coordination-batch.js';
import {
  isAuditBudgetHoldOutcome,
  isContinuableHoldOutcome,
  isHostBudgetHoldReason,
  type DowntimeDispatchDeps,
  type DowntimeDispatchOutcome,
} from './downtime-worker.dispatch-contract.js';
import { dispatchClaimedTier } from './downtime-worker.dispatch-claims.js';
import { resolveHeadDependencyFrontier } from './downtime-worker.dispatch-filter.js';
import {
  DEPENDENCY_LOOKUP_FAILED_REASON,
  memoizeBlockerFetcher,
  type DependencyRecheckMemo,
} from './downtime-worker.claim-dependency-guard.js';
import {
  applyAuditFirstPrecedence,
  auditItemEligible,
  auditPinAdmits,
  classifyItemForDispatch,
  evaluateCriticalFirstGuard,
  flagBudgetExhausted,
  isAttemptBudgetExhausted,
  isImplementHeldByReviewGate,
  resolveOvernightAdmission,
  type DowntimeGateDeps,
  type OvernightAdmission,
  type OvernightAdmissionSettings,
  type ReviewQueueGateResult,
} from './downtime-worker.gates.js';
import {
  dispatchedItemMarkers as _dispatchedMarkers,
  isNonTerminalCooldownActive as _isNonTerminalCooldownActive,
  markerStillExcludes as _markerStillExcludes,
  type DispatchMarker,
  type DowntimeLogEntry,
} from './downtime-log.js';
import type {
  DowntimeHerdrItem,
  DowntimeSkillKind,
  DowntimeStage,
  InFlightPanes,
} from './downtime-worker.types.js';
import type { LocalPreference, LocalPreferenceMode } from './local-preference.js';

/**
 * The deps slice these scans touch: the dispatch pipeline (claim → marker →
 * spawn) plus the gate helpers (audit eligibility, budget flag, window
 * extension). Both are structural subsets of `DowntimeWorkerDeps`, so the
 * leader passes its full deps object unchanged.
 */
export type HeadScanDeps = DowntimeDispatchDeps & DowntimeGateDeps;

/** Holds reported back to the caller's terminal-reason composition. */
export interface HeadScanHolds {
  budget: boolean;
  cooldown: boolean;
  inFlight: boolean;
  review: boolean;
  cpu: boolean;
  /**
   * Host-budget refusal recorded by this scan (WL-0MWBT76WY00298AY AC4).
   *
   * A sibling of `budget` (the per-item ATTEMPT budget), `cooldown`,
   * `inFlight`, `review` and `cpu` — never conflated with them. On a
   * continuable IMPLEMENT-tier budget refusal the scan records the FIRST
   * refusal's reason token and `{live, max}` evidence here and keeps
   * scanning, so the caller can report the neutral refusal (never
   * `no-candidate`) when nothing else dispatches. Precedence in the caller's
   * terminal chain is documented at the composition site: this hold sits
   * BELOW the audit-budget rung ({@link HeadScanHolds.auditBudget}), after
   * `code-freeze` → CPU → review → cooldown → attempt-budget → in-flight →
   * leaf-audit pin → audit budget (WL-0MWDDHVF2004PTYX AC2).
   */
  hostBudget?: { reason: string; budget?: { live: number; max: number } };
  /**
   * AUDIT-tier budget refusal recorded by this scan (WL-0MWDDHVF2004PTYX).
   *
   * The proxy-owned rung of the budget hold: `audit-budget-saturated` /
   * `audit-budget-unknown` (or the legacy `host-budget-audit` /
   * `host-budget-audit`), recorded SEPARATELY from the implement hold so
   * the caller's terminal chain can rank an audit refusal ABOVE an
   * implement refusal — a refuse with `detail: 'http-404'` is a broken proxy
   * contract, not an ambient implement-cap statement (AC2). `detail` names
   * the failing exchange on a fail-closed read (AC3).
   */
  auditBudget?: { reason: string; budget?: { live: number; max: number }; detail?: string };
  /**
   * Failed dependency READ recorded by this scan (WL-0MXFE9MVF002AX4Y AC4).
   *
   * `dependency-lookup-failed` is scoped to ONE candidate: its outbound
   * `depends-on` edges could not be read, so the item itself still fails
   * closed (never dispatched on an untrustworthy read) while the scan records
   * the hold here and steps to the next candidate/root. When nothing else
   * dispatches, the caller reports this token instead of `no-candidate`, so no
   * empty-backlog cooldown is armed for a broken read. Sits just above the
   * `no-candidate` rung in the caller's terminal chain.
   */
  dependencyLookup?: { reason: string };
  /**
   * At least one non-critical non-audit candidate was held by the overnight
   * audit-only admission gate (WL-0MY1N7QTK0082BHZ). Neutral hold; the
   * dedicated terminal reason is `overnight-audit-hold` (WL-0MY1N7RMH000PCOR).
   * `overnightAuditDepth` carries the audit-eligible depth that armed it.
   */
  overnight?: boolean;
  overnightAuditDepth?: number;
}

/**
 * Everything a head scan needs that is independent of the ROOT being scanned:
 * the gate budgets, the lock-step helpers and the leader-owned per-root state
 * closures. `dispatchFromRegisteredRoots` spreads this base and adds the
 * per-root parts (root, window, freeze state, selection path).
 */
export interface HeadScanBase {
  /**
   * Host-CPU gate state (WL-0MVK0UO3Q002TXW6 AC2): while saturated this scan
   * refuses audit/implement kinds in the same place as the code freeze, so
   * the own-backlog fallback and the audit-batch continuation are gated too.
   */
  cpuSaturated: boolean;
  /** Raw free-slot budget the per-item leaf-aware audit gate reads (C3). */
  auditSlotBudget: number | undefined;
  /** False when a relaxed leaf-audit pin reserves the single free slot. */
  panesEligible: boolean;
  /** Relaxed-tick pin (C4): only this audit item may consume the slot. */
  pinnedAuditItemId: string | undefined;
  markerStaleWindowMs: number;
  maxAttempts: number;
  cooldownMs: number;
  cooldownEntriesForRoot(root: string): Promise<DowntimeLogEntry[]>;
  inFlightForRoot(root: string): Promise<InFlightPanes>;
  reviewGateForRoot(root: string): Promise<ReviewQueueGateResult | null>;
  /** Holds reported back to the caller's terminal-reason composition. */
  holds: HeadScanHolds;
  /** Producer-review flag writes already performed this cycle (deduped). */
  flaggedForBudget: Set<string>;
  /**
   * One tick's dependency-read memo (F3, WL-0MWWMPCD2008HSSP), shared with the
   * leader's offer loop so a candidate costs at most one `wl dep list` per tick.
   */
  dependencyRecheckMemo?: DependencyRecheckMemo;
  /**
   * Machine-wide coordination directory (round-robin cursor + run ledger).
   * Optional so a pure filter-chain test can omit it; every production scan
   * path supplies it, and the consumed-dispatch charge happens HERE so the
   * own-backlog, audit-batch-continuation and registered-root-sweep paths all
   * charge (and advance the run ledger) in ONE lock hold (WL-0MWT54AR8005LMKN).
   */
  coordinationDir?: string;
  /**
   * Overnight audit-only settings threaded from the live settings snapshot
   * (WL-0MY1N7QTK0082BHZ). Optional; absent is fail-closed (mode OFF), so
   * direct API callers and legacy test scaffolding are unchanged.
   */
  overnightSettings?: OvernightAdmissionSettings;
  /**
   * Precomputed overnight admission for THIS root's window, when the caller
   * already resolved it from the same already-fetched head (no second read).
   */
  overnightAdmission?: OvernightAdmission;
}

/** A fully-resolved scan over exactly ONE root's canonical window. */
export interface HeadScanContext extends HeadScanBase {
  /** The worklog root whose state every gate and the claim target resolve against. */
  root: string;
  /** Canonical ranking: the sprint-view head plus its bounded extension. */
  window: { head: DowntimeHerdrItem[]; tail: DowntimeHerdrItem[] };
  /** This root's own code-freeze state (`frozen`/`ambiguous` ⇒ true). */
  frozen: boolean;
  /** Kinds this scan may dispatch; `null` = every classified kind. */
  kinds: readonly DowntimeSkillKind[] | null;
  /** Batch-local exclusion set (never re-selected within one batch). */
  excludeIds: ReadonlySet<string>;
  /** `selectionPath` recorded on the dispatch pipeline. */
  selectionPath: string;
  /** Selection reason recorded on the dispatch pipeline. */
  selectionReason: string;
  /** `claim-failed`/`claim-rolled-back` → try the next item (fallback) or end the scan (continuation). */
  skipOnLostClaim: boolean;
  /**
   * Scan the canonical HEAD as well as the bounded extension. The own-backlog
   * fallback scans only the extension (in-view items belong to the offer
   * path); a registered root has no owner offering its head, so its whole
   * canonical window is in scope.
   */
  includeHead: boolean;
}

/** Scan options that never change per root. */
export interface HeadScanOptions {
  model: string;
  cwd: string;
  localPreference?: LocalPreference;
  localPreferenceMode?: LocalPreferenceMode;
}

/** The subset of leader dispatch options the registered-root sweep needs. */
export interface RegisteredRootSweepOptions extends HeadScanOptions {
  /** Machine-wide coordination directory holding the round-robin cursor. */
  coordinationDir: string;
  /** Resolved `downtimeWorklogRoots` registry; absent/empty ⇒ no sweep (AC6). */
  registeredRoots?: readonly string[];
  /**
   * The merged fair-share candidate universe (offer roots PLUS registered
   * roots, WL-0MXPE8EC90057W3N R5/AC6). The sweep orders the registry inside
   * this universe so registered roots accrue/share credit alongside offers.
   */
  candidateRoots?: readonly string[];
  /** The live sprint-view window (`browseItemCount`) bounding each head read. */
  browseItemCount?: number;
  /** The leader's OWN root freeze state (avoids a duplicate read for it). */
  frozen: boolean;
}

/** Canonical order with no exclusions — shared immutable empty set. */
const EMPTY_EXCLUDE: ReadonlySet<string> = new Set<string>();

/** `frozen`/`ambiguous` are both fail-closed for audit/implement work. */
function isFrozenStatus(status: 'frozen' | 'not-frozen' | 'ambiguous'): boolean {
  return status === 'frozen' || status === 'ambiguous';
}

/**
 * Normalise the registry: drop empty/whitespace entries and de-duplicate the
 * root list. Order is preserved (registry order is the tie break after the
 * round-robin cursor), so a configured list is never re-ranked.
 */
function normaliseRegisteredRoots(roots: readonly string[] | undefined): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const root of roots ?? []) {
    const trimmed = root.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Own-head candidate scan shared by the leader's own-backlog fallback
 * (parent WL-0MUU4XFU90008E24), the audit-batch continuation (parent
 * WL-0MVEDM8OT007WDRS AC4) and the registered-root sweep
 * (WL-0MVR8GDJ3008WY3Y O1).
 *
 * Applies the EXACT same sequential filter chain in every case — classify →
 * dispatched-marker exclusion (id-guard) → attempt budget → non-terminal
 * cooldown → code-freeze → CPU gate → audit slot minimum → critical in-flight
 * guard → review-queue hold — with no duplicated gate logic. The scan never
 * ranks: `window.head` + `window.tail` is the canonical order.
 *
 * Every gate and the claim target resolve against `ctx.root` (never the
 * leader's own root), so a swept candidate lands in ITS OWN worklog database.
 *
 * Returns `null` when no candidate was dispatched or attempted (the caller
 * keeps its original terminal reason), otherwise the dispatch outcome with
 * `ownBacklogDispatch` deliberately LEFT UNSET — the caller decides the
 * leadership hand-off semantics (the fallback hands off immediately, the
 * batch continuation defers it to batch end, the registered-root sweep never
 * hands off).
 */
export async function dispatchFromOwnHead(
  deps: HeadScanDeps,
  opts: HeadScanOptions,
  ctx: HeadScanContext,
  now: number,
): Promise<DowntimeDispatchOutcome | null> {
  const { head, tail } = ctx.window;
  // The extension is the canonical supplement; the head is its ranked prefix.
  // Own-backlog/continuation scans start at the extension; the sweep scans the
  // whole window because no offer owner exists for a registered root.
  const ranked: DowntimeHerdrItem[] = ctx.includeHead ? [...head, ...tail] : tail;
  const windowItems: DowntimeHerdrItem[] = [...head, ...tail];
  // Audit-first precedence + overnight audit-only admission gate
  // (WL-0MY1N7QTK0082BHZ): depth from the ALREADY-FETCHED window (no extra
  // `wl` read); precedence is expressed around the existing canonical order
  // and criticals stay first and exempt from the hold.
  const overnightAdmission =
    ctx.overnightAdmission ?? resolveOvernightAdmission(windowItems, now, ctx.overnightSettings);
  const candidates = applyAuditFirstPrecedence(
    ranked.filter(item => !ctx.excludeIds.has(item.id)),
    now,
  );
  if (candidates.length === 0) return null;
  const ownEntries = await ctx.cooldownEntriesForRoot(ctx.root);
  const ownMarkerMaps: Record<DowntimeSkillKind, Map<string, DispatchMarker>> = {
    audit: _dispatchedMarkers(ownEntries, 'audit'),
    implement: _dispatchedMarkers(ownEntries, 'implement'),
    plan: _dispatchedMarkers(ownEntries, 'plan'),
    intake: _dispatchedMarkers(ownEntries, 'intake'),
    'risk-effort': _dispatchedMarkers(ownEntries, 'risk-effort'),
  };
  const ownInFlight = await ctx.inFlightForRoot(ctx.root);
  const fetchBlockers =
    deps.fetchCriticalBlockers === undefined || ctx.dependencyRecheckMemo === undefined
      ? deps.fetchCriticalBlockers
      : memoizeBlockerFetcher(deps.fetchCriticalBlockers, ctx.dependencyRecheckMemo);
  for (const item of candidates) {
    // Sequential filters — the same contract as the offer path.
    const kind = classifyItemForDispatch(item, now);
    if (kind === null) continue;
    if (ctx.kinds !== null && !ctx.kinds.includes(kind)) continue;
    // Overnight audit-only admission gate (WL-0MY1N7QTK0082BHZ): inside the
    // band with audit-eligible depth >= 1, non-critical non-audit candidates
    // are held and recorded. Criticals are exempt; the audit-batch
    // continuation (`kinds: ['audit']`) is unaffected.
    if (overnightAdmission.mode && item.priority !== 'critical' && kind !== 'audit') {
      ctx.holds.overnight = true;
      ctx.holds.overnightAuditDepth ??= overnightAdmission.depth;
      continue;
    }
    // Dependency-frontier guard (F2, WL-0MWWMPBL8003X59M): a dependency-blocked
    // critical item is never dispatched at itself. The head/offer paths own the
    // redirect to the nearest open blocker; this scan (own-backlog fallback,
    // audit-batch continuation, registered-root sweep) SKIPS the blocked item so
    // the same bug cannot reappear on a foreign root. A lookup failure fails the
    // ITEM closed with the stable `dependency-lookup-failed` reason, but — since
    // the failure is scoped to one candidate — the hold is recorded and the scan
    // steps to the next candidate/root (WL-0MXFE9MVF002AX4Y AC4) instead of
    // aborting the whole tick.
    if (item.priority === 'critical' && fetchBlockers !== undefined) {
      const guarded = await resolveHeadDependencyFrontier(
        { item, kind },
        fetchBlockers,
        ctx.root,
      );
      if (!guarded.ok) {
        ctx.holds.dependencyLookup ??= { reason: guarded.reason };
        continue;
      }
      if (guarded.target === null || guarded.target.item.id !== item.id) continue;
    }
    const marker = ownMarkerMaps[kind]?.get(item.id);
    if (
      marker !== undefined &&
      _markerStillExcludes(
        marker,
        item.stage,
        now,
        ctx.markerStaleWindowMs,
        kind === 'audit' || kind === 'implement' ? 'id-guard' : 'stage-guard',
      )
    ) {
      continue;
    }
    if (isAttemptBudgetExhausted(ownEntries, item.id, kind, item.stage, ctx.maxAttempts)) {
      if (!ctx.flaggedForBudget.has(item.id)) {
        ctx.flaggedForBudget.add(item.id);
        await flagBudgetExhausted(deps, item.id, ctx.root);
      }
      ctx.holds.budget = true;
      continue;
    }
    if (_isNonTerminalCooldownActive(ownEntries, item.id, kind, item.stage, ctx.cooldownMs, now)) {
      ctx.holds.cooldown = true;
      continue;
    }
    if (ctx.frozen && (kind === 'audit' || kind === 'implement' || kind === 'risk-effort')) continue;
    // Host-CPU gate (WL-0MVK0UO3Q002TXW6 AC2): refuse NEW audit/implement work
    // while the host is saturated; plan/intake/risk-effort still dispatch.
    // After the freeze so a dual-gated tick reports `code-freeze`.
    if (ctx.cpuSaturated && (kind === 'audit' || kind === 'implement')) {
      ctx.holds.cpu = true;
      continue;
    }
    // Leaf-aware per-item audit minimum + relaxed-tick pin (C3/C4) — the same
    // helpers as the offer loop, so no caller can dispatch a candidate the
    // offer path would skip.
    if (ctx.pinnedAuditItemId !== undefined && kind !== 'audit') continue;
    if (kind !== 'audit' && !ctx.panesEligible) continue;
    if (kind === 'audit' && !auditPinAdmits(ctx.pinnedAuditItemId, item.id)) continue;
    if (
      kind === 'audit' &&
      !(await auditItemEligible(deps, item, ctx.auditSlotBudget, ctx.root))
    ) {
      continue;
    }
    if (item.priority === 'critical') {
      const guard = evaluateCriticalFirstGuard(
        item.id,
        ownInFlight,
        marker?.dispatchedAt,
        now,
        ctx.markerStaleWindowMs,
      );
      if (!guard.escalate) {
        ctx.holds.inFlight = true;
        continue;
      }
    }
    if (kind === 'implement') {
      const gate = await ctx.reviewGateForRoot(ctx.root);
      if (isImplementHeldByReviewGate(kind, item, gate)) {
        ctx.holds.review = true;
        continue;
      }
    }
    const outcome = await dispatchClaimedTier(
      deps,
      kind,
      {
        id: item.id,
        title: item.title,
        stage: kind === 'audit' ? 'audit' : ((item.stage as DowntimeStage) ?? 'idea'),
        status: item.status,
        priority: item.priority,
        sortIndex: item.sortIndex,
      },
      {
        model: opts.model,
        cwd: ctx.root,
        localPreference: opts.localPreference,
        localPreferenceMode: opts.localPreferenceMode,
        selectionPath: ctx.selectionPath,
        selectionReason: ctx.selectionReason,
        dependencyRecheckMemo: ctx.dependencyRecheckMemo,
      },
    );
    // Per-project fairness (WL-0MWKY141H002LULI AC3): the caller records this
    // attempted root as `dispatchingRoot` only when the outcome dispatched.
    outcome.attemptedRoot = ctx.root;
    // Every CONSUMED outcome charges this root and advances the machine run
    // ledger in the SAME lock hold (WL-0MWT54AR8005LMKN). Charging here covers
    // the own-backlog fallback, the audit-batch continuation and the
    // registered-root sweep uniformly; the leader offer loop charges its own.
    if (ctx.coordinationDir !== undefined && isConsumedDispatchOutcome(outcome)) {
      advanceRoundRobinCursor(ctx.coordinationDir, ctx.root, now);
    }
    if (outcome.dispatched) return outcome;
    // A non-continuable outcome (wl-error, spawn-failed, marker-write-failed,
    // anchor-unavailable, …) is returned unchanged so the caller's strike/skip
    // semantics are preserved. Only the allow-listed continuable holds below
    // may step to the next candidate (AC1/AC7).
    if (!isContinuableHoldOutcome(outcome)) return outcome;
    if (outcome.reason === DEPENDENCY_LOOKUP_FAILED_REASON) {
      // A failed dependency READ for ONE candidate (WL-0MXFE9MVF002AX4Y AC4):
      // the item is never dispatched on an untrustworthy read, but the failure
      // is candidate-scoped, so record the hold on the scan holds and keep
      // scanning (the next candidate/root may read its own edges fine).
      ctx.holds.dependencyLookup ??= { reason: outcome.reason as string };
      continue;
    }
    if (isHostBudgetHoldReason(outcome.reason)) {
      // Machine-wide budget refusal (WL-0MWBT76WY00298AY AC2): NEUTRAL — no
      // strike, no cooldown, no attempt budget. Record the FIRST refusal and
      // step on to the next candidate, which may be prep work the budget never
      // gates. AUDIT-tier refusals are recorded on their own rung
      // (`holds.auditBudget`, with the failing exchange on `detail`) so the
      // leader's terminal chain can rank them ABOVE an implement refusal — an
      // audit refusal with `detail: 'http-404'` is a broken proxy contract,
      // not an ambient implement-cap statement (WL-0MWDDHVF2004PTYX AC2/AC3).
      // The batch continuation (`skipOnLostClaim` false) is the exception: it
      // records the hold and ENDS the batch (AC6) — a batch never hops to
      // another audit target.
      const hold: { reason: string; budget?: { live: number; max: number }; detail?: string } = {
        reason: outcome.reason as string,
        ...(outcome.budget !== undefined ? { budget: outcome.budget } : {}),
        ...(outcome.detail !== undefined ? { detail: outcome.detail } : {}),
      };
      if (isAuditBudgetHoldOutcome(outcome)) {
        ctx.holds.auditBudget ??= hold;
      } else {
        ctx.holds.hostBudget ??= hold;
      }
      if (!ctx.skipOnLostClaim) return outcome;
      continue;
    }
    // A lost CAS race / marker-recovery rollback applies to one candidate.
    // Unchanged semantics (AC7): the fallback/sweep continue, while the batch
    // continuation ends on it exactly as before.
    if (ctx.skipOnLostClaim) continue;
    return outcome;
  }
  return null;
}

/**
 * Registered-root sweep (parent WL-0MVR8GDJ3008WY3Y AC1–AC6, option O1).
 *
 * Reached ONLY when the coordination offer list yielded nothing dispatchable
 * (the caller invokes it after the offer loop, before its own-backlog
 * fallback). Candidate universe:
 *
 *     offers ∪ sweep(registeredRoots) ∪ ownBacklog(opts.cwd)
 *
 * Frozen rules:
 *
 *  1. **One canonical ranking (AC3).** Each root is read through
 *     `readOwnHeadWindow` — `getHerdrListHead(root, sprintView)` plus the SAME
 *     bounded extension (`DOWNTIME_DISPATCH_EXTEND_MAX`) the own-backlog
 *     fallback uses. The first eligible item in that canonical order wins; the
 *     sweep is a bounded WINDOW over roots, never a second ranking.
 *  2. **Round-robin fairness (AC4).** The starting root is the
 *     least-recently-DISPATCHED registered root, chosen with the SAME (pure,
 *     read-only) cursor the offer path uses — selection never charges
 *     (WL-0MWFIZ8H5005FVNN). The sweep follows the SAME whole-set candidate
 *     order (unknown roots first, ties alphabetical) and applies the SAME
 *     run-length bound as the leader (WL-0MWKY1839000JM5O): a root that already
 *     dispatched twice in succession with the machine run ledger as evidence is
 *     deferred behind its peers at ANY free-slot count (WL-0MXPE6KG6009F689),
 *     so the two paths cannot drift; when no peer takes the slot the ceiling
 *     root still runs and the decision carries `fairness-run-exceeded`. A root is charged ONLY
 *     when the sweep CONSUMES one of its items (`dispatched` /
 *     `spawn-failed` / `marker-write-failed`, via the shared
 *     `isConsumedDispatchOutcome` predicate) — a visit that dispatches
 *     nothing charges no root. The sweep then visits the remaining roots and
 *     runs BEFORE the leader's own out-of-view backlog,
 *     so a busy leader root cannot starve the registry.
 *  3. **No gate bypass (AC2).** Every candidate passes the FULL sequential
 *     filter chain against ITS OWN root's state (freeze marker, review queue,
 *     in-flight panes, cooldown log, claim target). A gate that holds the only
 *     swept candidate keeps its NEUTRAL terminal reason (the caller's hold
 *     flags), never `no-candidate`.
 *  4. **Fail-open (AC5).** A root whose head read throws or resolves
 *     `{ok:false}` (missing/unreadable) is skipped without a strike and never
 *     crashes the tick. When every registered root fails, the caller's terminal
 *     reason is unchanged.
 *  5. **Fail-safe (AC6).** No registry (absent/empty after normalisation) ⇒
 *     `null` immediately, with no cursor read/write and no extra `wl` spawn —
 *     today's behaviour byte-for-byte.
 *  6. A swept dispatch is recorded with `selectionPath:
 *     'registered-root-sweep'` and does NOT raise `ownBacklogDispatch`: the
 *     leader is serving a registered root, not its own backlog, so it must not
 *     hand off leadership (that would flap the machine-wide election on every
 *     sweep).
 */
export async function dispatchFromRegisteredRoots(
  deps: HeadScanDeps,
  opts: RegisteredRootSweepOptions,
  base: HeadScanBase,
  now: number,
): Promise<DowntimeDispatchOutcome | null> {
  const roots = normaliseRegisteredRoots(opts.registeredRoots);
  // AC6: an empty or unresolvable registry leaves today's behaviour unchanged.
  if (roots.length === 0) return null;
  // AC4: the least-recently-DISPATCHED root starts the sweep (selection is a
  // pure read — it charges nothing; only a consumed item charges its root
  // below, WL-0MWFIZ8H5005FVNN). The whole candidate set follows the same
  // ordering, and the parent AC1 run-length bound (the leader's SAME
  // machine-scoped run ledger source) defers a root that already dispatched
  // twice in succession behind its peers at ANY free-slot count — so the
  // sweep and the offer path cannot drift (WL-0MWKY1839000JM5O,
  // WL-0MWT3Z9M9002Z9BF, WL-0MXPE6KG6009F689). The ledger is read for EVERY
  // cardinality, including one, and a ceiling root that dispatches carries the
  // `fairness-run-exceeded` token. Fail-open: an absent/corrupt ledger means no
  // deferral, exactly today's ordering.
  // Fair-share ordering (WL-0MXPE8EC90057W3N R3/R5): the registry is ordered
  // inside the merged candidate universe (offer roots ∪ registered roots) so
  // its credit accounting includes the same active roots as the offer path.
  const registeredSet = new Set(roots);
  const universe = [...new Set([...(opts.candidateRoots ?? []), ...roots])];
  const orderedUniverse = orderRootsFairShare(opts.coordinationDir, universe);
  const selection = orderedUniverse.filter((root) => registeredSet.has(root));
  const first = selection[0] ?? null;
  const previousRun =
    selection.length > 0 ? await readPreviousDispatchRun(opts.coordinationDir, opts.cwd) : null;
  const { ordered, ceilingRoot } = applyRunLengthCeiling(selection, previousRun, true);
  for (const root of ordered) {
    // AC5: a missing/unreadable root resolves `null` (the reader already
    // catches thrown reads and `{ok:false}`) — a skip, never a strike.
    const window = await readOwnHeadWindow(deps, root, opts.browseItemCount);
    if (window === null) continue;
    // AC2: the freeze marker is PER ROOT. Reuse the tick-level read for the
    // leader's own root; a registered root is read fresh so its own freeze can
    // never be bypassed (and the leader's freeze cannot wrongly block it).
    const frozen =
      root === opts.cwd ? opts.frozen : isFrozenStatus(deps.readCodeFreezeStatus(root));
    const outcome = await dispatchFromOwnHead(
      deps,
      opts,
      {
        ...base,
        root,
        window,
        frozen,
        kinds: null,
        excludeIds: EMPTY_EXCLUDE,
        selectionPath: 'registered-root-sweep',
        selectionReason: 'registered-root-sweep',
        skipOnLostClaim: true,
        includeHead: true,
      },
      now,
    );
    // A dispatch, or a terminal (strike/spawn-failed/…) outcome, ends the
    // tick. A root with nothing dispatchable returns `null` and the sweep
    // continues to the next registered root. The consumed-offer charge (and the
    // run-ledger advance in the same lock hold) already happened inside
    // `dispatchFromOwnHead` (WL-0MWT54AR8005LMKN).
    if (outcome !== null) {
      // Per-project fairness accounting (WL-0MWKY141H002LULI AC3): the
      // sweep's OWN selection rides the outcome so the orchestrator records
      // `selectedRoot` for the registry candidate universe (the offer-list
      // selection is a different universe and would misattribute a sweep).
      // A ceiling root that actually dispatches is marked explicitly as
      // exceeding the run-length bound (WL-0MXPE6KG6009F689).
      return isConsumedDispatchOutcome(outcome)
        ? withRunExceeded({ ...outcome, selectedRoot: first }, root, ceilingRoot)
        : outcome;
    }
  }
  return null;
}
