/**
 * packages/herdr/src/downtime-worker.audit-lease-renew.ts — the audit-lease
 * RENEWAL SWEEP (WL-0MXMH5WB10025E19, parent WL-0MXM21EC800532WG).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * WHY THIS MODULE EXISTS
 * ─────────────────────────────────────────────────────────────────────────
 *
 * The dispatcher acquires a proxy audit lease at admission and releases it only
 * on a terminal path. The shipped proxy lease TTL is one hour, so a
 * long-running audit's lease LAPSED while its pane was still live:
 * `GET …/audit/availability` flipped back to `available: 1`, the next candidate
 * (in ANY project) was admitted, and audits accumulated past the proxy-owned
 * `cap: 1` (five concurrent audit panes for a budget of one, 2026-12-13).
 *
 * This module is the runtime half of the fix. Every pass re-reads the trusted
 * live-pane projection and the host-budget ledger, asks the PURE policy helper
 * (`decideAuditLeaseRenewal`, WL-0MXMH5P790053EKZ) what to do with each
 * `kind: 'audit'` entry, and performs the renewal — so a live audit's lease is
 * refreshed well inside the proxy TTL however long the audit runs.
 *
 * ## A sweep, not a per-pane timer
 *
 * Nothing is remembered about a pane that is not visible this pass: liveness is
 * re-derived from the pane read, so a closed/aborted pane simply stops being
 * renewed on the next pass (AC6). The ledger decides WHICH audits exist (an
 * entry released on a terminal path is never renewed again), the pane
 * projection decides whether each is still live, and the proxy stays the
 * arbiter: `renew` cannot invent a session, and a `404` is LAPSE evidence, not
 * a grant.
 *
 * ## Fail-closed rules (parent constraint: never release a held lease)
 *
 *  - No arm of this module releases a lease, closes a pane or changes a
 *    dispatch outcome. A failed renew leaves the audit running (AC3).
 *  - An unreadable ledger, an untrusted pane projection (the caller does not
 *    run the pass at all) or a missing lease-client seam is a silent no-op.
 *  - Exceeding the episode renewal bound is EVIDENCE ONLY
 *    (`audit-lease-renewal-bounded`, emitted once per episode) and the renewal
 *    continues, so a wedged-but-alive pane is operator-visible without
 *    re-creating the concurrency bug (AC5).
 *  - A `404` is observed as `audit-lease-lapse-observed` AND marks the local
 *    episode lost, so the NEXT pass RE-ACQUIRES the (item-derived) session
 *    instead of silently believing the lease is still held (AC3). The proxy
 *    still arbitrates the re-acquisition: a saturated budget leaves the state
 *    lost and retries on a later pass (one attempt per pass, never a loop).
 *
 * ## Ledger heartbeat (AC4)
 *
 * Each successful renewal refreshes the ledger entry's `heartbeatAt` through
 * the narrow `refreshHostBudgetHeartbeat` writer, so the 2 h stale reap cannot
 * drop a live multi-hour audit from the ledger (which would stop the very
 * evidence the divergence detector reports).
 *
 * ## Cadence and concurrency
 *
 * `maybeRunAuditLeaseRenewPass` is cadence-gated by
 * `ctx.lastAuditLeaseRenewAt` (default {@link DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS},
 * override `auditLeaseRenewIntervalMs`) and FIRE-AND-FORGET from
 * `runPaneMaintenance`: the single-flight dispatch guard relies on no extra
 * pre-dispatch await. The pass is internally idempotent — the policy helper
 * floors the cadence and refuses a not-due renewal — so two concurrent ticks
 * cannot double-renew a lease.
 *
 * Layering: imports the lease policy/wire module, the ledger writer, the shared
 * pane projection and (for the tick wrapper) `recordDecision`, exactly like
 * `downtime-worker.budget-reconcile.ts`. It is NOT wired into admission.
 */

import { resolveEffectiveDir } from './coordination.js';
import {
  AUDIT_LEASE_LAPSE_OBSERVED_REASON,
  AUDIT_LEASE_RENEW_FAILED_REASON,
  AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
  AUDIT_LEASE_RENEWED_REASON,
  type AuditLeaseLifecycleLogEvent,
} from './downtime-log-budget.js';
import {
  DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS,
  auditLeaseSessionId,
  classifyAuditLeaseRenewFailure,
  decideAuditLeaseRenewal,
  type AuditLeaseClient,
  type AuditLeaseRenewEpisode,
} from './downtime-worker.audit-lease.js';
import {
  recordDecision,
  type OrchestratorConfig,
  type OrchestratorContext,
} from './downtime-worker.orchestrator-dispatch.js';
import type { DowntimeWorkerDeps } from './downtime-worker.worker-contract.js';
import {
  refreshHostBudgetHeartbeat,
  readBudget,
  type HostBudgetEntry,
} from './host-dispatch-budget.js';
import { finishedSessionPaneIds, type FinalAssistantTextReader } from './host-dispatch-budget.finished-sessions.js';
import { liveBudgetPaneIdsFromRecords } from './host-dispatch-budget.live-panes.js';
import { readFinalAssistantEntries } from './pane-close-herdr.js';
import { extractFinalAssistantText } from './pane-close.js';

// ── Episode state ─────────────────────────────────────────────────────

/**
 * Process-local default episode map for callers that do not own one.
 *
 * The worker threads its own map through `ctx.auditLeaseRenewal.episodes`; this
 * default exists so the pass is usable (and unit-testable) with two arguments.
 * Keyed by work item id: one entry lives at most for one audit episode and is
 * pruned as soon as the ledger entry disappears.
 */
const defaultEpisodes = new Map<string, AuditLeaseRenewEpisode>();

/**
 * Drop every remembered episode. TEST HOOK ONLY — production code never needs
 * it (episodes are pruned with their ledger entries and are per-item).
 */
export function resetAuditLeaseRenewEpisodes(): void {
  defaultEpisodes.clear();
}

/**
 * Default session-file reader for finished-session detection: the bounded tail
 * of the pi session log, reduced to the final assistant message text (the same
 * rule `downtime-worker.budget-reconcile.ts` applies — a marker-finished pane
 * must stop being renewed). Fail-open: an unreadable file yields no text, so
 * it reads as NOT finished.
 */
const defaultFinalAssistantTextReader: FinalAssistantTextReader = (sessionPath) =>
  extractFinalAssistantText(readFinalAssistantEntries(sessionPath));

// ── Pass ──────────────────────────────────────────────────────────────

/** Inputs of one renewal pass. Everything the pass needs is injected. */
export interface AuditLeaseRenewPassInput {
  /** The instant this pass observed (epoch ms) — never read from the clock. */
  now: number;
  /** The caller's TRUSTED live-pane projection (see the tick wrapper). */
  livePaneIds: ReadonlySet<string>;
  /** Worklog root, used to resolve the ledger dir when `dir` is absent. */
  cwd?: string;
  /** Ledger dir override; `null` means unresolvable (no sweep). */
  dir?: string | null;
  /** Renewal cadence override (the policy helper floors it at 60 s). */
  intervalMs?: number;
  /** Episode renewal bound override (default 144). */
  renewBound?: number;
  /** Episode state map; defaults to the process-local map. */
  episodes?: Map<string, AuditLeaseRenewEpisode>;
  /** Evidence sink (never throws at this layer: the caller's writer is safe). */
  emit?: (event: AuditLeaseLifecycleLogEvent) => void;
}

/** What one pass did — telemetry for callers/tests, never a gate. */
export interface AuditLeaseRenewPassResult {
  /** Audit ledger entries examined. */
  examined: number;
  /** Renewals the proxy accepted. */
  renewed: number;
  /** Lost leases re-acquired after an observed lapse. */
  reacquired: number;
  /** Renew attempts that failed (any failure arm). */
  failed: number;
  /** `404` lapses observed this pass. */
  lapsed: number;
  /** Episodes that crossed their bound on this pass. */
  bounded: number;
  /** Entries the policy skipped (not live / not due / no lease). */
  skipped: number;
  /** Set when the pass could not run at all. */
  skippedReason?: 'no-client' | 'no-ledger' | 'ledger-unavailable';
}

/** The lease-client surface the pass needs (a missing `renew` is unusable). */
type RenewPassClient = Pick<AuditLeaseClient, 'renew'> & Partial<Pick<AuditLeaseClient, 'acquire'>>;

/** A usable epoch-ms instant, or `undefined` for anything unusable. */
function usableInstant(value: unknown): number | undefined {
  const ms = typeof value === 'string' ? Date.parse(value) : undefined;
  return ms !== undefined && Number.isFinite(ms) ? ms : undefined;
}

/**
 * Run ONE renewal pass: read the ledger, decide per audit entry, renew (or
 * re-acquire after a lapse), refresh heartbeats and emit lifecycle evidence.
 *
 * Never throws: every I/O seam is guarded, a broken entry is skipped, and a
 * failed exchange is evidence — never a release, a pane action or a dispatch
 * outcome (AC3). Nothing here is on the admission path, so it cannot admit or
 * refuse a dispatch.
 */
export async function runAuditLeaseRenewPass(
  deps: Pick<DowntimeWorkerDeps, 'auditLeaseClient'>,
  input: AuditLeaseRenewPassInput,
): Promise<AuditLeaseRenewPassResult> {
  const result: AuditLeaseRenewPassResult = {
    examined: 0,
    renewed: 0,
    reacquired: 0,
    failed: 0,
    lapsed: 0,
    bounded: 0,
    skipped: 0,
  };
  const client = deps.auditLeaseClient as RenewPassClient | undefined;
  // A seam without `renew` predates the protocol: nothing to renew (fail open,
  // the pre-fix behaviour is preserved for old test doubles).
  if (client === undefined || typeof client.renew !== 'function') {
    result.skippedReason = 'no-client';
    return result;
  }

  const dir = input.dir !== undefined ? input.dir : resolveEffectiveDir(input.cwd ?? '');
  if (dir === null) {
    result.skippedReason = 'no-ledger';
    return result;
  }
  const read = readBudget({ dir, now: input.now });
  if (!read.ok) {
    result.skippedReason = 'ledger-unavailable';
    return result;
  }

  const episodes = input.episodes ?? defaultEpisodes;
  const audits: HostBudgetEntry[] = read.ledger.entries.filter((entry) => entry.kind === 'audit');
  // Prune episodes whose ledger entry is gone: a terminal dispatch released the
  // entry, so its renewal state is dead weight (and must not leak).
  const liveItemIds = new Set(audits.map((entry) => entry.itemId));
  for (const itemId of [...episodes.keys()]) {
    if (!liveItemIds.has(itemId)) episodes.delete(itemId);
  }

  for (const entry of audits) {
    result.examined += 1;
    const itemId = entry.itemId;
    const paneId = entry.paneId;
    let episode = episodes.get(itemId);
    if (episode === undefined) {
      episode = { renewCount: 0, leaseLost: false, boundedEmitted: false };
      episodes.set(itemId, episode);
    }

    // AC3: a lost lease re-acquires on the next pass instead of pretending the
    // lease is held. The proxy still arbitrates — a refusal simply retries on a
    // later pass (one attempt per pass, never a hammering loop) and the audit
    // keeps running.
    if (episode.leaseLost) {
      if (paneId === undefined || !input.livePaneIds.has(paneId)) {
        // The pane is gone: the lapse is moot and the release path owns it.
        result.skipped += 1;
        continue;
      }
      if (typeof client.acquire !== 'function') {
        result.failed += 1;
        continue;
      }
      const acquired = await client.acquire(auditLeaseSessionId(itemId));
      if (acquired.status !== 'ok') {
        result.failed += 1;
        continue;
      }
      episode.leaseLost = false;
      episode.renewCount += 1;
      episode.lastRenewAt = input.now;
      result.reacquired += 1;
      refreshHostBudgetHeartbeat(itemId, 'audit', paneId, {
        dir,
        now: input.now,
        reason: 'audit-lease-reacquired',
      });
      emitRenewed(input, {
        itemId,
        paneId,
        renewCount: episode.renewCount,
        nextDueAt: input.now + renewalInterval(input.intervalMs),
      });
      continue;
    }

    // The PURE policy decision. `lastRenewAt` falls back to the ledger's own
    // heartbeat, so a fresh worker process can renew without threading state
    // across a restart; an episode that already renewed uses its own instant.
    const decision = decideAuditLeaseRenewal({
      itemId,
      paneId,
      now: input.now,
      livePaneIds: input.livePaneIds,
      lastRenewAt: episode.lastRenewAt ?? usableInstant(entry.heartbeatAt),
      renewCount: episode.renewCount,
      ...(input.intervalMs !== undefined ? { intervalMs: input.intervalMs } : {}),
      ...(input.renewBound !== undefined ? { renewBound: input.renewBound } : {}),
    });

    if (decision.action === 'skip') {
      result.skipped += 1;
      continue;
    }
    // Every remaining arm needs a live pane to renew (`pane-not-live` already
    // skipped above, so this is belt-and-braces for the type narrowing).
    if (paneId === undefined) {
      result.skipped += 1;
      continue;
    }

    let nextDueAt: number;
    if (decision.action === 'escalate') {
      // AC5: evidence ONCE per episode, then keep renewing (never release).
      if (!episode.boundedEmitted) {
        episode.boundedEmitted = true;
        result.bounded += 1;
        emitSafely(input, {
          event: 'renewal-bounded',
          reason: AUDIT_LEASE_RENEWAL_BOUNDED_REASON,
          itemId,
          paneId,
          renewCount: decision.renewCount,
          renewBound: decision.renewBound,
        });
      }
      nextDueAt = input.now + renewalInterval(input.intervalMs);
    } else {
      nextDueAt = decision.nextDueAt;
    }
    const sessionId = decision.action === 'renew' ? decision.sessionId : auditLeaseSessionId(itemId);

    let outcome;
    try {
      outcome = await client.renew(sessionId);
    } catch {
      // The client never throws by contract; belt-and-braces fail closed.
      outcome = { status: 'unreachable' as const, reason: 'network' as const };
    }

    if (outcome.status === 'ok') {
      episode.renewCount += 1;
      episode.lastRenewAt = input.now;
      result.renewed += 1;
      // AC4: keep the ledger entry fresh so the 2 h stale reap cannot drop a
      // live multi-hour audit (best effort — a failed refresh is not fatal).
      refreshHostBudgetHeartbeat(itemId, 'audit', paneId, {
        dir,
        now: input.now,
        reason: 'audit-lease-renewed',
      });
      emitRenewed(input, {
        itemId,
        paneId,
        renewCount: episode.renewCount,
        nextDueAt,
      });
      continue;
    }

    // AC3: a failed renew is EVIDENCE. No release, no pane action, no dispatch
    // outcome change — the audit keeps running.
    result.failed += 1;
    const detail = classifyAuditLeaseRenewFailure(outcome) ?? 'unreachable';
    emitSafely(input, {
      event: 'renew-failed',
      reason: AUDIT_LEASE_RENEW_FAILED_REASON,
      itemId,
      paneId,
      detail,
    });
    if (outcome.status === 'not-found') {
      // AC3: the lease is lost. Mark the state so the next pass RE-ACQUIRES;
      // the lapse itself is evidence, never a release.
      episode.leaseLost = true;
      episode.renewCount = 0;
      episode.lastRenewAt = undefined;
      episode.boundedEmitted = false;
      result.lapsed += 1;
      emitSafely(input, {
        event: 'lapse-observed',
        reason: AUDIT_LEASE_LAPSE_OBSERVED_REASON,
        itemId,
        paneId,
        observedAt: input.now,
      });
    }
  }

  return result;
}

/** The cadence the policy helper would use for a `nextDueAt` prediction. */
function renewalInterval(intervalMs: number | undefined): number {
  return intervalMs !== undefined && Number.isFinite(intervalMs) && intervalMs > 0
    ? intervalMs
    : DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;
}

/** Emit one `audit-lease-renewed` event, swallowing sink failures. */
function emitRenewed(
  input: AuditLeaseRenewPassInput,
  fields: { itemId: string; paneId: string; renewCount: number; nextDueAt: number },
): void {
  emitSafely(input, {
    event: 'renewed',
    reason: AUDIT_LEASE_RENEWED_REASON,
    itemId: fields.itemId,
    paneId: fields.paneId,
    nextDueAt: fields.nextDueAt,
    renewCount: fields.renewCount,
  });
}

/** A logging failure never changes a renewal outcome (fail safe). */
function emitSafely(
  input: AuditLeaseRenewPassInput,
  event: AuditLeaseLifecycleLogEvent,
): void {
  try {
    input.emit?.(event);
  } catch {
    // fail-safe: evidence is not a gate
  }
}

// ── Tick wiring ───────────────────────────────────────────────────────

/**
 * Cadence-gated, fire-and-forget renewal pass for the worker's
 * pane-maintenance phase (AC1).
 *
 * The caller must NOT await it: the single-flight dispatch guard relies on the
 * first in-flight tick setting `dispatching` before a second concurrent tick
 * reaches its check, so this pass adds no pre-dispatch await — exactly the
 * `maybeRunBudgetReconcilePass` contract. It is cadence-bounded by
 * `ctx.lastAuditLeaseRenewAt` so the ~10 s tick does not read the ledger or the
 * pane list on every pass.
 *
 * The pass re-reads the trusted live-pane projection here (the same projection
 * the budget reconciliation uses: terminal agent statuses and marker-finished
 * sessions excluded). A FAILED pane read is UNKNOWN, never "no panes", so the
 * pass is skipped rather than renewing against an untrusted projection.
 */
export function maybeRunAuditLeaseRenewPass(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  warn: (message: string) => void,
): void {
  const deps = ctx.opts.deps;
  if (deps.auditLeaseClient === undefined) return;
  const intervalMs = cfg.auditLeaseRenewIntervalMs ?? DEFAULT_AUDIT_LEASE_RENEW_INTERVAL_MS;
  if (tickNow - ctx.auditLeaseRenewal.lastPassAt < intervalMs) return;
  ctx.auditLeaseRenewal.lastPassAt = tickNow;
  void runAuditLeaseRenewPassFromWorker(ctx, cfg, tickNow, intervalMs, warn);
}

/** One worker-owned pass (pane read + evidence writer + injected seams). */
async function runAuditLeaseRenewPassFromWorker(
  ctx: OrchestratorContext,
  cfg: OrchestratorConfig,
  tickNow: number,
  intervalMs: number,
  warn: (message: string) => void,
): Promise<void> {
  const deps = ctx.opts.deps;
  if (typeof deps.getRunningDowntimePanes !== 'function') return;
  let livePaneIds: ReadonlySet<string> | undefined;
  try {
    const read = await deps.getRunningDowntimePanes(cfg.cwd);
    // Only an authoritative read is usable: `ok:false` is the tri-state
    // UNKNOWN, which must never be treated as "no live panes" (that would be
    // harmless here, but it would also mean renewing against a projection we
    // could not read).
    if (read.ok) {
      const records = read.records ?? [];
      livePaneIds = liveBudgetPaneIdsFromRecords(
        records,
        finishedSessionPaneIds(records, defaultFinalAssistantTextReader),
      );
    }
  } catch {
    livePaneIds = undefined;
  }
  if (livePaneIds === undefined) return; // untrusted projection → no renewal

  try {
    await runAuditLeaseRenewPass(deps, {
      now: tickNow,
      livePaneIds,
      cwd: cfg.cwd,
      dir: resolveEffectiveDir(cfg.cwd),
      intervalMs,
      episodes: ctx.auditLeaseRenewal.episodes,
      emit: (event) => {
        // Non-blocking observation in the shared decision log: it never sets
        // the header blocking token, and the log's own minimum interval
        // rate-limits a repeated reason so a quiet hour is not flooded (AC4).
        void recordDecision(
          ctx,
          cfg.cwd,
          event.reason,
          {
            freeSlots: 0,
            totalSlots: 0,
            ownerPresent: false,
            runningPanes: null,
            contentionDepth: 0,
            itemId: event.itemId,
            paneId: event.paneId,
            ...(event.event === 'renewed'
              ? { nextDueAt: event.nextDueAt, renewCount: event.renewCount }
              : {}),
            ...(event.event === 'renew-failed' ? { detail: event.detail } : {}),
            ...(event.event === 'renewal-bounded'
              ? { renewCount: event.renewCount, renewBound: event.renewBound }
              : {}),
            ...(event.event === 'lapse-observed' ? { observedAt: event.observedAt } : {}),
          },
          { blocking: false },
        );
      },
    });
  } catch (error) {
    warn(`audit-lease renewal pass threw: ${error instanceof Error ? error.message : String(error)}`);
  }
}
