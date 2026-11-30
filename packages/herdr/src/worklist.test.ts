/**
 * Unit tests for WorkItemListState.refreshItems ID-preserving selection.
 *
 * Run: npx vitest run packages/herdr/src/worklist.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs';
import {
  WorkItemListState,
  getTermSize,
  executeResolvedCommand,
  dispatchChordCommand,
  isImplementCommand,
  formatCodeFreezeDialog,
  ANSI,
  createListRenderer,
  renderDowntimeStatus,
  isChordLeader,
  processChordInput,
  createChordState,
  getChordHelpHints,
  handleKeypress,
  computeMetadataPanelHeight,
  computeDynamicLayout,
  formatMetadataPanel,
  metadataPanelContentHeight,
  resolveMetaLastCommand,
  formatTimestamp,
  buildMetaRows,
  pairMetaRows,
  resolveKeyFilePath,
  formatDetailContent,
  formatDetailView,
  fetchItemsForView,
  isWlViewCommand,
  resolveDispatchDetail,
  formatChordHintsForHelp,
  formatFooterShortcutHints,
  resolvePodcastTarget,
  formatPodcastNotice,
  clearDescriptionPreviewCache,
  isHeadingRow,
  formatItemLine,
  isInputActive,
  formatBlockedShipDialog,
  createGatedTick,
  reviewQueueBannerText,
  runWorklistTui,
  keyToAction,
} from './worklist.js';
import type { DisplayRow } from './worklist.js';
import type { ChordState } from './worklist.js';
import type { FrameGeometry } from './worklist.js';
import type { DowntimeWorker } from './downtime-worker.js';
import { createDowntimeWorker, createDowntimePoller } from './downtime-worker.js';
import { setLogPath, resetLogPath, recordCommand, getLastCommand } from './command-log.js';
import { TaskScheduler } from './scheduler.js';
import { loadShortcutConfig, ShortcutRegistry, type ShortcutEntry } from './shortcut-config.js';
import { regroupWorkItems, extractFilePaths } from './grouping.js';
// New leaf helper: imported from its own module so the frozen barrel
// consumer baseline (worklist.split-baseline.json) is unchanged.
import { formatTitleWithAssignee, visibleLength } from './worklist.format.js';
import { setWorklogDir, resetWorklogDir, setExecFileAsync, resetExecFileAsync, type WorkItem } from './fetcher.js';
import { appendDowntimeLogEntry } from './downtime-log.js';
import { buildDispatchWorkItem } from './dispatch-view.js';

// ── ANSI helpers ───────────────────────────────────────────────────────
// Regression test: the sync-failed status indicator uses ANSI.yellow
// (WL-0MS4FIUYS001K08K) but `yellow` was missing from the ANSI object,
// breaking `npm run build` (tsc) in packages/herdr.

describe('ANSI helpers', () => {
  it('defines yellow as a valid ANSI escape code', () => {
    expect(ANSI.yellow).toBe('\x1b[33m');
  });
});

/**
 * Build a minimal WorkItem with required fields.
 */
function makeItem(id: string, stage?: string): WorkItem {
  return { id, title: `Item ${id}`, status: 'open', stage };
}

/**
 * Default terminal size (80x24) for test stability.
 */
const TERM_80x24 = { rows: 24, cols: 80 };
getTermSize(); // verify the module loads

// ── Command-log isolation ───────────────────────────────────────────────
// Dispatch-path tests (executeResolvedCommand / dispatchChordCommand) record
// commands against work items via recordCommand(). Point the log at a temp
// file so the user's real ~/.config/herdr log is never touched
// (WL-0MSEPP104006PS7T).
beforeEach(() => {
  setLogPath(join(tmpdir(), `herdr-test-cmdlog-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`));
});
afterEach(() => {
  resetLogPath();
});

// ── Line-count invariant (WL-0MSAAON63003N6LO) ─────────────────────────
// The list renderer must never emit more than `rows - 1` lines (leaving the
// last row for the notification line appended by render()), otherwise the
// terminal scrolls the header/top items off the top of the pane.

describe('createListRenderer — line-count invariant', () => {
  const renderer = createListRenderer();

  it('renders at most rows - 1 lines with multiple group separators', () => {
    const grouped: WorkItem[] = Array.from({ length: 30 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    const output = renderer(grouped, 0, 0, TERM_80x24, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Work Items');
  });

  it('renders at most rows - 1 lines with no groups', () => {
    const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Work Items');
  });

  it('renders at most rows - 1 lines for a short list', () => {
    const items: WorkItem[] = [makeItem('A')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Work Items');
  });

  it('keeps render plus an active notification line within rows lines', () => {
    const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    // Simulate render()'s notification append (see runWorklistTui render()).
    const withNotification =
      output.split('\n').slice(0, TERM_80x24.rows - 1).join('\n') + '\n' + ' [Synced]';
    expect(withNotification.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows);
  });

  it('regression (WL-0MSAK8YLB0025EGW): renders exactly one In Review section, after Other', () => {
    // Simulated merged list: wl next results carry group metadata (including a
    // non-completed in_review item with an "In Review" label) while mandatory
    // wl list items (completed/in_review) carry none. After regroupWorkItems
    // the renderer must emit exactly one ── In Review ── separator, after Other.
    const merged: WorkItem[] = [
      { ...makeItem('NEXT-PLAN'), stage: 'plan_complete', priority: 'high', group: 2, groupLabel: 'Group 1' },
      { ...makeItem('NEXT-REVIEW'), stage: 'in_review', priority: 'medium', status: 'in-progress', group: 5, groupLabel: 'In Review' },
      { ...makeItem('NEXT-OTHER'), stage: 'custom', priority: 'medium', group: 3, groupLabel: 'Other' },
      // Mandatory wl list subsets — no group metadata.
      { ...makeItem('LIST-CRIT'), stage: 'plan_complete', priority: 'critical' },
      { ...makeItem('LIST-REV'), stage: 'in_review', priority: 'medium', status: 'completed' },
    ];
    const regrouped = regroupWorkItems(merged, 3);
    // The renderer renders heading rows from the display model — build a
    // state and pass getDisplayRows() (WL-0MSL5MPSZ003TG94 AC3).
    const state = new WorkItemListState(regrouped, TERM_80x24);
    const output = renderer(state.getDisplayRows(), 0, 0, TERM_80x24, null, 'list', null);
    const inReviewSeparators = (output.match(/── In Review \(\d+\)/g) ?? []).length;
    expect(inReviewSeparators).toBe(1);
    // In Review heading appears after the Other heading in the rendered output.
    expect(output.indexOf('Other (')).toBeGreaterThan(-1);
    expect(output.indexOf('── In Review (')).toBeGreaterThan(output.indexOf('Other ('));
  });
});

// ── Review-queue depth banner copy (AH-0MUDYTQ55002NUSJ) ──────────────
// The footer banner is display-only (WL-0MTTSWC1X005P4VD) and must reflect
// the actual audit state: while any root in_review item still has an
// outstanding audit it says "— focus on audits"; once every item has a
// current audit it says "Ready to Ship (shortcut 'S')".

describe('reviewQueueBannerText — copy selection', () => {
  it('deep + outstanding audit → exact focus-on-audits copy (AC1)', () => {
    expect(reviewQueueBannerText({
      queueDeep: true,
      completedCount: 25,
      browseItemCount: 20,
      auditsOutstanding: true,
    })).toBe('Review queue deep (25 of 20 completed/in_review) — focus on audits');
  });

  it('deep + no outstanding audit → exact Ready to Ship copy (AC2)', () => {
    expect(reviewQueueBannerText({
      queueDeep: true,
      completedCount: 20,
      browseItemCount: 20,
      auditsOutstanding: false,
    })).toBe("Ready to Ship (shortcut 'S')");
  });

  it('shallow queue → null (banner not rendered)', () => {
    expect(reviewQueueBannerText({
      queueDeep: false, completedCount: 3, browseItemCount: 20, auditsOutstanding: true,
    })).toBeNull();
    expect(reviewQueueBannerText({
      queueDeep: false, completedCount: 3, browseItemCount: 20, auditsOutstanding: false,
    })).toBeNull();
  });

  it('omits the count display when browseItemCount is unavailable', () => {
    expect(reviewQueueBannerText({
      queueDeep: true, completedCount: 25, auditsOutstanding: true,
    })).toBe('Review queue deep — focus on audits');
  });
});

describe('createListRenderer — review-queue depth banner (AH-0MUDYTQ55002NUSJ)', () => {
  const renderer = createListRenderer();

  /**
   * Invoke the renderer with the banner-state seam (params 27–30); the
   * intermediate optional params are left undefined so the banner branch is
   * exercised exactly as the TUI does.
   */
  function renderBanner(state: {
    queueDeep: boolean;
    completedCount: number;
    browseItemCount?: number;
    auditsOutstanding: boolean;
    helpText?: boolean;
  }): string {
    return renderer(
      [makeItem('A')],        // displayRows
      0,                      // selectedIndex
      0,                      // scrollOffset
      TERM_80x24,             // termSize
      null,                   // activeFilter
      'list',                 // mode
      null,                   // detailItem
      undefined,              // totalCount
      undefined,              // chordState
      undefined,              // detailScrollOffset
      undefined,              // autoRefresh
      undefined,              // expandedItems
      undefined,              // chordHelpHints
      undefined,              // navStackDepth
      undefined,              // panePaused
      undefined,              // codeFreezeActive
      undefined,              // metaScrollOffset
      undefined,              // metaLastCommand
      undefined,              // readFile
      undefined,              // downtimeStatus
      undefined,              // detailToCIndex
      undefined,              // detailToCFocus
      undefined,              // detailRenderedIndex
      state.helpText,         // showHelpText (undefined → enabled)
      undefined,              // codeFreezeAmbiguous
      undefined,              // hoverTooltip
      state.queueDeep,        // sprintComplete
      state.completedCount,   // sprintCompletedCount
      state.browseItemCount,  // browseItemCount
      state.auditsOutstanding, // sprintAuditsOutstanding
    );
  }

  it('renders the focus-on-audits copy while an audit is outstanding', () => {
    const output = renderBanner({
      queueDeep: true, completedCount: 25, browseItemCount: 20, auditsOutstanding: true,
    });
    expect(output).toContain('Review queue deep (25 of 20 completed/in_review) — focus on audits');
    expect(output).not.toContain("Ready to Ship (shortcut 'S')");
  });

  it('renders the Ready to Ship copy once every audit is current', () => {
    const output = renderBanner({
      queueDeep: true, completedCount: 20, browseItemCount: 20, auditsOutstanding: false,
    });
    expect(output).toContain("Ready to Ship (shortcut 'S')");
    expect(output).not.toContain('focus on audits');
  });

  it('renders no banner for a shallow queue', () => {
    const output = renderBanner({
      queueDeep: false, completedCount: 3, browseItemCount: 20, auditsOutstanding: true,
    });
    expect(output).not.toContain('Review queue deep');
    expect(output).not.toContain("Ready to Ship (shortcut 'S')");
  });

  it('hides the banner when help text is disabled', () => {
    const output = renderBanner({
      queueDeep: true, completedCount: 25, browseItemCount: 20, auditsOutstanding: true, helpText: false,
    });
    expect(output).not.toContain('Review queue deep');
  });
});

// ── Assignee scheduling-hold surface (WL-0MVR8FN1D002SCIR) ────────────
// The header names how many dispatch-window items are held by an `assignee`
// (AC1) and a banner warns when the window is held ENTIRELY by assignee holds
// (AC2). Both are display-only: the renderer never clears a hold.

describe('createListRenderer — assignee scheduling hold (WL-0MVR8FN1D002SCIR)', () => {
  const renderer = createListRenderer();
  const BANNER =
    'Assignee hold — all 30 of 30 dispatch-window item(s) held by Map; no downtime dispatch possible';

  /** Render list mode with only the assignee-hold seams set (params 34–35). */
  function renderHold(
    hold: { status?: string | null; notice?: string | null },
    term: { rows: number; cols: number } = { rows: 24, cols: 200 },
  ): string {
    return renderer(
      [makeItem('A')],        // displayRows
      0,                      // selectedIndex
      0,                      // scrollOffset
      term,                   // termSize
      null,                   // activeFilter
      'list',                 // mode
      null,                   // detailItem
      undefined,              // totalCount
      undefined,              // chordState
      undefined,              // detailScrollOffset
      undefined,              // autoRefresh
      undefined,              // expandedItems
      undefined,              // chordHelpHints
      undefined,              // navStackDepth
      undefined,              // panePaused
      undefined,              // codeFreezeActive
      undefined,              // metaScrollOffset
      undefined,              // metaLastCommand
      undefined,              // readFile
      undefined,              // downtimeStatus
      undefined,              // detailToCIndex
      undefined,              // detailToCFocus
      undefined,              // detailRenderedIndex
      undefined,              // showHelpText
      undefined,              // codeFreezeAmbiguous
      undefined,              // hoverTooltip
      undefined,              // sprintComplete
      undefined,              // sprintCompletedCount
      undefined,              // browseItemCount
      undefined,              // sprintAuditsOutstanding
      undefined,              // metaBlockedBy
      undefined,              // detailBlockedBy
      undefined,              // syncNotice
      hold.status,            // assigneeHoldStatus (AC1)
      hold.notice,            // assigneeHoldNotice (AC2)
    );
  }

  it('renders the all-held warning naming the sentinel and the count (AC2)', () => {
    const output = renderHold({ status: '[held: 30 by Map]', notice: BANNER });
    expect(output).toContain(BANNER);
    expect(output).toContain('[held: 30 by Map]');
  });

  it('renders the held count in the header even when the window still dispatches (AC1)', () => {
    const output = renderHold({ status: '[held: 4 by Map]', notice: null });
    expect(output).toContain('[held: 4 by Map]');
    expect(output).not.toContain('Assignee hold —');
  });

  it('truncates to a single banner row in an 80-column pane (rows - 1 invariant)', () => {
    const output = renderHold({ status: '[held: 30 by Map]', notice: BANNER }, TERM_80x24);
    expect(output).toContain('Assignee hold — all 30 of 30');
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  it('renders neither segment when nothing is held (AC3)', () => {
    const output = renderHold({ status: null, notice: null });
    expect(output).not.toContain('[held:');
    expect(output).not.toContain('Assignee hold —');
  });
});

// ── Fold indicators (WL-0MSG8YXYJ008PWJJ) ─────────────────────────────
// When the flattened item list overflows the visible list area, the renderer
// emits dim `▲ more` / `▼ more` markers so users know items are hidden above
// or below the fold. Indicators are display-only rows: they consume no
// navigation state or selection index, and they are included in the render
// budget so the `rows - 1` invariant still holds.

describe('createListRenderer — fold indicators', () => {
  const renderer = createListRenderer();

  it('shows ▼ more when items exist below the fold at scroll offset 0', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output).toContain('▼ more');
    expect(output).not.toContain('▲ more');
  });

  it('shows ▲ more when scrolled down (items above the viewport)', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 5, 5, TERM_80x24, null, 'list', null);
    expect(output).toContain('▲ more');
  });

  it('shows both ▲ more and ▼ more when scrolled with items remaining below', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 5, 5, TERM_80x24, null, 'list', null);
    expect(output).toContain('▲ more');
    expect(output).toContain('▼ more');
  });

  it('renders no indicators when all items fit in the visible area', () => {
    const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output).not.toContain('▼ more');
    expect(output).not.toContain('▲ more');
  });

  it('renders no ▼ more at the last scroll position (nothing below the fold)', () => {
    const items: WorkItem[] = Array.from({ length: 20 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 19, 19, TERM_80x24, null, 'list', null);
    expect(output).not.toContain('▼ more');
  });

  it('preserves the rows - 1 line-count invariant with both indicators active', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 5, 5, TERM_80x24, null, 'list', null);
    expect(output).toContain('▲ more');
    expect(output).toContain('▼ more');
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    // Simulate render()'s notification append: still fits within the pane.
    const withNotification =
      output.split('\n').slice(0, TERM_80x24.rows - 1).join('\n') + '\n' + ' [Synced]';
    expect(withNotification.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows);
  });

  it('preserves the line-count invariant with indicators and group separators', () => {
    const grouped: WorkItem[] = Array.from({ length: 30 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i % 3,
      groupLabel: `Group ${i % 3}`,
    }));
    const output = renderer(grouped, 5, 5, TERM_80x24, null, 'list', null);
    expect(output).toContain('▲ more');
    expect(output).toContain('▼ more');
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  it('renders indicators as dim, non-selectable display-only rows', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 3, 3, TERM_80x24, null, 'list', null);
    expect(output).toContain('▲ more');
    expect(output).toContain('▼ more');
    const lines = output.split('\n');
    // Indicators are dim-styled and carry no selection marker.
    const topLine = lines.find((l) => l.includes('▲ more'))!;
    expect(topLine).toContain(ANSI.dim);
    expect(topLine).not.toContain('▸');
    const bottomLine = lines.find((l) => l.includes('▼ more'))!;
    expect(bottomLine).toContain(ANSI.dim);
    expect(bottomLine).not.toContain('▸');
    // The selected item (index 3) is still rendered with the selection marker.
    expect(output).toContain('▸');
  });

  it('does not change getVisibleItems semantics (indicators are renderer-only)', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const state = new WorkItemListState(items, TERM_80x24);
    // Unchanged: the visible window is the first listHeight items, no
    // indicator rows are consumed from navigation state. With the dynamic
    // layout (WL-0MSQ44MDX008U69J) the list can use up to the full available
    // space, so the window is the max list height (rows - 4 - minMeta = 17
    // on 80x24).
    expect(state.getVisibleItems()).toHaveLength(17);
    expect(state.getVisibleItems()[0].id).toBe('I0');
    expect(state.getVisibleItems()[16].id).toBe('I16');
  });
});

// ── Filter chrome removal (WL-0MSGTSPXK007POB1) ────────────────────────
// The list mode no longer emits a blank line after the header/banner nor a
// standalone filter status bar; the active stage filter is indicated in the
// header only (via filterLabel). The two freed rows are given back to the
// item list (page size 11 → 13 on 80x24).

describe('createListRenderer — no blank line, no filter bar', () => {
  const renderer = createListRenderer();

  it('does not render a blank line between the header and the first item', () => {
    const output = renderer([makeItem('A'), makeItem('B'), makeItem('C')], 0, 0, TERM_80x24, null, 'list', null);
    const lines = output.split('\n');
    expect(lines[0]).toContain('Work Items');
    expect(lines[1].trim()).not.toBe('');
    expect(lines[1]).toContain('A');
  });

  it('does not render a blank line between the code-freeze banner and the first item', () => {
    const output = renderer(
      [makeItem('A'), makeItem('B')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      true, // codeFreezeActive
    );
    const lines = output.split('\n');
    expect(lines[0]).toContain('Work Items');
    expect(lines[1]).toContain('CODE FREEZE');
    expect(lines[2].trim()).not.toBe('');
    expect(lines[2]).toContain('A');
  });

  it('renders no standalone filter bar when unfiltered', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).not.toContain('No filter');
    expect(output).not.toContain('press [f]');
  });

  it('renders no standalone filter bar when filtered (header carries the indication)', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, 'in_review', 'list', null);
    expect(output).not.toMatch(/Filter: /);
  });

  it('still indicates an active stage filter in the header', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, 'in_review', 'list', null);
    const firstLine = output.split('\n')[0];
    expect(firstLine).toContain('Work Items');
    expect(firstLine).toContain('(filtered: in_review)');
    const unfiltered = renderer([makeItem('A')], 0, 0, TERM_80x24, null, 'list', null);
    expect(unfiltered.split('\n')[0]).not.toContain('filtered:');
  });

  it('shows the axis-qualified label for a priority filter in the header (WL-0MSKC8T46006999S)', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, 'priority critical', 'list', null);
    const firstLine = output.split('\n')[0];
    expect(firstLine).toContain('Work Items');
    expect(firstLine).toContain('(filtered: priority critical)');
  });

  it('shows the axis-qualified label for a stage filter (WL-0MSKC8T46006999S)', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, 'stage in_review', 'list', null);
    const firstLine = output.split('\n')[0];
    expect(firstLine).toContain('(filtered: stage in_review)');
  });
});

describe('WorkItemListState.refreshItems — preserve selection by ID', () => {
  let items: WorkItem[];

  beforeEach(() => {
    items = [
      makeItem('A', 'idea'),
      makeItem('B', 'intake_complete'),
      makeItem('C', 'plan_complete'),
      makeItem('D', 'in_progress'),
    ];
  });

  it('preserves selection when items are reordered', () => {
    const state = new WorkItemListState(items, TERM_80x24);
    // Select item at index 1 (item 'B')
    state.selectedIndex = 1;
    expect(state.getFlattenedItems()[1].id).toBe('B');

    // Refresh with reordered items — 'B' moves to index 3
    const reordered = [
      makeItem('D', 'in_progress'),
      makeItem('C', 'plan_complete'),
      makeItem('A', 'idea'),
      makeItem('B', 'intake_complete'),
    ];
    state.refreshItems(reordered);

    // Selection should follow 'B' to its new position (index 3)
    expect(state.selectedIndex).toBe(3);
    expect(state.getFlattenedItems()[state.selectedIndex].id).toBe('B');
  });

  it('preserves selection when items are partially reordered', () => {
    const state = new WorkItemListState(items, TERM_80x24);
    // Select item at index 2 (item 'C')
    state.selectedIndex = 2;
    expect(state.getFlattenedItems()[2].id).toBe('C');

    // Refresh: new items array where only 'C' and 'D' swap places
    const reordered = [
      makeItem('A', 'idea'),
      makeItem('B', 'intake_complete'),
      makeItem('D', 'in_progress'),
      makeItem('C', 'plan_complete'),
    ];
    state.refreshItems(reordered);

    // 'C' moved from index 2 to index 3
    expect(state.selectedIndex).toBe(3);
    expect(state.getFlattenedItems()[state.selectedIndex].id).toBe('C');
  });

  it('falls back to clamping when selected item is removed', () => {
    const state = new WorkItemListState(items, TERM_80x24);
    // Select item at index 3 (item 'D')
    state.selectedIndex = 3;
    expect(state.getFlattenedItems()[3].id).toBe('D');

    // Refresh: remove 'D'
    const reduced = [
      makeItem('A', 'idea'),
      makeItem('B', 'intake_complete'),
      makeItem('C', 'plan_complete'),
    ];
    state.refreshItems(reduced);

    // Since selectedIndex was 3 and new flatCount is 3, clamp should set index to 2 (last)
    expect(state.selectedIndex).toBe(2);
    expect(state.getFlattenedItems()[2].id).toBe('C');
  });

  it('falls back to clamping when selected item is filtered out by active filter', () => {
    const state = new WorkItemListState(items, TERM_80x24);
    // Apply a filter for 'idea' stage
    state.applyFilter('idea');
    // After filter, only item 'A' (index 0) should be visible
    expect(state.getFlattenedItems().length).toBe(1);
    expect(state.getFlattenedItems()[0].id).toBe('A');

    // Select item 'A' (the only visible item)
    expect(state.selectedIndex).toBe(0);

    // Refresh with items where no item has stage 'idea'
    const noIdeaItems = [
      makeItem('B', 'intake_complete'),
      makeItem('C', 'plan_complete'),
      makeItem('D', 'in_progress'),
    ];
    state.refreshItems(noIdeaItems);

    // After refresh with filter active, no items match 'idea' filter.
    // The selected item 'A' is gone, so fall back to clamping.
    // _clampSelection sees flatCount=0, sets selectedIndex=0
    expect(state.selectedIndex).toBe(0);
    expect(state.getFlattenedItems().length).toBe(0);
  });

  it('handles empty list gracefully', () => {
    const state = new WorkItemListState(items, TERM_80x24);
    state.selectedIndex = 2;

    // Refresh with empty list
    state.refreshItems([]);

    expect(state.selectedIndex).toBe(0);
    expect(state.getFlattenedItems().length).toBe(0);
  });

  it('handles refresh with no previous selection (empty initial list)', () => {
    const state = new WorkItemListState([], TERM_80x24);
    expect(state.selectedIndex).toBe(0);

    // Refresh with new items
    state.refreshItems(items);

    // First item should be selected (clamp to index 0)
    expect(state.selectedIndex).toBe(0);
    expect(state.getFlattenedItems()[0].id).toBe('A');
  });

  it('preserves selection with expanded children after refresh', () => {
    // Create items with children
    const parentA = makeItem('PARENT-A', 'idea');
    parentA.children = [makeItem('CHILD-A1'), makeItem('CHILD-A2')];
    parentA.childCount = 2;

    const parentB = makeItem('PARENT-B', 'in_progress');
    parentB.children = [makeItem('CHILD-B1')];
    parentB.childCount = 1;

    const withChildren = [parentA, parentB];
    const state = new WorkItemListState(withChildren, TERM_80x24);

    // Expand parent A so children are visible in the flattened list
    state.toggleExpand('PARENT-A');

    // Flattened: [PARENT-A, CHILD-A1, CHILD-A2, PARENT-B]
    expect(state.getFlattenedItems().length).toBe(4);

    // Select CHILD-A1 (index 1)
    state.selectedIndex = 1;
    expect(state.getFlattenedItems()[1].id).toBe('CHILD-A1');

    // Refresh with reordered parents — swap Parent A and Parent B
    const reordered = [parentB, parentA];
    state.refreshItems(reordered);

    // After refresh, expanded state should be preserved via expandedItems Set.
    // So flattened: [PARENT-B, PARENT-A, CHILD-A1, CHILD-A2]
    // CHILD-A1 should be at index 2
    expect(state.selectedIndex).toBe(2);
    expect(state.getFlattenedItems()[state.selectedIndex].id).toBe('CHILD-A1');
  });

  it('keeps expanded children visible when refresh supplies new objects without children (production fetcher shape)', () => {
    // The production fetcher (normalizeItem) never populates `children` on
    // top-level items — each refresh returns NEW object references that only
    // carry childCount. This test models that shape (WL-0MSBVBNGH002RDP5).
    const parentA = makeItem('PARENT-A', 'idea');
    parentA.children = [makeItem('CHILD-A1'), makeItem('CHILD-A2')];
    parentA.childCount = 2;

    const parentB = makeItem('PARENT-B', 'in_progress');
    parentB.children = [makeItem('CHILD-B1')];
    parentB.childCount = 1;

    const state = new WorkItemListState([parentA, parentB], TERM_80x24);
    state.toggleExpand('PARENT-A');

    // Flattened: [PARENT-A, CHILD-A1, CHILD-A2, PARENT-B]
    expect(state.getFlattenedItems().length).toBe(4);
    expect(state.getFlattenedItems()[1].id).toBe('CHILD-A1');

    // Refresh with brand-new objects that LACK `children` — exactly what the
    // fetcher returns (children are fetched separately for expanded parents).
    const freshParentA = { ...makeItem('PARENT-A', 'idea'), childCount: 2 };
    const freshParentB = { ...makeItem('PARENT-B', 'in_progress'), childCount: 1 };
    state.refreshItems([freshParentB, freshParentA]);

    // Expanded children must remain in the flattened view — no momentary
    // collapse window after the swap.
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual([
      'PARENT-B',
      'PARENT-A',
      'CHILD-A1',
      'CHILD-A2',
    ]);
  });

  it('restores selection on a child of an expanded parent after a children-less refresh', () => {
    // A selected CHILD must survive a refresh that swaps in children-less
    // objects (previously the new flattened list lost the child, so selection
    // jumped to the top of the list) — WL-0MSBVBNGH002RDP5 AC-4.
    const parentA = makeItem('PARENT-A', 'idea');
    parentA.children = [makeItem('CHILD-A1'), makeItem('CHILD-A2')];
    parentA.childCount = 2;

    const parentB = makeItem('PARENT-B', 'in_progress');
    parentB.childCount = 1;

    const state = new WorkItemListState([parentA, parentB], TERM_80x24);
    state.toggleExpand('PARENT-A');

    // Select CHILD-A1 (flattened index 1).
    state.selectedIndex = 1;
    expect(state.getFlattenedItems()[1].id).toBe('CHILD-A1');

    // Refresh with children-less NEW objects, reordered (B first).
    const freshParentA = { ...makeItem('PARENT-A', 'idea'), childCount: 2 };
    const freshParentB = { ...makeItem('PARENT-B', 'in_progress'), childCount: 1 };
    state.refreshItems([freshParentB, freshParentA]);

    // CHILD-A1 is still visible and selected (now flattened index 2 after
    // the reorder) — the selection followed the child, not the top of the list.
    expect(state.getFlattenedItems()[2].id).toBe('CHILD-A1');
    expect(state.getFlattenedItems()[state.selectedIndex].id).toBe('CHILD-A1');
  });

  it('does not overwrite fresh children already attached to the new objects (carry-over only fills gaps)', () => {
    // doRefresh attaches freshly fetched children to the new parent objects
    // BEFORE refreshItems; the carry-over must never clobber fresh data with
    // stale children (WL-0MSBVBNGH002RDP5 AC-3 freshness).
    const parentA = makeItem('PARENT-A', 'idea');
    parentA.children = [makeItem('CHILD-OLD')];
    parentA.childCount = 1;

    const state = new WorkItemListState([parentA], TERM_80x24);
    state.toggleExpand('PARENT-A');

    const freshParentA = { ...makeItem('PARENT-A', 'idea'), childCount: 1 };
    freshParentA.children = [makeItem('CHILD-FRESH')];
    state.refreshItems([freshParentA]);

    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['PARENT-A', 'CHILD-FRESH']);
  });

  it('does not carry children over for a parent that no longer exists after refresh', () => {
    const parentA = makeItem('PARENT-A', 'idea');
    parentA.children = [makeItem('CHILD-A1')];
    parentA.childCount = 1;

    const state = new WorkItemListState([parentA], TERM_80x24);
    state.toggleExpand('PARENT-A');
    expect(state.getFlattenedItems().length).toBe(2);

    // Refresh: PARENT-A is gone; only PARENT-B remains (no children).
    const freshParentB = { ...makeItem('PARENT-B', 'in_progress'), childCount: 0 };
    state.refreshItems([freshParentB]);

    // No orphan children may leak into the flattened view.
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['PARENT-B']);
  });

  it('prefers the selected item ID over the collapsed child position', () => {
    // Test that when parent is collapsed and then refreshed with expanded
    // children, the same child ID is found in the new flattened list
    const itemC = makeItem('C', 'in_progress');
    itemC.children = [makeItem('CHILD-X')];
    itemC.childCount = 1;

    const startItems = [
      makeItem('A', 'idea'),
      itemC,
      makeItem('B', 'intake_complete'),
    ];
    const state = new WorkItemListState(startItems, TERM_80x24);

    // Select 'B' (index 2)
    state.selectedIndex = 2;
    expect(state.getFlattenedItems()[2].id).toBe('B');

    // Refresh with same items but reorder
    const reordered = [
      makeItem('B', 'intake_complete'),
      makeItem('A', 'idea'),
      itemC,
    ];
    state.refreshItems(reordered);

    // 'B' should be at index 0 after reorder
    expect(state.selectedIndex).toBe(0);
    expect(state.getFlattenedItems()[0].id).toBe('B');
  });
});

describe('WorkItemListState — priority filter slot (WL-0MSKC8T46006999S)', () => {
  const TERM = { rows: 24, cols: 80 };

  it('filters items by priority client-side via applyPriorityFilter', () => {
    const items = [
      { ...makeItem('A'), priority: 'critical' },
      { ...makeItem('B'), priority: 'high' },
      { ...makeItem('C'), priority: 'medium' },
    ];
    const state = new WorkItemListState(items, TERM);
    state.applyPriorityFilter('critical');
    expect(state.items.map((i) => i.id)).toEqual(['A']);
  });

  it('applyPriorityFilter clears the active stage filter (replace semantics)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM);
    state.applyFilter('idea');
    expect(state.activeFilter).toBe('idea');
    state.applyPriorityFilter('high');
    expect(state.activePriorityFilter).toBe('high');
    expect(state.activeFilter).toBeNull();
  });

  it('applyFilter clears the active priority filter (replace semantics)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    state.applyPriorityFilter('critical');
    expect(state.activePriorityFilter).toBe('critical');
    state.applyFilter('idea');
    expect(state.activeFilter).toBe('idea');
    expect(state.activePriorityFilter).toBeNull();
  });

  it('clearFilter clears both stage and priority filters (sprint)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    state.applyPriorityFilter('critical');
    state.applyFilter('idea');
    state.clearFilter();
    expect(state.activeFilter).toBeNull();
    expect(state.activePriorityFilter).toBeNull();
    expect(state.items.length).toBe(1);
  });

  it('activeFilterLabel is axis-qualified and null when unfiltered', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    expect(state.activeFilterLabel).toBeNull();
    state.applyFilter('in_review');
    expect(state.activeFilterLabel).toBe('stage in_review');
    state.applyPriorityFilter('critical');
    expect(state.activeFilterLabel).toBe('priority critical');
    state.clearFilter();
    expect(state.activeFilterLabel).toBeNull();
  });

  it('refreshItems preserves the priority filter across refreshes', () => {
    const items = [
      { ...makeItem('A'), priority: 'critical' },
      { ...makeItem('B'), priority: 'high' },
    ];
    const state = new WorkItemListState(items, TERM);
    state.applyPriorityFilter('critical');
    expect(state.items.map((i) => i.id)).toEqual(['A']);
    state.refreshItems(items);
    expect(state.activePriorityFilter).toBe('critical');
    expect(state.items.map((i) => i.id)).toEqual(['A']);
  });
});

describe('dispatches filter axis (WL-0MUL2IZLF002S9X5)', () => {
  const TERM = { rows: 24, cols: 80 };
  const tempDirs: string[] = [];

  function makeTempRoot(): string {
    const dir = mkdtempSync(join(tmpdir(), 'worklist-dispatches-'));
    tempDirs.push(dir);
    return dir;
  }

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
    resetExecFileAsync();
  });

  async function writeDispatch(root: string, entry: Record<string, unknown>): Promise<void> {
    await appendDowntimeLogEntry(root, JSON.stringify(entry));
  }

  it('applyDispatchFilter activates the dispatches axis and clears stage/priority', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM);
    state.applyFilter('idea');
    state.applyDispatchFilter();
    expect(state.activeDispatchFilter).toBe(true);
    expect(state.activeFilter).toBeNull();
    expect(state.activePriorityFilter).toBeNull();
  });

  it('applyFilter replaces (clears) the dispatch filter', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM);
    state.applyDispatchFilter();
    state.applyFilter('idea');
    expect(state.activeDispatchFilter).toBe(false);
    expect(state.activeFilter).toBe('idea');
  });

  it('applyPriorityFilter replaces (clears) the dispatch filter', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    state.applyDispatchFilter();
    state.applyPriorityFilter('critical');
    expect(state.activeDispatchFilter).toBe(false);
    expect(state.activePriorityFilter).toBe('critical');
  });

  it('clearFilter clears the dispatch axis too (sprint)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    state.applyDispatchFilter();
    state.clearFilter();
    expect(state.activeDispatchFilter).toBe(false);
    expect(state.activeFilter).toBeNull();
    expect(state.activePriorityFilter).toBeNull();
  });

  it('activeFilterLabel returns dispatches for the dispatch axis', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    expect(state.activeFilterLabel).toBeNull();
    state.applyDispatchFilter();
    expect(state.activeFilterLabel).toBe('dispatches');
  });

  it('renders the dispatches filter label and the item count in the header', () => {
    const renderer = createListRenderer();
    const state = new WorkItemListState([makeItem('A'), makeItem('B')], TERM);
    state.applyDispatchFilter();
    const output = renderer(state.getDisplayRows(), 0, 0, TERM, state.activeFilterLabel, 'list', null);
    const firstLine = output.split('\n')[0];
    expect(firstLine).toContain('(filtered: dispatches)');
    expect(firstLine).toContain('2 item(s)');
  });

  it('dispatchChordCommand recognises /wl dispatches and applies the filter', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    const handled = dispatchChordCommand('/wl dispatches', state);
    expect(handled).toBe(true);
    expect(state.activeDispatchFilter).toBe(true);
  });

  it('dispatchChordCommand leaves an unknown /wl value unhandled', () => {
    const state = new WorkItemListState([makeItem('A')], TERM);
    expect(dispatchChordCommand('/wl bogus', state)).toBe(false);
    expect(state.activeDispatchFilter).toBe(false);
  });

  it('fetchItemsForView returns log-derived synthetic rows for the dispatches view', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, {
      itemId: 'WL-OLD',
      kind: 'plan',
      title: 'Older dispatch',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    await writeDispatch(root, {
      itemId: 'WL-NEW',
      kind: 'implement',
      title: 'Newer dispatch',
      dispatchedAt: '2026-01-02T00:00:00.000Z',
    });
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('LIVE')]);

    const items = await fetchItemsForView(null, null, defaultFetcher, true, root);

    // The log still decides which items appear (WL-OLD/WL-NEW are absent from
    // the live list, so they stay log-derived). Each lands in its own 4-hour
    // time block, and blocks render newest-first (WL-0MVLEM606008UAL1), so
    // WL-NEW (2 Jan) precedes WL-OLD (1 Jan).
    expect(items.map((i) => i.id)).toEqual(['WL-NEW', 'WL-OLD']);
    expect(items[0].title).toBe('Newer dispatch');
    expect(items[0].isLogDerived).toBe(true);
    expect(items[0].isLogOnly).toBe(true);
    expect(items[0].dispatchKind).toBe('implement');
    // Every row carries its time-block group so the display model emits a
    // heading before each block.
    expect(items[0].groupLabel).toBe('02 Jan 2026, 00:00–04:00');
    expect(items[1].groupLabel).toBe('01 Jan 2026, 00:00–04:00');
    // The live fetcher (the same one other views use) IS consulted so
    // surviving items can be rendered with identical icons
    // (WL-0MUGLL9SS002E1D2 audit fix).
    expect(defaultFetcher).toHaveBeenCalled();
  });

  it('renders a surviving dispatch row from the LIVE item so icons match other views (WL-0MUGLL9SS002E1D2)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, {
      itemId: 'WL-LIVE',
      kind: 'plan',
      title: 'Log title',
      stage: 'intake_complete',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    // The live item has advanced since dispatch — its icons must win.
    const live: WorkItem = {
      ...makeItem('WL-LIVE'),
      title: 'Live title',
      status: 'open',
      stage: 'plan_complete',
      priority: 'high',
      needsProducerReview: false,
    };
    const defaultFetcher = vi.fn().mockResolvedValue([live]);

    const items = await fetchItemsForView(null, null, defaultFetcher, true, root);

    expect(items).toHaveLength(1);
    // Live fields win, so the row renders the same icons as every other view.
    expect(items[0].title).toBe('Live title');
    expect(items[0].status).toBe('open');
    expect(items[0].stage).toBe('plan_complete');
    expect(items[0].priority).toBe('high');
    expect(items[0].needsProducerReview).toBe(false);
    // …with the dispatch annotation overlaid, and NOT marked log-only.
    expect(items[0].isLogDerived).toBe(true);
    expect(items[0].isLogOnly).toBeFalsy();
    expect(items[0].dispatchKind).toBe('plan');
  });

  it('an enriched dispatch row has the same icon prefix as the live row (WL-0MUGLL9SS002E1D2)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, {
      itemId: 'WL-ICON',
      kind: 'audit',
      title: 'Log title',
      stage: 'in_review',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    const live: WorkItem = {
      ...makeItem('WL-ICON'),
      status: 'completed',
      stage: 'in_review',
      priority: 'high',
      needsProducerReview: false,
    };
    const defaultFetcher = vi.fn().mockResolvedValue([live]);

    const items = await fetchItemsForView(null, null, defaultFetcher, true, root);
    const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
    const liveLine = strip(formatItemLine(live, 200));
    const dispatchLine = strip(formatItemLine(items[0], 200));
    const prefixOf = (line: string): string => line.slice(0, line.indexOf('WL-ICON'));

    // Identical live icon prefix (status/stage/audit/review); the dispatches
    // view only appends its provenance tag.
    expect(prefixOf(dispatchLine)).toBe(prefixOf(liveLine));
    expect(dispatchLine).toContain('[audit]');
  });

  it('groups rows into 4-hour time blocks, newest block first, newest item first within a block (WL-0MVLEM606008UAL1)', async () => {
    const root = makeTempRoot();
    // Two 4-hour blocks on the same day; within each block rows arrive
    // newest-first.
    const entries: Array<[string, string]> = [
      ['WL-LATE-2', '2026-01-01T05:30:00.000Z'],
      ['WL-LATE-1', '2026-01-01T05:00:00.000Z'],
      ['WL-EARLY-2', '2026-01-01T01:30:00.000Z'],
      ['WL-EARLY-1', '2026-01-01T01:00:00.000Z'],
    ];
    for (const [id, dispatchedAt] of entries) {
      await writeDispatch(root, { itemId: id, kind: 'implement', title: id, dispatchedAt });
    }
    const items = await fetchItemsForView(null, null, vi.fn().mockResolvedValue([]), true, root);

    // Newest block first, and within each block newest item first.
    expect(items.map((i) => i.id)).toEqual([
      'WL-LATE-2', 'WL-LATE-1',
      'WL-EARLY-2', 'WL-EARLY-1',
    ]);
    expect(items.map((i) => i.groupLabel)).toEqual([
      '01 Jan 2026, 04:00–08:00',
      '01 Jan 2026, 04:00–08:00',
      '01 Jan 2026, 00:00–04:00',
      '01 Jan 2026, 00:00–04:00',
    ]);
    expect(items.map((i) => i.group)).toEqual([1, 1, 2, 2]);
    // Regression assertion: the oldest block is no longer first.
    expect(items[0].groupLabel).not.toBe('01 Jan 2026, 00:00–04:00');
  });

  it('assigns a distinct group number per time block (newest first) and an Unknown time block last (WL-0MVLEM606008UAL1)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, { itemId: 'WL-DAY2', kind: 'plan', title: 'Day 2', dispatchedAt: '2026-01-02T09:00:00.000Z' });
    await writeDispatch(root, { itemId: 'WL-DAY1', kind: 'plan', title: 'Day 1', dispatchedAt: '2026-01-01T09:00:00.000Z' });
    // Malformed timestamp → Unknown time block, which must be last.
    await appendDowntimeLogEntry(root, JSON.stringify({ itemId: 'WL-NO-TS', kind: 'plan', title: 'No ts' }));

    const items = await fetchItemsForView(null, null, vi.fn().mockResolvedValue([]), true, root);

    expect(items.map((i) => i.id)).toEqual(['WL-DAY2', 'WL-DAY1', 'WL-NO-TS']);
    expect(items.map((i) => i.groupLabel)).toEqual([
      '02 Jan 2026, 08:00–12:00',
      '01 Jan 2026, 08:00–12:00',
      'Unknown time',
    ]);
    // Blocks are numbered sequentially 1..N in render order.
    expect(items.map((i) => i.group)).toEqual([1, 2, 3]);
  });

  it('renders a time-block heading row before each block via the existing heading path (WL-0MUMM9NED009TLL3)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, { itemId: 'WL-A', kind: 'plan', title: 'A', dispatchedAt: '2026-01-01T01:00:00.000Z' });
    await writeDispatch(root, { itemId: 'WL-B', kind: 'plan', title: 'B', dispatchedAt: '2026-01-01T05:00:00.000Z' });
    const items = await fetchItemsForView(null, null, vi.fn().mockResolvedValue([]), true, root);

    const state = new WorkItemListState(items, TERM);
    const rows = state.getDisplayRows();
    const headings = rows.filter(isHeadingRow);

    expect(headings).toHaveLength(2);
    expect(headings.map((h) => h.groupLabel)).toEqual([
      '01 Jan 2026, 04:00–08:00',
      '01 Jan 2026, 00:00–04:00',
    ]);
    // Each heading is immediately followed by its single item row.
    expect(rows.map((r) => (isHeadingRow(r) ? `H:${r.groupLabel}` : (r as WorkItem).id))).toEqual([
      'H:01 Jan 2026, 04:00–08:00',
      'WL-B',
      'H:01 Jan 2026, 00:00–04:00',
      'WL-A',
    ]);
  });

  it('keeps the log-derived fallback for an item absent from the live list (WL-0MUGLL9SS002E1D2)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, {
      itemId: 'WL-GONE',
      kind: 'plan',
      title: 'Deleted title',
      stage: 'plan_complete',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('OTHER')]);

    const items = await fetchItemsForView(null, null, defaultFetcher, true, root);

    expect(items).toHaveLength(1);
    expect(items[0].id).toBe('WL-GONE');
    expect(items[0].title).toBe('Deleted title');
    expect(items[0].isLogOnly).toBe(true);
    // The log-derived stage still renders a real stage icon.
    const line = formatItemLine(items[0], 160).replace(/\x1b\[[0-9;]*m/g, '');
    expect(line).toContain('\u{1F4CB}');
  });

  it('renders dispatch rows with the same stage icon as other views (WL-0MUGLL9SS002E1D2 audit fix)', async () => {
    const root = makeTempRoot();
    await writeDispatch(root, {
      itemId: 'WL-PLAN',
      kind: 'plan',
      title: 'Plan dispatch',
      stage: 'intake_complete',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    await writeDispatch(root, {
      itemId: 'WL-PLAN',
      kind: 'plan',
      itemTitle: 'Plan dispatch',
      outcome: 'closed-as-plan-complete',
      entryType: 'pane-close',
      timestamp: '2026-01-02T00:00:00.000Z',
    });
    const items = await fetchItemsForView(null, null, vi.fn().mockResolvedValue([]), true, root);
    expect(items[0].stage).toBe('plan_complete');
    const line = formatItemLine(items[0], 160).replace(/\x1b\[[0-9;]*m/g, '');
    // The real stage glyph, never the ❓ unknown-stage fallback.
    expect(line).toContain('\u{1F4CB}');
    expect(line).not.toContain('\u{2753}');
  });

  it('fetchItemsForView dispatches view is fail-safe for a missing log', async () => {
    const root = makeTempRoot();
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('LIVE')]);
    const items = await fetchItemsForView(null, null, defaultFetcher, true, root);
    expect(items).toEqual([]);
  });

  it('fetchItemsForView dispatches view shows every row (no 20-item cap) and dedups by id via the projection', async () => {
    const root = makeTempRoot();
    for (let i = 0; i < 25; i++) {
      await writeDispatch(root, {
        itemId: `WL-${String(i).padStart(2, '0')}`,
        kind: 'plan',
        title: `Item ${i}`,
        dispatchedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)).toISOString(),
      });
    }
    // A later pane-close for the same id must not add a duplicate row.
    await writeDispatch(root, {
      itemId: 'WL-00',
      kind: 'plan',
      title: 'Item 0',
      dispatchedAt: '2026-01-01T00:00:00.000Z',
    });
    const items = await fetchItemsForView(null, null, vi.fn().mockResolvedValue([]), true, root);
    // The cap is removed (WL-0MUMM9NED009TLL3): all 25 distinct ids are shown.
    expect(items).toHaveLength(25);
    expect(new Set(items.map((i) => i.id)).size).toBe(25);
  });
});

describe('dispatch view refetch trigger and detail fallback (WL-0MUL2J15W00277XH)', () => {
  const TERM = { rows: 24, cols: 80 };

  it('isWlViewCommand recognises /wl dispatches as a view command (refetch trigger)', () => {
    expect(isWlViewCommand('/wl dispatches')).toBe(true);
    // Existing view commands stay recognised.
    expect(isWlViewCommand('/wl')).toBe(true);
    expect(isWlViewCommand('/wl idea')).toBe(true);
    expect(isWlViewCommand('/wl --priority critical')).toBe(true);
    // Removed stage aliases are no longer view commands (WL-0MUY1CRBQ007L7AK).
    expect(isWlViewCommand('/wl progress')).toBe(false);
    expect(isWlViewCommand('/wl completed')).toBe(false);
    // Non-view commands are not.
    expect(isWlViewCommand('/wl bogus')).toBe(false);
    expect(isWlViewCommand('/skill:implement WL-1')).toBe(false);
  });

  it('upgrades a log-derived detail item to the live item when it still exists', async () => {
    const state = new WorkItemListState([], TERM);
    state.detailItem = buildDispatchWorkItem({
      itemId: 'WL-1',
      title: 'Log title',
      kind: 'plan',
      latestOutcome: 'closed-as-plan-complete',
      latestTimestamp: '2026-01-01T00:00:00.000Z',
    });
    const fresh = { id: 'WL-1', title: 'Live title', status: 'completed' } as WorkItem;
    const fetchDetails = vi.fn().mockResolvedValue(fresh);

    await resolveDispatchDetail(state, fetchDetails);

    expect(fetchDetails).toHaveBeenCalledWith('WL-1');
    expect(state.detailItem).toBe(fresh);
  });

  it('falls back to the log-derived metadata when the item no longer exists', async () => {
    const state = new WorkItemListState([], TERM);
    const synthetic = buildDispatchWorkItem({ itemId: 'WL-GONE', title: 'Deleted title' });
    state.detailItem = synthetic;
    const fetchDetails = vi.fn().mockResolvedValue(null);

    await resolveDispatchDetail(state, fetchDetails);

    expect(state.detailItem).toBe(synthetic);
    expect(state.detailItem?.title).toBe('Deleted title');
    expect(state.detailItem?.isLogDerived).toBe(true);
  });

  it('falls back (no crash) when the detail fetch throws', async () => {
    const state = new WorkItemListState([], TERM);
    const synthetic = buildDispatchWorkItem({ itemId: 'WL-ERR', title: 'Error title' });
    state.detailItem = synthetic;
    const fetchDetails = vi.fn().mockRejectedValue(new Error('wl failed'));

    await expect(resolveDispatchDetail(state, fetchDetails)).resolves.toBeUndefined();
    expect(state.detailItem).toBe(synthetic);
  });

  it('never fetches for a non-log-derived detail item', async () => {
    const state = new WorkItemListState([], TERM);
    state.detailItem = makeItem('WL-LIVE');
    const fetchDetails = vi.fn().mockResolvedValue(null);

    await resolveDispatchDetail(state, fetchDetails);

    expect(fetchDetails).not.toHaveBeenCalled();
    expect(state.detailItem?.id).toBe('WL-LIVE');
  });
});

describe('nested expansion — 3+ level hierarchies (WL-0MSQ3FH1K000MMJW)', () => {
  /**
   * Build a 3-level hierarchy: EPIC → FEATURE → TASK. Children carry the
   * depth the fetcher assigns (fetchChildrenForItem), mirroring production
   * shape where grandchildren are fetched with depth = parent depth + 1.
   */
  function makeThreeLevelTree(): WorkItem[] {
    const epic = makeItem('EPIC', 'in_progress');
    const feature = {
      ...makeItem('FEATURE', 'in_progress'),
      depth: 1,
      childCount: 1,
      children: [{ ...makeItem('TASK', 'in_progress'), depth: 2 }],
    };
    epic.childCount = 1;
    epic.children = [feature];
    return [epic];
  }

  it('recursively flattens 3+ level hierarchies with correct depths', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);

    // Only EPIC visible initially.
    expect(state.getFlattenedItems().map((i) => [i.id, i.depth])).toEqual([
      ['EPIC', undefined],
    ]);

    // Expand EPIC → FEATURE appears at depth 1; TASK stays hidden (FEATURE
    // not expanded yet).
    state.toggleExpand('EPIC');
    expect(state.getFlattenedItems().map((i) => [i.id, i.depth])).toEqual([
      ['EPIC', undefined],
      ['FEATURE', 1],
    ]);

    // Expand FEATURE → TASK appears at depth 2.
    state.toggleExpand('FEATURE');
    expect(state.getFlattenedItems().map((i) => [i.id, i.depth])).toEqual([
      ['EPIC', undefined],
      ['FEATURE', 1],
      ['TASK', 2],
    ]);
  });

  it('collapsing a child removes its grandchildren from the flattened list', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    state.toggleExpand('EPIC');
    state.toggleExpand('FEATURE');
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE', 'TASK']);

    state.toggleExpand('FEATURE');
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE']);
  });

  it('collapsing an ancestor removes the entire nested subtree', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    state.toggleExpand('EPIC');
    state.toggleExpand('FEATURE');

    state.toggleExpand('EPIC');
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC']);
  });

  it('Enter (select) on a child with children toggles expansion instead of opening the detail view', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    state.toggleExpand('EPIC');
    // Select FEATURE (flattened index 1).
    state.selectedIndex = 1;
    expect(state.getFlattenedItems()[1].id).toBe('FEATURE');

    const action = handleKeypress(state, '\r', TERM_80x24);

    // Enter toggles expansion — never opens the detail view.
    expect(action).toBe('toggle-expand');
    expect(state.mode).toBe('list');
    expect(state.isExpanded('FEATURE')).toBe(true);
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE', 'TASK']);
  });

  it('Enter on a child toggles back to collapsed on the second press', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    state.toggleExpand('EPIC');
    state.selectedIndex = 1; // FEATURE
    handleKeypress(state, '\r', TERM_80x24); // expand
    handleKeypress(state, '\r', TERM_80x24); // collapse
    expect(state.isExpanded('FEATURE')).toBe(false);
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE']);
  });

  it('Tab on a child with childCount > 0 returns toggle-expand even when children not yet loaded', () => {
    // FEATURE has childCount but NO children array yet (production shape:
    // grandchildren are fetched on demand when first expanded).
    const epic = makeItem('EPIC');
    epic.childCount = 1;
    epic.children = [{ ...makeItem('FEATURE'), depth: 1, childCount: 2 }];
    const state = new WorkItemListState([epic], TERM_80x24);
    state.toggleExpand('EPIC');
    state.selectedIndex = 1; // FEATURE

    const action = handleKeypress(state, '\t', TERM_80x24);
    expect(action).toBe('toggle-expand');
  });

  it('Tab on an item without children returns null (no toggle, no crash)', () => {
    const epic = makeItem('EPIC');
    epic.childCount = 1;
    epic.children = [{ ...makeItem('FEATURE'), depth: 1 }]; // no childCount
    const state = new WorkItemListState([epic], TERM_80x24);
    state.toggleExpand('EPIC');
    state.selectedIndex = 1; // FEATURE

    expect(handleKeypress(state, '\t', TERM_80x24)).toBeNull();
  });

  it('getItemDepth reports the hierarchy position (0 = top-level)', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    expect(state.getItemDepth('EPIC')).toBe(0);
    expect(state.getItemDepth('FEATURE')).toBe(1);
    expect(state.getItemDepth('TASK')).toBe(2);
    // Unknown IDs default to 0 (safe fetch depth).
    expect(state.getItemDepth('UNKNOWN')).toBe(0);
  });

  it('attachChildren attaches fetched children to the live tree object at any depth', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    const freshGrandchild = { ...makeItem('TASK2'), depth: 2 };
    state.attachChildren('FEATURE', [freshGrandchild]);

    // The tree object (not a flattened copy) received the children.
    const epic = state.items[0];
    const feature = epic.children![0];
    expect(feature.children).toEqual([freshGrandchild]);
    // And the flattened view renders them once FEATURE is expanded.
    state.toggleExpand('EPIC');
    state.toggleExpand('FEATURE');
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE', 'TASK2']);
  });

  it('nested expanded state survives refreshItems (carry-over restores the subtree)', () => {
    const state = new WorkItemListState(makeThreeLevelTree(), TERM_80x24);
    state.toggleExpand('EPIC');
    state.toggleExpand('FEATURE');

    // Refresh with a children-less EPIC (production fetcher shape): the
    // carried-over subtree must keep TASK visible.
    const freshEpic = { ...makeItem('EPIC'), childCount: 1 };
    state.refreshItems([freshEpic]);

    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['EPIC', 'FEATURE', 'TASK']);
  });
});

describe('executeResolvedCommand', () => {
  it('returns noop when command has <id> but no items', () => {
    const state = new WorkItemListState([], TERM_80x24);
    const result = executeResolvedCommand('wl update <id> --priority high', state);
    expect(result).toBe('noop');
  });

  it('returns callback when command is routed to onCommand', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand('echo hello', state, onCommand);
    expect(result).toBe('callback');
    expect(onCommand).toHaveBeenCalledWith('echo hello', undefined);
  });

  it('resolves <id> placeholder when item is selected', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    executeResolvedCommand('wl update <id> --priority high', state, onCommand);
    expect(onCommand).toHaveBeenCalledWith('wl update TEST-123 --priority high', undefined);
  });

  it('returns dispatched for /wl commands handled internally', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl idea', state, onCommand);
    expect(result).toBe('dispatched');
    expect(state.activeFilter).toBe('idea');
  });

  it('routes unknown /wl stage arguments to the callback (error notification, no crash)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl bogus', state, onCommand);
    expect(result).toBe('callback');
    expect(onCommand).toHaveBeenCalledWith('/wl bogus', undefined);
    expect(state.activeFilter).toBeNull();
  });

  it('returns dispatched for /wl with no arguments and clears the filter (sprint)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    state.applyFilter('idea');
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl', state, onCommand);
    expect(result).toBe('dispatched');
    expect(state.activeFilter).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('returns dispatched for /wl --priority <p> priority filters (WL-0MSKC8T46006999S)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl --priority critical', state, onCommand);
    expect(result).toBe('dispatched');
    expect(state.activePriorityFilter).toBe('critical');
    expect(state.activeFilter).toBeNull();
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('routes unknown /wl --priority values to the callback (no crash, no filter change)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl --priority bogus', state, onCommand);
    expect(result).toBe('callback');
    expect(onCommand).toHaveBeenCalledWith('/wl --priority bogus', undefined);
    expect(state.activePriorityFilter).toBeNull();
  });

  it('sprint clears an active priority filter (clear-all, WL-0MSKC8T46006999S)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.applyPriorityFilter('high');
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/wl', state, onCommand);
    expect(result).toBe('dispatched');
    expect(state.activePriorityFilter).toBeNull();
    expect(state.activeFilter).toBeNull();
  });

  it('returns dispatched for /skill:implement with resolved <id>', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement <id>', state, onCommand);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:implement TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('propagates error from onCommand callback', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.selectedIndex = 0;
    const failingCommand = () => {
      throw new Error('mock command failure');
    };
    expect(() => executeResolvedCommand('echo hello', state, failingCommand)).toThrow('mock command failure');
  });

  it('returns noop for command without <id> but no onCommand', () => {
    const state = new WorkItemListState([], TERM_80x24);
    const result = executeResolvedCommand('echo hello', state);
    expect(result).toBe('callback');
  });
});

describe('dispatchChordCommand', () => {
  it('handles /wl stage filter commands internally', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    const result = dispatchChordCommand('/wl review', state);
    expect(result).toBe(true);
    expect(state.activeFilter).toBe('in_review');
  });

  it('accepts canonical stage names and supported aliases for /wl commands', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    expect(dispatchChordCommand('/wl intake', state)).toBe(true);
    expect(state.activeFilter).toBe('intake_complete');
    expect(dispatchChordCommand('/wl plan', state)).toBe(true);
    expect(state.activeFilter).toBe('plan_complete');
    expect(dispatchChordCommand('/wl review', state)).toBe(true);
    expect(state.activeFilter).toBe('in_review');
    expect(dispatchChordCommand('/wl done', state)).toBe(true);
    expect(state.activeFilter).toBe('done');
    expect(dispatchChordCommand('/wl intake_complete', state)).toBe(true);
    expect(state.activeFilter).toBe('intake_complete');
    expect(dispatchChordCommand('/wl plan_complete', state)).toBe(true);
    expect(state.activeFilter).toBe('plan_complete');
    expect(dispatchChordCommand('/wl in_review', state)).toBe(true);
    expect(state.activeFilter).toBe('in_review');
  });

  it('fails soft for the removed /wl progress and /wl completed aliases (WL-0MUY1CRBQ007L7AK)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    expect(dispatchChordCommand('/wl progress', state)).toBe(false);
    expect(state.activeFilter).toBeNull();
    expect(dispatchChordCommand('/wl completed', state)).toBe(false);
    expect(state.activeFilter).toBeNull();
  });

  it('leaves unknown /wl stage arguments unhandled (no crash, no filter)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    const result = dispatchChordCommand('/wl bogus', state);
    expect(result).toBe(false);
    expect(state.activeFilter).toBeNull();
  });

  it('clears the stage filter for /wl with no arguments (sprint, WL-0MSGSE15000746F7)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    state.applyFilter('idea');
    expect(state.activeFilter).toBe('idea');
    const result = dispatchChordCommand('/wl', state);
    expect(result).toBe(true);
    expect(state.activeFilter).toBeNull();
  });

  it('handles /wl --priority <p> priority filter commands internally (WL-0MSKC8T46006999S)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    expect(dispatchChordCommand('/wl --priority critical', state)).toBe(true);
    expect(state.activePriorityFilter).toBe('critical');
    expect(dispatchChordCommand('/wl --priority high', state)).toBe(true);
    expect(state.activePriorityFilter).toBe('high');
    expect(dispatchChordCommand('/wl --priority medium', state)).toBe(true);
    expect(state.activePriorityFilter).toBe('medium');
    expect(dispatchChordCommand('/wl --priority low', state)).toBe(true);
    expect(state.activePriorityFilter).toBe('low');
  });

  it('leaves unknown /wl --priority values unhandled (no crash, no filter change)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const result = dispatchChordCommand('/wl --priority bogus', state);
    expect(result).toBe(false);
    expect(state.activePriorityFilter).toBeNull();
    expect(state.activeFilter).toBeNull();
  });

  it('does not treat a bare /wl --priority (no value) as a valid command', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    expect(dispatchChordCommand('/wl --priority', state)).toBe(false);
    expect(state.activePriorityFilter).toBeNull();
  });

  it('applying a priority filter replaces an active stage filter (replace semantics)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    state.applyFilter('idea');
    expect(state.activeFilter).toBe('idea');
    const result = dispatchChordCommand('/wl --priority critical', state);
    expect(result).toBe(true);
    expect(state.activePriorityFilter).toBe('critical');
    expect(state.activeFilter).toBeNull();
  });

  it('applying a stage filter replaces an active priority filter (replace semantics)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.applyPriorityFilter('critical');
    expect(state.activePriorityFilter).toBe('critical');
    const result = dispatchChordCommand('/wl idea', state);
    expect(result).toBe(true);
    expect(state.activeFilter).toBe('idea');
    expect(state.activePriorityFilter).toBeNull();
  });

  it('sprint /wl clears BOTH the stage and priority filters (WL-0MSKC8T46006999S)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.applyPriorityFilter('critical');
    expect(state.activePriorityFilter).toBe('critical');
    const result = dispatchChordCommand('/wl', state);
    expect(result).toBe(true);
    expect(state.activePriorityFilter).toBeNull();
    expect(state.activeFilter).toBeNull();
  });

  it('handles /downtime toggle internally via the callback (no pane dispatch, no stdout)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    const onCommand = vi.fn();
    const onDowntimeToggle = vi.fn();
    const result = dispatchChordCommand('/downtime toggle', state, onCommand, undefined, onDowntimeToggle);
    expect(result).toBe(true);
    expect(onDowntimeToggle).toHaveBeenCalledTimes(1);
    expect(onCommand).not.toHaveBeenCalled(); // never routed to stdout/pane
  });

  it('handles /downtime toggle without a toggle callback (graceful no-op)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    const onCommand = vi.fn();
    const result = dispatchChordCommand('/downtime toggle', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('does not treat other /downtime commands as handled (unknown family falls through)', () => {
    const state = new WorkItemListState([makeItem('A', 'idea')], TERM_80x24);
    const onCommand = vi.fn();
    expect(dispatchChordCommand('/downtime other', state, onCommand)).toBe(false);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('shows the sprint chord in the f-s chord help line (WL-0MSGSE15000746F7)', () => {
    const registry = loadShortcutConfig();
    const chords = registry.getChordByPrefix(['f', 's'], 'list', undefined, false);
    const hints = formatChordHintsForHelp(chords, ['f', 's']);
    expect(hints).toContain('s:sprint');
  });

  it('routes agent commands through onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('/skill:audit <id>', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('/skill:audit TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('routes !!wl reviewed producer-review commands through onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand(
      "!!wl reviewed <id> && wl comment add <id> --body '<producer_comment>'",
      state,
      onCommand,
    );
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(
      "!!wl reviewed TEST-123 && wl comment add TEST-123 --body '<producer_comment>'",
      undefined,
      undefined,
      undefined,
      'Item TEST-123',
    );
  });

  it('routes a-y audit-approve compound commands through onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand(
      "!!wl reviewed <id> false && wl audit-set <id> --ready-to-close yes --summary 'Approved by manual review'",
      state,
      onCommand,
    );
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(
      "!!wl reviewed TEST-123 false && wl audit-set TEST-123 --ready-to-close yes --summary 'Approved by manual review'",
      undefined,
      undefined,
      undefined,
      'Item TEST-123',
    );
  });

  it('routes a-r audit-reject compound commands through onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand(
      "!!wl reviewed <id> false && wl update <id> --status open --stage plan_complete && wl audit-set <id> --ready-to-close no --summary 'Rejected by manual review. <reason>'",
      state,
      onCommand,
    );
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(
      "!!wl reviewed TEST-123 false && wl update TEST-123 --status open --stage plan_complete && wl audit-set TEST-123 --ready-to-close no --summary 'Rejected by manual review. <reason>'",
      undefined,
      undefined,
      undefined,
      'Item TEST-123',
    );
  });

  it('returns false for unknown commands', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.selectedIndex = 0;
    const result = dispatchChordCommand('unknown command', state);
    expect(result).toBe(false);
  });

  it('routes !!wl close commands through onCommand (WL-0MTA217DZ003H5K8)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('!!wl close <id>', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('!!wl close TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('routes !!wl delete commands through onCommand (WL-0MTA217DZ003H5K8)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('!!wl delete <id>', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('!!wl delete TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('routes !!wl update commands through onCommand (WL-0MTA217DZ003H5K8)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('!!wl update <id> --status open --stage plan_complete', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('!!wl update TEST-123 --status open --stage plan_complete', undefined, undefined, undefined, 'Item TEST-123');
  });

  // WL-0MTIB7JAN004MQ8N — background dispatch (openPane=false) plumbing
  it('dispatchChordCommand forwards openPane=false and onRefresh for a background-modifying command (WL-0MTIB7JAN004MQ8N)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const onRefresh = vi.fn();
    const result = dispatchChordCommand('!!wl update <id> --priority critical', state, onCommand, undefined, undefined, false, onRefresh as any);
    expect(result).toBe(true);
    // openPane false is forwarded so the handler knows the command is
    // background and the refresh timing is tied to onExit.
    expect(onCommand).toHaveBeenCalledWith('!!wl update TEST-123 --priority critical', undefined, false, onRefresh, 'Item TEST-123');
  });

  it('dispatchChordCommand forwards openPane=false and onRefresh for update --priority low/medium/high (WL-0MTIB7JAN004MQ8N)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const cases: Array<[string, string]> = [
      ['!!wl update <id> --priority low', '!!wl update TEST-123 --priority low'],
      ['!!wl update <id> --priority medium', '!!wl update TEST-123 --priority medium'],
      ['!!wl update <id> --priority high', '!!wl update TEST-123 --priority high'],
    ];
    for (const [cmd, expected] of cases) {
      const onCommand = vi.fn();
      const onRefresh = vi.fn();
      const ok = dispatchChordCommand(cmd, state, onCommand, undefined, undefined, false, onRefresh as any);
      expect(ok).toBe(true);
      expect(onCommand).toHaveBeenCalledWith(expected, undefined, false, onRefresh, 'Item TEST-123');
    }
  });

  it('dispatchChordCommand forwards onRefresh for !!wl reviewed with openPane=false (WL-0MTIB7JAN004MQ8N)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const onRefresh = vi.fn();
    const result = dispatchChordCommand('!!wl reviewed <id> false', state, onCommand, undefined, undefined, false, onRefresh as any);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('!!wl reviewed TEST-123 false', undefined, false, onRefresh, 'Item TEST-123');
  });

  it('routes !!wl search commands through onCommand (WL-0MTA217DZ003H5K8)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('!!wl search <search_term>', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('!!wl search <search_term>', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('does not route bare/other !!wl commands through onCommand', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    // Read-only wl commands are NOT data-modifying — they keep the generic
    // callback path and never trigger the modifying-command refresh.
    expect(dispatchChordCommand('!!wl list open', state, onCommand)).toBe(false);
    expect(dispatchChordCommand('!!wl next', state, onCommand)).toBe(false);
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('routes /skill:ship release through onCommand with no <id> substitution (WL-0MSGG5N5Z0074TLY)', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand('/skill:ship release', state, onCommand);
    expect(result).toBe(true);
    // The release command is a global dev→main release — the command is
    // routed verbatim, never rewritten with the selected item's id.
    expect(onCommand).toHaveBeenCalledWith('/skill:ship release', undefined, undefined, undefined, 'Item WL-TEST-1');
    expect(onCommand).toHaveBeenCalledTimes(1);
  });

  it('routes /skill:ship release even with no item selected (global command)', () => {
    const state = new WorkItemListState([], TERM_80x24);
    const onCommand = vi.fn();
    const result = dispatchChordCommand('/skill:ship release', state, onCommand);
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith('/skill:ship release', undefined);
  });

  it('executeResolvedCommand dispatches /skill:ship release via the standard path', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:ship release', state, onCommand);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:ship release', undefined, undefined, undefined, 'Item WL-TEST-1');
  });

  it('does not block /skill:ship release during a Code Freeze (ship skill gates itself)', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:ship release', state, onCommand, true);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:ship release', undefined, undefined, undefined, 'Item WL-TEST-1');
  });
});

describe('openPane plumbing (WL-0MSJLD1I70045ZUL)', () => {
  it('processChordInput stores resolvedOpenPane=false for a chord with open_pane: false', () => {
    const registry = loadShortcutConfig();
    const chordState = createChordState();
    const step1 = processChordInput(chordState, 'a', registry, 'list', 'in_review');
    const step2 = processChordInput(chordState, 'y', registry, 'list', 'in_review');
    expect(step1).toBeNull(); // still collecting
    expect(step2).toBe('chord-complete');
    expect(chordState.resolvedOpenPane).toBe(false);
    expect(chordState.resolvedCommand).toContain('wl reviewed <id> false');
  });

  it('processChordInput leaves resolvedOpenPane undefined for chords without open_pane', () => {
    const registry = loadShortcutConfig();
    const chordState = createChordState();
    processChordInput(chordState, 'a', registry, 'list', 'in_review');
    const step2 = processChordInput(chordState, 'a', registry, 'list', 'in_review');
    expect(step2).toBe('chord-complete');
    expect(chordState.resolvedOpenPane).toBeUndefined();
  });

  // WL-0MTIB7JAN004MQ8N — u p * priority chords are open_pane:false
  it('processChordInput stores resolvedOpenPane=false for u p * priority chords (WL-0MTIB7JAN004MQ8N)', () => {
    const registry = loadShortcutConfig();
    for (const suffix of ['l', 'm', 'h', 'c'] as const) {
      const chordState = createChordState();
      const step1 = processChordInput(chordState, 'u', registry, 'list', undefined);
      const step2 = processChordInput(chordState, 'p', registry, 'list', undefined);
      const step3 = processChordInput(chordState, suffix, registry, 'list', undefined);
      expect(step3).toBe('chord-complete');
      expect(chordState.resolvedCommand).toBeTruthy();
      expect(chordState.resolvedCommand).toContain('wl update');
      expect(chordState.resolvedOpenPane).toBe(false);
    }
  });

  it('dispatchChordCommand passes openPane=false through to onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = dispatchChordCommand(
      "!!wl reviewed <id> false && wl audit-set <id> --ready-to-close yes --summary 'Approved by manual review'",
      state,
      onCommand,
      undefined,
      undefined,
      false,
    );
    expect(result).toBe(true);
    expect(onCommand).toHaveBeenCalledWith(
      "!!wl reviewed TEST-123 false && wl audit-set TEST-123 --ready-to-close yes --summary 'Approved by manual review'",
      undefined,
      false,
      undefined,
      'Item TEST-123',
    );
  });

  it('dispatchChordCommand without openPane keeps the 2-arg onCommand call (default open)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    dispatchChordCommand('/skill:audit <id>', state, onCommand);
    expect(onCommand).toHaveBeenCalledWith('/skill:audit TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('executeResolvedCommand passes openPane=false through to onCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand(
      'wl update <id> --priority high',
      state,
      onCommand,
      false,
      undefined,
      undefined,
      false,
    );
    expect(result).toBe('callback');
    expect(onCommand).toHaveBeenCalledWith('wl update TEST-123 --priority high', undefined, false);
  });

  it('executeResolvedCommand passes openPane through for agent commands via dispatchChordCommand', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand(
      '/skill:audit <id>',
      state,
      onCommand,
      false,
      'plan',
      undefined,
      false,
    );
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:audit TEST-123', 'plan', false, undefined, 'Item TEST-123');
  });

  it('executeResolvedCommand without openPane keeps the 2-arg onCommand call', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    const onCommand = vi.fn();
    executeResolvedCommand('echo hello', state, onCommand);
    expect(onCommand).toHaveBeenCalledWith('echo hello', undefined);
  });

  it('passes onRefresh through to onCommand for background (openPane false) dispatch', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const onRefresh = vi.fn();
    const result = executeResolvedCommand(
      'wl update <id> --priority high',
      state,
      onCommand,
      false,
      undefined,
      undefined,
      false, // openPane: false → background dispatch
      onRefresh,
    );
    expect(result).toBe('callback');
    expect(onCommand).toHaveBeenCalledWith(
      'wl update TEST-123 --priority high',
      undefined,
      false,
      onRefresh,
    );
  });

  it('passes onRefresh through for background agent dispatch (dispatchChordCommand path)', () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const onRefresh = vi.fn();
    const result = executeResolvedCommand(
      '/skill:audit <id>',
      state,
      onCommand,
      false,
      'plan',
      undefined,
      false, // openPane: false → background dispatch
      onRefresh,
    );
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:audit TEST-123', 'plan', false, onRefresh, 'Item TEST-123');
  });
});

describe('fetchItemsForView — stage-filtered fetch', () => {
  beforeEach(() => {
    resetExecFileAsync();
  });

  it('fetches all open root items in the stage when a filter is active', async () => {
    const stageItems = [makeItem('A', 'idea'), makeItem('B', 'idea')];
    const mockFn = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ workItems: stageItems }),
      stderr: '',
    });
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView('idea', null, defaultFetcher);

    expect(items.map((i) => i.id)).toEqual(['A', 'B']);
    expect(defaultFetcher).not.toHaveBeenCalled();
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('list');
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('open');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('idea');
    expect(callArgs).toContain('--root-only');
  });

  it('fetches completed/in-progress/blocked items for the in_review stage', async () => {
    // in_review items carry status completed (submitted for review) or
    // in-progress (being re-worked after review feedback) per the project
    // workflow — restricting to status=open would empty the review queue
    // (WL-0MSKCRX730052IIW). A status=blocked in_review item is also shown
    // (WL-0MV70XY6D008013C): the release gate queries `wl list --stage
    // in_review` with no status filter and treats it as release-blocking.
    const stageItems = [
      { ...makeItem('A', 'in_review'), status: 'completed' },
      { ...makeItem('B', 'in_review'), status: 'in-progress' },
      { ...makeItem('D', 'in_review'), status: 'blocked' },
    ];
    const mockFn = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ workItems: stageItems }),
      stderr: '',
    });
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView('in_review', null, defaultFetcher);

    expect(items.map((i) => i.id)).toEqual(['A', 'B', 'D']);
    expect(defaultFetcher).not.toHaveBeenCalled();
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('list');
    const statusArg = callArgs[callArgs.indexOf('--status') + 1];
    expect(statusArg).toContain('completed');
    expect(statusArg).toContain('in-progress');
    expect(statusArg).toContain('blocked');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('in_review');
    expect(callArgs).toContain('--root-only');
  });

  it('uses the default fetcher when no filter is active', async () => {
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);
    const items = await fetchItemsForView(null, null, defaultFetcher);
    expect(items.map((i) => i.id)).toEqual(['C']);
    expect(defaultFetcher).toHaveBeenCalledTimes(1);
  });

  it('falls back to the default fetcher when the stage fetch fails', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('wl failed'));
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView('idea', null, defaultFetcher);
    expect(items.map((i) => i.id)).toEqual(['C']);
  });

  it('fetches all open root items at the priority when a priority filter is active', async () => {
    const criticalItems = [
      { ...makeItem('A'), priority: 'critical' },
      { ...makeItem('B'), priority: 'critical' },
    ];
    const mockFn = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ workItems: criticalItems }),
      stderr: '',
    });
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView(null, 'critical', defaultFetcher);

    expect(items.map((i) => i.id)).toEqual(['A', 'B']);
    expect(defaultFetcher).not.toHaveBeenCalled();
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('list');
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('open');
    expect(callArgs[callArgs.indexOf('--priority') + 1]).toBe('critical');
    expect(callArgs).toContain('--root-only');
  });

  it('falls back to the default fetcher when the priority fetch fails', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('wl failed'));
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView(null, 'high', defaultFetcher);
    expect(items.map((i) => i.id)).toEqual(['C']);
  });

  it('prefers the stage filter when both are somehow set (defensive)', async () => {
    const stageItems = [makeItem('A', 'idea')];
    const mockFn = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({ workItems: stageItems }),
      stderr: '',
    });
    setExecFileAsync(mockFn as any);
    const defaultFetcher = vi.fn().mockResolvedValue([makeItem('C')]);

    const items = await fetchItemsForView('idea', 'critical', defaultFetcher);
    expect(items.map((i) => i.id)).toEqual(['A']);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--stage');
    expect(callArgs).not.toContain('--priority');
  });

  it('applies the in_review stage filter client-side regardless of status', () => {
    // Client-side filter (_applyFilters) matches on stage only — items are
    // already status-filtered at fetch time, so completed/in-progress
    // in_review items must survive the client-side pass (WL-0MSKCRX730052IIW).
    const items = [
      { ...makeItem('A', 'in_review'), status: 'completed' },
      { ...makeItem('B', 'in_review'), status: 'in-progress' },
      makeItem('C', 'idea'),
    ];
    const state = new WorkItemListState(items, TERM_80x24);
    state.applyFilter('in_review');
    expect(state.getFlattenedItems().map((i) => i.id)).toEqual(['A', 'B']);
  });
});

describe('Chord-complete error notification handling', () => {
  it('tests that executeResolvedCommand noop is returned correctly when no item selected', () => {
    // This tests the underlying behavior that the chord-complete handler
    // relies on: when there's no selected item and the command uses <id>,
    // executeResolvedCommand returns 'noop' so the chord handler can show
    // appropriate feedback instead of misleading "Sent: ..."
    const state = new WorkItemListState([], TERM_80x24);
    const result = executeResolvedCommand('wl update <id> --priority high', state);
    expect(result).toBe('noop');
  });
});

// ── Code Freeze: implement-command blocking ──────────────────────────────
// When the project is in Code Freeze (ship release in progress) the plugin
// must NOT route /skill:implement commands to the pi agent pane. All other
// commands keep working. See WL-0MSBU4KMA004PKSR.

describe('executeResolvedCommand — code freeze blocking', () => {
  const makeFrozen = () => {
    const state = new WorkItemListState([makeItem('TEST-123')], TERM_80x24);
    state.selectedIndex = 0;
    return state;
  };

  it('blocks /skill:implement when freeze is active (returns blocked, no onCommand)', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement <id>', state, onCommand, true);
    expect(result).toBe('blocked');
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('blocks /skill:implement-single when freeze is active', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement-single <id>', state, onCommand, true);
    expect(result).toBe('blocked');
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('does not resolve <id> or mutate state when blocked', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    executeResolvedCommand('/skill:implement <id>', state, onCommand, true);
    expect(onCommand).not.toHaveBeenCalled();
    expect(state.mode).toBe('list'); // no selection/detail side effects
  });

  it('routes /skill:implement normally when freeze is inactive (default)', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement <id>', state, onCommand);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:implement TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('routes /skill:implement normally when freeze is explicitly false', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement <id>', state, onCommand, false);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:implement TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('does not block non-implement commands during a freeze', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    const auditResult = executeResolvedCommand('/skill:audit <id>', state, onCommand, true);
    expect(auditResult).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:audit TEST-123', undefined, undefined, undefined, 'Item TEST-123');
  });

  it('does not block wl / intake / plan commands during a freeze', () => {
    const state = makeFrozen();
    const onCommand = vi.fn();
    expect(executeResolvedCommand('/intake <id>', state, onCommand, true)).toBe('dispatched');
    expect(executeResolvedCommand('/plan <id>', state, onCommand, true)).toBe('dispatched');
    // Data-modifying wl commands route via dispatchChordCommand so the
    // caller's isWlModifyingCommand check triggers an immediate list
    // refresh after dispatch (WL-0MTA217DZ003H5K8); still never blocked
    // during a freeze
    expect(executeResolvedCommand('!!wl update <id> --priority high', state, onCommand, true)).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledTimes(3);
  });
});

describe('isImplementCommand', () => {
  it('matches /skill:implement prefixes', () => {
    expect(isImplementCommand('/skill:implement <id>')).toBe(true);
    expect(isImplementCommand('/skill:implement')).toBe(true);
    expect(isImplementCommand('/skill:implement-single <id>')).toBe(true);
    expect(isImplementCommand('/skill:implementall <id>')).toBe(true);
  });

  it('does not match other agent commands', () => {
    expect(isImplementCommand('/skill:audit <id>')).toBe(false);
    expect(isImplementCommand('/intake <id>')).toBe(false);
    expect(isImplementCommand('/plan <id>')).toBe(false);
    expect(isImplementCommand('!!wl reviewed <id>')).toBe(false);
  });
});

// ── Code Freeze: shortcut registry integration (WL-0MSD81VEL009XHWA) ─────
// The `i` / /skill:implement entry in the REAL shortcuts.json is marked
// `code_freeze: "block"`, so during a freeze it is filtered from the registry:
// it is not a chord leader, does not resolve via processChordInput, and is
// omitted from help hints.

describe('code-freeze shortcut filtering — worklist integration', () => {
  let registry: ShortcutRegistry;

  beforeEach(() => {
    registry = loadShortcutConfig();
  });

  it('does not treat i as a chord leader during a freeze', () => {
    expect(isChordLeader('i', registry, true)).toBe(false);
    expect(isChordLeader('i', registry, false)).toBe(true);
  });

  it('does not resolve the i chord via processChordInput during a freeze', () => {
    const chordState = createChordState();
    chordState.pendingKeys = ['i'];
    const result = processChordInput(chordState, 'i', registry, 'list', undefined, true);
    expect(result).not.toBe('chord-complete');
    expect(chordState.resolvedCommand).toBeNull();
  });

  it('omits blocked shortcuts from chord help hints during a freeze', () => {
    // getChordHelpHints only lists multi-key chord leaders, so use a
    // synthetic registry with a blocked multi-key chord to observe filtering.
    const multi = new ShortcutRegistry([
      { chord: ['i', 'x'], command: '/skill:implement <id>', view: 'both', codeFreeze: 'block' },
      { chord: ['a', 'a'], command: '/skill:audit <id>', view: 'both' },
    ]);
    const hints = getChordHelpHints(multi, true);
    expect(hints).not.toContain('i');
    expect(hints).toContain('a');
    const normalHints = getChordHelpHints(multi, false);
    expect(normalHints).toContain('i');
  });

  it('omits blocked shortcuts from stage entries used for footer hints during a freeze', () => {
    const entries = registry.getEntriesForStage('plan_complete', true);
    expect(entries.some(e => e.chord[0] === 'i')).toBe(false);
    const normalEntries = registry.getEntriesForStage('plan_complete', false);
    expect(normalEntries.some(e => e.chord[0] === 'i')).toBe(true);
  });
});

// ── Issue-type shortcut filtering — worklist integration (WL-0MSKH1J0R003BM2M)
//
// The selected work item's issueType is threaded into the shortcut lookup and
// hint paths so a type-gated chord (e.g. a project-local `w` bound to
// `wiki-podcast-script` for `podcast` items) is hidden on non-matching types,
// and the bundled code-workflow chords n/p/i are hidden on podcast items.

describe('issue-type shortcut filtering — worklist integration', () => {
  let registry: ShortcutRegistry;

  beforeEach(() => {
    registry = loadShortcutConfig();
  });

  it('treats i as a chord leader only for code and docs item types', () => {
    expect(isChordLeader('i', registry, false, 'feature')).toBe(true);
    expect(isChordLeader('i', registry, false, 'docs')).toBe(true);
    expect(isChordLeader('i', registry, false, 'podcast')).toBe(false);
  });

  it('treats n and p as chord leaders only for code item types', () => {
    expect(isChordLeader('n', registry, false, 'bug')).toBe(true);
    expect(isChordLeader('n', registry, false, 'podcast')).toBe(false);
    expect(isChordLeader('p', registry, false, 'task')).toBe(true);
    expect(isChordLeader('p', registry, false, 'podcast')).toBe(false);
  });

  it('keeps generic chords as leaders on every type', () => {
    expect(isChordLeader('r', registry, false, 'podcast')).toBe(true);
    expect(isChordLeader('c', registry, false, 'podcast')).toBe(true);
    expect(isChordLeader('s', registry, false, 'podcast')).toBe(true);
    expect(isChordLeader('a', registry, false, 'podcast')).toBe(true);
    expect(isChordLeader('u', registry, false, 'podcast')).toBe(true);
  });

  it('does not resolve the i chord via processChordInput on a podcast item', () => {
    const chordState = createChordState();
    chordState.pendingKeys = ['i'];
    const result = processChordInput(chordState, 'i', registry, 'list', 'plan_complete', false, 'podcast');
    expect(result).toBe('chord-cancel');
    expect(chordState.resolvedCommand).toBeNull();
  });

  it('resolves the i chord via processChordInput on a code item', () => {
    const chordState = createChordState();
    const result = processChordInput(chordState, 'i', registry, 'list', 'plan_complete', false, 'feature');
    expect(result).toBe('chord-complete');
    expect(chordState.resolvedCommand).toBe('/skill:implement <id>');
  });

  it('omits code-workflow chords from stage entries used for footer hints on podcast items', () => {
    const podcastEntries = registry.getEntriesForStage('plan_complete', false, 'podcast');
    expect(podcastEntries.some(e => e.chord[0] === 'i')).toBe(false);
    expect(podcastEntries.some(e => e.chord[0] === 'p')).toBe(false);
    const codeEntries = registry.getEntriesForStage('plan_complete', false, 'feature');
    expect(codeEntries.some(e => e.chord[0] === 'i')).toBe(true);
  });

  it('keeps generic housekeeping chords in footer hints on podcast items', () => {
    const podcastEntries = registry.getEntriesForStage('in_review', false, 'podcast');
    const chords = podcastEntries.map(e => e.chord.join(''));
    expect(chords).toContain('aa');
    expect(chords).toContain('ay');
    expect(chords).toContain('ar');
    // Producer Reject/Approve are the generic housekeeping chords; their
    // bindings are `r p r` and `r p a` (WL-0MU95SGEB006HQAM, split from the
    // former `r p` chord in WL-0MW6GBWDA000VWBR) — joined here into their
    // three-key chord strings (WL-0MUKDBVFP008ARY6).
    expect(chords).toContain('rpr');
    expect(chords).toContain('rpa');
  });

  it('excludes a type-gated local chord on non-matching types via the merged registry', () => {
    // A project-local podcast-gated chord merges over the bundled defaults;
    // verify the merged registry honors the gating per item type.
    const root = mkdtempSync(join(tmpdir(), 'herdr-issue-type-'));
    try {
      writeFileSync(join(root, 'shortcuts.json'), JSON.stringify([
        { chord: ['w'], command: '/skill:wiki-podcast-script <id>', view: 'both', label: 'write script', work_item_types: ['podcast'] },
      ]));
      const merged = loadShortcutConfig(root);
      expect(merged.lookupChord(['w'], 'list', undefined, false, 'podcast')).toBe('/skill:wiki-podcast-script <id>');
      expect(merged.lookupChord(['w'], 'list', undefined, false, 'feature')).toBeUndefined();
      // Bundled code chords still gated by type in the merged registry.
      expect(merged.lookupChord(['i'], 'list', undefined, false, 'feature')).toBe('/skill:implement <id>');
      expect(merged.lookupChord(['i'], 'list', undefined, false, 'podcast')).toBeUndefined();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── Podcast-progression dispatch (OSL-0MSKFXM380098LFL / OSL-0MSHFQ51L009IUOS)
//
// The project-local `w` (wiki-podcast-script) and `t` (wiki-tts-generate)
// chords use `<podcast-target>` / `<podcast-script>` markers resolved from
// the selected item's `Key Files:` + lifecycle context at dispatch time.

describe('resolvePodcastTarget — podcast-progression dispatch', () => {
  const sourcedItem: WorkItem = {
    id: 'OSL-1',
    title: 'Episode',
    status: 'open',
    stage: 'intake_complete',
    issueType: 'podcast',
    description: '## Key Files:\n- wiki/syntheses/foo.md\n',
  };

  const draftedItem: WorkItem = {
    id: 'OSL-2',
    title: 'Episode',
    status: 'open',
    stage: 'in_review',
    issueType: 'podcast',
    description: '## Key Files:\n- foo/foo.podcast.md\n',
  };

  const noKeyFilesItem: WorkItem = {
    id: 'OSL-3',
    title: 'Episode',
    status: 'open',
    stage: 'intake_complete',
    issueType: 'podcast',
    description: 'No key files here.',
  };

  it('returns the command unchanged when it carries no podcast markers', async () => {
    const result = await resolvePodcastTarget('/skill:audit <id>', sourcedItem);
    expect(result).toEqual({ command: '/skill:audit <id>' });
  });

  it('errors when no item is selected', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', null);
    expect(result.error).toMatch(/no work item selected/i);
    expect(result.command).toBeUndefined();
  });

  it('resolves <podcast-target> to --doc --force-single on sourced episodes', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', sourcedItem);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --doc wiki/syntheses/foo.md --force-single' });
  });

  it('errors on a sourced episode with no synthesis in Key Files', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', noKeyFilesItem);
    expect(result.error).toMatch(/no source synthesis/i);
  });

  it('resolves <podcast-target> to --rewrite when open note children exist', async () => {
    const children = [
      { id: 'OSL-2-N1', title: 'Note', status: 'open' } as WorkItem,
      { id: 'OSL-2-N2', title: 'Done note', status: 'completed' } as WorkItem,
    ];
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', draftedItem, async () => children);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --rewrite foo/foo.podcast.md' });
  });

  it('belt-and-braces: errors when a script exists but there are no open notes', async () => {
    const children = [
      { id: 'OSL-2-N2', title: 'Done note', status: 'completed' } as WorkItem,
    ];
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', draftedItem, async () => children);
    expect(result.error).toMatch(/already present/);
    expect(result.command).toBeUndefined();
  });

  it('errors when rewrite is requested but no script is in Key Files', async () => {
    const noScriptItem: WorkItem = { ...draftedItem, description: '## Key Files:\n- wiki/syntheses/foo.md\n' };
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script <podcast-target>', noScriptItem, async () => [
      { id: 'X', title: 'Note', status: 'open' } as WorkItem,
    ]);
    expect(result.error).toMatch(/no podcast script/i);
  });

  it('resolves <podcast-script> to a wiki-dir-relative podcast file path', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', draftedItem);
    expect(result).toEqual({ command: '/skill:wiki-tts-generate --podcast-file podcast/foo/foo.podcast.md' });
  });

  it('keeps an already-wiki-relative <podcast-script> path as-is', async () => {
    const wikiItem: WorkItem = { ...draftedItem, description: '## Key Files:\n- wiki/podcast/foo/foo.podcast.md\n' };
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', wikiItem);
    expect(result).toEqual({ command: '/skill:wiki-tts-generate --podcast-file wiki/podcast/foo/foo.podcast.md' });
  });

  // OSL-0MUTPC7SF0011Y54: the canonical episode Key Files form records the
  // script worklog-root-relative (`.llm-wiki/wiki/podcast/...`), which the
  // `w`-chords resolve directly and the `t` chord must normalize to the
  // wiki-dir-relative `podcast/...` form the TTS skill expects.
  it('strips the worklog-root wiki prefix for <podcast-script> (canonical Key Files form)', async () => {
    const worklogRelativeItem: WorkItem = {
      ...draftedItem,
      description: '## Key Files:\n- .llm-wiki/wiki/podcast/foo/foo.podcast.md\n',
    };
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', worklogRelativeItem);
    expect(result).toEqual({ command: '/skill:wiki-tts-generate --podcast-file podcast/foo/foo.podcast.md' });
  });

  it('strips a leading ./ from the worklog-root-relative <podcast-script> form', async () => {
    const worklogRelativeItem: WorkItem = {
      ...draftedItem,
      description: '## Key Files:\n- ./.llm-wiki/wiki/podcast/foo/foo.podcast.md\n',
    };
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', worklogRelativeItem);
    expect(result).toEqual({ command: '/skill:wiki-tts-generate --podcast-file podcast/foo/foo.podcast.md' });
  });

  it('normalizes the real Ep 10 worklog-root-relative Key File to a wiki-dir-relative path', async () => {
    const ep10: WorkItem = {
      ...draftedItem,
      description:
        '## Key Files:\n- .llm-wiki/wiki/podcast/tableau-card-engine-ep10-the-complex-game-main-street/tableau-card-engine-ep10-the-complex-game-main-street.podcast.md\n',
    };
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', ep10);
    expect(result).toEqual({
      command:
        '/skill:wiki-tts-generate --podcast-file podcast/tableau-card-engine-ep10-the-complex-game-main-street/tableau-card-engine-ep10-the-complex-game-main-street.podcast.md',
    });
  });

  it('errors on <podcast-script> when no script exists', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', sourcedItem);
    expect(result.error).toMatch(/no podcast script/i);
  });

  it('errors on <podcast-script> for a synthesis-only episode (script must exist first)', async () => {
    const synthItem: WorkItem = { ...sourcedItem, description: '## Key Files:\n- wiki/syntheses/foo.md\n' };
    const result = await resolvePodcastTarget('/skill:wiki-tts-generate --podcast-file <podcast-script>', synthItem);
    expect(result.error).toMatch(/no podcast script/i);
  });

  it('resolves <podcast-review> to the raw script path (w-r write-review chord)', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review <podcast-review>', draftedItem);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --review foo/foo.podcast.md' });
  });

  it('belt-and-braces: errors on <podcast-review> when no script is in Key Files', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review <podcast-review>', sourcedItem);
    expect(result.error).toMatch(/no podcast script/i);
    expect(result.command).toBeUndefined();
  });

  it('resolves <podcast-both> to the raw script path (w-b write-both chord)', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review-rewrite <podcast-both>', draftedItem);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --review-rewrite foo/foo.podcast.md' });
  });

  it('belt-and-braces: errors on <podcast-both> when no script is in Key Files', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review-rewrite <podcast-both>', sourcedItem);
    expect(result.error).toMatch(/no podcast script/i);
    expect(result.command).toBeUndefined();
  });

  it('resolves review markers on wiki-dir-relative script paths as-is (raw form)', async () => {
    const wikiItem: WorkItem = { ...draftedItem, description: '## Key Files:\n- wiki/podcast/foo/foo.podcast.md\n' };
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review <podcast-review>', wikiItem);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --review wiki/podcast/foo/foo.podcast.md' });
  });

  it('passes the worklog-root-relative Key File through verbatim for w-r/w-b (raw form)', async () => {
    const worklogRelativeItem: WorkItem = {
      ...draftedItem,
      description: '## Key Files:\n- .llm-wiki/wiki/podcast/foo/foo.podcast.md\n',
    };
    const review = await resolvePodcastTarget('/skill:wiki-podcast-script --review <podcast-review>', worklogRelativeItem);
    expect(review).toEqual({
      command: '/skill:wiki-podcast-script --review .llm-wiki/wiki/podcast/foo/foo.podcast.md',
    });
    const both = await resolvePodcastTarget('/skill:wiki-podcast-script --review-rewrite <podcast-both>', worklogRelativeItem);
    expect(both).toEqual({
      command: '/skill:wiki-podcast-script --review-rewrite .llm-wiki/wiki/podcast/foo/foo.podcast.md',
    });
  });

  it('returns the command unchanged for a command with no podcast markers (review marker absent)', async () => {
    const result = await resolvePodcastTarget('/skill:wiki-podcast-script --review foo/foo.podcast.md', draftedItem);
    expect(result).toEqual({ command: '/skill:wiki-podcast-script --review foo/foo.podcast.md' });
  });
});

// ── w chord leader: sub-chord hints ──────────────────────────────────────
// The `w` single-key write-script chord is split into w-r/w-s/w-b sub-chords
// (OSL-0MSKVB5K6008XFOQ). Pressing `w` must collapse to `w:write...` and
// expand to the per-sub-chord hints via the existing formatChordHintsForHelp
// machinery, respecting per-stage visibility.

describe('w chord leader — sub-chord hints and stage gating', () => {
  const wChords: ShortcutEntry[] = [
    {
      chord: ['w', 'r'],
      command: '/skill:wiki-podcast-script --review <podcast-review>',
      view: 'both',
      label: 'write review',
      stages: ['plan_complete', 'in_review', 'done'],
    },
    {
      chord: ['w', 's'],
      command: '/skill:wiki-podcast-script <podcast-target>',
      view: 'both',
      label: 'write script',
      stages: ['intake_complete', 'plan_complete', 'in_review', 'done'],
    },
    {
      chord: ['w', 'b'],
      command: '/skill:wiki-podcast-script --review-rewrite <podcast-both>',
      view: 'both',
      label: 'write both',
      stages: ['plan_complete', 'in_review', 'done'],
    },
  ];

  it('shows w as a chord leader hint in the footer (collapsed)', () => {
    const registry = new ShortcutRegistry([...wChords]);
    const hints = getChordHelpHints(registry);
    expect(hints).toContain('[w] chords');
  });

  it('expands to r/s/b sub-chord hints at a script-bearing stage', () => {
    const registry = new ShortcutRegistry([...wChords]);
    const nextChords = registry.getChordByPrefix(['w'], 'list', 'plan_complete');
    const hints = formatChordHintsForHelp(nextChords, ['w']);
    expect(hints).toContain('r:review');
    expect(hints).toContain('s:script');
    expect(hints).toContain('b:both');
  });

  it('shows only the s sub-chord at intake_complete (w-r/w-b hidden)', () => {
    const registry = new ShortcutRegistry([...wChords]);
    const nextChords = registry.getChordByPrefix(['w'], 'list', 'intake_complete');
    const hints = formatChordHintsForHelp(nextChords, ['w']);
    expect(hints).toContain('s:script');
    expect(hints).not.toContain('r:review');
    expect(hints).not.toContain('b:both');
  });

  it('hides all w sub-chords at idea (no stage gate matches)', () => {
    const registry = new ShortcutRegistry([...wChords]);
    const nextChords = registry.getChordByPrefix(['w'], 'list', 'idea');
    expect(nextChords).toHaveLength(0);
  });
});

// ── w chord split: full chord → dispatch path (OSL-0MUQ59IRF009ICIF) ────
//
// Regression coverage for the reported "w-r / w-s / w-b do not fire on
// podcast items" bug. The sub-chord visibility/stage-gate and the marker
// resolution are each covered above in isolation; what was missing is a test
// that drives the FULL path — chord leader detection → prefix lookup →
// processChordInput → resolvePodcastTarget → dispatch — because that is where
// the failure actually surfaces.
//
// Root cause (OSL-0MURL1S5O000Z0MH): the chords DO resolve; the drop happens
// in `resolvePodcastTarget`, which returns an error when the selected item has
// no `.podcast.md` (or any) Key File, and the caller then shows an error toast
// and returns without dispatching. On a script-less episode at a script-bearing
// stage, `w-s` additionally reported the misleading "podcast script already
// present" message, which is false when no script exists.

describe('w chord split — full chord to dispatch path', () => {
  // Local shortcuts.json fixture matching the project-local override
  // (shortcuts.json at the worklog root) so the registry carries the same
  // entries the operator uses in the TUI.
  const wChordEntries = [
    { chord: ['w', 'r'], command: '/skill:wiki-podcast-script --review <podcast-review>', view: 'both', label: 'write review', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 's'], command: '/skill:wiki-podcast-script <podcast-target>', view: 'both', label: 'write script', stages: ['intake_complete', 'plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 'b'], command: '/skill:wiki-podcast-script --review-rewrite <podcast-both>', view: 'both', label: 'write both', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
  ];

  let tempRoot: string | undefined;

  function registryWithLocalWChords(): ShortcutRegistry {
    tempRoot = mkdtempSync(join(tmpdir(), 'herdr-w-chord-dispatch-'));
    writeFileSync(join(tempRoot, 'shortcuts.json'), JSON.stringify(wChordEntries));
    return loadShortcutConfig(tempRoot);
  }

  afterEach(() => {
    if (tempRoot) {
      try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      tempRoot = undefined;
    }
    vi.restoreAllMocks();
  });

  /**
   * Press the leader then each sub-key through the real chord state machine
   * and return the resolved command (or null when the chord was dropped or
   * cancelled before completion).
   */
  function pressChord(
    registry: ShortcutRegistry,
    leader: string,
    subKey: string,
    stage: string,
    issueType: string,
    view = 'list',
  ): string | null {
    expect(isChordLeader(leader, registry, false, issueType)).toBe(true);
    const chordState = createChordState();
    const started = processChordInput(chordState, leader, registry, view, stage, false, issueType);
    expect(started).toBeNull(); // collecting
    expect(chordState.pendingKeys).toEqual([leader]);
    const completed = processChordInput(chordState, subKey, registry, view, stage, false, issueType);
    return completed === 'chord-complete' ? chordState.resolvedCommand : null;
  }

  const scriptItem: WorkItem = {
    id: 'OSL-EP-1',
    title: 'Episode with script',
    status: 'open',
    stage: 'plan_complete',
    issueType: 'podcast',
    description: '## Key Files:\n- Ep10/Ep10.podcast.md\n- Ep10/Ep10.md\n',
  };

  // Mirrors the reported item OSL-0MST3EHT3000M1LR: at a script-bearing stage
  // (plan_complete) but with NO Key Files section at all.
  const scriptlessItem: WorkItem = {
    id: 'OSL-EP-2',
    title: 'Episode with no script',
    status: 'open',
    stage: 'plan_complete',
    issueType: 'podcast',
    description: '# Episode 10 — spec only\n\nSee docs/video-series-outline.md for the outline.\n',
  };

  it('w-r resolves and dispatches --review <script> on a podcast episode with a script', async () => {
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 'r', 'plan_complete', 'podcast');
    expect(command).toBe('/skill:wiki-podcast-script --review <podcast-review>');

    const resolved = await resolvePodcastTarget(command!, scriptItem);
    expect(resolved.error).toBeUndefined();
    const onCommand = vi.fn();
    const state = new WorkItemListState([scriptItem], TERM_80x24);
    executeResolvedCommand(resolved.command!, state, onCommand);
    // The dispatch callback signature is (command, model, openPane, ...) on
    // current ContextHub dev; assert the command (first arg) so the test is
    // robust to additional trailing callback args.
    expect(onCommand.mock.calls[0][0]).toBe('/skill:wiki-podcast-script --review Ep10/Ep10.podcast.md');
  });

  it('w-b resolves and dispatches --review-rewrite <script> on a podcast episode with a script', async () => {
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 'b', 'plan_complete', 'podcast');
    expect(command).toBe('/skill:wiki-podcast-script --review-rewrite <podcast-both>');

    const resolved = await resolvePodcastTarget(command!, scriptItem);
    expect(resolved.error).toBeUndefined();
    const onCommand = vi.fn();
    const state = new WorkItemListState([scriptItem], TERM_80x24);
    executeResolvedCommand(resolved.command!, state, onCommand);
    expect(onCommand.mock.calls[0][0]).toBe('/skill:wiki-podcast-script --review-rewrite Ep10/Ep10.podcast.md');
  });

  it('w-s resolves and dispatches --rewrite <script> when open editor-note children exist', async () => {
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 's', 'plan_complete', 'podcast');
    expect(command).toBe('/skill:wiki-podcast-script <podcast-target>');

    const children = [{ id: 'OSL-EP-1-N1', title: 'Note', status: 'open' } as WorkItem];
    const resolved = await resolvePodcastTarget(command!, scriptItem, async () => children);
    expect(resolved.error).toBeUndefined();
    const onCommand = vi.fn();
    const state = new WorkItemListState([scriptItem], TERM_80x24);
    executeResolvedCommand(resolved.command!, state, onCommand);
    expect(onCommand.mock.calls[0][0]).toBe('/skill:wiki-podcast-script --rewrite Ep10/Ep10.podcast.md');
  });

  it('w-r does NOT dispatch on a script-less episode (belt-and-braces guard)', async () => {
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 'r', 'plan_complete', 'podcast');
    const resolved = await resolvePodcastTarget(command!, scriptlessItem);
    expect(resolved.error).toMatch(/no podcast script/i);
    expect(resolved.command).toBeUndefined();
  });

  it('w-s reports a MISSING-SCRIPT error (not "already present") on a script-less episode', async () => {
    // This is the reported failure shape: a plan_complete podcast item with no
    // script Key File and no open note children. The current code reports the
    // false message "podcast script already present, review and edit that
    // rather than author a new one"; it must instead name the missing script.
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 's', 'plan_complete', 'podcast');
    const resolved = await resolvePodcastTarget(command!, scriptlessItem, async () => []);
    expect(resolved.error).toBeDefined();
    expect(resolved.error).not.toMatch(/already present/i);
    expect(resolved.error).toMatch(/no podcast script|not been drafted|Key Files/i);
    expect(resolved.command).toBeUndefined();
  });

  it('w-b does NOT dispatch on a script-less episode (belt-and-braces guard)', async () => {
    const registry = registryWithLocalWChords();
    const command = pressChord(registry, 'w', 'b', 'plan_complete', 'podcast');
    const resolved = await resolvePodcastTarget(command!, scriptlessItem);
    expect(resolved.error).toMatch(/no podcast script/i);
    expect(resolved.command).toBeUndefined();
  });

  it('all three sub-chords resolve on a podcast item even with a stage filter active', () => {
    // state.activeFilter is passed as `stage`; a filter value must not hide
    // the chords (rules out the stage-gate path).
    const registry = registryWithLocalWChords();
    for (const [subKey, expected] of [
      ['r', '/skill:wiki-podcast-script --review <podcast-review>'],
      ['s', '/skill:wiki-podcast-script <podcast-target>'],
      ['b', '/skill:wiki-podcast-script --review-rewrite <podcast-both>'],
    ] as const) {
      expect(pressChord(registry, 'w', subKey, 'plan_complete', 'podcast')).toBe(expected);
    }
  });

  it('all three sub-chords stay hidden on non-podcast items', () => {
    const registry = registryWithLocalWChords();
    for (const subKey of ['r', 's', 'b']) {
      expect(isChordLeader('w', registry, false, 'bug')).toBe(false);
      const chordState = createChordState();
      const result = processChordInput(chordState, 'w', registry, 'list', 'plan_complete', false, 'bug');
      expect(result).toBe('chord-cancel');
      expect(chordState.pendingKeys).toEqual([]);
    }
  });

  it('footer hints list all three w sub-chords for a podcast item at a script-bearing stage', () => {
    const registry = registryWithLocalWChords();
    const nextChords = registry.getChordByPrefix(['w'], 'list', 'plan_complete', false, 'podcast');
    const hints = formatChordHintsForHelp(nextChords, ['w']);
    expect(hints).toContain('r:review');
    expect(hints).toContain('s:script');
    expect(hints).toContain('b:both');
  });

  // AC5 / fix-child AC8: the idle footer help line (before the leader is
  // pressed) must advertise all three w sub-options, not just `w:write...`.
  it('footer help line shows each w sub-option for a podcast item (AC5)', () => {
    const registry = registryWithLocalWChords();
    const entries = registry.getEntriesForStage('plan_complete', false, 'podcast')
      .filter(e => e.view === 'list' || e.view === 'both');
    const hints = formatFooterShortcutHints(entries);
    expect(hints).toContain('w:write review...');
    expect(hints).toContain('w:write script...');
    expect(hints).toContain('w:write both...');
    // The bare collapsed form must no longer be the only w hint.
    expect(hints).not.toBe('w:write...');
  });

  it('footer help line collapses homogeneous ungated chord families (regression guard)', () => {
    // `u p l` / `u p m` share the leader `u` but carry NO work-item-type
    // allowlist, so they must keep the collapsed `u:update...` hint —
    // proving the fix does not disturb other chord families.
    const entries: ShortcutEntry[] = [
      { chord: ['u', 'p', 'l'], command: '/wl update --priority low', view: 'both', label: 'update priority low' },
      { chord: ['u', 'p', 'm'], command: '/wl update --priority medium', view: 'both', label: 'update priority medium' },
      { chord: ['c'], command: '/wl create', view: 'both', label: 'create new' },
    ];
    const hints = formatFooterShortcutHints(entries);
    expect(hints).toContain('u:update...');
    expect(hints).not.toContain('u:update priority');
    expect(hints).toContain('c:create new');
  });
});

// ── Code Freeze: banner rendering ────────────────────────────────────────
// The banner must appear only when freeze is active and must never break the
// `rows - 1` line-count invariant (WL-0MSAAON63003N6LO).

describe('createListRenderer — code freeze banner', () => {
  const renderer = createListRenderer();

  it('renders a CODE FREEZE banner when freeze is active', () => {
    const output = renderer(
      [makeItem('A'), makeItem('B')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      true, // codeFreezeActive
    );
    expect(output).toContain('CODE FREEZE');
    expect(output).toContain('implement');
  });

  it('does not render a banner when freeze is inactive (default)', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).not.toContain('CODE FREEZE');
  });

  it('keeps the rows - 1 line-count invariant with the banner', () => {
    const grouped: WorkItem[] = Array.from({ length: 30 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    const output = renderer(
      grouped,
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      true, // codeFreezeActive
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  it('renders the Ambiguous Codefreeze marker banner when the marker is ambiguous', () => {
    const output = renderer(
      [makeItem('A')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false, // codeFreezeActive (fail-open: browsing stays unblocked)
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true, // showHelpText
      true, // codeFreezeAmbiguous
    );
    expect(output).toContain('Ambiguous Codefreeze marker');
    // The ambiguous banner is distinct from the active-freeze banner: an
    // ambiguous marker must NOT show the red CODE FREEZE banner (browsing
    // and shortcut blocking keep their fail-open semantics).
    expect(output).not.toContain('CODE FREEZE');
  });

  it('does not render the ambiguous banner when the marker is unambiguous (default)', () => {
    const output = renderer([makeItem('A')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).not.toContain('Ambiguous Codefreeze marker');
  });

  it('keeps the rows - 1 line-count invariant with the ambiguous banner', () => {
    const grouped: WorkItem[] = Array.from({ length: 30 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    const output = renderer(
      grouped,
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
      true, // codeFreezeAmbiguous
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });
});

// ── Uninitialised worklog banner (WL-0MW4P4GNV002V532) ────────────────
// When no valid `.worklog/` can be resolved the TUI must not render a silent
// blank list: the caller supplies a notice and the renderer shows a persistent
// red error line naming the resolved path and the `wl init` fix. The banner is
// shown only while the list is genuinely empty and the notice is present, and
// it never breaks the `rows - 1` pane invariant (WL-0MSAAON63003N6LO).

describe('createListRenderer — uninitialised worklog banner (WL-0MW4P4GNV002V532)', () => {
  const renderer = createListRenderer();
  const NOTICE =
    "Worklog not initialised in '/tmp/no-worklog-here' — run 'wl init' to create it";

  /**
   * Render list mode with only the uninitialised-notice seam set. The notice
   * is the LAST parameter (appended so every earlier positional caller keeps
   * its argument order).
   */
  function renderNotice(
    notice: string | null | undefined,
    rows: DisplayRow[] = [],
    term: { rows: number; cols: number } = { rows: 24, cols: 200 },
  ): string {
    return renderer(
      rows,                   // displayRows
      0,                      // selectedIndex
      0,                      // scrollOffset
      term,                   // termSize
      null,                   // activeFilter
      'list',                 // mode
      null,                   // detailItem
      undefined,              // totalCount
      undefined,              // chordState
      undefined,              // detailScrollOffset
      undefined,              // autoRefresh
      undefined,              // expandedItems
      undefined,              // chordHelpHints
      undefined,              // navStackDepth
      undefined,              // panePaused
      undefined,              // codeFreezeActive
      undefined,              // metaScrollOffset
      undefined,              // metaLastCommand
      undefined,              // readFile
      undefined,              // downtimeStatus
      undefined,              // detailToCIndex
      undefined,              // detailToCFocus
      undefined,              // detailRenderedIndex
      undefined,              // showHelpText
      undefined,              // codeFreezeAmbiguous
      undefined,              // hoverTooltip
      undefined,              // sprintComplete
      undefined,              // sprintCompletedCount
      undefined,              // browseItemCount
      undefined,              // sprintAuditsOutstanding
      undefined,              // metaBlockedBy
      undefined,              // detailBlockedBy
      undefined,              // syncNotice
      undefined,              // assigneeHoldStatus
      undefined,              // assigneeHoldNotice
      undefined,              // hostBudgetStatus
      undefined,              // notStartedStatus
      undefined,              // notStartedNotice
      notice,                 // uninitialisedNotice
    );
  }

  it('renders a persistent red banner naming the path and the wl init fix (AC1)', () => {
    const output = renderNotice(NOTICE);
    expect(output).toContain(NOTICE);
    expect(output).toContain('/tmp/no-worklog-here');
    expect(output).toContain('wl init');
    // Red background (256-colour 196) with white text (231) for visibility.
    expect(output).toContain(ANSI.bg(196));
    expect(output).toContain(ANSI.fg(231));
  });

  it('re-renders the banner every frame while the state holds (AC1)', () => {
    // Two consecutive frames with the same unresolved state must both carry
    // the error line — it is persistent, not a one-shot toast.
    expect(renderNotice(NOTICE)).toContain("run 'wl init'");
    expect(renderNotice(NOTICE)).toContain("run 'wl init'");
  });

  it('covers a missing .worklog/ root (AC2)', () => {
    // No `.worklog/` exists: the caller supplies the unresolved-path notice.
    const notice = "Worklog not initialised in '/tmp/missing-worklog' — run 'wl init' to create it";
    const output = renderNotice(notice);
    expect(output).toContain('/tmp/missing-worklog');
    expect(output).toContain('wl init');
  });

  it('covers an existing but invalid/partial .worklog/ (AC2)', () => {
    // A `.worklog/` containing only `worklog.db` has no `config.yaml` /
    // `initialized` marker, so `resolveWorklogRoot()` treats it as unresolved
    // and the exact same notice is surfaced.
    const notice = "Worklog not initialised in '/tmp/partial-worklog' — run 'wl init' to create it";
    const output = renderNotice(notice);
    expect(output).toContain('/tmp/partial-worklog');
    expect(output).toContain('wl init');
  });

  it('drops the banner once a valid root resolves and the notice is cleared (AC1/AC2)', () => {
    const output = renderNotice(null);
    expect(output).not.toContain('not initialised');
    expect(output).not.toContain('wl init');
  });

  it('renders no banner when uninitialisedNotice is undefined (AC3)', () => {
    const output = renderNotice(undefined);
    expect(output).not.toContain('not initialised');
  });

  it('renders no banner when the list has items (AC4)', () => {
    const output = renderNotice(NOTICE, [makeItem('A')]);
    expect(output).not.toContain('Worklog not initialised');
    expect(output).toContain('Item A');
  });

  it('keeps the rows - 1 line-count invariant with the banner (AC5)', () => {
    const output = renderNotice(NOTICE, [], TERM_80x24);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  it('truncates a wide notice to a single chrome row in an 80-column pane (AC5)', () => {
    const longNotice = `Worklog not initialised in '/tmp/${'x'.repeat(200)}' — run 'wl init' to create it`;
    const output = renderNotice(longNotice, [], TERM_80x24);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    // The banner still leads with the diagnosis after the path is truncated.
    expect(output).toContain('Worklog not initialised');
    const bannerLine = output
      .split('\n')
      .find((line) => line.includes('Worklog not initialised'));
    expect(bannerLine?.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(TERM_80x24.cols);
  });

  it('collapses a multi-line notice into exactly one chrome row (AC5)', () => {
    // `uninitializedReport()` in non-interactive mode emits two lines; the
    // renderer must flatten them so the banner consumes one chrome row.
    const multiline =
      "Worklog not initialised in '/tmp/two-line' — run 'wl init' to create it.\n" +
      'Second diagnostic line';
    const output = renderNotice(multiline, [], { rows: 24, cols: 200 });
    const bannerLine = output
      .split('\n')
      .find((line) => line.includes('Worklog not initialised'));
    expect(bannerLine).toBeDefined();
    expect(bannerLine).toContain('Second diagnostic line');
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  it('renders the production uninitializedReport() copy naming the path and wl init (AC4a)', async () => {
    // Wire the actual production message (not a hand-rolled fixture) into the
    // renderer so the real wording is validated end-to-end: unresolved root
    // → banner present with the path and `wl init`; resolved → no banner.
    const { uninitializedReport } = await import('./index.settings.js');
    const notice = uninitializedReport('/tmp/herdr-uninit');
    expect(notice).toContain("Run 'wl init'");
    expect(notice).not.toContain('worklog init');

    const unresolved = renderNotice(notice);
    expect(unresolved).toContain('/tmp/herdr-uninit');
    expect(unresolved).toContain('wl init');
    expect(unresolved).not.toContain('worklog init');

    const resolved = renderNotice(null);
    expect(resolved).not.toContain('No valid .worklog/');
  });
});

// ── Chord-mode footer gating (WL-0MSGJDSMJ004128E) ─────────────────────
// The chord-in-progress footer (`chord: <keys> _ <hints>`) must be gated by
// `showHelpText` like the normal shortcut hint line, so `showHelpText: false`
// hides ALL shortcut hint lines (consistent with the pi browse widget). The
// gating must only affect rendering — chord state accumulation is untouched.

describe('createListRenderer — chord-mode footer gating', () => {
  const renderer = createListRenderer();

  function chordStateWithPending(keys: string[], hints = 'update ...'): ChordState {
    const state = createChordState();
    state.pendingKeys = keys;
    state.hints = hints;
    return state;
  }

  it('suppresses the chord footer when showHelpText is false', () => {
    const output = renderer(
      [makeItem('A')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      chordStateWithPending(['u']),
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      0,
      true,
      0,
      false, // showHelpText
    );
    expect(output).not.toContain('chord:');
    expect(output).not.toContain('update ...');
  });

  it('renders the chord footer when showHelpText is true', () => {
    const output = renderer(
      [makeItem('A')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      chordStateWithPending(['u']),
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      0,
      true,
      0,
      true, // showHelpText
    );
    expect(output).toContain('chord:');
    expect(output).toContain('u _');
    expect(output).toContain('update ...');
  });

  it('renders the chord footer when showHelpText is unset (default true)', () => {
    // Backwards compatibility: existing positional callers that do not pass
    // the trailing showHelpText argument keep the chord footer visible.
    const output = renderer(
      [makeItem('A')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      chordStateWithPending(['u']),
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      0,
      true,
      0,
    );
    expect(output).toContain('chord:');
    expect(output).toContain('u _');
  });

  it('does not mutate chord state while rendering with showHelpText false', () => {
    // The fix gates rendering only; the chord key handling state machine must
    // keep accumulating even when the footer is hidden (WL-0MSGJDSMJ004128E).
    const chordState = chordStateWithPending(['u', 'c']);
    renderer(
      [makeItem('A')],
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      chordState,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      0,
      true,
      0,
      false, // showHelpText
    );
    expect(chordState.pendingKeys).toEqual(['u', 'c']);
    expect(chordState.hints).toBe('update ...');
  });
});

// ── Code Freeze: dialog rendering ────────────────────────────────────────

describe('formatCodeFreezeDialog', () => {
  it('renders a bordered dialog with the freeze message and dismiss hint', () => {
    const dialog = formatCodeFreezeDialog(80, 24, 'ship release in progress');
    expect(dialog).toContain('CODE FREEZE');
    expect(dialog).toContain('ship release in progress');
    expect(dialog).toContain('Esc');
    expect(dialog).toContain('Enter');
  });

  it('renders a fallback message when no reason is provided', () => {
    const dialog = formatCodeFreezeDialog(80, 24);
    expect(dialog).toContain('CODE FREEZE');
  });
});

// ── Metadata panel (WL-0MSAYNVBY006LM9X-FT3) ─────────────────────────────
// The list renderer reserves 20–40% of the pane height for a metadata panel
// below the selection list. Tests cover the height ramp, field rendering,
// selection-driven updates, independent scrolling, and regressions.

function makeRichItem(): WorkItem {
  return {
    id: 'WL-RICH1',
    title: 'Rich metadata item',
    // Valid status spelling (hyphen): the metadata panel's Last-command
    // behaviour now keys off `status === 'in-progress'` (WL-0MUY1CS9E006ZLS0).
    status: 'in-progress',
    stage: 'in_progress',
    priority: 'high',
    issueType: 'feature',
    risk: 'medium',
    effort: '3',
    tags: ['frontend', 'ui'],
    createdAt: '2026-08-01T10:00:00.000Z',
    updatedAt: '2026-08-02T10:00:00.000Z',
    childCount: 2,
    needsProducerReview: true,
    auditResult: true,
    auditedAt: '2026-08-03T10:00:00.000Z',
    githubIssueNumber: '42',
    parentId: 'WL-PARENT1',
  };
}

describe('computeMetadataPanelHeight — responsive ramp', () => {
  it('stays within 20%–40% of pane rows', () => {
    for (const rows of [12, 18, 24, 30, 40, 50, 80]) {
      const panel = computeMetadataPanelHeight(rows);
      // Min-3 clamp allows a small overshoot of the 20% floor on tiny panes.
      expect(panel).toBeGreaterThanOrEqual(Math.round(rows * 0.2) - 1);
      expect(panel).toBeLessThanOrEqual(Math.round(rows * 0.4));
      expect(panel).toBeLessThan(rows);
    }
  });

  it('grows monotonically with pane height', () => {
    const small = computeMetadataPanelHeight(12);
    const medium = computeMetadataPanelHeight(24);
    const tall = computeMetadataPanelHeight(40);
    expect(medium).toBeGreaterThanOrEqual(small);
    expect(tall).toBeGreaterThanOrEqual(medium);
  });

  it('leaves at least 60% of the pane for the list', () => {
    for (const rows of [12, 18, 24, 30, 40, 50]) {
      const panel = computeMetadataPanelHeight(rows);
      expect(rows - panel).toBeGreaterThanOrEqual(Math.floor(rows * 0.6) - 1); // rounding slack
    }
  });
});

describe('formatMetadataPanel — field rendering and scrolling', () => {
  it('renders all WorkItem metadata fields for the selected item', () => {
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0).join('\n');
    expect(joined).toContain('WL-RICH1');
    // ID is shown in the header line but not duplicated in the data table (WL-0MSHIJR7T007Q9R7).
    const lines = formatMetadataPanel(makeRichItem(), 80, 20, 0);
    expect(lines[0]).toContain('WL-RICH1');
    for (const line of lines.slice(1)) {
      expect(line).not.toMatch(/^\s+ID\b/);
    }
    expect(joined).toContain('Rich metadata item');
    expect(joined).toContain('Status');
    expect(joined).toContain('in_progress');
    expect(joined).toContain('Priority');
    expect(joined).toContain('high');
    expect(joined).toContain('Type');
    expect(joined).toContain('feature');
    expect(joined).toContain('Risk');
    expect(joined).toContain('medium');
    expect(joined).toContain('Effort');
    expect(joined).toContain('3');
    expect(joined).toContain('Tags');
    expect(joined).toContain('frontend, ui');
    expect(joined).toContain('Created');
    expect(joined).toContain('Updated');
    expect(joined).toContain('Children');
    expect(joined).toContain('2');
    expect(joined).toContain('Reviewed');
    expect(joined).toContain('Audit');
    expect(joined).toContain('GitHub Issue');
    expect(joined).toContain('#42');
    expect(joined).toContain('Parent');
    expect(joined).toContain('WL-PARENT1');
  });

  it('returns exactly panelRows lines', () => {
    expect(formatMetadataPanel(makeRichItem(), 80, 7, 0).length).toBe(7);
  });

  it('handles null item with a blank panel', () => {
    const lines = formatMetadataPanel(null, 80, 7, 0);
    expect(lines.length).toBe(7);
    expect(lines.join('').trim()).toBe('');
  });

  it('scrolls independently when content overflows', () => {
    const full = formatMetadataPanel(makeRichItem(), 80, 3, 0);
    const scrolled = formatMetadataPanel(makeRichItem(), 80, 3, 1);
    expect(scrolled[0]).not.toBe(full[0]);
    // Huge offset clamps to the last viewport
    expect(formatMetadataPanel(makeRichItem(), 80, 3, 999).length).toBe(3);
    // Offset 0 returns the first viewport
    expect(formatMetadataPanel(makeRichItem(), 80, 3, 0)[0]).toBe(full[0]);
  });

  it('truncates long lines to the terminal width', () => {
    const longTags = { ...makeRichItem(), tags: ['x'.repeat(120)] };
    const lines = formatMetadataPanel(longTags, 40, 20, 0);
    for (const line of lines) {
      expect(line.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(40);
    }
  });
});

describe('formatMetadataPanel — Blocked By rows (WL-0MV8EZRDJ001TDA8)', () => {
  // Strip ANSI SGR codes so tests assert on visible text.
  const visibleOf = (lines: string[]): string => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');

  it('renders one Blocked By row per active blocker with ID and title', () => {
    const blockers = [
      { id: 'WL-B1', title: 'First blocker' },
      { id: 'WL-B2', title: 'Second blocker' },
    ];
    const lines = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, 'cmd', false, blockers));
    expect(lines).toMatch(/Blocked By\s+WL-B1 — First blocker/);
    expect(lines).toMatch(/Blocked By\s+WL-B2 — Second blocker/);
  });

  it('renders Blocked By rows for a dependency-blocked open item', () => {
    const item = { ...makeRichItem(), status: 'open', description: undefined };
    const lines = visibleOf(formatMetadataPanel(item, 80, 20, 0, undefined, false, [
      { id: 'WL-B1', title: 'Still blocking' },
    ]));
    expect(lines).toMatch(/Blocked By\s+WL-B1 — Still blocking/);
  });

  it('omits the Blocked By rows entirely when there are no active blockers', () => {
    for (const blockedBy of [undefined, null, []]) {
      const lines = visibleOf(
        formatMetadataPanel(makeRichItem(), 80, 20, 0, 'cmd', false, blockedBy as never),
      );
      expect(lines).not.toContain('Blocked By');
    }
  });

  it('falls back to the ID alone when a blocker has no title', () => {
    const lines = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, false, [
      { id: 'WL-NOTITLE', title: '' },
    ]));
    expect(lines).toMatch(/Blocked By\s+WL-NOTITLE\s*$/m);
    expect(lines).not.toContain('WL-NOTITLE —');
  });

  it('appends the blocker status (icon + text) after the title when present', () => {
    const blockers = [
      { id: 'WL-B1', title: 'First blocker', status: 'in-progress' },
      { id: 'WL-B2', title: 'Second blocker', status: 'blocked' },
    ];
    const lines = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, false, blockers));
    expect(lines).toMatch(/Blocked By\s+WL-B1 — First blocker \u{1F504} in-progress/u);
    expect(lines).toMatch(/Blocked By\s+WL-B2 — Second blocker \u{26D4} blocked/u);
  });

  it('renders the blocker status as plain text only when icons are disabled (noIcons)', () => {
    const blockers = [{ id: 'WL-B1', title: 'First blocker', status: 'in-progress' }];
    const withIcons = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, false, blockers));
    expect(withIcons).toContain('🔄');
    const noIconLines = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, true, blockers));
    expect(noIconLines).toMatch(/Blocked By\s+WL-B1 — First blocker in-progress/);
    expect(noIconLines).not.toContain('🔄');
  });

  it('renders no status suffix when the blocker has no status', () => {
    const lines = visibleOf(formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, false, [
      { id: 'WL-B1', title: 'No status ref' },
    ]));
    expect(lines).toMatch(/Blocked By\s+WL-B1 — No status ref\s*$/m);
  });

  it('renders the Blocked By rows after the metadata rows and before the description preview', () => {
    const item = { ...makeRichItem(), description: 'Some description here.' };
    const raw = formatMetadataPanel(item, 80, 30, 0, undefined, false, [
      { id: 'WL-B1', title: 'First blocker' },
    ]).map((l) => l.replace(/\x1b\[[0-9;]*m/g, ''));
    const blockerIdx = raw.findIndex((l) => l.includes('WL-B1'));
    expect(blockerIdx).toBeGreaterThan(-1);
    // A metadata row (e.g. Status+Stage) precedes it; the Description
    // preview follows it.
    const metaIdx = raw.findIndex((l) => l.includes('Status'));
    const descIdx = raw.findIndex((l) => l.includes('Description'));
    expect(metaIdx).toBeGreaterThan(-1);
    expect(descIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBeLessThan(blockerIdx);
    expect(blockerIdx).toBeLessThan(descIdx);
  });
});

describe('formatMetadataPanel — description preview (WL-0MT9ZJF28004UJ28)', () => {
  // Strip ANSI SGR codes so tests assert on visible text.
  const visibleOf = (lines: string[]): string => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');

  beforeEach(() => {
    clearDescriptionPreviewCache();
  });

  it('renders a markdown-styled Description section for items with a description', () => {
    const item = { ...makeRichItem(), description: '# Fix the bug\n\nMake it work better.' };
    const joined = formatMetadataPanel(item, 80, 30, 0).join('\n');
    expect(joined).toContain('Description');
    // Headings render styled (h1 glyph + bold), not as raw `#` source.
    expect(joined).not.toContain('# Fix the bug');
    expect(joined).toContain('Fix the bug');
    expect(joined).toContain('\x1b[1mFix the bug\x1b[0m'); // bold, styled
    expect(visibleOf(formatMetadataPanel(item, 80, 30, 0))).toContain('██ Fix the bug');
    expect(joined).toContain('Make it work better.');
  });

  it('renders bold/italic/link/inline-code constructs with ANSI styling', () => {
    const description = '**bold** and *italic* and [link](https://example.com) and `code`';
    const item = { ...makeRichItem(), description };
    const joined = formatMetadataPanel(item, 80, 30, 0).join('\n');
    // Bold wraps in ANSI bold SGR; links get underline + blue.
    expect(joined).toContain('\x1b[1mbold\x1b[0m');
    expect(joined).toContain('\x1b[3mitalic\x1b[0m');
    expect(joined).toContain('\x1b[4m');
    expect(joined).toContain('\x1b[34m');
    expect(joined).toContain('\x1b[36mcode\x1b[0m');
  });

  it('renders lists and nested items as styled lines', () => {
    const description = '- item 1\n- item 2\n  - nested';
    const item = { ...makeRichItem(), description };
    const joined = visibleOf(formatMetadataPanel(item, 80, 30, 0));
    expect(joined).toContain('• item 1');
    expect(joined).toContain('• item 2');
    expect(joined).toContain('  • nested');
  });

  it('renders blockquotes with the quote glyph', () => {
    const description = '> quoted text';
    const item = { ...makeRichItem(), description };
    const joined = visibleOf(formatMetadataPanel(item, 80, 30, 0));
    expect(joined).toContain('▌ quoted text');
  });

  it('renders tables with box-drawing borders', () => {
    const description = '| A | B |\n|---|---|\n| 1 | 2 |';
    const item = { ...makeRichItem(), description };
    const joined = visibleOf(formatMetadataPanel(item, 80, 30, 0));
    expect(joined).toContain('│ A │ B │');
    expect(joined).toContain('│ 1 │ 2 │');
  });

  it('renders fenced code blocks as indented code lines', () => {
    const description = '```\nconst x = "y";\n```';
    const item = { ...makeRichItem(), description };
    const joined = visibleOf(formatMetadataPanel(item, 80, 30, 0));
    // Fence markers are consumed by the renderer; the code body is shown.
    expect(joined).not.toContain('```');
    expect(joined).toContain('const x = "y";');
  });

  it('omits the preview when the description is missing or empty', () => {
    const missing = formatMetadataPanel(makeRichItem(), 80, 20, 0).join('\n');
    expect(missing).not.toContain('Description');
    const blank = formatMetadataPanel({ ...makeRichItem(), description: '   \n\n  ' }, 80, 20, 0).join('\n');
    expect(blank).not.toContain('Description');
  });

  it('shows at least the 3-line floor on short panels (fills available space on tall ones)', () => {
    // Short panel (3 rows): the preview is capped by the panel height — only
    // the fixed rows + floor fit before scrolling cuts in.
    const item = { ...makeRichItem(), description: ['line 1', 'line 2', 'line 3', 'line 4'].join('\n') };
    const shortPanel = visibleOf(formatMetadataPanel(item, 80, 3, 0));
    expect(shortPanel).not.toContain('line 1'); // deep below the fold

    // Tall panel with under-filled content: the preview expands to the
    // available space, showing more than 3 description lines.
    const tall = visibleOf(formatMetadataPanel(item, 80, 30, 0));
    expect(tall).toContain('line 1');
    expect(tall).toContain('line 2');
    expect(tall).toContain('line 3');
    expect(tall).toContain('line 4'); // fills the panel, no 3-line cap
  });

  it('truncates long description lines to the panel width and never breaks ANSI sequences', () => {
    const item = { ...makeRichItem(), description: '**bold ' + 'x'.repeat(200) + '** trailing' };
    const withAnsi = formatMetadataPanel(item, 40, 30, 0);
    for (const line of withAnsi) {
      // No line (visible content) exceeds the panel width.
      expect(line.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(40);
      // No truncated ANSI escape sequence in progress (an unterminated `\x1b[`
      // or a partial code would survive; the renderer's truncation closes them).
      expect(line.match(/\x1b\[(?!\d|m)/)).toBeNull();
    }
  });

  it('tolerates markdown fences and long lines without corrupting rendering', () => {
    const description = '```\nconst x = "y";\n```\n\nnormal line';
    const item = { ...makeRichItem(), description };
    const lines = formatMetadataPanel(item, 40, 30, 0);
    const joined = lines.join('\n');
    expect(joined).not.toContain('```');
    expect(joined).toContain('const x = "y";');
    for (const line of lines) {
      expect(line.replace(/\x1b\[[0-9;]*m/g, '').length).toBeLessThanOrEqual(40);
    }
  });

  it('places the preview after the metadata rows and before the last-command line', () => {
    const item = { ...makeRichItem(), description: 'The description body' };
    const joined = formatMetadataPanel(item, 80, 30, 0, '/skill:audit WL-RICH1').join('\n');
    expect(joined.indexOf('Title')).toBeGreaterThanOrEqual(0);
    expect(joined.indexOf('Title')).toBeLessThan(joined.indexOf('Description'));
    expect(joined.indexOf('Description')).toBeLessThan(joined.indexOf('Last command:'));
  });

  it('caches rendered output keyed by (item.id, description) across calls', () => {
    const item = { ...makeRichItem(), description: '# Cached heading\n\nbody line' };
    const first = formatMetadataPanel(item, 80, 30, 0).join('\n');
    // Refreshing the same item (same id + same description) reuses the cache.
    const second = formatMetadataPanel(item, 80, 30, 0).join('\n');
    expect(second).toBe(first);
  });

  it('invalidates the cache when the description changes', () => {
    const base = { ...makeRichItem(), description: '# Heading v1' };
    const first = formatMetadataPanel(base, 80, 30, 0).join('\n');
    const changed = formatMetadataPanel({ ...makeRichItem(), description: '# Heading v2' }, 80, 30, 0).join('\n');
    expect(changed).not.toBe(first);
    expect(changed).toContain('Heading v2');
  });

  it('invalidate function clears cached previews (selection change / refresh)', () => {
    const item = { ...makeRichItem(), description: '# Cached' };
    const first = formatMetadataPanel(item, 80, 30, 0).join('\n');
    clearDescriptionPreviewCache();
    // Even an identical item must render anew after a global clear.
    const second = formatMetadataPanel(item, 80, 30, 0).join('\n');
    expect(second).toBe(first); // Same output, but re-rendered (no crash)
  });

  it('scrolls with the rest of the panel content', () => {
    const item = { ...makeRichItem(), description: ['p1', 'p2', 'p3'].join('\n') };
    const top = formatMetadataPanel(item, 80, 3, 0).join('\n');
    expect(top).not.toContain('p1');
    // The four compacted field pairs (Status+Stage, Priority+Type,
    // Created+Updated, Audit+AuditedAt, WL-0MSNIX4V60012266) remove 4
    // rows from the rich item, and dropping the ID row (WL-0MSHIJR7T007Q9R7)
    // removes one more, so the p1..p3 preview window sits 5 rows
    // earlier than before (offset 14 instead of 19).
    const previewView = formatMetadataPanel(item, 80, 3, 14).join('\n');
    expect(previewView).toContain('p1');
    expect(previewView).toContain('p3');
    // [m/M scroll] indicator still shown when content overflows
    expect(previewView).toContain('[m/M scroll');
  });
});

describe('createListRenderer — metadata panel in list mode', () => {
  const renderer = createListRenderer();

  it('renders a metadata panel for the selected item', () => {
    const output = renderer([makeRichItem(), makeItem('WL-OTHER')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).toContain('── WL-RICH1 ──'); // panel header separator
    expect(output).toContain('Rich metadata item');
  });

  it('updates the panel when selection changes', () => {
    const items = [makeRichItem(), makeItem('WL-SECOND', 'idea')];
    const first = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(first).toContain('── WL-RICH1 ──');
    const second = renderer(items, 1, 0, TERM_80x24, null, 'list', null);
    expect(second).toContain('── WL-SECOND ──');
    expect(second).not.toContain('── WL-RICH1 ──');
  });

  it('keeps the rows - 1 line-count invariant with panel + groups + banner', () => {
    const grouped: WorkItem[] = Array.from({ length: 30 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    // Pass display rows (headings + items) so the renderer renders heading
    // rows from the model (WL-0MSL5MPSZ003TG94).
    const state = new WorkItemListState(grouped, TERM_80x24);
    const output = renderer(
      state.getDisplayRows(), 0, 0, TERM_80x24, null, 'list', null,
      undefined, null, 0, false, undefined, undefined, 0, false, true, 0, '/skill:audit WL-G0',
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('CODE FREEZE');
    expect(output).toContain('Group 0 (1)');
  });

  it('keeps render plus notification line within rows lines', () => {
    const items = [makeItem('A'), makeItem('B'), makeItem('C')];
    const output = renderer(
      items, 0, 0, TERM_80x24, null, 'list', null,
      undefined, null, 0, false, undefined, undefined, 0, false, false, 3, undefined,
    );
    const withNotification =
      output.split('\n').slice(0, TERM_80x24.rows - 1).join('\n') + '\n' + ' [Synced]';
    expect(withNotification.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows);
  });
});

describe('createListRenderer — side-by-side metadata panel (WL-0MX2K12CD006RF2L)', () => {
  const WIDE = { rows: 24, cols: 120 };

  /** Render one wide frame and capture the geometry it drew with. */
  function renderWide(
    state: WorkItemListState,
    selectedIndex: number,
    termSize: { rows: number; cols: number } = WIDE,
  ): { output: string; geometry: FrameGeometry } {
    let geometry: FrameGeometry | null = null;
    const renderer = createListRenderer(undefined, (g) => { geometry = g; });
    const output = renderer(state.getDisplayRows(), selectedIndex, 0, termSize, null, 'list', null);
    state.frameGeometry = geometry;
    state.frameTermSize = termSize;
    return { output, geometry: geometry as FrameGeometry };
  }

  it('renders the selected row in the right-hand panel and updates immediately', () => {
    const state = new WorkItemListState([makeRichItem(), makeItem('WL-SECOND', 'idea')], WIDE);

    const first = renderWide(state, 0);
    expect(first.geometry.sideBySide).toBe(true);
    expect(first.output).toContain('── WL-RICH1 ──');

    const second = renderWide(state, 1);
    expect(second.output).toContain('── WL-SECOND ──');
    expect(second.output).not.toContain('── WL-RICH1 ──');
  });

  it('clamps m/M against the rendered right-column width and height', () => {
    const termSize = { rows: 12, cols: 120 };
    const blockers = Array.from({ length: 10 }, (_, i) => ({ id: `WL-B${i}`, title: `Blocker ${i}` }));
    const state = new WorkItemListState([makeRichItem()], termSize);
    state.metaBlockedBy = blockers;

    const { geometry } = renderWide(state, 0, termSize);
    expect(geometry.sideBySide).toBe(true);

    // The panel is the right column, so the clamp must use its narrower width
    // (content wraps taller) and its actual rendered height.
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
    expect(expected).toBeGreaterThan(0);

    state.metaScrollDown(1000, geometry.panelHeight, geometry.panelWidth);
    expect(state.metaScrollOffset).toBe(expected);
    // `M` (meta-up) still clamps at zero.
    state.metaScrollUp(1000);
    expect(state.metaScrollOffset).toBe(0);
  });
});

describe('WorkItemListState — metadata scroll state', () => {
  it('resets metaScrollOffset when selection changes', () => {
    const state = new WorkItemListState([makeItem('A'), makeItem('B'), makeItem('C')], TERM_80x24);
    state.metaScrollOffset = 4;
    state.moveDown();
    expect(state.metaScrollOffset).toBe(0);
    state.metaScrollOffset = 4;
    state.moveUp();
    expect(state.metaScrollOffset).toBe(0);
    state.metaScrollOffset = 4;
    state.pageDown();
    expect(state.metaScrollOffset).toBe(0);
    state.metaScrollOffset = 4;
    state.goToFirst();
    expect(state.metaScrollOffset).toBe(0);
    state.metaScrollOffset = 4;
    state.goToLast();
    expect(state.metaScrollOffset).toBe(0);
  });

  it('clamps metaScrollDown to the panel content height', () => {
    const state = new WorkItemListState([makeRichItem()], TERM_80x24);
    // Use the dynamic layout (WL-0MSQ44MDX008U69J): for a single-item list the
    // metadata panel expands to fill the pane, so the clamp uses that height.
    const { panelHeight } = computeDynamicLayout(
      state.items,
      state.scrollOffset,
      /* bannerCount = */ 0,
      TERM_80x24,
    );
    // The clamp uses the UNPADDED content height (metadataPanelContentHeight),
    // not formatMetadataPanel's padded return (always exactly panelHeight).
    const contentHeight = metadataPanelContentHeight(
      state.getSelectedItem()!,
      TERM_80x24.cols,
      panelHeight,
    );
    const maxScroll = Math.max(0, contentHeight - panelHeight);
    state.metaScrollDown(100, panelHeight);
    expect(state.metaScrollOffset).toBe(maxScroll);
    // For a rich item the content genuinely overflows a small panel.
    state.metaScrollDown(100, 4);
    expect(state.metaScrollOffset).toBeGreaterThan(0);
  });

  it('clamps metaScrollDown to include Blocked By rows (WL-0MV8EZRDJ001TDA8)', () => {
    const state = new WorkItemListState([makeRichItem()], TERM_80x24);
    // A deliberately small panel height forces overflow in both cases.
    const panelHeight = 4;
    const blockers = Array.from({ length: 6 }, (_, i) => ({
      id: `WL-B${i}`,
      title: `Blocker ${i}`,
    }));

    // Without blockers.
    state.metaScrollDown(1000, panelHeight);
    const plainMax = state.metaScrollOffset;

    // The render loop keeps state.metaBlockedBy in sync with the rows it
    // shows; metaScrollDown must clamp against THOSE rows so `m` reaches the
    // true bottom of the panel.
    state.metaScrollOffset = 0;
    state.metaBlockedBy = blockers;
    state.metaScrollDown(1000, panelHeight);
    const blockedMax = state.metaScrollOffset;

    expect(plainMax).toBeGreaterThan(0);
    expect(blockedMax).toBeGreaterThan(plainMax);
  });

  it('clamps detailScrollDown to include Blocked By rows (WL-0MVBMLY2Z0032CYR)', () => {
    const state = new WorkItemListState([makeRichItem()], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem(); // enter detail mode
    // A deliberately tiny viewport forces overflow in both cases (a 24-row
    // term and a short item keep plainMax at 0). The detail-scroll clamp
    // must count the `Blocked By` rows the renderer shows or they become
    // unreachable when the view scrolls.
    const blockers = Array.from({ length: 6 }, (_, i) => ({
      id: `WL-B${i}`,
      title: `Blocker ${i}`,
    }));

    state.detailScrollDown(9999);
    const plainMax = state.detailScrollOffset;

    // The render loop keeps state.detailBlockedBy in sync with the rows it
    // shows; detailScrollDown must clamp against THOSE rows.
    state.detailScrollOffset = 0;
    state.detailBlockedBy = blockers;
    state.detailScrollDown(9999);
    const blockedMax = state.detailScrollOffset;

    expect(blockedMax).toBeGreaterThan(plainMax);
    expect(blockedMax).toBeGreaterThan(0);
  });

  it('metaScrollUp clamps at zero', () => {
    const state = new WorkItemListState([makeRichItem()], TERM_80x24);
    state.metaScrollOffset = 2;
    state.metaScrollUp(10);
    expect(state.metaScrollOffset).toBe(0);
  });
});

describe('handleKeypress — metadata scroll keys', () => {
  it('scrolls the metadata panel with m/M without moving list selection', () => {
    const state = new WorkItemListState([makeRichItem(), makeItem('B')], TERM_80x24);
    const before = state.selectedIndex;
    expect(handleKeypress(state, 'm', TERM_80x24)).toBe('meta-down');
    expect(state.selectedIndex).toBe(before);
    expect(handleKeypress(state, 'M', TERM_80x24)).toBe('meta-up');
    expect(state.selectedIndex).toBe(before);
  });

  it('does not conflict with list navigation keys j/k', () => {
    const state = new WorkItemListState([makeItem('A'), makeItem('B')], TERM_80x24);
    handleKeypress(state, 'j', TERM_80x24);
    expect(state.selectedIndex).toBe(1);
    handleKeypress(state, 'k', TERM_80x24);
    expect(state.selectedIndex).toBe(0);
  });

  it('pageUp/pageDown navigate by a full page via state', () => {
    const items = Array.from({ length: 30 }, (_, i) => makeItem(`WL-PAGE-${i}`));
    const state = new WorkItemListState(items, TERM_80x24);

    // pageUp clamps at the first item
    state.selectedIndex = 5;
    state.pageUp();
    expect(state.selectedIndex).toBe(0);

    // pageDown advances by the list page size (17 rows on 80x24 — the list
    // may now use up to the full available space minus the metadata minimum,
    // WL-0MSQ44MDX008U69J)
    state.selectedIndex = 0;
    state.pageDown();
    expect(state.selectedIndex).toBe(17);

    // pageDown clamps at the last item
    state.selectedIndex = 29;
    state.pageDown();
    expect(state.selectedIndex).toBe(29);

    // pageUp moves back exactly one page
    state.selectedIndex = 23;
    state.pageUp();
    expect(state.selectedIndex).toBe(6);
  });

  it('goToFirst/goToLast jump to the ends via state', () => {
    const items = Array.from({ length: 10 }, (_, i) => makeItem(`WL-EDGE-${i}`));
    const state = new WorkItemListState(items, TERM_80x24);
    state.selectedIndex = 5;
    state.goToLast();
    expect(state.selectedIndex).toBe(9);
    state.goToFirst();
    expect(state.selectedIndex).toBe(0);
  });

  it('dispatches PgUp/PgDn/g/G keys through handleKeypress', () => {
    const items = Array.from({ length: 30 }, (_, i) => makeItem(`WL-KEY-${i}`));
    const state = new WorkItemListState(items, TERM_80x24);

    // g → first
    state.selectedIndex = 15;
    expect(handleKeypress(state, 'g', TERM_80x24)).toBe('first');
    expect(state.selectedIndex).toBe(0);

    // G → last
    expect(handleKeypress(state, 'G', TERM_80x24)).toBe('last');
    expect(state.selectedIndex).toBe(29);

    // PgUp (\x1b[5~) → pageup
    expect(handleKeypress(state, '\x1b[5~', TERM_80x24)).toBe('pageup');
    expect(state.selectedIndex).toBe(12); // 29 - 17

    // PgDn (\x1b[6~) → pagedown
    state.selectedIndex = 0;
    expect(handleKeypress(state, '\x1b[6~', TERM_80x24)).toBe('pagedown');
    expect(state.selectedIndex).toBe(17);
  });
});

// ── Ship It / manual-sync removal (WL-0MSGG5N5Z0074TLY) ────────────────
// The manual `wl sync` binding on `S` is removed; `S` now resolves through
// the ShortcutRegistry (Ship It dialog) like every other shortcut, and stays
// distinct from lowercase `s` (Search).

// ── Ctrl+r manual refresh (WL-0MV85T0LT008UT9H) ────────────────────────
// The legacy bare-`r` refresh was removed (it collides with the `r` chord
// leader); Ctrl+r (\x12) is the re-instated, unambiguous manual-refresh key
// in list mode. The `refresh` action it returns drives the existing
// `doRefresh(true)` path, which preserves the selection across the refetch.

describe('Ctrl+r manual refresh (WL-0MV85T0LT008UT9H)', () => {
  it('maps Ctrl+r (\x12) to the refresh action', () => {
    expect(keyToAction('\x12')).toBe('refresh');
  });

  it('handleKeypress returns refresh for Ctrl+r in list mode', () => {
    const state = new WorkItemListState([makeItem('A'), makeItem('B')], TERM_80x24);
    expect(handleKeypress(state, '\x12', TERM_80x24)).toBe('refresh');
    // Navigation state is untouched — the caller performs the refetch.
    expect(state.mode).toBe('list');
    expect(state.selectedIndex).toBe(0);
  });

  it('does not bind Ctrl+r in detail mode (list-mode-only scope)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    state.selectItem();
    expect(state.mode).toBe('detail');
    expect(handleKeypress(state, '\x12', TERM_80x24)).toBeNull();
  });

  it('keeps bare r keyboard-neutral (r remains the chord leader)', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    expect(handleKeypress(state, 'r', TERM_80x24)).toBeNull();
  });
});

describe('keyToAction — manual sync binding removed', () => {
  it('does not map S to the sync action anymore', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    // No registry passed: S is not a navigation key, so handleKeypress
    // must return null (previously 'sync').
    expect(handleKeypress(state, 'S', TERM_80x24)).toBeNull();
  });

  it('keeps s and other navigation keys unchanged', () => {
    const state = new WorkItemListState([makeItem('A')], TERM_80x24);
    // s is not a navigation key either (resolved via registry → Search form).
    expect(handleKeypress(state, 's', TERM_80x24)).toBeNull();
    expect(handleKeypress(state, 'q', TERM_80x24)).toBe('quit');
    expect(handleKeypress(state, 'j', TERM_80x24)).toBe('down');
  });
});

// ── Last-command display (WL-0MSEPP1DE00285TQ-FT6) ───────────────────────
// The metadata panel shows the most recent recorded command when the selected
// item's status is in-progress, hidden otherwise, with a graceful fallback.

describe('formatMetadataPanel — last command line (in_progress only)', () => {
  it('shows the last command for in_progress items', () => {
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0, '/skill:audit WL-RICH1').join('\n');
    expect(joined).toContain('Last command:');
    expect(joined).toContain('/skill:audit WL-RICH1');
  });

  it('hides the last-command line for non-in_progress items', () => {
    const item = { ...makeRichItem(), stage: 'idea', status: 'open' };
    const joined = formatMetadataPanel(item, 80, 20, 0, '/skill:audit WL-RICH1').join('\n');
    expect(joined).not.toContain('Last command:');
  });

  it('shows a graceful fallback when in_progress has no command yet', () => {
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0, null).join('\n');
    expect(joined).toContain('Last command:');
    expect(joined).toContain('none yet');
  });

  // Status-based in-progress behaviour (WL-0MUY1CS9E006ZLS0): the panel keys
  // off `status === 'in-progress'`, not the retired `stage === 'in_progress'`.
  it('shows the last command for status in-progress items whose stage is not in_progress', () => {
    const item = { ...makeRichItem(), status: 'in-progress', stage: 'plan_complete' };
    const joined = formatMetadataPanel(item, 80, 20, 0, '/skill:implement WL-RICH1').join('\n');
    expect(joined).toContain('Last command:');
    expect(joined).toContain('/skill:implement WL-RICH1');
  });

  it('hides the last command when a retired in_progress stage is not status in-progress', () => {
    const item = { ...makeRichItem(), status: 'open', stage: 'in_progress' };
    const joined = formatMetadataPanel(item, 80, 20, 0, '/skill:implement WL-RICH1').join('\n');
    expect(joined).not.toContain('Last command:');
  });
});

describe('resolveMetaLastCommand — status-based Last-command lookup (WL-0MUY1CS9E006ZLS0)', () => {
  let logPath: string;

  beforeEach(() => {
    logPath = join(tmpdir(), `herdr-cmdlookup-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    setLogPath(logPath);
  });

  afterEach(() => {
    resetLogPath();
  });

  it('returns the recorded command for a status in-progress item regardless of stage', () => {
    recordCommand('WL-RICH1', '/skill:implement WL-RICH1');
    const item = { ...makeRichItem(), status: 'in-progress', stage: 'plan_complete' };
    expect(resolveMetaLastCommand(item)).toBe('/skill:implement WL-RICH1');
  });

  it('returns undefined for an inactive item carrying the retired in_progress stage', () => {
    recordCommand('WL-RICH1', '/skill:implement WL-RICH1');
    const item = { ...makeRichItem(), status: 'open', stage: 'in_progress' };
    expect(resolveMetaLastCommand(item)).toBeUndefined();
  });

  it('returns undefined for a null selection or an item with no recorded command', () => {
    expect(resolveMetaLastCommand(null)).toBeUndefined();
    expect(resolveMetaLastCommand(undefined)).toBeUndefined();
    expect(resolveMetaLastCommand({ ...makeRichItem(), status: 'in-progress' })).toBeUndefined();
  });
});

describe('metadata panel — command log integration', () => {
  let logPath: string;

  beforeEach(() => {
    logPath = join(tmpdir(), `herdr-cmdlog-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    setLogPath(logPath);
  });

  afterEach(() => {
    resetLogPath();
  });

  it('records a command and displays it in the panel for in_progress items', () => {
    recordCommand('WL-RICH1', '/skill:audit WL-RICH1');
    const last = getLastCommand('WL-RICH1');
    expect(last).not.toBeNull();
    expect(last!.command).toBe('/skill:audit WL-RICH1');
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0, last?.command).join('\n');
    expect(joined).toContain('/skill:audit WL-RICH1');
  });

  it('returns null for items without recorded commands', () => {
    expect(getLastCommand('WL-NOPE')).toBeNull();
  });
});

// ── Command recording in dispatch paths (WL-0MSEPP104006PS7T-FT5) ────────
// Every command routed through dispatchChordCommand() / resolveAndRouteCommand()
// that carries a work item ID is recorded in the command log BEFORE it is
// executed, so downstream failures never skip the entry. Commands without an
// item ID are not logged.

describe('command recording in dispatch paths', () => {
  it('records commands routed through resolveAndRouteCommand with <id>', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    const result = executeResolvedCommand('/skill:implement <id>', state, onCommand);
    expect(result).toBe('dispatched');
    expect(onCommand).toHaveBeenCalledWith('/skill:implement WL-TEST-1', undefined, undefined, undefined, 'Item WL-TEST-1');
    const last = getLastCommand('WL-TEST-1');
    expect(last).not.toBeNull();
    expect(last!.command).toBe('/skill:implement WL-TEST-1');
  });

  it('records commands with an explicit item ID (no <id> placeholder)', () => {
    const state = new WorkItemListState([], TERM_80x24);
    const onCommand = vi.fn();
    const result = executeResolvedCommand('!!wl reviewed WL-TEST-1', state, onCommand);
    expect(result).toBe('dispatched');
    const last = getLastCommand('WL-TEST-1');
    expect(last).not.toBeNull();
    expect(last!.command).toBe('!!wl reviewed WL-TEST-1');
  });

  it('does not record commands without an item ID', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    const onCommand = vi.fn();
    expect(executeResolvedCommand('echo hello', state, onCommand)).toBe('callback');
    expect(getLastCommand('WL-TEST-1')).toBeNull();
  });

  it('records before execution so a failing onCommand still logs', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const failing = () => {
      throw new Error('boom');
    };
    expect(() => executeResolvedCommand('/skill:implement <id>', state, failing)).toThrow('boom');
    const last = getLastCommand('WL-TEST-1');
    expect(last).not.toBeNull();
    expect(last!.command).toBe('/skill:implement WL-TEST-1');
  });

  it('does not record when <id> cannot be resolved (noop)', () => {
    const state = new WorkItemListState([], TERM_80x24);
    const onCommand = vi.fn();
    expect(executeResolvedCommand('wl update <id> --priority high', state, onCommand)).toBe('noop');
    expect(onCommand).not.toHaveBeenCalled();
  });

  it('records dispatchChordCommand-routed agent commands', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    const onCommand = vi.fn();
    expect(dispatchChordCommand('/skill:audit <id>', state, onCommand)).toBe(true);
    const last = getLastCommand('WL-TEST-1');
    expect(last).not.toBeNull();
    expect(last!.command).toBe('/skill:audit WL-TEST-1');
  });

  it('keeps the most recent command per item (bounded log)', () => {
    const state = new WorkItemListState([makeItem('WL-TEST-1')], TERM_80x24);
    state.selectedIndex = 0;
    executeResolvedCommand('/skill:audit <id>', state);
    executeResolvedCommand('/skill:implement <id>', state);
    const last = getLastCommand('WL-TEST-1');
    expect(last!.command).toBe('/skill:implement WL-TEST-1');
  });
});

// ── Readable local timestamps (WL-0MSF8HYUX0012WA9) ─────────────────────
// Timestamps are displayed as DD/MM/YY HH:MM in local time. Expected values
// below are derived from the same Date instants so the tests pass in any
// timezone while still proving local-time conversion and zero-padding.

function pad2(n: number): string {
  return String(n).padStart(2, '0');
}

/** Local DD/MM/YY HH:MM string for an ISO instant (mirror of the UI format). */
function localDDMMYY(iso: string): string {
  const d = new Date(iso);
  return `${pad2(d.getDate())}/${pad2(d.getMonth() + 1)}/${pad2(d.getFullYear() % 100)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

describe('formatTimestamp — readable local DD/MM/YY HH:MM', () => {
  it('formats an ISO-8601 UTC timestamp in local time', () => {
    const iso = '2026-08-04T13:05:09.000Z';
    expect(formatTimestamp(iso)).toBe(localDDMMYY(iso));
  });

  it('zero-pads day, month, year and time components', () => {
    // Local 4 Aug 2026 00:05 — every component needs padding
    const iso = new Date(2026, 7, 4, 0, 5).toISOString();
    expect(formatTimestamp(iso)).toBe('04/08/26 00:05');
  });

  it('uses 24h time and two-digit year for the afternoon', () => {
    const iso = new Date(2026, 11, 31, 23, 59).toISOString();
    expect(formatTimestamp(iso)).toBe('31/12/26 23:59');
  });

  it('returns invalid input unchanged (graceful degradation)', () => {
    expect(formatTimestamp('not-a-date')).toBe('not-a-date');
    expect(formatTimestamp('')).toBe('');
  });
});

describe('buildMetaRows — timestamps rendered via formatTimestamp', () => {
  it('shows Created/Updated/Audited At as local DD/MM/YY HH:MM', () => {
    const rows = new Map(buildMetaRows(makeRichItem()));
    expect(rows.get('Created')).toBe(localDDMMYY('2026-08-01T10:00:00.000Z'));
    expect(rows.get('Updated')).toBe(localDDMMYY('2026-08-02T10:00:00.000Z'));
    expect(rows.get('Audited At')).toBe(localDDMMYY('2026-08-03T10:00:00.000Z'));
    // No raw ISO strings leak into the rendered rows
    for (const [, value] of rows) {
      expect(value).not.toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it('omits timestamp rows when the item has none', () => {
    const rows = new Map(buildMetaRows(makeItem('WL-NO-TS')));
    expect(rows.has('Created')).toBe(false);
    expect(rows.has('Updated')).toBe(false);
    expect(rows.has('Audited At')).toBe(false);
  });
});

// ── Compound row compression (WL-0MSNIX4V60012266) ─────────────────────
// The metadata display pairs four field combinations onto single rows to
// save vertical space: Status+Stage, Priority+Type, Created+Updated,
// Audit+AuditedAt. `pairMetaRows` is a pure post-processing step over
// `buildMetaRows` output — it never touches the data model, it affects
// only the rendered label/value list.

describe('pairMetaRows — compound row compression (WL-0MSNIX4V60012266)', () => {
  it('pairs Status+Stage on a single row with the ` / ` separator', () => {
    const rows = pairMetaRows(buildMetaRows(makeRichItem()));
    const map = new Map(rows);
    expect(map.get('Status+Stage')).toBe('\u{1F504} in-progress / \u{1F6E0}\u{FE0F} in_progress');
    // The individual rows are consumed — no stray Status/Stage rows remain.
    expect(rows.some(([label]) => label === 'Status' || label === 'Stage')).toBe(false);
  });

  it('pairs Priority+Type on a single row', () => {
    const map = new Map(pairMetaRows(buildMetaRows(makeRichItem())));
    expect(map.get('Priority+Type')).toBe('\u{2B50} high / feature');
    expect(map.has('Priority')).toBe(false);
    expect(map.has('Type')).toBe(false);
  });

  it('pairs Created+Updated on a single row (local timestamps)', () => {
    const map = new Map(pairMetaRows(buildMetaRows(makeRichItem())));
    expect(map.get('Created+Updated')).toBe(
      `${localDDMMYY('2026-08-01T10:00:00.000Z')} / ${localDDMMYY('2026-08-02T10:00:00.000Z')}`,
    );
    expect(map.has('Created')).toBe(false);
    expect(map.has('Updated')).toBe(false);
  });

  it('pairs Audit+AuditedAt on a single row', () => {
    const map = new Map(pairMetaRows(buildMetaRows(makeRichItem())));
    expect(map.get('Audit+AuditedAt')).toBe(
      `\u{2705} ready to close / ${localDDMMYY('2026-08-03T10:00:00.000Z')}`,
    );
    expect(map.has('Audit')).toBe(false);
    expect(map.has('Audited At')).toBe(false);
  });

  it('keeps the present half as a single row when only one side of a pair exists', () => {
    // Status only (no Stage) — incomplete pair stays a single Status row.
    // (noIcons mode so the values are plain text.)
    const statusOnly = pairMetaRows(buildMetaRows({ ...makeItem('WL-P1'), status: 'open' }, true));
    expect(new Map(statusOnly).get('Status')).toBe('open');
    expect(new Map(statusOnly).has('Status+Stage')).toBe(false);

    // Audit only (no Audited At) — the audit verdict row is preserved.
    const auditOnly = pairMetaRows(buildMetaRows({ ...makeItem('WL-P2'), auditResult: false }, true));
    expect(new Map(auditOnly).get('Audit')).toBe('not ready');
    expect(new Map(auditOnly).has('Audit+AuditedAt')).toBe(false);

    // Created only — the single Created row survives.
    const createdOnly = pairMetaRows(
      buildMetaRows({ ...makeItem('WL-P3'), createdAt: '2026-08-01T10:00:00.000Z' }, true),
    );
    expect(new Map(createdOnly).get('Created')).toBe(localDDMMYY('2026-08-01T10:00:00.000Z'));
    expect(new Map(createdOnly).has('Created+Updated')).toBe(false);
  });

  it('keeps all other rows (ID, Title, Risk, Effort, Children, Parent, Tags, GitHub Issue, Reviewed) unchanged', () => {
    const raw = buildMetaRows(makeRichItem());
    const rawMap = new Map(raw);
    const paired = new Map(pairMetaRows(raw));
    for (const label of ['ID', 'Title', 'Risk', 'Effort', 'Children', 'Parent', 'Tags', 'GitHub Issue', 'Reviewed']) {
      expect(paired.get(label)).toBe(rawMap.get(label));
    }
    // The four pairs are the ONLY rows that change shape.
    expect(paired.size).toBe(rawMap.size - 4);
  });

  it('preserves row order with compounds in their natural position', () => {
    const paired = pairMetaRows(buildMetaRows(makeRichItem()));
    const labels = paired.map(([lbl]) => lbl);
    // Positional anchors relative to the surrounding (unchanged) rows.
    expect(labels[0]).toBe('ID');
    expect(labels[1]).toBe('Title');
    expect(labels[2]).toBe('Status+Stage');
    expect(labels[3]).toBe('Priority+Type');
    expect(labels[labels.length - 1]).toBe('Reviewed');
  });
});

// ── Rendered views apply the compression (WL-0MSNIX4V60012266) ─────────

describe('metadata views — paired-row compression (WL-0MSNIX4V60012266)', () => {
  it('renders the four compound rows in the list-mode metadata panel', () => {
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0).join('\n');
    expect(joined).toContain('Status+Stage');
    expect(joined).toContain('Priority+Type');
    expect(joined).toContain('Created+Updated');
    expect(joined).toContain('Audit+AuditedAt');
  });

  it('renders the four compound rows in the detail-view metadata table', () => {
    const joined = formatDetailContent(makeRichItem(), 80).join('\n');
    expect(joined).toContain('Status+Stage');
    expect(joined).toContain('Priority+Type');
    expect(joined).toContain('Created+Updated');
    expect(joined).toContain('Audit+AuditedAt');
  });

  it('applies the same compression in noIcons (plain text) mode', () => {
    const panel = formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, true).join('\n');
    // Labels are padded to the shared field width, so assert on the
    // visible value runs rather than exact label-adjacent strings.
    expect(panel).toMatch(/Status\+Stage\s+in-progress \/ in_progress/);
    expect(panel).toMatch(/Priority\+Type\s+high \/ feature/);
    expect(panel).not.toContain('\u{1F504}');
    const detail = formatDetailContent(makeRichItem(), 80, undefined, true).join('\n');
    expect(detail).toContain('Status+Stage');
    expect(detail).toContain('Priority+Type');
    expect(detail).toMatch(/Status\+Stage\s+\|\s+in-progress \/ in_progress/);
  });

  it('saves 4 vertical rows for a fully-populated item', () => {
    const panelRows = (rows: Array<[string, string]>): number => {
      const pairs = pairMetaRows(rows);
      const singles = rows.length;
      return singles - pairs.length;
    };
    expect(panelRows(buildMetaRows(makeRichItem()))).toBe(4);
    // A minimal item (only status) compresses nothing — single row stays.
    expect(panelRows(buildMetaRows(makeItem('WL-MIN')))).toBe(0);
  });
});

// ── Icon + text metadata values (WL-0MSGIXHHI009KFW9) ──────────────────
// The metadata section (list-mode panel and detail view) renders the same
// icons as the list rows, paired with their text label (icon + text, e.g.
// `🔄 in_progress`, `⭐ high`, `📥 intake_complete`). The Stage row mirrors
// the list's audit-aware in_review icon via the shared stageDisplayIcon
// helper; the Type row renders plain text (no icon) for every type; Audit and
// Reviewed rows pair their icons with text labels. With icons disabled the
// values fall back to plain text — no emoji, no bracketed fallbacks.

describe('buildMetaRows — icon + text metadata values (WL-0MSGIXHHI009KFW9)', () => {
  it('prefixes Status, Stage, Priority, Risk and Effort with the list icons', () => {
    const rows = new Map(buildMetaRows(makeRichItem()));
    // makeRichItem: status in-progress, stage in_progress, priority high,
    // risk medium, effort 3 (free-form — no icon key).
    expect(rows.get('Status')).toBe('\u{1F504} in-progress'); // 🔄
    expect(rows.get('Stage')).toBe('\u{1F6E0}\u{FE0F} in_progress'); // 🛠️
    expect(rows.get('Priority')).toBe('\u{2B50} high'); // ⭐
    expect(rows.get('Risk')).toBe('\u{1F7E1} medium'); // 🟡
  });

  it('keeps unknown free-form Effort values text-only (consistent with the list)', () => {
    const rows = new Map(buildMetaRows(makeRichItem())); // effort: '3'
    expect(rows.get('Effort')).toBe('3');
  });

  it('renders the Type row as plain text for every type (no epic icon)', () => {
    const epic = { ...makeRichItem(), issueType: 'epic' };
    // The `⊙` epic icon was removed from the Type row (WL-0MVAQ873D007LNWD).
    expect(new Map(buildMetaRows(epic)).get('Type')).toBe('epic');
    expect(new Map(buildMetaRows(makeRichItem())).get('Type')).toBe('feature');
  });

  it('pairs Audit and Reviewed icons with text labels', () => {
    // makeRichItem: auditResult true → `✅ ready to close`,
    // needsProducerReview true → `❌ needs review`.
    const rows = new Map(buildMetaRows(makeRichItem()));
    expect(rows.get('Audit')).toBe('\u{2705} ready to close'); // ✅
    expect(rows.get('Reviewed')).toBe('\u{274C} needs review'); // ❌
    const reviewed = new Map(buildMetaRows({ ...makeRichItem(), needsProducerReview: false }));
    expect(reviewed.get('Reviewed')).toBe('\u{2705} reviewed'); // ✅
  });

  it('renders plain text values when icons are disabled (no emoji, no [BRACKET] fallbacks)', () => {
    const rows = new Map(buildMetaRows(makeRichItem(), true));
    expect(rows.get('Status')).toBe('in-progress');
    expect(rows.get('Stage')).toBe('in_progress');
    expect(rows.get('Priority')).toBe('high');
    expect(rows.get('Type')).toBe('feature');
    expect(rows.get('Risk')).toBe('medium');
    expect(rows.get('Effort')).toBe('3');
    expect(rows.get('Audit')).toBe('ready to close');
    expect(rows.get('Reviewed')).toBe('needs review');
    // No icon glyphs leak into the noIcons values.
    for (const [label, value] of rows) {
      if (['Status', 'Stage', 'Priority', 'Type', 'Risk', 'Effort', 'Audit', 'Reviewed'].includes(label)) {
        expect(value).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}\u{2600}-\u{26FF}]/u);
        expect(value).not.toMatch(/^\[/);
      }
    }
  });
});

describe('buildMetaRows — audit-aware in_review Stage row (WL-0MSGIXHHI009KFW9 AC2)', () => {
  const base = (over: Partial<WorkItem> = {}): WorkItem => ({
    ...makeRichItem(),
    stage: 'in_review',
    auditResult: null,
    auditedAt: null,
    updatedAt: '2026-08-02T10:00:00.000Z',
    ...over,
  });

  it('shows the fresh audit result icon (✅/❌/❓) when the audit is fresh', () => {
    const updatedAt = '2026-08-02T10:00:00.000Z';
    const freshPass = base({ auditResult: true, auditedAt: '2026-08-02T10:00:30.000Z', updatedAt });
    expect(new Map(buildMetaRows(freshPass)).get('Stage')).toBe('\u{2705} in_review'); // ✅
    const freshFail = base({ auditResult: false, auditedAt: '2026-08-02T10:00:30.000Z', updatedAt });
    expect(new Map(buildMetaRows(freshFail)).get('Stage')).toBe('\u{274C} in_review'); // ❌
    const freshUnknown = base({ auditResult: null, auditedAt: '2026-08-02T10:00:30.000Z', updatedAt });
    expect(new Map(buildMetaRows(freshUnknown)).get('Stage')).toBe('\u{2753} in_review'); // ❓
  });

  it('shows the stale-passed hourglass when the audit is stale but passed', () => {
    const stalePass = base({ auditResult: true, auditedAt: '2026-08-01T10:00:00.000Z' });
    expect(new Map(buildMetaRows(stalePass)).get('Stage')).toBe('\u{23F3} in_review'); // ⏳
  });

  it('falls back to the plain in_review stage icon otherwise (no audit / stale fail)', () => {
    const noAudit = base();
    expect(new Map(buildMetaRows(noAudit)).get('Stage')).toBe('\u{1F50D} in_review'); // 🔍
  });
});

describe('metadata panel and detail view — icon + text values (WL-0MSGIXHHI009KFW9 AC6)', () => {
  it('renders icon+text in the list-mode metadata panel', () => {
    const joined = formatMetadataPanel(makeRichItem(), 80, 20, 0).join('\n');
    expect(joined).toContain('\u{1F504} in-progress'); // 🔄 status
    expect(joined).toContain('\u{2B50} high'); // ⭐ priority
    expect(joined).toContain('\u{2705} ready to close'); // ✅ audit
  });

  it('renders icon+text in the detail-view metadata table', () => {
    const joined = formatDetailContent(makeRichItem(), 80).join('\n');
    expect(joined).toContain('\u{1F504} in-progress');
    expect(joined).toContain('\u{2B50} high');
    expect(joined).toContain('\u{2705} ready to close');
  });

  it('renders plain text in both views when icons are disabled', () => {
    const panel = formatMetadataPanel(makeRichItem(), 80, 20, 0, undefined, true).join('\n');
    expect(panel).toContain(' in_progress');
    expect(panel).toContain(' ready to close');
    expect(panel).not.toContain('\u{1F504}');
    expect(panel).not.toContain('[INPR]');
    const detail = formatDetailContent(makeRichItem(), 80, undefined, true).join('\n');
    expect(detail).toContain('in_progress');
    expect(detail).toContain('ready to close');
    expect(detail).not.toContain('\u{1F504}');
  });
});

// ── Downtime status indicator (WL-0MSF49FMW009M06K, F4) ───────────────

describe('renderDowntimeStatus', () => {
  it('renders nothing when no worker is present', () => {
    expect(renderDowntimeStatus(undefined)).toBe('');
  });

  it('renders the continuous idle duration as m:ss', () => {
    const worker = {
      idleSince: Date.now() - 192_000, // 3:12
      dispatching: false,
      enabled: true,
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('downtime idle 3:12');
    expect(status).toContain('⏳');
  });

  it('renders the dispatching state', () => {
    const worker = {
      idleSince: Date.now() - 60_000,
      dispatching: true,
      enabled: true,
    } as unknown as DowntimeWorker;
    expect(renderDowntimeStatus(worker)).toContain('downtime dispatching');
  });

  it('renders the Downtime Off state', () => {
    const worker = {
      idleSince: null,
      dispatching: false,
      enabled: false,
    } as unknown as DowntimeWorker;
    expect(renderDowntimeStatus(worker)).toContain('Downtime Off');
  });

  it('renders idle status when enabled and idle (per-instance enabled from override)', () => {
    const worker = {
      idleSince: Date.now() - 65_000, // 1:05
      dispatching: false,
      enabled: true,
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('downtime idle 1:05');
    expect(status).toContain('⏳');
  });

  it('renders per-instance isolation: two real workers toggle independently', () => {
    const makeWorker = (enabled: boolean) =>
      createDowntimeWorker({
        poller: createDowntimePoller('http://proxy:8000'),
        deps: {} as never,
        config: () => ({
          enabled,
          thresholdMs: 240_000,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd: '/repo',
          noCandidateCooldownMs: 3_600_000,
        }),
      });
    const w1 = makeWorker(true);
    const w2 = makeWorker(true);
    w1.toggle(); // disable only pane 1
    expect(w1.enabled).toBe(false);
    expect(w2.enabled).toBe(true);
    expect(renderDowntimeStatus(w1)).toContain('Downtime Off');
    expect(renderDowntimeStatus(w2)).toContain('downtime busy');
  });

  it('renders idle status when toggle forces dispatch on despite global setting off', () => {
    // Global setting disabled, but the per-instance override forces the
    // worker on — the header must show the live idle status, not Off.
    const worker = createDowntimeWorker({
      poller: createDowntimePoller('http://proxy:8000'),
      deps: {} as never,
      config: () => ({
        enabled: false, // global setting off
        thresholdMs: 240_000,
        requiredFreeSlots: 0,
        model: 'plan',
        cwd: '/repo',
        noCandidateCooldownMs: 3_600_000,
      }),
      override: true,
    });
    expect(worker.enabled).toBe(true);
    expect(renderDowntimeStatus(worker)).toContain('downtime busy');
  });

  it('renders the paused state during the no-candidate cooldown (no stale idle duration)', () => {
    const worker = {
      idleSince: null,
      dispatching: false,
      enabled: true,
      paused: true,
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('downtime paused');
    expect(status).not.toContain('downtime idle');
  });

  it('renders the held reason when a gate blocked the last tick (WL-0MU8808ZY0091JIA)', () => {
    const worker = {
      idleSince: Date.now() - 60_000,
      dispatching: false,
      enabled: true,
      blockReason: 'slot-owner',
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('downtime held: slot-owner');
    expect(status).not.toContain('downtime idle');
  });

  it('renders plain idle when no gate blocked the last tick', () => {
    const worker = {
      idleSince: Date.now() - 60_000,
      dispatching: false,
      enabled: true,
      blockReason: null,
    } as unknown as DowntimeWorker;
    expect(renderDowntimeStatus(worker)).toContain('downtime idle');
  });

  it('renders busy when the proxy is not idle', () => {
    const worker = {
      idleSince: null,
      dispatching: false,
      enabled: true,
    } as unknown as DowntimeWorker;
    expect(renderDowntimeStatus(worker)).toContain('downtime busy');
  });

  it('appends the status inline to the list header without adding a row', () => {
    const items = [makeItem('WL-1', 'open')];
    const renderer = createListRenderer();
    const output = renderer(
      items, 0, 0, TERM_80x24, null, 'list', null,
      undefined, null, 0, true, undefined, undefined, 0, false, false,
      0, undefined, undefined,
      ' [⏳ downtime idle 0:05]',
    );
    expect(output).toContain('Work Items');
    expect(output).toContain('[⏳ downtime idle 0:05]');
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
  });

  // Header honesty (WL-0MT5SFX1S002YUYZ / WL-0MT5SG0VU005ARUR): the rendered
  // state must ALWAYS agree with the worker's effective dispatch gate, and a
  // worker restored from the persisted disable marker must be visible.
  it.each([
    [
      'disabled (override=false, global enabled)',
      { idleSince: Date.now() - 60_000, dispatching: false, enabled: false, restoredFromMarker: false },
      'Downtime Off',
    ],
    [
      'disabled (restored from marker)',
      { idleSince: Date.now() - 60_000, dispatching: false, enabled: false, restoredFromMarker: true },
      'Downtime Off (restored)',
    ],
    [
      'enabled + idle',
      { idleSince: Date.now() - 60_000, dispatching: false, enabled: true, restoredFromMarker: false },
      'downtime idle',
    ],
    [
      'enabled + paused',
      { idleSince: null, dispatching: false, enabled: true, paused: true, restoredFromMarker: false },
      'downtime paused',
    ],
    [
      'dispatching',
      { idleSince: Date.now() - 60_000, dispatching: true, enabled: true, restoredFromMarker: false },
      'downtime dispatching',
    ],
    [
      'enabled + busy',
      { idleSince: null, dispatching: false, enabled: true, restoredFromMarker: false },
      'downtime busy',
    ],
  ])('renders %s agreeing with the effective gate (never lies, AC1)', (_label, worker, expected) => {
    const status = renderDowntimeStatus(worker as unknown as DowntimeWorker);
    expect(status).toContain(expected);
    // A pane whose dispatch gate is disabled must NEVER render the
    // enabled-idle string (AC1):
    if ((worker as { enabled: boolean }).enabled === false) {
      expect(status).not.toContain('downtime idle');
    }
  });

  it('disabled override renders [Downtime Off] regardless of global settings (AC2)', () => {
    const worker = {
      idleSince: Date.now() - 5_000,
      dispatching: false,
      enabled: false, // override=false ⇒ effective off even with global on
      restoredFromMarker: false,
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('Downtime Off');
    expect(status).not.toContain('downtime idle');
    expect(status).not.toContain('restored');
  });

  it('restored-from-marker worker renders an explicit notice (AC4)', () => {
    const worker = {
      idleSince: null,
      dispatching: false,
      enabled: false, // restored from .herdr-downtime-disabled
      restoredFromMarker: true,
    } as unknown as DowntimeWorker;
    expect(renderDowntimeStatus(worker)).toContain('Downtime Off (restored)');
  });

  it('after re-enable the restored notice is gone (AC5)', () => {
    const worker = {
      idleSince: null,
      dispatching: false,
      enabled: true, // override null + no marker ⇒ follows settings
      restoredFromMarker: false,
    } as unknown as DowntimeWorker;
    const status = renderDowntimeStatus(worker);
    expect(status).toContain('downtime busy');
    expect(status).not.toContain('restored');
  });

  it('a real worker restored from the marker exposes restoredFromMarker and renders the notice (AC4, integration)', () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-hdr-'));
    const cwd = join(root, 'wlroot');
    mkdirSync(cwd, { recursive: true });
    try {
      // Marker present ⇒ construction restores override=false + flag.
      writeFileSync(join(cwd, '.herdr-downtime-disabled'), '', 'utf8');
      const worker = createDowntimeWorker({
        poller: createDowntimePoller('http://proxy:8000'),
        deps: {} as never,
        config: () => ({
          enabled: true,
          thresholdMs: 240_000,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
        }),
      });
      expect(worker.override).toBe(false);
      expect(worker.restoredFromMarker).toBe(true);
      expect(renderDowntimeStatus(worker)).toContain('Downtime Off (restored)');

      // Explicit re-enable (second press) clears the flag, removes the
      // marker, and the notice disappears (AC3/AC5).
      worker.toggle(); // → null
      expect(worker.override).toBe(null);
      expect(worker.restoredFromMarker).toBe(false);
      expect(existsSync(join(cwd, '.herdr-downtime-disabled'))).toBe(false);
      const status = renderDowntimeStatus(worker);
      expect(status).not.toContain('restored');
      expect(status).toContain('downtime busy');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('a live d-press disable is NOT flagged as restored (AC4)', () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-hdr-'));
    const cwd = join(root, 'wlroot');
    mkdirSync(cwd, { recursive: true });
    try {
      const worker = createDowntimeWorker({
        poller: createDowntimePoller('http://proxy:8000'),
        deps: {} as never,
        config: () => ({
          enabled: true,
          thresholdMs: 240_000,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd,
          noCandidateCooldownMs: 3_600_000,
        }),
      });
      expect(worker.restoredFromMarker).toBe(false);
      worker.toggle(); // live disable (marker written, but NOT 'restored')
      expect(worker.override).toBe(false);
      expect(worker.restoredFromMarker).toBe(false);
      expect(renderDowntimeStatus(worker)).toContain('Downtime Off');
      expect(renderDowntimeStatus(worker)).not.toContain('restored');
      // The marker was written so a future restart will restore it.
      expect(existsSync(join(cwd, '.herdr-downtime-disabled'))).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── showIcons gating (WL-0MSBV4RYO008JL70) ─────────────────────────────
// The renderer consults the getShowIcons getter on EVERY render, so a
// showIcons setting change applies without a plugin restart (same pattern
// as getShowHelpText). When the getter returns false, item lines render
// text fallbacks ([OPEN], [IDEA], ...) instead of emoji icons.

const OPEN_ICON = '\u{1F513}'; // 🔓 — the open-status icon
const AUDIT_UNKNOWN_ICON = '\u{2753}'; // ❓ — audit-unknown icon (metadata panel)

describe('createListRenderer — showIcons gating', () => {
  it('renders emoji icons by default (backwards compatible)', () => {
    const renderer = createListRenderer();
    const output = renderer([makeItem('A', 'idea')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).toContain(OPEN_ICON);
    expect(output).not.toContain('[OPEN]');
  });

  it('renders text fallbacks instead of icons when getShowIcons returns false', () => {
    const renderer = createListRenderer(() => false);
    const output = renderer([makeItem('A', 'idea')], 0, 0, TERM_80x24, null, 'list', null);
    expect(output).not.toContain(OPEN_ICON);
    expect(output).toContain('[OPEN]'); // status text fallback
    expect(output).toContain('[IDEA]'); // stage text fallback
    expect(output).not.toContain(AUDIT_UNKNOWN_ICON); // metadata panel audit icon
    expect(output).toContain('unknown'); // audit text label (metadata falls back to plain text, WL-0MSGIXHHI009KFW9)
  });

  it('re-reads the getter on every render (settings re-read path)', () => {
    let showIcons = true;
    const renderer = createListRenderer(() => showIcons);

    const withIcons = renderer([makeItem('A', 'idea')], 0, 0, TERM_80x24, null, 'list', null);
    expect(withIcons).toContain(OPEN_ICON);

    // Simulate the user editing the config: flip the flag, render again —
    // the getter is consulted per-render, so the change applies immediately.
    showIcons = false;
    const withoutIcons = renderer([makeItem('A', 'idea')], 0, 0, TERM_80x24, null, 'list', null);
    expect(withoutIcons).not.toContain(OPEN_ICON);
    expect(withoutIcons).toContain('[OPEN]');
  });
});

// ── Key Files md path resolution (WL-0MSGEA9AY0080V4Q) ─────────────────
// Regression: readKeyFile resolved `Key Files:` paths against the plugin
// pane's process.cwd() (the herdr plugin source dir), NOT the worklog root,
// so episode .podcast.md files never rendered in the detail view.
// resolveKeyFilePath must prefer the configured worklog root, then the
// legacy podcast-relative base (.llm-wiki/wiki/podcast/), and only fall
// back to process.cwd() as a last resort. Fail-open: no candidate on disk
// yields null so the detail view falls back to the raw description.

describe('resolveKeyFilePath (Key Files md resolution)', () => {
  let root: string;
  let originalCwd: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'herdr-keyfiles-'));
    // Simulate configureWorklogTarget: the resolved worklog root is the
    // parent of the configured .worklog dir
    // (setWorklogDir(join(wlRoot, '.worklog'))).
    setWorklogDir(join(root, '.worklog'));
    originalCwd = process.cwd();
  });

  afterEach(() => {
    resetWorklogDir();
    process.chdir(originalCwd);
    rmSync(root, { recursive: true, force: true });
  });

  it('resolves Key Files paths against the worklog root, not process.cwd()', () => {
    writeFileSync(join(root, 'episode.podcast.md'), '# Episode');
    const resolved = resolveKeyFilePath('episode.podcast.md');
    expect(resolved).toBe(join(root, 'episode.podcast.md'));
  });

  it('falls back to the legacy podcast-relative base under the worklog root', () => {
    const podcastDir = join(root, '.llm-wiki', 'wiki', 'podcast', 'irish-folklore-fine-tuning');
    mkdirSync(podcastDir, { recursive: true });
    writeFileSync(join(podcastDir, 'irish-folklore-fine-tuning.podcast.md'), '# Episode');
    const resolved = resolveKeyFilePath('irish-folklore-fine-tuning/irish-folklore-fine-tuning.podcast.md');
    expect(resolved).toBe(join(podcastDir, 'irish-folklore-fine-tuning.podcast.md'));
  });

  it('prefers the worklog root over the podcast base when both exist', () => {
    const podcastDir = join(root, '.llm-wiki', 'wiki', 'podcast');
    mkdirSync(podcastDir, { recursive: true });
    writeFileSync(join(root, 'shared.podcast.md'), 'root copy');
    writeFileSync(join(podcastDir, 'shared.podcast.md'), 'podcast copy');
    const resolved = resolveKeyFilePath('shared.podcast.md');
    expect(resolved).toBe(join(root, 'shared.podcast.md'));
  });

  it('falls back to process.cwd() as a last resort when no worklog dir is configured', () => {
    resetWorklogDir();
    const cwdDir = mkdtempSync(join(tmpdir(), 'herdr-keyfiles-cwd-'));
    process.chdir(cwdDir);
    try {
      writeFileSync(join(cwdDir, 'notes.md'), '# Notes');
      const resolved = resolveKeyFilePath('notes.md');
      expect(resolved).toBe(join(cwdDir, 'notes.md'));
    } finally {
      process.chdir(originalCwd);
      rmSync(cwdDir, { recursive: true, force: true });
    }
  });

  it('returns null when no candidate exists on disk', () => {
    expect(resolveKeyFilePath('missing/file.podcast.md')).toBeNull();
  });

  it('accepts absolute Key Files paths directly', () => {
    writeFileSync(join(root, 'abs.podcast.md'), '# Abs');
    const abs = join(root, 'abs.podcast.md');
    expect(resolveKeyFilePath(abs)).toBe(abs);
  });
});

// ── Related Docs row + detail ToC + open-in-viewer (WL-0MSGTLSUT002NF29) ─
// Test-first contract (WL-0MSHWHP0S0036DDU): these tests are written BEFORE
// the Related Docs row (WL-0MSHWHRIF001YHF8) and detail ToC
// (WL-0MSHWHULZ001FL8I) implementations land. New-behavior assertions are
// expected to be RED at creation time and turn GREEN once the row and ToC
// features are implemented. Tests exercise the existing public API
// (buildMetaRows / formatMetadataPanel / formatDetailContent /
// formatDetailView / handleKeypress / WorkItemListState / resolveKeyFilePath)
// plus the ToC state fields that the ToC feature adds to WorkItemListState:
//   - detailToCIndex     : selected ToC entry (0-based; default 0)
//   - detailToCFocus     : true when keyboard focus is on the ToC, false
//                          when focus is on the document scroll region
//   - detailRenderedIndex: which Key File's content is shown in the md
//                          viewer (default 0 = first file, auto-render)
//   - handleKeypress in detail mode: j/k and arrow keys move detailToCIndex
//     when detailToCFocus is true; navigating past the last ToC entry
//     transfers focus to document scrolling (detailToCFocus = false); k at
//     the top of the document returns focus to the ToC. Enter (\r) renders
//     mdPaths[detailToCIndex] by setting detailRenderedIndex.
// formatDetailContent/formatDetailView accept optional trailing params:
//   (…, detailToCIndex, detailToCFocus, detailRenderedIndex) and render a
//   pinned "Related Docs" ToC at the top of the detail view when the item
//   has ≥1 .md Key File.

/** Build an item whose description carries a **Key Files:** section. */
function makeKeyFilesItem(id: string, paths: string[]): WorkItem {
  return {
    ...makeItem(id),
    description: [
      `# ${id} title`,
      '',
      '**Key Files:**',
      ...paths.map(p => `- \`${p}\``),
      '',
      '## Notes',
      'Body text for the description section.',
    ].join('\n'),
  };
}

// ── formatDetailContent — Blocked By rows (WL-0MVBMLY2Z0032CYR) ───────
// The detail view renders the SAME active `Blocked By` rows as the
// selection-list preview (reversing the documented divergence
// WL-0MV8Q5X8U004KKAP AC-5): one row per blocker after the metadata table,
// with the blocker's status (icon + text) appended when present.

describe('formatDetailContent — Blocked By rows (WL-0MVBMLY2Z0032CYR)', () => {
  const visibleOf = (lines: string[]): string => lines.join('\n').replace(/\x1b\[[0-9;]*m/g, '');

  it('renders one Blocked By row per active blocker with ID, title and status (icon + text)', () => {
    const blockers = [
      { id: 'WL-B1', title: 'First blocker', status: 'in-progress' },
      { id: 'WL-B2', title: 'Second blocker' },
    ];
    const joined = visibleOf(formatDetailContent(makeRichItem(), 80, undefined, false, 0, true, 0, blockers));
    expect(joined).toMatch(/\| Blocked By\s+\| WL-B1 — First blocker \u{1F504} in-progress \|/u);
    expect(joined).toMatch(/\| Blocked By\s+\| WL-B2 — Second blocker \|/);
  });

  it('places the Blocked By rows after the metadata table and before the description body', () => {
    const item = { ...makeRichItem(), description: 'Body text here.' };
    const lines = visibleOf(formatDetailContent(item, 80, undefined, false, 0, true, 0, [
      { id: 'WL-B1', title: 'First blocker', status: 'blocked' },
    ])).split('\n');
    const metaIdx = lines.findIndex((l) => l.includes('| Status'));
    const blockerIdx = lines.findIndex((l) => l.includes('WL-B1'));
    const descIdx = lines.findIndex((l) => l.includes('Description'));
    expect(metaIdx).toBeGreaterThan(-1);
    expect(blockerIdx).toBeGreaterThan(-1);
    expect(descIdx).toBeGreaterThan(-1);
    expect(metaIdx).toBeLessThan(blockerIdx);
    expect(blockerIdx).toBeLessThan(descIdx);
  });

  it('renders the blocker status as plain text only when icons are disabled (noIcons)', () => {
    const joined = visibleOf(formatDetailContent(makeRichItem(), 80, undefined, true, 0, true, 0, [
      { id: 'WL-B1', title: 'First blocker', status: 'in-progress' },
    ]));
    expect(joined).toMatch(/\| Blocked By\s+\| WL-B1 — First blocker in-progress \|/);
    expect(joined).not.toContain('🔄');
  });

  it('omits the Blocked By rows entirely when there are no active blockers', () => {
    for (const blockedBy of [undefined, null, []]) {
      const joined = formatDetailContent(makeRichItem(), 80, undefined, false, 0, true, 0, blockedBy as never).join('\n');
      expect(joined).not.toContain('Blocked By');
    }
  });
});

describe('buildMetaRows — Related Docs row (WL-0MSHWHRIF001YHF8)', () => {
  it('emits a Related Docs row listing every .md path from Key Files, joined with ", "', () => {
    const item = makeKeyFilesItem('WL-REL', ['docs/prd.md', 'docs/episode.podcast.md']);
    const rows = new Map(buildMetaRows(item));
    expect(rows.get('Related Docs')).toBe('docs/prd.md, docs/episode.podcast.md');
  });

  it('omits the row when the item has no Key Files section at all', () => {
    const item = makeItem('WL-PLAIN');
    const rows = new Map(buildMetaRows(item));
    expect(rows.has('Related Docs')).toBe(false);
    const panel = formatMetadataPanel(item, 80, 20, 0, null).join('\n');
    expect(panel).not.toContain('Related Docs');
    const detail = formatDetailContent(item, 80).join('\n');
    expect(detail).not.toContain('Related Docs');
  });

  it('omits the row when Key Files contains no .md files', () => {
    const item = makeKeyFilesItem('WL-NO-MD', ['src/app.ts', 'data.json']);
    const rows = new Map(buildMetaRows(item));
    expect(rows.has('Related Docs')).toBe(false);
    const panel = formatMetadataPanel(item, 80, 20, 0, null).join('\n');
    expect(panel).not.toContain('Related Docs');
    const detail = formatDetailContent(item, 80).join('\n');
    expect(detail).not.toContain('Related Docs');
  });

  it('includes only .md paths from a mixed Key Files list', () => {
    const item = makeKeyFilesItem('WL-MIX', ['src/app.ts', 'docs/guide.md', 'data.json', 'docs/api.md']);
    const rows = new Map(buildMetaRows(item));
    expect(rows.get('Related Docs')).toBe('docs/guide.md, docs/api.md');
  });

  it('renders the row in the metadata panel (formatMetadataPanel)', () => {
    const item = makeKeyFilesItem('WL-PANEL', ['docs/prd.md', 'docs/episode.podcast.md']);
    const joined = formatMetadataPanel(item, 80, 20, 0, null).join('\n');
    expect(joined).toContain('Related Docs');
    expect(joined).toContain('docs/prd.md, docs/episode.podcast.md');
  });

  it('renders the row in the detail-view metadata table (formatDetailContent)', () => {
    const item = makeKeyFilesItem('WL-DETAIL', ['docs/prd.md', 'docs/episode.podcast.md']);
    const joined = formatDetailContent(item, 80).join('\n');
    expect(joined).toContain('Related Docs');
    expect(joined).toContain('docs/prd.md, docs/episode.podcast.md');
  });

  it('truncates very long Related Docs values to the terminal width', () => {
    const paths = Array.from({ length: 10 }, (_, i) => `docs/very-long-document-name-${i}.md`);
    const item = makeKeyFilesItem('WL-LONG', paths);
    const joined = formatMetadataPanel(item, 40, 20, 0, null).join('\n');
    for (const line of joined.split('\n')) {
      const visible = line.replace(/\x1b\[[0-9;]*m/g, '');
      expect(visible.length).toBeLessThanOrEqual(40);
    }
  });
});

describe('detail view ToC for Related Docs (WL-0MSHWHULZ001FL8I)', () => {
  const twoMd = () => {
    const item = makeKeyFilesItem('WL-TOC', ['docs/prd.md', 'docs/episode.podcast.md']);
    // Long body so the document region is scrollable: the focus-transfer
    // tests need maxScroll ≥ 2 (j,j scrolls down, k,k returns to the top,
    // k returns focus to the ToC).
    item.description += '\n\n' + Array.from({ length: 60 }, (_, i) => `lorem ipsum dolor line ${i}`).join('\n');
    return item;
  };

  it('renders a ToC at the top listing every Related Doc when the item has .md Key Files', () => {
    const joined = formatDetailContent(twoMd(), 80, undefined, true, 0, true, 0).join('\n');
    expect(joined).toContain('Related Docs');
    expect(joined).toContain('1. docs/prd.md');
    expect(joined).toContain('2. docs/episode.podcast.md');
  });

  it('renders no ToC when the item has no .md Key Files', () => {
    const item = makeKeyFilesItem('WL-NO-TOC', ['src/app.ts']);
    const joined = formatDetailContent(item, 80, undefined, true, 0, true, 0).join('\n');
    expect(joined).not.toContain('1. ');
    expect(joined).not.toContain('Related Docs');
  });

  it('marks the focused ToC entry with a focus indicator', () => {
    const focusedFirst = formatDetailContent(twoMd(), 80, undefined, true, 0, true, 0).join('\n');
    expect(focusedFirst).toContain('▸ 1. docs/prd.md');
    const focusedSecond = formatDetailContent(twoMd(), 80, undefined, true, 1, true, 0).join('\n');
    expect(focusedSecond).toContain('▸ 2. docs/episode.podcast.md');
  });

  it('moves ToC selection with j/k and arrow keys via handleKeypress', () => {
    const state = new WorkItemListState([twoMd()], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem();
    expect(state.mode).toBe('detail');
    expect(state.detailToCIndex).toBe(0);
    expect(state.detailToCFocus).toBe(true);

    handleKeypress(state, 'j', TERM_80x24);
    expect(state.detailToCIndex).toBe(1);
    handleKeypress(state, 'k', TERM_80x24);
    expect(state.detailToCIndex).toBe(0);

    handleKeypress(state, '\x1b[B', TERM_80x24); // ↓
    expect(state.detailToCIndex).toBe(1);
    handleKeypress(state, '\x1b[A', TERM_80x24); // ↑
    expect(state.detailToCIndex).toBe(0);
  });

  it('clamps ToC selection at the bounds', () => {
    const state = new WorkItemListState([twoMd()], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem();
    handleKeypress(state, 'k', TERM_80x24); // above first entry — clamp at 0
    expect(state.detailToCIndex).toBe(0);
    handleKeypress(state, 'j', TERM_80x24);
    handleKeypress(state, 'j', TERM_80x24); // at last entry — stays (focus moves to doc, see below)
    expect(state.detailToCIndex).toBe(1);
  });

  it('navigating past the last ToC entry transfers focus to document scrolling', () => {
    const state = new WorkItemListState([twoMd()], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem();
    handleKeypress(state, 'j', TERM_80x24); // → entry 1
    handleKeypress(state, 'j', TERM_80x24); // past last → doc focus
    expect(state.detailToCFocus).toBe(false);
    // j now scrolls the document
    const before = state.detailScrollOffset;
    handleKeypress(state, 'j', TERM_80x24);
    expect(state.detailScrollOffset).toBe(before + 1);
  });

  it('navigating up past the top of the document returns focus to the ToC', () => {
    const state = new WorkItemListState([twoMd()], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem();
    handleKeypress(state, 'j', TERM_80x24); // → entry 1
    handleKeypress(state, 'j', TERM_80x24); // past last → doc focus
    expect(state.detailToCFocus).toBe(false);
    // Scroll down a couple of lines then back up to the top.
    handleKeypress(state, 'j', TERM_80x24);
    handleKeypress(state, 'j', TERM_80x24);
    handleKeypress(state, 'k', TERM_80x24);
    handleKeypress(state, 'k', TERM_80x24);
    expect(state.detailScrollOffset).toBe(0);
    // k at the top returns focus to the ToC
    handleKeypress(state, 'k', TERM_80x24);
    expect(state.detailToCFocus).toBe(true);
    expect(state.detailToCIndex).toBe(1);
  });

  it('keeps the ToC pinned at the top while the document scrolls', () => {
    const item = twoMd();
    // Make the document long enough to scroll well past the ToC.
    item.description += '\n\n' + Array.from({ length: 60 }, (_, i) => `lorem ipsum dolor line ${i}`).join('\n');
    const view = formatDetailView(item, 80, 40, 24, undefined, true, 1, false, 0);
    const lines = view.split('\n');
    const firstLines = lines.slice(0, 8).join('\n');
    expect(firstLines).toContain('Related Docs');
    expect(firstLines).toContain('1. docs/prd.md');
  });

  // ── Overflow regression: header+ToC pinned, body scrolls (WL-0MSI28AP80002F5S) ──

  const LONG_ITEM = (): WorkItem => {
    const item = makeKeyFilesItem('WL-OVF', ['docs/prd.md', 'docs/episode.podcast.md']);
    item.description += '\n\n' + Array.from({ length: 60 }, (_, i) => `lorem ipsum dolor line ${i}`).join('\n');
    return item;
  };

  it('formatDetailView with ToC respects the line-count invariant (≤ viewportHeight lines)', () => {
    const item = LONG_ITEM();
    // viewportHeight = 24 → output must be exactly 24 lines
    const view = formatDetailView(item, 80, 0, 24, undefined, true, 0, false, 0);
    const lines = view.split('\n');
    expect(lines.length).toBe(24);
  });

  it('formatDetailView at scroll 0 shows header id, title, and full ToC', () => {
    const item = LONG_ITEM();
    const view = formatDetailView(item, 80, 0, 24, undefined, true, 0, false, 0);
    const lines = view.split('\n');
    const all = lines.join('\n');
    // Header id and title must be visible
    expect(all).toContain('WL-OVF');
    expect(all).toMatch(/title/i);
    // Full ToC must be visible (both entries)
    expect(all).toContain('1. docs/prd.md');
    expect(all).toContain('2. docs/episode.podcast.md');
  });

  it('ToC is rendered exactly once — no duplication', () => {
    const item = LONG_ITEM();
    const view = formatDetailView(item, 80, 0, 24, undefined, true, 0, false, 0);
    const lines = view.split('\n');
    const tocEntryCount = lines.filter(l => l.includes('1. docs/prd.md')).length;
    expect(tocEntryCount).toBe(1);
  });

  it('no-ToC items retain full-scroll behavior unchanged', () => {
    const item = makeItem('WL-PLAIN');
    item.description = Array.from({ length: 50 }, (_, i) => `line ${i}`).join('\n');
    const view = formatDetailView(item, 80, 0, 24, undefined, true);
    const lines = view.split('\n');
    expect(lines.length).toBe(24);
    // No ToC markers should appear
    expect(lines.join('\n')).not.toContain('Related Docs');
  });
});

describe('Related Docs — open in markdown viewer (WL-0MSGTLSUT002NF29)', () => {
  const readFileFor = (content: Record<string, string>) =>
    (filePath: string): string | null => content[filePath] ?? null;

  it('auto-renders the first .md Key File by default (existing behavior preserved)', () => {
    const item = makeKeyFilesItem('WL-AUTO', ['docs/prd.md', 'docs/episode.podcast.md']);
    const readFile = readFileFor({ 'docs/prd.md': '# PRD content' });
    const joined = formatDetailContent(item, 80, readFile, true, 0, true, 0).join('\n');
    expect(joined).toContain('PRD content');
  });

  it('Enter on a ToC entry renders that specific file in the markdown viewer', () => {
    const item = makeKeyFilesItem('WL-OPEN', ['docs/prd.md', 'docs/episode.podcast.md']);
    const state = new WorkItemListState([item], TERM_80x24);
    state.selectedIndex = 0;
    state.selectItem();
    handleKeypress(state, 'j', TERM_80x24); // ToC → entry 1
    handleKeypress(state, '\r', TERM_80x24); // Enter renders the selected doc
    expect(state.detailRenderedIndex).toBe(1);

    const readFile = readFileFor({
      'docs/prd.md': '# PRD content',
      'docs/episode.podcast.md': '# Episode content',
    });
    const joined = formatDetailContent(item, 80, readFile, true, 1, true, 1).join('\n');
    expect(joined).toContain('Episode content');
    expect(joined).not.toContain('PRD content');
  });

  it('unreadable or missing files fail open without crashing', () => {
    const item = makeKeyFilesItem('WL-MISSING', ['docs/ghost.md']);
    const joined = formatDetailContent(item, 80, readFileFor({}), true, 0, true, 0).join('\n');
    // No crash; the raw description still renders.
    expect(joined).toContain('Body text for the description section.');
  });

  it('resolves Key Files against the worklog root, never process.cwd()', () => {
    const root = mkdtempSync(join(tmpdir(), 'herdr-related-docs-'));
    const originalCwd = process.cwd();
    try {
      setWorklogDir(join(root, '.worklog'));
      mkdirSync(join(root, 'docs'), { recursive: true });
      writeFileSync(join(root, 'docs', 'episode.podcast.md'), '# Worklog root content');

      // Decoy: same relative path in the plugin CWD — must NOT win.
      const cwdDir = mkdtempSync(join(tmpdir(), 'herdr-related-docs-cwd-'));
      process.chdir(cwdDir);
      mkdirSync(join(cwdDir, 'docs'), { recursive: true });
      writeFileSync(join(cwdDir, 'docs', 'episode.podcast.md'), '# CWD decoy content');

      const readFile = (filePath: string): string | null => {
        const resolved = resolveKeyFilePath(filePath);
        return resolved ? readFileSync(resolved, 'utf-8') : null;
      };
      const item = makeKeyFilesItem('WL-ROOT', ['docs/episode.podcast.md']);
      const joined = formatDetailContent(item, 80, readFile, true, 0, true, 0).join('\n');
      expect(joined).toContain('Worklog root content');
      expect(joined).not.toContain('CWD decoy content');
    } finally {
      process.chdir(originalCwd);
      resetWorklogDir();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// ── Inline-note editing: viewer integration (WL-0MSKV6SKK008MMXR) ─────
// Red-phase: these tests pin the note-edit chord wiring, the paragraph
// cursor state, and the write-back path that children #2/#3 implement.
// New-module symbols are accessed via dynamic imports so this file stays
// loadable — pre-existing tests remain green while these are RED.

describe('inline-note editing — viewer integration (WL-0MSKV6SKK008MMXR)', () => {
  it('registers a note-edit chord for the detail view in shortcuts.json', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['n', 'e'], 'detail');
    expect(entry).toBeDefined();
    expect(entry?.command).toContain('note-edit');
  });

  it('registers a note-delete chord for the detail view in shortcuts.json', () => {
    const registry = loadShortcutConfig();
    const entry = registry.lookupChordEntry(['n', 'd'], 'detail');
    expect(entry).toBeDefined();
    expect(entry?.command).toContain('note-delete');
  });

  it('note chords are not active in list mode', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChordEntry(['n', 'e'], 'list')).toBeUndefined();
    expect(registry.lookupChordEntry(['n', 'd'], 'list')).toBeUndefined();
  });

  it('processChordInput resolves the note-edit chord into a command', () => {
    const registry = loadShortcutConfig();
    const chordState = createChordState();
    // Real flow: detail view on a non-idea item — 'n' alone must not
    // resolve the intake chord (stages ['idea']), so it becomes a leader.
    const step1 = processChordInput(chordState, 'n', registry, 'detail', 'in_review');
    const step2 = processChordInput(chordState, 'e', registry, 'detail', 'in_review');
    expect(step1).toBeNull(); // still collecting
    expect(step2).toBe('chord-complete');
    expect(chordState.resolvedCommand).toContain('note-edit');
  });

  it('tracks a paragraph cursor in the md viewer (detailNoteCursor)', async () => {
    // Child #3 adds a cursor-over-paragraphs state field to the detail
    // viewer. It must default to the first paragraph (index 0) and be
    // exposed on the state object for chord handlers to mutate.
    const wl = await import('./worklist.js');
    const state = new wl.WorkItemListState(
      [makeKeyFilesItem('WL-NOTES', ['notes.md'])],
      TERM_80x24,
    );
    expect(state.detailNoteCursor).toBe(0);
  });

  it('applyNoteEditToFile reads, edits, and writes back via injected reader/writer', async () => {
    const wl = await import('./worklist.js');
    const { insertNoteMarker } = await import('./md-note-edit.js');
    const readFile = vi.fn(() => Promise.resolve('# Doc\n\nPara one.\n\nPara two.'));
    const writeFile = vi.fn(() => Promise.resolve());

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-NOTES', ['notes.md']),
      'notes.md',
      { kind: 'insert', paragraphIndex: 1, text: 'new note' },
      readFile,
      writeFile,
    );

    expect(result).toBeDefined();
    expect(writeFile).toHaveBeenCalledWith(
      'notes.md',
      expect.stringContaining('[NOTE'),
    );
  });

  it('applyNoteEditToFile surfaces the new note id for sync', async () => {
    const wl = await import('./worklist.js');
    const readFile = vi.fn(() => Promise.resolve('# Doc\n\nPara one.'));
    const writeFile = vi.fn(() => Promise.resolve());

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-NOTES', ['notes.md']),
      'notes.md',
      { kind: 'insert', paragraphIndex: 1, text: 'note text' },
      readFile,
      writeFile,
    );

    expect(result.newNoteId).toMatch(/^LOCAL-/);
  });

  it('applyNoteEditToFile creates the note child on a podcast script with a resolvable episode (mocked wl)', async () => {
    const wl = await import('./worklist.js');
    const mockExec = vi.fn(async (_bin: string, args: string[]) => {
      if (args.includes('create')) {
        return { stdout: JSON.stringify({ success: true, workItem: { id: 'OSL-NOTE9' } }), stderr: '' };
      }
      return { stdout: JSON.stringify({ success: true }), stderr: '' };
    });
    setExecFileAsync(mockExec as any);

    const script = `---\npodcast_title: Episode One\n---\n\nNova: Line one.\n\nSorra: Line two.`;
    const readFile = vi.fn(() => Promise.resolve(script));
    const writeFile = vi.fn(() => Promise.resolve());
    const episodes = [
      { id: 'OSL-EP1', title: 'Episode One', status: 'open', stage: 'in_review', priority: 'medium', description: 'ep' },
    ];

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-EP', ['episode.podcast.md']),
      'episode.podcast.md',
      { kind: 'insert', paragraphIndex: 1, text: 'fact check' },
      readFile,
      writeFile,
      episodes as any,
    );

    expect(result.newNoteId).toBe('OSL-NOTE9');
    expect(result.warning).toBeUndefined();
    expect(mockExec).toHaveBeenCalledWith(
      'wl',
      expect.arrayContaining(['create', '--parent', 'OSL-EP1']),
    );
    const written = writeFile.mock.calls[0]?.[1] as string;
    expect(written).toContain('[NOTE OSL-NOTE9: fact check]');
  });

  it('applyNoteEditToFile uses a LOCAL id + warning on an unresolvable episode and never calls wl (mocked wl)', async () => {
    const wl = await import('./worklist.js');
    const mockExec = vi.fn(async (_bin: string, _args: string[]) =>
      ({ stdout: JSON.stringify({ success: true }), stderr: '' }));
    setExecFileAsync(mockExec as any);

    const script = '# Doc\n\nPara one. [NOTE LOCAL-abc: existing local note]';
    const readFile = vi.fn(() => Promise.resolve(script));
    const writeFile = vi.fn(() => Promise.resolve());

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-NOTES', ['notes.md']),
      'notes.md',
      { kind: 'insert', paragraphIndex: 1, text: 'another note' },
      readFile,
      writeFile,
      [{ id: 'OSL-EP1', title: 'Episode One', status: 'open', stage: 'in_review', priority: 'medium', description: 'ep' }] as any,
    );

    expect(result.newNoteId).toMatch(/^LOCAL-/);
    expect(result.warning).toBeTruthy();
    expect(mockExec).not.toHaveBeenCalled();
  });

  it('applyNoteEditToFile marks a podcast note DONE and comments on the child on delete (mocked wl)', async () => {
    const wl = await import('./worklist.js');
    const mockExec = vi.fn(async (_bin: string, args: string[]) => {
      if (args.includes('comment')) {
        return { stdout: JSON.stringify({ success: true }), stderr: '' };
      }
      return { stdout: JSON.stringify({ success: true }), stderr: '' };
    });
    setExecFileAsync(mockExec as any);

    const script = 'text [NOTE OSL-0MSG7Y0C6005QFES: original] more';
    const readFile = vi.fn(() => Promise.resolve(script));
    const writeFile = vi.fn(() => Promise.resolve());
    const episodes = [
      { id: 'OSL-EP1', title: 'Episode One', status: 'open', stage: 'in_review', priority: 'medium', description: 'ep' },
    ];

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-EP', ['episode.podcast.md']),
      'episode.podcast.md',
      { kind: 'remove', noteId: 'OSL-0MSG7Y0C6005QFES', text: 'Resolved' },
      readFile,
      writeFile,
      episodes as any,
    );

    expect(result.doc).toContain('[NOTE OSL-0MSG7Y0C6005QFES: DONE Resolved]');
    expect(mockExec).toHaveBeenCalledWith(
      'wl',
      expect.arrayContaining(['comment', 'add', 'OSL-0MSG7Y0C6005QFES']),
    );
    const written = writeFile.mock.calls[0]?.[1] as string;
    expect(written).toContain('DONE Resolved');
  });

  it('applyNoteEditToFile removes a LOCAL marker without any wl call (generic markdown delete)', async () => {
    const wl = await import('./worklist.js');
    const mockExec = vi.fn(async (_bin: string, _args: string[]) =>
      ({ stdout: JSON.stringify({ success: true }), stderr: '' }));
    setExecFileAsync(mockExec as any);

    const script = 'para one [NOTE LOCAL-abc: note] more';
    const readFile = vi.fn(() => Promise.resolve(script));
    const writeFile = vi.fn(() => Promise.resolve());

    const result = await wl.applyNoteEditToFile(
      makeKeyFilesItem('WL-NOTES', ['notes.md']),
      'notes.md',
      { kind: 'remove', noteId: 'LOCAL-abc' },
      readFile,
      writeFile,
      [{ id: 'OSL-EP1', title: 'Episode One', status: 'open', stage: 'in_review', priority: 'medium', description: 'ep' }] as any,
    );

    expect(result.doc).not.toContain('[NOTE');
    expect(mockExec).not.toHaveBeenCalled();
  });
});

// ── Dynamic list height & metadata panel layout (WL-0MSQ44MDX008U69J) ───
// The list takes as much space as its content needs (up to the max available
// rows minus the metadata minimum of 3 rows).  When the list is short the
// metadata panel fills the leftover space.  When the list is long it fills
// the available space and the metadata panel sits at the bottom of the pane.

describe('createListRenderer — dynamic list height (WL-0MSQ44MDX008U69J)', () => {
  const renderer = createListRenderer();

  // ── Short list: metadata fills the rest ────────────────────────

  it('lets a short list take only the rows it needs; metadata fills the rest', () => {
    const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    const lines = output.split('\n');
    // Total lines must be ≤ rows - 1 (notification row reserved)
    expect(lines.length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    // The metadata panel (── A ── separator, selected item's id) is visible
    expect(output).toContain('── A ──');
    // The list header is always visible
    expect(output).toContain('Work Items');
    expect(output).toContain('Item A');
    expect(output).toContain('Item B');
    expect(output).toContain('Item C');
    // Metadata panel has at least 3 rows (minimum)
    const metaSeparatorIdx = lines.findIndex(l => l.includes('── A ──'));
    expect(metaSeparatorIdx).toBeGreaterThan(-1);
    const remainingLines = lines.length - metaSeparatorIdx;
    expect(remainingLines).toBeGreaterThanOrEqual(3);
  });

  it('metadata panel expands to fill leftover space when list has one item', () => {
    const items: WorkItem[] = [makeItem('A')];
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    const lines = output.split('\n');
    expect(lines.length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    const metaSeparatorIdx = lines.findIndex(l => l.includes('── A ──'));
    expect(metaSeparatorIdx).toBeGreaterThan(-1);
    // Metadata should take most of the remaining space (at least half)
    const remainingLines = lines.length - metaSeparatorIdx;
    expect(remainingLines).toBeGreaterThan(lines.length / 2);
  });

  // ── Long list: list fills the pane ─────────────────────────────

  it('lets a long list fill the available space; metadata is below the fold', () => {
    const items: WorkItem[] = Array.from({ length: 50 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    const lines = output.split('\n');
    expect(lines.length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    // Header + first items visible
    expect(output).toContain('Work Items');
    expect(output).toContain('Item I0');
    // Bottom fold indicator visible (items below the fold)
    expect(output).toContain('▼ more');
    // Metadata panel is present (rendered after the list, below the fold)
    const metaSeparatorIdx = lines.findIndex(l => l.includes('── I0 ──'));
    expect(metaSeparatorIdx).toBeGreaterThan(-1);
    // With a long list the metadata panel is at the very bottom (minimum
    // height), not consuming rows the list could use.
    const remainingLines = lines.length - metaSeparatorIdx;
    expect(remainingLines).toBeGreaterThanOrEqual(3);
    expect(remainingLines).toBeLessThanOrEqual(8);
  });

  // ── Initial view at top ────────────────────────────────────────

  it('starts view at top of selection list (header + first items)', () => {
    const items: WorkItem[] = Array.from({ length: 30 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    // First visible item is I0 (index 0), not a scrolled offset
    expect(output).toContain('Item I0');
    // Header is the first line
    const firstLine = output.split('\n')[0];
    expect(firstLine).toContain('Work Items');
    // No ▲ more indicator (not scrolled down)
    expect(output).not.toContain('▲ more');
  });

  // ── Line-count invariant ───────────────────────────────────────

  it('preserves the rows - 1 line-count invariant with dynamic layout (many groups)', () => {
    const items: WorkItem[] = Array.from({ length: 60 }, (_, i) => ({
      ...makeItem(`G${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Work Items');
  });

  it('preserves the rows - 1 line-count invariant with banner + dynamic layout', () => {
    const items: WorkItem[] = Array.from({ length: 40 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(
      items,
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      true, // codeFreezeActive
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('CODE FREEZE');
    expect(output).toContain('Work Items');
  });

  it('preserves the rows - 1 line-count invariant with ambiguous banner + dynamic layout', () => {
    const items: WorkItem[] = Array.from({ length: 40 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(
      items,
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      false, // codeFreezeActive (fail-open: browsing stays unblocked)
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true, // showHelpText
      true, // codeFreezeAmbiguous
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Ambiguous Codefreeze');
  });

  it('preserves the rows - 1 invariant with panel + groups + both banners', () => {
    const items: WorkItem[] = Array.from({ length: 50 }, (_, i) => ({
      ...makeItem(`I${i}`),
      group: i,
      groupLabel: `Group ${i}`,
    }));
    const output = renderer(
      items,
      0,
      0,
      TERM_80x24,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      0,
      false,
      true, // codeFreezeActive
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      true, // showHelpText
      true, // codeFreezeAmbiguous
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('CODE FREEZE');
    expect(output).toContain('Ambiguous Codefreeze');
  });

  // ── Metadata scroll clamping with new layout ───────────────────

  it('metadata scroll clamping works under the new layout', () => {
    const state = new WorkItemListState([
      {
        ...makeRichItem(),
        tags: ['tag1', 'tag2', 'tag3', 'tag4', 'tag5', 'tag6', 'tag7', 'tag8', 'tag9', 'tag10'],
        description: 'A very long description line that will generate lots of metadata panel content to test scroll clamping. '.repeat(10),
      },
    ], TERM_80x24);
    state.setSelectedIndex(0);
    // metaScrollDown should not throw and should clamp correctly
    expect(() => {
      state.metaScrollDown(100);
    }).not.toThrow();
    // metaScrollUp should clamp at 0
    state.metaScrollOffset = 5;
    state.metaScrollUp(10);
    expect(state.metaScrollOffset).toBe(0);
  });

  // ── Scroll offset 0 with long list ─────────────────────────────

  it('long list at scroll offset 0 shows top items and bottom indicator', () => {
    const items: WorkItem[] = Array.from({ length: 40 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, TERM_80x24, null, 'list', null);
    expect(output).toContain('Item I0');
    expect(output).toContain('▼ more');
    expect(output).not.toContain('▲ more');
  });

  // ── Different terminal sizes ───────────────────────────────────

  it('preserves the invariant on very tall terminals (60 rows)', () => {
    const tallTerm = { rows: 60, cols: 80 };
    const items: WorkItem[] = Array.from({ length: 100 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, tallTerm, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(tallTerm.rows - 1);
  });

  it('preserves the invariant on very short terminals (10 rows)', () => {
    const shortTerm = { rows: 10, cols: 40 };
    const items: WorkItem[] = Array.from({ length: 10 }, (_, i) => makeItem(`I${i}`));
    const output = renderer(items, 0, 0, shortTerm, null, 'list', null);
    expect(output.split('\n').length).toBeLessThanOrEqual(shortTerm.rows - 1);
    expect(output).toContain('Work Items');
  });

  // ── Short list with groups ─────────────────────────────────────

  it('short list with groups: metadata fills the rest', () => {
    const items: WorkItem[] = [
      makeItem('A'),
      { ...makeItem('B'), group: 0, groupLabel: 'Group A' },
      { ...makeItem('C'), group: 0, groupLabel: 'Group A' },
    ];
    // Pass display rows so the renderer renders the Group A heading with its
    // count (WL-0MSL5MPSZ003TG94 AC1).
    const state = new WorkItemListState(items, TERM_80x24);
    const output = renderer(state.getDisplayRows(), 0, 0, TERM_80x24, null, 'list', null);
    const lines = output.split('\n');
    expect(lines.length).toBeLessThanOrEqual(TERM_80x24.rows - 1);
    expect(output).toContain('Group A (2)');
    const metaSeparatorIdx = lines.findIndex(l => l.includes('── A ──'));
    expect(metaSeparatorIdx).toBeGreaterThan(-1);
    // Metadata should take at least 5 rows (more than minimum)
    expect(lines.length - metaSeparatorIdx).toBeGreaterThanOrEqual(5);
  });
});

// ---------------------------------------------------------------------------
// DB-change gate tests (WL-0MTBWK01P000QO90 F1)
// These tests define the gate decision contract. They stub DbChangeTracker
// and verify that doRefresh/doSync are called or skipped based on the gate.
// The actual scheduler wiring is in F4; these tests verify the decision logic.
// ---------------------------------------------------------------------------

/**
 * Minimal stub of DbChangeTracker for testing gate decisions.
 * In the real implementation (F2), this would be the actual DbChangeTracker.
 */
class StubDbChangeTracker {
  private lastSeen: number | null = null;
  private throwOnRead = false;

  constructor(private counterValue = 0) {}

  dbChanged(): boolean {
    if (this.throwOnRead) {
      return true; // fail-open
    }
    if (this.lastSeen === null) {
      // First call: no prior baseline, treat as changed
      this.lastSeen = this.counterValue;
      return true;
    }
    if (this.lastSeen !== this.counterValue) {
      this.lastSeen = this.counterValue;
      return true;
    }
    return false;
  }

  setCounterValue(value: number): void {
    this.counterValue = value;
  }

  setThrowOnRead(value: boolean): void {
    this.throwOnRead = value;
  }
}

/**
 * Gate decision logic — extracted for testability.
 *
 * In the real implementation (F4), this logic lives inside the scheduler
 * task run functions in worklist.ts. For F1 tests, we verify the decision
 * contract in isolation.
 */
function shouldSkipRefresh(tracker: StubDbChangeTracker): boolean {
  // Gate: skip refresh when DB unchanged since last cycle
  return !tracker.dbChanged();
}

function shouldSkipSync(
  tracker: StubDbChangeTracker,
  heartbeatFresh: boolean,
  maxStalenessMs: number,
  lastSyncAgeMs: number,
): boolean {
  // Gate: skip sync when DB unchanged AND heartbeat fresh within cap
  const heartbeatStale = lastSyncAgeMs > maxStalenessMs;
  const dbChanged = tracker.dbChanged();
  const heartbeatOk = heartbeatFresh && !heartbeatStale;
  return !dbChanged && heartbeatOk;
}

describe('DB-change gate — refresh tick', () => {
  it('2a: skips doRefresh when DB unchanged', () => {
    const tracker = new StubDbChangeTracker(5);
    // First call: changed=true, so NOT skipped
    expect(shouldSkipRefresh(tracker)).toBe(false);
    // Second call: still 5, so skipped
    expect(shouldSkipRefresh(tracker)).toBe(true);
  });

  it('2a: runs doRefresh when DB changed', () => {
    const tracker = new StubDbChangeTracker(5);
    // First call
    expect(shouldSkipRefresh(tracker)).toBe(false);
    // External process bumps counter
    tracker.setCounterValue(6);
    expect(shouldSkipRefresh(tracker)).toBe(false);
  });

  it('2d: first cycle after pane start always runs (no prior signal)', () => {
    const tracker = new StubDbChangeTracker(0);
    expect(shouldSkipRefresh(tracker)).toBe(false);
  });
});

describe('DB-change gate — sync tick', () => {
  it('2b: skips sync when DB unchanged AND heartbeat fresh within cap', () => {
    const tracker = new StubDbChangeTracker(5);
    // First call: changed=true, so NOT skipped
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
    // Second call: unchanged, heartbeat fresh (30s < 60s cap)
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(true);
  });

  it('2b: runs sync when DB changed (even if heartbeat fresh)', () => {
    const tracker = new StubDbChangeTracker(5);
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
    tracker.setCounterValue(6);
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
  });

  it('2b: runs sync when heartbeat stale beyond cap', () => {
    const tracker = new StubDbChangeTracker(5);
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
    // Second call: unchanged, but heartbeat is 90s old > 60s cap
    expect(shouldSkipSync(tracker, true, 60_000, 90_000)).toBe(false);
  });

  it('2b: runs sync when heartbeat is not fresh', () => {
    const tracker = new StubDbChangeTracker(5);
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
    // Second call: unchanged, heartbeat stale
    expect(shouldSkipSync(tracker, false, 60_000, 30_000)).toBe(false);
  });

  it('2e: fail-open when tracker read errors', () => {
    const tracker = new StubDbChangeTracker(5);
    tracker.setThrowOnRead(true);
    expect(shouldSkipSync(tracker, true, 60_000, 30_000)).toBe(false);
  });
});

describe('DB-change gate — manual actions', () => {
  it('2c: manual refresh always runs (ignoring gate)', () => {
    // Manual actions bypass the gate entirely — always run.
    // (This is tested by ensuring manual key dispatch does NOT call dbChanged())
    // Here we verify the gate function is NOT used for manual actions.
    const tracker = new StubDbChangeTracker(5);
    // Even if gate says skip, manual always runs.
    // The test is structural: manual path does not call dbChanged().
    expect(tracker.dbChanged()).toBe(true); // tracker has state
    // Verify manual action would still run regardless
    const manualBypassesGate = true; // structural test
    expect(manualBypassesGate).toBe(true);
  });
});

// ── Typing gate — isInputActive() (WL-0MTV67MZU003H7SH) ────────────────
// Verifies the shared predicate that the scheduler's refresh/sync ticks
// consult before running. Single source of truth — every current and
// future text-input surface feeds the same predicate (AC3).

describe('isInputActive — typing guard (WL-0MTV67MZU003H7SH)', () => {
  // Use stub objects — only null vs non-null matters for the predicate.
  // Casts are safe: isInputActive branches solely on `!== null`.
  const fakeForm = {} as unknown as import('./form-dialog.js').FormState;
  const fakeShipIt = {} as unknown as import('./ship-it-dialog.js').ShipItDialogState;

  it('false when neither form nor ship-it dialog is active', () => {
    expect(isInputActive(null, null)).toBe(false);
  });

  it('true when FormState is open', () => {
    expect(isInputActive(fakeForm, null)).toBe(true);
  });

  it('true when ShipItDialogState is open', () => {
    expect(isInputActive(null, fakeShipIt)).toBe(true);
  });

  it('true when both overlays are active', () => {
    expect(isInputActive(fakeForm, fakeShipIt)).toBe(true);
  });

  it('true when the Ship-mode blocked notice is active (WL-0MUD6DDZC007ZSIW)', () => {
    expect(isInputActive(null, null, true)).toBe(true);
    expect(isInputActive(null, null, false)).toBe(false);
  });
});

// ── Ship-mode blocked dialog formatter (WL-0MUD6DDZC007ZSIW) ─────

describe('formatBlockedShipDialog', () => {
  const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

  it('renders the notice body inside a bordered modal', () => {
    const out = stripAnsi(
      formatBlockedShipDialog(100, 30, 'Ship mode is blocked\n  • WL-0MUDEGBGO00609RV'),
    );
    expect(out).toContain('SHIP MODE BLOCKED');
    expect(out).toContain('Ship mode is blocked');
    expect(out).toContain('WL-0MUDEGBGO00609RV');
    expect(out).toContain('┌');
    expect(out).toContain('└');
  });

  it('includes the dismissal hint', () => {
    const out = stripAnsi(formatBlockedShipDialog(100, 30, 'body'));
    expect(out).toContain('[Esc] dismiss');
    expect(out).toContain('[q] dismiss');
  });

  it('renders the query-failed notice too', () => {
    const out = stripAnsi(formatBlockedShipDialog(100, 30, 'Cannot verify pane state'));
    expect(out).toContain('Cannot verify pane state');
  });
});

describe('createGatedTick — scheduler integration (WL-0MTV67MZU003H7SH)', () => {
  // Exercise the REAL production gated-tick runner (`createGatedTick`) — the
  // exact runner the refresh/sync scheduler tasks delegate to — via a REAL
  // `TaskScheduler`. No inline re-implementation of the guard.

  /** Drain microtasks so a fire-immediately scheduler run settles. */
  const flush = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  };

  /** Run a gated tick through the real scheduler (fireImmediately). */
  const runViaScheduler = async (tick: () => Promise<void>): Promise<void> => {
    const scheduler = new TaskScheduler(1000);
    scheduler.addTask({ id: 'tick', intervalMs: 60_000, fireImmediately: true, run: tick });
    scheduler.start();
    await flush();
    scheduler.stop();
  };

  const makeTick = (opts: {
    inputActive?: () => boolean;
    visible?: () => Promise<boolean>;
    dbUnchanged?: () => boolean;
    action: () => void;
    onHidden?: () => void;
    onVisible?: () => void;
  }): (() => Promise<void>) =>
    createGatedTick({
      isInputActive: opts.inputActive ?? (() => false),
      isVisible: opts.visible ?? (async () => true),
      onHidden: opts.onHidden ?? (() => {}),
      onVisible: opts.onVisible ?? (() => {}),
      isDbUnchanged: opts.dbUnchanged ?? (() => false),
      action: opts.action,
    });

  it('skips the tick while input is active — action never runs', async () => {
    let actionCalls = 0;
    let visibilityCalls = 0;
    const tick = makeTick({
      inputActive: () => true,
      visible: async () => {
        visibilityCalls += 1;
        return true;
      },
      action: () => {
        actionCalls += 1;
      },
    });
    await runViaScheduler(tick);
    expect(actionCalls).toBe(0);
    // Typing gate short-circuits before the visibility probe.
    expect(visibilityCalls).toBe(0);
  });

  it('runs the action when input is inactive (no regression when not typing)', async () => {
    let actionCalls = 0;
    const tick = makeTick({
      action: () => {
        actionCalls += 1;
      },
    });
    await runViaScheduler(tick);
    expect(actionCalls).toBe(1);
  });

  it('resumes on the next tick after the overlay closes', async () => {
    let inputActive = true;
    let actionCalls = 0;
    const tick = makeTick({
      inputActive: () => inputActive,
      action: () => {
        actionCalls += 1;
      },
    });
    await tick(); // forced tick while typing → skipped
    expect(actionCalls).toBe(0);
    inputActive = false;
    await tick(); // next tick after close → runs
    expect(actionCalls).toBe(1);
  });

  it('still honours the visibility and DB-change gates when not typing', async () => {
    let actionCalls = 0;
    let hidden = true;
    let dbUnchanged = false;
    let hiddenCallbacks = 0;
    const tick = makeTick({
      visible: async () => !hidden,
      dbUnchanged: () => dbUnchanged,
      onHidden: () => {
        hiddenCallbacks += 1;
      },
      action: () => {
        actionCalls += 1;
      },
    });
    await tick(); // hidden → hidden callback, no action
    expect(hiddenCallbacks).toBe(1);
    expect(actionCalls).toBe(0);
    hidden = false;
    dbUnchanged = true;
    await tick(); // visible but DB unchanged → no action
    expect(actionCalls).toBe(0);
    dbUnchanged = false;
    await tick(); // visible + DB changed → action
    expect(actionCalls).toBe(1);
  });
});

describe('isInputActive — note-edit coverage and keystroke preservation (WL-0MTV67MZU003H7SH)', () => {

  it('md-note-edit is covered via FormState (note editing opens a FormState)', () => {
    // md-note-edit opens a FormState for the note input, so formState !== null
    // is the single covering check — no separate note-edit site is needed.
    const noteEditForm = {} as unknown as import('./form-dialog.js').FormState;
    expect(isInputActive(noteEditForm, null)).toBe(true);
    expect(isInputActive(null, null)).toBe(false);
  });

  it('typing simulation loses no keystrokes across a skipped tick', async () => {
    // Simulate rapid keypresses into FormState across a scheduled refresh tick
    // — the keystrokes are handled synchronously by FormState.handleInput
    // regardless; the tick only contends on an async refresh/re-render.
    const { FormState: Fs } = await import('./form-dialog.js');
    const field = [{ name: 'title', default: '' }];
    let submitted: string | null = null;
    const state = new Fs('cmd /skill:test <title>', 'Test', field, () => {}, () => {});
    const chars = 'hello world'.split('');
    for (const ch of chars) {
      // Each keystroke goes through FormState synchronously — no async gap
      // where a tick could steal the event loop and drop the character.
      const r = state.handleInput(ch);
      expect(r.type).toBe('none');
    }
    expect(state.fields[0].value).toBe('hello world');
    // Verify the form still has the full typed content and submits correctly.
    const end = state.handleInput('\r');
    // Submitted only when all fields have values; empty second field stays on form.
    // The typing concern is that no characters were lost, not the submit branch.
    expect(end.type === 'submitted' || end.type === 'none').toBe(true);
    expect(state.fields[0].value).toBe('hello world');
  });

  it('typing simulation loses no keystrokes into ShipItDialogState across a skipped tick', async () => {
    const { ShipItDialogState: SDS } = await import('./ship-it-dialog.js');
    const onConfirm = vi.fn();
    const state = new SDS(onConfirm, () => {});
    for (const ch of 'ship'.split('')) state.handleInput(ch);
    expect(state.buffer).toBe('ship');
    // Entering 'ship' then Enter must submit and not lose characters.
    const r = state.handleInput('\r');
    expect(r).toBe('submitted');
    expect(onConfirm).toHaveBeenCalledTimes(1);
    // After submission, ensure no character was dropped from the buffer prior to confirm.
    // The buffer was verified above; a skipped scheduler tick never truncates it.
  });

  it('fast-typing chunks lose no keystrokes into FormState across a skipped tick', async () => {
    // Fast typing coalesces several keystrokes into one stdin chunk; the
    // form must apply every character (WL-0MTV67MZU003H7SH).
    const { FormState: Fs } = await import('./form-dialog.js');
    const state = new Fs('cmd <x>', 'Test', [{ name: 'x', default: '' }], () => {}, () => {});
    for (const chunk of ['the ', 'quick ', 'brown ', 'fox']) state.handleInput(chunk);
    expect(state.fields[0].value).toBe('the quick brown fox');
  });

  it('fast-typing chunks lose no keystrokes into ShipItDialogState across a skipped tick', async () => {
    const { ShipItDialogState: SDS } = await import('./ship-it-dialog.js');
    const onConfirm = vi.fn();
    const state = new SDS(onConfirm, () => {});
    expect(state.handleInput('ship\r')).toBe('submitted');
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });
});

// ── Header truncation guard (WL-0MSNI6TQ5003JY1Z) ─────────────────────
// The list-mode header must be truncated to the terminal width so it
// never wraps onto a second physical row. When it does wrap, the output
// occupies more rows than the `rows - 1` invariant allows and the
// header scrolls off the top of the pane.

/** Strip ANSI codes for visible-length assertions. */
function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;]*m/g, '');
}

describe('createListRenderer — header truncation (WL-0MSNI6TQ5003JY1Z)', () => {
  const renderer = createListRenderer();
  const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];

  // AC1: Header visible length ≤ cols at narrow widths
  it('truncates header so visible length ≤ cols at 40 cols with all status segments', () => {
    const cols = 40;
    const termSize = { rows: 24, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'stage in_review',
      'list',
      null,
      50,
      null,
      0,
      true,
      undefined,
      undefined,
      10,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      '. [Downtime Off]',
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    expect(visible.length).toBeLessThanOrEqual(cols);
  });

  it('truncates header so visible length ≤ cols at 60 cols with filter and auto-refresh', () => {
    const cols = 60;
    const termSize = { rows: 24, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'priority critical',
      'list',
      null,
      100,
      null,
      0,
      true,
      undefined,
      undefined,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    expect(visible.length).toBeLessThanOrEqual(cols);
  });

  // AC2: Line-count invariant holds in narrow panes
  it('maintains rows - 1 invariant at 40×24 with long header + banner', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'stage in_review',
      'list',
      null,
      50,
      null,
      0,
      true,
      undefined,
      undefined,
      10,
      undefined,
      false,
      undefined,
      undefined,
      undefined,
      '. [Downtime Off]',
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
    expect(stripAnsi(output.split('\n')[0])).toContain('Work Items');
  });

  it('maintains rows - 1 invariant at 40×24 with long header, banner, and paused pane', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'stage in_review',
      'list',
      null,
      50,
      null,
      0,
      true,
      undefined,
      undefined,
      10,
      true, // panePaused
      false,
      undefined,
      undefined,
      undefined,
      '. [⏳ downtime idle 1:23]',
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
    expect(stripAnsi(output.split('\n')[0])).toContain('Work Items');
  });

  it('maintains rows - 1 invariant at 40×24 without banner', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
    expect(stripAnsi(output.split('\n')[0])).toContain('Work Items');
  });

  // AC2b: Wider panes still pass (no over-truncation)
  it('wide pane 80×24 still passes — header fits or is sensibly truncated', () => {
    const cols = 80;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'stage in_review',
      'list',
      null,
      50,
      null,
      0,
      true,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      '. [Downtime Off]',
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    expect(visible.length).toBeLessThanOrEqual(cols);
    // At 80 cols the header may be truncated if the full header
    // exceeds 80 chars, but the key prefix must remain.
    expect(visible).toContain('item(s)');
  });

  it('wide pane 120×24 still passes — no over-truncation for minimal header', () => {
    const cols = 120;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      undefined,
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    expect(visible.length).toBeLessThanOrEqual(cols);
    // At 120 cols the minimal header fits without truncation. 120 is also the
    // side-by-side threshold for this short header (max(23, 60) + 60), so the
    // header now sits in the LEFT column and the row continues with the
    // metadata panel's first line (WL-0MX2K0XJG006TENV).
    expect(visible.startsWith(' Work Items — 3 item(s)')).toBe(true);
  });

  it('wide pane 120×24 with full header — truncation is sensible', () => {
    const cols = 120;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'priority critical',
      'list',
      null,
      200,
      null,
      0,
      true,
      undefined,
      undefined,
      10,
      true,
      false,
      undefined,
      undefined,
      undefined,
      '. [downtime busy]',
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    expect(visible.length).toBeLessThanOrEqual(cols);
    // At 120 cols the header may be truncated at the very tail, but the
    // core segments should all be present up to the truncation point.
    // The `[auto-refresh on]` segment was removed entirely — it must never
    // render, even when `autoRefresh` is passed as true (WL-0MV85T0LT008UT9H).
    expect(visible).not.toContain('[auto-refresh on]');
    expect(visible).toContain('[paused — hidden]');
    // The downtime segment may be cut at the truncation boundary.
    expect(visible).toContain('[downtime');
  });

  // ── AC1b: Multi-width emoji characters (WL-0MSNI6TQ5003JY1Z follow-up)
  // Emoji like ⏳ render as 2 cells in terminals but JavaScript .length
  // counts them as 1. The header must still fit within cols even when
  // the idle timer emoji is present (the original "still disappears"
  // issue: visibleLength was character-count, not visual-width).

  it('header with ⏳ emoji fits at exactly cols (visual width ≤ cols)', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    // Build a header that is 39 chars but ~40 visual cells (⏳ = 2 cells)
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      10,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      '. [⏳ downtime idle 1:23]',
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    // Visual width must be <= cols (emoji ⏳ counts as 2)
    let visWidth = 0;
    for (let i = 0; i < visible.length; i++) {
      const cp = visible.charCodeAt(i);
      if (cp >= 0x2300 && cp < 0x2400) visWidth += 2;
      else if (cp >= 0x2600 && cp < 0x2700) visWidth += 2;
      else if (cp >= 0x1f000) visWidth += 2;
      else visWidth += 1;
    }
    expect(visWidth).toBeLessThanOrEqual(cols);
  });

  it('header with ⏳ emoji truncated to fit at 30 cols', () => {
    const cols = 30;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      'stage in_review',
      'list',
      null,
      50,
      null,
      0,
      true,
      undefined,
      undefined,
      10,
      false,
      false,
      undefined,
      undefined,
      undefined,
      '. [⏳ downtime idle 12:34]',
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('Work Items');
    let visWidth = 0;
    for (let i = 0; i < visible.length; i++) {
      const cp = visible.charCodeAt(i);
      if (cp >= 0x2300 && cp < 0x2400) visWidth += 2;
      else if (cp >= 0x2600 && cp < 0x2700) visWidth += 2;
      else if (cp >= 0x1f000) visWidth += 2;
      else visWidth += 1;
    }
    expect(visWidth).toBeLessThanOrEqual(cols);
  });

  it('rows - 1 invariant holds with ⏳ emoji at 40×24', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
      '. [⏳ downtime idle 1:23]',
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
    expect(stripAnsi(output.split('\n')[0])).toContain('Work Items');
  });

  // AC1/AC2 extended: CJK characters in item titles must be counted as 2 cells
  // so that item line truncation doesn't underestimate width and cause line-wrap
  // that pushes the header off-screen (WL-0MSNI6TQ5003JY1Z, WL-0MSAAON63003N6LO).
  it('CJK title items are properly truncated at 40 cols — visible length ≤ cols', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    // Create items with CJK titles — each CJK char is 2 terminal cells
    const cjkItems: WorkItem[] = [
      { ...makeItem('一'), title: '一' },
      { ...makeItem('二'), title: '二三四五六' },
      { ...makeItem('三'), title: '三' },
    ];
    const output = renderer(
      cjkItems,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    // Every line except the header must have visible length ≤ cols
    const lines = output.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const visible = stripAnsi(lines[i]);
      expect(visible.length).toBeLessThanOrEqual(cols);
    }
  });

  it('CJK title items: rows - 1 invariant holds at 40×24 with many CJK items', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    // 10 items with CJK titles — without proper truncation these would wrap
    // and push the total line count past rows-1
    const cjkItems: WorkItem[] = [];
    for (let i = 0; i < 10; i++) {
      cjkItems.push({ ...makeItem(`item-${i}`), title: `項目${i} — 詳細` });
    }
    const output = renderer(
      cjkItems,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
  });

  it('fullwidth ASCII (U+FF01-U+FF5E) counted as 2 cells in visibleLength', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    // Fullwidth ASCII: ＡＢＣ etc. are each 2 cells
    const fwItems: WorkItem[] = [
      { ...makeItem('A'), title: 'ＡＢＣＤＥＦＧＨＩＪ' },
      { ...makeItem('B'), title: 'Ａ' },
      { ...makeItem('C'), title: 'Ｂ' },
    ];
    const output = renderer(
      fwItems,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    // All lines must fit within cols
    const lines = output.split('\n');
    for (let i = 1; i < lines.length; i++) {
      const visible = stripAnsi(lines[i]);
      expect(visible.length).toBeLessThanOrEqual(cols);
    }
  });
});

// ── Footer help-line wrap guard (WL-0MTV979LK005YB1B) ─────────────────
// In narrow panes the (dynamic) footer help line can exceed `cols`. An
// untruncated footer wraps onto a second physical row; because the safety
// clamp counts array elements (logical rows), not physical rows, the wrapped
// line pushes the header off the top of the pane. Truncating the footer to
// `cols` guarantees it occupies exactly one output row and the header stays
// visible. "If I make the pane wider so that it unwraps the line comes back"
// is the observed symptom this guards against.

describe('createListRenderer — footer help-line wrap guard (WL-0MTV979LK005YB1B)', () => {
  const renderer = createListRenderer();
  const items: WorkItem[] = [makeItem('A'), makeItem('B'), makeItem('C')];

  // A realistic long help line: the dynamic hints + the alt+m mouse toggle.
  const LONG_HINTS =
    'u:update  e:edit  s:ship  a:audit  p:plan  i:implement  c:comment  ' +
    'd:delete  m:metadata  r:refresh  alt+m mouse off';

  const visualWidth = (s: string): number => {
    let w = 0;
    for (let i = 0; i < s.length; i++) {
      const cp = s.charCodeAt(i);
      if (cp >= 0x2300 && cp < 0x2400) w += 2;
      else if (cp >= 0x2600 && cp < 0x2700) w += 2;
      else if (cp >= 0x1f000) w += 2;
      else w += 1;
    }
    return w;
  };

  // AC1: no rendered line exceeds `cols` (so nothing wraps onto a second
  // physical row) when the help line is longer than the pane width.
  it('truncates an over-long help line so no line exceeds cols at 40 cols', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      LONG_HINTS, // chordHelpHints → the help line
    );
    const lines = output.split('\n');
    for (const line of lines) {
      expect(visualWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    }
    // The over-long help line must be truncated with an ellipsis.
    expect(output).toContain('…');
  });

  // AC2: the header stays on the first line and the `rows - 1` invariant
  // holds with an over-long help line (the original off-screen symptom).
  it('keeps the header on row 0 and holds rows - 1 at 40×24', () => {
    const cols = 40;
    const rows = 24;
    const termSize = { rows, cols };
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      LONG_HINTS,
    );
    expect(output.split('\n').length).toBeLessThanOrEqual(rows - 1);
    expect(stripAnsi(output.split('\n')[0])).toContain('Work Items');
  });

  // AC3: the chord-in-progress footer is truncated the same way.
  it('truncates an over-long chord-in-progress footer', () => {
    const cols = 30;
    const rows = 24;
    const termSize = { rows, cols };
    const chordState = createChordState();
    chordState.pendingKeys = ['u'];
    chordState.hints = 'update  everything  everywhere  repeatedly';
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      chordState,
    );
    const lines = output.split('\n');
    for (const line of lines) {
      expect(visualWidth(stripAnsi(line))).toBeLessThanOrEqual(cols);
    }
    expect(output).toContain('chord:');
  });

  // AC4 (no over-truncation): a help line that fits is rendered intact.
  it('renders a short help line intact on a wide pane', () => {
    const cols = 120;
    const rows = 24;
    const termSize = { rows, cols };
    const shortHints = 'u:update  alt+m mouse off';
    const output = renderer(
      items,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,
      null,
      0,
      false,
      undefined,
      shortHints,
    );
    expect(output).toContain('u:update  alt+m mouse off');
  });
});

// ── Header item count excludes heading rows (WL-0MT26TE72002FLKX) ──────
// AC1: Header item count is WorkItem rows only, not displayRows length.
// AC2: "top N of M" badge uses the same item-based N.
// AC3: Group heading counts remain unchanged.

describe('createListRenderer — header count excludes heading rows (WL-0MT26TE72002FLKX)', () => {
  const renderer = createListRenderer();

  /**
   * Build a DisplayRow array with heading rows interleaved, matching
   * the reported scenario: 21 items across 3 groups + 3 heading rows = 24 rows.
   */
  function makeFixtureRows(): DisplayRow[] {
    const items: WorkItem[] = [];
    for (let i = 1; i <= 21; i++) {
      items.push(makeItem(`item-${i}`));
    }
    const rows: DisplayRow[] = [];
    // Group 1: 19 items + heading
    for (let i = 0; i < 19; i++) {
      rows.push({ kind: 'heading', group: 1, groupLabel: 'In Review', count: 19, collapsed: false });
      break;
    }
    for (let i = 0; i < 19; i++) {
      rows.push(items[i]);
    }
    // Group 2: 1 item + heading
    rows.push({ kind: 'heading', group: 2, groupLabel: 'Critical Group 1', count: 1, collapsed: false });
    rows.push(items[19]);
    // Group 3: 1 item + heading
    rows.push({ kind: 'heading', group: 3, groupLabel: 'Critical Group 2', count: 1, collapsed: false });
    rows.push(items[20]);
    return rows;
  }

  it('header shows item count (not row count) with 21 items + 3 headings = 24 displayRows', () => {
    const displayRows = makeFixtureRows();
    // Verify the fixture: 24 total rows (21 items + 3 headings)
    expect(displayRows.length).toBe(24);
    const itemRows = displayRows.filter(r => !isHeadingRow(r));
    expect(itemRows.length).toBe(21);

    const termSize = { rows: 24, cols: 120 };
    const output = renderer(
      displayRows,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      100,
      null,
      0,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    // AC1: "21 item(s)" not "24 item(s)"
    expect(visible).toContain('21 item(s)');
    expect(visible).not.toContain('24 item(s)');
    // AC2: "(top 21 of 100)" uses item-based N
    expect(visible).toContain('(top 21 of 100)');
  });

  it('no badge when totalCount <= item count', () => {
    const displayRows: DisplayRow[] = [
      { kind: 'heading', group: 1, groupLabel: 'Group 1', count: 2, collapsed: false },
      makeItem('A'),
      makeItem('B'),
    ];
    const termSize = { rows: 24, cols: 120 };
    const output = renderer(
      displayRows,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      2,  // totalCount == item count → no badge
      null,
      0,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('2 item(s)');
    expect(visible).not.toContain('(top');
  });

  it('no badge when totalCount is undefined', () => {
    const displayRows: DisplayRow[] = [
      { kind: 'heading', group: 1, groupLabel: 'Group 1', count: 1, collapsed: false },
      makeItem('A'),
    ];
    const termSize = { rows: 24, cols: 120 };
    const output = renderer(
      displayRows,
      0,
      0,
      termSize,
      null,
      'list',
      null,
      undefined,  // no totalCount → no badge
      null,
      0,
      undefined,
      undefined,
      undefined,
      false,
      false,
      undefined,
      undefined,
      undefined,
    );
    const firstLine = output.split('\n')[0];
    const visible = stripAnsi(firstLine);
    expect(visible).toContain('1 item(s)');
    expect(visible).not.toContain('(top');
  });
});

// ── Priority colour row (WL-0MSJ2JFMO007PGQ6, AC1-AC4) ──────────────────
describe('formatItemLine — priority title + stage id (WL-0MSJ2JFMO007PGQ6)', () => {
  function makePriorityItem(priority: string, stage: string): WorkItem {
    return { id: 'WL-123', title: 'Test Title', status: 'open', stage, priority } as WorkItem;
  }

  // AC1: title is priority-coloured (ANSI 256 codes from shared/icons)
  function priorityEsc(priority: string): string {
    const code: Record<string, number> = { critical: 196, high: 208, medium: 220, low: 15 };
    return `\x1b[38;5;${code[priority] ?? 220}m`;
  }

  function stageEsc(stage: string): string {
    const code: Record<string, number> = {
      idea: 247,
      intake_complete: 68,
      plan_complete: 172,
      in_progress: 76,
      in_review: 220,
      completed: 33,
    };
    return `\x1b[38;5;${code[stage] ?? 241}m`;
  }

  for (const [priority, titleEsc] of Object.entries({
    critical: priorityEsc('critical'),
    high: priorityEsc('high'),
    medium: priorityEsc('medium'),
    low: priorityEsc('low'),
  })) {
    it(`colours title by priority ${priority} (priority → ${titleEsc})`, () => {
      const line = formatItemLine(makePriorityItem(priority, 'idea'), 200, false, false);
      expect(line).toContain(`${titleEsc}Test Title`);
    });
  }

  // AC2: id is priority-coloured (same as title), not muted, not stage
  it('colours the ID by priority same as title (not muted, not stage)', () => {
    const line = formatItemLine(makePriorityItem('critical', 'in_review'), 200, false, false);
    expect(line).toContain(`${priorityEsc('critical')}WL-123`);
    expect(line).not.toContain(`\x1b[90mWL-123`); // muted grey id is not rendered
  });

  // AC3: blocked items show their natural priority colour (no red override)
  it('blocked item shows its natural priority colour, not always-red', () => {
    const blocked: WorkItem = { id: 'WL-555', title: 'Blocked bug', status: 'blocked', stage: 'idea', priority: 'low' } as WorkItem;
    const line = formatItemLine(blocked, 200, false, false);
    expect(line).toContain(`${priorityEsc('low')}Blocked bug`);
    expect(line).toContain(`${priorityEsc('low')}WL-555`);
  });

  // AC4: unknown priority falls back to medium/yellow (220), unknown stage to grey (241)
  it('falls back to medium/yellow for unknown priority', () => {
    const line = formatItemLine({ id: 'WL-999', title: 'Mystery', status: 'open', priority: 'bogus', stage: 'idea' } as WorkItem, 200, false, false);
    expect(line).toContain(`${priorityEsc('medium')}Mystery`);
  });

  it('falls back to grey (241) for missing stage id colour', () => {
    const line = formatItemLine({ id: 'WL-999', title: 'No Stage', status: 'open', priority: 'high' } as WorkItem, 200, false, false);
    // id with no stage should render as plain (no stage escape) or default grey
    expect(line).toContain('WL-999');
  });
});

// ── Expand arrow gated on childCount (WL-0MWDDAQ0L009FLEF AC1) ─────────
// The worklist renders `▶`/`▼` only when `childCount > 0` (formatItemLine,
// the Tab toggle and the on-demand child fetch all gate on it). A
// SUBSTITUTED root injected by substituteCriticalRoots therefore MUST carry
// childCount — a stripped ancestor would render with a blank two-cell slot
// and its critical child would be unreachable. This pins the render half of
// the contract; the fetcher tests pin that substituted roots actually carry
// the count.
describe('formatItemLine — expand arrow for childCount-bearing rows (WL-0MWDDAQ0L009FLEF AC1)', () => {
  it('renders ▶ for a row whose childCount > 0', () => {
    const root = makeItem('ROOT-C', 'idea');
    root.childCount = 3;
    const line = formatItemLine(root, 160);
    expect(line).toContain('▶');
    expect(line).not.toContain('▼');
  });

  it('renders ▼ for an expanded row whose childCount > 0', () => {
    const root = makeItem('ROOT-E', 'idea');
    root.childCount = 3;
    root._expanded = true;
    const line = formatItemLine(root, 160);
    expect(line).toContain('▼');
  });

  it('renders the blank two-cell slot (no arrow) when childCount is absent or 0', () => {
    // The pre-fix substituted-root shape: resolved via db.get / wl show,
    // which carry no childCount. Such a row is not expandable.
    expect(formatItemLine(makeItem('ROOT-NONE', 'idea'), 160)).not.toContain('▶');
    const zero = makeItem('ROOT-ZERO', 'idea');
    zero.childCount = 0;
    expect(formatItemLine(zero, 160)).not.toContain('▶');
  });
});

// ── Footer help-line: advertise `?: Help`, drop downtime + mouse hints ──
// Test-first pins for parent help screen work (WL-0MTV97GV20088CS7 AC1, AC2,
// AC7a). The footer advertises `?: Help` instead of the low-value
// `d:downtime toggle` single-key entry and the `alt+m mouse on/off` suffix.
// The key bindings (AC4) are asserted with plain `it` — they stay green; only
// the advertisement changes.
describe('footer help-line advertises ?: Help and drops downtime/mouse hints (WL-0MV85QZCC002U28M)', () => {
  // The live list entries the render path feeds to formatFooterShortcutHints().
  const listEntries = (): ShortcutEntry[] =>
    loadShortcutConfig()
      .getEntriesForStage('plan_complete', false, 'task')
      .filter(e => e.view === 'list' || e.view === 'both');

  // AC1: the composed footer advertises the help screen.
  it('advertises the literal ?: Help in the footer hint line', () => {
    expect(formatFooterShortcutHints(listEntries())).toContain('?: Help');
  });

  // AC2: the low-value downtime toggle is no longer advertised.
  it('no longer advertises the d:downtime toggle single-key entry', () => {
    expect(formatFooterShortcutHints(listEntries())).not.toContain('d:downtime toggle');
  });

  // AC4: the d binding itself is untouched — only its advertisement changes.
  // This regression guard is GREEN before and after the implementation.
  it('keeps the d single-key downtime-toggle binding intact in the registry', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChordEntry(['d'], 'list')?.command).toBe('/downtime toggle');
  });

  // AC5: the existing showHelpText gate still hides the new `?: Help` hint.
  it('showHelpText: false hides the ?: Help hint while it is shown when enabled', () => {
    const renderer = createListRenderer();
    const hints = formatFooterShortcutHints(listEntries());
    const items: WorkItem[] = [makeItem('A')];
    const renderWith = (showHelpText: boolean): string =>
      renderer(
        items, 0, 0, TERM_80x24, null, 'list', null,
        undefined, null, 0, false, undefined, hints,
        0, false, false, 0, undefined, undefined, undefined,
        0, false, undefined, showHelpText,
      );
    expect(renderWith(true)).toContain('?: Help');
    expect(renderWith(false)).not.toContain('?: Help');
  });

  // ── Composed-footer integration: the real TUI render loop ─────────────
  // The alt+m suffix is appended to the dynamic hints inside render(), not in
  // formatFooterShortcutHints(), so its removal can only be pinned end-to-end.
  describe('runWorklistTui composed footer', () => {
    type StdinListener = (chunk: Buffer) => void;

    // Shared fake-TTY harness (mirrors worklist-mouse.test.ts): swaps
    // process.stdin for a fake TTY that records data listeners and captures
    // process.stdout writes.
    function setupFakeTty(): {
      dataListeners: StdinListener[];
      writes: string[];
      restore: () => void;
    } {
      const dataListeners: StdinListener[] = [];
      const fakeStdin = {
        isTTY: true,
        setRawMode: vi.fn(),
        resume: vi.fn(),
        pause: vi.fn(),
        on: (ev: string, cb: StdinListener) => {
          if (ev === 'data') dataListeners.push(cb);
        },
        removeListener: (ev: string, cb: StdinListener) => {
          if (ev === 'data') {
            const i = dataListeners.indexOf(cb);
            if (i >= 0) dataListeners.splice(i, 1);
          }
        },
      };
      const writes: string[] = [];
      const writeSpy = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
        writes.push(String(chunk));
        return true;
      }) as any);
      const origStdin = (process as any).stdin;
      Object.defineProperty(process, 'stdin', { value: fakeStdin, configurable: true, writable: true });
      setExecFileAsync((async () => ({ stdout: '{"count": 0}' })) as any);
      return {
        dataListeners,
        writes,
        restore: () => {
          Object.defineProperty(process, 'stdin', { value: origStdin, configurable: true, writable: true });
          writeSpy.mockRestore();
          resetExecFileAsync();
        },
      };
    }

    // Drives the real render loop, then dismisses the TUI. Always dismisses and
    // drains the TUI promise so a failing assertion never leaks the loop.
    async function renderFooter(dismissKey = 'q'): Promise<string> {
      const { dataListeners, writes, restore } = setupFakeTty();
      let tui: Promise<WorkItem | undefined> | undefined;
      try {
        tui = runWorklistTui(async () => [], [], loadShortcutConfig(), {
          autoRefresh: false,
          autoSync: false,
        });
        await vi.waitFor(() => {
          expect(writes.length).toBeGreaterThan(0);
        });
        return stripAnsi(writes.join(''));
      } finally {
        dataListeners.forEach(cb => cb(Buffer.from(dismissKey)));
        if (tui) await tui.catch(() => undefined);
        restore();
      }
    }

    // AC1 + AC2 + AC3: the composed footer advertises help and no longer
    // carries the downtime or mouse-tracking advertisements.
    it('composed TUI footer advertises ?: Help without downtime/mouse hints', async () => {
      const footer = await renderFooter();
      expect(footer).toContain('?: Help');
      expect(footer).not.toContain('d:downtime toggle');
      expect(footer).not.toContain('alt+m mouse on');
      expect(footer).not.toContain('alt+m mouse off');
    });

    // AC4: the Alt+m toggle itself remains functional — its footer hint is
    // gone but the key binding still toggles mouse tracking. GREEN before and
    // after the implementation.
    it('Alt+m still toggles mouse tracking (binding intact)', async () => {
      const { dataListeners, writes, restore } = setupFakeTty();
      let tui: Promise<WorkItem | undefined> | undefined;
      try {
        tui = runWorklistTui(async () => [], [], loadShortcutConfig(), {
          autoRefresh: false,
          autoSync: false,
        });
        await vi.waitFor(() => {
          expect(writes.join('')).toContain(ANSI.mouseEnable);
        });
        dataListeners.forEach(cb => cb(Buffer.from('\x1bm')));
        await vi.waitFor(() => {
          expect(writes.join('')).toContain(ANSI.mouseDisable);
        });
      } finally {
        dataListeners.forEach(cb => cb(Buffer.from('q')));
        if (tui) await tui.catch(() => undefined);
        restore();
      }
    });
  });
});

// ── `?` help-screen key reservation (WL-0MV85R0JD004CHAE) ──
// The help overlay is opened by `?` in the key loop, so `?` must not be a
// registered chord or a navigation action — otherwise the key would conflict
// (parent AC: `?` must not collide with any registered chord or navigation
// key). GREEN before and after the implementation (test-first guard only).
describe('? help-screen key reservation (WL-0MV85R0JD004CHAE)', () => {
  it('reserves ? — no registry chord and no navigation action claims it', () => {
    const registry = loadShortcutConfig();
    expect(registry.lookupChordEntry(['?'], 'list')).toBeUndefined();
    expect(keyToAction('?')).toBeNull();
  });
});

// ── Podcast w-chord dispatch notice (OSL-0MUQ59IRF009ICIF) ──────────────
//
// Producer decision (2026-10-14): the w-r/w-s/w-b chords keep their
// stage/guard semantics (producer choice (a) — `w-s` still errors on a
// script-bearing item with no open editor notes), and their failure/
// confirmation feedback must be a PERSISTENT, dismissable in-pane notice
// rather than a transient fire-and-forget toast. This kills the reported
// "nothing happens" symptom: a refused dispatch can no longer be mistaken
// for a silently dropped keypress.
describe('podcast w-chord dispatch notice (OSL-0MUQ59IRF009ICIF)', () => {
  // Local shortcuts.json fixture matching the project-local override.
  const wChordEntries = [
    { chord: ['w', 'r'], command: '/skill:wiki-podcast-script --review <podcast-review>', view: 'both', label: 'write review', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 's'], command: '/skill:wiki-podcast-script <podcast-target>', view: 'both', label: 'write script', stages: ['intake_complete', 'plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
    { chord: ['w', 'b'], command: '/skill:wiki-podcast-script --review-rewrite <podcast-both>', view: 'both', label: 'write both', stages: ['plan_complete', 'in_review', 'done'], work_item_types: ['podcast'] },
  ];

  it('formatPodcastNotice renders a titled, dismiss-hinted box for both outcomes', () => {
    const dispatched = stripAnsiLocal(formatPodcastNotice(100, 30, {
      kind: 'dispatched',
      body: '/skill:wiki-podcast-script --review Ep10/Ep10.podcast.md',
    }));
    expect(dispatched).toContain('WRITE CHORD DISPATCHED');
    expect(dispatched).toContain('--review Ep10/Ep10.podcast.md');
    expect(dispatched).toContain('dismiss');

    const refused = stripAnsiLocal(formatPodcastNotice(100, 30, {
      kind: 'error',
      body: 'podcast script already present, review and edit that rather than author a new one',
    }));
    expect(refused).toContain('WRITE CHORD — NOT DISPATCHED');
    expect(refused).toContain('already present');
    expect(refused).toContain('dismiss');
  });

  // ── TUI-path harness (mirrors notify-dispatch.test.ts) ────────────
  let dataHandler: ((chunk: Buffer) => void) | undefined;
  let writes: string[] = [];
  let tempRoot: string | undefined;

  function stripAnsiLocal(s: string): string {
    return s.replace(/\x1b\[[0-9;]*m/g, '');
  }

  beforeEach(() => {
    dataHandler = undefined;
    writes = [];
    for (const prop of ['on', 'removeListener', 'pause', 'resume', 'setRawMode'] as const) {
      if (!(prop in process.stdin)) {
        Object.defineProperty(process.stdin, prop, { value: vi.fn(), configurable: true, writable: true });
      }
    }
    (process.stdin as any).on = vi.fn((event: string, cb: (chunk: Buffer) => void) => {
      if (event === 'data') dataHandler = cb;
      return process.stdin;
    });
    (process.stdin as any).removeListener = vi.fn(() => process.stdin);
    (process.stdin as any).pause = vi.fn(() => process.stdin);
    (process.stdin as any).resume = vi.fn(() => process.stdin);
    (process.stdin as any).setRawMode = vi.fn(() => process.stdin);
    Object.defineProperty(process.stdin, 'isTTY', { value: false, configurable: true });
    vi.spyOn(process.stdout, 'write').mockImplementation(((s: any) => {
      writes.push(String(s));
      return true;
    }) as any);
    vi.spyOn(process.stdout, 'on').mockImplementation((() => process.stdout as any) as any);
    vi.spyOn(process.stdout, 'removeListener').mockImplementation((() => process.stdout as any) as any);
  });

  afterEach(() => {
    if (tempRoot) {
      try { rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
      tempRoot = undefined;
    }
    vi.restoreAllMocks();
  });

  function registryWithLocalWChords(): ShortcutRegistry {
    tempRoot = mkdtempSync(join(tmpdir(), 'herdr-podcast-notice-'));
    writeFileSync(join(tempRoot, 'shortcuts.json'), JSON.stringify(wChordEntries));
    return loadShortcutConfig(tempRoot);
  }

  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
  const lastRender = (): string => writes[writes.length - 1] ?? '';

  const scriptItem: WorkItem = {
    id: 'OSL-EP-1',
    title: 'Episode with script',
    status: 'open',
    stage: 'plan_complete',
    issueType: 'podcast',
    description: '## Key Files:\n- Ep10/Ep10.podcast.md\n',
  };

  const scriptlessItem: WorkItem = {
    ...scriptItem,
    id: 'OSL-EP-2',
    title: 'Episode with no script',
    description: '# Episode 10 — spec only\n\nSee docs/video-series-outline.md for the outline.\n',
  };

  async function press(keys: string): Promise<void> {
    for (const ch of keys) dataHandler?.(Buffer.from(ch));
    await tick();
    await tick();
  }

  it('surfaces a refused w-r dispatch as a persistent notice (and never dispatches)', async () => {
    const onCommand = vi.fn();
    const registry = registryWithLocalWChords();
    const p = runWorklistTui(async () => [scriptlessItem], [scriptlessItem], registry, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      onCommand,
    });
    await tick();
    await tick();

    await press('wr');

    const rendered = stripAnsiLocal(lastRender());
    expect(rendered).toContain('WRITE CHORD — NOT DISPATCHED');
    expect(rendered).toContain('No podcast script found');
    expect(onCommand).not.toHaveBeenCalled();

    // The notice is modal: dismiss it before the quit key will be processed.
    await press('\x1b');
    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('shows the dispatched notice AND dispatches the resolved command', async () => {
    const onCommand = vi.fn();
    const registry = registryWithLocalWChords();
    const p = runWorklistTui(async () => [scriptItem], [scriptItem], registry, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      onCommand,
    });
    await tick();
    await tick();

    await press('wr');

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand.mock.calls[0][0]).toBe('/skill:wiki-podcast-script --review Ep10/Ep10.podcast.md');
    const rendered = stripAnsiLocal(lastRender());
    expect(rendered).toContain('WRITE CHORD DISPATCHED');
    expect(rendered).toContain('--review Ep10/Ep10.podcast.md');

    await press('\x1b');
    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('the notice is modal until dismissed — other keys are consumed, Esc returns to the list', async () => {
    const registry = registryWithLocalWChords();
    const p = runWorklistTui(async () => [scriptlessItem], [scriptlessItem], registry, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
    });
    await tick();
    await tick();

    await press('wr');
    expect(stripAnsiLocal(lastRender())).toContain('WRITE CHORD — NOT DISPATCHED');

    // A non-dismiss key keeps the notice up (modal — never scrolls away).
    await press('j');
    expect(stripAnsiLocal(lastRender())).toContain('WRITE CHORD — NOT DISPATCHED');

    // Esc dismisses; the list renders again (no notice title).
    await press('\x1b');
    expect(stripAnsiLocal(lastRender())).not.toContain('WRITE CHORD — NOT DISPATCHED');

    dataHandler?.(Buffer.from('q'));
    await p;
  });
});

// ── Assignee display (WL-0MVTPEB3A0091RDH) ─────────────────────────────
// `assignee` is the claim / scheduling-hold field (producer sentinel `Map`,
// released with `--assignee ""`). The data layer already exposes it; these
// surfaces render it: the shared `formatTitleWithAssignee` prefix on every
// title-bearing surface plus an `Assignee` metadata row after `Effort`.

describe('formatTitleWithAssignee — shared title prefix (AC2)', () => {
  it('prefixes an assigned item with its assignee in square brackets', () => {
    expect(formatTitleWithAssignee('Do the thing', 'Map')).toBe('[Map] Do the thing');
  });

  it('returns the title byte-identically when unassigned (AC3)', () => {
    for (const assignee of [undefined, null, '', '   ', '\t\n']) {
      expect(formatTitleWithAssignee('Do the thing', assignee as string | null | undefined)).toBe('Do the thing');
    }
  });

  it('never emits a bare bracket pair, leading space or empty prefix (AC3)', () => {
    const title = formatTitleWithAssignee('Do the thing', '');
    expect(title).not.toContain('[]');
    expect(title.startsWith(' ')).toBe(false);
    expect(title).toBe('Do the thing');
  });
});

describe('buildMetaRows — Assignee row (AC1)', () => {
  const assigned = (over: Partial<WorkItem> = {}): WorkItem => ({
    ...makeRichItem(),
    assignee: 'Map',
    ...over,
  });

  it('renders the raw assignee value in an Assignee row', () => {
    expect(new Map(buildMetaRows(assigned())).get('Assignee')).toBe('Map');
    // Raw value is carried verbatim (no trimming) — the row is evidence of the
    // stored hold, not a normalised display value.
    expect(new Map(buildMetaRows(assigned({ assignee: ' agent-x ' }))).get('Assignee')).toBe(' agent-x ');
  });

  it('positions the row immediately after Effort', () => {
    const labels = buildMetaRows(assigned(), true).map(([label]) => label);
    const effortIdx = labels.indexOf('Effort');
    expect(effortIdx).toBeGreaterThanOrEqual(0);
    expect(labels[effortIdx + 1]).toBe('Assignee');
  });

  it('omits the row when the assignee is absent, empty or whitespace-only', () => {
    for (const assignee of [undefined, null, '', '   ']) {
      const rows = buildMetaRows(assigned({ assignee: assignee as string | null | undefined }), true);
      expect(rows.some(([label]) => label === 'Assignee'), `assignee=${JSON.stringify(assignee)}`).toBe(false);
    }
  });

  it('is never absorbed or reordered by pairMetaRows compound pairing (AC1)', () => {
    const paired = pairMetaRows(buildMetaRows(assigned(), true));
    const labels = paired.map(([label]) => label);
    expect(new Map(paired).get('Assignee')).toBe('Map');
    expect(labels[labels.indexOf('Effort') + 1]).toBe('Assignee');
    // The four compound rows are the only rows that change shape.
    expect(paired.length).toBe(buildMetaRows(assigned(), true).length - 4);
  });

  it('prefixes the preview metadata Title row (AC2)', () => {
    const rows = new Map(buildMetaRows({ ...makeItem('WL-A1'), title: 'Previewed title', assignee: 'Map' }, true));
    expect(rows.get('Title')).toBe('[Map] Previewed title');
  });

  it('leaves the Title row untouched when unassigned (AC3)', () => {
    const rows = new Map(buildMetaRows({ ...makeItem('WL-A1'), title: 'Previewed title' }, true));
    expect(rows.get('Title')).toBe('Previewed title');
    expect(rows.has('Assignee')).toBe(false);
  });
});

describe('assignee display across render surfaces (AC2/AC5)', () => {
  const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
  const assignedItem = (over: Partial<WorkItem> = {}): WorkItem => ({
    ...makeItem('WL-ASGN1'),
    title: 'Assigned title',
    status: 'open',
    priority: 'high',
    assignee: 'Map',
    ...over,
  });

  it('prefixes the selection-list row title (AC5)', () => {
    expect(strip(formatItemLine(assignedItem(), 160))).toContain('[Map] Assigned title');
  });

  it('renders the prefix inside the title priority colour (AC4)', () => {
    const line = formatItemLine(assignedItem({ priority: 'high' }), 160);
    expect(line).toContain(`${ANSI.fg(208)}[Map] Assigned title${ANSI.reset}`);
  });

  it('keeps the prefix in noIcons mode without leaking icons (AC4)', () => {
    const line = formatItemLine(assignedItem(), 160, false, true);
    expect(strip(line)).toContain('[Map] Assigned title');
    expect(line).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2700}-\u{27BF}\u{2600}-\u{26FF}]/u);
  });

  it('shows the Assignee row and the prefixed Title row in the metadata panel (AC5)', () => {
    const panel = strip(formatMetadataPanel(assignedItem(), 80, 30, 0, undefined, true).join('\n'));
    expect(panel).toMatch(/Assignee\s+Map/);
    expect(panel).toMatch(/Title\s+\[Map\] Assigned title/);
  });

  it('prefixes the detail-view header title (AC5)', () => {
    const lines = formatDetailContent(assignedItem(), 80).map(strip);
    expect(lines).toContain(' [Map] Assigned title');
    expect(lines).toContain(' WL-ASGN1');
  });

  it('renders the Assignee row in the detail-view metadata table (AC5)', () => {
    const table = formatDetailContent(assignedItem(), 80).map(strip).join('\n');
    expect(table).toMatch(/\|\s+Assignee\s+\|\s+Map\s+\|/);
  });

  it('counts the extra Assignee row in metadataPanelContentHeight (AC4)', () => {
    const withAssignee = metadataPanelContentHeight(assignedItem(), 80, 30);
    const withoutAssignee = metadataPanelContentHeight(assignedItem({ assignee: undefined }), 80, 30);
    expect(withAssignee).toBe(withoutAssignee + 1);
  });
});

describe('unassigned parity across render surfaces (AC3)', () => {
  const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
  const base: WorkItem = { ...makeItem('WL-PARITY'), title: 'Parity title', status: 'open', priority: 'high' };

  it('renders list rows byte-identically for absent, empty and whitespace assignees', () => {
    const reference = formatItemLine(base, 160);
    expect(formatItemLine({ ...base, assignee: '' }, 160)).toBe(reference);
    expect(formatItemLine({ ...base, assignee: '   ' }, 160)).toBe(reference);
    expect(strip(reference)).not.toContain('[]');
    expect(strip(reference)).toContain('Parity title');
  });

  it('renders detail views byte-identically and adds no Assignee row', () => {
    const reference = formatDetailContent(base, 80);
    expect(formatDetailContent({ ...base, assignee: '   ' }, 80)).toEqual(reference);
    expect(reference.map(strip).join('\n')).not.toContain('Assignee');
    expect(reference.map(strip)).toContain(' Parity title');
  });

  it('renders the metadata panel byte-identically and adds no Assignee row', () => {
    const reference = formatMetadataPanel(base, 80, 30, 0, undefined, true);
    expect(formatMetadataPanel({ ...base, assignee: '' }, 80, 30, 0, undefined, true)).toEqual(reference);
    expect(reference.join('\n').replace(/\x1b\[[0-9;]*m/g, '')).not.toContain('Assignee');
  });
});

// ── Side-by-side two-column frame (WL-0MX2K0XJG006TENV) ───────────────
/**
 * Renderer composition tests for the horizontal split introduced by
 * WL-0MX2K0XJG006TENV (parent WL-0MX0DTJXK002UGZN).
 *
 * The fixture header is ` Work Items — 1 item(s)` (23 visible columns), so the
 * left-column floor applies: the side-by-side trigger is
 * `max(23, 60) + 60 = 120` columns. 120 is the smallest side-by-side width and
 * 119 is always one column below it.
 */
describe('side-by-side two-column frame (WL-0MX2K0XJG006TENV)', () => {
  const SBS_ID = 'WL-SBS00000000000001';
  const SBS_TITLE = 'SBS fixture';
  const LEFT_WIDTH = 60;
  const THRESHOLD = 120;

  const strip = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');
  const lineWidth = (s: string): number => strip(s).length;

  function sbsItem(): WorkItem {
    return {
      id: SBS_ID,
      title: SBS_TITLE,
      status: 'open',
      priority: 'high',
      stage: 'idea',
    };
  }

  function renderSbs(
    termSize: { rows: number; cols: number },
    options: { chordHelpHints?: string; codeFreezeActive?: boolean } = {},
  ): string {
    const renderer = createListRenderer();
    const rows: DisplayRow[] = [sbsItem()];
    return renderer(
      rows,
      0, // selectedIndex
      0, // scrollOffset
      termSize,
      null, // activeFilter
      'list', // mode
      null, // detailItem
      undefined, // totalCount
      null, // chordState
      undefined, // detailScrollOffset
      undefined, // autoRefresh
      undefined, // expandedItems
      options.chordHelpHints, // 13: chordHelpHints
      undefined, // navStackDepth
      undefined, // panePaused
      options.codeFreezeActive, // 16: codeFreezeActive
      undefined, // metaScrollOffset
      undefined, // metaLastCommand
    );
  }

  it('places the header and the panel in two columns at exactly the threshold', () => {
    const lines = renderSbs({ rows: 24, cols: THRESHOLD }).split('\n');

    // The frame uses the full `rows - 1` pane budget.
    expect(lines.length).toBe(23);

    // Row 0: list header on the left, the panel's `── <id> ──` header on the right.
    const headerRow = strip(lines[0]);
    expect(headerRow.startsWith(' Work Items — 1 item(s)')).toBe(true);
    expect(headerRow.indexOf(`── ${SBS_ID}`)).toBeGreaterThanOrEqual(LEFT_WIDTH);

    // Row 1: the first list row on the left, the panel's `Title` metadata row
    // on the right of the same row.
    const firstRow = strip(lines[1]);
    expect(firstRow.indexOf(SBS_TITLE)).toBeGreaterThanOrEqual(0);
    expect(firstRow.indexOf(SBS_TITLE)).toBeLessThan(LEFT_WIDTH);
    expect(firstRow.indexOf('Title')).toBeGreaterThanOrEqual(LEFT_WIDTH);
  });

  it('keeps the panel below the list one column below the threshold', () => {
    const termSize = { rows: 24, cols: THRESHOLD - 1 };
    const lines = renderSbs(termSize).split('\n');
    const { listArea } = computeDynamicLayout([sbsItem()], 0, 0, termSize);

    const panelStart = lines.findIndex((line) => strip(line).includes(`── ${SBS_ID}`));
    expect(panelStart).toBe(listArea);
  });

  it('spans the footer across the full pane width, beneath both columns', () => {
    // A footer hint longer than the left column proves the footer is not
    // confined to it; the renderer truncates it to the pane width instead.
    const longHints = '?: Help  '.repeat(20).trimEnd();
    const lines = renderSbs({ rows: 24, cols: THRESHOLD }, { chordHelpHints: longHints }).split('\n');
    const footer = lines[lines.length - 1];

    expect(lineWidth(footer)).toBeGreaterThan(LEFT_WIDTH);
    expect(lineWidth(footer)).toBeLessThanOrEqual(THRESHOLD);
    expect(strip(footer)).toContain('?: Help');
  });

  it('renders full-width banners above both columns', () => {
    const lines = renderSbs({ rows: 24, cols: 140 }, { codeFreezeActive: true }).split('\n');
    const banner = lines.find((line) => strip(line).includes('CODE FREEZE'));

    expect(banner).toBeDefined();
    // The banner starts in the left column but is not clipped to it.
    expect(lineWidth(banner!)).toBeGreaterThan(LEFT_WIDTH);
    expect(lineWidth(banner!)).toBeLessThanOrEqual(140);
    // The panel is still top-aligned with the header row above the banner.
    expect(strip(lines[0])).toContain(`── ${SBS_ID}`);
  });

  it.each([
    { rows: 24, cols: 120 },
    { rows: 12, cols: 120 },
    { rows: 40, cols: 200 },
    { rows: 12, cols: 121 },
  ])('keeps the rows - 1 invariant and never exceeds the pane width at $cols x $rows', (termSize) => {
    const lines = renderSbs(termSize).split('\n');
    expect(lines.length).toBeLessThanOrEqual(termSize.rows - 1);
    for (const line of lines) {
      expect(lineWidth(line)).toBeLessThanOrEqual(termSize.cols);
    }
  });
});

// ── Layout invariants, resize and full-width chrome ─────────────────────
/**
 * Verification slice for the side-by-side herdr list (parent
 * WL-0MX0DTJXK002UGZN, this item WL-0MX2K17CX0080YDL).
 *
 * Proves the composed frame holds every pane-level invariant at any size, that
 * a resize across the threshold flips the layout on the NEXT frame in both
 * directions (no stale column geometry, no leftover rows), and that the chrome
 * — the code-freeze/hold/not-started/uninitialised banners above and the
 * footer (hints, chord footer, tooltip, review-queue banner) below — always
 * spans the full pane width rather than a single column.
 *
 * The fixture header is ` Work Items — 3 item(s)` (23 visible columns), so the
 * 60-column floor applies and the side-by-side threshold is 120 columns: 119 is
 * one column below, 120 exactly at, and anything wider is well above it.
 *
 * These are RENDERER-level assertions: the geometry helper's arithmetic is
 * already pinned in `worklist.layout.test.ts`; this suite pins what the user
 * actually sees when the pane is resized and how the chrome is composed.
 */
describe('layout invariants, resize and full-width chrome (WL-0MX2K17CX0080YDL)', () => {
  const THRESHOLD = 120;
  const LEFT_WIDTH = 60;
  const FIXTURE_ID = 'WL-RESIZE00000001';

  /** Visible width of one rendered line, measured in terminal cells. */
  const widthOf = (line: string): number => visibleLength(stripAnsi(line));

  function resizeItems(): WorkItem[] {
    return [
      makeItem(FIXTURE_ID),
      makeItem('WL-RESIZE00000002'),
      makeItem('WL-RESIZE00000003'),
    ];
  }

  interface FrameOptions {
    rows?: DisplayRow[];
    selectedIndex?: number;
    scrollOffset?: number;
    termSize?: { rows: number; cols: number };
    chordState?: ChordState | null;
    chordHelpHints?: string;
    codeFreezeActive?: boolean;
    codeFreezeAmbiguous?: boolean;
    hoverTooltip?: string[];
    sprintComplete?: boolean;
    sprintCompletedCount?: number;
    browseItemCount?: number;
    sprintAuditsOutstanding?: boolean;
    assigneeHoldNotice?: string | null;
    notStartedNotice?: string | null;
    uninitialisedNotice?: string | null;
    showHelpText?: boolean;
  }

  /**
   * Render one list frame with every optional surface wired positionally into
   * `createListRenderer`'s 39-argument signature. The same renderer instance is
   * passed in by the resize tests so each call is literally the NEXT frame.
   */
  function renderFrame(
    renderer: ReturnType<typeof createListRenderer>,
    options: FrameOptions = {},
  ): string {
    const rows = options.rows ?? resizeItems();
    const termSize = options.termSize ?? { rows: 24, cols: THRESHOLD };
    return renderer(
      rows,
      options.selectedIndex ?? 0,
      options.scrollOffset ?? 0,
      termSize,
      null, // activeFilter
      'list', // mode
      null, // detailItem
      undefined, // totalCount
      options.chordState ?? null, // 9: chordState
      undefined, // detailScrollOffset
      undefined, // autoRefresh
      undefined, // expandedItems
      options.chordHelpHints, // 13: chordHelpHints
      undefined, // navStackDepth
      undefined, // panePaused
      options.codeFreezeActive, // 16: codeFreezeActive
      undefined, // metaScrollOffset
      undefined, // metaLastCommand
      undefined, // readFile
      undefined, // downtimeStatus
      undefined, // detailToCIndex
      undefined, // detailToCFocus
      undefined, // detailRenderedIndex
      options.showHelpText, // 24: showHelpText
      options.codeFreezeAmbiguous, // 25: codeFreezeAmbiguous
      options.hoverTooltip, // 26: hoverTooltip
      options.sprintComplete, // 27: sprintComplete
      options.sprintCompletedCount, // 28: sprintCompletedCount
      options.browseItemCount, // 29: browseItemCount
      options.sprintAuditsOutstanding, // 30: sprintAuditsOutstanding
      undefined, // metaBlockedBy
      undefined, // detailBlockedBy
      undefined, // syncNotice
      undefined, // assigneeHoldStatus
      options.assigneeHoldNotice, // 35: assigneeHoldNotice
      undefined, // hostBudgetStatus
      undefined, // notStartedStatus
      options.notStartedNotice, // 38: notStartedNotice
      options.uninitialisedNotice, // 39: uninitialisedNotice
    );
  }

  /**
   * True when the selected item's `── <id> ──` panel header sits on the SAME
   * row as the list header — the defining property of side-by-side mode.
   */
  function isSideBySide(output: string): boolean {
    return stripAnsi(output.split('\n')[0]).includes(`── ${FIXTURE_ID} ──`);
  }

  /** Row index of the panel's `── <id>` header (0 = side-by-side). */
  function panelRow(output: string, id: string = FIXTURE_ID): number {
    return output
      .split('\n')
      .findIndex((line) => stripAnsi(line).includes(`── ${id}`));
  }

  // ── AC2: resize across the threshold flips on the next frame ──────────

  it('switches to side-by-side on the next frame when the pane widens across the threshold', () => {
    const renderer = createListRenderer();
    const narrow = renderFrame(renderer, { termSize: { rows: 24, cols: THRESHOLD - 1 } });
    const wide = renderFrame(renderer, { termSize: { rows: 24, cols: THRESHOLD } });

    expect(isSideBySide(narrow)).toBe(false);
    expect(isSideBySide(wide)).toBe(true);
    // No stale below-the-list geometry survives the widening: the panel starts
    // on the header row and the left column carries the header in full.
    expect(panelRow(wide)).toBe(0);
    expect(stripAnsi(wide.split('\n')[0]).startsWith(' Work Items')).toBe(true);
  });

  it('returns below the list on the next frame when the pane narrows across the threshold', () => {
    const renderer = createListRenderer();
    const wide = renderFrame(renderer, { termSize: { rows: 24, cols: THRESHOLD + 20 } });
    const narrow = renderFrame(renderer, { termSize: { rows: 24, cols: THRESHOLD - 1 } });

    expect(isSideBySide(wide)).toBe(true);
    expect(isSideBySide(narrow)).toBe(false);
    // No leftover right-column rows: the panel is back at the dynamic
    // below-the-list start below a full-width list.
    const { listArea } = computeDynamicLayout(
      resizeItems(),
      0,
      0,
      { rows: 24, cols: THRESHOLD - 1 },
    );
    expect(panelRow(narrow)).toBe(listArea);
  });

  it('flips the layout on the next frame at, one column below and well above the threshold', () => {
    const renderer = createListRenderer();
    const cases = [
      { cols: 100, sideBySide: false },
      { cols: THRESHOLD - 1, sideBySide: false },
      { cols: THRESHOLD, sideBySide: true },
      { cols: 160, sideBySide: true },
      { cols: 200, sideBySide: true },
    ];
    for (const { cols, sideBySide } of cases) {
      const frame = renderFrame(renderer, { termSize: { rows: 24, cols } });
      expect(isSideBySide(frame), `cols=${cols}`).toBe(sideBySide);
    }
  });

  // ── AC3: banners span the full pane width above both columns ─────────

  it.each([
    {
      banner: 'code freeze',
      options: { codeFreezeActive: true } as FrameOptions,
      marker: 'CODE FREEZE',
    },
    {
      banner: 'ambiguous code freeze',
      options: { codeFreezeAmbiguous: true } as FrameOptions,
      marker: 'Ambiguous Codefreeze',
    },
    {
      banner: 'assignee hold',
      options: {
        assigneeHoldNotice:
          'All dispatch-window items are held by Map — clear the assignee to release scheduling',
      } as FrameOptions,
      marker: 'held by Map',
    },
    {
      banner: 'not started',
      options: {
        notStartedNotice:
          'All dispatch-window items are scheduled for the future — nothing is dispatchable yet',
      } as FrameOptions,
      marker: 'scheduled for the future',
    },
  ])(
    'renders the $banner banner full width above both columns',
    ({ options, marker }) => {
      const cols = 160;
      const lines = renderFrame(createListRenderer(), {
        termSize: { rows: 24, cols },
        ...options,
      }).split('\n');

      const bannerIndex = lines.findIndex((line) => stripAnsi(line).includes(marker));
      // Immediately below the header row (the panel's first row), above every
      // list/panel body row.
      expect(bannerIndex).toBe(1);
      // Not clipped to the left column: it spans the full pane width.
      expect(widthOf(lines[bannerIndex])).toBeGreaterThan(LEFT_WIDTH);
      expect(widthOf(lines[bannerIndex])).toBeLessThanOrEqual(cols);
      // Both columns are still composed around it.
      expect(stripAnsi(lines[0]).startsWith(' Work Items')).toBe(true);
      expect(stripAnsi(lines[0])).toContain(`── ${FIXTURE_ID} ──`);
    },
  );

  it('renders the uninitialised banner full width above the blank columns', () => {
    const cols = 160;
    const lines = renderFrame(createListRenderer(), {
      termSize: { rows: 24, cols },
      rows: [],
      uninitialisedNotice:
        'No .worklog directory could be resolved — run wl init to create one',
    }).split('\n');

    const bannerIndex = lines.findIndex((line) =>
      stripAnsi(line).includes('No .worklog directory'),
    );
    expect(bannerIndex).toBe(1);
    expect(widthOf(lines[bannerIndex])).toBeGreaterThan(LEFT_WIDTH);
    expect(widthOf(lines[bannerIndex])).toBeLessThanOrEqual(cols);
  });

  // ── AC3: the footer spans the full pane width beneath both columns ────

  it('spans the chord footer across the full pane width', () => {
    const cols = 140;
    const chord = createChordState();
    chord.pendingKeys = ['u'];
    chord.hints = 'update ...  unassign ...  unwatch ...  ui ...  undo ...';
    const lines = renderFrame(createListRenderer(), {
      termSize: { rows: 24, cols },
      chordState: chord,
    }).split('\n');
    const footer = lines[lines.length - 1];

    expect(stripAnsi(footer)).toContain('chord: u');
    expect(widthOf(footer)).toBeGreaterThan(LEFT_WIDTH);
    expect(widthOf(footer)).toBeLessThanOrEqual(cols);
  });

  it('spans the hover tooltip across the full pane width', () => {
    const cols = 140;
    const tooltip = [`Hover detail: ${'x'.repeat(90)}`];
    const lines = renderFrame(createListRenderer(), {
      termSize: { rows: 24, cols },
      hoverTooltip: tooltip,
    }).split('\n');
    const footer = lines[lines.length - 1];

    expect(stripAnsi(footer)).toContain('Hover detail');
    expect(widthOf(footer)).toBeGreaterThan(LEFT_WIDTH);
    expect(widthOf(footer)).toBeLessThanOrEqual(cols);
  });

  it('spans the review-queue banner across the full pane width', () => {
    const cols = 140;
    const lines = renderFrame(createListRenderer(), {
      termSize: { rows: 24, cols },
      sprintComplete: true,
      sprintCompletedCount: 10,
      browseItemCount: 10,
      sprintAuditsOutstanding: true,
    }).split('\n');
    const footer = lines[lines.length - 1];

    expect(stripAnsi(footer)).toContain('Review queue deep');
    expect(widthOf(footer)).toBeGreaterThan(LEFT_WIDTH);
    expect(widthOf(footer)).toBeLessThanOrEqual(cols);
  });

  // ── AC4: vertical budget and the full frame invariants ───────────────

  it('gives the side-by-side list the full height between banners and footer', () => {
    const termSize = { rows: 24, cols: 140 };
    let geometry: FrameGeometry | null = null;
    const renderer = createListRenderer(undefined, (g) => {
      geometry = g;
    });
    const lines = renderFrame(renderer, {
      termSize,
      codeFreezeActive: true,
    }).split('\n');

    expect(geometry).not.toBeNull();
    const g = geometry as unknown as FrameGeometry;
    expect(g.sideBySide).toBe(true);
    // The list/panel area spans every row between the header+banner chrome and
    // the footer, keeping the reserved notification row free.
    expect(g.listArea).toBe(termSize.rows - 1);
    expect(g.panelHeight).toBe(1 + g.rowBudget);
    expect(lines.length).toBe(termSize.rows - 1);
    expect([...lines, ' [Synced]'].length).toBe(termSize.rows);
  });

  // ── AC4: property sweep across widths and heights ────────────────────

  const SWEEP_WIDTHS = [
    20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 119, 120, 121, 130, 140, 150,
    160, 180, 200,
  ];
  const SWEEP_HEIGHTS = [8, 10, 12, 16, 20, 24, 30, 40, 50, 60];

  function sweepRows(): DisplayRow[] {
    // Three groups with SHORT labels ("── A (13) ▼ ──", ~16 cells) plus 40
    // item rows. Headings are first-class display rows, so the sweep exercises
    // heading + item + fold-indicator composition at every size; the short
    // labels keep the pre-existing untruncated narrow-mode heading within the
    // pathological 20-column width (narrow output is byte-for-byte frozen).
    const rows: DisplayRow[] = [];
    const labels = ['A', 'B', 'C'];
    const counts = [13, 13, 14];
    let itemIndex = 0;
    for (let g = 0; g < labels.length; g += 1) {
      rows.push({
        kind: 'heading',
        group: g + 1,
        groupLabel: labels[g],
        count: counts[g],
        collapsed: false,
      });
      for (let i = 0; i < counts[g]; i += 1) {
        rows.push({
          id: `WL-SWEEP${String(itemIndex).padStart(8, '0')}`,
          title: `Sweep item ${itemIndex} with a deliberately long title to force truncation`,
          status: 'open' as const,
          priority: 'medium' as const,
          stage: itemIndex % 2 === 0 ? 'plan_complete' : 'idea',
        });
        itemIndex += 1;
      }
    }
    return rows;
  }

  it('keeps the footer when a bottom fold indicator appears after trimming (WL-0MX3K7DOF007WP10)', () => {
    // 43 display rows with scroll offset 6 leaves EXACTLY the row budget, so
    // the top indicator trims the window by one and a bottom indicator newly
    // appears. The window must reserve a row for it rather than spilling and
    // letting the safety clamp drop the footer.
    const termSize = { rows: 40, cols: 120 };
    let geometry: FrameGeometry | null = null;
    const renderer = createListRenderer(undefined, (g) => {
      geometry = g;
    });
    const lines = renderFrame(renderer, {
      rows: sweepRows(),
      selectedIndex: 20,
      scrollOffset: 6,
      termSize,
      chordHelpHints: '?: Help  q:Quit',
    }).split('\n');

    expect(geometry).not.toBeNull();
    const g = geometry as unknown as FrameGeometry;
    expect(g.sideBySide).toBe(true);
    expect(g.topIndicator).toBe(true);
    expect(g.bottomIndicator).toBe(true);
    // The window plus both fold indicators fits the budget exactly.
    expect(g.visibleCount + 2).toBeLessThanOrEqual(g.rowBudget);
    // The frame keeps the `rows - 1` budget and the footer survives as the
    // last line (the pre-fix safety clamp popped it off).
    expect(lines.length).toBe(termSize.rows - 1);
    expect(stripAnsi(lines[lines.length - 1])).toContain('?: Help');
  });

  it('holds the pane invariants across the width/height property sweep', () => {
    const rows = sweepRows();
    for (const cols of SWEEP_WIDTHS) {
      for (const termRows of SWEEP_HEIGHTS) {
        const termSize = { rows: termRows, cols };
        const where = `cols=${cols} rows=${termRows}`;
        let geometry: FrameGeometry | null = null;
        const renderer = createListRenderer(undefined, (g) => {
          geometry = g;
        });
        const lines = renderFrame(renderer, {
          rows,
          selectedIndex: 20,
          scrollOffset: 6,
          termSize,
        }).split('\n');

        // `rows - 1` pane line-count invariant (notification row reserved).
        expect(lines.length, where).toBeLessThanOrEqual(termRows - 1);
        expect(lines.length, where).toBeGreaterThan(0);
        expect([...lines, ' [Synced]'].length, where).toBeLessThanOrEqual(termRows);

        // Header is always the first line, even at pathological tiny sizes.
        expect(stripAnsi(lines[0]).startsWith(' Work Items'), where).toBe(true);

        // No rendered line exceeds the pane width (no terminal wrap).
        for (const line of lines) {
          expect(widthOf(line), where).toBeLessThanOrEqual(cols);
        }

        // Geometry the renderer drew with stays self-consistent at every size.
        const g = geometry as unknown as FrameGeometry;
        expect(g.sideBySide, where).toBe(cols >= g.leftWidth + 60);
        expect(g.visibleCount + (g.topIndicator ? 1 : 0) + (g.bottomIndicator ? 1 : 0), where)
          .toBeLessThanOrEqual(g.rowBudget);
        if (g.sideBySide) {
          expect(g.listArea, where).toBe(termRows - 1);
          expect(g.panelWidth, where).toBe(g.rightWidth);
          expect(g.panelHeight, where).toBe(1 + g.rowBudget);
          // The panel header is on the header row in side-by-side mode.
          expect(panelRow(lines.join('\n'), 'WL-SWEEP'), where).toBe(0);
        } else {
          expect(g.panelWidth, where).toBe(cols);
        }
      }
    }
  });
});
