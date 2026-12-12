/**
 * packages/herdr/src/worklist-focus-repaint.test.ts — immediate repaint on
 * hidden → visible focus regain (WL-0MX9J92A5005B3K9; parent
 * WL-0MX7YMCBH002L1LQ child 4).
 *
 * The bug: while a pane is hidden its auto-refresh is visibility-gated, so
 * stray output sits on screen; on focus regain the old path awaited the async
 * `wl` fetch before the first repaint, leaving stale text visible for seconds.
 * The fix paints the CURRENT (last-known) frame synchronously, THEN refreshes.
 *
 * This test drives the real `runWorklistTui` with an injected event subscriber
 * and a controller fetcher: it holds the focus-triggered fetch pending and
 * asserts a frame is already written by the time the synchronous
 * `onPaneFocused` handler returns — i.e. the repaint does NOT wait for the
 * fetch. Resolving the fetch then repaints with fresh data.
 *
 * Run: npx vitest run packages/herdr/src/worklist-focus-repaint.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('./auto-sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./auto-sync.js')>();
  return { ...actual, runSync: vi.fn().mockResolvedValue({ success: true }) };
});
vi.mock('./notify.js', () => ({ showToast: vi.fn() }));

import { runWorklistTui } from './worklist.js';
import { setExecFileAsync, resetExecFileAsync } from './fetcher.js';
import type { HerdrEventCallbacks } from './events.js';

let dataHandler: ((chunk: Buffer) => void) | undefined;
let writes: string[];

beforeEach(() => {
  delete process.env.HERDR_BIN_PATH;
  delete process.env.HERDR_TAB_ID;
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_WORKSPACE_ID;
  writes = [];
  dataHandler = undefined;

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

  // Benign exec for any startup `wl`/`herdr` probes; the fetcher is injected.
  setExecFileAsync(
    vi.fn(async () => ({ stdout: JSON.stringify({ workItems: [] }), stderr: '' })) as any,
  );
});

afterEach(() => {
  resetExecFileAsync();
  delete process.env.HERDR_TAB_ID;
  delete process.env.HERDR_PANE_ID;
  delete process.env.HERDR_BIN_PATH;
  delete process.env.HERDR_WORKSPACE_ID;
  vi.restoreAllMocks();
});

function tick(ms = 5): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function quit(p: Promise<unknown>): Promise<void> {
  dataHandler?.(Buffer.from('q'));
  await p;
}

describe('focus regain repaints before the async refresh (WL-0MX9J92A5005B3K9)', () => {
  it('paints the last-known frame synchronously, before the focus fetch resolves', async () => {
    process.env.HERDR_PANE_ID = 'w1:p1';
    const callbacks: HerdrEventCallbacks = {};

    const subscriber = {
      setCallbacks: (cb: HerdrEventCallbacks) => Object.assign(callbacks, cb),
      getTrackedPaneIds: () => [],
      addPaneSubscriptions: vi.fn(async () => ({ type: 'subscribed', subscriptions: 0 })),
      addPaneSubscription: vi.fn(async () => ({ type: 'subscribed', subscriptions: 0 })),
      removePaneSubscription: vi.fn(async () => ({ type: 'subscribed', subscriptions: 0 })),
      connect: vi.fn(async () => ({ type: 'subscribed', subscriptions: 0 })),
      close: vi.fn(async () => {}),
    };

    // Fetcher: resolves during startup; after `hold` is set, stays pending
    // until released — so we can prove the paint did not wait for it.
    let hold = false;
    const release: Array<() => void> = [];
    const fetcher = vi.fn(() => {
      if (!hold) return Promise.resolve([]);
      return new Promise<unknown[]>((res) => release.push(() => res([])));
    });

    const p = runWorklistTui(fetcher as any, [], undefined, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      subscriber: subscriber as any,
    });

    // Let startup + subscriber.connect() + setCallbacks settle.
    await tick();
    await tick();
    expect(typeof callbacks.onPaneFocused).toBe('function');

    // Now the focus-triggered refresh will hang until we release it.
    hold = true;
    writes.length = 0;

    // Focus regain — this handler runs synchronously up to `render()`.
    callbacks.onPaneFocused?.({ pane_id: 'w1:p1', focused: true });

    // The immediate synchronous repaint already wrote a frame even though the
    // async `wl` fetch (doRefresh) has NOT resolved yet.
    expect(writes.length).toBeGreaterThan(0);

    // Release the pending refresh and let its (fresh) render land.
    for (const r of release) r();
    await tick();

    await quit(p);
  });
});
