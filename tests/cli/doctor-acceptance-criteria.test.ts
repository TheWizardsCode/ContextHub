/**
 * Integration tests for `wl doctor acceptance-criteria`
 * (WL-0MX9I8TPS00127GV AC4).
 *
 * The report is the read-only back-fill/triage surface for items that reached
 * `in_review` before the guard existed — the population the guard cannot see
 * because it only inspects transitions. Items are seeded through the JSONL
 * import path (the way legacy data arrives), so the report is exercised
 * against items the CLI could no longer create at that stage without criteria.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { runInProcess } from './cli-inproc.js';
import { cliPath, writeConfig, writeInitSemaphore, seedWorkItems } from './cli-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

describe('doctor acceptance-criteria', () => {
  let tempDir: string;
  let originalCwd: string;

  beforeEach(() => {
    originalCwd = process.cwd();
    tempDir = createTempDir();
    writeConfig(tempDir, 'AC Doctor Project', 'TEST');
    writeInitSemaphore(tempDir);
    process.chdir(tempDir);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    cleanupTempDir(tempDir);
  });

  function seedFixture(): void {
    seedWorkItems(tempDir, [
      {
        id: 'TEST-REVIEW-GAP',
        title: 'Legacy review item',
        status: 'completed',
        stage: 'in_review',
      },
      {
        id: 'TEST-REVIEW-PROSE',
        title: 'Legacy review item with prose',
        description: '## Acceptance Criteria\n\n- Shipped and verified.',
        status: 'completed',
        stage: 'in_review',
      },
      {
        id: 'TEST-DONE-GAP',
        title: 'Legacy done item',
        status: 'completed',
        stage: 'done',
        parentId: 'TEST-REVIEW-GAP',
      },
      { id: 'TEST-OPEN', title: 'Open item', status: 'open', stage: 'idea' },
      { id: 'TEST-DELETED', title: 'Deleted item', status: 'deleted', stage: 'in_review' },
    ]);
  }

  async function wlJson(args: string): Promise<{ json: any; exitCode: number | null }> {
    const res = await runInProcess(`tsx ${cliPath} --json ${args}`);
    return { json: JSON.parse(res.stdout), exitCode: res.exitCode };
  }

  it('lists at-or-past in_review items without criteria rows, with back-fill hints', async () => {
    seedFixture();

    const { json, exitCode } = await wlJson('doctor acceptance-criteria');
    expect(exitCode).toBe(0);
    expect(json.success).toBe(true);
    expect(json.totalScanned).toBe(5);
    expect(json.missingCount).toBe(3);
    expect(json.ids).toEqual(['TEST-REVIEW-GAP', 'TEST-REVIEW-PROSE', 'TEST-DONE-GAP']);
    expect(json.backfillableCount).toBe(1);

    const prose = json.items.find((i: any) => i.id === 'TEST-REVIEW-PROSE');
    expect(prose.proseCriteriaCount).toBe(1);
    expect(prose.backfillable).toBe(true);
    expect(prose.relationship).toBe('root');

    const done = json.items.find((i: any) => i.id === 'TEST-DONE-GAP');
    expect(done.stage).toBe('done');
    expect(done.relationship).toBe('child');
    expect(done.parentId).toBe('TEST-REVIEW-GAP');
    expect(done.backfillable).toBe(false);

    // Out-of-scope items never appear.
    expect(json.ids).not.toContain('TEST-OPEN');
    expect(json.ids).not.toContain('TEST-DELETED');
  });

  it('drops an item from the report once it has a criterion row', async () => {
    seedFixture();

    const before = await wlJson('doctor acceptance-criteria');
    expect(before.json.ids).toContain('TEST-REVIEW-GAP');

    const added = await wlJson('ac add TEST-REVIEW-GAP "Criteria added during triage"');
    expect(added.exitCode).toBe(0);

    const after = await wlJson('doctor acceptance-criteria');
    expect(after.json.ids).not.toContain('TEST-REVIEW-GAP');
    expect(after.json.missingCount).toBe(2);
  });

  it('renders a human-readable report with the triage remedy', async () => {
    seedFixture();

    const res = await runInProcess(`tsx ${cliPath} doctor acceptance-criteria`);
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toContain('Doctor acceptance-criteria:');
    expect(res.stdout).toContain('TEST-REVIEW-GAP');
    expect(res.stdout).toContain('TEST-REVIEW-PROSE');
    expect(res.stdout).toContain('back-fillable');
    expect(res.stdout).toContain('wl ac add');
    expect(res.stdout).toContain('Read-only report.');
  });

  it('reports a clean result when no item is missing criteria', async () => {
    seedWorkItems(tempDir, [
      {
        id: 'TEST-CLEAN',
        title: 'Clean item',
        description: '## Acceptance Criteria\n\n- Covered.',
        status: 'completed',
        stage: 'in_review',
      },
    ]);

    // The report counts rows, not prose: add the row the item's triage would
    // have added. (The first CLI call also imports the seeded JSONL.)
    const added = await wlJson('ac add TEST-CLEAN "Covered."');
    expect(added.exitCode).toBe(0);

    const { json } = await wlJson('doctor acceptance-criteria');
    expect(json.missingCount).toBe(0);
    expect(json.items).toEqual([]);

    const human = await runInProcess(`tsx ${cliPath} doctor acceptance-criteria`);
    expect(human.stdout).toContain('No acceptance-criteria gaps found.');
  });
});
