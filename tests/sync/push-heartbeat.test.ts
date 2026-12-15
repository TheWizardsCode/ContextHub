/**
 * Operator-facing push-phase progress (WL-0MXI991F8009E53E).
 *
 * `wl delete` auto-syncs with `silent: true`, and the push itself runs through
 * a buffered exec, so before this change the last line an operator saw before
 * a multi-minute upload was `Export complete.` — indistinguishable from a
 * deadlock. These tests pin the two pure pieces of the fix:
 *
 *  - `pushPhaseAnnouncement()` — the line naming the push phase, returned on
 *    stderr-yielding callers even when the sync is `silent` (AC1/AC5);
 *  - `startPushHeartbeat()` — an elapsed-time tick at most 15 s apart (AC2),
 *    with no retained buffers (AC3: git progress is surfaced separately).
 */

import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PUSH_PHASE_LINE,
  DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS,
  pushPhaseAnnouncement,
  startPushHeartbeat,
} from '../../src/sync/push-progress.js';

describe('push-phase progress (WL-0MXI991F8009E53E)', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  describe('pushPhaseAnnouncement', () => {
    it('names the push phase for a silent sync (the wl delete auto-sync path) on stderr', () => {
      // `silent` silences the chatter, never the fact that a network phase runs.
      expect(pushPhaseAnnouncement({ silent: true })).toEqual({
        line: PUSH_PHASE_LINE,
        stream: 'stderr',
      });
    });

    it('keeps the human-readable flow on stdout', () => {
      expect(pushPhaseAnnouncement({ silent: false })).toEqual({
        line: PUSH_PHASE_LINE,
        stream: 'stdout',
      });
      expect(pushPhaseAnnouncement()).toEqual({ line: PUSH_PHASE_LINE, stream: 'stdout' });
    });

    it('moves the line to stderr under --json so stdout stays machine-readable', () => {
      expect(pushPhaseAnnouncement({ silent: false, isJsonMode: true })).toEqual({
        line: PUSH_PHASE_LINE,
        stream: 'stderr',
      });
      expect(pushPhaseAnnouncement({ silent: true, isJsonMode: true })).toEqual({
        line: PUSH_PHASE_LINE,
        stream: 'stderr',
      });
    });
  });

  describe('startPushHeartbeat', () => {
    it('emits an elapsed-time tick no more than 15 s apart', () => {
      // AC2: at least every 15 s. The default must sit inside that bound.
      expect(DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS).toBeGreaterThan(0);
      expect(DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS).toBeLessThanOrEqual(15_000);
    });

    it('ticks with the elapsed seconds and stops on stop()', () => {
      vi.useFakeTimers();
      let clock = 1_000_000;
      const lines: string[] = [];
      const heartbeat = startPushHeartbeat({
        now: () => clock,
        write: (line) => lines.push(line),
      });

      const interval = DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS;
      // Advance the injected clock *before* each tick fires: the timer callback
      // reads `now()` when it runs, so the elapsed value reflects the tick.
      clock += interval;
      vi.advanceTimersByTime(interval);
      clock += interval;
      vi.advanceTimersByTime(interval);

      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(PUSH_PHASE_LINE);
      expect(lines[0]).toContain('10s elapsed');
      expect(lines[1]).toContain('20s elapsed');

      heartbeat.stop();
      vi.advanceTimersByTime(DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS * 5);
      expect(lines).toHaveLength(2);
      expect(heartbeat.ticks).toBe(2);
    });

    it('never keeps the process alive (timer is unref-ed)', () => {
      vi.useFakeTimers();
      const unref = vi.fn();
      // Timer objects expose unref on Node; fake timers return one too.
      const setIntervalSpy = vi.spyOn(globalThis, 'setInterval').mockImplementation(
        ((handler: () => void, ms?: number) => {
          const timer = { unref } as unknown as NodeJS.Timeout;
          void handler;
          void ms;
          return timer;
        }) as unknown as typeof setInterval
      );
      try {
        startPushHeartbeat({ write: () => undefined }).stop();
        expect(setIntervalSpy).toHaveBeenCalledTimes(1);
        expect(unref).toHaveBeenCalledTimes(1);
      } finally {
        setIntervalSpy.mockRestore();
      }
    });

    it('swallows a broken sink so progress reporting never aborts a push', () => {
      vi.useFakeTimers();
      const heartbeat = startPushHeartbeat({
        write: () => {
          throw new Error('EPIPE');
        },
      });
      expect(() => vi.advanceTimersByTime(DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS * 3)).not.toThrow();
      heartbeat.stop();
    });

    it('writes to stderr by default', () => {
      vi.useFakeTimers();
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation((() => true) as never);
      const heartbeat = startPushHeartbeat();
      vi.advanceTimersByTime(DEFAULT_PUSH_HEARTBEAT_INTERVAL_MS);
      heartbeat.stop();
      expect(stderr).toHaveBeenCalledWith(expect.stringContaining(PUSH_PHASE_LINE));
      stderr.mockRestore();
    });
  });
});
