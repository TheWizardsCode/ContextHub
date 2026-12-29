/**
 * scripts/quiet-hour-lever-validation-report.ts — R5 before/after validation
 * CLI (WL-0MXP2ANE4009UY08, child of epic WL-0MXP29HVV009D883 AC1–AC3).
 *
 * Reads the rolling downtime logs of one or more worklog roots and prints the
 * R5 before/after validation report documented in
 * `docs/dev/quiet-hour-before-after-r5-2026-12-19.md`:
 *   - baseline hourly slot occupancy (idle / one-slot / two-slot) plus
 *     quiet-hour dispatch counts, no-dispatch reason mix and named hosts;
 *   - the pre-declared success threshold + rollback trigger per candidate
 *     lever (from existing decision-log fields only);
 *   - a keep/rollback verdict per applied lever over a comparable after
 *     window.
 *
 * Off-log measurement: never runs in a dispatch tick, never spawns `wl`,
 * never writes to the coordination dir.
 *
 * Options:
 *   --root <path>             a worklog root OR its `.worklog` directory
 *                             (repeatable; at least one required)
 *   --host <hostName>         keep only rows from this host
 *   --baseline-from <iso>     baseline inclusive lower bound
 *   --baseline-to <iso>       baseline exclusive upper bound
 *   --after-from <iso>        after-window inclusive lower bound
 *   --after-to <iso>          after-window exclusive upper bound
 *   --quiet-start <hour>      quiet band start hour, UTC (default 0)
 *   --quiet-end <hour>        quiet band end hour, UTC, exclusive (default 7)
 *   --lever <id>              an applied lever to judge (repeatable; see the
 *                             catalogue in quiet-hour-lever-validation.ts)
 *   --generated-at <iso>      timestamp recorded in the report (default now)
 *   --json                    machine-readable report instead of Markdown
 *   --out <path>              also write the report to a file (Markdown unless --json)
 *
 * Exit 0 on a parsed window (an empty window is a valid, reported result),
 * 2 on a usage error, an unknown lever or an unreadable `--root`.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import {
  parseCoordinationLogText,
  parseDispatchLogText,
  reduceQuietHourLeverValidationReport,
  formatQuietHourLeverValidationReport,
  LEVER_CATALOGUE,
  type RootedCoordinationEntry,
  type QuietHourDispatchRecord,
  type QuietHourLeverValidationOptions,
  type ValidationWindowBounds,
} from '../packages/herdr/src/quiet-hour-lever-validation.js';

interface Args extends Omit<QuietHourLeverValidationOptions, 'levers'> {
  roots: string[];
  json: boolean;
  out?: string;
  levers: string[];
  baselineFrom?: string;
  baselineTo?: string;
  afterFrom?: string;
  afterTo?: string;
}

const USAGE = `usage: quiet-hour-lever-validation-report --root <worklog-root|.worklog> [--root …] [--host <hostName>] [--baseline-from <iso>] [--baseline-to <iso>] [--after-from <iso>] [--after-to <iso>] [--quiet-start <hour>] [--quiet-end <hour>] [--lever <id>]… [--generated-at <iso>] [--json] [--out <path>]`;

const LEVER_IDS = LEVER_CATALOGUE.map((lever) => lever.id);

function parseArgs(argv: readonly string[]): Args | { error: string } {
  const args: Args = { roots: [], json: false, levers: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') args.json = true;
    else if (arg === '--root') args.roots.push(argv[++i] ?? '');
    else if (arg === '--host') args.hostName = argv[++i];
    else if (arg === '--baseline-from') args.baselineFrom = argv[++i];
    else if (arg === '--baseline-to') args.baselineTo = argv[++i];
    else if (arg === '--after-from') args.afterFrom = argv[++i];
    else if (arg === '--after-to') args.afterTo = argv[++i];
    else if (arg === '--quiet-start') args.quietStartHour = Number(argv[++i]);
    else if (arg === '--quiet-end') args.quietEndHour = Number(argv[++i]);
    else if (arg === '--lever') args.levers.push(argv[++i] ?? '');
    else if (arg === '--generated-at') args.generatedAt = argv[++i];
    else if (arg === '--out') args.out = argv[++i];
    else if (arg === '--help' || arg === '-h') return { error: 'help' };
    else return { error: `unknown argument: ${arg}` };
  }
  if (args.roots.length === 0 || args.roots.some((r) => r === '')) {
    return { error: 'at least one --root is required' };
  }
  for (const key of ['quietStartHour', 'quietEndHour'] as const) {
    const value = args[key];
    if (value !== undefined && (!Number.isInteger(value) || value < 0 || value > 24)) {
      return { error: `${key} must be an integer hour in 0..24` };
    }
  }
  for (const lever of args.levers) {
    if (!LEVER_IDS.includes(lever)) {
      return { error: `unknown lever "${lever}" (known: ${LEVER_IDS.join(', ')})` };
    }
  }
  return args;
}

/**
 * Resolve a `--root` value to a directory holding the logs: the value may be a
 * project root (its `.worklog` child is used when present) or the `.worklog`
 * directory itself.
 */
function resolveLogDir(root: string): string {
  const absolute = resolve(root);
  const inner = join(absolute, '.worklog');
  if (basename(absolute) === '.worklog' && existsSync(absolute)) return absolute;
  return existsSync(inner) ? inner : absolute;
}

/** Every log file in the dir matching `prefix` (the base file plus `.N` siblings). */
function logFiles(dir: string, prefix: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name === prefix || name.startsWith(`${prefix}.`))
    .filter((name) => !name.endsWith('.json'))
    .sort()
    .map((name) => join(dir, name));
}

function readJsonl<T>(path: string, parse: (text: string) => T[]): T[] {
  try {
    return parse(readFileSync(path, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * Label a root by the directory that owns it: a `.worklog` argument is labelled
 * by its parent project, anything else by its own name.
 */
function rootLabel(root: string): string {
  const absolute = resolve(root);
  return basename(absolute) === '.worklog' ? basename(resolve(absolute, '..')) : basename(absolute);
}

function main(): number {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    if (parsed.error === 'help') {
      console.log(USAGE);
      return 0;
    }
    console.error(`quiet-hour-lever-validation-report: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }

  const records: RootedCoordinationEntry[] = [];
  const dispatches: QuietHourDispatchRecord[] = [];
  let readableRoots = 0;
  for (const root of parsed.roots) {
    const dir = resolveLogDir(root);
    if (!existsSync(dir)) {
      console.error(
        `quiet-hour-lever-validation-report: --root ${root} does not resolve to a readable directory (${dir})`,
      );
      return 2;
    }
    readableRoots += 1;
    const label = rootLabel(root);
    for (const file of logFiles(dir, 'downtime-coordination.log')) {
      for (const entry of readJsonl(file, parseCoordinationLogText)) {
        records.push({ root: label, entry });
      }
    }
    for (const file of logFiles(dir, 'downtime-dispatches.log')) {
      for (const record of readJsonl(file, parseDispatchLogText)) {
        dispatches.push({ ...record, root: label });
      }
    }
  }
  if (readableRoots === 0) {
    console.error('quiet-hour-lever-validation-report: no readable --root');
    return 2;
  }

  const {
    roots: _roots,
    json,
    out,
    baselineFrom,
    baselineTo,
    afterFrom,
    afterTo,
    ...rest
  } = parsed;

  const baseline: ValidationWindowBounds | undefined =
    baselineFrom !== undefined || baselineTo !== undefined
      ? {
          ...(baselineFrom !== undefined ? { from: baselineFrom } : {}),
          ...(baselineTo !== undefined ? { to: baselineTo } : {}),
        }
      : undefined;
  const after: ValidationWindowBounds | undefined =
    afterFrom !== undefined || afterTo !== undefined
      ? {
          ...(afterFrom !== undefined ? { from: afterFrom } : {}),
          ...(afterTo !== undefined ? { to: afterTo } : {}),
        }
      : undefined;

  const report = reduceQuietHourLeverValidationReport({
    records,
    dispatches,
    ...rest,
    ...(baseline !== undefined ? { baseline } : {}),
    ...(after !== undefined ? { after } : {}),
    generatedAt: rest.generatedAt ?? new Date().toISOString(),
  });
  const text = json ? JSON.stringify(report, null, 2) : formatQuietHourLeverValidationReport(report);
  console.log(text);
  if (out !== undefined) {
    writeFileSync(out, `${text}\n`, 'utf8');
  }
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`quiet-hour-lever-validation-report: ${(err as Error)?.message ?? String(err)}`);
  process.exit(2);
}
