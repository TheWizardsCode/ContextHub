/**
 * Unit tests for `boundedGitExecAsync` (WL-0MXB2H10H006BYTQ).
 *
 * The helper bounds a git command with a wall-clock timer and, on expiry,
 * terminates the whole process tree (POSIX process group) so no orphaned
 * child survives to hold a git lock. These tests drive the real spawned
 * process — no git mock — so a regression in the kill path fails here.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  boundedGitExecAsync,
  GitTimeoutError,
} from '../../src/sync/git-exec.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

/** True when `pid` refers to a live process (EPERM still means alive). */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Poll until `pid` is dead or the timeout elapses. */
async function waitForDeath(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

describe('boundedGitExecAsync', () => {
  it('resolves a fast command normally', async () => {
    const result = await boundedGitExecAsync('echo bounded-ok', { timeoutMs: 5_000 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('bounded-ok');
  });

  it('does not kill a slow-but-progressing command that finishes within the bound', async () => {
    const result = await boundedGitExecAsync('sh -c "sleep 0.2; echo done"', {
      timeoutMs: 5_000,
    });
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('done');
  });

  it('kills the whole process tree and rejects with an actionable timeout error', async () => {
    const dir = createTempDir();
    const pidFile = path.join(dir, 'child.pid');
    // The inner shell backgrounds a sleep, records its PID, then waits. The
    // recorded PID is a *grandchild* of the bounded helper, so this only
    // passes when the kill reaches the entire process group.
    const command = `sh -c 'sleep 60 & echo $! > "${pidFile}"; wait'`;
    const timeoutMs = 300;

    const startedAt = Date.now();
    let caught: unknown;
    try {
      await boundedGitExecAsync(command, { timeoutMs, graceMs: 300 });
    } catch (error) {
      caught = error;
    }
    const elapsed = Date.now() - startedAt;

    expect(caught).toBeInstanceOf(GitTimeoutError);
    const timeoutError = caught as GitTimeoutError;
    expect(timeoutError.command).toBe(command);
    expect(timeoutError.timeoutMs).toBe(timeoutMs);
    // Diagnostic names the command, the timeout used and the config knob.
    expect(timeoutError.message).toContain('sleep 60');
    expect(timeoutError.message).toContain(`timed out after ${timeoutMs} ms`);
    expect(timeoutError.message).toContain('syncFetchTimeoutMs / WL_SYNC_FETCH_TIMEOUT_MS');

    // Bounded return (timeout + short grace), nowhere near the child's 60 s.
    expect(elapsed).toBeLessThan(5_000);

    const recordedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    expect(Number.isInteger(recordedPid)).toBe(true);
    expect(recordedPid).toBeGreaterThan(0);
    expect(await waitForDeath(recordedPid)).toBe(true);

    cleanupTempDir(dir);
  });

  it('rejects a non-zero exit with the command and stderr instead of a timeout error', async () => {
    let caught: unknown;
    try {
      await boundedGitExecAsync('sh -c "echo boom >&2; exit 3"', { timeoutMs: 5_000 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(GitTimeoutError);
    expect((caught as Error).message).toContain('exit code 3');
    expect((caught as Error).message).toContain('boom');
  });

  // Progress streaming for the push (WL-0MXI991F8009E53E AC3): git's
  // `--progress` meter is forwarded to the operator's stderr as it arrives, and
  // the retained buffer is bounded so a chatty transfer is never accumulated.
  it('streams stderr chunks to a progress sink while still capturing stderr', async () => {
    const chunks: string[] = [];
    const result = await boundedGitExecAsync(
      'sh -c "echo chunk-one >&2; echo chunk-two >&2; echo done"',
      { timeoutMs: 5_000, onStderrData: (chunk) => chunks.push(chunk) }
    );

    expect(result.exitCode).toBe(0);
    expect(chunks.join('')).toContain('chunk-one');
    expect(chunks.join('')).toContain('chunk-two');
    // Small streams are still fully retained for diagnostics.
    expect(result.stderr).toContain('chunk-one');
    expect(result.stderr).toContain('chunk-two');
  });

  it('caps the retained stderr (tail kept) when a progress sink is supplied', async () => {
    const chunks: string[] = [];
    // 200 lines of ~10 chars: far more than the retained ceiling below.
    const result = await boundedGitExecAsync(
      'sh -c \'i=0; while [ $i -lt 200 ]; do i=$((i+1)); printf "progress-%03d\\n" "$i" >&2; done\'',
      { timeoutMs: 10_000, maxBufferedStderrChars: 100, onStderrData: (c) => chunks.push(c) }
    );

    expect(result.exitCode).toBe(0);
    // The sink saw the whole stream...
    const streamed = chunks.join('');
    expect(streamed).toContain('progress-001');
    expect(streamed).toContain('progress-200');
    // ...but only the tail is retained (bounded memory for a chatty meter).
    expect(result.stderr.length).toBeLessThanOrEqual(100);
    expect(result.stderr).toContain('progress-200');
    expect(result.stderr).not.toContain('progress-001');
  });

  it('keeps the full stderr buffer when no progress sink is supplied', async () => {
    const result = await boundedGitExecAsync(
      'sh -c \'i=0; while [ $i -lt 200 ]; do i=$((i+1)); printf "progress-%03d\\n" "$i" >&2; done\'',
      { timeoutMs: 10_000 }
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('progress-001');
    expect(result.stderr).toContain('progress-200');
  });
});
