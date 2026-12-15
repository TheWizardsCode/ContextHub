/**
 * Harness for the per-remote-host push single-flight contract
 * (WL-0MXIHZ55M008MNSL, parent WL-0MXI99AT7009BWO3).
 *
 * The contract under test spans *processes*: two `wl` runs from two different
 * stores push to the same remote host concurrently, and the host-scoped
 * semaphore (not the per-store sync lock) must make the loser defer. That
 * cannot be exercised in a single process, so every scenario here drives the
 * real CLI in a child process.
 *
 * ## Stubbed, slow push
 *
 * No test may touch the network. Each fixture store is a real git repository
 * whose origin is a *host-shaped* URL (`ssh://<fake-host>/<abs bare path>`), and
 * `GIT_SSH_COMMAND` points at a tiny fake ssh that ignores the host and runs
 * the git server command locally against the temp bare repo. The remote URL
 * therefore carries the host the semaphore must key on, while fetch/push
 * traffic stays on local disk.
 *
 * A separate `git` shim earlier on PATH intercepts only the `push` subcommand:
 * it appends an ordered `start:<host>:<store>:<pid>` line, optionally holds the
 * push until the test writes a release file (a deterministic signal gate, never
 * a fixed sleep race), delegates to the real git binary, then appends
 * `end:<host>:<store>:<pid>:<code>`. Non-push commands are delegated untouched.
 *
 * The events file is the observable ordering used to prove "never overlap":
 * between a `start` and its matching `end` for one host, another `start` for
 * the same host means two pushes ran concurrently.
 *
 * `WL_CACHE_DIR` is shared by every store in a scenario and points inside the
 * fixture root: the host semaphore lives under the cache dir precisely because
 * a per-store lock directory cannot span stores.
 */

import { execFileSync, spawn, type ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { cliInvocation } from './cli-bundle.js';
import { getPackageVersion, writeInitSemaphore } from './cli-helpers.js';
import { fixtureGitEnv, realGitPath } from './git-helpers.js';
import { createTempDir } from '../test-utils.js';

/** A fixture store: one git repo + worklog store + host-shaped origin. */
export interface PushStore {
  /** Short id used in event lines and gate file names. */
  id: string;
  /** Remote host the store pushes to (e.g. `push-host-a.invalid`). */
  host: string;
  /** Store root (the repo working tree, also the CLI cwd). */
  dir: string;
  /** Local bare repo the host-shaped origin resolves to. */
  bareDir: string;
  /** `.worklog` directory of the store. */
  worklogDir: string;
  /** `.worklog/logs/sync.log` of the store. */
  syncLogPath: string;
}

/** A single stubbed-push event line. */
export interface PushEvent {
  kind: 'start' | 'end';
  host: string;
  store: string;
  pid: number;
  exitCode?: number;
}

/** Result of a finished `wl` invocation. */
export interface WlRun {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Parsed `--json` payload, or `null` when the run produced none. */
  json: Record<string, unknown> | null;
}

export interface PushHarness {
  root: string;
  eventsFile: string;
  gateDir: string;
  cacheDir: string;
  shimDir: string;
  fakeSshPath: string;
  homeDir: string;
  stores: PushStore[];
}

/** A running `wl` child whose output is collected until it exits. */
export interface RunningWl {
  child: ChildProcess;
  done: Promise<WlRun>;
}

const [CLI_COMMAND, CLI_ENTRY] = cliInvocation();

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Fake ssh for host-shaped `ssh://<host>/<abs path>` remotes: drop ssh options
 * and the host, then run the git server command locally. Because the URL path
 * is an absolute temp path, the host never needs to resolve.
 */
const FAKE_SSH = `#!/bin/sh
# Fake ssh: ignore ssh options and the host, run the git server command locally.
while [ $# -gt 0 ]; do
  case "$1" in
    -o|-p|-l) shift 2 ;;
    -*) shift ;;
    *) break ;;
  esac
done
host="$1"
shift
exec sh -c "$*"
`;

/**
 * Git shim: intercept only `push`, record ordered start/end events, honour a
 * per-store hold gate (release via file), and delegate everything else to the
 * real git binary at an absolute path.
 */
function gitShim(realGit: string): string {
  return `#!/bin/sh
REAL_GIT='${realGit.replace(/'/g, `'\\''`)}'
sub=""
skip=0
for arg in "$@"; do
  if [ "$skip" = "1" ]; then skip=0; continue; fi
  case "$arg" in
    -C|-c) skip=1 ;;
    -*) ;;
    *) sub="$arg"; break ;;
  esac
done
if [ "$sub" = "push" ]; then
  echo "start:\${WL_TEST_HOST}:\${WL_TEST_STORE}:\$\$" >> "$WL_TEST_EVENTS"
  if [ -f "$WL_TEST_GATE/hold-\${WL_TEST_STORE}" ]; then
    i=0
    while [ ! -f "$WL_TEST_GATE/release-\${WL_TEST_STORE}" ] && [ $i -lt 2400 ]; do
      sleep 0.05
      i=$((i + 1))
    done
  fi
  "$REAL_GIT" "$@"
  code=$?
  echo "end:\${WL_TEST_HOST}:\${WL_TEST_STORE}:\$\$:$code" >> "$WL_TEST_EVENTS"
  exit $code
fi
exec "$REAL_GIT" "$@"
`;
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

/** Create the shared fixture: temp root, stub-ssh, git shim, gates, events. */
export function createPushHarness(): PushHarness {
  const root = createTempDir();
  const shimDir = path.join(root, 'shim');
  const gateDir = path.join(root, 'gates');
  const cacheDir = path.join(root, 'cache');
  const homeDir = path.join(root, 'home');
  for (const dir of [shimDir, gateDir, cacheDir, homeDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const fakeSshPath = path.join(root, 'fake-ssh');
  fs.writeFileSync(fakeSshPath, FAKE_SSH, 'utf-8');
  fs.chmodSync(fakeSshPath, 0o755);

  const shimPath = path.join(shimDir, 'git');
  fs.writeFileSync(shimPath, gitShim(resolveRealGitBinary()), 'utf-8');
  fs.chmodSync(shimPath, 0o755);

  const eventsFile = path.join(root, 'push-events.log');
  fs.writeFileSync(eventsFile, '', 'utf-8');

  return { root, eventsFile, gateDir, cacheDir, shimDir, fakeSshPath, homeDir, stores: [] };
}

export interface StoreOptions {
  /** Extra keys merged into the store's `.worklog/config.json`. */
  config?: Record<string, unknown>;
}

/**
 * Create one fixture store: a real git repo with an initial commit and a
 * host-shaped `origin`, plus a minimal worklog config. No item is created and
 * no sync runs yet — call {@link createStoreItem} first.
 */
export function addPushStore(harness: PushHarness, id: string, host: string, options: StoreOptions = {}): PushStore {
  const dir = path.join(harness.root, 'stores', id);
  const bareDir = path.join(harness.root, 'remotes', `${id}.git`);
  fs.mkdirSync(dir, { recursive: true });
  fs.mkdirSync(path.dirname(bareDir), { recursive: true });

  git(dir, 'init', '-q');
  git(dir, 'config', 'user.email', 'test@example.com');
  git(dir, 'config', 'user.name', 'Test User');
  git(dir, 'commit', '-q', '--allow-empty', '-m', 'init');

  git(path.dirname(bareDir), 'init', '-q', '--bare', bareDir);
  // The host-shaped URL is what the push semaphore keys on. The fake ssh makes
  // it resolve to the temp bare repo, so no network is involved.
  git(dir, 'remote', 'add', 'origin', `ssh://${host}${bareDir}`);

  const worklogDir = path.join(dir, '.worklog');
  fs.mkdirSync(worklogDir, { recursive: true });
  // JSON is valid YAML, so the config file stays trivially writable while the
  // CLI parses it with its normal YAML loader. `config.yaml` (not the legacy
  // `config.json`) is the file `loadConfig()` actually reads.
  fs.writeFileSync(
    path.join(worklogDir, 'config.yaml'),
    JSON.stringify(
      {
        projectName: `Push single-flight ${id}`,
        prefix: `PS${id.replace(/[^A-Za-z0-9]/g, '').toUpperCase()}`,
        syncRemote: 'origin',
        syncBranch: 'refs/worklog/data',
        autoSync: false,
        ...options.config,
      },
      null,
      2
    ),
    'utf-8'
  );
  writeInitSemaphore(dir, getPackageVersion());

  const store: PushStore = {
    id,
    host,
    dir,
    bareDir,
    worklogDir,
    syncLogPath: path.join(worklogDir, 'logs', 'sync.log'),
  };
  harness.stores.push(store);
  return store;
}

/** Environment for a `wl` child: real git + shim, stub ssh, shared cache dir. */
export function pushEnv(harness: PushHarness, store: PushStore): Record<string, string> {
  return {
    ...fixtureGitEnv(),
    // Isolate git/user config so an ambient global config cannot change the
    // fixture repos' behaviour.
    HOME: harness.homeDir,
    GIT_CONFIG_NOSYSTEM: '1',
    PATH: `${harness.shimDir}${path.delimiter}${realGitPath()}`,
    GIT_SSH_COMMAND: harness.fakeSshPath,
    WL_CACHE_DIR: harness.cacheDir,
    WL_TEST_EVENTS: harness.eventsFile,
    WL_TEST_GATE: harness.gateDir,
    WL_TEST_HOST: store.host,
    WL_TEST_STORE: store.id,
  };
}

/** Start a `wl` invocation in the store, collecting stdout/stderr to exit. */
function startWl(harness: PushHarness, store: PushStore, args: string[]): RunningWl {
  const child = spawn(CLI_COMMAND, [CLI_ENTRY, ...args], {
    cwd: store.dir,
    env: pushEnv(harness, store),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    stdout += chunk.toString();
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr += chunk.toString();
  });
  const done = new Promise<WlRun>((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout, stderr, json: parseJson(stdout) }));
  });
  return { child, done };
}

function parseJson(stdout: string): Record<string, unknown> | null {
  const start = stdout.indexOf('{');
  if (start < 0) return null;
  try {
    return JSON.parse(stdout.slice(start)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** Run a `wl` invocation to completion. */
export function runWl(harness: PushHarness, store: PushStore, args: string[]): Promise<WlRun> {
  return startWl(harness, store, args).done;
}

/** Create one work item in the store so a sync has data to export. */
export async function createStoreItem(harness: PushHarness, store: PushStore, title: string): Promise<string> {
  const run = await runWl(harness, store, ['create', '--title', title, '--json']);
  if (run.code !== 0 || run.json?.success !== true) {
    throw new Error(
      `failed to create fixture item in store ${store.id} (exit ${run.code})\n` +
        `stdout: ${run.stdout.slice(-2000)}\nstderr: ${run.stderr.slice(-2000)}`
    );
  }
  const id = run.json.id ?? (run.json.workItem as { id?: string } | undefined)?.id;
  if (typeof id !== 'string') {
    throw new Error(`create in store ${store.id} reported no work item id: ${run.stdout.slice(-1000)}`);
  }
  return id;
}

/** Start a `wl sync --json` run (does not wait). */
export function startSync(harness: PushHarness, store: PushStore): RunningWl {
  return startWl(harness, store, ['sync', '--json']);
}

/** Read the ordered stub-push event log. */
export function readPushEvents(harness: PushHarness): PushEvent[] {
  const raw = fs.existsSync(harness.eventsFile) ? fs.readFileSync(harness.eventsFile, 'utf-8') : '';
  return raw
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const [kind, host, store, pid, exitCode] = line.split(':');
      return {
        kind: kind === 'end' ? 'end' : 'start',
        host,
        store,
        pid: Number(pid),
        ...(exitCode !== undefined && exitCode !== '' ? { exitCode: Number(exitCode) } : {}),
      } as PushEvent;
    });
}

/**
 * Wait until a store's stubbed push has started. Synchronises on an explicit
 * event, never on a fixed sleep.
 */
export async function waitForPushStart(harness: PushHarness, storeId: string, timeoutMs = 30_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (readPushEvents(harness).some((event) => event.kind === 'start' && event.store === storeId)) {
      return;
    }
    if (Date.now() > deadline) {
      throw new Error(
        `timed out after ${timeoutMs}ms waiting for the push of store ${storeId} to start; ` +
          `events so far: ${JSON.stringify(readPushEvents(harness))}`
      );
    }
    await delay(25);
  }
}

/**
 * Return the overlapping push windows in the event log, grouped by host.
 *
 * A window is a `start` … `end` pair for one store/pid. Two windows overlap
 * when a second `start` for the same host appears before the first window's
 * `end`: exactly the concurrency the parent item removes.
 */
export function overlappingPushWindows(events: PushEvent[]): string[] {
  const openByHost = new Map<string, PushEvent>();
  const overlaps: string[] = [];
  for (const event of events) {
    if (event.kind === 'start') {
      const open = openByHost.get(event.host);
      if (open) {
        overlaps.push(`${open.store} and ${event.store} pushed concurrently to ${event.host}`);
      } else {
        openByHost.set(event.host, event);
      }
    } else {
      openByHost.delete(event.host);
    }
  }
  return overlaps;
}

/** Number of stubbed pushes that actually ran for a store. */
export function pushCount(events: PushEvent[], storeId: string): number {
  return events.filter((event) => event.kind === 'start' && event.store === storeId).length;
}

/** Hold a store's next stubbed push until it is explicitly released. */
export function holdPush(harness: PushHarness, storeId: string): void {
  fs.writeFileSync(path.join(harness.gateDir, `hold-${storeId}`), '', 'utf-8');
}

/** Release a held stubbed push. */
export function releasePush(harness: PushHarness, storeId: string): void {
  fs.writeFileSync(path.join(harness.gateDir, `release-${storeId}`), '', 'utf-8');
}

/** Read the store's `sync.log` (empty string when the log does not exist). */
export function readSyncLog(store: PushStore): string {
  return fs.existsSync(store.syncLogPath) ? fs.readFileSync(store.syncLogPath, 'utf-8') : '';
}

/** JSONL content of a store's bare remote at `refs/worklog/data`, or null. */
export function readRemoteDataFile(store: PushStore): string | null {
  try {
    return execFileSync('git', ['--git-dir', store.bareDir, 'show', 'refs/worklog/data:.worklog/worklog-data.jsonl'], {
      encoding: 'utf-8',
      env: fixtureGitEnv(),
    });
  } catch {
    return null;
  }
}

/**
 * Release every held push, kill any CLI child still running, let released
 * shims finish their delegated push, then delete the fixture root.
 *
 * Always release held pushes via {@link releasePush} before asserting so a
 * failing assertion cannot leave a shim waiting on its gate (the shim's own
 * hold loop is time-bounded as a backstop). Pids recorded in the event log are
 * deliberately NOT signalled: a finished shim's pid could already belong to an
 * unrelated process by cleanup time.
 */
export async function cleanupPushHarness(harness: PushHarness, running: RunningWl[] = []): Promise<void> {
  for (const store of harness.stores) {
    releasePush(harness, store.id);
  }
  for (const run of running) {
    if (run.child.exitCode === null && run.child.signalCode === null) {
      run.child.kill('SIGKILL');
    }
  }
  await Promise.allSettled(running.map((run) => run.done));
  // Released shims must finish their delegated push before the root is gone.
  await delay(100);
  fs.rmSync(harness.root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}
