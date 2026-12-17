/**
 * tests/next-parent-cycle-regression.test.ts
 *
 * Regression suite for the runaway `wl next --json` hang (WL-0MXRJ6VVT004BVS9,
 * RCA child of WL-0MXRJ5W81008PHXE; sibling item WL-0MXQU2BOH0005I33).
 *
 * ## The defect this file pins
 *
 * Two `wl next --json` processes spun at ~99 % CPU for ~19 h on the ContextHub
 * worklog (PIDs 1103200 / 1260780, started Dec 16) and never answered SIGTERM:
 * a single work item with a cyclic `parentId` (a self-parent — `parentId ===
 * id`, leaked into the production store by a test run) made the selection
 * pipeline walk the parent chain forever. The ancestor-chain walk in
 * `orderItemsByHierarchySortIndexSkipCompleted` (`persistent-store.ts`) runs
 * first in every `findNextWorkItemFromItems` call, so the busy loop blocked
 * the event loop: `timeout 20`'s SIGTERM was never processed, the child kept
 * spinning, and the downtime dispatcher's `wl` calls timed out into hour-long
 * dispatch pauses.
 *
 * The same corruption class reaches the other unguarded traversals on the
 * selection path: the façade's recursive `isInProgressSubtree` (stack-overflow
 * crash instead of a hang), and the recursive `getDescendants` used by the
 * batch selection loop.
 *
 * ## The contract this file establishes
 *
 * 1. A store containing parent-cycle corruption (self-parent, mutual cycle,
 *    in-progress self-parent) completes `findNextWorkItem`,
 *    `findNextWorkItems` and the shared `selectBrowseFeed` browse feed in
 *    bounded time — the offending rows are tolerated, never fatal.
 * 2. The bounded reproduction runs in a **child process under `spawnSync`
 *    with an explicit timeout**: a regression that reintroduces the busy loop
 *    fails the test cleanly instead of hanging the worker (a synchronous
 *    infinite loop cannot be interrupted by an in-process test timeout).
 * 3. `getDescendants` on a cycle member returns a bounded, deduplicated list.
 *
 * The fixture corrupts rows through raw SQL after `db.create(...)`, which is
 * exactly how the production corruption arrived — the public API never
 * validated `parentId` against cycles, so a leaked row could only be repaired
 * outside the CLI. No live `.worklog` store is touched: every fixture is a
 * fresh temporary database.
 *
 * British English throughout.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as childProcess from 'child_process';
import Database from 'better-sqlite3';
import { WorklogDatabase } from '../packages/shared/src/database.js';
import { selectBrowseFeed } from '../src/worklist-selection.js';
import {
  createTempDir,
  cleanupTempDir,
  createTempDbPath,
  createTempJsonlPath,
} from './test-utils.js';

/**
 * Corrupt one row's `parentId` through raw SQL — the only way to reproduce the
 * leaked-corruption state, because the write paths never validated cycles.
 */
function forceParentId(dbPath: string, itemId: string, parentId: string | null): void {
  const raw = new Database(dbPath);
  try {
    raw.prepare('UPDATE workitems SET parentId = ? WHERE id = ?').run(parentId, itemId);
  } finally {
    raw.close();
  }
}

interface CycleFixture {
  db: WorklogDatabase;
  /** Ordinary open root item — the item selection must still be able to pick. */
  normalId: string;
  /** Self-parented item (`parentId === id`), open. */
  selfParentId: string;
  /** Mutual 2-cycle: A.parentId = B, B.parentId = A, neither in-progress. */
  cycleAId: string;
  cycleBId: string;
  /** Self-parented AND in-progress — exercises the in-progress subtree walk. */
  inProgressSelfParentId: string;
}

function buildCycleFixture(tempDir: string, dbPath: string, jsonlPath: string): CycleFixture {
  const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);

  const normal = db.create({ title: 'Normal open item', priority: 'medium', status: 'open' });
  const selfParent = db.create({ title: 'Self-parented corrupt item', priority: 'low', status: 'open' });
  const cycleA = db.create({ title: 'Cycle A', priority: 'low', status: 'open' });
  const cycleB = db.create({ title: 'Cycle B', priority: 'low', status: 'open' });
  const inProgressSelf = db.create({ title: 'In-progress self-parent', priority: 'low', status: 'in-progress' });

  forceParentId(dbPath, selfParent.id, selfParent.id);
  forceParentId(dbPath, cycleA.id, cycleB.id);
  forceParentId(dbPath, cycleB.id, cycleA.id);
  forceParentId(dbPath, inProgressSelf.id, inProgressSelf.id);

  return {
    db,
    normalId: normal.id,
    selfParentId: selfParent.id,
    cycleAId: cycleA.id,
    cycleBId: cycleB.id,
    inProgressSelfParentId: inProgressSelf.id,
  };
}

/**
 * The child-process reproduction script. Built from absolute paths so the
 * spawned process resolves the workspace modules without a package context.
 * The corrupted fixture is built by the parent (in-process) and the child only
 * opens the store and selects — a spawned script outside the repo cannot
 * resolve bare package imports like `better-sqlite3`.
 * Prints `SELECTION_OK` plus a small JSON payload on success; any hang,
 * crash or thrown error leaves the sentinel out (the test fails).
 */
function buildChildScript(dbPath: string, jsonlPath: string): string {
  const sharedDbModule = JSON.stringify(path.resolve(__dirname, '..', 'packages', 'shared', 'src', 'database.ts'));
  const selectionModule = JSON.stringify(path.resolve(__dirname, '..', 'src', 'worklist-selection.ts'));
  return `
import { WorklogDatabase } from ${sharedDbModule};
import { selectBrowseFeed } from ${selectionModule};

const dbPath = ${JSON.stringify(dbPath)};
const jsonlPath = ${JSON.stringify(jsonlPath)};

const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);

const started = Date.now();
const single = db.findNextWorkItem();
const batch = db.findNextWorkItems(3);
const feed = selectBrowseFeed(db, { count: 3 });
const elapsedMs = Date.now() - started;

db.close();
console.log('SELECTION_OK ' + JSON.stringify({
  selected: single.workItem ? single.workItem.id : null,
  batchCount: batch.length,
  feedCount: feed.items.length,
  elapsedMs,
}));
process.exit(0);
`;
}

describe('wl next parent-cycle regression (WL-0MXRJ6VVT004BVS9)', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let fixture: CycleFixture | null = null;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
  });

  afterEach(() => {
    fixture?.db.close();
    fixture = null;
    cleanupTempDir(tempDir);
  });

  // Bounded child-process timeout: generous enough for tsx cold start under
  // concurrent load (the repo convention is 45–60 s for tsx subprocesses),
  // yet far below the 19 h the production processes spun. A regression that
  // reintroduces the busy loop fails here with a clean timeout instead of
  // hanging the vitest worker.
  const CHILD_TIMEOUT_MS = 60_000;

  it('completes findNextWorkItem, findNextWorkItems and selectBrowseFeed on a store containing parent cycles (bounded child process)', () => {
    // Build the corrupted fixture in-process (db.create + raw SQL UPDATE),
    // then close it so the child opens a settled store.
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    fixture.db.close();
    fixture = null;

    const scriptPath = path.join(tempDir, 'cycle-repro.mjs');
    fs.writeFileSync(scriptPath, buildChildScript(dbPath, jsonlPath));

    const result = childProcess.spawnSync(process.execPath, ['--import', 'tsx', scriptPath], {
      encoding: 'utf-8',
      timeout: CHILD_TIMEOUT_MS,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });

    expect(result.status, `child process failed: ${result.stderr ?? result.signal ?? 'unknown'}`).toBe(0);
    const match = (result.stdout ?? '').match(/SELECTION_OK (.+)/);
    expect(match, `missing SELECTION_OK sentinel in output: ${result.stdout}`).not.toBeNull();
    const payload = JSON.parse(match![1]);
    expect(payload.batchCount).toBeGreaterThan(0);
    expect(payload.feedCount).toBeGreaterThan(0);
    // Bounded runtime: selection over the corrupted fixture must finish in
    // milliseconds, not spin. The 60 s spawn timeout is the hard bound; this
    // assertion pins the fast path.
    expect(payload.elapsedMs).toBeLessThan(10_000);
  });

  it('findNextWorkItem terminates and still offers work when the store contains a self-parented item', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const result = fixture.db.findNextWorkItem();
    // Terminates (no busy loop, no crash) and the ordinary item remains
    // selectable — corruption must not hide real work.
    expect(result).toBeDefined();
    expect(result.workItem?.id ?? null).not.toBeNull();
  });

  it('findNextWorkItems batch selection terminates on a cyclic store', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const results = fixture.db.findNextWorkItems(3);
    expect(results.length).toBeGreaterThan(0);
  });

  it('selectBrowseFeed completes on a cyclic store', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const selection = selectBrowseFeed(fixture.db as any, { count: 2 });
    expect(selection.items.length).toBeGreaterThan(0);
  });

  it('getDescendants on a cycle member returns a bounded, deduplicated list', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const descendants = fixture.db.getDescendants(fixture.db.get(fixture.selfParentId)!.id);
    const ids = descendants.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A self-parented item must never report itself as its own descendant.
    expect(ids).not.toContain(fixture.selfParentId);
  });
});
