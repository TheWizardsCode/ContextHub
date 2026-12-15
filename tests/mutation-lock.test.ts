/**
 * Contract tests for the two-lock model's primitives (WL-0MXIH8TNB004QPE8,
 * parent WL-0MXI995OE0058FIY "Do not hold the store mutation lock across the
 * network push").
 *
 * Why two locks: `wl sync` used to hold the single store mutation lock for its
 * whole fetch → merge → write-back → push run, so a slow network push froze
 * every other mutating command on the machine for the push's duration
 * (RCA 2026-12-10: `push=619931.4ms` with the store unwritable). The fix gives
 * each concern its own lock (see `src/mutation-lock.ts`):
 *
 *   - **mutation lock** — `<store>.jsonl.lock` (unchanged legacy path, so an
 *     in-flight/legacy process still contends correctly). Covers the local
 *     read-modify-write and the sync's snapshot-read → merge → persist window.
 *   - **publishing lock** — `<store>.jsonl.publish.lock` (additive). Serialises
 *     the network/publish phases (fetch/pull, export, push) between syncs and
 *     never against an ordinary mutation.
 *
 * One global acquisition order — **publishing before mutation, never the
 * reverse** — keeps the two-lock scheme deadlock-free. This file pins that
 * rule at the helper level (parent AC5), so no future auto-syncing command can
 * reintroduce the "whole action inside the mutation lock" shape silently.
 *
 * ## Test-first ordering and activation gate
 *
 * This suite is the test-first half of the split: it defines the contract the
 * implementation child (WL-0MXIH9I7B002GJN0) must satisfy. Until that child
 * lands, `getLockPathForPublish`, `withStorePublishLock` and `LockOrderError`
 * do not exist, so the publish-lock rows below are collected and **skipped**
 * (`describe.skip` / `it.skip` behind `PUBLISH_LOCK_PRIMITIVES_READY`). They
 * activate automatically the moment the exports exist — the gate is a runtime
 * probe of the module surface, never an env switch, so a landed
 * implementation cannot leave them dormant by accident.
 *
 * The suite is deliberately **not** committed red: `dev` must never carry a
 * failing suite (a red-phase commit previously polluted the tree and needed a
 * critical test-failure item, WL-0MSWJBBHT002IA6Z). The rows that can prove
 * something today — the legacy mutation-lock path invariant — run live.
 *
 * ## Pinned contract (what WL-0MXIH9I7B002GJN0 must implement)
 *
 * - `getLockPathForPublish(jsonlPath): string` → `${jsonlPath}.publish.lock`;
 *   pure (no filesystem side effect), stable for relative and absolute paths.
 * - `withStorePublishLock(dataPath, fn, options?)` → `withFileLock` over that
 *   path, forwarding `skipIfLocked` / `timeout` / `maxLockAge` unchanged.
 * - `LockOrderError` — exported, catchable error class whose `name` is
 *   `'LockOrderError'` and whose message names **both** lock files and the
 *   publishing-before-mutation rule.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as fileLockModule from '../src/file-lock.js';
import * as mutationLockModule from '../src/mutation-lock.js';
import {
  withFileLock,
  isFileLockHeld,
  getLockPathForJsonl,
  LockBusyError,
  _resetLockState,
} from '../src/file-lock.js';
import type { FileLockOptions } from '../src/file-lock.js';
import { withStoreMutationLock } from '../src/mutation-lock.js';
import { createTempDir, cleanupTempDir } from './test-utils.js';

// ---------------------------------------------------------------------------
// Publish-lock API probe (added by WL-0MXIH9I7B002GJN0)
// ---------------------------------------------------------------------------

type PublishLockApi = {
  withStorePublishLock?: <T>(dataPath: string, fn: () => T, options?: FileLockOptions) => T;
  LockOrderError?: new (message: string) => Error;
};

const publishLockApi = mutationLockModule as unknown as PublishLockApi;
const fileLockApi = fileLockModule as unknown as {
  getLockPathForPublish?: (jsonlPath: string) => string;
};

/**
 * The publish-lock rows run only once the primitive exists. `true` ⇒ the row
 * below is a live test; `false` ⇒ it is reported as skipped.
 */
const PUBLISH_LOCK_PRIMITIVES_READY =
  typeof publishLockApi.withStorePublishLock === 'function'
  && typeof fileLockApi.getLockPathForPublish === 'function'
  && typeof publishLockApi.LockOrderError === 'function';

const publishLock = publishLockApi.withStorePublishLock as <T>(
  dataPath: string,
  fn: () => T,
  options?: FileLockOptions,
) => T;
const LockOrderError = publishLockApi.LockOrderError as new (message: string) => Error;
const getLockPathForPublish = fileLockApi.getLockPathForPublish as (jsonlPath: string) => string;

const describeWhenPublishPrimitivesExist = PUBLISH_LOCK_PRIMITIVES_READY ? describe : describe.skip;
const itWhenPublishPrimitivesExist = PUBLISH_LOCK_PRIMITIVES_READY ? it : it.skip;

/**
 * Assert the AC5 "loud failure": the named, catchable ordering error naming
 * both lock files and the rule it breaks.
 */
function expectLockOrderError(err: unknown, dataPath: string): void {
  expect(err).toBeInstanceOf(LockOrderError);
  const error = err as Error;
  expect(error.name).toBe('LockOrderError');

  // Both lock files are named, so the operator can see which pair collided.
  expect(error.message).toContain(getLockPathForPublish(dataPath));
  expect(error.message).toContain(getLockPathForJsonl(dataPath));

  // The rule is stated: publishing before mutation.
  expect(error.message).toMatch(/publishing/i);
  expect(error.message).toMatch(/before/i);
  expect(error.message).toMatch(/mutation/i);
}

describe('mutation-lock', () => {
  let tempDir: string;
  let dataPath: string;

  beforeEach(() => {
    tempDir = createTempDir();
    dataPath = path.join(tempDir, 'worklog-data.jsonl');
  });

  afterEach(() => {
    _resetLockState();
    cleanupTempDir(tempDir);
  });

  // -------------------------------------------------------------------------
  // Invariants that hold today and must survive the split
  // -------------------------------------------------------------------------

  describe('legacy mutation lock (must stay unchanged by the split)', () => {
    it('keeps the mutation lock on the legacy getLockPathForJsonl path', () => {
      // Constraint from the parent item: the publishing lock is *additive*, so
      // an older `wl` process still contends on the same mutation-lock file.
      const legacyLockPath = getLockPathForJsonl(dataPath);

      withStoreMutationLock(dataPath, () => {
        expect(isFileLockHeld(legacyLockPath)).toBe(true);
        expect(fs.existsSync(legacyLockPath)).toBe(true);
      });

      expect(isFileLockHeld(legacyLockPath)).toBe(false);
      expect(fs.existsSync(legacyLockPath)).toBe(false);
    });

    it('is reentrant per process, so a mutation that triggers a sync does not deadlock', () => {
      const legacyLockPath = getLockPathForJsonl(dataPath);

      const result = withStoreMutationLock(dataPath, () =>
        withStoreMutationLock(dataPath, () => {
          expect(isFileLockHeld(legacyLockPath)).toBe(true);
          return 'inner';
        }),
      );

      expect(result).toBe('inner');
      expect(fs.existsSync(legacyLockPath)).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // getLockPathForPublish — path derivation contract
  // -------------------------------------------------------------------------

  describeWhenPublishPrimitivesExist('getLockPathForPublish', () => {
    it('derives <jsonl>.publish.lock, distinct from the mutation lock path', () => {
      const publishLockPath = getLockPathForPublish(dataPath);

      expect(publishLockPath).toBe(`${dataPath}.publish.lock`);
      expect(publishLockPath).not.toBe(getLockPathForJsonl(dataPath));
    });

    it('is stable (idempotent) for relative and absolute store paths', () => {
      expect(getLockPathForPublish('data.jsonl')).toBe('data.jsonl.publish.lock');
      expect(getLockPathForPublish('/abs/store/data.jsonl')).toBe('/abs/store/data.jsonl.publish.lock');

      // Pure derivation: repeated calls agree and no file/dir is created.
      expect(getLockPathForPublish(dataPath)).toBe(getLockPathForPublish(dataPath));
      expect(fs.existsSync(getLockPathForPublish(dataPath))).toBe(false);
    });
  });

  // -------------------------------------------------------------------------
  // withStorePublishLock — withFileLock semantics over the publishing path
  // -------------------------------------------------------------------------

  describeWhenPublishPrimitivesExist('withStorePublishLock', () => {
    it('holds the publishing lock file for the duration of fn and releases it after', () => {
      const publishLockPath = getLockPathForPublish(dataPath);

      const result = publishLock(dataPath, () => {
        expect(isFileLockHeld(publishLockPath)).toBe(true);
        expect(fs.existsSync(publishLockPath)).toBe(true);
        return 'published';
      });

      expect(result).toBe('published');
      expect(isFileLockHeld(publishLockPath)).toBe(false);
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('creates the lock directory when the store directory does not exist yet', () => {
      const nestedDataPath = path.join(tempDir, 'nested', 'store', 'worklog-data.jsonl');
      const publishLockPath = getLockPathForPublish(nestedDataPath);

      expect(fs.existsSync(path.dirname(publishLockPath))).toBe(false);

      publishLock(nestedDataPath, () => {
        expect(fs.existsSync(path.dirname(publishLockPath))).toBe(true);
        expect(fs.existsSync(publishLockPath)).toBe(true);
      });
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('returns the callback value and supports async callbacks', async () => {
      const publishLockPath = getLockPathForPublish(dataPath);

      expect(publishLock(dataPath, () => 42)).toBe(42);
      await expect(publishLock(dataPath, async () => 'async-value')).resolves.toBe('async-value');

      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('is reentrant per process and removes the lock file only after the outermost call', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      const observed: boolean[] = [];

      const result = publishLock(dataPath, () => {
        observed.push(fs.existsSync(publishLockPath));
        const inner = publishLock(dataPath, () => {
          observed.push(fs.existsSync(publishLockPath));
          return 'inner';
        });
        expect(inner).toBe('inner');
        // The nested call must not have released the outer acquisition.
        expect(fs.existsSync(publishLockPath)).toBe(true);
        return 'outer';
      });

      expect(result).toBe('outer');
      expect(observed).toEqual([true, true]);
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('releases the publish lock when the callback throws', () => {
      const publishLockPath = getLockPathForPublish(dataPath);

      expect(() => publishLock(dataPath, () => {
        throw new Error('publish boom');
      })).toThrow('publish boom');

      expect(isFileLockHeld(publishLockPath)).toBe(false);
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('releases the publish lock when an async callback rejects', async () => {
      const publishLockPath = getLockPathForPublish(dataPath);

      await expect(publishLock(dataPath, async () => {
        throw new Error('publish async boom');
      })).rejects.toThrow('publish async boom');

      expect(isFileLockHeld(publishLockPath)).toBe(false);
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('honours skipIfLocked: a publishing sync already running means skip (--if-idle)', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      fs.mkdirSync(path.dirname(publishLockPath), { recursive: true });
      // Live same-host holder that this process does not own in-process.
      fs.writeFileSync(publishLockPath, JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAt: new Date().toISOString(),
      }));

      const started = Date.now();
      expect(() => publishLock(dataPath, () => 'should not run', {
        skipIfLocked: true,
        timeout: 30_000,
      })).toThrow(LockBusyError);
      // Fail fast — never queue behind the holder for the full timeout.
      expect(Date.now() - started).toBeLessThan(1000);
    });

    it('honours timeout while the publishing lock is held elsewhere', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      fs.mkdirSync(path.dirname(publishLockPath), { recursive: true });
      fs.writeFileSync(publishLockPath, JSON.stringify({
        pid: process.pid,
        hostname: os.hostname(),
        acquiredAt: new Date().toISOString(),
      }));

      const started = Date.now();
      expect(() => publishLock(dataPath, () => 'should not run', { timeout: 150 }))
        .toThrow(/Failed to acquire file lock/);
      expect(Date.now() - started).toBeLessThan(5000);
    });

    it('honours maxLockAge for a foreign-host publishing lock', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      fs.mkdirSync(path.dirname(publishLockPath), { recursive: true });
      // A foreign host's PID cannot be checked, so age is the only staleness
      // signal — exactly the withFileLock contract.
      fs.writeFileSync(publishLockPath, JSON.stringify({
        pid: 4242,
        hostname: 'wl-contract-test-foreign-host',
        acquiredAt: new Date(Date.now() - 2000).toISOString(),
      }));

      const result = publishLock(dataPath, () => 'acquired', { maxLockAge: 1000, timeout: 5000 });

      expect(result).toBe('acquired');
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('does not take the mutation lock, so ordinary mutations never wait on it', () => {
      publishLock(dataPath, () => {
        expect(isFileLockHeld(getLockPathForJsonl(dataPath))).toBe(false);
        expect(fs.existsSync(getLockPathForJsonl(dataPath))).toBe(false);
      });
    });
  });

  // -------------------------------------------------------------------------
  // Ordering guard (parent AC5)
  // -------------------------------------------------------------------------

  describeWhenPublishPrimitivesExist('ordering guard (publishing before mutation)', () => {
    it('refuses to acquire the publishing lock while the mutation lock is held in-process', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      const mutationLockPath = getLockPathForJsonl(dataPath);
      let callbackRan = false;
      let thrown: unknown;

      withStoreMutationLock(dataPath, () => {
        try {
          publishLock(dataPath, () => {
            callbackRan = true;
          });
        } catch (err) {
          thrown = err;
        }

        // The refusal must not release (or otherwise disturb) the mutation
        // lock the caller still owns.
        expect(isFileLockHeld(mutationLockPath)).toBe(true);
        expect(fs.existsSync(mutationLockPath)).toBe(true);
      });

      expect(callbackRan).toBe(false);
      expect(thrown).toBeDefined();
      expectLockOrderError(thrown, dataPath);

      // Raised before any lock file is created: the guard runs ahead of the
      // filesystem, so a reversed acquisition leaves no publishing lock behind
      // for the next process to reap.
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('allows the permitted publishing → mutation nesting', () => {
      const publishLockPath = getLockPathForPublish(dataPath);
      const mutationLockPath = getLockPathForJsonl(dataPath);
      const observed: Array<[boolean, boolean]> = [];

      const result = publishLock(dataPath, () => withStoreMutationLock(dataPath, () => {
        observed.push([
          isFileLockHeld(publishLockPath),
          isFileLockHeld(mutationLockPath),
        ]);
        return 'nested';
      }));

      expect(result).toBe('nested');
      expect(observed).toEqual([[true, true]]);

      // Both released on the way out.
      expect(fs.existsSync(publishLockPath)).toBe(false);
      expect(fs.existsSync(mutationLockPath)).toBe(false);
    });

    it('is enforced by the store helper, not by the file lock (raw withFileLock is unguarded)', () => {
      // Pins *where* the rule lives: any code that needs the publishing lock
      // must go through `withStorePublishLock`. `withFileLock` stays a plain
      // advisory mutex, so the guard cannot be lost to a refactor of the lock
      // primitive itself.
      const publishLockPath = getLockPathForPublish(dataPath);

      const raw = withStoreMutationLock(dataPath, () =>
        withFileLock(publishLockPath, () => 'raw-acquired', { timeout: 1000 }),
      );

      expect(raw).toBe('raw-acquired');
      expect(fs.existsSync(publishLockPath)).toBe(false);
    });

    it('ignores a mutation lock held by another process (the guard is in-process only)', () => {
      // `isFileLockHeld` is a process-local view: a peer process's mutation
      // lock must never make publishing acquisition fail, or ordinary work in
      // another session would block a sync.
      const mutationLockPath = getLockPathForJsonl(dataPath);
      fs.mkdirSync(path.dirname(mutationLockPath), { recursive: true });
      fs.writeFileSync(mutationLockPath, JSON.stringify({
        pid: 4242,
        hostname: 'wl-contract-test-other-host',
        acquiredAt: new Date().toISOString(),
      }));

      expect(publishLock(dataPath, () => 'proceeded', { timeout: 1000 })).toBe('proceeded');

      // The peer's mutation lock is left untouched.
      expect(fs.existsSync(mutationLockPath)).toBe(true);
    });
  });
});
