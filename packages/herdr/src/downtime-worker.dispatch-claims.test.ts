/**
 * packages/herdr/src/downtime-worker.dispatch-claims.test.ts — the admission
 * probe's verdict evidence at the claim → spawn pipeline boundary
 * (WL-0MXARIE8T009A6GN, child of WL-0MXANPQKI002I9EY; evidence retired by
 * WL-0MXARIGRV009VZBV).
 *
 * ## What this pins
 *
 *  - the one-off ADMITTED-verdict evidence was RETIRED: an admitted probe
 *    outcome reaches the dispatch outcome with NO `capacityProbe` and still
 *    dispatches, but it never refuses or changes `dispatched`, `reason`, the
 *    claim or the spawn path (shadow mode was a one-off migration step, not a
 *    standing requirement — parent option 2'a, Q2=A).
 *  - AC3: the existing REFUSAL contract is unchanged — a `429` still refuses
 *    with the mapped decision-log token, still sets
 *    `capacityProbe.verdict === 'refused'` and still preserves `proxyReason`.
 *  - AC4: the existing FAIL-OPEN contract is unchanged — `timeout` / `network`
 *    / `bad-body` / `http-<status>` / `legacy` still resolve
 *    `verdict: 'unavailable'` and still dispatch.
 *  - AC5: NO ContextHub-side numeric budget, floor or default is introduced —
 *    an extreme admitted verdict still dispatches.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import {
  dispatchClaimedTier,
  dispatchScheduledPrompt,
} from './downtime-worker.dispatch-claims.js';
import { makeDeps } from './downtime-worker.fixtures.js';
import type { DowntimeCandidate } from './downtime-worker.types.js';
import type { RunningPanesResult } from './downtime-worker.js';
import type { ScheduledPrompt } from './scheduled-prompts.js';
import {
  DISPATCHER_ANCHOR_FILE,
  DISPATCHER_WORKSPACE_LABEL,
  getDispatcherAnchor,
  type DispatcherAnchorDeps,
} from './dispatcher-anchor.js';
import { FakeDispatcherWorkspaceTopology } from './__fixtures__/fake-dispatcher-workspace.js';

// ── Fixtures ──────────────────────────────────────────────────────────

/** An implement-tier candidate (plan_complete → claimed then spawned). */
const CANDIDATE: DowntimeCandidate = {
  id: 'WL-PROBE',
  title: 'Admitted probe candidate',
  stage: 'plan_complete',
  status: 'open',
  priority: 'high',
  sortIndex: 100,
};

/** Run the REAL claim → marker → spawn pipeline for the fixture candidate. */
function dispatch(deps: ReturnType<typeof makeDeps>) {
  return dispatchClaimedTier(deps, 'implement', CANDIDATE, { model: 'plan', cwd: '/repo' });
}

// ── Admitted verdict: evidence RETIRED, dispatch unchanged ──

describe('dispatchClaimedTier — admitted verdict records no evidence (WL-0MXARIGRV009VZBV)', () => {
  it(
    'an ADMITTED probe outcome reaches the dispatch outcome with NO capacityProbe, and still dispatches',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        projectedWaitS: 12.5,
        budgetS: 180,
        busySlots: 1,
      }));
      const outcome = await dispatch(makeDeps({ probeLocalAdmission }));
      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toBeUndefined();
    },
  );

  it(
    'an admitted verdict is NOT a gate — dispatched/reason/claim/spawn match a no-probe control',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
      }));
      const withProbe = makeDeps({ probeLocalAdmission });
      const withoutProbe = makeDeps();
      const [admitted, control] = await Promise.all([
        dispatch(withProbe),
        dispatch(withoutProbe),
      ]);

      // The dispatch DECISION is identical to the no-probe control…
      expect(admitted.dispatched).toBe(control.dispatched);
      expect(admitted.dispatched).toBe(true);
      expect(admitted.reason).toBe(control.reason);
      expect(admitted.reason).toBeUndefined();
      // …the claim → spawn path runs exactly once and is never rolled back…
      expect(withProbe.claimItem).toHaveBeenCalledTimes(1);
      expect(withProbe.spawnAgentPane).toHaveBeenCalledTimes(1);
      expect(withProbe.rollbackClaim).not.toHaveBeenCalled();
      // …and no admitted evidence is carried (it was a one-off instrument).
      expect(admitted.capacityProbe).toBeUndefined();
    },
  );

  it(
    'an extreme admitted verdict (zero budget, enormous wait) still dispatches — no ContextHub-side comparison',
    async () => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'admitted' as const,
        reason: 'within_budget',
        budgetS: 0,
        projectedWaitS: 1_000_000,
      }));
      const outcome = await dispatch(makeDeps({ probeLocalAdmission }));
      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toBeUndefined();
    },
  );
});

// ── AC3: the refusal contract is unchanged ────────────────────────────

describe('dispatchClaimedTier — refusal contract unchanged (WL-0MXARIE8T009A6GN AC3)', () => {
  it('a 429 still refuses with the mapped token and preserves the proxy reason', async () => {
    const probeLocalAdmission = vi.fn(async () => ({
      status: 'refused' as const,
      reason: 'prefill_budget_exceeded',
      retryAfterS: 30,
    }));
    const deps = makeDeps({ probeLocalAdmission });
    const outcome = await dispatch(deps);

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('prefill-cap');
    expect(outcome.capacityProbe).toMatchObject({
      verdict: 'refused',
      proxyReason: 'prefill_budget_exceeded',
      retryAfterS: 30,
    });
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});

// ── AC4: the fail-open contract is unchanged ──────────────────────────

describe('dispatchClaimedTier — fail-open contract unchanged (WL-0MXARIE8T009A6GN AC4)', () => {
  it.each(['timeout', 'network', 'bad-body', 'http-503', 'legacy'] as const)(
    'a %s probe still resolves unavailable and still dispatches',
    async (reason) => {
      const probeLocalAdmission = vi.fn(async () => ({
        status: 'unavailable' as const,
        reason,
      }));
      const deps = makeDeps({ probeLocalAdmission });
      const outcome = await dispatch(deps);

      expect(outcome.dispatched).toBe(true);
      expect(outcome.capacityProbe).toMatchObject({ verdict: 'unavailable', reason });
      expect(deps.claimItem).toHaveBeenCalledTimes(1);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
    },
  );
});

// ══════════════════════════════════════════════════════════════════════
// Dispatcher initial-terminal removal on the scheduled-dispatch success path
// (WL-0MXHFE77X003GJX7, implementation WL-0MXHFEBNT007UPFW)
// ══════════════════════════════════════════════════════════════════════
//
// ## The target contract these specs pin
//
// `herdr workspace create` always auto-provisions a bash root pane. Provisioning
// adopts that pane into a `Downtime` tab and persists it as the machine-wide
// Dispatcher anchor, so after a dispatch the workspace shows a blank terminal
// beside the live Pi session. The target behaviour, on the
// `dispatchScheduledPrompt` SUCCESS path only, once the Pi session pane exists:
//
//   1. **Capture at provisioning time** — the persisted anchor records the
//      auto-provisioned root pane id (`initialTerminalPaneId`), so the removal
//      target never has to be guessed from a tab label.
//   2. **Repoint first, close second** — the persisted anchor is rewritten to
//      `{ paneId: <spawned pane>, workspaceId (unchanged) }` BEFORE the close, so
//      a closed root pane can never make the next dispatch re-provision a fresh
//      workspace (the WL-0MWH50EN4007C6YH wedge).
//   3. **Exactly one close of the captured id**, gated on the SAME positive
//      liveness confirmation `closePlaceholderRootPaneBestEffort` uses: never a
//      pane the running-downtime read reports as live, never a close at all when
//      that read is unavailable.
//   4. **Never changes the dispatch outcome** (no refusal, no strike) and never
//      closes the pane the anchor now points at.
//   5. **Removal complete → cleared** — after a confirmed close the anchor is
//      persisted without `initialTerminalPaneId`, so a later dispatch performs
//      no second close (idempotence).
//
// `send-to-pi.sh --anchor <root>` splits the Pi session pane off the anchor as a
// SIBLING in the same tab, so closing the root leaves the `Downtime` tab holding
// the live pane. The tab-topology consequence is asserted in
// `downtime-worker.dispatch.no-orphan-pane.test.ts`; the herdr rules it depends
// on (and the live probe evidence for them) live in
// `__fixtures__/fake-dispatcher-workspace.ts`.
//
// ## Red-first discipline
//
// The target specs were committed under vitest `it.fails(...)` (the repo's
// documented TDD pattern — see `coordination-registered-root-sweep.test.ts`) and
// flipped to plain `it(` by the implementation child (WL-0MXHFEBNT007UPFW).
// Specs that already held on the pre-change tree (the fail-safe halves that only
// become load-bearing once removal exists) stay labelled as guards.

const SCHEDULED_PROMPT: ScheduledPrompt = {
  id: '/skill:refactor',
  prompt: '/skill:refactor',
  intervalDays: 3,
  lastTriggeredAt: null,
  priority: 'high',
};

/** Pane name `spawnAgentPane` gives a scheduled prompt (`Downtime <entryId>`). */
const SCHEDULED_PANE_NAME = `Downtime ${SCHEDULED_PROMPT.id}`;

/** The persisted anchor as the next dispatch would read it. */
interface PersistedAnchor {
  paneId: string;
  workspaceId: string;
  initialTerminalPaneId?: string;
}

let coordinationDir: string;
let savedCoordinationDir: string | undefined;

beforeEach(() => {
  coordinationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dt-initial-terminal-'));
  savedCoordinationDir = process.env.HERDR_COORDINATION_DIR;
  // The REAL anchor persistence (`writeAnchor`/`readAnchor`) drives into this
  // temp dir, so the repoint assertions read the file a later dispatch reads.
  process.env.HERDR_COORDINATION_DIR = coordinationDir;
});

afterEach(() => {
  if (savedCoordinationDir !== undefined) {
    process.env.HERDR_COORDINATION_DIR = savedCoordinationDir;
  } else {
    delete process.env.HERDR_COORDINATION_DIR;
  }
  try {
    fs.rmSync(coordinationDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  } catch {
    // best effort: a leftover tmp dir is debris, not a verdict
  }
});

function readPersistedAnchor(): PersistedAnchor | null {
  try {
    const raw = fs.readFileSync(path.join(coordinationDir, DISPATCHER_ANCHOR_FILE), 'utf-8');
    return JSON.parse(raw) as PersistedAnchor;
  } catch {
    return null;
  }
}

/** The pane id `herdr workspace create` returned (reproduced at each test's call). */
function createdRootPane(topology: FakeDispatcherWorkspaceTopology): string {
  const created = topology.calls.createWorkspace[0];
  expect(created).toBeDefined();
  return created.paneId;
}

/**
 * Harness: the REAL `getDispatcherAnchor` (provisioning + adoption + persistence)
 * over a fake herdr topology, plus the dispatch-level seams
 * (`getRunningDowntimePanes`, `closePane`, `spawnAgentPane`).
 *
 * `spawnAgentPane` models `send-to-pi.sh --anchor <id>`: the Pi session pane is
 * created as a SIBLING of the anchor in the anchor's tab, so the topology after
 * a dispatch is the real one.
 */
function makeHarness(
  opts: {
    /** Per-test `DispatcherAnchorDeps` seam failures (e.g. a throwing read). */
    anchorDeps?: (topology: FakeDispatcherWorkspaceTopology) => Partial<DispatcherAnchorDeps>;
    /** Override the liveness read (unconfirmed-liveness path). */
    runningPanes?: (topology: FakeDispatcherWorkspaceTopology) => RunningPanesResult;
    /** Force the spawn to fail (the Pi session pane never appears). */
    spawnFails?: boolean;
    /** Make the close throw or report failure (the close-failure path). */
    closeFailure?: 'throws' | 'reports-false';
    /** Workspace-scoped pane-list read (`listWorkspacePanes`). */
    workspacePanes?: 'readable' | 'unreadable';
  } = {},
): { topology: FakeDispatcherWorkspaceTopology; deps: ReturnType<typeof makeDeps> } {
  const topology = new FakeDispatcherWorkspaceTopology();

  const closePane = vi.fn(async (paneId: string) => {
    if (opts.closeFailure === 'throws') throw new Error('herdr pane close failed');
    if (opts.closeFailure === 'reports-false') {
      topology.calls.closePane.push({ paneId });
      return false;
    }
    return topology.closePane(paneId);
  });

  const deps = makeDeps({
    getDispatcherAnchor: (cwd: string) =>
      getDispatcherAnchor(cwd, topology.anchorDeps(opts.anchorDeps?.(topology) ?? {})),
    getRunningDowntimePanes: vi.fn(async () =>
      opts.runningPanes !== undefined
        ? opts.runningPanes(topology)
        : topology.runningPanesResult(),
    ),
    listWorkspacePanes: vi.fn(async (_cwd: string, workspaceId: string) =>
      opts.workspacePanes === 'unreadable' ? null : topology.listPanes(workspaceId),
    ),
    closePane,
    spawnAgentPane: vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
      if (opts.spawnFails === true) {
        return { ok: false as const, error: 'split failed', exitCode: 4 };
      }
      const paneId = topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME);
      return { ok: true as const, paneId };
    }),
  });

  return { topology, deps };
}

function scheduledDispatch(deps: ReturnType<typeof makeDeps>) {
  return dispatchScheduledPrompt(deps, SCHEDULED_PROMPT, { model: 'plan', cwd: '/repo' });
}

// ── AC1/AC2: the success path removes the initial terminal ────────────

describe('scheduled dispatch — removes the Dispatcher initial terminal (WL-0MXHFE77X003GJX7)', () => {
  it(
    'AC1: exactly one close of the captured root-pane id on the success path',
    async () => {
      const { topology, deps } = makeHarness();

      const outcome = await scheduledDispatch(deps);

      // Behaviour first, so a regression fails on the removal rather than on a
      // downstream undefined.
      expect(deps.closePane).toHaveBeenCalledTimes(1);
      const rootPaneId = createdRootPane(topology);
      expect(deps.closePane).toHaveBeenCalledWith(rootPaneId, '/repo');
      // The outcome is unchanged: cleanup never refuses or strikes.
      expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
    },
  );

  it(
    'AC2: repoints the persisted anchor to the spawned pane before/instead of leaving it on the root pane',
    async () => {
      const { topology, deps } = makeHarness();

      await scheduledDispatch(deps);

      const rootPaneId = createdRootPane(topology);
      const created = topology.calls.createWorkspace[0];
      const spawnedPaneId = topology.downtimePanes()[0]?.paneId;
      expect(spawnedPaneId).toBeDefined();
      expect(spawnedPaneId).not.toBe(rootPaneId);

      const anchor = readPersistedAnchor();
      expect(anchor?.paneId).toBe(spawnedPaneId);
      expect(anchor?.workspaceId).toBe(created.workspaceId);
    },
  );

  it(
    'AC2/AC4: a second dispatch after removal reuses the workspace and closes nothing again',
    async () => {
      const { topology, deps } = makeHarness();

      await scheduledDispatch(deps);
      // The first dispatch must already have removed + cleared the capture.
      expect(deps.closePane).toHaveBeenCalledTimes(1);
      expect(readPersistedAnchor()?.initialTerminalPaneId).toBeUndefined();

      await scheduledDispatch(deps);

      // Same workspace, no second provisioning…
      const workspaces = topology.calls.createWorkspace.filter(
        (call) => call.label === DISPATCHER_WORKSPACE_LABEL,
      );
      expect(workspaces).toHaveLength(1);
      // …and no second close (the captured id was cleared after the first).
      expect(deps.closePane).toHaveBeenCalledTimes(1);
      expect(topology.hasWorkspace(workspaces[0].workspaceId)).toBe(true);
    },
  );
});

// ── AC3: fail-safes leave the initial terminal in place ───────────────

describe('scheduled dispatch — initial-terminal removal fail-safes (WL-0MXHFE77X003GJX7)', () => {
  it('[guard] AC3: a spawn failure never touches the initial terminal', async () => {
    const { topology, deps } = makeHarness({ spawnFails: true });

    const outcome = await scheduledDispatch(deps);

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('spawn-failed');
    // The Pi session pane never appeared, so the root pane is the workspace's
    // only pane — closing it would destroy the whole Dispatcher workspace.
    expect(deps.closePane).not.toHaveBeenCalled();
    const rootPaneId = createdRootPane(topology);
    expect(await topology.isPaneAlive(rootPaneId)).toBe(true);
  });

  // Both close-failure modes (throwing CLI, `false` verdict) are the SAME
  // contract: the removal is attempted and its failure is absorbed. A loop is
  // used rather than `it.each` so each mode keeps its own title and body.
  for (const closeFailure of ['throws', 'reports-false'] as const) {
    it(
      `AC3: a close that ${closeFailure} leaves the initial terminal in place and the outcome unchanged`,
      async () => {
        const { topology, deps } = makeHarness({ closeFailure });

        const outcome = await scheduledDispatch(deps);

        // The removal is ATTEMPTED exactly once (before the change it was never
        // attempted at all).
        expect(deps.closePane).toHaveBeenCalledTimes(1);
        // …and its failure is tolerated: terminal still there, outcome unchanged.
        expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
        expect(await topology.isPaneAlive(createdRootPane(topology))).toBe(true);
      },
    );
  }

  it('[guard] AC3: unconfirmed liveness never closes the initial terminal', async () => {
    const { topology, deps } = makeHarness({
      runningPanes: () => ({ ok: false, error: 'herdr unreadable' }),
    });

    const outcome = await scheduledDispatch(deps);

    // Positive confirmation is required before any close — an unreadable
    // liveness read must not be treated as "not a live pane".
    expect(deps.closePane).not.toHaveBeenCalled();
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
    expect(await topology.isPaneAlive(createdRootPane(topology))).toBe(true);
  });
});

// ── AC4: idempotent and confined ──────────────────────────────────────

describe('scheduled dispatch — removal is idempotent and confined (WL-0MXHFE77X003GJX7)', () => {
  it('[guard] AC4b: a captured id that liveness reports as a live pane is never closed', async () => {
    const topology = new FakeDispatcherWorkspaceTopology();
    const created = await topology.createWorkspace(DISPATCHER_WORKSPACE_LABEL);
    const livePaneId = topology.spawnSiblingPane(created.paneId, SCHEDULED_PANE_NAME) ?? '';
    // The captured initial-terminal pane has since become a LIVE agent pane: the
    // confinement rule (never close a live downtime pane) must win over any
    // removal intent, and the workspace must survive.
    fs.writeFileSync(
      path.join(coordinationDir, DISPATCHER_ANCHOR_FILE),
      JSON.stringify({
        paneId: livePaneId,
        workspaceId: created.workspaceId,
        initialTerminalPaneId: created.paneId,
      }),
      'utf-8',
    );

    const closePane = vi.fn(async (paneId: string) => topology.closePane(paneId));
    const deps = makeDeps({
      getDispatcherAnchor: (cwd: string) => getDispatcherAnchor(cwd, topology.anchorDeps()),
      listWorkspacePanes: vi.fn(async (_cwd: string, workspaceId: string) =>
        topology.listPanes(workspaceId),
      ),
      // The captured root pane is reported as a live downtime pane.
      getRunningDowntimePanes: vi.fn(async () => ({
        ok: true as const,
        count: 2,
        paneIds: [created.paneId, livePaneId],
        records: [
          { paneId: created.paneId, label: SCHEDULED_PANE_NAME },
          { paneId: livePaneId, label: SCHEDULED_PANE_NAME },
        ],
      })),
      closePane,
      spawnAgentPane: vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
        const paneId = topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME);
        return { ok: true as const, paneId };
      }),
    });

    const outcome = await scheduledDispatch(deps);

    expect(deps.closePane).not.toHaveBeenCalled();
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
    expect(topology.hasWorkspace(created.workspaceId)).toBe(true);
    expect(await topology.isPaneAlive(created.paneId)).toBe(true);
  });

  it('[guard] AC4a: an already-removed initial terminal (no captured id) closes nothing', async () => {
    const topology = new FakeDispatcherWorkspaceTopology();
    const created = await topology.createWorkspace(DISPATCHER_WORKSPACE_LABEL);
    const livePaneId = topology.spawnSiblingPane(created.paneId, SCHEDULED_PANE_NAME) ?? '';
    // A previous dispatch already removed the initial terminal and repointed the
    // anchor at the live pane — nothing is pending removal, so a repeat dispatch
    // must neither close anything nor provision a second workspace.
    fs.writeFileSync(
      path.join(coordinationDir, DISPATCHER_ANCHOR_FILE),
      JSON.stringify({ paneId: livePaneId, workspaceId: created.workspaceId }),
      'utf-8',
    );

    const closePane = vi.fn(async (paneId: string) => topology.closePane(paneId));
    const deps = makeDeps({
      getDispatcherAnchor: (cwd: string) => getDispatcherAnchor(cwd, topology.anchorDeps()),
      getRunningDowntimePanes: vi.fn(async () => topology.runningPanesResult()),
      closePane,
      spawnAgentPane: vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
        const paneId = topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME);
        return { ok: true as const, paneId };
      }),
    });

    const outcome = await scheduledDispatch(deps);

    expect(deps.closePane).not.toHaveBeenCalled();
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
    expect(readPersistedAnchor()).toEqual({
      paneId: livePaneId,
      workspaceId: created.workspaceId,
    });
    expect(topology.calls.createWorkspace).toHaveLength(1);
  });

  it('[guard] AC4c: a pre-existing Dispatcher workspace whose root pane is its only anchor survives the removal', async () => {
    // The workspace was left behind by a PREVIOUS herdr session: one tab whose
    // root pane is its only pane (seeded through the purpose-built helper, so
    // this dispatch does NOT provision it). The persisted anchor still points at
    // that root pane and still carries it as the captured initial terminal.
    //
    // What this pins beyond AC1: the workspace under removal was not created by
    // this dispatch, so a removal that emptied it would destroy an anchor the
    // machine still needs (herdr closes a workspace whose last pane closes —
    // probe 3). Confinement to the captured ROOT pane is what keeps the
    // pre-existing workspace alive.
    const topology = new FakeDispatcherWorkspaceTopology();
    const seeded = topology.seedExistingDispatcherWorkspace(DISPATCHER_WORKSPACE_LABEL);
    fs.writeFileSync(
      path.join(coordinationDir, DISPATCHER_ANCHOR_FILE),
      JSON.stringify({
        paneId: seeded.rootPaneId,
        workspaceId: seeded.workspaceId,
        initialTerminalPaneId: seeded.rootPaneId,
      }),
      'utf-8',
    );

    const closePane = vi.fn(async (paneId: string) => topology.closePane(paneId));
    const deps = makeDeps({
      getDispatcherAnchor: (cwd: string) => getDispatcherAnchor(cwd, topology.anchorDeps()),
      listWorkspacePanes: vi.fn(async (_cwd: string, workspaceId: string) =>
        topology.listPanes(workspaceId),
      ),
      getRunningDowntimePanes: vi.fn(async () => topology.runningPanesResult()),
      closePane,
      spawnAgentPane: vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
        const paneId = topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME);
        return { ok: true as const, paneId };
      }),
    });

    const outcome = await scheduledDispatch(deps);

    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
    // AC4c confinement: the only pane closed is the captured ROOT pane. No live
    // agent pane is ever closed.
    const livePaneId = topology.downtimePanes()[0]?.paneId;
    expect(livePaneId).toBeDefined();
    expect(deps.closePane).toHaveBeenCalledTimes(1);
    expect(deps.closePane).toHaveBeenCalledWith(seeded.rootPaneId, '/repo');
    expect(deps.closePane).not.toHaveBeenCalledWith(livePaneId, expect.anything());
    // The pre-existing workspace survives with its live pane and no empty tab —
    // the workspace was adopted, never emptied.
    expect(topology.hasWorkspace(seeded.workspaceId)).toBe(true);
    expect(await topology.isPaneAlive(livePaneId as string)).toBe(true);
    const tabs = topology.tabsOf(seeded.workspaceId);
    expect(tabs.length).toBeGreaterThan(0);
    for (const tab of tabs) {
      expect(topology.paneIdsOfTab(seeded.workspaceId, tab.tabId).length).toBeGreaterThan(0);
    }
    // A pre-existing workspace is reused, never re-provisioned.
    expect(topology.calls.createWorkspace).toHaveLength(0);
    // The anchor is repointed at the live pane; the capture is cleared.
    expect(readPersistedAnchor()).toEqual({
      paneId: livePaneId,
      workspaceId: seeded.workspaceId,
    });
  });
});

// ── AC1/AC2: the production spawn seam cannot name the pane ───────────
//
// `send-to-pi.sh` is fire-and-forget and is passed no `--pane-id-file` (a
// pinned arg contract, `pane-argv.ts`), so the real `spawnAgentPane` resolves
// `{ ok: true }` with no pane id. The success path then names the pane it
// created by diffing the WORKSPACE-scoped pane list (`herdr pane list
// --workspace <id>`) taken BEFORE the spawn against the set read afterwards —
// ambiguity leaves the anchor untouched rather than guessing.
//
// Why not the running-downtime liveness read? Because herdr attaches the Pi
// agent to the new pane only ~500 ms after `send-to-pi.sh` renames it and exits
// (observed live 2027-01-01: split 05.325, rename 05.370, agent detected
// 05.883), and `countRunningDowntimePanes` only counts panes with a live agent
// — so that read showed NO new pane and the initial terminal was never removed
// (WL-0MXBWWW9K007ROBM). The workspace pane list sees the pane immediately.

describe('scheduled dispatch — initial-terminal removal without a spawn-supplied pane id (WL-0MXHFEBNT007UPFW)', () => {
  it('AC1/AC2: the pane created by the spawn is resolved from the workspace pane-list diff', async () => {
    const { topology, deps } = makeHarness();
    // Production shape: the spawn reports success and nothing else.
    deps.spawnAgentPane = vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
      topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME);
      return { ok: true as const };
    });

    const outcome = await scheduledDispatch(deps);

    const created = topology.calls.createWorkspace[0];
    const spawnedPaneId = topology.downtimePanes()[0]?.paneId;
    expect(spawnedPaneId).toBeDefined();
    // The anchor is repointed at the pane the diff named (and the capture is
    // cleared), so the removal can never wedge a later dispatch.
    expect(readPersistedAnchor()).toEqual({
      paneId: spawnedPaneId,
      workspaceId: created.workspaceId,
    });
    expect(deps.closePane).toHaveBeenCalledTimes(1);
    expect(deps.closePane).toHaveBeenCalledWith(created.paneId, '/repo');
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
  });

  it('AC3: an unresolvable spawned pane leaves the anchor and the terminal untouched', async () => {
    const { topology, deps } = makeHarness();
    // No pane id AND no new pane appears in the workspace (the pane-list read
    // cannot name a candidate) — nothing may be repointed or closed.
    deps.spawnAgentPane = vi.fn(async () => ({ ok: true as const }));

    const outcome = await scheduledDispatch(deps);

    const created = topology.calls.createWorkspace[0];
    expect(readPersistedAnchor()).toEqual({
      paneId: created.paneId,
      workspaceId: created.workspaceId,
      initialTerminalPaneId: created.paneId,
    });
    expect(deps.closePane).not.toHaveBeenCalled();
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
  });
});

// ── Regression: herdr's agent-detection lag (WL-0MXBWWW9K007ROBM) ─────────
//
// Production evidence (2027-01-01T06:05:05, tce-main-street `/skill:standup`):
// the scheduled dispatch provisioned a fresh `Dispatcher` workspace, split the
// standup pane off the root pane, renamed it and exited — all before herdr
// detected the Pi agent on the new pane (~510 ms later). The old resolution
// diffed `getRunningDowntimePanes`, which counts only panes with a live agent,
// so it saw zero new panes and aborted: the initial terminal stayed in the
// workspace beside the live session. These tests pin the production timing.

describe('scheduled dispatch — agent-detection lag (WL-0MXBWWW9K007ROBM)', () => {
  it('AC1/AC2: removes the initial terminal and repoints even when the new pane has no detected agent yet', async () => {
    const { topology, deps } = makeHarness();
    deps.spawnAgentPane = vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
      // Production shape: the pane exists and is renamed, but herdr has not yet
      // attached the Pi agent, so the running-downtime liveness read cannot see
      // it; the spawn reports success with no pane id.
      topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME, {
        agentDetected: false,
      });
      return { ok: true as const };
    });

    const outcome = await scheduledDispatch(deps);

    const created = topology.calls.createWorkspace[0];
    const spawnedPaneId = topology.downtimePanes()[0]?.paneId;
    expect(spawnedPaneId).toBeDefined();
    // Precondition: the lagging pane really is invisible to the liveness read
    // (otherwise this test would not reproduce the production failure).
    expect(topology.runningPanesResult().paneIds).not.toContain(spawnedPaneId);

    // The removal still happens: the captured root pane is closed exactly once
    // and the anchor is repointed at the spawned pane (capture cleared).
    expect(deps.closePane).toHaveBeenCalledTimes(1);
    expect(deps.closePane).toHaveBeenCalledWith(created.paneId, '/repo');
    expect(readPersistedAnchor()).toEqual({
      paneId: spawnedPaneId,
      workspaceId: created.workspaceId,
    });
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
  });

  it('AC3: an unreadable workspace pane list leaves the anchor and terminal untouched', async () => {
    const { topology, deps } = makeHarness({ workspacePanes: 'unreadable' });
    deps.spawnAgentPane = vi.fn(async (_prompt: string, spawnOpts: { anchorId?: string }) => {
      topology.spawnSiblingPane(spawnOpts.anchorId ?? '', SCHEDULED_PANE_NAME, {
        agentDetected: false,
      });
      return { ok: true as const };
    });

    const outcome = await scheduledDispatch(deps);

    const created = topology.calls.createWorkspace[0];
    expect(readPersistedAnchor()).toEqual({
      paneId: created.paneId,
      workspaceId: created.workspaceId,
      initialTerminalPaneId: created.paneId,
    });
    expect(deps.closePane).not.toHaveBeenCalled();
    expect(outcome).toEqual({ dispatched: true, kind: 'scheduled' });
  });
});

// ── Claim release on every terminal outcome (WL-0MXRJ6TI3007W4YV) ──────
//
// The spawn-failed path that skips the failure trace (a fresh audit was
// recorded during the interim) used to return WITHOUT rolling the won claim
// back, stranding `Audit (D)` on a completed/in_review item forever. Every
// terminal outcome after a won claim must release it, and the rollback must
// carry the ACTUAL tier claim identity so the `--if-assignee` CAS matches.

describe('dispatchClaimedTier — a won claim is released on every terminal outcome (WL-0MXRJ6TI3007W4YV)', () => {
  it('spawn-failed + fresh interim audit still rolls the audit claim back', async () => {
    const deps = makeDeps({
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'ENOENT' }),
      hasFreshAudit: vi.fn().mockResolvedValue(true),
    });

    const outcome = await dispatchClaimedTier(
      deps,
      'audit',
      { id: 'WL-AUD', title: 'Audit me', stage: 'audit', status: 'completed' },
      { model: 'plan', cwd: '/repo' },
    );

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('spawn-failed');
    // The failure trace is skipped (the audit was fresh) — not the rollback.
    expect(deps.recordDispatchFailure).not.toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalledWith(
      'WL-AUD',
      { status: 'completed', stage: 'in_review', assignee: 'Audit (D)' },
      '/repo',
    );
  });

  it('rollback expectations carry the tier claim identity, not the legacy literal', async () => {
    const deps = makeDeps({
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'ENOENT' }),
    });

    await dispatchClaimedTier(
      deps,
      'risk-effort',
      { id: 'WL-CRIT', title: 'Assess me', stage: 'plan_complete', status: 'open' },
      { model: 'plan', cwd: '/repo' },
    );

    expect(deps.rollbackClaim).toHaveBeenCalledWith(
      'WL-CRIT',
      { status: 'open', stage: 'plan_complete', assignee: 'Risk-effort (D)' },
      '/repo',
    );
  });
});
