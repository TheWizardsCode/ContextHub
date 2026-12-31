/**
 * Bounded automatic re-sort policy shared by the mutating CLI commands
 * (`wl update`, `wl create`, `wl sync`, `wl github push`)
 * (SA-0MXQ490W8005PKUJ).
 *
 * A full score re-sort rewrites the `sortIndex` of every active item whose
 * position changes — potentially the whole active backlog (hundreds of rows on
 * a large store). Running that inside every claim or demotion `wl update` blew
 * the dispatcher's per-step time budget and amplified every mutation into
 * hundreds of SQLite writes (the score computation alone over a ~5,800-item
 * store costs more than a second).
 *
 * Two controls keep automatic re-sort off the hot path:
 *
 *  - `WL_NO_AUTO_RESORT` (truthy `1`/`true`/`yes`/`on`) opts out entirely.
 *    Internal callers that spawn `wl` (herdr, skills) can export it once
 *    instead of threading `--no-re-sort` through every command line.
 *  - `WL_AUTO_RESORT_MAX_ROWS` (non-negative integer, default
 *    {@link DEFAULT_AUTO_RESORT_MAX_ROWS}) is the maximum active backlog an
 *    automatic re-sort may rewrite. Because a re-sort writes at most one
 *    `sortIndex` per active item, a backlog larger than the budget is skipped
 *    **before** computing the score order — leaving ordering to an explicit
 *    `wl re-sort` (which is never bounded) or `wl next`. `0` disables every
 *    automatic rewrite.
 */

export const AUTO_RESORT_DISABLED_ENV = 'WL_NO_AUTO_RESORT';
export const AUTO_RESORT_MAX_ROWS_ENV = 'WL_AUTO_RESORT_MAX_ROWS';
export const DEFAULT_AUTO_RESORT_MAX_ROWS = 50;

export const DEFAULT_AUTO_RESORT_GAP = 100;

const TRUTHY_FLAG_VALUES = new Set(['1', 'true', 'yes', 'on']);

export type AutoResortPolicy = 'prefer' | 'avoid' | 'ignore';

/** Minimal database surface the policy needs. */
export interface AutoResortDatabase {
  getAll(): Array<{ status: string }>;
  reSort(recencyPolicy?: AutoResortPolicy, gap?: number): { updated: number };
}

export interface AutoReSortOptions {
  env?: Record<string, string | undefined>;
  recencyPolicy?: AutoResortPolicy;
  gap?: number;
}

export interface AutoReSortResult {
  ran: boolean;
  skippedReason: 'disabled' | 'budget' | null;
  /** Number of active (non-completed, non-deleted) work items. */
  activeItems: number;
  budget: number;
  updated: number;
}

export function isAutoResortDisabled(env: Record<string, string | undefined> = process.env): boolean {
  const raw = env[AUTO_RESORT_DISABLED_ENV];
  return raw !== undefined && TRUTHY_FLAG_VALUES.has(String(raw).trim().toLowerCase());
}

export function getAutoResortRowBudget(env: Record<string, string | undefined> = process.env): number {
  const raw = env[AUTO_RESORT_MAX_ROWS_ENV];
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_AUTO_RESORT_MAX_ROWS;
  const parsed = Number.parseInt(String(raw), 10);
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_AUTO_RESORT_MAX_ROWS;
  return parsed;
}

/**
 * Run an automatic re-sort unless opted out or the active backlog exceeds the
 * row budget. Never throws: an automatic re-sort is a best-effort write
 * byproduct.
 */
export function autoReSort(
  db: AutoResortDatabase,
  options: AutoReSortOptions = {},
): AutoReSortResult {
  const env = options.env ?? process.env;
  const budget = getAutoResortRowBudget(env);
  const recencyPolicy = options.recencyPolicy ?? 'ignore';
  const gap = options.gap ?? DEFAULT_AUTO_RESORT_GAP;

  let activeItems = 0;

  if (isAutoResortDisabled(env)) {
    return { ran: false, skippedReason: 'disabled', activeItems, budget, updated: 0 };
  }

  try {
    activeItems = db
      .getAll()
      .filter(item => item.status !== 'completed' && item.status !== 'deleted')
      .length;
  } catch {
    return { ran: false, skippedReason: 'budget', activeItems: 0, budget, updated: 0 };
  }

  if (activeItems > budget) {
    return { ran: false, skippedReason: 'budget', activeItems, budget, updated: 0 };
  }

  if (typeof db?.reSort !== 'function') {
    return { ran: false, skippedReason: 'disabled', activeItems, budget, updated: 0 };
  }

  try {
    const { updated } = db.reSort(recencyPolicy, gap);
    return { ran: true, skippedReason: null, activeItems, budget, updated: updated ?? 0 };
  } catch {
    return { ran: false, skippedReason: 'budget', activeItems, budget, updated: 0 };
  }
}
