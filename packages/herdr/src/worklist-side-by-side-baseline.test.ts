/**
 * packages/herdr/src/worklist-side-by-side-baseline.test.ts
 *
 * Narrow-mode layout baseline (characterisation, test-first).
 *
 * Parent: WL-0MX0DTJXK002UGZN — Side-by-side herdr list.
 *
 * This suite freezes today's full-pane ("narrow mode") renderer output before
 * the side-by-side composition lands. The sibling slice
 * WL-0MX2K0XJG006TENV introduces `computeSideBySideLayout` with
 * `MIN_LEFT_COLUMN_WIDTH = 60` and `MIN_RIGHT_COLUMN_WIDTH = 60`, so the
 * side-by-side trigger is `max(headerVisibleWidth, 60) + 60`. With the short
 * headers used here that is exactly 120 columns; 119 is therefore always one
 * column below the computed threshold and every width in `BASELINE_WIDTHS`
 * exercises the path that must stay byte-for-byte identical.
 *
 * The expected frames are composed inline from the existing per-line builders
 * (`formatItemLine`, `formatMetadataPanel`, `formatGroupInfoPanel`) plus the
 * exported `computeDynamicLayout` — no opaque snapshot files — so a failure
 * names the exact row that moved. Each test names the parent acceptance
 * criterion it protects.
 *
 * Run: npx vitest run packages/herdr/src/worklist-side-by-side-baseline.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  ANSI,
  computeDynamicLayout,
  createListRenderer,
  formatCodeFreezeDialog,
  formatDetailView,
  formatGroupInfoPanel,
  formatHelpScreen,
  formatItemLine,
  formatMetadataPanel,
  isHeadingRow,
  type DisplayHeadingRow,
  type DisplayRow,
  type TermSize,
} from './worklist.js';
import type { WorkItem } from './fetcher.js';
import { truncateLine, visibleLength } from './worklist.format.js';
import { stageColor } from '@worklog/shared/icons';
import { FormState } from './form-dialog.js';
import { overlayShipItDialog } from './ship-it-dialog.js';
import {
  overlayHostBudgetDialog,
  type HostBudgetPromptRequest,
} from './host-budget-dialog.js';
import type { ShortcutEntry } from './shortcut-config.js';

// ── Helpers ──────────────────────────────────────────────────────────────

/** Strip SGR escapes so assertions count terminal cells, not bytes. */
function stripAnsi(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '');
}

/** Visible width of a line (terminal cells, CJK/emoji counted as two). */
function lineWidth(line: string): number {
  return visibleLength(stripAnsi(line));
}

/**
 * Mirror of the renderer's private `reverseWrap` — replicating it here pins
 * the selected-row highlight (heading and item rows) rather than hiding it.
 */
function reverseWrap(line: string): string {
  const reasserted = line.replace(/\x1b\[0m/g, `${ANSI.reset}${ANSI.reverse}`);
  return `${ANSI.reverse}${reasserted}${ANSI.reset}`;
}

function makeHeading(
  group: number,
  groupLabel: string,
  count: number,
  collapsed = false,
): DisplayHeadingRow {
  return { kind: 'heading', group, groupLabel, count, collapsed };
}

function makeItem(id: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return { id, title: `Item ${id}`, status: 'open', ...overrides };
}

/** Long enough to be truncated at every baseline width. */
const LONG_TITLE =
  'Implement the side-by-side herdr list renderer with a wide-pane metadata column while keeping the narrow-pane baseline frozen and byte-for-byte identical';

const CJK_EMOJI_TITLE = '修复侧边栏列表布局 🚀 中文标题';

const WIP_ID = 'WL-BASEWIP0000000003';
const WIP_LAST_COMMAND = `wl implement ${WIP_ID}`;

/**
 * Main baseline fixture (parent AC5): heading row, long title, CJK/emoji
 * title, an in-progress item with a last-command row, and a second group.
 */
function baselineRows(): DisplayRow[] {
  return [
    makeHeading(1, 'High Group 1', 3),
    makeItem('WL-BASELONG0000000001', {
      title: LONG_TITLE,
      status: 'open',
      priority: 'high',
      stage: 'plan_complete',
      group: 1,
      groupLabel: 'High Group 1',
    }),
    makeItem('WL-BASECJK0000000002', {
      title: CJK_EMOJI_TITLE,
      status: 'open',
      priority: 'medium',
      stage: 'idea',
      group: 1,
      groupLabel: 'High Group 1',
    }),
    makeItem(WIP_ID, {
      title: 'Narrow-mode baseline in progress',
      status: 'in-progress',
      priority: 'critical',
      stage: 'implement',
      issueType: 'task',
      risk: 'Low',
      effort: 'XS',
      description: 'Pins the below-the-list metadata panel.',
      group: 1,
      groupLabel: 'High Group 1',
    }),
    makeHeading(2, 'Idea', 2),
    makeItem('WL-BASEIDEA0000000004', {
      status: 'open',
      priority: 'low',
      stage: 'idea',
      group: 2,
      groupLabel: 'Idea',
    }),
    makeItem('WL-BASEIDEA0000000005', {
      status: 'open',
      priority: 'low',
      stage: 'idea',
      group: 2,
      groupLabel: 'Idea',
    }),
  ];
}

/** Index of the in-progress item in `baselineRows()`. */
const WIP_SELECTED_INDEX = 3;
const BASELINE_ITEM_COUNT = 5;

/**
 * The sibling slice's constants, mirrored so the baseline can derive the
 * threshold without importing code that does not exist yet.
 */
const MIN_LEFT_COLUMN_WIDTH = 60;
const MIN_RIGHT_COLUMN_WIDTH = 60;

/** Untruncated visible width of the renderer's header line. */
function headerVisibleWidth(totalItems: number): number {
  return visibleLength(` Work Items — ${totalItems} item(s)`);
}

/**
 * One column below the computed side-by-side threshold. For a short header
 * the floor applies, so `threshold = 60 + 60 = 120` and this is 119.
 */
const COMPUTED_THRESHOLD =
  Math.max(headerVisibleWidth(BASELINE_ITEM_COUNT), MIN_LEFT_COLUMN_WIDTH) +
  MIN_RIGHT_COLUMN_WIDTH;
const ONE_COLUMN_BELOW_THRESHOLD = COMPUTED_THRESHOLD - 1;

const BASELINE_WIDTHS = [40, 79, 100, ONE_COLUMN_BELOW_THRESHOLD];
const BASELINE_HEIGHTS = [12, 24, 40];

function baselineSizes(): TermSize[] {
  return BASELINE_WIDTHS.flatMap((cols) =>
    BASELINE_HEIGHTS.map((rows) => ({ rows, cols })),
  );
}

const renderer = createListRenderer();

/**
 * Render a narrow-mode list frame with today's production call shape
 * (icons on, no banners/filter/chord/tooltip, default help text).
 */
function renderBaseline(
  rows: DisplayRow[],
  selectedIndex: number,
  scrollOffset: number,
  termSize: TermSize,
  metaLastCommand?: string,
): string {
  return renderer(
    rows,
    selectedIndex,
    scrollOffset,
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
    metaLastCommand, // 18: metaLastCommand
  );
}

interface FrameArgs {
  rows: DisplayRow[];
  selectedIndex: number;
  scrollOffset: number;
  termSize: TermSize;
  metaLastCommand?: string;
}

/**
 * Compose the expected narrow-mode frame from today's per-line builders.
 *
 * This intentionally mirrors `createListRenderer`'s narrow-mode composition
 * (header → fold indicators → rows → fill → footer → below-the-list panel →
 * `rows - 1` clamp) so the whole frame is pinned, not just fragments. It is
 * the characterisation contract the renderer must keep when the side-by-side
 * branch is added.
 */
function composeNarrowFrame(args: FrameArgs): string {
  const { rows, selectedIndex, scrollOffset, termSize, metaLastCommand } = args;
  const { rows: termRows, cols } = termSize;
  const output: string[] = [];

  // Header (no optional segments in these fixtures).
  const totalItems = rows.filter((row) => !isHeadingRow(row)).length;
  const header = truncateLine(
    ` ${ANSI.bold}Work Items${ANSI.reset} — ${totalItems} item(s)`,
    cols,
  );
  output.push(header);

  const bannerCount = 0;
  const { panelHeight, listArea, listHeight } = computeDynamicLayout(
    rows,
    scrollOffset,
    bannerCount,
    termSize,
  );
  const chromeLines = 2 + bannerCount;
  const budgetForRows = Math.max(0, listArea - chromeLines);
  let visible = rows.slice(scrollOffset, scrollOffset + listHeight);
  while (visible.length > 0 && visible.length > budgetForRows) {
    visible = visible.slice(0, -1);
  }

  const hasTopIndicator = scrollOffset > 0;
  const hasBottomIndicator = scrollOffset + visible.length < rows.length;
  const indicatorRows =
    (hasTopIndicator ? 1 : 0) + (hasBottomIndicator ? 1 : 0);
  const effectiveBudget = budgetForRows - indicatorRows;
  while (visible.length > 0 && visible.length > effectiveBudget) {
    visible = visible.slice(0, -1);
  }
  const bottomIndicatorActive = scrollOffset + visible.length < rows.length;

  if (hasTopIndicator) {
    output.push(` ${ANSI.dim}▲ more${ANSI.reset}`);
  }

  for (let i = 0; i < visible.length; i += 1) {
    const actualIndex = scrollOffset + i;
    const row = visible[i];
    const isSelected = actualIndex === selectedIndex;

    if (isHeadingRow(row)) {
      const arrow = row.collapsed ? '▶' : '▼';
      const indent = (row.depth ?? 0) > 0 ? '  '.repeat(row.depth!) : '';
      const headingBg = row.groupLabel === 'In Review' ? ANSI.bg(238) : '';
      const line = `${indent} ${headingBg}${ANSI.fg(stageColor(undefined))}${ANSI.bold}── ${row.groupLabel} (${row.count}) ${arrow} ──${ANSI.reset}`;
      output.push(isSelected ? reverseWrap(line) : line);
      continue;
    }

    const line = formatItemLine(row, cols, isSelected, false);
    output.push(isSelected ? reverseWrap(line) : line);
  }

  if (bottomIndicatorActive) {
    output.push(` ${ANSI.dim}▼ more${ANSI.reset}`);
  }

  const used =
    chromeLines +
    (hasTopIndicator ? 1 : 0) +
    (bottomIndicatorActive ? 1 : 0) +
    visible.length;
  for (let i = used; i < listArea; i += 1) {
    output.push('');
  }

  // Footer: default help text enabled, no chord/hover/nav segments.
  output.push(truncateLine(' ', cols));

  // Below-the-list metadata (or group-info) panel.
  const selectedRow =
    selectedIndex >= 0 && selectedIndex < rows.length ? rows[selectedIndex] : null;
  const panelLines =
    selectedRow !== null && isHeadingRow(selectedRow)
      ? formatGroupInfoPanel(selectedRow, cols, panelHeight)
      : formatMetadataPanel(
          selectedRow,
          cols,
          panelHeight,
          0,
          metaLastCommand,
          false,
          undefined,
        );
  output.push(...panelLines);

  // Renderer safety clamp: the notification row stays reserved.
  while (output.length > termRows - 1) {
    output.pop();
  }
  return output.join('\n');
}

// ── AC2: narrow-mode byte-for-byte baseline ──────────────────────────────

describe('narrow-mode byte-for-byte baseline (parent AC2)', () => {
  it.each(baselineSizes())(
    'renders the exact full frame at $cols x $rows',
    (termSize) => {
      const rows = baselineRows();
      const actual = renderBaseline(
        rows,
        WIP_SELECTED_INDEX,
        0,
        termSize,
        WIP_LAST_COMMAND,
      );
      const expected = composeNarrowFrame({
        rows,
        selectedIndex: WIP_SELECTED_INDEX,
        scrollOffset: 0,
        termSize,
        metaLastCommand: WIP_LAST_COMMAND,
      });
      expect(actual).toBe(expected);
    },
  );
});

// ── AC3: below-threshold layout pinned ──────────────────────────────────

describe('below-the-list layout pinned (parent AC3)', () => {
  it.each(baselineSizes())(
    'keeps the metadata panel below the list at $cols x $rows',
    (termSize) => {
      const rows = baselineRows();
      const output = renderBaseline(
        rows,
        WIP_SELECTED_INDEX,
        0,
        termSize,
        WIP_LAST_COMMAND,
      );
      const lines = output.split('\n');
      const { panelHeight, listArea } = computeDynamicLayout(
        rows,
        0,
        0,
        termSize,
      );

      // The panel begins immediately below the list/footer region — never in
      // a right-hand column — and occupies exactly the dynamic height.
      const panelLines = formatMetadataPanel(
        rows[WIP_SELECTED_INDEX] as WorkItem,
        termSize.cols,
        panelHeight,
        0,
        WIP_LAST_COMMAND,
        false,
        undefined,
      );
      const panelStart = lines.indexOf(panelLines[0]);
      expect(panelStart).toBe(listArea);
      expect(panelStart + panelLines.length).toBe(termSize.rows - 1);
      expect(panelLines.length).toBe(panelHeight);
      expect(stripAnsi(lines[panelStart]).startsWith(' ──')).toBe(true);
    },
  );
});

// ── AC4: invariants pinned at every baseline size ───────────────────────

describe('frame invariants (parent AC4)', () => {
  it.each(baselineSizes())(
    'keeps rows - 1 lines and never exceeds the pane width at $cols x $rows',
    (termSize) => {
      const rows = baselineRows();
      const output = renderBaseline(
        rows,
        WIP_SELECTED_INDEX,
        0,
        termSize,
        WIP_LAST_COMMAND,
      );
      const lines = output.split('\n');

      // The `rows - 1` pane line-count invariant (the notification row stays
      // reserved) — pinned so the side-by-side branch cannot break it.
      expect(lines.length).toBeLessThanOrEqual(termSize.rows - 1);

      // No rendered line may exceed the pane width (no terminal wrap).
      for (const line of lines) {
        expect(lineWidth(line)).toBeLessThanOrEqual(termSize.cols);
      }
    },
  );

  it('keeps the reserved notification row free (parent AC4)', () => {
    const rows = baselineRows();
    const termSize = { rows: 24, cols: 80 };
    const output = renderBaseline(
      rows,
      WIP_SELECTED_INDEX,
      0,
      termSize,
      WIP_LAST_COMMAND,
    );
    const withNotification = `${output}\n [Synced]`;
    expect(withNotification.split('\n').length).toBeLessThanOrEqual(termSize.rows);
  });
});

// ── AC5: fixture coverage ───────────────────────────────────────────────

describe('fixture coverage (parent AC5)', () => {
  it('renders a selected heading with the group-info panel (parent AC5)', () => {
    const rows = baselineRows();
    const termSize = { rows: 24, cols: 80 };
    const output = renderBaseline(rows, 0, 0, termSize);
    const visible = stripAnsi(output);

    // Group-info panel content, below the list like any item panel.
    expect(visible).toContain('── High Group 1 ──');
    expect(visible).toContain('Label: High Group 1');
    expect(visible).toContain('Items: 3');
    expect(visible).toContain('State: expanded');

    const lines = output.split('\n');
    const { panelHeight, listArea } = computeDynamicLayout(rows, 0, 0, termSize);
    const panel = formatGroupInfoPanel(
      rows[0] as DisplayHeadingRow,
      termSize.cols,
      panelHeight,
    );
    expect(lines.indexOf(panel[0])).toBe(listArea);
  });

  it('renders the long title, CJK/emoji title and in-progress last command (parent AC5)', () => {
    const rows = baselineRows();
    const termSize = { rows: 40, cols: 119 };
    const output = renderBaseline(
      rows,
      WIP_SELECTED_INDEX,
      0,
      termSize,
      WIP_LAST_COMMAND,
    );
    const visible = stripAnsi(output);

    // The long title is truncated at this width (the row the new columns
    // will later truncate further).
    expect(visible).toContain('WL-BASELONG0000000001');
    expect(visible).toContain('…');

    // CJK + emoji title survives when it fits and never wraps.
    expect(visible).toContain('修复侧边栏列表布局');

    // The in-progress item reserves a Last-command row in the metadata panel.
    expect(visible).toContain(`Last command: ${WIP_LAST_COMMAND}`);
  });

  it('renders fold indicators for a scrolled list (parent AC5)', () => {
    const termSize = { rows: 24, cols: 80 };
    const scrollOffset = 10;
    const selectedIndex = 12;
    const rows: DisplayRow[] = [makeHeading(1, 'High Group 1', 40)];
    for (let i = 0; i < 40; i += 1) {
      rows.push(
        makeItem(`WL-SCROLL${String(i).padStart(8, '0')}`, {
          title: `Scrolled item ${i}`,
          status: 'open',
          priority: 'medium',
          stage: i % 2 === 0 ? 'plan_complete' : 'idea',
          group: 1,
          groupLabel: 'High Group 1',
        }),
      );
    }

    const output = renderBaseline(rows, selectedIndex, scrollOffset, termSize);
    const visible = stripAnsi(output);
    expect(visible).toContain('▲ more');
    expect(visible).toContain('▼ more');

    const expected = composeNarrowFrame({
      rows,
      selectedIndex,
      scrollOffset,
      termSize,
    });
    expect(output).toBe(expected);
  });
});

// ── AC1: non-list modes and overlays unchanged ──────────────────────────

describe('non-list modes unchanged (parent AC1)', () => {
  it('delegates the detail view to formatDetailView (full pane)', () => {
    const detailItem = makeItem(WIP_ID, {
      title: 'Detail view item',
      status: 'in-progress',
      stage: 'implement',
      priority: 'high',
      description: 'The detail view keeps its full-pane rendering.',
    });
    for (const termSize of [
      { rows: 24, cols: 80 },
      { rows: 40, cols: 119 },
    ]) {
      const output = renderer(
        baselineRows(),
        0,
        0,
        termSize,
        null,
        'detail',
        detailItem,
      );
      const expected = formatDetailView(
        detailItem,
        termSize.cols,
        0,
        Math.max(10, termSize.rows - 1),
        undefined,
        false,
        0,
        true,
        0,
        undefined,
      );
      expect(output).toBe(expected);
      // The detail view fills its viewport (full-pane behaviour).
      expect(output.split('\n').length).toBe(Math.max(10, termSize.rows - 1));
    }
  });

  it('renders the filter prompt padded to the pane (unchanged)', () => {
    // Literal expected prompt — pins the exact bytes without importing a
    // barrel symbol the split guard has not frozen.
    const termSize = { rows: 24, cols: 80 };
    const option = (color: number, index: number, stage: string): string =>
      `${ANSI.fg(color)}[${index}] ${stage}${ANSI.reset}`;
    const options = [
      option(247, 0, 'idea'),
      option(68, 1, 'intake_complete'),
      option(172, 2, 'plan_complete'),
      option(220, 3, 'in_review'),
      option(33, 4, 'done'),
    ].join('  ');
    const promptLines = [
      '',
      ` ${ANSI.bold}Filter by stage:${ANSI.reset}`,
      ` ${options}`,
      '',
      ` ${ANSI.dim}[0-4] select stage  [esc] cancel${ANSI.reset}`,
    ];
    const expected = [
      ...promptLines,
      ...Array(termSize.rows - promptLines.length).fill(''),
    ].join('\n');
    const output = renderer([], 0, 0, termSize, null, 'filter', null);
    expect(output).toBe(expected);
  });

  it('renders the help screen within the rows - 1 budget (unchanged)', () => {
    const entries: ShortcutEntry[] = [
      {
        command: '!!wl next',
        view: 'list',
        chord: ['n'],
        label: 'Next',
        description: 'Show the next work item',
      },
      {
        command: '!!wl list',
        view: 'list',
        chord: ['l'],
        label: 'List',
        description: 'List work items',
      },
    ];
    const termSize = { rows: 24, cols: 80 };
    const output = formatHelpScreen(entries, termSize.cols, termSize.rows);
    expect(output.split('\n').length).toBe(termSize.rows - 1);
    const visible = stripAnsi(output);
    expect(visible).toContain('Help');
    expect(visible).toContain('Commands');
    expect(visible).toContain('? / Esc / q  close');
  });

  it('renders the form overlay as a full-pane form (unchanged)', () => {
    const form = new FormState(
      '!!wl update <id> --status <status>',
      'Update the status of the selected work item',
      [{ name: 'status', default: '' }],
      () => {},
      () => {},
    );
    const termSize = { rows: 24, cols: 80 };
    const output = form.render(termSize.cols, termSize.rows);
    expect(output.split('\n').length).toBe(termSize.rows);
    const visible = stripAnsi(output);
    expect(visible).toContain('Command Input');
    expect(visible).toContain('status:');
  });

  it('renders the code-freeze dialog as a full-pane box (unchanged)', () => {
    const termSize = { rows: 24, cols: 80 };
    const output = formatCodeFreezeDialog(termSize.cols, termSize.rows, 'ship release');
    expect(output.split('\n').length).toBe(termSize.rows);
    const visible = stripAnsi(output);
    expect(visible).toContain('CODE FREEZE');
    expect(visible).toContain('Reason: ship release');
    expect(visible).toContain('[Esc] dismiss  [Enter] dismiss');
  });

  it('keeps the ship-it dialog bottom-anchored within the rows - 1 budget', () => {
    const termSize = { rows: 24, cols: 80 };
    const list = renderBaseline(
      baselineRows(),
      WIP_SELECTED_INDEX,
      0,
      termSize,
      WIP_LAST_COMMAND,
    );
    const output = overlayShipItDialog(list, termSize.cols, termSize.rows, '');
    expect(output.split('\n').length).toBeLessThanOrEqual(termSize.rows - 1);
    const visible = stripAnsi(output);
    expect(visible).toContain('Ship It');
    expect(visible).toContain("Type 'ship' to confirm");
    for (const line of output.split('\n')) {
      expect(lineWidth(line)).toBeLessThanOrEqual(termSize.cols);
    }
  });

  it('keeps the host-budget dialog bottom-anchored within the rows - 1 budget', () => {
    const termSize = { rows: 24, cols: 80 };
    const list = renderBaseline(
      baselineRows(),
      WIP_SELECTED_INDEX,
      0,
      termSize,
      WIP_LAST_COMMAND,
    );
    const request: HostBudgetPromptRequest = {
      kind: 'implement',
      live: 3,
      max: 2,
      trailPath: '/tmp/dispatch-budget.log',
      unreserved: 1,
    };
    const output = overlayHostBudgetDialog(list, termSize.cols, termSize.rows, request);
    expect(output.split('\n').length).toBeLessThanOrEqual(termSize.rows - 1);
    const visible = stripAnsi(output);
    expect(visible).toContain('Host quota exceeded');
    expect(visible).toContain('trail: /tmp/dispatch-budget.log');
    for (const line of output.split('\n')) {
      expect(lineWidth(line)).toBeLessThanOrEqual(termSize.cols);
    }
  });
});

// ── Traceability: threshold derivation ─────────────────────────────────

describe('baseline width selection (parent AC2/AC3)', () => {
  it('pins widths one column below the computed side-by-side threshold', () => {
    // Guards the derivation above: if the sibling slice changes the floor or
    // the header width, this baseline's "below the threshold" claim fails
    // loudly instead of silently exercising the side-by-side path.
    expect(COMPUTED_THRESHOLD).toBe(120);
    expect(ONE_COLUMN_BELOW_THRESHOLD).toBe(119);
    for (const width of BASELINE_WIDTHS) {
      expect(width).toBeLessThan(COMPUTED_THRESHOLD);
    }
  });
});

// ── Resize across the threshold returns to the frozen baseline ─────────
/**
 * WL-0MX2K17CX0080YDL (resize verification): a terminal resize across the
 * threshold must flip the layout on the NEXT rendered frame and, on the narrow
 * side, reproduce the frozen below-the-list baseline byte for byte — no stale
 * right-column geometry and no leftover rows from the wide frame.
 *
 * The module-scope `renderer` is shared across the two calls, so each render is
 * literally the next frame after the size change.
 */
describe('resize across the threshold (WL-0MX2K17CX0080YDL AC2)', () => {
  const NARROW = { rows: 24, cols: ONE_COLUMN_BELOW_THRESHOLD } as const;
  const WIDE = { rows: 24, cols: COMPUTED_THRESHOLD } as const;

  function panelHeaderRow(output: string): number {
    return output
      .split('\n')
      .findIndex((line) => stripAnsi(line).includes(`── ${WIP_ID} ──`));
  }

  function expectedNarrowFrame(): string {
    return composeNarrowFrame({
      rows: baselineRows(),
      selectedIndex: WIP_SELECTED_INDEX,
      scrollOffset: 0,
      termSize: NARROW,
      metaLastCommand: WIP_LAST_COMMAND,
    });
  }

  it('narrow → wide flips to side-by-side on the next frame', () => {
    const narrow = renderBaseline(baselineRows(), WIP_SELECTED_INDEX, 0, NARROW, WIP_LAST_COMMAND);
    const wide = renderBaseline(baselineRows(), WIP_SELECTED_INDEX, 0, WIDE, WIP_LAST_COMMAND);

    // The narrow frame is the frozen baseline …
    expect(narrow).toBe(expectedNarrowFrame());
    // … and widening moves the panel header onto the header row.
    expect(panelHeaderRow(narrow)).toBeGreaterThan(0);
    expect(panelHeaderRow(wide)).toBe(0);
  });

  it('wide → narrow restores the frozen baseline byte for byte', () => {
    const wide = renderBaseline(baselineRows(), WIP_SELECTED_INDEX, 0, WIDE, WIP_LAST_COMMAND);
    const narrow = renderBaseline(baselineRows(), WIP_SELECTED_INDEX, 0, NARROW, WIP_LAST_COMMAND);

    // No stale right-column geometry survives the narrowing: the frame is
    // byte-for-byte the characterisation baseline.
    expect(panelHeaderRow(wide)).toBe(0);
    expect(narrow).toBe(expectedNarrowFrame());
  });
});
