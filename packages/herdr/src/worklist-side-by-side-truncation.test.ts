/**
 * packages/herdr/src/worklist-side-by-side-truncation.test.ts
 *
 * Per-column truncation and width discipline (parent WL-0MX0DTJXK002UGZN).
 *
 * Work item: WL-0MX2K10IZ0042G6U. In side-by-side mode the composed frame has
 * two independently sized columns (`computeSideBySideLayout`): the list on the
 * left (`leftWidth`) and the metadata panel on the right (`rightWidth`). Each
 * column's rows must be truncated and padded against ITS OWN width — never the
 * pane width — so:
 *  - no rendered line exceeds the pane width (no terminal wrap, `rows - 1`),
 *  - no left-column row bleeds into the right column's first cell,
 *  - wide characters (CJK/emoji) and ANSI styling are measured in terminal
 *    cells, so escapes are never split and a wide glyph is never cut in half.
 *
 * The width fixtures use the 60-column column minimums, so the side-by-side
 * threshold for the one-item header (` Work Items — 1 item(s)`, 23 cells) is
 * `max(23, 60) + 60 = 120` columns.
 *
 * Run: npx vitest run packages/herdr/src/worklist-side-by-side-truncation.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  createListRenderer,
  formatMetadataPanel,
  type DisplayHeadingRow,
  type DisplayRow,
  type TermSize,
} from './worklist.js';
import type { WorkItem } from './fetcher.js';
import {
  MIN_RIGHT_COLUMN_WIDTH,
  computeSideBySideLayout,
} from './worklist.layout.js';
import { fitLine, padToWidth, truncateLine, visibleLength } from './worklist.format.js';

// ── Helpers ──────────────────────────────────────────────────────────────

const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
const widthOf = (s: string): number => visibleLength(stripAnsi(s));
const ESC = String.fromCharCode(27);
const SGR = new RegExp(`${ESC}\\[[0-9;]*m`, 'g');

/** True when every escape in `line` is a complete SGR sequence. */
function escapesWellFormed(line: string): boolean {
  return !line.replace(SGR, '').includes(ESC);
}

/** True when `line` contains no lone surrogate (a glyph cut in half). */
function hasLoneSurrogate(line: string): boolean {
  return Array.from(line).some((ch) => {
    const cp = ch.codePointAt(0) ?? 0;
    return cp >= 0xd800 && cp <= 0xdfff;
  });
}

/**
 * Split a stripped line at the given terminal-cell offset. `left` covers the
 * cells before the offset; `right` is the remainder. A double-width glyph that
 * would straddle the offset is kept whole in `left`, so a well-disciplined
 * frame never straddles it.
 */
function splitAtCell(line: string, cells: number): { left: string; right: string } {
  let width = 0;
  let index = 0;
  while (index < line.length && width < cells) {
    const cp = line.codePointAt(index) ?? 0;
    const ch = String.fromCodePoint(cp);
    width += visibleLength(ch);
    index += ch.length;
  }
  return { left: line.slice(0, index), right: line.slice(index) };
}

const LEFT_WIDTH = 60;
const THRESHOLD = 120;

function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: 'WL-TRUNC000000000001',
    title: 'Truncation fixture',
    status: 'open',
    priority: 'high',
    stage: 'idea',
    ...overrides,
  };
}

function makeHeading(groupLabel: string, count: number): DisplayHeadingRow {
  return { kind: 'heading', group: 1, groupLabel, count, collapsed: false };
}

/**
 * Render a list frame through the production renderer with the narrow-mode
 * call shape (icons on, no filter/chord/banner/tooltip).
 */
function renderFrame(
  rows: DisplayRow[],
  termSize: TermSize,
  options: { selectedIndex?: number; scrollOffset?: number } = {},
): string[] {
  const renderer = createListRenderer();
  return renderer(
    rows,
    options.selectedIndex ?? 0,
    options.scrollOffset ?? 0,
    termSize,
    null, // activeFilter
    'list', // mode
    null, // detailItem
    undefined, // totalCount
    null, // chordState
    undefined, // detailScrollOffset
    undefined, // autoRefresh
    undefined, // expandedItems
    undefined, // chordHelpHints
    undefined, // navStackDepth
    undefined, // panePaused
    undefined, // codeFreezeActive
    undefined, // metaScrollOffset
    undefined, // metaLastCommand
  ).split('\n');
}

/**
 * Every frame line except the trailing footer line is a composed two-column
 * row (the fixtures render no banners), so it must be exactly `cols` cells
 * wide: `leftWidth` + `rightWidth`, each column padded by `fitLine`.
 */
function expectComposedFrame(lines: string[], termSize: TermSize): void {
  const splitRows = lines.slice(0, -1);
  for (const [index, line] of splitRows.entries()) {
    expect(widthOf(line), `row ${index} width`).toBe(termSize.cols);
    expect(escapesWellFormed(line), `row ${index} escapes`).toBe(true);
    expect(hasLoneSurrogate(line), `row ${index} lone surrogate`).toBe(false);
  }
  const footer = lines[lines.length - 1];
  expect(widthOf(footer)).toBeLessThanOrEqual(termSize.cols);
}

// ── Width-safe truncation primitives ────────────────────────────────────

describe('truncateLine — terminal-cell discipline (AC1)', () => {
  it('never exceeds the width for CJK text (double-width glyphs)', () => {
    const line = '修复侧边栏列表布局'.repeat(10);
    for (const width of [5, 10, 11, 20]) {
      const truncated = truncateLine(line, width);
      expect(widthOf(truncated), `width=${width}`).toBeLessThanOrEqual(width);
      expect(truncated).toContain('…');
      expect(hasLoneSurrogate(truncated)).toBe(false);
    }
  });

  it('never exceeds the width for emoji and never splits a surrogate pair', () => {
    const line = '🚀'.repeat(20);
    for (const width of [3, 8, 15]) {
      const truncated = truncateLine(line, width);
      expect(widthOf(truncated), `width=${width}`).toBeLessThanOrEqual(width);
      expect(hasLoneSurrogate(truncated)).toBe(false);
      expect(truncated).not.toContain('\uFFFD');
    }
  });

  it('preserves complete ANSI sequences and closes them before the ellipsis', () => {
    const line = `${ESC}[31m${'abcd'.repeat(20)}${ESC}[0m`;
    const truncated = truncateLine(line, 12);
    expect(widthOf(truncated)).toBeLessThanOrEqual(12);
    expect(escapesWellFormed(truncated)).toBe(true);
    expect(truncated).toContain(`${ESC}[31m`);
    expect(stripAnsi(truncated).endsWith('…')).toBe(true);
  });

  it('keeps the established narrow-ASCII cut point (maxWidth - 1 cells + ellipsis)', () => {
    expect(truncateLine('abcdefghijklmnop', 10)).toBe(`abcdefghi${ESC}[0m…`);
  });

  it('leaves a line that already fits byte-identical', () => {
    expect(truncateLine('fits', 10)).toBe('fits');
  });
});

describe('padToWidth / fitLine — ANSI-aware padding (AC1)', () => {
  it('pads a short line to exactly the requested cell width', () => {
    const padded = padToWidth('abc', 6);
    expect(padded).toBe('abc   ');
    expect(widthOf(padded)).toBe(6);
  });

  it('pads a styled line counting only its visible cells', () => {
    const padded = padToWidth(`${ESC}[1mabc${ESC}[0m`, 5);
    expect(widthOf(padded)).toBe(5);
  });

  it('truncates then pads to exactly the requested width', () => {
    expect(widthOf(fitLine('修复侧边栏列表布局', 5))).toBe(5);
    expect(widthOf(fitLine('abcdefghijkl', 6))).toBe(6);
  });

  it('never returns more than the requested width', () => {
    for (const line of ['abcdefghij', '修复侧边栏列表布局', '🚀🚀🚀🚀🚀🚀']) {
      for (const width of [0, 1, 2, 7]) {
        expect(widthOf(fitLine(line, width)), `${line} @ ${width}`).toBeLessThanOrEqual(width);
      }
    }
  });
});

// ── Left column: item rows, headings and fold indicators ────────────────

describe('left column truncation (AC1/AC2)', () => {
  it('truncates a long item row to the left column, never into the panel', () => {
    const item = makeItem({ title: 'Implement the side-by-side renderer '.repeat(8) });
    const lines = renderFrame([item], { rows: 24, cols: THRESHOLD });
    expectComposedFrame(lines, { rows: 24, cols: THRESHOLD });

    const { left, right } = splitAtCell(stripAnsi(lines[1]), LEFT_WIDTH);
    expect(visibleLength(left)).toBe(LEFT_WIDTH);
    expect(left).toContain('…');
    // The panel's first metadata row begins in the right column.
    expect(right.startsWith(' Title')).toBe(true);
  });

  it('truncates a wide-character item row without splitting a glyph', () => {
    const item = makeItem({ title: `${'修复侧边栏列表布局'.repeat(6)} 🚀 中文标题` });
    const lines = renderFrame([item], { rows: 24, cols: THRESHOLD });
    expectComposedFrame(lines, { rows: 24, cols: THRESHOLD });

    const { left, right } = splitAtCell(stripAnsi(lines[1]), LEFT_WIDTH);
    expect(visibleLength(left)).toBe(LEFT_WIDTH);
    expect(left).toContain('…');
    expect(hasLoneSurrogate(left)).toBe(false);
    expect(right.startsWith(' Title')).toBe(true);
  });

  it('truncates an over-long group heading to the left column', () => {
    const label = '很长的分组标题'.repeat(8);
    const lines = renderFrame([makeHeading(label, 3)], { rows: 24, cols: THRESHOLD });
    expectComposedFrame(lines, { rows: 24, cols: THRESHOLD });

    const { left, right } = splitAtCell(stripAnsi(lines[1]), LEFT_WIDTH);
    expect(visibleLength(left)).toBe(LEFT_WIDTH);
    expect(left.trimEnd().endsWith('…')).toBe(true);
    // Heading selection → the group-info panel occupies the right column.
    expect(right.startsWith(' Label:')).toBe(true);
  });

  it('fits the ▲ more / ▼ more fold indicators inside the left column', () => {
    const rows: DisplayRow[] = [makeHeading('High Group', 40)];
    for (let i = 0; i < 40; i += 1) {
      rows.push(makeItem({ id: `WL-SCROLL${String(i).padStart(8, '0')}`, title: `Scrolled item ${i}` }));
    }
    const termSize = { rows: 24, cols: THRESHOLD };
    const lines = renderFrame(rows, termSize, { selectedIndex: 12, scrollOffset: 10 });
    expectComposedFrame(lines, termSize);

    const leftCells = lines.map((line) => splitAtCell(stripAnsi(line), LEFT_WIDTH).left.trimEnd());
    expect(leftCells).toContain(' ▲ more');
    expect(leftCells).toContain(' ▼ more');
  });
});

// ── Right column: panel header, rows and scroll indicator ───────────────

describe('right column truncation (AC1/AC2/AC5)', () => {
  it('truncates an over-long panel header (── <id> ──) to the right column', () => {
    const item = makeItem({ id: `WL-${'X'.repeat(90)}` });
    const termSize = { rows: 24, cols: THRESHOLD };
    const lines = renderFrame([item], termSize);
    expectComposedFrame(lines, termSize);

    const { right } = splitAtCell(stripAnsi(lines[0]), LEFT_WIDTH);
    expect(right.startsWith(' ── WL-XXXX')).toBe(true);
    expect(right.trimEnd().endsWith('…')).toBe(true);
    expect(visibleLength(right)).toBe(termSize.cols - LEFT_WIDTH);
  });

  it('keeps wide-character panel lines inside the right column', () => {
    const item = makeItem({
      title: '修复侧边栏列表布局 🚀 中文标题 '.repeat(4),
      status: 'in-progress',
      description: '面板描述'.repeat(40),
    });
    const termSize = { rows: 40, cols: 140 };
    const lines = renderFrame([item], termSize);
    expectComposedFrame(lines, termSize);

    const { right } = splitAtCell(stripAnsi(lines[1]), LEFT_WIDTH);
    expect(right.startsWith(' Title')).toBe(true);
    expect(hasLoneSurrogate(right)).toBe(false);
  });

  it('truncates the [m/M scroll] indicator to the panel width', () => {
    const item = makeItem({
      status: 'in-progress',
      title: 'Overflowing panel',
      description: 'line of description text '.repeat(20),
    });
    const panelCols = MIN_RIGHT_COLUMN_WIDTH;
    const panel = formatMetadataPanel(item, panelCols, 4, 0, 'wl implement WL-TRUNC000000000001');
    for (const line of panel) {
      expect(widthOf(line)).toBeLessThanOrEqual(panelCols);
    }
    // The overflow indicator stays readable and inside the panel width.
    const last = stripAnsi(panel[panel.length - 1]);
    expect(last).toContain('[m/M scroll');
    expect(widthOf(panel[panel.length - 1])).toBeLessThanOrEqual(panelCols);
  });
});

// ── Panel width semantics (AC5) and whole-frame invariants (AC2) ────────

describe('panel width semantics and frame invariants (AC2/AC5)', () => {
  it('counts the panel leading space inside the 60-column right column', () => {
    const layout = computeSideBySideLayout(23, { rows: 24, cols: THRESHOLD });
    expect(layout).toEqual({ sideBySide: true, leftWidth: LEFT_WIDTH, rightWidth: MIN_RIGHT_COLUMN_WIDTH });

    const lines = renderFrame([makeItem()], { rows: 24, cols: THRESHOLD });
    const { right } = splitAtCell(stripAnsi(lines[0]), LEFT_WIDTH);
    // Exactly one leading space, then the panel content — no divider column.
    expect(right.startsWith(' ──')).toBe(true);
    expect(right[1]).toBe('─');
    expect(right).not.toContain('│');
    expect(visibleLength(right)).toBe(MIN_RIGHT_COLUMN_WIDTH);
  });

  it.each([
    { rows: 24, cols: 120 },
    { rows: 12, cols: 121 },
    { rows: 40, cols: 180 },
  ])('never exceeds the pane width at $cols x $rows', (termSize) => {
    const rows: DisplayRow[] = [
      makeHeading('High Group', 3),
      makeItem({ title: `${'修复侧边栏列表布局'.repeat(8)} 🚀 中文标题` }),
      makeItem({ id: 'WL-SECOND00000000002', title: 'Second item', status: 'in-progress', description: '面板描述'.repeat(30) }),
    ];
    const lines = renderFrame(rows, termSize, { selectedIndex: 2 });
    expect(lines.length).toBeLessThanOrEqual(termSize.rows - 1);
    for (const line of lines) {
      expect(widthOf(line)).toBeLessThanOrEqual(termSize.cols);
      expect(escapesWellFormed(line)).toBe(true);
      expect(hasLoneSurrogate(line)).toBe(false);
    }
  });
});
