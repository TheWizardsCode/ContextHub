/**
 * Deterministic `git` parking shim shared by the sync/lock regression suites
 * (WL-0MXIH90MF0044FDS; extracted from `tests/cli/sync-vs-mutation.test.ts`,
 * where it was a local `fetch`-only closure).
 *
 * A `#!/bin/sh` git wrapper forwards every invocation to the real git, but
 * before doing so it parks a chosen subcommand (`fetch` or `push`) until the
 * test drops a release file. Parking a network phase makes "the sync is inside
 * its network phase right now" an observable file-system fact (the marker)
 * instead of a timing race — no sleeps and no timing luck. Two consequences
 * the suites rely on:
 *
 *   - For a **fetch**-parked sync, the parking widens the sync's read→write
 *     window so a concurrent mutation either lands inside it or waits.
 *   - For a **push**-parked sync, the push is the last network phase (after
 *     the local persist/export), so whether the store mutation lock is still
 *     held at that instant tells the suite which lock layout is running.
 *
 * Optional invocation logging (WL-0MXIH998S006B6LF): when `GIT_SHIM_LOG` is
 * set (see {@link parkShimEnv}), every shim invocation appends
 * `<tag>|start|<argv>` before running real git and `<tag>|end|<argv>` after.
 * The tag comes from `GIT_SHIM_TAG`, so a test can attribute invocations to
 * one of two concurrently spawned syncs and prove ordering from the file
 * itself (never from wall-clock timing). Logging is off unless requested, so
 * existing suites keep the transparent `exec` path unchanged.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { fixtureGitEnv } from './git-helpers.js';

export type ParkedGitCommand = 'fetch' | 'push';

export interface ParkShimOptions {
  /** Directory the shim is written into (put first on PATH). */
  shimDir: string;
  /** Subcommand to park before executing the real git. */
  park: ParkedGitCommand;
  /** File the shim touches when it starts parking. */
  marker: string;
  /** File the test creates to let the shim proceed. */
  release: string;
  /** Real git binary the shim forwards to (resolved when omitted). */
  realGit?: string;
  /**
   * Tenths of a second to wait for the release file before proceeding anyway
   * (default 600 = 60 s). Raise it for tests that intentionally keep the push
   * parked for longer than a minute.
   */
  maxWaitTenths?: number;
}

/** One shim invocation, as appended to the optional `GIT_SHIM_LOG`. */
export interface ShimInvocation {
  /** `GIT_SHIM_TAG` of the process that invoked the shim ('' when unset). */
  tag: string;
  /** `start` before real git runs, `end` after it completes. */
  event: 'start' | 'end';
  /** The full argument list the shim received (space-joined). */
  argv: string;
}

/** Resolve the real git binary (the CLI suite's PATH may carry a mock shim). */
export function findRealGit(): string {
  return execFileSync('which', ['git'], {
    encoding: 'utf-8',
    env: fixtureGitEnv(),
  }).trim();
}

/**
 * Write a git shim that parks `park` until `release` appears, then returns
 * the shim's path. The shim reads its marker/release/real-git paths from
 * `GIT_SHIM_MARKER` / `GIT_SHIM_RELEASE` / `GIT_SHIM_REAL` (see
 * `parkShimEnv`), so one shim serves a whole suite.
 */
export function buildParkShim(options: ParkShimOptions): string {
  const { shimDir, park, marker, release } = options;
  const realGit = options.realGit ?? findRealGit();
  const maxWaitTenths = options.maxWaitTenths ?? 600;
  const shim = [
    '#!/bin/sh',
    // Optional invocation log: append before and after the real git call so a
    // suite can prove *ordering* between two concurrent processes from the
    // file alone. `exec` is kept on the unlogged path for transparency.
    'if [ -n "$GIT_SHIM_LOG" ]; then',
    '  printf \'%s|start|%s\\n\' "${GIT_SHIM_TAG:-}" "$*" >> "$GIT_SHIM_LOG"',
    'fi',
    // Match the parked subcommand in any argument position: `git fetch` is
    // argv[1], but `git -C <dir> push ...` carries the subcommand later.
    'park=0',
    'for arg in "$@"; do',
    `  if [ "$arg" = "${park}" ]; then park=1; fi`,
    'done',
    'if [ "$park" = "1" ]; then',
    '  : > "$GIT_SHIM_MARKER"',
    '  n=0',
    `  while [ ! -f "$GIT_SHIM_RELEASE" ] && [ "$n" -lt ${maxWaitTenths} ]; do`,
    '    sleep 0.1',
    '    n=$((n + 1))',
    '  done',
    'fi',
    'if [ -n "$GIT_SHIM_LOG" ]; then',
    '  "$GIT_SHIM_REAL" "$@"',
    '  status=$?',
    '  printf \'%s|end|%s\\n\' "${GIT_SHIM_TAG:-}" "$*" >> "$GIT_SHIM_LOG"',
    '  exit $status',
    'fi',
    'exec "$GIT_SHIM_REAL" "$@"',
    '',
  ].join('\n');
  const shimPath = path.join(shimDir, 'git');
  fs.writeFileSync(shimPath, shim, { mode: 0o755 });
  return shimPath;
}

/**
 * Environment for a process that must see the park shim first on PATH.
 * Everything else comes from the hermetic fixture-git environment so the
 * fixture never inherits a caller's repository overrides.
 */
export function parkShimEnv(
  shimDir: string,
  marker: string,
  release: string,
  realGit: string,
  invocationLog?: { log: string; tag: string },
): Record<string, string> {
  const base = fixtureGitEnv();
  const env: Record<string, string> = {
    ...base,
    PATH: `${shimDir}${path.delimiter}${base.PATH}`,
    GIT_SHIM_MARKER: marker,
    GIT_SHIM_RELEASE: release,
    GIT_SHIM_REAL: realGit,
  };
  if (invocationLog) {
    env.GIT_SHIM_LOG = invocationLog.log;
    env.GIT_SHIM_TAG = invocationLog.tag;
  }
  return env;
}

/**
 * Read the optional invocation log written by a shim built with
 * `GIT_SHIM_LOG`; returns an empty list when no process has invoked git yet.
 */
export function readShimInvocations(logPath: string): ShimInvocation[] {
  if (!fs.existsSync(logPath)) return [];
  return fs.readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(line => line !== '')
    .map(line => {
      const [tag = '', event = '', ...argv] = line.split('|');
      return { tag, event: event as ShimInvocation['event'], argv: argv.join('|') };
    });
}

/** True when an invocation ran the `push` subcommand (any argument position). */
export function isPushInvocation(invocation: Pick<ShimInvocation, 'argv'>): boolean {
  return invocation.argv.split(/\s+/).includes('push');
}
