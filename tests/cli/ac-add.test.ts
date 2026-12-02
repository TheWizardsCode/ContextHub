/**
 * `wl ac add` — appending, explicit insertion, status and argument failures
 * (WL-0MWXJGZZB005JANC, parent WL-0MWXBHODR002ZLJG).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import {
  createOwner,
  addCriterion,
  runAcJson,
  runAcHuman,
  runAcFailing,
} from './ac-helpers.js';

describe('wl ac add', () => {
  let state: { tempDir: string; originalCwd: string };
  let ownerId: string;

  beforeEach(async () => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'AC CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
    ownerId = await createOwner('AC add owner');
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('appends at the next free position and defaults the status to unmet', async () => {
    const first = await addCriterion(ownerId, 'first criterion');
    const second = await addCriterion(ownerId, 'second criterion');

    expect(first.id).toMatch(/^TEST-A/);
    expect(first).toMatchObject({
      workItemId: ownerId,
      position: 0,
      text: 'first criterion',
      status: 'unmet',
      originalText: null,
      modificationJustification: null,
    });
    expect(second.position).toBe(1);

    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria.map((criterion: any) => [criterion.position, criterion.text])).toEqual([
      [0, 'first criterion'],
      [1, 'second criterion'],
    ]);
  });

  it('accepts an explicit --position and shifts the following criteria', async () => {
    await addCriterion(ownerId, 'a');
    await addCriterion(ownerId, 'b');
    await addCriterion(ownerId, 'c');

    const inserted = await runAcJson(
      `add ${ownerId} "inserted" --position 1 --status met`
    );

    expect(inserted.criterion).toMatchObject({ position: 1, text: 'inserted', status: 'met' });
    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria.map((criterion: any) => criterion.text)).toEqual([
      'a',
      'inserted',
      'b',
      'c',
    ]);
    expect(shown.criteria.map((criterion: any) => criterion.position)).toEqual([0, 1, 2, 3]);
  });

  it('accepts --text as an alternative to the positional text', async () => {
    const result = await runAcJson(`add ${ownerId} --text "from an option"`);
    expect(result.criterion.text).toBe('from an option');
  });

  it('rejects a missing acceptance-criterion text with a non-zero exit', async () => {
    const failure = await runAcFailing(`add ${ownerId}`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Missing acceptance criterion text');
  });

  it('rejects positional text combined with --text', async () => {
    const failure = await runAcFailing(`add ${ownerId} "positional" --text "option"`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('both positional text and --text');
  });

  it('reports an unknown work item with a non-zero exit', async () => {
    const failure = await runAcFailing(`add TEST-DOES-NOT-EXIST "orphan criterion"`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Work item not found');
  });

  it('rejects an invalid status with an explanatory message', async () => {
    const failure = await runAcFailing(`add ${ownerId} "bad status" --status done`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("Invalid acceptance criterion status 'done'");
    expect(failure.stderr).toContain('met, unmet, partial, modified');
  });

  it('rejects an invalid --position', async () => {
    const failure = await runAcFailing(`add ${ownerId} "bad position" --position nope`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('position');
  });

  it('reports the created criterion in human-readable form without --json', async () => {
    const { stdout } = await runAcHuman(`add ${ownerId} "human readable criterion"`);
    expect(stdout).toContain('Added acceptance criterion');
    expect(stdout).toContain('human readable criterion');
    expect(stdout).toContain('unmet');
  });
});
