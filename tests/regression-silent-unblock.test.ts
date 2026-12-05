/**
 * Regression tests: a live blocker must never disappear silently.
 *
 * Parent: WL-0MX8YZB7W001OAS3 — "Silent `blocked` -> `open` flip: an active
 * blocker must never vanish silently (no audit trail)". Filed from
 * `AH-0MX3VB71R0081MIP`; the failing case is the reproduction carried on the
 * parent item.
 *
 * ## The defect this pins
 *
 * A dependency-blocked item whose only remaining blocker is an **active**
 * foreign item is cleared to `open` — with no item comment and no recorded
 * actor — once the foreign project can no longer be discovered from the
 * local projects root. The blame is the deliberate D3 fail-open branch:
 * `foreignResolutionBlocks` (`packages/shared/src/database/dependencies.ts`)
 * returns `resolution.discoveredProject`, so an `unavailable` resolution with
 * **no** discovered project is a non-blocking "coordination note". Combined
 * with removing the last local blocker, no active blockers remain and
 * `reconcileDependentStatus` writes `status: 'open'` with only a
 * `WL_DEBUG`-gated stderr line. The audit trail dies with the process.
 *
 * Separately, even a legitimate local unblock (a blocker completes) leaves
 * only that `WL_DEBUG` line, so nothing durable records why the block was
 * cleared or who cleared it.
 *
 * ## The decided rule (producer, 2026-12-04 — two producer decisions)
 *
 * 1. Keep the non-blocking D3 default for an undiscoverable foreign prefix
 *    (`tests/cross-repo-gating.test.ts` F6 is **not** reversed), but a
 *    `blocked` -> `open` clear while such an edge still exists is resolved
 *    **deliberately**: the item stays `blocked` and is commented until the
 *    operator acknowledges by removing the edge (`wl dep rm`) after resolving
 *    it. Never a silent clear.
 * 2. Every legitimate `blocked` -> `open` clear writes an **item comment**
 *    naming the reason and the actor (mirroring the herdr release audit
 *    comment, `WL-0MVWDB7F2003SORI`; a `WL_DEBUG`-only log line is rejected
 *    because the trail dies with the process).
 *
 * ## RED-pin convention (test-first chain)
 *
 * These specs are landed **RED-pinned** with `it.fails(...)` by the test-first
 * child (WL-0MX8YZW710078DFG): on current code the pinned assertion fails, so
 * the pin passes and the suite stays green. The fix child
 * (WL-0MX8YZWVA004QGEP) turns each pin green and flips it to plain `it(...)`,
 * so a future regression fails the suite instead of passing as an expected
 * failure. The always-green harness controls at the bottom keep a broken
 * fixture from hiding behind a RED pin.
 *
 * British English throughout.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { WorklogDatabase } from '../packages/shared/src/database.js';
import {
  clearForeignResolutionCache,
  resolveForeignItem,
} from '../src/cross-repo/foreign-store.js';
import { clearDiscoveryCache } from '../src/cross-repo/project-registry.js';
import {
  makeProjectsRoot,
  type ProjectsRootFixture,
  type SeedItem,
  type StoreHandle,
} from './helpers/cross-repo-fixture.js';
import {
  cleanupTempDir,
  createTempDbPath,
  createTempDir,
  createTempJsonlPath,
} from './test-utils.js';

/** Prefix of the consumer checkout that records the dependency edges. */
const CONSUMER_PREFIX = 'CONS';
/** Prefix of the discovered sibling store that owns the active foreign item. */
const SIBLING_PREFIX = 'ALPHA';

/** A consumer checkout (the local store) built for one test. */
interface Consumer {
  dir: string;
  db: WorklogDatabase;
}

describe('a live blocker never disappears silently (WL-0MX8YZB7W001OAS3)', () => {
  let fixture: ProjectsRootFixture | undefined;
  let consumer: Consumer | undefined;

  afterEach(() => {
    consumer?.db.close();
    if (consumer) {
      cleanupTempDir(consumer.dir);
    }
    fixture?.cleanup();
    consumer = undefined;
    fixture = undefined;
    // Per-process memos of foreign resolutions and project discovery must not
    // leak between tests: a "resolved then undiscoverable" pair changes the
    // filesystem, not the memos, so a stale entry would hide the very
    // transition under test.
    clearForeignResolutionCache();
    clearDiscoveryCache();
  });

  // ── fixture / store helpers ───────────────────────────────────────────

  /**
   * A local consumer store whose injected foreign resolver reads the synthetic
   * projects root, so a sibling store can be resolved and then made
   * undiscoverable exactly as in the parent reproduction.
   */
  function makeConsumer(projectsRoot: string): Consumer {
    const dir = createTempDir();
    const db = new WorklogDatabase(
      CONSUMER_PREFIX,
      createTempDbPath(dir),
      createTempJsonlPath(dir),
      true,
      false,
      undefined,
      {
        foreign: {
          resolve: (id: string) => resolveForeignItem(id, { projectsRoot }),
        },
      },
    );
    consumer = { dir, db };
    return consumer;
  }

  /** A fresh projects root holding one discovered sibling store. */
  function makeProjectsRootWithSibling(items: SeedItem[]): StoreHandle {
    fixture = makeProjectsRoot({ standard: false });
    return fixture.addStore(SIBLING_PREFIX, { name: 'alpha-project', items });
  }

  /** Read a sibling store's seeded item ids read-only, then tidy its sidecars. */
  function readStoreItemIds(store: StoreHandle): string[] {
    const db = new WorklogDatabase(
      store.prefix,
      store.dbPath,
      path.join(store.worklogDir, 'data.jsonl'),
      true,
      false,
      undefined,
      undefined,
      { readOnly: true },
    );
    try {
      return db.getAll().map((item) => item.id);
    } finally {
      db.close();
      for (const transient of ['worklog.db-wal', 'worklog.db-shm']) {
        fs.rmSync(path.join(store.worklogDir, transient), { force: true });
      }
    }
  }

  /** All comments recorded on an item (the durable audit trail). */
  function commentsOn(db: WorklogDatabase, itemId: string) {
    return db.getCommentsForWorkItem(itemId);
  }

  /**
   * The reproduction setup: a `blocked` dependent that depends on an active
   * foreign item and a local secondary blocker. The sibling store is then
   * removed from the projects root so the foreign target is undiscoverable,
   * and the last local blocker's edge is removed exactly as `wl dep rm` does.
   */
  function setupUndiscoverableForeignBlocker(): {
    db: WorklogDatabase;
    dependentId: string;
    foreignItemId: string;
  } {
    const sibling = makeProjectsRootWithSibling([
      { title: 'Foreign active blocker', status: 'open' },
    ]);
    const [foreignItemId] = readStoreItemIds(sibling);
    expect(foreignItemId, 'the sibling store must seed one foreign item').toBeDefined();

    const { db } = makeConsumer(fixture!.root);
    const dependent = db.create({ title: 'Dependent on foreign active item', status: 'blocked' });
    const localBlocker = db.create({ title: 'Local secondary blocker', status: 'open' });
    db.addDependencyEdge(dependent.id, foreignItemId, { allowForeignTarget: true });
    db.addDependencyEdge(dependent.id, localBlocker.id);

    // The foreign project vanishes from the projects root (the sibling checkout
    // is moved out of the root in the reproduction): the edge is now an
    // undiscoverable-prefix coordination note, not a discovered-but-unreadable
    // store.
    fs.rmSync(sibling.dir, { recursive: true, force: true });
    clearForeignResolutionCache();
    clearDiscoveryCache();

    // The last local blocker's edge is removed, mirroring `wl dep rm` which
    // triggers `reconcileDependentStatus` on the dependent.
    db.removeDependencyEdge(dependent.id, localBlocker.id);

    return { db, dependentId: dependent.id, foreignItemId };
  }

  // ── Variant A: active foreign blocker, project undiscoverable ──────────

  it.fails(
    'does not silently clear a blocked item whose only remaining blocker is an undiscoverable active foreign item (Variant A)',
    () => {
      const { db, dependentId, foreignItemId } = setupUndiscoverableForeignBlocker();

      // The clear must not happen while an active blocker may remain: the
      // undiscoverable foreign edge keeps the dependent blocked until it is
      // resolved deliberately.
      db.reconcileDependentStatus(dependentId);
      expect(db.get(dependentId)?.status).toBe('blocked');

      // ...and the refusal is explicable from the item alone: a comment names
      // the undiscoverable foreign dependency so a producer can diagnose it.
      const comments = commentsOn(db, dependentId);
      expect(comments.length).toBeGreaterThan(0);
      expect(
        comments.some((comment) => comment.comment.includes(foreignItemId)),
      ).toBe(true);
    },
  );

  it.fails(
    'clears a blocked item only after the undiscoverable foreign edge is deliberately acknowledged (removed), and audits the clear (Variant A acknowledgement)',
    () => {
      const { db, dependentId, foreignItemId } = setupUndiscoverableForeignBlocker();

      // Deliberate acknowledgement per the decided rule: the operator resolves
      // or dismisses the undiscoverable edge, then removes it (`wl dep rm`).
      db.removeDependencyEdge(dependentId, foreignItemId);
      db.reconcileDependentStatus(dependentId);

      // The clear happens now that no edge is left, but it is explicable: the
      // reason (no active blockers remain) and the actor are recorded.
      expect(db.get(dependentId)?.status).toBe('open');
      const comments = commentsOn(db, dependentId);
      const clearComment = comments.find((comment) =>
        /no active blockers remain|unblocked/i.test(comment.comment),
      );
      expect(clearComment, 'a blocked -> open clear must be audited').toBeDefined();
      expect(clearComment?.author.trim().length).toBeGreaterThan(0);
    },
  );

  // ── Variant B: plain local blocker completes ──────────────────────────

  it.fails(
    'writes an audit trail naming the reason and the actor when a local blocker completes and clears the dependent (Variant B)',
    () => {
      fixture = makeProjectsRoot({ standard: false });
      const { db } = makeConsumer(fixture!.root);
      const dependent = db.create({ title: 'Local dependent', status: 'blocked' });
      const blocker = db.create({ title: 'Local blocker', status: 'open' });
      db.addDependencyEdge(dependent.id, blocker.id);

      // The legitimate unblock path (WL-0MRNM8EBD000C2P1): completing the
      // blocker still unblocks the dependent promptly...
      db.update(blocker.id, { status: 'completed' });
      expect(db.get(dependent.id)?.status).toBe('open');

      // ...but the clear must leave an audit trail naming the reason and the
      // actor, rather than vanishing with a WL_DEBUG-gated stderr line.
      const comments = commentsOn(db, dependent.id);
      const clearComment = comments.find((comment) =>
        /no active blockers remain|unblocked/i.test(comment.comment),
      );
      expect(clearComment, 'a blocked -> open clear must be audited').toBeDefined();
      expect(clearComment?.author.trim().length).toBeGreaterThan(0);
    },
  );

  // ── always-green harness controls ─────────────────────────────────────

  describe('harness controls', () => {
    it('keeps a blocked item blocked while a discovered foreign blocker is active (non-vacuous fixture)', () => {
      const sibling = makeProjectsRootWithSibling([
        { title: 'Foreign active blocker', status: 'open' },
      ]);
      const [foreignItemId] = readStoreItemIds(sibling);
      const { db } = makeConsumer(fixture!.root);

      const dependent = db.create({ title: 'Dependent on active foreign item', status: 'blocked' });
      db.addDependencyEdge(dependent.id, foreignItemId, { allowForeignTarget: true });

      // The discovered-but-active foreign target already blocks on current
      // code: this control proves the fixture really resolves the sibling, so
      // the RED pins above exercise the undiscoverable branch, not a broken
      // fixture.
      db.reconcileDependentStatus(dependent.id);
      expect(db.get(dependent.id)?.status).toBe('blocked');
      expect(commentsOn(db, dependent.id)).toEqual([]);
    });

    it('removes a sibling store from the projects root so its prefix becomes undiscoverable', () => {
      const sibling = makeProjectsRootWithSibling([
        { title: 'Foreign active blocker', status: 'open' },
      ]);
      const [foreignItemId] = readStoreItemIds(sibling);

      // Before removal the sibling resolves as a discovered project.
      const before = resolveForeignItem(foreignItemId, { projectsRoot: fixture!.root });
      expect(before.state).toBe('resolved');
      expect(before.discoveredProject).toBe(true);

      fs.rmSync(sibling.dir, { recursive: true, force: true });
      clearForeignResolutionCache();
      clearDiscoveryCache();

      // After removal no project owns the prefix: the coordination-note state
      // the RED pins depend on, distinct from a discovered-but-unreadable store.
      const after = resolveForeignItem(foreignItemId, { projectsRoot: fixture!.root });
      expect(after.state).toBe('unavailable');
      expect(after.discoveredProject).toBe(false);
    });
  });
});
