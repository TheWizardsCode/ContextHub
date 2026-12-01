/**
 * Cross-host local-slot fairness report (WL-0MWNYIL3Y0093GY0, child
 * WL-0MWO36PZ800887BI).
 *
 * Reduces a llama-proxy structured log into the per-host participation and
 * audit-slot table documented in `docs/dev/cross-host-slot-fairness.md`. This
 * is an **off-log** measurement: it never runs inside a dispatch tick, never
 * spawns `wl`, and never touches the coordination dir (parent constraint
 * "Hot-path budget").
 *
 * Input (exactly one):
 *   --file <path>      a raw `proxy.log` file
 *   --url <proxyUri>   fetch a live window from `GET {url}/logs/tail?lines=N`
 *                      (the `initial` SSE payload is unwrapped)
 *   -                  read the log from stdin (default)
 *
 * Options:
 *   --lines <n>        lines requested from `--url` (default 200000)
 *   --top <n>          owner-session shares to print (default 10)
 *   --dispatch-log <path>
 *                      the dispatcher's rolling dispatch log
 *                      (`<worklog-root>/.worklog/downtime-dispatches.log`);
 *                      supplies the `sessionId → hostId` join so local
 *                      slot-seconds are reported PER HOST
 *                      (WL-0MX3LR5JE002Z4PS AC4). Without it every owned
 *                      second is reported as unattributed.
 *   --json             machine-readable report instead of the table
 *
 * Examples:
 *   npx tsx scripts/cross-host-slot-fairness-report.ts --file proxy.log.2026-11-30_14 \
 *     --dispatch-log /home/me/projects/App/.worklog/downtime-dispatches.log
 *   npx tsx scripts/cross-host-slot-fairness-report.ts --url http://192.168.0.199:8000
 *   ssh proxy 'cat /var/log/llama-proxy/proxy.log' | npx tsx scripts/cross-host-slot-fairness-report.ts
 *
 * Exit 0 on a parsed window; 2 on a usage error or an unreadable source. The
 * reducer is total, so malformed lines inside a readable source never fail.
 */

import { readFileSync } from 'node:fs';
import {
  buildSessionHostMap,
  parseProxyLogText,
  reduceCrossHostSlotFairness,
  formatCrossHostFairnessTable,
  type DispatchHostRecord,
} from '../packages/herdr/src/cross-host-slot-fairness.js';

interface Args {
  file?: string;
  url?: string;
  dispatchLog?: string;
  lines: number;
  top: number;
  json: boolean;
}

function parseArgs(argv: readonly string[]): Args | { error: string } {
  const args: Args = { lines: 200_000, top: 10, json: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--json') args.json = true;
    else if (arg === '--file') args.file = argv[++i];
    else if (arg === '--url') args.url = argv[++i];
    else if (arg === '--dispatch-log') args.dispatchLog = argv[++i];
    else if (arg === '--lines') args.lines = Number(argv[++i]);
    else if (arg === '--top') args.top = Number(argv[++i]);
    else if (arg === '-' || arg === '--stdin') {
      // default stdin
    } else if (arg === '--help' || arg === '-h') {
      return { error: 'help' };
    } else {
      return { error: `unknown argument: ${arg}` };
    }
  }
  if (args.file !== undefined && args.url !== undefined) {
    return { error: 'use exactly one of --file / --url / stdin' };
  }
  if (!Number.isFinite(args.lines) || args.lines <= 0) return { error: '--lines must be a positive number' };
  if (!Number.isFinite(args.top) || args.top < 0) return { error: '--top must be a non-negative number' };
  return args;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function readSource(args: Args): Promise<string> {
  if (args.file !== undefined) return readFileSync(args.file, 'utf8');
  if (args.url !== undefined) {
    const base = args.url.replace(/\/+$/, '');
    const response = await fetch(`${base}/logs/tail?lines=${args.lines}&source=proxy`);
    if (!response.ok) throw new Error(`GET ${base}/logs/tail -> HTTP ${response.status}`);
    return await response.text();
  }
  return readStdin();
}

/**
 * Read the dispatcher's rolling dispatch log (`downtime-dispatches.log`) as
 * JSONL. Fail-open per line: a blank or malformed line is skipped, and an
 * unreadable file is a usage error (the caller asked for a join that cannot be
 * built).
 */
function readDispatchLog(path: string): DispatchHostRecord[] {
  const raw = readFileSync(path, 'utf8');
  const out: DispatchHostRecord[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (typeof parsed === 'object' && parsed !== null) out.push(parsed as DispatchHostRecord);
    } catch {
      // malformed line → skip (fail-safe)
    }
  }
  return out;
}

async function main(): Promise<number> {
  const parsed = parseArgs(process.argv.slice(2));
  if ('error' in parsed) {
    if (parsed.error === 'help') {
      console.log('usage: cross-host-slot-fairness-report [--file <log> | --url <proxy> | -] [--dispatch-log <path>] [--lines n] [--top n] [--json]');
      return 0;
    }
    console.error(`cross-host-slot-fairness-report: ${parsed.error}`);
    return 2;
  }
  let text: string;
  try {
    text = await readSource(parsed);
  } catch (err) {
    console.error(`cross-host-slot-fairness-report: cannot read source: ${(err as Error).message}`);
    return 2;
  }
  let hostOfSession: Map<string, string> | undefined;
  if (parsed.dispatchLog !== undefined) {
    try {
      hostOfSession = buildSessionHostMap(readDispatchLog(parsed.dispatchLog));
    } catch (err) {
      console.error(
        `cross-host-slot-fairness-report: cannot read --dispatch-log: ${(err as Error).message}`,
      );
      return 2;
    }
  }
  const report = reduceCrossHostSlotFairness(parseProxyLogText(text), {
    topOwners: parsed.top,
    ...(hostOfSession !== undefined ? { hostOfSession } : {}),
  });
  console.log(parsed.json ? JSON.stringify(report, null, 2) : formatCrossHostFairnessTable(report));
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    console.error(`cross-host-slot-fairness-report: ${(err as Error)?.message ?? String(err)}`);
    process.exit(2);
  });
