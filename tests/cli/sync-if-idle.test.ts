/**
 * Tests for `wl sync --if-idle` — the lock-aware guard for auto-sync spawners.
 *
 * Background (WL-0MSAB7ZUC004SK7E): herdr worklist panes and pi TUI instances
 * spawn background `wl sync` processes. Under file-lock contention these used
 * to queue up (30s lock timeout each) producing a self-sustaining lock storm.
 * `--if-idle` makes `wl sync` fail fast with a graceful "skipped" result when
 * another sync holds the lock — so spawners skip instead of piling up.
 *
 * Two-lock follow-up (WL-0MXIH998S006B6LF, parent WL-0MXI995OE0058FIY): the
 * per-store lock is split into a **publishing** lock
 * (`worklog-data.jsonl.publish.lock`, around the network phases) and the
 * unchanged **mutation** lock (`worklog-data.jsonl.lock`, around the local
 * read-modify-write). `--if-idle` must follow the publishing lock: skip when
 * another sync is publishing, but never skip merely because an ordinary
 * mutation holds the mutation lock.
 *
 * ## Test-first ordering and activation gate
 *
 * The split lands in separate implementation children, so this suite must
 * never be committed red (`dev` must never carry a failing suite —
 * WL-0MSWJBBHT002IA6Z). It detects, behaviourally, which lock `--if-idle`
 * guards today (`probeIfIdleLock()` below): after the split it targets the
 * publishing lock, before it the legacy mutation lock. Rows that hold in
 * either layout run live; the "an ordinary mutation does not cause a skip"
 * row activates automatically once `--if-idle` follows the publishing lock.
 * The gate is a runtime observation, never an env switch, so a landed
 * implementation cannot leave the row dormant by accident.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { runInProcess } from './cli-inproc.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { writeInitSemaphore } from './cli-helpers.js';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { FileLockInfo } from '../../src/file-lock.js';

interface Fixture {
  tempDir: string;
  remoteDir: string;
  worklogDir: string;
}

let tempDir: string;
let remoteDir: string;
let worklogDir: string;

/**
 * Create an isolated store whose sync remote is the mock `origin`. The suite
 * runs the CLI in-process, so the fixture git (tests/cli/mock-bin) backs the
 * remote operations.
 */
function createFixture(): Fixture {
  const dir = createTempDir();
  const remote = createTempDir();

  // Initialize git in the temp dir so sync operations work
  childProcess.execSync('git init', { cwd: dir });

  // Seed a valid identity for the push-side guard (WL-0MWGO58KL00187CO): the
  // mock git's `config user.email` get form reads .git/user-email and exits 1
  // when absent, which the guard treats as an empty identity and refuses.
  fs.writeFileSync(path.join(dir, '.git', 'user-email'), 'test@example.com\n', 'utf8');

  // Configure mock remote with absolute path
  childProcess.execSync(`git remote add origin ${remote}`, { cwd: dir });

  // Do an initial commit so HEAD resolves
  fs.writeFileSync(path.join(dir, 'README.md'), '# Sync If-Idle Test\n', 'utf8');
  childProcess.execSync('git add README.md', { cwd: dir });
  childProcess.execSync('git commit -m "initial commit"', { cwd: dir });

  // Create .worklog directory and config
  const worklog = path.join(dir, '.worklog');
  fs.mkdirSync(worklog, { recursive: true });
  fs.writeFileSync(
    path.join(worklog, 'config.json'),
    JSON.stringify({
      projectName: 'IfIdle Test',
      prefix: 'IF',
      syncRemote: 'origin',
      syncBranch: 'refs/worklog/data',
    }),
    'utf-8'
  );
  // Mark initialized (semaphore content mirrors writeInitSemaphore in cli-helpers)
  writeInitSemaphore(dir);

  return { tempDir: dir, remoteDir: remote, worklogDir: worklog };
}

beforeEach(() => {
  const fixture = createFixture();
  tempDir = fixture.tempDir;
  remoteDir = fixture.remoteDir;
  worklogDir = fixture.worklogDir;
  process.chdir(tempDir);
});

afterEach(() => {
  cleanupTempDir(tempDir);
  cleanupTempDir(remoteDir);
});

/**
 * Hold a sync file lock as if another wl process is running.
 */
function holdLock(lockPath: string): void {
  const lockInfo: FileLockInfo = {
    pid: process.pid, // live process → lock not stale
    hostname: os.hostname(),
    acquiredAt: new Date().toISOString(),
  };
  fs.writeFileSync(lockPath, JSON.stringify(lockInfo));
}

/** The legacy per-store mutation lock (`getLockPathForJsonl`). */
function mutationLockPath(worklog: string): string {
  return path.join(worklog, 'worklog-data.jsonl.lock');
}

/** The publishing lock added by the split (`getLockPathForPublish`). */
function publishLockPath(worklog: string): string {
  return path.join(worklog, 'worklog-data.jsonl.publish.lock');
}

/**
 * Which lock `wl sync --if-idle` guards right now.
 *
 * Behavioural probe, never an env switch: hold the *publishing* lock and run
 * `--if-idle`. A split layout skips on it; the pre-split layout ignores that
 * file and runs the sync (which is why the probe cleans up its own fixture).
 */
type IfIdleLock = 'publishing' | 'mutation';

async function probeIfIdleLock(): Promise<IfIdleLock> {
  const savedCwd = process.cwd();
  const fixture = createFixture();
  try {
    process.chdir(fixture.tempDir);
    holdLock(publishLockPath(fixture.worklogDir));
    const result = await runInProcess('node src/cli.ts --json sync --if-idle', 60000);
    let skipped = false;
    try {
      skipped = JSON.parse(result.stdout).skipped === true;
    } catch {
      skipped = false;
    }
    return skipped ? 'publishing' : 'mutation';
  } finally {
    process.chdir(savedCwd);
    cleanupTempDir(fixture.tempDir);
    cleanupTempDir(fixture.remoteDir);
  }
}

let ifIdleLock: IfIdleLock;

beforeAll(async () => {
  ifIdleLock = await probeIfIdleLock();
}, 120_000);

/** The lock file `--if-idle` guards in the detected layout. */
function guardedLockPath(): string {
  return ifIdleLock === 'publishing' ? publishLockPath(worklogDir) : mutationLockPath(worklogDir);
}

/** Parse the `--json` sync payload, surfacing non-JSON output on failure. */
function parseSyncOutput(stdout: string): { success?: boolean; skipped?: boolean; reason?: string } {
  return JSON.parse(stdout) as { success?: boolean; skipped?: boolean; reason?: string };
}

it('wl sync --if-idle skips (exit 0, skipped:true) when another sync holds the lock', async () => {
  holdLock(guardedLockPath());

  const result = await runInProcess(
    `node src/cli.ts --json sync --if-idle`,
    15000
  );

  expect(result.exitCode).toBe(0);
  const parsed = parseSyncOutput(result.stdout);
  expect(parsed.success).toBe(true);
  expect(parsed.skipped).toBe(true);
  expect(parsed.reason).toMatch(/already in progress/);
});

it('wl sync --if-idle proceeds when the lock is free', async () => {
  // No lock held — sync should run to completion (or report a sync-level error,
  // but never a lock-busy skip). Generous timeout: system under load (stuck
  // wl sync processes from the lock storm) can slow subprocess spawns.
  const result = await runInProcess(
    `node src/cli.ts --json sync --if-idle`,
    45000
  );

  const parsed = parseSyncOutput(result.stdout);
  expect(parsed.skipped).toBeUndefined();
  expect(parsed.success).toBe(true);
});

it('wl sync --if-idle does NOT skip while an ordinary mutation holds the mutation lock (split layout)', async (ctx) => {
  if (ifIdleLock !== 'publishing') { ctx.skip(); return; }

  // An ordinary mutating command holds the mutation lock — the lock that
  // protects the local read-modify-write and has nothing to do with
  // publishing. `--if-idle` must not treat that as "a sync is in progress".
  holdLock(mutationLockPath(worklogDir));

  let settled = false;
  const pending = runInProcess(`node src/cli.ts --json sync --if-idle`, 45000)
    .finally(() => { settled = true; });

  // Deterministic "it proceeded rather than skipped": the sync acquired the
  // publishing lock (its file appears) and is now waiting on the mutation
  // lock. A skip would exit before ever creating the publishing lock.
  const deadline = Date.now() + 15000;
  while (!fs.existsSync(publishLockPath(worklogDir))) {
    if (Date.now() > deadline) {
      throw new Error(
        'wl sync --if-idle did not acquire the publishing lock while a mutation held the mutation lock',
      );
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  expect(settled, 'a mutation-lock holder must not make --if-idle skip').toBe(false);

  // The ordinary mutation's hold lapses; the sync must now complete normally.
  fs.rmSync(mutationLockPath(worklogDir), { force: true });
  const result = await pending;

  expect(result.exitCode).toBe(0);
  const parsed = parseSyncOutput(result.stdout);
  expect(parsed.skipped).toBeUndefined();
  expect(parsed.success).toBe(true);
});
