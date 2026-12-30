/**
 * packages/herdr/src/downtime-worker.coordination-checkin.ts — one
 * coordination CHECK-IN.
 *
 * Extracted from `downtime-worker.coordination-leader.ts` by
 * WL-0MVR8FKMU009XTED so the empty-offer attribution (AC1) has room to grow
 * without pushing the leader module past the 1000-line split-guard ceiling.
 * The computation, entry upsert/removal and fail-open behaviour are unchanged.
 *
 * Work item: WL-0MVR8FKMU009XTED (parent WL-0MVR8EXR6009F05V) — every emptied
 * check-in now records a machine-readable `reason` (`empty-window`,
 * `all-window-items-held` + sentinels, `all-window-items-gated` + dominant
 * gate, `review-queue-hold`, `attempt-budget-exhausted`, `in-flight-hold`,
 * `non-terminal-cooldown`, `stalled-resume`, `wl-error`) instead of a bare
 * `workItemId: null`.
 *
 * Layering: imports the concrete siblings only (coordination file, rolling
 * log, offer computation, attribution helper) — never the barrel.
 */

import { getEntry, removeEntry, upsertEntry, toOfferBucket, AUDIT_LEASE_CAPABILITY, DEFAULT_HELD_DEMAND_TTL_MS, type CoordinationEntry, type CoordinationOffer } from './coordination.js';
import {
  appendCoordinationLogEntry,
  type CoordinationLogPolicy,
} from './downtime-log.js';
import {
  DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
  DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
} from './downtime-worker.constants.js';
import { DEFAULT_DOWNTIME_CPU_GATE_PERCENT } from './host-cpu.js';
import {
  computeMostImportantItem,
  type CoordinationDeps,
} from './downtime-worker.coordination.js';
import type { OvernightAdmissionSettings } from './downtime-worker.gates.js';
import type { EmptyOfferAttribution, EmptyOfferReason } from './downtime-worker.offer-attribution.js';

/**
 * The flat log fields for one emptied check-in (AC1). The check-in entry
 * itself already existed (one line per check-in), so this adds attribution
 * fields to an existing line instead of a new line per cycle — no log
 * flooding, and the same bounded rolling log.
 */
function emptyOfferLogFields(attribution: EmptyOfferAttribution | undefined): {
  reason: string;
  windowSize: number;
  heldAssignees?: string[];
  dominantGate?: string;
  gateCounts?: Record<string, number>;
  auditEligibleDepth?: number;
} {
  const resolved: EmptyOfferAttribution = attribution ?? {
    reason: 'empty-window',
    windowSize: 0,
  };
  return {
    reason: resolved.reason,
    windowSize: resolved.windowSize,
    ...(resolved.heldAssignees !== undefined ? { heldAssignees: resolved.heldAssignees } : {}),
    ...(resolved.dominantGate !== undefined ? { dominantGate: resolved.dominantGate } : {}),
    ...(resolved.gateCounts !== undefined ? { gateCounts: resolved.gateCounts } : {}),
    ...(resolved.auditEligibleDepth !== undefined
      ? { auditEligibleDepth: resolved.auditEligibleDepth }
      : {}),
  };
}

/**
 * One coordination check-in (WL-0MTMPSCL8000O45H — default every 5 min,
 * parent AC3): recompute this instance's most-important item and upsert
 * its entry in the shared coordination file. When the instance has NOTHING
 * dispatchable (genuine empty backlog, no CLI errors) the own entry is
 * removed — the leader must not float a dead offer; the owner re-offers
 * when work appears (immediately on next tick after dispatch removes it —
 * WL-0MTMPSCL8000O45H AC2). On a CLI-error computation the existing entry
 * is kept (fail-open) — a transient wl failure must never drop a valid
 * offer. Returns the stored item id (or null when nothing was offered).
 *
 * Every emptied check-in records WHY (WL-0MVR8FKMU009XTED AC1); a retained
 * entry after a CLI failure records `wl-error` so "kept the entry" is never
 * indistinguishable from "offered nothing".
 */
export async function runCoordinationCheckIn(
  deps: CoordinationDeps,
  coordinator: {
    cwd: string;
    coordinationDir: string;
    instanceId: string;
    /** browseItemCount threshold for the review-queue depth gate (defaults to DEFAULT_BROWSE_ITEM_COUNT). */
    browseItemCount?: number;
    /** Dispatched success-marker staleness window (WL-0MU6UL0RJ008IHGT); defaults to DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS. */
    markerStaleWindowMs?: number;
    /** Non-terminal pane-close cooldown (WL-0MUKYERLZ006ELL5); defaults to DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS. */
    nonTerminalCooldownMs?: number;
    /** Per-item/per-kind dispatch-attempt cap (WL-0MUKYEXMK0033MFK); defaults to DEFAULT_DOWNTIME_MAX_ATTEMPTS. */
    maxAttempts?: number;
    /**
     * Coordination-log retention/rotation policy (WL-0MVKNC28B003UOLX AC2);
     * defaults to the documented constants in `downtime-log.ts`.
     */
    coordinationLogPolicy?: CoordinationLogPolicy;
    /**
     * Held-demand entry TTL (WL-0MXPE7FAE006263S R2); defaults to
     * `DEFAULT_HELD_DEMAND_TTL_MS`. Injectable for deterministic tests.
     */
    heldEntryTtlMs?: number;
    /**
     * Overnight audit-only admission settings (WL-0MY1N7QTK0082BHZ), threaded
     * from the live settings snapshot; absent is fail-closed (mode OFF).
     */
    overnightSettings?: OvernightAdmissionSettings;
  },
  now: number = Date.now(),
): Promise<{ offered: string | null; updated: boolean }> {
  const current = getEntry(coordinator.coordinationDir, coordinator.instanceId);
  // NOTE (WL-0MUYMBSA90092QV2 AC3): the check-in is NOT idle-gated (it runs
  // before the proxy poll, for leader and non-leader alike), so the
  // stalled-work scan is deliberately DISABLED here — resuming a pane is a
  // dispatch-like side effect that must only run when the dispatcher is
  // idle-gated and would otherwise dispatch. The idle-gated paths
  // (`dispatchDowntimeWork` / `dispatchFromCoordination` / the no-candidate
  // probe below) perform the scan+resume.
  const result = await computeMostImportantItem(
    deps,
    coordinator.cwd,
    now,
    coordinator.browseItemCount,
    coordinator.markerStaleWindowMs ?? DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
    coordinator.nonTerminalCooldownMs ?? DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
    coordinator.maxAttempts ?? DEFAULT_DOWNTIME_MAX_ATTEMPTS,
    false,
    // The check-in disables the stalled-resume scan (WL-0MUYMBSA90092QV2 AC3),
    // so the two following defaults are inert; they are passed explicitly only
    // because the ledger-dir argument follows them positionally.
    DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
    DEFAULT_DOWNTIME_CPU_GATE_PERCENT,
    // Per-project offer spreading (WL-0MXBZ1O7K001WI0X): the host-dispatch
    // ledger lives in the SAME effective coordination dir the check-in already
    // writes to, so the activity read is one local file read — no extra
    // `wl`/`herdr` spawn.
    coordinator.coordinationDir,
    coordinator.overnightSettings,
  );
  if (!result.ok) {
    // wl/CLI errors — keep the existing entry (fail-open), retry next check-in.
    // The emptied-offer reason is `wl-error` (AC1): the entry was RETAINED,
    // not emptied, so `workItemId` stays the kept offer.
    void appendCoordinationLogEntry(
      coordinator.cwd,
      {
        kind: 'coordination',
        operation: 'checkin',
        instanceId: coordinator.instanceId,
        workItemId: current?.workItemId ?? null,
        reason: 'wl-error',
        ...(result.error !== undefined ? { error: result.error } : {}),
        at: new Date(now).toISOString(),
      },
      coordinator.coordinationLogPolicy,
    );
    return { offered: current?.workItemId ?? null, updated: false };
  }
  if (!('candidate' in result)) {
    // Held-demand retention (WL-0MXPE7FAE006263S, R2): a root whose demand is
    // HELD by a gate (deep review queue, non-terminal cooldown, attempt
    // budget, in-flight pane) is NOT removed on check-in — it is published as
    // a denominator-only entry (`offers: []`, `heldReason`, `windowSize`) with
    // a bounded `heldUntil` TTL so the fairness metric can distinguish held
    // demand from no demand. Once the TTL elapses the entry reverts to
    // removal (pre-feature behaviour).
    const heldReason: EmptyOfferReason | null =
      'overnightAuditHold' in result && result.overnightAuditHold
        ? 'overnight-audit-hold'
        : 'reviewQueueHold' in result && result.reviewQueueHold
        ? 'review-queue-hold'
        : 'nonTerminalCooldownHold' in result && result.nonTerminalCooldownHold
          ? 'non-terminal-cooldown'
          : 'attemptBudgetHold' in result && result.attemptBudgetHold
            ? 'attempt-budget-exhausted'
            : 'inFlightHold' in result && result.inFlightHold
              ? 'in-flight-hold'
              : null;
    if (heldReason !== null) {
      const attribution =
        result.attribution ?? { reason: heldReason, windowSize: 0 };
      const windowSize = attribution.windowSize;
      const ttlMs = coordinator.heldEntryTtlMs ?? DEFAULT_HELD_DEMAND_TTL_MS;
      const nowIso = new Date(now).toISOString();
      const existingHeldUntil =
        current !== null &&
        typeof current.heldReason === 'string' &&
        typeof current.heldUntil === 'string'
          ? Date.parse(current.heldUntil)
          : NaN;
      // A held entry past its bounded TTL reverts to removal.
      if (Number.isFinite(existingHeldUntil) && now >= existingHeldUntil) {
        const removed = removeEntry(coordinator.coordinationDir, coordinator.instanceId) !== null;
        void appendCoordinationLogEntry(
          coordinator.cwd,
          {
            kind: 'coordination',
            operation: 'checkin',
            instanceId: coordinator.instanceId,
            workItemId: null,
            ...emptyOfferLogFields(attribution),
            at: nowIso,
          },
          coordinator.coordinationLogPolicy,
        );
        return { offered: null, updated: removed };
      }
      const heldUntilIso = Number.isFinite(existingHeldUntil)
        ? new Date(existingHeldUntil).toISOString()
        : new Date(now + ttlMs).toISOString();
      const heldEntry: CoordinationEntry = {
        instanceId: coordinator.instanceId,
        workItemId: '',
        directory: coordinator.cwd,
        worklogRoot: coordinator.cwd,
        assignedAt: current?.assignedAt ?? nowIso,
        lastUpdated: nowIso,
        offers: [],
        heldReason,
        windowSize,
        ...(typeof attribution.auditEligibleDepth === 'number'
          ? { auditEligibleDepth: attribution.auditEligibleDepth }
          : {}),
        heldUntil: heldUntilIso,
        capabilities: [AUDIT_LEASE_CAPABILITY],
      };
      const updated = upsertEntry(coordinator.coordinationDir, heldEntry);
      void appendCoordinationLogEntry(
        coordinator.cwd,
        {
          kind: 'coordination',
          operation: 'checkin',
          instanceId: coordinator.instanceId,
          workItemId: null,
          ...emptyOfferLogFields(attribution),
          at: nowIso,
        },
        coordinator.coordinationLogPolicy,
      );
      return { offered: null, updated };
    }
    // Genuinely nothing dispatchable (`noCandidate`), or a stalled pane was
    // resumed in place (`stalledResume`, WL-0MUYMBSA90092QV2) — the own entry
    // is removed (no dead offers; the owner re-offers once work becomes
    // offerable). The caller distinguishes the reasons via the probe path
    // (stalledResume must never pause).
    const removed = removeEntry(coordinator.coordinationDir, coordinator.instanceId) !== null;
    // Audit trail (WL-0MSXHAE290067VAL): log the emptied check-in, now with
    // the machine-readable empty-offer reason (WL-0MVR8FKMU009XTED AC1).
    void appendCoordinationLogEntry(
      coordinator.cwd,
      {
        kind: 'coordination',
        operation: 'checkin',
        instanceId: coordinator.instanceId,
        workItemId: null,
        ...emptyOfferLogFields(result.attribution),
        at: new Date(now).toISOString(),
      },
      coordinator.coordinationLogPolicy,
    );
    return { offered: null, updated: removed };
  }
  if (!('candidate' in result) || result.candidate === undefined) {
    // Defensive: a malformed result (stub/regression) keeps the entry.
    return { offered: current?.workItemId ?? null, updated: false };
  }
  // v2 write path (parent WL-0MWDDHQON0015T3P AC1/AC3): the entry carries
  // the bounded per-bucket `offers` payload computed by
  // `computeMostImportantItem` — one nominee per bucket, drawn from the
  // single head read (+ geometric widening since WL-0MWFJ8R1P005G1H1), in
  // canonical bucket order. The path that does NOT partition the window (a
  // critical item escalated ahead of the window scan) leaves `nominees`
  // empty — the entry then carries the single candidate offer,
  // byte-identical to the pre-tier-aware entry (AC9 legacy compat).
  // `workItemId` mirrors the FIRST offer so a v1-era leader keeps reading
  // the first offer and ignoring the rest (parent AC9).
  const entryKind = toOfferBucket(result.kind);
  const offers: CoordinationOffer[] =
    result.nominees.length > 0
      ? result.nominees
      : entryKind !== null
        ? [{ kind: entryKind, workItemId: result.candidate.id }]
        : [];
  const entry: CoordinationEntry = {
    instanceId: coordinator.instanceId,
    workItemId: offers.length > 0 ? offers[0].workItemId : result.candidate.id,
    directory: coordinator.cwd,
    assignedAt: current?.assignedAt ?? new Date(now).toISOString(),
    lastUpdated: new Date(now).toISOString(),
    ...(offers.length > 0 ? { offers } : {}),
    // Fleet version skew (WL-0MWJE9MIR005SBQK AC4): every check-in advertises
    // audit-lease support so the leader can tell a modern pane from an old one
    // BEFORE dispatching an audit to it. Additive — a legacy entry without the
    // field stays readable and is refused for audits (fail-closed) by the leader.
    capabilities: [AUDIT_LEASE_CAPABILITY],
  };
  const updated = upsertEntry(coordinator.coordinationDir, entry);
  // Audit trail (WL-0MSXHAE290067VAL): log the offered item on every
  // successful check-in write.
  if (updated) {
    void appendCoordinationLogEntry(
      coordinator.cwd,
      {
        kind: 'coordination',
        operation: 'checkin',
        instanceId: coordinator.instanceId,
        workItemId: entry.workItemId,
        // Per-bucket widening observability (WL-0MWFJ8R1P005G1H1): an entry
        // whose computation filled a bucket beyond the visible window names
        // the buckets + items read on the check-in log line.
        ...(result.filledBeyondWindow !== undefined
          ? { filledBeyondWindow: result.filledBeyondWindow }
          : {}),
        // Per-project offer spreading (WL-0MXBZ1O7K001WI0X AC6): a check-in
        // whose implement/audit candidates were suppressed in favour of prep
        // records the stable gate token + suppressed item ids, so the gate is
        // observable without reading the dispatcher source. The `offers`
        // payload itself is unchanged.
        ...(result.suppressedImplementOrAudit !== undefined
          ? { suppressedImplementOrAudit: result.suppressedImplementOrAudit }
          : {}),
        at: new Date(now).toISOString(),
      },
      coordinator.coordinationLogPolicy,
    );
  }
  return { offered: entry.workItemId, updated };
}
