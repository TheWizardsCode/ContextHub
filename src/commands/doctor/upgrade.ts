/**
 * `wl doctor upgrade` subcommand.
 *
 * Single responsibility: register the `upgrade` subcommand, which previews
 * (`--dry-run`) or applies (`--confirm`) pending database schema migrations
 * and outdated git hooks. Migration listing/execution and hook inspection are
 * delegated to `src/migrations/` and `src/doctor/hook-upgrade.js`; this module
 * only owns the CLI contract (options, JSON/human rendering, the interactive
 * confirmation prompt, the guarded mutation and the failure exit code).
 *
 * Extracted from `src/commands/doctor.ts` (WL-0MW084QD9008A1K8, parent
 * WL-0MVGKH1770008MNU) as a move-only refactor: it imports only concrete
 * sibling modules and never imports from the registrar.
 */

import type { Command } from 'commander';
import * as path from 'node:path';
import {
  listPendingMigrations,
  runMigrations,
  auditPreservationSummary,
  acceptanceCriteriaBackfillSummary,
  acceptanceCriteriaStripSummary,
  MigrationUnsafeError,
  type AuditPreservationSummary,
  type AcceptanceCriteriaBackfillSummary,
} from '../../migrations/index.js';
import { dryRunHooks, upgradeHooks, detectHooksTargetDir } from '../../doctor/hook-upgrade.js';
import { withStoreMutationLock } from '../../mutation-lock.js';

/**
 * Narrow context the upgrade subcommand needs from the CLI registrar — never
 * the full `PluginContext` surface.
 */
export interface UpgradeCommandContext {
  /** JSON payload emitter. */
  output: { json: (data: unknown) => void };
  /** Worklog data directory, used to serialise the mutating run. */
  dataPath: string;
  utils: {
    /** Fail loudly when the worklog is not initialised. */
    requireInitialized: () => void;
    /** Whether `--json` output mode was requested. */
    isJsonMode: () => boolean;
  };
}

/** Register the `wl doctor upgrade` subcommand on the parent `doctor` command. */
export function registerUpgradeCommand(doctor: Command, ctx: UpgradeCommandContext): void {
  const { output, utils, dataPath } = ctx;
  // Resolve the database the same way the migration runner's default does, but
  // from the injected `dataPath` so an explicit worklog location is honoured
  // (WL-0MW1W61CG005K893).
  const dbFile = path.join(path.dirname(dataPath), 'worklog.db');

  /** Human-readable migration line: neutralised entries never read as unsafe. */
  const formatMigration = (p: { id: string; description: string; safe: boolean; neutralised?: boolean }): string =>
    ` - ${p.id}: ${p.description} (${p.neutralised ? 'no-op (historical)' : `safe=${p.safe}`})`;

  /**
   * Legacy audit-text blast radius (WL-0MW1W61CG005K893): how much legacy data
   * the pending drop would touch, and how much of it has no preserved copy yet.
   * `null` when there is nothing to lose.
   */
  const preservation = auditPreservationSummary(dbFile);

  /**
   * The acceptance-criteria back-fill (WL-0MWXJH4CC001V5G9): what the pending
   * back-fill would insert, computed read-only so `--dry-run` prints the same
   * counts the applying run logs without writing anything.
   */
  const acBackfill = acceptanceCriteriaBackfillSummary(dbFile);
  const BACKFILL_MIGRATION_ID = '20261128-backfill-acceptance-criteria';
  const isBackfillPending = (migrations: { id: string }[]): boolean =>
    migrations.some((m) => m.id === BACKFILL_MIGRATION_ID);

  /**
   * The acceptance-criteria strip (WL-0MWXJHABR009PRVP): what the pending strip
   * would remove, computed read-only so `--dry-run` prints the same counts the
   * applying run logs without rewriting a single description.
   */
  const acStrip = acceptanceCriteriaStripSummary(dbFile);
  const STRIP_MIGRATION_ID = '20261128-strip-acceptance-criteria';
  const isStripPending = (migrations: { id: string }[]): boolean =>
    migrations.some((m) => m.id === STRIP_MIGRATION_ID);

  /**
   * The legacy audit-text blast radius as human lines (WL-0MW1W61CG005K893).
   * One formatter shared by the dry-run and the applying run, so the operator
   * sees the same four counts (candidates, parsed, preserved, orphaned) plus
   * the already-preserved detail in **both** modes and can approve on
   * evidence rather than faith.
   *
   * `orphaned` is the count with no successor row *right now*: the drop
   * migration re-runs the preservation sweep first, so those values are
   * preserved rather than destroyed — the gate refuses only when preservation
   * itself cannot complete.
   */
  const preservationLines = (p: AuditPreservationSummary): string[] => [
    ` - items with legacy audit text: ${p.candidates}`,
    ` - already mapped to audit_results: ${p.mappedToAuditResult}`,
    ` - unmappable, preserved verbatim on apply: ${p.preserveOnly}`,
    ` - already preserved in legacy_audit_preserved: ${p.alreadyPreserved}`,
    ` - orphaned (no successor row yet; the drop preserves these first): ${p.orphaned}`,
  ];

  /** True when there is legacy audit text worth reporting. */
  const hasPreservation = (p: AuditPreservationSummary | null): p is AuditPreservationSummary =>
    p !== null && p.candidates > 0;

  /**
   * Acceptance-criteria back-fill counts (WL-0MWXJH4CC001V5G9), rendered the
   * same way in the dry-run and the applying run so the operator can approve on
   * evidence. Empty when the back-fill is already applied or nothing parses.
   */
  const acBackfillLines = (s: AcceptanceCriteriaBackfillSummary): string[] => [
    ` - items scanned: ${s.itemsScanned}`,
    ` - items with an AC section: ${s.itemsWithSection}`,
    ` - criteria to insert: ${s.criteriaInserted}`,
    ` - descriptions to strip: ${s.descriptionsStripped}`,
    ` - skipped/unparseable: ${s.skippedUnparseable.length}`,
    ...(s.skippedUnparseable.length > 0 ? [`   ${s.skippedUnparseable.join(', ')}`] : []),
  ];

  /**
   * Acceptance-criteria strip counts (WL-0MWXJHABR009PRVP), rendered the same
   * way in the dry-run and the applying run. Preferred ids are reported as
   * `skipped: no rows`: the strip refuses to drop prose the table has no copy
   * of, so the operator can see exactly which items keep their section.
   */
  const acStripLines = (s: AcceptanceCriteriaBackfillSummary): string[] => [
    ` - items scanned: ${s.itemsScanned}`,
    ` - items with an AC section: ${s.itemsWithSection}`,
    ` - criteria to insert: ${s.criteriaInserted}`,
    ` - descriptions to strip: ${s.descriptionsStripped}`,
    ` - skipped: no rows (${s.skippedUnparseable.length})`,
    ...(s.skippedUnparseable.length > 0 ? [`   ${s.skippedUnparseable.join(', ')}`] : []),
  ];

  const reportUnsafeMigration = (err: MigrationUnsafeError): void => {
    if (utils.isJsonMode()) {
      output.json({
        success: false,
        error: err.message,
        migrationId: err.migrationId,
        offendingIds: err.offendingIds,
        // The blast radius is carried on the refusal path too, so a JSON
        // consumer sees the same four counts as the success paths
        // (AC2, WL-0MW2F2AC8002BBRV).
        ...(preservation !== null ? { preservation } : {}),
      });
      return;
    }
    console.error(`Refusing to upgrade: ${err.message}`);
    console.error(
      'No data was changed. Re-run after investigating the listed work items (the migration stays pending).',
    );
  };

  doctor
    .command('upgrade')
    .description('Preview or apply pending database schema migrations and outdated git hooks')
    .option('--dry-run', 'Preview pending migrations and outdated hooks without applying them')
    .option('--confirm', 'Apply pending migrations and outdated hooks (non-interactive)')
    .option('--prefix <prefix>', 'Override the default prefix')
    .action(async (opts: { dryRun?: boolean; confirm?: boolean; prefix?: string }) => {
      // Migration + hook upgrade subcommand
      utils.requireInitialized();
      try {
        const pending = listPendingMigrations(dbFile);
        const hooksTargetDir = detectHooksTargetDir();
        const hooksResult = dryRunHooks('.githooks', hooksTargetDir);

        const hasPendingMigrations = pending && pending.length > 0;
        const hasOutdatedHooks = hooksResult.outdatedCount > 0;
        // Project hooks that evolved past the embedded template. They are never
        // rewritten (WL-0MWWS66JM0090RQ5), but the operator must see that they
        // were deliberately left alone rather than silently skipped.
        const newerHooks = hooksResult.hooks.filter(h => h.status === 'newer');

        if (!hasPendingMigrations && !hasOutdatedHooks) {
          if (utils.isJsonMode()) {
            output.json({ success: true, pending: [], hooks: hooksResult });
            return;
          }
          console.log('Doctor: no pending migrations. See docs/migrations.md for migration policy and guidance.');
          console.log(
            newerHooks.length > 0
              ? 'Doctor: no installed hook needs upgrading; the hooks below are newer than the embedded template and are left untouched.'
              : 'Doctor: all installed hooks are up-to-date.'
          );
          newerHooks.forEach(h => console.log(` - ${h.name}: ${h.reason ?? 'newer than the template'}`));
          return;
        }

        if (opts.dryRun) {
          if (utils.isJsonMode()) {
            const out: any = {
              success: true,
              dryRun: true,
              pending: hasPendingMigrations ? pending : [],
              hooks: hooksResult,
            };
            if (preservation !== null) out.preservation = preservation;
            if (acBackfill !== null && isBackfillPending(pending)) {
              out.acceptanceCriteriaBackfill = acBackfill;
            }
            if (acStrip !== null && isStripPending(pending)) {
              out.acceptanceCriteriaStrip = acStrip;
            }
            output.json(out);
            return;
          }
          // Dry-run: list all pending migrations
          if (hasPendingMigrations) {
            console.log('Pending migrations:');
            pending.forEach(p => console.log(formatMigration(p)));
          }
          // Legacy audit-text blast radius (WL-0MW1W61CG005K893)
          if (hasPreservation(preservation)) {
            console.log('');
            console.log('Legacy audit text (workitems.audit):');
            preservationLines(preservation).forEach(line => console.log(line));
          }
          // Acceptance-criteria back-fill counts, same as the applying run.
          if (acBackfill !== null && isBackfillPending(pending)) {
            console.log('');
            console.log('Acceptance-criteria back-fill:');
            acBackfillLines(acBackfill).forEach(line => console.log(line));
          }
          // Acceptance-criteria strip counts, same as the applying run.
          if (acStrip !== null && isStripPending(pending)) {
            console.log('');
            console.log('Acceptance-criteria strip:');
            acStripLines(acStrip).forEach(line => console.log(line));
          }
          // List outdated hooks
          if (hasOutdatedHooks) {
            console.log('');
            console.log('Outdated hooks:');
            hooksResult.hooks
              .filter(h => h.status === 'outdated')
              .forEach(h => console.log(` - ${h.name} at ${h.hookPath}`));
          }
          if (newerHooks.length > 0) {
            console.log('');
            console.log('Newer hooks (left untouched — project-evolved past the template):');
            newerHooks.forEach(h => console.log(` - ${h.name} at ${h.hookPath}: ${h.reason ?? 'newer'}`));
          }
          if (!hasOutdatedHooks && hasPendingMigrations) {
            console.log('');
            console.log('Doctor: no installed hook needs upgrading.');
          }
          return;
        }

        // Not a dry-run: list safe migrations and outdated hooks, ask to apply
        const safeMigs = pending ? pending.filter(p => p.safe) : [];
        if (utils.isJsonMode()) {
          if (!opts.confirm) {
            const out: any = {
              success: true,
              pending: hasPendingMigrations ? pending : [],
              safeMigrations: safeMigs,
              hooks: hooksResult,
              requiresConfirm: true,
            };
            // The blast radius is reported before applying in JSON mode too
            // (AC4, WL-0MW1W61CG005K893).
            if (preservation !== null) out.preservation = preservation;
            if (acBackfill !== null && isBackfillPending(pending)) {
              out.acceptanceCriteriaBackfill = acBackfill;
            }
            if (acStrip !== null && isStripPending(pending)) {
              out.acceptanceCriteriaStrip = acStrip;
            }
            output.json(out);
            return;
          }

          // Apply hooks first, then migrations
          let hooksApplied: string[] = [];
          let hooksSkipped: string[] = [];
          let hookError: string | undefined;

          if (hasOutdatedHooks) {
            const hookResult = upgradeHooks('.githooks', hooksTargetDir);
            if (hookResult.success) {
              hooksApplied = hookResult.upgraded;
              hooksSkipped = hookResult.skipped;
            } else {
              hookError = hookResult.error;
            }
          }

          if (hookError) {
            process.exitCode = 1;
            output.json({ success: false, error: hookError });
            return;
          }

          try {
            let migrationResult = { applied: [] as any[], backups: [] as string[] };
            if (hasPendingMigrations) {
              migrationResult = withStoreMutationLock(dataPath, () => runMigrations({
                dryRun: false,
                confirm: true,
                logger: { info: s => console.error(s), error: s => console.error(s) }
              }, dbFile));
            }

            output.json({
              success: true,
              pending: hasPendingMigrations ? pending : [],
              safeMigrations: safeMigs,
              applied: migrationResult.applied,
              backups: migrationResult.backups,
              // Pre-apply blast radius: what the run had to preserve
              // (AC4, WL-0MW1W61CG005K893).
              ...(preservation !== null ? { preservation } : {}),
              ...(acBackfill !== null && isBackfillPending(pending)
                ? { acceptanceCriteriaBackfill: acBackfill }
                : {}),
              ...(acStrip !== null && isStripPending(pending)
                ? { acceptanceCriteriaStrip: acStrip }
                : {}),
              hooks: hooksResult,
              hooksApplied,
              hooksSkipped,
            });
            return;
          } catch (err) {
            if (err instanceof MigrationUnsafeError) {
              process.exitCode = 1;
              reportUnsafeMigration(err);
              return;
            }
            const message = err instanceof Error ? err.message : String(err);
            process.exitCode = 1;
            output.json({ success: false, error: message });
            return;
          }
        }
        console.log('Pending safe migrations:');
        safeMigs.forEach(p => console.log(formatMigration(p)));
        // The same blast radius the dry-run shows, before anything is applied
        // (AC4, WL-0MW1W61CG005K893).
        if (hasPreservation(preservation)) {
          console.log('');
          console.log('Legacy audit text (workitems.audit):');
          preservationLines(preservation).forEach(line => console.log(line));
        }
        if (acBackfill !== null && isBackfillPending(pending)) {
          console.log('');
          console.log('Acceptance-criteria back-fill:');
          acBackfillLines(acBackfill).forEach(line => console.log(line));
        }
        if (acStrip !== null && isStripPending(pending)) {
          console.log('');
          console.log('Acceptance-criteria strip:');
          acStripLines(acStrip).forEach(line => console.log(line));
        }
        console.log('');

        // Confirm before applying unless --confirm provided
        let proceed = Boolean(opts.confirm);
        const totalItems = (hasPendingMigrations ? pending.length : 0) + hooksResult.outdatedCount;
        if (totalItems > 0 && !proceed) {
          // Prompt interactively
          const readlineMod = await import('node:readline');
          const answer = await new Promise<boolean>(resolve => {
            const rl = readlineMod.createInterface({ input: process.stdin, output: process.stdout });
            const parts: string[] = [];
            if (hasPendingMigrations) parts.push(`${pending.length} pending migration(s)`);
            if (hasOutdatedHooks) parts.push(`${hooksResult.outdatedCount} outdated hook(s)`);
            rl.question(`Apply ${parts.join(' and ')}? (y/N): `, (a: string) => {
              rl.close();
              const v = (a || '').trim().toLowerCase();
              resolve(v === 'y' || v === 'yes');
            });
          });
          proceed = answer;
        }

        if (!proceed) {
          if (utils.isJsonMode()) output.json({ success: false, message: 'User declined to apply changes' });
          else console.log('Aborted: changes not applied.');
          return;
        }

        // Apply hooks first, then migrations
        let hooksApplied: string[] = [];
        let hookError: string | undefined;
        if (hasOutdatedHooks) {
          const hookResult = upgradeHooks('.githooks', hooksTargetDir);
          if (hookResult.success) {
            hooksApplied = hookResult.upgraded;
          } else {
            hookError = hookResult.error;
          }
        }

        if (hookError) {
          if (utils.isJsonMode()) {
            output.json({ success: false, error: hookError });
          } else {
            console.error(`Hook upgrade failed: ${hookError}`);
          }
          return;
        }

        // Apply migrations
        try {
          let migrationResult = { applied: [] as any[], backups: [] as string[] };
          if (hasPendingMigrations) {
            migrationResult = withStoreMutationLock(dataPath, () => runMigrations({ dryRun: false, confirm: true, logger: { info: s => console.error(s), error: s => console.error(s) } }, dbFile));
          }
          if (utils.isJsonMode()) {
            output.json({
              success: true,
              applied: migrationResult.applied,
              backups: migrationResult.backups,
              // Pre-apply blast radius (AC4, WL-0MW1W61CG005K893).
              ...(preservation !== null ? { preservation } : {}),
              ...(acBackfill !== null && isBackfillPending(pending)
                ? { acceptanceCriteriaBackfill: acBackfill }
                : {}),
              ...(acStrip !== null && isStripPending(pending)
                ? { acceptanceCriteriaStrip: acStrip }
                : {}),
            });
            return;
          }
          if (migrationResult.applied.length > 0) {
            console.log(`Applied migrations: ${migrationResult.applied.map(a => a.id).join(', ')}`);
          }
          if (migrationResult.backups && migrationResult.backups.length > 0) console.log(`Backups: ${migrationResult.backups.join(', ')}`);
          if (hooksApplied.length > 0) {
            console.log(`Upgraded hooks: ${hooksApplied.join(', ')}`);
          }
          if (newerHooks.length > 0) {
            console.log(`Left untouched (newer than the template): ${newerHooks.map(h => h.name).join(', ')}`);
          }
        } catch (err) {
          if (err instanceof MigrationUnsafeError) {
            process.exitCode = 1;
            reportUnsafeMigration(err);
            return;
          }
          const message = err instanceof Error ? err.message : String(err);
          if (utils.isJsonMode()) output.json({ success: false, error: message });
          else console.error(`Migration failed: ${message}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        if (utils.isJsonMode()) output.json({ success: false, error: message });
        else console.error(`Doctor upgrade failed: ${message}`);
      }
    });
}
