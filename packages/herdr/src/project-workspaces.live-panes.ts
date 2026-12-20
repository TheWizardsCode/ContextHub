/**
 * packages/herdr/src/project-workspaces.live-panes.ts — live `Work Items`
 * pane discovery for registration reconciliation (WL-0MXH1A2BP002OBCX).
 *
 * Single responsibility: read the machine-wide `herdr pane list`, filter to
 * `PLUGIN_PANE_LABEL` panes, and resolve each pane's logical worklog root from
 * `HERDR_RESOLVED_CWD` the same way `dispatcher-anchor.placement.ts` reads it.
 * Fail-safe: any CLI/parse/env failure returns `null` so the leader skips
 * reconciliation rather than planning from a partial view.
 */

import { PLUGIN_PANE_LABEL } from './dispatcher-anchor.contract.js';
import { parseProcEnviron } from './dispatcher-anchor.cli-parsers.js';
import {
  getPaneProcessInfo,
  listMachinePanes,
  readProcEnvironFile,
} from './dispatcher-anchor.herdr-cli.js';
import type { LiveWorklistPane } from './project-workspaces.reconcile.js';

export async function listLiveWorklistPanes(
  cwd: string,
): Promise<LiveWorklistPane[] | null> {
  let panes;
  try {
    panes = await listMachinePanes(cwd);
  } catch {
    return null;
  }
  if (panes === null) return null;

  const out: LiveWorklistPane[] = [];
  for (const pane of panes) {
    if (pane.label !== PLUGIN_PANE_LABEL) continue;
    let info;
    try {
      info = await getPaneProcessInfo(cwd, pane.paneId);
    } catch {
      return null;
    }
    if (info === null || info.shellPid === '') return null;
    const rawEnv = readProcEnvironFile(info.shellPid);
    if (rawEnv === null) return null;
    const env = parseProcEnviron(rawEnv);
    const root = env.HERDR_RESOLVED_CWD;
    if (typeof root !== 'string' || root === '') return null;
    out.push({
      paneId: pane.paneId,
      workspaceId: pane.workspaceId,
      tabId: pane.tabId,
      root,
      focused: pane.focused === true,
      label: pane.label,
    });
  }
  return out;
}
