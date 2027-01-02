/**
 * packages/herdr/src/__fixtures__/fake-dispatcher-workspace.ts — an in-memory
 * model of herdr's workspace → tab → pane topology, used to drive the
 * `Dispatcher` initial-terminal removal
 * (WL-0MXHFE77X003GJX7, implementation WL-0MXHFEBNT007UPFW).
 *
 * ## Why a topology model rather than a bare mock
 *
 * The behaviour under test is *topological*: "after the Pi session pane exists,
 * the initial terminal is gone and no empty terminal tab remains". A mock that
 * only records `closePane(...)` cannot answer the tab question, and a per-call
 * expectation cannot prove the `Downtime` tab still holds the live agent pane
 * afterwards. The model therefore owns the real herdr rules below so the tests
 * can read the resulting topology — and it is driven entirely through the
 * production `DispatcherAnchorDeps` seams (`createWorkspace` / `isPaneAlive` /
 * `movePaneToNewTab` / `listTabs` / `listPanes`), never through ad-hoc
 * assertions on a mock's internal state.
 *
 * ## Probe evidence: what closing a tab's last pane does in real herdr
 *
 * Recorded 2026-12-13 against herdr 0.9.5 (protocol 22) on the operator's live
 * session, using throwaway workspaces that were closed again immediately. The
 * model below reproduces exactly these observations.
 *
 * ### Probe 1 — the `Downtime` tab keeps its live pane (the dispatch success case)
 *
 * ```text
 * herdr workspace create --label Probe-A2 --no-focus      → w98, root pane w98:p1
 * herdr pane move w98:p1 --new-tab --label Downtime       → tab w98:t2, pane_count 1
 * herdr pane split w98:p1 --direction down --no-focus     → sibling pane w98:p2
 * herdr tab list --workspace w98
 *   → [{ label: "Downtime", pane_count: 2, tab_id: "w98:t2" }]
 * herdr pane close w98:p1
 * herdr tab list --workspace w98
 *   → [{ label: "Downtime", pane_count: 1, tab_id: "w98:t2" }]
 * ```
 *
 * **Closing the initial root pane while the spawned Pi session pane is a sibling
 * in the same tab leaves the tab in place with the live pane — no empty terminal
 * tab remains, and the workspace survives.** This is exactly the
 * scheduled-dispatch success topology (`send-to-pi.sh --anchor <root>` splits off
 * the anchor), so no extra tab-close call is needed on that path.
 *
 * ### Probe 2 — herdr removes an emptied tab by itself
 *
 * ```text
 * workspace w99: tab "Live" (w99:t2, 1 pane) + tab "Downtime" (w99:t3, 1 pane)
 * herdr pane close w99:p1                (the only pane of w99:t3)
 * herdr tab list --workspace w99
 *   → [{ label: "Live", pane_count: 1, tab_id: "w99:t2" }]
 * ```
 *
 * **herdr closes a tab whose last pane closes — an emptied tab is never left
 * behind, so pinning a separate `tab close` call would be redundant (and racy:
 * the id is already gone).** The pinned "equivalent call" for the removal is
 * therefore the existing `closePane` on the captured initial-terminal pane, and
 * this fixture fails a test that expects an empty tab to persist.
 *
 * ### Probe 3 — closing the last pane of the last tab closes the workspace
 *
 * ```text
 * workspace w96: tab "Downtime" (w96:t2, 1 pane w96:p1)
 * herdr pane close w96:p1
 * herdr tab list --workspace w96 → { error: { code: "workspace_not_found" } }
 * herdr workspace list           → w96 absent
 * ```
 *
 * **The removal must never be attempted while the captured root pane is the
 * workspace's only remaining pane** — closing it would destroy the whole
 * `Dispatcher` workspace and orphan the anchor. The production code only runs
 * the removal on the dispatch success path (the spawned pane is already a
 * sibling), and this fixture removes the workspace in that case so a test that
 * removes the initial terminal before the spawn fails loudly.
 */

import type {
  DispatcherAnchorDeps,
  DispatcherPaneInfo,
  DispatcherTabInfo,
} from '../dispatcher-anchor.js';
import type { RunningPanesResult } from '../downtime-worker.js';

/** One pane in the fake topology. */
export interface FakePane {
  paneId: string;
  tabId: string;
  /** Empty for herdr's auto-provisioned bash root pane. */
  label: string;
  /** Detected agent name (herdr's `agent` field); absent before detection. */
  agent?: string;
  agentStatus?: string;
}

/** One tab in the fake topology (`number` mirrors herdr's display index). */
export interface FakeTab {
  tabId: string;
  label: string;
  number: number;
}

/** One workspace in the fake topology. */
export interface FakeWorkspace {
  workspaceId: string;
  label: string;
  tabs: FakeTab[];
  panes: FakePane[];
}

/** Call log, asserted instead of the individual dep mocks. */
export interface FakeWorkspaceCalls {
  createWorkspace: Array<{ label: string; workspaceId: string; paneId: string }>;
  movePaneToNewTab: Array<{ paneId: string; label: string }>;
  closePane: Array<{ paneId: string }>;
  isPaneAlive: Array<{ paneId: string }>;
}

/**
 * In-memory herdr topology driven through `DispatcherAnchorDeps`.
 *
 * Every accessor is `async` to mirror the production seams. Nothing here is
 * mocked at a higher level: provisioning, adoption and removal all see the same
 * model, so the resulting tab/pane state is the real consequence of the code
 * under test.
 */
export class FakeDispatcherWorkspaceTopology {
  readonly workspaces: FakeWorkspace[] = [];
  readonly calls: FakeWorkspaceCalls = {
    createWorkspace: [],
    movePaneToNewTab: [],
    closePane: [],
    isPaneAlive: [],
  };

  /** Monotonic counters keep ids unique and deterministic (`w1`, `w2`, …). */
  private workspaceSeq = 0;
  private tabSeq = 0;
  private paneSeq = 0;

  /**
   * When set, `closePane` throws instead of closing — the "close failure" path
   * (a `closePane` that throws or reports failure).
   */
  closePaneError: Error | null = null;

  /** Create a workspace, its first tab and its auto-provisioned root pane. */
  async createWorkspace(label: string): Promise<{ workspaceId: string; paneId: string }> {
    this.workspaceSeq += 1;
    const workspaceId = `w${this.workspaceSeq}`;
    this.tabSeq += 1;
    const tabId = `${workspaceId}:t${this.tabSeq}`;
    this.paneSeq += 1;
    const paneId = `${workspaceId}:p${this.paneSeq}`;
    const workspace: FakeWorkspace = {
      workspaceId,
      label,
      tabs: [{ tabId, label: '1', number: 1 }],
      panes: [{ paneId, tabId, label: '' }],
    };
    this.workspaces.push(workspace);
    this.calls.createWorkspace.push({ label, workspaceId, paneId });
    return { workspaceId, paneId };
  }

  /** `herdr pane get <id>` succeeds iff the pane is still in the topology. */
  async isPaneAlive(paneId: string): Promise<boolean> {
    this.calls.isPaneAlive.push({ paneId });
    return this.findPane(paneId) !== null;
  }

  /**
   * `herdr pane move <id> --new-tab --label <label>` — move the pane into a
   * fresh tab of the same workspace and drop the tab it left behind when that
   * tab is now empty (probe evidence: herdr removes an emptied tab).
   */
  async movePaneToNewTab(paneId: string, label: string): Promise<boolean> {
    const pane = this.findPane(paneId);
    if (pane === null) return false;
    const workspace = this.findWorkspaceOfPane(paneId);
    if (workspace === null) return false;
    this.calls.movePaneToNewTab.push({ paneId, label });
    this.tabSeq += 1;
    const tabId = `${workspace.workspaceId}:t${this.tabSeq}`;
    workspace.tabs.push({ tabId, label, number: workspace.tabs.length + 1 });
    const previousTabId = pane.tabId;
    pane.tabId = tabId;
    this.dropTabWhenEmpty(workspace, previousTabId);
    return true;
  }

  /**
   * `herdr tab list --workspace <id>`; `null` when the workspace is gone, so a
   * resolved-but-vanished read fails closed exactly like the CLI does.
   */
  async listTabs(workspaceId: string): Promise<DispatcherTabInfo[] | null> {
    const workspace = this.findWorkspace(workspaceId);
    if (workspace === null) return null;
    return workspace.tabs.map((tab) => {
      const agentPane = this.panesOfTab(tab.tabId).find(
        (pane) => pane.agentStatus !== undefined,
      );
      return {
        tabId: tab.tabId,
        label: tab.label,
        ...(agentPane?.agentStatus !== undefined ? { agentStatus: agentPane.agentStatus } : {}),
      };
    });
  }

  /** `herdr pane list --workspace <id>`; `null` when the workspace is gone. */
  async listPanes(workspaceId: string): Promise<DispatcherPaneInfo[] | null> {
    const workspace = this.findWorkspace(workspaceId);
    if (workspace === null) return null;
    return workspace.panes.map((pane) => ({
      paneId: pane.paneId,
      tabId: pane.tabId,
      label: pane.label,
      ...(pane.agent !== undefined ? { agent: pane.agent } : {}),
      ...(pane.agentStatus !== undefined ? { agentStatus: pane.agentStatus } : {}),
    }));
  }

  /**
   * `herdr pane close <id>` — remove the pane, then herdr's own cascade: an
   * emptied tab disappears, and an emptied workspace disappears with it
   * (probes 2 and 3). A `closePaneError` simulates a throwing CLI.
   */
  async closePane(paneId: string): Promise<boolean> {
    if (this.closePaneError !== null) throw this.closePaneError;
    this.calls.closePane.push({ paneId });
    const pane = this.findPane(paneId);
    if (pane === null) return false; // already gone — herdr rejects the close
    const workspace = this.findWorkspaceOfPane(paneId);
    if (workspace === null) return false;
    workspace.panes = workspace.panes.filter((candidate) => candidate.paneId !== paneId);
    this.dropTabWhenEmpty(workspace, pane.tabId);
    if (workspace.tabs.length === 0) {
      this.workspaces.splice(this.workspaces.indexOf(workspace), 1);
    }
    return true;
  }

  /**
   * Spawn a dispatch pane as a sibling of `anchorPaneId` in the anchor's tab —
   * what `send-to-pi.sh --anchor <id>` produces. Returns the new pane id.
   *
   * `agentDetected: false` models herdr's agent-detection lag: the pane exists
   * (and is renamed) immediately, but `herdr pane list` does not yet report the
   * Pi agent for it, so `countRunningDowntimePanes` does not see it as a live
   * downtime pane (observed ~500 ms in production, WL-0MXBWWW9K007ROBM).
   */
  spawnSiblingPane(
    anchorPaneId: string,
    label: string,
    opts: { agentDetected?: boolean } = {},
  ): string | null {
    const anchor = this.findPane(anchorPaneId);
    if (anchor === null) return null;
    this.paneSeq += 1;
    const workspaceId = anchor.paneId.split(':')[0];
    const paneId = `${workspaceId}:p${this.paneSeq}`;
    const detected = opts.agentDetected !== false;
    this.findWorkspaceOfPane(anchorPaneId)?.panes.push({
      paneId,
      tabId: anchor.tabId,
      label,
      ...(detected ? { agent: 'pi', agentStatus: 'working' } : {}),
    });
    return paneId;
  }

  /**
   * Seed an existing dormant `Dispatcher` workspace the way a previous herdr
   * session leaves one behind: a workspace whose root pane is its only pane.
   * Returns the workspace id and the root pane id.
   */
  seedExistingDispatcherWorkspace(label: string): { workspaceId: string; rootPaneId: string } {
    this.workspaceSeq += 1;
    const workspaceId = `w${this.workspaceSeq}`;
    this.tabSeq += 1;
    const tabId = `${workspaceId}:t${this.tabSeq}`;
    this.paneSeq += 1;
    const rootPaneId = `${workspaceId}:p${this.paneSeq}`;
    this.workspaces.push({
      workspaceId,
      label,
      tabs: [{ tabId, label: '1', number: 1 }],
      panes: [{ paneId: rootPaneId, tabId, label: '' }],
    });
    return { workspaceId, rootPaneId };
  }

  /** Panes currently carrying a downtime (`Downtime …`) label. */
  downtimePanes(): FakePane[] {
    return this.workspaces.flatMap((workspace) =>
      workspace.panes.filter((pane) => pane.label.startsWith('Downtime')),
    );
  }

  /**
   * `getRunningDowntimePanes` payload over the model's LIVE downtime-labelled
   * panes — mirrors production `countRunningDowntimePanes`: a pane counts only
   * when its label is a downtime label AND herdr reports a live agent for it
   * (`agent` present, status not terminal). A pane whose agent has not been
   * detected yet is NOT included (WL-0MXBWWW9K007ROBM).
   */
  runningPanesResult(): RunningPanesResult {
    const panes = this.downtimePanes().filter(
      (pane) =>
        pane.agent !== undefined &&
        pane.agentStatus !== 'done' &&
        pane.agentStatus !== 'exited',
    );
    return {
      ok: true,
      count: panes.length,
      paneIds: panes.map((pane) => pane.paneId),
      records: panes.map((pane) => ({
        paneId: pane.paneId,
        label: pane.label,
        ...(pane.agent !== undefined ? { agent: pane.agent } : {}),
        ...(pane.agentStatus !== undefined ? { agentStatus: pane.agentStatus } : {}),
      })),
    };
  }

  /** Tabs of `workspaceId` (empty when the workspace is gone). */
  tabsOf(workspaceId: string): FakeTab[] {
    return this.findWorkspace(workspaceId)?.tabs ?? [];
  }

  /** Panes of `workspaceId` (empty when the workspace is gone). */
  panesOf(workspaceId: string): FakePane[] {
    return this.findWorkspace(workspaceId)?.panes ?? [];
  }

  /** True when `workspaceId` still exists in the model. */
  hasWorkspace(workspaceId: string): boolean {
    return this.findWorkspace(workspaceId) !== null;
  }

  /** Live pane ids of one tab (empty when the tab is gone). */
  paneIdsOfTab(workspaceId: string, tabId: string): string[] {
    return this.panesOf(workspaceId)
      .filter((pane) => pane.tabId === tabId)
      .map((pane) => pane.paneId);
  }

  /**
   * The production `DispatcherAnchorDeps` over this model. `overrides` lets a
   * test inject a single failing seam (e.g. an unreadable `listPanes`).
   */
  anchorDeps(overrides: Partial<DispatcherAnchorDeps> = {}): DispatcherAnchorDeps {
    return {
      createWorkspace: (label) => this.createWorkspace(label),
      isPaneAlive: (paneId) => this.isPaneAlive(paneId),
      movePaneToNewTab: (paneId, label) => this.movePaneToNewTab(paneId, label),
      listTabs: (workspaceId) => this.listTabs(workspaceId),
      listPanes: (workspaceId) => this.listPanes(workspaceId),
      ...overrides,
    };
  }

  private findWorkspace(workspaceId: string): FakeWorkspace | null {
    return this.workspaces.find((workspace) => workspace.workspaceId === workspaceId) ?? null;
  }

  private findWorkspaceOfPane(paneId: string): FakeWorkspace | null {
    return (
      this.workspaces.find((workspace) =>
        workspace.panes.some((pane) => pane.paneId === paneId),
      ) ?? null
    );
  }

  private findPane(paneId: string): FakePane | null {
    for (const workspace of this.workspaces) {
      const pane = workspace.panes.find((candidate) => candidate.paneId === paneId);
      if (pane !== undefined) return pane;
    }
    return null;
  }

  private panesOfTab(tabId: string): FakePane[] {
    return this.workspaces.flatMap((workspace) =>
      workspace.panes.filter((pane) => pane.tabId === tabId),
    );
  }

  private dropTabWhenEmpty(workspace: FakeWorkspace, tabId: string): void {
    if (workspace.panes.some((pane) => pane.tabId === tabId)) return;
    workspace.tabs = workspace.tabs.filter((tab) => tab.tabId !== tabId);
  }
}
