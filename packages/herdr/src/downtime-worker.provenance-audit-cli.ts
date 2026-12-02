#!/usr/bin/env node
/**
 * packages/herdr/src/downtime-worker.provenance-audit-cli.ts — the read-only
 * `worklog-provenance-audit` command (WL-0MWU73AJH000T8WI, child 3 of
 * WL-0MWTWQSN8005FK5P).
 *
 * The operator-facing slice of the repeatable producer-review provenance audit:
 * this file owns only argument parsing, root resolution, wiring and output. The
 * acquisition seam (`downtime-worker.provenance-audit-source.ts`) reads each
 * root; the pure assembly (`downtime-worker.provenance-audit.ts`) derives the
 * rows, the groups and both renderings. No reporting logic is re-implemented
 * here — that would let the CLI disagree with the audit it prints.
 *
 * The shape mirrors `prep-supply-report-cli.ts` deliberately (argument parsing,
 * root resolution, injected I/O, `--now` replay, the `0/1/2` exit contract):
 * an operator should not have to learn a second CLI dialect.
 *
 * ## Replayable
 *
 * `--root <path>` is repeatable (duplicates collapse, first-seen order kept)
 * and `--now <iso>` freezes the evaluation instant, so a past window replays.
 * Roots are sorted by path and rows by item id (by the assembly), so two runs
 * at the same `--now` are byte-identical and a later `--now` changes only the
 * ages.
 *
 * ## Read-only
 *
 * Every operation is a read: the flagged-set `wl list`, per-item `wl show` /
 * `wl audit-show`, the outbound dependency edges and the rolling dispatch log.
 * No `wl` write, no marker/flag/assignee mutation, no dispatch decision. The
 * settings path is resolved WITHOUT `getDefaultSettingsPath()` (which creates
 * `~/.config/herdr`), so even a missing config is a pure read.
 *
 * Exit codes: 0 success, 1 one or more roots failed to read (the other roots
 * are still reported and the failures are named on stderr), 2 usage error / no
 * roots available.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildProvenanceAuditReport,
  renderProvenanceAuditReportJson,
  renderProvenanceAuditReportTable,
} from './downtime-worker.provenance-audit.js';
import {
  createProvenanceAuditDeps,
  type ProvenanceAuditDeps,
} from './downtime-worker.provenance-audit-source.js';
import { loadSettings } from './settings.js';

/** The `--help` text (also printed on a usage error). */
export const PROVENANCE_AUDIT_USAGE = `Provenance audit — read-only per-root producer-review flag provenance (WL-0MWU73AJH000T8WI)

usage: worklog-provenance-audit [--root <path>]... [--now <iso>] [--json]

Reports, for each worklog root, every prep-stage (\`idea\` and
\`intake_complete\`) item whose \`needsProducerReview\` flag is set, the source of
that flag, the evidence that decides it, how long it has been set, whether an
open producer question is recorded and which dispatcher holds apply.

options:
  --root <path>   Worklog root to report (the directory CONTAINING .worklog/).
                  Repeatable. When omitted, the \`downtimeWorklogRoots\`
                  active-root registry is used (see below).
  --now <iso>     Frozen evaluation instant (ISO-8601). Required for an exact
                  replay of a past window; defaults to the wall clock.
  --json          Emit the machine payload only. Without it the human table is
                  printed first, followed by the same payload.
  -h, --help      Print this help.

DATA SOURCES (all reads)
  \`wl list --json --needs-producer-review --include-not-started\` per root is
  the flagged set; \`--include-not-started\` keeps a future \`startOn\` from
  hiding a stale flag. Per flagged item the command reads
  \`wl show <id> --json\` (comments) and \`wl audit-show <id> --json\` (the
  stored audit record, \`null\` when none is stored). Dependency edges are the
  OUTBOUND \`depends-on\` direction only. The root's rolling dispatch log
  supplies the attempt markers and pane-close cooldowns.

OUTPUT
  Stable and diffable: roots sorted by path, rows by item id, holds in the
  published vocabulary order. Two runs at the same \`--now\` are identical; a
  later \`--now\` changes only the ages. Exit codes: 0 success; 1 one or more
  roots failed to read (the other roots are still reported, the failures are
  named on stderr); 2 usage error or no roots available.

ACTIVE-ROOT REGISTRY
  When --root is omitted the roots come from the \`downtimeWorklogRoots\` setting
  in ~/.config/herdr/worklog-plugin.json. The command is read-only: it never
  writes \`wl\`, never sets or clears a marker, flag or assignee, and never
  changes a dispatch decision.`;

/** Parsed CLI arguments. */
export interface ProvenanceAuditCliArgs {
  roots: string[];
  nowIso?: string;
  json: boolean;
  help: boolean;
}

/** Injected I/O (the production wiring is {@link defaultProvenanceAuditCliIo}). */
export interface ProvenanceAuditCliIo {
  deps: ProvenanceAuditDeps;
  loadRoots(): string[];
  nowMs(): number;
  stdout(text: string): void;
  stderr(text: string): void;
}

/**
 * Parse the argument vector. `--root` is repeatable (duplicates collapse,
 * first-seen order kept); both `--flag value` and `--flag=value` are accepted.
 */
export function parseProvenanceAuditArgs(
  argv: ReadonlyArray<string>,
): { args: ProvenanceAuditCliArgs } | { error: string } {
  const roots: string[] = [];
  let nowIso: string | undefined;
  let json = false;
  let help = false;

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--root' || arg.startsWith('--root=')) {
      const value = arg.startsWith('--root=') ? arg.slice('--root='.length) : argv[++index];
      if (value === undefined || value.length === 0) return { error: '--root needs a value' };
      if (!roots.includes(value)) roots.push(value);
      continue;
    }
    if (arg === '--now' || arg.startsWith('--now=')) {
      const value = arg.startsWith('--now=') ? arg.slice('--now='.length) : argv[++index];
      if (value === undefined || value.length === 0) {
        return { error: '--now needs an ISO-8601 instant' };
      }
      nowIso = value;
      continue;
    }
    return { error: `unknown argument: ${arg}` };
  }

  return { args: { roots, nowIso, json, help } };
}

/**
 * Resolve the settings file WITHOUT `getDefaultSettingsPath()`, whose
 * `mkdirSync` would be a write in a read-only command. A missing file makes
 * `loadSettings` return the fresh defaults (empty registry).
 */
function defaultSettingsPath(): string {
  return join(homedir(), '.config', 'herdr', 'worklog-plugin.json');
}

/** The production wiring: real reads, real output, registry roots. */
export function defaultProvenanceAuditCliIo(): ProvenanceAuditCliIo {
  return {
    deps: createProvenanceAuditDeps(),
    loadRoots: () => loadSettings(defaultSettingsPath()).downtimeWorklogRoots,
    nowMs: () => Date.now(),
    stdout: (text: string) => process.stdout.write(text.endsWith('\n') ? text : `${text}\n`),
    stderr: (text: string) => process.stderr.write(text.endsWith('\n') ? text : `${text}\n`),
  };
}

/** Run the command; resolves the process exit code. */
export async function main(
  argv: ReadonlyArray<string>,
  io: ProvenanceAuditCliIo = defaultProvenanceAuditCliIo(),
): Promise<number> {
  const parsed = parseProvenanceAuditArgs(argv);
  if ('error' in parsed) {
    io.stderr(`${parsed.error}\n\n${PROVENANCE_AUDIT_USAGE}`);
    return 2;
  }
  const { args } = parsed;
  if (args.help) {
    io.stdout(PROVENANCE_AUDIT_USAGE);
    return 0;
  }

  let now = io.nowMs();
  if (args.nowIso !== undefined) {
    now = Date.parse(args.nowIso);
    if (!Number.isFinite(now)) {
      io.stderr(`--now: not an ISO-8601 instant: ${args.nowIso}\n`);
      return 2;
    }
  }

  const roots = args.roots.length > 0 ? args.roots : io.loadRoots();
  if (roots.length === 0) {
    io.stderr(
      'No roots to report: pass --root <path> (repeatable) or register the active roots in the `downtimeWorklogRoots` setting of ~/.config/herdr/worklog-plugin.json.\n',
    );
    return 2;
  }

  const results = await io.deps.readRoots(roots);
  const report = buildProvenanceAuditReport(results, { now });
  if (args.json) {
    io.stdout(renderProvenanceAuditReportJson(report));
  } else {
    io.stdout(
      `${renderProvenanceAuditReportTable(report)}\n\n${renderProvenanceAuditReportJson(report)}`,
    );
  }

  if (report.errors.length > 0) {
    io.stderr(
      `provenance audit: ${report.errors.length} root(s) failed to read:\n${report.errors
        .map((failure) => `- ${failure.root}: ${failure.error}`)
        .join('\n')}\n`,
    );
    return 1;
  }
  return 0;
}

const invokedDirectly =
  typeof process.argv[1] === 'string' &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (invokedDirectly) {
  main(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error: unknown) => {
      process.stderr.write(
        `provenance-audit-cli: ${error instanceof Error ? error.message : String(error)}\n`,
      );
      process.exitCode = 1;
    });
}
