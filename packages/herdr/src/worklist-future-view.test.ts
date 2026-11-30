/**
 * packages/herdr/src/worklist-future-view.test.ts — the future-dated item
 * filter (WL-0MX1T2Q3B008070E).
 *
 * The default selection list never renders a not-yet-started item, and the
 * dedicated future view (`f-f` → `/wl --future`) shows ONLY the items whose
 * effective start instant (`startOn ?? createdAt`) is still ahead. These tests
 * pin:
 *
 *  - the default worklist fetch omits `--include-not-started`;
 *  - the future read carries `--include-not-started` and filters started items
 *    client-side with the shared `isNotStarted` predicate under a frozen clock;
 *  - the future view is uncapped, mutually exclusive with the other filter
 *    axes, and toggles back to the default view;
 *  - child rows under an expanded parent obey the same visibility rule as the
 *    parent's view;
 *  - the header count renders while the all-not-started banner does not.
 *
 * Run: npx vitest run packages/herdr/src/worklist-future-view.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorklogDatabase } from '@worklog/shared';
import { createFrozenClock } from '../../../tests/helpers/frozen-clock.js';
import {
  fetchNextItems,
  fetchChildrenForItems,
  setExecFileAsync,
  resetExecFileAsync,
  clearFetchMemo,
  setWorklogDir,
  resetWorklogDir,
  type WorkItem,
} from './fetcher.js';
import { fetchItemsByFuture } from './fetcher.api.js';
import {
  WorkItemListState,
  fetchItemsForView,
  isWlViewCommand,
  dispatchChordCommand,
  runWorklistTui,
} from './worklist.js';
import { loadShortcutConfig } from './shortcut-config.js';

const clock = createFrozenClock('2026-06-01T12:00:00.000Z');
const TERM_80x24 = { rows: 24, cols: 80 };

/** A minimal work item with the temporal fields the predicate reads. */
function item(
  id: string,
  extra: Record<string, unknown> = {},
): WorkItem {
  return {
    id,
    title: `Item ${id}`,
    status: 'open',
    stage: 'idea',
    createdAt: clock.isoAt(-86_400_000),
    ...extra,
  } as WorkItem;
}

/** A future-dated item (effective start one hour ahead). */
function futureItem(id: string): WorkItem {
  return item(id, { startOn: clock.isoAt(3_600_000) });
}

/** An already-started item (effective start one hour ago). */
function startedItem(id: string): WorkItem {
  return item(id, { startOn: clock.isoAt(-3_600_000) });
}

beforeEach(() => {
  resetExecFileAsync();
  clearFetchMemo();
  vi.useFakeTimers();
  vi.setSystemTime(clock.now());
});

afterEach(() => {
  resetExecFileAsync();
  resetWorklogDir();
  clearFetchMemo();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/** Install an exec mock that records every `wl` argument vector. */
function mockWl(
  respond: (args: string[]) => unknown,
): { calls: string[][] } {
  const calls: string[][] = [];
  const mock = vi.fn(async (_bin: string, args: string[]) => {
    calls.push(args);
    return { stdout: JSON.stringify(respond(args)), stderr: '' };
  });
  setExecFileAsync(mock as never);
  return { calls };
}

// ── The default worklist fetch ────────────────────────────────────────

describe('default worklist fetch (WL-0MX1T2Q3B008070E)', () => {
  it('omits --include-not-started so scheduled work stays out of the default list', async () => {
    const { calls } = mockWl((args) => {
      if (args.includes('worklist')) {
        return {
          success: true,
          worklogDir: '/tmp/worklog/.worklog',
          requestedCount: 20,
          subsets: {
            critical: [],
            reviewQueue: [],
            inProgressRoots: [],
            blockedRoots: [],
            browse: [{ workItem: item('WL-STARTED'), reason: 'browse' }],
          },
        };
      }
      return { success: true, workItems: [] };
    });

    await fetchNextItems(20);

    expect(calls.length).toBeGreaterThan(0);
    for (const args of calls) {
      expect(args).not.toContain('--include-not-started');
    }
  });

  it('never renders a future-dated item in the default view', () => {
    const state = new WorkItemListState([startedItem('WL-STARTED'), futureItem('WL-FUTURE')], TERM_80x24);
    state.refreshItems([startedItem('WL-STARTED'), futureItem('WL-FUTURE')]);
    expect(state.items.map((i) => i.id)).toEqual(['WL-STARTED']);
  });
});

// ── The future read ───────────────────────────────────────────────────

describe('fetchItemsByFuture (WL-0MX1T2Q3B008070E)', () => {
  it('opts the CLI in and keeps only not-yet-started items under a frozen clock', async () => {
    const { calls } = mockWl(() => ({
      success: true,
      workItems: [futureItem('WL-FUTURE'), startedItem('WL-STARTED')],
    }));

    const items = await fetchItemsByFuture(clock.now());

    const read = calls.find((args) => args.includes('list'));
    expect(read).toBeDefined();
    expect(read).toContain('--include-not-started');
    expect(read).toContain('--root-only');
    expect(read).toContain('open,in-progress,blocked');
    // The future item is present; the started item is absent even though the
    // read returned it.
    expect(items.map((i) => i.id)).toEqual(['WL-FUTURE']);
    expect(items.map((i) => i.id)).not.toContain('WL-STARTED');
  });
});

describe('fetchItemsForView — future axis (WL-0MX1T2Q3B008070E)', () => {
  it('routes the future view to the opted-in read and filters started rows', async () => {
    const { calls } = mockWl(() => ({
      success: true,
      workItems: [futureItem('WL-FUTURE'), startedItem('WL-STARTED')],
    }));
    const defaultFetcher = vi.fn().mockResolvedValue([startedItem('WL-DEFAULT')]);

    const items = await fetchItemsForView(null, null, defaultFetcher, false, process.cwd(), true);

    const read = calls.find((args) => args.includes('list'));
    expect(read).toContain('--include-not-started');
    expect(items.map((i) => i.id)).toEqual(['WL-FUTURE']);
    // The future view has its own read — the default fetcher is untouched.
    expect(defaultFetcher).not.toHaveBeenCalled();
  });

  it('is uncapped — every matching future root item is returned', async () => {
    const many = Array.from({ length: 30 }, (_, i) => futureItem(`WL-F-${i}`));
    mockWl(() => ({ success: true, workItems: many }));
    const defaultFetcher = vi.fn().mockResolvedValue([]);

    const items = await fetchItemsForView(null, null, defaultFetcher, false, process.cwd(), true);

    expect(items).toHaveLength(30);
  });
});

// ── The filter axis ───────────────────────────────────────────────────

describe('future filter axis (WL-0MX1T2Q3B008070E)', () => {
  it('labels the active filter "(filtered: future)" via activeFilterLabel', () => {
    const state = new WorkItemListState([], TERM_80x24);
    state.applyFutureFilter();
    expect(state.activeFutureFilter).toBe(true);
    expect(state.activeFilterLabel).toBe('future');
  });

  it('shows only future items and toggles off on a second apply', () => {
    const state = new WorkItemListState([], TERM_80x24);
    state.applyFutureFilter();
    state.refreshItems([startedItem('WL-STARTED'), futureItem('WL-FUTURE')]);
    expect(state.items.map((i) => i.id)).toEqual(['WL-FUTURE']);

    state.applyFutureFilter(); // f-f again
    expect(state.activeFutureFilter).toBe(false);
    expect(state.activeFilterLabel).toBeNull();
    expect(state.items.map((i) => i.id)).toEqual(['WL-STARTED']);
  });

  it('replaces a stage filter and is itself replaced by a priority filter', () => {
    const state = new WorkItemListState([], TERM_80x24);
    state.applyFilter('idea');
    state.applyFutureFilter();
    expect(state.activeFutureFilter).toBe(true);
    expect(state.activeFilter).toBeNull();

    state.applyPriorityFilter('high');
    expect(state.activeFutureFilter).toBe(false);
    expect(state.activePriorityFilter).toBe('high');
  });

  it('replaces the dispatches filter and is cleared by a bare /wl', () => {
    const state = new WorkItemListState([], TERM_80x24);
    state.applyDispatchFilter();
    state.applyFutureFilter();
    expect(state.activeFutureFilter).toBe(true);
    expect(state.activeDispatchFilter).toBe(false);

    state.clearFilter(); // bare /wl / f-s-s
    expect(state.activeFutureFilter).toBe(false);
    expect(state.activeFilterLabel).toBeNull();
  });

  it('is a view command that dispatches /wl --future', () => {
    expect(isWlViewCommand('/wl --future')).toBe(true);
    const state = new WorkItemListState([], TERM_80x24);
    expect(dispatchChordCommand('/wl --future', state)).toBe(true);
    expect(state.activeFutureFilter).toBe(true);
    // A second dispatch toggles back to the default view.
    expect(dispatchChordCommand('/wl --future', state)).toBe(true);
    expect(state.activeFutureFilter).toBe(false);
  });
});

// ── Child rows ────────────────────────────────────────────────────────

describe('expanded-parent child visibility (WL-0MX1T2Q3B008070E)', () => {
  let rootDir: string;
  let worklogDir: string;
  let parentId: string;

  beforeEach(() => {
    rootDir = mkdtempSync(join(tmpdir(), 'herdr-future-view-'));
    worklogDir = join(rootDir, '.worklog');
    mkdirSync(worklogDir, { recursive: true });
    const db = new WorklogDatabase(
      'WL',
      join(worklogDir, 'worklog.db'),
      join(worklogDir, 'worklog-data.jsonl'),
      true,
      false,
    );
    parentId = db.create({ title: 'Parent' }).id;
    db.create({ title: 'Started child', parentId, startOn: clock.isoAt(-3_600_000) });
    db.create({ title: 'Future child', parentId, startOn: clock.isoAt(3_600_000) });
    db.close();
    setWorklogDir(worklogDir);
  });

  afterEach(() => {
    resetWorklogDir();
    rmSync(rootDir, { recursive: true, force: true });
  });

  it('hides a future child in the default view and shows it in the future view', async () => {
    const started = await fetchChildrenForItems([parentId], undefined, undefined, {
      startOnView: 'started',
      now: clock.now(),
    });
    expect((started.get(parentId) ?? []).map((c) => c.title)).toEqual(['Started child']);

    const future = await fetchChildrenForItems([parentId], undefined, undefined, {
      startOnView: 'future',
      now: clock.now(),
    });
    expect((future.get(parentId) ?? []).map((c) => c.title)).toEqual(['Future child']);
  });
});

// ── TUI integration: header count + banner suppression ────────────────

describe('future view render (WL-0MX1T2Q3B008070E)', () => {
  let dataHandler: ((chunk: Buffer) => void) | undefined;
  let writes: string[];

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
    }) as never);
    vi.spyOn(process.stdout, 'on').mockImplementation((() => process.stdout) as never);
    vi.spyOn(process.stdout, 'removeListener').mockImplementation((() => process.stdout) as never);
  });

  afterEach(() => {
    delete process.env.HERDR_PANE_ID;
    vi.restoreAllMocks();
  });

  it('renders [Future items: N] but not the all-not-started banner', async () => {
    process.env.HERDR_PANE_ID = 'w1:pCM';
    const { calls } = mockWl((args) => {
      if (args[0] === 'pane' || args[0] === 'tab') {
        return { id: 'cli:get', result: { pane: { focused: true }, tab: { focused: true } } };
      }
      if (args.includes('list') && args.includes('--include-not-started')) {
        return { success: true, workItems: [futureItem('WL-F1'), futureItem('WL-F2')] };
      }
      if (args.includes('worklist')) {
        return {
          success: true,
          worklogDir: '/tmp/worklog/.worklog',
          requestedCount: 20,
          subsets: {
            critical: [],
            reviewQueue: [],
            inProgressRoots: [],
            blockedRoots: [],
            browse: [{ workItem: startedItem('WL-STARTED'), reason: 'browse' }],
          },
        };
      }
      return { success: true, workItems: [] };
    });

    const p = runWorklistTui(
      () => fetchNextItems(20),
      [startedItem('WL-STARTED')],
      loadShortcutConfig(),
      { autoRefresh: false, autoSync: false, showHelpText: false },
    );
    await vi.advanceTimersByTimeAsync(0);

    // f-f → /wl --future → refetch the future view.
    dataHandler?.(Buffer.from('f'));
    await vi.advanceTimersByTimeAsync(0);
    dataHandler?.(Buffer.from('f'));
    await vi.advanceTimersByTimeAsync(50);

    const output = writes.join('');
    expect(calls.some((args) => args.includes('--include-not-started'))).toBe(true);
    expect(output).toContain('[Future items: 2]');
    expect(output).not.toContain('no downtime dispatch possible');

    dataHandler?.(Buffer.from('q'));
    await p;
  });
});
