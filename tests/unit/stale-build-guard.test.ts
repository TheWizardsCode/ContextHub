/**
 * Stale-build warning contracts for the installed `wl`
 * (WL-0MXIH5AT20029VP2, parent WL-0MXI99CRR0030TC9) — RED-FIRST SLICE.
 *
 * ## Why
 *
 * The `wl` an operator runs is `/home/.../ContextHub/dist/cli.js` through the
 * global npm link, and `dist/` is gitignored build output. Nothing compared it
 * with `src/`, so on 2026-12-10 the running CLI was eight days and 21 source
 * files stale — including the fix for a sync storm that was being diagnosed
 * against code that no longer existed. `wl --version` could not reveal the
 * gap: it prints the version module baked into the same stale build.
 *
 * The sibling implementation item (WL-0MXIH5KHF003QTFG) adds a warning when a
 * non-generated source file under `src/` is newer than the loaded build. This
 * suite pins that contract *before* the guard exists, so the implementation is
 * driven by observable behaviour rather than by its own internals.
 *
 * ## Contract pinned here
 *
 * `src/lib/stale-build-guard.ts` exports a guard with this shape (rendered
 * without nested comment markers so this block stays valid TypeScript):
 *
 *     interface StaleBuildGuardOptions {
 *       repoRoot?: string;              // checkout root: dist/cli.js vs src/
 *       env?: NodeJS.ProcessEnv;        // defaults to process.env
 *     }
 *     function staleBuildWarning(options?: StaleBuildGuardOptions): string | null;
 *
 * Semantics:
 *
 *   - `string` — one actionable single-line warning when the loaded build is
 *     older than a non-generated file under `src/`. The line names the stale
 *     artefact, the newest newer source file and the rebuild command
 *     (`npm run build`); the caller routes it to **stderr only**.
 *   - `null` — fresh (build at least as new as every source, including equal
 *     mtimes), or the loaded build is absent (running from `src/` via tsx must
 *     not warn spuriously), or `WL_IGNORE_STALE_BUILD=1` opts out. An absent
 *     or empty value leaves the warning enabled.
 *   - The *generated* `src/version.ts` is excluded: `scripts/generate-version.cjs`
 *     rewrites it after tsc, so counting it would make every fresh build look
 *     stale (the same exclusion `tests/unit/startup-target-freshness.test.ts`
 *     already pins for `isDistFresh()`).
 *   - The guard itself writes nothing: no stdout, no stderr. Routing is the
 *     caller's job, which keeps `--version --json` parsers safe.
 *
 * Fixtures are temp directories with explicitly set mtimes (the pattern of
 * `tests/unit/startup-target-freshness.test.ts`), so the assertions never
 * depend on this checkout's `dist/` state, and `env` is always injected so an
 * ambient `WL_IGNORE_STALE_BUILD` cannot silently flip a case.
 *
 * ## Red-first and self-activation
 *
 * Every spec is RED-pinned with `it.fails(...)` *while the guard module is
 * absent*: the dynamic import rejects, so each spec "fails as expected" and
 * the tree stays green. The pin is self-activating — once
 * `src/lib/stale-build-guard.ts` exists (WL-0MXIH5KHF003QTFG), the same specs
 * run as plain `it(...)` and genuinely enforce the contract, so the guard can
 * never pass vacuously. Red-first evidence (pins unwrapped, plus a
 * non-vacuity probe against an always-fresh stub) is recorded on the work
 * item.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';

/** The guard's options shape (declared locally: the module is absent today). */
interface StaleBuildGuardOptions {
  repoRoot?: string;
  env?: NodeJS.ProcessEnv;
}

interface StaleBuildGuardModule {
  staleBuildWarning: (options?: StaleBuildGuardOptions) => string | null;
}

/** Resolve the guard module once the implementation item adds it (throws today). */
async function loadGuard(): Promise<StaleBuildGuardModule> {
  return (await import('../../src/lib/stale-build-guard.js')) as StaleBuildGuardModule;
}

/**
 * Self-activating red pins: `it.fails` until the guard module lands, plain
 * `it` afterwards. Presence is a filesystem check (no async import at module
 * load) against the sibling implementation item's module path.
 */
const TESTS_UNIT_DIR = path.dirname(fileURLToPath(import.meta.url));
const GUARD_PRESENT = ['stale-build-guard.ts', 'stale-build-guard.js'].some((name) =>
  fs.existsSync(path.join(TESTS_UNIT_DIR, '..', '..', 'src', 'lib', name))
);
const spec = GUARD_PRESENT ? it : it.fails;

/** Fixed epoch seconds keep the mtime ordering unambiguous. */
const OLDER = 1_700_000_000;
const NEWER = OLDER + 60;

/** The stale artefact under test, relative to the fixture checkout root. */
const DIST_ENTRY_RELPATH = path.join('dist', 'cli.js');

let fixtureRoot: string;

/** Write `content` at `relativePath` under the fixture with an explicit mtime. */
function writeAtMtime(relativePath: string, epochSeconds: number): string {
  const full = path.join(fixtureRoot, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, `// ${relativePath}\n`, 'utf8');
  fs.utimesSync(full, epochSeconds, epochSeconds);
  return full;
}

interface SeededCheckout {
  distEntry: string;
  newestSourcePath: string;
}

/**
 * Seed a fixture checkout: `<root>/dist/cli.js` (unless `distMtime` is `null`)
 * plus the given sources under `<root>/src/`, each with an explicit mtime.
 */
function seedCheckout(options: {
  distMtime: number | null;
  sources: Record<string, number>;
}): SeededCheckout {
  let newestSourcePath = '';
  let newestSourceMtime = Number.NEGATIVE_INFINITY;
  for (const [relative, mtime] of Object.entries(options.sources)) {
    const full = writeAtMtime(path.join('src', relative), mtime);
    if (mtime > newestSourceMtime) {
      newestSourceMtime = mtime;
      newestSourcePath = full;
    }
  }

  const distEntry = path.join(fixtureRoot, DIST_ENTRY_RELPATH);
  if (options.distMtime !== null) writeAtMtime(DIST_ENTRY_RELPATH, options.distMtime);

  return { distEntry, newestSourcePath };
}

/** POSIX-normalised message, so path assertions hold cross-platform. */
function normalise(message: string): string {
  return message.split(path.sep).join('/');
}

beforeEach(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-stale-build-guard-'));
});

afterEach(() => {
  fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

describe('staleBuildWarning — stale build branch', () => {
  spec('returns one actionable line naming the stale artefact, newest source and rebuild command', async () => {
    const { staleBuildWarning } = await loadGuard();
    // `src/lib/deep.ts` is the newest file in a *nested* directory: a
    // non-recursive comparison would call this build fresh.
    const seeded = seedCheckout({
      distMtime: OLDER,
      sources: { 'cli-main.ts': OLDER, [path.join('lib', 'deep.ts')]: NEWER },
    });

    const warning = staleBuildWarning({ repoRoot: fixtureRoot, env: {} });

    expect(warning, 'a stale build must not pass silently').not.toBeNull();
    const message = normalise(warning as string);
    // Exactly one line: the caller prints it verbatim on stderr.
    expect(message.split('\n').filter((line) => line.trim() !== '')).toHaveLength(1);
    // The stale artefact and the *newest* source file (not merely any source).
    expect(message).toContain('dist/cli.js');
    expect(message).toContain('src/lib/deep.ts');
    expect(message).toContain(seeded.newestSourcePath.split(path.sep).join('/'));
    // The exact rebuild command from the parent item's build script.
    expect(message).toContain('npm run build');
  });

  spec('writes nothing to stdout or stderr (the caller owns the routing)', async () => {
    const { staleBuildWarning } = await loadGuard();
    seedCheckout({ distMtime: OLDER, sources: { 'cli-main.ts': NEWER } });

    const stdoutWrite = vi.spyOn(process.stdout, 'write');
    const stderrWrite = vi.spyOn(process.stderr, 'write');
    let warning: string | null;
    try {
      warning = staleBuildWarning({ repoRoot: fixtureRoot, env: {} });
    } finally {
      stdoutWrite.mockRestore();
      stderrWrite.mockRestore();
    }

    expect(warning, 'the stale fixture must actually warn').not.toBeNull();
    expect(stdoutWrite, 'the guard must never write to stdout').not.toHaveBeenCalled();
    expect(stderrWrite, 'the guard must never write to stderr itself').not.toHaveBeenCalled();
  });
});

describe('staleBuildWarning — fresh build branch', () => {
  spec('returns null when the build is newer than every source file', async () => {
    const { staleBuildWarning } = await loadGuard();
    const seeded = seedCheckout({
      distMtime: NEWER,
      sources: { 'cli-main.ts': OLDER, [path.join('lib', 'deep.ts')]: OLDER },
    });

    expect(seeded.distEntry).toBe(path.join(fixtureRoot, DIST_ENTRY_RELPATH));
    expect(staleBuildWarning({ repoRoot: fixtureRoot, env: {} })).toBeNull();
  });

  spec('treats an equal mtime as fresh (at least as new as every source)', async () => {
    const { staleBuildWarning } = await loadGuard();
    seedCheckout({ distMtime: NEWER, sources: { 'cli-main.ts': NEWER } });

    expect(staleBuildWarning({ repoRoot: fixtureRoot, env: {} })).toBeNull();
  });
});

describe('staleBuildWarning — generated source exclusion', () => {
  spec('treats a build as fresh when src/version.ts is its only newer source', async () => {
    const { staleBuildWarning } = await loadGuard();
    // The real build order: tsc emits dist/, then generate-version.cjs
    // rewrites src/version.ts — so the generated file is always newer than a
    // freshly built dist. It must not make the build look stale.
    seedCheckout({
      distMtime: OLDER,
      sources: { 'cli-main.ts': OLDER, 'version.ts': NEWER },
    });

    expect(staleBuildWarning({ repoRoot: fixtureRoot, env: {} })).toBeNull();
  });
});

describe('staleBuildWarning — missing build', () => {
  spec('returns null when there is no loaded build (running from src via tsx)', async () => {
    const { staleBuildWarning } = await loadGuard();
    seedCheckout({ distMtime: null, sources: { 'cli-main.ts': NEWER } });

    expect(staleBuildWarning({ repoRoot: fixtureRoot, env: {} })).toBeNull();
  });
});

describe('staleBuildWarning — WL_IGNORE_STALE_BUILD opt-out', () => {
  spec('suppresses the warning when WL_IGNORE_STALE_BUILD=1', async () => {
    const { staleBuildWarning } = await loadGuard();
    seedCheckout({ distMtime: OLDER, sources: { 'cli-main.ts': NEWER } });

    expect(
      staleBuildWarning({
        repoRoot: fixtureRoot,
        env: { WL_IGNORE_STALE_BUILD: '1' },
      })
    ).toBeNull();
  });

  spec('keeps the warning enabled when the opt-out is absent or empty', async () => {
    const { staleBuildWarning } = await loadGuard();
    seedCheckout({ distMtime: OLDER, sources: { 'cli-main.ts': NEWER } });

    expect(
      staleBuildWarning({ repoRoot: fixtureRoot, env: {} }),
      'an absent opt-out must not suppress the warning'
    ).not.toBeNull();
    expect(
      staleBuildWarning({
        repoRoot: fixtureRoot,
        env: { WL_IGNORE_STALE_BUILD: '' },
      }),
      'an empty opt-out must not suppress the warning'
    ).not.toBeNull();
  });
});
