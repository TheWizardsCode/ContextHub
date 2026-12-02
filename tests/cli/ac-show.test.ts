/**
 * `wl ac show` — ordered criteria with status, JSON shape, unknown-id exit and
 * registry/help/completion registration (WL-0MWXJGZZB005JANC).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execAsync, enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore, cliPath } from './cli-helpers.js';
import { runCliProcess } from './cli-bundle.js';
import { createOwner, addCriterion, runAcJson, runAcHuman, runAcFailing } from './ac-helpers.js';
import { BUILT_IN_COMMAND_NAMES, COMMAND_LOADERS } from '../../src/command-registry.js';

describe('wl ac show', () => {
  let state: { tempDir: string; originalCwd: string };
  let ownerId: string;

  beforeEach(async () => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'AC CLI', 'TEST');
    writeInitSemaphore(state.tempDir);
    ownerId = await createOwner('AC show owner');
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it('lists a work item criteria in document order with their status', async () => {
    await addCriterion(ownerId, 'first', '--status met');
    await addCriterion(ownerId, 'second', '--status partial');
    await addCriterion(ownerId, 'third');

    const result = await runAcJson(`show ${ownerId}`);

    expect(result).toMatchObject({ success: true, workItemId: ownerId, count: 3 });
    expect(result.criteria.map((criterion: any) => [criterion.position, criterion.text, criterion.status])).toEqual([
      [0, 'first', 'met'],
      [1, 'second', 'partial'],
      [2, 'third', 'unmet'],
    ]);
  });

  it('emits every stored criterion field in JSON mode', async () => {
    const criterion = await addCriterion(ownerId, 'contract text');

    const result = await runAcJson(`show ${ownerId}`);

    expect(result.criteria[0]).toEqual({
      id: criterion.id,
      workItemId: ownerId,
      position: 0,
      text: 'contract text',
      status: 'unmet',
      originalText: null,
      modificationJustification: null,
    });
  });

  it('returns an empty list for an item with no criteria', async () => {
    const result = await runAcJson(`show ${ownerId}`);
    expect(result).toMatchObject({ success: true, workItemId: ownerId, count: 0, criteria: [] });
  });

  it('reports an unknown work item with a non-zero exit', async () => {
    const failure = await runAcFailing(`show TEST-DOES-NOT-EXIST`);
    expect(failure.code).not.toBe(0);
    expect(failure.stderr).toContain('Work item not found');
  });

  it('renders the criteria in human-readable form without --json', async () => {
    await addCriterion(ownerId, 'human visible criterion', '--status met');

    const { stdout } = await runAcHuman(`show ${ownerId}`);
    expect(stdout).toContain(`Acceptance criteria for ${ownerId}`);
    expect(stdout).toContain('human visible criterion');
    expect(stdout).toContain('met');
  });

  it('is registered in the command registry and help group', () => {
    expect(BUILT_IN_COMMAND_NAMES).toContain('ac');
    expect(typeof COMMAND_LOADERS.ac).toBe('function');
  });

  it('appears in grouped wl --help output and lists its five subcommands', () => {
    const help = runCliProcess(['--help']);
    const issueManagement = help.stdout.slice(
      help.stdout.indexOf('Issue Management:'),
      help.stdout.indexOf('Status:')
    );
    expect(issueManagement).toMatch(/^\s+ac\s{2,}/m);
    expect(issueManagement).toMatch(/acceptance criteria/i);

    const acHelp = runCliProcess(['ac', '--help']);
    for (const subcommand of ['add', 'delete', 'update', 'show', 'search']) {
      expect(acHelp.stdout).toMatch(new RegExp(`\\b${subcommand}\\b`));
    }
  });

  it('is advertised by shell completion', async () => {
    const completion = await execAsync(`tsx ${cliPath} completion bash`);
    const allCommands = completion.stdout.match(/local all_cmds="([^"]*)"/);
    expect(allCommands).not.toBeNull();
    expect(allCommands![1].split(' ')).toContain('ac');
  });
});
