/**
 * `wl ac delete` — removal, position compaction and unknown-id exit codes
 * (WL-0MWXJGZZB005JANC).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createOwner, addCriterion, runAcJson, runAcHuman, runAcFailing } from './ac-helpers.js';

describe('wl ac delete', () => {
  let state: { tempDir: string; originalCwd: string };
  let ownerId: string;

  beforeEach(async () => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'AC CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
    ownerId = await createOwner('AC delete owner');
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('deletes a criterion and compacts the remaining positions', async () => {
    const a = await addCriterion(ownerId, 'a');
    const b = await addCriterion(ownerId, 'b');
    const c = await addCriterion(ownerId, 'c');

    const result = await runAcJson(`delete ${b.id}`);

    expect(result).toMatchObject({
      success: true,
      deletedId: b.id,
      workItemId: ownerId,
    });
    expect(result.criteria.map((criterion: any) => [criterion.position, criterion.text])).toEqual([
      [0, 'a'],
      [1, 'c'],
    ]);

    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria.map((criterion: any) => criterion.id)).toEqual([a.id, c.id]);
  });

  it('deletes the last remaining criterion', async () => {
    const only = await addCriterion(ownerId, 'only criterion');

    const result = await runAcJson(`delete ${only.id}`);

    expect(result.criteria).toEqual([]);
    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.count).toBe(0);
  });

  it('reports an unknown criterion with a non-zero exit and leaves the store untouched', async () => {
    await addCriterion(ownerId, 'survivor');

    const failure = await runAcFailing(`delete TEST-ADOESNOTEXIST`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Acceptance criterion not found');

    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria.map((criterion: any) => criterion.text)).toEqual(['survivor']);
  });

  it('reports the deletion in human-readable form without --json', async () => {
    const criterion = await addCriterion(ownerId, 'human delete target');

    const { stdout } = await runAcHuman(`delete ${criterion.id}`);
    expect(stdout).toContain('Deleted acceptance criterion');
    expect(stdout).toContain(criterion.id);
  });
});
