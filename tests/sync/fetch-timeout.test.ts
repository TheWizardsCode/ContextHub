/**
 * Regression tests for a hung worklog ref fetch (WL-0MXB2H10H006BYTQ).
 *
 * A `git` shim on PATH hangs forever on `fetch` (and delegates every other
 * subcommand to the real git). `fetchTargetRef` must:
 *   1. reject within the configured bound (not the shim's 60 s sleep),
 *   2. surface the typed `GitTimeoutError` unchanged — never convert it to
 *      `hasRemote:false` — so the CLI exits non-zero with the diagnostic,
 *   3. leave the store lock released: a subsequent `withFileLock` on the same
 *      path succeeds without any `wl unlock`,
 *   4. leave no descendant process behind (the whole tree is killed).
 *
 * The lock-release assertion mirrors what `wl sync` relies on: `withFileLock`
 * releases on the rejection path, so a later `wl` write is not wedged.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fetchTargetRef } from '../../src/sync/refs.js';
import { GitTimeoutError } from '../../src/sync/git-exec.js';
import { withFileLock } from '../../src/file-lock.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function waitForDeath(pid: number, timeoutMs = 5_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return !isAlive(pid);
}

const TIMEOUT_MS = 400;

describe('fetchTargetRef on a hung fetch', () => {
  let tempDir: string;
  let mockDir: string;
  let pidFile: string;
  let savedEnv: NodeJS.ProcessEnv;

  beforeEach(() => {
    savedEnv = { ...process.env };
    tempDir = createTempDir();
    mockDir = path.join(tempDir, 'bin');
    pidFile = path.join(tempDir, 'mock-git.pid');
    fs.mkdirSync(mockDir, { recursive: true });

    const realGit = execFileSync('sh', ['-c', 'command -v git'], {
      encoding: 'utf8',
    }).trim();
    const shim = [
      '#!/bin/sh',
      'if [ "$1" = "fetch" ]; then',
      '  echo $$ > "$MOCK_GIT_PID_FILE"',
      '  sleep 60',
      '  exit 1',
      'fi',
      'exec "$REAL_GIT" "$@"',
      '',
    ].join('\n');
    const shimPath = path.join(mockDir, 'git');
    fs.writeFileSync(shimPath, shim, 'utf-8');
    fs.chmodSync(shimPath, 0o755);

    process.env.PATH = `${mockDir}${path.delimiter}${savedEnv.PATH ?? ''}`;
    process.env.MOCK_GIT_PID_FILE = pidFile;
    process.env.REAL_GIT = realGit;
    process.env.WL_SYNC_FETCH_TIMEOUT_MS = String(TIMEOUT_MS);
  });

  afterEach(() => {
    process.env = savedEnv;
    cleanupTempDir(tempDir);
  });

  it(
    'rejects with GitTimeoutError within the bound, releases the lock and kills the tree',
    async () => {
      const lockPath = path.join(tempDir, 'worklog-data.jsonl.lock');
      const startedAt = Date.now();
      let caught: unknown;

      try {
        await withFileLock(lockPath, () =>
          fetchTargetRef({ remote: 'origin', branch: 'refs/worklog/data' })
        );
      } catch (error) {
        caught = error;
      }

      const elapsed = Date.now() - startedAt;

      // 1. Bounded return, not the shim's 60 s sleep.
      expect(elapsed).toBeLessThan(5_000);

      // 2. Typed timeout surfaced unchanged (not swallowed into hasRemote:false).
      expect(caught).toBeInstanceOf(GitTimeoutError);
      const timeoutError = caught as GitTimeoutError;
      expect(timeoutError.timeoutMs).toBe(TIMEOUT_MS);
      expect(timeoutError.message).toContain('git fetch');
      expect(timeoutError.message).toContain(`timed out after ${TIMEOUT_MS} ms`);
      expect(timeoutError.message).toContain('syncFetchTimeoutMs / WL_SYNC_FETCH_TIMEOUT_MS');

      // 3. Lock released: re-acquire without `wl unlock`.
      const reacquired = await withFileLock(lockPath, async () => 'reacquired');
      expect(reacquired).toBe('reacquired');

      // 4. No descendant survives (nothing left to hold FETCH_HEAD.lock).
      const recordedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(recordedPid).toBeGreaterThan(0);
      expect(await waitForDeath(recordedPid)).toBe(true);
    },
    20_000
  );
});
