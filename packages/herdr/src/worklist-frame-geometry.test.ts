/**
 * Shared frame geometry tests (WL-0MX2K12CD006RF2L, parent WL-0MX0DTJXK002UGZN).
 *
 * ── Contract under test ────────────────────────────────────────────
 *
 *   computeFrameGeometry(displayRows, scrollOffset, termSize, bannerCount,
 *                        headerVisibleWidth): FrameGeometry
 *     // SINGLE SOURCE OF TRUTH for one rendered frame: the horizontal split
 *     // (`sideBySide`, `leftWidth`, `rightWidth`), the list window
 *     // (`listArea`, `rowBudget`, `visibleStart`, `visibleCount`,
 *     // `topIndicator`, `bottomIndicator`) and the metadata-panel dimensions
 *     // (`panelWidth`, `panelHeight`).
 *
 *   createListRenderer(getShowIcons?, onFrameGeometry?)
 *     // The optional sink receives the geometry the renderer actually drew
 *     // with. The main TUI loop publishes it on `state.frameGeometry` so the
 *     // mouse mapper and the `m`/`M` clamp consume exactly what was drawn.
 *
 *   WorkItemListState.metaScrollDown(amount?, panelHeight?, panelWidth?)
 *     // Clamps the panel scroll against the rendered panel dimensions.
 *
 * ── Acceptance criteria exercised ─────────────────────────────────
 *   (AC2) left-column clicks map to list rows; the right column is inert.
 *   (AC3) mouse x-mapping stays aligned with the drawn columns.
 *   (AC4) m/M clamps against the actual rendered panel width and height, and
 *         the narrow legacy fallback (full pane width) is preserved.
 *   (AC5) the renderer, the mapper and the clamp all consume the SAME helper
 *         — asserted by driving all three from one rendered geometry.
 */

import { describe, it, expect } from 'vitest';
import {
  WorkItemListState,
  createListRenderer,
  computeFrameGeometry,
  computeDynamicLayout,
  metadataPanelContentHeight,
  mapMouseToAction,
  handleKeypress,
} from './worklist.js';
import type { FrameGeometry, TermSize } from './worklist.js';
import type { WorkItem } from './fetcher.js';

const WIDE: TermSize = { rows: 24, cols: 120 };
const NARROW: TermSize = { rows: 24, cols: 80 };

/** Build a minimal WorkItem with required fields. */
function makeItem(id: string, patch: Partial<WorkItem> = {}): WorkItem {
  return { id, title: `Item ${id}`, status: 'open', stage: 'idea', ...patch };
}

/** Left-press event helper. */
function press(button: number, x: number, y: number) {
  return { button, x, y, release: false };
}

const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

/**
 * Render one frame through the real renderer and capture the geometry it drew
 * with, mirroring what the main TUI loop does (`state.frameGeometry`).
 */
function renderFrame(
  state: WorkItemListState,
  termSize: TermSize,
  options: { activeFilter?: string | null } = {},
): { output: string; geometry: FrameGeometry; rows: ReturnType<WorkItemListState['getDisplayRows']> } {
  let captured: FrameGeometry | null = null;
  const renderer = createListRenderer(undefined, (geometry) => {
    captured = geometry;
  });
  const rows = state.getDisplayRows();
  const output = renderer(
    rows,
    state.selectedIndex,
    state.scrollOffset,
    termSize,
    options.activeFilter ?? null,
    'list',
    null,
  );
  expect(captured).not.toBeNull();
  state.frameGeometry = captured;
  state.frameTermSize = termSize;
  return { output, geometry: captured as FrameGeometry, rows };
}

// ── AC5: the helper itself ──────────────────────────────────────────────

describe('computeFrameGeometry — narrow and side-by-side geometry (AC5)', () => {
  it('matches the below-the-list dynamic layout in narrow mode', () => {
    const state = new WorkItemListState([makeItem('A')], NARROW);
    const rows = state.getDisplayRows();
    const expected = computeDynamicLayout(rows, 0, 0, NARROW);
    const geometry = computeFrameGeometry(rows, 0, NARROW, 0, 23);

    expect(geometry.sideBySide).toBe(false);
    expect(geometry.listArea).toBe(expected.listArea);
    expect(geometry.panelHeight).toBe(expected.panelHeight);
    // Narrow mode renders the panel at the full pane width.
    expect(geometry.panelWidth).toBe(NARROW.cols);
  });

  it('derives the split and panel dimensions in side-by-side mode', () => {
    const state = new WorkItemListState([makeItem('A')], WIDE);
    const rows = state.getDisplayRows();
    const geometry = computeFrameGeometry(rows, 0, WIDE, 0, 23);

    expect(geometry.sideBySide).toBe(true);
    // The fixture header is 23 columns, so the 60-column left floor applies.
    expect(geometry.leftWidth).toBe(60);
    expect(geometry.rightWidth).toBe(WIDE.cols - geometry.leftWidth);
    expect(geometry.panelWidth).toBe(geometry.rightWidth);
    // The list keeps the full pane height (minus the notification row); the
    // panel spans the header row plus every body row.
    expect(geometry.listArea).toBe(WIDE.rows - 1);
    expect(geometry.rowBudget).toBe(WIDE.rows - 1 - 2);
    expect(geometry.panelHeight).toBe(1 + geometry.rowBudget);
  });

  it('derives the visible window and fold indicators from the same budget', () => {
    const items = Array.from({ length: 40 }, (_, i) => makeItem(`I${i}`));
    const state = new WorkItemListState(items, NARROW);
    state.scrollOffset = 5;
    const rows = state.getDisplayRows();
    const geometry = computeFrameGeometry(rows, 5, NARROW, 0, 23);

    expect(geometry.visibleStart).toBe(5);
    expect(geometry.topIndicator).toBe(true);
    expect(geometry.bottomIndicator).toBe(true);
    expect(geometry.visibleCount).toBeGreaterThan(0);
    expect(geometry.visibleCount).toBeLessThan(rows.length);
    // Indicators consume budget rows, so the window can never exceed it.
    expect(geometry.visibleCount + 2).toBeLessThanOrEqual(geometry.rowBudget);
  });
});

// ── AC5: renderer consumes the helper ──────────────────────────────────

describe('renderer consumes the shared geometry (AC5)', () => {
  it('draws the right column starting at the geometry left width', () => {
    const state = new WorkItemListState([makeItem('WL-SBS1')], WIDE);
    const { output, geometry } = renderFrame(state, WIDE);

    const header = strip(output.split('\n')[0]);
    const panelStart = header.indexOf('── WL-SBS1');
    expect(panelStart).toBeGreaterThanOrEqual(geometry.leftWidth);
    expect(panelStart).toBeLessThan(geometry.leftWidth + geometry.rightWidth);
    // The left column carries the list header in full.
    expect(header.startsWith(' Work Items — 1 item(s)')).toBe(true);
  });

  it('keeps the panel below the list in narrow mode', () => {
    const state = new WorkItemListState([makeItem('WL-N1')], NARROW);
    const { output, geometry } = renderFrame(state, NARROW);

    expect(geometry.sideBySide).toBe(false);
    const lines = output.split('\n');
    const panelStart = lines.findIndex((line) => strip(line).includes('── WL-N1'));
    expect(panelStart).toBe(geometry.listArea);
  });
});

// ── AC2/AC3/AC5: mapper consumes the same geometry ─────────────────────

describe('the mouse mapper consumes the rendered geometry (AC2/AC3/AC5)', () => {
  it('maps a left-column click to the row drawn at that screen line', () => {
    const state = new WorkItemListState(
      [makeItem('A'), makeItem('B'), makeItem('C')],
      WIDE,
    );
    const { output, geometry, rows } = renderFrame(state, WIDE);
    const lines = output.split('\n');

    for (let i = 0; i < geometry.visibleCount; i += 1) {
      const screenY = 2 + i + (geometry.topIndicator ? 1 : 0);
      const leftCell = strip(lines[screenY - 1]).slice(0, geometry.leftWidth);
      const row = rows[geometry.visibleStart + i] as WorkItem;
      // The row the mapper reports is the row drawn on that line.
      expect(leftCell).toContain(row.title);
      expect(mapMouseToAction(state, press(0, 5, screenY), WIDE))
        .toEqual({ type: 'select-row', index: geometry.visibleStart + i });
    }
  });

  it('keeps the right column inert for click, double-click, hover and wheel', () => {
    const state = new WorkItemListState(
      [makeItem('A'), makeItem('B'), makeItem('C')],
      WIDE,
    );
    const { geometry } = renderFrame(state, WIDE);
    const lastLeftColumn = geometry.leftWidth; // 1-based, still the left column
    const firstRightColumn = geometry.leftWidth + 1;

    // Left column maps exactly as before.
    expect(mapMouseToAction(state, press(0, lastLeftColumn, 2), WIDE))
      .toEqual({ type: 'select-row', index: 0 });

    // Right column: single click, double click, hover and wheel are inert.
    expect(mapMouseToAction(state, press(0, firstRightColumn, 2), WIDE)).toBeNull();
    const doubleClick = { lastClick: { x: firstRightColumn, y: 2, at: 1000 }, now: 1100 };
    expect(mapMouseToAction(state, press(0, firstRightColumn, 2), WIDE, doubleClick)).toBeNull();
    // Button-less motion (3 | 32) over the right column clears hover without
    // producing a row tooltip.
    expect(mapMouseToAction(state, press(35, firstRightColumn, 2), WIDE))
      .toEqual({ type: 'hover-none' });
    expect(mapMouseToAction(state, press(65, firstRightColumn, 2), WIDE)).toBeNull();
    expect(mapMouseToAction(state, press(64, firstRightColumn, 2), WIDE)).toBeNull();
  });

  it('stays aligned with the drawn columns after the split moves', () => {
    // A long active-filter label widens the header past the 60-column floor,
    // moving the split. The mapper must follow the drawn left width.
    const longFilter = 'x'.repeat(50);
    const term: TermSize = { rows: 24, cols: 200 };
    const state = new WorkItemListState([makeItem('A')], term);
    const { geometry } = renderFrame(state, term, { activeFilter: longFilter });

    expect(geometry.leftWidth).toBeGreaterThan(60);
    expect(mapMouseToAction(state, press(0, geometry.leftWidth, 2), term))
      .toEqual({ type: 'select-row', index: 0 });
    expect(mapMouseToAction(state, press(0, geometry.leftWidth + 1, 2), term)).toBeNull();
  });
});

// ── AC4: the m/M clamp consumes the rendered panel geometry ────────────

describe('metaScrollDown clamps against the rendered panel geometry (AC4)', () => {
  const wrapItem = (): WorkItem => makeItem('WL-WRAP', {
    description: 'lorem ipsum dolor sit amet '.repeat(80),
  });

  it('clamps with the rendered panel width and height', () => {
    const term: TermSize = { rows: 24, cols: 120 };
    const item = wrapItem();
    const state = new WorkItemListState([item], term);

    // Width matters: the same content wraps taller in the narrower right
    // column, so the clamp must be computed there.
    const narrowMax = Math.max(
      0,
      metadataPanelContentHeight(item, 60, 40) - 40,
    );
    const wideMax = Math.max(
      0,
      metadataPanelContentHeight(item, term.cols, 40) - 40,
    );
    expect(narrowMax).toBeGreaterThan(wideMax);

    state.metaScrollDown(1000, 40, 60);
    expect(state.metaScrollOffset).toBe(narrowMax);
  });

  it('keeps the narrow legacy fallback (full pane width) when no width is given', () => {
    const item = wrapItem();
    const state = new WorkItemListState([item], { rows: 24, cols: 80 });

    state.metaScrollDown(1000, 8);
    const expected = Math.max(
      0,
      metadataPanelContentHeight(item, 80, 8) - 8,
    );
    expect(state.metaScrollOffset).toBe(expected);
  });

  it('clamps against the geometry published by a real side-by-side frame', () => {
    const term: TermSize = { rows: 12, cols: 120 };
    const blockers = Array.from({ length: 10 }, (_, i) => ({
      id: `WL-B${i}`,
      title: `Blocker ${i}`,
    }));
    const state = new WorkItemListState([makeItem('WL-CLAMP')], term);
    state.metaBlockedBy = blockers;

    const { geometry } = renderFrame(state, term);
    expect(geometry.sideBySide).toBe(true);

    const expected = Math.max(
      0,
      metadataPanelContentHeight(
        state.getSelectedItem()!,
        geometry.panelWidth,
        geometry.panelHeight,
        undefined,
        false,
        blockers,
      ) - geometry.panelHeight,
    );
    // Blockers make the content genuinely taller than the rendered panel.
    expect(expected).toBeGreaterThan(0);

    state.metaScrollDown(1000, geometry.panelHeight, geometry.panelWidth);
    expect(state.metaScrollOffset).toBe(expected);
  });

  it('passes the rendered panel width through handleKeypress to the clamp', () => {
    const term: TermSize = { rows: 24, cols: 120 };
    const makeState = () => new WorkItemListState([wrapItem()], term);

    // One `m` step: the narrow panel has room to scroll, the wide one is
    // already at its (zero) clamp bottom.
    const narrow = makeState();
    handleKeypress(narrow, 'm', term, 40, 60);
    expect(narrow.metaScrollOffset).toBe(1);

    const wide = makeState();
    handleKeypress(wide, 'm', term, 40, 120);
    expect(wide.metaScrollOffset).toBe(0);
  });
});
