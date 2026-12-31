/**
 * Update command - Update a work item
 */

import type { PluginContext } from '../plugin-types.js';
import type { UpdateOptions } from '../cli-types.js';
import type { UpdateWorkItemInput, WorkItem, WorkItemStatus, WorkItemPriority, WorkItemRiskLevel, WorkItemEffortLevel, DemotedParent, RevertedItem } from '../types.js';
import { isAutomationAuthoredChild } from '../automation.js';
import { recordDemotionAuditTrail } from '../demotion-audit.js';
import { recordDetachAttribution } from '../orphan-attribution.js';
import { resolveAuditAuthor } from '../audit.js';
import {
  START_ON_NOT_REACHED_REASON,
  evaluateClaimStartOn,
  buildStartOnOverrideComment,
} from '../claim-start-on.js';
import {
  ACCEPTANCE_CRITERIA_REQUIRED,
  IN_REVIEW_STAGE,
  backfillCriteriaFromProse,
  buildAcceptanceCriteriaBackfillComment,
  evaluateInReviewAcceptanceCriteriaGuard,
} from '../acceptance-criteria-guard.js';
import { promises as fs } from 'fs';
import { humanFormatWorkItem, resolveFormat, extractFilePaths } from './helpers.js';
import { autoReSort } from './auto-resort.js';
import { canValidateStatusStage, validateStatusStageCompatibility, validateStatusStageInput } from './status-stage-validation.js';
import { normalizeActionArgs } from './cli-utils.js';
import { buildAuditEntry, extractAuditFingerprint, formatInvalidAuditFirstLineMessage, inspectAuditFirstLine, redactAuditText } from '../audit.js';
import { AUDIT_CONTENT_FINGERPRINT_SCHEMA, computeContentFingerprint, resolveFingerprintAcceptanceCriteria } from '../audit-fingerprint.js';
import { applyAuditLifecycle, type AuditLifecyclePreservedReason } from '../audit-lifecycle.js';
import { loadStatusStageRules, normalizeStatusValue } from '../status-stage-rules.js';
import { normalizePriority, CANONICAL_PRIORITIES } from '../validators/priority.js';
import { parseStartOnOption, START_ON_FLAG, START_ON_TIMEZONE_EXAMPLE, START_ON_UTC_EXAMPLE } from '../validators/start-on.js';
import { parseFindingKeyOption, FINDING_KEY_FLAG } from '../validators/finding-key.js';
import { downgradeCriticalIfTerminal, isTerminalState } from '../terminal-priority.js';
import { withStoreMutationLock } from '../mutation-lock.js';
// Shared soft-delete predicate (WL-0MW7S20IC001F3AP): the write-side guard must
// use the same "soft-deleted" definition as the read paths.
import { isSoftDeleted } from '@worklog/shared/predicates';
import { isParentCycleError, PARENT_CYCLE_ERROR_CODE } from '../parent-cycle-error.js';

export default function register(ctx: PluginContext): void {
  const { program, output, utils } = ctx;
  
  program
    .command('update <id...>')
    .description('Update a work item')
    .option('-t, --title <title>', 'New title')
    .option('-d, --description <description>', 'New description')
    .option('--description-file <file>', 'Read description from a file')
    .option('-s, --status <status>', 'New status')
    .option('--if-status <status>', 'Only apply the update if the current status matches (CAS guard)')
    .option('--if-stage <stage>', 'Only apply the update if the current stage matches (CAS guard)')
    .option('--if-assignee <assignee>', 'Only apply the update if the current assignee matches (CAS guard; "" matches an unassigned item)')
    .option('-p, --priority <priority>', 'New priority')
    .option('-P, --parent <parentId>', 'New parent ID (use "null" to detach / set parentId to null)')
    .option('--tags <tags>', 'New tags (comma-separated)')
    .option('-a, --assignee <assignee>', 'New assignee')
    .option('--stage <stage>', 'New stage')
    .option('--risk <risk>', 'New risk level (Low, Medium, High, Severe)')
    .option('--effort <effort>', 'New effort level (XS, S, M, L, XL)')
    .option('--issue-type <issueType>', 'New issue type (interoperability field)')
    .option('--created-by <createdBy>', 'New created by (interoperability field)')
    .option('--deleted-by <deletedBy>', 'New deleted by (interoperability field)')
    .option('--delete-reason <deleteReason>', 'New delete reason (interoperability field)')
    .option('--start-on <ISO-8601>', `New earliest instant the item may be worked on (WL-0MWM0FDZK007BAD0): a full ISO-8601 timestamp with an explicit timezone, e.g. ${START_ON_UTC_EXAMPLE} or ${START_ON_TIMEZONE_EXAMPLE}; an offset is accepted and normalised to UTC. Pass "" to clear it back to the item's createdAt.`)
    .option(`${FINDING_KEY_FLAG} <key>`, `New machine-readable finding identity (WL-0MYA7R9K1006P6UQ): the stable content-based form <rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>], e.g. "complexity:src/foo.ts". Rejected shapes: an absolute path, a .worklog/worktrees/<id>/ prefix, or a trailing :<line> number. Pass "" to clear it to null.`)
    .option('--force-start-on <reason>', 'Override the startOn claim guard (WL-0MWMGEUT10056MUI): claim an item whose startOn has not been reached. The claim proceeds and a comment records the actor, this reason and the overridden startOn. Only meaningful on a claim (--status in-progress or a non-empty --assignee).')
    .option('--needs-producer-review <true|false>', 'Set needsProducerReview flag (true|false|yes|no)')
    .option('--audit <text>', 'Legacy alias for --audit-text')
    .option('--audit-text <text>', 'Set structured audit text. First non-empty line must be "Ready to close: Yes" or "Ready to close: No" (see docs/AUDIT_STATUS.md)')
    .option('--audit-file <file>', 'Read audit text from a file')
    .option('--audit-fingerprint <fingerprint>', 'Content fingerprint for freshness gate when persisting audit (WL-0MUBVH5S0008NQ9K)')
    .option('--preserve-lifecycle', 'Persist the audit verdict without reverting the item\'s lifecycle (cascade audits: a parent audit persisting a child audit must never move the child)')
    .option('--demote-delivered', 'Deliberately demote a delivered item on a `Ready to close: No` verdict. The delivered-evidence gate withholds the demotion for work that has demonstrably shipped; this flag is the explicit escape hatch and records that the override was intentional. No-op for a `Yes` verdict.')
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--no-re-sort', 'Skip automatic re-sort after the update')
    .option('--re-sort-sync', 'Force a synchronous re-sort after the update', false)
    .action(async (...rawArgs: any[]) => withStoreMutationLock(ctx.dataPath, async () => {
      // Accept re-sort flags to control automatic re-sort behavior after writes
      // --no-re-sort: skip auto re-sort
      // --re-sort-sync: force synchronous re-sort (blocking)
      // Normalize re-sort flags from commander/options
      const normalized = normalizeActionArgs(rawArgs, ['title','description','descriptionFile','status','ifStatus','ifStage','ifAssignee','priority','parent','tags','assignee','stage','risk','effort','issueType','createdBy','deletedBy','deleteReason','startOn','forceStartOn','findingKey','needsProducerReview','audit','auditText','auditFile','auditFingerprint','preserveLifecycle','demoteDelivered','prefix','noReSort','reSortSync']);
      // Robust detection of --no-re-sort that accepts multiple forms Commander
      // may expose (`noReSort`, `reSort: false`) and also checks raw argv.
      const cliNoReSort = process.argv.includes('--no-re-sort') || process.argv.includes('--noReSort');
      const reSortNo = (((normalized.options as any)?.noReSort === true) || ((normalized.options as any)?.reSort === false) || cliNoReSort);
      const reSortSync = Boolean((normalized.options as any)?.reSortSync);
      const knownOptionKeys = [
        'title','description','descriptionFile','status','ifStatus','ifStage','ifAssignee','priority','parent','tags','assignee','stage','risk','effort','issueType','createdBy','deletedBy','deleteReason','startOn','forceStartOn','findingKey','needsProducerReview','audit','auditText','auditFile','auditFingerprint','preserveLifecycle','demoteDelivered','prefix','noReSort','reSortSync'
      ];
      const argsHint = rawArgs.map(a => Array.isArray(a) ? `array(${a.length})` : `${typeof a}:${String(a).slice(0,100)}`);
      if (process.env.WL_DEBUG_UPDATE_ACTION) {
        try { console.error('WL_DEBUG_UPDATE_ACTION rawArgs:', JSON.stringify(argsHint)); } catch (_e) { /* ignore */ }
      }

      let options: UpdateOptions = normalized.options as any || {};
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      const idsRaw = normalized.ids;

      if (process.env.WL_DEBUG_SQL_BINDINGS) {
        try { console.error('WL_DEBUG_SQL_BINDINGS update: idsRaw', JSON.stringify(idsRaw)); } catch (_) { }
      }

      if (idsRaw.length === 0) {
        output.error('No work item id(s) provided', { success: false, error: 'missing-arg' });
        process.exit(1);
      }

      // Precompute global candidates that don't require per-id state.
      // Use normalized.provided to detect whether the user supplied a flag.
      const hasProvided = (name: keyof UpdateOptions) => normalized.provided.has(name as string);

      // If caller supplied --audit-file, read the file contents once and
      // present it as if --audit-text were provided. This mirrors the
      // --description-file pattern and avoids needing to shell-escape user
      // content when passing audit text to other commands.
      if (hasProvided('auditFile')) {
        try {
          // Read relative to current working directory
          (options as any).auditText = await fs.readFile(String((options as any).auditFile), 'utf8');
          // Mark auditText as provided so downstream checks pick it up
          try { normalized.provided.add('auditText'); } catch (_) { /* ignore */ }
        } catch (err) {
          output.error(`Failed to read audit file: ${(options as any).auditFile}`);
          process.exit(1);
        }
      }

      if (process.env.WL_DEBUG_UPDATE_ACTION) {
        try {
          console.error('WL_DEBUG_UPDATE_ACTION optionsOwnNames:', JSON.stringify(Object.getOwnPropertyNames(options)));
          console.error('WL_DEBUG_UPDATE_ACTION optionsKeys:', JSON.stringify(Object.keys(options)));
          console.error('WL_DEBUG_UPDATE_ACTION has descriptionFile own:', Object.prototype.hasOwnProperty.call(options, 'descriptionFile'));
          console.error('WL_DEBUG_UPDATE_ACTION descriptionFile value:', String((options as any).descriptionFile));
        } catch (_e) { /* ignore */ }
      }
      const titleCandidate = hasProvided('title') ? options.title : undefined;
      let descriptionCandidate: string | undefined = undefined;
      if (hasProvided('description')) descriptionCandidate = options.description;
      if (hasProvided('descriptionFile')) {
        try {
          const contents = await fs.readFile(String(options.descriptionFile), 'utf8');
          descriptionCandidate = contents;
        } catch (err) {
          output.error(`Failed to read description file: ${options.descriptionFile}`);
          process.exit(1);
        }
      }
      const statusCandidate = hasProvided('status') ? options.status : undefined;
      // CAS guards (compare-and-swap claim, RCA WL-0MSRBFFLN005W3VT design
      // point 1): --if-status/--if-stage make the update conditional on the
      // item's CURRENT status/stage. A mismatch fails per-id with error
      // `stale` (no write), which the herdr downtime worker treats as "another
      // pane won the claim race". Status values are normalized the same way
      // stored statuses are (underscore → hyphen) so `in_progress` matches
      // the stored `in-progress`.
      const ifStatusCandidate = hasProvided('ifStatus') ? options.ifStatus : undefined;
      const ifStageCandidate = hasProvided('ifStage') ? options.ifStage : undefined;
      // `--if-assignee` is a status-neutral CAS guard (WL-0MV85WBDB003J35W).
      // An explicit empty string is a meaningful expected value (match an
      // unassigned item) and must be preserved as-is — it is distinguishable
      // from the flag being omitted via `hasProvided`, which is why this is
      // read through `String(...)` rather than a truthiness check.
      const ifAssigneeCandidate = hasProvided('ifAssignee')
        ? String(options.ifAssignee)
        : undefined;
      if (ifStatusCandidate !== undefined) {
        const normalized = normalizeStatusValue(String(ifStatusCandidate));
        const valid =
          normalized !== undefined &&
          (['open', 'in-progress', 'completed', 'blocked', 'deleted', 'input-needed'].includes(normalized));
        if (!valid) {
          output.error(`Invalid --if-status: "${ifStatusCandidate}". Allowed: open, in_progress, completed, blocked, deleted, input_needed (case-insensitive).`, { success: false, error: 'invalid-arg' });
          process.exit(1);
        }
      }
      let priorityCandidate = hasProvided('priority') ? options.priority : undefined;
      // Validate priority if provided: normalize case, reject P* and unknown tokens
      if (priorityCandidate !== undefined) {
        const np = normalizePriority(priorityCandidate);
        if (!np) {
          const allowed = CANONICAL_PRIORITIES.join(', ');
          output.error(`Invalid priority: "${priorityCandidate}". Allowed values: ${allowed} (case-insensitive). P0-P3 values are not accepted for update; use "wl doctor" to migrate legacy data.`, { success: false, error: 'invalid-priority' });
          process.exit(1);
        }
        priorityCandidate = np;
      }
      // Commander populates a `parent` property on option objects (the parent
      // command), so we must check that the user actually provided the
      // `--parent` flag. Use hasOwnProperty to detect presence of the option
      // on the parsed options object.
      const parentCandidate = hasProvided('parent')
        ? utils.normalizeParentId(String(options.parent), options.prefix)
        : undefined;
      const tagsCandidate = hasProvided('tags') && options.tags ? String(options.tags).split(',').map((t: string) => t.trim()) : undefined;
      const assigneeCandidate = hasProvided('assignee') ? options.assignee : undefined;
      const stageCandidate = hasProvided('stage') ? options.stage : undefined;
      const config = utils.getConfig();
      const auditWriteEnabled = config?.auditWriteEnabled !== false;
      const riskCandidate = hasProvided('risk') ? options.risk as WorkItemRiskLevel | '' : undefined;
      const effortCandidate = hasProvided('effort') ? options.effort as WorkItemEffortLevel | '' : undefined;
      const issueTypeCandidate = hasProvided('issueType') ? options.issueType : undefined;
      const createdByCandidate = hasProvided('createdBy') ? options.createdBy : undefined;
      const deletedByCandidate = hasProvided('deletedBy') ? options.deletedBy : undefined;
      const deleteReasonCandidate = hasProvided('deleteReason') ? options.deleteReason : undefined;
      // `--start-on` (WL-0MWMGEREG002L2YA): validated once, globally, before
      // any id is written — an invalid value must fail the whole command with
      // a non-zero exit and leave every id untouched (AC2). The clear form
      // (`""`) is a meaningful value: the store turns it into the item's
      // `createdAt`.
      let startOnCandidate: string | undefined;
      if (hasProvided('startOn')) {
        const parsedStartOn = parseStartOnOption(String(options.startOn ?? ''));
        if (!parsedStartOn.ok) {
          output.error(parsedStartOn.message, {
            success: false,
            error: 'invalid-start-on',
            message: parsedStartOn.message,
            flag: START_ON_FLAG,
            value: parsedStartOn.value,
            reason: parsedStartOn.reason,
          });
          process.exit(1);
        }
        startOnCandidate = parsedStartOn.value;
      }
      // `--finding-key` (WL-0MYA7R9K1006P6UQ): validated once, globally, before
      // any id is written — an invalid identity fails the whole command and
      // leaves every item untouched. The clear form (`""`) is a meaningful
      // value: the store turns it into `null`.
      let findingKeyCandidate: string | null | undefined;
      if (hasProvided('findingKey')) {
        const parsedFindingKey = parseFindingKeyOption(String(options.findingKey ?? ''));
        if (!parsedFindingKey.ok) {
          output.error(parsedFindingKey.message, {
            success: false,
            error: 'invalid-finding-key',
            message: parsedFindingKey.message,
            flag: FINDING_KEY_FLAG,
            value: parsedFindingKey.value,
            reason: parsedFindingKey.reason,
          });
          process.exit(1);
        }
        findingKeyCandidate = parsedFindingKey.clear ? null : parsedFindingKey.value;
      }
      const auditCandidate = hasProvided('auditText') ? options.auditText : (hasProvided('audit') ? options.audit : undefined);
      // `--force-start-on <reason>` (WL-0MWMGEUT10056MUI): the audited override
      // of the startOn claim guard. Read only when the flag was actually
      // supplied; a blank reason is treated as no override by the guard.
      const forceStartOnCandidate = hasProvided('forceStartOn')
        ? String(options.forceStartOn ?? '')
        : undefined;
      let auditWritten = false;
      let auditEntryForOutput: {
        time: string;
        author: string;
        text: string;
        status: string;
      } | null = null;
      if (auditCandidate !== undefined && !auditWriteEnabled) {
        output.error('Audit writes are disabled by config (`auditWriteEnabled: false`).', {
          success: false,
          error: 'audit-write-disabled',
        });
        process.exit(1);
      }
      let needsProducerReviewCandidate: boolean | undefined;
      if (hasProvided('needsProducerReview')) {
        const raw = String(options.needsProducerReview).toLowerCase();
        const truthy = ['true', 'yes', '1'];
        const falsy = ['false', 'no', '0'];
        if (truthy.includes(raw)) needsProducerReviewCandidate = true;
        else if (falsy.includes(raw)) needsProducerReviewCandidate = false;
        else {
          output.error(`Invalid value for --needs-producer-review: ${options.needsProducerReview}`, { success: false, error: 'invalid-arg' });
          process.exit(1);
        }
      }

      const results: Array<any> = [];
      // Track whether any update modified one of the impactful fields
      // that should trigger an automatic re-sort when the update completes.
      let impactfulChange = false;

      /**
       * Defence in depth (WL-0MVTVZ9RU003D4WW): re-read the persisted record
       * after a write and report a divergence from an explicit `--status`
       * request. The store is the source of truth — never the update's return
       * value — so a status that silently did not stick can never be reported
       * as `success: true`.
       *
       * @returns a per-id failure result, or `null` when the request persisted.
       */
      const statusNotPersisted = (id: string, requested: WorkItemStatus) => {
        const persisted = db.get(id);
        const persistedStatus = (persisted?.status ?? null) as WorkItemStatus | null;
        if (persistedStatus === requested) return null;
        return {
          id,
          success: false,
          error: 'status-not-persisted',
          message:
            `Status "${requested}" was not persisted for ${id}: the store holds ` +
            `"${persistedStatus ?? '<missing>'}". The explicit --status write did not ` +
            `stick — investigate the store before retrying.`,
          requestedStatus: requested,
          persistedStatus,
        };
      };

      for (const rawId of idsRaw) {
        const normalizedId = utils.normalizeCliId(rawId, options.prefix) || rawId;
        // The status this update explicitly requests, normalized the same way
        // stored statuses are (`in_progress` -> `in-progress`). Drives the
        // post-write persistence guard below; replaced by the validated
        // canonical value whenever status validation runs, so a config that
        // genuinely stores underscores is never reported as a divergence.
        let requestedStatus: WorkItemStatus | undefined =
          statusCandidate !== undefined
            ? ((normalizeStatusValue(String(statusCandidate)) ?? String(statusCandidate)) as WorkItemStatus)
            : undefined;
        const updates: UpdateWorkItemInput = {};
        // Reversion record: set when a "Ready to close: No" audit verdict on
        // an in_review (completed) item moves it back to open/plan_complete
        // (WL-0MSKHYI5U0069FVV). Null when no reversion occurred.
        let reverted: RevertedItem | null = null;
        // Lifecycle-neutrality record: set when a "Ready to close: No" verdict
        // preserves the lifecycle instead of demoting — an explicitly
        // preserved cascade audit, or (WL-0MX9EEA5B008IWU6) demonstrably
        // delivered work whose demotion the shared delivered-evidence gate
        // withholds. Null when the lifecycle was not preserved.
        let lifecyclePreservedReason: AuditLifecyclePreservedReason | null = null;
        if (titleCandidate) updates.title = titleCandidate;
        if (descriptionCandidate) updates.description = descriptionCandidate;
        if (priorityCandidate) updates.priority = priorityCandidate as WorkItemPriority;
        if (parentCandidate !== undefined) updates.parentId = parentCandidate;
        if (tagsCandidate) updates.tags = tagsCandidate;
        if (assigneeCandidate !== undefined) updates.assignee = assigneeCandidate;
        if (riskCandidate !== undefined) updates.risk = riskCandidate;
        if (effortCandidate !== undefined) updates.effort = effortCandidate;
        if (issueTypeCandidate !== undefined) updates.issueType = issueTypeCandidate;
        if (createdByCandidate !== undefined) updates.createdBy = createdByCandidate;
        if (deletedByCandidate !== undefined) updates.deletedBy = deletedByCandidate;
        if (deleteReasonCandidate !== undefined) updates.deleteReason = deleteReasonCandidate;
        if (startOnCandidate !== undefined) updates.startOn = startOnCandidate;
        if (findingKeyCandidate !== undefined) updates.findingKey = findingKeyCandidate;
        if (needsProducerReviewCandidate !== undefined) updates.needsProducerReview = needsProducerReviewCandidate;

        // Soft-delete guard (SA-0MUJBLZC60085DI9 AC1): a soft-deleted work
        // item must never be resurrected by an update. Soft-deleted is one
        // shared definition `isSoftDeleted(item)` — `status === 'deleted'` OR
        // a non-empty `deletedBy` (WL-0MW7S20IC001F3AP) — matching the read
        // paths (`wl list`, `wl next`, `wl worklist`). `wl delete` sets
        // `deletedBy` and may leave the status untouched, so without this
        // guard `wl update <id> --status open` rewrites the status and the
        // downtime dispatcher re-selects the deleted item. Reject any mutation
        // other than an explicit change to the delete-attribution fields
        // themselves (`--deleted-by` / `--delete-reason`) — the administrative
        // override. The guard runs before any write so a rejected id is never
        // partially mutated.
        const existingForSoftDeleteGuard = db.get(normalizedId);
        if (
          existingForSoftDeleteGuard &&
          isSoftDeleted(existingForSoftDeleteGuard)
        ) {
          // Note: `updates.status`/`updates.stage` are only populated later,
          // per-id, by the status/stage validation block — so the candidate
          // flags above must be checked directly here.
          const mutatesNonDeleteField =
            statusCandidate !== undefined ||
            stageCandidate !== undefined ||
            Object.keys(updates).some(
              (key) => key !== 'deletedBy' && key !== 'deleteReason',
            ) ||
            auditCandidate !== undefined;
          if (mutatesNonDeleteField) {
            const message =
              `Work item ${normalizedId} is soft-deleted ` +
              `(deletedBy: ${existingForSoftDeleteGuard.deletedBy}) and cannot be updated. ` +
              `Create a new work item instead.`;
            results.push({ id: normalizedId, success: false, error: 'deleted-item', message });
            continue;
          }
        }

        if (auditCandidate !== undefined) {
          const current = db.get(normalizedId);
          if (!current) {
            const message = `Work item not found: ${normalizedId}`;
            results.push({ id: normalizedId, success: false, error: message });
            continue;
          }

          // Validate audit first-line after redaction. Reject invalid writes and continue
          // batch processing (single-id callers will observe a non-zero exit).
          const redacted = redactAuditText(String(auditCandidate));
          const inspection = inspectAuditFirstLine(redacted);
          if (!inspection.isValid) {
            const message = formatInvalidAuditFirstLineMessage(inspection);
            results.push({
              id: normalizedId,
              success: false,
              error: 'audit-invalid-first-line',
              message,
              firstNonEmptyLine: inspection.trimmedFirstNonEmptyLine,
              indicators: {
                bom: inspection.hasBom,
                nonPrintable: inspection.hasNonPrintable,
                gutterChars: inspection.hasGutterChars,
              },
            });
            continue;
          }

          // Write to the audit_results table (sole source of truth for audit state)
          const auditEntry = buildAuditEntry(String(auditCandidate));
          // Preserve any existing rawOutput (e.g. from wl audit-set) so that
          // --audit-text doesn't clobber the machine-readable audit payload.
          const existingAudit = db.getAuditResult(normalizedId);
          const prevRawOutput = existingAudit?.rawOutput ?? null;
          // Extract fingerprint: explicit flag takes priority, then embedded
          // in the new audit text (from the audit skill's report line). A new
          // audit without a fingerprint must NOT inherit the previous one —
          // that would mark changed content as fresh. The final fallback
          // (WL-0MVK01BBD005V7KK) records the item's current schema-2 content
          // fingerprint so a manual/synthetic write participates in the
          // content-fingerprint freshness gate instead of degrading to the
          // 60 s time gate. It reads the pre-update item (and its pre-update
          // AC rows) on purpose: when this same invocation also edits
          // title/description, the audit is stored against the content it was
          // performed on and is therefore immediately stale (fail-safe →
          // re-audit), never falsely fresh. Schema 3 hashes the ordered AC
          // rows, so they are threaded through the shared resolver here
          // exactly as the read path does — table first, description-prose
          // fallback for a row-less item (WL-0MWXJH6GF004A7KF,
          // WL-0MXJ4XM3Q000C46J).
          const explicitFingerprint =
            options.auditFingerprint ?? extractAuditFingerprint(auditEntry.text);
          const fingerprint =
            explicitFingerprint ??
            computeContentFingerprint({
              title: current.title,
              description: current.description,
              acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
                acceptanceCriteria: db.getAcceptanceCriteria(current.id),
                description: current.description,
              }),
            });
          // A schema is recorded only for a digest `wl` computed here; an
          // explicit/embedded digest has no provenance (WL-0MXLZN6E1000Z8UE).
          const fingerprintSchema =
            explicitFingerprint == null && fingerprint
              ? AUDIT_CONTENT_FINGERPRINT_SCHEMA
              : null;
          try {
            db.saveAuditResult({
              workItemId: normalizedId,
              readyToClose: auditEntry.status === 'Complete',
              auditedAt: auditEntry.time,
              summary: auditEntry.text,
              rawOutput: prevRawOutput,
              author: auditEntry.author,
              fingerprint,
              fingerprintSchema,
            });
            auditWritten = true;
            auditEntryForOutput = auditEntry;
          } catch (err: any) {
            auditWritten = false;
            results.push({
              id: normalizedId,
              success: false,
              error: err.message || 'audit-persistence-failed',
              message: `Audit result could not be persisted: ${err.message}`,
            });
            // Skip remaining validation and success push for this item
            continue;
          }

          // Lifecycle side effect: when the verdict is "Ready to close: No" on
          // an item in `in_review` (status `completed`), move it back to `open`
          // / `plan_complete` so it drops out of the ready-to-close queue and
          // returns to the planning queue (WL-0MSKHYI5U0069FVV). This is an
          // intentional lifecycle consequence of the audit verdict, applied
          // here (before the no-field-changed guard below) so the guard never
          // blocks it.
          //
          // Never silent and never inappropriate (WL-0MX58L8GA003HXM6):
          // `--preserve-lifecycle` skips the move (a cascade audit persisting a
          // child audit must not move the child), every demotion is recorded as
          // a persisted comment naming the reason and the prior lifecycle, and
          // a failed reversion is recorded the same way instead of dying in
          // stderr. The verdict itself always persists.
          if (auditEntry.status === 'Partial') {
            const lifecycle = applyAuditLifecycle({
              store: {
                revertToPlanComplete: (itemId: string) => db.revertToPlanComplete(itemId),
                createComment: (input) => db.createComment(input),
                countAcceptanceCriteria: (itemId: string) => db.getAcceptanceCriteria(itemId).length,
              },
              itemId: normalizedId,
              priorStatus: current.status,
              priorStage: current.stage,
              readyToClose: false,
              preserveLifecycle: (options as { preserveLifecycle?: boolean }).preserveLifecycle === true,
              demoteDelivered: (options as { demoteDelivered?: boolean }).demoteDelivered === true,
              // Delivered-evidence gate (WL-0MX9EEA5B008IWU6): `--audit-text`
              // has no merge-gate section of its own, so the evidence is the
              // `rawOutput` preserved from the audit table plus the item's
              // direct children — everything the gate needs, at the write site.
              deliveredEvidence: {
                mergeGateReport: prevRawOutput,
                children: db.getChildren(normalizedId),
              },
              author: auditEntry.author || resolveAuditAuthor(),
              onWarning: (message) => console.error(`Warning: ${message}`),
            });
            reverted = lifecycle.reverted;
            lifecyclePreservedReason = lifecycle.lifecyclePreserved
              ? lifecycle.preservedReason
              : null;
          }
        }

        // Validate status/stage per-id if needed.
        if ((statusCandidate !== undefined || stageCandidate !== undefined) && canValidateStatusStage(config)) {
          const current = db.get(normalizedId);
          if (!current) {
            const message = `Work item not found: ${normalizedId}`;
            results.push({ id: normalizedId, success: false, error: message });
            // continue to next id without aborting
            continue;
          }
          let normalizedStatus = current.status;
          let normalizedStage = current.stage;
          let warnings: string[] = [];
          try {
            // Validate only the fields this update writes (WL-0MTYL7DX9000MZOH):
            // a pre-existing stage the caller is NOT changing must never abort
            // the update. The removed `in_progress` stage is still present on
            // legacy rows; re-validating it on a status-only claim made
            // `wl update` fail with `Invalid stage "in_progress"`, which the
            // downtime dispatcher counted as a hard wl-error strike and
            // cascaded into a 60-minute pause. When the stage is unchanged we
            // validate the stored value only if it is a recognised stage
            // (so genuine status/stage compatibility is still enforced for
            // known data); an unrecognised stored stage is left untouched.
            const stageRules = loadStatusStageRules(config);
            const stageBeingWritten = stageCandidate !== undefined;
            const storedStageRecognised =
              typeof current.stage === 'string' &&
              stageRules.stageValues.includes(current.stage);
            const validation = validateStatusStageInput(
              {
                status: statusCandidate ?? current.status,
                stage: stageBeingWritten
                  ? stageCandidate
                  : storedStageRecognised
                    ? current.stage
                    : '',
              },
              config
            );
            normalizedStatus = validation.status as WorkItemStatus;
            normalizedStage = validation.stage;
            warnings = validation.warnings;
            validateStatusStageCompatibility(normalizedStatus, normalizedStage, validation.rules);
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            results.push({ id: normalizedId, success: false, error: message });
            continue;
          }
          for (const warning of warnings) {
            if (!utils.isJsonMode()) {
              console.error(warning);
            }
          }
          if (statusCandidate !== undefined) updates.status = normalizedStatus as WorkItemStatus;
          if (stageCandidate !== undefined) updates.stage = normalizedStage;
          // The validated canonical value is what the store must hold.
          if (updates.status !== undefined) requestedStatus = updates.status;

          // Advisory file-paths check: when transitioning to an intake stage
          // (intake_complete or prd_complete), warn if the description lacks
          // a valid **Key Files:** section. This is advisory only — it does
          // not block the transition.
          const intakeStages = ['intake_complete', 'prd_complete'];
          if (intakeStages.includes(normalizedStage)) {
            const desc = current.description || '';
            const paths = extractFilePaths(desc);
            if (paths.length === 0) {
              const filePathsWarning =
                `Warning: Work item ${normalizedId} is being moved to ${normalizedStage} ` +
                `but its description does not contain a valid "**Key Files:**" section ` +
                `with file paths. Adding file paths helps the grouping algorithm ` +
                `determine parallel-work safety. See docs/FILE_PATH_CONVENTION.md ` +
                `for the convention specification.`;
              if (!utils.isJsonMode()) {
                console.error(filePathsWarning);
              }
            }
          }
        }

        // startOn claim guard (WL-0MWMGEUT10056MUI, parent AC5): a claim —
        // a status flip to in-progress OR any non-empty assignee write — is
        // refused when the item carries an EXPLICIT future startOn. This is
        // defence in depth behind the default read filter
        // (WL-0MWMGET8N009KG33) and covers every claim path that shells into
        // `wl update` (the Herdr audit claim and the StatusLifecycle helper
        // both do). It is an ADDITIONAL sequential refusal: the assignee hold,
        // dependency readiness and needsProducerReview are untouched.
        // `--force-start-on <reason>` bypasses it and records an audited
        // comment naming the actor, the reason and the overridden startOn
        // after the write succeeds.
        let startOnOverride: { reason: string; startOn: string } | null = null;
        {
          const guardItem = db.get(normalizedId);
          if (guardItem) {
            const claimEvaluation = evaluateClaimStartOn({
              item: guardItem,
              intent: {
                status: (requestedStatus ?? updates.status) as string | undefined,
                assignee: updates.assignee,
              },
              overrideReason: forceStartOnCandidate,
            });
            if (claimEvaluation.refused) {
              results.push({
                id: normalizedId,
                success: false,
                error: START_ON_NOT_REACHED_REASON,
                reason: START_ON_NOT_REACHED_REASON,
                startOn: claimEvaluation.startOn,
                msUntilStart: claimEvaluation.msUntilStart,
                message: claimEvaluation.message,
              });
              continue;
            }
            if (claimEvaluation.overridden && claimEvaluation.startOn) {
              startOnOverride = {
                reason: claimEvaluation.overrideReason ?? '',
                startOn: claimEvaluation.startOn,
              };
            }
          }
        }

        // In-review acceptance-criteria guard (WL-0MX9I8TPS00127GV): a
        // transition into `in_review` must leave the item with at least one
        // addressable acceptance-criteria row, because the audit system reads
        // the `acceptance_criteria` table — an item without rows cannot be
        // audited ("No acceptance criteria defined") and becomes a stale
        // release candidate. Every workflow stage advance funnels through this
        // command (the CLI, `StatusLifecycle.update_status` and
        // `skill/shared/tree_coverage._advance_stage` all shell into `wl
        // update`), so the guard lives here rather than in each skill and no
        // caller can bypass it.
        //
        // When the item has no rows but its description carries an extractable
        // `## Acceptance Criteria` section, the rows are back-filled and the
        // transition proceeds — keeping the pipeline moving for the common
        // case. Only an item with neither rows nor parseable prose is refused,
        // and the refusal is recorded as a comment naming the remedy (AC2). A
        // repeat `--stage in_review` on an item already in review is not a
        // transition and is never blocked (those legacy items are reported by
        // `wl doctor acceptance-criteria` instead).
        if (updates.stage === IN_REVIEW_STAGE) {
          const guardItem = db.get(normalizedId);
          if (guardItem && guardItem.stage !== IN_REVIEW_STAGE) {
            const acDecision = evaluateInReviewAcceptanceCriteriaGuard({
              itemId: normalizedId,
              targetStage: updates.stage,
              currentStage: guardItem.stage,
              // A same-invocation description edit is what the transition
              // would leave in place, so its criteria are the ones to use.
              description: updates.description ?? guardItem.description,
              existingCriteriaCount: db.getAcceptanceCriteria(normalizedId).length,
            });
            if (acDecision.blocked) {
              // Best-effort: the refusal must not depend on the comment write,
              // but the requirement has to be visible on the item.
              try {
                db.createComment({
                  workItemId: normalizedId,
                  author: 'wl',
                  comment: acDecision.message,
                  references: [],
                });
              } catch {
                /* ignore */
              }
              results.push({
                id: normalizedId,
                success: false,
                error: ACCEPTANCE_CRITERIA_REQUIRED,
                reason: ACCEPTANCE_CRITERIA_REQUIRED,
                message: acDecision.message,
              });
              continue;
            }
            if (acDecision.backfill.length > 0) {
              const created = backfillCriteriaFromProse(db, normalizedId, acDecision.backfill);
              if (created > 0) {
                try {
                  db.createComment({
                    workItemId: normalizedId,
                    author: 'wl',
                    comment: buildAcceptanceCriteriaBackfillComment(created),
                    references: [],
                  });
                } catch {
                  /* ignore */
                }
              }
            }
          }
        }

        if (process.env.WL_DEBUG_SQL_BINDINGS) {
          try {
            const currentBefore = db.get(normalizedId);
            console.error('WL_DEBUG_SQL_BINDINGS update: preparing to update', normalizedId, 'updates:', JSON.stringify(updates));
            if (currentBefore) {
              const keys: any = {};
              for (const k of Object.keys(currentBefore)) {
                try { keys[k] = typeof (currentBefore as any)[k]; } catch (_e) { keys[k] = 'unreadable'; }
              }
              console.error('WL_DEBUG_SQL_BINDINGS update: current item types:', JSON.stringify(keys));
            }
          } catch (_e) {
            console.error('WL_DEBUG_SQL_BINDINGS update: failed to log update context');
          }
        }

        // SAFETY: If no work-item fields changed (e.g. only --audit-text was
        // provided, which is handled above via db.saveAuditResult), skip
        // db.update() entirely to prevent any accidental stage/status
        // transitions. The audit persistence handler above already called
        // db.saveAuditResult() — there is nothing more to update on the
        // work item record itself.
        if (Object.keys(updates).length === 0) {
          const current = db.get(normalizedId);
          if (!current) {
            const message = `Work item not found: ${normalizedId}`;
            results.push({ id: normalizedId, success: false, error: message });
            continue;
          }
          // An explicit `--status` that never reached the store (no status
          // field was buildable, so nothing was written) must not be reported
          // as a success (WL-0MVTVZ9RU003D4WW).
          if (requestedStatus !== undefined) {
            const divergence = statusNotPersisted(normalizedId, requestedStatus);
            if (divergence) {
              results.push(divergence);
              continue;
            }
          }
          // Include audit data in JSON output when audit was written
          if (auditWritten && auditEntryForOutput) {
            (current as any).auditResult = db.getAuditResult(normalizedId);
            (current as any).audit = { time: auditEntryForOutput.time, author: auditEntryForOutput.author, text: auditEntryForOutput.text, status: auditEntryForOutput.status };
          }
          results.push({
            id: normalizedId,
            success: true,
            workItem: current,
            ...(lifecyclePreservedReason
              ? { lifecyclePreserved: true, lifecyclePreservedReason }
              : {}),
            ...(reverted ? { reverted } : {}),
          });
          continue;
        }

        // Capture the previous priority before the update so we can detect a
        // downgrade away from `critical` and cascade it to children. Also
        // capture the full previous state for the terminal-transition check.
        const itemBeforeUpdate = db.get(normalizedId);
        const oldPriority = (itemBeforeUpdate?.priority) as WorkItemPriority | undefined;
        // An explicitly supplied `--status`/`--stage` is authoritative: opt out
        // of the derived (`blocked`/`open`) self-reconcile so the requested
        // value is what persists (WL-0MVTVYXZD002NDMP). Reconciliation of
        // DEPENDENT items, and the `wl dep add` / `wl dep rm` paths, are
        // unchanged.
        const updateOptions = {
          reconcileSelf: !(statusCandidate !== undefined || stageCandidate !== undefined),
        };
        // CAS claim path (RCA WL-0MSRBFFLN005W3VT design point 1): when
        // --if-status/--if-stage/--if-assignee are provided the update applies
        // ONLY if the item still matches — the check and the write run in one
        // immediate transaction so exactly one concurrent claimer wins. A
        // guard mismatch fails per-id with error `stale` (no write); the herdr
        // downtime worker maps that to an aborted dispatch (no pane, no
        // marker, no success record).
        let item: WorkItem | null = null;
        try {
          if (
            ifStatusCandidate !== undefined ||
            ifStageCandidate !== undefined ||
            ifAssigneeCandidate !== undefined
          ) {
            const cas = db.updateIfMatches(normalizedId, updates, {
              ...(ifStatusCandidate !== undefined
                ? { status: String(ifStatusCandidate) }
                : {}),
              ...(ifStageCandidate !== undefined ? { stage: String(ifStageCandidate) } : {}),
              ...(ifAssigneeCandidate !== undefined
                ? { assignee: ifAssigneeCandidate }
                : {}),
            }, updateOptions);
            if (!cas.ok) {
              if (cas.reason === 'not-found') {
                const message = `Work item not found: ${normalizedId}`;
                results.push({ id: normalizedId, success: false, error: message });
              } else {
                // Guard mismatch — another process (e.g. another herdr pane)
                // already claimed or changed the item. Report a distinct error
                // code so callers can distinguish a lost race from a real CLI
                // failure.
                const guards = [
                  ifStatusCandidate !== undefined ? '--if-status' : null,
                  ifStageCandidate !== undefined ? '--if-stage' : null,
                  ifAssigneeCandidate !== undefined ? '--if-assignee' : null,
                ].filter(Boolean).join('/');
                const message =
                  `Conditional update skipped: ${normalizedId} no longer matches ` +
                  `${guards} (another process may have claimed it)`;
                results.push({ id: normalizedId, success: false, error: 'stale', message });
              }
              continue;
            }
            item = cas.item ?? null;
          } else {
            item = db.update(normalizedId, updates, updateOptions);
          }
        } catch (error) {
          if (!isParentCycleError(error)) {
            throw error;
          }
          const message = error instanceof Error ? error.message : String(error);
          results.push({
            id: normalizedId,
            success: false,
            error: PARENT_CYCLE_ERROR_CODE,
            message,
          });
          continue;
        }
        if (!item) {
          const message = `Work item not found: ${normalizedId}`;
          results.push({ id: normalizedId, success: false, error: message });
          continue;
        }

        // NOTE: no second self-reconcile here. `db.update` already reconciles
        // the item and its dependents; re-running it after an explicit
        // `--status` write was the redundant write that reverted a requested
        // `blocked` to `open` (WL-0MVTVYXZD002NDMP).

        // Defence in depth (WL-0MVTVZ9RU003D4WW): the fix above stops the
        // known reverting write, but any other late writer must still be
        // caught. Re-read the persisted record — never trust the update's
        // return value — and fail loudly on divergence.
        if (requestedStatus !== undefined) {
          const divergence = statusNotPersisted(normalizedId, requestedStatus);
          if (divergence) {
            results.push(divergence);
            continue;
          }
        }

        // Record the audited `--force-start-on` override now that the claim
        // has persisted (WL-0MWMGEUT10056MUI). The comment names the actor
        // (the claim's assignee when given, else the resolved OS user), the
        // reason the operator supplied and the startOn that was overridden,
        // so a deliberate early start is traceable from `wl show <id>` and
        // survives export/import like any other comment. Best-effort: a
        // comment-write failure must never undo the successful claim.
        if (startOnOverride) {
          const actor =
            typeof updates.assignee === 'string' && updates.assignee.trim() !== ''
              ? updates.assignee.trim()
              : resolveAuditAuthor();
          try {
            db.createComment({
              workItemId: normalizedId,
              author: actor,
              comment: buildStartOnOverrideComment({
                actor,
                reason: startOnOverride.reason,
                startOn: startOnOverride.startOn,
                nowIso: new Date().toISOString(),
              }),
              references: [],
            });
          } catch {
            // Best-effort: the claim already succeeded; never abort it for a
            // failed audit comment.
          }
        }

        // Promotion attribution (R2, WL-0MWGRKYG0006N2A8): an explicit
        // `--parent null` detaches the child. Record a comment naming the
        // previous parent and the retention-rule rationale. Best-effort.
        if (parentCandidate === null && itemBeforeUpdate?.parentId) {
          recordDetachAttribution(
            db,
            normalizedId,
            itemBeforeUpdate.parentId,
            'wl update --parent null',
          );
        }

        // Auto-downgrade on a terminal transition (WL-0MSJM4EIV001A0V9): an
        // item that just became `completed` or entered `in_review` must not
        // stay at `critical`, which signals urgent *open* work. Only an
        // actual *transition* triggers this — an item already terminal before
        // the update is left untouched, so editing finished work does not
        // silently rewrite its priority.
        let downgradedItem: WorkItem | null = null;
        if (!itemBeforeUpdate || !isTerminalState(itemBeforeUpdate)) {
          const downgraded = downgradeCriticalIfTerminal(db, normalizedId);
          if (downgraded) {
            downgradedItem = downgraded;
            item = downgraded;
          }
        }

        // Cascade a priority downgrade: when the item's priority moves away
        // from `critical`, any direct children still at `critical` are
        // downgraded to `high` so a non-critical parent has no critical
        // subtasks. Children already at high/medium/low are left untouched.
        let downgradedChildren: WorkItem[] = [];
        if (updates.priority && oldPriority === 'critical' && priorityCandidate !== 'critical') {
          downgradedChildren = db.cascadePriorityDowngrade(normalizedId, priorityCandidate as WorkItemPriority);
        }

        // Reparenting: a parent cannot stay `completed`/`in_review` while a
        // new, uncompleted child is attached to it. Demote the target parent
        // to `open`/`plan_complete` so its lifecycle state stays consistent.
        //
        // Exception: automation-authored telemetry children (test-failure /
        // triage-bot) may be attached for visibility, but they must NOT rewind
        // a finished parent's lifecycle (WL-0MTWU4XUD0001ALR).
        let demotedParent: DemotedParent | null = null;
        if (updates.parentId && !isAutomationAuthoredChild(item)) {
          try {
            demotedParent = db.demoteParentOnChildAdded(updates.parentId);
          } catch (err) {
            // Best-effort: a demotion failure must not abort the update.
            console.error(`Warning: failed to demote parent ${updates.parentId}: ${err instanceof Error ? err.message : String(err)}`);
          }
          // Record why the parent was reopened so a revival is explicable
          // (WL-0MTWU4Y82001B3UH). Best-effort, never aborts the update.
          if (demotedParent) {
            recordDemotionAuditTrail(db, demotedParent, item);
          }
        }

        // Ancestor promotion cascade (parent WL-0MWDD2JE6006CL7I, operator
        // answer Q1-B): a `critical` work item must never be buried under a
        // non-critical ancestor chain. Whenever the item's stored priority is
        // `critical` after the write — via `--priority critical`, reparenting
        // an already-critical item, or both in one update — promote every
        // non-critical ancestor to `critical`, transitively to the root.
        // Placed after the downgrade/terminal handling so a just-downgraded
        // item (no longer critical) or a fresh downgrade-away never cascades
        // (no double work, no conflicts). Best-effort: a promotion failure
        // must not abort the update. Reversal (auto-downgrading a promoted
        // ancestor when no critical descendant remains) is out of scope.
        let promotedAncestors: WorkItem[] = [];
        if (item.priority === 'critical') {
          try {
            promotedAncestors = db.cascadePriorityPromote(normalizedId);
          } catch (err) {
            console.error(`Warning: failed to promote ancestors of ${normalizedId}: ${err instanceof Error ? err.message : String(err)}`);
          }
        }

        // Mark that an impactful change was made if any qualifying fields were
        // included in this per-id update.
        if (updates.status || updates.priority || updates.risk || updates.effort || updates.stage) {
          impactfulChange = true;
        }

        // Include audit data in JSON output when audit was written
        if (auditWritten && auditEntryForOutput) {
          (item as any).auditResult = db.getAuditResult(normalizedId);
          (item as any).audit = { time: auditEntryForOutput.time, author: auditEntryForOutput.author, text: auditEntryForOutput.text, status: auditEntryForOutput.status };
        }

        results.push({
          id: normalizedId,
          success: true,
          workItem: item,
          ...(downgradedChildren.length > 0 ? { downgradedChildren } : {}),
          ...(downgradedItem ? { downgradedItem } : {}),
          ...(demotedParent ? { demotedParent } : {}),
          ...(promotedAncestors.length > 0 ? { promotedAncestors } : {}),
          ...(lifecyclePreservedReason
            ? { lifecyclePreserved: true, lifecyclePreservedReason }
            : {}),
          ...(reverted ? { reverted } : {}),
        });
      }

      // Determine overall success
      const anyFailures = results.some(r => !r.success);
      if (utils.isJsonMode()) {
        // Preserve legacy single-id output shape for callers/tests that expect
        // `{ success, workItem }`. For batch updates return an array of
        // per-id results.
        if (results.length === 1) {
          const r = results[0];
          if (r.success) {
            const jsonOut: any = { success: true, workItem: r.workItem };
            if (r.downgradedChildren?.length) {
              jsonOut.downgradedChildren = r.downgradedChildren;
            }
            if (r.downgradedItem) {
              jsonOut.downgradedItem = r.downgradedItem;
            }
            if (r.demotedParent) {
              jsonOut.demotedParent = r.demotedParent;
            }
            if (r.promotedAncestors?.length) {
              jsonOut.promotedAncestors = r.promotedAncestors;
            }
            if (r.lifecyclePreserved) {
              jsonOut.lifecyclePreserved = true;
              jsonOut.lifecyclePreservedReason = r.lifecyclePreservedReason;
            }
            if (r.reverted) {
              jsonOut.reverted = r.reverted;
            }
            output.json(jsonOut);
          }
          else {
            const { success: _ignored, ...rest } = r;
            output.json({ success: false, ...rest });
          }
        } else {
          output.json({ success: !anyFailures, results });
        }
      } else {
        const format = resolveFormat(program);
        for (const r of results) {
          if (r.success) {
            console.log('Updated work item:');
            console.log(humanFormatWorkItem(r.workItem, db, format));
            if (r.downgradedChildren?.length) {
              console.log(`[Downgraded ${r.downgradedChildren.length} child(ren) from critical to high]`);
            }
            if (r.downgradedItem) {
              console.log(`[Downgraded priority of ${r.downgradedItem.id} from critical to high]`);
            }
            if (r.demotedParent) {
              console.log(`[Parent ${r.demotedParent.parent.id} demoted from ${r.demotedParent.from.status}/${r.demotedParent.from.stage} to ${r.demotedParent.to.status}/${r.demotedParent.to.stage}]`);
            }
            if (r.promotedAncestors?.length) {
              console.log(`[Promoted ${r.promotedAncestors.length} ancestor(s) to critical]`);
            }
            if (r.lifecyclePreserved) {
              const reason =
                r.lifecyclePreservedReason === 'delivered'
                  ? 'because the work is already delivered'
                  : 'because lifecycle preservation was requested';
              console.log(`[Lifecycle preserved: ${reason}]`);
            }
            if (r.reverted) {
              console.log(`[${r.reverted.item.id} reverted from ${r.reverted.from.status}/${r.reverted.from.stage} to ${r.reverted.to.status}/${r.reverted.to.stage}]`);
            }
          } else {
            output.error(r.message ?? r.error, { success: false, error: r.error });
          }
        }
      }

      if (anyFailures) {
        // Ensure spawned CLI and in-process harness treat this as a failure.
        // Set exitCode for spawn semantics and call process.exit(1) so the
        // in-process runner (which replaces process.exit with a throwing
        // trap) will surface a non-zero exit code to execAsync.
        process.exitCode = 1;
        // Run the bounded/opt-out automatic re-sort (SA-0MXQ490W8005PKUJ) if
        // impactful changes were made and re-sort is not explicitly disabled
        // (do this before exit so external scripts can rely on ordering after
        // a blocking update).
        try {
          if (impactfulChange && !reSortNo && typeof (db as any).reSort === 'function') {
            if (reSortSync) autoReSort(db);
            else void Promise.resolve().then(() => autoReSort(db));
          }
        } catch (_e) {}
        process.exit(1);
      }

      // If reached here and not exiting, trigger the bounded/opt-out automatic
      // re-sort if impactful changes were made and re-sort is not disabled.
        try {
          if (impactfulChange && !reSortNo && typeof (db as any).reSort === 'function') {
            if (reSortSync) autoReSort(db);
            else void Promise.resolve().then(() => autoReSort(db));
          }
        } catch (_e) {}
    }));
}
