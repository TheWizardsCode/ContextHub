/**
 * packages/herdr/src/host-dispatch-budget.remote.ts — remote-session exclusion
 * for the host dispatch budget (WL-0MY7IEXX50099YJB).
 *
 * A dispatch session that is currently on a remote model no longer consumes
 * local model capacity, so it must stop counting against its kind's host
 * budget cap. The budget counts dispatches from the ledger plus live dispatch
 * panes, so the exclusion is applied to BOTH halves.
 *
 * ## Detection (current route, re-read every time)
 *
 * The observed route comes from the bounded route log
 * (`<root>/.worklog/local-route.log`, see `downtime-worker.route-outcome.ts`):
 * a live dispatch session is remote when the tail of its classifiable
 * responses (`local` or `remote:<provider>`, `isRemoteRoute`) is at least
 * `REMOTE_SESSION_CONFIRMATION_RESPONSES` consecutive remote responses
 * ({@link classifySessionRoute}). A session whose latest classifiable response
 * is `local` counts as active again — even when it has earlier remote responses
 * — and a single transient fallback mid-turn never releases its slot.
 * `refused` lines and deferred attempts (no `route`) are not responses and are
 * ignored. No classifiable response, an unreadable log or a malformed line is
 * UNKNOWN and counts as active (fail-open).
 *
 * ## Persistence is a hint, never an authority
 *
 * The marker file in the machine coordination dir
 * (`dispatch-budget-remote-sessions.json`) records the currently-classified
 * remote sessions for diagnostics and as a candidate index when pane liveness
 * is UNKNOWN. Every read re-validates any persisted entry against the route
 * log: a session that has returned to `local`, a closed pane or an unreadable
 * route log clears the mark and re-counts. An unreadable/corrupt marker file
 * therefore never excludes a session. Release paths (pane close, ledger
 * release/reap/sweep) prune the marker too.
 *
 * ## Fail-open
 *
 * A corrupt/unreadable marker file yields no hints and a missing/unreadable
 * route log yields no remote classification, so every session counts as
 * active. A failed marker write leaves the in-memory state effective for this
 * read only. Excluding a session can therefore never be caused by an unknown
 * read.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { withCoordLock } from './coordination.js';
import {
  ensureMachineCoordinationDir,
  getMachineCoordinationDir,
} from './machine-coordination.js';
import {
  classifySessionRoute,
  readLocalRouteLogEntriesSync,
} from './downtime-worker.route-outcome.js';
import type { HostBudgetEntry, HostBudgetLivePane } from './host-dispatch-budget.js';

/** Marker file name inside the machine coordination dir. */
export const HOST_BUDGET_REMOTE_SESSIONS_FILE = 'dispatch-budget-remote-sessions.json';

/** Marker document schema version written by this module. */
export const HOST_BUDGET_REMOTE_SESSIONS_VERSION = 1;

/** One session observed on a remote route (the persisted mark). */
export interface HostBudgetRemoteSession {
  sessionId: string;
  /** Confirmed pane id when known — the join key to the ledger entry. */
  paneId?: string;
  /** Worklog root whose route log evidenced the remote route. */
  root?: string;
  /** Observed route (`remote:<provider>`), diagnostics only. */
  route?: string;
  /** When the mark was first observed (ISO-8601). */
  markedAt: string;
}

/** In-memory view of the persisted marks used by the counting rule. */
export interface HostBudgetRemoteState {
  marks: readonly HostBudgetRemoteSession[];
  /** Marked pane ids (ledger entry and pane join key). */
  paneIds: ReadonlySet<string>;
  /** Marked pi session ids. */
  sessionIds: ReadonlySet<string>;
}

/** Absolute marker-file path inside `dir`. */
export function remoteSessionsPath(dir: string): string {
  return path.join(dir, HOST_BUDGET_REMOTE_SESSIONS_FILE);
}

/** Build the exclusion state from a mark list. */
export function stateFromRemoteMarks(
  marks: readonly HostBudgetRemoteSession[],
): HostBudgetRemoteState {
  const paneIds = new Set<string>();
  const sessionIds = new Set<string>();
  for (const mark of marks) {
    if (typeof mark.paneId === 'string' && mark.paneId !== '') paneIds.add(mark.paneId);
    if (typeof mark.sessionId === 'string' && mark.sessionId !== '') {
      sessionIds.add(mark.sessionId);
    }
  }
  return { marks, paneIds, sessionIds };
}

/** No marks (also the fail-open result on an unreadable marker file). */
export function emptyRemoteState(): HostBudgetRemoteState {
  return stateFromRemoteMarks([]);
}

/**
 * Tolerant read of the marker file. Missing, empty, corrupt or structurally
 * invalid content yields `[]` — fail-open, so an unreadable file never excludes
 * a session from the count.
 */
export function readRemoteSessionMarks(dir: string | null): HostBudgetRemoteSession[] {
  if (dir === null) return [];
  let raw: string;
  try {
    raw = fs.readFileSync(remoteSessionsPath(dir), 'utf8');
  } catch {
    return [];
  }
  if (raw.trim() === '') return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return [];
  const doc = parsed as Record<string, unknown>;
  if (!Array.isArray(doc.sessions)) return [];
  const marks: HostBudgetRemoteSession[] = [];
  for (const candidate of doc.sessions) {
    if (typeof candidate !== 'object' || candidate === null || Array.isArray(candidate)) continue;
    const o = candidate as Record<string, unknown>;
    if (typeof o.sessionId !== 'string' || o.sessionId === '') continue;
    marks.push({
      sessionId: o.sessionId,
      ...(typeof o.paneId === 'string' && o.paneId !== '' ? { paneId: o.paneId } : {}),
      ...(typeof o.root === 'string' && o.root !== '' ? { root: o.root } : {}),
      ...(typeof o.route === 'string' && o.route !== '' ? { route: o.route } : {}),
      markedAt: typeof o.markedAt === 'string' ? o.markedAt : new Date(0).toISOString(),
    });
  }
  return marks;
}

/** Atomically write the marker document (tmp + rename). Best-effort. */
function writeRemoteSessionMarks(
  dir: string,
  marks: readonly HostBudgetRemoteSession[],
): boolean {
  if (!ensureMachineCoordinationDir(dir)) return false;
  const target = remoteSessionsPath(dir);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  const doc = { version: HOST_BUDGET_REMOTE_SESSIONS_VERSION, sessions: marks };
  try {
    fs.writeFileSync(tmp, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort — the rename never happened
    }
    return false;
  }
}

/** Persist under the shared coordination lock; lock contention skips the write. */
function persistRemoteSessionMarks(
  dir: string,
  marks: readonly HostBudgetRemoteSession[],
): boolean {
  if (!ensureMachineCoordinationDir(dir)) return false;
  const outcome = withCoordLock(dir, () => writeRemoteSessionMarks(dir, marks));
  return outcome === true;
}

/** Non-empty string or `undefined`. */
function nonEmpty(value: string | undefined): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

export interface ObserveRemoteSessionsArgs {
  /** Coordination dir (`undefined` resolves via the machine resolver; `null` = unresolvable). */
  dir?: string | null;
  /** Fallback worklog root when neither the pane nor its entry carries one. */
  root?: string;
  /** Ledger entries being counted (their `root` locates the route log). */
  entries: readonly HostBudgetEntry[];
  /** Trusted live pane list; `undefined` means pane liveness UNKNOWN. */
  livePanes: readonly HostBudgetLivePane[] | undefined;
  /** Epoch-ms clock for `markedAt`. */
  now?: number;
}

/** Structural equality of two marker lists (avoids needless writes). */
function sameRemoteMarks(
  a: readonly HostBudgetRemoteSession[],
  b: readonly HostBudgetRemoteSession[],
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (
      x.sessionId !== y.sessionId ||
      x.paneId !== y.paneId ||
      x.root !== y.root ||
      x.route !== y.route ||
      x.markedAt !== y.markedAt
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Observe the CURRENT remote state of live dispatch sessions from the route
 * log, refresh the marker file and return the exclusion state.
 *
 *  - Classification is re-derived on every call from each candidate session's
 *    route log ({@link classifySessionRoute}): returning to `local`, a closed
 *    pane or an unreadable log all re-count the session.
 *  - `livePanes === undefined` (pane liveness UNKNOWN): persisted marks are
 *    re-validated as hints only — nothing is classified remote without a
 *    confirming route log (fail-open).
 *  - A pane is a candidate only when it carries a `sessionId` (the route-log
 *    key) or a still-live persisted mark provides one; anything else stays
 *    counted (fail-open).
 *  - A persisted entry never excludes on its own: an unreadable/corrupt marker
 *    file yields no hints, and the route log remains the authority.
 *
 * Never throws; a failed marker write still returns the effective state so the
 * current read honours the observation.
 */
export function observeRemoteSessions(
  args: ObserveRemoteSessionsArgs,
): HostBudgetRemoteState {
  const dir = args.dir !== undefined ? args.dir : getMachineCoordinationDir();
  const persisted = dir === null ? [] : readRemoteSessionMarks(dir);
  const defaultRoot = nonEmpty(args.root);

  const candidates = new Map<string, { paneId?: string; root?: string }>();
  const addCandidate = (
    sessionId: string | undefined,
    paneId?: string,
    root?: string,
  ): void => {
    const sid = nonEmpty(sessionId);
    if (sid === undefined) return;
    const existing = candidates.get(sid) ?? {};
    const nextPaneId = existing.paneId ?? nonEmpty(paneId);
    const nextRoot = existing.root ?? nonEmpty(root);
    candidates.set(sid, {
      ...(nextPaneId !== undefined ? { paneId: nextPaneId } : {}),
      ...(nextRoot !== undefined ? { root: nextRoot } : {}),
    });
  };

  if (args.livePanes !== undefined) {
    const livePaneIds = new Set<string>();
    const liveSessionIds = new Set<string>();
    const entryRootByPane = new Map<string, string>();
    for (const entry of args.entries) {
      const paneId = nonEmpty(entry.paneId);
      if (paneId !== undefined) entryRootByPane.set(paneId, entry.root);
    }
    for (const pane of args.livePanes) {
      const paneId = nonEmpty(pane.paneId);
      if (paneId !== undefined) livePaneIds.add(paneId);
      const sessionId = nonEmpty(pane.sessionId);
      if (sessionId !== undefined) liveSessionIds.add(sessionId);
      const root =
        nonEmpty(pane.root) ??
        (paneId !== undefined ? nonEmpty(entryRootByPane.get(paneId)) : undefined) ??
        defaultRoot;
      addCandidate(sessionId, paneId, root);
    }
    // Persisted entries are hints only: merge them for live panes/sessions so
    // a missing sessionId/root can be recovered, then re-validate below.
    for (const mark of persisted) {
      const paneLive = mark.paneId !== undefined && livePaneIds.has(mark.paneId);
      const sessionLive = liveSessionIds.has(mark.sessionId);
      if (!paneLive && !sessionLive) continue;
      addCandidate(mark.sessionId, mark.paneId, mark.root ?? defaultRoot);
    }
  } else {
    // Pane liveness UNKNOWN: re-validate persisted hints against the route log;
    // without one nothing is classified remote (fail-open, counted).
    for (const mark of persisted) {
      addCandidate(mark.sessionId, mark.paneId, mark.root ?? defaultRoot);
    }
  }

  // Read each candidate root's route log once (missing/unreadable → []).
  const logsByRoot = new Map<string, ReturnType<typeof readLocalRouteLogEntriesSync>>();
  for (const candidate of candidates.values()) {
    if (candidate.root === undefined) continue;
    if (logsByRoot.has(candidate.root)) continue;
    logsByRoot.set(candidate.root, readLocalRouteLogEntriesSync(candidate.root));
  }

  const persistedBySession = new Map(persisted.map((mark) => [mark.sessionId, mark]));
  const markedAtNow = new Date(args.now ?? Date.now()).toISOString();
  const marks: HostBudgetRemoteSession[] = [];
  for (const [sessionId, candidate] of candidates) {
    if (candidate.root === undefined) continue;
    const entries = logsByRoot.get(candidate.root) ?? [];
    const classification = classifySessionRoute(entries, sessionId);
    if (!classification.remote) continue;
    const existing = persistedBySession.get(sessionId);
    marks.push({
      sessionId,
      ...(candidate.paneId !== undefined ? { paneId: candidate.paneId } : {}),
      root: candidate.root,
      ...(classification.latestRoute !== undefined
        ? { route: classification.latestRoute }
        : {}),
      markedAt: existing?.markedAt ?? markedAtNow,
    });
  }

  if (dir !== null && !sameRemoteMarks(persisted, marks)) {
    persistRemoteSessionMarks(dir, marks);
  }
  return stateFromRemoteMarks(marks);
}

/**
 * Release persisted marks for released entries (normal release/reap/sweep
 * paths). Best-effort and fail-open; never throws.
 */
export function pruneRemoteSessionMarks(
  dir: string | null,
  keys: { paneIds?: readonly string[]; sessionIds?: readonly string[] },
): void {
  if (dir === null) return;
  try {
    const persisted = readRemoteSessionMarks(dir);
    if (persisted.length === 0) return;
    const paneIds = new Set((keys.paneIds ?? []).filter((id) => id !== ''));
    const sessionIds = new Set((keys.sessionIds ?? []).filter((id) => id !== ''));
    if (paneIds.size === 0 && sessionIds.size === 0) return;
    const remaining = persisted.filter((mark) => {
      if (mark.paneId !== undefined && paneIds.has(mark.paneId)) return false;
      if (sessionIds.has(mark.sessionId)) return false;
      return true;
    });
    if (remaining.length === persisted.length) return;
    persistRemoteSessionMarks(dir, remaining);
  } catch {
    // fail-open: pruning must never throw into a release path
  }
}

/**
 * Drop marked entries and marked panes from the counting inputs.
 *
 * Both halves are scoped together so the exclusion is applied ONCE per
 * dispatch: a remote entry is dropped from the ledger half AND its pane is
 * dropped from the pane half (it can never re-appear as an unreserved pane).
 * With no marks (or no state) the inputs pass through untouched.
 */
export function excludeRemoteWork(
  entries: readonly HostBudgetEntry[],
  livePanes: readonly HostBudgetLivePane[] | undefined,
  remote: HostBudgetRemoteState | undefined,
): {
  entries: readonly HostBudgetEntry[];
  livePanes: readonly HostBudgetLivePane[] | undefined;
} {
  if (remote === undefined || remote.marks.length === 0) {
    return { entries, livePanes };
  }
  const paneSessionById = new Map<string, string>();
  if (livePanes !== undefined) {
    for (const pane of livePanes) {
      if (typeof pane.paneId !== 'string' || pane.paneId === '') continue;
      if (typeof pane.sessionId === 'string' && pane.sessionId !== '') {
        paneSessionById.set(pane.paneId, pane.sessionId);
      }
    }
  }
  const entryRemote = (entry: HostBudgetEntry): boolean => {
    const paneId = entry.paneId;
    if (typeof paneId !== 'string' || paneId === '') return false;
    if (remote.paneIds.has(paneId)) return true;
    const sessionId = paneSessionById.get(paneId);
    return sessionId !== undefined && remote.sessionIds.has(sessionId);
  };
  const scopedEntries = entries.filter((entry) => !entryRemote(entry));
  if (livePanes === undefined) {
    return { entries: scopedEntries, livePanes: undefined };
  }
  const scopedPanes = livePanes.filter((pane) => {
    if (typeof pane.paneId === 'string' && remote.paneIds.has(pane.paneId)) return false;
    if (typeof pane.sessionId === 'string' && remote.sessionIds.has(pane.sessionId)) {
      return false;
    }
    return true;
  });
  return { entries: scopedEntries, livePanes: scopedPanes };
}

/** True when a ledger entry's confirmed pane is marked remote (pane-id join). */
export function isEntryMarkedRemote(
  entry: HostBudgetEntry,
  remote: HostBudgetRemoteState | undefined,
): boolean {
  if (remote === undefined || remote.marks.length === 0) return false;
  return typeof entry.paneId === 'string' && remote.paneIds.has(entry.paneId);
}
