/**
 * scripts/downtime-watchdog.ts — CLI entry for the machine-level
 * downtime-dispatch watchdog (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * Run under `tsx` (like the other `scripts/*.ts` reports):
 *
 *   npx tsx scripts/downtime-watchdog.ts [--json]
 *
 * Takes ONE read-only snapshot through the injected `WatchdogDeps` boundary,
 * classifies one fault verdict, then evaluates the bounded allow-listed
 * remediation (WL-0MXZCT5SA005EBU1) and the Discord episode escalation
 * (WL-0MXZCT7360028Q2J). `--dry-run` is the default; only `--apply` with an
 * explicit `--allow-root` can charge the stuck root's fair-share cursor, and
 * only a non-dry-run sends the Discord webhook. The production deps below
 * wire the mutation seam to `advanceRoot` (coordination-lock guarded,
 * fail-open on contention), the notification seam `postWebhook` to a
 * fire-and-forget timeout-bounded fetch POST, and the bookkeeping seams to
 * `watchdog-state.json` / bounded `watchdog.log`.
 *
 * Options:
 *   --json                     emit the verdict + remediation as JSON
 *   --coordination-dir <dir>   machine coordination dir (default: HERDR_COORDINATION_DIR or ~/.herdr/downtime)
 *   --proxy-url <url>          llama-proxy base URL (default: settings default)
 *   --root <path>              extra worklog root to inspect (repeatable)
 *   --now <iso>                frozen evaluation instant (deterministic replay)
 *   --quiet-hours              treat quiet-hours/night profile as an active hold
 *   --dry-run                  report only (default)
 *   --apply                    enable the allow-listed remediation
 *   --allow-root <path>        per-root remediation allow list (repeatable; empty = none)
 *   --help                     print usage
 */

import { execFile } from 'node:child_process';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type {
  WatchdogCursorChargeRequest,
  WatchdogCursorChargeResult,
  WatchdogDeps,
  WatchdogExecResult,
  WatchdogHttpResponse,
} from '../packages/herdr/src/downtime-watchdog.deps.js';
import {
  formatWatchdogRunHuman,
  formatWatchdogRunJson,
  formatWatchdogVerdictHuman,
  formatWatchdogVerdictJson,
  runWatchdog,
  type WatchdogRunOptions,
} from '../packages/herdr/src/downtime-watchdog.js';
import { WATCHDOG_LOG_MAX_LINES } from '../packages/herdr/src/downtime-watchdog.remediation.js';
import { advanceRoot } from '../packages/herdr/src/downtime-round-robin-by-root.js';
import type { WatchdogVerdict } from '../packages/herdr/src/downtime-watchdog.types.js';

// ── CLI options ───────────────────────────────────────────────────────

export interface WatchdogCliOptions {
  json: boolean;
  help: boolean;
  coordinationDir?: string;
  proxyUrl?: string;
  roots: string[];
  now?: string;
  quietHours: boolean;
  dryRun: boolean;
  allowedRoots: string[];
}

export const WATCHDOG_CLI_USAGE = `Usage: tsx scripts/downtime-watchdog.ts [options]

Downtime-dispatch watchdog: takes one snapshot, prints one classified fault
verdict with evidence, and evaluates bounded allow-listed remediation.

Options:
  --json                     emit the verdict + remediation as JSON
  --coordination-dir <dir>   machine coordination dir (default: ~/.herdr/downtime)
  --proxy-url <url>          llama-proxy base URL
  --root <path>              extra worklog root to inspect (repeatable)
  --now <iso>                frozen evaluation instant (deterministic replay)
  --quiet-hours              treat quiet-hours/night profile as an active hold
  --dry-run                  report only (default)
  --apply                    enable the allow-listed remediation
  --allow-root <path>        per-root remediation allow list (repeatable; empty = none)
  --help                     print this usage`;

/** Parse CLI arguments (pure; never throws). */
export function parseWatchdogCliArgs(
  argv: readonly string[],
): { ok: true; options: WatchdogCliOptions } | { ok: false; error: string } {
  const options: WatchdogCliOptions = {
    json: false,
    help: false,
    roots: [],
    quietHours: false,
    dryRun: true,
    allowedRoots: [],
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '--json':
        options.json = true;
        break;
      case '--quiet-hours':
        options.quietHours = true;
        break;
      case '--dry-run':
        options.dryRun = true;
        break;
      case '--apply':
        options.dryRun = false;
        break;
      case '--allow-root': {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          return { ok: false, error: '--allow-root requires a worklog root path' };
        }
        options.allowedRoots.push(value);
        i += 1;
        break;
      }
      case '--help':
      case '-h':
        options.help = true;
        break;
      case '--coordination-dir': {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          return { ok: false, error: '--coordination-dir requires a directory' };
        }
        options.coordinationDir = value;
        i += 1;
        break;
      }
      case '--proxy-url': {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          return { ok: false, error: '--proxy-url requires a URL' };
        }
        options.proxyUrl = value;
        i += 1;
        break;
      }
      case '--root': {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          return { ok: false, error: '--root requires a worklog root path' };
        }
        options.roots.push(value);
        i += 1;
        break;
      }
      case '--now': {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          return { ok: false, error: '--now requires an ISO timestamp' };
        }
        if (Number.isNaN(Date.parse(value))) {
          return { ok: false, error: `--now is not a valid ISO timestamp: ${value}` };
        }
        options.now = value;
        i += 1;
        break;
      }
      default:
        return { ok: false, error: `unknown argument: ${String(arg)}` };
    }
  }
  return { ok: true, options };
}

// ── Production boundary wiring (all external I/O lives here) ──────────

export interface ProductionWatchdogDepsOptions {
  timeoutMs?: number;
}

/**
 * Build the production `WatchdogDeps` implementation. Every subprocess,
 * HTTP read and filesystem read the watchdog performs is wired here; the
 * mutation seam is a fail-closed no-op in this read-only slice.
 */
export function createProductionWatchdogDeps(
  options: ProductionWatchdogDepsOptions = {},
): WatchdogDeps {
  const timeoutMs = options.timeoutMs ?? 10_000;
  return {
    exec(argv: readonly string[], cwd?: string): Promise<WatchdogExecResult> {
      return new Promise((resolvePromise) => {
        const [command, ...args] = argv;
        if (command === undefined || command.length === 0) {
          resolvePromise({ ok: false, stdout: '', stderr: 'empty argv', exitCode: null });
          return;
        }
        try {
          execFile(
            command,
            args,
            { cwd, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024, encoding: 'utf8' },
            (error, stdout, stderr) => {
              if (error !== null) {
                const code = (error as { code?: unknown }).code;
                resolvePromise({
                  ok: false,
                  stdout: typeof stdout === 'string' ? stdout : '',
                  stderr: typeof stderr === 'string' && stderr.length > 0 ? stderr : String(error.message),
                  exitCode: typeof code === 'number' ? code : null,
                });
                return;
              }
              resolvePromise({
                ok: true,
                stdout: typeof stdout === 'string' ? stdout : '',
                stderr: typeof stderr === 'string' ? stderr : '',
                exitCode: 0,
              });
            },
          );
        } catch (error) {
          resolvePromise({
            ok: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : String(error),
            exitCode: null,
          });
        }
      });
    },
    async httpGet(url: string): Promise<WatchdogHttpResponse> {
      try {
        const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
        const body = await response.text();
        return { ok: response.ok, status: response.status, body };
      } catch {
        return { ok: false, status: 0, body: '' };
      }
    },
    async postWebhook(url: string, body: string): Promise<WatchdogHttpResponse> {
      // Fire-and-forget Discord webhook delivery: every failure is returned
      // as `{ok:false}` (never thrown) so the diagnosis exit semantics are
      // untouched. The URL is never logged by this or any watchdog module.
      try {
        const response = await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const responseBody = await response.text();
        return { ok: response.ok, status: response.status, body: responseBody };
      } catch {
        return { ok: false, status: 0, body: '' };
      }
    },
    async readState(path: string): Promise<string | null> {
      try {
        return await readFile(path, 'utf8');
      } catch {
        return null; // missing/unreadable → absent evidence (fail-open read)
      }
    },
    async writeCursor(request: WatchdogCursorChargeRequest): Promise<WatchdogCursorChargeResult> {
      const nowMs = Date.parse(request.now);
      if (!Number.isFinite(nowMs)) return { ok: false, lockAcquired: false };
      try {
        return advanceRoot(request.coordinationDir, request.root, nowMs);
      } catch {
        return { ok: false, lockAcquired: false };
      }
    },
    async writeState(path: string, content: string): Promise<boolean> {
      try {
        await mkdir(dirname(path), { recursive: true });
        const tmp = `${path}.tmp-${process.pid}`;
        await writeFile(tmp, content, 'utf8');
        await rename(tmp, path);
        return true;
      } catch {
        return false;
      }
    },
    async appendLog(path: string, line: string): Promise<boolean> {
      try {
        await mkdir(dirname(path), { recursive: true });
        let existing = '';
        try {
          existing = await readFile(path, 'utf8');
        } catch {
          existing = '';
        }
        const lines = existing.length > 0 ? existing.split('\n').filter((l) => l.length > 0) : [];
        lines.push(line);
        const bounded = lines.slice(-WATCHDOG_LOG_MAX_LINES);
        const tmp = `${path}.tmp-${process.pid}`;
        await writeFile(tmp, `${bounded.join('\n')}\n`, 'utf8');
        await rename(tmp, path);
        return true;
      } catch {
        return false;
      }
    },
  };
}

// ── CLI execution ─────────────────────────────────────────────────────

export interface WatchdogCliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Run the CLI with explicit argv and (optionally) injected deps. */
export async function runWatchdogCli(
  argv: readonly string[],
  deps?: WatchdogDeps,
): Promise<WatchdogCliResult> {
  const parsed = parseWatchdogCliArgs(argv);
  if (!parsed.ok) {
    return { exitCode: 2, stdout: '', stderr: `${parsed.error}\n\n${WATCHDOG_CLI_USAGE}\n` };
  }
  const cli = parsed.options;
  if (cli.help) {
    return { exitCode: 0, stdout: `${WATCHDOG_CLI_USAGE}\n`, stderr: '' };
  }
  const runOptions: WatchdogRunOptions = {
    roots: cli.roots,
    quietHours: cli.quietHours,
    dryRun: cli.dryRun,
    allowedRoots: cli.allowedRoots,
  };
  if (cli.coordinationDir !== undefined) runOptions.coordinationDir = cli.coordinationDir;
  if (cli.proxyUrl !== undefined) runOptions.proxyUrl = cli.proxyUrl;
  if (cli.now !== undefined) runOptions.now = cli.now;

  try {
    const effectiveDeps = deps ?? createProductionWatchdogDeps();
    const result = await runWatchdog(effectiveDeps, runOptions);
    const output = cli.json
      ? formatWatchdogRunJson(result)
      : formatWatchdogRunHuman(result);
    return { exitCode: 0, stdout: `${output}\n`, stderr: '' };
  } catch (error) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `downtime-watchdog failed: ${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}

/** Render one verdict for the CLI (exported for tests). */
export function renderWatchdogVerdict(verdict: WatchdogVerdict, json: boolean): string {
  return json ? formatWatchdogVerdictJson(verdict) : formatWatchdogVerdictHuman(verdict);
}

// ── Entry point ───────────────────────────────────────────────────────

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  runWatchdogCli(process.argv.slice(2))
    .then((result) => {
      if (result.stdout.length > 0) process.stdout.write(result.stdout);
      if (result.stderr.length > 0) process.stderr.write(result.stderr);
      process.exitCode = result.exitCode;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `downtime-watchdog failed: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
