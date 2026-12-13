/**
 * Integration tests for `wl doctor repair` (WL-0MX48CQ8F001PM09).
 *
 * Covers the item's acceptance criteria end to end through the real CLI:
 *   - report (default) and `--dry-run` report hybrid rows and change nothing;
 *   - `--apply` clears `deletedBy`/`deleteReason`, bumps `updatedAt`, and
 *     records an audit comment naming the previous attribution;
 *   - the heal is idempotent (a second `--apply` heals nothing);
 *   - `status === 'deleted'` tombstones are never touched;
 *   - a previously-un-updatable hybrid row accepts `wl update` after `--apply`
 *     and `wl show --json` reports an empty attribution.
 *
 * `performSync` is mocked so auto-sync cannot fire a real git round-trip;
 * database mutations are exercised for real against a temp worklog.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { runInProcess } from './cli-inproc.js';
import { IN_REVIEW_AC_SECTION } from '../helpers/acceptance-criteria-fixture.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { getPackageVersion } from './cli-helpers.js';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

const { performSyncMock } = vi.hoisted(() => ({
  performSyncMock: vi.fn(async () => undefined),
}));

vi.mock('../../src/commands/sync.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/commands/sync.js')>();
  return {
    ...actual,
    performSync: performSyncMock,
  };
});

let tempDir: string;
let worklogDir: string;
let titleCounter = 0;

beforeEach(() => {
  tempDir = createTempDir();
  process.chdir(tempDir);

  childProcess.execSync('git init', { cwd: tempDir });
  childProcess.execSync('git config user.email "repairer@example.com"', { cwd: tempDir });
  childProcess.execSync('git config user.name "Repairer"', { cwd: tempDir });
  fs.writeFileSync(path.join(tempDir, 'README.md'), '# Doctor Repair Test\n', 'utf8');
  childProcess.execSync('git add README.md', { cwd: tempDir });
  childProcess.execSync('git commit -m "initial commit"', { cwd: tempDir });

  worklogDir = path.join(tempDir, '.worklog');
  fs.mkdirSync(worklogDir, { recursive: true });
  fs.writeFileSync(
    path.join(worklogDir, 'config.yaml'),
    [
      'projectName: RepairTest',
      'prefix: REP',
      'statuses:',
      '  - value: open',
      '    label: Open',
      '  - value: in-progress',
      '    label: In Progress',
      '  - value: blocked',
      '    label: Blocked',
      '  - value: completed',
      '    label: Completed',
      '  - value: deleted',
      '    label: Deleted',
      'stages:',
      '  - value: ""',
      '    label: Undefined',
      '  - value: idea',
      '    label: Idea',
      '  - value: plan_complete',
      '    label: Plan Complete',
      '  - value: in_progress',
      '    label: In Progress',
      '  - value: in_review',
      '    label: In Review',
      '  - value: done',
      '    label: Done',
      'statusStageCompatibility:',
      '  open: ["", idea, plan_complete, in_progress]',
      '  in-progress: [in_progress]',
      '  blocked: ["", idea, plan_complete]',
      '  completed: [in_review, done]',
      '  deleted: ["", idea, plan_complete, done]',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    path.join(worklogDir, 'initialized'),
    JSON.stringify({ version: getPackageVersion(), initializedAt: new Date().toISOString() }),
    'utf8',
  );

  performSyncMock.mockClear();
  performSyncMock.mockResolvedValue(undefined);
});

afterEach(() => {
  cleanupTempDir(tempDir);
});

/** Run a `wl` subcommand in-process and return the raw result. */
async function run(
  args: string,
  timeout = 15000,
): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
  return await runInProcess(`node src/cli.ts${args}`, timeout);
}

/** Create a work item and return its id. */
async function createItem(title?: string): Promise<string> {
  const uniqueTitle = title ?? `item-${++titleCounter}-${Date.now()}`;
  const result = await run(` --json create -t "${uniqueTitle}" --description "${IN_REVIEW_AC_SECTION}"`);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout).workItem.id;
}

/** Fetch a work item via `wl show`. */
async function getItem(id: string): Promise<any> {
  const result = await run(` --json show ${id}`);
  expect(result.exitCode).toBe(0);
  return JSON.parse(result.stdout).workItem;
}

/**
 * Make a `completed` item a hybrid row: a live status carrying a stale delete
 * attribution. `wl update` permits the delete-attribution fields (the
 * administrative override), so this reproduces the pre-existing drift.
 */
async function makeHybrid(id: string, reason = "Won't fix — operator decision."): Promise<void> {
  const state = await run(` update ${id} --status completed --stage in_review`);
  expect(state.exitCode).toBe(0);
  const attribution = await run(
    ` update ${id} --deleted-by Map --delete-reason "${reason}"`,
  );
  expect(attribution.exitCode).toBe(0);
}

describe('wl doctor repair', () => {
  it('reports a hybrid row by default without changing anything', async () => {
    const id = await createItem('Hybrid candidate');
    await makeHybrid(id);

    const result = await run(' --json doctor repair');
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout);
    expect(report.success).toBe(true);
    expect(report.dryRun).toBe(true);
    expect(report.hybridCount).toBeGreaterThanOrEqual(1);
    const row = report.rows.find((r: any) => r.id === id);
    expect(row).toBeDefined();
    expect(row.status).toBe('completed');
    expect(row.deletedBy).toBe('Map');
    expect(report.hybridIds).toContain(id);

    // Nothing was written: the row still carries its attribution.
    const unchanged = await getItem(id);
    expect(unchanged.deletedBy).toBe('Map');
    expect(unchanged.deleteReason).toBe("Won't fix — operator decision.");
  });

  it('--dry-run changes nothing either', async () => {
    const id = await createItem('Dry run candidate');
    await makeHybrid(id);

    const result = await run(' --json doctor repair --dry-run');
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout).dryRun).toBe(true);

    const unchanged = await getItem(id);
    expect(unchanged.deletedBy).toBe('Map');
  });

  it('--apply heals the row, records an audit comment and leaves deleted tombstones alone', async () => {
    const hybridId = await createItem('Hybrid to heal');
    await makeHybrid(hybridId);
    const genuineId = await createItem('Genuinely deleted');
    const del = await run(` delete ${genuineId} --deleted-by Map --no-sync`);
    expect(del.exitCode).toBe(0);

    const before = await getItem(hybridId);

    const apply = await run(
      ' --json doctor repair --apply --repaired-by tester@example.com',
    );
    expect(apply.exitCode).toBe(0);
    const result = JSON.parse(apply.stdout);
    expect(result.success).toBe(true);
    expect(result.apply).toBe(true);
    expect(result.healedCount).toBeGreaterThanOrEqual(1);
    expect(result.healedIds).toContain(hybridId);
    expect(result.hybridAfter).toBe(0);

    const healed = await getItem(hybridId);
    expect(healed.status).toBe('completed');
    expect(healed.stage).toBe('in_review');
    expect(healed.deletedBy ?? '').toBe('');
    expect(healed.deleteReason ?? '').toBe('');
    expect(Date.parse(healed.updatedAt)).toBeGreaterThan(Date.parse(before.updatedAt));

    // Audit comment names the previous attribution.
    const comments = await run(` --json comment list ${hybridId}`);
    const list = JSON.parse(comments.stdout).comments as any[];
    expect(list.some((c) => c.comment.includes('Map') && c.comment.includes('hybrid'))).toBe(true);
    expect(list.some((c) => c.author === 'tester@example.com')).toBe(true);

    // The genuine tombstone is untouched.
    const genuine = await getItem(genuineId);
    expect(genuine.status).toBe('deleted');
    expect(genuine.deletedBy).toBe('Map');
  });

  it('is idempotent: a second --apply heals nothing and a report reports zero', async () => {
    const id = await createItem('Idempotent hybrid');
    await makeHybrid(id);

    const first = await run(' --json doctor repair --apply --repaired-by tester@example.com');
    expect(JSON.parse(first.stdout).healedCount).toBeGreaterThanOrEqual(1);

    const second = await run(' --json doctor repair --apply --repaired-by tester@example.com');
    const secondResult = JSON.parse(second.stdout);
    expect(secondResult.healedCount).toBe(0);
    expect(secondResult.hybridBefore).toBe(0);

    const report = await run(' --json doctor repair');
    expect(JSON.parse(report.stdout).hybridCount).toBe(0);
  });

  it('makes a previously-un-updatable hybrid row updatable again', async () => {
    const id = await createItem('Locked hybrid');
    await makeHybrid(id);

    // The hybrid row is soft-deleted to every write path: `wl update` refuses.
    const refused = await run(` update ${id} --title "should be refused"`);
    expect(refused.exitCode).not.toBe(0);
    expect(`${refused.stdout}${refused.stderr}`).toContain('soft-deleted');

    // Heal it.
    const apply = await run(' --json doctor repair --apply --repaired-by tester@example.com');
    expect(apply.exitCode).toBe(0);

    // `wl show --json` reports an empty attribution.
    const healed = await getItem(id);
    expect(healed.deletedBy ?? '').toBe('');
    expect(healed.deleteReason ?? '').toBe('');

    // `wl update` now accepts a normal field mutation.
    const updated = await run(` update ${id} --title "now updatable"`);
    expect(updated.exitCode).toBe(0);
    const after = await getItem(id);
    expect(after.title).toBe('now updatable');
  });
});
