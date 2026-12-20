/**
 * Fixture store-sandbox resolution for the shared CLI test harnesses
 * (WL-0MXRPB8QK000WMKX, parent epic WL-0MXQU2IW5000PCSD).
 *
 * `tests/cli/cli-bundle.ts` (spawn path) and `tests/cli/cli-inproc.ts`
 * (in-process path) are the single places that establish a fixture's store.
 * This module holds the shared resolution/validation logic they both call:
 * every invocation is pinned to an explicit `--worklog-dir` (spawn) or
 * `setWorklogDirOverride()` (in-process) unless the caller declared one itself
 * or explicitly opted out via the auditable `OPT_OUT_FILES` convention
 * (`tests/unit/cli-store-sandbox-guard.ts`, WL-0MXRPB1NW007ECTE).
 *
 * ## Why
 *
 * Two independent resolution leaks let fixtures mutate the live store
 * (context: WL-0MXRPAUFW008TVN0, WL-0MXRPAXUK000P7ZJ):
 *
 *  1. an inherited `WL_WORKLOG_DIR` pointer is honoured above cwd discovery
 *     (`src/worklog-paths.ts::applyWorklogDirOverrideFromArgv`); and
 *  2. `resolveWorklogDir()`'s one-store-per-repo rule deliberately routes a
 *     managed-worktree stub (`.worklog/worktrees/<name>`) to the enclosing
 *     checkout's store.
 *
 * The runner-side pointer scrub and the suite-wide/per-invocation pointer
 * scrubs already exist; this module closes the cwd/worktree path and fails
 * loudly whenever an invocation would resolve outside its declared sandbox —
 * or to the enclosing repository's real `.worklog` — instead of mutating it
 * silently.
 *
 * ## Cost
 *
 * Resolution is pure filesystem path/marker inspection: no per-spawn `git` or
 * `wl` shelling out and no per-spawn `wl init`. The shared fallback sandbox
 * store is created once per worker process, so the bundled-CLI speed-up
 * (WL-0MVF9JJUH0077OB8) is preserved.
 */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  isGenuineWorklogStore,
  splitManagedWorktreePath,
} from '../../src/worklog-paths.js';
import { STORE_POINTER_ENV_VARS } from './store-pointer-env.js';

/** Repository checkout root that owns this helper (`tests/cli/` → root). */
export const CHECKOUT_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

/** Central helper modules skipped when naming the fixture/call site. */
const CENTRAL_HELPER_BASENAMES = new Set([
  'store-sandbox.ts',
  'cli-bundle.ts',
  'cli-inproc.ts',
  'cli-helpers.ts',
]);

/** One source of a declared store on an invocation. */
export interface SandboxDeclaration {
  /** The store path exactly as declared (unresolved). */
  value: string;
  /** True when it came from an argv `--worklog-dir` flag (already in args). */
  fromArgv: boolean;
}

/** What a `runCliProcess()` / in-process invocation should target. */
export interface SandboxDecision {
  ok: boolean;
  /** Resolved `.worklog` store the invocation must target. */
  worklogDir?: string;
  /** True when the harness must supply the store (not already in argv). */
  inject?: boolean;
  /** True when the caller explicitly opted out (`sandbox: false`). */
  optedOut?: boolean;
  /** User-facing diagnostic when `ok` is false. */
  diagnostic?: string;
}

/** Inputs to {@link resolveStoreSandbox}. */
export interface SandboxRequest {
  /** Invocation argv (after the CLI entry), for spawn/in-process array paths. */
  args?: string[];
  /** Invocation command string, for rewrite/shell paths. */
  command?: string;
  /** Explicit cwd passed by the caller, when any. */
  cwd?: string;
  /** Whether `cwd` was explicitly passed (not just `process.cwd()`). */
  cwdIsExplicit?: boolean;
  /** Explicit store option (`worklogDir` / `sandbox: <path>`). */
  worklogDir?: string;
  /** Explicit opt-out (`sandbox: false`), audited by the static guard. */
  optOut?: boolean;
  /** Caller stack label override (used by tests of the resolver). */
  fixture?: string;
}

/** Compute the actual repository root(s) this helper runs inside. */
function actualCheckoutRoots(): string[] {
  const roots = [CHECKOUT_ROOT];
  const split = splitManagedWorktreePath(CHECKOUT_ROOT);
  if (split) roots.push(path.resolve(split.projectRoot));
  return [...new Set(roots.map((root) => path.resolve(root)))];
}

/**
 * Every `.worklog` directory belonging to the enclosing repository checkout
 * (the managed worktree's stub and the main checkout's genuine store). A test
 * fixture must never mutate either.
 */
export function protectedWorklogStores(): string[] {
  return actualCheckoutRoots().map((root) => path.join(root, '.worklog'));
}

/** True when `child` is `parent` itself or resides beneath it. */
function isInsidePath(child: string, parent: string): boolean {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

/** True when `storePath` is (inside) the enclosing repository's real store. */
export function isProtectedStore(storePath: string): boolean {
  const resolved = path.resolve(storePath);
  return protectedWorklogStores().some((store) => isInsidePath(resolved, store));
}

/** True when `cwd` lies inside the actual checkout or its managed worktree. */
function isInsideActualCheckout(cwd: string): boolean {
  const resolved = path.resolve(cwd);
  return actualCheckoutRoots().some((root) => isInsidePath(resolved, root));
}

/** Parse `--worklog-dir <path>` / `--worklog-dir=<path>` from argv tokens. */
function parseWorklogDirFlag(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--worklog-dir') {
      const value = args[i + 1];
      if (value !== undefined) return value;
    } else if (arg.startsWith('--worklog-dir=')) {
      const value = arg.slice('--worklog-dir='.length);
      if (value !== '') return value;
    }
  }
  return undefined;
}

/** Split a shell command line the same way the in-process harness does. */
export function splitCommandTokens(command: string): string[] {
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  const tokens: string[] = [];
  let match: RegExpExecArray | null;
  while ((match = re.exec(command)) !== null) {
    if (match[1] !== undefined) tokens.push(match[1]);
    else if (match[2] !== undefined) tokens.push(match[2]);
    else if (match[3] !== undefined) tokens.push(match[3]);
  }
  return tokens;
}

/** Extract a CLI-relative argv from a shell command line. */
function argsFromCommand(command: string): string[] {
  const tokens = splitCommandTokens(command);
  const cliIndex = tokens.findIndex((token) =>
    token.endsWith(path.join('src', 'cli.ts')),
  );
  return cliIndex >= 0 ? tokens.slice(cliIndex + 1) : tokens;
}

/** The first declaration found on the invocation, if any. */
function findDeclaration(request: SandboxRequest): SandboxDeclaration | undefined {
  const args = request.args ?? (request.command !== undefined ? argsFromCommand(request.command) : []);
  const fromArgv = parseWorklogDirFlag(args);
  if (fromArgv !== undefined) return { value: fromArgv, fromArgv: true };
  if (request.worklogDir !== undefined && request.worklogDir !== '') {
    return { value: request.worklogDir, fromArgv: false };
  }
  return undefined;
}

/** A `.worklog/` is a valid store root when it carries a `wl init` marker. */
function hasConfigMarker(wlDir: string): boolean {
  return (
    fs.existsSync(path.join(wlDir, 'config.yaml')) ||
    fs.existsSync(path.join(wlDir, 'initialized'))
  );
}

/** Pure (no-git) equivalent of the shared resolver walk for temp fixtures. */
function findFixtureWorklogRoot(startDir: string): string | undefined {
  let dir = path.resolve(startDir);
  const root = path.parse(dir).root;
  const inManagedWorktreeMarker = `${path.sep}${path.join('.worklog', 'worktrees')}${path.sep}`;
  while (true) {
    const wlDir = path.join(dir, '.worklog');
    if (fs.existsSync(wlDir)) {
      if (hasConfigMarker(wlDir)) return dir;
      const containerStub =
        fs.existsSync(path.join(wlDir, 'worktrees')) &&
        !fs.existsSync(path.join(wlDir, 'config.yaml')) &&
        !fs.existsSync(path.join(wlDir, 'initialized'));
      if (!containerStub && !`${dir}${path.sep}`.includes(inManagedWorktreeMarker)) break;
    }
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}

/**
 * Resolve the store an undeclared invocation with this cwd would target.
 *
 * Mirrors the product's one-store-per-repo rule for managed worktrees without
 * calling git: a genuine worktree-local store is honoured; a worktree stub
 * that would fall through to the main checkout is reported as `outside`
 * (the leak path); no store at all is `missing`.
 */
function resolveCwdStore(cwd: string):
  | { kind: 'store'; worklogDir: string }
  | { kind: 'outside'; worklogDir: string; declared: string }
  | { kind: 'missing'; declared: string } {
  const resolvedCwd = path.resolve(cwd);
  const split = splitManagedWorktreePath(resolvedCwd);
  if (split) {
    const candidate = path.join(split.worktreeRoot, '.worklog');
    if (isGenuineWorklogStore(candidate)) {
      return { kind: 'store', worklogDir: candidate };
    }
    const mainWorklogDir = path.join(split.projectRoot, '.worklog');
    if (isGenuineWorklogStore(mainWorklogDir)) {
      return { kind: 'outside', worklogDir: mainWorklogDir, declared: candidate };
    }
    return { kind: 'missing', declared: candidate };
  }

  const root = findFixtureWorklogRoot(resolvedCwd);
  const worklogDir = root
    ? path.join(root, '.worklog')
    : path.join(resolvedCwd, '.worklog');
  return { kind: 'store', worklogDir };
}

/** Shared per-process fallback sandbox store (created lazily, once). */
let sharedSandboxStore: string | null = null;

/**
 * The temporary store used when an invocation supplies neither an explicit
 * store nor a cwd pointing at a safe fixture store. Created once per worker
 * process so the harness stays fast.
 */
export function sharedTempSandboxStore(): string {
  if (sharedSandboxStore) return sharedSandboxStore;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-cli-sandbox-'));
  const store = path.join(base, '.worklog');
  fs.mkdirSync(store, { recursive: true });
  sharedSandboxStore = store;
  process.once('exit', () => {
    try {
      fs.rmSync(base, { recursive: true, force: true });
    } catch {
      // Best effort; a leftover temp dir is harmless.
    }
  });
  return store;
}

/** Name the test file/line that called the harness (fixture/call site). */
export function captureCallSite(): string {
  const stack = new Error().stack?.split('\n').slice(1) ?? [];
  for (const frame of stack) {
    const match = frame.match(/(?:\(|\s)([^()\s]+\.(?:ts|tsx|js|mjs)):(\d+):(\d+)\)?/);
    if (!match) continue;
    const file = match[1];
    const base = path.basename(file);
    if (CENTRAL_HELPER_BASENAMES.has(base)) continue;
    if (file.includes(`${path.sep}node_modules${path.sep}`)) continue;
    if (file.startsWith('node:')) continue;
    const rel = path.relative(CHECKOUT_ROOT, file);
    const shown = rel && !rel.startsWith('..') ? rel : file;
    return `${shown.split(path.sep).join('/')}:${match[2]}`;
  }
  return 'unknown call site';
}

/** Build an actionable refusal message naming paths and fixture/call site. */
function refusal(
  reason: string,
  details: {
    fixture: string;
    declared?: string;
    resolved?: string;
    cwd?: string;
  },
): string {
  const lines = [
    `[cli-store-sandbox] Refusing CLI invocation from ${details.fixture}: ${reason}`,
  ];
  if (details.cwd) lines.push(`  cwd:              ${path.resolve(details.cwd)}`);
  if (details.declared) lines.push(`  declared sandbox: ${path.resolve(details.declared)}`);
  if (details.resolved) lines.push(`  resolved store:   ${path.resolve(details.resolved)}`);
  lines.push(
    '  A test fixture must never resolve outside its declared sandbox or to the ' +
      'enclosing repository\'s real .worklog.',
  );
  lines.push(
    '  Fix: pass --worklog-dir <fixture store> / a worklogDir option, or add the ' +
      'file to OPT_OUT_FILES (tests/unit/cli-store-sandbox-guard.ts) with a reason.',
  );
  return lines.join('\n');
}

/**
 * Decide which fixture store an invocation targets and whether it is safe.
 *
 * - explicit declaration (`--worklog-dir` / `worklogDir`) wins and is validated
 *   against the enclosing repository's real store;
 * - otherwise the cwd's fixture store is used when the cwd is a safe temp
 *   fixture (including a deliberately initialised worktree store);
 * - an explicit cwd inside the real checkout, or one that would cross a
 *   managed-worktree stub into the main checkout store, fails loudly;
 * - an implicit cwd inside the real checkout (e.g. the vitest worker root when
 *   spawning a `--help` check) falls back to the shared temporary sandbox.
 */
export function resolveStoreSandbox(request: SandboxRequest): SandboxDecision {
  const fixture = request.fixture ?? captureCallSite();
  const cwdExplicit = request.cwdIsExplicit ?? request.cwd !== undefined;
  const effectiveCwd = path.resolve(request.cwd ?? process.cwd());

  if (request.optOut) {
    return { ok: true, inject: false, optedOut: true };
  }

  const declaration = findDeclaration(request);
  if (declaration) {
    const resolvedStore = path.resolve(effectiveCwd, declaration.value);
    if (isProtectedStore(resolvedStore)) {
      return {
        ok: false,
        diagnostic: refusal(
          'the declared store is (inside) the enclosing repository\'s real .worklog',
          {
            fixture,
            declared: resolvedStore,
            resolved: resolvedStore,
            cwd: effectiveCwd,
          },
        ),
      };
    }
    return {
      ok: true,
      worklogDir: resolvedStore,
      inject: !declaration.fromArgv,
      optedOut: false,
    };
  }

  // Implicit cwd inside the real checkout (worker root): never inspect or
  // derive the production store — supply a temporary sandbox instead.
  if (isInsideActualCheckout(effectiveCwd)) {
    if (!cwdExplicit) {
      return {
        ok: true,
        worklogDir: sharedTempSandboxStore(),
        inject: true,
        optedOut: false,
      };
    }
    const productResolved = resolveCwdStore(effectiveCwd);
    const resolved =
      productResolved.kind === 'store' || productResolved.kind === 'outside'
        ? productResolved.worklogDir
        : path.join(
            splitManagedWorktreePath(effectiveCwd)?.projectRoot ??
              path.resolve(CHECKOUT_ROOT),
            '.worklog',
          );
    return {
      ok: false,
      diagnostic: refusal(
        'the invocation cwd is inside the enclosing repository checkout and would resolve its real store',
        {
          fixture,
          declared: path.join(effectiveCwd, '.worklog'),
          resolved,
          cwd: effectiveCwd,
        },
      ),
    };
  }

  const resolved = resolveCwdStore(effectiveCwd);
  if (resolved.kind === 'outside') {
    if (!cwdExplicit) {
      return {
        ok: true,
        worklogDir: sharedTempSandboxStore(),
        inject: true,
        optedOut: false,
      };
    }
    return {
      ok: false,
      diagnostic: refusal(
        'cwd is inside a managed worktree whose own .worklog is a stub, so the CLI would resolve the enclosing checkout\'s store (the worktree → main-checkout rule)',
        {
          fixture,
          declared: resolved.declared,
          resolved: resolved.worklogDir,
          cwd: effectiveCwd,
        },
      ),
    };
  }

  if (resolved.kind === 'missing') {
    if (!cwdExplicit) {
      return {
        ok: true,
        worklogDir: sharedTempSandboxStore(),
        inject: true,
        optedOut: false,
      };
    }
    return {
      ok: false,
      diagnostic: refusal(
        'cwd is inside a managed worktree with neither a genuine worktree store nor a main-checkout store',
        {
          fixture,
          declared: resolved.declared,
          cwd: effectiveCwd,
        },
      ),
    };
  }

  if (isProtectedStore(resolved.worklogDir)) {
    if (!cwdExplicit) {
      return {
        ok: true,
        worklogDir: sharedTempSandboxStore(),
        inject: true,
        optedOut: false,
      };
    }
    return {
      ok: false,
      diagnostic: refusal(
        'the resolved fixture store is the enclosing repository\'s real .worklog',
        {
          fixture,
          declared: path.join(effectiveCwd, '.worklog'),
          resolved: resolved.worklogDir,
          cwd: effectiveCwd,
        },
      ),
    };
  }

  return {
    ok: true,
    worklogDir: resolved.worklogDir,
    inject: true,
    optedOut: false,
  };
}

/** Copy an environment with every worklog store pointer removed. */
export function scrubStorePointers(
  env: NodeJS.ProcessEnv = process.env,
): Record<string, string | undefined> {
  const copy: Record<string, string | undefined> = { ...env };
  for (const name of STORE_POINTER_ENV_VARS) delete copy[name];
  return copy;
}

/** Quote a shell argument for the current platform's shell. */
export function quoteShellArg(value: string): string {
  if (process.platform === 'win32') {
    return `"${value.replace(/"/g, '\\"')}"`;
  }
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** True when the caller explicitly opted out with `sandbox: false`. */
export function isSandboxOptOut(options: Record<string, unknown> | undefined): boolean {
  return options?.sandbox === false;
}

/** The explicit `worklogDir` option / string `sandbox` option, if present. */
export function declaredWorklogDirOption(
  options: Record<string, unknown> | undefined,
): string | undefined {
  if (!options) return undefined;
  if (typeof options.worklogDir === 'string' && options.worklogDir !== '') {
    return options.worklogDir;
  }
  if (typeof options.sandbox === 'string' && options.sandbox !== '') {
    return options.sandbox;
  }
  return undefined;
}
