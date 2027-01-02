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
 * 4. The two remaining parent-chain walks in `database/hierarchy.ts` —
 *    `cascadePriorityPromote` (ancestor promotion) and `getDepth` (reached from
 *    `deleteWorkItem`'s deepest-first descendant sort) — terminate on a cyclic
 *    store (WL-0MXROQ22J004B3A9). `getDepth` needs at least TWO descendants to
 *    be exercised, because `Array.prototype.sort` skips the comparator for a
 *    single-element array.
 *
 * The fixture corrupts rows through raw SQL after `db.create(...)`, which is
 * exactly how the production corruption arrived — the write paths now reject
 * cycle-forming `parentId` assignments (WL-0MXROR52A008O04A), so raw SQL is the
 * only way to reproduce a corrupted store. No live `.worklog` store is touched:
 * every fixture is a fresh temporary database.
 *
 * The same fixture is also exercised through the real CLI (`wl worklist
 * --json` and `wl next --json`) so the regression pins the user-facing
 * commands, not just the in-process selection functions
 * (WL-0MXROPJGI008QK0R).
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
import { writeConfig, writeInitSemaphore } from './cli/cli-helpers.js';
import { runCliProcess } from './cli/cli-bundle.js';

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

interface CliSelfParentFixture {
  /** The `<tempDir>/.worklog` directory passed to the CLI via `--worklog-dir`. */
  worklogDir: string;
  normalId: string;
  selfParentId: string;
}

/**
 * Open a fresh CLI-readable worklog store in `tempDir`.
 * `writeConfig`/`writeInitSemaphore` make the directory a fully initialised
 * worklog the CLI accepts.
 */
function openCliFixtureDb(
  tempDir: string,
  name: string,
): { worklogDir: string; dbPath: string; db: WorklogDatabase } {
  writeConfig(tempDir, name, 'TEST');
  writeInitSemaphore(tempDir);
  const worklogDir = path.join(tempDir, '.worklog');
  const dbPath = path.join(worklogDir, 'worklog.db');
  const jsonlPath = path.join(worklogDir, 'worklog-data.jsonl');
  const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
  return { worklogDir, dbPath, db };
}

/**
 * Seed a real CLI-readable store containing one ordinary open item and one
 * self-parented (`parentId === id`) item, the state leaked by the production
 * incident.
 */
function seedSelfParentedCliFixture(tempDir: string): CliSelfParentFixture {
  const { worklogDir, dbPath, db } = openCliFixtureDb(tempDir, 'Self-Parent Fixture');
  const normal = db.create({ title: 'Normal open item', priority: 'medium', status: 'open' });
  const selfParent = db.create({ title: 'Self-parented corrupt item', priority: 'low', status: 'open' });
  forceParentId(dbPath, selfParent.id, selfParent.id);
  db.close();
  return { worklogDir, normalId: normal.id, selfParentId: selfParent.id };
}

interface CliMutualCycleFixture {
  worklogDir: string;
  cycleAId: string;
  cycleBId: string;
  /** Item whose parent is cycle member A, so its ancestor walk enters the cycle. */
  tailId: string;
}

/**
 * Seed a CLI-readable store containing a mutual 2-cycle (A.parentId = B,
 * B.parentId = A) plus a tail item hanging off A.
 */
function seedMutualCycleCliFixture(tempDir: string): CliMutualCycleFixture {
  const { worklogDir, dbPath, db } = openCliFixtureDb(tempDir, 'Mutual-Cycle Fixture');
  const cycleA = db.create({ title: 'Cycle A', priority: 'low', status: 'open' });
  const cycleB = db.create({ title: 'Cycle B', priority: 'low', status: 'open' });
  const tail = db.create({ title: 'Cycle tail', priority: 'low', status: 'open' });
  forceParentId(dbPath, cycleA.id, cycleB.id);
  forceParentId(dbPath, cycleB.id, cycleA.id);
  forceParentId(dbPath, tail.id, cycleA.id);
  db.close();
  return { worklogDir, cycleAId: cycleA.id, cycleBId: cycleB.id, tailId: tail.id };
}

interface CliAcyclicChainFixture {
  worklogDir: string;
  rootId: string;
  midId: string;
  leafId: string;
  leafChildId: string;
}

/** Seed a CLI-readable acyclic chain root <- mid <- leaf <- leafChild. */
function seedAcyclicChainCliFixture(tempDir: string): CliAcyclicChainFixture {
  const { worklogDir, dbPath, db } = openCliFixtureDb(tempDir, 'Acyclic-Chain Fixture');
  const root = db.create({ title: 'Root', priority: 'low', status: 'open' });
  const mid = db.create({ title: 'Mid', priority: 'low', status: 'open' });
  const leaf = db.create({ title: 'Leaf', priority: 'low', status: 'open' });
  const leafChild = db.create({ title: 'Leaf child', priority: 'low', status: 'open' });
  forceParentId(dbPath, mid.id, root.id);
  forceParentId(dbPath, leaf.id, mid.id);
  forceParentId(dbPath, leafChild.id, leaf.id);
  db.close();
  return {
    worklogDir,
    rootId: root.id,
    midId: mid.id,
    leafId: leaf.id,
    leafChildId: leafChild.id,
  };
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
  /** Mutual 2-cycle where A is critical and B is low — exercises the priority cascade walk. */
  criticalCycleAId: string;
  criticalCycleBId: string;
  /** Ordinary child attached to cycle member A — gives the cycle a second descendant. */
  cycleTailId: string;
}

function buildCycleFixture(tempDir: string, dbPath: string, jsonlPath: string): CycleFixture {
  const db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);

  const normal = db.create({ title: 'Normal open item', priority: 'medium', status: 'open' });
  const selfParent = db.create({ title: 'Self-parented corrupt item', priority: 'low', status: 'open' });
  const cycleA = db.create({ title: 'Cycle A', priority: 'low', status: 'open' });
  const cycleB = db.create({ title: 'Cycle B', priority: 'low', status: 'open' });
  const inProgressSelf = db.create({ title: 'In-progress self-parent', priority: 'low', status: 'in-progress' });
  const criticalA = db.create({ title: 'Critical cycle A', priority: 'critical', status: 'open' });
  const criticalB = db.create({ title: 'Critical cycle B', priority: 'low', status: 'open' });
  const cycleTail = db.create({ title: 'Cycle tail', priority: 'low', status: 'open' });

  forceParentId(dbPath, selfParent.id, selfParent.id);
  forceParentId(dbPath, cycleA.id, cycleB.id);
  forceParentId(dbPath, cycleB.id, cycleA.id);
  forceParentId(dbPath, inProgressSelf.id, inProgressSelf.id);
  forceParentId(dbPath, criticalA.id, criticalB.id);
  forceParentId(dbPath, criticalB.id, criticalA.id);
  forceParentId(dbPath, cycleTail.id, cycleA.id);

  return {
    db,
    normalId: normal.id,
    selfParentId: selfParent.id,
    cycleAId: cycleA.id,
    cycleBId: cycleB.id,
    inProgressSelfParentId: inProgressSelf.id,
    criticalCycleAId: criticalA.id,
    criticalCycleBId: criticalB.id,
    cycleTailId: cycleTail.id,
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

  /**
   * Run a small script in a bounded child process so a reintroduced busy loop
   * in a synchronous traversal fails cleanly instead of hanging the worker.
   */
  function runBoundedScript(scriptSource: string, timeoutMs: number = CHILD_TIMEOUT_MS) {
    const scriptPath = path.join(tempDir, `bounded-${Math.random().toString(36).slice(2)}.mjs`);
    fs.writeFileSync(scriptPath, scriptSource);
    return childProcess.spawnSync(process.execPath, ['--import', 'tsx', scriptPath], {
      encoding: 'utf-8',
      timeout: timeoutMs,
      env: { ...process.env, NODE_NO_WARNINGS: '1' },
    });
  }

  it('cascadePriorityPromote on a critical mutual-parent cycle terminates and promotes the non-critical ancestor once (WL-0MXROQ22J004B3A9)', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const criticalCycleAId = fixture.criticalCycleAId;
    const criticalCycleBId = fixture.criticalCycleBId;
    fixture.db.close();
    fixture = null;

    const sharedDbModule = JSON.stringify(path.resolve(__dirname, '..', 'packages', 'shared', 'src', 'database.ts'));
    const script = `
import { WorklogDatabase } from ${sharedDbModule};

const db = new WorklogDatabase('TEST', ${JSON.stringify(dbPath)}, ${JSON.stringify(jsonlPath)}, true, true);
const started = Date.now();
const promoted = db.cascadePriorityPromote(${JSON.stringify(criticalCycleAId)});
const elapsedMs = Date.now() - started;
const b = db.get(${JSON.stringify(criticalCycleBId)});
db.close();
console.log('CASCADE_OK ' + JSON.stringify({ promotedIds: promoted.map((item) => item.id), bPriority: b ? b.priority : null, elapsedMs }));
process.exit(0);
`;

    const result = runBoundedScript(script);
    expect(result.status, `child process failed: ${result.stderr ?? result.signal ?? 'unknown'}`).toBe(0);
    const match = (result.stdout ?? '').match(/CASCADE_OK (.+)/);
    expect(match, `missing CASCADE_OK sentinel: ${result.stdout}`).not.toBeNull();
    const payload = JSON.parse(match![1]);
    // The non-critical ancestor is promoted exactly once, then the walk stops
    // at the repeated cycle member instead of spinning.
    expect(payload.promotedIds).toEqual([criticalCycleBId]);
    expect(payload.bPriority).toBe('critical');
    expect(payload.elapsedMs).toBeLessThan(10_000);
  });

  it('recursive delete on a mutual-parent cycle terminates and removes the whole cyclic subtree (getDepth walk, WL-0MXROQ22J004B3A9)', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const cycleAId = fixture.cycleAId;
    const cycleBId = fixture.cycleBId;
    const cycleTailId = fixture.cycleTailId;
    fixture.db.close();
    fixture = null;

    const sharedDbModule = JSON.stringify(path.resolve(__dirname, '..', 'packages', 'shared', 'src', 'database.ts'));
    const script = `
import { WorklogDatabase } from ${sharedDbModule};

const db = new WorklogDatabase('TEST', ${JSON.stringify(dbPath)}, ${JSON.stringify(jsonlPath)}, true, true);
const started = Date.now();
const deleted = db.delete(${JSON.stringify(cycleAId)}, true);
const elapsedMs = Date.now() - started;
// deleteWorkItem sorts descendants deepest-first through hooks.getDepth; with
// two descendants the comparator runs on cycle members and must yield a
// bounded depth instead of looping forever (≥2 descendants needed because
// Array.prototype.sort skips the comparator for a single element).
const a = db.get(${JSON.stringify(cycleAId)});
const b = db.get(${JSON.stringify(cycleBId)});
const tail = db.get(${JSON.stringify(cycleTailId)});
db.close();
console.log('DELETE_OK ' + JSON.stringify({ deleted, aStatus: a ? a.status : null, bStatus: b ? b.status : null, tailStatus: tail ? tail.status : null, elapsedMs }));
process.exit(0);
`;

    const result = runBoundedScript(script);
    expect(result.status, `child process failed: ${result.stderr ?? result.signal ?? 'unknown'}`).toBe(0);
    const match = (result.stdout ?? '').match(/DELETE_OK (.+)/);
    expect(match, `missing DELETE_OK sentinel: ${result.stdout}`).not.toBeNull();
    const payload = JSON.parse(match![1]);
    expect(payload.deleted).toBe(true);
    expect(payload.aStatus).toBe('deleted');
    expect(payload.bStatus).toBe('deleted');
    expect(payload.tailStatus).toBe('deleted');
    expect(payload.elapsedMs).toBeLessThan(10_000);
  });

  it('getDescendants on a cycle member returns a bounded, deduplicated list', () => {
    fixture = buildCycleFixture(tempDir, dbPath, jsonlPath);
    const descendants = fixture.db.getDescendants(fixture.db.get(fixture.selfParentId)!.id);
    const ids = descendants.map((item) => item.id);
    expect(new Set(ids).size).toBe(ids.length);
    // A self-parented item must never report itself as its own descendant.
    expect(ids).not.toContain(fixture.selfParentId);
  });

  // CLI-level regression (WL-0MXROPJGI008QK0R): the incident that emptied the
  // herdr selection list was `wl worklist` / `wl next` never returning on a
  // store with a self-parented row. The spawn timeout bounds a reintroduced
  // busy loop so the test fails cleanly instead of hanging the worker; the
  // offending item is skipped from selection while the ordinary item remains.
  const CLI_TIMEOUT_MS = 30_000;

  it('wl worklist --json terminates on a self-parented fixture store and skips the offending item', () => {
    const cliFixture = seedSelfParentedCliFixture(tempDir);
    const started = Date.now();
    const res = runCliProcess(
      ['--json', '--worklog-dir', cliFixture.worklogDir, 'worklist', '-n', '20'],
      { cwd: tempDir, encoding: 'utf-8', timeout: CLI_TIMEOUT_MS },
    );
    const elapsedMs = Date.now() - started;

    expect(res.status, `wl worklist failed: ${res.stderr}`).toBe(0);
    expect(elapsedMs).toBeLessThan(CLI_TIMEOUT_MS);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    const browseIds = payload.subsets.browse
      .map((entry: any) => entry.workItem?.id)
      .filter((id: unknown): id is string => typeof id === 'string');
    expect(browseIds).toContain(cliFixture.normalId);
    expect(browseIds).not.toContain(cliFixture.selfParentId);
  });

  it('wl next --json terminates on a self-parented fixture store and skips the offending item', () => {
    const cliFixture = seedSelfParentedCliFixture(tempDir);
    const started = Date.now();
    const res = runCliProcess(
      ['--json', '--worklog-dir', cliFixture.worklogDir, 'next'],
      { cwd: tempDir, encoding: 'utf-8', timeout: CLI_TIMEOUT_MS },
    );
    const elapsedMs = Date.now() - started;

    expect(res.status, `wl next failed: ${res.stderr}`).toBe(0);
    expect(elapsedMs).toBeLessThan(CLI_TIMEOUT_MS);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    expect(payload.workItem?.id).toBe(cliFixture.normalId);
    expect(payload.workItem?.id).not.toBe(cliFixture.selfParentId);
  });

  it('wl show --children --json terminates on a self-parented fixture store (ancestor walk guard)', () => {
    const cliFixture = seedSelfParentedCliFixture(tempDir);
    const started = Date.now();
    const res = runCliProcess(
      [
        '--json',
        '--worklog-dir',
        cliFixture.worklogDir,
        'show',
        cliFixture.selfParentId,
        '--children',
      ],
      { cwd: tempDir, encoding: 'utf-8', timeout: CLI_TIMEOUT_MS },
    );
    const elapsedMs = Date.now() - started;

    expect(res.status, `wl show failed: ${res.stderr}`).toBe(0);
    expect(elapsedMs).toBeLessThan(CLI_TIMEOUT_MS);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    expect(payload.workItem?.id).toBe(cliFixture.selfParentId);
    // The cyclic ancestor chain is bounded and never reports the item itself.
    expect(Array.isArray(payload.ancestors)).toBe(true);
    const ancestorIds: string[] = payload.ancestors.map((a: any) => a.id);
    expect(ancestorIds).not.toContain(cliFixture.selfParentId);
    expect(new Set(ancestorIds).size).toBe(ancestorIds.length);
  });

  it('wl show --children --json terminates on a mutual 2-cycle fixture store with a deduplicated ancestor list', () => {
    const cliFixture = seedMutualCycleCliFixture(tempDir);
    const started = Date.now();
    const res = runCliProcess(
      [
        '--json',
        '--worklog-dir',
        cliFixture.worklogDir,
        'show',
        cliFixture.tailId,
        '--children',
      ],
      { cwd: tempDir, encoding: 'utf-8', timeout: CLI_TIMEOUT_MS },
    );
    const elapsedMs = Date.now() - started;

    expect(res.status, `wl show failed: ${res.stderr}`).toBe(0);
    expect(elapsedMs).toBeLessThan(CLI_TIMEOUT_MS);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    const ancestorIds: string[] = payload.ancestors.map((a: any) => a.id);
    // The A <-> B cycle is walked once each, then the guard stops the walk.
    expect(ancestorIds).toEqual([cliFixture.cycleAId, cliFixture.cycleBId]);
    expect(new Set(ancestorIds).size).toBe(ancestorIds.length);
    expect(ancestorIds).not.toContain(cliFixture.tailId);
  });

  it('wl show --children --json keeps direct-parent-first ancestors on an acyclic store', () => {
    const cliFixture = seedAcyclicChainCliFixture(tempDir);
    const res = runCliProcess(
      [
        '--json',
        '--worklog-dir',
        cliFixture.worklogDir,
        'show',
        cliFixture.leafId,
        '--children',
      ],
      { cwd: tempDir, encoding: 'utf-8', timeout: CLI_TIMEOUT_MS },
    );

    expect(res.status, `wl show failed: ${res.stderr}`).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    expect(payload.ancestors.map((a: any) => a.id)).toEqual([
      cliFixture.midId,
      cliFixture.rootId,
    ]);
    expect(payload.children.map((c: any) => c.id)).toEqual([cliFixture.leafChildId]);
  });
});

/**
 * Write-path prevention (WL-0MXROR52A008O04A): the database create/update
 * paths reject any parent assignment that would place a work item in a parent
 * cycle, so no caller — CLI flag, plugin or direct database API — can leak the
 * corrupted rows the suite above tolerates on read. Detaching and legitimate
 * re-parenting stay unaffected.
 */
describe('parent-cycle rejection at the database write path (WL-0MXROR52A008O04A)', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
  });

  afterEach(() => {
    try {
      db.close();
    } catch (_err) {
      // already closed
    }
    cleanupTempDir(tempDir);
  });

  it('update rejects a self-parent assignment and leaves the item unchanged', () => {
    const item = db.create({ title: 'Self-parent candidate', priority: 'low', status: 'open' });

    expect(() => db.update(item.id, { parentId: item.id })).toThrow(/parent cycle/i);

    const stored = db.get(item.id)!;
    expect(stored.parentId ?? null).toBeNull();
  });

  it('update rejects reparenting an item under its own descendant', () => {
    const a = db.create({ title: 'A', priority: 'low', status: 'open' });
    const b = db.create({ title: 'B', priority: 'low', status: 'open', parentId: a.id });
    const c = db.create({ title: 'C', priority: 'low', status: 'open', parentId: b.id });

    expect(() => db.update(a.id, { parentId: c.id })).toThrow(/parent cycle/i);

    const stored = db.get(a.id)!;
    expect(stored.parentId ?? null).toBeNull();
    // The descendant chain itself is untouched.
    expect(db.get(c.id)!.parentId).toBe(b.id);
  });

  it('leaves detaching and legitimate re-parenting unaffected', () => {
    const a = db.create({ title: 'A', priority: 'low', status: 'open' });
    const b = db.create({ title: 'B', priority: 'low', status: 'open', parentId: a.id });
    const c = db.create({ title: 'C', priority: 'low', status: 'open', parentId: b.id });

    const detached = db.update(c.id, { parentId: null })!;
    expect(detached.parentId ?? null).toBeNull();

    const reparented = db.update(c.id, { parentId: a.id })!;
    expect(reparented.parentId).toBe(a.id);
  });

  it('create rejects attaching a new item to a parent whose ancestor chain is already cyclic', () => {
    const corrupt = db.create({ title: 'Corrupt self-parent', priority: 'low', status: 'open' });
    forceParentId(dbPath, corrupt.id, corrupt.id);
    const before = db.list({}).length;

    expect(() => db.create({ title: 'New child', priority: 'low', status: 'open', parentId: corrupt.id }))
      .toThrow(/parent cycle/i);

    expect(db.list({}).length).toBe(before);
  });
});

/**
 * Bulk write-path parent-cycle repair (WL-0MY7ZUGZ10050Q30): `wl import`
 * (`importWorkItems`) and the incremental `upsertItems` sync path are the
 * write paths the create/update guard does not pass through. A cycle-forming
 * row must not be persisted as a cycle, yet restoring a corrupt snapshot must
 * still succeed (it can be the only recovery copy), so the cyclic `parentId`
 * is cleared (detached) and the repair names the item.
 */
function workItemRecord(id: string, parentId: string | null, title = `Item ${id}`): Record<string, unknown> {
  const now = new Date().toISOString();
  return {
    id,
    title,
    description: '',
    status: 'open',
    priority: 'low',
    sortIndex: 0,
    parentId,
    createdAt: now,
    updatedAt: now,
    startOn: now,
    tags: [],
    assignee: '',
    stage: '',
    issueType: '',
    risk: '',
    effort: '',
    needsProducerReview: false,
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
  };
}

/** True when walking the parent chain from `startId` revisits a node (a cycle). */
function storeHasParentCycle(db: WorklogDatabase): boolean {
  for (const item of db.list({})) {
    const seen = new Set<string>([item.id]);
    let current = item.parentId ?? null;
    while (current) {
      if (seen.has(current)) return true;
      seen.add(current);
      current = db.get(current)?.parentId ?? null;
    }
  }
  return false;
}

describe('parent-cycle repair on the bulk import/upsert write paths (WL-0MY7ZUGZ10050Q30)', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    db = new WorklogDatabase('TEST', dbPath, jsonlPath, true, true);
  });

  afterEach(() => {
    try {
      db.close();
    } catch (_err) {
      // already closed
    }
    cleanupTempDir(tempDir);
  });

  it('db.import restores a self-parented snapshot, clears the parentId and warns naming the item', () => {
    const selfParent = workItemRecord('TEST-SELFPARENT', 'TEST-SELFPARENT') as any;

    const report = db.import([selfParent]);

    expect(report.repairedParentCycles.length).toBe(1);
    expect(report.repairedParentCycles[0]).toContain('TEST-SELFPARENT');
    const stored = db.get('TEST-SELFPARENT')!;
    expect(stored.parentId ?? null).toBeNull();
    expect(storeHasParentCycle(db)).toBe(false);
  });

  it('db.import restores a store that already contains a corrupt self-parented row (recovery not bricked)', () => {
    const created = db.create({ title: 'Corrupt self-parent', priority: 'low', status: 'open' });
    forceParentId(dbPath, created.id, created.id);
    const snapshot = [{ ...db.get(created.id)! }];

    const report = db.import(snapshot);

    expect(report.repairedParentCycles.length).toBe(1);
    expect(report.repairedParentCycles[0]).toContain(created.id);
    expect(db.get(created.id)!.parentId ?? null).toBeNull();
  });

  it('db.import repairs a longer parent cycle to an acyclic hierarchy', () => {
    const a = workItemRecord('TEST-CYCLEA', 'TEST-CYCLEB') as any;
    const b = workItemRecord('TEST-CYCLEB', 'TEST-CYCLEC') as any;
    const c = workItemRecord('TEST-CYCLEC', 'TEST-CYCLEA') as any;

    const report = db.import([a, b, c]);

    expect(report.repairedParentCycles.length).toBe(1);
    expect(report.repairedParentCycles[0]).toContain('TEST-CYCLEA');
    expect(storeHasParentCycle(db)).toBe(false);
    // One link of the cycle is cut; the remaining rows keep their hierarchy.
    expect(db.get('TEST-CYCLEA')!.parentId ?? null).toBeNull();
    expect(db.get('TEST-CYCLEB')!.parentId).toBe('TEST-CYCLEC');
    expect(db.get('TEST-CYCLEC')!.parentId).toBe('TEST-CYCLEA');
  });

  it('db.import still accepts a legitimate parent/child hierarchy with no repairs', () => {
    const parent = workItemRecord('TEST-PARENT', null) as any;
    const child = workItemRecord('TEST-CHILD', 'TEST-PARENT') as any;

    const report = db.import([parent, child]);

    expect(report.repairedParentCycles).toEqual([]);
    expect(storeHasParentCycle(db)).toBe(false);
    expect(db.get('TEST-CHILD')!.parentId).toBe('TEST-PARENT');
  });

  it('db.upsertItems repairs an item upserted into a self-parent state and warns naming it', () => {
    const existing = db.create({ title: 'Existing', priority: 'low', status: 'open' });
    const incoming = { ...existing, parentId: existing.id };

    const report = db.upsertItems([incoming]);

    expect(report.repairedParentCycles.length).toBe(1);
    expect(report.repairedParentCycles[0]).toContain(existing.id);
    expect(db.get(existing.id)!.parentId ?? null).toBeNull();
  });

  it('db.upsertItems repairs a new item whose parent chain closes a cycle with existing rows', () => {
    const a = db.create({ title: 'A', priority: 'low', status: 'open' });
    const b = db.create({ title: 'B', priority: 'low', status: 'open', parentId: a.id });
    // Re-parent A under B would form A -> B -> A.
    const reparentedA = { ...db.get(a.id)!, parentId: b.id };

    const report = db.upsertItems([reparentedA]);

    expect(report.repairedParentCycles.length).toBe(1);
    expect(report.repairedParentCycles[0]).toContain(a.id);
    expect(db.get(a.id)!.parentId ?? null).toBeNull();
    expect(db.get(b.id)!.parentId).toBe(a.id);
    expect(storeHasParentCycle(db)).toBe(false);
  });

  it('wl import --json repairs a self-parented JSONL snapshot, reports the repair and leaves no cycle', () => {
    writeConfig(tempDir, 'Import Cycle Fixture', 'TEST');
    writeInitSemaphore(tempDir);
    const worklogDir = path.join(tempDir, '.worklog');
    const jsonlFile = path.join(tempDir, 'self-parent.jsonl');
    const selfParent = workItemRecord('TEST-SELFPARENT', 'TEST-SELFPARENT') as any;
    fs.writeFileSync(jsonlFile, `${JSON.stringify({ type: 'workitem', data: selfParent })}\n`);

    const res = runCliProcess(
      ['--json', '--worklog-dir', worklogDir, 'import', '--file', jsonlFile],
      { cwd: tempDir, encoding: 'utf-8', timeout: 30_000 },
    );

    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    expect(Array.isArray(payload.warnings)).toBe(true);
    expect(payload.warnings.length).toBe(1);
    expect(payload.warnings[0]).toContain('TEST-SELFPARENT');

    const checkDb = new WorklogDatabase(
      'TEST',
      path.join(worklogDir, 'worklog.db'),
      path.join(worklogDir, 'worklog-data.jsonl'),
      true,
      true,
    );
    try {
      const stored = checkDb.get('TEST-SELFPARENT');
      expect(stored).not.toBeNull();
      expect(stored!.parentId ?? null).toBeNull();
      expect(storeHasParentCycle(checkDb)).toBe(false);
    } finally {
      checkDb.close();
    }
  });

  it('wl import --json repairs a longer parent cycle in a JSONL snapshot and reports it', () => {
    writeConfig(tempDir, 'Import Longer Cycle Fixture', 'TEST');
    writeInitSemaphore(tempDir);
    const worklogDir = path.join(tempDir, '.worklog');
    const jsonlFile = path.join(tempDir, 'longer-cycle.jsonl');
    const items = [
      workItemRecord('TEST-CYCLEA', 'TEST-CYCLEB'),
      workItemRecord('TEST-CYCLEB', 'TEST-CYCLEC'),
      workItemRecord('TEST-CYCLEC', 'TEST-CYCLEA'),
    ];
    fs.writeFileSync(
      jsonlFile,
      items.map(item => JSON.stringify({ type: 'workitem', data: item })).join('\n') + '\n',
    );

    const res = runCliProcess(
      ['--json', '--worklog-dir', worklogDir, 'import', '--file', jsonlFile],
      { cwd: tempDir, encoding: 'utf-8', timeout: 30_000 },
    );

    expect(res.status, res.stderr).toBe(0);
    const payload = JSON.parse(res.stdout);
    expect(payload.success).toBe(true);
    expect(payload.warnings.length).toBe(1);
    expect(payload.warnings[0]).toContain('TEST-CYCLEA');

    const checkDb = new WorklogDatabase(
      'TEST',
      path.join(worklogDir, 'worklog.db'),
      path.join(worklogDir, 'worklog-data.jsonl'),
      true,
      true,
    );
    try {
      expect(checkDb.get('TEST-CYCLEA')).not.toBeNull();
      expect(storeHasParentCycle(checkDb)).toBe(false);
    } finally {
      checkDb.close();
    }
  });
});
