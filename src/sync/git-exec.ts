/**
 * src/sync/git-exec.ts — git subprocess plumbing for the sync module.
 *
 * Concern: how sync invokes git — the sanitised child environment (GIT_DIR /
 * GIT_WORK_TREE / GIT_INDEX_FILE cleared so `wl sync` spawned from a hook
 * cannot redirect commands to the caller's worktree), the tracked exec
 * wrappers and the unbounded stdout capture for large JSONL blobs.
 *
 * Moved verbatim from `src/sync.ts` (WL-0MVP9PCOU004L8HN, child 2 of 6 of the
 * WL-0MVGKGMU400631VZ `src/sync.ts` decomposition). These helpers were
 * module-local in the barrel; they are exported from here for internal use
 * only and are NOT added to the `src/sync.ts` public surface.
 */

import * as childProcess from 'child_process';
import { contextExec, killProcessGroup, type TrackedExecResult } from '../process-lifecycle.js';
import { loadConfigRelaxed, resolveSyncFetchTimeoutMs } from '../config.js';

/**
 * Git exports GIT_DIR (and GIT_WORK_TREE / GIT_INDEX_FILE) when it invokes
 * hooks, and `wl sync` spawned from a hook inherits them. A leaked GIT_DIR
 * redirects `git -C <path> ...` commands to the CALLER's worktree (its
 * index/HEAD/refs) instead of the repository named on the command line —
 * which produced destructive "Sync work items and comments" commits on
 * worktree branches (WL-0MS99Y6R40028Q9G). Every git command in this module
 * therefore runs with those variables cleared, matching git's own behavior
 * of unsetting them for hook child processes.
 */
export function sanitizeGitEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const clean = { ...env };
  delete clean.GIT_DIR;
  delete clean.GIT_WORK_TREE;
  delete clean.GIT_INDEX_FILE;
  return clean;
}

export async function gitExecAsync(
  command: string,
  options?: { cwd?: string }
): Promise<TrackedExecResult> {
  return contextExec(command, { ...options, env: sanitizeGitEnv(process.env) });
}

export const execAsync = gitExecAsync;

/** Default grace between SIGTERM and SIGKILL when a fetch bound expires. */
export const DEFAULT_FETCH_KILL_GRACE_MS = 5_000;

/**
 * Config/env knob pair named in a {@link GitTimeoutError} diagnostic.
 *
 * A bounded command may be governed by a different knob than the fetch bound
 * (the push bound, WL-0MXI98ZQY000D5VK), so the label is a parameter rather
 * than a hard-coded string.
 */
export interface GitTimeoutKnob {
  /** Config field name, e.g. `syncPushTimeoutMs`. */
  configKey: string;
  /** Environment variable name, e.g. `WL_SYNC_PUSH_TIMEOUT_MS`. */
  envVar: string;
}

/** Knob named when a caller does not supply one — the fetch bound. */
export const DEFAULT_GIT_TIMEOUT_KNOB: GitTimeoutKnob = {
  configKey: 'syncFetchTimeoutMs',
  envVar: 'WL_SYNC_FETCH_TIMEOUT_MS',
};

/**
 * Default ceiling on retained stderr when chunks are streamed to a progress
 * sink (WL-0MXI991F8009E53E AC3): git's `--progress` output is chatty, so only
 * the tail is kept for the failure/timeout diagnostic instead of accumulating
 * the whole transfer's progress meter.
 */
export const DEFAULT_MAX_BUFFERED_STDERR_CHARS = 64 * 1024;

/** Options for {@link boundedGitExecAsync}. */
export interface BoundedGitExecOptions {
  cwd?: string;
  /** Wall-clock bound in ms. Defaults to the resolved `syncFetchTimeoutMs`. */
  timeoutMs?: number;
  /** Grace between SIGTERM and SIGKILL in ms (default 5000). */
  graceMs?: number;
  /** Knob pair named in the timeout diagnostic (default: the fetch knob). */
  knob?: GitTimeoutKnob;
  /**
   * Stream each stderr chunk to this sink as it arrives (e.g. git's
   * `--progress` transfer meter, which belongs on the operator's stderr).
   * Supplying it also bounds the retained stderr buffer to
   * {@link maxBufferedStderrChars} so a chatty stream is never accumulated
   * indefinitely (WL-0MXI991F8009E53E).
   */
  onStderrData?: (chunk: string) => void;
  /**
   * Ceiling on retained stderr (tail kept) when `onStderrData` is supplied.
   * Defaults to {@link DEFAULT_MAX_BUFFERED_STDERR_CHARS}; ignored otherwise.
   */
  maxBufferedStderrChars?: number;
}

/**
 * Raised when a bounded git command exceeds its wall-clock bound.
 *
 * The message names the exact command, the timeout used and the config knobs
 * so the CLI diagnostic is actionable (WL-0MXB2H10H006BYTQ AC3). It is a
 * distinct class so callers such as `fetchTargetRef` can rethrow it unchanged
 * instead of swallowing it as a generic fetch failure.
 */
export class GitTimeoutError extends Error {
  readonly command: string;
  readonly timeoutMs: number;
  readonly stdout: string;
  readonly stderr: string;

  constructor(
    command: string,
    timeoutMs: number,
    output?: { stdout?: string; stderr?: string },
    knob: GitTimeoutKnob = DEFAULT_GIT_TIMEOUT_KNOB
  ) {
    super(
      `${command} timed out after ${timeoutMs} ms ` +
        `(${knob.configKey} / ${knob.envVar})`
    );
    this.name = 'GitTimeoutError';
    this.command = command;
    this.timeoutMs = timeoutMs;
    this.stdout = output?.stdout ?? '';
    this.stderr = output?.stderr ?? '';
  }
}

/**
 * Terminate a spawned process tree.
 *
 * On POSIX the child was spawned detached, so it leads its own process group;
 * a negative-PID signal reaches every descendant (the shell and the git
 * process it launched). On Windows there are no POSIX groups, so
 * `taskkill /T /F` walks and kills the tree instead. Best-effort: a process
 * that is already gone makes the kill a no-op.
 */
function terminateProcessTree(pid: number, signal: 'SIGTERM' | 'SIGKILL'): void {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      childProcess.spawnSync(
        'taskkill',
        ['/PID', String(pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])],
        { stdio: 'ignore', windowsHide: true }
      );
    } catch {
      // Best-effort: the process may already have exited.
    }
    return;
  }
  killProcessGroup(pid, signal);
}

/**
 * Execute a git command under a wall-clock bound, killing the whole process
 * tree if the bound expires (WL-0MXB2H10H006BYTQ).
 *
 * Intended for the blocking network calls that can stall indefinitely
 * (`git fetch`, `git ls-remote`), never for local fast calls such as
 * `rev-parse`, `show-ref` or `show`. On expiry the tree is sent SIGTERM, then
 * SIGKILL after a short grace period, so no orphaned `git fetch` survives to
 * hold `.git/FETCH_HEAD.lock`.
 *
 * The bound is a stall bound, not a throughput ceiling: a slow but progressing
 * command that finishes within the bound resolves normally.
 */
export async function boundedGitExecAsync(
  command: string,
  options: BoundedGitExecOptions = {}
): Promise<TrackedExecResult> {
  const timeoutMs = options.timeoutMs ?? resolveSyncFetchTimeoutMs(loadConfigRelaxed());
  const graceMs = options.graceMs ?? DEFAULT_FETCH_KILL_GRACE_MS;
  const knob = options.knob ?? DEFAULT_GIT_TIMEOUT_KNOB;
  const childEnv = sanitizeGitEnv(process.env);
  const isWindows = process.platform === 'win32';
  const onStderrData = options.onStderrData;
  const maxBufferedStderrChars = onStderrData
    ? options.maxBufferedStderrChars ?? DEFAULT_MAX_BUFFERED_STDERR_CHARS
    : Infinity;

  return await new Promise<TrackedExecResult>((resolve, reject) => {
    const child = childProcess.spawn(command, [], {
      cwd: options.cwd,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: true,
      // POSIX: lead a new process group so the whole tree can be signalled.
      detached: !isWindows,
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let wallClockTimer: ReturnType<typeof setTimeout> | undefined;
    let graceTimer: ReturnType<typeof setTimeout> | undefined;
    let hardStopTimer: ReturnType<typeof setTimeout> | undefined;

    const clearTimers = (): void => {
      if (wallClockTimer) clearTimeout(wallClockTimer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardStopTimer) clearTimeout(hardStopTimer);
    };

    const settle = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      fn();
    };

    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (onStderrData) {
        try {
          onStderrData(chunk);
        } catch {
          // A broken progress sink (EPIPE) must never abort the command.
        }
      }
      stderr += chunk;
      if (stderr.length > maxBufferedStderrChars) {
        // Keep the tail: the actionable part of a diagnostic is the end.
        stderr = stderr.slice(-maxBufferedStderrChars);
      }
    });

    const timeoutError = (): GitTimeoutError =>
      new GitTimeoutError(command, timeoutMs, { stdout, stderr }, knob);

    wallClockTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      // Ask the whole tree to stop, then force it after the grace period.
      terminateProcessTree(child.pid ?? 0, 'SIGTERM');
      graceTimer = setTimeout(() => {
        if (settled) return;
        terminateProcessTree(child.pid ?? 0, 'SIGKILL');
        // Guarantee a bounded return even if `close` never fires because a
        // surviving descendant still holds the stdio pipes.
        hardStopTimer = setTimeout(() => {
          settle(() => reject(timeoutError()));
        }, 1_000);
      }, graceMs);
    }, timeoutMs);

    child.on('error', (error: Error) => {
      settle(() => reject(error));
    });

    child.on('close', (code: number | null) => {
      if (timedOut) {
        settle(() => reject(timeoutError()));
        return;
      }
      if (code === 0) {
        settle(() => resolve({ stdout, stderr, exitCode: 0 }));
        return;
      }
      settle(() => {
        const error = new Error(
          `Command failed with exit code ${code}: ${command}\n${stderr}`
        ) as Error & { stdout: string; stderr: string; code: number | null };
        error.stdout = stdout;
        error.stderr = stderr;
        error.code = code;
        reject(error);
      });
    });
  });
}

// git show of large JSONL can exceed Node's exec() maxBuffer.
// Use spawn to stream the output when reading remote content.
export async function execGitCaptureStdout(args: string[], options?: { cwd?: string }): Promise<string> {
  return await new Promise((resolve, reject) => {
    // On Windows, shell: true is required so spawn can resolve .cmd/.bat
    // wrappers. Pass args as a single command string to avoid the
    // DEP0190 deprecation warning about unescaped args with shell=true.
    const useShell = process.platform === 'win32';
    const childEnv = sanitizeGitEnv(process.env);
    const child = useShell
      ? childProcess.spawn(`git ${args.map(a => escapeShellArg(a)).join(' ')}`, [], {
          cwd: options?.cwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
          shell: true,
        })
      : childProcess.spawn('git', args, {
          cwd: options?.cwd,
          env: childEnv,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      out += chunk;
    });
    child.stderr.on('data', (chunk) => {
      err += chunk;
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve(out);
      reject(new Error(err.trim() || `git ${args.join(' ')} failed with code ${code}`));
    });
  });
}

/**
 * Escape a string for safe use in shell commands
 */
export function escapeShellArg(arg: string): string {
  if (process.platform === 'win32') {
    // Windows cmd.exe uses double quotes; escape internal double quotes
    return '"' + arg.replace(/"/g, '\\"') + '"';
  }
  // Unix: use single quotes and escape any single quotes within the string
  return "'" + arg.replace(/'/g, "'\\''") + "'";
}
