/**
 * packages/herdr/src/downtime-worker.registration-reconcile.ts — leader-tick
 * project-workspace registration reconciliation wiring
 * (WL-0MXH1A2BP002OBCX, parent WL-0MXEYUIK0005XO43).
 *
 * Single responsibility: run the I2 planner/applier on the elected leader tick
 * at a bounded cadence, emit one decision-log entry per reconcile action, warn
 * when a swept configured root has no live registration, and return the sweep
 * root universe (configured roots ∪ live worklist-pane roots). Pure wiring:
 * all planning/persistence stays in `project-workspaces.reconcile.ts`.
 *
 * Fail-safe contract: a throw, an unreadable registration file, a missing
 * coordination dir or a `null` pane read skips reconciliation without touching
 * the registration file and never throws across this module boundary.
 */

import * as fs from 'node:fs';
import { join } from 'node:path';
import {
  DISPATCHER_PROJECT_WORKSPACES_FILE,
  PLUGIN_PANE_LABEL,
} from './dispatcher-anchor.contract.js';
import { normalizeRoot } from './dispatcher-anchor.placement.js';
import { readProjectWorkspaces } from './dispatcher-anchor.persistence.js';
import {
  appendCoordinationLogEntry,
  type CoordinationLogEntry,
} from './downtime-log-coordination.js';
import {
  applyProjectWorkspaceReconciliation,
  planProjectWorkspaceReconciliation,
  type LiveWorklistPane,
  type RegistrationReconcileAction,
} from './project-workspaces.reconcile.js';

const RECONCILE_STATE_FILE = 'downtime-registration-reconcile-state.json';
const DEFAULT_RECONCILE_MINUTES = 10;

export interface RegistrationReconcileLeaderDeps {
  listWorklistPanes?(cwd: string): Promise<LiveWorklistPane[] | null>;
  recordDecision?(entry: CoordinationLogEntry, cwd: string): Promise<void>;
}

export interface RegistrationReconcileLeaderOpts {
  cwd: string;
  coordinationDir: string;
  registeredRoots?: readonly string[];
  registrationReconcileMinutes?: number;
}

export interface RegistrationReconcileTickResult {
  registeredRoots?: readonly string[];
}

function cadenceMinutes(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return DEFAULT_RECONCILE_MINUTES;
  }
  return value;
}

function statePath(dir: string): string {
  return join(dir, RECONCILE_STATE_FILE);
}

function readLastReconcileMs(dir: string): number | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath(dir), 'utf8')) as unknown;
    if (typeof parsed !== 'object' || parsed === null) return null;
    const raw = (parsed as Record<string, unknown>).lastReconcileAt;
    if (typeof raw !== 'string') return null;
    const ms = Date.parse(raw);
    return Number.isNaN(ms) ? null : ms;
  } catch {
    return null;
  }
}

function writeLastReconcileMs(dir: string, now: number): void {
  if (!Number.isFinite(now)) return;
  try {
    const file = statePath(dir);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(
      tmp,
      JSON.stringify({ lastReconcileAt: new Date(now).toISOString() }),
      'utf8',
    );
    fs.renameSync(tmp, file);
  } catch {
    // fail-safe: cadence bookkeeping never crashes the leader tick
  }
}

async function emitDecision(
  deps: RegistrationReconcileLeaderDeps,
  cwd: string,
  entry: CoordinationLogEntry,
): Promise<void> {
  try {
    if (typeof deps.recordDecision === 'function') {
      await deps.recordDecision(entry, cwd);
    } else {
      await appendCoordinationLogEntry(cwd, entry);
    }
  } catch {
    // fail-safe: decision logging never crashes the leader tick
  }
}

function previousFields(action: {
  previousPaneId?: string;
  previousWorkspaceId?: string;
  previousTabId?: string;
}): Record<string, string> {
  return {
    ...(action.previousPaneId !== undefined
      ? { previousPaneId: action.previousPaneId }
      : {}),
    ...(action.previousWorkspaceId !== undefined
      ? { previousWorkspaceId: action.previousWorkspaceId }
      : {}),
    ...(action.previousTabId !== undefined
      ? { previousTabId: action.previousTabId }
      : {}),
  };
}

function actionEntry(
  action: RegistrationReconcileAction,
  at: string,
): CoordinationLogEntry {
  const base: CoordinationLogEntry = {
    kind: 'decision',
    operation: 'registration-reconcile',
    worklogRoot: action.root,
    at,
  };
  if (action.action === 'prune') {
    return {
      ...base,
      outcome: 'warning',
      reason: 'registration-prune',
      ...previousFields(action),
      warning: action.reason,
    };
  }
  if (action.action === 'refresh') {
    return {
      ...base,
      outcome: 'applied',
      reason: 'registration-refresh',
      ...previousFields(action),
      paneId: action.paneId,
      workspaceId: action.workspaceId,
      tabId: action.tabId,
    };
  }
  return {
    ...base,
    outcome: 'applied',
    reason: 'registration-register',
    paneId: action.paneId,
    workspaceId: action.workspaceId,
    tabId: action.tabId,
  };
}

function liveRoots(livePanes: readonly LiveWorklistPane[]): string[] {
  const out: string[] = [];
  for (const pane of livePanes) {
    if (pane.label !== undefined && pane.label !== PLUGIN_PANE_LABEL) continue;
    const root = normalizeRoot(pane.root);
    if (root !== '' && !out.includes(root)) out.push(root);
  }
  return out;
}

function mergeRoots(
  configured: readonly string[] | undefined,
  discovered: readonly string[],
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const root of [...(configured ?? []), ...discovered]) {
    const trimmed = root.trim();
    if (trimmed === '' || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

async function warnStaleConfiguredRoots(
  deps: RegistrationReconcileLeaderDeps,
  opts: RegistrationReconcileLeaderOpts,
  configured: readonly string[] | undefined,
  livePanes: readonly LiveWorklistPane[],
  actionRoots: ReadonlySet<string>,
  at: string,
): Promise<void> {
  if (configured === undefined || configured.length === 0) return;
  const registration = readProjectWorkspaces(opts.coordinationDir);
  const regPaneByRoot = new Map<string, string | undefined>();
  for (const [key, record] of Object.entries(registration?.byRoot ?? {})) {
    const root = normalizeRoot(key);
    if (root === '' || regPaneByRoot.has(root)) continue;
    regPaneByRoot.set(root, record.paneId);
  }
  const liveIdsByRoot = new Map<string, Set<string>>();
  for (const pane of livePanes) {
    if (pane.label !== undefined && pane.label !== PLUGIN_PANE_LABEL) continue;
    const root = normalizeRoot(pane.root);
    if (root === '') continue;
    let ids = liveIdsByRoot.get(root);
    if (ids === undefined) {
      ids = new Set<string>();
      liveIdsByRoot.set(root, ids);
    }
    ids.add(pane.paneId);
  }
  for (const configuredRoot of configured) {
    const root = normalizeRoot(configuredRoot);
    if (root === '' || actionRoots.has(root)) continue;
    const previousPaneId = regPaneByRoot.get(root);
    const live = previousPaneId !== undefined && (liveIdsByRoot.get(root)?.has(previousPaneId) ?? false);
    if (live) continue;
    await emitDecision(deps, opts.cwd, {
      kind: 'decision',
      operation: 'registration-reconcile',
      outcome: 'warning',
      reason: 'registration-stale',
      worklogRoot: root,
      ...(previousPaneId !== undefined ? { previousPaneId } : {}),
      at,
    });
  }
}

export async function runLeaderRegistrationReconciliation(
  deps: RegistrationReconcileLeaderDeps,
  opts: RegistrationReconcileLeaderOpts,
  now: number,
): Promise<RegistrationReconcileTickResult> {
  const configured = opts.registeredRoots;
  const unchanged: RegistrationReconcileTickResult =
    configured !== undefined ? { registeredRoots: configured } : {};
  if (typeof deps.listWorklistPanes !== 'function') return unchanged;
  if (cadenceMinutes(opts.registrationReconcileMinutes) <= 0) return unchanged;
  const dir = opts.coordinationDir;
  if (typeof dir !== 'string' || dir === '' || !fs.existsSync(dir)) return unchanged;

  const cadenceMs = cadenceMinutes(opts.registrationReconcileMinutes) * 60_000;
  const last = readLastReconcileMs(dir);
  if (last !== null) {
    const elapsed = now - last;
    if (elapsed >= 0 && elapsed < cadenceMs) return unchanged;
  }

  let livePanes: LiveWorklistPane[] | null = null;
  try {
    livePanes = await deps.listWorklistPanes(opts.cwd);
  } catch {
    livePanes = null;
  }
  if (livePanes === null || !Array.isArray(livePanes)) {
    writeLastReconcileMs(dir, now);
    return unchanged;
  }

  const mapPath = join(dir, DISPATCHER_PROJECT_WORKSPACES_FILE);
  let registeredMap;
  if (fs.existsSync(mapPath)) {
    registeredMap = readProjectWorkspaces(dir);
    if (registeredMap === null) {
      writeLastReconcileMs(dir, now);
      return unchanged;
    }
  } else {
    registeredMap = { byRoot: {} };
  }

  const plan = planProjectWorkspaceReconciliation(registeredMap, livePanes);
  if (plan.skipReason !== undefined) {
    writeLastReconcileMs(dir, now);
    return unchanged;
  }

  const at = new Date(now).toISOString();
  applyProjectWorkspaceReconciliation(dir, plan, at);
  for (const action of plan.actions) {
    await emitDecision(deps, opts.cwd, actionEntry(action, at));
  }
  await warnStaleConfiguredRoots(
    deps,
    opts,
    configured,
    livePanes,
    new Set(plan.actions.map((action) => action.root)),
    at,
  );
  writeLastReconcileMs(dir, now);

  return { registeredRoots: mergeRoots(configured, liveRoots(livePanes)) };
}
