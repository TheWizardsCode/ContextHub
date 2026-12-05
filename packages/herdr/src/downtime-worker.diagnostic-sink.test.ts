/**
 * Unit tests for the dispatcher diagnostic sink seam
 * (`downtime-worker.diagnostic-sink.ts`, WL-0MX9J6ZHT004XNBE).
 *
 * AC1/AC2/AC5: the default sink reproduces the exact
 * `[worklog-plugin] <message>\n` stderr output of the direct
 * `process.stderr.write` calls the seam replaces.
 * AC6: a custom sink captures messages and writes nothing to stderr.
 * Parent constraint (fail-closed): a throwing stderr never escapes the default.
 */

import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createBoundedLogSink,
  defaultDispatcherDiagnosticLog,
  sinkFromDeps,
  type DispatcherDiagnosticSink,
} from './downtime-worker.diagnostic-sink.js';

afterEach(() => {
  vi.restoreAllMocks();
});

describe('defaultDispatcherDiagnosticLog', () => {
  it('writes the `[worklog-plugin]` prefixed line (plus newline) to stderr', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);

    defaultDispatcherDiagnosticLog('Downtime audit tier skipped: host-budget-audit');

    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenCalledWith(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit\n',
    );
  });

  it('preserves stderr output byte-for-byte across representative messages (AC5)', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const bodies = [
      'Downtime pane spawn failed: herdr: boom',
      'Downtime budget reconciliation failed — claim:x',
      'Downtime local-starved: dispatch WL-1 (pane w1:p1) was prefer-local but consumed 0 local / 0 remote streams',
    ];

    for (const body of bodies) defaultDispatcherDiagnosticLog(body);

    expect(spy.mock.calls.map((call) => String(call[0]))).toEqual(
      bodies.map((body) => `[worklog-plugin] ${body}\n`),
    );
  });

  it('is fail-closed: a throwing stderr never escapes the default sink', () => {
    vi.spyOn(process.stderr, 'write').mockImplementation(() => {
      throw new Error('EPIPE: broken pipe');
    });

    expect(() => defaultDispatcherDiagnosticLog('boom')).not.toThrow();
  });
});

describe('a custom DispatcherDiagnosticSink', () => {
  it('captures messages without writing to stderr (AC6)', () => {
    const spy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const captured: string[] = [];
    const sink: DispatcherDiagnosticSink = (message) => captured.push(message);

    sink('first diagnostic');
    sink('second diagnostic');

    expect(captured).toEqual(['first diagnostic', 'second diagnostic']);
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('seam is importable by every downtime-worker module (AC3)', () => {
  it('exports both the type and the default sink from its own module', async () => {
    const mod = await import('./downtime-worker.diagnostic-sink.js');

    expect(typeof mod.defaultDispatcherDiagnosticLog).toBe('function');
    // Compile-time witness: the type export is usable as a value signature.
    const sink: DispatcherDiagnosticSink = mod.defaultDispatcherDiagnosticLog;
    expect(sink).toBe(defaultDispatcherDiagnosticLog);
  });
});

describe('createBoundedLogSink — TUI durable log (WL-0MX9J8OPX003Y0NK)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'wl-diagnostic-sink-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('appends the prefixed line to the log file and writes nothing to stderr', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = join(dir, 'nested', 'downtime-console.log');

    const sink = createBoundedLogSink(path);
    sink('Downtime audit tier skipped: host-budget-audit');
    sink('Downtime pane spawn failed: boom');

    expect(readFileSync(path, 'utf8')).toBe(
      '[worklog-plugin] Downtime audit tier skipped: host-budget-audit\n' +
        '[worklog-plugin] Downtime pane spawn failed: boom\n',
    );
    expect(stderr).not.toHaveBeenCalled();
  });

  it('keeps the file bounded when it would otherwise grow unbounded', () => {
    const path = join(dir, 'downtime-console.log');
    const maxBytes = 200;
    const sink = createBoundedLogSink(path, { maxBytes });

    // ~100 messages × ~30 bytes ≈ 3 KB: vastly more than the cap.
    for (let i = 0; i < 100; i += 1) sink(`message number ${i}`);

    expect(statSync(path).size).toBeLessThanOrEqual(maxBytes * 2);
  });

  it('is fail-closed: an unwritable path never throws', () => {
    const path = join(dir, 'as-a-directory');
    mkdirSync(path); // a directory at the file path makes appendFileSync throw
    const sink = createBoundedLogSink(path);

    expect(() => sink('boom')).not.toThrow();
  });

  it('sinkFromDeps resolves the injected log sink (no stderr)', () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    const path = join(dir, 'downtime-console.log');

    sinkFromDeps({ diagnostics: createBoundedLogSink(path) })('from deps');

    expect(readFileSync(path, 'utf8')).toBe('[worklog-plugin] from deps\n');
    expect(stderr).not.toHaveBeenCalled();
  });
});
