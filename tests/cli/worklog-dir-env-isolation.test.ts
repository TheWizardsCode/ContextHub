/**
 * Regression fixture for WL-0MXPCY8XU005ELFX: the test harness must not
 * leak `WL_WORKLOG_DIR` from the invoking agent session into the CLI that
 * tests/cli/cli-helpers.ts runs.
 *
 * Driven implement sessions export `WL_WORKLOG_DIR` pointing at the real
 * store. Because the CLI's precedence is flag > env > cwd
 * (src/worklog-paths.ts), a leaked variable redirects test-spawned
 * `create`/`next` away from the test's temp directory and into the real
 * store — polluting it and breaking fixtures such as
 * packages/herdr/src/implement-tier-blocked-exclusion.test.ts.
 *
 * `execAsync` must therefore scrub the variable from BOTH execution paths:
 *  1. the subprocess environment copy (shell spawns), and
 *  2. the in-process `runInProcess` path (which re-reads process.env per
 *     invocation via applyWorklogDirOverrideFromArgv),
 * restoring the caller's environment afterwards.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as path from 'path';
import { execAsync, writeConfig, writeInitSemaphore, cliPath } from './cli-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

describe('execAsync WL_WORKLOG_DIR isolation (WL-0MXPCY8XU005ELFX)', () => {
  let tempDir: string;
  let decoyDir: string;
  let originalEnv: string | undefined;

  afterEach(() => {
    if (originalEnv === undefined) delete process.env.WL_WORKLOG_DIR;
    else process.env.WL_WORKLOG_DIR = originalEnv;
    if (tempDir) cleanupTempDir(tempDir);
    if (decoyDir) cleanupTempDir(decoyDir);
  });

  function setupStores(): void {
    tempDir = createTempDir();
    decoyDir = createTempDir();
    writeConfig(tempDir, 'Fixture Project', 'TEST');
    writeInitSemaphore(tempDir);
    // The decoy mimics a real store leaked in via the environment: a fully
    // initialised worklog directory with its own prefix.
    writeConfig(decoyDir, 'Decoy Project', 'DECOY');
    writeInitSemaphore(decoyDir);
    originalEnv = process.env.WL_WORKLOG_DIR;
    process.env.WL_WORKLOG_DIR = path.join(decoyDir, '.worklog');
  }

  it('in-process CLI invocations ignore an inherited WL_WORKLOG_DIR and use the cwd store', async () => {
    setupStores();

    const { stdout } = await execAsync(
      `tsx ${cliPath} --json create -t "Isolation fixture" --no-re-sort`,
      { cwd: tempDir },
    );
    const { workItem } = JSON.parse(stdout);

    // The item must land in the temp-dir store (prefix TEST), never in the
    // decoy store the leaked environment variable points at (prefix DECOY).
    expect(workItem.id.startsWith('TEST-')).toBe(true);
    expect(workItem.id.startsWith('DECOY-')).toBe(false);

    // The caller's environment is restored after the invocation.
    expect(process.env.WL_WORKLOG_DIR).toBe(path.join(decoyDir, '.worklog'));
  });

  it('subprocess invocations do not inherit WL_WORKLOG_DIR', async () => {
    setupStores();

    // A non-local-CLI command goes through the shell spawn path; it must not
    // see the leaked variable.
    const { stdout } = await execAsync(
      `node -p 'process.env.WL_WORKLOG_DIR ?? "UNSET"'`,
    );
    expect(stdout.trim()).toBe('UNSET');

    expect(process.env.WL_WORKLOG_DIR).toBe(path.join(decoyDir, '.worklog'));
  });

  it('an explicit --worklog-dir flag still wins (sanitisation does not break the flag)', async () => {
    setupStores();

    // Flag > env > cwd: with the flag pointing at the decoy store, the item
    // is created there even though cwd is the fixture store.
    const { stdout } = await execAsync(
      `tsx ${cliPath} --json --worklog-dir ${path.join(decoyDir, '.worklog')} create -t "Flag fixture" --no-re-sort`,
      { cwd: tempDir },
    );
    const { workItem } = JSON.parse(stdout);
    expect(workItem.id.startsWith('DECOY-')).toBe(true);

    expect(process.env.WL_WORKLOG_DIR).toBe(path.join(decoyDir, '.worklog'));
  });
});