/**
 * `wl show` renders the table-backed acceptance criteria
 * (WL-0MWXJH2DA007IGC2).
 *
 * Covers the three paths the work item promises:
 *   1. the human-rendered block (position order, status, modified provenance),
 *   2. the `--json` `acceptanceCriteria` rows,
 *   3. the description fallback while the prose AC section still exists.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execAsync, enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore, cliPath } from './cli-helpers.js';
import { createOwner, addCriterion, runAcJson } from './ac-helpers.js';

describe('wl show renders table acceptance criteria', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Show AC', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  /** Create an item whose description is read from a temp file. */
  async function createWithDescription(title: string, description: string): Promise<string> {
    const descriptionPath = path.join(state.tempDir, `${title.replace(/\s+/g, '-')}.md`);
    fs.writeFileSync(descriptionPath, description, 'utf-8');
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t ${JSON.stringify(title)} --description-file ${JSON.stringify(descriptionPath)}`
    );
    return JSON.parse(stdout).workItem.id;
  }

  it('renders the criteria in position order with each status', async () => {
    const id = await createOwner('Rendered AC owner');
    await addCriterion(id, 'first criterion', '--status met');
    await addCriterion(id, 'second criterion', '--status partial');
    await addCriterion(id, 'third criterion');

    const { stdout } = await execAsync(`tsx ${cliPath} show ${id}`);

    expect(stdout).toContain('## Acceptance Criteria');
    const first = stdout.indexOf('1. [met] first criterion');
    const second = stdout.indexOf('2. [partial] second criterion');
    const third = stdout.indexOf('3. [unmet] third criterion');
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
  });

  it('prints the original wording and the justification for modified rows', async () => {
    const id = await createOwner('Modified AC owner');
    const criterion = await addCriterion(id, 'current wording');
    await runAcJson(
      `update ${criterion.id} --status modified --original-text "original wording" --justification "reworded for clarity"`
    );

    const { stdout } = await execAsync(`tsx ${cliPath} show ${id}`);

    expect(stdout).toContain('1. [modified] current wording');
    expect(stdout).toContain('original: original wording');
    expect(stdout).toContain('justification: reworded for clarity');
  });

  it('exposes the same criteria as structured rows in --json', async () => {
    const id = await createOwner('JSON AC owner');
    const criterion = await addCriterion(id, 'json-visible criterion', '--status met');

    const { stdout } = await execAsync(`tsx ${cliPath} --json show ${id}`);
    const result = JSON.parse(stdout);

    expect(result.success).toBe(true);
    expect(result.acceptanceCriteria).toEqual([
      {
        id: criterion.id,
        workItemId: id,
        position: 0,
        text: 'json-visible criterion',
        status: 'met',
        originalText: null,
        modificationJustification: null,
      },
    ]);
  });

  it('emits an empty array in --json for an item with no rows', async () => {
    const id = await createOwner('No AC owner');

    const { stdout } = await execAsync(`tsx ${cliPath} --json show ${id}`);
    const result = JSON.parse(stdout);

    expect(result.acceptanceCriteria).toEqual([]);
  });

  it('falls back to the description AC block when the item has no table rows', async () => {
    const description = [
      '## Problem',
      '',
      'Something is broken.',
      '',
      '## Acceptance Criteria',
      '',
      '- fallback criterion one',
      '- fallback criterion two',
    ].join('\n');
    const id = await createWithDescription('Fallback owner', description);

    const { stdout } = await execAsync(`tsx ${cliPath} show ${id}`);

    expect(stdout).toContain('## Acceptance Criteria');
    expect(stdout).toContain('- fallback criterion one');
    expect(stdout).toContain('- fallback criterion two');
  });

  it('does not duplicate the description AC block when table rows exist', async () => {
    const description = [
      '## Problem',
      '',
      'Something is broken.',
      '',
      '## Acceptance Criteria',
      '',
      '- prose criterion that should not render',
      '',
      '## Notes',
      '',
      'Trailing notes stay visible.',
    ].join('\n');
    const id = await createWithDescription('No duplicate owner', description);
    await addCriterion(id, 'table backed criterion', '--status met');

    const { stdout } = await execAsync(`tsx ${cliPath} show ${id}`);

    expect(stdout).toContain('table backed criterion');
    expect(stdout).not.toContain('prose criterion that should not render');
    // Every other description section survives the strip.
    expect(stdout).toContain('Something is broken.');
    expect(stdout).toContain('Trailing notes stay visible.');
  });
});
