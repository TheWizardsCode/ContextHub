/**
 * src/sync/push-semaphore.ts — host-scoped publishing semaphore for worklog
 * pushes (WL-0MXIHZJ6T003L3I3, parent WL-0MXI99AT7009BWO3).
 *
 * Concern: bound how many worklog pushes to **one remote host** run at the
 * same time. The 2026-12-10 RCA found four `wl` pushes to the same host in
 * flight at once (from two different stores), each starved to single-digit
 * KB/s. The existing per-store sync lock cannot bound that: it is keyed by the
 * store, and the incident involved two stores sharing one uplink. This
 * semaphore is therefore keyed by the **remote host** and rooted in the
 * store-independent cache directory (`resolveCacheDir()`), so every store on
 * the machine contends for the same slots.
 *
 * Design (plan Appendix A1–A3 on the parent item):
 *
 * - `remoteHostKey()` normalises the git remote URL forms
 *   (`[user@]host:path`, `ssh://`, `https://`, `git://`) to a stable lowercase
 *   host. Local paths, `file://` and loopback hosts yield `null`: there is no
 *   shared uplink to contend for, so nothing is limited (this also keeps
 *   file-remote test fixtures and local-only stores working unchanged).
 * - Slots are ordinary lock files under `<cacheDir>/locks/`, so atomic
 *   `O_CREAT|O_EXCL` acquisition, same-host PID liveness, foreign-host age
 *   expiry and stale/dead-PID reclamation are the *existing* `file-lock`
 *   semantics — no bespoke counting implementation.
 * - `acquirePushSlot()` tries each slot in order with `skipIfLocked: true`
 *   (the fast, non-blocking path `wl sync --if-idle` already uses) and reports
 *   "every slot busy" instead of queueing. A queue would rebuild exactly the
 *   contention this item removes, so a busy semaphore means **defer**: keep
 *   the local data and let the next sync publish it.
 *
 * `acquireFileLock`/`releaseFileLock` are used directly rather than the
 * `withFileLock` wrapper: a push slot must *outlive* the call that acquires it
 * (the push runs later in `performSync`), while `withFileLock` releases on
 * scope exit. They are the same primitive `withFileLock` delegates to, so the
 * staleness/reclamation behaviour is identical.
 */

import * as path from 'path';
import { resolveCacheDir } from '../read-cache.js';
import {
  LockBusyError,
  acquireFileLock,
  readLockInfo,
  releaseFileLock,
  type FileLockInfo,
} from '../file-lock.js';
import { execAsync, escapeShellArg } from './git-exec.js';

/** The remote host a push slot is held for, and the slot's lock file. */
export interface PushSlot {
  /** True when this run may push; false when every slot was busy (defer). */
  acquired: boolean;
  /** Normalised remote host key the semaphore is scoped to. */
  host: string;
  /** Lock file of the acquired slot, or of a busy slot when not acquired. */
  lockPath: string;
  /** Holder of a busy slot (absent when acquired, or unreadable). */
  holder: FileLockInfo | null;
  /** Release the slot. Safe to call more than once; no-op when not acquired. */
  release(): void;
}

/**
 * Hosts that mean "this machine": a push to them has no shared uplink to
 * contend for, so they are never limited.
 */
const LOOPBACK_HOSTS = new Set(['localhost', 'localhost.localdomain', '127.0.0.1', '::1', '0.0.0.0']);

/** URL schemes whose authority carries a remote host worth keying on. */
const REMOTE_SCHEMES = new Set(['ssh', 'git', 'git+ssh', 'ssh+git', 'https', 'http']);

/**
 * Normalise a git remote URL to a stable, lowercase host key.
 *
 * Recognised remote forms:
 *
 * - scp-like `[user@]host:owner/repo` (git's default for SSH remotes)
 * - `ssh://[user@]host[:port]/path` (and the `git+ssh`/`ssh+git` aliases)
 * - `https://[user@]host[:port]/path`, `http://…`
 * - `git://host[:port]/path`
 *
 * Returns `null` for a local remote — a plain filesystem path (relative or
 * absolute, including a Windows drive path), a `file://` URL, or a loopback
 * host — because limiting a local push would only add contention where none
 * exists.
 */
export function remoteHostKey(remoteUrl: string | null | undefined): string | null {
  const trimmed = (remoteUrl ?? '').trim();
  if (trimmed === '') return null;

  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//.exec(trimmed);
  let host: string | null = null;

  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    if (scheme === 'file' || !REMOTE_SCHEMES.has(scheme)) return null;
    try {
      host = new URL(trimmed).hostname;
    } catch {
      return null;
    }
  } else if (/^[A-Za-z]:[\\/]/.test(trimmed)) {
    // Windows drive path (`C:\repo`, `C:/repo`): local, not `host:path`.
    return null;
  } else {
    // scp-like `[user@]host:path` with no scheme; anything else (a plain
    // path such as `../remote.git` or `/srv/remote.git`) is local.
    const scpMatch = /^(?:[^@/\s]+@)?(\[[^\]\s]+\]|[^:/\s]+):/.exec(trimmed);
    if (!scpMatch) return null;
    host = scpMatch[1];
  }

  if (host === null) return null;
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (host === '' || LOOPBACK_HOSTS.has(host)) return null;
  return host;
}

/** Lock-file-safe form of a host key (IPv6 colons and the like become `-`). */
function hostFileKey(host: string): string {
  return host.toLowerCase().replace(/[^a-z0-9._-]/g, '-');
}

/**
 * Path of the lock file for slot `index` of `limit` for `host`.
 *
 * With a single slot the suffix is omitted (`push-<host>.lock`); with a higher
 * limit each slot gets its own file (`push-<host>.slot-<i>.lock`) because
 * `file-lock` is a binary mutex, not a counting semaphore.
 */
export function pushSlotLockPath(host: string, index = 0, limit = 1): string {
  const file =
    limit <= 1 ? `push-${hostFileKey(host)}.lock` : `push-${hostFileKey(host)}.slot-${index}.lock`;
  return path.join(resolveCacheDir(), 'locks', file);
}

/**
 * Acquire one push slot for `host`, or report that every slot is busy.
 *
 * Never blocks and never queues: each slot is tried with `skipIfLocked: true`
 * and the first free one is taken. When all are busy the caller must **defer**
 * its push (keep the JSONL, leave watermarks alone) rather than waiting.
 *
 * An unwritable or read-only cache directory degrades to "no limiting" instead
 * of failing the sync: a lock root problem must never block publishing.
 */
export function acquirePushSlot(host: string, limit: number): PushSlot {
  const slots = Number.isInteger(limit) && limit > 0 ? limit : 1;
  let busyLockPath = pushSlotLockPath(host, 0, slots);
  let busyHolder: FileLockInfo | null = null;

  for (let index = 0; index < slots; index++) {
    const lockPath = pushSlotLockPath(host, index, slots);
    try {
      acquireFileLock(lockPath, { skipIfLocked: true });
      return {
        acquired: true,
        host,
        lockPath,
        holder: null,
        release: () => safeRelease(lockPath),
      };
    } catch (err) {
      if (err instanceof LockBusyError) {
        busyLockPath = lockPath;
        busyHolder = readLockInfo(lockPath);
        continue;
      }
      // Unexpected lock-root error (permissions, read-only FS): publish
      // unlimited rather than fail a sync whose local write already succeeded.
      return { acquired: true, host, lockPath, holder: null, release: () => {} };
    }
  }

  return {
    acquired: false,
    host,
    lockPath: busyLockPath,
    holder: busyHolder,
    release: () => {},
  };
}

/** Release a slot previously returned by {@link acquirePushSlot}. */
export function releasePushSlot(slot: PushSlot | null | undefined): void {
  slot?.release();
}

/**
 * Remove a slot lock file, tolerating a failure to unlink: a leftover lock is
 * reclaimed by the same stale/dead-PID logic every other worklog lock uses, so
 * it must not mask the push outcome in a `finally` block.
 */
function safeRelease(lockPath: string): void {
  try {
    releaseFileLock(lockPath);
  } catch {
    /* stale-lock reclamation will free it */
  }
}

/**
 * Resolve the remote host key for a configured remote (`origin`, a URL or a
 * path) by asking git for its effective URL.
 *
 * `git remote get-url` resolves `insteadOf` rewrites and named remotes, so the
 * key matches what the push command will actually connect to. When the remote
 * cannot be resolved (not a git remote name), the argument is treated as a URL
 * itself; a local remote yields `null`.
 */
export async function resolveRemoteHostKey(remote: string): Promise<string | null> {
  try {
    const { stdout } = await execAsync(`git remote get-url ${escapeShellArg(remote)}`);
    const resolved = remoteHostKey(stdout);
    if (resolved !== null) return resolved;
  } catch {
    /* not a configured remote name — fall through to URL normalisation */
  }
  return remoteHostKey(remote);
}

/** Human-readable holder description for the deferral log/output line. */
export function formatPushSlotHolder(holder: FileLockInfo | null | undefined): string {
  if (!holder) return 'holder unknown';
  return `held by pid ${holder.pid} on ${holder.hostname} since ${holder.acquiredAt}`;
}
