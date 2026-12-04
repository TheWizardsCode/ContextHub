/**
 * Root `wl doctor` → `hooks.not-installed` finding and `--fix` installation
 * (WL-0MWIGQ6P0003SVSE).
 *
 * Covers the end-to-end contract through the real CLI: detection when `wl init`
 * ran before `git init` (the hooks directory lacks the worklog hooks), the
 * additive `--fix` installation that reuses the `wl init` installers, silence
 * outside a git work tree and when the hooks are already current, and the
 * preservation of a pre-existing non-worklog `pre-push` hook.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as path from 'path';
import * as fs from 'fs';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import { initRepo } from './git-helpers.js';

const HOOKS_CHECK_ID = 'hooks.not-installed';
const repoRoot = path.resolve(__dirname, '..', '..');
const PRE_PUSH_FIXTURE = path.join(repoRoot, 'tests', 'fixtures', 'pre-push-hook.expected.sh');

const MANAGED_HOOKS = ['pre-push', 'post-merge', 'post-checkout', 'post-rewrite', 'worklog-post-pull'];

function findingsOf(stdout: string): Array<Record<string, any>> {
  const parsed = JSON.parse(stdout);
  expect(Array.isArray(parsed)).toBe(true);
  return parsed;
}

function hooksFinding(stdout: string): Record<string, any> | undefined {
  return findingsOf(stdout).find((f) => f.checkId === HOOKS_CHECK_ID);
}

describe('wl doctor — hooks.not-installed', () => {
  let tempState: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'TEST');
    writeInitSemaphore(tempState.tempDir);
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  it('reports the finding naming every missing worklog hook after wl init ran before git init', async () => {
    // `wl init` ran first (config + semaphore), then the repository appeared —
    // no hook installer has ever succeeded.
    await initRepo(tempState.tempDir);

    const { stdout } = await execAsync(`tsx ${cliPath} --json doctor`);
    const finding = hooksFinding(stdout);

    expect(finding).toBeDefined();
    expect(finding!.type).toBe('hooks-not-installed');
    expect(finding!.severity).toBe('warning');
    expect(finding!.itemId).toBeNull();
    expect(finding!.proposedFix).toBeNull();
    expect(finding!.safe).toBe(false);
    for (const name of MANAGED_HOOKS) {
      expect(finding!.message).toContain(name);
    }
    expect(finding!.message).toContain('wl doctor --fix');
  });

  it('reports nothing and keeps exit code 0 outside a git work tree', async () => {
    // No `git init` here: the temp dir is not a repository.
    expect(fs.existsSync(path.join(tempState.tempDir, '.git'))).toBe(false);

    const { stdout } = await execAsync(`tsx ${cliPath} --json doctor`);
    expect(hooksFinding(stdout)).toBeUndefined();
  });

  it('installs the pre-push hook, the post-pull hooks and .githooks with --fix, then reports clean', async () => {
    await initRepo(tempState.tempDir);

    const fix = await execAsync(`tsx ${cliPath} --json doctor --fix`);
    // Nothing left to install → the finding is dropped from the refreshed set.
    expect(hooksFinding(fix.stdout)).toBeUndefined();

    const hooksDir = path.join(tempState.tempDir, '.git', 'hooks');
    for (const name of MANAGED_HOOKS) {
      expect(fs.existsSync(path.join(hooksDir, name)), `${name} not installed`).toBe(true);
    }
    // The installed pre-push hook is the canonical template byte-for-byte.
    expect(fs.readFileSync(path.join(hooksDir, 'pre-push'), 'utf8')).toBe(
      fs.readFileSync(PRE_PUSH_FIXTURE, 'utf8'),
    );

    // The committed `.githooks/` tree is installed too (reused `wl init` installer).
    for (const name of MANAGED_HOOKS) {
      expect(fs.existsSync(path.join(tempState.tempDir, '.githooks', name))).toBe(true);
    }

    // A follow-up read-only doctor is clean.
    const followUp = await execAsync(`tsx ${cliPath} --json doctor`);
    expect(hooksFinding(followUp.stdout)).toBeUndefined();
  });

  it('reports nothing when the hooks are already installed and current', async () => {
    await initRepo(tempState.tempDir);
    await execAsync(`tsx ${cliPath} --json doctor --fix`);

    const { stdout } = await execAsync(`tsx ${cliPath} --json doctor`);
    expect(hooksFinding(stdout)).toBeUndefined();
  });

  it('never overwrites a pre-existing non-worklog pre-push hook and explains why it was left alone', async () => {
    await initRepo(tempState.tempDir);
    const hooksDir = path.join(tempState.tempDir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    const foreignContent = '#!/bin/sh\necho "my own hook"\n';
    fs.writeFileSync(path.join(hooksDir, 'pre-push'), foreignContent);

    const fix = await execAsync(`tsx ${cliPath} --json doctor --fix`);
    const finding = hooksFinding(fix.stdout);
    expect(finding).toBeDefined();
    expect(finding!.message).toContain('pre-push');
    expect(finding!.message).toContain('left untouched');
    expect(finding!.context.foreignHooks).toEqual(['pre-push']);

    // The foreign hook is byte-identical; the remaining hooks were installed.
    expect(fs.readFileSync(path.join(hooksDir, 'pre-push'), 'utf8')).toBe(foreignContent);
    for (const name of MANAGED_HOOKS.filter((n) => n !== 'pre-push')) {
      expect(fs.existsSync(path.join(hooksDir, name)), `${name} not installed`).toBe(true);
    }
  });

  it('lists the finding as a manual fix in human output', async () => {
    await initRepo(tempState.tempDir);

    const { stdout } = await execAsync(`tsx ${cliPath} doctor`);
    expect(stdout).toContain('hooks-not-installed');
    expect(stdout).toContain('pre-push');
    expect(stdout).toContain('wl doctor --fix');
  });
});
