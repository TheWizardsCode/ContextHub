/**
 * packages/herdr/src/downtime-watchdog.ts — the watchdog run entry and
 * verdict renderers (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * `runWatchdog` takes one read-only snapshot through the injected
 * `WatchdogDeps` boundary and classifies it into exactly one fault verdict.
 * The renderers produce the human and `--json` forms; both are pure functions
 * of the verdict so the CLI and tests share one formatting contract.
 *
 * Strictly read-only in this slice: no remediation, no notification, no
 * mutation seam call.
 */

import { classifyWatchdogSnapshot, type WatchdogClassifyOptions } from './downtime-watchdog.classifier.js';
import {
  collectWatchdogSnapshot,
  type WatchdogCollectOptions,
} from './downtime-watchdog.snapshot.js';
import type { WatchdogDeps } from './downtime-watchdog.deps.js';
import type { WatchdogEvidence, WatchdogSnapshot, WatchdogVerdict } from './downtime-watchdog.types.js';

export type { WatchdogCollectOptions } from './downtime-watchdog.snapshot.js';
export type { WatchdogClassifyOptions } from './downtime-watchdog.classifier.js';

/** One watchdog run result: the read-only snapshot and its single verdict. */
export interface WatchdogRunResult {
  snapshot: WatchdogSnapshot;
  verdict: WatchdogVerdict;
}

/** Options for one watchdog run (collect + classify). */
export interface WatchdogRunOptions extends WatchdogCollectOptions {
  classify?: WatchdogClassifyOptions;
}

/**
 * Run the watchdog once: collect one read-only snapshot through the injected
 * boundary, then classify it. Never mutates (the boundary's mutation seam is
 * not called), never throws on missing/unreadable sources.
 */
export async function runWatchdog(
  deps: WatchdogDeps,
  options: WatchdogRunOptions = {},
): Promise<WatchdogRunResult> {
  const { classify, ...collectOptions } = options;
  const snapshot = await collectWatchdogSnapshot(deps, collectOptions);
  const verdict = classifyWatchdogSnapshot(snapshot, classify);
  return { snapshot, verdict };
}

/** Format the verdict as deterministic JSON (`--json` form). */
export function formatWatchdogVerdictJson(verdict: WatchdogVerdict): string {
  return JSON.stringify(verdict, null, 2);
}

/** Render one indented evidence line. */
function evidenceLine(label: string, value: string): string {
  return `  ${label}: ${value}`;
}

/**
 * Format the verdict as the human-readable report: the single fault class,
 * whether it is a stall, a one-line summary, and the evidence fields.
 */
export function formatWatchdogVerdictHuman(verdict: WatchdogVerdict): string {
  const e: WatchdogEvidence = verdict.evidence;
  const lines: string[] = [];
  lines.push(`Downtime watchdog — ${verdict.observedAt}`);
  lines.push(`Verdict: ${verdict.faultClass} (${verdict.stall ? 'STALL' : 'not a stall'})`);
  lines.push(`Summary: ${verdict.summary}`);
  lines.push('Evidence:');

  const freeSlots = e.freeSlots === null ? 'unknown' : `${e.freeSlots}/${e.totalSlots}`;
  lines.push(evidenceLine('free slots', freeSlots));
  lines.push(
    evidenceLine(
      'implement cap',
      `${e.implementCap.inFlight}/${e.implementCap.cap}${e.implementCap.full ? ' (full)' : ''}`,
    ),
  );
  lines.push(
    evidenceLine(
      'offers',
      `${e.admissibleOfferCount} admissible, ${e.gatedOfferCount} gated (of ${e.totalOfferCount})`,
    ),
  );
  lines.push(
    evidenceLine(
      'last dispatch',
      e.lastDispatchAt === null
        ? 'none recorded'
        : `${e.lastDispatchAt} (${e.lastDispatchAgeSeconds ?? 'n/a'}s ago)`,
    ),
  );
  lines.push(evidenceLine('decision rows', `${e.decisionWindowRowCount} in window, ${e.dispatchRowCount} dispatched`));
  if (e.stuckRoot !== undefined) lines.push(evidenceLine('stuck root', e.stuckRoot));
  if (e.dominantSelectedRoot !== undefined) {
    lines.push(
      evidenceLine(
        'dominant selected root',
        `${e.dominantSelectedRoot} (${e.dominantSelectedRootCount ?? 0})`,
      ),
    );
  }
  if (e.dominantReason !== undefined) {
    lines.push(evidenceLine('dominant reason', `${e.dominantReason} (${e.dominantReasonCount ?? 0})`));
  }
  if (e.cursorLastChargedAt !== undefined) {
    lines.push(evidenceLine('cursor last charged', e.cursorLastChargedAt));
  }
  lines.push(evidenceLine('in-flight panes', `${e.inFlightPanes}${e.inFlightPaneIds.length > 0 ? ` (${e.inFlightPaneIds.join(', ')})` : ''}`));
  lines.push(
    evidenceLine(
      'leader',
      e.leaderId === null ? 'none' : `${e.leaderId}${e.leaseValid ? '' : ' (expired)'}`,
    ),
  );
  lines.push(evidenceLine('instances checking in', String(e.instancesCheckingIn)));
  lines.push(
    evidenceLine(
      'proxy',
      e.proxy.running
        ? `${e.proxy.availableSlots}/${e.proxy.totalSlots} slots, ${e.proxy.capacityHint}, idle age ${e.proxy.idleAgeSeconds}s (threshold ${e.proxy.idleAgeThresholdSeconds}s)`
        : 'unavailable',
    ),
  );
  lines.push(
    evidenceLine(
      'holds',
      e.activeHolds.length > 0 ? e.activeHolds.join(', ') : 'none',
    ),
  );
  if (e.auditAvailability !== undefined && e.auditAvailability !== null) {
    lines.push(
      evidenceLine(
        'audit availability',
        `available=${String(e.auditAvailability.available)} live=${e.auditAvailability.live}/${e.auditAvailability.cap}${e.auditAvailability.reason ? ` reason=${e.auditAvailability.reason}` : ''}`,
      ),
    );
  }
  if (e.budget !== undefined && e.budget !== null) {
    const kinds = Object.keys(e.budget.caps).sort();
    const text = kinds
      .map((kind) => `${kind} ${e.budget?.liveByKind[kind] ?? 0}/${e.budget?.caps[kind]}`)
      .join(', ');
    lines.push(evidenceLine('host budget', text));
  }
  if (e.hostCpu !== undefined && e.hostCpu !== null) {
    lines.push(
      evidenceLine(
        'host cpu',
        `load1 ${e.hostCpu.load1} over ${e.hostCpu.cores} core(s)${e.hostCpu.percent === null ? '' : ` (${Math.round(e.hostCpu.percent)}%)`}`,
      ),
    );
  }
  lines.push(evidenceLine('wl-error evidence', String(e.wlErrorCount)));
  return lines.join('\n');
}
