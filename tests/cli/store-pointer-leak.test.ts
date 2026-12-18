/**
 * Regression suite: a leaked store pointer must never redirect a fixture's CLI
 * invocation into the live store (WL-0MXRPAUFW008TVN0, parent epic
 * WL-0MXQU2IW5000PCSD — parent AC 5).
 *
 * ## The incident (PID 283015 signature, 2026-12-17)
 *
 * `WL_WORKLOG_DIR` is a store pointer honoured by the `wl` CLI *above* cwd
 * discovery (`src/worklog-paths.ts::applyWorklogDirOverrideFromArgv`,
 * precedence flag > env > cwd, WL-0MXNREW6F0059ZB0). A driven agent session
 * exports it (`implement.py drive` child-env injection), so any fixture
 * spawned from such a session — including one whose cwd is a pristine temp
 * dir with no `.worklog` — resolves the host project's store instead of its
 * own: 297 `TEST-*` rows landed in the production DB and a runaway fixture
 * (PID 283015) held the production mutation lock for ~10 hours even though
 * its cwd was `/var/tmp/pi-test-1000/.../local`.
 *
 * The observed fixtures came from the bundled-CLI test path
 * (`tests/cli/cli-bundle.ts` → `.worklog/test-cli-bundles/<pid>/app/src/cli.mjs`,
 * spawned by `runCliProcess()` / `rewriteCliCommandToBundle()`). The bundle
 * carries no store sandbox of its own.
 *
 * ## Two-layer contract (mirrors the WL-0MVWRR4GD001M9LA precedent)
 *
 * The runner-side scrub (`scrub_store_pointers` in the agent framework's
 * `skill/shared/store_pointer_env.py`) is not enough on its own: a direct
 * `vitest run` from a driven session bypasses the test runner. So the repo
 * scrubs the pointer at two independent layers:
 *
 *   (a) suite-wide (`tests/setup-tests.ts`): delete every `STORE_POINTER_ENV_VARS`
 *       entry before any test file runs, alongside the nine `GIT_*` repository
 *       overrides; and
 *   (b) per invocation (`tests/cli/cli-helpers.ts` + `tests/cli/git-helpers.ts`):
 *       scrub the pointer from the environment each helper hands to the CLI/git
 *       process, so a pointer set *after* the setup ran (or by the enclosing
 *       gate) still cannot leak.
 *
 * `STORE_POINTER_ENV_VARS` currently has the sole entry `WL_WORKLOG_DIR`
 * (recorded assumption — the agent-framework constant is also a single entry).
 * A future entry must be added to this list too, forcing both scrub layers to
 * cover it.
 *
 * ## RED pins
 *
 * This item is the test-first slice of the epic: the sibling implementation
 * item (I1, WL-0MXRPB56O005N6R3 "Suite-wide store-pointer scrub in test
 * harness") lands the scrub. Every spec below is RED-pinned with `it.fails`
 * so the tree stays green while the scrub is absent; I1 flips `it.fails(` → `it(`
 * as it lands each layer. Each pin documents which half makes it go green.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { execWithInput, writeConfig, writeInitSemaphore, cliPath } from './cli-helpers.js';
import { fixtureGitEnv } from './git-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SETUP_PATH = path.join(repoRoot, 'tests', 'setup-tests.ts');

/**
 * The store-pointer set both scrub layers must cover. Mirrors the
 * agent-framework constant `skill/shared/store_pointer_env.py::STORE_POINTER_ENV_VARS`
 * (sole entry `WL_WORKLOG_DIR` today). Extend here together with both layers.
 */
const STORE_POINTER_ENV_VARS: readonly string[] = ['WL_WORKLOG_DIR'];

/** Drop `//` and block comments so prose mentioning a variable is not matched. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
}

/**
 * Does `tests/setup-tests.ts` name the variable as a scrub target?
 *
 * The setup file is evaluated by vitest *before* any test file, so its effect
 * cannot be re-observed from inside a test; like
 * `tests/unit/global-setup-isolation.test.ts`, this pins the setup contract at
 * the source level. A scrub list entry (`'WL_WORKLOG_DIR'`) or a direct
 * `delete process.env.WL_WORKLOG_DIR` both count.
 */
function setupNamesStorePointer(code: string, name: string): boolean {
  const quoted = new RegExp(`['"\`]${name}['"\`]`).test(code);
  const directDelete = new RegExp(`delete\\s+process\\.env\\.${name}\\b`).test(code);
  return quoted || directDelete;
}

/** Recursive snapshot of a store directory (relative path → size + mtime). */
function snapshotStore(storeDir: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const walk = (dir: string, prefix: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = prefix ? `${prefix}${path.sep}${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(full, rel);
      } else {
        const stat = fs.statSync(full);
        snapshot[rel] = `${stat.size}:${stat.mtimeMs}`;
      }
    }
  };
  if (fs.existsSync(storeDir)) walk(storeDir, '');
  return snapshot;
}

describe('store-pointer leak regression (WL-0MXRPAUFW008TVN0)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop() as string;
      cleanupTempDir(dir);
    }
  });

  function makeTempDir(): string {
    const dir = createTempDir();
    tempDirs.push(dir);
    return dir;
  }

  /** A fully initialised decoy store — what a leaked pointer resolves to. */
  function makeDecoyStore(): string {
    const dir = makeTempDir();
    writeConfig(dir, 'Decoy Project', 'DECOY');
    writeInitSemaphore(dir);
    return path.join(dir, '.worklog');
  }

  describe('layer (a): vitest setup (tests/setup-tests.ts)', () => {
    it.fails(
      'deletes every store-pointer variable before any test file runs',
      () => {
        // RED-pinned until I1 (WL-0MXRPB56O005N6R3) adds the store-pointer
        // scrub to tests/setup-tests.ts alongside the GIT_* overrides.
        const code = stripComments(fs.readFileSync(SETUP_PATH, 'utf8'));
        // The setup scrub mechanism exists today (the GIT_* override loop).
        expect(code).toMatch(/delete\s+process\.env/);
        for (const name of STORE_POINTER_ENV_VARS) {
          expect(setupNamesStorePointer(code, name), `${name} must be scrubbed by setup-tests.ts`).toBe(true);
        }
      },
    );
  });

  describe('layer (b): per-invocation helper scrub', () => {
    it.fails(
      'cli-helpers execWithInput scrubs WL_WORKLOG_DIR from the spawned environment',
      async () => {
        // RED-pinned until I1 extends the cli-helpers env plumbing: execAsync
        // already scrubs (WL-0MXPCY8XU005ELFX), execWithInput does not yet.
        const decoy = makeDecoyStore();
        const previous = process.env.WL_WORKLOG_DIR;
        process.env.WL_WORKLOG_DIR = decoy;
        try {
          const { stdout } = await execWithInput(
            `node -p "process.env.WL_WORKLOG_DIR ?? 'UNSET'"`,
            '',
            { cwd: makeTempDir() },
          );
          expect(stdout.trim()).toBe('UNSET');
        } finally {
          if (previous === undefined) delete process.env.WL_WORKLOG_DIR;
          else process.env.WL_WORKLOG_DIR = previous;
        }
      },
    );

    it.fails(
      'git-helpers fixtureGitEnv scrubs the store-pointer list from the fixture environment',
      () => {
        // RED-pinned until I1 extends the git-helpers per-invocation scrub list.
        const decoy = makeDecoyStore();
        const previous = process.env.WL_WORKLOG_DIR;
        process.env.WL_WORKLOG_DIR = decoy;
        try {
          const env: Record<string, string | undefined> = fixtureGitEnv();
          for (const name of STORE_POINTER_ENV_VARS) {
            expect(env[name], `${name} must not reach a fixture command`).toBeUndefined();
          }
        } finally {
          if (previous === undefined) delete process.env.WL_WORKLOG_DIR;
          else process.env.WL_WORKLOG_DIR = previous;
        }
      },
    );
  });

  describe('PID 283015 signature: pristine temp cwd with a leaked pointer', () => {
    it.fails(
      'creates its own sandbox store and writes zero rows to the decoy store',
      async () => {
        // RED-pinned until I1: with the pointer scrubbed per invocation the
        // bundled CLI resolves cwd discovery (`<cwd>/.worklog`) and never the
        // decoy. Until then the leaked pointer wins over cwd and the `create`
        // below writes a DECOY-* row into the decoy store.
        const decoyWorklogDir = makeDecoyStore();
        const decoyBefore = snapshotStore(decoyWorklogDir);

        // Pristine cwd: no `.worklog` of its own.
        const pristineCwd = makeTempDir();
        expect(fs.existsSync(path.join(pristineCwd, '.worklog'))).toBe(false);

        const previous = process.env.WL_WORKLOG_DIR;
        process.env.WL_WORKLOG_DIR = decoyWorklogDir;
        try {
          // `execWithInput` routes the `tsx <cliPath>` command through
          // `rewriteCliCommandToBundle()` — the bundled CLI subprocess (with
          // the established tsx fail-soft fallback, WL-0MVF9JJUH0077OB8).
          const initResult = await execWithInput(
            `tsx ${cliPath} --json init --project-name "Sandbox Store" --prefix SBX ` +
              `--auto-export no --auto-sync no --workflow-inline no ` +
              `--agents-template skip --stats-plugin-overwrite no`,
            '',
            { cwd: pristineCwd, timeout: 45000 },
          );
          expect(initResult.exitCode).toBe(0);

          const createResult = await execWithInput(
            `tsx ${cliPath} --json create -t "Own-store item" --no-re-sort`,
            '',
            { cwd: pristineCwd, timeout: 45000 },
          );
          expect(createResult.exitCode).toBe(0);
          const { workItem } = JSON.parse(createResult.stdout);

          // The invocation created its own sandbox store in the pristine cwd.
          expect(fs.existsSync(path.join(pristineCwd, '.worklog', 'worklog.db'))).toBe(true);
          expect(workItem.id.startsWith('SBX-')).toBe(true);
          expect(workItem.id.startsWith('DECOY-')).toBe(false);
        } finally {
          if (previous === undefined) delete process.env.WL_WORKLOG_DIR;
          else process.env.WL_WORKLOG_DIR = previous;
        }

        // Zero rows written to the decoy store: every decoy file is unchanged.
        expect(snapshotStore(decoyWorklogDir)).toEqual(decoyBefore);
      },
    );
  });
});
