/**
 * Host-scoped push semaphore unit contract (WL-0MXIHZJ6T003L3I3).
 *
 * The end-to-end behaviour (two stores, two processes, one remote host) lives
 * in `tests/cli/sync-push-single-flight.test.ts` and
 * `tests/cli/sync-push-deferral-safety.test.ts`. These tests pin the pure
 * pieces those scenarios rely on:
 *
 * - host-key normalisation and the "no uplink ⇒ no limit" cases (local paths,
 *   `file://`, loopback) — the work item's AC that local remotes are never
 *   limited;
 * - slot acquisition at N=1 and N=2, cross-host independence, the busy result
 *   that means "defer", and release/re-acquire;
 * - the holder diagnostic the deferral log and `--json` surface.
 *
 * `WL_CACHE_DIR` is redirected to a temp directory so the suite never touches
 * the operator's real lock directory.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import {
  acquirePushSlot,
  formatPushSlotHolder,
  pushSlotLockPath,
  releasePushSlot,
  remoteHostKey,
} from '../../src/sync/push-semaphore.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

describe('remoteHostKey', () => {
  it('normalises every remote URL form git supports to the host', () => {
    expect(remoteHostKey('git@github.com:SorraTheOrc/ContextHub.git')).toBe('github.com');
    expect(remoteHostKey('ssh://git@example.com:2222/owner/repo.git')).toBe('example.com');
    expect(remoteHostKey('ssh://example.com/owner/repo')).toBe('example.com');
    expect(remoteHostKey('git+ssh://git@example.com/owner/repo')).toBe('example.com');
    expect(remoteHostKey('https://github.com/owner/repo.git')).toBe('github.com');
    expect(remoteHostKey('http://example.com/owner/repo')).toBe('example.com');
    expect(remoteHostKey('git://example.com/owner/repo')).toBe('example.com');
  });

  it('lower-cases the host so one host always keys the same slot', () => {
    expect(remoteHostKey('git@GitHub.COM:owner/repo.git')).toBe('github.com');
    expect(remoteHostKey('HTTPS://GitHub.COM/owner/repo')).toBe('github.com');
  });

  it('returns null for local remotes (no uplink to contend for)', () => {
    expect(remoteHostKey('/srv/git/repo.git')).toBeNull();
    expect(remoteHostKey('../remote.git')).toBeNull();
    expect(remoteHostKey('file:///srv/git/repo.git')).toBeNull();
    expect(remoteHostKey('C:\\repos\\remote.git')).toBeNull();
    expect(remoteHostKey('C:/repos/remote.git')).toBeNull();
    expect(remoteHostKey('')).toBeNull();
    expect(remoteHostKey(undefined)).toBeNull();
    expect(remoteHostKey(null)).toBeNull();
  });

  it('returns null for loopback hosts (still this machine)', () => {
    expect(remoteHostKey('ssh://localhost/srv/repo.git')).toBeNull();
    expect(remoteHostKey('git@localhost:owner/repo.git')).toBeNull();
    expect(remoteHostKey('https://127.0.0.1/owner/repo')).toBeNull();
    expect(remoteHostKey('ssh://[::1]/srv/repo.git')).toBeNull();
  });
});

describe('push slot acquisition', () => {
  const HOST_A = 'push-host-a.invalid';
  const HOST_B = 'push-host-b.invalid';
  let cacheDir: string;
  let savedCacheDir: string | undefined;

  beforeEach(() => {
    cacheDir = createTempDir();
    savedCacheDir = process.env.WL_CACHE_DIR;
    process.env.WL_CACHE_DIR = cacheDir;
  });

  afterEach(() => {
    if (savedCacheDir === undefined) delete process.env.WL_CACHE_DIR;
    else process.env.WL_CACHE_DIR = savedCacheDir;
    cleanupTempDir(cacheDir);
  });

  it('lives under the shared cache dir, keyed by host (store-independent)', () => {
    expect(pushSlotLockPath(HOST_A)).toBe(path.join(cacheDir, 'locks', `push-${HOST_A}.lock`));
    expect(pushSlotLockPath(HOST_A, 1, 2)).toBe(
      path.join(cacheDir, 'locks', `push-${HOST_A}.slot-1.lock`),
    );
  });

  it('N=1: a second acquisition of the same host reports the holder instead of overlapping', () => {
    const first = acquirePushSlot(HOST_A, 1);
    expect(first.acquired).toBe(true);

    const second = acquirePushSlot(HOST_A, 1);
    expect(second.acquired).toBe(false);
    expect(second.host).toBe(HOST_A);
    expect(second.lockPath).toBe(first.lockPath);
    expect(second.holder?.pid).toBe(process.pid);
    expect(formatPushSlotHolder(second.holder)).toContain(String(process.pid));

    releasePushSlot(first);
    const third = acquirePushSlot(HOST_A, 1);
    expect(third.acquired).toBe(true);
    releasePushSlot(third);
  });

  it('releases the lock file so no stale lock is left behind', () => {
    const slot = acquirePushSlot(HOST_A, 1);
    expect(fs.existsSync(slot.lockPath)).toBe(true);
    releasePushSlot(slot);
    expect(fs.existsSync(slot.lockPath)).toBe(false);
  });

  it('different hosts never block each other', () => {
    const a = acquirePushSlot(HOST_A, 1);
    const b = acquirePushSlot(HOST_B, 1);
    expect(a.acquired).toBe(true);
    expect(b.acquired).toBe(true);
    releasePushSlot(a);
    releasePushSlot(b);
  });

  it('limit 2 admits two same-host pushes and defers the third', () => {
    const first = acquirePushSlot(HOST_A, 2);
    const second = acquirePushSlot(HOST_A, 2);
    const third = acquirePushSlot(HOST_A, 2);

    expect(first.acquired).toBe(true);
    expect(second.acquired).toBe(true);
    expect(third.acquired).toBe(false);
    expect([first.lockPath, second.lockPath]).toEqual([
      pushSlotLockPath(HOST_A, 0, 2),
      pushSlotLockPath(HOST_A, 1, 2),
    ]);

    releasePushSlot(first);
    releasePushSlot(second);
  });

  it('degrades to no limiting when the lock root is unwritable', () => {
    // A file where the `locks` directory must go makes mkdir fail; a sync must
    // publish unlimited rather than fail on a cache-dir problem.
    fs.writeFileSync(path.join(cacheDir, 'locks'), 'not a directory', 'utf-8');
    const slot = acquirePushSlot(HOST_A, 1);
    expect(slot.acquired).toBe(true);
    releasePushSlot(slot);
  });
});
