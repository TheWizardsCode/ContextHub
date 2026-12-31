/**
 * packages/herdr/src/hard-kill-exec.ts — bounded child execution with a hard
 * kill of the whole process tree (SA-0MXQ495X0001N3Q9 AC2).
 *
 * ## Why this module exists
 *
 * Node's `execFile({ timeout })` is NOT a hard timeout. On expiry it sends the
 * child a single `SIGTERM` and waits for the `close` event:
 *
 *  - a child that ignores `SIGTERM` (or a busy JS loop with a handler, or an
 *    uninterruptible syscall) keeps spinning forever — the promise never
 *    settles and the `timeout` option silently fails to bound the call;
 *  - `execFile` does not create a process group, so a wrapper/shim that spawns
 *    the real `wl` binary leaves the grandchild orphaned and high-CPU even
 *    when the direct child dies.
 *
 * The 2026-12-16 incident (SA-0MXQ495X0001N3Q9) left `wl` CLI processes
 * spinning at ~99 % CPU for hours after their callers timed out. Every herdr
 * `wl` invocation now routes through the default exec seam
 * (`fetcher.args.ts::getExecFileAsync`), which binds {@link hardKillExecFile}:
 *
 *  1. spawn the child in its own process group (`detached: true` on POSIX);
 *  2. on timeout send `SIGTERM` to the group, wait a bounded grace window,
 *     then `SIGKILL` the group (escalation, never a SIGTERM-only hope);
 *  3. settle the promise promptly with an `execFile`-shaped timeout error
 *     (`killed: true`, `code: 'ETIMEDOUT'`, message contains "timed out") so
 *     callers surface the failure instead of hanging or silently retrying;
 *  4. keep the promisified-`execFile` result/error contract (`{ stdout, stderr }`,
 *     `encoding`, `maxBuffer`, `cwd`, `env`) so injected test seams and every
 *     call site keep working unchanged.
 *
 * {@link hardKillChildTree} exposes the same SIGTERM → grace → SIGKILL
 * escalation for callers that own a `spawn` directly (auto-sync's `wl sync`).
 */

import { spawn } from 'node:child_process';
import { kill as killProcess } from 'node:process';

/** Default grace between SIGTERM and SIGKILL when a timed-out child ignores SIGTERM. */
export const DEFAULT_KILL_GRACE_MS = 2_000;

/** Bounded window after SIGKILL to observe `close` before rejecting anyway. */
export const SIGKILL_SETTLE_MS = 250;

/** `execFile`-compatible options understood by {@link hardKillExecFile}. */
export interface HardKillExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** String encoding for stdout/stderr; when omitted Buffers are returned. */
  encoding?: BufferEncoding | 'buffer' | null;
  /** Hard timeout in ms (0/undefined = no timeout). */
  timeout?: number;
  /** Maximum bytes per stream before the child is killed (default 1 MiB). */
  maxBuffer?: number;
  /** Grace between SIGTERM and SIGKILL (ms); default {@link DEFAULT_KILL_GRACE_MS}. */
  killGraceMs?: number;
  windowsHide?: boolean;
}

export interface HardKillExecResult {
  stdout: string | Buffer;
  stderr: string | Buffer;
}

/** Error shape matching Node's `execFile` callback error (plus our timeout flags). */
export interface HardKillExecError extends Error {
  code?: string | number | null;
  killed?: boolean;
  signal?: NodeJS.Signals | null;
  stdout?: string | Buffer;
  stderr?: string | Buffer;
}

function makeTimeoutError(
  file: string,
  args: readonly string[],
  timeoutMs: number,
  stdout: string | Buffer,
  stderr: string | Buffer,
): HardKillExecError {
  const err = new Error(
    `Command timed out after ${timeoutMs}ms (killed): ${file} ${args.join(' ')}`.trim(),
  ) as HardKillExecError;
  err.killed = true;
  err.signal = 'SIGKILL';
  err.code = 'ETIMEDOUT';
  err.stdout = stdout;
  err.stderr = stderr;
  return err;
}

function makeExitError(
  file: string,
  args: readonly string[],
  code: number | null,
  signal: NodeJS.Signals | null,
  stdout: string | Buffer,
  stderr: string | Buffer,
): HardKillExecError {
  const stderrText = typeof stderr === 'string' ? stderr : stderr.toString('utf8');
  const message =
    `Command failed: ${file} ${args.join(' ')}`.trim() +
    (stderrText ? `\n${stderrText}` : code !== null ? `\nexit code ${code}` : signal ? `\n${signal}` : '');
  const err = new Error(message) as HardKillExecError;
  err.code = code;
  err.killed = false;
  err.signal = signal;
  err.stdout = stdout;
  err.stderr = stderr;
  return err;
}

/**
 * Signal a created child and its process group.
 *
 * POSIX children spawned with `detached: true` are their own process-group
 * leader, so `kill(-pid, signal)` reaches the child and every descendant it
 * spawned (the wrapper/shim case). When no group exists (non-detached child,
 * Windows, or a test double without a PID) fall back to `child.kill`.
 */
/**
 * True for a real `ChildProcess` spawned by node (`spawnfile`/`spawnargs` are
 * set by the runtime). Test doubles and the perf-harness fake child pass
 * arbitrary synthetic PIDs, so negative-PID group signalling is restricted to
 * real children — a synthetic PID must never be allowed to signal an unrelated
 * live host process group.
 */
function isRealChildProcess(child: object): boolean {
  const c = child as { spawnfile?: unknown; spawnargs?: unknown };
  return typeof c.spawnfile === 'string' && Array.isArray(c.spawnargs);
}

export function signalChildTree(
  child: {
    pid?: number;
    kill?: (signal?: NodeJS.Signals) => boolean;
    spawnfile?: unknown;
    spawnargs?: unknown;
  },
  signal: NodeJS.Signals,
): void {
  const pid = typeof child.pid === 'number' && child.pid > 0 ? child.pid : undefined;
  if (process.platform !== 'win32' && pid !== undefined && isRealChildProcess(child)) {
    try {
      killProcess(-pid, signal);
      return;
    } catch {
      // No process group (not detached) or already gone — fall through.
    }
  }
  try {
    child.kill?.(signal);
  } catch {
    // Already exited.
  }
}

function hasExited(child: { exitCode?: number | null; signalCode?: NodeJS.Signals | null }): boolean {
  return (
    (child.exitCode !== undefined && child.exitCode !== null) ||
    (child.signalCode !== undefined && child.signalCode !== null)
  );
}

/**
 * Hard-kill a spawned child tree: SIGTERM now, SIGKILL after `graceMs` if it
 * has not exited. Timers are unref'd so they never hold the event loop open;
 * exits are observed on `exit`/`close` when the child is a real ChildProcess.
 *
 * Used by spawn-owned paths (`auto-sync.ts`'s `wl sync`) that cannot use
 * {@link hardKillExecFile}'s promise wrapper directly.
 */
export function hardKillChildTree(
  child: {
    pid?: number;
    kill?: (signal?: NodeJS.Signals) => boolean;
    spawnfile?: unknown;
    spawnargs?: unknown;
    exitCode?: number | null;
    signalCode?: NodeJS.Signals | null;
    once?: (event: string, listener: () => void) => unknown;
  },
  options: { graceMs?: number; signal?: NodeJS.Signals } = {},
): void {
  const graceMs = options.graceMs ?? DEFAULT_KILL_GRACE_MS;
  signalChildTree(child, options.signal ?? 'SIGTERM');
  if (hasExited(child)) return;

  let cancelled = false;
  const cancel = (): void => {
    cancelled = true;
    clearTimeout(escalation);
  };
  const escalation = setTimeout(() => {
    if (cancelled || hasExited(child)) return;
    signalChildTree(child, 'SIGKILL');
  }, graceMs);
  escalation.unref?.();
  child.once?.('exit', cancel);
  child.once?.('close', cancel);
}

/**
 * Run one command with a hard, bounded timeout.
 *
 * See the module header for the full contract. Never leaves a timed-out child
 * spinning: the promise settles even if the child ignores SIGTERM and even if
 * the OS never delivers `close` after SIGKILL.
 */
export function hardKillExecFile(
  file: string,
  args: readonly string[],
  options: HardKillExecOptions = {},
): Promise<HardKillExecResult> {
  const encoding = options.encoding === 'buffer' ? undefined : (options.encoding ?? undefined);
  const decode = (chunks: Buffer[], total: number): string | Buffer => {
    const buf = Buffer.concat(chunks, total);
    return encoding ? buf.toString(encoding) : buf;
  };
  const maxBuffer = options.maxBuffer ?? 1024 * 1024;
  const timeoutMs = typeof options.timeout === 'number' && options.timeout > 0 ? options.timeout : 0;
  const killGraceMs = options.killGraceMs ?? DEFAULT_KILL_GRACE_MS;

  return new Promise<HardKillExecResult>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    const stdoutChunks: Buffer[] = [];
    let stdoutLen = 0;
    const stderrChunks: Buffer[] = [];
    let stderrLen = 0;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    let escalationTimer: ReturnType<typeof setTimeout> | undefined;
    let settleTimer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(file, [...args], {
      cwd: options.cwd,
      env: options.env,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Own process group on POSIX so SIGKILL reaches grandchildren too.
      detached: process.platform !== 'win32',
      windowsHide: options.windowsHide,
    });

    const clearTimers = (): void => {
      if (timeoutTimer) clearTimeout(timeoutTimer);
      if (escalationTimer) clearTimeout(escalationTimer);
      if (settleTimer) clearTimeout(settleTimer);
    };

    const fail = (err: HardKillExecError): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      reject(err);
    };

    const succeed = (result: HardKillExecResult): void => {
      if (settled) return;
      settled = true;
      clearTimers();
      resolve(result);
    };

    const makeMaxBufferError = (): HardKillExecError => {
      const err = new Error(
        `maxBuffer length exceeded (${maxBuffer} bytes): ${file} ${args.join(' ')}`.trim(),
      ) as HardKillExecError;
      err.killed = true;
      err.code = 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
      return err;
    };

    const collect = (chunk: Buffer, stream: 'stdout' | 'stderr'): void => {
      if (stream === 'stdout') {
        stdoutChunks.push(chunk);
        stdoutLen += chunk.length;
        if (stdoutLen > maxBuffer) {
          timedOut = true;
          signalChildTree(child, 'SIGKILL');
          fail(makeMaxBufferError());
        }
      } else {
        stderrChunks.push(chunk);
        stderrLen += chunk.length;
        if (stderrLen > maxBuffer) {
          timedOut = true;
          signalChildTree(child, 'SIGKILL');
          fail(makeMaxBufferError());
        }
      }
    };

    child.stdout?.on('data', (chunk: Buffer) => collect(chunk, 'stdout'));
    child.stderr?.on('data', (chunk: Buffer) => collect(chunk, 'stderr'));

    child.on('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      // Preserve ENOENT (binary probe relies on code === 'ENOENT').
      fail(err as HardKillExecError);
    });

    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      if (settled) return;
      const stdout = decode(stdoutChunks, stdoutLen);
      const stderr = decode(stderrChunks, stderrLen);
      if (timedOut) {
        fail(makeTimeoutError(file, args, timeoutMs, stdout, stderr));
        return;
      }
      if (code === 0) {
        succeed({ stdout, stderr });
        return;
      }
      fail(makeExitError(file, args, code, signal, stdout, stderr));
    });

    if (timeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        // SIGTERM the whole tree, then escalate to SIGKILL after the grace.
        signalChildTree(child, 'SIGTERM');
        escalationTimer = setTimeout(() => {
          if (settled) return;
          signalChildTree(child, 'SIGKILL');
          // Never wait forever on an un-interruptible child: settle shortly
          // after SIGKILL even if the OS never delivers `close`.
          settleTimer = setTimeout(() => {
            if (settled) return;
            fail(
              makeTimeoutError(
                file,
                args,
                timeoutMs,
                decode(stdoutChunks, stdoutLen),
                decode(stderrChunks, stderrLen),
              ),
            );
          }, SIGKILL_SETTLE_MS);
          settleTimer.unref?.();
        }, killGraceMs);
        escalationTimer.unref?.();
      }, timeoutMs);
    }
  });
}
