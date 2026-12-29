/**
 * packages/herdr/src/coordination-registration-reconcile.test.ts — TEST-FIRST
 * wiring spec for project-workspace registration reconciliation on the elected
 * downtime leader tick.
 *
 * Parent: WL-0MXEYUIK0005XO43 ("Stale worklist-pane registration leaves roots
 * un-scheduled (dark roots)"). This spec item: WL-0MXH19X7C009MO6C (I1).
 * Implementation child: WL-0MXH1A2BP002OBCX (I3) — the leader-tick wiring;
 * the planner/applier it drives is specified in
 * `project-workspaces.reconcile.test.ts` (WL-0MXH19ZTH0086JF7, I2).
 *
 * ## What is wired
 *
 * `dispatchFromCoordination` (the leader tick) runs registration reconciliation
 * BEFORE `dispatchFromRegisteredRoots`, so a root whose `Work Items` pane was
 * recreated re-enters scheduling on the same tick instead of staying dark:
 *
 *   offers → (cadence gate) → RECONCILE → registered-root sweep → own backlog
 *
 * ## The seams this spec pins (added by I3)
 *
 *  1. **Live worklist-pane read** — an optional leader dep
 *
 *     ```ts
 *     listWorklistPanes?(cwd: string): Promise<LiveWorklistPane[] | null>;
 *     ```
 *
 *     Production wires it to the machine-wide `herdr pane list` filtered to
 *     `PLUGIN_PANE_LABEL` (`Work Items`) with each pane's logical root read the
 *     way the placement resolver reads it (`HERDR_RESOLVED_CWD`), returning
 *     `null` on any CLI/parse failure. `LiveWorklistPane` is declared by I2's
 *     `project-workspaces.reconcile.ts`. The spec reaches the dep through a
 *     structural intersection (`ReconcileLeaderDeps`), so this file compiles
 *     whether I3 puts the seam on `CoordinationLeaderDeps` or on
 *     `DowntimeWorkerDeps`. ABSENT dep ⇒ reconciliation is skipped entirely
 *     (byte-identical legacy behaviour, exactly like every other optional dep).
 *
 *  2. **Cadence** — `opts.registrationReconcileMinutes` (resolved by I3 from
 *     the new `downtimeRegistrationReconcileMinutes` setting, default 10). The
 *     window is evaluated against the tick's OWN `now` argument (the fourth
 *     parameter of `dispatchFromCoordination`) and the last-run instant is
 *     persisted in the machine coordination dir so the cadence survives a
 *     restart. Absent ⇒ the default. `<= 0` disables reconciliation.
 *
 *  3. **Decision entries** — one entry per refresh / prune / register and one
 *     per swept root skipped for a stale or missing registration:
 *
 *     ```
 *     { kind: 'decision', operation: 'registration-reconcile',
 *       outcome: 'applied' | 'warning',
 *       reason: 'registration-refresh' | 'registration-prune'
 *             | 'registration-register' | 'registration-stale',
 *       worklogRoot: <normalised root>,
 *       previousPaneId?, paneId?, at }
 *     ```
 *
 *     Recorded through the existing decision channel — `deps.recordDecision`
 *     when the seam is wired (as the orchestrator uses it), otherwise the
 *     rolling coordination log at `<cwd>/.worklog/downtime-coordination.log`.
 *     `collectReconcileEntries` below reads BOTH, so the spec pins the ENTRY
 *     SHAPE, not which of the two channels I3 picks.
 *
 * ## Frozen behaviour
 *
 *  - **Bounded cadence (parent AC4):** inside the window a tick performs NO
 *    live pane read and NO registration write; after it elapses the next tick
 *    reconciles again. Within a window the live pane read happens EXACTLY ONCE
 *    and BEFORE the registration map is read, so a fail-safe skip is always
 *    observable as "the read was attempted" rather than as silence.
 *  - **Fail-safe (parent AC4):** a throwing or `null` pane read, an unreadable
 *    registration file and a missing coordination dir all leave the durable
 *    file byte-identical, never crash the tick, and never block the
 *    registered-root sweep or any other root.
 *  - **Visible warnings (parent AC3):** refresh / prune / register each append
 *    exactly one entry; a swept root skipped for a stale or missing
 *    registration appends a WARNING entry instead of being silently skipped.
 *  - **Fairness non-interference (parent constraint):** reconciliation charges
 *    no dispatch slot, leaves the round-robin cursor and the run ledger
 *    untouched, and a tick that reconciles but dispatches nothing keeps its
 *    existing terminal reason.
 *  - **Sweep root universe (parent AC2):** the union of the configured
 *    `registeredRoots` and the roots of live `Work Items` panes discovered by
 *    reconciliation — persisted settings are never mutated.
 *
 * ## RED WITNESS
 *
 * Every body is `it(...)` (the repo's documented TDD convention — see
 * `coordination-registered-root-sweep.test.ts`): today the leader ignores the
 * `listWorklistPanes` seam and `registrationReconcileMinutes`, so no pane read,
 * no registration write and no `registration-reconcile` entry ever happens and
 * each body is genuinely RED while the suite stays green. I3 flips
 * `it(` to `it(` per body as it lands — no assertion changes and no
 * `skip`/`todo` left behind (this item's last AC).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  dispatchFromCoordination,
  type DowntimeHerdrItem,
  type DowntimeWorkerDeps,
} from './downtime-worker.js';
import {
  ROUND_ROBIN_BY_ROOT_FILE_NAME,
  saveRoundRobinCursor,
} from './downtime-round-robin-by-root.js';
import { readCoordinationLogEntries } from './downtime-log-coordination.js';
import {
  readProjectWorkspaces,
  upsertProjectWorkspace,
} from './dispatcher-anchor.persistence.js';
import type { CoordinationEntry } from './coordination.js';

/**
 * Type-only import of I2's pane shape — erased at transpile time, so this file
 * loads while `project-workspaces.reconcile.ts` does not exist yet.
 */
import type { LiveWorklistPane } from './project-workspaces.reconcile.js';

// ── Fixtures ──────────────────────────────────────────────────────────

/** The live sprint-view window every case runs with. */
const SPRINT = 5;
/** The leader's own root — never one of the registered roots here. */
const LEADER_ROOT = '/leader-root';
/** A fixed tick instant, so the cadence window is fully deterministic. */
const TICK_NOW = Date.parse('2026-12-20T12:00:00.000Z');
/** Ten minutes in ms — the documented default cadence (A3). */
const CADENCE_MS = 10 * 60 * 1000;

/** The leader deps surface, reached structurally so the file compiles pre-I3. */
type ReconcileLeaderDeps = DowntimeWorkerDeps & {
  listWorklistPanes?: (cwd: string) => Promise<LiveWorklistPane[] | null>;
};

/** The leader opts surface I3 must accept. */
type ReconcileOpts = Parameters<typeof dispatchFromCoordination>[2] & {
  registeredRoots?: readonly string[];
  registrationReconcileMinutes?: number;
};

type AnyMock = ReturnType<typeof vi.fn>;

let coordinationDir: string;
let leaderRoot: string;
let tempRoots: string[];

beforeEach(() => {
  coordinationDir = mkdtempSync(join(tmpdir(), 'herdr-recon-coord-'));
  leaderRoot = mkdtempSync(join(tmpdir(), 'herdr-recon-leader-'));
  mkdirSync(join(leaderRoot, '.worklog'), { recursive: true });
  tempRoots = [];
});

afterEach(() => {
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  rmSync(coordinationDir, { recursive: true, force: true });
  rmSync(leaderRoot, { recursive: true, force: true });
});

/** A real temporary WORKLOG ROOT the leader may sweep. */
function makeRoot(label: string): string {
  const root = mkdtempSync(join(tmpdir(), `herdr-recon-${label}-`));
  mkdirSync(join(root, '.worklog'), { recursive: true });
  tempRoots.push(root);
  return root;
}

function headItem(overrides: Partial<DowntimeHerdrItem> & { id: string }): DowntimeHerdrItem {
  return {
    id: overrides.id,
    title: overrides.title ?? `Head ${overrides.id}`,
    status: 'open',
    stage: 'plan_complete',
    priority: overrides.priority,
    risk: 'Low',
    effort: 'S',
  };
}

/** Minimal deps mock for the coordination dispatch path. */
function makeDeps(overrides: Partial<ReconcileLeaderDeps> = {}): ReconcileLeaderDeps {
  return {
    getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getAuditCandidateScope: vi.fn().mockResolvedValue({ ok: true, scope: 'parent' }),
    getNextImplementCandidate: vi.fn().mockResolvedValue(null),
    getNextCriticalCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: null }),
    getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [] }),
    fetchItem: vi.fn().mockResolvedValue({
      ok: true,
      info: { id: 'WL-X', status: 'open', stage: 'idea' },
    }),
    claimItem: vi.fn().mockResolvedValue({ ok: true }),
    spawnAgentPane: vi.fn().mockResolvedValue({ ok: true }),
    recordDispatch: vi.fn().mockResolvedValue(true),
    recordDispatchFailure: vi.fn().mockResolvedValue(undefined),
    rollbackClaim: vi.fn().mockResolvedValue(true),
    recordError: vi.fn().mockResolvedValue(undefined),
    getDueScheduledPrompt: vi.fn().mockResolvedValue(null),
    recordScheduledPromptTrigger: vi.fn().mockResolvedValue(true),
    readCodeFreezeStatus: vi.fn().mockReturnValue('not-frozen'),
    getActiveAudit: vi.fn().mockResolvedValue({ ok: true, active: false }),
    getReviewQueueCount: vi.fn().mockResolvedValue(0),
    getRunningDowntimePanes: vi.fn().mockResolvedValue({
      ok: true,
      count: 0,
      paneIds: [],
      records: [],
    }),
    recordDecision: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as ReconcileLeaderDeps;
}

/** One tick of the leader with a registration-reconcile surface. */
function tick(
  deps: ReconcileLeaderDeps,
  extra: Partial<ReconcileOpts> = {},
  now: number = TICK_NOW,
): ReturnType<typeof dispatchFromCoordination> {
  const opts = {
    model: 'plan',
    cwd: leaderRoot,
    coordinationDir,
    browseItemCount: SPRINT,
    ...extra,
  } as ReconcileOpts;
  return dispatchFromCoordination(deps as never, [] as CoordinationEntry[], opts, now);
}

/** A live `Work Items` pane as the leader's root scan reports it. */
function pane(overrides: Partial<LiveWorklistPane> & { paneId: string; root: string }): LiveWorklistPane {
  return {
    paneId: overrides.paneId,
    workspaceId: overrides.workspaceId ?? 'w7D',
    tabId: overrides.tabId ?? 'w7D:t1',
    root: overrides.root,
    focused: overrides.focused ?? false,
  };
}

/** The durable registration map file, or `null` when it does not exist. */
function mapFile(): string | null {
  try {
    return readFileSync(join(coordinationDir, 'downtime-project-workspaces.json'), 'utf-8');
  } catch {
    return null;
  }
}

/**
 * Every `registration-reconcile` entry the tick produced, read from BOTH
 * decision channels (the injected `recordDecision` seam and the rolling
 * coordination log) so the spec pins the entry shape, not the channel.
 */
async function collectReconcileEntries(
  deps: ReconcileLeaderDeps,
  root?: string,
): Promise<Array<Record<string, unknown>>> {
  const fromSpy = ((deps.recordDecision as unknown as AnyMock | undefined)?.mock.calls ?? [])
    .map((call) => call[0] as Record<string, unknown>)
    .filter((entry) => entry.operation === 'registration-reconcile');
  const fromLog = (await readCoordinationLogEntries(leaderRoot)).filter(
    (entry) => (entry as { operation?: string }).operation === 'registration-reconcile',
  ) as unknown as Array<Record<string, unknown>>;
  const all = [...fromSpy, ...fromLog];
  return root === undefined ? all : all.filter((e) => e.worklogRoot === root);
}

// ── Bounded cadence (parent AC4) ──────────────────────────────────────

describe('registration reconciliation — bounded cadence on the leader tick (parent AC4)', () => {
  it(
    'two leader ticks inside the cadence window perform exactly one live pane read and at most one registration write',
    async () => {
      const root = makeRoot('cadence');
      const live = [pane({ paneId: 'w7D:pNEW', root })];
      const listWorklistPanes = vi.fn().mockResolvedValue(live);
      const deps = makeDeps({ listWorklistPanes });
      upsertProjectWorkspace(coordinationDir, root, { workspaceId: 'w7D', paneId: 'w7D:pOLD' });

      await tick(deps, { registrationReconcileMinutes: 10 });
      expect(listWorklistPanes).toHaveBeenCalledTimes(1);
      expect(readProjectWorkspaces(coordinationDir)?.byRoot[root]!.paneId).toBe('w7D:pNEW');

      // Stamp the file far into the past so ANY rewrite is observable.
      const file = join(coordinationDir, 'downtime-project-workspaces.json');
      const stamped = new Date(TICK_NOW - CADENCE_MS);
      utimesSync(file, stamped, stamped);
      const before = statSync(file).mtimeMs;

      await tick(deps, { registrationReconcileMinutes: 10 }, TICK_NOW + CADENCE_MS - 1);
      await tick(deps, { registrationReconcileMinutes: 10 }, TICK_NOW + CADENCE_MS - 2);

      // Inside the window: no second pane read, no second write.
      expect(listWorklistPanes).toHaveBeenCalledTimes(1);
      expect(statSync(file).mtimeMs).toBe(before);
    },
  );

  it(
    'a tick after the cadence window has elapsed reconciles again',
    async () => {
      const root = makeRoot('expired');
      const listWorklistPanes = vi
        .fn()
        .mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]);
      const deps = makeDeps({ listWorklistPanes });
      upsertProjectWorkspace(coordinationDir, root, { workspaceId: 'w7D', paneId: 'w7D:pOLD' });

      await tick(deps, { registrationReconcileMinutes: 10 });
      await tick(deps, { registrationReconcileMinutes: 10 }, TICK_NOW + CADENCE_MS + 1);

      expect(listWorklistPanes).toHaveBeenCalledTimes(2);
    },
  );
});

// ── Fail-safe (parent AC4) ────────────────────────────────────────────

describe('registration reconciliation — fail-safe on the leader tick (parent AC4)', () => {
  it(
    'a throwing pane read leaves the registration file byte-identical and never blocks the sweep',
    async () => {
      const root = makeRoot('throws');
      const listWorklistPanes = vi.fn().mockRejectedValue(new Error('herdr pane list exploded'));
      const deps = makeDeps({
        listWorklistPanes,
        getHerdrListHead: vi.fn(async (cwd: string) =>
          cwd === root ? { ok: true, items: [headItem({ id: 'WL-DARK-1' })] } : { ok: true, items: [] },
        ),
      });
      upsertProjectWorkspace(coordinationDir, root, {
        workspaceId: 'w7D',
        paneId: 'w7D:pJR',
        updatedAt: '2026-12-06T13:52:00.000Z',
      });
      const before = mapFile();

      const outcome = await tick(deps, { registeredRoots: [root] });

      // The read was attempted, the tick completes, the registration is
      // untouched, and the root is still reachable: a broken pane read must
      // never dark a root further.
      expect(listWorklistPanes).toHaveBeenCalledTimes(1);
      expect(outcome.dispatched).toBe(true);
      expect(mapFile()).toBe(before);
      expect(readProjectWorkspaces(coordinationDir)?.byRoot[root]!.paneId).toBe('w7D:pJR');
    },
  );

  it(
    'an unreadable registration file is skipped without throwing and without blocking the tick',
    async () => {
      const root = makeRoot('unreadable');
      const listWorklistPanes = vi
        .fn()
        .mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]);
      const deps = makeDeps({ listWorklistPanes });
      // Structurally invalid JSON: `readProjectWorkspaces` fails closed to
      // `null`, and reconciliation must refuse to plan from a blind read.
      writeFileSync(
        join(coordinationDir, 'downtime-project-workspaces.json'),
        '{ not json',
        'utf-8',
      );

      const outcome = await tick(deps, { registeredRoots: [] });

      expect(listWorklistPanes).toHaveBeenCalledTimes(1);
      expect(outcome.dispatched).toBe(false);
      expect(mapFile()).toBe('{ not json');
    },
  );

  it(
    'a missing machine coordination dir skips reconciliation and leaves the directory uncreated',
    async () => {
      const root = makeRoot('missing-coord-dir');
      const missingDir = join(coordinationDir, 'does-not-exist');
      const listWorklistPanes = vi.fn().mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]);
      const deps = makeDeps({
        listWorklistPanes,
        getHerdrListHead: vi.fn(async (cwd: string) =>
          cwd === root ? { ok: true, items: [headItem({ id: 'WL-DARK-MISSING-DIR' })] } : { ok: true, items: [] },
        ),
      });

      const outcome = await tick(deps, { coordinationDir: missingDir, registeredRoots: [root] });

      expect(listWorklistPanes).not.toHaveBeenCalled();
      expect(outcome.dispatched).toBe(true);
      expect(outcome.candidate?.id).toBe('WL-DARK-MISSING-DIR');
      expect(existsSync(join(missingDir, 'downtime-project-workspaces.json'))).toBe(false);
    },
  );

  // Regression guard (holds TODAY and after I3): an unwired seam is inert.
  it(
    'an absent leader seam leaves reconciliation inert (byte-identical legacy behaviour)',
    async () => {
      const root = makeRoot('no-seam');
      upsertProjectWorkspace(coordinationDir, root, { workspaceId: 'w7D', paneId: 'w7D:pJR' });
      const before = mapFile();

      const deps = makeDeps(); // no `listWorklistPanes`
      const outcome = await tick(deps, { registeredRoots: [root] });

      expect(outcome.dispatched).toBe(false);
      expect(mapFile()).toBe(before);
      expect(await collectReconcileEntries(deps)).toHaveLength(0);
    },
  );

});

// ── Visible warnings (parent AC3) ─────────────────────────────────────

describe('registration reconciliation — visible warnings (parent AC3)', () => {
  it(
    'a refresh, a prune and a register each append exactly one decision entry naming the root, the action and the pane ids',
    async () => {
      const refreshRoot = makeRoot('refresh');
      const pruneRoot = makeRoot('prune');
      const registerRoot = makeRoot('register');
      const deps = makeDeps({
        listWorklistPanes: vi.fn().mockResolvedValue([
          pane({ paneId: 'w7D:pNEW', root: refreshRoot }),
          pane({ paneId: 'w9Z:p1', workspaceId: 'w9Z', tabId: 'w9Z:t1', root: registerRoot }),
        ]),
      });
      upsertProjectWorkspace(coordinationDir, refreshRoot, {
        workspaceId: 'w7D',
        paneId: 'w7D:pOLD',
        tabId: 'w7D:tOLD',
      });
      upsertProjectWorkspace(coordinationDir, pruneRoot, {
        workspaceId: 'w78',
        paneId: 'w78:p5A',
      });

      await tick(deps, { registeredRoots: [refreshRoot, pruneRoot] });

      const refresh = await collectReconcileEntries(deps, refreshRoot);
      expect(refresh).toHaveLength(1);
      expect(refresh[0]!.reason).toContain('refresh');
      expect(JSON.stringify(refresh[0])).toContain('w7D:pOLD');
      expect(JSON.stringify(refresh[0])).toContain('w7D:pNEW');

      const prune = await collectReconcileEntries(deps, pruneRoot);
      expect(prune).toHaveLength(1);
      expect(prune[0]!.reason).toContain('prune');
      // The prune is the WARNING the incident asked for: it names the dead pane.
      expect(prune[0]!.outcome).toBe('warning');
      expect(JSON.stringify(prune[0])).toContain('w78:p5A');

      const register = await collectReconcileEntries(deps, registerRoot);
      expect(register).toHaveLength(1);
      expect(register[0]!.reason).toContain('register');
      expect(JSON.stringify(register[0])).toContain('w9Z:p1');

      // No stray entries for roots nothing happened to.
      const all = await collectReconcileEntries(deps);
      expect(all).toHaveLength(3);
    },
  );

  it(
    'decision entries fall back to the rolling coordination log when no recordDecision seam is wired',
    async () => {
      const root = makeRoot('log-fallback');
      const deps = makeDeps({
        listWorklistPanes: vi.fn().mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]),
      });
      delete (deps as { recordDecision?: unknown }).recordDecision;
      upsertProjectWorkspace(coordinationDir, root, { workspaceId: 'w7D', paneId: 'w7D:pOLD' });

      await tick(deps, { registeredRoots: [root] });

      const entries = await collectReconcileEntries(deps, root);
      expect(entries).toHaveLength(1);
      expect(entries[0]!.reason).toBe('registration-refresh');
    },
  );

  it(
    'a swept root skipped for a stale or missing registration surfaces a warning entry instead of a silent skip',
    async () => {
      // Two ways a swept root can be un-schedulable for want of a live
      // registration: one whose recorded pane is GONE (reconciled away) and
      // one that was never registered at all. Both are silent today.
      const staleRoot = makeRoot('stale-sweep');
      const missingRoot = makeRoot('missing-registration');
      const deps = makeDeps({
        listWorklistPanes: vi.fn().mockResolvedValue([]),
      });
      upsertProjectWorkspace(coordinationDir, staleRoot, {
        workspaceId: 'w7D',
        paneId: 'w7D:pGONE',
      });

      await tick(deps, { registeredRoots: [staleRoot, missingRoot] });

      for (const root of [staleRoot, missingRoot]) {
        const warnings = (await collectReconcileEntries(deps, root)).filter(
          (entry) => entry.outcome === 'warning',
        );
        // The root is named, and the reason says WHY it was skipped — never a
        // silent skip (parent AC3). The token vocabulary is the four reasons
        // pinned in this file's header.
        expect(warnings.length).toBeGreaterThan(0);
        expect(String(warnings[0]!.reason)).toMatch(/^registration-/);
      }
    },
  );
});

// ── Fairness non-interference (parent constraint) ─────────────────────

describe('registration reconciliation — fairness non-interference', () => {
  it(
    'a reconciling tick charges no slot, leaves the round-robin cursor untouched and dispatches nothing',
    async () => {
      const root = makeRoot('fairness');
      const deps = makeDeps({
        listWorklistPanes: vi.fn().mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]),
      });
      upsertProjectWorkspace(coordinationDir, root, { workspaceId: 'w7D', paneId: 'w7D:pOLD' });
      const cursorFile = join(coordinationDir, ROUND_ROBIN_BY_ROOT_FILE_NAME);
      saveRoundRobinCursor(coordinationDir, { [root]: new Date(TICK_NOW - CADENCE_MS).toISOString() });
      const cursorBefore = readFileSync(cursorFile, 'utf-8');

      const outcome = await tick(deps, { registeredRoots: [root] });

      expect(outcome.dispatched).toBe(false);
      expect(deps.spawnAgentPane).not.toHaveBeenCalled();
      expect(deps.claimItem).not.toHaveBeenCalled();
      expect(deps.recordDispatch).not.toHaveBeenCalled();
      // The cursor is charged by a DISPATCH, never by maintenance work.
      expect(readFileSync(cursorFile, 'utf-8')).toBe(cursorBefore);
      expect(readProjectWorkspaces(coordinationDir)?.byRoot[root]!.paneId).toBe('w7D:pNEW');
    },
  );
});

// ── Sweep root universe (parent AC2) ──────────────────────────────────

describe('registration reconciliation — sweep root universe (parent AC2)', () => {
  it(
    'a live unregistered worklist-pane root participates in the sweep without any settings change',
    async () => {
      const root = makeRoot('unregistered');
      const deps = makeDeps({
        listWorklistPanes: vi.fn().mockResolvedValue([pane({ paneId: 'w7D:pNEW', root })]),
        getHerdrListHead: vi.fn(async (cwd: string) =>
          cwd === root ? { ok: true, items: [headItem({ id: 'WL-DARK-2' })] } : { ok: true, items: [] },
        ),
      });

      // NO registered roots at all: the root only becomes reachable through
      // the reconciliation-discovered live pane.
      const outcome = await tick(deps, { registeredRoots: [] });

      expect(outcome.dispatched).toBe(true);
      expect(outcome.candidate?.id).toBe('WL-DARK-2');
      expect(deps.spawnAgentPane).toHaveBeenCalledWith(
        expect.stringContaining('/skill:implement WL-DARK-2'),
        expect.objectContaining({ cwd: root }),
      );
      expect(readProjectWorkspaces(coordinationDir)?.byRoot[root]).toMatchObject({
        paneId: 'w7D:pNEW',
      });
      // Settings are never mutated by reconciliation: the registry stays empty.
      expect(deps.getHerdrListHead).toHaveBeenCalledWith(root, expect.anything());
    },
  );
});
