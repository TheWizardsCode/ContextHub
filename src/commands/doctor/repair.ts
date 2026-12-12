/**
 * `wl doctor repair` subcommand.
 *
 * Single responsibility: register the `repair` subcommand, which reports
 * live+attribution **hybrid rows** (a live `status` with a non-empty
 * `deletedBy`/`deleteReason`) and — only with the explicit `--apply` opt-in —
 * clears the stale attribution so the item becomes visible and updatable again.
 * Detection and the heal live in `src/doctor/hybrid-rows-check.ts`; this module
 * owns the CLI contract (report-as-default, the `--dry-run` alias, the
 * `--apply` safety gate, JSON/human rendering and the mutation lock).
 *
 * Report is the default and is strictly read-only; `--dry-run` is an explicit
 * alias for it. Mutation happens only when `--apply` is present, mirroring the
 * established `wl doctor foreign-items` / `wl doctor prune` convention. The
 * heal goes through `db.update` (clearing `deletedBy`/`deleteReason` re-stamps
 * `updatedAt`), so it propagates through full and delta sync as a normal write
 * and is never a hard delete — `status === 'deleted'` tombstones are out of
 * scope.
 */

import type { Command } from 'commander';
import type { WorklogDatabase } from '../../database.js';
import {
  applyHybridRowHeal,
  buildHybridRowsReport,
  type HybridRowsReport,
} from '../../doctor/hybrid-rows-check.js';
import { withStoreMutationLock } from '../../mutation-lock.js';
import { getConfiguredUserEmail } from '../../sync.js';

/**
 * Narrow context the repair subcommand needs from the CLI registrar — never
 * the full `PluginContext` surface.
 */
export interface RepairCommandContext {
  /** JSON payload emitter. */
  output: { json: (data: unknown) => void };
  /** Worklog data directory, used to serialise the mutating run. */
  dataPath: string;
  utils: {
    /** Fail loudly when the worklog is not initialised. */
    requireInitialized: () => void;
    /** Open the database, honouring the `--prefix` override. */
    getDatabase: (prefix?: string) => WorklogDatabase;
    /** Whether `--json` output mode was requested. */
    isJsonMode: () => boolean;
  };
}

/** Render the hybrid rows in a report as human-readable lines. */
function printReport(report: HybridRowsReport): void {
  const suffix = report.dryRun ? ' (report only; nothing was modified)' : '';
  console.log(
    `Doctor repair: ${report.totalItems} item(s) scanned, ` +
      `${report.hybridCount} hybrid row(s) (live status + stale delete attribution)${suffix}.`,
  );
  if (report.hybridCount === 0) {
    console.log('No hybrid rows found.');
    return;
  }
  for (const row of report.rows) {
    const attribution =
      `deletedBy: ${row.deletedBy || '(none)'}, ` +
      `deleteReason: ${row.deleteReason || '(none)'}`;
    console.log(`  - ${row.id} [${row.status}] ${row.title} — ${attribution}`);
  }
  if (report.dryRun) {
    console.log('Use --apply to clear the stale attribution on these rows.');
  }
}

/** Register the `wl doctor repair` subcommand on the parent `doctor` command. */
export function registerRepairCommand(doctor: Command, ctx: RepairCommandContext): void {
  const { output, dataPath, utils } = ctx;

  doctor
    .command('repair')
    .description(
      'Report live work items carrying a stale delete attribution (hybrid rows); clears the attribution with --apply',
    )
    .option('--dry-run', 'Report hybrid rows without modifying anything (default)')
    .option(
      '--apply',
      'Clear deletedBy/deleteReason on every hybrid row (a normal write; never a hard delete; requires explicit opt-in)',
    )
    .option(
      '--repaired-by <repairedBy>',
      'Identity recorded in the audit comment (default: the configured git identity)',
    )
    .option('--prefix <prefix>', 'Override the default prefix')
    .action(
      async (opts: { dryRun?: boolean; apply?: boolean; repairedBy?: string; prefix?: string }) => {
        utils.requireInitialized();
        try {
          const db = utils.getDatabase(opts.prefix);
          const isJsonMode = utils.isJsonMode();
          // `--dry-run` wins over `--apply`: an explicit preview request must
          // never mutate, regardless of the other flag.
          const apply = opts.apply === true && opts.dryRun !== true;

          // Report mode (default): read-only, no writes, no mutation lock.
          if (!apply) {
            const report = buildHybridRowsReport(db.getAll(), true);
            if (isJsonMode) {
              output.json(report);
              return;
            }
            printReport(report);
            return;
          }

          // Apply mode: heal every hybrid row under the store mutation lock.
          const flagRepairedBy =
            typeof opts.repairedBy === 'string' ? opts.repairedBy.trim() : '';
          const author = flagRepairedBy || (await getConfiguredUserEmail()) || 'wl doctor repair';

          const result = await withStoreMutationLock(dataPath, async () => {
            // Build the report from the live store while the lock is held, so
            // the ids we heal are exactly the ids we reported.
            const report = buildHybridRowsReport(db.getAll(), false);
            const heal = applyHybridRowHeal(db, report.hybridIds, { author });
            return { report, heal };
          });

          if (isJsonMode) {
            output.json({ ...result.heal, rows: result.report.rows });
            if (!result.heal.success) process.exitCode = 1;
            return;
          }

          console.log(
            `Doctor repair: healed ${result.heal.healedCount} of ` +
              `${result.heal.hybridBefore} hybrid row(s)` +
              ` (remaining hybrids: ${result.heal.hybridAfter}).`,
          );
          if (result.heal.healedIds.length > 0) {
            console.log('Healed IDs:');
            for (const id of result.heal.healedIds) console.log(`  - ${id}`);
          }
          if (result.heal.errors.length > 0) {
            console.log(`${result.heal.errors.length} error(s):`);
            for (const e of result.heal.errors) console.log(`  - ${e.id}: ${e.error}`);
            process.exitCode = 1;
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (utils.isJsonMode()) output.json({ success: false, error: message });
          else console.error(`Doctor repair failed: ${message}`);
          process.exitCode = 1;
        }
      },
    );
}
