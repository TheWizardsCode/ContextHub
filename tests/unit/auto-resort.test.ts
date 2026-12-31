/**
 * Automatic re-sort opt-out and row-budget bound (SA-0MXQ490W8005PKUJ AC3).
 *
 * `autoReSort()` is the bounded/opt-out wrapper the mutating CLI commands
 * (`update`, `create`, `sync`) call instead of an unbounded `db.reSort()`:
 *  - `WL_NO_AUTO_RESORT` disables automatic re-sort entirely (opt-out for
 *    internal callers that spawn `wl` without `--no-re-sort`);
 *  - `WL_AUTO_RESORT_MAX_ROWS` bounds how many sortIndex rows an automatic
 *    re-sort may rewrite (default `DEFAULT_AUTO_RESORT_MAX_ROWS`); a larger
 *    reordering is deferred to an explicit `wl re-sort`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { WorklogDatabase } from '../../src/database.js';
import {
  autoReSort,
  DEFAULT_AUTO_RESORT_MAX_ROWS,
  getAutoResortRowBudget,
  isAutoResortDisabled,
} from '../../src/commands/auto-resort.js';
import { createTempDir, cleanupTempDir, createTempJsonlPath, createTempDbPath } from '../test-utils.js';

describe('auto-resort opt-out and budget (SA-0MXQ490W8005PKUJ)', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    db = new WorklogDatabase('TEST', createTempDbPath(tempDir), createTempJsonlPath(tempDir), true, false);
    // Two active items whose sortIndex contradicts score order: a full
    // re-sort rewrites both (pendingRows = 2).
    db.create({ title: 'Low', priority: 'low', sortIndex: 100 });
    db.create({ title: 'High', priority: 'high', sortIndex: 500 });
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  it('WL_NO_AUTO_RESORT disables automatic re-sort', () => {
    const result = autoReSort(db, { env: { WL_NO_AUTO_RESORT: '1' } });

    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe('disabled');
    const high = db.getAll().find(i => i.title === 'High')!;
    expect(high.sortIndex).toBe(500);
  });

  it('rewrites rows when the active backlog is within the row budget', () => {
    const result = autoReSort(db, { env: {} });

    expect(result.ran).toBe(true);
    expect(result.activeItems).toBe(2);
    expect(result.updated).toBe(2);
    const high = db.getAll().find(i => i.title === 'High')!;
    const low = db.getAll().find(i => i.title === 'Low')!;
    expect(high.sortIndex).toBeLessThan(low.sortIndex);
  });

  it('skips a re-sort when the active backlog exceeds the budget', () => {
    const result = autoReSort(db, { env: { WL_AUTO_RESORT_MAX_ROWS: '1' } });

    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe('budget');
    expect(result.activeItems).toBe(2);
    expect(result.budget).toBe(1);
    const high = db.getAll().find(i => i.title === 'High')!;
    expect(high.sortIndex).toBe(500);
  });

  it('parses WL_AUTO_RESORT_MAX_ROWS and falls back to the default on invalid input', () => {
    expect(getAutoResortRowBudget({ WL_AUTO_RESORT_MAX_ROWS: '7' })).toBe(7);
    expect(getAutoResortRowBudget({ WL_AUTO_RESORT_MAX_ROWS: '0' })).toBe(0);
    expect(getAutoResortRowBudget({ WL_AUTO_RESORT_MAX_ROWS: 'nonsense' })).toBe(DEFAULT_AUTO_RESORT_MAX_ROWS);
    expect(getAutoResortRowBudget({})).toBe(DEFAULT_AUTO_RESORT_MAX_ROWS);
  });

  it('recognises truthy opt-out values only', () => {
    expect(isAutoResortDisabled({ WL_NO_AUTO_RESORT: '1' })).toBe(true);
    expect(isAutoResortDisabled({ WL_NO_AUTO_RESORT: 'true' })).toBe(true);
    expect(isAutoResortDisabled({ WL_NO_AUTO_RESORT: '0' })).toBe(false);
    expect(isAutoResortDisabled({})).toBe(false);
  });

  it('skips by default when the active backlog exceeds DEFAULT_AUTO_RESORT_MAX_ROWS', () => {
    // Grow past the default budget.
    for (let i = 0; i < DEFAULT_AUTO_RESORT_MAX_ROWS + 5; i++) {
      db.create({ title: `Filler ${i}`, priority: 'low', sortIndex: 1000 + i * 100 });
    }
    const result = autoReSort(db, { env: {} });
    expect(result.ran).toBe(false);
    expect(result.skippedReason).toBe('budget');
    expect(result.activeItems).toBeGreaterThan(DEFAULT_AUTO_RESORT_MAX_ROWS);
  });
});
