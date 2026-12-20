/**
 * scripts/quiet-hour-supply-report.ts — R4 quiet-hour supply CLI
 * (WL-0MXP2AJVD001MHRD, child of epic WL-0MXP29HVV009D883 AC1/AC3/AC4).
 *
 * Reads the rolling downtime logs of one or more worklog roots and prints the
 * R4 supply breakdown documented in
 * `docs/dev/quiet-hour-supply-r4-2026-12-19.md`:
 *   - every `idle-age-qualified` observation attributed to what stopped the
 *     tick (dispatched / offer-gated / no-candidate / wl-error / other /
 *     unattributed) plus the quiet-band offer-window gate mix;
 *   - quiet-band pause gaps (the no-candidate cooldown arm) and the quiet
 *     windows they swallowed;
 *   - scheduled-prompts dispatch share and the quiet-band dispatch baseline.
 *
 * Off-log measurement: never runs in a dispatch tick, never spawns `wl`,
 * never writes to the coordination dir.
 *
 * Options:
 *   --root <path>            a worklog root OR its `.worklog` directory
 *                            (repeatable; at least one required)
 *   --host <hostName>        keep only entries/dispatches from this host
 *   --from <iso>             inclusive lower bound
 *   --to <iso>               exclusive upper bound
 *   --quiet-start <hour>     quiet band start hour, UTC (default 0)
 *   --quiet-end <hour>       quiet band end hour, UTC, exclusive (default 7)
 *   --lookahead-seconds <n>  attribution look-ahead after a qualified row (default 120)
 *   --pause-gap-minutes <n>  gap threshold for a pause in the sample timeline (default 30)
 *   --json                   machine-readable report instead of Markdown
 *   --out <path>             also write the report to a file (Markdown unless --json)
 *
 * Exit 0 on a parsed window (an empty window is a valid, reported result),
 * 2 on a usage error or an unreadable `--root`.
 */

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { join, resolve, basename } from 'node:path';
import {
  parseCoordinationLogText,
  parseDispatchLogText,
  reduceQuietHourSupplyReport,
  formatQuietHourSupplyReport,
  type RootedCoordinationEntry,
  type QuietHourDispatchRecord,
  type QuietHourSupplyOptions,
} from '../packages/herdr/src/quiet-hour-supply-report.js';

interface Args extends QuietHourSupplyOptions {
  roots: string[];
  json: boolean;
  out?: string;
}

const USAGE = `usage: quiet-hour-supply-report --root <worklog-root|.worklog> [--root …] [--host <hostName>] [--from <iso>] [--to <iso>] [--quiet-start <hour>] [--quiet-end <hour>] [--lookahead-seconds <n>] [--pause-gap-minutes <n>] [--json] [--out <path>]`;

function parseArgs(argv: readonly string[]): Args | { error: string } {
  const args: Args = { roots: [], json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--json') args.json = true;
    else if (arg === '--root') args.roots.push(argv[++i] ?? '');
    else if (arg === '--host') args.hostName = argv[++i];
    else if (arg === '--from') args.from = argv[++i];
    else if (arg === '--to') args.to = argv[++i];
    else if (arg === '--quiet-start') args.quietStartHour = Number(argv[++i]);
    else if (arg === '--quiet-end') args.quietEndHour = Number(argv[++i]);
    else if (arg === '--lookahead-seconds') {
      args.attributionLookaheadMs = Number(argv[++i]) * 1000;
    } else if (arg === '--pause-gap-minutes') args.pauseGapMinutes = Number(argv[++i]);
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
  if (args.attributionLookaheadMs !== undefined &&
      (!Number.isFinite(args.attributionLookaheadMs) || args.attributionLookaheadMs <= 0)) {
    return { error: '--lookahead-seconds must be a positive number' };
  }
  if (args.pauseGapMinutes !== undefined && (!Number.isFinite(args.pauseGapMinutes) || args.pauseGapMinutes <= 0)) {
    return { error: '--pause-gap-minutes must be a positive number' };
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
    console.error(`quiet-hour-supply-report: ${parsed.error}`);
    console.error(USAGE);
    return 2;
  }

  const records: RootedCoordinationEntry[] = [];
  const dispatches: QuietHourDispatchRecord[] = [];
  let readableRoots = 0;
  for (const root of parsed.roots) {
    const dir = resolveLogDir(root);
    if (!existsSync(dir)) {
      console.error(`quiet-hour-supply-report: --root ${root} does not resolve to a readable directory (${dir})`);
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
    console.error('quiet-hour-supply-report: no readable --root');
    return 2;
  }

  const { roots: _roots, json, out, ...options } = parsed;
  const report = reduceQuietHourSupplyReport({ records, dispatches, ...options });
  const text = json ? JSON.stringify(report, null, 2) : formatQuietHourSupplyReport(report);
  console.log(text);
  if (out !== undefined) {
    writeFileSync(out, `${text}\n`, 'utf8');
  }
  return 0;
}

try {
  process.exit(main());
} catch (err) {
  console.error(`quiet-hour-supply-report: ${(err as Error)?.message ?? String(err)}`);
  process.exit(2);
}