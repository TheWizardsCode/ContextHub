/**
 * packages/herdr/src/downtime-watchdog.remediation.ts — bounded,
 * allow-listed self-heal for the machine-level downtime-dispatch watchdog
 * (WL-0MXZCT5SA005EBU1, child of WL-0MXYMK2K1005ONZC).
 *
 * The remediation surface is deliberately tiny: the ONLY allow-listed
 * remediation mutation is the fair-share cursor charge for a
 * `root-starvation` verdict (`writeCursor` → `advanceRoot` under the existing
 * coordination lock). Every other fault class is report-only. No code path
 * here closes/kills/restarts a pane, server or leader, writes a work item,
 * claim, assignee, `needsProducerReview` flag or budget ledger entry, or
 * performs any git/worktree/stash operation.
 *
 * Bounds and gates (parent design §3):
 *  - `--dry-run` is the default; remediation only runs when explicitly
 *    enabled (`dryRun: false`).
 *  - Global kill switch: the presence of `<coordinationDir>/watchdog-disabled`
 *    (mirroring the `.herdr-downtime-disabled` convention) skips remediation.
 *  - Per-root allow list: a root must be explicitly listed; an empty list
 *    allows nothing (fail-closed).
 *  - At most one action per (fault class, root) per hour, with a per-episode
 *    suppression window.
 *  - Two consecutive unsuccessful actions on the same (fault class, root)
 *    stop remediation and record an escalation marker for the escalation
 *    slice.
 *  - Fail-closed on any precondition failure (lock contention, unreadable
 *    state, insufficient decision history): report, do not act.
 *
 * State is persisted in `<coordinationDir>/watchdog-state.json` and the
 * bounded audit trail in `<coordinationDir>/watchdog.log` through the
 * injected `WatchdogDeps` bookkeeping seams (`writeState`, `appendLog`).
 * This module imports no filesystem, subprocess or network primitive
 * directly — the safety scan in `downtime-watchdog.safety.test.ts` enforces
 * that.
 */

import { join } from 'node:path';

import type { WatchdogDeps, WatchdogMutationSeam } from './downtime-watchdog.deps.js';
import type {
  WatchdogEscalationEpisodeState,
  WatchdogEscalationState,
  WatchdogFaultClass,
  WatchdogVerdict,
} from './downtime-watchdog.types.js';
import { WATCHDOG_STARVATION_MIN_ROWS } from './downtime-watchdog.types.js';

// ── File names and bounds ──────────────────────────────────────────────

/** Watchdog state file inside the coordination directory. */
export const WATCHDOG_STATE_FILE_NAME = 'watchdog-state.json';
/** Bounded watchdog audit log inside the coordination directory. */
export const WATCHDOG_LOG_FILE_NAME = 'watchdog.log';
/** Global kill-switch marker inside the coordination directory. */
export const WATCHDOG_DISABLED_MARKER_FILE_NAME = 'watchdog-disabled';
/** State schema version. */
export const WATCHDOG_STATE_VERSION = 1;
/** At most one action per (fault class, root) per hour. */
export const WATCHDOG_ACTION_RATE_LIMIT_MS = 60 * 60 * 1000;
/** Two consecutive unsuccessful actions stop remediation and escalate. */
export const WATCHDOG_MAX_CONSECUTIVE_UNSUCCESSFUL = 2;
/** Bounded watchdog log: the production append seam keeps the last N lines. */
export const WATCHDOG_LOG_MAX_LINES = 500;

// ── Allow-list keyed by fault class ────────────────────────────────────

/** One allow-listed remediation entry. */
export interface WatchdogRemediationEntry {
  faultClass: WatchdogFaultClass;
  /** The single mutation seam this fault class may use. */
  mutationSeam: WatchdogMutationSeam;
  description: string;
}

/**
 * The remediation allow-list keyed by fault class. Initially exactly one
 * entry: `root-starvation` → charge the stuck root's fair-share cursor.
 * Every other fault class is report-only.
 */
export const WATCHDOG_REMEDIATION_ALLOWLIST: Partial<
  Record<WatchdogFaultClass, WatchdogRemediationEntry>
> = {
  'root-starvation': {
    faultClass: 'root-starvation',
    mutationSeam: 'writeCursor',
    description:
      'charge the stuck root fair-share cursor via advanceRoot under the coordination lock',
  },
};

/** Look up the allow-listed remediation for a fault class (null = report-only). */
export function remediationForFaultClass(
  faultClass: WatchdogFaultClass,
): WatchdogRemediationEntry | null {
  return WATCHDOG_REMEDIATION_ALLOWLIST[faultClass] ?? null;
}

// ── State vocabulary ───────────────────────────────────────────────────

/** Outcome of one attempted remediation action. */
export type WatchdogRemediationActionOutcome = 'applied' | 'lock-contended' | 'failed';

/** One fault episode for a (fault class, root) pair. */
export interface WatchdogRemediationEpisodeState {
  id: string;
  faultClass: WatchdogFaultClass;
  root: string;
  startedAt: string;
  lastSeenAt: string;
  active: boolean;
  endedAt?: string;
  actionsAttempted: number;
  consecutiveUnsuccessful: number;
  escalated: boolean;
  lastActionAt?: string;
  lastActionOutcome?: WatchdogRemediationActionOutcome;
  suppressedUntil?: string;
}

/** Last action record for a (fault class, root) pair. */
export interface WatchdogRemediationActionRecord {
  at: string;
  faultClass: WatchdogFaultClass;
  root: string;
  episodeId: string;
  outcome: WatchdogRemediationActionOutcome;
  ok: boolean;
  lockAcquired: boolean;
}

/** Persisted watchdog remediation state (`watchdog-state.json`). */
export interface WatchdogRemediationState {
  version: 1;
  /** Episodes keyed by `${faultClass}|${root}`. */
  episodes: Record<string, WatchdogRemediationEpisodeState>;
  /** Last action per (fault class, root), keyed the same way. */
  lastActionByKey: Record<string, WatchdogRemediationActionRecord>;
  /** Escalation markers recorded for the escalation slice. */
  lastEscalationByClass: Record<
    string,
    { at: string; episodeId: string; root: string }
  >;
  /**
   * Discord escalation bookkeeping (WL-0MXZCT7360028Q2J), persisted in the
   * same state file so episodes and reminders survive across runs. Absent in
   * state files written before the escalation slice; defaults to empty.
   */
  escalation: WatchdogEscalationState;
}

/** Why a remediation evaluation did or did not act. */
export type WatchdogRemediationReason =
  | 'applied'
  | 'lock-contended'
  | 'failed'
  | 'dry-run'
  | 'kill-switch'
  | 'root-not-allowed'
  | 'no-allowlisted-remediation'
  | 'insufficient-decision-history'
  | 'unreadable-state'
  | 'rate-limited'
  | 'suppressed'
  | 'escalated'
  | 'no-coordination-dir';

/** The remediation outcome attached to one watchdog run. */
export interface WatchdogRemediationOutcome {
  faultClass: WatchdogFaultClass;
  root: string | null;
  episodeId: string | null;
  reason: WatchdogRemediationReason;
  detail: string;
  /** True when the allow-listed mutation seam was called. */
  attempted: boolean;
  /** True when the cursor charge took effect (`ok && lockAcquired`). */
  applied: boolean;
  /** True when this evaluation recorded the two-strike escalation. */
  escalated: boolean;
  lockAcquired: boolean | null;
  mutationSeam: WatchdogMutationSeam | null;
  statePersisted: boolean;
  logAppended: boolean;
}

/** Options for one remediation evaluation. */
export interface WatchdogRemediationOptions {
  /** Coordination directory (state, log, marker and cursor live here). */
  coordinationDir: string | null;
  /** Frozen evaluation instant (ISO-8601). */
  now: string;
  /** Default true: report only, never mutate. */
  dryRun?: boolean;
  /** Per-root allow list; empty allows nothing (fail-closed). */
  allowedRoots?: readonly string[];
}

// ── State parsing / validation ─────────────────────────────────────────

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function createEmptyWatchdogState(): WatchdogRemediationState {
  return {
    version: WATCHDOG_STATE_VERSION,
    episodes: {},
    lastActionByKey: {},
    lastEscalationByClass: {},
    escalation: { episodes: {}, activeKey: null },
  };
}

function isValidEscalationEpisode(value: unknown): value is WatchdogEscalationEpisodeState {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.faultClass === 'string' &&
    (value.root === null || typeof value.root === 'string') &&
    typeof value.openedAt === 'string' &&
    typeof value.active === 'boolean' &&
    typeof value.reminderCount === 'number' &&
    (value.lastNotifiedAt === undefined || typeof value.lastNotifiedAt === 'string') &&
    (value.recoveredAt === undefined || typeof value.recoveredAt === 'string') &&
    (value.closedAt === undefined || typeof value.closedAt === 'string')
  );
}

function isValidEpisode(value: unknown): value is WatchdogRemediationEpisodeState {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.id === 'string' &&
    value.id.length > 0 &&
    typeof value.faultClass === 'string' &&
    typeof value.root === 'string' &&
    typeof value.startedAt === 'string' &&
    typeof value.lastSeenAt === 'string' &&
    typeof value.active === 'boolean' &&
    typeof value.actionsAttempted === 'number' &&
    typeof value.consecutiveUnsuccessful === 'number' &&
    typeof value.escalated === 'boolean'
  );
}

function isValidActionRecord(value: unknown): value is WatchdogRemediationActionRecord {
  if (!isPlainObject(value)) return false;
  return (
    typeof value.at === 'string' &&
    typeof value.faultClass === 'string' &&
    typeof value.root === 'string' &&
    typeof value.episodeId === 'string' &&
    (value.outcome === 'applied' ||
      value.outcome === 'lock-contended' ||
      value.outcome === 'failed') &&
    typeof value.ok === 'boolean' &&
    typeof value.lockAcquired === 'boolean'
  );
}

/**
 * Parse persisted state. Returns `null` when the payload is unreadable or
 * malformed — the caller fails closed (reports, does not act).
 */
export function parseWatchdogRemediationState(
  raw: string,
): WatchdogRemediationState | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (parsed.version !== WATCHDOG_STATE_VERSION) return null;
  if (!isPlainObject(parsed.episodes)) return null;
  if (!isPlainObject(parsed.lastActionByKey)) return null;

  const episodes: Record<string, WatchdogRemediationEpisodeState> = {};
  for (const [key, value] of Object.entries(parsed.episodes)) {
    if (!isValidEpisode(value)) return null;
    episodes[key] = value;
  }
  const lastActionByKey: Record<string, WatchdogRemediationActionRecord> = {};
  for (const [key, value] of Object.entries(parsed.lastActionByKey)) {
    if (!isValidActionRecord(value)) return null;
    lastActionByKey[key] = value;
  }
  const lastEscalationByClass: Record<
    string,
    { at: string; episodeId: string; root: string }
  > = {};
  if (isPlainObject(parsed.lastEscalationByClass)) {
    for (const [key, value] of Object.entries(parsed.lastEscalationByClass)) {
      if (
        isPlainObject(value) &&
        typeof value.at === 'string' &&
        typeof value.episodeId === 'string' &&
        typeof value.root === 'string'
      ) {
        lastEscalationByClass[key] = {
          at: value.at,
          episodeId: value.episodeId,
          root: value.root,
        };
      }
    }
  }
  // Escalation bookkeeping is optional for state files written before the
  // escalation slice; when present it must be well-formed.
  let escalation: WatchdogEscalationState = { episodes: {}, activeKey: null };
  if (parsed.escalation !== undefined) {
    if (!isPlainObject(parsed.escalation)) return null;
    if (!isPlainObject(parsed.escalation.episodes)) return null;
    const activeKey = parsed.escalation.activeKey;
    if (activeKey !== null && typeof activeKey !== 'string') return null;
    const escalationEpisodes: Record<string, WatchdogEscalationEpisodeState> = {};
    for (const [key, value] of Object.entries(parsed.escalation.episodes)) {
      if (!isValidEscalationEpisode(value)) return null;
      escalationEpisodes[key] = value;
    }
    escalation = { episodes: escalationEpisodes, activeKey };
  }
  return {
    version: WATCHDOG_STATE_VERSION,
    episodes,
    lastActionByKey,
    lastEscalationByClass,
    escalation,
  };
}

// ── Helpers ────────────────────────────────────────────────────────────

function episodeKey(faultClass: WatchdogFaultClass, root: string): string {
  return `${faultClass}|${root}`;
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function formatLogLine(outcome: WatchdogRemediationOutcome): string {
  return [
    outcome.reason,
    `faultClass=${outcome.faultClass}`,
    `root=${outcome.root ?? '-'}`,
    `episode=${outcome.episodeId ?? '-'}`,
    `attempted=${String(outcome.attempted)}`,
    `applied=${String(outcome.applied)}`,
    `escalated=${String(outcome.escalated)}`,
    `lockAcquired=${outcome.lockAcquired === null ? '-' : String(outcome.lockAcquired)}`,
    `detail=${oneLine(outcome.detail)}`,
  ].join(' ');
}

function closeInactiveEpisodes(
  state: WatchdogRemediationState,
  now: string,
  keepKey: string | null,
): boolean {
  let changed = false;
  for (const [key, episode] of Object.entries(state.episodes)) {
    if (episode.active && key !== keepKey) {
      episode.active = false;
      episode.endedAt = now;
      changed = true;
    }
  }
  return changed;
}

// ── Remediation ────────────────────────────────────────────────────────

/**
 * Evaluate and (when explicitly enabled) apply the allow-listed remediation
 * for one classified verdict. Never throws on unreadable state or a failed
 * mutation: every outcome is reported in the returned structure.
 */
export async function remediateWatchdogVerdict(
  deps: WatchdogDeps,
  verdict: WatchdogVerdict,
  options: WatchdogRemediationOptions,
): Promise<WatchdogRemediationOutcome> {
  const nowMs = Date.parse(options.now);
  const now = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : options.now;
  const dryRun = options.dryRun !== false;
  const allowedRoots = new Set(
    (options.allowedRoots ?? []).filter((root) => root.length > 0),
  );
  const coordinationDir = options.coordinationDir;
  const statePath =
    coordinationDir !== null && coordinationDir.length > 0
      ? join(coordinationDir, WATCHDOG_STATE_FILE_NAME)
      : null;
  const logPath =
    coordinationDir !== null && coordinationDir.length > 0
      ? join(coordinationDir, WATCHDOG_LOG_FILE_NAME)
      : null;

  const base: WatchdogRemediationOutcome = {
    faultClass: verdict.faultClass,
    root: null,
    episodeId: null,
    reason: 'no-allowlisted-remediation',
    detail: '',
    attempted: false,
    applied: false,
    escalated: false,
    lockAcquired: null,
    mutationSeam: null,
    statePersisted: false,
    logAppended: false,
  };

  const finish = async (
    outcome: WatchdogRemediationOutcome,
    stateToPersist?: WatchdogRemediationState | null,
  ): Promise<WatchdogRemediationOutcome> => {
    if (stateToPersist !== undefined && stateToPersist !== null && statePath !== null) {
      outcome.statePersisted = await deps.writeState(
        statePath,
        JSON.stringify(stateToPersist, null, 2),
      );
    }
    if (!dryRun && logPath !== null) {
      outcome.logAppended = await deps.appendLog(logPath, formatLogLine(outcome));
    }
    return outcome;
  };

  if (coordinationDir === null || coordinationDir.length === 0) {
    return {
      ...base,
      reason: 'no-coordination-dir',
      detail: 'coordination directory could not be resolved; remediation skipped',
    };
  }

  // Global kill switch: marker presence gates remediation (diagnosis still runs).
  let marker: string | null;
  try {
    marker = await deps.readState(join(coordinationDir, WATCHDOG_DISABLED_MARKER_FILE_NAME));
  } catch {
    return finish({
      ...base,
      reason: 'unreadable-state',
      detail: 'kill-switch marker could not be read; remediation skipped (fail-closed)',
    });
  }
  if (marker !== null) {
    return finish({
      ...base,
      reason: 'kill-switch',
      detail: `global kill switch present (${WATCHDOG_DISABLED_MARKER_FILE_NAME})`,
    });
  }

  // Dry-run is the default: report only, no state read/write and no mutation.
  if (dryRun) {
    return {
      ...base,
      reason: 'dry-run',
      detail: 'dry-run is the default; remediation not attempted',
    };
  }

  // Read persisted state (missing = fresh state; malformed = fail-closed).
  let rawState: string | null;
  try {
    rawState = await deps.readState(statePath as string);
  } catch {
    return finish({
      ...base,
      reason: 'unreadable-state',
      detail: 'watchdog state could not be read; remediation skipped (fail-closed)',
    });
  }
  let state: WatchdogRemediationState;
  if (rawState === null) {
    state = createEmptyWatchdogState();
  } else {
    const parsed = parseWatchdogRemediationState(rawState);
    if (parsed === null) {
      return finish({
        ...base,
        reason: 'unreadable-state',
        detail: 'watchdog state is unreadable or malformed; remediation skipped (fail-closed)',
      });
    }
    state = parsed;
  }

  const entry = remediationForFaultClass(verdict.faultClass);
  const root = verdict.evidence.stuckRoot ?? null;
  const currentKey =
    entry !== null && verdict.stall && root !== null && root.length > 0
      ? episodeKey(verdict.faultClass, root)
      : null;

  // A different verdict closes any active episode that no longer matches.
  const closedChanged = closeInactiveEpisodes(state, now, currentKey);

  if (entry === null || !verdict.stall) {
    return finish(
      {
        ...base,
        reason: 'no-allowlisted-remediation',
        detail: `no allow-listed remediation for fault class ${verdict.faultClass}`,
      },
      closedChanged ? state : null,
    );
  }

  if (root === null || root.length === 0) {
    return finish(
      {
        ...base,
        reason: 'insufficient-decision-history',
        detail: 'root-starvation verdict carries no stuckRoot; remediation skipped (fail-closed)',
      },
      closedChanged ? state : null,
    );
  }

  const rootOutcomeBase: WatchdogRemediationOutcome = {
    ...base,
    root,
    mutationSeam: entry.mutationSeam,
  };

  if (!allowedRoots.has(root)) {
    return finish(
      {
        ...rootOutcomeBase,
        reason: 'root-not-allowed',
        detail: 'stuck root is not on the per-root allow list; remediation skipped',
      },
      closedChanged ? state : null,
    );
  }

  const evidence = verdict.evidence;
  const historyOk =
    evidence.decisionWindowRowCount >= WATCHDOG_STARVATION_MIN_ROWS &&
    (evidence.dominantReasonCount ?? 0) >= WATCHDOG_STARVATION_MIN_ROWS &&
    (evidence.dominantSelectedRootCount ?? 0) >= WATCHDOG_STARVATION_MIN_ROWS &&
    evidence.stuckRoot === root;
  if (!historyOk) {
    return finish(
      {
        ...rootOutcomeBase,
        reason: 'insufficient-decision-history',
        detail:
          'decision history is insufficient to confirm root-starvation; remediation skipped (fail-closed)',
      },
      closedChanged ? state : null,
    );
  }

  const key = currentKey as string;
  let episode: WatchdogRemediationEpisodeState | undefined = state.episodes[key];
  if (episode !== undefined && !episode.active) episode = undefined;

  if (episode !== undefined && episode.escalated) {
    return finish(
      {
        ...rootOutcomeBase,
        episodeId: episode.id,
        reason: 'escalated',
        detail: 'two consecutive unsuccessful actions already recorded; remediation stopped',
      },
      closedChanged ? state : null,
    );
  }

  let stateDirty = closedChanged;

  // If a previously APPLIED action's suppression window has elapsed and the
  // same fault is still present, that action did not resolve the stall.
  if (
    episode !== undefined &&
    episode.lastActionOutcome === 'applied' &&
    episode.lastActionAt !== undefined &&
    nowMs - Date.parse(episode.lastActionAt) >= WATCHDOG_ACTION_RATE_LIMIT_MS
  ) {
    episode.consecutiveUnsuccessful += 1;
    episode.lastActionOutcome = 'failed';
    stateDirty = true;
    if (episode.consecutiveUnsuccessful >= WATCHDOG_MAX_CONSECUTIVE_UNSUCCESSFUL) {
      episode.escalated = true;
      state.lastEscalationByClass[verdict.faultClass] = {
        at: now,
        episodeId: episode.id,
        root,
      };
      return finish(
        {
          ...rootOutcomeBase,
          episodeId: episode.id,
          reason: 'escalated',
          detail:
            'two consecutive unsuccessful actions on this (fault class, root); remediation stopped and escalation recorded',
          escalated: true,
        },
        state,
      );
    }
  }

  // Rate limit: at most one action per (fault class, root) per hour.
  const lastAction: WatchdogRemediationActionRecord | undefined = state.lastActionByKey[key];
  if (
    lastAction !== undefined &&
    nowMs - Date.parse(lastAction.at) < WATCHDOG_ACTION_RATE_LIMIT_MS
  ) {
    return finish(
      {
        ...rootOutcomeBase,
        episodeId: episode?.id ?? lastAction.episodeId,
        reason: 'rate-limited',
        detail: 'an action for this (fault class, root) already ran within the last hour',
      },
      stateDirty ? state : null,
    );
  }

  // Per-episode suppression window.
  if (
    episode !== undefined &&
    episode.suppressedUntil !== undefined &&
    nowMs < Date.parse(episode.suppressedUntil)
  ) {
    return finish(
      {
        ...rootOutcomeBase,
        episodeId: episode.id,
        reason: 'suppressed',
        detail: 'episode suppression window is still active',
      },
      stateDirty ? state : null,
    );
  }

  // ── The single allow-listed remediation action ──────────────────────
  if (episode === undefined) {
    episode = {
      id: `${verdict.faultClass}:${root}:${now}`,
      faultClass: verdict.faultClass,
      root,
      startedAt: now,
      lastSeenAt: now,
      active: true,
      actionsAttempted: 0,
      consecutiveUnsuccessful: 0,
      escalated: false,
    };
    state.episodes[key] = episode;
  }
  episode.lastSeenAt = now;

  let result: { ok: boolean; lockAcquired: boolean };
  try {
    result = await deps.writeCursor({ coordinationDir, root, now });
  } catch {
    result = { ok: false, lockAcquired: false };
  }
  const success = result.ok && result.lockAcquired;
  const actionOutcome: WatchdogRemediationActionOutcome = success
    ? 'applied'
    : !result.lockAcquired
      ? 'lock-contended'
      : 'failed';

  episode.actionsAttempted += 1;
  episode.lastActionAt = now;
  episode.lastActionOutcome = actionOutcome;
  episode.suppressedUntil = new Date(nowMs + WATCHDOG_ACTION_RATE_LIMIT_MS).toISOString();
  if (!success) episode.consecutiveUnsuccessful += 1;

  let escalated = false;
  if (episode.consecutiveUnsuccessful >= WATCHDOG_MAX_CONSECUTIVE_UNSUCCESSFUL) {
    episode.escalated = true;
    escalated = true;
    state.lastEscalationByClass[verdict.faultClass] = {
      at: now,
      episodeId: episode.id,
      root,
    };
  }

  state.lastActionByKey[key] = {
    at: now,
    faultClass: verdict.faultClass,
    root,
    episodeId: episode.id,
    outcome: actionOutcome,
    ok: result.ok,
    lockAcquired: result.lockAcquired,
  };

  const detail = success
    ? `charged fair-share cursor for ${root} under the coordination lock`
    : actionOutcome === 'lock-contended'
      ? 'coordination lock contended; cursor unchanged (fail-closed)'
      : 'cursor charge failed; cursor unchanged (fail-closed)';

  return finish(
    {
      ...rootOutcomeBase,
      episodeId: episode.id,
      reason: actionOutcome,
      detail,
      attempted: true,
      applied: success,
      escalated,
      lockAcquired: result.lockAcquired,
    },
    state,
  );
}
