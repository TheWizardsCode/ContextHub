/**
 * packages/herdr/src/index.dispatcher-sink-routing.test.ts — the tick-driven
 * diagnostics inside `createDowntimeDeps` route through the injectable
 * `DispatcherDiagnosticSink` instead of the process's pty
 * (WL-0MXLS9FW3006IFMN, parent WL-0MX7YMCBH002L1LQ).
 *
 * The three sites covered here are the ones `main()` (the interactive TUI
 * entry) reaches on every tick:
 *
 *  - `claimItem` — the "Downtime claim failed" line, whose `wl` error body may
 *    be a pretty-printed JSON blob;
 *  - `runPaneCloseReaper` — the reaper's own warnings and its error line;
 *  - `getDueScheduledPrompt` — the `loadScheduledPrompts` logger.
 *
 * Each test asserts the sink RECEIVES the body AND stderr receives nothing,
 * which is exactly what keeps the rendered worklist frame uncorrupted.
 *
 * Run: npx vitest run packages/herdr/src/index.dispatcher-sink-routing.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDowntimeDeps } from './index.js';
import { DISPATCHER_ASSIGNEE } from './index.claim.js';
import {
  createBoundedLogSink,
  DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH,
  singleLineDiagnostic,
  type DispatcherDiagnosticSink,
} from './downtime-worker.diagnostic-sink.js';
import { scheduledPromptsPath } from './scheduled-prompts.js';
import { resetExecFileAsync, setExecFileAsync } from './fetcher.js';
import { makeTempDir, resetTempDirs } from './index.fixtures.js';

// The reaper PASS is covered by pane-close-scheduler.test.ts; here only the
// routing index.ts owns (its warning sink and its error line) is under test.
vi.mock('./pane-close-scheduler.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./pane-close-scheduler.js')>();
  return { ...actual, runScheduledPaneClose: vi.fn() };
});

import { runScheduledPaneClose } from './pane-close-scheduler.js';

const runScheduledPaneCloseMock = vi.mocked(runScheduledPaneClose);

const SOURCE_DIR = dirname(fileURLToPath(import.meta.url));

/** A sink that records every body it receives. */
function capturingSink(): { sink: DispatcherDiagnosticSink; bodies: string[] } {
  const bodies: string[] = [];
  return { sink: (body: string) => bodies.push(body), bodies };
}

/** A temp worklog root with a `.worklog` directory. */
function makeRoot(): string {
  const root = makeTempDir();
  mkdirSync(join(root, '.worklog'), { recursive: true });
  return root;
}

let stderrSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  runScheduledPaneCloseMock.mockReset();
  runScheduledPaneCloseMock.mockResolvedValue({
    enabled: true,
    evaluated: 0,
    closed: 0,
    failed: 0,
  });
});

afterEach(() => {
  stderrSpy.mockRestore();
  resetExecFileAsync();
  resetTempDirs();
});

// ---------------------------------------------------------------------------
// AC3 — single-line, bounded diagnostic bodies
// ---------------------------------------------------------------------------

describe('singleLineDiagnostic (WL-0MXLS9FW3006IFMN AC3)', () => {
  it('collapses embedded newlines and whitespace runs into one line', () => {
    const body = 'Downtime claim failed for WL-X: {\n  "success": false,\n\t"error": "stale"\n}';
    expect(singleLineDiagnostic(body)).toBe(
      'Downtime claim failed for WL-X: { "success": false, "error": "stale" }',
    );
  });

  it('never returns a body containing a newline', () => {
    expect(singleLineDiagnostic('a\r\nb\u2028c')).not.toContain('\n');
  });

  it('caps a long body at the default 500 characters with a truncation marker', () => {
    const out = singleLineDiagnostic(`x${'y'.repeat(2000)}`);
    expect(DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH).toBe(500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out.endsWith('…[truncated]')).toBe(true);
  });

  it('leaves a body at or under the cap untouched', () => {
    const body = 'z'.repeat(500);
    expect(singleLineDiagnostic(body)).toBe(body);
    expect(singleLineDiagnostic('short body')).toBe('short body');
  });

  it('honours a custom cap', () => {
    const out = singleLineDiagnostic('abcdefghij', 5);
    expect(out.length).toBeLessThanOrEqual(5);
  });

  it('reduces an empty/whitespace-only body to the empty string', () => {
    expect(singleLineDiagnostic('')).toBe('');
    expect(singleLineDiagnostic(' \n\t ')).toBe('');
  });
});

// ---------------------------------------------------------------------------
// AC1 — no direct stderr write remains in the dependency factory
// ---------------------------------------------------------------------------

describe('createDowntimeDeps no longer writes to stderr (AC1)', () => {
  it('its object literal contains no process.stderr.write call', () => {
    const source = readFileSync(join(SOURCE_DIR, 'index.ts'), 'utf8');
    const start = source.indexOf('export function createDowntimeDeps(');
    const end = source.indexOf('export async function main(', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    expect(source.slice(start, end)).not.toContain('process.stderr.write');
  });
});

// ---------------------------------------------------------------------------
// AC2 — a failed claim never touches the interactive pane's pty
// ---------------------------------------------------------------------------

describe('claimItem diagnostics (WL-0MXLS9FW3006IFMN AC2)', () => {
  // A raw `wl` claim error is a pretty-printed JSON payload on stderr; the
  // motivating report was the multi-line
  // `[worklog-plugin] Downtime claim failed for PH-…: {` frame corruption.
  const prettyJsonError = new Error(
    '{\n  "success": false,\n  "error": "item not found",\n  "detail": "' + 'x'.repeat(800) + '"\n}',
  );

  it('routes the claim-failure line to the injected sink and NOT to stderr', async () => {
    setExecFileAsync(vi.fn().mockRejectedValue(prettyJsonError) as never);
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const { sink, bodies } = capturingSink();
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics = sink;

    const result = await deps.claimItem('WL-ABC', { status: 'open', stage: 'intake_complete' });

    expect(result.ok).toBe(false);
    expect(bodies).toHaveLength(1);
    const body = bodies[0];
    expect(body.startsWith('Downtime claim failed for WL-ABC: ')).toBe(true);
    // AC3: one bounded line — no embedded newline, never over the cap.
    expect(body).not.toContain('\n');
    expect(body.length).toBeLessThanOrEqual(DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH);
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('records the failure in downtime-console.log for the interactive TUI path', async () => {
    setExecFileAsync(vi.fn().mockRejectedValue(prettyJsonError) as never);
    const root = makeRoot();
    const logPath = join(root, '.worklog', 'downtime-console.log');
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    // Exactly what main() injects on the interactive path.
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics =
      createBoundedLogSink(logPath);

    await deps.claimItem('WL-ABC', { status: 'open', stage: 'intake_complete' });

    const lines = readFileSync(logPath, 'utf8').split('\n').filter((l) => l !== '');
    expect(lines).toHaveLength(1);
    expect(lines[0].startsWith('[worklog-plugin] Downtime claim failed for WL-ABC: {')).toBe(true);
    expect(lines[0].length).toBeLessThanOrEqual(
      '[worklog-plugin] '.length + DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH,
    );
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('keeps the byte-identical stderr default when no sink is injected (CLI/standalone)', async () => {
    setExecFileAsync(vi.fn().mockRejectedValue(new Error('boom')) as never);
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.claimItem('WL-ABC', { status: 'open', stage: 'intake_complete' });

    expect(stderrSpy).toHaveBeenCalledWith('[worklog-plugin] Downtime claim failed for WL-ABC: boom\n');
  });

  it('marks a lost CAS race in the same single-line body', async () => {
    setExecFileAsync(
      vi.fn().mockRejectedValue(
        new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}'),
      ) as never,
    );
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const { sink, bodies } = capturingSink();
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics = sink;

    const result = await deps.claimItem('WL-ABC', { status: 'open', stage: 'intake_complete' });

    expect(result.reason).toBe('stale');
    expect(bodies[0]).toContain('(another pane won the claim race — dispatch aborted)');
    expect(stderrSpy).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// AC1/AC4 — the pane-close reaper's diagnostics
// ---------------------------------------------------------------------------

describe('runPaneCloseReaper diagnostics (WL-0MXLS9FW3006IFMN)', () => {
  it('routes the pass error line to the sink and NOT to stderr', async () => {
    runScheduledPaneCloseMock.mockResolvedValue({
      enabled: true,
      evaluated: 0,
      closed: 0,
      failed: 0,
      error: 'scheduled:\n  herdr unavailable',
    });
    const root = makeRoot();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const { sink, bodies } = capturingSink();
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics = sink;

    await deps.runPaneCloseReaper!(root, { idleThresholdMinutes: 30 });

    expect(bodies).toEqual(['Pane-close reaper: scheduled: herdr unavailable']);
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('wires the pass warning sink through the dispatcher sink', async () => {
    const root = makeRoot();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const { sink, bodies } = capturingSink();
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics = sink;
    runScheduledPaneCloseMock.mockImplementation(async (_deps, _settings, opts) => {
      opts?.onWarn?.('scheduled pass threw:\n  kaput');
      return { enabled: true, evaluated: 0, closed: 0, failed: 0 };
    });

    await deps.runPaneCloseReaper!(root, { idleThresholdMinutes: 30 });

    expect(bodies).toEqual(['scheduled pass threw: kaput']);
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('keeps the stderr default when no sink is injected', async () => {
    runScheduledPaneCloseMock.mockResolvedValue({
      enabled: true,
      evaluated: 0,
      closed: 0,
      failed: 0,
      error: 'boom',
    });
    const root = makeRoot();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.runPaneCloseReaper!(root, { idleThresholdMinutes: 30 });

    expect(stderrSpy).toHaveBeenCalledWith('[worklog-plugin] Pane-close reaper: boom\n');
  });
});

// ---------------------------------------------------------------------------
// AC1/AC4 — the scheduled-prompts loader logger
// ---------------------------------------------------------------------------

describe('getDueScheduledPrompt diagnostics (WL-0MXLS9FW3006IFMN)', () => {
  it('routes the malformed-config log line to the sink and NOT to stderr', async () => {
    const root = makeRoot();
    writeFileSync(scheduledPromptsPath(root), '{ not json', 'utf8');
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const { sink, bodies } = capturingSink();
    (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics = sink;

    const due = await deps.getDueScheduledPrompt(root);

    expect(due).toBeNull();
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toContain('scheduled-prompts: malformed JSON in');
    expect(bodies[0]).toContain('fail-closed');
    expect(stderrSpy).not.toHaveBeenCalled();
  });

  it('keeps the stderr default when no sink is injected', async () => {
    const root = makeRoot();
    writeFileSync(scheduledPromptsPath(root), '{ not json', 'utf8');
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.getDueScheduledPrompt(root);

    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('[worklog-plugin] scheduled-prompts: malformed JSON in'),
    );
  });
});
