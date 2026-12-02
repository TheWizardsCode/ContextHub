/**
 * packages/herdr/src/chord-comment.test.ts — integration tests for the `c c`
 * comment chord (WL-0MX4IN4ZY001B45I).
 *
 * The `c c` chord opens the shared full-pane form for the selected work item,
 * showing its metadata and a description summary above a single comment field,
 * and dispatches `wl comment add` in the background (`open_pane: false`) with a
 * list refresh on completion.
 *
 * These tests drive the real `runWorklistTui` input loop with the production
 * `loadShortcutConfig()` registry (which carries the new `c c` entry) to verify:
 *   - `c` then `c` opens the form instead of dispatching immediately;
 *   - the form renders the item's metadata (ID, title, status, stage, priority,
 *     assignee) and a summary of its description;
 *   - submitting dispatches `wl comment add <id> --comment … --author producer`
 *     in the background and forwards the completion-refresh hook;
 *   - an empty/whitespace-only comment is rejected (no dispatch, form stays
 *     open with a validation message);
 *   - Esc cancels with no dispatch;
 *   - apostrophes and newlines survive shell quoting.
 *
 * Run: npx vitest run packages/herdr/src/chord-comment.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// ---------------------------------------------------------------------------
// Module mocks (must be hoisted before worklist.js is imported)
// ---------------------------------------------------------------------------

vi.mock('./fetcher.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./fetcher.js')>();
  return {
    ...actual,
    fetchActionableCount: vi.fn().mockResolvedValue(0),
    fetchChildrenForItem: vi.fn().mockResolvedValue([]),
    fetchBlockersForItem: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('./auto-sync.js', () => ({
  runSync: vi.fn().mockResolvedValue({ success: true }),
  createSyncTimer: vi.fn(() => ({ start: vi.fn(), stop: vi.fn() })),
  clampSyncInterval: vi.fn((v: number) => v),
}));

vi.mock('./notify.js', () => ({
  showToast: vi.fn(),
}));

import { runWorklistTui, type WorkItem } from './worklist.js';
import { loadShortcutConfig } from './shortcut-config.js';
import { setLogPath, resetLogPath } from './command-log.js';

// ---------------------------------------------------------------------------
// Fixture: a rich item so every expected metadata row is populated.
// ---------------------------------------------------------------------------

const ITEMS: WorkItem[] = [
  {
    id: 'TEST-1',
    title: 'Fix the thing',
    status: 'open',
    stage: 'plan_complete',
    priority: 'high',
    assignee: 'producer',
    description: 'A short description of the work item used for the summary.',
  },
];

// ---------------------------------------------------------------------------
// Fake stdin/stdout harness (same pattern as chord-assignee.test.ts)
// ---------------------------------------------------------------------------

type StdinListener = (chunk: Buffer) => void;

let dataListeners: StdinListener[];
let writes: string[];
let tmpDir: string;

beforeEach(() => {
  vi.clearAllMocks();
  dataListeners = [];
  writes = [];

  // Isolate the command log so dispatched commands never touch the user's
  // real ~/.config/herdr log.
  tmpDir = mkdtempSync(join(tmpdir(), 'herdr-comment-chord-'));
  setLogPath(join(tmpDir, 'cmdlog.json'));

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
  Object.defineProperty(process, 'stdin', {
    value: fakeStdin,
    configurable: true,
    writable: true,
  });

  vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: any) => {
    writes.push(String(chunk));
    return true;
  }) as any);
});

afterEach(() => {
  resetLogPath();
  rmSync(tmpDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** Small async tick helper so awaited promises settle. */
function tick(): Promise<void> {
  return new Promise((r) => setTimeout(r, 5));
}

/** The last full render written to stdout. */
function lastRender(): string {
  return writes[writes.length - 1] ?? '';
}

const visible = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

/** True when the comment form page is the current render. */
function commentFormShowing(): boolean {
  return visible(lastRender()).includes('Command Input');
}

interface Harness {
  onCommand: ReturnType<typeof vi.fn>;
  onRefresh: ReturnType<typeof vi.fn>;
  press: (key: string) => Promise<void>;
  stop: () => Promise<void>;
}

/**
 * Start the real TUI against the rich fixture with icons disabled so the
 * rendered metadata values are asserted without icon glyphs.
 */
async function startHarness(): Promise<Harness> {
  const onCommand = vi.fn();
  const onRefresh = vi.fn();
  const fetch = vi.fn(async () => ITEMS);
  const tui = runWorklistTui(fetch, ITEMS, loadShortcutConfig(), {
    autoRefresh: false,
    autoSync: false,
    showIcons: false,
    onCommand,
    onRefresh,
  });

  await vi.waitFor(() => {
    expect(dataListeners.length).toBeGreaterThan(0);
  });

  const press = async (key: string): Promise<void> => {
    dataListeners.forEach((cb) => cb(Buffer.from(key)));
    await tick();
  };

  const stop = async (): Promise<void> => {
    // Cancel any open form first (a form consumes `q` as input), then quit.
    await press('\x1b');
    await press('q');
    await tui.catch(() => undefined);
  };

  return { onCommand, onRefresh, press, stop };
}

/** Type a string one character at a time (coalescing is covered elsewhere). */
async function typeText(h: Harness, text: string): Promise<void> {
  for (const ch of text) await h.press(ch);
}

describe('c c (add a comment) chord (WL-0MX4IN4ZY001B45I)', () => {
  it('opens the comment form instead of dispatching immediately', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      expect(commentFormShowing()).toBe(true);
      expect(h.onCommand).not.toHaveBeenCalled();
    } finally {
      await h.stop();
    }
  });

  it('renders the selected item metadata and description summary above the field', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');

      const out = visible(lastRender());
      // Metadata rows (icons disabled → plain values).
      expect(out).toContain('ID: TEST-1');
      expect(out).toContain('Fix the thing');
      expect(out).toContain('Status: open');
      expect(out).toContain('Stage: plan_complete');
      expect(out).toContain('Priority: high');
      expect(out).toContain('Assignee: producer');
      // Description summary (compare on a whitespace-collapsed string so
      // wrapping at the pane width never hides the assertion).
      expect(out.replace(/\s+/g, ' ')).toContain(
        'A short description of the work item used for the summary.',
      );
      // The single comment field.
      expect(out).toContain('comment:');

      // Context is above the field.
      expect(out.indexOf('ID: TEST-1')).toBeLessThan(out.indexOf('comment:'));
    } finally {
      await h.stop();
    }
  });

  it('dispatches wl comment add in the background with the completion refresh', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      await typeText(h, 'Nice work');
      await h.press('\r');

      await vi.waitFor(() => {
        expect(h.onCommand).toHaveBeenCalledTimes(1);
      });
      expect(h.onCommand).toHaveBeenCalledWith(
        "!!wl comment add TEST-1 --comment 'Nice work' --author producer",
        undefined,
        false,
        expect.any(Function),
      );
    } finally {
      await h.stop();
    }
  });

  it('rejects an empty comment, keeps the form open and shows a message', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      await h.press('\r');

      expect(h.onCommand).not.toHaveBeenCalled();
      expect(commentFormShowing()).toBe(true);
      expect(visible(lastRender())).toContain('Comment cannot be empty.');
    } finally {
      await h.stop();
    }
  });

  it('rejects a whitespace-only comment', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      await typeText(h, '   ');
      await h.press('\r');

      expect(h.onCommand).not.toHaveBeenCalled();
      expect(commentFormShowing()).toBe(true);
    } finally {
      await h.stop();
    }
  });

  it('cancels with Esc without dispatching', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      await typeText(h, 'draft text');
      await h.press('\x1b');

      expect(h.onCommand).not.toHaveBeenCalled();
      // Back to the list view — the form page is gone.
      expect(commentFormShowing()).toBe(false);
    } finally {
      await h.stop();
    }
  });

  it('preserves apostrophes and newlines through shell quoting', async () => {
    const h = await startHarness();
    try {
      await h.press('c');
      await h.press('c');
      await typeText(h, "It's");
      // Ctrl+Enter inserts a newline without submitting.
      await h.press('\x1b[13;5u');
      await typeText(h, 'ok');
      await h.press('\r');

      await vi.waitFor(() => {
        expect(h.onCommand).toHaveBeenCalledTimes(1);
      });
      expect(h.onCommand).toHaveBeenCalledWith(
        "!!wl comment add TEST-1 --comment 'It'\\''s\nok' --author producer",
        undefined,
        false,
        expect.any(Function),
      );
    } finally {
      await h.stop();
    }
  });
});
