/**
 * Acceptance-criteria commands - Manage first-class AC rows on work items.
 *
 * Parent: WL-0MWXBHODR002ZLJG (first-class acceptance criteria).
 * Slice: WL-0MWXJGZZB005JANC (`wl ac` CLI commands).
 *
 * Shape mirrors `src/commands/comment.ts` (a commander subcommand group over
 * the shared database facade) and `src/commands/cli-utils.ts` (JSON mode and
 * exit-code helpers). All five subcommands support `--json` and exit non-zero
 * for an unknown id or an invalid argument.
 *
 * `search` uses `db.searchAcceptanceCriteria`: the acceptance-criteria table is
 * not covered by the `worklog_fts` index (which indexes work items only), so
 * the store's equivalent `LIKE` fallback is the existing search plumbing, and
 * it preserves the same ordering semantics (`workItemId`, then `position`, then
 * id).
 */

import type { PluginContext } from '../plugin-types.js';
import type {
  AcAddOptions,
  AcDeleteOptions,
  AcSearchOptions,
  AcShowOptions,
  AcUpdateOptions,
} from '../cli-types.js';
import type {
  AcceptanceCriterion,
  AcceptanceCriterionStatus,
  CreateAcceptanceCriterionInput,
  UpdateAcceptanceCriterionInput,
} from '../types.js';
import { ACCEPTANCE_CRITERION_STATUSES } from '@worklog/shared/types';
import { withStoreMutationLock } from '../mutation-lock.js';

/**
 * Criteria not yet met (display-only selection; acceptance-criterion status is
 * advisory and no gate may branch on it — WL-0MWXJGTPD006MZ3R). Kept in this
 * AC display module so `wl interview`'s explanation can name the unmet
 * criteria without adding a status branch outside the display layer
 * (SA-0MY36831R008TCFU).
 */
export function unmetAcceptanceCriteria(
  criteria: ReadonlyArray<AcceptanceCriterion> | undefined,
): AcceptanceCriterion[] {
  return (criteria ?? []).filter((criterion) => criterion.status !== 'met');
}

/** One criterion rendered for human output. */
function formatCriterion(criterion: AcceptanceCriterion, index?: number): string[] {
  const lines: string[] = [];
  const prefix = index === undefined ? '' : `${index + 1}. `;
  lines.push(`${prefix}[${criterion.status}] ${criterion.text}`);
  if (criterion.originalText) lines.push(`   original: ${criterion.originalText}`);
  if (criterion.modificationJustification) {
    lines.push(`   justification: ${criterion.modificationJustification}`);
  }
  lines.push(`   id: ${criterion.id}`);
  return lines;
}

export default function register(ctx: PluginContext): void {
  const { program, output, utils } = ctx;

  const acCommand = program
    .command('ac')
    .description('Manage acceptance criteria on work items');

  /** Report a CLI error and exit non-zero (JSON mode emits the payload). */
  function fail(message: string): never {
    output.error(message, { success: false, error: message });
    process.exit(1);
  }

  /** Validate a status against the shared vocabulary. */
  const validateStatus = (raw: string | undefined): AcceptanceCriterionStatus | undefined => {
    if (raw === undefined) return undefined;
    if (!(ACCEPTANCE_CRITERION_STATUSES as readonly string[]).includes(raw)) {
      fail(
        `Invalid acceptance criterion status '${raw}' (expected one of ${ACCEPTANCE_CRITERION_STATUSES.join(', ')})`
      );
    }
    return raw as AcceptanceCriterionStatus;
  };

  /** Parse a `--position` value; rejects anything but a non-negative integer. */
  const parsePosition = (raw: string | undefined): number | undefined => {
    if (raw === undefined) return undefined;
    const value = Number(raw);
    if (!Number.isInteger(value) || value < 0) {
      fail(`Invalid --position '${raw}': expected a non-negative integer`);
    }
    return value;
  };

  acCommand
    .command('add <workItemId> [text]')
    .description('Add an acceptance criterion to a work item')
    .option('-t, --text <text>', 'Criterion text (alternative to the positional argument)')
    .option('-s, --status <status>', `Status (${ACCEPTANCE_CRITERION_STATUSES.join('|')}; default unmet)`)
    .option('-p, --position <position>', 'Insert at this 0-based position (default: append)')
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((workItemId: string, text: string | undefined, options: AcAddOptions) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);
      const normalizedWorkItemId = utils.normalizeCliId(workItemId, options.prefix) || workItemId;

      if (!db.get(normalizedWorkItemId)) {
        fail(`Work item not found: ${workItemId}`);
      }
      if (text !== undefined && options.text !== undefined) {
        fail('Cannot use both positional text and --text.');
      }
      const criterionText = options.text ?? text;
      if (!criterionText || criterionText.trim() === '') {
        fail('Missing acceptance criterion text. Provide it as a positional argument or with --text.');
      }
      const status = validateStatus(options.status);
      const position = parsePosition(options.position);

      const input: CreateAcceptanceCriterionInput = {
        workItemId: normalizedWorkItemId,
        text: criterionText,
      };
      if (status !== undefined) input.status = status;
      if (position !== undefined) input.position = position;

      const criterion = withStoreMutationLock(ctx.dataPath, () =>
        db.addAcceptanceCriterion(input)
      );
      if (!criterion) {
        fail(`Work item not found: ${workItemId}`);
      }
      const criteria = db.getAcceptanceCriteria(normalizedWorkItemId);

      if (utils.isJsonMode()) {
        output.json({ success: true, workItemId: normalizedWorkItemId, criterion, criteria });
      } else {
        console.log('Added acceptance criterion:');
        console.log(formatCriterion(criterion).join('\n'));
      }
    });

  acCommand
    .command('update <criterionId>')
    .description('Update an acceptance criterion (text, status, position or modification record)')
    .option('-t, --text <text>', 'New criterion text')
    .option('-s, --status <status>', `New status (${ACCEPTANCE_CRITERION_STATUSES.join('|')})`)
    .option('-p, --position <position>', 'Move to this 0-based position')
    .option('--original-text <text>', 'Original wording (required with --status modified)')
    .option('--justification <text>', 'Why the criterion changed (required with --status modified)')
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((criterionId: string, options: AcUpdateOptions) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);
      const normalizedCriterionId = utils.normalizeCliId(criterionId, options.prefix) || criterionId;

      const existing = db.getAcceptanceCriterion(normalizedCriterionId);
      if (!existing) {
        fail(`Acceptance criterion not found: ${criterionId}`);
      }

      const updates: UpdateAcceptanceCriterionInput = {};
      const status = validateStatus(options.status);
      if (status !== undefined) updates.status = status;
      if (options.text !== undefined) {
        if (options.text.trim() === '') {
          fail('Acceptance criterion text cannot be empty.');
        }
        updates.text = options.text;
      }
      if (options.position !== undefined) {
        updates.position = parsePosition(options.position);
      }
      if (options.originalText !== undefined) {
        if (options.originalText.trim() === '') {
          fail('The original criterion text cannot be empty.');
        }
        updates.originalText = options.originalText;
      }
      if (options.justification !== undefined) {
        if (options.justification.trim() === '') {
          fail('The modification justification cannot be empty.');
        }
        updates.modificationJustification = options.justification;
      }

      if (updates.status === 'modified') {
        const originalText = updates.originalText ?? existing.originalText;
        const justification =
          updates.modificationJustification ?? existing.modificationJustification;
        if (!originalText || originalText.trim() === '') {
          fail('--status modified requires the original criterion text: pass --original-text <text>.');
        }
        if (!justification || justification.trim() === '') {
          fail('--status modified requires the justification: pass --justification <text>.');
        }
      }

      if (Object.keys(updates).length === 0) {
        fail(
          'No updates provided. Supply at least one of --text, --status, --position, --original-text or --justification.'
        );
      }

      const criterion = withStoreMutationLock(ctx.dataPath, () =>
        db.updateAcceptanceCriterion(normalizedCriterionId, updates)
      );
      if (!criterion) {
        fail(`Acceptance criterion not found: ${criterionId}`);
      }
      const criteria = db.getAcceptanceCriteria(criterion.workItemId);

      if (utils.isJsonMode()) {
        output.json({ success: true, workItemId: criterion.workItemId, criterion, criteria });
      } else {
        console.log('Updated acceptance criterion:');
        console.log(formatCriterion(criterion).join('\n'));
      }
    });

  acCommand
    .command('delete <criterionId>')
    .description('Delete an acceptance criterion')
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((criterionId: string, options: AcDeleteOptions) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);
      const normalizedCriterionId = utils.normalizeCliId(criterionId, options.prefix) || criterionId;

      const existing = db.getAcceptanceCriterion(normalizedCriterionId);
      if (!existing) {
        fail(`Acceptance criterion not found: ${criterionId}`);
      }
      const workItemId = existing.workItemId;

      const deleted = withStoreMutationLock(ctx.dataPath, () =>
        db.deleteAcceptanceCriterion(normalizedCriterionId)
      );
      if (!deleted) {
        fail(`Acceptance criterion not found: ${criterionId}`);
      }
      const criteria = db.getAcceptanceCriteria(workItemId);

      if (utils.isJsonMode()) {
        output.json({
          success: true,
          message: `Deleted acceptance criterion: ${normalizedCriterionId}`,
          deletedId: normalizedCriterionId,
          workItemId,
          criteria,
        });
      } else {
        console.log(`Deleted acceptance criterion: ${normalizedCriterionId}`);
      }
    });

  acCommand
    .command('show <workItemId>')
    .description("Show a work item's acceptance criteria in document order")
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((workItemId: string, options: AcShowOptions) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);
      const normalizedWorkItemId = utils.normalizeCliId(workItemId, options.prefix) || workItemId;

      if (!db.get(normalizedWorkItemId)) {
        fail(`Work item not found: ${workItemId}`);
      }
      const criteria = db.getAcceptanceCriteria(normalizedWorkItemId);

      if (utils.isJsonMode()) {
        output.json({
          success: true,
          workItemId: normalizedWorkItemId,
          count: criteria.length,
          criteria,
        });
      } else if (criteria.length === 0) {
        console.log(`No acceptance criteria for this work item: ${normalizedWorkItemId}`);
      } else {
        console.log(`Acceptance criteria for ${normalizedWorkItemId}:`);
        console.log(criteria.flatMap((criterion, index) => formatCriterion(criterion, index)).join('\n'));
      }
    });

  acCommand
    .command('search [text]')
    .description('Search acceptance criteria, returning each hit with its owning work item')
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((text: string | undefined, options: AcSearchOptions) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      const query = text?.trim();
      if (!query) {
        fail('Missing search text. Pass the text to search for as an argument.');
      }

      const criteria = db.searchAcceptanceCriteria(query).map((criterion) => ({
        ...criterion,
        workItemTitle: db.get(criterion.workItemId)?.title ?? '',
      }));

      if (utils.isJsonMode()) {
        output.json({ success: true, count: criteria.length, criteria });
      } else if (criteria.length === 0) {
        console.log(`No acceptance criteria matched: ${query}`);
      } else {
        const noun = criteria.length === 1 ? 'criterion' : 'criteria';
        console.log(`Found ${criteria.length} matching acceptance ${noun}:\n`);
        for (const criterion of criteria) {
          console.log(`${criterion.workItemId} — ${criterion.workItemTitle}`);
          console.log(`  [${criterion.status}] ${criterion.text} (${criterion.id})`);
          if (criterion.originalText) console.log(`    original: ${criterion.originalText}`);
          if (criterion.modificationJustification) {
            console.log(`    justification: ${criterion.modificationJustification}`);
          }
          console.log();
        }
      }
    });
}
