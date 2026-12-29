/**
 * packages/herdr/src/project-workspaces.reconcile.ts — pure reconciliation
 * planner and persisted applier for the per-root project-workspace map
 * (WL-0MXEYUIK0005XO43 AC1/AC2/AC4; I2 WL-0MXH19ZTH0086JF7).
 *
 * Single responsibility: compare the durable root→workspace registration map
 * against the live `Work Items` pane list and emit a deterministic plan of
 * refresh / prune / register actions (pure), then apply that plan through the
 * existing atomic persistence helpers (write-through, fail-safe).
 *
 * Contract and frozen rules live in `project-workspaces.reconcile.test.ts`:
 *
 *  - Root normalisation is shared with `dispatcher-anchor.placement.ts`
 *    (`normalizeRoot`), never a second vocabulary.
 *  - Candidate selection for one normalised root is deterministic: the
 *    focused pane wins, otherwise the highest pane id wins (the inverse of
 *    the placement resolver's lowest-id ambiguity rule, deliberately — here
 *    reconciliation wants the newest live pane).
 *  - Actions are emitted in descending normalised-root order so the plan is
 *    identical regardless of object/list iteration order.
 *  - The planner is pure: no file, clock or CLI reads; identical inputs
 *    return deeply equal plans and inputs are never mutated.
 *  - Fail-safe: a `null`/unreadable registration map or live pane list yields
 *    an empty plan with a machine-readable `skipReason`; neither planner nor
 *    applier ever throws across the module boundary.
 *  - The applier writes no file for an empty plan; for real actions it
 *    records `reconciledAt` at map level so each record's `updatedAt` keeps
 *    its documented meaning ("last successful live plugin-pane match").
 */

import { PLUGIN_PANE_LABEL } from './dispatcher-anchor.contract.js';
import type {
  ProjectWorkspaceRecord,
  ProjectWorkspacesByRoot,
} from './dispatcher-anchor.contract.js';
import { normalizeRoot } from './dispatcher-anchor.placement.js';
import {
  markProjectWorkspacesReconciledAt,
  removeProjectWorkspace,
  upsertProjectWorkspace,
} from './dispatcher-anchor.persistence.js';

export interface LiveWorklistPane {
  paneId: string;
  workspaceId: string;
  tabId: string;
  /** Logical worklog root the pane advertises (HERDR_RESOLVED_CWD), not normalised. */
  root: string;
  /** True when the pane is focused in its workspace. */
  focused: boolean;
  /**
   * Optional pane label. Callers normally pre-filter to `Work Items` panes;
   * when supplied, any other label is ignored defensively (AC6).
   */
  label?: string;
}

export type ReconciliationSkipReason =
  | 'registration-unreadable'
  | 'live-panes-unreadable';

export type RefreshAction = {
  action: 'refresh';
  root: string;
  previousPaneId?: string;
  previousWorkspaceId?: string;
  previousTabId?: string;
  workspaceId: string;
  paneId: string;
  tabId: string;
};

export type PruneAction = {
  action: 'prune';
  root: string;
  previousPaneId?: string;
  previousWorkspaceId?: string;
  previousTabId?: string;
  reason: 'no-live-worklist-pane';
};

export type RegisterAction = {
  action: 'register';
  root: string;
  workspaceId: string;
  paneId: string;
  tabId: string;
};

export type RegistrationReconcileAction =
  | RefreshAction
  | PruneAction
  | RegisterAction;

export interface RegistrationReconciliationPlan {
  actions: RegistrationReconcileAction[];
  skipReason?: ReconciliationSkipReason;
}

export interface RegistrationReconcileApplyResult {
  /** Actions successfully written to the durable map (0 when nothing changed). */
  applied: number;
  /** True only when the map file was actually written. */
  written: boolean;
  /** Map-level reconciliation instant (`reconciledAt`), when one was written. */
  reconciledAt?: string;
  /** True when a write failed — reported, never thrown (AC4). */
  failed?: boolean;
}

interface LiveCandidate {
  paneId: string;
  workspaceId: string;
  tabId: string;
  root: string;
  focused: boolean;
}

function isRecordObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Previous registration ids carried on refresh/prune actions for warnings. */
function previousFields(record: ProjectWorkspaceRecord): {
  previousPaneId?: string;
  previousWorkspaceId?: string;
  previousTabId?: string;
} {
  return {
    ...(record.paneId !== undefined ? { previousPaneId: record.paneId } : {}),
    ...(record.tabId !== undefined ? { previousTabId: record.tabId } : {}),
    ...(record.workspaceId !== ''
      ? { previousWorkspaceId: record.workspaceId }
      : {}),
  };
}

/**
 * Deterministic candidate rule: focused first, then highest pane id (ties
 * broken by workspace/tab id, descending, so the result is total and stable).
 */
function chooseCandidate(candidates: readonly LiveCandidate[]): LiveCandidate {
  const ordered = [...candidates].sort((a, b) => {
    if (a.focused !== b.focused) return a.focused ? -1 : 1;
    if (a.paneId !== b.paneId) return a.paneId < b.paneId ? 1 : -1;
    if (a.workspaceId !== b.workspaceId) return a.workspaceId < b.workspaceId ? 1 : -1;
    if (a.tabId !== b.tabId) return a.tabId < b.tabId ? 1 : -1;
    return 0;
  });
  return ordered[0]!;
}

/**
 * Pure reconciliation planner. Compares the durable registration map with the
 * live `Work Items` pane list and returns a deterministic action plan.
 * Never throws; malformed/unreadable inputs yield an empty plan with a
 * machine-readable `skipReason`.
 */
export function planProjectWorkspaceReconciliation(
  registered: ProjectWorkspacesByRoot | null,
  livePanes: readonly LiveWorklistPane[] | null,
): RegistrationReconciliationPlan {
  const regInput = registered as unknown;
  if (!isRecordObject(regInput)) {
    return { actions: [], skipReason: 'registration-unreadable' };
  }
  const byRootRaw = regInput.byRoot;
  if (!isRecordObject(byRootRaw)) {
    return { actions: [], skipReason: 'registration-unreadable' };
  }
  if (livePanes === null || !Array.isArray(livePanes)) {
    return { actions: [], skipReason: 'live-panes-unreadable' };
  }

  try {
    // Normalised registrations: one record per normalised root, first key
    // wins deterministically on duplicate raw keys.
    const registrations = new Map<string, ProjectWorkspaceRecord>();
    for (const key of Object.keys(byRootRaw).sort()) {
      const rawRecord = byRootRaw[key];
      if (!isRecordObject(rawRecord)) continue;
      const workspaceId = rawRecord.workspaceId;
      if (typeof workspaceId !== 'string' || workspaceId === '') continue;
      const normalised = normalizeRoot(key);
      if (normalised === '' || registrations.has(normalised)) continue;
      const record: ProjectWorkspaceRecord = { workspaceId };
      if (typeof rawRecord.paneId === 'string' && rawRecord.paneId !== '') {
        record.paneId = rawRecord.paneId;
      }
      if (typeof rawRecord.tabId === 'string' && rawRecord.tabId !== '') {
        record.tabId = rawRecord.tabId;
      }
      if (typeof rawRecord.updatedAt === 'string' && rawRecord.updatedAt !== '') {
        record.updatedAt = rawRecord.updatedAt;
      }
      registrations.set(normalised, record);
    }

    // Live worklist panes grouped by normalised logical root.
    const liveByRoot = new Map<string, LiveCandidate[]>();
    for (const element of livePanes as readonly unknown[]) {
      if (!isRecordObject(element)) continue;
      const label = element.label;
      if (label !== undefined && label !== PLUGIN_PANE_LABEL) continue;
      const paneId = element.paneId;
      const workspaceId = element.workspaceId;
      const tabId = element.tabId;
      const rawRoot = element.root;
      if (typeof paneId !== 'string' || paneId === '') continue;
      if (typeof workspaceId !== 'string' || workspaceId === '') continue;
      if (typeof tabId !== 'string' || tabId === '') continue;
      if (typeof rawRoot !== 'string' || rawRoot === '') continue;
      const root = normalizeRoot(rawRoot);
      if (root === '') continue;
      const candidate: LiveCandidate = {
        paneId,
        workspaceId,
        tabId,
        root,
        focused: element.focused === true,
      };
      const existing = liveByRoot.get(root);
      if (existing !== undefined) existing.push(candidate);
      else liveByRoot.set(root, [candidate]);
    }

    const roots = new Set<string>();
    for (const root of registrations.keys()) roots.add(root);
    for (const root of liveByRoot.keys()) roots.add(root);
    // Descending normalised-root order: one deterministic sequence covering
    // refresh, prune and register actions.
    const orderedRoots = [...roots].sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));

    const actions: RegistrationReconcileAction[] = [];
    for (const root of orderedRoots) {
      const record = registrations.get(root);
      const candidates = liveByRoot.get(root) ?? [];
      if (record === undefined) {
        // Live Work Items pane for an unregistered (normalised) root.
        if (candidates.length === 0) continue;
        const chosen = chooseCandidate(candidates);
        actions.push({
          action: 'register',
          root,
          workspaceId: chosen.workspaceId,
          paneId: chosen.paneId,
          tabId: chosen.tabId,
        });
        continue;
      }
      if (candidates.length === 0) {
        // Registered root with no live Work Items pane: prune with reason.
        actions.push({
          action: 'prune',
          root,
          ...previousFields(record),
          reason: 'no-live-worklist-pane',
        });
        continue;
      }
      if (
        record.paneId !== undefined &&
        candidates.some((candidate) => candidate.paneId === record.paneId)
      ) {
        // Registration already points at a live pane for this root.
        continue;
      }
      const chosen = chooseCandidate(candidates);
      actions.push({
        action: 'refresh',
        root,
        ...previousFields(record),
        workspaceId: chosen.workspaceId,
        paneId: chosen.paneId,
        tabId: chosen.tabId,
      });
    }

    return { actions };
  } catch {
    return { actions: [], skipReason: 'registration-unreadable' };
  }
}

/**
 * Persisted applier. Writes refresh/register through `upsertProjectWorkspace`
 * and prune through `removeProjectWorkspace`; records reconciliation time
 * separately at map level (`reconciledAt`). An empty plan performs zero
 * writes. Any I/O failure is reported via `failed: true` and never thrown.
 */
export function applyProjectWorkspaceReconciliation(
  dir: string,
  plan: RegistrationReconciliationPlan,
  now?: string,
): RegistrationReconcileApplyResult {
  try {
    const planInput = plan as unknown;
    if (!isRecordObject(planInput) || !Array.isArray(planInput.actions)) {
      return { applied: 0, written: false, failed: true };
    }
    if (planInput.actions.length === 0) {
      return { applied: 0, written: false };
    }
    const stamp =
      typeof now === 'string' && now !== '' ? now : new Date().toISOString();

    let applied = 0;
    let written = false;
    let failed = false;

    for (const rawAction of planInput.actions as readonly unknown[]) {
      if (!isRecordObject(rawAction)) {
        failed = true;
        continue;
      }
      const kind = rawAction.action;
      const root = rawAction.root;
      if (typeof root !== 'string' || root === '') {
        failed = true;
        continue;
      }
      try {
        let ok = false;
        if (kind === 'refresh' || kind === 'register') {
          const workspaceId = rawAction.workspaceId;
          const paneId = rawAction.paneId;
          const tabId = rawAction.tabId;
          if (
            typeof workspaceId !== 'string' ||
            workspaceId === '' ||
            typeof paneId !== 'string' ||
            paneId === '' ||
            typeof tabId !== 'string' ||
            tabId === ''
          ) {
            failed = true;
            continue;
          }
          ok = upsertProjectWorkspace(dir, root, {
            workspaceId,
            paneId,
            tabId,
            updatedAt: stamp,
          });
        } else if (kind === 'prune') {
          ok = removeProjectWorkspace(dir, root);
        } else {
          failed = true;
          continue;
        }
        if (ok) {
          applied += 1;
          written = true;
        } else {
          failed = true;
        }
      } catch {
        failed = true;
      }
    }

    let reconciledAtWritten = false;
    if (applied > 0) {
      try {
        reconciledAtWritten = markProjectWorkspacesReconciledAt(dir, stamp);
      } catch {
        reconciledAtWritten = false;
      }
      if (!reconciledAtWritten) failed = true;
    }

    const result: RegistrationReconcileApplyResult = { applied, written };
    if (reconciledAtWritten) result.reconciledAt = stamp;
    if (failed) result.failed = true;
    return result;
  } catch {
    return { applied: 0, written: false, failed: true };
  }
}
