/**
 * Two-lock model contract for `performSync` (WL-0MXIH9PRZ003S1B3, parent
 * WL-0MXI995OE0058FIY "Do not hold the store mutation lock across the network
 * push").
 *
 * `performSync` used to be called inside the caller's store mutation lock (the
 * `wl sync` CLI wrapper wrapped the whole run, and `wl delete` / `wl undelete`
 * held it across their trailing auto-sync). That made a slow network push
 * freeze the whole store for every other mutation (RCA 2026-12-10:
 * `push=619931.4ms`).
 *
 * This suite pins the split at the function boundary:
 *
 *  1. `performSync` acquires its own locks — a direct call (no caller-held
 *     lock) completes and leaves both lock files released.
 *  2. A caller holding the mutation lock is REFUSED with `LockOrderError`
 *     instead of silently reintroducing the single-lock shape, so every call
 *     site must follow the one global order (publishing → mutation).
 *  3. While the sync is parked inside its `git fetch` network phase, the
 *     publishing lock is held and the mutation lock is NOT — the user-visible
 *     property the whole split exists for. The `git` park shim makes that a
 *     file fact, never a timing guess.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { performSync } from '../../src/commands/sync.js';
import { WorklogDatabase } from '../../src/database.js';
import { LockOrderError, withStoreMutationLock } from '../../src/mutation-lock.js';
import { buildParkShim, findRealGit, parkShimEnv } from '../cli/sync-shim-helpers.js';
import { writeConfig, writeInitSemaphore } from '../cli/cli-helpers.js';
import { fixtureGitEnv } from '../cli/git-helpers.js';

interface Fixture {
  root: string;
  remote: string;
  dataPath: string;
  dbPath: string;
  mutationLock: string;
  publishLock: string;
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function setupProject(): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sync-lock-windows-'));
  const remote = path.join(base, 'remote.git');
  const root = path.join(base, 'local');
  fs.mkdirSync(root);
  git(base, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test User');
  // The suite's PATH may carry the CLI test mock `git`, whose
  // `config user.email` get form reads `.git/user-email` (see
  // tests/cli/delete-auto-sync.test.ts). Seed it so the push-side identity
  // guard sees a real identity in the seed sync.
  fs.writeFileSync(path.join(root, '.git', 'user-email'), 'test@example.com\n');
  git(root, 'remote', 'add', 'origin', remote);
  writeConfig(root, 'Sync Lock Windows', 'SLW');
  writeInitSemaphore(root);
  fs.writeFileSync(path.join(root, 'README.md'), '# sync lock windows\n', 'utf8');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'init');

  const dataPath = path.join(root, '.worklog', 'worklog-data.jsonl');
  return {
    root,
    remote,
    dataPath,
    dbPath: path.join(root, '.worklog', 'worklog.db'),
    mutationLock: `${dataPath}.lock`,
    publishLock: `${dataPath}.publish.lock`,
  };
}

function syncOptions(file: string, overrides: Partial<Parameters<typeof performSync>[2]> = {}) {
  return {
    file,
    prefix: 'SLW',
    gitRemote: 'origin',
    gitBranch: 'refs/worklog/data',
    push: false,
    dryRun: true,
    silent: true,
    ...overrides,
  };
}

/** Wait for *file* to exist (the park shim's marker), or throw. */
async function waitForFile(file: string, timeoutMs = 30000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${file}`);
}

const cleanups: Array<() => void> = [];

afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()!();
});

describe('performSync two-lock contract', () => {
  it('acquires its own publishing and mutation locks and releases both', async () => {
    const f = setupProject();
    const originalCwd = process.cwd();
    process.chdir(f.root);
    cleanups.push(() => {
      process.chdir(originalCwd);
      fs.rmSync(path.dirname(f.root), { recursive: true, force: true });
    });

    const result = await performSync(
      f.dataPath,
      () => new WorklogDatabase('SLW', f.dbPath, f.dataPath, true, false),
      syncOptions(f.dataPath),
    );

    expect(result.phaseTimings).toBeDefined();
    // A direct call needs no caller-held lock (AC5) and leaves no lock behind.
    expect(fs.existsSync(f.publishLock), 'publishing lock must be released').toBe(false);
    expect(fs.existsSync(f.mutationLock), 'mutation lock must be released').toBe(false);
  });

  it('refuses a call from inside the store mutation lock (global lock order)', async () => {
    const f = setupProject();
    const originalCwd = process.cwd();
    process.chdir(f.root);
    cleanups.push(() => {
      process.chdir(originalCwd);
      fs.rmSync(path.dirname(f.root), { recursive: true, force: true });
    });

    // A call site that kept its own mutation lock around `performSync` is the
    // exact shape the split removes; the publishing lock must refuse it loudly.
    await expect(
      withStoreMutationLock(f.dataPath, () =>
        performSync(
          f.dataPath,
          () => new WorklogDatabase('SLW', f.dbPath, f.dataPath, true, false),
          syncOptions(f.dataPath),
        ),
      ),
    ).rejects.toBeInstanceOf(LockOrderError);
  });

  it('holds the publishing lock and not the mutation lock during the fetch', async () => {
    const f = setupProject();
    const originalCwd = process.cwd();
    const originalEnv: Record<string, string | undefined> = {};
    const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sync-lock-shim-'));
    const marker = path.join(shimDir, 'fetch-started');
    const release = path.join(shimDir, 'fetch-release');
    buildParkShim({ shimDir, park: 'fetch', marker, release, realGit: findRealGit() });
    const shimEnv = parkShimEnv(shimDir, marker, release, findRealGit());
    process.chdir(f.root);
    cleanups.push(() => {
      for (const [key, value] of Object.entries(originalEnv)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      process.chdir(originalCwd);
      fs.rmSync(shimDir, { recursive: true, force: true });
      fs.rmSync(path.dirname(f.root), { recursive: true, force: true });
    });

    const makeDb = () => new WorklogDatabase('SLW', f.dbPath, f.dataPath, true, false);

    // Seed the remote once WITHOUT the parking shim so the parked sync below
    // has a ref to fetch.
    await performSync(f.dataPath, makeDb, syncOptions(f.dataPath, { push: true, dryRun: false }));

    // Install the parking shim only for the sync under test.
    for (const [key, value] of Object.entries(shimEnv)) {
      originalEnv[key] = process.env[key];
      process.env[key] = value;
    }

    const parked = performSync(
      f.dataPath,
      makeDb,
      syncOptions(f.dataPath, { push: true, dryRun: false }),
    );
    await waitForFile(marker);

    // Inside the network phase: publishing held, mutation free (AC1/AC2).
    expect(fs.existsSync(f.publishLock), 'the publishing lock must guard the fetch').toBe(true);
    expect(fs.existsSync(f.mutationLock), 'the mutation lock must not be held during the fetch').toBe(false);

    fs.writeFileSync(release, 'go');
    await parked;

    expect(fs.existsSync(f.publishLock)).toBe(false);
    expect(fs.existsSync(f.mutationLock)).toBe(false);
  }, 90000);
});
