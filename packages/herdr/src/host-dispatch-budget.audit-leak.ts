/**
 * packages/herdr/src/host-dispatch-budget.audit-leak.ts — the leaked
 * audit-slot detector and its persisted grace window
 * (WL-0MX1V0KT00086GWB, parent WL-0MX1QOWNX003CO98).
 *
 * Single responsibility: decide whether a proxy/local audit disagreement is a
 * LEAK (the proxy keeps serving a live audit the local ledger does not have)
 * rather than a genuinely busy proxy — and persist WHEN the disagreement was
 * first seen so a pane/plugin restart cannot re-arm the clock forever. It is
 * evidence only: nothing here ever admits a dispatch or releases a lease, so
 * the proxy stays authoritative (AC4).
 *
 * ## The disagreement vs the leak
 *
 * On every audit admission the proxy verdict is compared with the local
 * (observability-only) ledger. The leak SHAPE is exactly the incident's:
 * `proxy.available === false` with `proxy.live > 0` while the local ledger
 * holds `0` live audits. The shape alone is not a leak — a release may still
 * be in flight — so it is only reported once it has persisted for the
 * documented grace window ({@link DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS},
 * overridable through {@link AUDIT_LEAK_GRACE_WINDOW_ENV}).
 *
 * ## Why the clock is persisted
 *
 * Agent panes restart often (a dispatcher tick, a plugin reload, a crash). An
 * in-memory first-seen timestamp would reset on every restart, so a chronic
 * leak would never reach the window and the tier would starve silently. The
 * first-seen timestamp (plus the "announced" bit that makes the enriched entry
 * fire ONCE per episode) therefore lives in a small marker under the machine
 * coordination dir ({@link AUDIT_LEAK_MARKER_FILE}), read beside the ledger:
 *
 *  - a missing/corrupt/ill-formed marker is a FRESH observation, never an
 *    error — the detector must not turn a damaged file into a dispatch
 *    failure;
 *  - a genuinely live proxy audit (a served lease whose expiry is still in
 *    the future) and every agreeing state CLEAR the marker, so recovery ends
 *    the episode and a later leak announces again;
 *  - writes are idempotent and best-effort; a read-only machine dir degrades
 *    to per-process behaviour rather than throwing.
 *
 * ## Fail directions
 *
 * Every unknown is "not a leak": an unreadable proxy read, an unreadable local
 * ledger, an absent lease list and a lease with a future expiry all mean the
 * detector stays silent. It can only ever ADD evidence to a divergence entry
 * that already existed — never suppress a refusal, never weaken fail-closed
 * behaviour (AC4).
 *
 * Layering: imports the lease session-prefix and the audit-lease discipline
 * from `downtime-worker.audit-lease.ts`, the window constants from
 * `downtime-worker.constants.ts` and the divergence vocabulary from
 * `downtime-log-budget.ts` (a pure leaf). It never imports the admission
 * module, so no cycle can form.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { AUDIT_LEASE_SESSION_PREFIX } from './downtime-worker.audit-lease.js';
import {
  DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS,
  resolveAuditLeakGraceWindowMs,
} from './downtime-worker.constants.js';
import type { AuditAvailability } from './downtime-worker.audit-availability.contract.js';
import type {
  AuditBudgetDivergence,
  AuditBudgetLeakEvidence,
  AuditBudgetLocalEvidence,
} from './downtime-log-budget.js';
import { getMachineCoordinationDir } from './machine-coordination.js';

// ── Marker contract ───────────────────────────────────────────────────

/** Marker file name inside the machine coordination dir. */
export const AUDIT_LEAK_MARKER_FILE = 'audit-leak.json';

/** Marker document version (a future shape change bumps it; old bytes read as fresh). */
export const AUDIT_LEAK_MARKER_VERSION = 1;

/**
 * The persisted episode state: when the disagreement was first observed and
 * whether the enriched entry has already been emitted for this episode.
 *
 * `announced` makes the enriched `audit-budget-divergence` entry fire ONCE per
 * episode rather than on every admission, and it survives a restart for the
 * same reason the first-seen time does.
 */
export interface AuditLeakPersisted {
  /** Epoch-ms time the disagreement was FIRST observed in this episode. */
  firstSeenAt: number;
  /** True once the one enriched entry for this episode has been written. */
  announced: boolean;
  /**
   * True once the bounded self-heal (release) OR its escalation has been
   * attempted for this episode (WL-0MX1V0QWV001ZOMY). Optional and written
   * only when true, so a marker from before the self-heal existed reads as
   * "no attempt yet" and keeps its historical byte shape. This bit is what
   * makes the heal IDEMPOTENT: a repeated tick must neither release again nor
   * re-escalate. It is cleared only with the whole marker, once the proxy
   * stops reporting a live audit (recovery ends the episode).
   */
  healAttempted?: boolean;
}

/**
 * One detector observation. `null` from {@link detectAuditLeak} means "no leak
 * shape" (agreeing state, unobservable side, or a genuinely live proxy lease);
 * a non-null observation is always either still accumulating or confirmed.
 */
export interface AuditLeakObservation {
  /** True once the disagreement has persisted for at least the grace window. */
  leaking: boolean;
  /** True only on the FIRST observation that confirms the episode. */
  announce: boolean;
  /** How long the disagreement has persisted (ms, never negative). */
  persistedMs: number;
  /** When the local ledger was observed with zero live audits (epoch ms). */
  observedAt: number;
  /** Live audit count the proxy reported at this observation. */
  proxyLive: number;
  /** Lease ids the proxy served as live (empty when it serves none). */
  leaseIds: string[];
  /** Work-item ids derived from {@link AUDIT_LEASE_SESSION_PREFIX}. */
  itemIds: string[];
  /** The grace window this observation was measured against. */
  graceWindowMs: number;
  /**
   * True when a bounded self-heal/escalation was already attempted for this
   * episode (WL-0MX1V0QWV001ZOMY). A repeated tick must not release again or
   * re-escalate, so the caller skips the heal when this is set.
   */
  healAttempted: boolean;
  /** The marker state this observation implies (the caller persists it). */
  persisted: AuditLeakPersisted;
}

/** Absolute path of the leak marker inside `dir`. */
export function auditLeakMarkerPath(dir: string): string {
  return join(dir, AUDIT_LEAK_MARKER_FILE);
}

// ── Pure predicates ───────────────────────────────────────────────────

/**
 * True when the proxy serves a lease whose expiry is still in the future —
 * a GENUINELY live audit (AC4). Such a lease is never leaked, never released
 * and never admitted past the proxy, so the detector must stay silent.
 *
 * A lease with no usable expiry proves nothing; it is not treated as live
 * (the proxy's own count and the grace window are the evidence), and never as
 * releasable on its own.
 */
function hasGenuinelyLiveLease(proxy: AuditAvailability, now: number): boolean {
  return (proxy.leases ?? []).some(
    (lease) => Number.isFinite(lease.expiresAt) && lease.expiresAt > now,
  );
}

/**
 * True when the two sides show the LEAK SHAPE (AC1): the proxy refuses an
 * audit because it counts a live audit (`available === false`, `live > 0`)
 * while the local ledger holds zero live audits, and the proxy serves no
 * lease whose expiry is still in the future.
 *
 * Both sides must be observable: a failed-closed proxy read has no proxy
 * evidence to compare and an unreadable local ledger has no local evidence, so
 * neither can fabricate a leak.
 */
export function isAuditLeakCandidate(
  proxyVerdict: AuditAvailability | undefined,
  localEvidence: AuditBudgetLocalEvidence | null,
  now: number,
): boolean {
  if (proxyVerdict === undefined || localEvidence === null) return false;
  if (proxyVerdict.available) return false;
  if (!(proxyVerdict.live > 0)) return false;
  if (localEvidence.live !== 0) return false;
  return !hasGenuinelyLiveLease(proxyVerdict, now);
}

/**
 * Derive the work-item ids from the lease ids the proxy served, using the
 * `herdr-audit-<itemId>` session discipline. Ids that do not follow it (an
 * open vocabulary on the proxy side) yield nothing; duplicates collapse.
 */
export function auditLeakItemIds(leaseIds: readonly string[]): string[] {
  const itemIds = new Set<string>();
  for (const leaseId of leaseIds) {
    if (!leaseId.startsWith(AUDIT_LEASE_SESSION_PREFIX)) continue;
    const itemId = leaseId.slice(AUDIT_LEASE_SESSION_PREFIX.length).trim();
    if (itemId.length > 0) itemIds.add(itemId);
  }
  return [...itemIds];
}

/** Collect the lease ids a proxy payload serves (non-empty strings only). */
function servedLeaseIds(proxy: AuditAvailability): string[] {
  return (proxy.leases ?? [])
    .map((lease) => lease.id)
    .filter((id): id is string => typeof id === 'string' && id.trim().length > 0);
}

// ── The pure detector ─────────────────────────────────────────────────

/**
 * Decide whether the current proxy/local state is a LEAK, given the persisted
 * episode state and the injected clock (AC1).
 *
 * Pure: no I/O, no admission answer, no lease release. Returns `null` when the
 * state is not the leak shape (see {@link isAuditLeakCandidate}) — including a
 * genuinely live lease — and otherwise the observation, whose `leaking` turns
 * true exactly when `now - firstSeenAt >= graceWindowMs`.
 *
 * A persisted `firstSeenAt` in the future (clock skew, a corrupted marker) is
 * treated as a FRESH observation at `now`, so a broken clock can neither
 * confirm a leak instantly nor wedge the window.
 */
export function detectAuditLeak(
  proxyVerdict: AuditAvailability | undefined,
  localEvidence: AuditBudgetLocalEvidence | null,
  persisted: AuditLeakPersisted | null,
  now: number,
  graceWindowMs: number = DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS,
): AuditLeakObservation | null {
  if (!isAuditLeakCandidate(proxyVerdict, localEvidence, now)) return null;
  // Narrowed by the candidate predicate above.
  const proxy = proxyVerdict as AuditAvailability;

  const usableFirstSeen =
    persisted !== null &&
    Number.isFinite(persisted.firstSeenAt) &&
    persisted.firstSeenAt > 0 &&
    persisted.firstSeenAt <= now;
  const firstSeenAt = usableFirstSeen ? persisted.firstSeenAt : now;
  const previouslyAnnounced = usableFirstSeen && persisted.announced === true;
  // Only a usable episode clock can carry a prior heal attempt; a reset clock
  // (future/corrupt first-seen) starts a fresh episode with no attempt.
  const healAttempted = usableFirstSeen && persisted.healAttempted === true;
  const persistedMs = Math.max(0, now - firstSeenAt);
  const leaking = persistedMs >= graceWindowMs;
  const leaseIds = servedLeaseIds(proxy);

  return {
    leaking,
    announce: leaking && !previouslyAnnounced,
    persistedMs,
    observedAt: now,
    proxyLive: proxy.live,
    leaseIds,
    itemIds: auditLeakItemIds(leaseIds),
    graceWindowMs,
    healAttempted,
    persisted: {
      firstSeenAt,
      announced: previouslyAnnounced || leaking,
      ...(healAttempted ? { healAttempted: true } : {}),
    },
  };
}

// ── Fail-safe marker I/O ──────────────────────────────────────────────

/**
 * Read the persisted episode state. `null` for a missing, unreadable, corrupt
 * or ill-formed marker — a fresh observation, never an error (the detector
 * must not turn a damaged file into a dispatch failure).
 */
export function readAuditLeakMarker(dir: string | null): AuditLeakPersisted | null {
  if (dir === null) return null;
  try {
    const path = auditLeakMarkerPath(dir);
    if (!existsSync(path)) return null;
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const candidate = parsed as {
      version?: unknown;
      firstSeenAt?: unknown;
      announced?: unknown;
      healAttempted?: unknown;
    };
    if (candidate.version !== undefined && candidate.version !== AUDIT_LEAK_MARKER_VERSION) {
      return null;
    }
    const firstSeenAt = candidate.firstSeenAt;
    if (typeof firstSeenAt !== 'number' || !Number.isFinite(firstSeenAt) || firstSeenAt <= 0) {
      return null;
    }
    return {
      firstSeenAt,
      announced: candidate.announced === true,
      // Written only when true, so the historical marker shape is unchanged
      // for an episode that has not healed/escalated yet.
      ...(candidate.healAttempted === true ? { healAttempted: true } : {}),
    };
  } catch {
    return null;
  }
}

/**
 * Write the episode state (creating the machine dir when absent). Idempotent
 * and best-effort: a failure (read-only dir, missing parent) returns `false`
 * and leaves the detector on per-process behaviour rather than throwing.
 */
export function writeAuditLeakMarker(dir: string | null, persisted: AuditLeakPersisted): boolean {
  if (dir === null) return false;
  try {
    mkdirSync(dir, { recursive: true });
    const path = auditLeakMarkerPath(dir);
    const tmp = `${path}.tmp`;
    writeFileSync(
      tmp,
      `${JSON.stringify({ version: AUDIT_LEAK_MARKER_VERSION, ...persisted })}\n`,
      'utf8',
    );
    renameSync(tmp, path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove the marker (recovery, or "this is not a leak"). No-op when absent;
 * never throws.
 */
export function clearAuditLeakMarker(dir: string | null): void {
  if (dir === null) return;
  try {
    rmSync(auditLeakMarkerPath(dir), { force: true });
  } catch {
    // Best-effort: a failed clear only delays recovery's evidence reset.
  }
}

// ── Stateful wrapper ──────────────────────────────────────────────────

/**
 * Observe one admission's proxy/local state, keeping the persisted episode
 * clock in sync (AC1's restart-proofing).
 *
 * `dir` is the machine coordination dir (`undefined` falls back to the
 * resolver, `null` means unresolvable and skips persistence). Returns `null`
 * when there is nothing to report — a genuinely live audit, an agreeing state,
 * or an unobservable side — and CLEARS the marker in that case, so recovery
 * ends the episode. A confirmed leak advances the marker's `announced` bit, so
 * the enriched entry is written once per episode.
 */
export function observeAuditLeak(
  dir: string | null | undefined,
  proxyVerdict: AuditAvailability | undefined,
  localEvidence: AuditBudgetLocalEvidence | null,
  now: number,
  graceWindowMs: number = resolveAuditLeakGraceWindowMs(),
): AuditLeakObservation | null {
  const resolvedDir = dir === undefined ? getMachineCoordinationDir() : dir;
  if (!isAuditLeakCandidate(proxyVerdict, localEvidence, now)) {
    clearAuditLeakMarker(resolvedDir);
    return null;
  }
  const persisted = readAuditLeakMarker(resolvedDir);
  const observation = detectAuditLeak(proxyVerdict, localEvidence, persisted, now, graceWindowMs);
  if (observation === null) {
    // Defensive: the candidate predicate already held, so this is unreachable
    // unless the implementation drifts — clear rather than keep stale state.
    clearAuditLeakMarker(resolvedDir);
    return null;
  }
  if (
    persisted === null ||
    persisted.firstSeenAt !== observation.persisted.firstSeenAt ||
    persisted.announced !== observation.persisted.announced ||
    (persisted.healAttempted === true) !== (observation.persisted.healAttempted === true)
  ) {
    writeAuditLeakMarker(resolvedDir, observation.persisted);
  }
  return observation;
}

/**
 * Record that the bounded self-heal (release) OR its escalation was attempted
 * for this episode (WL-0MX1V0QWV001ZOMY). Idempotent and best-effort: the
 * `healAttempted` bit persists so a repeated tick neither releases the same
 * stale lease again nor re-escalates. The whole marker — and therefore this
 * bit — is cleared only when the proxy stops reporting a live audit.
 */
export function markAuditLeakHealAttempt(
  dir: string | null,
  observation: AuditLeakObservation,
): boolean {
  return writeAuditLeakMarker(dir, {
    firstSeenAt: observation.persisted.firstSeenAt,
    announced: observation.persisted.announced,
    healAttempted: true,
  });
}

// ── Divergence evidence ───────────────────────────────────────────────

/**
 * True when the caller should write the audit-budget decision entry for this
 * admission:
 *
 *  - no leak shape (`leak === null`) ⇒ the existing per-admission divergence
 *    logging, unchanged;
 *  - still accumulating (`!leaking`) ⇒ the same existing entry, with no leak
 *    claim yet (a genuinely busy proxy looks like this);
 *  - confirmed ⇒ ONLY on the first observation of the episode, so the enriched
 *    entry is written once rather than per admission.
 */
export function shouldEmitAuditLeakEntry(leak: AuditLeakObservation | null): boolean {
  return leak === null || !leak.leaking || leak.announce;
}

/**
 * Build the additive `leak` evidence for a confirmed observation.
 *
 * The divergence's own `proxy`/`local` fields are untouched, so a reader that
 * predates the field still sees the shape it always did.
 */
export function auditLeakEvidence(observation: AuditLeakObservation): AuditBudgetLeakEvidence {
  return {
    proxyLive: observation.proxyLive,
    localObservedAt: observation.observedAt,
    leaseIds: [...observation.leaseIds],
    itemIds: [...observation.itemIds],
    persistedMs: observation.persistedMs,
    graceWindowMs: observation.graceWindowMs,
  };
}

/**
 * Attach the leak evidence to a divergence entry. With a `null` (or still
 * accumulating) observation the divergence is returned unchanged, so a
 * pre-window admission emits exactly today's entry and only a CONFIRMED leak
 * adds evidence.
 */
export function withAuditLeakEvidence(
  divergence: AuditBudgetDivergence,
  observation: AuditLeakObservation | null,
): AuditBudgetDivergence {
  if (observation === null || !observation.leaking) return divergence;
  return { ...divergence, leak: auditLeakEvidence(observation) };
}
