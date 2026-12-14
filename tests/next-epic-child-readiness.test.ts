/**
 * tests/next-epic-child-readiness.test.ts
 *
 * Epic child-readiness regression suite — child WL-0MXHSMVJQ008YD2V of parent
 * WL-0MXHSMQH40011TG4 ("wl next: an epic with no startable child must not be
 * offered"), observed from Phonon PH-0MXHS851J001QF4G.
 *
 * ## The defect this file pins
 *
 * An epic's readiness is derived from its children, but `filterCandidates()`
 * (`packages/shared/src/database/next-pipeline.ts`) gates only on the item's
 * *own* outbound edges (`hasActiveBlockers`). A parent whose every child is
 * dependency-blocked keeps `status=open`, so it competes as an ordinary open
 * candidate: `wl next` — and therefore the herdr downtime dispatcher — hands
 * out work a session cannot advance.
 *
 * ## The contract this file establishes (tests first)
 *
 * 1. `child-readiness.ts` exports `getChildReadiness(ctx, parentId, edgeCache?)`
 *    (its own module because the extraction guards cap `dependencies.ts` and
 *    `next-pipeline.ts` at 700 lines each)
 *    returning
 *    `{ childIds, startableChildIds, holdingChildren: [{ id, status, blockers }] }`
 *    where `childIds` are the parent's non-closed direct children,
 *    `startableChildIds` those the candidate pipeline could start now
 *    (non-closed, free of active blockers, not inside an in-progress subtree)
 *    and `holdingChildren` names each held child with the dependency edge
 *    target ids holding it (`blockers`).
 * 2. `filterCandidates()` excludes an item that has non-closed children and no
 *    startable child, unless `includeBlocked` is set. Leaf items, and items
 *    whose children are all closed, are untouched.
 * 3. The selection result carries the optional evidence key `child_readiness`
 *    (`{ id, holding_children: [{ id, status, blockers }] }`) when the item has
 *    a child-derived hold, and omits it entirely otherwise.
 *
 * ## RED -> GREEN chain
 *
 * The readiness/exclusion fixtures landed **RED-pinned** with `it.fails(...)`
 * — the established test-first pattern in this repository
 * (`tests/regression-silent-unblock.ts` test,
 * `tests/api-needs-producer-review-filter.test.ts`): before the gate the
 * pinned assertion failed, so the pin passed and the configured suite stayed
 * green.
 *   - the gate child (WL-0MXHSMW1T0094AQ7) turned those pins green and flipped
 *     them to plain `it(...)`;
 *   - the evidence child (WL-0MXHSMWIH000MNG7) turned the last pin — the
 *     `child_readiness` key on the selection result — green and flipped it too.
 * Its CLI-visible half (batch `held_items`, human output) lives in
 * `tests/next-child-readiness-evidence.test.ts`.
 * The always-green harness controls at the bottom keep a broken fixture (or a
 * vacuous spy) from hiding behind a pin.
 *
 * No live `.worklog` store is touched: every fixture is a fresh temporary
 * database, following the `tests/database-next-pipeline.test.ts` conventions
 * (no network, no timers).
 *
 * British English throughout.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
// The shared class (not the CLI wrapper in `src/database.ts`) so the injected
// read-only foreign resolver below is the one the gating path consults: the CLI
// wrapper always wires its own filesystem resolver, which would make the
// fail-closed fixture depend on the host's project registry.
import { WorklogDatabase } from '../packages/shared/src/database.js';
import type { WorkItem } from '../src/types.js';
import {
  buildEdgeCache,
  type EdgeCache,
  type WorklogDatabaseContext,
} from '../packages/shared/src/database/context.js';
import { filterCandidates } from '../packages/shared/src/database/next-pipeline.js';
import * as childReadinessModule from '../packages/shared/src/database/child-readiness.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempDbPath,
  createTempJsonlPath,
} from './test-utils.js';

/** A foreign target owned by a project whose store cannot be read. */
const UNREADABLE_FOREIGN_ID = 'ZZ-0MXHS851J001QF4G';

/** Evidence shape contract 1 above pins for `getChildReadiness`. */
interface ChildReadiness {
  childIds: string[];
  startableChildIds: string[];
  holdingChildren: { id: string; status: string; blockers: string[] }[];
}

type FilterOptions = NonNullable<Parameters<typeof filterCandidates>[3]>;

/**
 * The store's own context — the exact object the façade wires into the
 * selection pipeline, so the stage under test reads the same store and hooks
 * `wl next` reads.
 */
function contextOf(db: WorklogDatabase): WorklogDatabaseContext {
  return (db as unknown as { ctx: WorklogDatabaseContext }).ctx;
}

function edgeCacheFor(
  db: WorklogDatabase,
  items: WorkItem[] = db.getAll(),
): EdgeCache {
  return buildEdgeCache(contextOf(db), items);
}

/** Run the real `filterCandidates` stage over the store's own items and hooks. */
function filterFor(
  db: WorklogDatabase,
  options: FilterOptions = {},
): ReturnType<typeof filterCandidates> {
  const ctx = contextOf(db);
  const items = db.getAll();
  const edgeCache = options.edgeCache ?? edgeCacheFor(db, items);
  return filterCandidates(ctx, ctx.hooks, items, { ...options, edgeCache });
}

/**
 * Call `getChildReadiness` through the module namespace.
 *
 * A static named import of an export that does not exist yet would throw at
 * module load and take the whole file — and therefore the suite — red, whereas
 * a RED pin must fail inside its own test.
 */
function readinessFor(
  db: WorklogDatabase,
  parentId: string,
  edgeCache?: EdgeCache,
): ChildReadiness {
  const helper = (childReadinessModule as unknown as Record<string, unknown>)
    .getChildReadiness;
  if (typeof helper !== 'function') {
    throw new Error(
      'child-readiness.ts does not export getChildReadiness() yet — this pin ' +
        'belongs to the gate child WL-0MXHSMW1T0094AQ7',
    );
  }
  const call = helper as (
    ctx: WorklogDatabaseContext,
    id: string,
    cache?: EdgeCache,
  ) => ChildReadiness;
  return call(contextOf(db), parentId, edgeCache);
}

// ── fixture builders ──────────────────────────────────────────────────

function makeEpic(db: WorklogDatabase, title: string): WorkItem {
  return db.create({
    title,
    priority: 'medium',
    status: 'open',
    issueType: 'epic',
  });
}

function makeChild(db: WorklogDatabase, epicId: string, title: string): WorkItem {
  return db.create({
    title,
    priority: 'medium',
    status: 'open',
    parentId: epicId,
    issueType: 'task',
  });
}

/** An ordinary startable item (a blocker, a leaf, or a control). */
function makeOpenItem(db: WorklogDatabase, title: string): WorkItem {
  return db.create({ title, priority: 'medium', status: 'open' });
}

/**
 * A child held by an active blocker. The reconcile call is the real lifecycle
 * (the edge alone does not move the status), so the fixture matches a store
 * where the dependency was recorded through `wl dep add`.
 */
function makeBlockedChild(
  db: WorklogDatabase,
  epicId: string,
  title: string,
  blockerId: string,
): WorkItem {
  const child = makeChild(db, epicId, title);
  db.addDependencyEdge(child.id, blockerId);
  db.reconcileDependentStatus(child.id);
  const reconciled = db.get(child.id);
  if (!reconciled) {
    throw new Error(`fixture: child ${child.id} vanished from the store`);
  }
  return reconciled;
}

describe('wl next — epic child readiness', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    if (fs.existsSync(jsonlPath)) {
      fs.unlinkSync(jsonlPath);
    }
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true, undefined, {
      foreign: {
        // A discovered-but-unreadable sibling store: the fail-safe branch of
        // `hasActiveBlockers`. An undiscoverable prefix is only a coordination
        // note, so it would never hold a child.
        resolve: (id: string) => ({
          id,
          state: 'unavailable',
          discoveredProject: true,
          reason: 'pinned fixture: sibling store unreadable',
        }),
      },
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    cleanupTempDir(tempDir);
  });

  // ── ordinary selection must not narrow ──────────────────────────────

  it('offers a leaf item with no active blockers', () => {
    const leaf = makeOpenItem(db, 'Standalone leaf');

    const { candidates } = filterFor(db);

    expect(candidates.map((item) => item.id)).toEqual([leaf.id]);
  });

  it('offers an epic with one startable child', () => {
    const epic = makeEpic(db, 'Mixed epic');
    const blocker = makeOpenItem(db, 'Prerequisite');
    const held = makeBlockedChild(db, epic.id, 'Held child', blocker.id);
    const startable = makeChild(db, epic.id, 'Startable child');

    const ids = filterFor(db).candidates.map((item) => item.id);

    expect(ids).toContain(epic.id);
    expect(ids).toContain(startable.id);
    expect(ids).toContain(blocker.id);
    expect(ids).not.toContain(held.id);
  });

  it('offers an epic whose children are all completed or deleted', () => {
    const epic = makeEpic(db, 'Finished epic');
    const completed = makeChild(db, epic.id, 'Completed child');
    db.update(completed.id, { status: 'completed' });
    const deleted = makeChild(db, epic.id, 'Deleted child');
    db.update(deleted.id, { status: 'deleted' });

    const ids = filterFor(db).candidates.map((item) => item.id);

    // No non-closed child means no child-derived hold.
    expect(ids).toContain(epic.id);
  });

  it('omits child_readiness for an item with no child-derived hold', () => {
    const leaf = makeOpenItem(db, 'Standalone leaf');

    const result = db.findNextWorkItem(undefined, 'Standalone leaf');

    expect(result.workItem?.id).toBe(leaf.id);
    expect(
      Object.prototype.hasOwnProperty.call(result, 'child_readiness'),
    ).toBe(false);
  });

  // ── RED pins: the derived hold (gate child WL-0MXHSMW1T0094AQ7) ─────

  it(
    'excludes an epic whose every child has an active dependency blocker',
    () => {
      const epic = makeEpic(db, 'All children blocked epic');
      const blockerA = makeOpenItem(db, 'Prerequisite A');
      const blockerB = makeOpenItem(db, 'Prerequisite B');
      const heldA = makeBlockedChild(db, epic.id, 'Held child A', blockerA.id);
      const heldB = makeBlockedChild(db, epic.id, 'Held child B', blockerB.id);

      const ids = filterFor(db).candidates.map((item) => item.id);

      // Controls: the blockers are startable work in the same read (so an
      // empty pool cannot make the exclusion assertion vacuous) and the held
      // children are already excluded by their own edges.
      expect(ids).toContain(blockerA.id);
      expect(ids).toContain(blockerB.id);
      expect(ids).not.toContain(heldA.id);
      expect(ids).not.toContain(heldB.id);

      // The pin: no startable child means no startable epic.
      expect(ids).not.toContain(epic.id);
    },
  );

  it(
    'reports the held child ids and the dependency edges holding each child',
    () => {
      const epic = makeEpic(db, 'Held epic');
      const blockerA = makeOpenItem(db, 'Prerequisite A');
      const blockerB = makeOpenItem(db, 'Prerequisite B');
      const heldA = makeBlockedChild(db, epic.id, 'Held child A', blockerA.id);
      const heldB = makeBlockedChild(db, epic.id, 'Held child B', blockerB.id);

      const readiness = readinessFor(db, epic.id, edgeCacheFor(db));

      expect([...readiness.childIds].sort()).toEqual([heldA.id, heldB.id].sort());
      expect(readiness.startableChildIds).toEqual([]);
      const holding = [...readiness.holdingChildren].sort((a, b) =>
        a.id.localeCompare(b.id),
      );
      expect(holding).toEqual(
        [
          { id: heldA.id, status: 'blocked', blockers: [blockerA.id] },
          { id: heldB.id, status: 'blocked', blockers: [blockerB.id] },
        ].sort((a, b) => a.id.localeCompare(b.id)),
      );
    },
  );

  it(
    'holds the epic when a child is blocked by an unresolved foreign target (fail closed)',
    () => {
      const epic = makeEpic(db, 'Foreign-held epic');
      const child = makeChild(db, epic.id, 'Child on unreadable sibling store');
      db.addDependencyEdge(child.id, UNREADABLE_FOREIGN_ID, {
        allowForeignTarget: true,
      });
      db.reconcileDependentStatus(child.id);

      const ids = filterFor(db).candidates.map((item) => item.id);
      expect(ids).not.toContain(epic.id);

      const readiness = readinessFor(db, epic.id);
      expect(readiness.startableChildIds).toEqual([]);
      expect(readiness.holdingChildren).toEqual([
        expect.objectContaining({
          id: child.id,
          status: 'blocked',
          blockers: [UNREADABLE_FOREIGN_ID],
        }),
      ]);
    },
  );

  it(
    'names the startable child as startable and lists only the held child',
    () => {
      const epic = makeEpic(db, 'Mixed epic');
      const blocker = makeOpenItem(db, 'Prerequisite');
      const held = makeBlockedChild(db, epic.id, 'Held child', blocker.id);
      const startable = makeChild(db, epic.id, 'Startable child');

      const readiness = readinessFor(db, epic.id);

      expect([...readiness.childIds].sort()).toEqual(
        [held.id, startable.id].sort(),
      );
      expect(readiness.startableChildIds).toEqual([startable.id]);
      expect(readiness.holdingChildren).toEqual([
        { id: held.id, status: 'blocked', blockers: [blocker.id] },
      ]);
    },
  );

  it(
    'reports no non-closed children for an epic whose children are all completed or deleted',
    () => {
      const epic = makeEpic(db, 'Finished epic');
      const completed = makeChild(db, epic.id, 'Completed child');
      db.update(completed.id, { status: 'completed' });
      const deleted = makeChild(db, epic.id, 'Deleted child');
      db.update(deleted.id, { status: 'deleted' });

      const readiness = readinessFor(db, epic.id);

      expect(readiness).toEqual({
        childIds: [],
        startableChildIds: [],
        holdingChildren: [],
      });
    },
  );

  it(
    'reads children and edges through the shared EdgeCache, not per-child store reads',
    () => {
      const epic = makeEpic(db, 'Batched epic');
      const held = [1, 2, 3].map((index) => {
        const blocker = makeOpenItem(db, `Prerequisite ${index}`);
        return makeBlockedChild(
          db,
          epic.id,
          `Held child ${index}`,
          blocker.id,
        );
      });

      const ctx = contextOf(db);
      const items = db.getAll();
      const edgeCache = buildEdgeCache(ctx, items);

      // Control first: the children this read needs really are cached.
      expect(edgeCache.childrenByParent.get(epic.id)?.map((item) => item.id))
        .toEqual(held.map((child) => child.id));

      const childIds = held.map((child) => child.id);
      const blockerIds = held
        .map((child) => edgeCache.outbound.get(child.id)?.[0]?.toId)
        .filter((id): id is string => typeof id === 'string');
      const childrenReads = vi.spyOn(edgeCache.childrenByParent, 'get');
      const outboundReads = vi.spyOn(edgeCache.outbound, 'get');
      const cachedItemReads = vi.spyOn(edgeCache.itemsById, 'get');
      const itemReads = vi.spyOn(ctx.store, 'getWorkItem');
      const edgeReads = vi.spyOn(ctx.store, 'getDependencyEdgesFrom');

      filterCandidates(ctx, ctx.hooks, items, { edgeCache });

      // The pin: readiness reads its children from the cache (one batch read)…
      expect(
        childrenReads.mock.calls.some(([parentId]) => parentId === epic.id),
      ).toBe(true);
      // …and each child's edge targets from the SAME batched `outbound` map
      // (WL-0MXHSMXF8006QFDL AC4) — never a per-child `wl`/store edge read.
      expect(
        [...new Set(outboundReads.mock.calls.map(([fromId]) => fromId))]
          .filter((fromId) => childIds.includes(fromId))
          .sort(),
      ).toEqual([...childIds].sort());
      // The blocker rows themselves come from the cache too.
      expect(
        cachedItemReads.mock.calls
          .map(([itemId]) => itemId)
          .filter((itemId) => blockerIds.includes(itemId)),
      ).toEqual(expect.arrayContaining(blockerIds));
      // …and never per child through the store (no N+1).
      expect(
        itemReads.mock.calls
          .map(([itemId]) => itemId)
          .filter((itemId) => childIds.includes(itemId)),
      ).toEqual([]);
      expect(
        edgeReads.mock.calls
          .map(([fromId]) => fromId)
          .filter((fromId) => childIds.includes(fromId)),
      ).toEqual([]);
    },
  );

  // ── the evidence (evidence child WL-0MXHSMWIH000MNG7) ──────────────

  it(
    'returns the held epic under --include-blocked with its child_readiness evidence',
    () => {
      const epic = makeEpic(db, 'Held inspectable epic');
      const blocker = makeOpenItem(db, 'Prerequisite');
      const held = makeBlockedChild(db, epic.id, 'Held child', blocker.id);

      // `includeBlocked: true` is the third positional argument of the façade
      // read; the search term isolates the epic from its startable blocker.
      const result = db.findNextWorkItem(undefined, 'Held inspectable epic', true);

      expect(result.workItem?.id).toBe(epic.id);
      expect(
        (result as unknown as { child_readiness?: unknown }).child_readiness,
      ).toEqual({
        id: epic.id,
        holding_children: [
          { id: held.id, status: 'blocked', blockers: [blocker.id] },
        ],
      });
    },
  );

  // ── the batch evidence surface (evidence child WL-0MXHSMWIH000MNG7) ──

  it('reports every held epic as batch held-item evidence', () => {
    const heldEpic = makeEpic(db, 'Held epic');
    const blocker = makeOpenItem(db, 'Prerequisite');
    const held = makeBlockedChild(db, heldEpic.id, 'Held child', blocker.id);

    // A second epic with a startable child is not evidence: its hold is empty.
    const startableEpic = makeEpic(db, 'Startable epic');
    makeChild(db, startableEpic.id, 'Startable child');

    expect(db.getChildReadinessHolds()).toEqual([
      {
        id: heldEpic.id,
        holding_children: [{ id: held.id, status: 'blocked', blockers: [blocker.id] }],
      },
    ]);
  });

  it('builds the batch evidence from one batched cache, not per-item store reads', () => {
    const epic = makeEpic(db, 'Held epic');
    const blocker = makeOpenItem(db, 'Prerequisite');
    const held = makeBlockedChild(db, epic.id, 'Held child', blocker.id);

    const ctx = contextOf(db);
    const itemReads = vi.spyOn(ctx.store, 'getWorkItem');
    const views = db.getChildReadinessHolds();

    expect(views).toEqual([
      {
        id: epic.id,
        holding_children: [{ id: held.id, status: 'blocked', blockers: [blocker.id] }],
      },
    ]);
    expect(
      itemReads.mock.calls
        .map(([itemId]) => itemId)
        .filter((itemId) => itemId === held.id),
    ).toEqual([]);
  });

  // ── always-green harness controls ───────────────────────────────────

  describe('harness controls', () => {
    it('reconciles the held children to blocked while their blockers stay open', () => {
      const epic = makeEpic(db, 'Control epic');
      const blocker = makeOpenItem(db, 'Control prerequisite');
      const held = makeBlockedChild(db, epic.id, 'Control held child', blocker.id);

      expect(held.status).toBe('blocked');
      expect(db.get(blocker.id)?.status).toBe('open');
      // Non-vacuous: the blocker really is active for that child.
      expect(db.hasActiveBlockers(held.id)).toBe(true);
      // And the defect's premise: the epic itself owns no blocking edge, so
      // only a derived child-readiness gate can hold it.
      expect(db.get(epic.id)?.status).toBe('open');
      expect(db.hasActiveBlockers(epic.id)).toBe(false);
    });

    it('indexes the epic children in the shared EdgeCache', () => {
      const epic = makeEpic(db, 'Cached epic');
      const child = makeChild(db, epic.id, 'Cached child');

      expect(edgeCacheFor(db).childrenByParent.get(epic.id)?.map((item) => item.id))
        .toEqual([child.id]);
    });

    it('resolves the injected foreign target as blocking (fail-safe fixture)', () => {
      const epic = makeEpic(db, 'Foreign control epic');
      const child = makeChild(db, epic.id, 'Foreign control child');
      db.addDependencyEdge(child.id, UNREADABLE_FOREIGN_ID, {
        allowForeignTarget: true,
      });

      expect(db.hasActiveBlockers(child.id)).toBe(true);
      expect(db.getForeignDependencyViews(child.id)).toEqual([
        expect.objectContaining({
          id: UNREADABLE_FOREIGN_ID,
          foreign: true,
          blocking: true,
        }),
      ]);
    });

    it('spies on a cache read without hiding a vacuous assertion', () => {
      const epic = makeEpic(db, 'Spy control epic');
      makeChild(db, epic.id, 'Spy control child');
      const edgeCache = edgeCacheFor(db);

      const childrenReads = vi.spyOn(edgeCache.childrenByParent, 'get');
      edgeCache.childrenByParent.get(epic.id);

      expect(childrenReads.mock.calls.map(([parentId]) => parentId)).toEqual([
        epic.id,
      ]);
    });
  });
});
