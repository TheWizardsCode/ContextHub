/**
 * Regression tests for a hung worklog ref push (WL-0MXI98ZQY000D5VK).
 *
 * A `git` shim on PATH hangs forever on `push` (and delegates every other
 * subcommand to the real git). Both push paths must be bounded:
 *
 *   1. `gitPushDataFileToBranch` (incremental sync push) rejects within the
 *      configured `syncPushTimeoutMs` ceiling with a `GitTimeoutError` whose
 *      diagnostic names the push knob — never the fetch knob,
 *   2. `rewriteAndForcePushDataFile` (the `wl doctor foreign-items --apply
 *      --push` force-push) is bounded by the same ceiling,
 *   3. the local JSONL is retained on timeout (deleted only after a
 *      successful push),
 *   4. the whole process tree is killed, so no descendant survives holding the
 *      connection,
 *   5. a fast push is unaffected: it resolves normally and publishes the ref.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  gitPushDataFileToBranch,
  rewriteAndForcePushDataFile,
  type GitTarget,
} from '../../src/sync.js';
import { GitTimeoutError } from '../../src/sync/git-exec.js';
import { withStorePublishLock } from '../../src/mutation-lock.js';
import { getLockPathForPublish } from '../../src/file-lock.js';
import { realGitPath, fixtureGitEnv } from '../cli/git-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

const TIMEOUT_MS = 400;
const TARGET: GitTarget = { remote: 'origin', branch: 'refs/worklog/data' };

interface TempRepos {
  root: string;
  remote: string; // bare repo
  local: string; // working repo with origin -> remote
  dataPath: string;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
}

/** Absolute path of the real git binary (the suite PATH carries mock-bin). */
function resolveRealGitBinary(): string {
  for (const dir of realGitPath().split(path.delimiter)) {
    const candidate = path.join(dir, 'git');
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      /* not here */
    }
  }
  throw new Error('real git binary not found on PATH');
}

/** True when `pid` refers to a live process (EPERM still means alive). */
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

function createTempRepos(): TempRepos {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-push-timeout-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);

  fs.writeFileSync(path.join(local, 'README.md'), '# Push timeout test\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');

  const dataPath = path.join(local, '.worklog', 'worklog-data.jsonl');
  fs.mkdirSync(path.dirname(dataPath), { recursive: true });
  fs.writeFileSync(
    dataPath,
    JSON.stringify({ type: 'workitem', data: { id: 'LOCAL-1', title: 'own one' } }) + '\n',
    'utf8'
  );

  return { root, remote, local, dataPath };
}

describe('push wall-clock bound', () => {
  let repos: TempRepos;
  let origCwd: string;
  let origPath: string | undefined;
  let savedEnv: NodeJS.ProcessEnv;
  let shimDir: string;
  let pidFile: string;

  beforeEach(() => {
    repos = createTempRepos();
    origCwd = process.cwd();
    origPath = process.env.PATH;
    savedEnv = { ...process.env };
    pidFile = path.join(repos.root, 'mock-git.pid');

    // The cross-project guard asserts the data file belongs to the cwd repo.
    process.chdir(repos.local);
    process.env.WL_SYNC_PUSH_TIMEOUT_MS = String(TIMEOUT_MS);
    process.env.MOCK_GIT_PID_FILE = pidFile;
    process.env.REAL_GIT = resolveRealGitBinary();
  });

  afterEach(() => {
    try {
      process.chdir(origCwd);
    } catch {
      /* ignore */
    }
    if (origPath !== undefined) process.env.PATH = origPath;
    process.env = savedEnv;
    fs.rmSync(repos.root, { recursive: true, force: true });
  });

  /**
   * Install a git shim that hangs on `push` and delegates every other
   * subcommand to the real binary. The recorded PID is the shim shell itself,
   * a child of the bounded helper's shell — a survivor means the tree kill
   * missed.
   */
  function installHangingPushShim(): void {
    shimDir = fs.mkdtempSync(path.join(repos.root, 'hanging-push-shim-'));
    const shimPath = path.join(shimDir, 'git');
    fs.writeFileSync(
      shimPath,
      [
        '#!/bin/sh',
        'for arg in "$@"; do',
        '  if [ "$arg" = "push" ]; then',
        '    echo $$ > "$MOCK_GIT_PID_FILE"',
        '    sleep 60',
        '    exit 1',
        '  fi',
        'done',
        'exec "$REAL_GIT" "$@"',
        '',
      ].join('\n'),
      'utf-8'
    );
    fs.chmodSync(shimPath, 0o755);
    process.env.PATH = `${shimDir}${path.delimiter}${realGitPath()}`;
  }

  it(
    'releases the store publishing lock after a hung push so the awaiting caller settles',
    async () => {
      installHangingPushShim();
      const publishLockPath = getLockPathForPublish(repos.dataPath);
      const startedAt = Date.now();
      let caught: unknown;

      try {
        await withStorePublishLock(repos.dataPath, () =>
          gitPushDataFileToBranch(repos.dataPath, 'sync worklog data', TARGET)
        );
      } catch (error) {
        caught = error;
      }

      // The awaited push caller settled (bounded), not hung forever.
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(caught).toBeInstanceOf(GitTimeoutError);
      // The store publishing lock was released on the rejection path — the
      // next publisher can acquire it without `wl unlock`.
      expect(fs.existsSync(publishLockPath)).toBe(false);
      const reacquired = await withStorePublishLock(repos.dataPath, async () => 'reacquired');
      expect(reacquired).toBe('reacquired');
    },
    30_000
  );

  it(
    'bounds a hung incremental push, retains the JSONL and kills the tree',
    async () => {
      installHangingPushShim();
      const startedAt = Date.now();
      let caught: unknown;

      try {
        await gitPushDataFileToBranch(repos.dataPath, 'sync worklog data', TARGET);
      } catch (error) {
        caught = error;
      }

      const elapsed = Date.now() - startedAt;

      // 1. Bounded return, not the shim's 60 s sleep.
      expect(elapsed).toBeLessThan(15_000);

      // 2. Typed timeout naming the push command, ceiling and knob pair.
      expect(caught).toBeInstanceOf(GitTimeoutError);
      const timeoutError = caught as GitTimeoutError;
      expect(timeoutError.timeoutMs).toBe(TIMEOUT_MS);
      expect(timeoutError.command).toContain('push');
      expect(timeoutError.message).toContain('timed out after');
      expect(timeoutError.message).toContain('syncPushTimeoutMs / WL_SYNC_PUSH_TIMEOUT_MS');
      expect(timeoutError.message).not.toContain('syncFetchTimeoutMs');

      // 3. The local JSONL survives the failed push for the next retry.
      expect(fs.existsSync(repos.dataPath)).toBe(true);

      // 4. No descendant survives holding the connection.
      const recordedPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
      expect(recordedPid).toBeGreaterThan(0);
      expect(await waitForDeath(recordedPid)).toBe(true);
    },
    30_000
  );

  it(
    'bounds the force-push path by the same ceiling',
    async () => {
      installHangingPushShim();
      const startedAt = Date.now();
      let caught: unknown;

      try {
        await rewriteAndForcePushDataFile(repos.dataPath, 'rewrite worklog ref', TARGET);
      } catch (error) {
        caught = error;
      }

      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(caught).toBeInstanceOf(GitTimeoutError);
      const timeoutError = caught as GitTimeoutError;
      expect(timeoutError.timeoutMs).toBe(TIMEOUT_MS);
      expect(timeoutError.command).toContain('push --force');
      expect(timeoutError.message).toContain('syncPushTimeoutMs / WL_SYNC_PUSH_TIMEOUT_MS');
      expect(fs.existsSync(repos.dataPath)).toBe(true);
    },
    30_000
  );

  it(
    'leaves a fast push unaffected and publishes the ref',
    async () => {
      // No shim: the real git pushes to the temp bare remote.
      process.env.PATH = realGitPath();
      const startedAt = Date.now();

      await gitPushDataFileToBranch(repos.dataPath, 'sync worklog data', TARGET);

      expect(Date.now() - startedAt).toBeLessThan(15_000);
      const remoteRef = execFileSync(
        'git',
        ['--git-dir', repos.remote, 'rev-parse', 'refs/worklog/data'],
        { encoding: 'utf-8', env: fixtureGitEnv() }
      ).trim();
      expect(remoteRef).toMatch(/^[0-9a-f]{7,}$/);
      // The push layer never deletes the caller's data file — deletion of the
      // ephemeral JSONL is the command layer's job once the push succeeds
      // (src/commands/sync.ts). That half of AC5(c) is asserted end-to-end in
      // tests/cli/delete-auto-sync.test.ts ('a successful push must delete the
      // local ephemeral JSONL'); asserting an absence here would test the wrong
      // layer.
      expect(fs.existsSync(repos.dataPath)).toBe(true);
    },
    30_000
  );

  it(
    'passes --progress and streams git stderr when transfer progress is enabled',
    async () => {
      // WL-0MXI991F8009E53E AC3: on a TTY the sync layer asks git for its
      // transfer meter and forwards stderr chunks. A shim records the argv and
      // emits a progress-looking line, so the wiring is asserted without
      // depending on how much a tiny local push prints.
      shimDir = fs.mkdtempSync(path.join(repos.root, 'progress-shim-'));
      const shimPath = path.join(shimDir, 'git');
      const argvFile = path.join(repos.root, 'push-argv.txt');
      fs.writeFileSync(
        shimPath,
        [
          '#!/bin/sh',
          'for arg in "$@"; do',
          '  if [ "$arg" = "push" ]; then',
          '    printf "%s\\n" "$*" > "$MOCK_GIT_ARGV_FILE"',
          '    printf "Writing objects: 42%% (5/12)\\r" >&2',
          '    exec "$REAL_GIT" "$@"',
          '  fi',
          'done',
          'exec "$REAL_GIT" "$@"',
          '',
        ].join('\n'),
        'utf-8'
      );
      fs.chmodSync(shimPath, 0o755);
      process.env.PATH = `${shimDir}${path.delimiter}${realGitPath()}`;
      process.env.MOCK_GIT_ARGV_FILE = argvFile;

      const chunks: string[] = [];
      await gitPushDataFileToBranch(
        repos.dataPath,
        'sync worklog data',
        TARGET,
        {},
        { enabled: true, stderr: (chunk) => chunks.push(chunk) }
      );

      expect(fs.readFileSync(argvFile, 'utf-8')).toContain('--progress');
      expect(chunks.join('')).toContain('Writing objects');
      const remoteRef = execFileSync(
        'git',
        ['--git-dir', repos.remote, 'rev-parse', 'refs/worklog/data'],
        { encoding: 'utf-8', env: fixtureGitEnv() }
      ).trim();
      expect(remoteRef).toMatch(/^[0-9a-f]{7,}$/);
    },
    30_000
  );
});
