/**
 * packages/herdr/src/worklist.layout.ts — list/panel layout geometry and
 * terminal-size discovery.
 *
 * Single responsibility: the pure layout arithmetic for the list pane —
 *  - the horizontal split (`computeSideBySideLayout`, `MIN_LEFT_COLUMN_WIDTH`,
 *    `MIN_RIGHT_COLUMN_WIDTH`): when the list and the metadata panel fit
 *    beside each other, and how the pane width is divided between them
 *    (WL-0MX2K0XJG006TENV);
 *  - the vertical-space budget for the below-the-list metadata panel
 *    (`MIN_META_SHARE`/`MAX_META_SHARE`, `computeMetadataPanelHeight`);
 *  - terminal-size discovery (`getTermSize`).
 *
 * `computeDynamicLayout` — which consumes `DisplayRow` → `WorkItem` —
 * deliberately stays in `worklist.ts`: moving it here would make this module
 * import `fetcher.ts`, which imports the barrel back, adding this module to
 * the split guard's recorded cycle (WL-0MVND6DHH008R3LG). Moved verbatim out
 * of `worklist.ts` (parent WL-0MVGKGD2Y0038S6B). No behaviour change.
 */

import type { TermSize } from './worklist.types.js';

// ── Horizontal split geometry ──────────────────────────────────────────
// Side-by-side mode moves the metadata panel into a column to the right of
// the list when the pane is wide enough to show the list's header line in
// full AND leave a usable panel column (WL-0MX2K0XJG006TENV, parent
// WL-0MX0DTJXK002UGZN). The helper below is the single source of truth for
// the split: the renderer (and, in later slices, the mouse mapper and the
// `m`/`M` scroll clamp) must never re-derive these widths locally.

/**
 * Minimum usable width of the right (metadata panel) column, in visible
 * terminal columns. The panel's own leading space is included — no extra
 * vertical divider column is drawn. A pane narrower than
 * `leftWidth + MIN_RIGHT_COLUMN_WIDTH` keeps the below-the-list layout.
 */
export const MIN_RIGHT_COLUMN_WIDTH = 60;

/**
 * Floor on the left (list) column width, in visible terminal columns.
 *
 * Without the floor a short header (e.g. ` Work Items — 1 item(s)`) in a wide
 * pane would leave a pathologically narrow list column, because the left
 * column is exactly as wide as the header. With the floor the side-by-side
 * trigger is never below `MIN_LEFT_COLUMN_WIDTH + MIN_RIGHT_COLUMN_WIDTH`
 * (120 columns). This is a tuning constant, not a user setting.
 */
export const MIN_LEFT_COLUMN_WIDTH = 60;

/**
 * Decide whether the list and the metadata panel render side by side, and
 * how the pane width is divided between the two columns.
 *
 * Geometry (parent WL-0MX0DTJXK002UGZN AC1/AC2):
 *  - `leftWidth = max(headerVisibleWidth, MIN_LEFT_COLUMN_WIDTH)` — the left
 *    column holds the list header line and the list rows, so it is at least
 *    as wide as the UNTRUNCATED header line rendered this frame (ANSI
 *    stripped, measured before `truncateLine`), giving the header room to
 *    render in full in side-by-side mode.
 *  - `sideBySide = cols >= leftWidth + MIN_RIGHT_COLUMN_WIDTH` — the panel
 *    only moves beside the list when it keeps its minimum usable width.
 *  - `rightWidth = cols - leftWidth` — the right column receives ALL
 *    remaining width. When `sideBySide` is false the returned widths describe
 *    the formula, not a usable layout: callers must only apply them when
 *    `sideBySide` is true (narrow mode keeps the full-pane below-the-list
 *    layout).
 *
 * Measuring the header per frame means a transient header segment (filter
 * label, paused notice, budget counter, …) can cross the threshold and flip
 * the layout for a frame; that is the documented behaviour — hysteresis is a
 * candidate follow-up, not part of this helper (see the parent's Risks and
 * assumptions).
 *
 * @param headerVisibleWidth - Visible width of the untruncated header line.
 * @param termSize - Current terminal size.
 * @returns `{ sideBySide, leftWidth, rightWidth }` for the current frame.
 */
export function computeSideBySideLayout(
  headerVisibleWidth: number,
  termSize: TermSize,
): { sideBySide: boolean; leftWidth: number; rightWidth: number } {
  const leftWidth = Math.max(headerVisibleWidth, MIN_LEFT_COLUMN_WIDTH);
  const sideBySide = termSize.cols >= leftWidth + MIN_RIGHT_COLUMN_WIDTH;
  const rightWidth = termSize.cols - leftWidth;
  return { sideBySide, leftWidth, rightWidth };
}

// ── Metadata panel sizing ───────────────────────────────────────────────
// The list renderer shows the selected item's metadata in a panel below the
// list. The list takes as much vertical space as its content needs (up to
// the full pane height) and the panel fills the remainder, keeping a small
// minimum — see computeDynamicLayout (WL-0MSQ44MDX008U69J).
// computeMetadataPanelHeight below is retained as a legacy fallback (used by
// metaScrollDown when no dynamic panel height is supplied) from the original
// fixed 20–40% reservation (WL-0MSAYNVBY006LM9X).

/** Minimum share of pane rows reserved for the metadata panel (small panes). */
export const MIN_META_SHARE = 0.2;
/** Maximum share of pane rows reserved for the metadata panel (tall panes). */
export const MAX_META_SHARE = 0.4;

/** Pane height (rows) at which the panel uses the minimum share. */
const META_SHARE_MIN_ROWS = 12;
/** Pane height (rows) at which the panel reaches the maximum share. */
const META_SHARE_MAX_ROWS = 40;

/**
 * Legacy fallback: compute a fixed metadata panel height from the pane rows.
 *
 * The share ramps linearly from MIN_META_SHARE at `META_SHARE_MIN_ROWS` to
 * MAX_META_SHARE at `META_SHARE_MAX_ROWS`. The result is clamped to a
 * minimum of 3 rows. Only used by metaScrollDown when no dynamic panel
 * height is provided; the renderer uses computeDynamicLayout instead.
 *
 * @param rows - Total pane height in rows.
 * @returns Number of panel rows (always < rows).
 */
export function computeMetadataPanelHeight(rows: number): number {
  let share = MIN_META_SHARE;
  if (rows > META_SHARE_MIN_ROWS) {
    const t = Math.min(1, (rows - META_SHARE_MIN_ROWS) / (META_SHARE_MAX_ROWS - META_SHARE_MIN_ROWS));
    share = MIN_META_SHARE + (MAX_META_SHARE - MIN_META_SHARE) * t;
  }
  return Math.max(3, Math.min(Math.round(rows * share), Math.floor(rows * MAX_META_SHARE)));
}

// ── Terminal helpers ─────────────────────────────────────────────────

/**
 * Get current terminal size. Falls back to defaults.
 */
export function getTermSize(): TermSize {
  try {
    // Prefer process.stdout.columns/rows (reflects actual terminal size dynamically)
    if (process.stdout.columns && process.stdout.rows) {
      return { rows: process.stdout.rows, cols: process.stdout.columns };
    }
    // Fallback to env vars
    const rows = parseInt(process.env.LINES || '', 10) || 24;
    const cols = parseInt(process.env.COLUMNS || '', 10) || 80;
    return { rows, cols };
  } catch {
    return { rows: 24, cols: 80 };
  }
}
