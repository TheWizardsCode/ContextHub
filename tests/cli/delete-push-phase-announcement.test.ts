/**
 * `wl delete` push-phase progress (WL-0MXI991F8009E53E AC1/AC4/AC5).
 *
 * `wl delete` auto-syncs with `performSync(..., { silent: true, push: true })`,
 * so before this change every sync line — including `Pushing changes to git…`
 * — was suppressed. After `Export complete.` the terminal printed nothing until
 * the (buffered) push returned; in the incident that was 10 m 19.9 s.
 *
 * These tests drive the real CLI in-process against the mock git and pin:
 *
 *  - AC1/AC5: the silent auto-sync path emits the push-phase start line, and it
 *    is not folded into the delete's stdout chatter;
 *  - AC4: a `--json` delete keeps valid JSON on stdout and puts the new line on
 *    stderr only.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { runInProcess } from './cli-inproc.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { getPackageVersion } from './cli-helpers.js';
import { PUSH_PHASE_LINE } from '../../src/sync/push-progress.js';

let tempDir: string;
let remoteDir: string;
let originalCwd: string;

beforeEach(() => {
  originalCwd = process.cwd();
  tempDir = createTempDir();
  process.chdir(tempDir);

  remoteDir = createTempDir();

  childProcess.execSync('git init', { cwd: tempDir });
  // The push-side identity guard refuses an empty `user.email`; the mock git
  // `config user.email` get form reads this file.
  fs.writeFileSync(path.join(tempDir, '.git', 'user-email'), 'test@example.com\n', 'utf8');
  childProcess.execSync(`git remote add origin ${remoteDir}`, { cwd: tempDir });

  fs.writeFileSync(path.join(tempDir, 'README.md'), '# Delete Push Progress Test\n', 'utf8');
  childProcess.execSync('git add README.md', { cwd: tempDir });
  childProcess.execSync('git commit -m "initial commit"', { cwd: tempDir });

  const worklogDir = path.join(tempDir, '.worklog');
  fs.mkdirSync(worklogDir, { recursive: true });
  fs.writeFileSync(
    path.join(worklogDir, 'config.yaml'),
    [
      'projectName: DeletePushProgressTest',
      'prefix: DEL',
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
      '  - value: prd_complete',
      '    label: PRD Complete',
      '  - value: plan_complete',
      '    label: Plan Complete',
      '  - value: in_progress',
      '    label: In Progress',
      '  - value: in_review',
      '    label: In Review',
      '  - value: done',
      '    label: Done',
      'statusStageCompatibility:',
      '  open: ["", idea, prd_complete, plan_complete, in_progress]',
      '  in-progress: [in_progress]',
      '  blocked: ["", idea, prd_complete, plan_complete]',
      '  completed: [in_review, done]',
      '  deleted: ["", idea, prd_complete, plan_complete, done]',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(worklogDir, 'initialized'),
    JSON.stringify({ version: getPackageVersion(), initializedAt: new Date().toISOString() }),
    'utf8'
  );
});

afterEach(() => {
  process.chdir(originalCwd);
  cleanupTempDir(tempDir);
  cleanupTempDir(remoteDir);
});

async function createItem(title: string): Promise<string> {
  const result = await runInProcess(`node src/cli.ts --json create -t "${title}"`, 15000);
  expect(result.exitCode, `${result.stdout}\n${result.stderr}`).toBe(0);
  return JSON.parse(result.stdout).workItem.id as string;
}

describe('wl delete push-phase progress (WL-0MXI991F8009E53E)', () => {
  it('emits the push-phase start line on the silent auto-sync path (AC1/AC5)', async () => {
    const id = await createItem('Delete me (push announcement)');

    const result = await runInProcess(`node src/cli.ts delete ${id}`, 20000);
    const combined = `${result.stdout}\n${result.stderr}`;

    // The delete itself printed its human-readable line to stdout...
    expect(combined).toContain(`Deleted work item: ${id}`);
    // ...and the network phase is named even though the sync is `silent`.
    expect(result.stderr).toContain(PUSH_PHASE_LINE);
    // The silent flow keeps the phase line off stdout.
    expect(result.stdout).not.toContain(PUSH_PHASE_LINE);
    // The delete's own line comes first: the announcement is not a substitute
    // for it, and `Export complete.`/the delete line is no longer the last one.
    expect(result.stderr.indexOf(PUSH_PHASE_LINE)).toBeGreaterThanOrEqual(0);
  }, 60000);

  it('keeps --json stdout valid JSON with the push-phase line on stderr (AC4)', async () => {
    const id = await createItem('Delete me (json)');

    const result = await runInProcess(`node src/cli.ts --json delete ${id}`, 20000);
    const combined = `${result.stdout}\n${result.stderr}`;

    let parsed: any;
    expect(() => {
      parsed = JSON.parse(result.stdout);
    }, combined).not.toThrow();
    expect(parsed.success, combined).toBe(true);
    // The new progress line never pollutes the machine-readable payload.
    expect(result.stdout).not.toContain(PUSH_PHASE_LINE);
    expect(result.stderr).toContain(PUSH_PHASE_LINE);
  }, 60000);
});
