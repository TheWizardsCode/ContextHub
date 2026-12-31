/**
 * CLI wiring for the automatic re-sort opt-out and row budget
 * (SA-0MXQ490W8005PKUJ AC3).
 *
 * `wl update` / `wl create` must not pay an unbounded re-sort on every
 * mutation:
 *  - `WL_NO_AUTO_RESORT=1` opts internal callers out of the automatic re-sort
 *    without needing `--no-re-sort` on every spawned command line;
 *  - a reordering that would rewrite more than `WL_AUTO_RESORT_MAX_ROWS`
 *    (default 50) is deferred to an explicit `wl re-sort`.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';
import { enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { WorklogDatabase } from '../../src/database.js';

function runCli(cwd: string, args: string[], extraEnv: Record<string, string> = {}) {
  const [command, entry] = cliInvocation();
  const env = { ...fixtureGitEnv(), ...extraEnv };
  return spawnSync(command, [entry, ...args], { cwd, encoding: 'utf-8', env });
}

function dbPath(tempDir: string): string {
  return path.join(tempDir, '.worklog', 'worklog.db');
}

function jsonlPath(tempDir: string): string {
  return path.join(tempDir, '.worklog', 'worklog-data.jsonl');
}

describe('automatic re-sort opt-out and budget (SA-0MXQ490W8005PKUJ)', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Auto Resort', 'AR');
    writeInitSemaphore(tempState.tempDir);
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  it('WL_NO_AUTO_RESORT=1 suppresses the update-triggered re-sort', () => {
    const db = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    const high = db.create({ title: 'High', priority: 'high', sortIndex: 500 });
    db.close();

    const res = runCli(
      tempState.tempDir,
      ['--json', 'update', high.id, '-p', 'critical', '--re-sort-sync'],
      { WL_NO_AUTO_RESORT: '1' },
    );
    expect(res.status, res.stderr).toBe(0);

    const verify = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    expect(verify.get(high.id)?.sortIndex).toBe(500);
    verify.close();
    // control: without the opt-out the same update re-sorts
    const res2 = runCli(tempState.tempDir, ['--json', 'update', high.id, '-p', 'critical', '--re-sort-sync']);
    expect(res2.status, res2.stderr).toBe(0);
    const verifyAfter = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    expect(verifyAfter.get(high.id)?.sortIndex).toBe(100);
    verifyAfter.close();
  });

  it('bounds the automatic re-sort to WL_AUTO_RESORT_MAX_ROWS (default 50)', () => {
    const db = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    // 60 active items: a re-sort after promoting an item 56 places deep to
    // critical would rewrite 56 rows, exceeding the default budget of 50.
    let target: string | undefined;
    for (let i = 0; i < 60; i++) {
      const item = db.create({
        title: `Item ${i}`,
        priority: i === 55 ? 'high' : 'low',
        sortIndex: (i + 1) * 100,
      });
      if (i === 55) target = item.id;
    }
    const originalSortIndex = db.get(target!)!.sortIndex;
    db.close();

    // Default budget: 60 pending changes > 50 → automatic re-sort skipped.
    const bounded = runCli(tempState.tempDir, [
      '--json', 'update', target!, '-p', 'critical', '--re-sort-sync',
    ]);
    expect(bounded.status, bounded.stderr).toBe(0);

    let verify = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    expect(verify.get(target!)?.sortIndex).toBe(originalSortIndex);
    verify.close();

    // Raising the budget lets the explicit-sync automatic re-sort run.
    const allowed = runCli(
      tempState.tempDir,
      ['--json', 'update', target!, '-p', 'critical', '--re-sort-sync'],
      { WL_AUTO_RESORT_MAX_ROWS: '1000' },
    );
    expect(allowed.status, allowed.stderr).toBe(0);

    verify = new WorklogDatabase('AR', dbPath(tempState.tempDir), jsonlPath(tempState.tempDir), true, false);
    expect(verify.get(target!)?.sortIndex).toBe(100);
    verify.close();
  });
});
