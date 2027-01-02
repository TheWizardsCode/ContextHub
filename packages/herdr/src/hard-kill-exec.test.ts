/**
 * packages/herdr/src/hard-kill-exec.test.ts — hard-timeout child teardown
 * (SA-0MXQ495X0001N3Q9 AC2).
 *
 * Pins the contract every herdr `wl` invocation now relies on:
 *  - a timed-out child is killed hard (SIGTERM → grace → SIGKILL to the
 *    whole process group), never left spinning as an orphan;
 *  - the promise always settles promptly and the error is classified as a CLI
 *    timeout (`killed: true`, `ETIMEDOUT`, `cliTimedOut` via the shared
 *    wrapper) so callers surface the failure instead of silently retrying;
 *  - the default exec seam (`fetcher.args.ts::getExecFileAsync` after
 *    `resetExecFileAsync`) IS the hard-kill implementation, so every direct
 *    `execFile` caller in herdr inherits the guard;
 *  - normal runs keep the promisified-execFile result/error shape
 *    (`{ stdout, stderr }`, stderr in the error message, maxBuffer).
 *
 * Real child processes are spawned (no mocks) so the orphan check proves the
 * actual OS behaviour. Every spawned PID is force-cleaned in `finally`.
 */

import { describe, it, expect, vi } from 'vitest';
import { hardKillExecFile, hardKillChildTree } from './hard-kill-exec.js';
import { getExecFileAsync, resetExecFileAsync } from './fetcher.args.js';
import { isCliTimeoutError, wrapCliSpawnError } from './cli-spawn.js';

const NODE = process.execPath;

type ExecError = Error & {
  killed?: boolean;
  signal?: string | null;
  code?: string | number | null;
  stdout?: string;
  stderr?: string;
  cliTimedOut?: boolean;
};

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForGone(pid: number, ms = 3_000): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

/**
 * Best-effort SIGKILL of a spawned test PID.
 *
 * Refuses pid <= 1 (and non-finite input): `process.kill(0, ...)` targets the
 * caller's OWN process group — under load the stubborn child died before it
 * flushed its PID, `Number('')` became 0 and this helper killed the vitest
 * runner and the invoking shell. Negative PIDs target unrelated process
 * groups, and pid 1 is init; neither is ever a child we spawned.
 */
function forceKill(pid: number | undefined): void {
  if (pid === undefined || !Number.isFinite(pid) || pid <= 1) return;
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // Already gone.
  }
}

/** A node script that ignores SIGTERM and spins forever, printing its PID. */
const STUBBORN_SCRIPT =
  "process.on('SIGTERM', () => {}); process.stdout.write(String(process.pid)); setInterval(() => {}, 1000);";

describe('hardKillExecFile — normal execution parity', () => {
  it('resolves { stdout, stderr } as strings when encoding is set', async () => {
    const result = await hardKillExecFile(
      NODE,
      ['-e', "process.stdout.write('out'); process.stderr.write('err')"],
      { encoding: 'utf8', timeout: 5_000 },
    );
    expect(result.stdout).toBe('out');
    expect(result.stderr).toBe('err');
  });

  it('resolves Buffers when no encoding is requested', async () => {
    const result = await hardKillExecFile(NODE, ['-e', "process.stdout.write('buf')"], {
      timeout: 5_000,
    });
    expect(Buffer.isBuffer(result.stdout)).toBe(true);
    expect(result.stdout.toString('utf8')).toBe('buf');
  });

  it('rejects a non-zero exit with the exit code and stderr in the message', async () => {
    let err: ExecError | undefined;
    try {
      await hardKillExecFile(
        NODE,
        ['-e', "process.stderr.write('boom'); process.exit(3)"],
        { encoding: 'utf8', timeout: 5_000 },
      );
    } catch (e) {
      err = e as ExecError;
    }
    expect(err).toBeDefined();
    expect(err!.code).toBe(3);
    expect(err!.message).toContain('boom');
    expect(err!.stderr).toBe('boom');
    expect(isCliTimeoutError(err)).toBe(false);
  });

  it('kills the child and rejects when maxBuffer is exceeded', async () => {
    let err: ExecError | undefined;
    try {
      await hardKillExecFile(
        NODE,
        ['-e', "process.stdout.write('x'.repeat(20000)); setInterval(() => {}, 1000)"],
        { encoding: 'utf8', timeout: 10_000, maxBuffer: 500, killGraceMs: 100 },
      );
    } catch (e) {
      err = e as ExecError;
    }
    expect(err).toBeDefined();
    expect(err!.message).toMatch(/maxBuffer/i);
    expect(err!.killed).toBe(true);
  });

  it('propagates ENOENT on a missing binary', async () => {
    await expect(
      hardKillExecFile('/definitely/not/a/binary', [], { encoding: 'utf8', timeout: 1_000 }),
    ).rejects.toMatchObject({ code: 'ENOENT' });
  });
});

describe('hardKillExecFile — hard timeout kills the child tree', () => {
  it('escalates SIGTERM to SIGKILL for a child that ignores SIGTERM and leaves no orphan', async () => {
    let err: ExecError | undefined;
    const started = Date.now();
    try {
      await hardKillExecFile(NODE, ['-e', STUBBORN_SCRIPT], {
        encoding: 'utf8',
        // Long enough for node to boot, install the SIGTERM handler and flush
        // its PID even on a loaded host (a 250 ms race killed the child before
        // it printed, emptying stdout and exposing the forceKill(0) hazard).
        timeout: 1_500,
        killGraceMs: 150,
      });
    } catch (e) {
      err = e as ExecError;
    }
    const elapsed = Date.now() - started;
    const pid = Number(err?.stdout ?? '');
    try {
      expect(err).toBeDefined();
      expect(err!.killed).toBe(true);
      expect(err!.code).toBe('ETIMEDOUT');
      expect(err!.message).toMatch(/timed out/i);
      expect(isCliTimeoutError(err)).toBe(true);
      // Bounded: timeout + grace + short SIGKILL settle, never a hang.
      expect(elapsed).toBeLessThan(6_000);
      expect(Number.isInteger(pid) && pid > 1).toBe(true);
      expect(await waitForGone(pid)).toBe(true);
    } finally {
      forceKill(pid);
    }
  });

  it('also kills a grandchild process spawned by the timed-out child (process group)', async () => {
    const grandchild = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    const parent = [
      "const { spawn } = require('node:child_process');",
      `const c = spawn(process.execPath, ['-e', ${JSON.stringify(grandchild)}], { stdio: 'ignore' });`,
      "process.on('SIGTERM', () => {});",
      "process.stdout.write(`${process.pid} ${c.pid}`);",
      "setInterval(() => {}, 1000);",
    ].join('');
    let err: ExecError | undefined;
    try {
      await hardKillExecFile(NODE, ['-e', parent], {
        encoding: 'utf8',
        timeout: 1_500,
        killGraceMs: 150,
      });
    } catch (e) {
      err = e as ExecError;
    }
    const pids = (err?.stdout ?? '').trim().split(/\s+/).map(Number).filter((n) => n > 1);
    const [parentPid, childPid] = pids;
    try {
      expect(err).toBeDefined();
      expect(err!.killed).toBe(true);
      expect(pids.length).toBe(2);
      expect(await waitForGone(parentPid)).toBe(true);
      expect(await waitForGone(childPid)).toBe(true);
    } finally {
      forceKill(parentPid);
      forceKill(childPid);
    }
  });

  it('wraps the timeout error as cliTimedOut through the shared error normaliser', async () => {
    let err: ExecError | undefined;
    try {
      await hardKillExecFile(NODE, ['-e', STUBBORN_SCRIPT], {
        encoding: 'utf8',
        timeout: 1_500,
        killGraceMs: 100,
      });
    } catch (e) {
      err = e as ExecError;
    }
    const pid = Number(err?.stdout ?? '');
    try {
      expect(err).toBeDefined();
      const wrapped = wrapCliSpawnError(err);
      expect(wrapped.cliTimedOut).toBe(true);
    } finally {
      forceKill(pid);
    }
  });
});

describe('forceKill hazard guard', () => {
  it('never signals process group 0, pid 1, negative PIDs or non-finite input', () => {
    const killSpy = vi.spyOn(process, 'kill').mockImplementation(() => true);
    try {
      forceKill(0);
      forceKill(1);
      forceKill(-1);
      forceKill(-process.pid);
      forceKill(undefined);
      forceKill(Number.NaN);
      forceKill(Number.POSITIVE_INFINITY);
      expect(killSpy).not.toHaveBeenCalled();

      // A real spawned-child PID is still cleaned up.
      forceKill(4321);
      expect(killSpy).toHaveBeenCalledWith(4321, 'SIGKILL');
    } finally {
      killSpy.mockRestore();
    }
  });
});

describe('default herdr exec seam is hard-kill', () => {
  it('getExecFileAsync (after reset) kills a hung child and rejects as a timeout', async () => {
    resetExecFileAsync();
    const exec = getExecFileAsync();
    let err: ExecError | undefined;
    try {
      await exec(NODE, ['-e', STUBBORN_SCRIPT], {
        encoding: 'utf8',
        timeout: 1_500,
        killGraceMs: 100,
      } as any);
    } catch (e) {
      err = e as ExecError;
    }
    const pid = Number(err?.stdout ?? '');
    try {
      expect(err).toBeDefined();
      expect(err!.killed).toBe(true);
      expect(isCliTimeoutError(err)).toBe(true);
      expect(await waitForGone(pid)).toBe(true);
    } finally {
      forceKill(pid);
    }
  });
});

describe('hardKillChildTree — never leaves an unreaped child', () => {
  it('sends SIGTERM then escalates to SIGKILL after the grace window', async () => {
    const kill = vi.fn();
    const fakeChild = { pid: undefined, kill };
    hardKillChildTree(fakeChild as any, { graceMs: 30 });
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(kill).toHaveBeenCalledWith('SIGKILL');
  });

  it('never group-signals a synthetic PID on a test double (only real ChildProcesses)', () => {
    const kill = vi.fn();
    // A perf-harness fake child carries an arbitrary high PID; group-killing
    // -pid could hit an unrelated live process group on the host.
    const fakeChild = { pid: process.pid, kill };
    hardKillChildTree(fakeChild as any, { graceMs: 5 });
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    // We are obviously still alive; the real PID must not have been signalled.
    expect(isAlive(process.pid)).toBe(true);
  });

  it('does not escalate when the child already exited', async () => {
    const kill = vi.fn();
    const fakeChild = { pid: undefined, kill, exitCode: 0, signalCode: null };
    hardKillChildTree(fakeChild as any, { graceMs: 30 });
    expect(kill).toHaveBeenCalledWith('SIGTERM');
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(kill).not.toHaveBeenCalledWith('SIGKILL');
  });
});
