/**
 * packages/herdr/src/project-workspaces.reconcile.test.ts — TEST-FIRST
 * regression spec for project-workspace registration reconciliation
 * (planner + persisted applier).
 *
 * Parent: WL-0MXEYUIK0005XO43 ("Stale worklist-pane registration leaves roots
 * un-scheduled (dark roots)"). This spec item: WL-0MXH19X7C009MO6C (I1).
 * Implementation children:
 *   - WL-0MXH19ZTH0086JF7 (I2) — `project-workspaces.reconcile.ts` (planner + applier)
 *   - WL-0MXH1A2BP002OBCX (I3) — leader-tick wiring (see
 *     `coordination-registration-reconcile.test.ts`)
 *
 * ## The incident this pins
 *
 * `~/.herdr/downtime/downtime-project-workspaces.json` maps a normalised
 * worklog root to `{ workspaceId, paneId, tabId, updatedAt }`. Entries are
 * written write-through from a live plugin-pane match and are NEVER compared
 * against `herdr pane list` again. When a `Work Items` pane is recreated (tab
 * reopened, session restored) the recorded `paneId` goes stale, so a root can
 * be invisible to scheduling for days — the 2026-12-08 report had ContextHub
 * dark since Dec 6 while `w7D:pM0` was live.
 *
 * ## The contract pinned here (implemented by I2)
 *
 * Module: `packages/herdr/src/project-workspaces.reconcile.ts`
 *
 * ```ts
 * export interface LiveWorklistPane {
 *   paneId: string;
 *   workspaceId: string;
 *   tabId: string;
 *   // Logical worklog root the pane advertises (HERDR_RESOLVED_CWD), NOT normalised.
 *   root: string;
 *   // True when the pane is focused in its workspace.
 *   focused: boolean;
 * }
 *
 * export type ReconciliationSkipReason =
 *   | 'registration-unreadable'   // the map could not be read/parsed
 *   | 'live-panes-unreadable';    // `herdr pane list` (or its root scan) failed
 *
 * export type RefreshAction = {
 *   action: 'refresh';
 *   // NORMALISED root (the placement resolver's normalizeRoot rule).
 *   root: string;
 *   previousPaneId?: string;
 *   previousWorkspaceId?: string;
 *   previousTabId?: string;
 *   workspaceId: string;
 *   paneId: string;
 *   tabId: string;
 * };
 * export type PruneAction = {
 *   action: 'prune';
 *   root: string;
 *   previousPaneId?: string;
 *   previousWorkspaceId?: string;
 *   previousTabId?: string;
 *   // Machine-readable warning reason the caller logs (parent AC1/AC3).
 *   reason: 'no-live-worklist-pane';
 * };
 * export type RegisterAction = {
 *   action: 'register';
 *   root: string;
 *   workspaceId: string;
 *   paneId: string;
 *   tabId: string;
 * };
 * export type RegistrationReconcileAction = RefreshAction | PruneAction | RegisterAction;
 *
 * export interface RegistrationReconciliationPlan {
 *   actions: RegistrationReconcileAction[];
 *   // Present ONLY when the planner refused to plan (parent AC4 fail-safe).
 *   skipReason?: ReconciliationSkipReason;
 * }
 *
 * // Pure: identical inputs return deeply equal plans; no file, clock or CLI reads.
 * export function planProjectWorkspaceReconciliation(
 *   registered: ProjectWorkspacesByRoot | null,
 *   livePanes: readonly LiveWorklistPane[] | null,
 * ): RegistrationReconciliationPlan;
 *
 * export interface RegistrationReconcileApplyResult {
 *   // Actions successfully written to the durable map (0 when nothing changed).
 *   applied: number;
 *   // True only when the map file was actually written.
 *   written: boolean;
 *   // Map-level reconciliation instant (reconciledAt), when one was written.
 *   reconciledAt?: string;
 *   // True when a write failed - reported, never thrown (parent AC4).
 *   failed?: boolean;
 * }
 *
 * export function applyProjectWorkspaceReconciliation(
 *   dir: string,
 *   plan: RegistrationReconciliationPlan,
 *   now?: string,
 * ): RegistrationReconcileApplyResult;
 * ```
 *
 * Frozen rules (parent AC1–AC5):
 *
 *  1. **Refresh** — a registered root whose `paneId` is NOT among the live
 *     worklist pane ids, but which HAS a live `Work Items` pane for the same
 *     normalised root, refreshes to that pane and carries the previous ids.
 *  2. **Prune** — a registered root with no live `Work Items` pane is pruned
 *     carrying the previous ids and a machine-readable reason, so the caller
 *     can log the warning parent AC3 demands.
 *  3. **Register** — a live `Work Items` pane whose normalised root has no
 *     registration registers `workspaceId`/`paneId`/`tabId`.
 *  4. **Deterministic candidate rule** — when one root has several live
 *     `Work Items` panes the FOCUSED pane wins, else the HIGHEST pane id
 *     (herdr ids increase within a workspace), so the choice never depends on
 *     map/list ordering. (Note this is the inverse of the placement resolver's
 *     lowest-id ambiguity rule, deliberately: reconciliation wants the newest
 *     pane, placement wants the oldest surviving one.)
 *  5. **Shared normalisation** — roots are compared with the placement
 *     resolver's `normalizeRoot` rule, never a second vocabulary, so a
 *     trailing slash cannot fork a root into "unregistered".
 *  6. **Fail-safe (parent AC4)** — an unreadable registration map or an
 *     unreadable live pane list yields an EMPTY plan plus a `skipReason`;
 *     neither the planner nor the applier ever throws across the module
 *     boundary.
 *  7. **Zero writes on an empty plan** — an already-correct registration (or a
 *     skipped plan) leaves the file byte-identical, and the applier records the
 *     reconciliation instant map-level (`reconciledAt`) so the record's
 *     `updatedAt` keeps its documented meaning of "last successful live
 *     plugin-pane match" and can never mask a genuinely stuck root. I2
 *     therefore also surfaces `reconciledAt` from the existing
 *     `readProjectWorkspaces` reader (additive optional field on
 *     `ProjectWorkspacesByRoot`), which is how these specs observe it.
 *
 * ## RED WITNESS
 *
 * Every body below awaits `loadReconcile()`, a dynamic import of the module I2
 * adds. Until it exists that import rejects, so the suite stays green under
 * vitest's documented `it.fails(...)` TDD convention (see
 * `coordination-registered-root-sweep.test.ts`, `settings.test.ts`) while each
 * body is genuinely RED. The post-implementation change is mechanical: flip
 * `it.fails(` to `it(` in this file as I2 lands — no assertion changes, no
 * `skip`/`todo` left behind (this item's last AC).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  readProjectWorkspaces,
  upsertProjectWorkspace,
} from './dispatcher-anchor.persistence.js';
import type {
  ProjectWorkspacesByRoot,
  ProjectWorkspaceRecord,
} from './dispatcher-anchor.contract.js';

/**
 * Type-only import: erased at transpile time, so this file loads (and the
 * suite stays green) while `project-workspaces.reconcile.ts` does not exist
 * yet. Runtime values come from `loadReconcile()` inside each body.
 */
import type {
  LiveWorklistPane,
  RegistrationReconciliationPlan,
  RegistrationReconcileApplyResult,
} from './project-workspaces.reconcile.js';

/** The module under test — rejects until WL-0MXH19ZTH0086JF7 lands. */
async function loadReconcile(): Promise<{
  planProjectWorkspaceReconciliation: (
    registered: ProjectWorkspacesByRoot | null,
    livePanes: readonly LiveWorklistPane[] | null,
  ) => RegistrationReconciliationPlan;
  applyProjectWorkspaceReconciliation: (
    dir: string,
    plan: RegistrationReconciliationPlan,
    now?: string,
  ) => RegistrationReconcileApplyResult;
}> {
  return (await import('./project-workspaces.reconcile.js')) as never;
}

// ── Fixtures ──────────────────────────────────────────────────────────

const ROOT = '/work/contexthub';
/** A second root, deliberately written with a trailing slash in one case. */
const OTHER_ROOT = '/work/tce-main-street';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'herdr-reconcile-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** A live `Work Items` pane as the leader's root scan reports it. */
function pane(overrides: Partial<LiveWorklistPane> & { paneId: string }): LiveWorklistPane {
  return {
    paneId: overrides.paneId,
    workspaceId: overrides.workspaceId ?? 'w7D',
    tabId: overrides.tabId ?? 'w7D:t1',
    root: overrides.root ?? ROOT,
    focused: overrides.focused ?? false,
  };
}

/** A persisted registration map with one root. */
function registered(
  root: string,
  record: ProjectWorkspaceRecord,
): ProjectWorkspacesByRoot {
  return { byRoot: { [root]: record } };
}

/** The raw bytes of the durable map file (write-detection witness). */
function rawMap(): string {
  return readFileSync(join(dir, 'downtime-project-workspaces.json'), 'utf-8');
}

function actionsOf(plan: RegistrationReconciliationPlan) {
  return plan.actions;
}

// ── Planner: refresh / prune / register (parent AC1, AC2, AC5) ────────

describe('registration reconciliation — planner (parent AC5(a)–(c))', () => {
  it(
    'AC5(a): a registered root whose paneId is absent from the live list refreshes to the live Work Items pane',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(
        registered(ROOT, {
          workspaceId: 'w7D',
          paneId: 'w7D:pJR', // the pane the 2026-12-08 report found stale
          tabId: 'w7D:tA',
          updatedAt: '2026-12-06T13:52:00.000Z',
        }),
        [pane({ paneId: 'w7D:pM0', tabId: 'w7D:tM' })],
      );

      expect(result.skipReason).toBeUndefined();
      const [action] = result.actions;
      expect(action).toBeDefined();
      expect(action!.action).toBe('refresh');
      expect(action!.root).toBe(ROOT);
      // The live pane is the new target…
      expect(action!.paneId).toBe('w7D:pM0');
      expect(action!.tabId).toBe('w7D:tM');
      expect(action!.workspaceId).toBe('w7D');
      // …and the stale ids ride along so the warning can name both.
      expect(action!.previousPaneId).toBe('w7D:pJR');
      expect(action!.previousTabId).toBe('w7D:tA');
    },
  );

  it(
    'AC5(b): a registered root with no live Work Items pane is pruned carrying the previous pane id and a warning reason',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(
        registered('/work/games-curator', {
          workspaceId: 'w78',
          paneId: 'w78:p5A',
          tabId: 'w78:t9',
          updatedAt: '2026-11-21T00:00:00.000Z',
        }),
        [pane({ paneId: 'w7D:pM0', root: ROOT })],
      );

      const [action] = result.actions;
      expect(action).toBeDefined();
      expect(action!.action).toBe('prune');
      expect(action!.root).toBe('/work/games-curator');
      expect(action!.previousPaneId).toBe('w78:p5A');
      expect(action!.previousWorkspaceId).toBe('w78');
      expect(action!.previousTabId).toBe('w78:t9');
      // Machine-readable, so the caller logs ONE warning reason (parent AC3).
      expect(action!.reason).toBe('no-live-worklist-pane');
    },
  );

  it(
    'AC5(c): a live Work Items pane whose normalised root has no registration produces a register action',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pJR' }), [
        pane({ paneId: 'w3G:p1QB', workspaceId: 'w3G', tabId: 'w3G:t4', root: OTHER_ROOT }),
      ]);

      const [action] = result.actions;
      expect(action).toBeDefined();
      expect(action!.action).toBe('register');
      expect(action!.root).toBe(OTHER_ROOT);
      expect(action!.workspaceId).toBe('w3G');
      expect(action!.paneId).toBe('w3G:p1QB');
      expect(action!.tabId).toBe('w3G:t4');
    },
  );

  it(
    'an already-correct registration and a pane with no readable root produce NO action',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(
        registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pM0', tabId: 'w7D:tM' }),
        [pane({ paneId: 'w7D:pM0', tabId: 'w7D:tM' }), pane({ paneId: 'w7D:pX', root: '' })],
      );

      // No churn: a healthy registration costs nothing, and a pane that
      // reports no root can never be matched to a root (never registered).
      expect(actionsOf(result)).toEqual([]);
      expect(result.skipReason).toBeUndefined();
    },
  );

  it(
    'root normalisation is shared with the placement resolver: a trailing-slash pane root matches its registration',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(
        registered(`${ROOT}/`, { workspaceId: 'w7D', paneId: 'w7D:pM0', tabId: 'w7D:tM' }),
        [pane({ paneId: 'w7D:pNEW', root: ROOT })],
      );

      // ONE root, not two: no prune of the slash-keyed entry and no duplicate
      // register of the same root under a second key.
      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]!.action).toBe('refresh');
      expect(result.actions[0]!.root.replace(/\/+$/, '')).toBe(ROOT);
      expect(result.actions[0]!.paneId).toBe('w7D:pNEW');
    },
  );

  it(
    'an empty registration map registers a live Work Items pane and ignores other pane labels',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan({ byRoot: {} }, [
        { ...pane({ paneId: 'w7D:pOTHER', root: '/work/other' }), label: 'Terminal' },
        { ...pane({ paneId: 'w7D:pNEW', tabId: 'w7D:tM' }), label: 'Work Items' },
      ]);

      expect(result.skipReason).toBeUndefined();
      expect(result.actions).toEqual([
        {
          action: 'register',
          root: ROOT,
          workspaceId: 'w7D',
          paneId: 'w7D:pNEW',
          tabId: 'w7D:tM',
        },
      ]);
    },
  );
});

// ── Planner: deterministic candidate selection ────────────────────────

describe('registration reconciliation — deterministic candidate rule (A2)', () => {
  it(
    'the focused pane wins when one root has several live Work Items panes',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(
        registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pAAA' }),
        [pane({ paneId: 'w7D:pZZZ', focused: false }), pane({ paneId: 'w7D:pBBB', focused: true })],
      );

      expect(result.actions).toHaveLength(1);
      expect(result.actions[0]!.paneId).toBe('w7D:pBBB');
    },
  );

  it(
    'with no focused pane the highest pane id wins, and the choice is stable across repeated calls',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();
      const live = [
        pane({ paneId: 'w7D:p010' }),
        pane({ paneId: 'w7D:p900' }),
        pane({ paneId: 'w7D:p007' }),
      ];
      const first = plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:p001' }), live);

      expect(first.actions).toHaveLength(1);
      expect(first.actions[0]!.paneId).toBe('w7D:p900');
      // Ordering-independence: a shuffled input list yields an equal plan.
      const second = plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:p001' }), [
        ...live.slice(2),
        ...live.slice(0, 2),
      ]);
      expect(second).toEqual(first);
      expect(plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:p001' }), live)).toEqual(first);
    },
  );
});

// ── Planner: purity ───────────────────────────────────────────────────

describe('registration reconciliation — planner purity', () => {
  it(
    'identical inputs return deeply equal plans and the plan carries no clock-derived field',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();
      const registeredMap = registered(ROOT, {
        workspaceId: 'w7D',
        paneId: 'w7D:pJR',
        tabId: 'w7D:tA',
        updatedAt: '2026-12-06T13:52:00.000Z',
      });
      const live = [pane({ paneId: 'w7D:pM0' })];

      const a = plan(registeredMap, live);
      const b = plan(registeredMap, live);

      expect(a).toEqual(b);
      // A pure planner never stamps a timestamp: the applier owns the clock.
      expect(JSON.stringify(a)).not.toMatch(/20\d\d-\d\d-\d\dT/);
      // The inputs are not mutated by planning.
      expect(registeredMap.byRoot[ROOT]!.paneId).toBe('w7D:pJR');
      expect(live[0]!.paneId).toBe('w7D:pM0');
    },
  );
});

// ── Fail-safe (parent AC4) ────────────────────────────────────────────

describe('registration reconciliation — fail-safe planning (parent AC4)', () => {
  it(
    'AC5(d): a null live pane list yields an empty plan with a skip reason and never throws',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pJR' }), null);

      expect(result.actions).toEqual([]);
      expect(result.skipReason).toBe('live-panes-unreadable');
    },
  );

  it(
    'AC4: a null (unreadable) registration map yields an empty plan with a skip reason and never throws',
    async () => {
      const { planProjectWorkspaceReconciliation: plan } = await loadReconcile();

      const result = plan(null, [pane({ paneId: 'w7D:pM0' })]);

      // An unreadable map is NOT an empty map: registering everything from a
      // blind read would rewrite the durable file from a failed read.
      expect(result.actions).toEqual([]);
      expect(result.skipReason).toBe('registration-unreadable');
    },
  );

  it(
    'an unreadable registration map or pane list leaves the durable file byte-identical when applied',
    async () => {
      const { planProjectWorkspaceReconciliation: plan, applyProjectWorkspaceReconciliation: apply } =
        await loadReconcile();
      upsertProjectWorkspace(dir, ROOT, {
        workspaceId: 'w7D',
        paneId: 'w7D:pJR',
        tabId: 'w7D:tA',
        updatedAt: '2026-12-06T13:52:00.000Z',
      });
      const before = rawMap();

      for (const skipped of [
        plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pJR' }), null),
        plan(null, [pane({ paneId: 'w7D:pM0' })]),
      ]) {
        const result = apply(dir, skipped, '2026-12-20T12:00:00.000Z');
        expect(result.written).toBe(false);
        expect(result.applied).toBe(0);
      }

      expect(rawMap()).toBe(before);
    },
  );
});

// ── Applier (parent AC1/AC2, idempotence) ─────────────────────────────

describe('registration reconciliation — persisted applier', () => {
  it(
    'refresh and register are written through the durable map and a prune removes its root',
    async () => {
      const { planProjectWorkspaceReconciliation: plan, applyProjectWorkspaceReconciliation: apply } =
        await loadReconcile();
      upsertProjectWorkspace(dir, ROOT, { workspaceId: 'w7D', paneId: 'w7D:pJR', tabId: 'w7D:tA' });
      upsertProjectWorkspace(dir, OTHER_ROOT, { workspaceId: 'w3G', paneId: 'w3G:pOLD' });

      const result = apply(
        dir,
        plan(
          readProjectWorkspaces(dir),
          [pane({ paneId: 'w7D:pM0', tabId: 'w7D:tM' }), pane({ paneId: 'w9Z:p1', workspaceId: 'w9Z', tabId: 'w9Z:t1', root: '/work/new-root' })],
        ),
        '2026-12-20T12:00:00.000Z',
      );

      expect(result.failed).toBeUndefined();
      expect(result.written).toBe(true);
      expect(result.applied).toBe(3); // refresh + prune + register

      const map = readProjectWorkspaces(dir);
      expect(map).not.toBeNull();
      // AC5(a) — refreshed in place.
      expect(map!.byRoot[ROOT]).toMatchObject({
        workspaceId: 'w7D',
        paneId: 'w7D:pM0',
        tabId: 'w7D:tM',
      });
      // `updatedAt` keeps its documented meaning: last successful LIVE match.
      expect(map!.byRoot[ROOT]!.updatedAt).toBe('2026-12-20T12:00:00.000Z');
      // AC5(b) — the dead root is gone, never left to route into a dead pane.
      expect(map!.byRoot[OTHER_ROOT]).toBeUndefined();
      // AC5(c) — the new root is registered.
      expect(map!.byRoot['/work/new-root']).toMatchObject({ workspaceId: 'w9Z', paneId: 'w9Z:p1' });
      // The reconciliation instant is recorded MAP-LEVEL, so it can never be
      // mistaken for a root's check-in signal.
      expect(map!.reconciledAt).toBe('2026-12-20T12:00:00.000Z');
    },
  );

  it(
    'idempotence: applying an already-correct registration plan writes nothing',
    async () => {
      const { planProjectWorkspaceReconciliation: plan, applyProjectWorkspaceReconciliation: apply } =
        await loadReconcile();
      upsertProjectWorkspace(dir, ROOT, {
        workspaceId: 'w7D',
        paneId: 'w7D:pM0',
        tabId: 'w7D:tM',
        updatedAt: '2026-12-06T13:52:00.000Z',
      });
      const before = rawMap();

      const result = apply(
        dir,
        plan(readProjectWorkspaces(dir), [pane({ paneId: 'w7D:pM0', tabId: 'w7D:tM' })]),
        '2026-12-20T12:00:00.000Z',
      );

      expect(result.written).toBe(false);
      expect(result.applied).toBe(0);
      // Byte-identical: a reconcile tick on a healthy machine costs no write
      // and cannot bump `updatedAt` into masking a stuck root.
      expect(rawMap()).toBe(before);
    },
  );

  it(
    'a write I/O failure is reported, never thrown (parent AC4)',
    async () => {
      const { planProjectWorkspaceReconciliation: plan, applyProjectWorkspaceReconciliation: apply } =
        await loadReconcile();
      // A path that cannot hold the map: a regular file where a directory is
      // expected. Every write inside must fail closed.
      const blocker = join(dir, 'not-a-dir');
      writeFileSync(blocker, 'x', 'utf-8');

      const result = apply(
        blocker,
        plan(registered(ROOT, { workspaceId: 'w7D', paneId: 'w7D:pJR' }), [
          pane({ paneId: 'w7D:pM0', tabId: 'w7D:tM' }),
        ]),
        '2026-12-20T12:00:00.000Z',
      );

      expect(result).toBeDefined();
      expect(result.written).toBe(false);
      expect(result.failed).toBe(true);
      expect(result.applied).toBe(0);
    },
  );
});
