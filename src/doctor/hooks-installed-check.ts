/**
 * hooks-installed-check — detect worklog-managed git hooks that were never
 * installed in the repository's effective hooks directory.
 *
 * `wl init` can run before `git init`: every hook installer in
 * `src/commands/init.hooks.ts` then bails with `not a git repository`, so the
 * pre-push gate, the post-pull wrappers and the committed `.githooks/` tree are
 * never created and nothing tells the user (WL-0MWIGQ6P0003SVSE).
 *
 * This module answers the read-only question the root `wl doctor` needs: are the
 * worklog hooks present in the directory git actually uses? Detection is
 * deliberately independent of `.githooks/` — a repository whose committed hooks
 * directory was never created must still be flagged — and uses
 * `git rev-parse --git-path hooks`, so a linked worktree resolves the shared
 * common git dir and a `core.hooksPath` project resolves its configured
 * directory.
 *
 * Read-only by construction. The `--fix` path in
 * `src/commands/doctor/validate.ts` reuses the `wl init` installers, so the
 * installed content can never drift from the canonical templates
 * (`PRE_PUSH_HOOK_CONTENT`).
 */

import * as fs from 'fs';
import * as path from 'path';
import { execSync } from 'child_process';
import { hookMarkerVersion } from './hook-upgrade.js';

/**
 * Hook files a correct `wl init` writes into the effective hooks directory:
 * `installPrePushHook()` (pre-push), `installPostPullHooks()` (the three
 * post-* wrappers plus the central `worklog-post-pull` script) and
 * `installCommittedHooks()` (the same set under `.githooks/`).
 */
export const WORKLOG_MANAGED_HOOKS = [
  'pre-push',
  'post-merge',
  'post-checkout',
  'post-rewrite',
  'worklog-post-pull',
] as const;

export type WorklogManagedHook = (typeof WORKLOG_MANAGED_HOOKS)[number];

/** The `hooks.not-installed` finding check id. */
export const HOOKS_NOT_INSTALLED_CHECK_ID = 'hooks.not-installed';

/** A worklog-managed hook that is absent from the effective hooks directory. */
export interface MissingWorklogHook {
  name: WorklogManagedHook;
  path: string;
}

/**
 * A file occupying a worklog hook's path that is not worklog-managed. The
 * installers refuse to overwrite these, so they can only be reported.
 */
export interface ForeignHookFile {
  name: WorklogManagedHook;
  path: string;
}

/** Result of the read-only hooks-installed probe. */
export interface HooksInstalledState {
  /** True only when the working directory is inside a real git work tree. */
  inGitWorkTree: boolean;
  /** Repository root, or `null` when outside a work tree. */
  repoRoot: string | null;
  /** Directory git uses for hooks (`core.hooksPath`, else the common hooks dir). */
  hooksDir: string | null;
  /** Worklog hooks absent from {@link hooksDir}. */
  missing: MissingWorklogHook[];
  /** Files at a worklog hook's path that are not worklog-managed. */
  foreign: ForeignHookFile[];
  /** True when there is something for `wl doctor` to report. */
  hasGap: boolean;
}

/** A synthetic `wl doctor` finding for missing worklog hooks. */
export interface HooksNotInstalledFinding {
  checkId: string;
  type: string;
  severity: string;
  itemId: null;
  message: string;
  proposedFix: null;
  safe: boolean;
  context: Record<string, unknown>;
}

const EMPTY_STATE: HooksInstalledState = {
  inGitWorkTree: false,
  repoRoot: null,
  hooksDir: null,
  missing: [],
  foreign: [],
  hasGap: false,
};

/** Run a read-only git command, returning trimmed stdout or `null` on failure. */
function git(args: string): string | null {
  try {
    return execSync(`git ${args}`, {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

/**
 * Resolve the repository root, or `null` when not inside a git work tree.
 *
 * The `.git` presence check hardens the probe against environments that report
 * a work tree without repository metadata (for example the suite's PATH shim,
 * which falls back to the current directory): a real work tree always has a
 * `.git` directory (main checkout) or file (linked worktree/submodule), and a
 * bare repository has no work tree at all.
 */
function resolveRepoRoot(): string | null {
  if (git('rev-parse --is-inside-work-tree') === null) return null;
  const root = git('rev-parse --show-toplevel');
  if (!root) return null;
  if (!fs.existsSync(path.join(root, '.git'))) return null;
  return root;
}

/**
 * Resolve the directory git actually reads hooks from.
 *
 * `git rev-parse --git-path hooks` honours `core.hooksPath` and, in a linked
 * worktree, resolves the shared common git dir. The explicit fallbacks keep the
 * probe working on an older git or a restricted environment.
 */
function resolveHooksDir(repoRoot: string): string {
  const gitPath = git('rev-parse --git-path hooks');
  if (gitPath) {
    return path.isAbsolute(gitPath) ? gitPath : path.join(repoRoot, gitPath);
  }
  const configured = git('config core.hooksPath');
  if (configured) {
    return path.isAbsolute(configured) ? configured : path.join(repoRoot, configured);
  }
  return path.join(repoRoot, '.git', 'hooks');
}

/**
 * Probe the repository for worklog-managed hooks that were never installed.
 *
 * Read-only and best-effort: a non-git directory, a missing hooks directory or
 * an unreadable hook file degrades to the relevant classification instead of
 * throwing. A hook is "worklog-managed" when its content carries a
 * `worklog:<kind>-hook:vN` marker (`hookMarkerVersion()`), so a pre-existing
 * user hook is reported as foreign rather than overwritten.
 */
export function detectMissingWorklogHooks(): HooksInstalledState {
  const repoRoot = resolveRepoRoot();
  if (!repoRoot) return { ...EMPTY_STATE };

  const hooksDir = resolveHooksDir(repoRoot);
  const missing: MissingWorklogHook[] = [];
  const foreign: ForeignHookFile[] = [];

  for (const name of WORKLOG_MANAGED_HOOKS) {
    const hookPath = path.join(hooksDir, name);
    if (!fs.existsSync(hookPath)) {
      missing.push({ name, path: hookPath });
      continue;
    }
    let content = '';
    try {
      content = fs.readFileSync(hookPath, 'utf8');
    } catch {
      // Unreadable file: treat as foreign (it is present and we cannot prove
      // it is worklog-managed, so it must never be reported as installable).
      foreign.push({ name, path: hookPath });
      continue;
    }
    if (hookMarkerVersion(content) === null) {
      foreign.push({ name, path: hookPath });
    }
  }

  return {
    inGitWorkTree: true,
    repoRoot,
    hooksDir,
    missing,
    foreign,
    hasGap: missing.length > 0 || foreign.length > 0,
  };
}

/**
 * Render a `hooks.not-installed` finding for the probe result, or `null` when
 * there is nothing to report (outside a work tree, or every hook is present and
 * worklog-managed).
 */
export function buildHooksNotInstalledFinding(
  state: HooksInstalledState,
): HooksNotInstalledFinding | null {
  if (!state.inGitWorkTree || !state.hasGap) return null;

  const missingNames = state.missing.map(h => h.name);
  const foreignNames = state.foreign.map(h => h.name);
  const parts: string[] = [];
  if (missingNames.length > 0) {
    parts.push(`missing: ${missingNames.join(', ')}`);
  }
  if (foreignNames.length > 0) {
    parts.push(
      `left untouched (pre-existing non-worklog hook, never overwritten): ${foreignNames.join(', ')}`,
    );
  }

  return {
    checkId: HOOKS_NOT_INSTALLED_CHECK_ID,
    type: 'hooks-not-installed',
    severity: 'warning',
    itemId: null,
    message:
      `Worklog git hooks are not installed in ${state.hooksDir} — ${parts.join('; ')}. ` +
      'Run `wl doctor --fix` (or `wl init`) to install them.',
    proposedFix: null,
    safe: false,
    context: {
      hooksDir: state.hooksDir,
      missingHooks: missingNames,
      foreignHooks: foreignNames,
      missing: state.missing,
      foreign: state.foreign,
    },
  };
}
