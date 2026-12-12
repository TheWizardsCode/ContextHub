/**
 * packages/herdr/src/downtime-worker.diagnostic-routing.test.ts — dispatcher
 * diagnostic routing through the injectable sink (WL-0MX9J86NH008ZJ4W; parent
 * WL-0MX7YMCBH002L1LQ child 2).
 *
 * Proves the routing seam the child introduces:
 *  - when a CUSTOM sink is injected, dispatcher diagnostics go to that sink and
 *    NEVER to `process.stderr` (the interactive TUI path — child 3 wires it),
 *  - when NO sink is injected (standalone/CLI), the default sink still writes
 *    the exact `[worklog-plugin] …\n` line to stderr (behaviour unchanged).
 *
 * The sink contract: the injected sink receives the diagnostic BODY only — no
 * `[worklog-plugin] ` prefix, no trailing newline — which the default sink
 * re-adds. `emitHostBudgetSkipLine` strips the prefix its `hostBudgetSkipLine`
 * helper already carries before handing the body to the sink.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { emitHostBudgetSkipLine, logHostAuditSaturation } from './host-budget-status.js';
import { paneLifecycleWarn } from './downtime-worker.pane.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('dispatcher diagnostic routing — custom sink keeps the pane clean', () => {
  it('logHostAuditSaturation writes the body to a custom sink and not stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const captured: string[] = [];

    logHostAuditSaturation(0, 0, { live: 1, max: 1 }, 'host-budget-audit', undefined, (m) =>
      captured.push(m),
    );

    expect(captured).toEqual([
      'Downtime audit tier skipped: host-budget-audit ' +
        '(concurrentAudits=1, maxAudit=1, freeSlots=0, contentionQueueDepth=0)',
    ]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('emitHostBudgetSkipLine routes the prefix-stripped line to the deps sink', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const captured: string[] = [];

    emitHostBudgetSkipLine('host-budget-implement', { live: 2, max: 2 }, {
      diagnostics: (m) => captured.push(m),
    });

    expect(captured).toEqual([
      'Downtime implement tier skipped: host-budget-implement (live=2, max=2)',
    ]);
    expect(stderr).not.toHaveBeenCalled();
  });

  it('paneLifecycleWarn routes through the deps sink', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const captured: string[] = [];

    paneLifecycleWarn('monitor pass threw: boom', { diagnostics: (m) => captured.push(m) });

    expect(captured).toEqual(['Downtime pane-lifecycle: monitor pass threw: boom']);
    expect(stderr).not.toHaveBeenCalled();
  });
});

describe('dispatcher diagnostic routing — default sink preserves CLI behaviour', () => {
  it('logHostAuditSaturation defaults to the [worklog-plugin] stderr line', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    logHostAuditSaturation(0, 0, { live: 1, max: 1 }, 'host-budget-audit');

    expect(stderr).toHaveBeenCalledTimes(1);
    expect(String(stderr.mock.calls[0][0])).toBe(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit ' +
        '(concurrentAudits=1, maxAudit=1, freeSlots=0, contentionQueueDepth=0)\n',
    );
  });

  it('emitHostBudgetSkipLine defaults to the [worklog-plugin] stderr line', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    emitHostBudgetSkipLine('host-budget-implement', { live: 2, max: 2 }, {});

    expect(stderr).toHaveBeenCalledWith(
      '[worklog-plugin] Downtime implement tier skipped: host-budget-implement (live=2, max=2)\n',
    );
  });

  it('paneLifecycleWarn defaults to the [worklog-plugin] stderr line', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    paneLifecycleWarn('monitor pass threw: boom');

    expect(stderr).toHaveBeenCalledWith(
      '[worklog-plugin] Downtime pane-lifecycle: monitor pass threw: boom\n',
    );
  });
});
