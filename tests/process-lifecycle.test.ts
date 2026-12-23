/**
 * Tests for the process lifecycle module (src/process-lifecycle.ts)
 *
 * These tests mock process.kill to verify PID tracking and cleanup behavior
 * without spawning real child processes. The watchdog timer tests use
 * vitest's fake timers for deterministic time control.
 */
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// ── Mock process.kill ───────────────────────────────────────────────
const mockKill = vi.fn<(...args: any[]) => boolean>();

beforeEach(() => {
  mockKill.mockReset();
  // Default: process.kill returns true (signal sent successfully)
  mockKill.mockReturnValue(true);
});

afterEach(() => {
  vi.useRealTimers();
  // Restore original process.kill if we replaced it
  if (process.kill === mockKill) {
    process.kill = originalKill;
  }
  // Shutdown the module to clear watchdog
});

const originalKill = process.kill;

// ── Helper to re-import the module fresh for each test ──────────────
async function freshModule() {
  // Replace process.kill with mock BEFORE importing the module
  process.kill = mockKill as any;
  // Clear any module state by resetting modules
  vi.resetModules();
  const mod = await import('../src/process-lifecycle.js');
  return mod;
}

describe('registerProcess', () => {
  it('registers a PID against a worktree path', async () => {
    const mod = await freshModule();
    mod.registerProcess(1001, '/tmp/worktrees/my-worktree');

    const result = mod.getTrackedProcesses();
    expect(result).toHaveProperty('/tmp/worktrees/my-worktree');
    expect(result['/tmp/worktrees/my-worktree']).toContain(1001);
  });

  it('registers multiple PIDs for the same worktree', async () => {
    const mod = await freshModule();
    mod.registerProcess(1001, '/tmp/worktrees/my-worktree');
    mod.registerProcess(1002, '/tmp/worktrees/my-worktree');
    mod.registerProcess(1003, '/tmp/worktrees/my-worktree');

    const result = mod.getTrackedProcesses();
    expect(result['/tmp/worktrees/my-worktree']).toEqual(
      expect.arrayContaining([1001, 1002, 1003])
    );
    expect(result['/tmp/worktrees/my-worktree']).toHaveLength(3);
  });

  it('registers the same PID under different worktrees', async () => {
    const mod = await freshModule();
    mod.registerProcess(1001, '/tmp/worktrees/a');
    mod.registerProcess(1001, '/tmp/worktrees/b');

    const result = mod.getTrackedProcesses();
    expect(result['/tmp/worktrees/a']).toContain(1001);
    expect(result['/tmp/worktrees/b']).toContain(1001);
  });

  it('ignores duplicate registration of same PID for same worktree', async () => {
    const mod = await freshModule();
    mod.registerProcess(1001, '/tmp/worktrees/wt');
    mod.registerProcess(1001, '/tmp/worktrees/wt');

    const result = mod.getTrackedProcesses();
    expect(result['/tmp/worktrees/wt']).toEqual([1001]);
  });

  it('records registration timestamps for watchdog expiry', async () => {
    const mod = await freshModule();
    const before = Date.now() - 1;
    mod.registerProcess(1001, '/tmp/worktrees/wt');
    const after = Date.now() + 1;

    const meta = mod.getProcessMeta(1001);
    expect(meta).not.toBeNull();
    expect(meta!.registeredAt).toBeGreaterThanOrEqual(before);
    expect(meta!.registeredAt).toBeLessThanOrEqual(after);
    expect(meta!.worktreePath).toBe('/tmp/worktrees/wt');
  });

  it('rejects non-positive PID values', async () => {
    const mod = await freshModule();
    expect(() => mod.registerProcess(-1, '/tmp/wt')).toThrow();
    expect(() => mod.registerProcess(0, '/tmp/wt')).toThrow();
    expect(() => mod.registerProcess(NaN as any, '/tmp/wt')).toThrow();
  });

  it('rejects empty worktree path', async () => {
    const mod = await freshModule();
    expect(() => mod.registerProcess(1001, '')).toThrow();
    expect(() => mod.registerProcess(1001, '   ')).toThrow();
  });
});

describe('killProcessesForWorktree', () => {
  it('kills all tracked PIDs for a given worktree using process groups', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');
    mod.registerProcess(2002, '/tmp/wt');

    mod.killProcessesForWorktree('/tmp/wt');

    // Should try process group kill first (negative PID)
    expect(mockKill).toHaveBeenCalledWith(-2001, 'SIGTERM');
    expect(mockKill).toHaveBeenCalledWith(-2002, 'SIGTERM');
  });

  it('uses configured signal', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mod.killProcessesForWorktree('/tmp/wt', 'SIGKILL');

    expect(mockKill).toHaveBeenCalledWith(-2001, 'SIGKILL');
  });

  it('falls back to individual PID kill when process group kill fails with EPERM', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    // First call (-2001) throws EPERM, second call (2001) succeeds
    mockKill
      .mockImplementationOnce(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); })
      .mockImplementationOnce(() => true);

    mod.killProcessesForWorktree('/tmp/wt');

    // Should try individual PID after group kill fails
    expect(mockKill).toHaveBeenCalledWith(2001, 'SIGTERM');
  });

  it('falls back to individual PID kill when process group kill fails with ESRCH (no process group)', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mockKill
      .mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); })
      .mockImplementationOnce(() => true);

    mod.killProcessesForWorktree('/tmp/wt');

    expect(mockKill).toHaveBeenCalledWith(2001, 'SIGTERM');
  });

  it('handles individual PID ESRCH gracefully (process already dead)', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    // Process group fails, individual PID also fails with ESRCH (already dead)
    mockKill
      .mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); });

    // Should not throw
    expect(() => mod.killProcessesForWorktree('/tmp/wt')).not.toThrow();
  });

  it('handles EPERM on individual PID gracefully (no permission)', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mockKill
      .mockImplementationOnce(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('EPERM'), { code: 'EPERM' }); });

    expect(() => mod.killProcessesForWorktree('/tmp/wt')).not.toThrow();
  });

  it('is a no-op for unknown worktree path', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mod.killProcessesForWorktree('/tmp/nonexistent');

    expect(mockKill).not.toHaveBeenCalled();
  });

  it('is a no-op for worktree with no registered processes', async () => {
    const mod = await freshModule();

    mod.killProcessesForWorktree('/tmp/empty-wt');

    expect(mockKill).not.toHaveBeenCalled();
  });

  it('removes PIDs from registry after successful kill', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');
    mod.registerProcess(2002, '/tmp/wt');

    mod.killProcessesForWorktree('/tmp/wt');

    const result = mod.getTrackedProcesses();
    expect(result['/tmp/wt']).toBeUndefined();
  });

  it('keeps other worktree PIDs untouched when killing one worktree', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt-a');
    mod.registerProcess(3001, '/tmp/wt-b');

    mod.killProcessesForWorktree('/tmp/wt-a');

    const result = mod.getTrackedProcesses();
    expect(result['/tmp/wt-a']).toBeUndefined();
    expect(result['/tmp/wt-b']).toContain(3001);
  });
});

describe('killAllTracked', () => {
  it('kills all tracked processes across all worktrees', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt-a');
    mod.registerProcess(3001, '/tmp/wt-b');
    mod.registerProcess(3002, '/tmp/wt-b');

    mod.killAllTracked();

    // Process group kills for all PIDs
    expect(mockKill).toHaveBeenCalledWith(-2001, 'SIGTERM');
    expect(mockKill).toHaveBeenCalledWith(-3001, 'SIGTERM');
    expect(mockKill).toHaveBeenCalledWith(-3002, 'SIGTERM');
  });

  it('uses configured signal', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mod.killAllTracked('SIGKILL');

    expect(mockKill).toHaveBeenCalledWith(-2001, 'SIGKILL');
  });

  it('clears all tracking after successful kill', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt');

    mod.killAllTracked();

    expect(mod.getTrackedProcesses()).toEqual({});
  });

  it('is a no-op when nothing is tracked', async () => {
    const mod = await freshModule();
    mod.killAllTracked();
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('handles errors gracefully (continues on failure)', async () => {
    const mod = await freshModule();
    mod.registerProcess(2001, '/tmp/wt-a');
    mod.registerProcess(3001, '/tmp/wt-b');

    // First PID fails with ESRCH, second should still be killed
    mockKill
      .mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); })
      .mockImplementationOnce(() => { throw Object.assign(new Error('ESRCH'), { code: 'ESRCH' }); })
      .mockImplementationOnce(() => true)
      .mockImplementationOnce(() => true);

    mod.killAllTracked();

    // Both process groups were attempted (even if first failed)
    expect(mockKill).toHaveBeenCalledWith(-2001, 'SIGTERM');
    expect(mockKill).toHaveBeenCalledWith(-3001, 'SIGTERM');
  });
});

describe('Watchdog timer', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  it('starts watchdog with default timeout of 10 minutes', async () => {
    const mod = await freshModule();

    expect(mod.getWatchdogTimeout()).toBe(10 * 60 * 1000);
    expect(mod.getWatchdogInterval()).toBe(60_000);  // default check interval
    expect(mod.isWatchdogRunning()).toBe(true);
  });

  it('accepts custom interval and timeout in milliseconds', async () => {
    const mod = await freshModule();

    mod.startWatchdog(5000, 30000); // 5s check, 30s timeout

    expect(mod.getWatchdogInterval()).toBe(5000);
    expect(mod.getWatchdogTimeout()).toBe(30000);
    expect(mod.isWatchdogRunning()).toBe(true);
  });

  it('kills PIDs that exceed the timeout threshold', async () => {
    const mod = await freshModule();
    mod.startWatchdog(100, 100); // check every 100ms, timeout at 100ms

    mod.registerProcess(5001, '/tmp/wt');

    // Advance time past the timeout threshold
    vi.advanceTimersByTime(150);

    // The watchdog should have killed the expired PID
    expect(mockKill).toHaveBeenCalledWith(-5001, 'SIGTERM');
  });

  it('does not kill PIDs within the timeout threshold', async () => {
    const mod = await freshModule();
    mod.startWatchdog(200, 500); // check every 200ms, timeout at 500ms

    mod.registerProcess(5001, '/tmp/wt');

    // Advance only 100ms (well under timeout)
    vi.advanceTimersByTime(100);

    expect(mockKill).not.toHaveBeenCalled();
  });

  it('shutdown stops the watchdog timer', async () => {
    const mod = await freshModule();
    mod.startWatchdog(100, 500);

    expect(mod.isWatchdogRunning()).toBe(true);

    mod.shutdown();
    expect(mod.isWatchdogRunning()).toBe(false);

    // Advance time — should not trigger kills
    vi.advanceTimersByTime(1000);
    expect(mockKill).not.toHaveBeenCalled();
  });

  it('shutdown clears tracked processes', async () => {
    const mod = await freshModule();
    mod.registerProcess(5001, '/tmp/wt');

    mod.shutdown();

    expect(mod.getTrackedProcesses()).toEqual({});
  });

  it('watchdog start is idempotent (does not create multiple timers)', async () => {
    const mod = await freshModule();

    mod.startWatchdog(100, 100);
    mod.startWatchdog(100, 100);
    mod.startWatchdog(100, 100);
    mod.startWatchdog(100, 100);

    // Should not throw
    mod.registerProcess(5001, '/tmp/wt');
    vi.advanceTimersByTime(150);

    // Should still work
    expect(mockKill).toHaveBeenCalledWith(-5001, 'SIGTERM');
    // Only called once for this PID (group kill only, no fallback needed)
    expect(mockKill).toHaveBeenCalledTimes(1);
  });

  it('only kills processes older than the configured timeout, not all', async () => {
    const mod = await freshModule();
    mod.startWatchdog(100, 200); // timeout = 200ms

    mod.registerProcess(5001, '/tmp/wt');
    vi.advanceTimersByTime(100); // 100ms elapsed - not yet expired

    mod.registerProcess(5002, '/tmp/wt');

    vi.advanceTimersByTime(150); // 250ms total - 5001 expired, 5002 not yet (150ms)

    // 5001 should have been killed
    expect(mockKill).toHaveBeenCalledWith(-5001, 'SIGTERM');
    // 5002 should NOT have been killed (only 150ms old, timeout is 200ms)
    expect(mockKill).not.toHaveBeenCalledWith(-5002, expect.any(String));
  });
});

describe('Edge cases', () => {
  it('getTrackedProcesses returns empty object when nothing is tracked', async () => {
    const mod = await freshModule();
    expect(mod.getTrackedProcesses()).toEqual({});
  });

  it('getProcessMeta returns null for unknown PID', async () => {
    const mod = await freshModule();
    const meta = mod.getProcessMeta(99999);
    expect(meta).toBeNull();
  });
});

// ── Real-subprocess watchdog tree-kill tests (WL-0MXICVOPW0097ATW) ──
//
// These specs drive real short-lived fixture children because the contract is
// process semantics: a mocked `process.kill` cannot prove a process tree dies
// or that stdio inherited by a grandchild stops settling the caller's promise.
//
// These were RED-pinned with `it.skipIf(isWindows).fails(...)` in the repo's
// test-first convention (cf. `tests/next-epic-child-readiness.test.ts`) while
// the module still sent a single SIGTERM to a non-group leader. The
// implementation child WL-0MXIGSMRQ003C8UU flipped them to plain `it(...)` now
// that detached spawn, settle-on-exit, bounded SIGTERM→SIGKILL escalation and
// survivor reporting have landed.

const isWindows = process.platform === 'win32';
const FIXTURES_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const GRANDCHILD_FIXTURE = path.join(FIXTURES_DIR, 'process-lifecycle-grandchild.mjs');
const IGNORE_SIGTERM_FIXTURE = path.join(FIXTURES_DIR, 'process-lifecycle-ignore-sigterm.mjs');

/** Import a fresh module instance with the REAL process.kill and real timers. */
async function realProcessModule() {
  vi.useRealTimers();
  process.kill = originalKill;
  vi.resetModules();
  return import('../src/process-lifecycle.js');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Poll `predicate` until it returns true or the bounded timeout elapses. */
async function waitFor(
  label: string,
  predicate: () => boolean,
  timeoutMs: number,
  intervalMs = 25
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await sleep(intervalMs);
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label}`);
}

/** Wait for a fixture to write valid JSON and return the parsed value. */
async function readJsonFile<T>(file: string, timeoutMs: number): Promise<T> {
  let parsed: T | undefined;
  await waitFor(`valid JSON in ${file}`, () => {
    try {
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (!raw) return false;
      parsed = JSON.parse(raw) as T;
      return true;
    } catch {
      return false;
    }
  }, timeoutMs);
  return parsed as T;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but we may not signal it.
    return err?.code === 'EPERM';
  }
}

/** Force-kill a PID (and, where it leads one, its process group). Cleanup only. */
function forceKill(pid: number | undefined): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, 'SIGKILL'); } catch { /* no group */ }
  try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ }
}

type SettleOutcome =
  | { settled: true; rejected: boolean; reason?: unknown }
  | { settled: false };

/** Race a promise against a bounded timeout, capturing rejection instead of throwing. */
async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<SettleOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<SettleOutcome>((resolve) => {
    timer = setTimeout(() => resolve({ settled: false }), timeoutMs);
  });
  const observed: Promise<SettleOutcome> = promise.then(
    () => ({ settled: true, rejected: false }),
    (reason) => ({ settled: true, rejected: true, reason })
  );
  try {
    return await Promise.race([observed, timedOut]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

describe('watchdog tree-kill (real subprocesses, WL-0MXICVOPW0097ATW)', () => {
  const tmpRoots: string[] = [];
  const cleanupPids: number[] = [];

  beforeEach(() => {
    vi.useRealTimers();
    process.kill = originalKill;
  });

  afterEach(() => {
    for (const pid of cleanupPids.splice(0)) forceKill(pid);
    for (const dir of tmpRoots.splice(0)) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  });

  it.skipIf(isWindows)(
    'terminates a child and its grandchild that hold stdout/stderr, rejecting instead of hanging',
    async () => {
      const mod = await realProcessModule();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-tree-'));
      tmpRoots.push(tmp);
      const readyFile = path.join(tmp, 'ready.json');
      const worktree = path.join(tmp, 'wt');

      try {
        const trackedExec = mod.createTrackedExec(worktree);
        // `exec` replaces the shell with the fixture, so the tracked PID is
        // the fixture itself (the SIGTERM-ignoring child that spawns the
        // grandchild holding stdout/stderr).
        const pending = trackedExec(
          `exec "${process.execPath}" "${GRANDCHILD_FIXTURE}" "${readyFile}"`
        );
        // Avoid unhandled-rejection noise if an assertion throws first.
        pending.catch(() => {});

        let childPid = 0;
        await waitFor('the tracked child to register', () => {
          const pids = mod.getTrackedProcesses()[worktree] ?? [];
          if (pids.length > 0) { childPid = pids[0]; return true; }
          return false;
        }, 5000);
        cleanupPids.push(childPid);

        const ready = await readJsonFile<{ childPid: number; grandchildPid: number }>(readyFile, 5000);
        const grandchildPid = ready.grandchildPid;
        cleanupPids.push(grandchildPid);
        expect(ready.childPid).toBe(childPid);
        expect(isAlive(childPid)).toBe(true);
        expect(isAlive(grandchildPid)).toBe(true);

        // Millisecond-scale watchdog — never the 10-minute default.
        mod.startWatchdog(25, 100);

        // Bounded: the caller must settle rather than hang on inherited pipes.
        const outcome = await settleWithin(pending, 10_000);
        expect(outcome.settled).toBe(true);
        if (outcome.settled) {
          expect(outcome.rejected).toBe(true);
          // Distinct, greppable watchdog-kill error rather than a silent hang
          // or a generic exit-code failure.
          expect(outcome.reason).toBeInstanceOf((mod as any).WatchdogKillError);
          expect((outcome.reason as Error).message).toMatch(/watchdog/i);
        }

        // No descendant may survive the watchdog.
        await waitFor('the grandchild to be terminated', () => !isAlive(grandchildPid), 5000);
        await waitFor('the tracked child to be terminated', () => !isAlive(childPid), 5000);
        expect(isAlive(grandchildPid)).toBe(false);
        expect(isAlive(childPid)).toBe(false);
      } finally {
        mod.shutdown();
      }
    },
    15_000
  );

  it.skipIf(isWindows)(
    'escalates SIGTERM to SIGKILL within a bounded time for a child that ignores SIGTERM',
    async () => {
      const mod = await realProcessModule();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-escalate-'));
      tmpRoots.push(tmp);
      const markerFile = path.join(tmp, 'sigterm.marker');
      const readyFile = path.join(tmp, 'ready.json');
      const worktree = path.join(tmp, 'wt');

      // Spawn the fixture directly as its own process-group leader so the
      // tracked PID is the SIGTERM-ignoring child itself.
      const child = spawn(
        process.execPath,
        [IGNORE_SIGTERM_FIXTURE, markerFile, readyFile],
        { stdio: 'ignore', detached: !isWindows }
      );
      const childPid = child.pid;
      cleanupPids.push(childPid);

      try {
        expect(childPid).toBeGreaterThan(0);
        const ready = await readJsonFile<{ pid: number }>(readyFile, 5000);
        expect(ready.pid).toBe(childPid);
        mod.registerProcess(childPid!, worktree);

        mod.startWatchdog(25, 100);

        // The child ignores SIGTERM; only a bounded escalation to SIGKILL can
        // terminate it. Poll until it is gone within timeout + grace.
        await waitFor('the SIGTERM-ignoring child to be killed', () => !isAlive(childPid!), 10_000);

        // SIGTERM was delivered (marker written) and ignored before SIGKILL.
        expect(fs.existsSync(markerFile)).toBe(true);
        expect(isAlive(childPid!)).toBe(false);
      } finally {
        mod.shutdown();
      }
    },
    15_000
  );

  it.skipIf(isWindows)(
    'killProcessesForWorktree reports a surviving tracked tree instead of silently clearing it',
    async () => {
      const mod = await realProcessModule();
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-proc-survivor-'));
      tmpRoots.push(tmp);
      const markerFile = path.join(tmp, 'sigterm.marker');
      const readyFile = path.join(tmp, 'ready.json');
      const worktree = path.join(tmp, 'wt');

      // Spawn the SIGTERM-ignoring fixture directly so the tracked PID is the
      // fixture itself (no shell indirection).
      const child = spawn(
        process.execPath,
        [IGNORE_SIGTERM_FIXTURE, markerFile, readyFile],
        { stdio: 'ignore', detached: !isWindows }
      );
      const childPid = child.pid;
      cleanupPids.push(childPid);

      try {
        expect(childPid).toBeGreaterThan(0);
        await readJsonFile<{ pid: number }>(readyFile, 5000);
        mod.registerProcess(childPid!, worktree);

        let reportedFailure = false;
        try {
          const result: any = mod.killProcessesForWorktree(worktree);
          // Additive `{ killed, survivors }` return (implementation child
          // WL-0MXIGSMRQ003C8UU): a surviving tree must be named.
          if (result && Array.isArray(result.survivors) && result.survivors.length > 0) {
            reportedFailure = true;
            expect(result.survivors).toContain(childPid);
          }
        } catch {
          reportedFailure = true;
        }

        // The process really survived SIGTERM (the fixture ignored it and
        // recorded the delivery in the marker file).
        await waitFor('the SIGTERM marker file', () => fs.existsSync(markerFile), 5000);
        expect(isAlive(childPid!)).toBe(true);
        expect(fs.existsSync(markerFile)).toBe(true);
        expect(reportedFailure).toBe(true);
      } finally {
        mod.shutdown();
      }
    },
    15_000
  );
});
