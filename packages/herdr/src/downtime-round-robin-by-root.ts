/**
 * packages/herdr/src/downtime-round-robin-by-root.ts — Global per-`worklogRoot`
 * round-robin cursor for fair multi-project dispatch.
 *
 * Parent: WL-0MTJ7IEI80055V2V (Fair round-robin work scheduling with priority
 * override).
 *
 * Provides a durable, fail-open cursor that tracks the last-dispatched
 * `worklogRoot` (project) so that `dispatchFromCoordination` can select the
 * least-recently-served project in global cross-project round-robin order.
 *
 * File format (schema v2, WL-0MXPE8EC90057W3N):
 *
 * ```json
 * {
 *   "version": 2,
 *   "roots": { "<worklogRoot>": { "lastServed": "<ISO-8601>" } },
 *   "history": [ { "root": "<worklogRoot>", "at": "<ISO-8601>" } ]
 * }
 * ```
 *
 * - `roots[root].lastServed` is the legacy per-root timestamp field, kept
 *   readable for the transition (a v1 flat `{ root: ISO-8601 }` file is
 *   migrated on read; `loadRoundRobinCursor` still exposes the flat map).
 * - `history` is the bounded sliding window of consumed dispatches
 *   (`FAIR_SHARE_WINDOW_SIZE`). The fair-share allocator derives per-root
 *   served counts from it; a root that is skipped while peers dispatch keeps a
 *   lower count and therefore accrues credit (`fairShareCredit`). Old entries
 *   slide out of the window as new dispatches arrive.
 * - New / unknown roots sort first (never penalised).
 * - Missing file, empty file, or corrupt JSON → empty state (fail-open).
 * - Writes use atomic tmp+rename (same pattern as `coordination.ts`).
 * - The charge (`advanceRoot`) is a read-modify-write guarded by the same
 *   coordination-lock mechanism (`tryAcquireCoordLock`) used for the
 *   coordination file — concurrent leaders do not corrupt the cursor. The SAME
 *   critical section also writes the machine-scoped consecutive-run ledger
 *   (`downtime-run-by-root.json`), so a consumed dispatch advances both files
 *   under ONE lock acquisition and the two can never drift
 *   (WL-0MWT54AR8005LMKN).
 * - Selection (`selectLeastRecentlyServed`, `orderRootsLeastRecentlyServed`,
 *   `selectFairShareRoot`, `orderRootsFairShare`) is a **pure read**: it takes
 *   no coordination lock and writes nothing. Only a *consumed offer* charges
 *   the cursor, via `advanceRoot`; a root that is selected but dispatches
 *   nothing is never charged (WL-0MWFIZ8H5005FVNN).
 * - The fair-share ORDERED candidate list (WL-0MXPE8EC90057W3N, parent R3)
 *   replaces the least-recently-served ordering on the dispatch path: lowest
 *   served count in the sliding window first (highest accrued credit), then
 *   least-recently-served, then alphabetical. The legacy whole-set form
 *   (`orderRootsLeastRecentlyServed`, WL-0MWKY1839000JM5O) remains exported
 *   for backwards compatibility.
 *
 * Fail-open by contract: a missing or unreadable cursor file degrades to
 * "no history" — all roots tie on served count and sort alphabetically. The
 * cursor never blocks dispatch.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { tryAcquireCoordLock } from './coordination.js';
import { writeDispatchRunLocked } from './downtime-run-ledger.js';

// ── Constants ───────────────────────────────────────────────────────────

/** Round-robin cursor file name (inside the coordination directory). */
export const ROUND_ROBIN_BY_ROOT_FILE_NAME = 'downtime-round-robin-by-root.json';

/**
 * Sliding-window size (number of consumed dispatches) for fair-share
 * accounting: per-root served counts are derived from the last N dispatches.
 */
export const FAIR_SHARE_WINDOW_SIZE = 64;

// ── Types ──────────────────────────────────────────────────────────────

/**
 * Legacy flat view of the round-robin cursor: `{ worklogRoot → ISO-8601 }`.
 * Absence of a key means that root has never been dispatched (new/unknown
 * roots sort first). Kept as the read/write API for backwards compatibility;
 * the on-disk schema is {@link FairShareCursorState}.
 */
export interface RoundRobinByRootData {
  [worklogRoot: string]: string;
}

/** Per-root fair-share state: the legacy timestamp field (transition-readable). */
export interface FairShareRootState {
  /** UTC timestamp of the root's last consumed dispatch (ISO-8601). */
  lastServed?: string;
}

/** One consumed dispatch in the sliding-window history. */
export interface FairShareHistoryEntry {
  root: string;
  at: string;
}

/**
 * On-disk cursor schema v2 (WL-0MXPE8EC90057W3N): the legacy per-root
 * timestamp plus a bounded sliding-window history for fair-share accounting.
 */
export interface FairShareCursorState {
  version: 2;
  roots: Record<string, FairShareRootState>;
  history: FairShareHistoryEntry[];
}

// ── Path resolution ────────────────────────────────────────────────────

/** Resolve the cursor file path inside the coordination directory. */
function cursorFilePath(coordinationDir: string): string {
  return path.join(coordinationDir, ROUND_ROBIN_BY_ROOT_FILE_NAME);
}

// ── Load / Save ────────────────────────────────────────────────────────

/** Empty v2 cursor state. */
function emptyFairShareState(): FairShareCursorState {
  return { version: 2, roots: {}, history: [] };
}

/** True when `value` is a non-empty ISO-8601 timestamp parseable to a date. */
function isIsoTimestamp(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    Number.isFinite(new Date(value).getTime())
  );
}

/**
 * Parse an on-disk cursor payload into v2 state, migrating the legacy v1 flat
 * `{ root: ISO-8601 }` map on read (its timestamp becomes `lastServed`).
 * Malformed entries are dropped; a malformed payload resolves empty state.
 */
function normaliseFairShareState(parsed: unknown): FairShareCursorState {
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return emptyFairShareState();
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.version === 2 &&
    typeof obj.roots === 'object' &&
    obj.roots !== null &&
    !Array.isArray(obj.roots)
  ) {
    const roots: Record<string, FairShareRootState> = {};
    for (const [key, value] of Object.entries(obj.roots as Record<string, unknown>)) {
      if (key.length === 0 || typeof value !== 'object' || value === null) continue;
      const lastServed = (value as Record<string, unknown>).lastServed;
      roots[key] = isIsoTimestamp(lastServed) ? { lastServed } : {};
    }
    const history: FairShareHistoryEntry[] = [];
    if (Array.isArray(obj.history)) {
      for (const item of obj.history) {
        if (typeof item !== 'object' || item === null) continue;
        const record = item as Record<string, unknown>;
        if (typeof record.root === 'string' && record.root.length > 0 && isIsoTimestamp(record.at)) {
          history.push({ root: record.root, at: record.at });
        }
      }
    }
    return {
      version: 2,
      roots,
      history: history.slice(-FAIR_SHARE_WINDOW_SIZE),
    };
  }
  // Legacy v1 flat map (`{ root: ISO-8601 }`) → migrate in memory.
  const roots: Record<string, FairShareRootState> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key.length > 0 && isIsoTimestamp(value)) {
      roots[key] = { lastServed: value };
    }
  }
  return { version: 2, roots, history: [] };
}

/**
 * Load the fair-share cursor state (schema v2) from disk, migrating a legacy
 * v1 flat cursor on read.
 *
 * **Fail-open:** missing file, empty file, or corrupt JSON → empty state.
 * Never throws.
 */
export function loadFairShareState(coordinationDir: string): FairShareCursorState {
  try {
    const content = fs.readFileSync(cursorFilePath(coordinationDir), 'utf-8');
    if (!content.trim()) return emptyFairShareState();
    return normaliseFairShareState(JSON.parse(content) as unknown);
  } catch {
    // Missing, unreadable, corrupt → fail-open: no history.
    return emptyFairShareState();
  }
}

/**
 * Atomically write the fair-share cursor state (v2) to disk.
 * **Fail-open:** I/O failure is silently tolerated; dispatch is not blocked.
 */
export function saveFairShareState(
  coordinationDir: string,
  state: FairShareCursorState,
): void {
  try {
    const fp = cursorFilePath(coordinationDir);
    const tmpPath = `${fp}.tmp`;
    fs.mkdirSync(coordinationDir, { recursive: true });
    fs.writeFileSync(tmpPath, JSON.stringify(state), 'utf-8');
    fs.renameSync(tmpPath, fp);
  } catch {
    // I/O failure — fail-open, dispatch continues.
  }
}

/**
 * Load the legacy flat cursor view (`{ root: ISO-8601 }`) from either the v2
 * schema (`roots[root].lastServed`) or a legacy v1 flat file. The legacy
 * timestamp field stays readable for the transition.
 *
 * **Fail-open:** missing file, empty file, or corrupt JSON → `{}`.
 */
export function loadRoundRobinCursor(coordinationDir: string): RoundRobinByRootData {
  const state = loadFairShareState(coordinationDir);
  const result: RoundRobinByRootData = {};
  for (const [root, entry] of Object.entries(state.roots)) {
    if (isIsoTimestamp(entry.lastServed)) result[root] = entry.lastServed;
  }
  return result;
}

/**
 * Write the legacy flat cursor map (seeds/tests) as v2 state. Any prior
 * history is replaced (the flat map carries only last-served timestamps).
 * **Fail-open:** I/O failure is silently tolerated.
 */
export function saveRoundRobinCursor(
  coordinationDir: string,
  data: RoundRobinByRootData,
): void {
  const state = emptyFairShareState();
  for (const [root, value] of Object.entries(data)) {
    if (root.length > 0 && isIsoTimestamp(value)) {
      state.roots[root] = { lastServed: value };
    }
  }
  saveFairShareState(coordinationDir, state);
}

// ── Locking ────────────────────────────────────────────────────────────

// Re-export for external callers that guard cursor R-M-W externally.
export { tryAcquireCoordLock };

// ── Public API ─────────────────────────────────────────────────────────

/**
 * Get the next entry to dispatch, ordered by least-recently-served first.
 *
 * Equivalent to the first element of {@link orderRootsLeastRecentlyServed}; with
 * no roots it returns `null`.
 *
 * **Pure read:** selection takes no coordination lock, writes no cursor file
 * and never blocks on a concurrent writer. It therefore cannot charge the
 * cursor — a root that is selected but consumes no offer stays in place. Only
 * a consumed offer advances the cursor, via `advanceRoot`
 * (WL-0MWFIZ8H5005FVNN).
 *
 * **Fail-open:** a missing/corrupt cursor yields "no history" (all roots
 * unknown → alphabetical order); an empty root set returns `null`. Selection
 * never throws.
 *
 * @param coordinationDir — The coordination directory.
 * @param roots — The candidate `worklogRoot` values.
 * @param _now — Unused: selection writes nothing. Retained for call-site
 *   compatibility with the pre-purity signature.
 * @returns The selected root, or `null` when no roots are provided.
 */
export function selectLeastRecentlyServed(
  coordinationDir: string,
  roots: string[],
  _now: number = Date.now(),
): string | null {
  return orderRootsLeastRecentlyServed(coordinationDir, roots)[0] ?? null;
}

/**
 * The fair-share credit a root has accrued in the sliding window
 * (WL-0MXPE8EC90057W3N): the even share of window dispatches minus the root's
 * own served count. Every tick where another root is served raises the window
 * total while this root's count stays put, so a skipped root accrues credit;
 * the admissible root with the highest credit is served next. Pure and total.
 */
export function fairShareCredit(
  state: FairShareCursorState,
  root: string,
  candidateRoots: readonly string[],
): number {
  const candidates = new Set(candidateRoots.filter((candidate) => candidate.length > 0));
  const denominator = Math.max(1, candidates.size);
  const evenShare = state.history.length / denominator;
  let served = 0;
  for (const entry of state.history) {
    if (entry.root === root) served += 1;
  }
  return evenShare - served;
}

/**
 * Order candidate roots by the fair-share / deficit allocator
 * (WL-0MXPE8EC90057W3N, parent R3): highest accrued credit first (equivalently,
 * lowest served count in the sliding window), then least-recently-served
 * (unknown roots first), then alphabetical. Pure function over loaded state.
 */
export function orderRootsFromFairShareState(
  state: FairShareCursorState,
  roots: readonly string[],
): string[] {
  const unique: string[] = [];
  const seen = new Set<string>();
  for (const root of roots) {
    if (root.length === 0 || seen.has(root)) continue;
    seen.add(root);
    unique.push(root);
  }
  if (unique.length === 0) return [];

  const servedCount = new Map<string, number>();
  for (const entry of state.history) {
    servedCount.set(entry.root, (servedCount.get(entry.root) ?? 0) + 1);
  }
  const lastServedMs = (root: string): number => {
    const iso = state.roots[root]?.lastServed;
    if (!isIsoTimestamp(iso)) return Number.NEGATIVE_INFINITY;
    return new Date(iso).getTime();
  };

  return unique.sort((a, b) => {
    // Highest credit first == lowest served count in the sliding window.
    const countDiff = (servedCount.get(a) ?? 0) - (servedCount.get(b) ?? 0);
    if (countDiff !== 0) return countDiff;
    const timeA = lastServedMs(a);
    const timeB = lastServedMs(b);
    if (timeA !== timeB) return timeA < timeB ? -1 : 1;
    return a < b ? -1 : a > b ? 1 : 0;
  });
}

/**
 * Order candidate roots by the fair-share allocator (pure read, fail-open).
 * Replaces `orderRootsLeastRecentlyServed` on the dispatch path
 * (WL-0MXPE8EC90057W3N).
 */
export function orderRootsFairShare(
  coordinationDir: string,
  roots: readonly string[],
): string[] {
  if (roots.length === 0) return [];
  return orderRootsFromFairShareState(loadFairShareState(coordinationDir), roots);
}

/** Select the first fair-share candidate root, or `null` when none exist. */
export function selectFairShareRoot(
  coordinationDir: string,
  roots: readonly string[],
): string | null {
  return orderRootsFairShare(coordinationDir, roots)[0] ?? null;
}

/**
 * Order the WHOLE candidate set, least-recently-served first.
 *
 * This is the whole-set form of selection (WL-0MWKY1839000JM5O): the leader
 * orders its entire entry list from it instead of rotating only the tick's
 * first choice, so a selected-but-fully-held root cannot leave the fall-through
 * in raw coordination-file order. Pure and total — exactly the ordering rule
 * `selectLeastRecentlyServed` already implemented for its first element:
 *
 *  1. **Unknown / new roots** (not in the cursor) sort first — they are
 *     never penalised for not having dispatch history; ties alphabetical.
 *  2. Then known roots, **oldest** last-served timestamp first (global
 *     cross-project round-robin); ties alphabetical.
 *
 * Duplicate inputs are collapsed (a root is one rotation slot however many
 * instances advertise it).
 *
 * **Pure read:** takes no coordination lock, writes no cursor file and never
 * blocks on a concurrent writer, so it can never charge the cursor. Only a
 * consumed offer advances the cursor, via `advanceRoot` (WL-0MWFIZ8H5005FVNN).
 *
 * **Fail-open:** a missing/corrupt cursor yields "no history" (all roots
 * unknown → alphabetical order); an empty root set returns `[]`. Never throws.
 *
 * @param coordinationDir — The coordination directory.
 * @param roots — The candidate `worklogRoot` values (deduplicated).
 * @returns The ordered candidate roots — never mutates the input.
 */
export function orderRootsLeastRecentlyServed(
  coordinationDir: string,
  roots: readonly string[],
): string[] {
  if (roots.length === 0) return [];

  // Read-only: no coordination lock, no write.
  const data = loadRoundRobinCursor(coordinationDir);
  return orderRootsFromCursor(data, roots);
}

/**
 * Internal: pure whole-set ordering over already-loaded cursor state.
 *
 * 1. Collapse duplicates (first occurrence wins).
 * 2. Partition into unknown (new) and known roots.
 * 3. Unknown roots sort first, alphabetically for determinism.
 * 4. Known roots follow, oldest timestamp first, ties alphabetical.
 */
function orderRootsFromCursor(
  data: RoundRobinByRootData,
  roots: readonly string[],
): string[] {
  const unknownRoots: string[] = [];
  const knownRoots: { root: string; timestamp: string }[] = [];
  const seen = new Set<string>();

  for (const root of roots) {
    if (root.length === 0 || seen.has(root)) continue;
    seen.add(root);
    if (root in data) {
      knownRoots.push({ root, timestamp: data[root] });
    } else {
      unknownRoots.push(root);
    }
  }

  // Unknown roots sort first (never penalised); alphabetical for determinism.
  unknownRoots.sort();
  knownRoots.sort((a, b) => {
    const timeDiff = new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime();
    if (timeDiff !== 0) return timeDiff;
    return a.root < b.root ? -1 : a.root > b.root ? 1 : 0;
  });

  return [...unknownRoots, ...knownRoots.map((entry) => entry.root)];
}

/** Result of one `advanceRoot` charge attempt (WL-0MXZCT5SA005EBU1). */
export interface AdvanceRootResult {
  /** True when the charge was written under the coordination lock. */
  ok: boolean;
  /** False when the coordination lock was contended (fail-open, no write). */
  lockAcquired: boolean;
}

/**
 * Advance the cursor (and the run ledger) for a single root without selecting.
 *
 * Records that the given root was just dispatched, updating its last-served
 * timestamp AND the machine-scoped consecutive-run record. This is the **only**
 * cursor writer: it is called after an offer is consumed (dispatched, or a
 * spawn-failed / marker-write-failed claim that still removes the offer), never
 * at selection time.
 *
 * Both writes happen inside ONE `tryAcquireCoordLock` hold
 * (WL-0MWT54AR8005LMKN): the ledger's read-modify-write piggybacks on the charge
 * critical section, so there is no second acquisition and no nested lock.
 *
 * **Fail-open:** if the lock cannot be acquired, both the cursor and the run
 * ledger stay unchanged for this cycle but dispatch is not blocked. The return
 * value reports whether the lock was acquired so callers that need to report
 * the outcome (the watchdog remediation seam) can distinguish a charge from a
 * contended no-op (WL-0MXZCT5SA005EBU1).
 *
 * @param coordinationDir — The coordination directory.
 * @param root — The `worklogRoot` that was just dispatched.
 * @param now — Current timestamp.
 */
export function advanceRoot(
  coordinationDir: string,
  root: string,
  now: number = Date.now(),
): AdvanceRootResult {
  if (root.length === 0) return { ok: false, lockAcquired: false };

  const release = tryAcquireCoordLock(coordinationDir);
  if (release === null) {
    // Lock contention — fail-open, cursor state lost for this cycle.
    return { ok: false, lockAcquired: false };
  }

  try {
    const at = new Date(now).toISOString();
    const state = loadFairShareState(coordinationDir);
    // Legacy timestamp field (kept readable for the transition) plus the
    // bounded sliding-window history that drives fair-share ordering.
    state.roots[root] = { ...(state.roots[root] ?? {}), lastServed: at };
    state.history.push({ root, at });
    if (state.history.length > FAIR_SHARE_WINDOW_SIZE) {
      state.history = state.history.slice(-FAIR_SHARE_WINDOW_SIZE);
    }
    saveFairShareState(coordinationDir, state);
    // Same critical section: the machine-scoped consecutive-run ledger
    // (WL-0MWT3Z9M9002Z9BF, revised by WL-0MWT54AR8005LMKN). No extra lock.
    writeDispatchRunLocked(coordinationDir, root, now);
    return { ok: true, lockAcquired: true };
  } finally {
    release();
  }
}
