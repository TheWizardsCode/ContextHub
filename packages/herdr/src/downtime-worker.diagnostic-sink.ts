/**
 * packages/herdr/src/downtime-worker.diagnostic-sink.ts — injectable
 * dispatcher diagnostic sink seam (WL-0MX9J6ZHT004XNBE).
 *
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
