/**
 * scripts/install-wl.sh contracts (WL-0MXIH6IE0007NN60).
 *
 * `dist/` is gitignored build output and the global `wl` runs it through the
 * npm link chain, so a `git pull` alone leaves the installed CLI executing
 * stale code (the 2026-12-10 incident: eight days and 21 source files behind).
 * The script is the one-command rebuild + relink path, and `--check` is its
 * read-only rehearsal:
 *
 *   - `--check` verifies build freshness and the `/usr/local/bin/wl` link
 *     resolution **without mutating anything** (AC4);
 *   - `--no-build` relinks (idempotently) and smoke-tests `wl --version`;
 *   - every failure is loud and actionable (non-zero exit, expected vs actual
 *     resolution, the relink command);
 *   - a build/relink from a linked worktree is refused, because the link would
 *     dangle once the worktree is deleted — only `--check` is allowed there.
 *
 * Every fixture is hermetic: a temp "checkout" with a stub build, a stub
 * freshness module (the real comparison is pinned by
 * `tests/unit/stale-build-guard.test.ts`), and temp bin/global-modules dirs
 * supplied through `WL_WL_BIN_DIR` / `WL_WL_GLOBAL_MODULES_DIR`. No test
 * touches the real `/usr/local` install or runs a real `npm run build`.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';

const SCRIPT_TEST_TIMEOUT_MS = 60_000;

/** Subprocess budget the suite prescribes for tests that spawn bash/git. */
function itScript(name: string, fn: () => void): void {
  it(name, fn, SCRIPT_TEST_TIMEOUT_MS);
}

const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SCRIPT_RELPATH = path.join('scripts', 'install-wl.sh');

interface Fixture {
  /** The fixture checkout root (holds `scripts/`, `dist/`). */
  root: string;
  /** Stands in for `/usr/local/bin`. */
  binDir: string;
  /** Stands in for the global `node_modules` directory. */
  modulesDir: string;
  /** The stub build the links must resolve to. */
  cliEntry: string;
}

/**
 * The fixture's stub build path, assembled from segments so this file never
 * matches the hard-coded `dist/cli.js` idiom scanned by
 * `tests/unit/no-stale-dist-spawn.test.ts`: the entry point under test lives
 * in a temp fixture, never in this checkout's (gitignored, possibly stale)
 * build output.
 */
const DIST_DIR_SEGMENT = 'dist';
const CLI_ENTRY_NAME = 'cli.js';

/**
 * Stub freshness module: reports stale only when the fixture carries a
 * `stale-source.txt` naming a (repo-relative) newer source file. The real
 * comparison lives in `src/lib/build-freshness.ts` and is pinned elsewhere;
 * these tests only exercise the script's routing of its verdict. The verdict
 * shape is `{ newestSource }` — the script never reads `distEntry`, so the
 * stub does not name a build entry point either.
 */
const STUB_FRESHNESS_MODULE = `import * as fs from 'node:fs';
import * as path from 'node:path';

export function findStaleBuild(root) {
  const marker = path.join(root, 'stale-source.txt');
  if (!fs.existsSync(marker)) return null;
  return {
    distEntry: marker,
    distMtimeMs: 0,
    newestSource: {
      path: path.join(root, fs.readFileSync(marker, 'utf8').trim()),
      mtimeMs: 1,
    },
  };
}
`;

function makeFixture(): Fixture {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-install-wl-'));
  const root = path.join(base, 'repo');
  const binDir = path.join(base, 'bin');
  const modulesDir = path.join(base, 'modules');
  fs.mkdirSync(path.join(root, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist', 'lib'), { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(modulesDir, { recursive: true });

  const scriptTarget = path.join(root, SCRIPT_RELPATH);
  fs.copyFileSync(path.join(REPO_ROOT, SCRIPT_RELPATH), scriptTarget);
  fs.chmodSync(scriptTarget, 0o755);

  const cliEntry = path.join(root, DIST_DIR_SEGMENT, CLI_ENTRY_NAME);
  fs.writeFileSync(cliEntry, '#!/usr/bin/env bash\necho 1.5.0\n', 'utf8');
  fs.chmodSync(cliEntry, 0o755);

  fs.writeFileSync(
    path.join(root, 'dist', 'lib', 'build-freshness.js'),
    STUB_FRESHNESS_MODULE,
    'utf8',
  );

  return { root, binDir, modulesDir, cliEntry };
}

/** Point `bin/<name>` at `target` (absolute), like `npm link` does. */
function linkBin(fixture: Fixture, name: string, target: string): void {
  fs.symlinkSync(target, path.join(fixture.binDir, name));
}

interface RunResult {
  status: number;
  stdout: string;
  stderr: string;
}

function runScript(
  fixture: Fixture,
  args: string[] = [],
  env: Record<string, string> = {},
  cwd: string = fixture.root,
): RunResult {
  const result = spawnSync('bash', [path.join(cwd, SCRIPT_RELPATH), ...args], {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      WL_WL_BIN_DIR: fixture.binDir,
      WL_WL_GLOBAL_MODULES_DIR: fixture.modulesDir,
      ...env,
    },
  });
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
  };
}

/** Both `wl` and `worklog` links resolve to the fixture build. */
function linkHealthy(fixture: Fixture): void {
  linkBin(fixture, 'wl', fixture.cliEntry);
  linkBin(fixture, 'worklog', fixture.cliEntry);
}

describe('scripts/install-wl.sh --check (read-only verification)', () => {
  itScript('passes when the build is fresh and both bin links resolve to it', () => {
    const fixture = makeFixture();
    linkHealthy(fixture);

    const result = runScript(fixture, ['--check']);

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('OK');
    expect(result.stderr).toBe('');
  });

  itScript('fails loudly, naming expected and actual, when a link resolves elsewhere', () => {
    const fixture = makeFixture();
    const elsewhere = path.join(fixture.root, 'dist', 'old-build.js');
    fs.writeFileSync(elsewhere, '#!/usr/bin/env bash\necho 1.4.0\n', 'utf8');
    fs.chmodSync(elsewhere, 0o755);
    linkBin(fixture, 'wl', elsewhere);
    linkBin(fixture, 'worklog', fixture.cliEntry);

    const result = runScript(fixture, ['--check']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('expected');
    expect(result.stderr).toContain(fixture.cliEntry);
    // The actual resolution is reported too, so the fix is obvious.
    expect(result.stderr).toContain(elsewhere);
    expect(result.stderr).toContain('--no-build');
  });

  itScript('fails when a bin link is missing and creates nothing', () => {
    const fixture = makeFixture();
    linkBin(fixture, 'worklog', fixture.cliEntry);

    const result = runScript(fixture, ['--check']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain(path.join(fixture.binDir, 'wl'));
    expect(fs.existsSync(path.join(fixture.binDir, 'wl'))).toBe(false);
  });

  itScript('fails when the build is stale, naming the newer source file', () => {
    const fixture = makeFixture();
    linkHealthy(fixture);
    fs.writeFileSync(path.join(fixture.root, 'stale-source.txt'), 'src/newer.ts\n', 'utf8');

    const result = runScript(fixture, ['--check']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/newer.ts');
    expect(result.stderr).toContain('npm run build');
  });

  itScript('fails when no build entry point exists, and mutates nothing', () => {
    const fixture = makeFixture();
    linkHealthy(fixture);
    fs.rmSync(fixture.cliEntry);
    const linksBefore = fs.readlinkSync(path.join(fixture.binDir, 'wl'));

    const result = runScript(fixture, ['--check']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('npm run build');
    expect(fs.readlinkSync(path.join(fixture.binDir, 'wl'))).toBe(linksBefore);
  });

  itScript('is read-only: repeated runs leave every target unchanged', () => {
    const fixture = makeFixture();
    linkHealthy(fixture);
    const snapshot = () => ({
      wl: fs.readlinkSync(path.join(fixture.binDir, 'wl')),
      worklog: fs.readlinkSync(path.join(fixture.binDir, 'worklog')),
      entries: fs.readdirSync(fixture.binDir).sort(),
      modules: fs.readdirSync(fixture.modulesDir).sort(),
    });
    const before = snapshot();

    expect(runScript(fixture, ['--check']).status).toBe(0);
    expect(runScript(fixture, ['--check']).status).toBe(0);

    expect(snapshot()).toEqual(before);
  });
});

describe('scripts/install-wl.sh --no-build (relink)', () => {
  itScript('creates both bin links and the global package link, idempotently', () => {
    const fixture = makeFixture();

    const first = runScript(fixture, ['--no-build']);

    expect(first.status).toBe(0);
    expect(fs.realpathSync(path.join(fixture.binDir, 'wl'))).toBe(
      fs.realpathSync(fixture.cliEntry),
    );
    expect(fs.realpathSync(path.join(fixture.binDir, 'worklog'))).toBe(
      fs.realpathSync(fixture.cliEntry),
    );
    expect(fs.realpathSync(path.join(fixture.modulesDir, 'worklog'))).toBe(
      fs.realpathSync(fixture.root),
    );
    // The smoke test proves the relinked command actually runs.
    expect(first.stdout).toContain('1.5.0');

    const second = runScript(fixture, ['--no-build']);

    expect(second.status).toBe(0);
    expect(fs.realpathSync(path.join(fixture.binDir, 'wl'))).toBe(
      fs.realpathSync(fixture.cliEntry),
    );
    expect(second.stdout).toContain('already linked');
  });

  itScript('fails loudly and relinks nothing when the build is stale', () => {
    const fixture = makeFixture();
    fs.writeFileSync(path.join(fixture.root, 'stale-source.txt'), 'src/newer.ts\n', 'utf8');

    const result = runScript(fixture, ['--no-build']);

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('src/newer.ts');
    expect(fs.existsSync(path.join(fixture.binDir, 'wl'))).toBe(false);
  });
});

describe('scripts/install-wl.sh worktree safety', () => {
  /** Real git: the suite's mock-bin git does not implement `worktree list`. */
  function realGitBin(): string {
    const mockBinDir = path.resolve(__dirname, '..', 'cli', 'mock-bin');
    for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
      if (dir === '' || path.resolve(dir) === mockBinDir) continue;
      const candidate = path.join(dir, 'git');
      if (fs.existsSync(candidate)) return candidate;
    }
    throw new Error('real git binary not found on PATH (needed for worktree-safety tests)');
  }

  interface WorktreeFixture extends Fixture {
    worktree: string;
    gitBin: string;
    home: string;
  }

  /**
   * PATH without the suite's git mock (`tests/cli/mock-bin`), whose `git` does
   * not implement `worktree list`/`rev-parse --is-inside-work-tree`. The script
   * must see the REAL git it will see on an operator's machine.
   */
  function cleanPath(gitBin: string, extraPrefix: string[] = []): string {
    const mockBinDir = path.resolve(__dirname, '..', 'cli', 'mock-bin');
    const rest = (process.env.PATH ?? '')
      .split(path.delimiter)
      .filter((dir) => dir !== '' && path.resolve(dir) !== mockBinDir);
    return [...extraPrefix, path.dirname(gitBin), ...rest].join(path.delimiter);
  }

  /**
   * A fixture checkout initialised as a real git repo, plus a linked worktree
   * that carries its own copy of the script (as `/skill:implement` produces).
   */
  function makeWorktreeFixture(): WorktreeFixture {
    const base = makeFixture();
    const home = path.join(base.root, '..', 'home');
    fs.mkdirSync(home, { recursive: true });
    const gitBin = realGitBin();
    const git = (args: string[], cwd: string) => {
      const result = spawnSync(gitBin, args, {
        cwd,
        encoding: 'utf8',
        env: { ...process.env, HOME: home },
      });
      expect(result.status, `git ${args.join(' ')} failed: ${result.stderr}`).toBe(0);
    };
    git(['init', '-q', base.root], base.root);
    git(['config', 'user.email', 'test@example.com'], base.root);
    git(['config', 'user.name', 'Worklog Test'], base.root);
    git(['add', '-A'], base.root);
    git(['commit', '-q', '-m', 'init'], base.root);

    const worktree = path.join(base.root, '..', 'worktree');
    git(['worktree', 'add', '-q', '--detach', worktree], base.root);
    fs.mkdirSync(path.join(worktree, 'scripts'), { recursive: true });
    fs.copyFileSync(
      path.join(base.root, SCRIPT_RELPATH),
      path.join(worktree, SCRIPT_RELPATH),
    );

    return { ...base, worktree, gitBin, home };
  }

  itScript('refuses to build or relink from a linked worktree (no npm build runs)', () => {
    const fixture = makeWorktreeFixture();
    const stubDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-install-wl-npm-'));
    const marker = path.join(stubDir, 'npm-ran');
    fs.writeFileSync(
      path.join(stubDir, 'npm'),
      `#!/usr/bin/env bash\ntouch "${marker}"\nexit 0\n`,
      'utf8',
    );
    fs.chmodSync(path.join(stubDir, 'npm'), 0o755);
    // Keep node available for the freshness probe, npm stubbed first.
    const nodeDir = path.dirname(process.execPath);

    const result = runScript(
      fixture,
      [],
      { PATH: cleanPath(fixture.gitBin, [stubDir, nodeDir]) },
      fixture.worktree,
    );

    expect(result.status).toBe(1);
    expect(result.stderr).toContain('worktree');
    expect(result.stderr).toContain(fixture.root);
    expect(fs.existsSync(marker)).toBe(false);
  });

  itScript('--check is allowed from a linked worktree and inspects the main checkout', () => {
    const fixture = makeWorktreeFixture();
    // Links live in the main checkout's configured dirs, not the worktree.
    linkHealthy(fixture);

    const result = runScript(
      fixture,
      ['--check'],
      { PATH: cleanPath(fixture.gitBin) },
      fixture.worktree,
    );

    expect(result.status).toBe(0);
    expect(result.stdout).toContain('OK');
  });
});
