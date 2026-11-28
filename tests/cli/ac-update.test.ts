/**
 * `wl ac update` — text/status/position edits, the `modified` justification
 * contract and argument failures (WL-0MWXJGZZB005JANC).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createOwner, addCriterion, runAcJson, runAcHuman, runAcFailing } from './ac-helpers.js';

describe('wl ac update', () => {
  let state: { tempDir: string; originalCwd: string };
  let ownerId: string;

  beforeEach(async () => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'AC CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
    ownerId = await createOwner('AC update owner');
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('updates the text while keeping the stored status', async () => {
    const criterion = await addCriterion(ownerId, 'original wording', '--status partial');

    const result = await runAcJson(`update ${criterion.id} --text "revised wording"`);

    expect(result.criterion).toMatchObject({
      id: criterion.id,
      workItemId: ownerId,
      text: 'revised wording',
      status: 'partial',
      originalText: null,
      modificationJustification: null,
    });
  });

  it('updates the status', async () => {
    const criterion = await addCriterion(ownerId, 'to be met');

    const result = await runAcJson(`update ${criterion.id} --status met`);

    expect(result.criterion.status).toBe('met');
  });

  it('moves a criterion to an explicit position and renumbers the set', async () => {
    const a = await addCriterion(ownerId, 'a');
    await addCriterion(ownerId, 'b');
    await addCriterion(ownerId, 'c');

    const moved = await runAcJson(`update ${a.id} --position 2`);

    expect(moved.criterion.position).toBe(2);
    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria.map((criterion: any) => criterion.text)).toEqual(['b', 'c', 'a']);
    expect(shown.criteria.map((criterion: any) => criterion.position)).toEqual([0, 1, 2]);
  });

  it('stores the original text and justification when --status modified', async () => {
    const criterion = await addCriterion(ownerId, 'old contract');

    const result = await runAcJson(
      `update ${criterion.id} --status modified --original-text "old contract" --justification "superseded by the new contract"`
    );

    expect(result.criterion).toMatchObject({
      status: 'modified',
      text: 'old contract',
      originalText: 'old contract',
      modificationJustification: 'superseded by the new contract',
    });

    const shown = await runAcJson(`show ${ownerId}`);
    expect(shown.criteria[0]).toMatchObject({
      status: 'modified',
      originalText: 'old contract',
      modificationJustification: 'superseded by the new contract',
    });
  });

  it('rejects --status modified without the original criterion text', async () => {
    const criterion = await addCriterion(ownerId, 'needs a justification');

    const failure = await runAcFailing(`update ${criterion.id} --status modified --justification "why"`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('original criterion text');
    expect(failure.stderr).toContain('--original-text');
  });

  it('rejects --status modified without the justification', async () => {
    const criterion = await addCriterion(ownerId, 'needs an original');

    const failure = await runAcFailing(`update ${criterion.id} --status modified --original-text "before"`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('justification');
    expect(failure.stderr).toContain('--justification');
  });

  it('reports an unknown criterion with a non-zero exit', async () => {
    const failure = await runAcFailing(`update TEST-ADOESNOTEXIST --text "nowhere"`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Acceptance criterion not found');
  });

  it('rejects an invalid status', async () => {
    const criterion = await addCriterion(ownerId, 'invalid status target');

    const failure = await runAcFailing(`update ${criterion.id} --status complete`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain("Invalid acceptance criterion status 'complete'");
  });

  it('rejects an invocation with no updates', async () => {
    const criterion = await addCriterion(ownerId, 'no update target');

    const failure = await runAcFailing(`update ${criterion.id}`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('No updates provided');
  });

  it('reports the updated criterion in human-readable form without --json', async () => {
    const criterion = await addCriterion(ownerId, 'human update target');

    const { stdout } = await runAcHuman(`update ${criterion.id} --status met`);
    expect(stdout).toContain('Updated acceptance criterion');
    expect(stdout).toContain('human update target');
    expect(stdout).toContain('met');
  });
});
