/**
 * tests/next-child-readiness-evidence.test.ts
 *
 * CLI evidence surface for the derived child-readiness hold — child
 * WL-0MXHSMWIH000MNG7 of parent WL-0MXHSMQH40011TG4 ("wl next: an epic with no
 * startable child must not be offered"), observed from Phonon
 * PH-0MXHS851J001QF4G.
 *
 * ## What this file pins
 *
 * The gate child (WL-0MXHSMW1T0094AQ7) made `wl next` exclude an epic whose
 * every child is held, and `tests/next-epic-child-readiness.test.ts` pins the
 * derivation. A bare exclusion is not enough for the dispatcher or the
 * producer: the hold must explain itself.
 *
 * 1. `wl next --include-blocked --json` returns the deliberately inspected
 *    epic together with `child_readiness`
 *    (`{ id, holding_children: [{ id, status, blockers }] }`).
 * 2. For every other item the key is absent, so unrelated output stays
 *    byte-identical (the `foreign_dependencies` precedent).
 * 3. Batch output (`wl next -n N --json`, the shape the herdr dispatcher
 *    parses) carries a `held_items` array of
 *    `{ id, holding_children: [{ id, blockers }] }`, present only when
 *    non-empty, without changing the `workItems[]` per-item shape.
 * 4. Human output names the held epic and its holding children/edges when it is
 *    surfaced, and prints nothing extra when it is not.
 *
 * Every fixture is a throw-away checkout (config + init semaphore + a seeded
 * store) and every invocation runs with a cold read cache, so the assertions
 * always observe the code under test rather than a cached payload.
 *
 * British English throughout.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'node:path';
import { runCliProcess } from './cli/cli-bundle.js';
import { writeConfig, writeInitSemaphore } from './cli/cli-helpers.js';
import { cleanupTempDir, createTempDir } from './test-utils.js';
import { WorklogDatabase } from '../src/database.js';
import type { WorkItem } from '../src/types.js';

/** The child-readiness view a held epic carries in the selection result. */
interface ChildReadinessView {
  id: string;
  holding_children: Array<{
    id: string;
    status?: string;
    blockers: string[];
  }>;
}

/** One batch `held_items` entry (the dispatcher-facing shape). */
interface HeldItemView {
  id: string;
  holding_children: Array<{ id: string; blockers: string[] }>;
}

/** A throw-away checkout with a seeded store. */
interface Checkout {
  dir: string;
  dbPath: string;
  jsonlPath: string;
}

/** The seeded held epic and the ids its evidence must name. */
interface HeldEpic {
  epic: WorkItem;
  heldChild: WorkItem;
  blocker: WorkItem;
}

let cacheSequence = 0;

function makeCheckout(): Checkout {
  const dir = createTempDir();
  writeConfig(dir);
  writeInitSemaphore(dir);
  const worklogDir = path.join(dir, '.worklog');
  return {
    dir,
    dbPath: path.join(worklogDir, 'worklog.db'),
    jsonlPath: path.join(worklogDir, 'worklog-data.jsonl'),
  };
}

/** Seed one epic whose only child is dependency-blocked (setup only). */
function seedHeldEpic(checkout: Checkout): HeldEpic {
  const db = new WorklogDatabase('TEST', checkout.dbPath, checkout.jsonlPath, true, false);
  try {
    const epic = db.create({
      title: 'Held epic',
      priority: 'medium',
      status: 'open',
      issueType: 'epic',
    });
    const child = db.create({
      title: 'Held child',
      priority: 'medium',
      status: 'open',
      parentId: epic.id,
      issueType: 'task',
    });
    const blocker = db.create({
      title: 'Prerequisite',
      priority: 'low',
      status: 'open',
    });
    // The real lifecycle: the edge alone does not move the status.
    db.addDependencyEdge(child.id, blocker.id);
    db.reconcileDependentStatus(child.id);
    const heldChild = db.get(child.id);
    if (!heldChild) throw new Error('fixture: held child vanished from the store');
    return { epic, heldChild, blocker };
  } finally {
    db.close();
  }
}

/** Seed a store with no child-derived hold at all (setup only). */
function seedLeaf(checkout: Checkout, title: string): WorkItem {
  const db = new WorklogDatabase('TEST', checkout.dbPath, checkout.jsonlPath, true, false);
  try {
    return db.create({ title, priority: 'medium', status: 'open' });
  } finally {
    db.close();
  }
}

/** Run the real CLI in the checkout with a cold read cache. */
function run(checkout: Checkout, args: string[]): { status: number | null; stdout: string; stderr: string } {
  return runCliProcess(args, {
    cwd: checkout.dir,
    encoding: 'utf-8',
    env: {
      ...process.env,
      NO_COLOR: '1',
      WL_CACHE_DIR: path.join(checkout.dir, 'cache', String(cacheSequence++)),
    },
  });
}

function json<T>(checkout: Checkout, args: string[]): T {
  const captured = run(checkout, args);
  expect(captured.status, captured.stderr).toBe(0);
  return JSON.parse(captured.stdout) as T;
}

describe('wl next — child-readiness evidence (WL-0MXHSMWIH000MNG7)', () => {
  let checkout: Checkout;

  beforeEach(() => {
    checkout = makeCheckout();
  });

  afterEach(() => {
    cleanupTempDir(checkout.dir);
  });

  it('returns a deliberately inspected epic with its child_readiness evidence', () => {
    const { epic, heldChild, blocker } = seedHeldEpic(checkout);

    const payload = json<{ workItem: WorkItem | null; child_readiness?: ChildReadinessView }>(
      checkout,
      ['--json', 'next', '--no-re-sort', '--include-blocked', '--search', 'Held epic'],
    );

    expect(payload.workItem?.id).toBe(epic.id);
    expect(payload.child_readiness).toEqual({
      id: epic.id,
      holding_children: [
        { id: heldChild.id, status: 'blocked', blockers: [blocker.id] },
      ],
    });
  });

  it('omits child_readiness for an ordinarily selected item', () => {
    const { epic } = seedHeldEpic(checkout);

    const payload = json<{ workItem: WorkItem | null }>(checkout, [
      '--json',
      'next',
      '--no-re-sort',
    ]);

    // The held epic is not offered, and the item that is carries no hold key.
    expect(payload.workItem?.id).not.toBe(epic.id);
    expect(Object.prototype.hasOwnProperty.call(payload, 'child_readiness')).toBe(false);
  });

  it('names the held epic in batch held_items without altering the workItems shape', () => {
    const { epic, heldChild, blocker } = seedHeldEpic(checkout);

    const payload = json<{
      workItems: Array<{ workItem: WorkItem | null; reason?: string }>;
      held_items?: HeldItemView[];
    }>(checkout, ['--json', 'next', '--no-re-sort', '-n', '3']);

    // The held epic is not offered as work…
    expect(payload.workItems.map((entry) => entry.workItem?.id)).not.toContain(epic.id);
    // …but the batch explains it, with the edge target holding the child.
    expect(payload.held_items).toEqual([
      { id: epic.id, holding_children: [{ id: heldChild.id, blockers: [blocker.id] }] },
    ]);
    // The per-item shape the dispatcher already reads is untouched.
    for (const entry of payload.workItems) {
      expect(entry).toHaveProperty('workItem');
      expect(entry).toHaveProperty('reason');
      expect(Object.prototype.hasOwnProperty.call(entry, 'child_readiness')).toBe(false);
    }
  });

  it('omits held_items entirely when no epic is held by child readiness', () => {
    seedLeaf(checkout, 'Standalone leaf');

    const payload = json<Record<string, unknown>>(checkout, [
      '--json',
      'next',
      '--no-re-sort',
      '-n',
      '3',
    ]);

    expect(Object.prototype.hasOwnProperty.call(payload, 'held_items')).toBe(false);
  });

  it('names the held epic, child and edge in human output when it is surfaced', () => {
    const { epic, heldChild, blocker } = seedHeldEpic(checkout);

    const captured = run(checkout, [
      'next',
      '--no-re-sort',
      '--include-blocked',
      '--search',
      'Held epic',
    ]);

    expect(captured.status, captured.stderr).toBe(0);
    expect(captured.stdout).toContain('Held by child readiness');
    expect(captured.stdout).toContain(epic.id);
    expect(captured.stdout).toContain(heldChild.id);
    expect(captured.stdout).toContain(blocker.id);
  });

  it('prints no child-readiness line for an ordinarily selected item', () => {
    seedLeaf(checkout, 'Standalone leaf');

    const captured = run(checkout, ['next', '--no-re-sort']);

    expect(captured.status, captured.stderr).toBe(0);
    expect(captured.stdout).toContain('Standalone leaf');
    expect(captured.stdout).not.toContain('Held by child readiness');
  });
});
