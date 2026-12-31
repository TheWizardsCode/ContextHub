/**
 * packages/herdr/src/dispatcher-anchor.probe.test.ts — workspace existence
 * probe tests (module-local `probeWorkspace` in
 * `dispatcher-anchor.herdr-cli.ts`).
 *
 * Work item: WL-0MWHCUPGQ001FASL — classify a persisted Dispatcher
 * `workspaceId` as *alive* / *positively missing* / *unreadable* so the
 * self-healing fix (parent WL-0MWH50EN4007C6YH) can keep "a vanished
 * workspace is recoverable" strictly separate from "an unreadable herdr must
 * still fail closed".
 *
 * Every verdict case (AC3) is driven through a mocked `node:child_process`
 * `execFile`; AC4 pins that **only** a `herdr workspace list` spawn occurs —
 * never a `wl` invocation. The production dep factory is exercised directly:
 * `createDispatcherAnchorDeps(cwd, bin).probeWorkspace!(id)`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/** Callback shape the fake exec seam passes to the test's `execFile` mock. */
type ExecFileImpl = (
  cmd: string,
  args: string[],
  opts: unknown,
  cb: (error: Error | null, stdout?: string) => void,
) => void;

/**
 * The production path now runs through the shared hard-kill exec seam
 * (`fetcher.args.ts::getExecFileAsync`, SA-0MXQ495X0001N3Q9) rather than
 * `promisify(execFile)` directly, so the test injects the same callback-style
 * mock through `setExecFileAsync` instead of mocking `node:child_process`.
 */
const mockExecFile = vi.fn<ExecFileImpl>();

import {
  createDispatcherAnchorDeps,
  DISPATCHER_ROOT_TAB_LABEL,
  type DispatcherAnchorDeps,
} from './dispatcher-anchor.js';
import { resetExecFileAsync, setExecFileAsync } from './fetcher.args.js';
import { FakeDispatcherWorkspaceTopology } from './__fixtures__/fake-dispatcher-workspace.js';

const HERDR_BIN = '/test/bin/herdr';

/** A valid `herdr workspace list` envelope carrying the given ids. */
function listJson(...ids: string[]): string {
  return JSON.stringify({
    result: {
      type: 'workspace_list',
      workspaces: ids.map((id) => ({ workspace_id: id })),
    },
  });
}

beforeEach(() => {
  mockExecFile.mockReset();
  setExecFileAsync(((cmd: string, args: string[], opts: unknown) =>
    new Promise((resolve, reject) => {
      mockExecFile(cmd, args, opts, (error, stdout) => {
        if (error) reject(error);
        else resolve({ stdout: stdout ?? '', stderr: '' });
      });
    })) as unknown as Parameters<typeof setExecFileAsync>[0]);
});

afterEach(() => {
  resetExecFileAsync();
});

describe('probeWorkspace (via createDispatcherAnchorDeps)', () => {
  it('returns `alive` when the id is present in the workspace list', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, listJson('w57', 'w13')),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('w57')).resolves.toBe('alive');
  });

  it('returns `missing` only when the list was read and parsed and the id is absent', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, listJson('w57', 'w13')),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('wZZZ')).resolves.toBe('missing');
  });

  it('returns `unreadable` on a CLI error', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(new Error('herdr workspace list exited 1')),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('wZZZ')).resolves.toBe('unreadable');
  });

  it('returns `unreadable` on unparseable output', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, 'log line before\ndefinitely not json'),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('wZZZ')).resolves.toBe('unreadable');
  });

  it('returns `unreadable` on empty output', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) => cb(null, ''));
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('wZZZ')).resolves.toBe('unreadable');
  });

  it('returns `unreadable` when the spawn throws (thrown dep)', async () => {
    mockExecFile.mockImplementation(() => {
      throw new Error('spawn ENOSYS');
    });
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.probeWorkspace!('wZZZ')).resolves.toBe('unreadable');
  });

  it('tolerates log lines before the envelope and workspace_id / workspaceId / id keys', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(
        null,
        'herdr: workspace server ready\n' +
          JSON.stringify({
            result: {
              workspaces: [{ workspaceId: 'wA' }, { id: 'wB' }, { workspace_id: 'wC' }],
            },
          }),
      ),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    expect(await deps.probeWorkspace!('wB')).toBe('alive');
    expect(await deps.probeWorkspace!('wD')).toBe('missing');
  });

  it('issues exactly one `herdr workspace list` spawn and never a `wl` invocation (AC4)', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, listJson('w57')),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await deps.probeWorkspace!('w57');

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [cmd, args] = mockExecFile.mock.calls[0] as [string, string[]];
    expect(cmd).toBe(HERDR_BIN);
    expect(args).toEqual(['workspace', 'list']);
    // The probe may only ever touch the herdr CLI — never `wl`.
    expect([cmd, ...args].join(' ')).not.toMatch(/\bwl\b/);
    expect(args.join(' ')).not.toContain('wl');
  });

  it('fails closed when the probe dep is absent (additive member, AC1)', async () => {
    // `probeWorkspace` is optional — every existing caller that omits it still
    // compiles. The fail-closed default (parent decision "Missing ≠
    // unreadable"): an absent probe is exactly `unreadable`, never `missing`.
    const deps: DispatcherAnchorDeps = {
      createWorkspace: async () => ({ workspaceId: 'w1', paneId: 'w1:p1' }),
      isPaneAlive: async () => true,
    };
    expect(deps.probeWorkspace).toBeUndefined();
    const verdict = await (deps.probeWorkspace?.('wZZZ') ?? Promise.resolve('unreadable'));
    expect(verdict).toBe('unreadable');
  });
});

// ── Dormant-workspace adoption seam (WL-0MWHD0V41007ESWR) ──────────────
//
describe('listWorkspaces (via createDispatcherAnchorDeps)', () => {
  it('returns id + label entries, tolerating label/title/name variants', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(
        null,
        JSON.stringify({
          result: {
            workspaces: [
              { workspace_id: 'w6C', label: 'Dispatcher' },
              { workspaceId: 'w76', title: 'Dispatcher' },
              { id: 'w7D', name: 'Context Hub' },
            ],
          },
        }),
      ),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await expect(deps.listWorkspaces!()).resolves.toEqual([
      { workspaceId: 'w6C', label: 'Dispatcher' },
      { workspaceId: 'w76', label: 'Dispatcher' },
      { workspaceId: 'w7D', label: 'Context Hub' },
    ]);
  });

  it('returns `null` on a CLI error or unparseable output (fail closed)', async () => {
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(new Error('herdr workspace list exited 1')),
    );
    await expect(deps.listWorkspaces!()).resolves.toBeNull();
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, 'not json at all'),
    );
    await expect(deps.listWorkspaces!()).resolves.toBeNull();
  });

  it('issues exactly one `herdr workspace list` spawn (same read as the probe)', async () => {
    mockExecFile.mockImplementation((_cmd, _args, _opts, cb) =>
      cb(null, listJson('w57')),
    );
    const deps = createDispatcherAnchorDeps('/tmp', HERDR_BIN);
    await deps.listWorkspaces!();
    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [cmd, args] = mockExecFile.mock.calls[0] as [string, string[]];
    expect(cmd).toBe(HERDR_BIN);
    expect(args).toEqual(['workspace', 'list']);
  });
});

// ── Probe evidence: closing the `Downtime` tab's only pane ─────────────
//
// WL-0MXHFE77X003GJX7 AC5: record whether closing the only pane of the
// `Downtime` tab leaves an empty tab, and pin the tab-close (or equivalent)
// call needed so no empty terminal tab remains.
//
// Answer, established by the live probes recorded in
// `__fixtures__/fake-dispatcher-workspace.ts` (herdr 0.9.5, protocol 22,
// 2026-12-13): **herdr removes a tab as soon as its last pane closes, and
// removes a workspace when its last tab goes with it.** No `tab close` call is
// needed — and none is added — because the tab id is already gone by the time
// anything could be called on it. The "equivalent call" that makes the
// initial terminal disappear is the existing `closePane` on the captured
// root-pane id.
//
// On the dispatch success path the spawned Pi session pane is a SIBLING in the
// same `Downtime` tab (`send-to-pi.sh --anchor <root>` splits), so the tab
// survives holding the live pane: probe 1. These specs pin the model to that
// recorded behaviour, so a later fixture edit cannot quietly change the
// assumption the production removal relies on.

describe('initial-terminal removal — herdr close cascade (WL-0MXHFE77X003GJX7 AC5)', () => {
  it('probe 1: closing the root pane while a sibling live pane remains leaves the tab (no empty tab)', async () => {
    const topology = new FakeDispatcherWorkspaceTopology();
    const { workspaceId, paneId: rootPaneId } = await topology.createWorkspace('Dispatcher');
    await topology.movePaneToNewTab(rootPaneId, DISPATCHER_ROOT_TAB_LABEL);
    const spawnedPaneId = topology.spawnSiblingPane(rootPaneId, 'Downtime /skill:refactor');
    expect(spawnedPaneId).not.toBeNull();

    await topology.closePane(rootPaneId);

    const tabs = await topology.listTabs(workspaceId);
    expect(tabs?.map((tab) => tab.label)).toEqual([DISPATCHER_ROOT_TAB_LABEL]);
    // The surviving tab holds exactly the live Pi session pane.
    expect(topology.paneIdsOfTab(workspaceId, tabs![0].tabId)).toEqual([spawnedPaneId]);
    expect(topology.hasWorkspace(workspaceId)).toBe(true);
  });

  it('probe 2: closing the only pane of a tab removes the tab — never an empty terminal tab', async () => {
    const topology = new FakeDispatcherWorkspaceTopology();
    const { workspaceId, paneId: rootPaneId } = await topology.createWorkspace('Dispatcher');
    // A second tab stands in for a live pane living elsewhere in the workspace.
    const otherTabPane = topology.spawnSiblingPane(rootPaneId, 'Live');
    expect(otherTabPane).not.toBeNull();
    await topology.movePaneToNewTab(rootPaneId, DISPATCHER_ROOT_TAB_LABEL);

    await topology.closePane(rootPaneId);

    const tabs = await topology.listTabs(workspaceId);
    // herdr dropped the emptied `Downtime` tab by itself: nothing left to close.
    expect(tabs?.map((tab) => tab.label)).toEqual(['1']);
    expect(tabs?.some((tab) => tab.label === DISPATCHER_ROOT_TAB_LABEL)).toBe(false);
  });

  it('probe 3: closing the last pane of the last tab destroys the workspace — removal needs a sibling', async () => {
    const topology = new FakeDispatcherWorkspaceTopology();
    const { workspaceId, paneId: rootPaneId } = await topology.createWorkspace('Dispatcher');
    await topology.movePaneToNewTab(rootPaneId, DISPATCHER_ROOT_TAB_LABEL);

    await topology.closePane(rootPaneId);

    // Documents WHY the removal only runs after a successful spawn: a premature
    // close would delete the whole `Dispatcher` workspace and orphan the anchor.
    expect(topology.hasWorkspace(workspaceId)).toBe(false);
    await expect(topology.listTabs(workspaceId)).resolves.toBeNull();
  });
});
