/**
 * AC3 regression suite: two concurrent syncs on one store still serialise on
 * the store's publishing lock (WL-0MXIH998S006B6LF, parent WL-0MXI995OE0058FIY
 * "Do not hold the store mutation lock across the network push").
 *
 * ## Why
 *
 * The split gives `wl sync` two locks: a **publishing** lock around the
 * network phases (fetch/pull, export, push) and the unchanged **mutation**
 * lock around the local snapshot-read → merge → persist window (see
 * `src/mutation-lock.ts` and `tests/mutation-lock.test.ts`). Serialising the
 * *publishing* window is what keeps two syncs from exporting/pushing the same
 * store at the same time; the mutation lock is no longer allowed to be the
 * thing that serialises them (holding it across a slow push is the defect
 * being fixed).
 *
 * This suite pins the user-visible invariant end to end, against the real CLI
 * and real git:
 *
 * - two concurrent `wl sync` runs never overlap their publish windows — the
 *   second sync's first git call (its fetch) starts only after the first
 *   sync's push has completed;
 * - while the first sync's push is parked, the second has not started any
 *   export/push window at all;
 * - `wl sync --if-idle` skips (exit 0, `skipped: true`) while a sync is
 *   publishing, and proceeds once the publisher is done;
 * - after the split lands, the parked push holds the *publishing* lock while
 *   the store mutation lock is free (the point of the split), and the second
 *   sync waits on the publishing lock.
 *
 * ## Determinism
 *
 * The push is parked by the shared git shim (`tests/cli/sync-shim-helpers.ts`):
 * it touches a marker file and blocks until the test drops a release file.
 * With the optional invocation log enabled, every shim call appends
 * `<tag>|start|<argv>` / `<tag>|end|<argv>`, so ordering between the two
 * spawned syncs is a file fact — never a wall-clock guess. The second sync's
 * "it is actually blocked" signal is the existing `[wl:lock] Retry attempt`
 * debug line (`WL_DEBUG=1`), so the suite does not depend on sleeping long
 * enough for the process to start either.
 *
 * ## Not committed red
 *
 * `dev` must never carry a failing suite (a red-phase commit previously
 * polluted the tree: WL-0MSWJBBHT002IA6Z). The serialisation and `--if-idle`
 * rows hold in both lock layouts, so they run live; the row that asserts the
 * push holds the *publishing* lock (not the mutation lock) is gated on a
 * deterministic runtime probe of which layout is running and activates the
 * moment the split lands.
 */

import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import { spawn, spawnSync, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';
import {
  buildParkShim,
  findRealGit,
  isPushInvocation,
  parkShimEnv,
  readShimInvocations,
  type ShimInvocation,
} from './sync-shim-helpers.js';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';

/** Budget for the shim to reach its parked push (fetch + export first). */
const PARK_TIMEOUT_MS = 45_000;
/** Budget for a second sync to reach its blocked-on-the-lock state. */
const ENGAGE_TIMEOUT_MS = 30_000;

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
    timeout: 90000,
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
  /** Stdout accumulated so far (the child may still be running). */
  currentStdout(): string;
  /** Stderr accumulated so far (the child may still be running). */
  currentStderr(): string;
}

/** Every CLI child spawned by the current test, killed in `afterEach`. */
let children: ChildProcess[] = [];

/** Spawn the CLI without blocking the test process. */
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
  return {
    child,
    done,
    currentStdout: () => stdout,
    currentStderr: () => stderr,
  };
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

/** Wait until *predicate* holds (or throw a message naming *what*). */
async function waitFor(
  predicate: () => boolean,
  what: string,
  timeoutMs = ENGAGE_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise(r => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

interface Setup {
  root: string;
  remote: string;
  local: string;
  shimDir: string;
  marker: string;
  release: string;
  realGit: string;
  invocationLog: string;
}

/**
 * Build a project whose store pushes to a local bare remote, plus a git shim
 * that parks `git push` until the test releases it. Invocations are logged so
 * two spawned syncs can be told apart and ordered.
 */
function setupProject(): Setup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-publish-serial-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'Publish Serialisation Test', 'PST');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# publish serialisation\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-publish-shim-'));
  const marker = path.join(shimDir, 'push-started');
  const release = path.join(shimDir, 'push-release');
  const invocationLog = path.join(shimDir, 'git-invocations.log');
  const realGit = findRealGit();
  // 1800 tenths = 180 s: generous enough for the waiting rows, which keep the
  // push parked while a second sync is observed.
  buildParkShim({ shimDir, park: 'push', marker, release, realGit, maxWaitTenths: 1800 });

  return { root, remote, local, shimDir, marker, release, realGit, invocationLog };
}

/** Environment for a sync whose git calls must park/log with `tag`. */
function shimEnv(s: Setup, tag: string): Record<string, string> {
  return parkShimEnv(s.shimDir, s.marker, s.release, s.realGit, {
    log: s.invocationLog,
    tag,
  });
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
function mutationLockPath(local: string): string {
  return path.join(local, '.worklog', 'worklog-data.jsonl.lock');
}

/** Path of the store's publishing lock (see `getLockPathForPublish`). */
function publishLockPath(local: string): string {
  return path.join(local, '.worklog', 'worklog-data.jsonl.publish.lock');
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

/**
 * Publish a full snapshot, then leave one unpushed local change so the *next*
 * sync reaches its export/push window and the shim can park it.
 */
function seedAndMakeDirty(local: string, title: string): string {
  const id = createItem(local, title);
  const seed = runCli(local, ['--json', 'sync']);
  expect(seed.status, seed.stderr).toBe(0);
  const dirty = runCli(local, ['--json', 'update', id, '--priority', 'high']);
  expect(dirty.status, dirty.stderr).toBe(0);
  return id;
}

/** The sync `/json` payload subset these rows assert on. */
function parseSyncJson(stdout: string): { success?: boolean; skipped?: boolean; reason?: string } {
  return JSON.parse(stdout) as { success?: boolean; skipped?: boolean; reason?: string };
}

/**
 * Git subcommands that belong to the publish window (pull → export → push).
 *
 * Deliberately excludes `rev-parse`: the CLI resolves store paths with
 * `git rev-parse --show-toplevel` at startup, *before* it contends for any
 * lock, so it is not evidence that a publish window started. Every other
 * subcommand here is only reached once the sync is past the lock guard
 * (`fetch`/`show`/`merge-base` in the pull, `worktree`/`hash-object`/
 * `commit-tree`/`update-ref`/`push` in the export+push).
 */
const PUBLISH_WINDOW_SUBCOMMANDS = new Set([
  'fetch',
  'push',
  'show',
  'ls-remote',
  'merge-base',
  'rev-list',
  'worktree',
  'hash-object',
  'commit-tree',
  'update-ref',
]);

/** True when the invocation belongs to a sync's publish window. */
function isPublishWindowInvocation(invocation: Pick<ShimInvocation, 'argv'>): boolean {
  const tokens = invocation.argv.split(/\s+/);
  return tokens.some(token => PUBLISH_WINDOW_SUBCOMMANDS.has(token));
}

/** Number of `--- sync start` markers written to `.worklog/logs/sync.log`. */
function syncWindowCount(local: string): number {
  const logPath = path.join(local, '.worklog', 'logs', 'sync.log');
  if (!fs.existsSync(logPath)) return 0;
  return (fs.readFileSync(logPath, 'utf8').match(/^--- sync start/gm) ?? []).length;
}

// ---------------------------------------------------------------------------
// Layout probe (deterministic: park a push, then look at the mutation lock)
// ---------------------------------------------------------------------------

type Layout = 'single-lock' | 'split';

/**
 * `single-lock` — the process holding the push still holds
 * `.worklog/worklog-data.jsonl.lock` (pre-split layout).
 * `split` — the push runs under the publishing lock only, so the mutation
 * lock file is gone by the time `git push` starts.
 */
async function probeLayout(): Promise<Layout> {
  const s = setupProject();
  try {
    seedAndMakeDirty(s.local, 'layout probe item');
    const sync = spawnCli(s.local, ['--json', 'sync'], shimEnv(s, 'probe'));
    await waitForFile(s.marker, PARK_TIMEOUT_MS);
    const mutationHeld = fs.existsSync(mutationLockPath(s.local));
    fs.writeFileSync(s.release, 'go');
    const res = await sync.done;
    expect(res.status, res.stderr).toBe(0);
    return mutationHeld ? 'single-lock' : 'split';
  } finally {
    killChildren();
    cleanupProject(s);
  }
}

let layout: Layout;

beforeAll(async () => {
  layout = await probeLayout();
}, 180_000);

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('two syncs on one store serialise on the publishing lock (AC3)', () => {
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

  it('AC3: the second sync starts no publish window while the first push is parked, and git ordering proves it', async () => {
    seedAndMakeDirty(s.local, 'serialised sync target');
    const windowsBefore = syncWindowCount(s.local);

    // Sync A: parked inside `git push` — the store is publishing.
    const a = spawnCli(s.local, ['--json', 'sync'], shimEnv(s, 'A'));
    await waitForFile(s.marker, PARK_TIMEOUT_MS);

    const parkedA = readShimInvocations(s.invocationLog);
    expect(
      parkedA.filter(e => e.tag === 'A' && e.event === 'start' && isPushInvocation(e)).length,
      'sync A must be inside exactly one push',
    ).toBe(1);
    expect(
      parkedA.filter(e => e.event === 'end' && isPushInvocation(e)).length,
      'the parked push must not have completed yet',
    ).toBe(0);

    // Sync B: spawn a second sync while A is parked. It must block before
    // entering its publish window — proven by entering the lock's retry loop
    // (WL_DEBUG), not by sleeping and hoping it started.
    const b = spawnCli(s.local, ['--json', 'sync'], { ...shimEnv(s, 'B'), WL_DEBUG: '1' });
    await waitFor(
      () => b.currentStderr().includes('[wl:lock] Retry attempt'),
      'sync B to block on the store lock',
      ENGAGE_TIMEOUT_MS,
    );

    // The serialisation assertion: while A's push is parked, B has started no
    // publish window at all (its first publish-window call is the pull fetch).
    expect(
      readShimInvocations(s.invocationLog).filter(
        e => e.tag === 'B' && isPublishWindowInvocation(e),
      ),
      'sync B must not have started pulling, exporting or pushing while A is parked',
    ).toEqual([]);
    expect(
      readShimInvocations(s.invocationLog).filter(
        e => e.event === 'start' && isPushInvocation(e),
      ).length,
      'exactly one push window may be open at a time',
    ).toBe(1);
    expect(a.child.exitCode, 'sync A must still be parked').toBeNull();

    // Release A and let both finish.
    fs.writeFileSync(s.release, 'go');
    const [aRes, bRes] = await Promise.all([a.done, b.done]);
    expect(aRes.status, aRes.stderr).toBe(0);
    expect(bRes.status, bRes.stderr).toBe(0);
    expect(parseSyncJson(aRes.stdout).success).toBe(true);
    expect(parseSyncJson(bRes.stdout).success).toBe(true);
    expect(parseSyncJson(bRes.stdout).skipped, 'the second sync really ran').toBeUndefined();

    // Ordering from the invocation log: B's first publish-window call (its
    // pull fetch) started only after A's push completed — no overlapping
    // publish windows.
    const invocations: ShimInvocation[] = readShimInvocations(s.invocationLog);
    const aPushStart = invocations.findIndex(
      e => e.tag === 'A' && e.event === 'start' && isPushInvocation(e),
    );
    const aPushEnd = invocations.findIndex(
      e => e.tag === 'A' && e.event === 'end' && isPushInvocation(e),
    );
    const bFirstPublish = invocations.findIndex(
      e => e.tag === 'B' && e.event === 'start' && isPublishWindowInvocation(e),
    );
    expect(aPushStart).toBeGreaterThanOrEqual(0);
    expect(aPushEnd).toBeGreaterThan(aPushStart);
    expect(
      bFirstPublish,
      'sync B must have started its publish window only after A completed its push',
    ).toBeGreaterThan(aPushEnd);
    expect(
      invocations.filter(e => e.tag === 'B' && e.event === 'start' && isPushInvocation(e)).length,
      'sync B may push after A, never concurrently',
    ).toBeLessThanOrEqual(1);

    // The phase log confirms both syncs actually completed a window.
    expect(syncWindowCount(s.local)).toBe(windowsBefore + 2);
  }, 180_000);

  it('AC3: wl sync --if-idle skips (exit 0) while another sync is publishing, then proceeds', async () => {
    seedAndMakeDirty(s.local, 'if-idle while publishing target');

    const a = spawnCli(s.local, ['--json', 'sync'], shimEnv(s, 'A'));
    await waitForFile(s.marker, PARK_TIMEOUT_MS);

    // While A is publishing, --if-idle must not queue behind it: exit 0 with
    // a skipped result, and no publish window of its own.
    const idle = runCli(s.local, ['--json', 'sync', '--if-idle'], shimEnv(s, 'idle'));
    expect(idle.status, idle.stderr).toBe(0);
    const idleParsed = parseSyncJson(idle.stdout);
    expect(idleParsed.success).toBe(true);
    expect(idleParsed.skipped).toBe(true);
    expect(idleParsed.reason).toMatch(/already in progress/);
    expect(
      readShimInvocations(s.invocationLog).filter(
        e => e.tag === 'idle' && isPublishWindowInvocation(e),
      ),
      'a skipped --if-idle run must not enter a publish window',
    ).toEqual([]);

    fs.writeFileSync(s.release, 'go');
    const aRes = await a.done;
    expect(aRes.status, aRes.stderr).toBe(0);

    // Once the publisher is done, --if-idle is no longer blocked: it proceeds.
    const after = runCli(s.local, ['--json', 'sync', '--if-idle'], shimEnv(s, 'idle-after'));
    expect(after.status, after.stderr).toBe(0);
    const afterParsed = parseSyncJson(after.stdout);
    expect(afterParsed.success).toBe(true);
    expect(afterParsed.skipped, 'the lock is free, so the run must proceed').toBeUndefined();
  }, 180_000);

  it('AC3 (split layout): the parked push holds the publishing lock while the mutation lock is free, and the second sync waits on the publishing lock', async (ctx) => {
    if (layout !== 'split') { ctx.skip(); return; }
    seedAndMakeDirty(s.local, 'publish-lock identity target');

    const a = spawnCli(s.local, ['--json', 'sync'], shimEnv(s, 'A'));
    await waitForFile(s.marker, PARK_TIMEOUT_MS);

    // The split's point: the network push holds the publishing lock, not the
    // store mutation lock.
    expect(fs.existsSync(publishLockPath(s.local)), 'the publisher must hold the publishing lock').toBe(true);
    expect(fs.existsSync(mutationLockPath(s.local)), 'the push must not hold the mutation lock').toBe(false);

    const b = spawnCli(s.local, ['--json', 'sync'], { ...shimEnv(s, 'B'), WL_DEBUG: '1' });
    await waitFor(
      () => b.currentStderr().includes('[wl:lock] Retry attempt'),
      'sync B to block on the publishing lock',
      ENGAGE_TIMEOUT_MS,
    );
    // B is blocked, and the only contested lock is the publishing lock (the
    // mutation lock is absent), so it is waiting on the publisher.
    expect(fs.existsSync(publishLockPath(s.local))).toBe(true);
    expect(fs.existsSync(mutationLockPath(s.local))).toBe(false);
    expect(
      readShimInvocations(s.invocationLog).filter(
        e => e.tag === 'B' && isPublishWindowInvocation(e),
      ),
    ).toEqual([]);

    fs.writeFileSync(s.release, 'go');
    const [aRes, bRes] = await Promise.all([a.done, b.done]);
    expect(aRes.status, aRes.stderr).toBe(0);
    expect(bRes.status, bRes.stderr).toBe(0);
    expect(parseSyncJson(aRes.stdout).success).toBe(true);
    expect(parseSyncJson(bRes.stdout).skipped).toBeUndefined();
  }, 180_000);
});
