/**
 * Audit result subcommands: `wl audit show` and `wl audit set`
 *
 * These commands manage the audit_results table – the sole source of truth
 * for audit state (see epic WL-0MPZNJVWT000IKG7).
 */

import type { PluginContext } from '../plugin-types.js';
import { promises as fs } from 'fs';
import { extractAuditFingerprint, formatInvalidAuditFirstLineMessage, inspectAuditFirstLine, redactAuditText, resolveAuditAuthor } from '../audit.js';
import { AUDIT_CONTENT_FINGERPRINT_SCHEMA, computeContentFingerprint, resolveFingerprintAcceptanceCriteria } from '../audit-fingerprint.js';
import { applyAuditLifecycle } from '../audit-lifecycle.js';
import { withStoreMutationLock } from '../mutation-lock.js';

export default function register(ctx: PluginContext): void {
  const { program, output, utils } = ctx;

  // ── wl audit show <id> ─────────────────────────────────────────────
  program
    .command('audit-show <id>')
    .alias('audit show')
    .description('Show the latest audit result for a work item')
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--json', 'Output in JSON format')
    .action((id: string, options: { prefix?: string; json?: boolean }) => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      const normalizedId = utils.normalizeCliId(id, options.prefix) || id;
      const item = db.get(normalizedId);
      if (!item) {
        output.error(`Work item not found: ${normalizedId}`, {
          success: false,
          error: `Work item not found: ${normalizedId}`,
        });
        process.exit(1);
      }

      const auditResult = db.getAuditResult(normalizedId);

      if (options.json || utils.isJsonMode()) {
        if (!auditResult) {
          output.json({
            success: true,
            workItemId: normalizedId,
            audit: null,
          });
        } else {
          output.json({
            success: true,
            workItemId: normalizedId,
            audit: {
              workItemId: auditResult.workItemId,
              readyToClose: auditResult.readyToClose,
              auditedAt: auditResult.auditedAt,
              summary: auditResult.summary,
              rawOutput: auditResult.rawOutput,
              author: auditResult.author,
              fingerprint: auditResult.fingerprint,
              fingerprintSchema: auditResult.fingerprintSchema,
            },
          });
        }
        return;
      }

      // Human output
      if (!auditResult) {
        console.log(`No audit result for ${normalizedId}`);
        return;
      }

      console.log(`Audit result for ${normalizedId}:`);
      console.log(`  Ready to close: ${auditResult.readyToClose ? 'Yes' : 'No'}`);
      console.log(`  Audited at:     ${auditResult.auditedAt}`);
      if (auditResult.author) {
        console.log(`  Author:         ${auditResult.author}`);
      }
      if (auditResult.fingerprint) {
        console.log(`  Fingerprint:    ${auditResult.fingerprint}`);
      }
      if (auditResult.fingerprintSchema != null) {
        console.log(`  Fingerprint schema: ${auditResult.fingerprintSchema}`);
      }
      if (auditResult.summary) {
        console.log(`  Summary:`);
        for (const line of auditResult.summary.split('\n')) {
          console.log(`    ${line}`);
        }
      }
      if (auditResult.rawOutput) {
        console.log(`  Raw output:`);
        for (const line of auditResult.rawOutput.split('\n')) {
          console.log(`    ${line}`);
        }
      }
    });

  // ── wl audit set <id> ──────────────────────────────────────────────
  program
    .command('audit-set <id>')
    .alias('audit set')
    .description('Set or update the audit result for a work item')
    .option('--ready-to-close <yes|no>', 'Whether the work item is ready to close (yes/no)')
    .option('--summary <text>', 'Human-readable summary of the audit')
    .option('--raw-output <text>', 'Machine-readable raw output from the audit tool')
    .option('--audit-file <file>', 'Read audit raw output from a file')
    .option('--author <author>', 'Author of the audit (defaults to current user)')
    .option('--fingerprint <fingerprint>', 'Content fingerprint for freshness gate (WL-0MUBVH5S0008NQ9K)')
    .option(
      '--preserve-lifecycle',
      'Persist the verdict without reverting the item\'s lifecycle (cascade audits: a parent audit persisting a child audit must never move the child)',
    )
    .option(
      '--demote-delivered',
      'Deliberately demote a delivered item on a `no` verdict. The delivered-evidence gate withholds the demotion for work that has demonstrably shipped; this flag is the explicit escape hatch and records that the override was intentional. No-op for a `yes` verdict.',
    )
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--json', 'Output in JSON format')
    .action(async (id: string, options: {
      readyToClose?: string;
      summary?: string;
      rawOutput?: string;
      auditFile?: string;
      author?: string;
      fingerprint?: string;
      preserveLifecycle?: boolean;
      demoteDelivered?: boolean;
      prefix?: string;
      json?: boolean;
    }) => withStoreMutationLock(ctx.dataPath, async () => {
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      const normalizedId = utils.normalizeCliId(id, options.prefix) || id;
      const item = db.get(normalizedId);
      if (!item) {
        output.error(`Work item not found: ${normalizedId}`, {
          success: false,
          error: `Work item not found: ${normalizedId}`,
        });
        process.exit(1);
      }

      // Validate --ready-to-close
      if (!options.readyToClose) {
        output.error('--ready-to-close is required. Use yes or no.', {
          success: false,
          error: 'missing-ready-to-close',
        });
        process.exit(1);
      }

      const rtc = options.readyToClose.toLowerCase();
      if (rtc !== 'yes' && rtc !== 'no') {
        output.error(`Invalid value for --ready-to-close: ${options.readyToClose}. Use yes or no.`, {
          success: false,
          error: 'invalid-ready-to-close',
        });
        process.exit(1);
      }

      // Resolve rawOutput: --audit-file takes precedence over --raw-output
      let rawOutput: string | null = options.rawOutput || null;
      if (options.auditFile) {
        try {
          rawOutput = await fs.readFile(options.auditFile, 'utf8');
        } catch (err) {
          output.error(`Failed to read audit file: ${options.auditFile}`, {
            success: false,
            error: `Failed to read audit file: ${options.auditFile}`,
          });
          process.exit(1);
        }
      }

      const readyToClose = rtc === 'yes';
      const author = options.author?.trim() || resolveAuditAuthor();
      const auditedAt = new Date().toISOString();
      const summary = options.summary || null;
      // Fingerprint resolution order: explicit --fingerprint flag, then an
      // embedded `Audit content fingerprint:` line in the raw output or
      // summary. The audit skill's persist_audit.py embeds the fingerprint in
      // the report text, so this path picks it up without a flag change
      // (WL-0MUBVH5S0008NQ9K AC2).
      //
      // Pure fallback (WL-0MVK01BBD005V7KK): a manual/synthetic write — the
      // herdr `a-y` chord, or any other `wl audit-set` without a fingerprint —
      // stores the item's CURRENT content fingerprint. Without it the audit has
      // no stored fingerprint, `isAuditFresh` degrades to the fragile 60 s time
      // gate, and non-content `updatedAt` churn (e.g. a worklog sync
      // re-timestamp) wrongly marks an unchanged manual approval stale. The
      // explicit inputs above always win; this never overrides them and never
      // backfills an existing audit. Schema 3 hashes the item's ordered AC rows
      // too, so they are resolved through the shared resolver here for the same
      // reason the `wl list` read path is — table first, description-prose
      // fallback for a row-less item (WL-0MWXJH6GF004A7KF,
      // WL-0MXJ4XM3Q000C46J).
      const explicitFingerprint =
        options.fingerprint ??
        extractAuditFingerprint(rawOutput) ??
        extractAuditFingerprint(summary);
      const fingerprint =
        explicitFingerprint ??
        computeContentFingerprint({
          title: item.title,
          description: item.description,
          acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
            acceptanceCriteria: db.getAcceptanceCriteria(item.id),
            description: item.description,
          }),
        });
      // Record the digest's formula only when `wl` computed the digest in this
      // write. An explicit `--fingerprint` or an embedded `Audit content
      // fingerprint:` line has no provenance, so the schema stays unset and a
      // consumer fails safe to a re-audit rather than trusting a guess
      // (WL-0MXLZN6E1000Z8UE).
      const fingerprintSchema = explicitFingerprint
        ? null
        : fingerprint
          ? AUDIT_CONTENT_FINGERPRINT_SCHEMA
          : null;

      try {
        db.saveAuditResult({
          workItemId: normalizedId,
          readyToClose,
          auditedAt,
          summary,
          rawOutput,
          author,
          fingerprint,
          fingerprintSchema,
        });
      } catch (err: any) {
        if (options.json || utils.isJsonMode()) {
          output.json({
            success: false,
            error: err.message || 'Failed to persist audit result',
            workItemId: normalizedId,
          });
          process.exitCode = 1;
          return;
        }
        console.error(`Error: Failed to persist audit result for ${normalizedId}`);
        console.error(`  ${err.message || 'Unknown error'}`);
        process.exit(1);
      }

      // Lifecycle side effect: when the verdict is "not ready to close" on an
      // item in `in_review` (status `completed`), move it back to `open` /
      // `plan_complete` so it drops out of the ready-to-close queue and
      // returns to the planning queue (WL-0MSKHYI5U0069FVV).
      //
      // Never silent and never inappropriate (WL-0MX58L8GA003HXM6):
      // - `--preserve-lifecycle` skips the move entirely, which is what a
      //   cascade audit (parent → child) needs — the child is a read-only side
      //   effect of the parent and the old undo-after-the-fact restore raced.
      // - a demotion, and a demotion that fails, is recorded as a persisted
      //   comment naming the reason and the prior lifecycle, so a demoted
      //   child is recoverable instead of vanishing from the review queue.
      // The verdict itself always persists: a lifecycle side effect never
      // aborts the command.
      // Delivered-evidence gate (WL-0MX9EEA5B008IWU6): hand the gate the
      // evidence this write site already holds — the report just persisted and
      // the item's direct children — so a `No` verdict never demotes work that
      // has demonstrably shipped. No repository search or git subprocess.
      const lifecycle = applyAuditLifecycle({
        store: {
          revertToPlanComplete: (itemId: string) => db.revertToPlanComplete(itemId),
          createComment: (input) => db.createComment(input),
          countAcceptanceCriteria: (itemId: string) => db.getAcceptanceCriteria(itemId).length,
        },
        itemId: normalizedId,
        priorStatus: item.status,
        priorStage: item.stage,
        readyToClose,
        preserveLifecycle: options.preserveLifecycle === true,
        demoteDelivered: options.demoteDelivered === true,
        deliveredEvidence: {
          mergeGateReport: rawOutput,
          children: db.getChildren(normalizedId),
        },
        author,
        onWarning: (message) => console.error(`Warning: ${message}`),
      });
      const reverted = lifecycle.reverted;

      if (options.json || utils.isJsonMode()) {
        output.json({
          success: true,
          workItemId: normalizedId,
          ...(lifecycle.lifecyclePreserved ? { lifecyclePreserved: true } : {}),
          ...(lifecycle.lifecyclePreserved
            ? { lifecyclePreservedReason: lifecycle.preservedReason }
            : {}),
          ...(lifecycle.failure ? { lifecycleFailure: lifecycle.failure } : {}),
          ...(reverted ? { reverted } : {}),
          audit: {
            workItemId: normalizedId,
            readyToClose,
            auditedAt,
            summary,
            rawOutput,
            author,
            fingerprint,
            fingerprintSchema,
          },
        });
        return;
      }

      console.log(`Audit result set for ${normalizedId}:`);
      console.log(`  Ready to close: ${readyToClose ? 'Yes' : 'No'}`);
      console.log(`  Audited at:    ${auditedAt}`);
      if (author) console.log(`  Author:        ${author}`);
      if (fingerprint) console.log(`  Fingerprint:   ${fingerprint}`);
      if (fingerprintSchema != null) console.log(`  Fingerprint schema: ${fingerprintSchema}`);
      if (reverted) {
        console.log(`[${reverted.item.id} reverted from ${reverted.from.status}/${reverted.from.stage} to ${reverted.to.status}/${reverted.to.stage}]`);
        console.log(`  Lifecycle note: ${lifecycle.comment ? 'recorded on the item' : 'NOT recorded (comment write failed)'}`);
      }
      if (lifecycle.lifecyclePreserved) {
        const reason =
          lifecycle.preservedReason === 'delivered'
            ? 'because the work is already delivered'
            : 'because lifecycle preservation was requested';
        console.log(`  Lifecycle preserved: ${item.status}/${item.stage} (${reason})`);
      }
      if (lifecycle.failure) {
        console.log(`  Lifecycle reversion issue: ${lifecycle.failure}`);
      }
    }));
}