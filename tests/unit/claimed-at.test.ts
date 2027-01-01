/**
 * Tests for the persisted claim timestamp `claimedAt`
 * (WL-0MYBS242M0032F04, parent WL-0MYBQOZ5C008XCM4).
 *
 * The contract under test (AC1–AC5):
 *   • Setting a non-empty `assignee` on an unassigned item records a non-null
 *     `claimedAt`.
 *   • Changing `assignee` to a different non-empty value re-stamps `claimedAt`.
 *   • Re-writing the SAME `assignee` value leaves `claimedAt` unchanged.
 *   • Clearing `assignee` clears `claimedAt` to `null`.
 *   • Status/stage edits, comment writes, re-sort and any other edit that does
 *     not change `assignee` leave `claimedAt` unchanged.
 *   • The `--if-assignee` CAS claim path stamps `claimedAt` exactly like the
 *     plain update path; a stale CAS writes nothing.
 *   • `claimedAt` is exposed in the JSON serialisation of the work item
 *     (`wl show --json` / `wl list --json` / export serialise the same object).
 *
 * Time is controlled with fake timers so the stamped instant is deterministic.
 * All assertions go through the public API.
 *
 * Run: npx vitest run tests/unit/claimed-at.test.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { WorklogDatabase } from '../../src/database.js';
import { WorkItem } from '../../src/types.js';

const T0 = '2026-01-01T00:00:00.000Z';
const T1 = '2026-01-01T01:00:00.000Z';
const T2 = '2026-01-01T02:00:00.000Z';
const ITEM_ID = 'WI-0001';

/** Build a complete WorkItem with a fixed timestamp. */
function makeItem(overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id: ITEM_ID,
    title: 'Fix the bug',
    description: 'A description with some detail.',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: T0,
    updatedAt: T0,
    tags: [],
    assignee: '',
    stage: 'idea',
    issueType: 'bug',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    ...overrides,
  };
}

let tempDir: string;
let db: WorklogDatabase;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date(T0));
  tempDir = mkdtempSync(join(tmpdir(), 'wl-claimed-at-'));
  db = new WorklogDatabase('TEST', join(tempDir, 'worklog.db'), join(tempDir, 'data.jsonl'), true);
  db.import([makeItem()]);
});

afterEach(() => {
  db.close();
  vi.useRealTimers();
  rmSync(tempDir, { recursive: true, force: true });
});

describe('claimedAt is derived from assignee transitions (AC1)', () => {
  it('starts null for an unassigned item', () => {
    expect(db.get(ITEM_ID)!.claimedAt ?? null).toBeNull();
  });

  it('records a non-null claimedAt when a non-empty assignee is set', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });

    const item = db.get(ITEM_ID)!;
    expect(item.assignee).toBe('Map');
    expect(item.claimedAt).toBe(T1);
  });

  it('records claimedAt when an item is created with an assignee', () => {
    vi.setSystemTime(new Date(T1));
    const created = db.create({ title: 'brand new', assignee: 'Map' });
    const item = db.get(created.id)!;

    expect(item.claimedAt).toBe(T1);
  });

  it('re-stamps claimedAt when the assignee changes to a different value', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    expect(db.get(ITEM_ID)!.claimedAt).toBe(T1);

    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { assignee: 'Rg' });

    const item = db.get(ITEM_ID)!;
    expect(item.assignee).toBe('Rg');
    expect(item.claimedAt).toBe(T2);
  });

  it('leaves claimedAt unchanged when the same assignee value is re-written', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    const claimedAt = db.get(ITEM_ID)!.claimedAt;

    // A pure same-value re-write is a no-op update (no tracked field changes).
    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { assignee: 'Map' });
    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);

    // Even when the write is forced by a concurrent field change, the
    // unchanged assignee must not re-stamp the claim instant.
    db.update(ITEM_ID, { assignee: 'Map', title: 'Renamed' });
    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);
  });

  it('clears claimedAt to null when the assignee is cleared', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    expect(db.get(ITEM_ID)!.claimedAt).toBe(T1);

    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { assignee: '' });

    const item = db.get(ITEM_ID)!;
    expect(item.assignee).toBe('');
    expect(item.claimedAt ?? null).toBeNull();
  });
});

describe('claimedAt is untouched by non-assignee edits (AC2)', () => {
  it('leaves claimedAt unchanged on a status edit', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    const claimedAt = db.get(ITEM_ID)!.claimedAt;

    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { status: 'in-progress' });

    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);
  });

  it('leaves claimedAt unchanged on a stage edit', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    const claimedAt = db.get(ITEM_ID)!.claimedAt;

    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { stage: 'plan_complete' });

    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);
  });

  it('leaves claimedAt unchanged when a comment is added', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    const claimedAt = db.get(ITEM_ID)!.claimedAt;

    vi.setSystemTime(new Date(T2));
    db.createComment({ workItemId: ITEM_ID, author: 'a', comment: 'hello', references: [] });

    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);
  });

  it('leaves claimedAt unchanged on a re-sort (sortIndex) write', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });
    const claimedAt = db.get(ITEM_ID)!.claimedAt;

    vi.setSystemTime(new Date(T2));
    db.update(ITEM_ID, { sortIndex: 7 });

    expect(db.get(ITEM_ID)!.claimedAt).toBe(claimedAt);
  });
});

describe('claimedAt on the CAS claim path (AC3)', () => {
  it('stamps claimedAt through updateIfMatches with an assignee write', () => {
    vi.setSystemTime(new Date(T1));
    const result = db.updateIfMatches(ITEM_ID, { assignee: 'Map' }, { assignee: '' });

    expect(result.ok).toBe(true);
    expect(result.item?.claimedAt).toBe(T1);
    expect(db.get(ITEM_ID)!.claimedAt).toBe(T1);
  });

  it('leaves claimedAt untouched when the CAS guard is stale', () => {
    vi.setSystemTime(new Date(T1));
    db.updateIfMatches(ITEM_ID, { assignee: 'Map' }, { assignee: '' });

    // A second pane races: it expected an unassigned item but the item is
    // now claimed. The stale CAS must write nothing at all.
    vi.setSystemTime(new Date(T2));
    const result = db.updateIfMatches(ITEM_ID, { assignee: 'Rg' }, { assignee: '' });

    expect(result.ok).toBe(false);
    expect(result.reason).toBe('stale');
    const item = db.get(ITEM_ID)!;
    expect(item.assignee).toBe('Map');
    expect(item.claimedAt).toBe(T1);
  });
});

describe('claimedAt is exposed in JSON output (AC4)', () => {
  it('serialises claimedAt on the work item (show/list/export shape)', () => {
    vi.setSystemTime(new Date(T1));
    db.update(ITEM_ID, { assignee: 'Map' });

    const item = db.get(ITEM_ID)!;
    const serialised = JSON.parse(JSON.stringify(item));
    expect(serialised.claimedAt).toBe(T1);

    // An unassigned item exposes claimedAt as null rather than dropping it.
    const unassigned = makeItem({ id: 'WI-0002' });
    db.import([unassigned]);
    const serialisedUnassigned = JSON.parse(JSON.stringify(db.get('WI-0002')));
    expect('claimedAt' in serialisedUnassigned).toBe(true);
    expect(serialisedUnassigned.claimedAt).toBeNull();
  });
});