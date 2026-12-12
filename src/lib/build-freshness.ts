/**
 * Build-output freshness: is `dist/` at least as new as every build input
 * under `src/`?
 *
 * This is the single implementation shared by:
 *
 *   - `src/lib/stale-build-guard.ts` — the runtime warning the installed `wl`
 *     prints when its loaded build predates `src/` (WL-0MXIH5KHF003QTFG); and
 *   - `bench/wl-startup-perf.ts` — `resolveStartupTarget('auto')`, which falls
 *     back to the tsx `src/` entry when the build is stale so the suite never
 *     asserts against old code.
 *
 * Before the extraction the walk lived only in `bench/`; the CLI must not
 * re-derive it, so the comparison exists once (WL-0MXIH5KHF003QTFG AC4).
 *
 * Generated sources are excluded: `scripts/generate-version.cjs` rewrites
 * `src/version.ts` *after* tsc, and declaration files are compiler output, so
 * counting either would make every freshly built `dist/` look stale.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

/**
 * Source files the build regenerates or emits itself, excluded from the
 * freshness comparison.
 */
export function isGeneratedSource(fullPath: string): boolean {
  return path.basename(fullPath) === 'version.ts' || fullPath.endsWith('.d.ts');
}

/** The newest non-generated build input under `src/`. */
export interface NewestSource {
  /** Absolute path of the newest build input. */
  path: string;
  /** Its modification time in milliseconds since the epoch. */
  mtimeMs: number;
}

/**
 * Newest non-generated source file under `dir` (recursive), or `null` when the
 * directory is absent/unreadable or holds no build input.
 *
 * Unreadable entries are ignored rather than thrown: freshness is a diagnostic
 * and must never be the reason a CLI invocation fails.
 */
export function newestSourceFile(dir: string): NewestSource | null {
  let newest: NewestSource | null = null;
  const walk = (current: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (isGeneratedSource(full)) continue;
      try {
        const stat = fs.statSync(full);
        if (newest === null || stat.mtimeMs > newest.mtimeMs) {
          newest = { path: full, mtimeMs: stat.mtimeMs };
        }
      } catch {
        // Ignore unreadable entries.
      }
    }
  };
  walk(dir);
  return newest;
}

/** A loaded build that is older than at least one build input. */
export interface StaleBuild {
  /** Absolute path of the loaded build entry point. */
  distEntry: string;
  /** Modification time of the build entry point, in epoch milliseconds. */
  distMtimeMs: number;
  /** The newest build input, which is newer than the build. */
  newestSource: NewestSource;
}

/** Repo-relative build entry point the freshness comparison keys on. */
export const BUILD_ENTRY_RELPATH = path.join('dist', 'cli.js');

/**
 * Describe how `repoRoot`'s build is stale, or `null` when it is fresh (or
 * cannot be judged).
 *
 * `null` covers every non-stale case so callers stay indifferent to them:
 * `dist/cli.js` is absent (running from `src/` via tsx — there is no build to
 * warn about), no build input exists under `src/`, or the build is at least as
 * new as every input (equal mtimes included).
 */
export function findStaleBuild(repoRoot: string): StaleBuild | null {
  const distEntry = path.join(repoRoot, BUILD_ENTRY_RELPATH);
  let distStat: fs.Stats;
  try {
    distStat = fs.statSync(distEntry);
  } catch {
    return null;
  }
  const newestSource = newestSourceFile(path.join(repoRoot, 'src'));
  if (newestSource === null) return null;
  if (distStat.mtimeMs >= newestSource.mtimeMs) return null;
  return { distEntry, distMtimeMs: distStat.mtimeMs, newestSource };
}

/**
 * Is the built `dist/cli.js` at least as new as every build input under
 * `src/`?
 *
 * A stale build silently makes the suite test *old* code: `entry-point-split`
 * asserts the `--version` spawn record added to `src/cli.ts`, which a build
 * predating that change does not emit — the test then fails intermittently
 * depending on whether the checkout happens to have been rebuilt. Detecting
 * staleness lets `auto` fall back to `src` instead of asserting against a
 * build that does not reflect the tree.
 *
 * A missing build is *not* fresh (there is nothing to run), while a checkout
 * with no `src/` (e.g. the resolution fixtures) is treated as fresh.
 */
export function isDistFresh(repoRoot: string): boolean {
  if (!fs.existsSync(path.join(repoRoot, BUILD_ENTRY_RELPATH))) return false;
  return findStaleBuild(repoRoot) === null;
}
