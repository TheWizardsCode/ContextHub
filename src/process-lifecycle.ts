/**
 * src/process-lifecycle.ts — Process Lifecycle Management
 *
 * Singleton module that tracks spawned PIDs against worktree paths and
 * provides cleanup functions to kill tracked processes, using POSIX
 * process groups where supported.
 *
 * Watchdog contract (WL-0MXIGSMRQ003C8UU):
 * - Tracked exec children are spawned **detached** on POSIX (`detached: true`,
 *   matching `boundedGitExecAsync`), so each child leads its own process group
 *   and a negative-PID signal reaches the shell, git, ssh and pack-objects
 *   descendants together. Windows has no POSIX groups and degrades to
 *   `taskkill /T` (the same precedent).
 * - The tracked exec settles on `exit` with a short `close` grace, then
 *   destroys `stdout`/`stderr` and settles — a descendant that inherits and
 *   holds the stdio pipes can no longer hang the caller past the bounded wait.
 * - `startWatchdog` escalation is bounded: `SIGTERM`, then `SIGKILL` after a
 *   configurable grace (third argument, default 1 s), and a child killed by
 *   the watchdog rejects with the distinct, greppable `WatchdogKillError`.
 * - `killProcessesForWorktree` re-validates each tracked PID, verifies the
 *   tree is gone after signalling, warns naming any survivors and returns the
 *   additive `{ killed, survivors }` result so `wl cleanup-worktree` reports
 *   failure instead of unconditional success. The registry API shape and
 *   hooks contract are unchanged.
 * - The watchdog interval and escalation timers are `unref()`'d so they never
 *   hold the process open.
 *
 * All functions handle edge cases gracefully: ESRCH (already dead),
 * EPERM (no permission), missing worktrees.
 *
 * Uses only Node.js built-in modules — no npm dependencies.
 */

// ── Types ───────────────────────────────────────────────────────────

import { spawn as cpSpawn, spawnSync as cpSpawnSync } from 'child_process';

/** Metadata stored for each registered PID */
export interface ProcessMeta {
  readonly pid: number;
  readonly worktreePath: string;
  readonly registeredAt: number; // Date.now() when registered
}

/** Public read-only view of the registry */
export type ProcessRegistry = Record<string, number[]>;

// ── Module-level state (singleton) ──────────────────────────────────

/** Map: worktreePath → Set of PIDs */
const registry = new Map<string, Set<number>>();

/** Map: PID → metadata (worktree, timestamp) */
const pidMeta = new Map<number, ProcessMeta>();

/** Watchdog timer handle, null when stopped */
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

/** Interval between watchdog checks (ms) */
let watchdogCheckIntervalMs: number = 60_000; // 1 minute default check interval

/** Age threshold after which a process is considered stale (ms) */
let watchdogTimeoutMs: number = 10 * 60 * 1000; // 10 minutes default

/** Grace between the watchdog's SIGTERM and the follow-up SIGKILL. */
const DEFAULT_WATCHDOG_KILL_GRACE_MS = 1_000;
let watchdogKillGraceMs: number = DEFAULT_WATCHDOG_KILL_GRACE_MS;

/** Bounded wait after child `exit` for `close` to flush inherited pipes. */
const EXIT_SETTLE_GRACE_MS = 100;

/** Bounded verification window after a worktree kill signal. */
const KILL_VERIFY_GRACE_MS = 100;

/** Pending watchdog escalation timers (cleared on shutdown). */
const escalationTimers = new Set<ReturnType<typeof setTimeout>>();

/** Per-child callbacks so a watchdog kill settles/rejects the tracked exec. */
interface TrackedExecWatcher {
  markWatchdogKilled(): void;
  forceSettle(): void;
}
const trackedExecWatchers = new Map<number, TrackedExecWatcher>();

/** Distinct error raised when the watchdog kills a tracked child. */
export class WatchdogKillError extends Error {
  readonly pid: number;
  readonly timeoutMs: number;

  constructor(pid: number, timeoutMs: number) {
    super(
      `Watchdog killed tracked process ${pid} after it exceeded the ${timeoutMs} ms watchdog timeout (watchdog-kill)`
    );
    this.name = 'WatchdogKillError';
    this.pid = pid;
    this.timeoutMs = timeoutMs;
  }
}

/** Return true when a PID is still alive (EPERM means alive but unsignalable). */
function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    return err?.code === 'EPERM';
  }
}

/** Bounded synchronous sleep used by the kill-verification poll. */
function sleepSync(ms: number): void {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* fallback spin */ }
  }
}

function unrefTimer(timer: ReturnType<typeof setTimeout> | null | undefined): void {
  if (timer && typeof timer === 'object' && 'unref' in timer) {
    (timer as any).unref();
  }
}

// ── Validation helpers ──────────────────────────────────────────────

function validatePid(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid PID: ${pid}. Must be a positive integer.`);
  }
}

function validateWorktreePath(path: string): void {
  if (!path || path.trim().length === 0) {
    throw new Error('Worktree path must be a non-empty string.');
  }
}

// ── Public API ──────────────────────────────────────────────────────

/**
 * Register a process PID under a worktree path.
 *
 * If the same PID is already registered for the same worktree, this is a
 * no-op. The same PID can be registered under different worktrees.
 *
 * @param pid - The process ID to track
 * @param worktreePath - The worktree path to associate with this PID
 */
export function registerProcess(pid: number, worktreePath: string): void {
  validatePid(pid);
  validateWorktreePath(worktreePath);

  // If already tracked for this worktree, no-op
  if (pidMeta.has(pid)) {
    const existing = pidMeta.get(pid)!;
    if (existing.worktreePath === worktreePath) return;
    // Same PID registered for different worktree — allow it (edge case)
  }

  // Get or create the PID set for this worktree
  let pids = registry.get(worktreePath);
  if (!pids) {
    pids = new Set<number>();
    registry.set(worktreePath, pids);
  }

  pids.add(pid);

  // Store metadata
  pidMeta.set(pid, {
    pid,
    worktreePath,
    registeredAt: Date.now(),
  });
}

/**
 * Send a signal to a process and, where the platform supports it, its whole
 * process group.
 *
 * Tries `process.kill(-pid, signal)` first (process group kill on POSIX,
 * which requires the target to lead its own group — spawn it with
 * `detached: true`). If that fails with EPERM or ESRCH (no process group or
 * permission denied), falls back to `process.kill(pid, signal)` (individual
 * process kill).
 *
 * Errors from the final kill call are silently ignored — ESRCH means the
 * process is already dead, EPERM means we don't have permission. Windows has
 * no POSIX process groups; callers that need a tree kill there must use
 * `taskkill /T` instead.
 *
 * @returns true if the kill was attempted (even if the process was already dead)
 */
export function killProcessGroup(pid: number, signal: string = 'SIGTERM'): boolean {
  // Windows has no POSIX process groups: `taskkill /T` walks the tree.
  if (process.platform === 'win32') {
    try {
      const result = cpSpawnSync(
        'taskkill',
        ['/PID', String(pid), '/T', ...(signal === 'SIGKILL' ? ['/F'] : [])],
        { stdio: 'ignore', windowsHide: true }
      );
      return result.status === 0;
    } catch {
      return false;
    }
  }

  // First attempt: process group kill
  try {
    process.kill(-pid, signal as any);
    return true;
  } catch (err: any) {
    // If process group kill fails with EPERM or ESRCH, fall back to
    // individual PID kill
    if (err.code === 'EPERM' || err.code === 'ESRCH') {
      // Fall back to individual kill
      try {
        process.kill(pid, signal as any);
        return true;
      } catch (innerErr: any) {
        // Silently ignore ESRCH (already dead) and EPERM (no permission)
        if (innerErr.code !== 'ESRCH' && innerErr.code !== 'EPERM') {
          throw innerErr;
        }
        return false;
      }
    }
    // Re-throw unexpected errors
    throw err;
  }
}

/** Additive result returned by {@link killProcessesForWorktree}. */
export interface KillProcessesResult {
  /** Number of tracked PIDs that were verified gone after the signal. */
  killed: number;
  /** Tracked PIDs still alive after the bounded verification window. */
  survivors: number[];
}

/**
 * Kill all tracked PIDs for a specific worktree path.
 *
 * Each tracked PID is re-validated against the registry, signalled (process
 * group first with individual fallback), then verified with a short bounded
 * liveness poll. Anything still alive is warned about by PID and returned in
 * `survivors`; the registry entries are cleared either way to keep the old
 * `void`-era cleanup contract source-compatible.
 *
 * @param worktreePath - The worktree path whose PIDs should be killed
 * @param signal - The signal to send (default: 'SIGTERM')
 * @returns `{ killed, survivors }` — survivors is empty on a clean kill
 */
export function killProcessesForWorktree(
  worktreePath: string,
  signal: string = 'SIGTERM'
): KillProcessesResult {
  const pids = registry.get(worktreePath);
  if (!pids || pids.size === 0) return { killed: 0, survivors: [] };

  const pidList = Array.from(pids);
  const targeted: number[] = [];

  for (const pid of pidList) {
    // Re-validate: the PID must still be tracked (possibly by this worktree).
    const meta = pidMeta.get(pid);
    if (!meta || meta.worktreePath !== worktreePath) continue;
    targeted.push(pid);
    killProcessGroup(pid, signal);
  }

  // Verify the tree is gone, polling for a short bounded window so a
  // cooperative process has time to honour the signal.
  const deadline = Date.now() + KILL_VERIFY_GRACE_MS;
  let survivors = targeted.filter((pid) => isPidAlive(pid));
  while (survivors.length > 0 && Date.now() < deadline) {
    sleepSync(5);
    survivors = survivors.filter((pid) => isPidAlive(pid));
  }

  if (survivors.length > 0) {
    console.warn(
      `[process-lifecycle] Process(es) survived ${signal} for worktree ${worktreePath}: ${survivors.join(', ')}`
    );
  }

  // Clean up registry and metadata (survivors are reported, not hidden).
  registry.delete(worktreePath);
  for (const pid of pidList) {
    pidMeta.delete(pid);
  }

  return { killed: targeted.length - survivors.length, survivors };
}

/**
 * Kill all tracked PIDs across all worktrees.
 *
 * After killing, the entire registry is cleared.
 *
 * @param signal - The signal to send (default: 'SIGTERM')
 */
export function killAllTracked(signal: string = 'SIGTERM'): void {
  // Collect all PIDs to kill (iterate over a copy since we're modifying)
  const allPids = new Set<number>();
  for (const pids of registry.values()) {
    for (const pid of pids) {
      allPids.add(pid);
    }
  }

  if (allPids.size === 0) return;

  // Kill each PID
  for (const pid of allPids) {
    killProcessGroup(pid, signal);
  }

  // Clear everything
  registry.clear();
  pidMeta.clear();
}

/**
 * Get a read-only snapshot of the process registry.
 *
 * Returns an object mapping worktree paths to arrays of PIDs.
 */
export function getTrackedProcesses(): ProcessRegistry {
  const result: ProcessRegistry = {};
  for (const [worktreePath, pids] of registry.entries()) {
    result[worktreePath] = Array.from(pids);
  }
  return result;
}

/**
 * Get metadata for a specific PID.
 *
 * @returns The ProcessMeta object, or null if the PID is not tracked
 */
export function getProcessMeta(pid: number): ProcessMeta | null {
  return pidMeta.get(pid) ?? null;
}

// ── Watchdog ────────────────────────────────────────────────────────

/**
 * Start (or restart) the watchdog timer.
 *
 * The watchdog periodically checks all tracked PIDs and kills any that
 * have been running longer than `timeoutMs`. If a watchdog is already
 * running, it is stopped before starting the new one.
 *
 * Expired PIDs are sent `SIGTERM`, then `SIGKILL` after `killGraceMs` (default
 * 1 s) if the process is still alive; a tracked exec child killed by the
 * watchdog rejects with {@link WatchdogKillError}. Both the interval and the
 * escalation timers are `unref()`'d so they never hold the process open.
 *
 * @param checkIntervalMs - How often to check for stale PIDs (default: 60s)
 * @param timeoutMs - Age threshold for killing a PID (default: 10 min)
 * @param killGraceMs - Grace between SIGTERM and SIGKILL (default: 1s)
 */
export function startWatchdog(
  checkIntervalMs: number = 60_000,
  timeoutMs: number = 10 * 60 * 1000,
  killGraceMs: number = DEFAULT_WATCHDOG_KILL_GRACE_MS
): void {
  // Stop existing watchdog if running
  if (watchdogTimer !== null) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  watchdogCheckIntervalMs = checkIntervalMs;
  watchdogTimeoutMs = timeoutMs;
  watchdogKillGraceMs = killGraceMs;

  watchdogTimer = setInterval(() => {
    const now = Date.now();

    // Collect expired PIDs (iterate over a snapshot to avoid
    // modification-during-iteration issues)
    const expiredPids: number[] = [];
    for (const [pid, meta] of pidMeta.entries()) {
      if (now - meta.registeredAt >= watchdogTimeoutMs) {
        expiredPids.push(pid);
      }
    }

    // Kill expired PIDs with a bounded SIGTERM → SIGKILL escalation
    for (const pid of expiredPids) {
      // Re-check that PID is still tracked (might have been killed by
      // another path)
      if (!pidMeta.has(pid)) continue;
      const meta = pidMeta.get(pid)!;
      const watcher = trackedExecWatchers.get(pid);
      const hadWatcher = watcher !== undefined;

      watcher?.markWatchdogKilled();
      killProcessGroup(pid, 'SIGTERM');

      // Remove from registry
      pidMeta.delete(pid);
      const pids = registry.get(meta.worktreePath);
      if (pids) {
        pids.delete(pid);
        if (pids.size === 0) {
          registry.delete(meta.worktreePath);
        }
      }

      const graceTimer = setTimeout(() => {
        escalationTimers.delete(graceTimer);
        // A tracked exec that settled after SIGTERM is already gone; do not
        // risk signalling a recycled PID.
        if (hadWatcher && !trackedExecWatchers.has(pid)) return;
        if (isPidAlive(pid)) {
          killProcessGroup(pid, 'SIGKILL');
        }
        watcher?.forceSettle();
      }, watchdogKillGraceMs);
      escalationTimers.add(graceTimer);
      unrefTimer(graceTimer);
    }
  }, watchdogCheckIntervalMs);

  // Allow the process to exit even if the watchdog timer is active
  unrefTimer(watchdogTimer);
}

/**
 * Get the current watchdog check interval in milliseconds.
 */
export function getWatchdogInterval(): number {
  return watchdogCheckIntervalMs;
}

/**
 * Get the current watchdog timeout threshold in milliseconds.
 */
export function getWatchdogTimeout(): number {
  return watchdogTimeoutMs;
}

/**
 * Check whether the watchdog timer is currently running.
 */
export function isWatchdogRunning(): boolean {
  return watchdogTimer !== null;
}

/**
 * Shut down the process lifecycle module.
 *
 * - Stops the watchdog timer
 * - Clears all tracked PIDs (they are NOT killed — use killAllTracked()
 *   first if you want to kill them)
 *
 * This is intended for graceful shutdown of the module itself.
 */
export function shutdown(): void {
  // Stop watchdog
  if (watchdogTimer !== null) {
    clearInterval(watchdogTimer);
    watchdogTimer = null;
  }

  // Stop any pending SIGTERM→SIGKILL escalation timers
  for (const timer of escalationTimers) {
    clearTimeout(timer);
  }
  escalationTimers.clear();

  // Clear tracking data
  registry.clear();
  pidMeta.clear();
}

// ── Auto-registration ───────────────────────────────────────────────

/**
 * Detect whether the given directory (or CWD) is inside a git worktree
 * managed by ContextHub (i.e., under `.worklog/worktrees/`).
 *
 * @param cwd - The directory to check (default: process.cwd())
 * @returns The worktree root path if inside one, or `null` otherwise
 */
export function detectWorktreeFromCwd(cwd?: string): string | null {
  const dir = cwd ?? process.cwd();
  const idx = dir.indexOf('.worklog/worktrees/');
  if (idx === -1) return null;

  const prefix = dir.slice(0, idx);
  const rest = dir.slice(idx + '.worklog/worktrees/'.length);
  const slashIdx = rest.indexOf('/');
  const worktreeName = slashIdx === -1 ? rest : rest.slice(0, slashIdx);

  return prefix + '.worklog/worktrees/' + worktreeName;
}

/** Result of a tracked exec call */
export interface TrackedExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/**
 * Create a tracked version of `child_process.exec` (promisified) that
 * automatically registers the spawned child PID with the lifecycle module.
 *
 * The returned function has the same signature as a promisified exec:
 * `(command: string, options?: ExecOptions) => Promise<TrackedExecResult>`
 *
 * On POSIX the child is spawned detached so it leads its own process group
 * (matching `boundedGitExecAsync`), letting `killProcessGroup(-pid)` reach its
 * descendants. Settlement races `close` against `exit`: after `exit` the
 * promise gives `close` only a short grace, then destroys `stdout`/`stderr`
 * and settles on the exit result so an inherited pipe cannot hang the caller.
 *
 * @param worktreePath - The worktree path to associate spawned PIDs with.
 *                       Pass `null` to skip registration (safe default).
 * @returns A tracked exec function
 */
export function createTrackedExec(
  worktreePath: string | null
): (command: string, options?: any) => Promise<TrackedExecResult> {
  return function trackedExec(
    command: string,
    options?: any
  ): Promise<TrackedExecResult> {
    return new Promise((resolve, reject) => {
      const opts = options || {};
      const isWindows = process.platform === 'win32';
      const child = cpSpawn(command, [], {
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: opts.shell === undefined ? true : opts.shell,
        // POSIX: lead a new process group so the whole tree can be signalled.
        detached: !isWindows,
        windowsHide: true,
      });

      const pid = child.pid;
      // Register the child PID if we have a worktree path
      if (pid && worktreePath) {
        registerProcess(pid, worktreePath);
      }

      let stdout = '';
      let stderr = '';
      let settled = false;
      let watchdogKilled = false;
      let exitCode: number | null = null;
      let exitSignal: string | null = null;
      let settleTimer: ReturnType<typeof setTimeout> | undefined;

      const destroyStreams = (): void => {
        try { child.stdout?.destroy(); } catch { /* ignore */ }
        try { child.stderr?.destroy(); } catch { /* ignore */ }
      };

      const cleanup = (): void => {
        if (settleTimer) {
          clearTimeout(settleTimer);
          settleTimer = undefined;
        }
        if (pid) trackedExecWatchers.delete(pid);
      };

      const settle = (fn: () => void): void => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };

      const finalize = (code: number | null, signal: string | null): void => {
        if (settled) return;
        if (watchdogKilled && pid) {
          settle(() => reject(new WatchdogKillError(pid, watchdogTimeoutMs)));
          return;
        }
        if (code === 0) {
          settle(() => resolve({ stdout, stderr, exitCode: 0 }));
          return;
        }
        const reason = signal ? `signal ${signal}` : `exit code ${code}`;
        const err = new Error(
          `Command failed with ${reason}: ${command}\n${stderr}`
        ) as any;
        err.stdout = stdout;
        err.stderr = stderr;
        err.code = code;
        err.signal = signal;
        settle(() => reject(err));
      };

      if (pid) {
        trackedExecWatchers.set(pid, {
          markWatchdogKilled: () => { watchdogKilled = true; },
          forceSettle: () => {
            if (settled) return;
            destroyStreams();
            finalize(exitCode, exitSignal);
          },
        });
      }

      if (child.stdout) {
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d: string) => { stdout += d; });
      }
      if (child.stderr) {
        child.stderr.setEncoding('utf8');
        child.stderr.on('data', (d: string) => { stderr += d; });
      }

      // Race `close` against `exit`: once the process exits, a descendant may
      // still hold stdout/stderr open, so wait only a short grace then destroy
      // the pipes and settle on the exit result.
      child.on('exit', (code: number | null, signal: string | null) => {
        exitCode = code;
        exitSignal = signal;
        if (settled) return;
        if (settleTimer) clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          settleTimer = undefined;
          destroyStreams();
          finalize(exitCode, exitSignal);
        }, EXIT_SETTLE_GRACE_MS);
      });

      child.on('close', (code: number | null, signal: string | null) => {
        if (settled) return;
        finalize(code, signal ?? exitSignal);
      });

      child.on('error', (err: Error) => {
        settle(() => reject(err));
      });
    });
  };
}

/**
 * Register the current Node.js process PID with the lifecycle module.
 * Intended for use by CLI entry points to self-register.
 *
 * @param worktreePath - The worktree path this process is operating in
 */
export function registerCurrentProcess(worktreePath: string): void {
  registerProcess(process.pid, worktreePath);
}

// ── Context-based exec ─────────────────────────────────────────────

/**
 * Stack of worktree contexts. When a context is active, `contextExec`
 * uses the innermost context to register PIDs automatically.
 */
const contextStack: string[] = [];

/**
 * Set the current worktree context for subsequent `contextExec` calls.
 *
 * Returns a restore function that reverts to the previous context
 * (or clears it if no prior context).
 *
 * @param worktreePath - The worktree path to set as current context
 * @returns A function to restore the previous context
 */
export function withinWorktreeContext(worktreePath: string): () => void {
  contextStack.push(worktreePath);
  return function restore(): void {
    if (contextStack.length > 0) {
      contextStack.pop();
    }
  };
}

/**
 * Execute a command using the current worktree context (set via
 * `withinWorktreeContext`). The spawned PID is automatically
 * registered with the lifecycle module.
 *
 * If no context is active, the command runs without PID registration.
 *
 * @param command - The shell command to execute
 * @param options - Optional exec options
 */
export async function contextExec(
  command: string,
  options?: any
): Promise<TrackedExecResult> {
  const worktreePath =
    contextStack.length > 0
      ? contextStack[contextStack.length - 1]
      : null;
  const trackedExec = createTrackedExec(worktreePath);
  return trackedExec(command, options);
}

// ── Auto-start watchdog ─────────────────────────────────────────────
// Start the watchdog with defaults when the module is first imported.
startWatchdog();
