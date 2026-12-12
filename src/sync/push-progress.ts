/**
 * src/sync/push-progress.ts — operator-facing progress for the sync push phase
 * (WL-0MXI991F8009E53E).
 *
 * The push runs through a buffered exec (`boundedGitExecAsync`) and git
 * suppresses its progress meter when stderr is not a TTY, so a slow upload
 * printed nothing at all: after `Export complete.` the terminal was
 * indistinguishable from a deadlock for the length of the transfer (observed:
 * 10 m 19.9 s).
 *
 * Two pieces live here, both deliberately free of process state so they can be
 * unit-tested:
 *
 *  - {@link pushPhaseAnnouncement} — the line naming the push phase. It is
 *    always emitted: `--silent` (the `wl delete` auto-sync) silences the
 *    chatter, never the fact that a network phase is running. Only the channel
 *    changes — stdout keeps the human-readable flow, stderr carries the line
 *    for silent and `--json` runs so stdout stays machine-readable.
 *  - {@link startPushHeartbeat} — an elapsed-time tick on stderr while the
 *    push is in flight. It retains no buffers, so a chatty progress stream can
 *    never be accumulated by the heartbeat.
 */

/** The push-phase start line (AC1: the last line before a delay is never `Export complete.`). */
export const PUSH_PHASE_LINE = 'Pushing changes to git...';

/**
 * Heartbeat cadence. AC2 requires a tick at least every 15 s; 10 s leaves
 * headroom for timer drift on a busy machine.
 */
export const DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS = 10_000;

/** The push-phase line and the channel that must carry it. */
export interface PushPhaseAnnouncement {
  line: string;
  /** `stdout` for the human-readable flow; `stderr` for silent/`--json` runs. */
  stream: 'stdout' | 'stderr';
}

/** Inputs that pick the announcement channel. */
export interface PushPhaseAnnouncementOptions {
  /** `performSync({ silent: true })` — silence the chatter, not the network phase. */
  silent?: boolean;
  /** `--json` mode: stdout belongs to the machine-readable payload. */
  isJsonMode?: boolean;
}

/**
 * The push-phase start line and its channel.
 *
 * `--json` and `--silent` runs get the line on stderr (AC4: stdout stays valid
 * JSON); the human-readable flow keeps the pre-existing stdout line so its
 * output ordering is unchanged.
 */
export function pushPhaseAnnouncement(
  options: PushPhaseAnnouncementOptions = {}
): PushPhaseAnnouncement {
  const onStdout = !options.isJsonMode && !options.silent;
  return { line: PUSH_PHASE_LINE, stream: onStdout ? 'stdout' : 'stderr' };
}

/** Heartbeat seams, all injectable so tests need no wall clock or real stderr. */
export interface PushHeartbeatOptions {
  /** Tick interval in ms (default {@link DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS}). */
  intervalMs?: number;
  /** Clock (default `Date.now`). */
  now?: () => number;
  /** Sink for each tick line (default `process.stderr.write`). */
  write?: (line: string) => void;
}

/** Handle returned by {@link startPushHeartbeat}. */
export interface PushHeartbeat {
  /** Stop ticking. Idempotent. */
  stop(): void;
  /** Ticks emitted so far (test/observability aid). */
  readonly ticks: number;
}

/**
 * Start an elapsed-time heartbeat for the duration of the push.
 *
 * The caller stops it with {@link PushHeartbeat.stop} (in a `finally`), whether
 * the push resolves or rejects. The timer is `unref`-ed so a heartbeat can
 * never keep the process alive, and a broken stderr sink is swallowed: progress
 * reporting must never be the reason a push fails.
 */
export function startPushHeartbeat(options: PushHeartbeatOptions = {}): PushHeartbeat {
  const intervalMs = options.intervalMs ?? DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS;
  const now = options.now ?? Date.now;
  const write =
    options.write ??
    ((line: string) => {
      process.stderr.write(line);
    });
  const startedAt = now();
  let ticks = 0;

  const timer = setInterval(() => {
    ticks += 1;
    const elapsedSeconds = Math.max(1, Math.round((now() - startedAt) / 1000));
    try {
      write(`${PUSH_PHASE_LINE} still running (${elapsedSeconds}s elapsed)\n`);
    } catch {
      // A closed stderr (EPIPE) must not abort the push.
    }
  }, intervalMs);
  // Progress must never hold the event loop open on its own.
  timer.unref?.();

  return {
    stop() {
      clearInterval(timer);
    },
    get ticks() {
      return ticks;
    },
  };
}
