/**
 * packages/herdr/src/downtime-worker.dispatch-placement.ts — dispatch pane
 * placement resolution and placeholder root-pane cleanup.
 *
 * Single responsibility: the `dispatchClaimedTier` placement step — resolve the
 * anchor pane a dispatch pane must split from (project workspace + item-ID tab,
 * per-prefix `Dispatcher` tab, then the retained single `Dispatcher` anchor)
 * and, fail-safely, close the placeholder root pane that a tab is provisioned
 * with once it is no longer needed.
 *
 * Extracted from `downtime-worker.dispatch-claims.ts` (WL-0MW5JE0SZ0057K30) so
 * that module stays inside the split-guard line ceiling; the extraction is
 * behaviour-preserving. The module answers three questions only:
 *
 *  - **Where?** `resolveDispatchPlacement` walks the documented precedence and
 *    either yields the anchor (a tab root pane or the persisted Dispatcher
 *    anchor) or fails closed with `{ ok: false }` — never the leader's pane and
 *    never another project's workspace.
 *  - **Nothing left behind?** `closePlaceholderRootPaneBestEffort` closes a
 *    tab's empty root pane once a dispatch pane exists — or once the dispatch
 *    needed it and then aborted (marker-write failure, spawn failure) — using
 *    a fail-safe liveness gate so a reused tab's live anchor is never closed.
 *  - **Is the `Dispatcher` workspace's initial terminal still there?** A
 *    scheduled-prompt dispatch repoints the persisted anchor at its spawned
 *    pane and then retires the workspace's auto-provisioned root pane
 *    (`retireDispatcherInitialTerminalBestEffort`, WL-0MXHFEBNT007UPFW), behind
 *    the same fail-safe liveness gate.
 *
 * Layering: imports the anchor contract/types and `countRunningDowntimePanes`
 * from concrete siblings; never the `downtime-worker.js` barrel (which would
 * invert the layering for the split-family modules).
 */

import type {
  DispatcherAnchor,
  DispatcherPrefixTabAnchor,
  ItemTabAnchor,
  ProjectWorkspaceTarget,
} from './dispatcher-anchor.js';
import { readAnchor, writeAnchor } from './dispatcher-anchor.persistence.js';
import { getMachineCoordinationDir } from './machine-coordination.js';
import type { DowntimeDispatchDeps } from './downtime-worker.dispatch-contract.js';
import { countRunningDowntimePanes } from './downtime-worker.pane.js';

/**
 * Placement-failure detail vocabulary naming the exact fail-closed boundary
 * of an `anchor-unavailable` verdict (WL-0MWHCUZ5C000I7S6, parent
 * WL-0MWH50EN4007C6YH AC6). Structurally identical to the family-local
 * alias in `dispatcher-anchor.contract.ts` and to the deps contracts'
 * local unions — cross-referenced by comment; the barrel exports neither,
 * so no consumer imports a non-barrelled symbol (split guard, 38 exports).
 * TypeScript's structural typing makes them assignable wherever they meet.
 * The sibling mismatch item extends the union with `project-workspace-mismatch`
 * (WL-0MWHCV3PR002WSQM) — see {@link ProjectWorkspaceMismatch}.
 */
export type PlacementFailureDetail =
  | 'persisted-workspace-missing'
  | 'herdr-unreadable'
  | 'dispatcher-workspace-unprovisionable'
  | 'prefix-empty'
  | 'item-tab-unavailable'
  | 'project-workspace-mismatch';

/**
 * Primary-path near-miss diagnostic (WL-0MWHCV3PR002WSQM): `resolveProjectWorkspace`
 * failed to match the item's worklog root, but at least one plugin pane
 * reported a DIFFERENT non-empty `HERDR_RESOLVED_CWD`. The record names the
 * expected root, the actual `HERDR_RESOLVED_CWD` and the pane/workspace ids
 * so the ContextHub-style misplacement (pane reporting `…/packages/herdr`
 * for the worklog root `…/ContextHub`) is diagnosable from the decision log
 * instead of looking like "no plugin pane". Diagnostic-only — the matching
 * rule stays exact-root (never a wrong-workspace match). Structurally
 * identical to the resolver's module-local report record and to the copies on
 * the deps contracts / dispatch event.
 */
export interface ProjectWorkspaceMismatch {
  expectedRoot: string;
  actualRoot: string;
  paneId: string;
  workspaceId: string;
}

/**
 * Why `resolveProjectWorkspace` returned `null` (WL-0MWHW3PKX0048ZYL AC3),
 * collected through the optional trailing `reportFallbackReason` callback and
 * forwarded onto the placement result / dispatch marker so a `Dispatcher`
 * fallback placement is observable and attributable. Structurally identical
 * to the contract's `ProjectWorkspaceFallbackReason` — the barrel exports
 * neither, so each module declares its own copy.
 */
export type ProjectWorkspaceFallbackReason =
  | 'project-workspace-mismatch'
  | 'project-workspace-missing'
  | 'no-project-workspace'
  | 'herdr-unreadable';

/**
 * A resolved placement.
 *
 * `anchorId` absent means "no anchor": legacy/test callers that wire no
 * placement dep keep the historical current-pane split behaviour.
 */
export interface DispatchPlacement {
  /** Pane the dispatch pane splits from (absent → current-pane behaviour). */
  anchorId?: string;
  /**
   * True when `anchorId` is a TAB ROOT pane (a project item tab or a
   * per-prefix Dispatcher tab). Tab roots are provisioned with herdr's initial
   * root pane (an empty bash pane) which is only needed as the split anchor for
   * the FIRST dispatch — it is closed once the dispatch pane spawns, and on the
   * pre-spawn abort paths. The legacy Dispatcher fallback anchor is
   * deliberately exempt: its root pane is the persisted dispatch anchor and
   * closing it would trigger a blank re-provision loop.
   */
  anchorIsTabRoot: boolean;
  /**
   * Primary-path near-miss diagnostic (WL-0MWHCV3PR002WSQM AC4): present when
   * the primary path did NOT resolve — `resolveProjectWorkspace` matched no
   * pane for the item's worklog root but at least one plugin pane reported a
   * DIFFERENT `HERDR_RESOLVED_CWD` (expected vs actual). Forwarded onto the
   * decision entry (the dispatch marker on success, the outcome fields on a
   * refusal) so a successful Dispatcher fallback placement STILL logs the
   * mismatch — ContextHub panes land in the Dispatcher `WL` tab until the
   * mismatch is fixed, and the fallback must not hide that.
   */
  projectWorkspaceMismatch?: ProjectWorkspaceMismatch;
  /**
   * Why the primary project-workspace path was NOT used
   * (WL-0MWHW3PKX0048ZYL AC3): the reason `resolveProjectWorkspace` reported
   * through its trailing callback (`project-workspace-mismatch` /
   * `project-workspace-missing` / `no-project-workspace` /
   * `herdr-unreadable`). Present ONLY on a SUCCESSFUL fallback placement (the
   * per-prefix `Dispatcher` tab or the legacy anchor) after the primary
   * returned null, so every "separate dispatch worktree" placement is
   * observable and attributable from the dispatch log. Absent when the
   * primary resolved (live match or durable hit) or when no primary resolver
   * is wired.
   */
  placementFallbackReason?: ProjectWorkspaceFallbackReason;
}

/**
 * Placement outcome: a usable anchor, or the fail-closed
 * `anchor-unavailable` verdict with the machine-readable `detail` naming the
 * failing boundary (so the refusal is diagnosable from the log alone).
 */
export type DispatchPlacementResult =
  | ({ ok: true } & DispatchPlacement)
  | {
      ok: false;
      detail: PlacementFailureDetail;
      /** Primary-path near-miss (WL-0MWHCV3PR002WSQM AC4), when recorded. */
      projectWorkspaceMismatch?: ProjectWorkspaceMismatch;
    };

/**
 * Resolve the anchor pane for one dispatch (precedence, WL-0MUR5FUWD00024XN):
 *
 *  1. **Project workspace + item-ID tab (primary)** — `resolveProjectWorkspace`
 *     finds the project's plugin pane, `getItemTabAnchor` ensures/reuses the
 *     tab labelled with the exact work-item id, and that tab's root pane is
 *     the anchor (WL-0MU321YK70035AYT). A workspace that resolves but whose
 *     tab cannot be provisioned fails closed — never a wrong-placement
 *     fallback.
 *  2. **Per-prefix tab in the `Dispatcher` workspace (fallback)** — used only
 *     when no project workspace resolves (WL-0MTRQT482001SNXC). A null/empty
 *     prefix or a null/throw resolution fails closed.
 *  3. **Legacy single `Dispatcher` anchor (retained)** — only when neither
 *     above produces an anchor; used by scheduled prompts and pre-C1 callers.
 *
 * Called AFTER the CAS claim and AFTER host-budget admission
 * (WL-0MW5JE0SZ0057K30): provisioning a tab any earlier left an orphaned
 * placeholder pane whenever one of those gates refused the tick. The caller
 * rolls the claim back when this yields `{ ok: false }`.
 *
 * Fail-closed at every boundary; never throws.
 */
export async function resolveDispatchPlacement(
  deps: DowntimeDispatchDeps,
  opts: { cwd: string; itemId: string },
): Promise<DispatchPlacementResult> {
  let anchorId: string | undefined;
  let anchorIsTabRoot = false;
  // Fallback attribution (WL-0MWHW3PKX0048ZYL AC3): set when a success
  // fallback placement follows a primary-path null.
  let placementFallbackReason: ProjectWorkspaceFallbackReason | undefined;
  // Extract the work-item id prefix (e.g. `WL-0MTO…` → `WL`, `TCE-…` → `TCE`).
  const prefix = opts.itemId.split('-', 1)[0];
  // Per-call collector (WL-0MWHCUZ5C000I7S6): the anchor resolvers report
  // the fail-closed boundary through the optional trailing callback into
  // this local, so no cross-dispatch state is introduced. Last report wins
  // (a recovered workspace's `persisted-workspace-missing` observation is
  // overwritten by a later un-recoverable boundary, and a successful
  // resolution returns `{ok:true}` with no detail at all).
  let placementDetail: PlacementFailureDetail | undefined;
  const reportAnchorDetail = (detail: PlacementFailureDetail): void => {
    placementDetail = detail;
  };
  // Per-call near-miss collector (WL-0MWHCV3PR002WSQM AC4): the project-
  // workspace resolver reports each plugin pane's `HERDR_RESOLVED_CWD`
  // near-miss through its optional trailing callback into this local; FIRST
  // report wins (deterministic, pane-scan order). Only ever set when the
  // primary path returned null (the resolver reports no match), so a
  // successful project-workspace resolution records nothing (AC3).
  let projectWorkspaceMismatch: ProjectWorkspaceMismatch | undefined;
  const reportNearMiss = (nearMiss: ProjectWorkspaceMismatch): void => {
    projectWorkspaceMismatch ??= nearMiss;
  };
  // Per-call fallback-reason collector (WL-0MWHW3PKX0048ZYL AC3): the
  // project-workspace resolver reports WHY it returned null through its
  // optional trailing callback into this local; FIRST report wins. Only ever
  // set when the primary path returned null, so a successful project-workspace
  // resolution records nothing (and no fallback placement happens).
  let projectFallbackReason: ProjectWorkspaceFallbackReason | undefined;
  const reportFallbackReason = (reason: ProjectWorkspaceFallbackReason): void => {
    projectFallbackReason ??= reason;
  };

  // ── Primary path: project workspace + item-ID tab ─────────────────────
  // When a project plugin pane resolves for the root, the Dispatcher workspace
  // is NOT used (AC2/AC3). A null resolution falls through to the fallbacks.
  if (typeof deps.resolveProjectWorkspace === 'function') {
    let projectTarget: ProjectWorkspaceTarget | null = null;
    try {
      projectTarget = await deps.resolveProjectWorkspace(
        opts.cwd,
        reportNearMiss,
        reportFallbackReason,
      );
    } catch {
      projectTarget = null; // fail-closed on any resolver error
    }
    if (projectTarget !== null && typeof deps.getItemTabAnchor === 'function') {
      let tabAnchor: ItemTabAnchor | null = null;
      try {
        tabAnchor = await deps.getItemTabAnchor(
          opts.cwd,
          projectTarget.workspaceId,
          opts.itemId,
        );
      } catch {
        tabAnchor = null; // fail-closed
      }
      if (tabAnchor === null) {
        // The workspace resolved but its item tab could not be provisioned:
        // fail closed rather than place a project pane in the Dispatcher
        // workspace (never a wrong placement).
        return { ok: false, detail: 'item-tab-unavailable' };
      }
      anchorId = tabAnchor.paneId;
      anchorIsTabRoot = true;
    }
  }

  // ── Fallback: per-prefix tab in the Dispatcher workspace (AC3) ───────
  // When wired, the per-prefix resolver REPLACES the legacy single anchor — a
  // null/failed resolution is 'anchor-unavailable' and NEVER falls back to the
  // legacy Dispatcher anchor or the leader's pane (fail-safe, never a
  // wrong-tab placement).
  if (anchorId === undefined && typeof deps.getDispatcherTabAnchor === 'function') {
    if (!prefix) {
      // No prefix extractable (empty/invalid id) → cannot route by prefix.
      return {
        ok: false,
        detail: 'prefix-empty',
        ...(projectWorkspaceMismatch !== undefined ? { projectWorkspaceMismatch } : {}),
      };
    }
    let prefixAnchor: DispatcherPrefixTabAnchor | null = null;
    try {
      // The trailing report callback collects the fail-closed boundary the
      // resolver names (prefix-empty / herdr-unreadable / …).
      prefixAnchor = await deps.getDispatcherTabAnchor(
        opts.cwd,
        prefix,
        reportAnchorDetail,
      );
    } catch {
      prefixAnchor = null; // fail-closed — boundary reported by the resolver
    }
    if (prefixAnchor === null) {
      return {
        ok: false,
        detail: placementDetail ?? 'herdr-unreadable',
        ...(projectWorkspaceMismatch !== undefined ? { projectWorkspaceMismatch } : {}),
      };
    }
    anchorId = prefixAnchor.paneId;
    // Per-prefix Dispatcher tabs use herdr's initial root pane as anchor.
    anchorIsTabRoot = true;
    // Fallback attribution (AC3): the primary failed — name why on the
    // successful fallback placement.
    if (projectFallbackReason !== undefined) {
      placementFallbackReason = projectFallbackReason;
    }
  }

  // ── Fallback: legacy Dispatcher single anchor (AC4) ───────────────────
  // When this dep IS wired, a null/failed resolution fails closed — never a
  // current-pane placement. When it is NOT wired (pre-C0 / legacy/test
  // callers), no anchor is set and the spawn uses the legacy current-pane
  // behaviour.
  if (anchorId === undefined && typeof deps.getDispatcherAnchor === 'function') {
    let anchor: DispatcherAnchor | null = null;
    try {
      // The trailing report callback collects the fail-closed boundary the
      // resolver names (herdr-unreadable / …).
      anchor = await deps.getDispatcherAnchor(opts.cwd, reportAnchorDetail);
    } catch {
      anchor = null; // fail-closed on any anchor error
    }
    if (anchor === null) {
      return {
        ok: false,
        detail: placementDetail ?? 'herdr-unreadable',
        // The primary-path near-miss rides along even when the Dispatcher
        // fallback ALSO fails — a fallback failure never hides the recorded
        // mismatch (WL-0MWHCV3PR002WSQM AC4).
        ...(projectWorkspaceMismatch !== undefined ? { projectWorkspaceMismatch } : {}),
      };
    }
    anchorId = anchor.paneId;
    // The legacy Dispatcher anchor is NOT a tab root — it is the persisted
    // dispatch pane and must never be closed.
    anchorIsTabRoot = false;
    // Fallback attribution (AC3): the primary failed — name why on the
    // successful fallback placement.
    if (projectFallbackReason !== undefined) {
      placementFallbackReason = projectFallbackReason;
    }
  }

  return {
    ok: true,
    anchorId,
    anchorIsTabRoot,
    // The primary-path near-miss rides the placement result (and is forwarded
    // onto the dispatch decision entry) even when the Dispatcher fallback
    // subsequently succeeds (WL-0MWHCV3PR002WSQM AC4) — the fallback success
    // must not hide that the primary path near-missed.
    ...(projectWorkspaceMismatch !== undefined ? { projectWorkspaceMismatch } : {}),
    // Fallback attribution (WL-0MWHW3PKX0048ZYL AC3): present ONLY when a
    // Dispatcher-fallback placement succeeded after the primary path returned
    // null — the reason makes the "separate dispatch worktree" placement
    // observable and attributable from the dispatch log.
    ...(placementFallbackReason !== undefined ? { placementFallbackReason } : {}),
  };
}

/**
 * The marker attribution fields for a placement — the near-miss diagnostic
 * (WL-0MWHCV3PR002WSQM AC4) plus the fallback reason
 * (WL-0MWHW3PKX0048ZYL AC3) — as the additive keys a decision entry carries
 * so a successful `Dispatcher` fallback placement is observable and
 * attributable. Pure and tiny; lives here so `dispatch-claims.ts` (which
 * spreads the marker) stays inside the split-guard line ceiling.
 */
export function placementAttribution(
  placement: DispatchPlacement,
): {
  projectWorkspaceMismatch?: ProjectWorkspaceMismatch;
  placementFallbackReason?: ProjectWorkspaceFallbackReason;
} {
  return {
    ...(placement.projectWorkspaceMismatch !== undefined
      ? { projectWorkspaceMismatch: placement.projectWorkspaceMismatch }
      : {}),
    ...(placement.placementFallbackReason !== undefined
      ? { placementFallbackReason: placement.placementFallbackReason }
      : {}),
  };
}

/**
 * The live machine-wide downtime pane ids, or `null` when liveness cannot be
 * confirmed (WL-0MXHFEBNT007UPFW). The SINGLE liveness extraction shared by the
 * placeholder cleanup and the initial-terminal removal, so both obey the same
 * positive-confirmation rule:
 *
 *  - `running.paneIds` (the running DOWNTIME pane ids) is authoritative —
 *    NEVER the machine-wide `records` set (which contains the anchor itself);
 *  - a `records`-only payload is filtered through `countRunningDowntimePanes`;
 *  - a failed, unwired or empty-shaped read is `null` — liveness UNKNOWN, never
 *    "no live panes".
 */
async function liveDowntimePaneIds(
  deps: DowntimeDispatchDeps,
  cwd: string,
): Promise<readonly string[] | null> {
  if (typeof deps.getRunningDowntimePanes !== 'function') return null;
  try {
    const running = await deps.getRunningDowntimePanes(cwd);
    if (!running.ok) return null;
    if (Array.isArray(running.paneIds)) return running.paneIds;
    return running.records !== undefined ? countRunningDowntimePanes(running.records) : null;
  } catch {
    return null;
  }
}

/**
 * Pane ids of one workspace (`herdr pane list --workspace <id>`), or `null`
 * when the read is unavailable (WL-0MXBWWW9K007ROBM).
 *
 * Deliberately workspace-scoped and agent-independent: herdr attaches the Pi
 * agent to the newly spawned pane only ~500 ms AFTER `send-to-pi.sh` renames it
 * and exits (observed live 2027-01-01: split 05.325, rename 05.370, agent
 * detected 05.883). The live-downtime read (`liveDowntimePaneIds`, via
 * `countRunningDowntimePanes`) counts only panes WITH a live agent, so it showed
 * zero new panes at the moment the spawn resolved and the initial terminal was
 * never removed. The workspace pane list sees the pane as soon as it exists.
 */
async function listWorkspacePaneIds(
  deps: DowntimeDispatchDeps,
  cwd: string,
  workspaceId: string,
): Promise<readonly string[] | null> {
  if (typeof deps.listWorkspacePanes !== 'function') return null;
  try {
    const panes = await deps.listWorkspacePanes(cwd, workspaceId);
    return panes === null ? null : panes.map((pane) => pane.paneId);
  } catch {
    return null;
  }
}

/**
 * Snapshot the `Dispatcher` workspace's pane ids immediately BEFORE a scheduled
 * dispatch spawns its pane (WL-0MXHFEBNT007UPFW, WL-0MXBWWW9K007ROBM).
 * Best-effort: an unavailable read resolves `null`, and the success path then
 * treats the spawned pane as unnameable rather than guessing.
 *
 * A snapshot + diff is the only available signal because the downtime spawn is
 * fire-and-forget (`send-to-pi.sh` is passed no `--pane-id-file`, a pinned arg
 * contract) — see {@link retireDispatcherInitialTerminalBestEffort}.
 */
export async function workspacePaneIdsBestEffort(
  deps: DowntimeDispatchDeps,
  cwd: string,
  workspaceId: string | undefined,
): Promise<readonly string[] | null> {
  if (workspaceId === undefined || workspaceId === '') return null;
  return listWorkspacePaneIds(deps, cwd, workspaceId);
}

/**
 * Repoint the persisted `Dispatcher` anchor at a scheduled dispatch's spawned
 * pane, then remove the workspace's initial terminal (WL-0MXHFEBNT007UPFW).
 *
 * `herdr workspace create` always auto-provisions a bash root pane; provisioning
 * adopts it into the `Downtime` tab and records it as the anchor's
 * `initialTerminalPaneId`. Once the Pi session pane exists that root pane is a
 * useless empty terminal beside the live work, so this:
 *
 *  1. **Resolves the spawned pane** — the spawn result's `paneId` when the seam
 *     supplies one, else the single pane that appeared in the WORKSPACE's pane
 *     list between the pre-spawn snapshot and the post-spawn read. The
 *     workspace-scoped list is deliberate: the live-downtime read needs herdr's
 *     agent detection, which lags the spawn (~500 ms in production,
 *     WL-0MXBWWW9K007ROBM).
 *  2. **Repoints FIRST** — atomically rewrites the anchor to
 *     `{ paneId: <spawned>, workspaceId }` (dropping `initialTerminalPaneId`), so
 *     a removed root pane can never make the next dispatch re-provision a fresh
 *     workspace (the WL-0MWH50EN4007C6YH wedge) and a later dispatch performs no
 *     second close.
 *  3. **Closes the captured root pane ONCE**, gated on the same
 *     positive-confirmation rule as {@link closePlaceholderRootPaneBestEffort}:
 *     never a pane the running-dispatch read reports live, and never a close at
 *     all when that read is unavailable.
 *
 * Fail-open and confined: an absent anchor / pending terminal, an unresolved
 * spawned pane, an unwritable anchor or a throwing close is a non-event — the
 * initial terminal stays and the dispatch outcome is unchanged. The pane the
 * anchor now points at is never closed.
 */
export async function retireDispatcherInitialTerminalBestEffort(
  deps: DowntimeDispatchDeps,
  cwd: string,
  anchor: DispatcherAnchor | null,
  workspacePaneIdsBeforeSpawn: readonly string[] | null,
  spawnedPaneId: string | undefined,
): Promise<void> {
  if (typeof deps.closePane !== 'function') return;
  const capturedPaneId = anchor?.initialTerminalPaneId;
  // Nothing is pending: no anchor resolved by this dispatch, or a previous
  // dispatch already retired and cleared the capture (idempotence — never a
  // second close).
  if (anchor === null || capturedPaneId === undefined) return;
  const dir = getMachineCoordinationDir();
  if (dir === null) return;
  try {
    // Only act on the capture THIS dispatch resolved: a racing dispatch that
    // already repointed (and cleared) the anchor must not be overwritten.
    const persisted = readAnchor(dir);
    if (persisted?.initialTerminalPaneId !== capturedPaneId) return;
    const workspacePaneIdsAfterSpawn = await listWorkspacePaneIds(
      deps,
      cwd,
      persisted.workspaceId,
    );
    const paneId = resolveSpawnedPaneId(
      spawnedPaneId,
      workspacePaneIdsAfterSpawn,
      workspacePaneIdsBeforeSpawn,
    );
    // Never repoint at the captured pane itself (nothing would be retired), and
    // never remove the pane the anchor is left pointing at.
    if (paneId === undefined || paneId === capturedPaneId) return;
    if (!writeAnchor(dir, { paneId, workspaceId: persisted.workspaceId })) return;
    // Positive confirmation ONLY: an unreadable liveness read leaves the
    // initial terminal in place (a live agent pane is never closed).
    const liveIds = await liveDowntimePaneIds(deps, cwd);
    if (liveIds === null || liveIds.includes(capturedPaneId)) return;
    await deps.closePane(capturedPaneId, cwd);
  } catch {
    // fail-open: removal never blocks or changes the dispatch outcome
  }
}

/**
 * Name the pane a spawn created: the seam's explicit `paneId`, else the single
 * pane that was not in the workspace before the spawn. Ambiguous (0 or >1 new
 * pane) or an unreadable workspace pane list resolves `undefined` — the caller
 * then leaves the anchor untouched rather than guessing.
 */
function resolveSpawnedPaneId(
  spawnedPaneId: string | undefined,
  workspacePaneIdsAfterSpawn: readonly string[] | null,
  workspacePaneIdsBeforeSpawn: readonly string[] | null,
): string | undefined {
  if (spawnedPaneId !== undefined && spawnedPaneId !== '') return spawnedPaneId;
  if (workspacePaneIdsAfterSpawn === null || workspacePaneIdsBeforeSpawn === null) {
    return undefined;
  }
  const before = new Set(workspacePaneIdsBeforeSpawn);
  const added = workspacePaneIdsAfterSpawn.filter((paneId) => !before.has(paneId));
  return added.length === 1 ? added[0] : undefined;
}

/**
 * Close a dispatch's placeholder tab-root pane, fail-safely and best-effort
 * (WL-0MU2EOHK900425VU, extended to the pre-spawn abort paths by
 * WL-0MW5JE0SZ0057K30).
 *
 * A tab root is herdr's initial empty bash pane, provisioned with the tab and
 * only used as the split anchor for the FIRST dispatch; once a dispatch pane
 * exists (or the dispatch is abandoned) the tab must not keep the blank pane.
 *
 * Fail-safe: the anchor is closed ONLY when liveness POSITIVELY confirms it is
 * not a live downtime pane (see {@link liveDowntimePaneIds}). When liveness
 * cannot be confirmed (query failed/absent) the anchor is left open so a live
 * agent pane is never closed.
 *
 * Fail-open: an absent `closePane` seam, a throwing liveness query or a
 * throwing close is a non-event — cleanup never blocks or changes the dispatch
 * outcome, and never turns a refusal into a strike.
 */
export async function closePlaceholderRootPaneBestEffort(
  deps: DowntimeDispatchDeps,
  opts: { cwd: string; anchorId: string | undefined; anchorIsTabRoot: boolean },
): Promise<void> {
  const { anchorId } = opts;
  if (!opts.anchorIsTabRoot || anchorId === undefined) return;
  if (typeof deps.closePane !== 'function') return;
  try {
    const liveIds = await liveDowntimePaneIds(deps, opts.cwd);
    if (liveIds !== null && !liveIds.includes(anchorId)) {
      await deps.closePane(anchorId, opts.cwd);
    }
  } catch {
    // fail-open: root-pane cleanup must never block the dispatch outcome
  }
}
