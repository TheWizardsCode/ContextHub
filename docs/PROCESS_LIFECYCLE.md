# Process Lifecycle Management

## Overview

ContextHub's worktree operations (via `withTempWorktree`) spawn child processes (git commands,
CLI invocations) that can become orphaned — surviving beyond the lifecycle of the parent
worktree. The process lifecycle module (`src/process-lifecycle.ts`) provides PID tracking,
timeout enforcement, and cleanup utilities to prevent resource leaks.

> **Source of truth:** the module header comment in `src/process-lifecycle.ts` is the
> authoritative code-level description of the watchdog contract. This page restates only the
> values an operator needs; if the two disagree, the module header wins. The operator facts
> below are pinned to that header and the shipped constants by
> `tests/docs/process-lifecycle-docs.test.ts`.

## Architecture

The process lifecycle module is a **singleton** (module-level state) that manages:

- A **registry** mapping worktree paths to sets of PIDs
- A **metadata store** mapping PIDs to their worktree path and registration timestamp
- A **watchdog timer** that periodically checks for stale PIDs and kills them

### Core Data Flow

```
[Child Process Spawned]
        │
        ▼
   registerProcess(pid, worktreePath)
        │
        ▼
   [Registry: worktreePath → Set<pid>]
   [Metadata: pid → {worktreePath, registeredAt}]
        │
        ├─► killProcessesForWorktree(path, signal)
        │       └─► process.kill(-pid, signal)  [process group]
        │           └─► process.kill(pid, signal) [fallback]
        │
        ├─► killAllTracked(signal)
        │       └─► kills all tracked processes
        │
        └─► Watchdog (every 60s, default timeout 10 min)
                ├─► SIGTERM to the tracked PID's process group
                └─► SIGKILL after the escalation grace (default 1s)
```

## Key Concepts

### Process Group Killing

On POSIX systems (Linux, macOS), killing with a negative PID (`process.kill(-pid)`) targets
the entire process group. This ensures that not just the parent process, but all its children
are terminated. If the process group kill fails (EPERM — no permission, or ESRCH — no process
group), the module falls back to individual `process.kill(pid)`.

Tracked exec children (`createTrackedExec`) are spawned **detached** on POSIX
(`detached: true`, matching `boundedGitExecAsync`), so each child leads its own process group
and a negative-PID signal reaches the shell, git, ssh and pack-objects descendants together.
Windows has no POSIX groups and degrades to `taskkill /T`.

### Settlement on Exit

A tracked exec settles on `exit` with a short `close` grace (100 ms), then destroys
`stdout`/`stderr` and settles on the exit result. A descendant that inherits and holds the
stdio pipes can therefore no longer hang the caller past the bounded wait.

### Worktree Context

The `withinWorktreeContext()` / `contextExec()` API provides a stack-based context for
transparent PID registration. When a worktree context is active, any command executed via
`contextExec()` automatically registers its child PID against that worktree.

### Watchdog Timer and Bounded Escalation

The watchdog timer runs on a configurable interval (default: 60 seconds) and checks all
tracked PIDs against a configurable timeout threshold (default: 10 minutes). PIDs that
exceed the threshold are escalated in a bounded sequence: `SIGTERM` to the process group,
then `SIGKILL` after a configurable grace (third argument to `startWatchdog`, default
**1 second**). A child killed by the watchdog rejects with the distinct, greppable
`WatchdogKillError` (error name `WatchdogKillError`, message marker `(watchdog-kill)`)
instead of a generic exec error, so callers observe the kill as a failure rather than
hanging on inherited pipes. The watchdog interval and escalation timers are `unref()`'d
so they never hold the process open.

The check interval and timeout values are unchanged from earlier releases; the escalation
grace defaults to 1 000 ms (`DEFAULT_WATCHDOG_KILL_GRACE_MS`).

## Exported Functions

### Registration

| Function | Description |
|----------|-------------|
| `registerProcess(pid, worktreePath)` | Register a PID against a worktree path |
| `registerCurrentProcess(worktreePath)` | Register the current Node.js PID |
| `createTrackedExec(worktreePath)` | Return a promisified `exec()` that auto-registers child PIDs |
| `detectWorktreeFromCwd(cwd?)` | Detect if a directory is inside a ContextHub worktree |

### Cleanup

| Function | Description |
|----------|-------------|
| `killProcessesForWorktree(worktreePath, signal?)` | Kill all tracked PIDs for a worktree and return `{ killed, survivors }` |
| `killAllTracked(signal?)` | Kill all tracked PIDs across all worktrees |

### Context Management

| Function | Description |
|----------|-------------|
| `withinWorktreeContext(worktreePath)` | Set a worktree context (returns restore function) |
| `contextExec(command, options?)` | Execute a command in the current worktree context |

### Watchdog

| Function | Description |
|----------|-------------|
| `startWatchdog(checkIntervalMs?, timeoutMs?, killGraceMs?)` | Start/restart the watchdog timer (default escalation grace: 1 s) |
| `shutdown()` | Stop the watchdog and clear all tracking state |
| `getWatchdogInterval()` | Get the current watchdog check interval |
| `getWatchdogTimeout()` | Get the current watchdog timeout threshold |
| `isWatchdogRunning()` | Check if the watchdog is active |

### Introspection

| Function | Description |
|----------|-------------|
| `getTrackedProcesses()` | Get a snapshot of all tracked processes by worktree |
| `getProcessMeta(pid)` | Get metadata (worktree, timestamp) for a specific PID |
| `WatchdogKillError` | Error class raised when the watchdog kills a tracked child |

### Survivor Reporting

`killProcessesForWorktree` re-validates each tracked PID, signals it, then verifies with a
short bounded liveness poll (100 ms) that the tree is gone. Anything still alive is warned
about by PID and returned in the `survivors` array of `{ killed, survivors }`; the registry
entries are cleared either way. `wl cleanup-worktree` surfaces a non-empty `survivors` list
as a failure (`success: false`, non-zero exit code) instead of unconditional success.

## CLI Integration

### `wl cleanup-worktree`

Management command for process cleanup:

```bash
# Kill processes for a specific worktree
wl cleanup-worktree .worklog/worktrees/wl-ABC123

# Kill all tracked processes
wl cleanup-worktree --all

# Use SIGKILL instead of SIGTERM
wl cleanup-worktree .worklog/worktrees/wl-ABC123 --force
wl cleanup-worktree --all --force

# JSON output
wl --json cleanup-worktree .worklog/worktrees/wl-ABC123
```

### Auto-registration

When the `wl` CLI starts, it automatically registers its own PID if it detects it is
running inside a worktree directory (path contains `.worklog/worktrees/`). This ensures
the CLI process can be cleaned up when the worktree is removed.

The `execAsync` functions in `src/sync.ts` and `src/commands/sync.ts` use the context-aware
`contextExec()` function from the process lifecycle module. When called inside a worktree
context (set by `withinWorktreeContext()`), child PIDs are automatically registered.

## Integration with `withTempWorktree`

The `withTempWorktree()` function in `src/sync.ts` has been enhanced:

1. **Registration**: Before calling `run(worktreePath)`, the function sets the worktree
   context via `withinWorktreeContext(worktreePath)`. Any child processes spawned inside
   `run()` are automatically registered.

2. **Cleanup**: In the `finally` block, `killProcessesForWorktree(worktreePath)` is called
   BEFORE `git worktree remove --force`. This kills all tracked processes for the worktree
   before the directory is removed. Survivors (PIDs still alive after the bounded check)
   are warned about and returned in the result rather than silently swallowed.

3. **Preservation**: Existing behavior is preserved when no processes are registered
   (no-op, no errors).

## Error Handling

All cleanup functions handle edge cases gracefully:

| Error | Handling |
|-------|----------|
| `ESRCH` (process already dead) | Silently ignored |
| `EPERM` (no permission to kill) | Silently ignored (process group → individual fallback) |
| Unknown worktree path | No-op |
| No tracked processes | No-op (registry stays empty) |
| Concurrent modification | Iterates over PID snapshots |

## Testing

Tests are in:
- `tests/process-lifecycle.test.ts` — Core module unit tests (32 tests)
- `tests/process-lifecycle-auto-register.test.ts` — Auto-registration tests (16 tests)
- `tests/sync-worktree-lifecycle.test.ts` — withTempWorktree integration tests (7 tests)
- `tests/cleanup-worktree.test.ts` — CLI command tests (9 tests)
- `tests/cli/process-lifecycle.test.ts` — CLI test-harness PID-tracking contract
  and orphaned-process prevention (see below)

All tests mock `process.kill` to verify the module's behavior without spawning
real child processes.

### Test-harness PID-tracking contract (CLI tests)

The CLI test harness (`tests/cli/cli-helpers.ts`) tracks spawned child PIDs in
`pidTrackingSet` so `killTrackedProcesses()` can clean them up on shutdown.
This contract exists because the original implementation only registered a
child when `proc.pid` was already a number at call time: a deferred fork (or
a fork that failed, e.g. EAGAIN under host contention) silently dropped the
child from tracking, and tests that waited a fixed `setTimeout(800)` for the
registration then flaked with `expected 0 to be greater than 0`
(SA-0MYAGVN89004MBGU). The rules below must be preserved so the flaky pattern
cannot silently reappear:

1. **Registration-on-spawn guarantee.** `_trackChild` registers the PID on the
   child's `spawn` event when `proc.pid` is `undefined` at call time
   (`spawn()` returns before the fork completes). A deferred registration is
   never silently dropped; a child that errors/exits before spawning is simply
   never registered.
2. **Kill-on-exit cleanup.** The exit-removal handler is attached to the
   *spawned process*, so every registered PID is released when the process
   exits. Signal handlers (`SIGTERM`/`SIGINT`/`SIGHUP`/`beforeExit`) invoke
   `killTrackedProcesses()`, and children are spawned detached (POSIX) so the
   whole process tree — shell, command and grandchildren — is killed, never
   orphaned.
3. **Bounded polling, never fixed waits.** Tests wait for registration with
   `pollUntilTrue` / `waitForTrackedChild` (bounded, default 10 s), not fixed
   `setTimeout` windows. A fixed duration is a guess that flakes under host
   contention.
4. **Surface the real spawn error.** When a tracked command rejects before it
   ever registers (failed spawn), the harness rethrows the *real* rejection
   error so the failure names its cause rather than failing on an empty
   tracking set.

Escape hatch: setting `WORKLOG_MOCK_PROCESS_TRACKING=0` disables tracking for
tests that deliberately exercise untracked behaviour.
