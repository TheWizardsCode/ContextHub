/**
 * packages/herdr/src/downtime-worker.dispatch-filter.ts — the Herdr list-head
 * FILTER pipeline (WL-0MTK1ILM2009QYB2 AC1–2).
 *
 * Single responsibility: turn the ranked Herdr selection head into at most one
 * dispatch by applying every safety gate as a sequential FILTER on that
 * ordered sequence — never by ranking again. The critical-first scan bypasses
 * only the non-safety filters; the CAS claim inside the claim pipeline still
 * serialises concurrent panes.
 *
 * Parent: WL-0MVF3F9A7000HKP7 (decompose the `downtime-worker.ts` god class).
 * Moved verbatim out of `downtime-worker.ts` by WL-0MVLII0NO007JJBA (extract
 * the downtime-worker dispatch pipeline). `selectCriticalFirstCandidates` and
 * `CriticalFirstCandidate` are consumer-facing and re-exported from the
 * barrel; the filter itself is internal to the dispatch entry. No behaviour
 * change: filter order, hold reasons and log lines are identical.
 *
 * Continuable holds (WL-0MWBT76WY00298AY): both loops of
 * `dispatchFromHerdrList` (normal and critical-first) continue past exactly
 * the outcomes `isContinuableHoldOutcome` allow-lists — lost claims
 * (`claim-failed` / `claim-rolled-back`), neutral host-budget refusals
 * (`host-budget-implement` / `host-budget-audit` / `host-budget-unknown` /
 * `audit-budget-saturated` / `audit-budget-unknown`) and a failed dependency
 * READ (`dependency-lookup-failed`, WL-0MXFE9MVF002AX4Y). A budget refusal is
 * recorded on `flags.hostBudgetReason` / `flags.hostBudget` (reason +
 * `{live, max}` evidence) plus `flags.hostBudgetDetail` (the failing proxy
 * exchange on a fail-closed audit read, WL-0MWDDHVF2004PTYX AC3); a failed
 * dependency read is recorded on `flags.dependencyLookupReason` (the item
 * still fails closed). In both cases the scan steps to the next candidate, so
 * prep work ranked behind the refused/broken candidate still dispatches and
 * the caller can report the neutral terminal reason when nothing else does. A
 * pre-check refusal derived from a held lease records its cooldown on
 * `flags.hostBudgetRetryAfterS` (WL-0MWJE9N7L001V6XI), so the terminal
 * decision names it exactly like an admission `429`. Every other
 * non-dispatched outcome (`wl-error`, `spawn-failed`, `marker-write-failed`,
 * `anchor-unavailable`, `dependency-blocked`, …) returns immediately,
 * preserving the strike/skip semantics.
 */

import {
  applyAuditFirstPrecedence,
  auditItemEligible,
  auditPinAdmits,
  classifyItemForDispatch,
  classifyItemForDispatchDetail,
  evaluateCriticalFirstGuard,
  flagBudgetExhausted,
  isAttemptBudgetExhausted,
  isImplementHeldByReviewGate,
  resolveOvernightAdmission,
  type OvernightAdmission,
  type OvernightAdmissionSettings,
  type ReviewQueueGateResult,
} from './downtime-worker.gates.js';
import {
  dispatchedItemMarkers as _dispatchedMarkers,
  isNonTerminalCooldownActive as _isNonTerminalCooldownActive,
  markerStillExcludes as _markerStillExcludes,
  readDowntimeLogEntries as _readDowntimeEntries,
  type DispatchMarker,
} from './downtime-log.js';
import type { LocalPreference, LocalPreferenceMode } from './local-preference.js';
import {
  isContinuableHoldOutcome,
  isHostBudgetHoldReason,
  type DowntimeDispatchDeps,
  type DowntimeDispatchOutcome,
} from './downtime-worker.dispatch-contract.js';
import { dispatchClaimedTier } from './downtime-worker.dispatch-claims.js';
import {
  DEPENDENCY_LOOKUP_FAILED_REASON,
  createDependencyRecheckMemo,
  memoizeBlockerFetcher,
} from './downtime-worker.claim-dependency-guard.js';
import { criticalSkillKind, type CriticalCandidate } from './downtime-worker.parsers.js';
import { resolveDependencyFrontier } from './downtime-worker.selection.js';
import type {
  DowntimeCandidate,
  DowntimeHerdrItem,
  DowntimeSkillKind,
  DowntimeStage,
  InFlightPanes,
} from './downtime-worker.types.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.js';

// ── Herdr list-head filter dispatcher (WL-0MTK1ILM2009QYB2 AC1–2) ────

/** A critical Herdr-head item paired with the stage-appropriate dispatch kind. */
export interface CriticalFirstCandidate {
  item: DowntimeHerdrItem;
  kind: DowntimeSkillKind;
}

/**
 * Critical-first selection for the Herdr-head paths (WL-0MU6UL3XY001M3VT).
 *
 * Returns the open OR blocked critical items of a Herdr head that pass the
 * NON-BYPASSABLE safety gates, in deterministic order (lowest `sortIndex`
 * first — the historical critical-tier ordering):
 *
 *  - `needsProducerReview === true` excludes that candidate;
 *  - `classifyItemForDispatch` excludes non-dispatchable shapes (retired
 *    stage, missing fields, above-effort-cap `plan_complete`);
 *  - while the code-freeze marker is frozen OR ambiguous, the
 *    split-by-skill rule pauses audit/implement candidates while
 *    plan/intake/risk-effort prep still passes — matching the direct
 *    dispatch path's freeze filter (Q1).
 *
 * The NON-SAFETY filters that the HERDR paths deliberately bypass for
 * critical work — the dispatched-marker exclusion and the review-queue
 * depth hold — are NOT applied here, so a critical item held by a non-safety
 * filter is escalated rather than starved by lower-priority work (AC1/AC4a).
 * Free-slot minimums and the active-audit single-flight check are
 * dispatch-time gates: the direct dispatcher applies them after selection;
 * the offer computation intentionally does not (they are not offer gates).
 *
 * No second ranking is introduced (AC3): candidates always come from the
 * passed Herdr head, never a separate `wl list` lookup.
 */
export function selectCriticalFirstCandidates(
  items: DowntimeHerdrItem[],
  now: number = Date.now(),
  frozen: boolean = false,
): CriticalFirstCandidate[] {
  const sorted = items
    .filter((i) => i.priority === 'critical' && (i.status === 'open' || i.status === 'blocked') && i.needsProducerReview !== true)
    .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0));
  const out: CriticalFirstCandidate[] = [];
  for (const item of sorted) {
    const kind = classifyItemForDispatch(item, now);
    if (kind === null) continue;
    // Safety gate: code-freeze/ambiguous split-by-skill (Q1).
    if (frozen && (kind === 'audit' || kind === 'implement')) continue;
    out.push({ item, kind });
  }
  return out;
}

// ── Dependency-frontier guard for the Herdr-head paths ────────────────
//
// Parent WL-0MWWLLGD2001QKAL (F2 WL-0MWWMPBL8003X59M). The display worklist
// deliberately includes dependency-blocked items (WL-0MV6TFX0600145M2), so a
// blocked CRITICAL item is still in the Herdr head and, at `plan_complete` with
// in-cap risk/effort, would classify as `implement`. Display must keep showing
// it; dispatch must never target it. This guard is the ONE place the
// `depends-on` edge is consulted on the head/coordination paths — the direct
// dispatcher and the offer computation both call it, so they cannot drift.

/** Resolve an item's outbound `depends-on` blockers (`wl dep list` seam). */
export type BlockerFetcher = (
  cwd: string,
  itemId: string,
) => Promise<CriticalCandidate[] | null>;

/**
 * The guard's verdict for ONE critical candidate:
 *
 *  - `{ok: true, target: candidate}` — the candidate is not dependency-blocked
 *    (its own `depends-on` frontier is empty), so it is its own dispatch/offer
 *    target. The ORIGINAL candidate object is returned unchanged.
 *  - `{ok: true, target: blocker}` — the candidate IS dependency-blocked but
 *    the chain resolves to the nearest open dispatchable blocker, which is
 *    returned as a `CriticalFirstCandidate` carrying the BLOCKER's
 *    stage-appropriate skill.
 *  - `{ok: true, target: null}` — the candidate is dependency-blocked and the
 *    chain bottoms in non-dispatchable/closed items: nothing dispatchable this
 *    tick (never the candidate itself).
 *  - `{ok: false, reason: 'dependency-lookup-failed'}` — the blocker lookup
 *    failed (threw or returned the legacy `null` fail-closed signal). The
 *    caller fails closed: NO critical dispatch this tick, recorded with the
 *    stable `dependency-lookup-failed` decision-log reason.
 */
export type HeadDependencyFrontierResult =
  | { ok: true; target: CriticalFirstCandidate | null }
  | { ok: false; reason: 'dependency-lookup-failed'; itemId: string };

/** Project a Herdr head item onto the frontier walk's candidate shape. */
function toCriticalCandidate(item: DowntimeHerdrItem): CriticalCandidate {
  return {
    id: item.id,
    title: item.title,
    status: item.status ?? 'open',
    stage: item.stage ?? 'idea',
    ...(item.risk !== undefined ? { risk: item.risk } : {}),
    ...(item.effort !== undefined ? { effort: item.effort } : {}),
    ...(item.sortIndex !== undefined ? { sortIndex: item.sortIndex } : {}),
    ...(item.priority !== undefined ? { priority: item.priority } : {}),
    ...(item.needsProducerReview !== undefined
      ? { needsProducerReview: item.needsProducerReview }
      : {}),
  };
}

/** Project a resolved frontier blocker back onto a Herdr-head item. */
function toHerdrItem(candidate: CriticalCandidate): DowntimeHerdrItem {
  return {
    id: candidate.id,
    title: candidate.title,
    status: candidate.status,
    stage: candidate.stage,
    ...(candidate.priority !== undefined ? { priority: candidate.priority } : {}),
    ...(candidate.risk !== undefined ? { risk: candidate.risk } : {}),
    ...(candidate.effort !== undefined ? { effort: candidate.effort } : {}),
    ...(candidate.sortIndex !== undefined ? { sortIndex: candidate.sortIndex } : {}),
    ...(candidate.needsProducerReview !== undefined
      ? { needsProducerReview: candidate.needsProducerReview }
      : {}),
  };
}

/**
 * Resolve the dependency frontier of ONE `selectCriticalFirstCandidates` output.
 *
 * Reuses `resolveDependencyFrontier` (the legacy tier chain's walk) so the
 * nearest-open-blocker semantics, the implement caps, the producer-review
 * exclusion and the cycle/depth bounds are defined ONCE. The wrapper adds only
 * the two things the legacy walk leaves implicit for the head paths:
 *
 *  1. it converts a Herdr head item into the frontier candidate shape and the
 *     resolved blocker back into a `{item, kind}` head candidate; and
 *  2. it distinguishes a lookup FAILURE (`{ok:false}`) from a chain that
 *     legitimately bottoms (`target:null`), because the head paths must fail
 *     CLOSED on a broken `wl dep list` (AC3) while a bottomed chain simply
 *     dispatches nothing at that candidate.
 *
 * Optional seam: when `fetchBlockers` is absent the guard is inert and returns
 * the candidate unchanged (legacy/test callers stay byte-identical).
 */
export async function resolveHeadDependencyFrontier(
  candidate: CriticalFirstCandidate,
  fetchBlockers: BlockerFetcher | undefined,
  cwd: string,
  opts: { maxDepth?: number } = {},
): Promise<HeadDependencyFrontierResult> {
  if (fetchBlockers === undefined) return { ok: true, target: candidate };
  // Track the first failing lookup so a `null` returned by the walk (which is
  // indistinguishable from a bottomed chain at the call site) still resolves
  // to a fail-closed verdict.
  let failedItemId: string | null = null;
  const fetch = async (itemId: string): Promise<CriticalCandidate[] | null> => {
    try {
      const blockers = await fetchBlockers(cwd, itemId);
      if (blockers === null && failedItemId === null) failedItemId = itemId;
      return blockers;
    } catch {
      if (failedItemId === null) failedItemId = itemId;
      throw new Error('dependency lookup failed');
    }
  };
  try {
    const frontier = await resolveDependencyFrontier(
      toCriticalCandidate(candidate.item),
      fetch,
      opts,
    );
    if (failedItemId !== null) {
      return { ok: false, reason: 'dependency-lookup-failed', itemId: failedItemId };
    }
    if (frontier === null) return { ok: true, target: null };
    // Not dependency-blocked: the walk returns the candidate itself. Preserve
    // the ORIGINAL object (full Herdr item) so callers can detect "no redirect".
    if (frontier.id === candidate.item.id) return { ok: true, target: candidate };
    const kind = criticalSkillKind(frontier.stage);
    if (kind === null) return { ok: true, target: null };
    return { ok: true, target: { item: toHerdrItem(frontier), kind } };
  } catch {
    return {
      ok: false,
      reason: 'dependency-lookup-failed',
      itemId: failedItemId ?? candidate.item.id,
    };
  }
}

export async function dispatchFromHerdrList(
  deps: DowntimeDispatchDeps,
  items: DowntimeHerdrItem[],
  ctx: { cwd: string; model: string; localPreference?: LocalPreference; localPreferenceMode?: LocalPreferenceMode; freeSlots?: number; frozen: boolean; cpuSaturated: boolean; panesEligible: boolean; auditSlotBudget: number | undefined; pinnedAuditItemId?: string; reviewGate: ReviewQueueGateResult | null; markerStaleWindowMs: number; nonTerminalCooldownMs: number; maxAttempts: number; inFlight: InFlightPanes;
    /**
     * Overnight audit-only settings (WL-0MY1N7QTK0082BHZ). Optional and
     * fail-closed when absent: a direct API caller that supplies no settings
     * never enables a hold; production threads the live settings snapshot.
     */
    overnightSettings?: OvernightAdmissionSettings;
    /**
     * Precomputed overnight admission resolved ONCE from the already-fetched
     * head (WL-0MY1N7QTK0082BHZ). Used by the whole-backlog extension rounds
     * so their depth stays the head's depth (no second `wl` read).
     */
    overnightAdmission?: OvernightAdmission;
  },
  flags: { auditInFlight: boolean; auditCheckFailed: boolean;
    auditCheckError?: string; freshnessSkip: boolean; reviewHeld: boolean;
    cooldownHeld: boolean; budgetExhausted: boolean; cpuHeld: boolean;
    /**
     * At least one candidate was skipped SOLELY by the derived
     * child-readiness hold (WL-0MXHSMXF8006QFDL): the caller reports the
     * neutral `child-readiness-hold` reason instead of `no-candidate` when
     * nothing else dispatches, so a parked-but-not-empty backlog never arms
     * the empty-backlog cooldown.
     */
    childrenHeld: boolean;
    auditHostSaturated: boolean; hostBudgetReason?: string;
    hostBudget?: { live: number; max: number }; hostBudgetDetail?: string;
    /**
     * First `dependency-lookup-failed` hold this scan recorded
     * (WL-0MXFE9MVF002AX4Y AC4). The candidate is refused (fail closed), but
     * the failure is scoped to it, so the scan keeps going and the caller
     * reports this token instead of `no-candidate` when nothing else
     * dispatches.
     */
    dependencyLookupReason?: string;
    /**
     * The cooldown the audit pre-check derived from the availability payload's
     * held lease (WL-0MWJE9N7L001V6XI): carried so the terminal decision names
     * when the tier re-checks, exactly like the admission `429` arm's
     * `retryAfterS`. Absent when the payload named no usable lease.
     */
    hostBudgetRetryAfterS?: number;
    /**
     * At least one non-critical non-audit candidate was held SOLELY by the
     * overnight audit-only mode (WL-0MY1N7QTK0082BHZ). Recorded as the hold
     * evidence; the dedicated terminal reason is owned by the sibling item.
     */
    overnightHeld?: boolean },
): Promise<DowntimeDispatchOutcome | null> {
  if (items.length === 0) return null;
  // ONE dependency-read memo for this dispatch tick (F3, WL-0MWWMPCD2008HSSP):
  // shared by the F2 selection guard and the claim-boundary guard below, so a
  // candidate costs at most one `wl dep list` even when both inspect it.
  const dependencyRecheckMemo = createDependencyRecheckMemo();
  const fetchBlockers = deps.fetchCriticalBlockers === undefined
    ? undefined
    : memoizeBlockerFetcher(deps.fetchCriticalBlockers, dependencyRecheckMemo);
  const entries = await _readDowntimeEntries(ctx.cwd);
  // Item ids already flagged this call so the producer-review flag is set at
  // most ONCE per dispatch even when the same critical item is visited by
  // both the critical-first scan and the normal scan (AC7c).
  const flaggedForBudget = new Set<string>();
  // Staleness-aware success-marker maps (WL-0MU6UL0RJ008IHGT): id → the
  // dispatched-at stage + timestamp, read once per dispatch and consulted
  // below through `markerStillExcludes`.
  const markerMaps: Record<DowntimeSkillKind, Map<string, DispatchMarker>> = {
    audit: _dispatchedMarkers(entries, 'audit'),
    implement: _dispatchedMarkers(entries, 'implement'),
    plan: _dispatchedMarkers(entries, 'plan'),
    intake: _dispatchedMarkers(entries, 'intake'),
    'risk-effort': _dispatchedMarkers(entries, 'risk-effort'),
  };
  // Audit-first precedence + overnight audit-only admission gate
  // (WL-0MY1N7QTK0082BHZ): ONE shared rule, expressed once around the
  // existing canonical ordering. Depth comes from the ALREADY-FETCHED head
  // (no extra `wl` read); the critical-first scan below is unchanged and
  // critical candidates stay exempt from the overnight hold.
  const dispatchNow = Date.now();
  const overnightAdmission =
    ctx.overnightAdmission ?? resolveOvernightAdmission(items, dispatchNow, ctx.overnightSettings);
  const orderedItems = applyAuditFirstPrecedence(items, dispatchNow);

  // ── Critical-first scan (WL-0MU6UL3XY001M3VT) ──────────────────────
  // A critical item blocked by a NON-SAFETY filter (e.g. a stale dispatched
  // marker or the review-queue depth gate) must be escalated within one idle
  // cycle. The legacy critical-first tier (`dispatchDowntimeWork`) is dead
  // whenever the Herdr head is non-empty — which is always, since critical
  // items are mandatory-always in the head — so a blocked critical item is
  // otherwise skipped while lower-priority work consumes the window.
  //
  // `selectCriticalFirstCandidates` yields the eligible open critical items
  // (Herdr head, safety gates only); this loop bypasses the non-safety
  // filters (dispatched-marker exclusion, review-queue depth hold) and adds
  // the dispatch-time free-slot minimum. The CAS claim inside
  // `dispatchClaimedTier` still serialises concurrent panes (AC2).
  //
  // In-flight guard (WL-0MUBEZ6PE002WLP4 / F3 WL-0MUBVKXQJ000L8EO): the
  // marker bypass is NO LONGER unconditional. A critical item whose status has
  // reverted to `open` at its marker's stage while a dispatch pane is still
  // live (the confirmed H1+H5 duplicate mechanism) is skipped by the
  // item-scoped guard below — see `evaluateCriticalFirstGuard` for the full
  // decision table. Escalation of a genuinely stuck item is preserved (AC3).
  for (const rawCriticalFirst of selectCriticalFirstCandidates(items, Date.now(), ctx.frozen)) {
    // Dependency-frontier guard (F2): a dependency-blocked critical item is
    // NEVER dispatched at itself. The nearest open dispatchable blocker is the
    // target (with ITS stage-appropriate skill) or nothing is dispatched. A
    // broken `wl dep list` fails CLOSED for the item and is recorded as the
    // stable `dependency-lookup-failed` decision-log hold; the scan then tries
    // the next critical candidate rather than aborting the tick
    // (WL-0MXFE9MVF002AX4Y AC4).
    const guarded = await resolveHeadDependencyFrontier(
      rawCriticalFirst,
      fetchBlockers,
      ctx.cwd,
    );
    if (!guarded.ok) {
      flags.dependencyLookupReason ??= guarded.reason;
      continue;
    }
    // Chain bottoms in non-dispatchable/closed blockers → this candidate is
    // never a dispatch target; try the next critical candidate.
    if (guarded.target === null) continue;
    const candidate = guarded.target.item;
    const kind = guarded.target.kind;
    // Host-CPU gate (WL-0MVK0UO3Q002TXW6 AC2): while the host is saturated a
    // critical implement is refused too — saturation is exactly when starting
    // new heavy work does harm. Critical plan/intake prep still passes.
    if (ctx.cpuSaturated && (kind === 'audit' || kind === 'implement')) {
      flags.cpuHeld = true;
      continue;
    }
    // Safety gate: per-tier free-slot minimums (parent WL-0MT32F90UAD2 AC3).
    // The audit minimum is per-CANDIDATE (parent WL-0MSORQ8Y4004YT63 C3): a
    // leaf audit dispatches in the single-free-slot band while a parent (or an
    // untrustworthy scope lookup) keeps the unchanged 2-slot gate. A relaxed
    // leaf-audit tick additionally pins the one slot to ITS candidate
    // (WL-0MVV1F0HK009JQAP C4), so no other audit item may consume it.
    if (kind === 'audit' && !auditPinAdmits(ctx.pinnedAuditItemId, candidate.id)) continue;
    if (kind === 'audit' && !(await auditItemEligible(deps, candidate, ctx.auditSlotBudget, ctx.cwd))) continue;
    if (kind !== 'audit' && !ctx.panesEligible) continue;
    // In-flight guard: never re-dispatch an item with a live working pane.
    const inFlightMarker = markerMaps[kind]?.get(candidate.id);
    const guard = evaluateCriticalFirstGuard(
      candidate.id,
      ctx.inFlight,
      inFlightMarker?.dispatchedAt,
      Date.now(),
      ctx.markerStaleWindowMs,
    );
    if (!guard.escalate) continue;
    // Per-item/per-kind attempt budget (WL-0MUKYEXMK0033MFK AC1/AC2/AC3): a
    // critical item that has exhausted its automatic attempts is flagged for
    // producer review and skipped — escalation, not starvation. The budget is
    // a stronger escalation than the in-flight guard, so it is evaluated
    // after the guard (a genuinely live pane is never pre-empted) but before
    // the dispatch attempt.
    if (isAttemptBudgetExhausted(entries, candidate.id, kind, candidate.stage, ctx.maxAttempts)) {
      if (!flaggedForBudget.has(candidate.id)) {
        flaggedForBudget.add(candidate.id);
        await flagBudgetExhausted(deps, candidate.id, ctx.cwd);
      }
      flags.budgetExhausted = true;
      continue;
    }
    const cand: DowntimeCandidate = {
      id: candidate.id,
      title: candidate.title,
      stage: kind === 'audit' ? 'audit' : (String(candidate.stage) as DowntimeStage),
      status: candidate.status,
      priority: candidate.priority,
      sortIndex: candidate.sortIndex,
    };
    const outcome = await dispatchClaimedTier(deps, kind, cand, {
      model: ctx.model,
      cwd: ctx.cwd,
      localPreference: ctx.localPreference,
      localPreferenceMode: ctx.localPreferenceMode,
      selectionPath: 'critical-first',
      selectionReason: guard.reason,
      dependencyRecheckMemo,
    });
    if (outcome.dispatched) return outcome;
    // Continuable holds (WL-0MWBT76WY00298AY AC1/AC3): a host-budget refusal
    // is NEUTRAL and candidate-scoped, so record the FIRST refusal's token and
    // `{live, max}` evidence in `flags` and try the next critical candidate
    // instead of ending the scan. Lost claims keep today's continue. Every
    // other terminal outcome (wl-error, spawn-failed, anchor-unavailable) is
    // returned unchanged so the caller's strike/skip semantics are kept.
    if (!isContinuableHoldOutcome(outcome)) return outcome;
    if (outcome.reason === DEPENDENCY_LOOKUP_FAILED_REASON) {
      flags.dependencyLookupReason ??= outcome.reason;
      continue;
    }
    if (isHostBudgetHoldReason(outcome.reason)) {
      flags.hostBudgetReason ??= outcome.reason;
      if (outcome.budget !== undefined) flags.hostBudget ??= outcome.budget;
      // Failing exchange on a fail-closed audit-budget refusal
      // (`audit-budget-unknown`): carried so the terminal decision can name
      // the broken proxy contract (WL-0MWDDHVF2004PTYX AC3).
      if (outcome.detail !== undefined) flags.hostBudgetDetail ??= outcome.detail;
    }
  }

  for (const item of orderedItems) {
    // Classify solely by list-provided fields — `classifyItemForDispatch`
    // already enforces risk/effort/audit-freshness gates (WL-0MTK1ILM2009QYB2).
    const now = Date.now();
    const info = {
      id: item.id,
      title: item.title,
      status: item.status,
      stage: item.stage,
      priority: item.priority,
      risk: item.risk,
      effort: item.effort,
      auditedAt: item.auditedAt,
      updatedAt: item.updatedAt,
      sortIndex: item.sortIndex,
      parentId: item.parentId,
      deletedBy: item.deletedBy,
      // Assignee hold (WL-0MV85WCJJ0087VMP): carried into the classification
      // info so a held item is excluded by `classifyItemForDispatch` here too.
      assignee: item.assignee,
      needsProducerReview: item.needsProducerReview,
      // `startOn` scheduling gate (WL-0MWMGEWH7004VUFI): a future item is
      // filtered out of the list-head candidate set at every tier.
      startOn: item.startOn,
      createdAt: item.createdAt,
      // Derived child-readiness hold (WL-0MXHSMXF8006QFDL): the head is the
      // display feed and still lists a held epic, so the classification must
      // see the CLI evidence to refuse it.
      childReadiness: item.childReadiness,
    };
    const classification = classifyItemForDispatchDetail(info, now);
    if (classification.kind === null) {
      // Record the neutral hold so an all-held window reports it rather than
      // `no-candidate` (see the flag's doc above).
      if (classification.gate === 'children-held') flags.childrenHeld = true;
      continue;
    }
    const k = classification.kind;
    // Overnight audit-only admission gate (WL-0MY1N7QTK0082BHZ): inside the
    // configured band with audit-eligible depth >= 1, every non-critical
    // candidate whose kind is not `audit` is held. Critical candidates are
    // exempt at every hour; depth 0 (or absent/unusable settings) leaves the
    // chain byte-for-byte unchanged.
    if (overnightAdmission.mode && item.priority !== 'critical' && k !== 'audit') {
      flags.overnightHeld = true;
      continue;
    }
    // Dependency-frontier guard (F2) on the normal scan: the critical-first
    // scan above owns the REDIRECT to the nearest blocker, so a
    // dependency-blocked critical item is skipped here (never dispatched at
    // itself). A broken read fails the ITEM closed and is recorded as a
    // continuable hold; the scan steps to the next candidate
    // (WL-0MXFE9MVF002AX4Y AC4). Non-critical items keep today's unchanged
    // behaviour.
    if (item.priority === 'critical' && fetchBlockers !== undefined) {
      const guarded = await resolveHeadDependencyFrontier(
        { item, kind: k },
        fetchBlockers,
        ctx.cwd,
      );
      if (!guarded.ok) {
        flags.dependencyLookupReason ??= guarded.reason;
        continue;
      }
      if (guarded.target === null || guarded.target.item.id !== item.id) continue;
    }
    // Active-audit single-flight check (WL-0MT3PHW4I002SNOV): runs BEFORE
    // dispatched-marker exclusion to match legacy tier behavior. While an
    // audit is in-flight the audit tier is skipped entirely, so we must
    // check this before filtering dispatched items (a dispatched item may
    // still be the active-audit item that should cause the skip).
    // Proxy availability threaded into admission (WL-0MWJE9IEH001R3P1 AC1):
    // the audit pre-check below reads it ONCE for THIS candidate and the
    // dispatch attempt hands that same observation to admission, so the two
    // can never disagree and no second GET is issued.
    let auditAvailability: AuditAvailabilityOutcome | undefined;
    if (k === 'audit') {
      const active = await deps.getActiveAudit(ctx.cwd);
      if (active.ok) auditAvailability = active.availability;
      // Audit-budget refusal (WL-0MWAMSDNW000SL0E, proxy-derived; formerly the
      // host-wide ledger, WL-0MVXY0XPF006YUHA F2): the source tells the
      // proxy/host-wide budget refusal from the per-worklog marker check, and
      // `reason`/`budget` carry the cap decision (`audit-budget-saturated` /
      // `audit-budget-unknown` on the proxy path; `host-budget-audit` /
      // `host-budget-unknown` for any host-wide source) plus its live/max
      // evidence, so the terminal reason is reported
      // rather than inferred here. `detail` records the failing proxy exchange.
      if (active.ok) { if (active.active) { flags.auditInFlight = true; if (active.source === 'host-wide' || active.source === 'proxy') { flags.auditHostSaturated = true; if (typeof active.reason === 'string') { flags.hostBudgetReason = active.reason; } if (active.budget !== undefined) { flags.hostBudget = active.budget; } if (typeof active.detail === 'string') { flags.hostBudgetDetail = active.detail; } if (typeof active.retryAfterS === 'number') { flags.hostBudgetRetryAfterS = active.retryAfterS; } } continue; } } else { flags.auditCheckFailed = true; flags.auditCheckError = (active as { error?: string }).error ?? 'active-audit check failed'; continue; }
      try { if (await deps.hasFreshAudit(item.id, ctx.cwd)) { flags.freshnessSkip = true; continue; } } catch { /* fail-open */ }
    }
    // Dispatched-marker exclusion per kind — mirrors legacy tier exclusion
    // (WL-0MSLIY8ZR004QUSY/AC6) but applied as a filter on the Herdr head,
    // and staleness-aware (WL-0MU6UL0RJ008IHGT): a success marker excludes
    // ONLY while the item is STILL at the marker's dispatched-at stage AND
    // the marker is fresh (age ≤ ctx.markerStaleWindowMs). A stale marker at
    // an unchanged stage is released, so a pane that spawned but never
    // advanced the item can no longer strand it permanently (AC1); an
    // advanced item releases exactly as before (AC2). Audit/implement use
    // the id-guard mode (legacy stage-less markers stay protected while
    // fresh — duplicate-dispatch protection is never weakened); the
    // plan/intake/risk-effort stage-guard tiers release a legacy marker.
    const marker = markerMaps[k]?.get(item.id);
    if (
      marker !== undefined &&
      _markerStillExcludes(
        marker,
        item.stage,
        now,
        ctx.markerStaleWindowMs,
        k === 'audit' || k === 'implement' ? 'id-guard' : 'stage-guard',
      )
    ) {
      continue;
    }
    // Per-item/per-kind attempt budget (WL-0MUKYEXMK0033MFK AC1/AC2/AC3):
    // once the item has been dispatched `maxAttempts` times for this kind at
    // its current stage (including non-terminal closes — each is a marker),
    // it is flagged for producer review and excluded from further automatic
    // dispatch. Neutral sequential filter: never a strike, never
    // 'no-candidate' (AC5).
    if (isAttemptBudgetExhausted(entries, item.id, k, item.stage, ctx.maxAttempts)) {
      if (!flaggedForBudget.has(item.id)) {
        flaggedForBudget.add(item.id);
        await flagBudgetExhausted(deps, item.id, ctx.cwd);
      }
      flags.budgetExhausted = true;
      continue;
    }
    // Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5): a neutral
    // sequential filter — hold an item whose previous same-kind pane closed
    // without reaching a terminal stage until the cooldown elapses (or the
    // item advances past its dispatched-at stage). Never a strike, never
    // 'no-candidate'.
    if (_isNonTerminalCooldownActive(entries, item.id, k, item.stage, ctx.nonTerminalCooldownMs, now)) {
      flags.cooldownHeld = true;
      continue;
    }
    // Code-freeze split-by-skill: audit+implement dispatch pauses during
    // a freeze/ambiguous marker (plan/intake still dispatch).
    if (ctx.frozen && (k === 'audit' || k === 'implement')) continue;
    // Host-CPU gate (WL-0MVK0UO3Q002TXW6 AC2): refuse NEW audit/implement
    // dispatch at or above the threshold; plan/intake/risk-effort keep
    // flowing. Evaluated AFTER the code freeze so a dual-gated tick reports
    // `code-freeze` (AC4 precedence).
    if (ctx.cpuSaturated && (k === 'audit' || k === 'implement')) {
      flags.cpuHeld = true;
      continue;
    }
    // In-flight guard for CRITICAL candidates on the normal loop (AC2.5):
    // the same item-scoped decision table as the critical-first scan, so AC2
    // holds "regardless of selection path". Non-critical candidates keep the
    // marker/TTL behaviour unchanged (the marker already guards them; the
    // guard is scoped to critical items to avoid changing established
    // non-critical semantics — WL-0MUBEZ6PE002WLP4).
    if (item.priority === 'critical') {
      const guard = evaluateCriticalFirstGuard(
        item.id,
        ctx.inFlight,
        marker?.dispatchedAt,
        now,
        ctx.markerStaleWindowMs,
      );
      if (!guard.escalate) continue;
    }
    // Per-tier free-slot minimums (parent WL-0MT32F90V008UAD2 AC3). The audit
    // minimum is per-CANDIDATE (parent WL-0MSORQ8Y4004YT63 C3): a leaf audit
    // dispatches in the single-free-slot band, a parent keeps the unchanged
    // 2-slot gate — the same helper as the critical-first scan above. A relaxed
    // leaf-audit tick also pins its one slot to that candidate
    // (WL-0MVV1F0HK009JQAP C4).
    if (k === 'audit' && !auditPinAdmits(ctx.pinnedAuditItemId, item.id)) continue;
    if (k === 'audit' && !(await auditItemEligible(deps, item, ctx.auditSlotBudget, ctx.cwd))) continue;
    if (k !== 'audit' && !ctx.panesEligible) continue;
    // Review-queue depth gate (WL-0MT2UQWOR007CYY9, live-path rewire by
    // WL-0MTTSWC1X005P4VD): hold a NON-CRITICAL implement candidate while
    // the root-only completed/in_review queue is at/over browseItemCount —
    // the review bottleneck is not overloaded with new non-critical code.
    // Audits (the queue drain), plan, intake and critical implements flow
    // unconditionally (AC1/AC2). The hold is recorded so an otherwise-empty
    // backlog reports 'review-queue-hold' (never 'no-candidate' → no
    // cooldown; polling resumes the moment the queue thins).
    if (isImplementHeldByReviewGate(k, item, ctx.reviewGate)) {
      flags.reviewHeld = true;
      continue;
    }
    const cand: DowntimeCandidate = { id: item.id, title: item.title, stage: k === 'audit' ? 'audit' : (String(item.stage) as DowntimeStage), status: item.status, priority: item.priority, sortIndex: item.sortIndex };
    const outcome = await dispatchClaimedTier(deps, k, cand, {
      model: ctx.model,
      cwd: ctx.cwd,
      localPreference: ctx.localPreference,
      localPreferenceMode: ctx.localPreferenceMode,
      selectionPath: 'normal-scan',
      selectionReason: item.priority === 'critical' ? 'no-live-pane' : 'non-critical',
      ...(auditAvailability !== undefined ? { auditAvailability } : {}),
      dependencyRecheckMemo,
    });
    if (outcome.dispatched) return outcome;
    // Continuable holds (WL-0MWBT76WY00298AY AC1/AC3): record the first
    // host-budget refusal's token + `{live, max}` evidence in `flags` and keep
    // scanning — the prep work ranked behind a budget-refused candidate is not
    // budget-gated and must still dispatch. Lost claims continue as before;
    // every other terminal outcome is returned unchanged.
    if (!isContinuableHoldOutcome(outcome)) return outcome;
    if (outcome.reason === DEPENDENCY_LOOKUP_FAILED_REASON) {
      flags.dependencyLookupReason ??= outcome.reason;
      continue;
    }
    if (isHostBudgetHoldReason(outcome.reason)) {
      flags.hostBudgetReason ??= outcome.reason;
      if (outcome.budget !== undefined) flags.hostBudget ??= outcome.budget;
      // Failing exchange on a fail-closed audit-budget refusal (AC3): carried
      // so the terminal decision can name the broken proxy contract.
      if (outcome.detail !== undefined) flags.hostBudgetDetail ??= outcome.detail;
    }
  }
  return null;
}
