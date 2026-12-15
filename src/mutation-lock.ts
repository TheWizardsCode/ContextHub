/**
 * Two-lock model for serialising access to the store (WL-0MXI995OE0058FIY,
 * implemented by WL-0MXIH9I7B002GJN0).
 *
 * Background (WL-0MUV2U9QF002S9J1 / CG-0MUUFGXFX004O2X7): `wl sync` used to
 * hold the single store mutation lock for its whole fetch → merge → write-back
 * → push run, so a slow network push froze every other mutating command on
 * the machine for the push's duration (RCA 2026-12-10: `push=619931.4ms` with
 * the store unwritable). The split gives each concern its own lock:
 *
 * - **Mutation lock** — `<store>.jsonl.lock`, derived by
 *   `getLockPathForJsonl` (the legacy path, unchanged so an in-flight or
 *   legacy `wl` process still contends correctly). Covers the local
 *   read-modify-write and the sync's snapshot-read → merge → persist window.
 *   Acquired via `withStoreMutationLock` and released when its callback
 *   settles; ordinary mutating commands (`wl update`, `wl comment add`,
 *   `wl audit-set`) wrap their read-modify-write in it.
 *
 * - **Publishing lock** — `<store>.jsonl.publish.lock`, derived by
 *   `getLockPathForPublish` (additive path). Covers the network/publish
 *   phases — fetch/pull, export, push. Acquired via `withStorePublishLock`
 *   and released when its callback settles; it serialises publishing between
 *   syncs and is never held against an ordinary mutation.
 *
 * **Ordering rule: publishing before mutation, never the reverse.**
 * `withStorePublishLock` refuses an in-process acquisition of the publishing
 * lock while the mutation lock is held — before touching the filesystem — by
 * throwing `LockOrderError`, which names both lock paths and the rule. A
 * single global acquisition order keeps the two-lock scheme deadlock-free and
 * stops a future auto-syncing command from silently reintroducing the "whole
 * action inside the mutation lock" shape. The permitted direction is
 * publishing → mutation (a sync publishes, then mutates locally).
 *
 * The guard is deliberately in-process only: `isFileLockHeld` is a
 * process-local view, so a peer process's mutation lock never blocks a sync
 * here (the file locks themselves remain the cross-process arbitration).
 *
 * Reentrancy: `withFileLock` is reentrant per process, so a mutation that
 * internally triggers a sync does not deadlock on the mutation lock.
 */

import {
  withFileLock,
  getLockPathForJsonl,
  getLockPathForPublish,
  isFileLockHeld,
} from './file-lock.js';
import type { FileLockOptions } from './file-lock.js';

/**
 * Run `fn` while holding the store's mutation lock.
 *
 * @param dataPath - The store's JSONL data-file path (`ctx.dataPath`); the
 *   lock path is derived with the same `getLockPathForJsonl` used by `sync`,
 *   so every participant contends on one lock.
 * @param fn - The read-modify-write callback (sync or async). The lock is
 *   released when it settles, including on error.
 * @returns Whatever `fn` returns (a promise when `fn` is async).
 */
export function withStoreMutationLock<T>(dataPath: string, fn: () => T): T {
  return withFileLock(getLockPathForJsonl(dataPath), fn);
}

/**
 * Thrown when the store's lock ordering rule is violated: the publishing lock
 * was attempted while the mutation lock is held in-process. The message names
 * both lock files and the rule (publishing before mutation, never the
 * reverse) so the failure is loud and actionable.
 */
export class LockOrderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LockOrderError';
  }
}

/**
 * Run `fn` while holding the store's publishing lock.
 *
 * The publishing lock serialises the network/publish phases (fetch/pull,
 * export, push) between syncs; it is never held against an ordinary
 * mutation. All `withFileLock` options (`skipIfLocked`, `timeout`,
 * `maxLockAge`, …) are forwarded unchanged, so the `--if-idle` skip contract
 * holds here exactly as it does on the mutation lock.
 *
 * Ordering guard: if this process already holds the store's mutation lock,
 * the acquisition is refused before touching the filesystem with a
 * `LockOrderError` — publishing must come before mutation, never after.
 * The permitted direction (publishing held, then acquiring mutation inside)
 * is unaffected.
 *
 * @param dataPath - The store's JSONL data-file path (`ctx.dataPath`).
 * @param fn - The publish callback (sync or async). The lock is released
 *   when it settles, including on error.
 * @param options - Forwarded to `withFileLock` over the publishing path.
 * @returns Whatever `fn` returns (a promise when `fn` is async).
 * @throws {LockOrderError} When the mutation lock is held in-process.
 */
export function withStorePublishLock<T>(
  dataPath: string,
  fn: () => T,
  options?: FileLockOptions,
): T {
  const publishLockPath = getLockPathForPublish(dataPath);
  const mutationLockPath = getLockPathForJsonl(dataPath);

  if (isFileLockHeld(mutationLockPath)) {
    throw new LockOrderError(
      `Lock ordering violation: refusing to acquire the publishing lock at ${publishLockPath} while the mutation lock at ${mutationLockPath} is held in this process. ` +
      `Store locks must be acquired publishing before mutation, never the reverse: acquire the mutation lock only inside the publishing lock, not the other way round.`
    );
  }

  return withFileLock(publishLockPath, fn, options);
}
