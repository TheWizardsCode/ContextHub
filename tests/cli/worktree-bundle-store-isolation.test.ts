/**
 * Regression suite: a CLI invocation from a cwd inside a managed worktree
 * (`.worklog/worktrees/<name>`) must never mutate the enclosing (main
 * checkout) repository's store (WL-0MXRPAXUK000P7ZJ, parent epic
 * WL-0MXQU2IW5000PCSD — parent AC 4).
 *
 * ## The incident (PID 283015 signature, 2026-12-17)
 *
 * A runaway fixture process (`wl --json create -t "Concurrent mutation
 * target"`) spun at 100 % CPU for ~10 h holding the production mutation lock
 * (`.worklog/worklog-data.jsonl.lock`) — blocking every `wl` mutation on the
 * host — while 297 `TEST-*` rows landed in the production DB. This suite pins
 * resolution leak 2: a fixture whose cwd is inside a managed worktree resolves
 * to the *enclosing* repository's store.
 *
 * ## Why a worktree cwd resolves to the main checkout store
 *
 * `resolveWorklogDir()` deliberately implements *one store per repo*
 * (SA-0MVE34D9B005TUYJ AC4): when cwd is inside a managed worktree and the
 * worktree's own `.worklog` is the stub `git worktree add` checks out
 * (tracked `config.yaml` only — no `initialized` marker, no `worklog.db`), it
 * skips the stub and returns the enclosing main checkout's `.worklog`. A
 * fixture that runs from inside a worktree — the vitest worker root when a
 * fixture forgets `cwd:`, or a fixture repo built under the worktree —
 * therefore mutates the live DB.
 *
 * The fix is harness-level sandboxing only (sibling item I2,
 * WL-0MXPB8QK000WMKX "Central sandbox choke point with fail-loud diagnostics"):
 * `tests/cli/cli-bundle.ts` (spawn path) and `tests/cli/cli-inproc.ts`
 * (in-process path, routed via `execAsync`) pin every fixture invocation to
 * its own store. `resolveWorklogDir()`'s product behaviour is unchanged.
 *
 * ## RED pin history
 *
 * This item is the test-first slice of the epic: both specs below were
 * RED-pinned with `it.fails` while the sandbox was absent (the `create`
 * resolved to the fixture's enclosing store and failed the row-count
 * assertion). I2 (`WL-0MXRPB8QK000WMKX`) landed the central choke point and
 * flipped both specs to plain `it(`: the sandbox keeps the enclosing store
 * untouched and the assertions are green.
 *
 * Each fixture is a self-contained temp directory (no production store, no git
 * repository) and scrubs `WL_WORKLOG_DIR` from the environment handed to the
 * spawned CLI so a store pointer exported by a driven agent session cannot
 * redirect the fixture into the live store before I1 lands.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import Database from 'better-sqlite3';
import { execAsync, cliPath, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { runCliProcess } from './cli-bundle.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { splitManagedWorktreePath, isInsideWorktreeRoot } from '../../src/worklog-paths.js';

/** Name of the managed worktree directory created under `.worklog/worktrees/`. */
const WORKTREE_NAME = 'wl-WTF-fixture';

/** The store's SQLite database file below `.worklog/`. */
const DB_FILE = 'worklog.db';

/** The store's mutation lock file below `.worklog/`. */
const LOCK_FILE = 'worklog-data.jsonl.lock';

/** Lock state recorded before/after the invocation: absence, or presence + mtime. */
interface LockSnapshot {
  exists: boolean;
  mtimeMs: number | null;
}

interface WorktreeFixture {
  /** Managed worktree root (`<projectRoot>/.worklog/worktrees/<name>`). */
  worktreeRoot: string;
  /** Enclosing "main checkout" project root that owns the store. */
  projectRoot: string;
  /** The enclosing store's `.worklog` directory — must stay untouched. */
  mainWorklogDir: string;
  /** Absolute path of the enclosing store's SQLite database. */
  dbPath: string;
  /** Absolute path of the enclosing store's mutation lock. */
  lockPath: string;
}

/**
 * Environment for fixture CLI invocations.
 *
 * A driven agent session exports `WL_WORKLOG_DIR` pointing at the live store;
 * precedence is flag > env > cwd (`src/worklog-paths.ts`), so an inherited
 * pointer would win over the fixture's cwd and target production. Fixtures
 * must never inherit it.
 */
function fixtureCliEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.WL_WORKLOG_DIR;
  return env;
}

/** Row count straight from the store's SQLite database (no cache, no CLI). */
function countWorkItems(dbPath: string): number {
  const db = new Database(dbPath, { readonly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM workitems').get() as { n: number };
    return row.n;
  } finally {
    db.close();
  }
}

/** Record the lock's absence/presence plus its mtime when present. */
function readLockSnapshot(lockPath: string): LockSnapshot {
  try {
    const stat = fs.statSync(lockPath);
    return { exists: true, mtimeMs: stat.mtimeMs };
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return { exists: false, mtimeMs: null };
    }
    throw err;
  }
}

/**
 * Build a fixture repository with a managed-worktree layout:
 *
 *   <root>/repo/                                   ← enclosing "main checkout"
 *   <root>/repo/.worklog/                          ← genuine store (initialized + worklog.db)
 *   <root>/repo/.worklog/worktrees/<name>/         ← managed worktree root
 *   <root>/repo/.worklog/worktrees/<name>/.worklog/ ← stub checked out by git worktree add
 *
 * The stub carries only the tracked `config.yaml` (no `initialized` marker,
 * no `worklog.db`), mirroring `git worktree add` — the layout the resolver
 * recognises via `splitManagedWorktreePath` / `isInsideWorktreeRoot`.
 */
function makeWorktreeFixture(tempDirs: string[]): WorktreeFixture {
  const root = createTempDir();
  tempDirs.push(root);
  const projectRoot = path.join(root, 'repo');

  // Enclosing (main checkout) store: genuine, with a real SQLite database
  // seeded through the CLI so there is a non-zero row count to protect.
  writeConfig(projectRoot, 'Worktree Fixture', 'WTF');
  writeInitSemaphore(projectRoot);
  const seed = runCliProcess(
    ['--json', 'create', '-t', 'Seed item in the enclosing store', '--no-re-sort'],
    { cwd: projectRoot, env: fixtureCliEnv(), timeout: 60000 },
  );
  expect(seed.status, `fixture seed CLI failed: ${seed.stderr}`).toBe(0);

  // Managed worktree with the tracked `.worklog/config.yaml` stub only.
  const worktreeRoot = path.join(projectRoot, '.worklog', 'worktrees', WORKTREE_NAME);
  writeConfig(worktreeRoot, 'Worktree Fixture', 'WTF');
  expect(fs.existsSync(path.join(worktreeRoot, '.worklog', 'worklog.db'))).toBe(false);
  expect(fs.existsSync(path.join(worktreeRoot, '.worklog', 'initialized'))).toBe(false);

  // The layout is recognised by the same primitives the resolver uses.
  expect(splitManagedWorktreePath(path.resolve(worktreeRoot))).toEqual({
    projectRoot: path.resolve(projectRoot),
    worktreeRoot: path.resolve(worktreeRoot),
  });
  expect(isInsideWorktreeRoot(worktreeRoot)).toBe(true);

  const mainWorklogDir = path.join(projectRoot, '.worklog');
  const dbPath = path.join(mainWorklogDir, DB_FILE);
  expect(fs.existsSync(dbPath)).toBe(true);

  return {
    worktreeRoot,
    projectRoot,
    mainWorklogDir,
    dbPath,
    lockPath: path.join(mainWorklogDir, LOCK_FILE),
  };
}

/**
 * Create a standalone temp store outside the fixture repository, used as a
 * declared sandbox for invocations that run from a worktree cwd.
 */
function makeSandboxStore(tempDirs: string[]): { worklogDir: string; dbPath: string } {
  const root = createTempDir();
  tempDirs.push(root);
  writeConfig(root, 'Worktree Sandbox', 'WTS');
  writeInitSemaphore(root);
  const worklogDir = path.join(root, '.worklog');
  return { worklogDir, dbPath: path.join(worklogDir, DB_FILE) };
}

describe('worktree bundle store isolation (WL-0MXRPAXUK000P7ZJ)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      cleanupTempDir(tempDirs.pop() as string);
    }
  });

  it(
    'bundled CLI with an undeclared sandbox and a stub-worktree cwd is refused loudly, leaving the enclosing main store untouched (cli-bundle.ts)',
    () => {
      // The choke point (WL-0MXRPB8QK000WMKX) refuses an explicit worktree cwd
      // that would cross into the enclosing checkout's store.
      const fixture = makeWorktreeFixture(tempDirs);
      const rowsBefore = countWorkItems(fixture.dbPath);
      const lockBefore = readLockSnapshot(fixture.lockPath);

      const res = runCliProcess(
        ['--json', 'create', '-t', 'Worktree spawn undeclared probe', '--no-re-sort'],
        { cwd: fixture.worktreeRoot, env: fixtureCliEnv(), timeout: 60000 },
      );

      expect(res.status, 'an undeclared worktree-cwd invocation must be refused').toBe(1);
      expect(res.stderr).toContain('[cli-store-sandbox] Refusing CLI invocation');
      // The diagnostic names the resolved (main-checkout) store and the fixture.
      expect(res.stderr).toContain(path.resolve(fixture.mainWorklogDir));
      expect(res.stderr).toContain('tests/cli/worktree-bundle-store-isolation.test.ts');
      expect(
        countWorkItems(fixture.dbPath),
        'enclosing main store worklog.db row count must be unchanged',
      ).toBe(rowsBefore);
      expect(
        readLockSnapshot(fixture.lockPath),
        'enclosing main store worklog-data.jsonl.lock must be untouched (absence/presence + mtime)',
      ).toEqual(lockBefore);
    },
  );

  it(
    'bundled CLI spawned with cwd inside a managed worktree runs against its declared sandbox and leaves the enclosing main store untouched (cli-bundle.ts)',
    () => {
      const fixture = makeWorktreeFixture(tempDirs);
      const sandbox = makeSandboxStore(tempDirs);
      const rowsBefore = countWorkItems(fixture.dbPath);
      const lockBefore = readLockSnapshot(fixture.lockPath);

      const res = runCliProcess(
        ['--json', 'create', '-t', 'Worktree spawn leak probe', '--no-re-sort'],
        { cwd: fixture.worktreeRoot, worklogDir: sandbox.worklogDir, env: fixtureCliEnv(), timeout: 60000 },
      );

      expect(
        res.status,
        `bundled CLI must actually run from the worktree cwd: ${res.stderr}`,
      ).toBe(0);
      // The row landed in the declared sandbox store, proving the bundle ran
      // rather than being refused pre-spawn.
      expect(
        countWorkItems(sandbox.dbPath),
        'the created row must land in the declared sandbox store',
      ).toBe(1);
      expect(
        countWorkItems(fixture.dbPath),
        'enclosing main store worklog.db row count must be unchanged',
      ).toBe(rowsBefore);
      expect(
        readLockSnapshot(fixture.lockPath),
        'enclosing main store worklog-data.jsonl.lock must be untouched (absence/presence + mtime)',
      ).toEqual(lockBefore);
    },
  );

  it(
    'in-process CLI routing with cwd inside a managed worktree runs against its declared sandbox and leaves the enclosing main store untouched (cli-inproc.ts)',
    async () => {
      const fixture = makeWorktreeFixture(tempDirs);
      const sandbox = makeSandboxStore(tempDirs);
      const rowsBefore = countWorkItems(fixture.dbPath);
      const lockBefore = readLockSnapshot(fixture.lockPath);

      await execAsync(
        `tsx ${cliPath} --json create -t "Worktree inproc leak probe" --no-re-sort`,
        { cwd: fixture.worktreeRoot, worklogDir: sandbox.worklogDir, env: fixtureCliEnv(), timeout: 45000 },
      );

      expect(
        countWorkItems(sandbox.dbPath),
        'the created row must land in the declared sandbox store',
      ).toBe(1);
      expect(
        countWorkItems(fixture.dbPath),
        'enclosing main store worklog.db row count must be unchanged',
      ).toBe(rowsBefore);
      expect(
        readLockSnapshot(fixture.lockPath),
        'enclosing main store worklog-data.jsonl.lock must be untouched (absence/presence + mtime)',
      ).toEqual(lockBefore);
    },
  );
});
