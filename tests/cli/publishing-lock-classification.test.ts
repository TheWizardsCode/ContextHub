/**
 * Two-lock classification of the remaining raw lock sites
 * (WL-0MXIHA7JQ000YV4V, parent WL-0MXI995OE0058FIY).
 *
 * Under the two-lock model a site either takes the store's **publishing**
 * lock (`<store>.jsonl.publish.lock`, the one a sync holds across its
 * fetch/pull → export → push network phases) or the **mutation** lock
 * (`<store>.jsonl.lock`, the local read-modify-write window):
 *
 *   - `wl export` — JSONL-transport writer → publishing.
 *   - `wl github push` — JSONL/remote writer → publishing.
 *   - `wl import` — destroys and replaces the DB → mutation, with a recorded
 *     reason (it must not run inside a sync's persist window).
 *
 * The rows below observe the lock paths the command actually acquires by
 * wrapping `withFileLock` (recording the path, then delegating to the real
 * implementation). That pins the classification behaviourally: a site that
 * regresses onto the wrong lock fails the row even though output is unchanged.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';

const { lockCalls } = vi.hoisted(() => ({ lockCalls: [] as string[] }));

vi.mock('../../src/file-lock.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/file-lock.js')>();
  return {
    ...actual,
    // Record every lock path acquired, then run the real lock. Delegating
    // keeps reentrancy, stale cleanup and timeout semantics intact.
    withFileLock: ((lockPath: string, fn: any, options?: any) => {
      lockCalls.push(lockPath);
      return actual.withFileLock(lockPath, fn, options);
    }) as typeof actual.withFileLock,
  };
});

import {
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
  seedWorkItems,
} from './cli-helpers.js';
import { runInProcess } from './cli-inproc.js';
import { getLockPathForJsonl, getLockPathForPublish } from '../../src/file-lock.js';

describe('two-lock classification of raw lock sites', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir);
    writeInitSemaphore(state.tempDir);
    lockCalls.length = 0;
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  function storePath(): string {
    return path.join(state.tempDir, '.worklog', 'worklog-data.jsonl');
  }

  function publishLockPath(): string {
    return getLockPathForPublish(storePath());
  }

  function mutationLockPath(): string {
    return getLockPathForJsonl(storePath());
  }

  it('wl export takes the publishing lock, never the mutation lock', async () => {
    expect(fs.existsSync(storePath())).toBe(false);

    const res = await runInProcess('node src/cli.ts --json export', 30000);
    expect(res.exitCode).toBe(0);

    expect(lockCalls).toContain(publishLockPath());
    expect(lockCalls).not.toContain(mutationLockPath());
  }, 60000);

  it('wl import keeps the mutation lock (DB replacement), never the publishing lock', async () => {
    fs.writeFileSync(storePath(), '', 'utf-8');
    lockCalls.length = 0;

    const res = await runInProcess('node src/cli.ts --json import', 30000);
    expect(res.exitCode).toBe(0);

    expect(lockCalls).toContain(mutationLockPath());
    expect(lockCalls).not.toContain(publishLockPath());
  }, 60000);

  it('wl github push takes the publishing lock, never the mutation lock', async () => {
    seedWorkItems(state.tempDir, [
      {
        id: 'WL-ONE',
        title: 'One item',
        status: 'open' as any,
        priority: 'medium' as any,
      },
    ]);
    lockCalls.length = 0;

    const res = await runInProcess(
      'node src/cli.ts --json github push --repo owner/name',
      60000,
    );
    expect(res.exitCode).toBe(0);

    expect(lockCalls).toContain(publishLockPath());
    expect(lockCalls).not.toContain(mutationLockPath());
  }, 120000);
});
