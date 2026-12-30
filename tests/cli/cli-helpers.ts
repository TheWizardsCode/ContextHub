import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { fileURLToPath } from 'url';
import { cleanupTempDir, createTempDir } from '../test-utils.js';
import { exportToJsonl } from '../../src/jsonl.js';
import type { WorkItem, Comment, WorkItemPriority, WorkItemStatus } from '../../src/types.js';
import { runInProcess } from './cli-inproc.js';
import { rewriteCliCommandToBundle } from './cli-bundle.js';
import { STORE_POINTER_ENV_VARS } from './store-pointer-env.js';

// ── Process lifecycle tracking ──────────────────────────────────────────
// Track spawned child process PIDs so they can be cleaned up on shutdown.
// Disable tracking per-invocation by setting WORKLOG_MOCK_PROCESS_TRACKING=0.

/** Set of tracked child process PIDs */
export const pidTrackingSet: Set<number> = new Set();

/**
 * Kill a PID and all its descendants (process tree).
 *
 * On POSIX systems children spawned via `child_process.spawn`/`exec` with a
 * shell share the shell's process group. Killing the shell PID alone leaves
 * the actual command (e.g. `tsx src/cli.ts --json create`) and its own
 * children (e.g. the node CLI process) orphaned with ppid=1 — exactly the
 * leak seen in WL-0MSB447TJ000R3N8. We therefore kill the process group
 * (`-pid`) first, which terminates every member of the tree, and fall back
 * to a plain PID kill when no process group exists.
 */
export function killProcessTree(pid: number, signal: NodeJS.Signals = 'SIGTERM'): void {
  // Kill the whole process group (shell + command + grandchildren).
  try {
    process.kill(-pid, signal);
    return;
  } catch {
    // EPERM/ESRCH: no process group or already dead — fall through.
  }
  // Fallback: kill just the PID.
  try {
    process.kill(pid, signal);
  } catch {
    // Process may already have exited; ignore.
  }
}

/**
 * Send SIGTERM to all tracked process trees and clear the tracking set.
 * Safe to call multiple times; already-exited PIDs are silently ignored.
 */
export function killTrackedProcesses(): void {
  for (const pid of pidTrackingSet) {
    killProcessTree(pid, 'SIGTERM');
  }
  pidTrackingSet.clear();
}

// ── Signal handlers for graceful shutdown ───────────────────────────────
// Install handlers once at module load time so that test infrastructure
// cleans up orphaned mock processes on premature exit (SIGTERM, SIGINT,
// SIGHUP) or normal process termination (beforeExit).

let _signalHandlersInstalled = false;
function _installSignalHandlers(): void {
  if (_signalHandlersInstalled) return;
  _signalHandlersInstalled = true;

  const cleanup = () => {
    if (pidTrackingSet.size > 0) {
      killTrackedProcesses();
    }
  };

  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
  process.on('SIGHUP', cleanup);
  process.on('beforeExit', cleanup);
}

_installSignalHandlers();

/**
 * Track a child process PID unless tracking is disabled for this invocation
 * via process.env.WORKLOG_MOCK_PROCESS_TRACKING=0.
 *
 * `spawn()` returns before the fork completes, so `proc.pid` is routinely
 * `undefined` at call time; it may also never appear (a failed fork, e.g.
 * EAGAIN under host contention). Registration therefore happens on the
 * child's `spawn` event when the PID is not known yet — a deferred
 * registration is never silently dropped — and the exit-removal handler is
 * attached to the spawned process so a registered PID is always released.
 * A child that errors/exits before spawning is simply never registered.
 */
function _trackChild(proc: childProcess.ChildProcess): void {
  const trackingDisabled = process.env.WORKLOG_MOCK_PROCESS_TRACKING === '0';
  if (trackingDisabled) return;

  const register = (): void => {
    const pid = proc.pid;
    if (typeof pid !== 'number') return;
    pidTrackingSet.add(pid);
    // Remove from tracking set when the process exits
    proc.on('exit', () => {
      pidTrackingSet.delete(pid);
    });
  };

  if (typeof proc.pid === 'number') {
    register();
    return;
  }

  proc.once('spawn', register);
}

/**
 * Wrapper around child_process.exec that tracks the child PID and injects
 * the test-local mock-bin directory into PATH.
 *
 * Spawns with `detached: true` (POSIX) so the child gets its own process
 * group — this is what allows `killProcessTree` to kill the whole tree
 * (shell + command + grandchildren) instead of orphaning descendants
 * (WL-0MSB447TJ000R3N8).
 */
function _execTracked(
  command: string,
  options?: childProcess.ExecOptions & { timeout?: number }
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const timeoutMs = options?.timeout ?? 30000;
    const child = childProcess.spawn(command, {
      shell: true,
      cwd: options?.cwd,
      env: options?.env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    _trackChild(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid, 'SIGKILL');
    }, timeoutMs);

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });

    const settle = () => {
      clearTimeout(timeoutId);
      if (timedOut) {
        const err: any = new Error(`Command timed out after ${timeoutMs}ms: ${command}`);
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
        return;
      }
      resolve({ stdout, stderr });
    };

    child.on('error', (err) => {
      clearTimeout(timeoutId);
      reject(err);
    });
    child.on('close', (code) => {
      if (code === 0) {
        settle();
      } else {
        clearTimeout(timeoutId);
        const err: any = new Error(`Command failed with exit code ${code ?? 'null'}: ${command}`);
        err.stdout = stdout;
        err.stderr = stderr;
        err.code = code;
        reject(err);
      }
    });
  });
}

// Wrapper around child_process.exec that injects a test-local mock `git`
// binary found at `tests/cli/mock-bin` by prefixing PATH. This allows tests
// to run fast without invoking the real `git` executable while preserving
// the same `exec` behaviour (returns { stdout, stderr }).
//
// Test isolation: every worklog store-pointer variable
// (`STORE_POINTER_ENV_VARS`, mirroring `skill/shared/store_pointer_env.py`) is
// scrubbed from the environment handed to the CLI on both execution paths (see
// WL-0MXPCY8XU005ELFX / WL-0MXRPB56O005N6R3 inside the function), so a store
// pointer exported by an invoking agent session can never redirect
// test-spawned commands from the test's temp directory into the real store. Use
// `--worklog-dir` explicitly (flag wins) or `execWithInput` with an explicit
// `options.env` to target another store.
/** Options accepted by `execAsync()`: exec options plus store-sandbox controls. */
export interface ExecAsyncOptions extends childProcess.ExecOptions {
  timeout?: number;
  /** Explicit fixture store (equivalent to `--worklog-dir <path>`). */
  worklogDir?: string;
  /** `false` opts out of the default sandbox (audited by the static guard). */
  sandbox?: boolean | string;
}

/** Resolve an exec option `cwd` (string or file URL) to a path. */
function execOptionCwd(cwd: childProcess.ExecOptions['cwd']): string | undefined {
  if (cwd === undefined) return undefined;
  if (typeof cwd === 'string') return cwd;
  try {
    return fileURLToPath(cwd);
  } catch {
    return String(cwd);
  }
}

export async function execAsync(command: string, options?: ExecAsyncOptions): Promise<{ stdout: string; stderr: string }> {
  const env = { ...process.env } as Record<string, string | undefined>;
  // WL-0MXPCY8XU005ELFX / WL-0MXRPB56O005N6R3: scrub every store pointer from
  // the environment the test harness hands to the CLI. Driven agent sessions
  // export WL_WORKLOG_DIR to point `wl` at the real store; because the CLI
  // precedence is flag > env > cwd (src/worklog-paths.ts), an inherited value
  // would redirect test-spawned create/next from the test's temp directory into
  // the real store (the 2026-12-17 incident, WL-0MXRPAUFW008TVN0). Scrub both
  // execution paths below (subprocess env copy here, and process.env around the
  // in-process runInProcess call). Tests that need a specific store pass
  // --worklog-dir explicitly (flag wins) or use execWithInput with an explicit
  // options.env.
  //
  // Scoped to STORE_POINTER_ENV_VARS only; other env-sensitive variables
  // (e.g. WL_STATE_MAX_FILES/WL_STATE_TTL_MS in src/read-cache.ts) are
  // intentionally left alone until a leak is observed for them.
  for (const name of STORE_POINTER_ENV_VARS) {
    delete env[name];
  }
  try {
    const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
    const mockBin = path.join(projectRoot, 'tests', 'cli', 'mock-bin');
    if (fs.existsSync(mockBin)) {
      env.PATH = `${mockBin}:${env.PATH || ''}`;
    }
  } catch (e) {
    // ignore; fall back to process.env
  }

  const execOptions = { ...(options || {}), env } as childProcess.ExecOptions;
  // If the command invokes the local CLI via `tsx <cliPath>` run it in-process
  const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const cliPath = path.join(projectRoot, 'src', 'cli.ts');
  const isLocalCli = command.trim().startsWith('tsx') && command.includes(cliPath);
  // Detect the `init` subcommand as a standalone argument token, NOT as a
  // substring of the whole command: worktree paths often contain "init"
  // (e.g. wl-WL-...-align-wl-init-with-...-d), which previously made the
  // naive /\binit\b/ test classify every CLI invocation in such a worktree
  // as `init` and spawn a subprocess instead of running in-process. Removing
  // the cliPath first isolates the argument list.
  const isInitCommand = /(^|\s)init(\s|$)/.test(command.replace(cliPath, ''));
  if (isLocalCli) {
    // Avoid in-process for init to preserve interactive behavior in tests.
    //
    // `init` must stay a real subprocess (it prompts on stdin, installs
    // templates and shells out), but it does not need *tsx*: rewrite the
    // `tsx <src>/cli.ts` prefix to the pre-compiled bundle from
    // cli-bundle.ts (identical entry, identical command graph, ~5× cheaper
    // per spawn). The rest of the command line — including any shell quoting
    // the caller relies on — is passed through untouched.
    if (isInitCommand) {
      const runnable = rewriteCliCommandToBundle(command, {
        cwd: execOptionCwd(options?.cwd),
        cwdIsExplicit: options?.cwd !== undefined,
        worklogDir: options?.worklogDir,
        sandbox: options?.sandbox,
      });
      const result = await _execTracked(runnable, execOptions as any);
      return result;
    }
    const originalCwd = process.cwd();
    // runInProcess re-applies the env override per invocation
    // (applyWorklogDirOverrideFromArgv reads process.env), so the leak must
    // also be scrubbed from process.env around the in-process call — and
    // restored afterwards so the caller's environment is untouched.
    const originalStorePointers: Record<string, string | undefined> = {};
    for (const name of STORE_POINTER_ENV_VARS) {
      originalStorePointers[name] = process.env[name];
      delete process.env[name];
    }
    try {
      if (options?.cwd) process.chdir(options.cwd as string);
      const res = await runInProcess(command, options?.timeout ?? 25000, {
        cwd: execOptionCwd(options?.cwd),
        cwdIsExplicit: options?.cwd !== undefined,
        worklogDir: options?.worklogDir,
        sandbox: options?.sandbox,
      });
      if (res.exitCode && res.exitCode !== 0) {
        const error: any = new Error(`Command failed: ${command}`);
        error.stdout = res.stdout ?? '';
        error.stderr = res.stderr ?? '';
        error.exitCode = res.exitCode;
        // Re-throw so callers can handle CLI errors; do NOT fall back to spawning
        throw error;
      }
      return { stdout: res.stdout ?? '', stderr: res.stderr ?? '' };
    } finally {
      for (const name of STORE_POINTER_ENV_VARS) {
        const previous = originalStorePointers[name];
        if (previous === undefined) delete process.env[name];
        else process.env[name] = previous;
      }
      try { process.chdir(originalCwd); } catch (_) {}
    }
  }

  // reuse promisified exec for other commands
  return await _execTracked(command, execOptions as any);
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, '../..');

export const cliPath = path.join(projectRoot, 'src', 'cli.ts');

export async function execWithInput(
  command: string,
  input: string,
  options?: childProcess.ExecOptions & { worklogDir?: string; sandbox?: boolean | string }
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return await new Promise((resolve, reject) => {
    // Ensure the mocked PATH is passed to spawned children so tests that use
    // spawn (with shell) pick up the tests/cli/mock-bin git mock as well.
    // An explicit `options.env` is the caller's own environment and is honoured
    // (the documented escape hatch for deliberately targeting another store);
    // the ambient process.env is scrubbed of every store pointer first
    // (WL-0MXRPB56O005N6R3), so a pointer exported by the invoking agent session
    // cannot redirect a spawned fixture into the live store.
    let env: Record<string, string | undefined>;
    if (options?.env) {
      env = { ...options.env } as Record<string, string | undefined>;
    } else {
      env = { ...process.env } as Record<string, string | undefined>;
      for (const name of STORE_POINTER_ENV_VARS) {
        delete env[name];
      }
    }
    try {
      const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
      const mockBin = path.join(projectRoot, 'tests', 'cli', 'mock-bin');
      if (fs.existsSync(mockBin)) {
        env.PATH = `${mockBin}${path.delimiter}${env.PATH || ''}`;
      }
    } catch (e) {
      // ignore
    }

    // An explicit options.env is the caller's own escape hatch for targeting a
    // specific store; an explicit store pointer there counts as a declared
    // sandbox and is pinned with the same --worklog-dir value (flag > env).
    let envDeclaredWorklogDir: string | undefined;
    if (options?.env) {
      for (const name of STORE_POINTER_ENV_VARS) {
        const value = options.env[name];
        if (typeof value === 'string' && value.trim() !== '') {
          envDeclaredWorklogDir = value.trim();
          break;
        }
      }
    }
    const child = childProcess.spawn(
      rewriteCliCommandToBundle(command, {
        cwd: execOptionCwd(options?.cwd),
        cwdIsExplicit: options?.cwd !== undefined,
        worklogDir: options?.worklogDir ?? envDeclaredWorklogDir,
        sandbox: options?.sandbox,
      }),
      {
        shell: true,
        cwd: options?.cwd,
        env,
        detached: process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe']
      }
    );
    _trackChild(child);

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timeoutMs = options?.timeout ?? 30000;
    const timeoutId = setTimeout(() => {
      timedOut = true;
      if (child.pid) killProcessTree(child.pid, 'SIGKILL');
    }, timeoutMs);

    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');

    child.stdout.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timeoutId);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timeoutId);
      if (timedOut) {
        reject(new Error(`Command timed out after ${timeoutMs}ms: ${command}`));
        return;
      }
      resolve({ stdout, stderr, exitCode: code });
    });

    if (input) {
      child.stdin.write(input);
    }
    child.stdin.end();
  });
}

export function enterTempDir(): { tempDir: string; originalCwd: string } {
  const tempDir = createTempDir();
  const originalCwd = process.cwd();
  process.chdir(tempDir);
  return { tempDir, originalCwd };
}

export function leaveTempDir(state: { tempDir: string; originalCwd: string }): void {
  process.chdir(state.originalCwd);
  cleanupTempDir(state.tempDir);
}

// ── Stale wl process cleanup (WL-0MSB447TJ000R3N8) ───────────────────

/**
 * Kill any stale `wl`/`worklog` CLI processes whose command line matches a
 * substring (e.g. a test worktree slug like `init-pre-push-guards`).
 *
 * Test-spawned `wl create` processes can outlive the test worker when the
 * worker is killed with SIGKILL (vitest timeout / worktree cleanup): the
 * `tsx`/`node` grandchildren are reparented to init (ppid=1) with a deleted
 * cwd and hang forever. This helper provides a belt-and-suspenders sweep for
 * CI teardown and for manual cleanup of known test worktrees.
 *
 * @param match - Substring to match against the process command line.
 * @param signal - Signal to send (default SIGKILL — hung processes may not
 *                 handle SIGTERM; the CLI is stateless so SIGKILL is safe).
 * @returns The number of processes killed.
 */
export function killStaleWlProcesses(match: string, signal: NodeJS.Signals = 'SIGKILL'): number {
  const { execFileSync } = childProcess;
  let killed = 0;
  let stdout = '';
  try {
    stdout = execFileSync('pgrep', ['-f', `wl.*${match}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return 0; // no matches (pgrep exits 1) or pgrep unavailable
  }
  for (const line of stdout.split(/\n/)) {
    const pid = Number(line.trim());
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) continue;
    try {
      killProcessTree(pid, signal);
      killed += 1;
    } catch {
      // already dead / no permission
    }
  }
  return killed;
}

export function writeConfig(dir: string, projectName: string = 'Test Project', prefix: string = 'TEST'): void {
  fs.mkdirSync(path.join(dir, '.worklog'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, '.worklog', 'config.yaml'),
    [
      `projectName: ${projectName}`,
      `prefix: ${prefix}`,
      'statuses:',
      '  - value: open',
      '    label: Open',
      '  - value: in-progress',
      '    label: In Progress',
      '  - value: blocked',
      '    label: Blocked',
      '  - value: completed',
      '    label: Completed',
      '  - value: deleted',
      '    label: Deleted',
      'stages:',
      '  - value: ""',
      '    label: Undefined',
      '  - value: idea',
      '    label: Idea',
      '  - value: prd_complete',
      '    label: PRD Complete',
      '  - value: plan_complete',
      '    label: Plan Complete',
      '  - value: in_progress',
      '    label: In Progress',
      '  - value: in_review',
      '    label: In Review',
      '  - value: done',
      '    label: Done',
      'statusStageCompatibility:',
      '  open: ["", idea, prd_complete, plan_complete, in_progress]',
      '  in-progress: [in_progress]',
      '  blocked: ["", idea, prd_complete, plan_complete, in_progress]',
      '  completed: [in_review, done]',
      '  deleted: [""]'
    ].join('\n'),
    'utf-8'
  );
}

export function writeInitSemaphore(
  dir: string,
  version: string = undefined as unknown as string,
  initializedAt: string = '2024-01-23T12:00:00.000Z'
): void {
  fs.mkdirSync(path.join(dir, '.worklog'), { recursive: true });
  const v = version ?? getPackageVersion();
  fs.writeFileSync(
    path.join(dir, '.worklog', 'initialized'),
    JSON.stringify({ version: v, initializedAt }),
    'utf-8'
  );
}

/**
 * Read the package.json version from the project root so tests use the
 * same single source of truth as the application.
 */
export function getPackageVersion(): string {
  try {
    const pkgPath = path.join(projectRoot, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf-8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

export function seedWorkItems(
  dir: string,
  items: Array<{
    id?: string;
    title: string;
    description?: string;
    status?: WorkItemStatus;
    priority?: WorkItemPriority;
    parentId?: string | null;
    tags?: string[];
    assignee?: string;
    stage?: string;
    githubIssueNumber?: number;
    githubIssueId?: number;
    githubIssueUpdatedAt?: string;
    /** Explicit audit-gap waiver (WL-0MUBVH9FV0027COG). */
    auditWaiver?: { reason: string; author: string; waivedAt: string } | null;
    /** Earliest start instant (ISO-8601); omitted = the item's `createdAt`. */
    startOn?: string;
    audit?: {
      time: string;
      author: string;
      text: string;
    };
  }>,
  comments: Comment[] = [],
  auditResults?: Array<{ workItemId: string; readyToClose: boolean; auditedAt: string; summary?: string | null; rawOutput?: string | null; author?: string | null }>
): WorkItem[] {
  const now = new Date().toISOString();
  const seeded = items.map((item, index) => ({
    id: item.id ?? `TEST-${index + 1}`,
    title: item.title,
    description: item.description ?? '',
    status: item.status ?? 'open',
    priority: item.priority ?? 'medium',
    sortIndex: 0,
    parentId: item.parentId ?? null,
    createdAt: now,
    updatedAt: now,
    tags: item.tags ?? [],
    assignee: item.assignee ?? '',
    stage: item.stage ?? '',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
      risk: '' as const,
      effort: '' as const,
      githubIssueNumber: item.githubIssueNumber,
      githubIssueId: item.githubIssueId,
      githubIssueUpdatedAt: item.githubIssueUpdatedAt,
      auditWaiver: item.auditWaiver ?? null,
      // A seeded `startOn` is written verbatim; an omitted one is back-filled
      // with `createdAt` on import (WL-0MWMGEPY2004EDZ8).
      startOn: item.startOn,
      audit: item.audit,
    }));

  const dataPath = path.join(dir, '.worklog', 'worklog-data.jsonl');
  exportToJsonl(seeded, comments, dataPath, [], auditResults || []);
  return seeded;
}

// ── Seeded worklog fixture (consolidated-read slice) ─────────────────

/** Options for {@link seedWorklistFixture}. */
export interface WorklistFixtureOptions {
  /** Work-item id prefix (default `FIX`). */
  prefix?: string;
  /** projectName written to the fixture config (default `Worklist Fixture`). */
  projectName?: string;
}

/** Stable ids of the seed mix produced by {@link seedWorklistFixture}. */
export interface WorklistFixtureIds {
  /** Root with priority critical, status open. */
  criticalRoot: string;
  /** Child item under {@link criticalRoot} (exercises `--root-only`). */
  criticalChild: string;
  /** Root completed / in_review (audited). */
  reviewCompleted: string;
  /** Root in-progress / in_review. */
  reviewInProgress: string;
  /** Root with status blocked. */
  blockedRoot: string;
  /** Root open with priority low/non-critical. */
  openNonCritical: string;
  /** Item that carries a stored audit result. */
  audited: string;
}

/**
 * The seeded worklog + the stable ids of its items.
 */
export interface WorklistFixture {
  /** The worklog directory that was seeded (`.worklog/` inside it). */
  dir: string;
  /** The seeded items, exactly as persisted (see {@link seedWorkItems}). */
  items: WorkItem[];
  /** Stable ids of the seed mix (derived from the prefix). */
  ids: WorklistFixtureIds;
}

/**
 * Reusable seeded-worklog fixture for the new CLI and herdr tests
 * (WL-0MVI0HH740065Z2T). Seeds the subset mix the consolidated `wl worklist`
 * read must expose — root and child items spanning critical / in_review
 * (completed + in-progress) / blocked / in-progress / open non-critical —
 * with at least one stored audit result, so `--root-only` filters are
 * provably exercised and the review-queue/audit fields can be asserted.
 *
 * The fixture is fully self-contained: it writes config + init semaphore +
 * item data, so a fresh test can open it with `wl list`/`show` or the fetcher
 * immediately after seeding.
 */
export function seedWorklistFixture(dir: string, options: WorklistFixtureOptions = {}): WorklistFixture {
  const prefix = options.prefix ?? 'FIX';
  const projectName = options.projectName ?? 'Worklist Fixture';
  const id = (suffix: string): string => `${prefix}-${suffix}`;

  writeConfig(dir, projectName, prefix);
  writeInitSemaphore(dir);

  const auditedAt = new Date().toISOString();
  const items = seedWorkItems(
    dir,
    [
      { id: id('CRITICAL-ROOT'), title: 'Critical open root', status: 'open', priority: 'critical' },
      {
        id: id('CRITICAL-CHILD'),
        title: 'Child under the critical root',
        status: 'open',
        priority: 'high',
        parentId: id('CRITICAL-ROOT'),
      },
      { id: id('REVIEW-COMPLETED'), title: 'Completed root awaiting review', status: 'completed', stage: 'in_review', priority: 'medium' },
      { id: id('REVIEW-IN-PROGRESS'), title: 'In-progress root re-worked in review', status: 'in-progress', stage: 'in_review', priority: 'high' },
      { id: id('BLOCKED-ROOT'), title: 'Blocked root', status: 'blocked', priority: 'high' },
      { id: id('OPEN-ROOT'), title: 'Open non-critical root', status: 'open', priority: 'low' },
    ],
    [],
    [
      {
        workItemId: id('REVIEW-COMPLETED'),
        readyToClose: true,
        auditedAt,
        summary: 'ready to close',
        author: 'producer',
      },
    ],
  );

  return {
    dir,
    items,
    ids: {
      criticalRoot: id('CRITICAL-ROOT'),
      criticalChild: id('CRITICAL-CHILD'),
      reviewCompleted: id('REVIEW-COMPLETED'),
      reviewInProgress: id('REVIEW-IN-PROGRESS'),
      blockedRoot: id('BLOCKED-ROOT'),
      openNonCritical: id('OPEN-ROOT'),
      audited: id('REVIEW-COMPLETED'),
    },
  };
}
