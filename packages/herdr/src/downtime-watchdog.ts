/**
 * packages/herdr/src/downtime-watchdog.ts — the watchdog run entry and
 * verdict renderers (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * `runWatchdog` takes one read-only snapshot through the injected
 * `WatchdogDeps` boundary and classifies it into exactly one fault verdict.
 * The renderers produce the human and `--json` forms; both are pure functions
 * of the verdict so the CLI and tests share one formatting contract.
 *
 * The snapshot + classification are strictly read-only. Remediation is
 * evaluated through the bounded, allow-listed remediation module
 * (WL-0MXZCT5SA005EBU1): `--dry-run` is the default, so a plain run never
 * calls the mutation seam; only an explicit `dryRun: false` with an allowed
 * root can charge the fair-share cursor.
 */

import { classifyWatchdogSnapshot, type WatchdogClassifyOptions } from './downtime-watchdog.classifier.js';
import {
  collectWatchdogSnapshot,
  type WatchdogCollectOptions,
} from './downtime-watchdog.snapshot.js';
import type { WatchdogDeps } from './downtime-watchdog.deps.js';
import {
  remediateWatchdogVerdict,
  type WatchdogRemediationOutcome,
} from './downtime-watchdog.remediation.js';
import {
  escalateWatchdogVerdict,
  type WatchdogEscalationOutcome,
} from './downtime-watchdog.escalation.js';
import { getMachineCoordinationDir } from './machine-coordination.js';
import type { WatchdogEvidence, WatchdogSnapshot, WatchdogVerdict } from './downtime-watchdog.types.js';

export type { WatchdogCollectOptions } from './downtime-watchdog.snapshot.js';
export type { WatchdogClassifyOptions } from './downtime-watchdog.classifier.js';

/** One watchdog run result: snapshot, verdict, remediation and escalation outcomes. */
export interface WatchdogRunResult {
  snapshot: WatchdogSnapshot;
  verdict: WatchdogVerdict;
  remediation: WatchdogRemediationOutcome;
  escalation: WatchdogEscalationOutcome;
}

/** Options for one watchdog run (collect + classify + remediation + escalation). */
export interface WatchdogRunOptions extends WatchdogCollectOptions {
  classify?: WatchdogClassifyOptions;
  /** Default true: report only, never mutate and never send webhooks. */
  dryRun?: boolean;
  /** Per-root allow list; empty allows nothing (fail-closed). */
  allowedRoots?: readonly string[];
  /** Project root for the Discord webhook config precedence chain. */
  projectRoot?: string;
  privateConfigPath?: string;
  projectConfigPath?: string;
  globalConfigPath?: string;
  owningWorkItemId?: string;
}

/**
 * Run the watchdog once: collect one read-only snapshot through the injected
 * boundary, classify it, then evaluate the bounded allow-listed remediation.
 * Dry-run is the default, so a plain run never calls the mutation seam.
 */
export async function runWatchdog(
  deps: WatchdogDeps,
  options: WatchdogRunOptions = {},
): Promise<WatchdogRunResult> {
  const {
    classify,
    dryRun,
    allowedRoots,
    projectRoot,
    privateConfigPath,
    projectConfigPath,
    globalConfigPath,
    owningWorkItemId,
    ...collectOptions
  } = options;
  const snapshot = await collectWatchdogSnapshot(deps, collectOptions);
  const verdict = classifyWatchdogSnapshot(snapshot, classify);
  const coordinationDir =
    options.coordinationDir !== undefined
      ? options.coordinationDir
      : getMachineCoordinationDir();
  const remediation = await remediateWatchdogVerdict(deps, verdict, {
    coordinationDir,
    now: verdict.observedAt,
    dryRun,
    allowedRoots,
  });
  const escalation = await escalateWatchdogVerdict(deps, verdict, {
    coordinationDir,
    now: verdict.observedAt,
    dryRun,
    remediation,
    projectRoot,
    privateConfigPath,
    projectConfigPath,
    globalConfigPath,
    owningWorkItemId,
  });
  return { snapshot, verdict, remediation, escalation };
}

/** Format the verdict as deterministic JSON (`--json` form). */
export function formatWatchdogVerdictJson(verdict: WatchdogVerdict): string {
  return JSON.stringify(verdict, null, 2);
}

/** Format one full run (verdict + remediation) as deterministic JSON. */
export function formatWatchdogRunJson(result: WatchdogRunResult): string {
  return JSON.stringify(
    {
      ...result.verdict,
      remediation: result.remediation,
      escalation: result.escalation,
    },
    null,
    2,
  );
}

/** Render the escalation outcome as human-readable lines. */
export function formatWatchdogEscalationHuman(
  outcome: WatchdogEscalationOutcome,
): string {
  const lines: string[] = [];
  lines.push(`Escalation: ${outcome.reason} (${outcome.faultClass})`);
  lines.push(`  detail: ${outcome.detail}`);
  if (outcome.action !== null) lines.push(`  action: ${outcome.action}`);
  if (outcome.episodeId !== null) lines.push(`  episode: ${outcome.episodeId}`);
  lines.push(`  delivered: ${String(outcome.delivered)}`);
  return lines.join('\n');
}

/** Render the remediation outcome as human-readable lines. */
export function formatWatchdogRemediationHuman(
  outcome: WatchdogRemediationOutcome,
): string {
  const lines: string[] = [];
  lines.push(`Remediation: ${outcome.reason} (${outcome.faultClass})`);
  lines.push(`  detail: ${outcome.detail}`);
  if (outcome.root !== null) lines.push(`  root: ${outcome.root}`);
  if (outcome.episodeId !== null) lines.push(`  episode: ${outcome.episodeId}`);
  lines.push(
    `  attempted: ${String(outcome.attempted)}, applied: ${String(outcome.applied)}, escalated: ${String(outcome.escalated)}`,
  );
  return lines.join('\n');
}

/** Format one full run (verdict + remediation + escalation) as the human report. */
export function formatWatchdogRunHuman(result: WatchdogRunResult): string {
  return `${formatWatchdogVerdictHuman(result.verdict)}\n${formatWatchdogRemediationHuman(result.remediation)}\n${formatWatchdogEscalationHuman(result.escalation)}`;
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
