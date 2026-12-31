/**
 * Create command - Create a new work item
 */

import type { PluginContext } from '../plugin-types.js';
import type { CreateOptions } from '../cli-types.js';
import type { WorkItemStatus, WorkItemPriority, WorkItemRiskLevel, WorkItemEffortLevel, DemotedParent, WorkItem } from '../types.js';
import { humanFormatWorkItem, resolveFormat } from './helpers.js';
import { autoReSort } from './auto-resort.js';
import { canValidateStatusStage, validateStatusStageCompatibility, validateStatusStageInput } from './status-stage-validation.js';
import { promises as fs } from 'fs';
import { normalizeActionArgs } from './cli-utils.js';
import { buildAuditEntry, extractAuditFingerprint, formatInvalidAuditFirstLineMessage, inspectAuditFirstLine, redactAuditText } from '../audit.js';
import { AUDIT_CONTENT_FINGERPRINT_SCHEMA, computeContentFingerprint, resolveFingerprintAcceptanceCriteria } from '../audit-fingerprint.js';
import { normalizePriority, CANONICAL_PRIORITIES } from '../validators/priority.js';
import { parseStartOnOption, START_ON_FLAG, START_ON_TIMEZONE_EXAMPLE, START_ON_UTC_EXAMPLE } from '../validators/start-on.js';
import { parseFindingKeyOption, FINDING_KEY_FLAG } from '../validators/finding-key.js';
import { isAutomationAuthoredChild } from '../automation.js';
import {
  IN_REVIEW_STAGE,
  evaluateInReviewAcceptanceCriteriaGuard,
  backfillCriteriaFromProse,
} from '../acceptance-criteria-guard.js';
import { recordDemotionAuditTrail } from '../demotion-audit.js';
import { withStoreMutationLock } from '../mutation-lock.js';
import { isParentCycleError, PARENT_CYCLE_ERROR_CODE } from '../parent-cycle-error.js';

/**
 * Default dedup match window for `wl create` (WL-0MSTNG2QF0049B97): retried
 * creates are caught within this look-back; genuinely re-created same-title
 * items older than this are left alone. The 1–30s retry signature seen in
 * the RCA sits comfortably inside 5 minutes.
 */
export const DEFAULT_DEDUP_WINDOW_MS = 5 * 60 * 1000;

/**
 * Parse a `--dedup-window` duration string into milliseconds.
 *
 * Accepts a bare number (raw milliseconds) or a number with a unit suffix:
 * `ms`, `s`, `m`, `h`, `d` (e.g. `30s`, `5m`, `1h`, `300000`). Returns NaN
 * for invalid input so the caller can surface a clear error.
 */
export function parseDedupWindowMs(value: string | number): number {
  const trimmed = String(value).trim();
  if (trimmed === '') return Number.NaN;
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(trimmed);
  if (!match) return Number.NaN;
  const amount = Number(match[1]);
  const unit = (match[2] || 'ms').toLowerCase();
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60_000,
    h: 3_600_000,
    d: 86_400_000,
  };
  return amount * multipliers[unit];
}

export default function register(ctx: PluginContext): void {
  const { program, output, utils } = ctx;
  
  program
    .command('create')
    .description('Create a new work item')
    .requiredOption('-t, --title <title>', 'Title of the work item')
    .option('-d, --description <description>', 'Description of the work item', '')
    .option('--description-file <file>', 'Read description from a file')
    .option('-s, --status <status>', 'Status (open, in-progress, completed, blocked, deleted)', 'open')
    .option('-p, --priority <priority>', 'Priority (low, medium, high, critical)', 'medium')
    .option('-P, --parent <parentId>', 'Parent work item ID (use "null" to create a top-level item)')
    .option('--tags <tags>', 'Comma-separated list of tags')
    .option('-a, --assignee <assignee>', 'Assignee of the work item')
    .option('--stage <stage>', 'Stage of the work item in the workflow')
    .option('--risk <risk>', 'Risk level (Low, Medium, High, Severe)')
    .option('--effort <effort>', 'Effort level (XS, S, M, L, XL)')
    .option('--issue-type <issueType>', 'Issue type (interoperability field)')
    .option('--created-by <createdBy>', 'Created by (interoperability field)')
    .option('--deleted-by <deletedBy>', 'Deleted by (interoperability field)')
    .option('--delete-reason <deleteReason>', 'Delete reason (interoperability field)')
    .option('--start-on <ISO-8601>', `Earliest instant the item may be worked on (WL-0MWM0FDZK007BAD0): a full ISO-8601 timestamp with an explicit timezone, e.g. ${START_ON_UTC_EXAMPLE} or ${START_ON_TIMEZONE_EXAMPLE}; an offset is accepted and normalised to UTC. Default: the item's createdAt. Pass "" to keep the createdAt default.`)
    .option(`${FINDING_KEY_FLAG} <key>`, `Machine-readable finding identity (WL-0MYA7R9K1006P6UQ): the stable content-based form <rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>], e.g. "complexity:src/foo.ts". Rejected shapes: an absolute path, a .worklog/worktrees/<id>/ prefix, or a trailing :<line> number. Pass "" to leave it unset. Identity dedupe runs BEFORE the title guard (WL-0MY9AWG2U0085U4Q) and matches on finding-key: JSON outcome is "created" for a new item, "reused" when the key matches an existing item in any status, and "duplicate-suppressed" (no new item) when the match is deleted. --allow-duplicate bypasses both guards.`)
    .option('--needs-producer-review <true|false>', 'Set needsProducerReview flag for the new item (true|false|yes|no)')
    .option('--audit <text>', 'Legacy alias for --audit-text')
    .option('--audit-text <text>', 'Set structured audit text. First non-empty line must be "Ready to close: Yes" or "Ready to close: No" (see docs/AUDIT_STATUS.md)')
    .option('--audit-file <file>', 'Read audit text from a file')
    .option('--audit-fingerprint <fingerprint>', 'Content fingerprint for freshness gate when persisting audit (WL-0MUBVH5S0008NQ9K)')
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--no-re-sort', 'Skip automatic re-sort after creating the item')
    .option('--re-sort-sync', 'Force a synchronous re-sort after creating the item', false)
    .option('--occurrence-comment <text>', 'Occurrence/evidence comment appended ONCE to a matched item (identity or title dedupe); an identical comment already on the item is not duplicated (idempotent, WL-0MY9AWG2U0085U4Q). JSON reports matchedAction: "occurrence-comment-appended" or "occurrence-comment-unchanged". Ignored when a new item is created.')
    .option('--allow-duplicate', 'Bypass BOTH dedupe guards and create deliberately (WL-0MY9AWG2U0085U4Q): identity (finding-key) dedupe and the recent same-title guard below are both skipped, and the JSON outcome is "created".')
    .option('--dedup-window <duration>', 'Title-guard match window (applies AFTER identity dedupe): recent non-terminal same-title items created within this window are reused instead of creating a twin (e.g. 30s, 5m, 1h; default 5m). Identity (finding-key) dedupe is status-agnostic and ignores this window.')
    .action(async (...rawArgs: any[]) =>
      withStoreMutationLock(ctx.dataPath, async () => {
      const normalized = normalizeActionArgs(rawArgs, ['title','description','descriptionFile','status','priority','parent','tags','assignee','stage','risk','effort','issueType','createdBy','deletedBy','deleteReason','startOn','findingKey','needsProducerReview','audit','auditText','auditFile','auditFingerprint','prefix','noReSort','reSortSync','occurrenceComment','allowDuplicate','dedupWindow']);
      let options: CreateOptions = normalized.options as any || {};
      utils.requireInitialized();
      const db = utils.getDatabase(options.prefix);

      let description = options.description || '';
      if (options.descriptionFile) {
        try {
          description = await fs.readFile(options.descriptionFile, 'utf8');
        } catch (err) {
          // Print a helpful error and exit with failure
          output.error(`Failed to read description file: ${options.descriptionFile}`, { success: false, error: `Failed to read description file: ${options.descriptionFile}` });
          process.exit(1);
        }
      }

      const config = utils.getConfig();
      const auditWriteEnabled = config?.auditWriteEnabled !== false;
      const requestedStage = options.stage !== undefined ? options.stage : 'idea';
      let normalizedStatus = (options.status || 'open') as WorkItemStatus;
      let normalizedStage = requestedStage;
      if (canValidateStatusStage(config)) {
        let warnings: string[] = [];
        try {
          const validation = validateStatusStageInput(
            {
              status: options.status || 'open',
              stage: requestedStage,
            },
            config
          );
          normalizedStatus = validation.status as WorkItemStatus;
          normalizedStage = validation.stage;
          warnings = validation.warnings;
          validateStatusStageCompatibility(normalizedStatus, normalizedStage, validation.rules);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          output.error(message, { success: false, error: message });
          process.exit(1);
        }

        for (const warning of warnings) {
          if (!utils.isJsonMode()) {
            console.error(warning);
          }
        }
      }

      // In-review acceptance-criteria guard (WL-0MX9I8TPS00127GV): creating an
      // item directly at the `in_review` stage must satisfy the same rule as
      // advancing one there — at least one addressable acceptance-criteria row
      // (audits read the table, not the description prose). Criteria are
      // extracted from the description and written once the item exists; a
      // description with no `## Acceptance Criteria` section is refused, so a
      // creation path cannot produce an unauditable item either (AC3).
      let inReviewBackfill: string[] = [];
      if (normalizedStage === IN_REVIEW_STAGE) {
        const acDecision = evaluateInReviewAcceptanceCriteriaGuard({
          targetStage: normalizedStage,
          currentStage: null,
          description,
          existingCriteriaCount: 0,
        });
        if (acDecision.blocked) {
          output.error(acDecision.message, {
            success: false,
            error: 'acceptance-criteria-required',
            reason: 'acceptance-criteria-required',
            message: acDecision.message,
          });
          process.exit(1);
        }
        inReviewBackfill = acDecision.backfill;
      }

      if (normalized.provided.has('priority') && options.priority !== undefined) {
        const np = normalizePriority(options.priority);
        if (!np) {
          const allowed = CANONICAL_PRIORITIES.join(', ');
          output.error(`Invalid priority: "${options.priority}". Allowed values: ${allowed} (case-insensitive). P0-P3 values are not accepted at creation time; use "wl doctor" to migrate legacy data.`, { success: false, error: 'invalid-priority' });
          process.exit(1);
        }
        options.priority = np;
      }

      // `--start-on` (WL-0MWMGEREG002L2YA): a full ISO-8601 instant, offset
      // accepted and normalised to UTC, defaulting to `createdAt`. Validated
      // before any write so an unusable value never creates an item; the clear
      // form (`""`) simply leaves the default in place.
      let startOnValue: string | undefined;
      if (normalized.provided.has('startOn')) {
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
        startOnValue = parsedStartOn.clear ? undefined : parsedStartOn.value;
      }

      // `--finding-key` (WL-0MYA7R9K1006P6UQ): acceptance-shape validation runs
      // before any write, so a malformed identity never creates an item. The
      // clear form (`""`) simply leaves the new item unkeyed.
      let findingKeyValue: string | undefined;
      if (normalized.provided.has('findingKey')) {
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
        findingKeyValue = parsedFindingKey.clear ? undefined : parsedFindingKey.value;
      }

      let auditTextInput = options.auditText ?? options.audit;

      if (options.auditFile) {
        try {
          auditTextInput = await fs.readFile(options.auditFile, 'utf8');
        } catch (err) {
          output.error(`Failed to read audit file: ${options.auditFile}`, { success: false, error: `Failed to read audit file: ${options.auditFile}` });
          process.exit(1);
        }
      }

      if (auditTextInput !== undefined && !auditWriteEnabled) {
        output.error('Audit writes are disabled by config (`auditWriteEnabled: false`).', {
          success: false,
          error: 'audit-write-disabled',
        });
        process.exit(1);
      }

      let auditEntry;
      let auditResultData: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null } | null = null;
      let createAuditFingerprintDerived = false;
      if (auditTextInput !== undefined) {
        const redacted = redactAuditText(String(auditTextInput));
        const inspection = inspectAuditFirstLine(redacted);
        if (!inspection.isValid) {
          const message = formatInvalidAuditFirstLineMessage(inspection);
          output.error(message, {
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
          process.exit(1);
        }

        auditEntry = buildAuditEntry(String(auditTextInput));
        // Prepare audit result for the new audit_results table
        // Extract fingerprint from the audit text (embedded report line)
        // or from an explicit --audit-fingerprint flag.
        // Resolution order: explicit flag → embedded report line → the
        // item's content fingerprint. The final fallback
        // (WL-0MVYUJZBS0094OJJ) lets a create-time audit participate in the
        // content-fingerprint freshness gate instead of degrading to the 60 s
        // time gate. The item does not exist yet and `create` persists no
        // acceptance criterion rows, so the shared resolver falls back to the
        // description's `## Acceptance Criteria` prose — the same rows the
        // read-time fingerprint parses for this item, so parity holds by
        // construction (WL-0MXJ4XM3Q000C46J). A `--stage in_review` create
        // back-fills rows from the description, so that case recomputes the
        // digest after the item and its rows exist (below).
        const explicitFingerprint =
          options.auditFingerprint ?? extractAuditFingerprint(auditEntry.text);
        createAuditFingerprintDerived = explicitFingerprint == null;
        const fingerprint =
          explicitFingerprint ??
          computeContentFingerprint({
            title: options.title,
            description,
            acceptanceCriteria: resolveFingerprintAcceptanceCriteria({ description }),
          });
        // A schema is recorded only for a digest `wl` computed here; an
        // explicit/embedded digest has no provenance (WL-0MXLZN6E1000Z8UE).
        const fingerprintSchema =
          createAuditFingerprintDerived && fingerprint
            ? AUDIT_CONTENT_FINGERPRINT_SCHEMA
            : null;
        auditResultData = {
          workItemId: '', // Will be set after item creation
          readyToClose: auditEntry.status === 'Complete',
          auditedAt: auditEntry.time,
          summary: auditEntry.text,
          rawOutput: null,
          author: auditEntry.author,
          fingerprint,
          fingerprintSchema,
        };
      }

      const parentId = utils.normalizeParentId(options.parent, options.prefix);

      // ── Identity-first dedupe (WL-0MY9AWG2U0085U4Q, WL-0MSTNG2QF0049B97) ──
      // A single atomic store entry point (BEGIN IMMEDIATE) runs identity
      // (finding-key) dedupe BEFORE the recent same-title guard, then creates:
      //  - identity match, non-deleted → reused (any status)
      //  - identity match, deleted → duplicate-suppressed (no new item)
      //  - recent same-title match → reused (title guard unchanged)
      //  - otherwise → created
      // `--allow-duplicate` bypasses both guards and creates deliberately.
      const dedupWindowMs = parseDedupWindowMs(options.dedupWindow ?? DEFAULT_DEDUP_WINDOW_MS);
      if (Number.isNaN(dedupWindowMs) || dedupWindowMs < 0) {
        const message = `Invalid --dedup-window value "${options.dedupWindow}". Expected a duration like "30s", "5m", "1h" or raw milliseconds.`;
        output.error(message, { success: false, error: 'invalid-dedup-window' });
        process.exit(1);
      }

      let result: ReturnType<typeof db.createWithDedupe>;
      try {
        result = db.createWithDedupe({
          title: options.title,
          description: description,
          status: normalizedStatus as WorkItemStatus,
          priority: (options.priority || 'medium') as WorkItemPriority,
          parentId,
          tags: options.tags ? options.tags.split(',').map((t: string) => t.trim()) : [],
          assignee: options.assignee || '',
          stage: normalizedStage,
          risk: (options.risk || '') as WorkItemRiskLevel | '',
          effort: (options.effort || '') as WorkItemEffortLevel | '',
          issueType: options.issueType || '',
          createdBy: options.createdBy || '',
          deletedBy: options.deletedBy || '',
          deleteReason: options.deleteReason || '',
          startOn: startOnValue,
          findingKey: findingKeyValue,
          needsProducerReview: (options.needsProducerReview !== undefined) ?
            (['true','yes','1'].includes(String(options.needsProducerReview).toLowerCase())) :
            false,
        }, { allowDuplicate: Boolean(options.allowDuplicate), dedupWindowMs });
      } catch (error) {
        if (!isParentCycleError(error)) {
          throw error;
        }
        const message = error instanceof Error ? error.message : String(error);
        output.error(message, {
          success: false,
          error: PARENT_CYCLE_ERROR_CODE,
          message,
        });
        process.exit(1);
      }

      // ── Matched outcomes: reused / duplicate-suppressed ─────────────
      if (result.outcome !== 'created') {
        const matched = result.workItem;
        // An identity match is only possible when a finding key was supplied
        // (the identity guard runs first), so a match under a keyed create is
        // an identity match; an unkeyed create can only match on title.
        const identityMatched = Boolean(findingKeyValue);

        // `--occurrence-comment` (WL-0MY9AWG2U0085U4Q): append the evidence
        // comment once to the matched item; an identical comment already
        // present means no duplicate is appended (idempotent).
        let matchedAction: 'occurrence-comment-appended' | 'occurrence-comment-unchanged' | undefined;
        const occurrenceComment = typeof options.occurrenceComment === 'string' ? options.occurrenceComment : undefined;
        if (occurrenceComment) {
          const existingComments = db.getCommentsForWorkItem(matched.id) || [];
          if (existingComments.some((c) => c.comment === occurrenceComment)) {
            matchedAction = 'occurrence-comment-unchanged';
          } else {
            db.createComment({ workItemId: matched.id, author: 'wl', comment: occurrenceComment });
            matchedAction = 'occurrence-comment-appended';
          }
        }

        if (utils.isJsonMode()) {
          output.json({
            id: matched.id,
            success: true,
            duplicate: true,
            outcome: result.outcome,
            duplicateOf: result.duplicateOf,
            matchedStatus: result.matchedStatus,
            ...(matchedAction ? { matchedAction } : {}),
            workItem: matched,
          });
        } else {
          // ID first so output trimming (tail / E2BIG) cannot hide it
          // (RCA fix #2, WL-0MSU8E2YA0059GEA).
          console.log(`ID: ${matched.id}`);
          if (result.outcome === 'duplicate-suppressed') {
            console.log(`Duplicate suppressed: item ${matched.id} (status: ${result.matchedStatus}) already carries this identity; use --allow-duplicate to create a new item anyway`);
          } else if (identityMatched) {
            console.log(`Reused existing item ${matched.id} (identity matched)`);
          } else {
            console.log(`Duplicate of ${matched.id} (title matched — item reused)`);
          }
          console.log(humanFormatWorkItem(matched, db, resolveFormat(program)));
        }
        return;
      }

      const item: WorkItem = result.workItem;

      // Back-fill the criteria extracted from the description before the
      // audit is persisted, so a create-time audit hashes the same rows the
      // read path will hash (schema 3 includes the ordered criteria rows).
      const backfilledCriteria = inReviewBackfill.length > 0
        ? backfillCriteriaFromProse(db, item.id, inReviewBackfill)
        : 0;

      // Write audit result to the dedicated audit_results table
      if (auditResultData) {
        auditResultData.workItemId = item.id;
        if (backfilledCriteria > 0 && createAuditFingerprintDerived) {
          auditResultData.fingerprint = computeContentFingerprint({
            title: item.title,
            description: item.description,
            acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
              acceptanceCriteria: db.getAcceptanceCriteria(item.id),
              description: item.description,
            }),
          });
          auditResultData.fingerprintSchema = auditResultData.fingerprint
            ? AUDIT_CONTENT_FINGERPRINT_SCHEMA
            : null;
        }
        db.saveAuditResult(auditResultData);
      }

      // A parent cannot stay `completed`/`in_review` while it gains a new,
      // uncompleted child: demote it to `open`/`plan_complete` so its
      // lifecycle state reflects that its subtree is not finished.
      //
      // Exception: automation-authored telemetry children (test-failure /
      // triage-bot) stay attached so the failure remains discoverable, but they
      // must NOT rewind a finished parent's lifecycle (WL-0MTWU4XUD0001ALR).
      let demotedParent: DemotedParent | null = null;
      if (parentId && !isAutomationAuthoredChild(item)) {
        try {
          demotedParent = db.demoteParentOnChildAdded(parentId);
        } catch (err) {
          // Best-effort: a demotion failure must not abort the create.
          console.error(`Warning: failed to demote parent ${parentId}: ${err instanceof Error ? err.message : String(err)}`);
        }
        // Record why the parent was reopened so a revival is explicable
        // (WL-0MTWU4Y82001B3UH). Best-effort, never aborts the create.
        if (demotedParent) {
          recordDemotionAuditTrail(db, demotedParent, item);
        }
      }

      // A critical child must never be buried under a non-critical ancestor:
      // promote the whole ancestor chain to `critical`, transitively to the
      // root (parent WL-0MWDD2JE6006CL7I, operator answer Q1-B). The shared
      // cascade skips ancestors already at `critical` without stopping the
      // walk. Best-effort: a promotion failure must not abort the create.
      let promotedAncestors: WorkItem[] = [];
      if (parentId && item.priority === 'critical') {
        try {
          promotedAncestors = db.cascadePriorityPromote(item.id);
        } catch (err) {
          console.error(`Warning: failed to promote ancestors of ${item.id}: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      const refreshed = db.get(item.id) || item;

      // Include audit data in JSON output when audit was provided
      if (auditResultData) {
        (refreshed as any).auditResult = db.getAuditResult(item.id);
        (refreshed as any).audit = { time: auditEntry!.time, author: auditEntry!.author, text: auditEntry!.text, status: auditEntry!.status };
      }
      
      if (utils.isJsonMode()) {
        // Top-level `id` first so output trimming cannot hide the created ID
        // (RCA fix #2, WL-0MSU8E2YA0059GEA).
        output.json({
          id: item.id,
          success: true,
          outcome: 'created',
          workItem: refreshed,
          ...(promotedAncestors.length > 0 ? { promotedAncestors } : {}),
          ...(demotedParent ? { demotedParent } : {}),
        });
      } else {
        const format = resolveFormat(program);
        console.log(`ID: ${refreshed.id}`);
        console.log(humanFormatWorkItem(refreshed, db, format));
        if (promotedAncestors.length > 0) {
          console.log(`[Promoted ancestors to critical: ${promotedAncestors.map(a => a.id).join(', ')}]`);
        }
        if (demotedParent) {
          console.log(`[Parent ${demotedParent.parent.id} demoted from ${demotedParent.from.status}/${demotedParent.from.stage} to ${demotedParent.to.status}/${demotedParent.to.stage}]`);
        }
      }
      // Trigger re-sort after create only when the create modified one of the
      // impactful fields (status, priority, risk, effort, stage). Honor caller
      // suppression via --no-re-sort and allow forcing synchronous re-sort via
      // --re-sort-sync.
      try {
        // Robustly detect caller intent for --no-re-sort (Commander may expose
        // the flag as `noReSort` or as `reSort: false` depending on context).
        const cliNoReSort = process.argv.includes('--no-re-sort') || process.argv.includes('--noReSort');
        const reSortNo = (((options as any).noReSort === true) || ((options as any).reSort === false) || cliNoReSort);
        const reSortSync = Boolean((options as any).reSortSync);
        const impactfulKeys = ['status','priority','risk','effort','stage'];
        const shouldReSort = impactfulKeys.some(k => normalized.provided.has(k));
        if (shouldReSort && !reSortNo && typeof (db as any).reSort === 'function') {
          if (reSortSync) autoReSort(db);
          else void Promise.resolve().then(() => autoReSort(db));
        }
      } catch (_e) {}
      }),
    );
}
