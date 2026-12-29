/**
 * Central store-sandbox choke point — behaviour and fail-loud diagnostics
 * (WL-0MXRPB8QK000WMKX, parent epic WL-0MXQU2IW5000PCSD).
 *
 * Covers the implementation half of the fixture-sandbox contract:
 *
 *  - `runCliProcess()` / `rewriteCliCommandToBundle()` (spawn path) and
 *    `runInProcess()` (in-process path, including `execAsync()`) establish an
 *    explicit store sandbox by default;
 *  - an invocation whose cwd/args would escape its declared sandbox — notably
 *    the managed-worktree stub → main-checkout-store rule — fails loudly with
 *    a diagnostic naming the resolved store path and fixture/call site, and
 *    never mutates the would-be target;
 *  - the enclosing repository's real `.worklog` is refused even when passed
 *    explicitly;
 *  - the in-process `setWorklogDirOverride()` is reset after every run.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  CLI_STORE_SANDBOX_DEFAULT,
  rewriteCliCommandToBundle,
  runCliProcess,
} from './cli-bundle.js';
import { INPROC_STORE_SANDBOX_DEFAULT } from './cli-inproc.js';
import {
  execAsync,
  cliPath,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import {
  CHECKOUT_ROOT,
  isProtectedStore,
  protectedWorklogStores,
  resolveStoreSandbox,
} from './store-sandbox.js';
import { getWorklogDirOverride } from '../../src/worklog-paths.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

interface ManagedWorktreeFixture {
  /** Enclosing temp "main checkout" project root. */
  projectRoot: string;
  /** Its genuine `.worklog` store (holds `initialized` + config). */
  mainWorklogDir: string;
  /** Managed worktree root with a stub `.worklog/config.yaml` only. */
  worktreeRoot: string;
}

/**
 * Build a temp repository with a genuine main store and a managed-worktree
 * stub whose cwd would resolve the main store by the one-store-per-repo rule.
 */
function makeManagedWorktreeFixture(tempDirs: string[]): ManagedWorktreeFixture {
  const root = createTempDir();
  tempDirs.push(root);
  const projectRoot = path.join(root, 'repo');
  writeConfig(projectRoot, 'Sandbox Fixture', 'SBX');
  writeInitSemaphore(projectRoot);
  const worktreeRoot = path.join(
    projectRoot,
    '.worklog',
    'worktrees',
    'wl-SBX-fixture',
  );
  writeConfig(worktreeRoot, 'Sandbox Fixture', 'SBX');
  const mainWorklogDir = path.join(projectRoot, '.worklog');
  expect(fs.existsSync(path.join(mainWorklogDir, 'initialized'))).toBe(true);
  expect(fs.existsSync(path.join(worktreeRoot, '.worklog', 'initialized'))).toBe(false);
  return { projectRoot, mainWorklogDir, worktreeRoot };
}

/** Standard non-interactive init argv tokens. */
const INIT_ARGS = [
  '--json',
  'init',
  '--project-name',
  'Sandbox Project',
  '--prefix',
  'SBX',
  '--auto-export',
  'no',
  '--auto-sync',
  'no',
  '--workflow-inline',
  'no',
  '--agents-template',
  'skip',
  '--stats-plugin-overwrite',
  'no',
];

describe('central CLI store sandbox choke point (WL-0MXRPB8QK000WMKX)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      cleanupTempDir(tempDirs.pop() as string);
    }
  });

  function makeTempDir(): string {
    const dir = createTempDir();
    tempDirs.push(dir);
    return dir;
  }

  it('declares the central default-sandbox contract on both harness paths', () => {
    expect(CLI_STORE_SANDBOX_DEFAULT).toBe(true);
    expect(INPROC_STORE_SANDBOX_DEFAULT).toBe(true);
  });

  it('assigns a sandboxed temporary store when runCliProcess has no cwd and no --worklog-dir', () => {
    const decision = resolveStoreSandbox({
      args: ['--json', 'list'],
      cwd: CHECKOUT_ROOT,
      cwdIsExplicit: false,
      fixture: 'tests/cli/cli-store-sandbox.test.ts:1',
    });
    expect(decision.ok).toBe(true);
    expect(decision.inject).toBe(true);
    expect(decision.worklogDir).toBeDefined();
    expect(path.isAbsolute(decision.worklogDir as string)).toBe(true);
    expect(path.basename(decision.worklogDir as string)).toBe('.worklog');
    expect(isProtectedStore(decision.worklogDir as string)).toBe(false);
    expect(
      path.relative(CHECKOUT_ROOT, decision.worklogDir as string).startsWith('..'),
    ).toBe(true);
  });

  it('honours a declared worklogDir option and an explicit --worklog-dir flag', () => {
    const fixtureDir = makeTempDir();
    const explicitStore = path.join(fixtureDir, 'custom-store');
    const fromOption = resolveStoreSandbox({
      args: ['--json', 'list'],
      cwd: fixtureDir,
      worklogDir: explicitStore,
      fixture: 'tests/cli/cli-store-sandbox.test.ts:2',
    });
    expect(fromOption.ok).toBe(true);
    expect(fromOption.inject).toBe(true);
    expect(fromOption.worklogDir).toBe(path.resolve(explicitStore));

    const fromArgv = resolveStoreSandbox({
      args: ['--json', '--worklog-dir', explicitStore, 'list'],
      cwd: fixtureDir,
      fixture: 'tests/cli/cli-store-sandbox.test.ts:3',
    });
    expect(fromArgv.ok).toBe(true);
    expect(fromArgv.inject).toBe(false);
    expect(fromArgv.worklogDir).toBe(path.resolve(explicitStore));
  });

  it('runCliProcess initialises a fixture cwd with no store inside that cwd', () => {
    const fixtureDir = makeTempDir();
    const res = runCliProcess(INIT_ARGS, { cwd: fixtureDir, timeout: 60000 });
    expect(res.status, `init failed: ${res.stderr}`).toBe(0);
    expect(fs.existsSync(path.join(fixtureDir, '.worklog', 'worklog.db'))).toBe(true);
    expect(fs.existsSync(path.join(fixtureDir, '.worklog', 'config.yaml'))).toBe(true);
  });

  it('runCliProcess refuses an explicit managed-worktree cwd with a fail-loud diagnostic', () => {
    const fixture = makeManagedWorktreeFixture(tempDirs);
    const before = fs.readdirSync(fixture.mainWorklogDir).sort();

    const res = runCliProcess(
      ['--json', 'list'],
      { cwd: fixture.worktreeRoot, timeout: 60000 },
    );

    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain('[cli-store-sandbox]');
    expect(res.stderr).toContain(path.resolve(fixture.mainWorklogDir));
    expect(res.stderr).toContain('cli-store-sandbox.test.ts:');
    expect(res.stderr).toContain('--worklog-dir');
    // The enclosing store is not touched at all.
    expect(fs.readdirSync(fixture.mainWorklogDir).sort()).toEqual(before);
    expect(fs.existsSync(path.join(fixture.mainWorklogDir, 'worklog.db'))).toBe(false);
  });

  it('execAsync in-process routing refuses an explicit managed-worktree cwd loudly', async () => {
    const fixture = makeManagedWorktreeFixture(tempDirs);
    const before = fs.readdirSync(fixture.mainWorklogDir).sort();

    let caught: any;
    try {
      await execAsync(`tsx ${cliPath} --json list`, {
        cwd: fixture.worktreeRoot,
        timeout: 45000,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught, 'the worktree escape must fail loudly').toBeDefined();
    const diagnostic = `${caught.stderr ?? ''}\n${caught.message ?? ''}`;
    expect(diagnostic).toContain('[cli-store-sandbox]');
    expect(diagnostic).toContain(path.resolve(fixture.mainWorklogDir));
    expect(diagnostic).toContain('cli-store-sandbox.test.ts:');
    expect(fs.readdirSync(fixture.mainWorklogDir).sort()).toEqual(before);
    expect(fs.existsSync(path.join(fixture.mainWorklogDir, 'worklog.db'))).toBe(false);
  });

  it('execAsync in-process routing pins a safe fixture cwd to its store and resets the override', async () => {
    const fixtureDir = makeTempDir();
    writeConfig(fixtureDir, 'In-process Sandbox', 'IPS');
    writeInitSemaphore(fixtureDir);
    const overrideBefore = getWorklogDirOverride();

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "Sandboxed in-process item" --no-re-sort`,
      { cwd: fixtureDir, timeout: 45000 },
    );
    const created = JSON.parse(stdout) as { workItem: { id: string } };
    expect(created.workItem.id.startsWith('IPS-')).toBe(true);
    expect(fs.existsSync(path.join(fixtureDir, '.worklog', 'worklog.db'))).toBe(true);
    expect(getWorklogDirOverride()).toBe(overrideBefore);
  });

  it('execAsync in-process routing without cwd uses the fixture cwd store', async () => {
    const fixtureDir = makeTempDir();
    writeConfig(fixtureDir, 'Implicit Cwd Sandbox', 'ICS');
    writeInitSemaphore(fixtureDir);
    const originalCwd = process.cwd();
    const overrideBefore = getWorklogDirOverride();
    process.chdir(fixtureDir);
    try {
      const { stdout } = await execAsync(
        `tsx ${cliPath} --json create -t "Implicit cwd item" --no-re-sort`,
        { timeout: 45000 },
      );
      const created = JSON.parse(stdout) as { workItem: { id: string } };
      expect(created.workItem.id.startsWith('ICS-')).toBe(true);
      expect(fs.existsSync(path.join(fixtureDir, '.worklog', 'worklog.db'))).toBe(true);
      expect(getWorklogDirOverride()).toBe(overrideBefore);
    } finally {
      process.chdir(originalCwd);
    }
  });

  it('rewriteCliCommandToBundle injects the sandbox and refuses a worktree escape', () => {
    const safeDir = makeTempDir();
    const rewritten = rewriteCliCommandToBundle(
      `tsx ${cliPath} --json list`,
      { cwd: safeDir },
    );
    expect(rewritten).toContain('--worklog-dir');
    expect(rewritten).toContain(path.join(safeDir, '.worklog'));

    const fixture = makeManagedWorktreeFixture(tempDirs);
    expect(() =>
      rewriteCliCommandToBundle(`tsx ${cliPath} --json list`, {
        cwd: fixture.worktreeRoot,
      }),
    ).toThrow(/cli-store-sandbox/);
  });

  it('refuses an explicit --worklog-dir pointing at the enclosing repository store', () => {
    const protectedStore = protectedWorklogStores().find((store) => isProtectedStore(store));
    expect(protectedStore).toBeDefined();
    const fixtureDir = makeTempDir();

    const decision = resolveStoreSandbox({
      args: ['--json', '--worklog-dir', protectedStore as string, 'list'],
      cwd: fixtureDir,
      fixture: 'tests/cli/cli-store-sandbox.test.ts:explicit',
    });
    expect(decision.ok).toBe(false);
    expect(decision.diagnostic).toContain(path.resolve(protectedStore as string));
    expect(decision.diagnostic).toContain('[cli-store-sandbox]');

    const res = runCliProcess(
      ['--json', '--worklog-dir', protectedStore as string, 'list'],
      { cwd: fixtureDir, timeout: 60000 },
    );
    expect(res.status).not.toBe(0);
    expect(res.stderr).toContain(path.resolve(protectedStore as string));
    expect(res.stderr).toContain('cli-store-sandbox.test.ts:');
  });
});
