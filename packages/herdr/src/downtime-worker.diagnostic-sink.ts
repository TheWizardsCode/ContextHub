/**
 * packages/herdr/src/downtime-worker.diagnostic-sink.ts — injectable
 * dispatcher diagnostic sink seam (WL-0MX9J6ZHT004XNBE).
 * Mirrors the established `ScheduledPromptLog` (`scheduled-prompts.ts`) and
 * `DispatcherStartLogDeps.warn` (`dispatcher-start-log.ts`) pattern: a
 * function-typed sink with a default implementation that writes to stderr.
 * The sink lets the six dispatcher diagnostic modules stop writing directly to
 * the pty while preserving today's stderr output on standalone/CLI paths.
 *
 * Defined in its own small module — the same split used by
 * `downtime-worker.local-reservation.contract.ts` — to keep
 * `downtime-worker.types.ts` under the split guard's 1000-line ceiling (that
 * module sits exactly at the ceiling). Consumers import the type and the
 * default directly from this module.
 */

import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * Injectable dispatcher diagnostic sink.
 *
 * The argument is the diagnostic BODY only — WITHOUT the `[worklog-plugin] `
 * prefix and WITHOUT a trailing newline. {@link defaultDispatcherDiagnosticLog}
 * adds both, reproducing the exact stderr output of the direct
 * `process.stderr.write` calls this seam replaces.
 */
export type DispatcherDiagnosticSink = (message: string) => void;

/**
 * Default sink: the plugin's established `[worklog-plugin]` stderr channel.
 *
 * Writes `[worklog-plugin] <message>\n` — byte-for-byte the same output the
 * dispatcher emitted before the seam existed, so standalone/CLI behaviour is
 * unchanged. Fail-closed: a broken stderr must never crash the dispatcher, so
 * a throwing write is swallowed.
 */
export function defaultDispatcherDiagnosticLog(message: string): void {
  try {
    process.stderr.write(`[worklog-plugin] ${message}\n`);
  } catch {
    // fail-closed: a broken stderr must never crash the dispatcher
  }
}

/**
 * Resolve the sink for a dependency bag that MAY carry a `diagnostics` seam
 * (`DowntimeDispatchDeps` / `DowntimeWorkerDeps`). Absent ⇒ the default stderr
 * sink, so standalone/CLI callers keep today's behaviour with no change at the
 * call site. Typed structurally (all-optional) so a deps form that does not yet
 * declare `diagnostics` still resolves.
 */
export function sinkFromDeps(deps: object): DispatcherDiagnosticSink {
  const seam = (deps as { diagnostics?: DispatcherDiagnosticSink }).diagnostics;
  return seam ?? defaultDispatcherDiagnosticLog;
}

/** Default soft cap for the interactive console log (512 KiB). */
export const DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES = 512 * 1024;

/**
 * Default cap for one collapsed diagnostic body (500 characters).
 *
 * A sink receives ONE body per line, so an unbounded body (a pretty-printed
 * `wl` JSON error is the motivating case, WL-0MXLS9FW3006IFMN) would both
 * dwarf the log line and — with embedded newlines — break its line structure.
 */
export const DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH = 500;

/** Marker appended to a body that was shortened to the cap. */
const TRUNCATION_MARKER = '…[truncated]';

/**
 * Collapse a diagnostic body to a SINGLE bounded line
 * (WL-0MXLS9FW3006IFMN AC3).
 *
 * Whitespace runs (including embedded newlines from a raw `wl` error payload)
 * collapse to one space, leading/trailing whitespace is trimmed, and the result
 * is capped at `maxLength` characters (`…[truncated]` marks a shortened body, the
 * marker counting toward the cap) so the sink's one-body-per-line contract can
 * never be broken by the body itself.
 *
 * Never throws: a body that is not reducible (empty, all whitespace) yields
 * `''`.
 */
export function singleLineDiagnostic(
  body: string,
  maxLength: number = DEFAULT_DIAGNOSTIC_BODY_MAX_LENGTH,
): string {
  let collapsed: string;
  try {
    collapsed = body.replace(/\s+/g, ' ').trim();
  } catch {
    return '';
  }
  if (maxLength <= 0) return '';
  if (collapsed.length <= maxLength) return collapsed;
  if (maxLength <= TRUNCATION_MARKER.length) return collapsed.slice(0, maxLength);
  return collapsed.slice(0, maxLength - TRUNCATION_MARKER.length) + TRUNCATION_MARKER;
}

/**
 * Bounded durable-log sink for the interactive TUI path
 * (WL-0MX9J8OPX003Y0NK, parent WL-0MX7YMCBH002L1LQ child 3).
 *
 * Appends `[worklog-plugin] <message>\n` — the same bytes the default sink
 * writes to stderr — to `path` instead of the pane's pty, so dispatcher
 * diagnostics never contaminate the rendered frame while the operator is away.
 * The file is kept bounded: once a soft cap is exceeded it is rotated in place
 * to its most recent half, so it can never grow without bound regardless of
 * rotation count.
 *
 * Fail-closed: every filesystem operation is wrapped — a broken/unwritable
 * log must never crash the dispatcher or block a dispatch (it simply drops the
 * diagnostic; the decision/dispatch logs remain the record of record).
 */
export function createBoundedLogSink(
  path: string,
  opts: { maxBytes?: number } = {},
): DispatcherDiagnosticSink {
  const maxBytes = opts.maxBytes ?? DEFAULT_DIAGNOSTIC_LOG_MAX_BYTES;
  return (message: string): void => {
    try {
      const line = `[worklog-plugin] ${message}\n`;
      mkdirSync(dirname(path), { recursive: true });
      appendFileSync(path, line);
      if (statSync(path).size > maxBytes) {
        rotateToTail(path, Math.floor(maxBytes / 2));
      }
    } catch {
      // fail-closed: a broken log sink must never crash/block the dispatcher
    }
  };
}

/** Keep only the most recent `keepBytes` of a log file (best-effort). */
function rotateToTail(path: string, keepBytes: number): void {
  try {
    const buf = readFileSync(path);
    if (buf.length > keepBytes) writeFileSync(path, buf.subarray(buf.length - keepBytes));
  } catch {
    // fail-closed: rotation is best-effort
  }
}
