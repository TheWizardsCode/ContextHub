/**
 * packages/herdr/src/downtime-worker.coordination.ts — the coordination OFFER
 * computation.
 *
 * Single responsibility: compute the items an instance OFFERS to the
 * coordination leader — the single most-important item (the tier rank, the
 * candidate shape and the sequential safety filters over the instance's own
 * Herdr list head) PLUS the per-bucket nominees of the same window
 * (parent WL-0MWDDHQON0015T3P AC2/AC3: one nominee per dispatch bucket,
 * partitioned from the SAME single `getHerdrListHead` read) — without
 * dispatching anything.
 *
 * Parent: WL-0MVF3F9A7000HKP7 (decompose the `downtime-worker.ts` god class).
 * Extracted verbatim from `downtime-worker.ts` by WL-0MVLII1AO007TTRK (extract
 * downtime-worker coordination modules). No behaviour change: the tier order,
 * the offer filter chain, the neutral hold reasons and the result
 * discriminants are unchanged — the 15 `downtime-worker.*` suites plus
 * `coordination-dispatch.test.ts` are the preservation gate. The leader half of
 * the same section (gated dispatch, batch runtime, check-in) lives in
 * `downtime-worker.coordination-leader.ts`, which imports this module; the
 * dependency runs one way only (offer computation never imports the leader).
 */

import { DEFAULT_BROWSE_ITEM_COUNT, resolveSprintViewWindow } from './browse-window.js';
import { DEFAULT_DOWNTIME_CPU_GATE_PERCENT } from './host-cpu.js';
import {
  COORDINATION_OFFER_BUCKETS,
  toOfferBucket,
  type CoordinationOfferKind,
} from './coordination.js';
import { rootHasLiveImplementOrAudit } from './host-dispatch-budget.js';
import { liveBudgetPaneIdsFromRecords } from './host-dispatch-budget.live-panes.js';
import {
  defaultFinalAssistantTextReader,
  finishedSessionPaneIds,
} from './host-dispatch-budget.finished-sessions.js';
import {
  COORDINATION_TIER_ORDER,
  DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
  DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  DOWNTIME_DISPATCH_EXTEND_MAX_ROUNDS,
  type CoordinationTierKind,
} from './downtime-worker.constants.js';
import { resolveCpuGate, type HostCpuGateDeps } from './downtime-worker.dispatch-cpu-gate.js';
import { resolveHeadDependencyFrontier, selectCriticalFirstCandidates } from './downtime-worker.dispatch-filter.js';
import type { DowntimeDispatchDeps } from './downtime-worker.dispatch-contract.js';
import {
  OVERNIGHT_AUDIT_HOLD_REASON,
  REVIEW_QUEUE_HOLD_REASON,
  applyAuditFirstPrecedence,
  classifyItemForDispatchDetail,
  evaluateCriticalFirstGuard,
  fetchExtendedHerdrItems,
  flagBudgetExhausted,
  isAttemptBudgetExhausted,
  isImplementHeldByReviewGate,
  readReviewQueueGate,
  resolveOvernightAdmission,
  type DowntimeGateDeps,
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
import {
  summariseEmptyOffer,
  type EmptyOfferAttribution,
  type EmptyOfferReason,
  type OfferRejection,
} from './downtime-worker.offer-attribution.js';
import { resolveInFlightPanes } from './downtime-worker.pane.js';
import { resumeStalledWorkIfAble } from './downtime-worker.stalled-resume.js';
import type {
  CoordinationNominee,
  DowntimeCandidate,
  DowntimeHerdrItem,
  DowntimeItemInfo,
  DowntimeSkillKind,
  DowntimeStage,
  MostImportantItemResult,
} from './downtime-worker.types.js';

/**
 * The offer-facing dependency slice: the dispatch seams the offer computation
 * calls plus the review-queue gate and host-CPU seams. Named structurally so
 * this module never imports the barrel (`CoordinationDeps` lives in
 * `downtime-worker.ts`); every member is the same method the barrel declares,
 * so callers keep passing the full deps object unchanged.
 */
export type CoordinationDeps = DowntimeDispatchDeps & DowntimeGateDeps & HostCpuGateDeps;

// ── Leader-election coordination dispatch (parent WL-0MST3OJ8S0001ROL) ──

/**
 * Rank of a dispatch kind in the coordinator tier priority (audit >>
 * implement >> plan >> intake). Unknown/null kinds rank below every tier
 * (-1) — never dispatchable.
 */
export function coordinationTierRank(kind: DowntimeSkillKind | null): number {
  if (kind === null) return -1;
  const idx = COORDINATION_TIER_ORDER.indexOf(kind as CoordinationTierKind);
  return idx === -1 ? -1 : idx;
}

/** Build a dispatch candidate from fetched item info. */
export function toCoordinationCandidate(info: DowntimeItemInfo): DowntimeCandidate {
  return {
    id: info.id,
    title: info.title ?? '',
    stage: (info.stage as DowntimeStage) ?? 'idea',
    status: info.status,
    priority: info.priority,
    sortIndex: info.sortIndex,
    needsProducerReview: info.needsProducerReview,
  };
}

/**
 * Compute this instance's most-important dispatchable work item (parent
 * AC3 / AC5): the FIRST item of ITS OWN worklog's Herdr selection list
 * (the canonical ranking — fetcher → smart-selection → grouping,
 * WL-0MTK1ILM2009QYB2 "dispatcher == Herdr list head") that passes the
 * sequential dispatch filters. This feeds the coordination check-in
 * OFFER: the entry an instance stores in the shared coordination file is
 * exactly its current Herdr list head, so the leader never has to
 * re-rank an offer against a second ordering (see
 * `dispatchFromCoordination`).
 *
 * Tier-aware offers (parent WL-0MWDDHQON0015T3P AC2/AC3): the SAME single
 * sprint-view window is also partitioned into the three dispatch buckets
 * (`implement` / `audit` / `prep`), producing one `nominees` entry per
 * bucket — the canonical FIRST offerable item of that bucket — from the
 * single `getHerdrListHead` read (no per-bucket `wl` spawn, no second
 * ranking: window order IS the ranking, and only the existing sequential
 * filters are applied per bucket). The visible window is a RENDERING bound,
 * not a dispatch bound (WL-0MWFJ8R1P005G1H1): a bucket the window leaves
 * empty is filled from beyond the window by the whole-backlog widening
 * below — same ranking, same filters, one read path (supersedes AC3's
 * "the window is never widened to fill a bucket"). The critical-escalation
 * path keeps today's single-offer shape (`nominees` empty) — the check-in
 * write path falls back to a single-offer `offers` payload for it.
 *
 * The filters mirror the direct dispatch path (`dispatchFromHerdrList`)
 * but WITHOUT dispatching:
 *  - scheduled prompts are skipped (they have no work item);
 *  - `classifyItemForDispatch` enforces the producer-review gate
 *    (WL-0MTIAL65N004T22F) plus the audit freshness/recency window and
 *    the implement risk/effort caps;
 *  - the dispatched-marker exclusions (audit/implement/plan/intake marker
 *    sets, WL-0MSLIY8ZR004QUSY) ensure an item already dispatched by this
 *    worker is never offered again — the durable marker stays the source
 *    of truth;
 *  - the code-freeze split-by-skill pauses audit/implement offers while
 *    frozen (plan/intake still offer) — the same freeze semantics as the
 *    dispatch path (WL-0MSQ0RPQP00636JY);
 *  - the review-queue depth gate (WL-0MT2UQWOR007CYY9, rewired by
 *    WL-0MTTSWC1X005P4VD) holds a NON-CRITICAL implement offer while the
 *    root's completed/in_review queue is deep — audits (the queue drain),
 *    plan, intake and critical implements still offer; when ONLY held
 *    implements remain the result is `{ok:true, reviewQueueHold:true}`
 *    (never `noCandidate`), so the no-candidate cooldown is not entered
 *    while the queue drains.
 *  - the non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5) holds an
 *    item whose previous same-kind pane closed without reaching a terminal
 *    stage until `downtimeNonTerminalCooldownMs` elapses (or the item
 *    advances past its dispatched-at stage); when ONLY cooldown-held items
 *    remain the result is `{ok:true, nonTerminalCooldownHold:true}` (never
 *    `noCandidate`), so the no-candidate cooldown is not entered.
 *
 * Active-audit single-flight and the free-slot minimums are
 * dispatch-time gates, so they are NOT applied to an offer.
 *
 * A Herdr-list lookup failure resolves `{ok:false}` (fail-open: the
 * caller keeps the existing entry — a transient wl error must never drop
 * a valid offer); an empty list or a fully-filtered list resolves
 * `{ok:true, noCandidate:true}` (a genuine empty backlog — the caller may
 * remove the own entry).
 */
export async function computeMostImportantItem(
  deps: CoordinationDeps,
  cwd: string,
  now: number = Date.now(),
  browseItemCount: number = DEFAULT_BROWSE_ITEM_COUNT,
  markerStaleWindowMs: number = DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  nonTerminalCooldownMs: number = DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
  maxAttempts: number = DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  stallScanEnabled: boolean = true,
  stallThresholdMs: number = DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  cpuGatePercent: number = DEFAULT_DOWNTIME_CPU_GATE_PERCENT,
  /**
   * Coordination dir holding the host-dispatch ledger (`dispatch-budget.json`),
   * or `undefined` to SKIP the per-project activity read entirely
   * (WL-0MXBZ1O7K001WI0X). The check-in and the no-candidate probe pass their
   * effective coordination dir; omitting it preserves the pre-change offer
   * behaviour byte-for-byte (the AC5 fail-open default).
   */
  ledgerDir?: string,
  /**
   * Overnight audit-only settings (WL-0MY1N7QTK0082BHZ). Optional and
   * fail-closed when absent (mode OFF); the check-in / no-candidate probe
   * thread the live settings snapshot here.
   */
  overnightSettings?: OvernightAdmissionSettings,
): Promise<MostImportantItemResult> {
  // The check-in (and the worker's no-candidate probe) requires the Herdr
  // head lookup: without it there is no canonical ranking to offer from —
  // fail closed to `{ok:false}` (the caller keeps the existing entry).
  if (typeof deps.getHerdrListHead !== 'function') {
    return { ok: false, error: 'getHerdrListHead unavailable' };
  }
  const freezeStatus = deps.readCodeFreezeStatus(cwd);
  const frozen = freezeStatus === 'frozen' || freezeStatus === 'ambiguous';
  // Host-CPU gate (WL-0MVK0UO3Q002TXW6 AC4): the OFFER computation is
  // deliberately NOT gated — suppressing audit/implement offers would strip
  // the leader's candidate list and drive the 60-minute `no-candidate`
  // cooldown, so dispatch would not resume promptly after CPU recovers. Only
  // the stalled-resume side effect below is skipped while saturated (AC3).
  const cpuSaturated = resolveCpuGate(deps, cpuGatePercent).saturated;

  // ── Stalled-work scan (WL-0MUYMBSA90092QV2 AC4) ──
  // Consult the scan FIRST, before any new-item selection: a successfully
  // resumed stalled pane is the preferred work, so the instance offers
  // NOTHING this cycle (the caller keeps its entry / does not pause).
  if (stallScanEnabled) {
    const resumed = await resumeStalledWorkIfAble(deps, cwd, {
      enabled: stallScanEnabled,
      frozen,
      cpuSaturated,
      thresholdMs: stallThresholdMs,
      nonTerminalCooldownMs,
      maxAttempts,
      now,
    });
    if (resumed) {
      return {
        ok: true,
        stalledResume: true,
        attribution: { reason: 'stalled-resume', windowSize: 0 },
      };
    }
  }

  // The dispatch window is the sprint view: the live per-root
  // `browseItemCount`, clamped exactly as the TUI worklist does
  // (WL-0MUNS8X97007C9H9 AC1). Passing the effective value means the head —
  // and therefore every candidate — equals the rendered view.
  const sprintWindow = resolveSprintViewWindow(browseItemCount);

  const head = await deps.getHerdrListHead(cwd, sprintWindow);
  if (!head.ok) return { ok: false, error: head.error }; // CLI error — fail-open (entry kept)
  if (head.items.length === 0) {
    // Genuine empty window (WL-0MVR8FKMU009XTED AC1): keep the existing
    // `noCandidate` semantics (the caller's cooldown must not change) and
    // record WHY the offer was empty.
    return { ok: true, noCandidate: true, attribution: summariseEmptyOffer({ windowSize: 0, rejections: [] }) };
  }

  // Overnight audit-only admission gate + audit-first precedence
  // (WL-0MY1N7QTK0082BHZ): depth derives from the ALREADY-FETCHED head (no
  // extra `wl` read); absent/unusable settings fail closed (mode OFF).
  const overnightAdmission = resolveOvernightAdmission(head.items, now, overnightSettings);

  // Per-candidate rejection attribution (WL-0MVR8FKMU009XTED AC1): every
  // refusal below records the STABLE gate token that produced it, in canonical
  // window order. First gate wins per item (the authoritative sequential
  // filter order), so the map is exactly "why each item was not offered".
  // Derived in memory from the head already read — no extra `wl` spawn.
  const rejections = new Map<string, OfferRejection>();
  const reject = (item: DowntimeHerdrItem, gate: OfferRejection['gate']): void => {
    if (rejections.has(item.id)) return;
    const assignee = typeof item.assignee === 'string' ? item.assignee.trim() : '';
    rejections.set(item.id, {
      itemId: item.id,
      gate,
      ...(gate === 'assignee-hold' && assignee.length > 0 ? { assignee } : {}),
    });
  };

  // Dispatched-marker exclusion (mirrors dispatchFromHerdrList): read the
  // shared rolling dispatch log for THIS worklog root so an item already
  // dispatched by this worker is never offered to the coordinator again.
  const entries = await _readDowntimeEntries(cwd);
  // Staleness-aware success-marker maps (WL-0MU6UL0RJ008IHGT): id → the
  // dispatched-at stage + timestamp, read once per offer computation and
  // consulted through `markerStillExcludes` below. A SUCCESS marker excludes
  // only while the item is STILL at the marker's dispatched-at stage AND the
  // marker is fresh (age ≤ markerStaleWindowMs); a stale marker at an
  // unchanged stage is released so a stranded item is re-offered (AC4).
  const markerMaps: Record<DowntimeSkillKind, Map<string, DispatchMarker>> = {
    audit: _dispatchedMarkers(entries, 'audit'),
    implement: _dispatchedMarkers(entries, 'implement'),
    plan: _dispatchedMarkers(entries, 'plan'),
    intake: _dispatchedMarkers(entries, 'intake'),
    'risk-effort': _dispatchedMarkers(entries, 'risk-effort'),
  };

  // Review-queue depth gate: read lazily (memoized) only when an
  // implement-kind candidate is actually the would-be offer — one bounded
  // wl list per offer computation when needed (WL-0MTTSWC1X005P4VD).
  let reviewGate: ReviewQueueGateResult | null | undefined;
  const reviewGateForQueue = async (): Promise<ReviewQueueGateResult | null> => {
    if (reviewGate === undefined) {
      // Frozen already pauses audit/implement offers (filter below), so the
      // gate is never consulted under a freeze.
      reviewGate = frozen ? null : await readReviewQueueGate(deps, cwd, sprintWindow);
    }
    return reviewGate;
  };
  let heldByReviewQueue = false;
  // Overnight audit-only admission hold (WL-0MY1N7RMH000PCOR): neutral — the
  // backlog is not empty, so the caller must not treat this as no-candidate.
  let heldByOvernight = false;
  // Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5): neutral hold —
  // the backlog is not empty, so the caller must not pause.
  let heldByCooldown = false;
  // Per-item/per-kind attempt-budget hold (WL-0MUKYEXMK0033MFK): neutral hold
  // — the backlog is not empty, so the caller must not pause. An item already
  // flagged this call is recorded so the producer-review flag is set at most
  // once (AC7c).
  let heldByBudget = false;
  const flaggedForBudget = new Set<string>();
  // Dependency-frontier lookup failure (F2, WL-0MWWMPBL8003X59M): a broken
  // `wl dep list` on the normal pass fails the OFFER closed (nothing offered)
  // rather than falling through to a silent wrong target.
  let dependencyLookupFailed = false;

  // Item-scoped in-flight guard (WL-0MUBEZ6PE002WLP4 / F4
  // WL-0MUBVKYH5009CGBI): resolved for THIS instance's OWN root (`cwd`) —
  // never the leader's root (WL-0MTQ14W7L003II5A cross-root invariant).
  // Resolved lazily via the shared F3 resolver; unavailable resolves to the
  // marker-TTL fallback inside the decision table.
  const inFlight = await resolveInFlightPanes(deps, cwd);
  let heldByInFlight = false;

  // ── Per-project activity (WL-0MXBZ1O7K001WI0X AC1/AC5) ──
  // "This project is already running an implement or audit" is read by joining
  // the host-dispatch ledger (`root` + `kind` + confirmed `paneId`) to the LIVE
  // projection of the SAME machine-wide pane read `resolveInFlightPanes` just
  // performed — a local ledger file read, no extra `wl`/`herdr` subprocess.
  // Every unavailable input (no ledger dir, failed pane read, unreadable
  // ledger, any throw) resolves `false` = "assume inactive", exactly today's
  // behaviour (fail-open, AC5).
  let activeInProject = false;
  if (ledgerDir !== undefined && inFlight.records !== undefined) {
    try {
      const livePaneIds = liveBudgetPaneIdsFromRecords(
        inFlight.records,
        finishedSessionPaneIds(inFlight.records, defaultFinalAssistantTextReader),
      );
      activeInProject = rootHasLiveImplementOrAudit(cwd, livePaneIds, { dir: ledgerDir, now });
    } catch {
      activeInProject = false;
    }
  }
  // Preparatory state for the suppression decision below: whether ANY plan or
  // intake candidate survived the unchanged filter chain, and which
  // implement/audit candidates survived (so they can be attributed when the
  // gate fires). Risk-effort is deliberately NOT prep availability here — the
  // AC3 fallback is read literally (see the work item's documented assumption).
  let planOrIntakeOfferable = false;
  const offerableImplementOrAudit: Array<{ item: DowntimeHerdrItem; kind: DowntimeSkillKind }> = [];
  /** The first offerable prep-bucket candidate, reused as the single offer on suppression. */
  let prepOfferCandidate: { kind: DowntimeSkillKind; candidate: DowntimeCandidate } | null = null;
  /**
   * A critical implement/audit escalation DEFERRED while the project is active
   * (WL-0MXBZ1O7K001WI0X AC1/AC3): the window scan below decides whether prep
   * work exists; when it does not, this result is returned unchanged.
   */
  let deferredCritical: {
    ok: true;
    kind: DowntimeSkillKind;
    candidate: DowntimeCandidate;
    nominees: CoordinationNominee[];
  } | null = null;

  // Critical-first scan (WL-0MU6UL3XY001M3VT): a critical item blocked by a
  // NON-SAFETY filter (stale dispatched marker, review-queue depth hold) must
  // still be OFFERED — otherwise the check-in floats a lower-priority head
  // item and the leader never dispatches the critical work. Safety gates
  // (`needsProducerReview`, code-freeze split-by-skill) still apply inside the
  // helper; free-slot minimums and active-audit single-flight remain
  // dispatch-time gates and are intentionally not applied to an offer.
  //
  // In-flight guard (F4): a critical item with a live working pane is NOT
  // offered — the scan continues to the next critical candidate, then to the
  // normal window, so the instance offers its next dispatchable head item
  // instead of floating an in-flight duplicate (AC2.7).
  //
  // Dependency-frontier guard (F2, WL-0MWWMPBL8003X59M): a dependency-blocked
  // critical item is never offered at itself. The nearest open dispatchable
  // blocker is offered instead (with ITS stage-appropriate skill) or nothing is
  // offered; a broken `wl dep list` fails CLOSED with the stable
  // `dependency-lookup-failed` attribution. Display/worklist behaviour is
  // untouched — only the offer changes.
  for (const rawCriticalFirst of selectCriticalFirstCandidates(head.items, now, frozen)) {
    const guarded = await resolveHeadDependencyFrontier(
      rawCriticalFirst,
      deps.fetchCriticalBlockers,
      cwd,
    );
    if (!guarded.ok) {
      return {
        ok: true,
        noCandidate: true,
        attribution: { reason: 'dependency-lookup-failed', windowSize: head.items.length },
      };
    }
    if (guarded.target === null) continue;
    const criticalFirst = guarded.target;
    const marker = markerMaps[criticalFirst.kind]?.get(criticalFirst.item.id);
    const guard = evaluateCriticalFirstGuard(
      criticalFirst.item.id,
      inFlight,
      marker?.dispatchedAt,
      now,
      markerStaleWindowMs,
    );
    if (!guard.escalate) {
      heldByInFlight = true;
      continue;
    }
    // Per-item/per-kind attempt budget (WL-0MUKYEXMK0033MFK AC1/AC2/AC3): a
    // critical item that has exhausted its automatic attempts is flagged and
    // NOT offered. Evaluated after the in-flight guard so a live pane is
    // never pre-empted.
    if (isAttemptBudgetExhausted(entries, criticalFirst.item.id, criticalFirst.kind, criticalFirst.item.stage, maxAttempts)) {
      if (!flaggedForBudget.has(criticalFirst.item.id)) {
        flaggedForBudget.add(criticalFirst.item.id);
        await flagBudgetExhausted(deps, criticalFirst.item.id, cwd);
      }
      heldByBudget = true;
      continue;
    }
    const candidate: DowntimeCandidate = {
      id: criticalFirst.item.id,
      title: criticalFirst.item.title,
      stage: criticalFirst.kind === 'audit'
        ? 'audit'
        : ((criticalFirst.item.stage as DowntimeStage) ?? 'idea'),
      status: criticalFirst.item.status,
      priority: criticalFirst.item.priority,
      sortIndex: criticalFirst.item.sortIndex,
    };
    // The escalation path offers the critical item directly, WITHOUT running
    // the window partition (per-bucket nominees, parent AC2/AC3): the
    // critical offer must not wait, and it deliberately bypasses the
    // sequential filters, so a "canonical first of bucket" nominee would be
    // misleading here. An empty `nominees` makes the check-in write a
    // single-offer `offers` payload, byte-identical to the pre-tier-aware
    // entry for this path.
    //
    // Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC1/AC3): an
    // implement/audit escalation is DEFERRED while this project is already
    // running an implement/audit dispatch. The window scan below decides
    // whether an offerable plan/intake item exists — if it does, the prep
    // offer wins (AC1); if not, this exact result is returned unchanged
    // (the AC3 "nothing else" fallback). Prep escalations are never
    // suppressed (AC4) and still return immediately.
    if (activeInProject && (criticalFirst.kind === 'implement' || criticalFirst.kind === 'audit')) {
      deferredCritical ??= { ok: true, kind: criticalFirst.kind, candidate, nominees: [] };
      continue;
    }
    return { ok: true, kind: criticalFirst.kind, candidate, nominees: [] };
  }

  /**
   * Per-bucket nominee surface (parent WL-0MWDDHQON0015T3P AC2/AC3,
   * widened per-bucket by WL-0MWFJ8R1P005G1H1): the canonical FIRST
   * offerable item of each dispatch bucket, partitioned from the SAME
   * sprint-view window + geometric widening the single-offer path reads —
   * one `getHerdrListHead` read path serves every bucket (the widening is a
   * window extension of that same ranking, never a second ranking and never
   * a per-bucket `wl` spawn). The single offer (the window-first offerable
   * item) and the per-bucket nominees are produced by ONE sequential pass
   * over the window, reusing the exact per-item filters the single-offer
   * path applies today; an unfilled bucket is then filled from the widened
   * tail by the same unchanged scan (`withNominees: true`).
   *
   * The pass is deliberately term-limited: an item whose bucket already has
   * a nominee can only serve as the single offer, so once that is found it
   * is skipped BEFORE the filters run — the side-effectful seams
   * (attempt-budget producer-review flags, the review-queue gate) stay
   * untouched for items behind the window-first offerable item, exactly as
   * the single-offer path behaves today. (A notify of the widening scan: the
   * bucket-skip applies per item, so a widened candidate in an already-
   * filled bucket is also skipped — its bucket is resolved; only still-open
   * buckets run the filters on the fresh tail.)
   */
  const offerState: {
    singleOffer: { kind: DowntimeSkillKind; candidate: DowntimeCandidate } | null;
    nomineesByBucket: Map<CoordinationOfferKind, CoordinationNominee>;
  } = { singleOffer: null, nomineesByBucket: new Map() };

  /**
   * Scan one ordered candidate batch through the sequential filters
   * (mirror `dispatchFromHerdrList`), accumulating the single offer and —
   * when `withNominees` is set — one nominee per bucket. The whole-backlog
   * extension passes `withNominees: true` too (WL-0MWFJ8R1P005G1H1): it is a
   * WINDOW WIDENING of the same ranking, so a deep candidate fills its
   * bucket exactly like an in-window one — the same filters, the same order,
   * never a second ranking and never a per-bucket read.
   * `heldByReviewQueue` records whether the only reason was the deep-queue
   * hold of a non-critical implement.
   *
   * Accumulates into `state` (a const object, so the type-checker keeps the
   * declared union across the closure assignments).
   */
  const scanOfferable = async (
    items: DowntimeHerdrItem[],
    withNominees: boolean,
    state: typeof offerState,
  ): Promise<void> => {
    const { nomineesByBucket } = state;
    for (const item of applyAuditFirstPrecedence(items, now)) {
      // Early stop: the single offer is found AND (for the window) every
      // bucket has a nominee — no later item can render new service. The
      // stop is SUSPENDED while an active project is still being probed for
      // an offerable plan/intake item (WL-0MXBZ1O7K001WI0X AC1): that answer
      // decides whether implement/audit offers are suppressed this cycle.
      const probingPrep = activeInProject && !planOrIntakeOfferable;
      if (
        state.singleOffer !== null &&
        (!withNominees || nomineesByBucket.size === COORDINATION_OFFER_BUCKETS.length) &&
        !probingPrep
      ) {
        return;
      }
      const classification = classifyItemForDispatchDetail(item, now);
      if (classification.kind === null) {
        // review-gate + freshness/recency + caps — record WHICH gate.
        reject(item, classification.gate);
        continue;
      }
      const k = classification.kind;
      const bucket = toOfferBucket(k);
      // Overnight audit-only admission gate (WL-0MY1N7QTK0082BHZ): inside the
      // band with audit-eligible depth >= 1, non-critical non-audit candidates
      // are held and recorded; critical offers stay exempt at every hour.
      if (overnightAdmission.mode && item.priority !== 'critical' && k !== 'audit') {
        heldByOvernight = true;
        reject(item, OVERNIGHT_AUDIT_HOLD_REASON);
        continue;
      }
      // Dependency-frontier guard (F2): a critical item with a live `depends-on`
      // edge is never offered at itself. The critical-first scan above owns the
      // REDIRECT; here it is rejected so a chain-bottomed/blocked item can never
      // leak into the normal offer pass. A lookup failure fails the offer closed.
      if (item.priority === 'critical' && deps.fetchCriticalBlockers !== undefined) {
        const guarded = await resolveHeadDependencyFrontier(
          { item, kind: k },
          deps.fetchCriticalBlockers,
          cwd,
        );
        if (!guarded.ok) {
          dependencyLookupFailed = true;
          return;
        }
        if (guarded.target === null || guarded.target.item.id !== item.id) {
          reject(item, 'dependency-blocked');
          continue;
        }
      }
      // An item whose bucket already has a nominee can only become the
      // single offer — skip it entirely (and its filter side effects) once
      // that is found. A plan/intake item is still evaluated while an active
      // project lacks its fallback answer, even when the prep bucket is
      // already filled (WL-0MXBZ1O7K001WI0X AC1) — the probe only observes the
      // unchanged filter chain; it never re-ranks or re-filters.
      const probingPrepItem =
        activeInProject && !planOrIntakeOfferable && (k === 'plan' || k === 'intake');
      if (
        state.singleOffer !== null &&
        bucket !== null &&
        nomineesByBucket.has(bucket) &&
        !probingPrepItem
      ) {
        continue;
      }
      // Dispatched-marker exclusion per kind, staleness-aware
      // (WL-0MU6UL0RJ008IHGT): exclude only while the item is STILL at the
      // marker's dispatched-at stage AND the marker is fresh; a stale marker
      // at an unchanged stage releases. Audit/implement use the id-guard mode
      // (legacy stage-less markers stay protected while fresh); the stage-
      // guard tiers release a legacy marker.
      const marker = markerMaps[k]?.get(item.id);
      if (
        marker !== undefined &&
        _markerStillExcludes(
          marker,
          item.stage,
          now,
          markerStaleWindowMs,
          k === 'audit' || k === 'implement' ? 'id-guard' : 'stage-guard',
        )
      ) {
        reject(item, 'dispatched-marker');
        continue;
      }
      // Per-item/per-kind attempt budget (WL-0MUKYEXMK0033MFK AC1/AC2/AC3):
      // flag the item for producer review and do not offer it once its
      // attempts at the current stage reach the cap. Neutral hold (AC5).
      //
      // WL-0MWFJ8R1P005G1H1 (accepted side-effect amplification): widening
      // the bucket scan into the whole backlog can now FLAG an attempt-
      // exhausted item that was previously never visited. Gating the flag by
      // scan depth would make the filter chain depth-dependent (contradicting
      // "same filters, unchanged order"), and the legacy single-offer
      // extension already exhibits this behaviour — the flag is a producer-
      // review marker, never a dispatch decision, so the amplification is
      // accepted and documented here (see also docs/dev/downtime-dispatcher.md).
      if (isAttemptBudgetExhausted(entries, item.id, k, item.stage, maxAttempts)) {
        if (!flaggedForBudget.has(item.id)) {
          flaggedForBudget.add(item.id);
          await flagBudgetExhausted(deps, item.id, cwd);
        }
        heldByBudget = true;
        reject(item, 'attempt-budget-exhausted');
        continue;
      }
      // Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5): neutral
      // sequential filter (same placement as the dispatch path).
      if (_isNonTerminalCooldownActive(entries, item.id, k, item.stage, nonTerminalCooldownMs, now)) {
        heldByCooldown = true;
        reject(item, 'non-terminal-cooldown');
        continue;
      }
      // Code-freeze split-by-skill: audit+implement+risk-effort offers pause
      // during a freeze/ambiguous marker (plan/intake still offer).
      if (frozen && (k === 'audit' || k === 'implement' || k === 'risk-effort')) {
        reject(item, 'code-freeze');
        continue;
      }
      // In-flight guard (F4): never offer a CRITICAL item with a live working
      // pane — the same item-scoped decision table as the dispatch path.
      if (item.priority === 'critical') {
        const guard = evaluateCriticalFirstGuard(item.id, inFlight, marker?.dispatchedAt, now, markerStaleWindowMs);
        if (!guard.escalate) {
          heldByInFlight = true;
          reject(item, 'in-flight-pane');
          continue;
        }
      }
      // Review-queue depth gate (WL-0MT2UQWOR007CYY9, live-path rewire by
      // WL-0MTTSWC1X005P4VD): hold a NON-CRITICAL implement offer while the
      // queue is deep — the instance then offers its next dispatchable head
      // item (audit/plan/intake) instead of floating a held implement.
      if (k === 'implement') {
        const gate = await reviewGateForQueue();
        if (isImplementHeldByReviewGate(k, item, gate)) {
          heldByReviewQueue = true;
          reject(item, 'review-queue-hold');
          continue;
        }
      }
      // The item is OFFERABLE: it becomes the single (window-first)
      // offerable item unless an earlier one already holds that slot, and it
      // becomes its bucket's nominee (the canonical FIRST offerable item of
      // that bucket) unless the bucket already has one.
      //
      // Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC1/AC3/AC6): record
      // WHO survived the UNCHANGED filter chain. The suppression decision is
      // applied ONCE after every scan (it needs to know whether an offerable
      // plan/intake item exists at all); no filter is relaxed, reordered or
      // re-run.
      if (k === 'plan' || k === 'intake') planOrIntakeOfferable = true;
      if (k === 'implement' || k === 'audit') {
        offerableImplementOrAudit.push({ item, kind: k });
      }
      const offerableCandidate: DowntimeCandidate = {
        id: item.id,
        title: item.title,
        stage: k === 'audit' ? 'audit' : ((item.stage as DowntimeStage) ?? 'idea'),
        status: item.status,
        priority: item.priority,
        sortIndex: item.sortIndex,
      };
      if (state.singleOffer === null) {
        state.singleOffer = { kind: k, candidate: offerableCandidate };
      }
      if (bucket !== null && !nomineesByBucket.has(bucket)) {
        nomineesByBucket.set(bucket, { kind: bucket, workItemId: item.id });
        // Keep the canonical first prep-bucket candidate so the suppression
        // can promote it to the single offer without re-reading the window.
        if (bucket === 'prep') {
          prepOfferCandidate = { kind: k, candidate: offerableCandidate };
        }
      }
    }
  };

  /** Emit the per-bucket nominees in canonical bucket order (COORDINATION_OFFER_BUCKETS). */
  const emitNominees = (
    byBucket: ReadonlyMap<CoordinationOfferKind, CoordinationNominee>,
  ): CoordinationNominee[] =>
    COORDINATION_OFFER_BUCKETS.flatMap((bucket) => {
      const nominee = byBucket.get(bucket);
      return nominee === undefined ? [] : [nominee];
    });

  // The WINDOW scan produces the single offer AND the per-bucket nominees
  // (parent AC2/AC3): one partitioned pass over the SAME sprint-view read.
  await scanOfferable(head.items, true, offerState);
  // A dependency lookup failure on the normal pass fails the offer closed
  // (never a silent wrong target).
  if (dependencyLookupFailed) {
    return {
      ok: true,
      noCandidate: true,
      attribution: { reason: 'dependency-lookup-failed', windowSize: head.items.length },
    };
  }
  // Window-only early return (test d of WL-0MWFJ8R1P005G1H1) is handled by the
  // widening loop's own top-of-round break below: when the window already
  // fills every bucket the loop breaks without a further read, so the result
  // is byte-identical to the pre-widening entry. The suppression decision
  // below therefore runs on EVERY successful path, including a fully-filled
  // window. Prep availability (the AC1/AC3 fallback answer) is judged over the
  // SAME candidates this computation already considers — the window read plus
  // the widening the unchanged bucket-fill logic performs — so the offer path
  // keeps exactly one head read and one pane read per check-in.

  // ── Whole-backlog dispatch window (WL-0MW9XS0XR007K1TH; per-bucket
  // widening WL-0MWFJ8R1P005G1H1) ──
  // The head is windowed to the rendered sprint view, so the only offerable
  // item — or an unfilled bucket's first offerable item — can lie beyond it.
  // Re-read the SAME ranking path with a growing window and scan only the
  // newly visible items; a window extension, never a second ranking. Both
  // critical and non-critical offers are eligible (supersedes
  // WL-0MUNS8X97007C9H9). The walk runs while the single offer is missing OR
  // at least one bucket is unfilled, and stops as soon as every bucket is
  // filled, so the extra reads are paid only when the visible window leaves a
  // bucket empty. Runs for every filtered-exhaustion reason (plan/intake
  // offers remain valid under a code-freeze); the terminal result below is
  // unchanged when the extension adds nothing.
  const unfilledAfterWindow = COORDINATION_OFFER_BUCKETS.filter(
    (bucket) => !offerState.nomineesByBucket.has(bucket),
  );
  let seenItems = head.items;
  let extendedTotal = 0;
  let extensionItemsRead = 0;
  const bucketedBeyondWindow: CoordinationOfferKind[] = [];
  for (let round = 0; round < DOWNTIME_DISPATCH_EXTEND_MAX_ROUNDS; round += 1) {
    if (
      offerState.singleOffer !== null &&
      offerState.nomineesByBucket.size === COORDINATION_OFFER_BUCKETS.length
    ) {
      break;
    }
    const extendedItems = await fetchExtendedHerdrItems(deps, cwd, seenItems);
    if (extendedItems.length === 0) break;
    // The extension is a WINDOW WIDENING — the SAME canonical ranking, with
    // the nominee pass enabled so an unfilled bucket is filled from beyond
    // the visible list (no second ranking, no per-bucket read).
    await scanOfferable(extendedItems, true, offerState);
    if (dependencyLookupFailed) {
      return {
        ok: true,
        noCandidate: true,
        attribution: { reason: 'dependency-lookup-failed', windowSize: seenItems.length + extendedItems.length },
      };
    }
    // Count the widened reads BEFORE the early break so the round that
    // filled the last bucket is included in the observability signal.
    extensionItemsRead += extendedItems.length;
    for (const bucket of unfilledAfterWindow) {
      if (offerState.nomineesByBucket.has(bucket) && !bucketedBeyondWindow.includes(bucket)) {
        bucketedBeyondWindow.push(bucket);
      }
    }
    if (
      offerState.singleOffer !== null &&
      offerState.nomineesByBucket.size === COORDINATION_OFFER_BUCKETS.length
    ) {
      break;
    }
    extendedTotal += extendedItems.length;
    seenItems = [...seenItems, ...extendedItems];
  }
  // ── Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC1/AC3/AC6) ──
  // The project is already running a LIVE implement/audit dispatch AND an
  // offerable plan/intake item exists: suppress every implement/audit
  // candidate so the single offer and the nominee payload fall through to
  // prep. This is ONE additional step over the unchanged filter chain — no
  // filter is relaxed, reordered or re-run. It can never be the ONLY hold (it
  // fires only when a prep offer survives), so the empty-offer attribution
  // and the no-candidate cooldown are untouched (AC6).
  const suppressImplementOrAudit = activeInProject && planOrIntakeOfferable;
  if (suppressImplementOrAudit) {
    for (const offerable of offerableImplementOrAudit) {
      reject(offerable.item, 'active-implement-or-audit-in-project');
    }
    offerState.nomineesByBucket.delete('implement');
    offerState.nomineesByBucket.delete('audit');
    if (
      offerState.singleOffer !== null &&
      (offerState.singleOffer.kind === 'implement' || offerState.singleOffer.kind === 'audit')
    ) {
      // `prepOfferCandidate` is always set when suppression fires: the AC1
      // condition IS "an offerable plan/intake item exists", and such an item
      // fills (or already filled) the prep bucket.
      offerState.singleOffer = prepOfferCandidate;
    }
  }

  // A deferred critical implement/audit escalation is returned unchanged when
  // no plan/intake work is offerable — the AC3 "nothing else" fallback, and
  // byte-identical to the pre-change escalation entry (single offer, no
  // nominees). When prep IS offerable, suppression has already promoted it.
  if (!suppressImplementOrAudit && deferredCritical !== null) {
    return deferredCritical;
  }

  // Control-flow narrowing cannot see the closure's writes through
  // `offerState`, so re-read with the declared union before the check.
  const extOffer = offerState.singleOffer as
    | { kind: DowntimeSkillKind; candidate: DowntimeCandidate }
    | null;
  if (extOffer !== null) {
    // The offer exists (window or widening). `nominees` carries the
    // per-bucket nominees — window-sourced AND, when the widening filled a
    // bucket, extended-sourced. The `filledBeyondWindow` signal names the
    // buckets the widening first filled plus how many extra ranked items were
    // read, so an operator can see a root being reached past its visible
    // list; it is ABSENT when every nominee is window-sourced (byte-identical
    // window-only entry, AC backwards compatibility). A bucket the suppression
    // removed is not reported as filled.
    const reportedBeyondWindow = bucketedBeyondWindow.filter((bucket) =>
      offerState.nomineesByBucket.has(bucket),
    );
    return {
      ok: true,
      kind: extOffer.kind,
      candidate: extOffer.candidate,
      nominees: emitNominees(offerState.nomineesByBucket),
      // Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC6): the stable
      // attribution token for the suppressed implement/audit candidates, so
      // the gate is observable on the success path (it can never be the sole
      // hold). Additive: absent on every non-suppressed computation.
      ...(suppressImplementOrAudit
        ? {
            suppressedImplementOrAudit: {
              gate: 'active-implement-or-audit-in-project' as const,
              itemIds: offerableImplementOrAudit.map((offerable) => offerable.item.id),
            },
          }
        : {}),
      ...(reportedBeyondWindow.length > 0
        ? { filledBeyondWindow: { buckets: reportedBeyondWindow, itemsRead: extensionItemsRead } }
        : {}),
    };
  }

  // Herdr list was non-empty but every item was filtered by a safety gate
  // (or is non-dispatchable). When the ONLY reason nothing was offered is
  // the deep-queue hold of non-critical implements, report the distinct
  // `reviewQueueHold` result — the backlog is NOT empty, so the caller
  // must not treat this as a genuine no-candidate (no cooldown; polling
  // resumes immediately when the queue drains below the threshold).
  // Attribution for the empty offer (WL-0MVR8FKMU009XTED AC1). The RESULT
  // union is unchanged — a fully-held window is still `noCandidate` (the
  // no-candidate cooldown semantics must not change) — only the explanation
  // is added. A dedicated hold reason overrides the aggregate, because the
  // union already publishes that token.
  const windowSize = head.items.length + extendedTotal;
  const attribute = (
    reason?: EmptyOfferReason,
    extra?: Partial<EmptyOfferAttribution>,
  ): EmptyOfferAttribution => {
    const summary = summariseEmptyOffer({ windowSize, rejections: [...rejections.values()] });
    return reason === undefined ? summary : { ...summary, reason, ...extra };
  };
  return heldByOvernight
    ? {
        ok: true,
        overnightAuditHold: true,
        attribution: attribute(OVERNIGHT_AUDIT_HOLD_REASON, {
          auditEligibleDepth: overnightAdmission.depth,
        }),
      }
    : heldByReviewQueue
      ? { ok: true, reviewQueueHold: true, attribution: attribute('review-queue-hold') }
      : heldByCooldown
      ? { ok: true, nonTerminalCooldownHold: true, attribution: attribute('non-terminal-cooldown') }
      : heldByBudget
        ? { ok: true, attemptBudgetHold: true, attribution: attribute('attempt-budget-exhausted') }
        : heldByInFlight
          ? { ok: true, inFlightHold: true, attribution: attribute('in-flight-hold') }
          : { ok: true, noCandidate: true, attribution: attribute() };
}
