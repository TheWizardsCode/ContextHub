/**
 * packages/herdr/src/downtime-worker.sink.integration.test.ts — integration of
 * the dispatcher emit helpers with the TUI-owned bounded log sink
 * (WL-0MX9J9O2L00599Y2; parent WL-0MX7YMCBH002L1LQ child 5).
 *
 * The routes are covered in isolation by children 2–4
 * (`downtime-worker.diagnostic-routing.test.ts`,
 * `downtime-worker.diagnostic-sink.test.ts`,
 * `worklist-focus-repaint.test.ts`). This file wires the REAL dispatcher emit
 * helpers (`emitHostBudgetSkipLine`, `logHostAuditSaturation`, `paneLifecycleWarn`)
 * to the REAL TUI sink (`createBoundedLogSink`) via `sinkFromDeps`, and proves
 * end-to-end that:
 *
 *  1. with the TUI-owned sink active, diagnostics land in the bounded log file
 *     and NOT in `process.stderr` (the pane stays clean);
 *  2. with no sink (the CLI/standalone default), the same helpers write the
 *     exact `[worklog-plugin] …\n` line to stderr (behaviour unchanged);
 *  3. a broken/unwritable log sink is fail-closed — the emit never throws.
 *
 * `createBoundedLogSink` is the exact sink `index.ts main()` injects for the
 * interactive worklist, so this is the production TUI path end-to-end.
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createBoundedLogSink, sinkFromDeps } from './downtime-worker.diagnostic-sink.js';
import { emitHostBudgetSkipLine, logHostAuditSaturation } from './host-budget-status.js';
import { paneLifecycleWarn } from './downtime-worker.pane.js';

let dir: string;
let logPath: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'wl-sink-integration-'));
  logPath = join(dir, '.worklog', 'downtime-console.log');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The sink a deps bag exposes to `sinkFromDeps` for the TUI-owned path. */
function tuiDeps() {
  return { diagnostics: createBoundedLogSink(logPath) };
}

describe('dispatcher diagnostics → TUI bounded log (not the pane)', () => {
  it('routes the host-budget skip line to the log, never stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    emitHostBudgetSkipLine('host-budget-implement', { live: 2, max: 2 }, tuiDeps());

    expect(readFileSync(logPath, 'utf8')).toBe(
      '[worklog-plugin] Downtime implement tier skipped: host-budget-implement (live=2, max=2)\n',
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it('routes the audit-tier saturation line to the log, never stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const sink = tuiDeps().diagnostics;

    logHostAuditSaturation(0, 0, { live: 1, max: 1 }, 'host-budget-audit', undefined, sink);

    expect(readFileSync(logPath, 'utf8')).toContain(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit ' +
        '(concurrentAudits=1, maxAudit=1, freeSlots=0, contentionQueueDepth=0)',
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it('routes pane-lifecycle warnings to the log, never stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    paneLifecycleWarn('monitor pass threw: boom', tuiDeps());

    expect(readFileSync(logPath, 'utf8')).toContain(
      '[worklog-plugin] Downtime pane-lifecycle: monitor pass threw: boom',
    );
    expect(stderr).not.toHaveBeenCalled();
  });
});

describe('dispatcher diagnostics → default stderr (CLI/standalone unchanged)', () => {
  it('sinkFromDeps with no seam resolves the default stderr sink', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    sinkFromDeps({})('Downtime audit tier skipped: host-budget-audit');

    expect(stderr).toHaveBeenCalledWith(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit\n',
    );
  });

  it('emitHostBudgetSkipLine with an empty deps bag writes stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    emitHostBudgetSkipLine('host-budget-implement', { live: 2, max: 2 }, {});

    expect(stderr).toHaveBeenCalledWith(
      '[worklog-plugin] Downtime implement tier skipped: host-budget-implement (live=2, max=2)\n',
    );
  });
});

describe('broken TUI sink is fail-closed', () => {
  it('an unwritable log file never throws through any emit helper', () => {
    // A directory used as the file path makes appendFileSync throw inside the
    // sink; createBoundedLogSink swallows it, so the emitters are fail-closed.
    const brokenPath = join(dir, 'as-a-directory');
    mkdirSync(brokenPath);
    const deps = { diagnostics: createBoundedLogSink(brokenPath) };

    expect(() => emitHostBudgetSkipLine('host-budget-implement', { live: 1, max: 1 }, deps)).not.toThrow();
    expect(() => paneLifecycleWarn('boom', deps)).not.toThrow();
    expect(() =>
      logHostAuditSaturation(0, 0, { live: 1, max: 1 }, 'host-budget-audit', undefined, deps.diagnostics),
    ).not.toThrow();
  });
});
