/**
 * packages/herdr/src/worklist-background-failure-notice.test.ts — the
 * durable, dismissable in-pane notice for a failed background
 * (`open_pane: false`) dispatch (WL-0MXF5H3OE00106SL; AC1/AC3/AC5a-c).
 *
 * Mirrors the podcast w-chord notice harness (OSL-0MUQ59IRF009ICIF): the
 * reported defect was a keypress that "did nothing" because the only failure
 * surface was a transient toast. The notice must therefore be a modal that is
 * impossible to miss and stays until dismissed.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  formatBackgroundFailureNotice,
  runWorklistTui,
} from './worklist.js';
import { loadShortcutConfig } from './shortcut-config.js';
import type { BackgroundFailureNotice } from './worklist.types.js';
import type { WorkItem } from './fetcher.js';

const stripAnsiLocal = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

const lockNotice: BackgroundFailureNotice = {
  kind: 'lock-timeout',
  key: '/tmp/herdr-background-logs/run-1.log',
  title: '⚠ WORKLOG BUSY — CHANGE NOT APPLIED',
  body: [
    'Worklog is busy syncing; your change was NOT applied. Retry shortly.',
    'Command: wl update WL-1 --priority critical',
    'Log: /tmp/herdr-background-logs/run-1.log',
  ].join('\n'),
  command: 'wl update WL-1 --priority critical',
  logPath: '/tmp/herdr-background-logs/run-1.log',
};

const item: WorkItem = {
  id: 'WL-1',
  title: 'An open item',
  status: 'open',
  stage: 'plan_complete',
};

describe('formatBackgroundFailureNotice', () => {
  it('renders the title, command, busy copy and log path in a dismissable box (AC1, AC2)', () => {
    const rendered = stripAnsiLocal(formatBackgroundFailureNotice(100, 30, lockNotice));
    expect(rendered).toContain('WORKLOG BUSY — CHANGE NOT APPLIED');
    expect(rendered).toContain('wl update WL-1 --priority critical');
    expect(rendered).toMatch(/busy/i);
    expect(rendered).toContain('/tmp/herdr-background-logs/run-1.log');
    expect(rendered).toContain('dismiss');
  });

  it('renders a generic failure notice without the lock wording', () => {
    const generic: BackgroundFailureNotice = {
      ...lockNotice,
      kind: 'generic',
      key: '/tmp/log-2.log',
      title: '⚠ BACKGROUND COMMAND FAILED',
      body: 'Command: wl update WL-1\nReason: exit 5\nOutput: no such item\nLog: /tmp/log-2.log',
      logPath: '/tmp/log-2.log',
    };
    const rendered = stripAnsiLocal(formatBackgroundFailureNotice(100, 30, generic));
    expect(rendered).toContain('BACKGROUND COMMAND FAILED');
    expect(rendered).toContain('exit 5');
    expect(rendered).toContain('/tmp/log-2.log');
  });
});

describe('background-failure notice overlay (WL-0MXF5H3OE00106SL)', () => {
  let dataHandler: ((chunk: Buffer) => void) | undefined;
  let writes: string[] = [];
  let tempRoot: string | undefined;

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

  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 5));
  const lastRender = (): string => stripAnsiLocal(writes[writes.length - 1] ?? '');

  async function press(keys: string): Promise<void> {
    for (const ch of keys) dataHandler?.(Buffer.from(ch));
    await tick();
    await tick();
  }

  it('paints the failure notice over the list on the next render (AC1, AC5a)', async () => {
    const p = runWorklistTui(async () => [item], [item], undefined, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      getBackgroundFailureNotice: () => lockNotice,
    });
    await tick();
    await tick();

    const rendered = lastRender();
    expect(rendered).toContain('WORKLOG BUSY — CHANGE NOT APPLIED');
    expect(rendered).toContain('wl update WL-1 --priority critical');
    expect(rendered).toContain('/tmp/herdr-background-logs/run-1.log');

    await press('\x1b');
    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('is modal — other keys are consumed — and dismissal tells the plugin to clear it (AC1)', async () => {
    const onDismissBackgroundFailureNotice = vi.fn();
    const p = runWorklistTui(async () => [item], [item], undefined, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      getBackgroundFailureNotice: () => lockNotice,
      onDismissBackgroundFailureNotice,
    });
    await tick();
    await tick();
    expect(lastRender()).toContain('WORKLOG BUSY — CHANGE NOT APPLIED');

    // A non-dismiss key keeps the notice up (never scrolls away unnoticed).
    await press('j');
    expect(lastRender()).toContain('WORKLOG BUSY — CHANGE NOT APPLIED');
    expect(onDismissBackgroundFailureNotice).not.toHaveBeenCalled();

    // Esc dismisses: the plugin's state is cleared and the list renders again.
    await press('\x1b');
    expect(onDismissBackgroundFailureNotice).toHaveBeenCalledTimes(1);
    expect(lastRender()).not.toContain('WORKLOG BUSY — CHANGE NOT APPLIED');

    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('shows nothing when the getter reports no failure (success path, AC4/AC5c)', async () => {
    const p = runWorklistTui(async () => [item], [item], undefined, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      getBackgroundFailureNotice: () => null,
    });
    await tick();
    await tick();

    expect(lastRender()).not.toContain('WORKLOG BUSY');
    expect(lastRender()).toContain('WL-1');

    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('a dismissed notice stays dismissed, but a newer failure shows again', async () => {
    const second: BackgroundFailureNotice = {
      ...lockNotice,
      key: '/tmp/herdr-background-logs/run-2.log',
      body: 'Worklog is busy syncing; your change was NOT applied. Retry shortly.\nLog: /tmp/herdr-background-logs/run-2.log',
      logPath: '/tmp/herdr-background-logs/run-2.log',
    };
    let current: BackgroundFailureNotice | null = lockNotice;
    const p = runWorklistTui(async () => [item], [item], undefined, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      getBackgroundFailureNotice: () => current,
      onDismissBackgroundFailureNotice: () => { current = null; },
    });
    await tick();
    await tick();
    expect(lastRender()).toContain('run-1.log');

    await press('\x1b');
    expect(lastRender()).not.toContain('run-1.log');

    // A later failure (new log path) is a new notice — never suppressed.
    current = second;
    await press('j');
    expect(lastRender()).toContain('run-2.log');

    // Dismiss the newer notice too, then the quit key reaches the list.
    await press('\x1b');
    dataHandler?.(Buffer.from('q'));
    await p;
  });

  it('a no-pane shortcut receives a completion refresh handle that paints the notice (AC4)', async () => {
    tempRoot = mkdtempSync(join(tmpdir(), 'herdr-bg-failure-'));
    writeFileSync(join(tempRoot, 'shortcuts.json'), JSON.stringify([
      {
        chord: ['u', 'p', 'c'],
        command: 'wl update <id> --priority critical',
        view: 'both',
        label: 'priority critical',
        open_pane: false,
      },
    ]));
    const registry = loadShortcutConfig(tempRoot);

    let notice: BackgroundFailureNotice | null = null;
    let fetches = 0;
    const fetcher = async (): Promise<WorkItem[]> => {
      fetches += 1;
      return [item];
    };
    const onCommand = vi.fn(
      (command: string, _model?: string, openPane?: boolean, onRefresh?: () => Promise<void>) => {
        expect(openPane).toBe(false);
        // AC4: the no-pane route is handed the completion refresh, so a
        // background update repaints without a manual refresh.
        expect(typeof onRefresh).toBe('function');
        // Simulate the detached child exiting non-zero: the dispatch path sets
        // the durable notice, then refreshes so the notice paints immediately
        // (never waiting for the next scheduler tick).
        notice = lockNotice;
        void onRefresh?.();
      },
    );

    const p = runWorklistTui(fetcher, [item], registry, {
      autoRefresh: false,
      autoSync: false,
      showHelpText: false,
      getBackgroundFailureNotice: () => notice,
      onCommand,
    });
    await tick();
    await tick();
    const fetchesBefore = fetches;

    await press('u');
    await press('p');
    await press('c');
    await tick();
    await tick();

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand.mock.calls[0][0]).toBe('wl update WL-1 --priority critical');
    expect(fetches).toBeGreaterThan(fetchesBefore);
    expect(lastRender()).toContain('WORKLOG BUSY — CHANGE NOT APPLIED');

    await press('\x1b');
    dataHandler?.(Buffer.from('q'));
    await p;
  });
});
