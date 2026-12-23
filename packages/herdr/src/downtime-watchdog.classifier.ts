/**
 * packages/herdr/src/downtime-watchdog.classifier.ts — the pure fault
 * classifier for the machine-level downtime-dispatch watchdog
 * (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * One declarative, precedence-ordered decision table maps one read-only
 * snapshot to EXACTLY ONE fault class plus evidence
 * (see `downtime-watchdog.types.ts` for the precedence order). Pure and total:
 * no I/O, no clock read (the snapshot's `observedAt` is the only clock),
 * never throws, and exhaustive over the golden fixture corpus.
 *
 * The opportunity precondition (parent AC2, `"not dispatching" is NOT
 * "blocked"`): an actionable stall requires free slots AND at least one
 * admissible offer AND no hold/cap/cooldown — so a long implement pane under a
 * full cap, an `idle-age-pending` wait, an all-gated offer set, a code freeze
 * or a manual disable NEVER reports a stall. Legitimate states still name
 * their observed fault class (`expected-hold`, `proxy-not-idle`,
 * `budget-full`, `all-offers-gated`) with `stall: false`.
 */

import {
  WATCHDOG_COOLDOWN_REASON,
  WATCHDOG_DEFAULT_LEASE_TTL_SECONDS,
  WATCHDOG_ERROR_PAUSE_WINDOW_MS,
  WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS,
  WATCHDOG_STALL_THRESHOLD_MS,
  WATCHDOG_STARVATION_MIN_ROWS,
  WATCHDOG_WL_ERROR_REASON,
  type WatchdogEvidence,
  type WatchdogFaultClass,
  type WatchdogLeaderLease,
  type WatchdogSnapshot,
  type WatchdogVerdict,
} from './downtime-watchdog.types.js';

export {
  WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS,
  WATCHDOG_STALL_THRESHOLD_MS,
};

/** Optional, pure overrides for threshold-driven classification (tests). */
export interface WatchdogClassifyOptions {
  stallThresholdMs?: number;
  idleAgeThresholdSeconds?: number;
  defaultLeaseTtlSeconds?: number;
  errorPauseWindowMs?: number;
}

/** Parse one ISO instant to epoch ms, or null when absent/unparseable. */
function parseInstant(value: unknown): number | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? null : ms;
}

/** Deterministic max-by-count, lexicographic tie-break (ascending token). */
function dominantToken(counts: Iterable<[string, number]>): { token: string; count: number } | null {
  let best: { token: string; count: number } | null = null;
  for (const [token, count] of counts) {
    if (count <= 0) continue;
    if (
      best === null ||
      count > best.count ||
      (count === best.count && token < best.token)
    ) {
      best = { token, count };
    }
  }
  return best;
}

/** Lease validity: absent, expired, or present with a fresh enough timestamp. */
function isLeaseValid(
  lease: WatchdogLeaderLease | null,
  nowMs: number,
  defaultTtlSeconds: number,
): boolean {
  if (lease === null || lease.leaderId.length === 0) return false;
  const expiresAtMs = parseInstant(lease.expiresAt);
  if (expiresAtMs !== null) return nowMs <= expiresAtMs;
  const updatedAtMs = parseInstant(lease.updatedAt);
  if (updatedAtMs === null) return true; // present lease, unknown age → do not invent absence
  const ttlSeconds =
    typeof lease.ttlSeconds === 'number' && Number.isFinite(lease.ttlSeconds) && lease.ttlSeconds > 0
      ? lease.ttlSeconds
      : defaultTtlSeconds;
  return nowMs - updatedAtMs <= ttlSeconds * 1000;
}

/** Active holds as stable evidence tokens. */
function activeHoldTokens(snapshot: WatchdogSnapshot): string[] {
  const holds: string[] = [];
  if (snapshot.holds.codeFreeze === 'frozen') holds.push('code-freeze');
  if (snapshot.holds.codeFreeze === 'ambiguous') holds.push('code-freeze-ambiguous');
  if (snapshot.holds.manualDisable) holds.push('manual-disable');
  if (snapshot.holds.quietHours) holds.push('quiet-hours');
  return holds;
}

/** Latest fair-share cursor charge instant across history and root records. */
function lastCursorCharge(snapshot: WatchdogSnapshot): string | undefined {
  let bestMs: number | null = null;
  let bestIso: string | undefined;
  for (const entry of snapshot.cursorFile.history) {
    const ms = parseInstant(entry.at);
    if (ms === null) continue;
    if (bestMs === null || ms > bestMs) {
      bestMs = ms;
      bestIso = entry.at;
    }
  }
  for (const record of Object.values(snapshot.cursorFile.roots)) {
    const ms = parseInstant(record.lastServed);
    if (ms === null) continue;
    if (bestMs === null || ms > bestMs) {
      bestMs = ms;
      bestIso = record.lastServed;
    }
  }
  return bestIso;
}

/** Latest real dispatch instant across per-root dispatch logs. */
function latestDispatch(snapshot: WatchdogSnapshot): { at: string | null; ms: number | null } {
  let bestMs: number | null = null;
  let bestAt: string | null = null;
  for (const value of Object.values(snapshot.lastDispatchByRoot)) {
    const ms = parseInstant(value);
    if (ms === null) continue;
    if (bestMs === null || ms > bestMs) {
      bestMs = ms;
      bestAt = value;
    }
  }
  return { at: bestAt, ms: bestMs };
}

/** Count offers into total / admissible / gate-held buckets. */
function offerCounts(snapshot: WatchdogSnapshot): {
  total: number;
  admissible: number;
} {
  let total = 0;
  let admissible = 0;
  for (const entry of snapshot.coordinationEntries) {
    const heldIds = new Set(entry.gateHolds.map((hold) => hold.workItemId));
    for (const offer of entry.offers) {
      total += 1;
      if (!heldIds.has(offer.workItemId)) admissible += 1;
    }
  }
  return { total, admissible };
}

/** True when the snapshot's budget evidence shows any capped kind at/over its cap. */
function isBudgetFull(snapshot: WatchdogSnapshot): boolean {
  const budget = snapshot.budget;
  if (budget === undefined || budget === null) return false;
  for (const [kind, cap] of Object.entries(budget.caps)) {
    if (typeof cap !== 'number' || !Number.isFinite(cap) || cap <= 0) continue;
    const live = budget.liveByKind[kind] ?? 0;
    if (live >= cap) return true;
  }
  return false;
}

/** True when the proxy's own audit availability verdict is saturated/unusable. */
function isAuditBudgetSaturated(snapshot: WatchdogSnapshot): boolean {
  const availability = snapshot.auditAvailability;
  if (availability === undefined || availability === null) return false;
  if (availability.available === false) return true;
  return availability.reason === 'audit-budget-saturated';
}

/** True when a three-strike error pause is currently active. */
function isPausedByErrors(snapshot: WatchdogSnapshot, nowMs: number, windowMs: number): boolean {
  const pause = snapshot.errorPause;
  if (pause === undefined || pause === null) return false;
  const atMs = parseInstant(pause.at);
  if (atMs === null) return true;
  return nowMs - atMs <= windowMs;
}

/** Human summary line for one verdict (deterministic, evidence-anchored). */
function summaryFor(
  faultClass: WatchdogFaultClass,
  stall: boolean,
  evidence: WatchdogEvidence,
): string {
  const state = stall ? 'STALL' : 'not a stall';
  const freeSlots = evidence.freeSlots === null ? 'unknown' : `${evidence.freeSlots}/${evidence.totalSlots}`;
  switch (faultClass) {
    case 'none':
      return `No actionable fault (${state}); free slots ${freeSlots}, admissible offers ${evidence.admissibleOfferCount}.`;
    case 'no-leader':
      return `No valid leader lease (${state}); free slots ${freeSlots}, admissible offers ${evidence.admissibleOfferCount}.`;
    case 'instances-down':
      return `No dispatcher instance checking in (${state}); free slots ${freeSlots}, admissible offers ${evidence.admissibleOfferCount}.`;
    case 'paused-errors':
      return `Dispatcher paused after persistent errors (${state}).`;
    case 'expected-hold':
      return `Expected hold active (${evidence.activeHolds.join(', ') || 'hold'}) (${state}).`;
    case 'proxy-unavailable':
      return `Local LLM proxy unavailable (${state}); admissible offers ${evidence.admissibleOfferCount}.`;
    case 'proxy-not-idle':
      return `Proxy busy or idle age ${evidence.proxy.idleAgeSeconds}s below the ${evidence.proxy.idleAgeThresholdSeconds}s threshold (${state}).`;
    case 'budget-full':
      return `Host dispatch budget full (${state}); implement cap ${evidence.implementCap.inFlight}/${evidence.implementCap.cap}.`;
    case 'audit-budget-saturated':
      return `Audit budget saturated (${state}); admissible offers ${evidence.admissibleOfferCount}.`;
    case 'all-offers-gated':
      return `All ${evidence.totalOfferCount} advertised offer(s) gate-refused (${state}).`;
    case 'root-starvation': {
      const age = evidence.lastDispatchAgeSeconds;
      const ageText = age === null ? 'no prior dispatch' : `${age}s since last dispatch`;
      return `Root starvation (${state}): ${evidence.stuckRoot ?? 'unknown root'} stuck on "${evidence.dominantReason ?? 'unknown'}" (${evidence.dominantReasonCount ?? 0} row(s), ${ageText}) with ${freeSlots} free slots and ${evidence.admissibleOfferCount} admissible offer(s).`;
    }
    case 'wl-error':
      return `Worklog CLI errors (${evidence.wlErrorCount}) detected (${state}).`;
    case 'unknown-stall':
      return `Unexplained stall (${state}): free slots ${freeSlots}, ${evidence.admissibleOfferCount} admissible offer(s), ${evidence.lastDispatchAgeSeconds ?? 'n/a'}s since last dispatch.`;
  }
}

/**
 * Classify one read-only watchdog snapshot into exactly one fault verdict.
 * Pure and total: deterministic over the snapshot alone (never reads a
 * clock), never throws.
 */
export function classifyWatchdogSnapshot(
  snapshot: WatchdogSnapshot,
  options: WatchdogClassifyOptions = {},
): WatchdogVerdict {
  const stallThresholdMs = options.stallThresholdMs ?? WATCHDOG_STALL_THRESHOLD_MS;
  const idleAgeThresholdSeconds =
    options.idleAgeThresholdSeconds ?? WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS;
  const defaultLeaseTtlSeconds =
    options.defaultLeaseTtlSeconds ?? WATCHDOG_DEFAULT_LEASE_TTL_SECONDS;
  const errorPauseWindowMs = options.errorPauseWindowMs ?? WATCHDOG_ERROR_PAUSE_WINDOW_MS;

  const nowMs = parseInstant(snapshot.observedAt) ?? 0;

  // ── Demand / capacity ───────────────────────────────────────────────
  const { total: totalOfferCount, admissible: admissibleOfferCount } = offerCounts(snapshot);
  const implementCapFull =
    snapshot.implementCap.cap > 0 && snapshot.implementCap.inFlight >= snapshot.implementCap.cap;

  const proxyRunning =
    snapshot.proxyStatus.llamaServerRunning && snapshot.proxyStatus.totalSlots > 0;
  const proxyBusy =
    proxyRunning &&
    (snapshot.proxyStatus.capacityHint === 'busy' || snapshot.proxyStatus.availableSlots <= 0);
  const proxyIdlePending =
    proxyRunning && snapshot.proxyStatus.idleAgeSeconds < idleAgeThresholdSeconds;
  const proxyOk = proxyRunning && !proxyBusy && !proxyIdlePending;

  // ── Leadership / liveness / holds ───────────────────────────────────
  const leaseValid = isLeaseValid(snapshot.leaderLease, nowMs, defaultLeaseTtlSeconds);
  const instancesCount = snapshot.instancesCheckingIn.length;
  const pausedErrors = isPausedByErrors(snapshot, nowMs, errorPauseWindowMs);
  const holds = activeHoldTokens(snapshot);
  const expectedHold = holds.length > 0;

  // ── Budgets ─────────────────────────────────────────────────────────
  const budgetFull = isBudgetFull(snapshot);
  const auditBudgetSaturated = isAuditBudgetSaturated(snapshot);

  // ── Decision history ────────────────────────────────────────────────
  const dispatchedRows = snapshot.decisionLogExcerpt.filter(
    (row) => row.outcome === 'dispatched' && typeof row.dispatchingRoot === 'string',
  );
  const noDispatchRows = snapshot.decisionLogExcerpt.filter(
    (row) => row.outcome === 'no-dispatch',
  );
  const cooldownActive = snapshot.decisionLogExcerpt.some(
    (row) => row.outcome === 'no-dispatch' && row.reason === WATCHDOG_COOLDOWN_REASON,
  );
  const wlErrorCount =
    typeof snapshot.wlErrorCount === 'number' && Number.isFinite(snapshot.wlErrorCount)
      ? snapshot.wlErrorCount
      : snapshot.decisionLogExcerpt.filter((row) => row.reason === WATCHDOG_WL_ERROR_REASON).length;

  // Selected-root mode across no-dispatch rows.
  const selectedCounts = new Map<string, number>();
  for (const row of noDispatchRows) {
    if (typeof row.selectedRoot !== 'string' || row.selectedRoot.length === 0) continue;
    selectedCounts.set(row.selectedRoot, (selectedCounts.get(row.selectedRoot) ?? 0) + 1);
  }
  const selectedMode = dominantToken(selectedCounts);

  // Dominant reason token: prefer the full-window counts when served (they
  // disambiguate an excerpt tie, e.g. the golden 915 dependency-blocked vs
  // 911 idle-age-qualified), else count the excerpt rows.
  const reasonCounts = new Map<string, number>();
  const servedCounts = Object.entries(snapshot.decisionRowCounts ?? {}).filter(
    ([, count]) => typeof count === 'number' && Number.isFinite(count) && count > 0,
  );
  if (servedCounts.length > 0) {
    for (const [reason, count] of servedCounts) reasonCounts.set(reason, count);
  } else {
    for (const row of snapshot.decisionLogExcerpt) {
      if (typeof row.reason !== 'string' || row.reason.length === 0) continue;
      reasonCounts.set(row.reason, (reasonCounts.get(row.reason) ?? 0) + 1);
    }
  }
  const reasonMode = dominantToken(reasonCounts);

  // ── Dispatch recency ────────────────────────────────────────────────
  const lastDispatch = latestDispatch(snapshot);
  const lastDispatchAgeMs =
    lastDispatch.ms === null ? null : Math.max(0, nowMs - lastDispatch.ms);
  const dispatchOverdue =
    lastDispatch.ms === null || (lastDispatchAgeMs !== null && lastDispatchAgeMs > stallThresholdMs);

  // ── Opportunity precondition ────────────────────────────────────────
  // Free slots AND at least one admissible offer AND not capped/hold/cooldown.
  const opportunity =
    proxyOk &&
    !implementCapFull &&
    admissibleOfferCount > 0 &&
    !expectedHold &&
    !cooldownActive &&
    !budgetFull &&
    !auditBudgetSaturated;
  const actionableStall = opportunity && dispatchOverdue;

  // Root-starvation evidence: repeated no-dispatch refusals pinned on the
  // same selected root with a dominant reason token and no dispatching row.
  const starvation =
    opportunity &&
    dispatchOverdue &&
    noDispatchRows.length >= WATCHDOG_STARVATION_MIN_ROWS &&
    dispatchedRows.length === 0 &&
    selectedMode !== null &&
    selectedMode.count >= WATCHDOG_STARVATION_MIN_ROWS &&
    reasonMode !== null &&
    reasonMode.count >= WATCHDOG_STARVATION_MIN_ROWS;

  // ── Precedence-ordered fault-class decision table ───────────────────
  let faultClass: WatchdogFaultClass;
  let stall: boolean;
  if (!leaseValid) {
    faultClass = 'no-leader';
    stall = actionableStall;
  } else if (instancesCount === 0) {
    faultClass = 'instances-down';
    stall = actionableStall;
  } else if (pausedErrors) {
    faultClass = 'paused-errors';
    stall = actionableStall;
  } else if (expectedHold) {
    faultClass = 'expected-hold';
    stall = false;
  } else if (!proxyRunning) {
    faultClass = 'proxy-unavailable';
    // The proxy itself is the fault: free slots cannot be measured, so the
    // precondition reduces to demand + not capped/cooldown + overdue.
    stall =
      admissibleOfferCount > 0 &&
      !implementCapFull &&
      !cooldownActive &&
      !budgetFull &&
      dispatchOverdue;
  } else if (proxyBusy || proxyIdlePending) {
    faultClass = 'proxy-not-idle';
    stall = false;
  } else if (budgetFull) {
    faultClass = 'budget-full';
    stall = false;
  } else if (auditBudgetSaturated) {
    faultClass = 'audit-budget-saturated';
    stall = false;
  } else if (totalOfferCount > 0 && admissibleOfferCount === 0) {
    faultClass = 'all-offers-gated';
    stall = false;
  } else if (starvation) {
    faultClass = 'root-starvation';
    stall = true;
  } else if (wlErrorCount > 0) {
    faultClass = 'wl-error';
    stall = actionableStall;
  } else if (actionableStall) {
    faultClass = 'unknown-stall';
    stall = true;
  } else {
    faultClass = 'none';
    stall = false;
  }

  // ── Evidence ────────────────────────────────────────────────────────
  const inFlightPaneIds = snapshot.panes
    .filter((pane) => pane.alive && pane.kind === 'downtime')
    .map((pane) => pane.paneId);

  const evidence: WatchdogEvidence = {
    freeSlots: proxyRunning ? snapshot.proxyStatus.availableSlots : null,
    totalSlots: snapshot.proxyStatus.totalSlots,
    implementCap: {
      cap: snapshot.implementCap.cap,
      inFlight: snapshot.implementCap.inFlight,
      full: implementCapFull,
    },
    admissibleOfferCount,
    totalOfferCount,
    gatedOfferCount: Math.max(0, totalOfferCount - admissibleOfferCount),
    lastDispatchAt: lastDispatch.at,
    lastDispatchAgeSeconds: lastDispatchAgeMs === null ? null : Math.round(lastDispatchAgeMs / 1000),
    dispatchOverdue,
    decisionWindowRowCount: snapshot.decisionLogExcerpt.length,
    dispatchRowCount: dispatchedRows.length,
    decisionRowCounts: { ...(snapshot.decisionRowCounts ?? {}) },
    inFlightPanes: inFlightPaneIds.length,
    inFlightPaneIds,
    leaderId: snapshot.leaderLease?.leaderId ?? null,
    leaseValid,
    instancesCheckingIn: instancesCount,
    proxy: {
      running: proxyRunning,
      availableSlots: snapshot.proxyStatus.availableSlots,
      totalSlots: snapshot.proxyStatus.totalSlots,
      capacityHint: snapshot.proxyStatus.capacityHint,
      idleAgeSeconds: snapshot.proxyStatus.idleAgeSeconds,
      idleAgeThresholdSeconds,
    },
    holds: { ...snapshot.holds },
    activeHolds: holds,
    cooldownActive,
    wlErrorCount,
  };
  if (selectedMode !== null) {
    evidence.dominantSelectedRoot = selectedMode.token;
    evidence.dominantSelectedRootCount = selectedMode.count;
  }
  if (reasonMode !== null) {
    evidence.dominantReason = reasonMode.token;
    evidence.dominantReasonCount = reasonMode.count;
  }
  if (starvation && selectedMode !== null) evidence.stuckRoot = selectedMode.token;
  const cursorLastChargedAt = lastCursorCharge(snapshot);
  if (cursorLastChargedAt !== undefined) evidence.cursorLastChargedAt = cursorLastChargedAt;
  if (snapshot.errorPause !== undefined && snapshot.errorPause !== null) {
    evidence.errorPause = { ...snapshot.errorPause };
  }
  if (snapshot.auditAvailability !== undefined) {
    evidence.auditAvailability = snapshot.auditAvailability;
  }
  if (snapshot.budget !== undefined) evidence.budget = snapshot.budget;
  if (snapshot.hostCpu !== undefined) evidence.hostCpu = snapshot.hostCpu;

  return {
    faultClass,
    stall,
    observedAt: snapshot.observedAt,
    summary: summaryFor(faultClass, stall, evidence),
    evidence,
  };
}
