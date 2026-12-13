/**
 * `wl doctor acceptance-criteria` subcommand (WL-0MX9I8TPS00127GV AC4).
 *
 * Single responsibility: register the subcommand and render the read-only
 * report built by `src/doctor/acceptance-criteria-check.ts` — every item at or
 * past `in_review` that has no acceptance-criteria rows, i.e. the items the
 * audit system cannot check and the in-review guard cannot reach (it only
 * inspects transitions).
 *
 * Shape mirrors `doctor/audit-gaps.ts`: a narrow context, JSON via `--json`,
 * human output otherwise, and no mutation at all.
 */

import type { Command } from 'commander';
import type { WorklogDatabase } from '../../database.js';
import { buildAcceptanceCriteriaGapReport } from '../../doctor/acceptance-criteria-check.js';

/**
 * Narrow context the subcommand needs from the CLI registrar — never the full
 * `PluginContext` surface.
 */
export interface AcceptanceCriteriaCommandContext {
  /** JSON payload emitter. */
  output: { json: (data: unknown) => void };
  utils: {
    /** Fail loudly when the worklog is not initialised. */
    requireInitialized: () => void;
    /** Open the database, honouring the `--prefix` override. */
    getDatabase: (prefix?: string) => WorklogDatabase;
    /** Whether `--json` output mode was requested. */
    isJsonMode: () => boolean;
  };
}

/** Register the `wl doctor acceptance-criteria` subcommand. */
export function registerAcceptanceCriteriaCommand(
  doctor: Command,
  ctx: AcceptanceCriteriaCommandContext,
): void {
  const { output, utils } = ctx;

  doctor
    .command('acceptance-criteria')
    .description(
      'Report items at or past in_review with no acceptance-criteria rows (read-only; ' +
      'the items the audit system cannot check)',
    )
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((opts: { prefix?: string }) => {
      utils.requireInitialized();
      const db = utils.getDatabase(opts.prefix);
      const report = buildAcceptanceCriteriaGapReport(db.getAll(), (id) =>
        db.getAcceptanceCriteria(id).length,
      );

      if (utils.isJsonMode()) {
        output.json(report);
        return;
      }

      console.log(
        `Doctor acceptance-criteria: ${report.missingCount} of ${report.totalScanned} item(s) ` +
        `at or past in_review with no acceptance criteria ` +
        `(${report.backfillableCount} back-fillable from description prose).`,
      );
      if (report.missingCount === 0) {
        console.log('No acceptance-criteria gaps found.');
        return;
      }
      console.log('');
      for (const item of report.items) {
        const relationship = item.relationship === 'root' ? 'root' : `child of ${item.parentId}`;
        const age = `${item.ageDays}d`;
        const prose = item.backfillable
          ? `${item.proseCriteriaCount} prose criteria extractable`
          : 'no extractable prose criteria';
        console.log(
          `  ${item.id} (${item.stage}, ${relationship}, age ${age}, ${prose}) ${item.title}`,
        );
      }
      console.log('');
      console.log(
        'Read-only report. Add criteria with `wl ac add <id> "<criterion>"`, or add an ' +
        '"## Acceptance Criteria" section and re-run the in_review transition to back-fill it.',
      );
    });
}
