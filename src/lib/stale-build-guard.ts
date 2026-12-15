/**
 * Stale-build warning for the installed `wl` (WL-0MXIH5KHF003QTFG,
 * parent WL-0MXI99CRR0030TC9).
 *
 * `dist/` is gitignored build output and `/usr/local/bin/wl` runs it through
 * the global npm link, so nothing compared the running build with `src/`. On
 * 2026-12-10 the CLI in use was eight days and 21 source files stale —
 * including the fix for a sync storm that was being diagnosed against code
 * that no longer existed — and `wl --version` could not reveal it because the
 * version string is baked into the same stale build.
 *
 * This module answers "is the loaded build older than a build input?" and
 * returns one actionable line for the caller to route to **stderr**. It writes
 * nothing itself, which is what keeps `wl --version --json` parseable.
 *
 * The comparison itself lives in `./build-freshness.js`, shared with
 * `bench/wl-startup-perf.ts` (AC4 — no second walk implementation).
 */

import { fileURLToPath } from 'node:url';
import * as path from 'node:path';
import { findStaleBuild, type StaleBuild } from './build-freshness.js';

/** Opt-out: any non-empty value silences the warning (documented as `=1`). */
export const IGNORE_STALE_BUILD_ENV = 'WL_IGNORE_STALE_BUILD';

export interface StaleBuildGuardOptions {
  /** Checkout root — `dist/cli.js` vs `src/`. Defaults to this module's root. */
  repoRoot?: string;
  /** Environment to read the opt-out from. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
}

/**
 * Repository root of the checkout containing this module.
 *
 * The module ships as `src/lib/stale-build-guard.ts` (tsx) and
 * `dist/lib/stale-build-guard.js` (built), both two levels below the checkout
 * root, so the same resolution serves both invocation targets.
 */
export function defaultRepoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
}

/** POSIX-normalised relative path, so the message reads the same everywhere. */
function relativePosix(root: string, fullPath: string): string {
  return path.relative(root, fullPath).split(path.sep).join('/');
}

/** Render the one-line warning naming the stale build, source and fix. */
function formatWarning(repoRoot: string, stale: StaleBuild): string {
  const dist = relativePosix(repoRoot, stale.distEntry);
  const source = relativePosix(repoRoot, stale.newestSource.path);
  return (
    `wl: stale build — ${dist} predates ${source} ` +
    `(${stale.newestSource.path.split(path.sep).join('/')}); ` +
    'rebuild with `npm run build` before trusting this CLI ' +
    `(set ${IGNORE_STALE_BUILD_ENV}=1 to silence)`
  );
}

/**
 * One actionable warning line when the loaded build predates a non-generated
 * source file under `src/`, otherwise `null`.
 *
 * `null` cases: the build is fresh (equal mtimes count as fresh), there is no
 * loaded build to warn about (running from `src/` via tsx), or the opt-out is
 * set to a non-empty value. An absent or empty opt-out leaves the warning
 * enabled.
 */
export function staleBuildWarning(options: StaleBuildGuardOptions = {}): string | null {
  const env = options.env ?? process.env;
  const ignore = env[IGNORE_STALE_BUILD_ENV];
  if (typeof ignore === 'string' && ignore.trim() !== '') return null;

  const repoRoot = options.repoRoot ?? defaultRepoRoot();
  const stale = findStaleBuild(repoRoot);
  if (stale === null) return null;
  return formatWarning(repoRoot, stale);
}
