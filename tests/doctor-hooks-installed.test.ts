/**
 * Missing worklog git hooks — read-only detection (WL-0MWIGQ6P0003SVSE).
 *
 * `wl init` run before `git init` silently skips every hook installer, so a
 * repository can run without the pre-push gate. These specs pin the
 * `hooks.not-installed` probe in `src/doctor/hooks-installed-check.ts` against
 * **real git** repositories (the suite's PATH git shim is removed for this
 * file), covering the git-init-before/after order, `core.hooksPath`, a linked
 * worktree and the foreign-hook preservation rule the `--fix` path relies on.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execSync } from 'child_process';
import {
  buildHooksNotInstalledFinding,
  detectMissingWorklogHooks,
  HOOKS_NOT_INSTALLED_CHECK_ID,
  WORKLOG_MANAGED_HOOKS,
} from '../src/doctor/hooks-installed-check.js';
import {
  installCommittedHooks,
  installPostPullHooks,
  installPrePushHook,
} from '../src/commands/init.hooks.js';

const repoRoot = path.resolve(__dirname, '..');
const MOCK_BIN = path.join(repoRoot, 'tests', 'cli', 'mock-bin');
const PRE_PUSH_FIXTURE = path.join(repoRoot, 'tests', 'fixtures', 'pre-push-hook.expected.sh');

const createdDirs: string[] = [];
let originalPath: string | undefined;

/** PATH without the suite's mock-bin so fixture commands reach the real git. */
function realGitPath(base: string | undefined): string {
  return (base || '')
    .split(path.delimiter)
    .filter((p) => path.resolve(p) !== path.resolve(MOCK_BIN))
    .join(path.delimiter);
}

function git(cwd: string, command: string): string {
  return execSync(command, {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, PATH: realGitPath(process.env.PATH) },
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-hooks-check-'));
  createdDirs.push(dir);
  return dir;
}

/** A real git repository (init + one commit, so a linked worktree can be added). */
function makeGitRepo(): string {
  const dir = makeTempDir();
  git(dir, 'git init -q');
  git(dir, 'git -c user.email=test@example.com -c user.name=Test commit -q --allow-empty -m init');
  return dir;
}

beforeAll(() => {
  originalPath = process.env.PATH;
  process.env.PATH = realGitPath(originalPath);
});

afterAll(() => {
  process.env.PATH = originalPath;
});

beforeEach(() => {
  // Defensive: another test in this worker could re-inject the shim.
  process.env.PATH = realGitPath(process.env.PATH);
});

afterEach(() => {
  for (const dir of createdDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
});

describe('detectMissingWorklogHooks', () => {
  it('reports nothing outside a git work tree (no finding, no error)', () => {
    const dir = makeTempDir();
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const state = detectMissingWorklogHooks();
      expect(state.inGitWorkTree).toBe(false);
      expect(state.hasGap).toBe(false);
      expect(state.missing).toEqual([]);
      expect(state.foreign).toEqual([]);
      expect(buildHooksNotInstalledFinding(state)).toBeNull();
      expect(fs.existsSync(path.join(dir, '.git'))).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });

  it('reports every worklog-managed hook missing in a fresh git repo where wl init ran first', () => {
    const dir = makeGitRepo();
    const previous = process.cwd();
    process.chdir(dir);
    try {
      const state = detectMissingWorklogHooks();

      expect(state.inGitWorkTree).toBe(true);
      expect(state.repoRoot).toBe(fs.realpathSync(dir));
      expect(state.hooksDir).toBe(path.join(fs.realpathSync(dir), '.git', 'hooks'));
      expect(state.missing.map((h) => h.name)).toEqual([...WORKLOG_MANAGED_HOOKS]);
      expect(state.foreign).toEqual([]);

      const finding = buildHooksNotInstalledFinding(state)!;
      expect(finding).not.toBeNull();
      expect(finding.checkId).toBe(HOOKS_NOT_INSTALLED_CHECK_ID);
      expect(finding.type).toBe('hooks-not-installed');
      expect(finding.severity).toBe('warning');
      expect(finding.itemId).toBeNull();
      expect(finding.safe).toBe(false);
      for (const name of WORKLOG_MANAGED_HOOKS) {
        expect(finding.message).toContain(name);
      }
      expect(finding.message).toContain('wl doctor --fix');
    } finally {
      process.chdir(previous);
    }
  });

  it('is clean once the installers have run, and the pre-push hook matches the fixture byte-for-byte', () => {
    const dir = makeGitRepo();
    const previous = process.cwd();
    process.chdir(dir);
    try {
      expect(installPrePushHook({ silent: true }).installed).toBe(true);
      expect(installPostPullHooks({ silent: true }).installed).toBe(true);
      expect(installCommittedHooks({ silent: true }).installed).toBe(true);

      const state = detectMissingWorklogHooks();
      expect(state.missing).toEqual([]);
      expect(state.foreign).toEqual([]);
      expect(state.hasGap).toBe(false);
      expect(buildHooksNotInstalledFinding(state)).toBeNull();

      const installed = fs.readFileSync(path.join(dir, '.git', 'hooks', 'pre-push'), 'utf8');
      expect(installed).toBe(fs.readFileSync(PRE_PUSH_FIXTURE, 'utf8'));
    } finally {
      process.chdir(previous);
    }
  });

  it('never classifies a present worklog hook (even an older version) as missing or foreign', () => {
    const dir = makeGitRepo();
    const hooksDir = path.join(dir, '.git', 'hooks');
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(
      path.join(hooksDir, 'pre-push'),
      '#!/bin/sh\n# worklog:pre-push-hook:v1\n$WL sync\nexit 0\n',
    );

    const previous = process.cwd();
    process.chdir(dir);
    try {
      const state = detectMissingWorklogHooks();
      expect(state.missing.map((h) => h.name)).not.toContain('pre-push');
      expect(state.foreign.map((h) => h.name)).not.toContain('pre-push');
    } finally {
      process.chdir(previous);
    }
  });

  it('reports a pre-existing non-worklog pre-push as foreign and explains it is left alone', () => {
    const dir = makeGitRepo();
    const hooksDir = path.join(dir, '.git', 'hooks');
    const foreignContent = '#!/bin/sh\necho "my own hook"\n';
    fs.mkdirSync(hooksDir, { recursive: true });
    fs.writeFileSync(path.join(hooksDir, 'pre-push'), foreignContent);

    const previous = process.cwd();
    process.chdir(dir);
    try {
      // The installers are additive: pre-push is refused, the rest are created.
      const prePushResult = installPrePushHook({ silent: true });
      expect(prePushResult.installed).toBe(false);
      expect(prePushResult.reason).toContain('not overwriting');
      installPostPullHooks({ silent: true });
      installCommittedHooks({ silent: true });

      const state = detectMissingWorklogHooks();
      expect(state.missing).toEqual([]);
      expect(state.foreign.map((h) => h.name)).toEqual(['pre-push']);
      expect(state.foreign[0].path).toBe(path.join(hooksDir, 'pre-push'));

      const finding = buildHooksNotInstalledFinding(state)!;
      expect(finding).not.toBeNull();
      expect(finding.message).toContain('left untouched');
      expect(finding.message).toContain('pre-push');
      expect(finding.context.foreignHooks).toEqual(['pre-push']);

      // The foreign hook is byte-identical after the additive install.
      expect(fs.readFileSync(path.join(hooksDir, 'pre-push'), 'utf8')).toBe(foreignContent);
    } finally {
      process.chdir(previous);
    }
  });

  it('resolves core.hooksPath as the effective hooks directory (self-check, no double report)', () => {
    const dir = makeGitRepo();
    git(dir, 'git config core.hooksPath .githooks');

    const previous = process.cwd();
    process.chdir(dir);
    try {
      const before = detectMissingWorklogHooks();
      expect(before.hooksDir).toBe(path.join(fs.realpathSync(dir), '.githooks'));
      expect(before.missing.map((h) => h.name)).toEqual([...WORKLOG_MANAGED_HOOKS]);

      expect(installCommittedHooks({ silent: true }).installed).toBe(true);

      const after = detectMissingWorklogHooks();
      expect(after.missing).toEqual([]);
      expect(after.foreign).toEqual([]);
      expect(buildHooksNotInstalledFinding(after)).toBeNull();
    } finally {
      process.chdir(previous);
    }
  });

  it('resolves the shared hooks directory from a linked worktree via git-path hooks', () => {
    const dir = makeGitRepo();
    const worktree = path.join(dir, 'wt');
    git(dir, `git worktree add -q "${worktree}"`);

    const previous = process.cwd();
    process.chdir(worktree);
    try {
      const before = detectMissingWorklogHooks();
      // Real git resolves the common git dir's hooks from a linked worktree.
      expect(before.hooksDir).toBe(path.join(fs.realpathSync(dir), '.git', 'hooks'));
      expect(before.missing).not.toEqual([]);

      installPrePushHook({ silent: true });
      installPostPullHooks({ silent: true });
      installCommittedHooks({ silent: true });

      expect(detectMissingWorklogHooks().hasGap).toBe(false);

      // A second probe from the main checkout sees the same shared installation.
      process.chdir(dir);
      expect(detectMissingWorklogHooks().hasGap).toBe(false);
    } finally {
      process.chdir(previous);
    }
  });
});
