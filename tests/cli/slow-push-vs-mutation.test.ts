/**
 * AC1 regression suite: a slow (parked) push must not hold the store mutation
 * lock (WL-0MXIH90MF0044FDS, parent WL-0MXI995OE0058FIY
 * "Do not hold the store mutation lock across the network push").
 *
 * ## Why
 *
 * Today `wl sync` holds the one per-store mutation lock for its whole
 * fetch → merge → write-back → push run, and `wl delete` holds it across its
 * local write *and* the trailing auto-sync. A stalled push therefore makes
 * every other mutating command on the store wait out the 30 s lock-acquire
 * timeout (`DEFAULT_TIMEOUT_MS`, `src/file-lock.ts`) and fail with
 * "Failed to acquire file lock". RCA 2026-12-10 recorded exactly that: a
 * delete's push spent 619 931 ms holding the lock while the whole store was
 * unwritable.
 *
 * The fix splits the lock in two (see the parent item): a **publishing** lock
 * around the network phases and the unchanged **mutation** lock around the
 * local read-modify-write / persist only. This suite pins the user-visible
 * consequence: while a push is parked, a concurrent `wl update` /
 * `wl comment add` completes promptly and its effect is durable.
 *
 * ## Determinism
 *
 * The push is parked by a git shim (`tests/cli/sync-shim-helpers.ts`): it
 * touches a marker file and then blocks until the test drops a release file —
 * the same technique the lost-update suite uses for `git fetch`. There are no
 * sleeps on the assertion path and no timing luck.
 *
 * ## Red-first evidence and the layout probe
 *
 * The suite must NEVER be committed red (a red-phase commit previously
 * polluted `dev` and needed a critical test-failure item, WL-0MSWJJ8HT002IA6Z).
 * So it detects, deterministically, which lock layout is running: park a push
 * and ask whether the store mutation lock file is still held while the push is
 * in flight. Two rows therefore exist per scenario:
 *
 *   - **single-lock layout (today, before the performSync split lands):** the
 *     `red-first` rows run. They reproduce today's failure — the concurrent
 *     mutation waits out the 30 s acquire timeout and fails — which is the
 *     red-first evidence AC1 asks for. They are skipped automatically once the
 *     split lands.
 *   - **split layout (after the fix):** the AC1 rows run. They assert the
 *     mutation completes well inside 30 s while the push is still parked, and
 *     that its effect survives the push and a following sync. A regression
 *     back to the single-lock shape fails these rows.
 *
 * The probe is a runtime observation of the lock file, never an env switch, so
 * a landed implementation cannot leave the fix rows dormant by accident; and a
 * partially migrated tree (e.g. `wl sync` converted, `wl delete` not yet) is
 * measured per call site.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';
import { buildParkShim, findRealGit, parkShimEnv } from './sync-shim-helpers.js';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';

/**
 * `DEFAULT_TIMEOUT_MS` in `src/file-lock.ts` (not exported): the acquire
 * timeout a concurrent mutation waits out under the single-lock layout.
 */
const ACQUIRE_TIMEOUT_MS = 30_000;
/** Budget for the shim to reach its parked phase (fetch + local work first). */
const PARK_TIMEOUT_MS = 30_000;
/** A concurrent mutation on the split layout must finish far inside 30 s. */
const MUTATION_BUDGET_MS = 20_000;

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

function cliSpawnSync(args: string[], options: Parameters<typeof spawnSync>[2]) {
  const [command, entry] = cliInvocation();
  return spawnSync(command, [entry, ...args], options);
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return (res.stdout || '').trim();
}

function runCli(
  cwd: string,
  args: string[],
  env?: Record<string, string>,
): { stdout: string; stderr: string; status: number } {
  const res = cliSpawnSync(args, {
    cwd,
    encoding: 'utf-8',
    env: env ?? fixtureGitEnv(),
    timeout: 60000,
  });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

interface SpawnResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

interface SpawnedCli {
  child: ChildProcess;
  done: Promise<SpawnResult>;
}

interface Setup {
  root: string;
  remote: string;
  local: string;
  shimDir: string;
  marker: string;
  release: string;
  realGit: string;
}

/** Every CLI child spawned by the current test, killed in `afterEach`. */
let children: ChildProcess[] = [];

/** Spawn the compiled CLI without blocking the test process. */
function spawnCli(cwd: string, args: string[], env: Record<string, string>): SpawnedCli {
  const [command, entry] = cliInvocation();
  const child = spawn(command, [entry, ...args], {
    cwd,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.push(child);
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (d: Buffer) => { stdout += d.toString(); });
  child.stderr?.on('data', (d: Buffer) => { stderr += d.toString(); });
  const done = new Promise<SpawnResult>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', status => resolve({ stdout, stderr, status }));
  });
  return { child, done };
}

/** Wait until *file* exists (or throw after *timeoutMs*). */
async function waitForFile(file: string, timeoutMs = PARK_TIMEOUT_MS): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (fs.existsSync(file)) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for file: ${file}`);
}

/**
 * Build a project whose store pushes to a local bare remote, plus a git shim
 * that parks `git push` until the test releases it.
 */
function setupProject(): Setup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-slow-push-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'Slow Push Test', 'SPT');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# slow push\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-push-shim-'));
  const marker = path.join(shimDir, 'push-started');
  const release = path.join(shimDir, 'push-release');
  const realGit = findRealGit();
  // 1200 tenths = 120 s: long enough for the red-first rows, which keep the
  // push parked for the mutation's whole 30 s acquire timeout.
  buildParkShim({ shimDir, park: 'push', marker, release, realGit, maxWaitTenths: 1200 });

  return { root, remote, local, shimDir, marker, release, realGit };
}

/** Environment for a process whose `git push` must park on the shim. */
function shimEnv(s: Setup): Record<string, string> {
  return parkShimEnv(s.shimDir, s.marker, s.release, s.realGit);
}

function cleanupProject(s: Setup): void {
  fs.rmSync(s.root, { recursive: true, force: true });
  fs.rmSync(s.shimDir, { recursive: true, force: true });
}

/** Kill any still-running CLI child and drop the references. */
function killChildren(): void {
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already gone */ }
    }
  }
  children = [];
}

/** Path of the store's advisory mutation lock (see `getLockPathForJsonl`). */
function lockPath(local: string): string {
  return path.join(local, '.worklog', 'worklog-data.jsonl.lock');
}

/** Create a work item via the CLI and return its id. */
function createItem(local: string, title: string): string {
  const res = runCli(local, ['--json', 'create', '-t', title, '--description', IN_REVIEW_AC_SECTION]);
  if (res.status !== 0) {
    throw new Error(`wl create failed: ${res.stderr}\n${res.stdout}`);
  }
  const parsed = JSON.parse(res.stdout);
  const id: string = parsed.workItem?.id ?? parsed.id;
  expect(id).toBeTruthy();
  return id;
}

/** Shape of the subset of `wl show --json` this suite asserts on. */
interface ShowResult {
  workItem: { id: string; status: string; stage: string; priority?: string };
  comments: Array<{ author: string; comment: string }>;
}

function showItem(local: string, id: string): ShowResult {
  const res = runCli(local, ['--json', 'show', id]);
  expect(res.status, res.stderr).toBe(0);
  return JSON.parse(res.stdout) as ShowResult;
}

/**
 * Create an item and publish it (a full snapshot), then leave one unpushed
 * local change so the *next* sync genuinely reaches its push phase and the
 * shim can park it. Returns the item's id.
 */
function seedAndMakeDirty(local: string, title: string): string {
  const id = createItem(local, title);
  const seed = runCli(local, ['--json', 'sync']);
  expect(seed.status, seed.stderr).toBe(0);
  const dirty = runCli(local, ['--json', 'update', id, '--priority', 'high']);
  expect(dirty.status, dirty.stderr).toBe(0);
  return id;
}

// ---------------------------------------------------------------------------
// Layout probe (deterministic: marker file, then lock-file observation)
// ---------------------------------------------------------------------------

type Layout = 'single-lock' | 'split';

/**
 * Park a push and report whether the store mutation lock is still held while
 * it is parked.
 *
 * `single-lock` — the process holding the push also holds
 * `.worklog/worklog-data.jsonl.lock` (today's layout).
 * `split` — the push runs under the publishing lock only, so the mutation
 * lock file is gone by the time `git push` starts.
 */
async function observeLayout(local: string, s: Setup, start: () => SpawnedCli): Promise<Layout> {
  const child = start();
  await waitForFile(s.marker, PARK_TIMEOUT_MS);
  const lockHeld = fs.existsSync(lockPath(local));
  // Never leave the probe's child parked.
  fs.writeFileSync(s.release, 'go');
  const res = await child.done;
  expect(res.status, res.stderr).toBe(0);
  return lockHeld ? 'single-lock' : 'split';
}

/** Probe the `wl sync` path. */
async function probeSyncLayout(): Promise<Layout> {
  const s = setupProject();
  try {
    const id = createItem(s.local, 'probe sync item');
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    const dirty = runCli(s.local, ['--json', 'update', id, '--priority', 'high']);
    expect(dirty.status, dirty.stderr).toBe(0);
    return await observeLayout(s.local, s, () => spawnCli(s.local, ['--json', 'sync'], shimEnv(s)));
  } finally {
    killChildren();
    cleanupProject(s);
  }
}

/** Probe the `wl delete` auto-sync path. */
async function probeDeleteLayout(): Promise<Layout> {
  const s = setupProject();
  try {
    const victim = createItem(s.local, 'probe delete victim');
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);
    return await observeLayout(s.local, s, () => spawnCli(s.local, ['--json', 'delete', victim], shimEnv(s)));
  } finally {
    killChildren();
    cleanupProject(s);
  }
}

let syncLayout: Layout;
let deleteLayout: Layout;

beforeAll(async () => {
  // One throw-away project per probed call site; both are cleaned up here.
  syncLayout = await probeSyncLayout();
  deleteLayout = await probeDeleteLayout();
}, 180_000);

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('a parked push does not block store mutations (AC1)', () => {
  let s: Setup;

  beforeEach(() => {
    s = setupProject();
  });

  afterEach(() => {
    // Unblock any parked shim so no child sits out its wait loop, then reap.
    if (s && fs.existsSync(s.marker) && !fs.existsSync(s.release)) {
      try { fs.writeFileSync(s.release, 'go'); } catch { /* dir already gone */ }
    }
    killChildren();
    if (s) cleanupProject(s);
  });

  // -- Split layout: the fix -------------------------------------------------

  it('AC1: a parked wl sync push does not block a concurrent wl update', async (ctx) => {
    if (syncLayout !== 'split') { ctx.skip(); return; }
    const id = seedAndMakeDirty(s.local, 'update target');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'update', id, '--priority', 'critical'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    // The push is still parked: the mutation did not wait for it at all.
    expect(fs.existsSync(s.release)).toBe(false);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Failed to acquire file lock');
    expect(elapsed).toBeLessThan(MUTATION_BUDGET_MS);
    expect(showItem(s.local, id).workItem.priority).toBe('critical');

    // Durability: visible once the push completes...
    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
    expect(showItem(s.local, id).workItem.priority).toBe('critical');

    // ...and after a following sync (its snapshot must not clobber it).
    const follow = runCli(s.local, ['--json', 'sync']);
    expect(follow.status, follow.stderr).toBe(0);
    expect(showItem(s.local, id).workItem.priority).toBe('critical');
  }, 120_000);

  it('AC1: a parked wl sync push does not block a concurrent wl comment add', async (ctx) => {
    if (syncLayout !== 'split') { ctx.skip(); return; }
    const id = seedAndMakeDirty(s.local, 'comment target');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'comment', 'add', id, '-a', 'test', '-c', 'landed during a parked push'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    expect(fs.existsSync(s.release)).toBe(false);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Failed to acquire file lock');
    expect(elapsed).toBeLessThan(MUTATION_BUDGET_MS);
    expect(
      showItem(s.local, id).comments.some(c => c.comment.includes('landed during a parked push')),
    ).toBe(true);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);

    const follow = runCli(s.local, ['--json', 'sync']);
    expect(follow.status, follow.stderr).toBe(0);
    expect(
      showItem(s.local, id).comments.some(c => c.comment.includes('landed during a parked push')),
    ).toBe(true);
  }, 120_000);

  it('AC1: a parked wl delete auto-sync push does not block a concurrent wl update', async (ctx) => {
    if (deleteLayout !== 'split') { ctx.skip(); return; }
    const victim = createItem(s.local, 'delete victim');
    const target = createItem(s.local, 'delete-bystander target');
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);

    const del = spawnCli(s.local, ['--json', 'delete', victim], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'update', target, '--priority', 'critical'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    expect(fs.existsSync(s.release)).toBe(false);
    expect(res.status, res.stderr).toBe(0);
    expect(res.stderr).not.toContain('Failed to acquire file lock');
    expect(elapsed).toBeLessThan(MUTATION_BUDGET_MS);

    fs.writeFileSync(s.release, 'go');
    const delRes = await del.done;
    expect(delRes.status, delRes.stderr).toBe(0);

    // Both effects are durable, including through a following sync.
    expect(showItem(s.local, target).workItem.priority).toBe('critical');
    expect(showItem(s.local, victim).workItem.status).toBe('deleted');
    const follow = runCli(s.local, ['--json', 'sync']);
    expect(follow.status, follow.stderr).toBe(0);
    expect(showItem(s.local, target).workItem.priority).toBe('critical');
    expect(showItem(s.local, victim).workItem.status).toBe('deleted');
  }, 120_000);

  // -- Single-lock layout: red-first evidence -------------------------------

  it('AC1 red-first: under the single-lock layout a parked push starves a concurrent wl update for the 30 s acquire timeout', async (ctx) => {
    if (syncLayout !== 'single-lock') { ctx.skip(); return; }
    const id = seedAndMakeDirty(s.local, 'starved update target');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'update', id, '--priority', 'critical'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    // One lock for the whole sync: the mutation waits out the acquire timeout
    // and fails. This is today's user-visible failure.
    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toContain('Failed to acquire file lock');
    expect(elapsed).toBeGreaterThanOrEqual(ACQUIRE_TIMEOUT_MS - 1000);
    expect(elapsed).toBeLessThan(90_000);
    expect(showItem(s.local, id).workItem.priority).not.toBe('critical');

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
  }, 180_000);

  it('AC1 red-first: under the single-lock layout a parked push starves a concurrent wl comment add for the 30 s acquire timeout', async (ctx) => {
    if (syncLayout !== 'single-lock') { ctx.skip(); return; }
    const id = seedAndMakeDirty(s.local, 'starved comment target');

    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'comment', 'add', id, '-a', 'test', '-c', 'starved during a parked push'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toContain('Failed to acquire file lock');
    expect(elapsed).toBeGreaterThanOrEqual(ACQUIRE_TIMEOUT_MS - 1000);
    expect(elapsed).toBeLessThan(90_000);
    expect(
      showItem(s.local, id).comments.some(c => c.comment.includes('starved during a parked push')),
    ).toBe(false);

    fs.writeFileSync(s.release, 'go');
    const syncRes = await sync.done;
    expect(syncRes.status, syncRes.stderr).toBe(0);
  }, 180_000);

  it('AC1 red-first: under the single-lock layout a parked wl delete auto-sync starves a concurrent wl update', async (ctx) => {
    if (deleteLayout !== 'single-lock') { ctx.skip(); return; }
    const victim = createItem(s.local, 'starved delete victim');
    const target = createItem(s.local, 'starved delete-bystander target');
    const seed = runCli(s.local, ['--json', 'sync']);
    expect(seed.status, seed.stderr).toBe(0);

    // `wl delete` holds the mutation lock across its whole action, including
    // the inline auto-sync, so the parked push freezes the store.
    const del = spawnCli(s.local, ['--json', 'delete', victim], shimEnv(s));
    await waitForFile(s.marker);

    const started = Date.now();
    const mutation = spawnCli(
      s.local,
      ['--json', 'update', target, '--priority', 'critical'],
      fixtureGitEnv(),
    );
    const res = await mutation.done;
    const elapsed = Date.now() - started;

    expect(res.status).not.toBe(0);
    expect(res.stderr + res.stdout).toContain('Failed to acquire file lock');
    expect(elapsed).toBeGreaterThanOrEqual(ACQUIRE_TIMEOUT_MS - 1000);
    expect(elapsed).toBeLessThan(90_000);
    expect(showItem(s.local, target).workItem.priority).not.toBe('critical');

    fs.writeFileSync(s.release, 'go');
    const delRes = await del.done;
    expect(delRes.status, delRes.stderr).toBe(0);
  }, 180_000);
});
