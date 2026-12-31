/**
 * Regression test: `wl sync` is idempotent for sortIndex-only divergence
 * (SA-0MXQ490W8005PKUJ AC1).
 *
 * A local and remote copy of the same item share `updatedAt` but carry
 * different `sortIndex` values (mechanical ordering writes never bump the
 * content timestamp). Two consecutive `wl sync` runs with no content change
 * must report `itemsUpdated: 0` and leave `updatedAt`/`activityAt` and the
 * local ordering untouched — the lexicographic tie-breaker must not churn.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawnSync } from 'child_process';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { cliInvocation } from './cli-bundle.js';
import { fixtureGitEnv } from './git-helpers.js';
import { exportToJsonl } from '../../src/jsonl.js';
import { WorklogDatabase } from '../../src/database.js';
import type { WorkItem } from '../../src/types.js';

function cliSpawn(args: string[], options: Parameters<typeof spawnSync>[2]) {
  const [command, entry] = cliInvocation();
  return spawnSync(command, [entry, ...args], options);
}

function git(cwd: string, ...args: string[]): string {
  const res = spawnSync('git', args, { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`);
  }
  return res.stdout.trim();
}

function runCli(cwd: string, ...args: string[]): { stdout: string; stderr: string; status: number } {
  const res = cliSpawn([...args], { cwd, encoding: 'utf-8', env: fixtureGitEnv() });
  return { stdout: res.stdout || '', stderr: res.stderr || '', status: res.status ?? -1 };
}

interface Setup {
  root: string;
  remote: string;
  local: string;
}

function setupProject(): Setup {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-sync-sortidx-'));
  const remote = path.join(root, 'remote.git');
  const local = path.join(root, 'local');
  git(root, 'init', '--bare', '-q', remote);
  git(root, 'init', '-q', local);
  git(local, 'config', 'user.email', 'test@example.com');
  git(local, 'config', 'user.name', 'Test User');
  git(local, 'remote', 'add', 'origin', remote);
  writeConfig(local, 'SortIndex Idempotency', 'SIX');
  writeInitSemaphore(local);
  fs.writeFileSync(path.join(local, 'README.md'), '# sync sortindex\n', 'utf8');
  git(local, 'add', '-A');
  git(local, 'commit', '-q', '-m', 'init');
  return { root, remote, local };
}

/** Publish a legacy (headerless) full snapshot to the remote data ref. */
function publishFullSnapshot(local: string, items: WorkItem[]): void {
  const dataPath = path.join(local, '.worklog', 'worklog-data.jsonl');
  fs.mkdirSync(path.dirname(dataPath), { recursive: true });
  exportToJsonl(items, [], dataPath, [], [], undefined);
  const originalBranch = git(local, 'rev-parse', '--abbrev-ref', 'HEAD');
  git(local, 'checkout', '-q', '--orphan', 'worklog-legacy-data');
  git(local, 'add', '-f', '.worklog/worklog-data.jsonl');
  git(local, 'commit', '-q', '-m', 'legacy full');
  git(local, 'push', '-f', '-q', 'origin', 'HEAD:refs/worklog/data');
  git(local, 'checkout', '-q', originalBranch);
  git(local, 'branch', '-D', '-q', 'worklog-legacy-data');
  if (fs.existsSync(dataPath)) fs.unlinkSync(dataPath);
}

function readItem(local: string, id: string): WorkItem {
  const db = new WorklogDatabase('SIX', path.join(local, '.worklog', 'worklog.db'), path.join(local, '.worklog', 'worklog-data.jsonl'), true, false);
  try {
    const item = db.get(id);
    if (!item) throw new Error(`item ${id} not found in local DB`);
    return item;
  } finally {
    db.close();
  }
}

function sync(local: string): any {
  const res = runCli(local, '--json', 'sync');
  expect(res.status, res.stderr || res.stdout).toBe(0);
  const parsed = JSON.parse(res.stdout);
  expect(parsed.success).toBe(true);
  return parsed;
}

describe('wl sync sortIndex idempotency (SA-0MXQ490W8005PKUJ)', () => {
  let s: Setup;

  beforeEach(() => {
    s = setupProject();
  });

  afterEach(() => {
    fs.rmSync(s.root, { recursive: true, force: true });
  });

  it('two consecutive syncs report 0 updated items for a same-timestamp sortIndex-only divergence', () => {
    const created = runCli(s.local, '--json', 'create', '-t', 'Divergent ordering item', '--no-re-sort');
    expect(created.status, created.stderr).toBe(0);
    const id: string = JSON.parse(created.stdout).workItem.id;

    // First sync publishes the local store (and establishes a remote baseline).
    sync(s.local);

    const before = readItem(s.local, id);
    const localSortIndex = before.sortIndex;

    // Publish a remote full snapshot with a DIFFERENT sortIndex but the SAME
    // updatedAt/activityAt — exactly the mechanical-ordering divergence two
    // clients produce when each re-sorts locally (timestamps never bump).
    const remoteCopy: WorkItem = { ...before, sortIndex: localSortIndex + 700 };
    publishFullSnapshot(s.local, [remoteCopy]);

    // Sync 1: merge must be quiet — no conflict, no rewrite, local value kept.
    const first = sync(s.local);
    expect(first.sync.summary.itemsUpdated).toBe(0);

    const afterFirst = readItem(s.local, id);
    expect(afterFirst.sortIndex).toBe(localSortIndex);
    expect(afterFirst.updatedAt).toBe(before.updatedAt);
    expect(afterFirst.activityAt).toBe(before.activityAt);

    // Sync 2: still no content change, still 0 updated items.
    const second = sync(s.local);
    expect(second.sync.summary.itemsUpdated).toBe(0);

    const afterSecond = readItem(s.local, id);
    expect(afterSecond.sortIndex).toBe(localSortIndex);
    expect(afterSecond.updatedAt).toBe(before.updatedAt);
    expect(afterSecond.activityAt).toBe(before.activityAt);
  });
});
