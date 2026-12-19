/**
 * Regression guard: test fixtures must not invoke the `wl` CLI without a
 * declared sandbox store (WL-0MXRPB1NW007ECTE, parent epic
 * WL-0MXQU2IW5000PCSD AC6).
 *
 * ## Why a guard
 *
 * A fixture that spawns (or runs in-process) the `wl` CLI can resolve the
 * enclosing repository's **production** store instead of its own temporary
 * store. On 2026-12-17 that leaked 297 `TEST-*` rows into the live database and
 * a runaway fixture, PID 283015, held the production mutation lock
 * (`.worklog/worklog-data.jsonl.lock`) for ~10 hours climbing the host.
 * `tests/unit/no-tsx-cli-spawn.test.ts` and
 * `tests/unit/no-stale-dist-spawn.test.ts` are the sibling idiom guards for
 * the CLI *invocation* shape; this file is the guard for the CLI *store*
 * shape: every call site of `runCliProcess()`, `rewriteCliCommandToBundle()`
 * and in-process `execAsync()` must declare its sandbox, be covered by the
 * central choke-point default, or be named in the auditable opt-out list.
 *
 * ## What is checked (AC1/AC2)
 *
 * The scanner lives in `./cli-store-sandbox-guard.ts`. It parses every `.ts`
 * file under `tests/` with the TypeScript compiler API (syntax only, no
 * program/type-checker) and flags any watched call site that:
 *
 *   - passes neither `--worklog-dir` nor a `worklogDir` / `sandbox` option,
 *     while the matching central choke-point default is not on; or
 *   - passes `sandbox: false` without its file being listed in the auditable
 *     {@link OPT_OUT_FILES} constant (a visible, commented diff).
 *
 * The failure message is the offending `file:line` list, so a leaking fixture
 * is named precisely rather than by aggregate count. The guard asserts on
 * in-process information only — no per-spawn `git`/`wl` shelling out — so suite
 * runtime does not regress (AC3).
 *
 * ## RED pin until I2 (AC4)
 *
 * The corpus spec is RED-pinned with `it.fails` while the central sandbox
 * choke point (I2, `WL-0MXRPB8QK000WMKX`) is absent: against the current code
 * the scan finds many un-sandboxed call sites and the assertion throws, which
 * is exactly what `it.fails` expects, so the tree stays green. I2 flips the two
 * contract flags in `tests/cli/cli-bundle.ts` / `tests/cli/cli-inproc.ts` to
 * `true` (making sandboxing the default for un-declared call sites) and flips
 * `it.fails(` → `it(` here: the assertion then passes. The scanner's own
 * behaviour is proven both ways against fixture trees below, so the guard is
 * never vacuous.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  CENTRAL_HELPER_FILES,
  INPROC_DEFAULT_EXPORT,
  INPROC_DEFAULT_SOURCE_FILE,
  OPT_OUT_FILES,
  SPAWN_DEFAULT_EXPORT,
  SPAWN_DEFAULT_SOURCE_FILE,
  declaresBooleanExport,
  describeOffenders,
  detectDefaultSandbox,
  findOffenders,
  readBooleanExport,
  scanSource,
  type DefaultSandboxState,
} from './cli-store-sandbox-guard.js';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const NO_DEFAULTS: DefaultSandboxState = { spawn: false, inproc: false };
const BOTH_DEFAULTS: DefaultSandboxState = { spawn: true, inproc: true };

/** Write `content` to `root/relativePath`, creating parent directories. */
function writeFixture(root: string, relativePath: string, content: string): string {
  const full = path.join(root, relativePath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf-8');
  return full;
}

describe('unsandboxed CLI store guard (WL-0MXRPB1NW007ECTE)', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    }
  });

  function makeFixtureRoot(): string {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wl-unsandboxed-cli-fixture-'));
    tempDirs.push(root);
    return root;
  }

  describe('scanner fixture proofs', () => {
    it('flags all three watched callees without a sandbox and reports exact file:line', () => {
      const fixture = makeFixtureRoot();
      // Line numbers are asserted literally below, so the guard proves it
      // reports the offending call's own line rather than a file-level guess.
      const lines = [
        "import { runCliProcess, rewriteCliCommandToBundle } from './cli-bundle.js';", // 1
        "import { execAsync, cliPath } from './cli-helpers.js';", // 2
        'export function a(): unknown {', // 3
        "  return runCliProcess(['--json', 'create']);", // 4
        '}', // 5
        'export function b(): string {', // 6
        "  return rewriteCliCommandToBundle('tsx src/cli.ts create');", // 7
        '}', // 8
        'export async function c(): Promise<unknown> {', // 9
        '  return execAsync(`tsx ${cliPath} --json create`);', // 10
        '}', // 11
        'export async function d(): Promise<unknown> {', // 12
        "  return execAsync('git status');", // 13
        '}', // 14
        'export function e(): unknown {', // 15
        "  return runCliProcess(['--worklog-dir', '/tmp/wl', '--json', 'list']);", // 16
        '}', // 17
        'export function f(): unknown {', // 18
        "  return runCliProcess(['--json', 'list'], { worklogDir: '/tmp/wl' });", // 19
        '}', // 20
        'export function g(): unknown {', // 21
        "  return runCliProcess(['--json', 'list'], { sandbox: true });", // 22
        '}', // 23
      ];
      const rel = path.join('tests', 'cli', 'offender.test.ts');
      writeFixture(fixture, rel, lines.join('\n'));

      const offenders = findOffenders(fixture, { defaults: NO_DEFAULTS, optOuts: new Map() });
      expect(
        offenders.map((o) => ({ file: o.file, line: o.line, callee: o.callee }))
      ).toEqual([
        { file: rel, line: 4, callee: 'runCliProcess' },
        { file: rel, line: 7, callee: 'rewriteCliCommandToBundle' },
        { file: rel, line: 10, callee: 'execAsync' },
      ]);

      const message = describeOffenders(offenders, NO_DEFAULTS);
      expect(message).toContain(`${rel}:4`);
      expect(message).toContain(`${rel}:7`);
      expect(message).toContain(`${rel}:10`);
      expect(message).toContain('--worklog-dir');
      expect(message).toContain('OPT_OUT_FILES');
      expect(message).toContain('spawn=false');
      expect(message).toContain('inproc=false');
    });

    it('watches an execAsync command held in a variable, not a literal non-CLI shell command', () => {
      const fixture = makeFixtureRoot();
      const rel = path.join('tests', 'cli', 'variable-command.test.ts');
      writeFixture(
        fixture,
        rel,
        [
          'export async function runCommand(cmd: string): Promise<unknown> {', // 1
          '  return execAsync(cmd);', // 2
          '}', // 3
          'export async function other(): Promise<unknown> {', // 4
          "  return execAsync('node -p 1');", // 5
          '}', // 6
        ].join('\n')
      );

      const offenders = findOffenders(fixture, { defaults: NO_DEFAULTS, optOuts: new Map() });
      expect(offenders.map((o) => ({ line: o.line, callee: o.callee }))).toEqual([
        { line: 2, callee: 'execAsync' },
      ]);
    });

    it('does not flag a definition, a central helper module, or a sandboxed call', () => {
      const fixture = makeFixtureRoot();
      // Declarations are not call expressions.
      writeFixture(
        fixture,
        path.join('tests', 'unit', 'defs.test.ts'),
        [
          'export function runCliProcess(args: string[]): unknown {', // 1
          '  return args;', // 2
          '}', // 3
        ].join('\n')
      );
      // The choke point forwards the caller's command — the declaration lives
      // at the caller, so cli-helpers.ts is not a fixture call site.
      writeFixture(
        fixture,
        path.join('tests', 'cli', 'cli-helpers.ts'),
        [
          'export function forward(command: string): string {', // 1
          '  return rewriteCliCommandToBundle(command);', // 2
          '}', // 3
        ].join('\n')
      );
      writeFixture(
        fixture,
        path.join('tests', 'cli', 'sandboxed.test.ts'),
        [
          'export function ok(): string {', // 1
          "  return rewriteCliCommandToBundle('tsx src/cli.ts --worklog-dir /tmp/wl list');", // 2
          '}', // 3
        ].join('\n')
      );

      expect(findOffenders(fixture, { defaults: NO_DEFAULTS, optOuts: new Map() })).toEqual([]);
      expect(
        scanSource(
          path.join('tests', 'cli', 'cli-helpers.ts'),
          'export const x = rewriteCliCommandToBundle(command);',
          { optOuts: new Map() }
        )
      ).toEqual([]);
    });

    it('flags an explicit sandbox: false opt-out unless the file is in the auditable list', () => {
      const fixture = makeFixtureRoot();
      const rel = path.join('tests', 'cli', 'opt-out.test.ts');
      writeFixture(
        fixture,
        rel,
        [
          'export function run(): unknown {', // 1
          "  return runCliProcess(['--json', 'list'], { sandbox: false });", // 2
          '}', // 3
        ].join('\n')
      );

      // Even with the central defaults on, an explicit opt-out must be listed.
      const unlisted = findOffenders(fixture, {
        defaults: BOTH_DEFAULTS,
        optOuts: new Map(),
      });
      expect(unlisted.map((o) => ({ line: o.line, callee: o.callee }))).toEqual([
        { line: 2, callee: 'runCliProcess' },
      ]);
      expect(unlisted[0].reason).toContain('sandbox: false');
      expect(unlisted[0].reason).toContain('OPT_OUT_FILES');

      const listed = findOffenders(fixture, {
        defaults: BOTH_DEFAULTS,
        optOuts: new Map([[rel, 'legitimately targets a real checkout']]),
      });
      expect(listed).toEqual([]);
    });

    it('treats un-declared call sites as covered once the matching central default is on', () => {
      const fixture = makeFixtureRoot();
      const rel = path.join('tests', 'cli', 'un-declared.test.ts');
      writeFixture(
        fixture,
        rel,
        [
          "import { runCliProcess, rewriteCliCommandToBundle } from './cli-bundle.js';", // 1
          "import { execAsync, cliPath } from './cli-helpers.js';", // 2
          'export function a(): unknown {', // 3
          "  return runCliProcess(['--json', 'list']);", // 4
          '}', // 5
          'export function b(): string {', // 6
          "  return rewriteCliCommandToBundle('tsx src/cli.ts list');", // 7
          '}', // 8
          'export async function c(): Promise<unknown> {', // 9
          '  return execAsync(`tsx ${cliPath} --json list`);', // 10
          '}', // 11
        ].join('\n')
      );

      const calleesAt = (defaults: DefaultSandboxState): string[] =>
        findOffenders(fixture, { defaults, optOuts: new Map() }).map(
          (o) => `${o.callee}:${o.line}`
        );

      expect(calleesAt(NO_DEFAULTS)).toEqual([
        'runCliProcess:4',
        'rewriteCliCommandToBundle:7',
        'execAsync:10',
      ]);
      expect(calleesAt({ spawn: true, inproc: false })).toEqual(['execAsync:10']);
      expect(calleesAt({ spawn: false, inproc: true })).toEqual([
        'runCliProcess:4',
        'rewriteCliCommandToBundle:7',
      ]);
      expect(calleesAt(BOTH_DEFAULTS)).toEqual([]);
    });

    it('reads the central default contract flags from source, ignoring comments', () => {
      expect(readBooleanExport('export const CLI_STORE_SANDBOX_DEFAULT = true;', SPAWN_DEFAULT_EXPORT)).toBe(true);
      expect(readBooleanExport('export const CLI_STORE_SANDBOX_DEFAULT = false;', SPAWN_DEFAULT_EXPORT)).toBe(false);
      expect(
        readBooleanExport(
          '// export const CLI_STORE_SANDBOX_DEFAULT = true;\nexport const CLI_STORE_SANDBOX_DEFAULT = false;',
          SPAWN_DEFAULT_EXPORT
        )
      ).toBe(false);
      expect(
        readBooleanExport('/* export const CLI_STORE_SANDBOX_DEFAULT = true; */', SPAWN_DEFAULT_EXPORT)
      ).toBe(false);
      expect(readBooleanExport('const CLI_STORE_SANDBOX_DEFAULT = true;', SPAWN_DEFAULT_EXPORT)).toBe(false);
      expect(declaresBooleanExport('export const CLI_STORE_SANDBOX_DEFAULT = false;', SPAWN_DEFAULT_EXPORT)).toBe(true);
      expect(declaresBooleanExport('// export const CLI_STORE_SANDBOX_DEFAULT = true;', SPAWN_DEFAULT_EXPORT)).toBe(false);

      const fixture = makeFixtureRoot();
      writeFixture(
        fixture,
        SPAWN_DEFAULT_SOURCE_FILE,
        '// export const CLI_STORE_SANDBOX_DEFAULT = true;\nexport const CLI_STORE_SANDBOX_DEFAULT = false;\n'
      );
      writeFixture(
        fixture,
        INPROC_DEFAULT_SOURCE_FILE,
        `export const ${INPROC_DEFAULT_EXPORT} = true;\n`
      );
      expect(detectDefaultSandbox(fixture)).toEqual({ spawn: false, inproc: true });

      // Missing choke-point files fail closed.
      expect(detectDefaultSandbox(makeFixtureRoot())).toEqual({ spawn: false, inproc: false });
    });
  });

  it('keeps the auditable opt-out list explicit, reasoned and pointing at real test files', () => {
    for (const [rel, reason] of OPT_OUT_FILES) {
      expect(path.isAbsolute(rel), `${rel} must be repository-relative`).toBe(false);
      expect(rel.startsWith(`tests${path.sep}`), `${rel} must live under tests/`).toBe(true);
      expect(CENTRAL_HELPER_FILES.has(rel), `${rel} is a choke point, not an opt-out`).toBe(false);
      expect(fs.existsSync(path.join(repoRoot, rel)), `${rel} must exist`).toBe(true);
      expect(reason.trim().length, `${rel} needs an auditable reason`).toBeGreaterThan(0);
    }
  });

  it('declares the central default-sandbox contract flags on the real choke-point modules', () => {
    const spawnSource = fs.readFileSync(path.join(repoRoot, SPAWN_DEFAULT_SOURCE_FILE), 'utf-8');
    const inprocSource = fs.readFileSync(path.join(repoRoot, INPROC_DEFAULT_SOURCE_FILE), 'utf-8');
    expect(declaresBooleanExport(spawnSource, SPAWN_DEFAULT_EXPORT)).toBe(true);
    expect(declaresBooleanExport(inprocSource, INPROC_DEFAULT_EXPORT)).toBe(true);
  });

  it.fails(
    'has no CLI invocation without a declared sandbox store (RED-pinned until I2 WL-0MXRPB8QK000WMKX lands the central default)',
    () => {
      // RED-pinned until I2 flips CLI_STORE_SANDBOX_DEFAULT /
      // INPROC_STORE_SANDBOX_DEFAULT to true. Against the current code the
      // scan finds many un-sandboxed call sites and this assertion throws with
      // the offending file:line list; once I2 lands, flip `it.fails(` → `it(`
      // and the assertion passes because the choke point covers un-declared
      // call sites by default.
      const defaults = detectDefaultSandbox(repoRoot);
      const offenders = findOffenders(repoRoot, { defaults });
      expect(offenders, describeOffenders(offenders, defaults)).toEqual([]);
    }
  );
});
