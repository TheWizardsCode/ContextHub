/**
 * tests/unit/cli-store-sandbox-guard.ts — static scanner and contract constants
 * for the "no unsandboxed CLI store in fixtures" guard
 * (WL-0MXRPB1NW007ECTE, parent epic WL-0MXQU2IW5000PCSD AC6).
 *
 * ## Why a guard
 *
 * Test fixtures that spawn (or run in-process) the `wl` CLI can resolve the
 * **production** worklog store — `/home/rgardler/projects/ContextHub/.worklog`
 * — instead of their own temporary store. On 2026-12-17 that leaked 297
 * `TEST-*` rows into the live database and left a runaway fixture holding the
 * production mutation lock (`.worklog/worklog-data.jsonl.lock`) for ~10 hours.
 * The sibling items in the epic land the sandbox itself
 * (`WL-0MXRPB8QK000WMKX`, the central choke point) and its regression tests;
 * this module is the static guard that stops the leak class coming back.
 *
 * ## What is checked
 *
 * Every watched CLI invocation call site in the test corpus:
 *
 *   - `runCliProcess(args, options)` — the bundled spawn helper
 *     (`tests/cli/cli-bundle.ts`);
 *   - `rewriteCliCommandToBundle(command)` — the shell-command rewrite used by
 *     the spawn path;
 *   - in-process `execAsync(command, options)` — the test helper that routes
 *     local CLI commands through `tests/cli/cli-inproc.ts` rather than a
 *     subprocess.
 *
 * A call site is **sandboxed** when it declares a store explicitly, either
 * with `--worklog-dir` in an argument or with a `worklogDir` / `sandbox`
 * option on the options object. `cwd` is deliberately not treated as a
 * declaration: a cwd inside one of the repository's managed worktrees resolves
 * to the enclosing main checkout's store by design
 * (`src/worklog-paths.ts::resolveWorklogDir`), which is leak 2 of the
 * incident.
 *
 * The remaining call sites are covered by one of two mechanisms:
 *
 *   1. **The central choke-point default.** `tests/cli/cli-bundle.ts` and
 *      `tests/cli/cli-inproc.ts` each export a boolean contract constant
 *      (`CLI_STORE_SANDBOX_DEFAULT` / `INPROC_STORE_SANDBOX_DEFAULT`) that
 *      states whether that path supplies a sandbox store by default. While a
 *      flag is `false`, every un-declared call site through that path is an
 *      offender. When the central choke point lands the default sandbox it
 *      flips the flag to `true`, the un-declared call sites become covered,
 *      and the guard starts admitting them — exactly the behaviour AC4
 *      requires ("fails against the current code ... and passes once the
 *      central choke point makes sandboxing the default").
 *   2. **The auditable opt-out list.** {@link OPT_OUT_FILES} names the few test
 *      files that legitimately run the CLI against a real repository they
 *      build themselves (the cross-repo suites clone and initialise real local
 *      git checkouts). The list lives in source with a reason per entry, so
 *      adding to it is a visible, reviewed diff; an explicit `sandbox: false`
 *      call-site opt-out outside this list is always an offender.
 *
 * ## In-process only
 *
 * Parsing uses the TypeScript compiler API (syntax only — no program, no type
 * checker) over the files on disk: no per-spawn `git`/`wl` shelling out, so
 * the guard does not regress suite runtime (AC3). The scanners are pure
 * functions of their input so `no-unsandboxed-cli-store.test.ts` can prove
 * each one fails on a deliberately broken fixture tree.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import ts from 'typescript';

/** CLI helpers that spawn or run `wl` against a fixture store. */
export type WatchedCallee = 'runCliProcess' | 'rewriteCliCommandToBundle' | 'execAsync';

/** The call sites the corpus scan watches. */
export const WATCHED_CALLEES: readonly WatchedCallee[] = [
  'runCliProcess',
  'rewriteCliCommandToBundle',
  'execAsync',
];

/** The CLI flag that pins an invocation to an explicit store. */
export const SANDBOX_FLAG = '--worklog-dir';

/**
 * Options-object property names that declare a store sandbox.
 * `sandbox: false` is an explicit opt-out (see {@link CallSite.explicitOptOut}),
 * not a declaration.
 */
export const SANDBOX_OPTION_KEYS: readonly string[] = ['worklogDir', 'sandbox'];

/**
 * The central choke-point modules are the implementation, not fixture call
 * sites: `rewriteCliCommandToBundle()` is forwarded by `cli-helpers.ts` (with
 * the caller's own command string), and the helpers host the `execAsync`
 * definition. The declaration belongs at the callers of the helpers.
 */
export const CENTRAL_HELPER_FILES: ReadonlySet<string> = new Set([
  path.join('tests', 'cli', 'cli-bundle.ts'),
  path.join('tests', 'cli', 'cli-helpers.ts'),
  path.join('tests', 'cli', 'cli-inproc.ts'),
  path.join('tests', 'cli', 'store-sandbox.ts'),
]);

/**
 * Auditable opt-out list: test files permitted to invoke the CLI against a
 * real repository they build themselves, without declaring `--worklog-dir` or
 * a sandbox option at the call site.
 *
 * Every entry needs a reason and must be a real test file — adding one is a
 * deliberate, visible diff. Keep this list small: the central default sandbox
 * (I2) is the normal mechanism, so a new entry should be a genuine "this test
 * targets its own real checkout" case, never a convenience.
 */
export const OPT_OUT_FILES: ReadonlyMap<string, string> = new Map<string, string>([
  [
    path.join('tests', 'cross-repo-dep-edges.test.ts'),
    'builds real local git checkouts and runs the CLI in each consumer checkout via cwd',
  ],
  [
    path.join('tests', 'cross-repo-gating.test.ts'),
    'builds real local git checkouts and runs the CLI in each consumer checkout via cwd',
  ],
  [
    path.join('tests', 'cross-repo-isolation.test.ts'),
    'builds real local git checkouts and runs the CLI in each consumer checkout via cwd',
  ],
  [
    path.join('tests', 'cross-repo-project-add.test.ts'),
    'clones real local git origins into consumer checkouts and runs the CLI there via cwd',
  ],
]);

/** File holding the spawn path's default-sandbox contract flag. */
export const SPAWN_DEFAULT_SOURCE_FILE = path.join('tests', 'cli', 'cli-bundle.ts');

/** Export name of the spawn path's default-sandbox contract flag. */
export const SPAWN_DEFAULT_EXPORT = 'CLI_STORE_SANDBOX_DEFAULT';

/** File holding the in-process path's default-sandbox contract flag. */
export const INPROC_DEFAULT_SOURCE_FILE = path.join('tests', 'cli', 'cli-inproc.ts');

/** Export name of the in-process path's default-sandbox contract flag. */
export const INPROC_DEFAULT_EXPORT = 'INPROC_STORE_SANDBOX_DEFAULT';

/** Which watched paths supply a sandbox store by default. */
export interface DefaultSandboxState {
  /** `runCliProcess()` / `rewriteCliCommandToBundle()` (`cli-bundle.ts`). */
  spawn: boolean;
  /** In-process `execAsync()` (`cli-inproc.ts`). */
  inproc: boolean;
}

/** One watched CLI invocation call site found in the corpus. */
export interface CallSite {
  /** Repository-relative path (platform-native separators, like the allowlists). */
  file: string;
  /** 1-based line number of the call expression. */
  line: number;
  callee: WatchedCallee;
  /** Passes `--worklog-dir` or a `worklogDir` / `sandbox` option. */
  declaresSandbox: boolean;
  /** Passes `sandbox: false`, explicitly opting out of the sandbox. */
  explicitOptOut: boolean;
  /** The file is named in the auditable opt-out list. */
  optedOut: boolean;
}

/** One offending call site: un-sandboxed and not in the auditable opt-out list. */
export interface Offender {
  file: string;
  line: number;
  callee: WatchedCallee;
  reason: string;
}

/**
 * Locate an exported boolean constant (`export const NAME = true|false`) in a
 * TypeScript source text via the AST. Comments are ignored by construction;
 * `undefined` means the binding is absent, non-boolean or not exported.
 */
function findBooleanExport(source: string, exportName: string): boolean | undefined {
  const sf = ts.createSourceFile('contract.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  let found: boolean | undefined;
  for (const statement of sf.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const isExported =
      statement.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
    if (!isExported) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name) || declaration.name.text !== exportName) continue;
      const initializer = declaration.initializer;
      if (initializer?.kind === ts.SyntaxKind.TrueKeyword) found = true;
      else if (initializer?.kind === ts.SyntaxKind.FalseKeyword) found = false;
      else found = undefined;
    }
  }
  return found;
}

/** Does the source declare the exported boolean constant at all? */
export function declaresBooleanExport(source: string, exportName: string): boolean {
  return findBooleanExport(source, exportName) !== undefined;
}

/**
 * Read an exported boolean constant; a missing, non-boolean or non-exported
 * binding reads as `false` (fail-closed).
 */
export function readBooleanExport(source: string, exportName: string): boolean {
  return findBooleanExport(source, exportName) ?? false;
}

/**
 * Detect whether the central choke points supply a sandbox by default, reading
 * the two contract flags from the repository's helper sources.
 *
 * Missing files or missing/unparseable flags fail closed (`false`): the guard
 * then treats every un-declared call site through that path as an offender.
 */
export function detectDefaultSandbox(
  repoRoot: string,
  files: { spawn?: string; inproc?: string } = {}
): DefaultSandboxState {
  const readFlag = (relFile: string, exportName: string): boolean => {
    try {
      const source = fs.readFileSync(path.join(repoRoot, relFile), 'utf-8');
      return readBooleanExport(source, exportName);
    } catch {
      return false;
    }
  };
  return {
    spawn: readFlag(files.spawn ?? SPAWN_DEFAULT_SOURCE_FILE, SPAWN_DEFAULT_EXPORT),
    inproc: readFlag(files.inproc ?? INPROC_DEFAULT_SOURCE_FILE, INPROC_DEFAULT_EXPORT),
  };
}

/** The callee name of a call expression when it is a plain identifier or member name. */
function calleeName(expression: ts.Expression): string | null {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return null;
}

/**
 * Is this `execAsync(...)` call a CLI invocation?
 *
 * `execAsync` also runs plain shell commands (`git ...`, `node -p ...`,
 * `sleep ...`). A call is watched when its command argument names the CLI
 * entry (`cliPath`, `src/cli.ts`) or is not a string/template literal at all
 * (a command held in a variable, which the fixtures use for CLI helpers).
 */
function execAsyncTargetsCli(argument: ts.Expression | undefined, sf: ts.SourceFile): boolean {
  if (!argument) return false;
  const text = argument.getText(sf);
  if (/\bcliPath\b/.test(text) || /cli\.ts\b/.test(text)) return true;
  return (
    ts.isIdentifier(argument) ||
    ts.isPropertyAccessExpression(argument) ||
    ts.isElementAccessExpression(argument)
  );
}

/** Inspect a call expression's arguments for a sandbox declaration or opt-out. */
function inspectArguments(
  call: ts.CallExpression,
  sf: ts.SourceFile
): { declaresSandbox: boolean; explicitOptOut: boolean } {
  let declaresSandbox = false;
  let explicitOptOut = false;

  for (const argument of call.arguments) {
    if (argument.getText(sf).includes(SANDBOX_FLAG)) {
      declaresSandbox = true;
    }
  }

  for (const argument of call.arguments) {
    if (!ts.isObjectLiteralExpression(argument)) continue;
    for (const property of argument.properties) {
      if (
        !ts.isPropertyAssignment(property) &&
        !ts.isShorthandPropertyAssignment(property) &&
        !ts.isMethodDeclaration(property)
      ) {
        continue;
      }
      const propertyName = property.name;
      const name =
        ts.isIdentifier(propertyName) || ts.isStringLiteral(propertyName)
          ? propertyName.text
          : undefined;
      if (!name || !SANDBOX_OPTION_KEYS.includes(name)) continue;
      if (name === 'sandbox') {
        if (ts.isPropertyAssignment(property) && property.initializer.kind === ts.SyntaxKind.FalseKeyword) {
          explicitOptOut = true;
        } else {
          declaresSandbox = true;
        }
      } else {
        declaresSandbox = true;
      }
    }
  }

  return { declaresSandbox, explicitOptOut };
}

/**
 * Scan one test source text for watched CLI invocation call sites.
 *
 * Pure function of `(relFile, source)`: fixture-tree tests use it directly and
 * the corpus scan feeds it every `.ts` file under `tests/`.
 */
export function scanSource(
  relFile: string,
  source: string,
  options: { optOuts?: ReadonlyMap<string, string> } = {}
): CallSite[] {
  const optOuts = options.optOuts ?? OPT_OUT_FILES;
  if (CENTRAL_HELPER_FILES.has(relFile)) return [];

  const sf = ts.createSourceFile(relFile, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const sites: CallSite[] = [];
  const optedOut = optOuts.has(relFile);

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && (WATCHED_CALLEES as readonly string[]).includes(name)) {
        const callee = name as WatchedCallee;
        const watched = callee !== 'execAsync' || execAsyncTargetsCli(node.arguments[0], sf);
        if (watched) {
          const { declaresSandbox, explicitOptOut } = inspectArguments(node, sf);
          sites.push({
            file: relFile,
            line: sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1,
            callee,
            declaresSandbox,
            explicitOptOut,
            optedOut,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  return sites;
}

/** Every `.ts` file under `dir`, skipping dependency/fixture/declaration files. */
function testSourceFiles(dir: string, found: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'fixtures') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      testSourceFiles(full, found);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      found.push(full);
    }
  }
  return found;
}

/** All watched CLI invocation call sites under `<repoRoot>/tests`. */
export function findCallSites(
  repoRoot: string,
  options: { optOuts?: ReadonlyMap<string, string>; testsDir?: string } = {}
): CallSite[] {
  const optOuts = options.optOuts ?? OPT_OUT_FILES;
  const testsDir = options.testsDir ?? path.join(repoRoot, 'tests');
  const sites: CallSite[] = [];
  for (const file of testSourceFiles(testsDir)) {
    const rel = path.relative(repoRoot, file);
    if (CENTRAL_HELPER_FILES.has(rel)) continue;
    const source = fs.readFileSync(file, 'utf-8');
    // Cheap pre-filter: a file that names none of the watched callees cannot
    // contain a watched call expression, so it need not be parsed.
    if (!WATCHED_CALLEES.some((callee) => source.includes(callee))) continue;
    sites.push(...scanSource(rel, source, { optOuts }));
  }
  return sites;
}

/**
 * The corpus offenders: watched call sites with no declared sandbox store,
 * no covering central default and no auditable opt-out, plus any unlisted
 * `sandbox: false` call-site opt-out.
 */
export function findOffenders(
  repoRoot: string,
  options: {
    optOuts?: ReadonlyMap<string, string>;
    defaults?: DefaultSandboxState;
  } = {}
): Offender[] {
  const optOuts = options.optOuts ?? OPT_OUT_FILES;
  const defaults = options.defaults ?? detectDefaultSandbox(repoRoot);
  const offenders: Offender[] = [];

  for (const site of findCallSites(repoRoot, { optOuts })) {
    if (site.optedOut) continue;
    const sandboxedByDefault = site.callee === 'execAsync' ? defaults.inproc : defaults.spawn;

    if (site.explicitOptOut) {
      offenders.push({
        file: site.file,
        line: site.line,
        callee: site.callee,
        reason: 'explicit `sandbox: false` opt-out is not in OPT_OUT_FILES',
      });
      continue;
    }
    if (site.declaresSandbox || sandboxedByDefault) continue;

    offenders.push({
      file: site.file,
      line: site.line,
      callee: site.callee,
      reason:
        site.callee === 'execAsync'
          ? `no declared sandbox store (pass ${SANDBOX_FLAG} / worklogDir) and ${INPROC_DEFAULT_SOURCE_FILE} has no default sandbox`
          : `no declared sandbox store (pass ${SANDBOX_FLAG} / worklogDir) and ${SPAWN_DEFAULT_SOURCE_FILE} has no default sandbox`,
    });
  }

  return offenders;
}

/** The failure message: an offending `file:line` list plus remedies. */
export function describeOffenders(
  offenders: readonly Offender[],
  defaults: DefaultSandboxState
): string {
  if (offenders.length === 0) return 'no unsandboxed CLI call sites';
  return (
    `these tests invoke the CLI without a declared sandbox store (${offenders.length} call site${
      offenders.length === 1 ? '' : 's'
    }):\n` +
    offenders.map((o) => `  - ${o.file}:${o.line} (${o.callee}: ${o.reason})`).join('\n') +
    `\npass \`${SANDBOX_FLAG} <fixture store>\` or a \`{ worklogDir }\` sandbox option, or add the ` +
    'file to OPT_OUT_FILES with a reason. ' +
    `Central default sandboxes: spawn=${defaults.spawn} (${SPAWN_DEFAULT_EXPORT}), ` +
    `inproc=${defaults.inproc} (${INPROC_DEFAULT_EXPORT}).`
  );
}
