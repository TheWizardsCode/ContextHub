/**
 * Stale-build warning: end-to-end contracts (WL-0MXIH5AT20029VP2 AC1/AC2/AC3/AC5,
 * parent WL-0MXI99CRR0030TC9) — RED-FIRST.
 *
 * ## Why
 *
 * The sibling implementation item (WL-0MXIH5KHF003QTFG) warns when a
 * non-generated source file under `src/` is newer than the loaded build. The warning
 * must go to **stderr only** and appear **exactly once**: `wl --version` is the
 * fast path every script and agent uses to identify the CLI, so a warning
 * concatenated to the version on stdout breaks that parser, and one warning per
 * stale source file would bury the actionable line in noise.
 *
 * A test cannot make *this checkout* stale — mutating the real `dist/` would be
 * a shared-host hazard — and `resolveStartupTarget('auto')` deliberately runs
 * from `src/` when the build is stale, where the guard must stay silent. This
 * suite therefore **stages the current `src/` as a temporary built checkout**
 * (esbuild transpile, the same tool the build and `tests/cli/cli-bundle.ts`
 * use) and drives the mtimes of that fixture explicitly:
 *
 *   - stale: `<fixture>/dist/` older than two non-generated `src/*.ts` files
 *     → exactly one warning on stderr, stdout is the bare version and nothing
 *     else;
 *   - fresh: `dist/` at least as new as every source → no warning at all;
 *   - opt-out: `WL_IGNORE_STALE_BUILD=1` on the stale tree → no warning.
 *
 * Staging from the current `src/` (not from an on-disk build) is what keeps the
 * suite honest: it can never assert against a build that happens to lag the
 * source. The stale-warning spec is red-pinned with `it.fails(...)` and
 * self-activates when the guard module appears, so the tree is green before
 * the implementation and the spec genuinely enforces the contract after it.
 *
 * ## Fixture layout (why it mirrors the repo)
 *
 * `src/cli.ts` derives paths from `import.meta.url`, so the fixture is
 * `<root>/dist/` plus a `package.json` declaring `"type": "module"` (esbuild
 * emits ESM into `.js`) and a `node_modules` symlink to this checkout's, so any
 * bare specifier on the fast path still resolves. `src/` contains only the
 * mtime fixtures: the comparison is what is under test, not a rebuild.
 *
 * The guard's content-level contracts (newest source named, rebuild command,
 * generated `src/version.ts` excluded, equal mtimes fresh, missing build
 * silent) are pinned red-first in `tests/unit/stale-build-guard.test.ts`.
 */

import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import { createRequire } from 'module';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { WORKLOG_VERSION } from '../../src/version.js';

const require = createRequire(import.meta.url);

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const srcRoot = path.join(repoRoot, 'src');

/** Warning text the guard may emit; never allowed on stdout. */
const STALE_WARNING = /stale[- ]build/i;

/** Fixed epoch seconds keep the mtime ordering unambiguous. */
const OLDER = 1_700_000_000;
const NEWER = OLDER + 60;

/**
 * Self-activating red pin: `it.fails` until the guard module lands, plain
 * `it` afterwards (the same convention as
 * `tests/unit/stale-build-guard.test.ts`). Presence is a filesystem check of
 * the sibling implementation item's module path.
 */
const GUARD_PRESENT = ['stale-build-guard.ts', 'stale-build-guard.js'].some((name) =>
  fs.existsSync(path.join(repoRoot, 'src', 'lib', name))
);
const spec = GUARD_PRESENT ? it : it.fails;

interface StagedCheckout {
  appRoot: string;
  distDir: string;
  srcDir: string;
}

interface CliResult {
  stdout: string;
  stderr: string;
  status: number | null;
}

let scratchRoot: string;
let checkout: StagedCheckout;

/** Every `.ts` source file under `dir` (recursive), excluding declarations. */
function collectSourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') continue;
      collectSourceFiles(full, found);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      found.push(full);
    }
  }
  return found;
}

/** Every file under `dir` (recursive). */
function collectFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectFiles(full, found);
    else if (entry.isFile()) found.push(full);
  }
  return found;
}

/** Write `content` at `relativePath` under `baseDir` with an explicit mtime. */
function writeAtMtime(
  baseDir: string,
  relativePath: string,
  epochSeconds: number,
  content = `// ${relativePath}\n`
): string {
  const full = path.join(baseDir, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  fs.utimesSync(full, epochSeconds, epochSeconds);
  return full;
}

/**
 * Transpile the current `src/` into `<appRoot>/dist/` — the same
 * `.ts`-under-`src/` → `.js`-under-`dist/` mapping `tsc` produces, so the guard's
 * repository-root discovery behaves exactly as in a real checkout.
 */
function stageCurrentSource(): StagedCheckout {
  const appRoot = path.join(scratchRoot, 'app');
  const distDir = path.join(appRoot, 'dist');
  const srcDir = path.join(appRoot, 'src');
  const sources = collectSourceFiles(srcRoot);
  if (sources.length === 0) {
    throw new Error(`stale-build fixture: no sources found under ${srcRoot}`);
  }

  const esbuild = require('esbuild') as typeof import('esbuild');
  esbuild.buildSync({
    entryPoints: sources,
    outdir: distDir,
    outbase: srcRoot,
    bundle: false,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    logLevel: 'silent',
  });

  // ESM output needs a module-typed package manifest, and the symlink keeps
  // any bare specifier on the fast path resolvable from this checkout.
  fs.writeFileSync(
    path.join(appRoot, 'package.json'),
    JSON.stringify({ name: 'stale-build-fixture', private: true, type: 'module' }),
    'utf8'
  );
  fs.symlinkSync(
    path.join(repoRoot, 'node_modules'),
    path.join(appRoot, 'node_modules'),
    'dir'
  );
  fs.mkdirSync(srcDir, { recursive: true });
  return { appRoot, distDir, srcDir };
}

/**
 * Shape the fixture: every built file gets `distMtime`, and `src/` is replaced
 * by exactly the given source fixtures (a leftover newer file would keep the
 * tree stale for the next case).
 */
function applyMtimes(options: {
  distMtime: number;
  sources: Record<string, number>;
}): void {
  for (const file of collectFiles(checkout.distDir)) {
    fs.utimesSync(file, options.distMtime, options.distMtime);
  }
  fs.rmSync(checkout.srcDir, { recursive: true, force: true });
  fs.mkdirSync(checkout.srcDir, { recursive: true });
  for (const [relative, mtime] of Object.entries(options.sources)) {
    writeAtMtime(checkout.srcDir, relative, mtime, `// fixture ${relative}\n`);
  }
}

/** Ambient-free environment so no inherited option can add stderr noise. */
function fixtureEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of [
    'PATH',
    'HOME',
    'TMPDIR',
    'TMP',
    'TEMP',
    'LANG',
    'LC_ALL',
    'SystemRoot',
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { ...env, ...extra };
}

/** Run the staged CLI entry point end-to-end and capture both streams. */
function runStagedCli(args: string[], env: NodeJS.ProcessEnv): CliResult {
  const entry = path.join(checkout.distDir, 'cli.js');
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd: checkout.appRoot,
    env,
    encoding: 'utf-8',
    timeout: 120_000,
    maxBuffer: 20 * 1024 * 1024,
  });
  return {
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
    status: result.status,
  };
}

/** Non-empty stderr lines that look like a stale-build warning. */
function staleWarningLines(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && STALE_WARNING.test(line));
}

/** Non-empty stderr lines (the guard is the only expected writer). */
function stderrLines(stderr: string): string[] {
  return stderr
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '');
}

beforeAll(() => {
  scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-stale-build-e2e-'));
  checkout = stageCurrentSource();
}, 180_000);

afterAll(() => {
  fs.rmSync(scratchRoot, { recursive: true, force: true });
});

describe('stale build — warning routing', () => {
  spec('emits exactly one stale-build warning on stderr and nothing on stdout', () => {
    // Two newer non-generated sources: the warning must still appear once.
    applyMtimes({
      distMtime: OLDER,
      sources: { 'cli.ts': NEWER, [path.join('lib', 'extra.ts')]: NEWER },
    });

    const res = runStagedCli(['--version', '--json'], fixtureEnv());

    expect(res.status, `staged wl --version --json failed: ${res.stderr}`).toBe(0);
    // stdout is the bare version and nothing else — a JSON parser reading it
    // must never see warning text.
    expect(res.stdout).toBe(`${WORKLOG_VERSION}\n`);
    // Exactly one actionable line, on stderr only.
    expect(stderrLines(res.stderr)).toHaveLength(1);
    expect(staleWarningLines(res.stderr)).toEqual([expect.stringContaining('npm run build')]);
    expect(res.stdout).not.toContain('npm run build');
    expect(res.stdout).not.toMatch(STALE_WARNING);
  });

  it('suppresses the warning entirely with WL_IGNORE_STALE_BUILD=1', () => {
    applyMtimes({ distMtime: OLDER, sources: { 'cli.ts': NEWER } });

    const res = runStagedCli(
      ['--version', '--json'],
      fixtureEnv({ WL_IGNORE_STALE_BUILD: '1' })
    );

    expect(res.status, `staged wl --version --json failed: ${res.stderr}`).toBe(0);
    expect(res.stdout).toBe(`${WORKLOG_VERSION}\n`);
    expect(stderrLines(res.stderr), 'the opt-out must silence the warning').toEqual([]);
  });
});

describe('fresh build — no false warning', () => {
  it('emits no stale-build warning when the build is at least as new as every source', () => {
    applyMtimes({
      distMtime: NEWER,
      sources: { 'cli.ts': OLDER, [path.join('lib', 'extra.ts')]: OLDER },
    });

    const res = runStagedCli(['--version', '--json'], fixtureEnv());

    expect(res.status, `staged wl --version --json failed: ${res.stderr}`).toBe(0);
    expect(res.stdout).toBe(`${WORKLOG_VERSION}\n`);
    expect(stderrLines(res.stderr)).toEqual([]);
  });
});
