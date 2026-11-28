/**
 * `wl ac search` — matching criteria with their owning item, ordering,
 * original-text matching and invalid-argument exit codes
 * (WL-0MWXJGZZB005JANC).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createOwner, addCriterion, runAcJson, runAcHuman, runAcFailing } from './ac-helpers.js';

describe('wl ac search', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'AC CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('returns matching criteria with their owning work item id and title in position order', async () => {
    const alpha = await createOwner('Alpha owner');
    const beta = await createOwner('Beta owner');
    await addCriterion(alpha, 'the shared boilerplate clause');
    await addCriterion(alpha, 'unrelated alpha clause');
    await addCriterion(beta, 'another shared boilerplate clause');

    const result = await runAcJson(`search "shared boilerplate"`);

    expect(result.success).toBe(true);
    expect(result.count).toBe(2);
    expect(
      result.criteria.map((criterion: any) => [
        criterion.workItemId,
        criterion.workItemTitle,
        criterion.position,
        criterion.text,
      ])
    ).toEqual([
      [alpha, 'Alpha owner', 0, 'the shared boilerplate clause'],
      [beta, 'Beta owner', 0, 'another shared boilerplate clause'],
    ]);
    // Search keeps the full criterion payload, so consumers can act on the id.
    expect(result.criteria[0].id).toMatch(/^TEST-A/);
    expect(result.criteria[0].status).toBe('unmet');
  });

  it('matches the preserved original text of a modified criterion', async () => {
    const owner = await createOwner('Modified owner');
    const criterion = await addCriterion(owner, 'new wording');
    await runAcJson(
      `update ${criterion.id} --status modified --original-text "legacy phrase" --justification "reworded"`
    );

    const result = await runAcJson(`search "legacy phrase"`);

    expect(result.count).toBe(1);
    expect(result.criteria[0]).toMatchObject({
      id: criterion.id,
      workItemId: owner,
      workItemTitle: 'Modified owner',
      text: 'new wording',
      originalText: 'legacy phrase',
      status: 'modified',
    });
  });

  it('treats LIKE wildcards in the query literally', async () => {
    const owner = await createOwner('Wildcard owner');
    await addCriterion(owner, '100% coverage required');

    const result = await runAcJson(`search "100%"`);
    expect(result.count).toBe(1);
    expect(result.criteria[0].text).toBe('100% coverage required');

    const noMatch = await runAcJson(`search "_"`);
    expect(noMatch.count).toBe(0);
  });

  it('returns an empty result set when nothing matches', async () => {
    const owner = await createOwner('Empty owner');
    await addCriterion(owner, 'something else');

    const result = await runAcJson(`search "absentphrase"`);

    expect(result).toMatchObject({ success: true, count: 0, criteria: [] });
  });

  it('rejects an empty search text with a non-zero exit', async () => {
    const failure = await runAcFailing(`search "   "`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Missing search text');
  });

  it('rejects a missing search text with a non-zero exit', async () => {
    const failure = await runAcFailing(`search`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Missing search text');
  });

  it('renders the matches in human-readable form without --json', async () => {
    const owner = await createOwner('Human search owner');
    await addCriterion(owner, 'findable human clause');

    const { stdout } = await runAcHuman(`search "findable human"`);

    expect(stdout).toContain('Found 1 matching acceptance criterion');
    expect(stdout).toContain(owner);
    expect(stdout).toContain('Human search owner');
    expect(stdout).toContain('findable human clause');
  });
});
