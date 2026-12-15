/**
 * REST API for the Worklog system
 */

import express, { Request, Response, NextFunction } from 'express';
import { WorklogDatabase } from './database.js';
import { CreateWorkItemInput, UpdateWorkItemInput, WorkItemQuery, WorkItemStatus, WorkItemPriority, CreateCommentInput, UpdateCommentInput, WorkItem, RevertedItem } from './types.js';
import { exportToJsonlAsync, importFromJsonl, getDefaultDataPath } from './jsonl.js';
import { loadConfig } from './config.js';
import { buildAuditEntry, extractAuditFingerprint, hasAcceptanceCriteria, resolveAuditAuthor } from './audit.js';
import { AUDIT_CONTENT_FINGERPRINT_SCHEMA, computeContentFingerprint, resolveFingerprintAcceptanceCriteria } from './audit-fingerprint.js';
import { applyAuditLifecycle, type AuditLifecyclePreservedReason } from './audit-lifecycle.js';
import { getConfiguredUserEmail } from './sync.js';

function parseBooleanOption(value: unknown): boolean | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = String(value).toLowerCase();
  if (['true', 'yes', '1'].includes(raw)) return true;
  if (['false', 'no', '0'].includes(raw)) return false;
  return undefined;
}

function normalizeCreateInputWithAudit(input: CreateWorkItemInput, db: WorklogDatabase): { input: CreateWorkItemInput; auditResult: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null } | null } {
  const rawAudit = (input as any).audit;
  if (typeof rawAudit === 'string') {
    const entry = buildAuditEntry(rawAudit, undefined, { hasAcceptanceCriteria: hasAcceptanceCriteria(input.description) });
    // Return cleaned input without audit field, plus audit result for the new table
    // Extract fingerprint from the audit text (embedded report line) or from
    // an explicit fingerprint field in the audit object. The final fallback
    // (WL-0MVYUJZBS0094OJJ) records the new item's content fingerprint so a
    // create-time audit participates in the content-fingerprint freshness
    // gate. The item does not exist yet and `create` persists no acceptance
    // criterion rows, so the shared resolver falls back to the description's
    // `## Acceptance Criteria` prose — the same rows the read-time fingerprint
    // parses for this item, so parity holds by construction
    // (WL-0MXJ4XM3Q000C46J).
    const explicitFingerprint =
      (input as any).auditFingerprint ?? extractAuditFingerprint(entry.text);
    const fingerprint =
      explicitFingerprint ??
      computeContentFingerprint({
        title: input.title,
        description: input.description,
        acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
          description: input.description,
        }),
      });
    // A schema is recorded only for a digest `wl` computed here; an
    // explicit/embedded digest has no provenance (WL-0MXLZN6E1000Z8UE).
    const fingerprintSchema =
      explicitFingerprint == null && fingerprint ? AUDIT_CONTENT_FINGERPRINT_SCHEMA : null;
    const cleanedInput = { ...input };
    delete (cleanedInput as any).audit;
    delete (cleanedInput as any).auditFingerprint;
    return {
      input: cleanedInput,
      auditResult: {
        workItemId: '', // Will be set after item is created
        readyToClose: entry.status === 'Complete',
        auditedAt: entry.time,
        summary: entry.text,
        rawOutput: null,
        author: entry.author,
        fingerprint,
        fingerprintSchema,
      },
    };
  }
  return { input, auditResult: null };
}

function normalizeUpdateInputWithAudit(input: UpdateWorkItemInput, itemId: string, db: WorklogDatabase): { input: UpdateWorkItemInput; auditResult: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null } | null } {
  const rawAudit = (input as any).audit;
  if (typeof rawAudit === 'string') {
    const entry = buildAuditEntry(rawAudit, undefined, { hasAcceptanceCriteria: hasAcceptanceCriteria((input as any).description) });
    // Extract fingerprint from the audit text (embedded report line) or from
    // an explicit fingerprint field in the audit object. The final fallback
    // (WL-0MVYUJZBS0094OJJ) records the **pre-update** item's content
    // fingerprint (title, description and ordered AC rows) so an HTTP audit
    // write participates in the freshness gate. Reading the pre-update item
    // on purpose: an audit written in the same request as a title/description
    // edit is stored against the content it was performed on and is therefore
    // immediately stale (fail-safe → re-audit), never falsely fresh — the same
    // contract as `wl update --audit-text`. Schema 3 hashes the ordered AC
    // rows too, so they are resolved through the shared resolver — table
    // first, description-prose fallback for a row-less item — exactly as the
    // read path does (WL-0MWXJH6GF004A7KF, WL-0MXJ4XM3Q000C46J).
    const current = db.get(itemId);
    const explicitFingerprint =
      (input as any).auditFingerprint ?? extractAuditFingerprint(entry.text);
    const fingerprint =
      explicitFingerprint ??
      computeContentFingerprint({
        title: current?.title ?? (input as any).title,
        description: current?.description ?? (input as any).description,
        acceptanceCriteria: resolveFingerprintAcceptanceCriteria({
          acceptanceCriteria: current ? db.getAcceptanceCriteria(current.id) : undefined,
          description: current?.description ?? (input as any).description,
        }),
      });
    // A schema is recorded only for a digest `wl` computed here; an
    // explicit/embedded digest has no provenance (WL-0MXLZN6E1000Z8UE).
    const fingerprintSchema =
      explicitFingerprint == null && fingerprint ? AUDIT_CONTENT_FINGERPRINT_SCHEMA : null;
    const cleanedInput = { ...input };
    delete (cleanedInput as any).audit;
    delete (cleanedInput as any).auditFingerprint;
    delete (cleanedInput as any).demoteDelivered;
    return {
      input: cleanedInput,
      auditResult: {
        workItemId: itemId,
        readyToClose: entry.status === 'Complete',
        auditedAt: entry.time,
        summary: entry.text,
        rawOutput: null,
        author: entry.author,
        fingerprint,
        fingerprintSchema,
      },
    };
  }
  return { input, auditResult: null };
}

function hasAuditField(input: unknown): boolean {
  if (!input || typeof input !== 'object') return false;
  return Object.prototype.hasOwnProperty.call(input as object, 'audit') && (input as any).audit !== undefined;
}

/**
 * Write an audit result to the audit_results table.
 * This is the sole source of truth for audit state.
 */
function writeAuditResult(db: WorklogDatabase, auditResult: { workItemId: string; readyToClose: boolean; auditedAt: string; summary: string | null; rawOutput: string | null; author: string | null; fingerprint?: string | null; fingerprintSchema?: number | null }): void {
  try {
    db.saveAuditResult(auditResult);
  } catch (_e) {
    // Best-effort: log but do not fail the request
    console.error('Failed to write audit result:', _e);
  }
}

interface RestAuditLifecycleResult {
  reverted: RevertedItem | null;
  lifecyclePreserved: boolean;
  preservedReason: AuditLifecyclePreservedReason | null;
  failure: string | null;
}

function noLifecycleChange(): RestAuditLifecycleResult {
  return { reverted: null, lifecyclePreserved: false, preservedReason: null, failure: null };
}

/**
 * Lifecycle side effect of an audit verdict written over HTTP
 * (WL-0MX9EEG0G003VIXV).
 *
 * Routes through the shared `applyAuditLifecycle` helper exactly like the CLI
 * write paths (`wl update --audit-text`, `wl audit-set`), so the
 * delivered-evidence gate and the persisted provenance comment apply here too.
 * Before this fix the handlers called `db.revertToPlanComplete` directly, which
 * demoted delivered work and left no comment behind.
 *
 * Delivered evidence is resolved from data this write site already holds: the
 * `rawOutput` preserved on the item's audit row (captured before this request
 * overwrites it) and the item's direct children. No repository search or git
 * subprocess. Audit metadata (author, fingerprint) is resolved the same way the
 * CLI resolves it.
 *
 * Best-effort: a lifecycle error is reported in the outcome (and surfaced in
 * the response body) but never fails the request — the verdict itself has
 * already been persisted.
 */
function applyRestAuditLifecycle(
  db: WorklogDatabase,
  itemId: string,
  prior: { status: string; stage: string },
  auditResult: { author: string | null },
  options: { demoteDelivered: boolean; priorRawOutput: string | null },
): RestAuditLifecycleResult {
  try {
    const outcome = applyAuditLifecycle({
      store: {
        revertToPlanComplete: (id: string) => db.revertToPlanComplete(id),
        createComment: (input) => db.createComment(input),
        countAcceptanceCriteria: (id: string) => db.getAcceptanceCriteria(id).length,
      },
      itemId,
      priorStatus: prior.status,
      priorStage: prior.stage,
      readyToClose: false,
      deliveredEvidence: {
        mergeGateReport: options.priorRawOutput,
        children: db.getChildren(itemId),
      },
      demoteDelivered: options.demoteDelivered,
      author: auditResult.author || resolveAuditAuthor(),
      onWarning: (message) => console.error(`Warning: ${message}`),
    });
    return {
      reverted: outcome.reverted,
      lifecyclePreserved: outcome.lifecyclePreserved,
      preservedReason: outcome.preservedReason,
      failure: outcome.failure,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`Warning: audit lifecycle for ${itemId} failed: ${message}`);
    return { reverted: null, lifecyclePreserved: false, preservedReason: null, failure: message };
  }
}

/**
 * Build the PUT response. A demotion keeps today's `reverted` payload shape; a
 * withheld demotion reports `lifecyclePreserved`/`lifecyclePreservedReason`
 * like the CLI's JSON output. A lifecycle failure is surfaced alongside either.
 */
function withAuditLifecycle(item: WorkItem, lifecycle: RestAuditLifecycleResult): Record<string, unknown> {
  if (!lifecycle.reverted) {
    return {
      ...item,
      ...(lifecycle.lifecyclePreserved
        ? { lifecyclePreserved: true, lifecyclePreservedReason: lifecycle.preservedReason }
        : {}),
      ...(lifecycle.failure ? { lifecycleFailure: lifecycle.failure } : {}),
    };
  }
  return {
    ...lifecycle.reverted.item,
    reverted: lifecycle.reverted,
    ...(lifecycle.failure ? { lifecycleFailure: lifecycle.failure } : {}),
  };
}

export function createAPI(db: WorklogDatabase) {
  const app = express();
  app.use(express.json());

  // Load configuration to get default prefix
  const config = loadConfig();
  const defaultPrefix = config?.prefix || 'WI';
  const auditWriteEnabled = config?.auditWriteEnabled !== false;

  // Middleware to set the database prefix based on the route
  function setPrefixMiddleware(req: Request, res: Response, next: NextFunction) {
    const prefix = req.params.prefix || defaultPrefix;
    db.setPrefix(prefix.toUpperCase());
    next();
  }

  // Health check
  app.get('/health', (req: Request, res: Response) => {
    res.json({ status: 'ok', prefix: defaultPrefix });
  });

  // Routes without prefix (for backward compatibility)
  // Create a work item
  app.post('/items', (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      if (!auditWriteEnabled && hasAuditField(req.body)) {
        res.status(400).json({ error: 'Audit writes are disabled by config (auditWriteEnabled: false)' });
        return;
      }
      const { input: createInput, auditResult: createAuditResult } = normalizeCreateInputWithAudit(req.body, db);
      const item = db.create(createInput);
      // Write audit result to the dedicated audit_results table
      if (createAuditResult) {
        createAuditResult.workItemId = item.id;
        writeAuditResult(db, createAuditResult);
      }
      res.status(201).json(item);
    } catch (error) {
      const message = (error as Error).message || 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  // Get a work item by ID
  app.get('/items/:id', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const item = db.get(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    res.json(item);
  });

  // Update a work item
  app.put('/items/:id', (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      if (!auditWriteEnabled && hasAuditField(req.body)) {
        res.status(400).json({ error: 'Audit writes are disabled by config (auditWriteEnabled: false)' });
        return;
      }
      const current = db.get(req.params.id);
      if (!current) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      // Capture the audit row this request is about to overwrite: its
      // `rawOutput` may carry the merge-gate marker the delivered-evidence
      // gate needs (WL-0MX9EEG0G003VIXV).
      const priorAuditResult = db.getAuditResult(req.params.id);
      // If the caller provided an `audit` field, route it to the audit_results table
      // instead of the legacy `workitems.audit` column.
      // NOTE: normalizeUpdateInputWithAudit strips the `audit` field from the
      // input and returns it as an auditResult; deleting it here first would
      // defeat the audit write entirely (pre-existing bug fixed in
      // WL-0MT0T1EQJ009DHO8).
      const { input: updateInput, auditResult: updateAuditResult } = normalizeUpdateInputWithAudit(req.body, req.params.id, db);
      const item = db.update(req.params.id, updateInput);
      if (!item) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      // Write audit result to the dedicated audit_results table
      if (updateAuditResult) {
        writeAuditResult(db, updateAuditResult);
      }
      // Lifecycle: a "not ready to close" verdict applies the shared audit
      // lifecycle (WL-0MX9EEG0G003VIXV). Delivered work is preserved and the
      // verdict's provenance is persisted; undelivered work is reverted to
      // open/plan_complete, matching the CLI write paths. Best-effort: a
      // lifecycle error is surfaced in the response but never fails the
      // request. `demoteDelivered` is the deliberate escape hatch.
      let lifecycle = noLifecycleChange();
      if (updateAuditResult && !updateAuditResult.readyToClose) {
        lifecycle = applyRestAuditLifecycle(db, req.params.id, current, updateAuditResult, {
          demoteDelivered: parseBooleanOption(req.body?.demoteDelivered) === true,
          priorRawOutput: priorAuditResult?.rawOutput ?? null,
        });
      }
      res.json(withAuditLifecycle(item, lifecycle));
    } catch (error) {
      const message = (error as Error).message || 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  // Delete a work item
  app.delete('/items/:id', async (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const recursive = req.query.recursive !== 'false';
    // Attribution (WL-0MSKZ30SK007K9TO, F4): prefer explicit deletedBy
    // query param, fall back to the repo git identity so REST deletes carry
    // real intent and merge-propagate.
    const deletedBy = (req.query.deletedBy as string) || (await getConfiguredUserEmail()) || '';
    const deleteReason = (req.query.deleteReason as string) || 'deleted via API';
    const deleted = db.delete(req.params.id, recursive, { deletedBy, deleteReason });
    if (!deleted) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    res.status(204).send();
  });

  // List work items with optional filters
  app.get('/items', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const query: WorkItemQuery = {};
    
    if (req.query.status) {
      const raw = Array.isArray(req.query.status) ? (req.query.status as string[]).join(',') : req.query.status as string;
      query.status = raw.split(',').map(s => s.trim()) as WorkItemStatus[];
    }
    if (req.query.priority) {
      query.priority = req.query.priority as WorkItemPriority;
    }
    if (req.query.parentId !== undefined) {
      query.parentId = req.query.parentId === 'null' ? null : req.query.parentId as string;
    }
    if (req.query.tags) {
      query.tags = Array.isArray(req.query.tags) ? req.query.tags as string[] : [req.query.tags as string];
    }
    if (req.query.assignee) {
      query.assignee = req.query.assignee as string;
    }
    if (req.query.stage) {
      query.stage = req.query.stage as string;
    }
    if (req.query.needsProducerReview !== undefined) {
      const parsed = parseBooleanOption(req.query.needsProducerReview);
      if (parsed === undefined) {
        res.status(400).json({ error: 'Invalid needsProducerReview value' });
        return;
      }
      query.needsProducerReview = parsed;
    }

    // Interoperability metadata filters
    if (req.query.issueType) {
      (query as any).issueType = req.query.issueType as string;
    }
    if (req.query.createdBy) {
      (query as any).createdBy = req.query.createdBy as string;
    }
    if (req.query.deletedBy) {
      (query as any).deletedBy = req.query.deletedBy as string;
    }
    if (req.query.deleteReason) {
      (query as any).deleteReason = req.query.deleteReason as string;
    }

    const items = db.list(query);
    res.json(items);
  });

  // Get children of a work item
  app.get('/items/:id/children', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const children = db.getChildren(req.params.id);
    res.json(children);
  });

  // Get descendants of a work item
  app.get('/items/:id/descendants', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const descendants = db.getDescendants(req.params.id);
    res.json(descendants);
  });

  // Comment routes without prefix
  // Create a comment for a work item
  app.post('/items/:id/comments', (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      const input: CreateCommentInput = {
        workItemId: req.params.id,
        author: req.body.author,
        comment: req.body.comment,
        references: req.body.references,
      };
      const comment = db.createComment(input);
      if (!comment) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      res.status(201).json(comment);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Get all comments for a work item
  app.get('/items/:id/comments', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const comments = db.getCommentsForWorkItem(req.params.id);
    res.json(comments);
  });

  // Get a specific comment by ID
  app.get('/comments/:commentId', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const comment = db.getComment(req.params.commentId);
    if (!comment) {
      res.status(404).json({ error: 'Comment not found' });
      return;
    }
    res.json(comment);
  });

  // Update a comment
  app.put('/comments/:commentId', (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      const input: UpdateCommentInput = req.body;
      const comment = db.updateComment(req.params.commentId, input);
      if (!comment) {
        res.status(404).json({ error: 'Comment not found' });
        return;
      }
      res.json(comment);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Delete a comment
  app.delete('/comments/:commentId', (req: Request, res: Response) => {
    db.setPrefix(defaultPrefix);
    const deleted = db.deleteComment(req.params.commentId);
    if (!deleted) {
      res.status(404).json({ error: 'Comment not found' });
      return;
    }
    res.status(204).send();
  });

  // Routes with prefix
  // Create a work item with prefix
  app.post('/projects/:prefix/items', setPrefixMiddleware, (req: Request, res: Response) => {
    try {
      if (!auditWriteEnabled && hasAuditField(req.body)) {
        res.status(400).json({ error: 'Audit writes are disabled by config (auditWriteEnabled: false)' });
        return;
      }
      const { input: createInput, auditResult: createAuditResult } = normalizeCreateInputWithAudit(req.body, db);
      const item = db.create(createInput);
      // Write audit result to the dedicated audit_results table
      if (createAuditResult) {
        createAuditResult.workItemId = item.id;
        writeAuditResult(db, createAuditResult);
      }
      res.status(201).json(item);
    } catch (error) {
      const message = (error as Error).message || 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  // Get a work item by ID with prefix
  app.get('/projects/:prefix/items/:id', setPrefixMiddleware, (req: Request, res: Response) => {
    const item = db.get(req.params.id);
    if (!item) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    res.json(item);
  });

  // Update a work item with prefix
  app.put('/projects/:prefix/items/:id', setPrefixMiddleware, (req: Request, res: Response) => {
    try {
      if (!auditWriteEnabled && hasAuditField(req.body)) {
        res.status(400).json({ error: 'Audit writes are disabled by config (auditWriteEnabled: false)' });
        return;
      }
      const current = db.get(req.params.id);
      if (!current) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      // Capture the audit row this request is about to overwrite: its
      // `rawOutput` may carry the merge-gate marker the delivered-evidence
      // gate needs (WL-0MX9EEG0G003VIXV).
      const priorAuditResult = db.getAuditResult(req.params.id);
      // Route audit field to the audit_results table
      // NOTE: normalizeUpdateInputWithAudit strips the `audit` field from the
      // input and returns it as an auditResult; deleting it here first would
      // defeat the audit write entirely (pre-existing bug fixed in
      // WL-0MT0T1EQJ009DHO8).
      const { input: updateInput, auditResult: updateAuditResult } = normalizeUpdateInputWithAudit(req.body, req.params.id, db);
      const item = db.update(req.params.id, updateInput);
      if (!item) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      // Write audit result to the dedicated audit_results table
      if (updateAuditResult) {
        writeAuditResult(db, updateAuditResult);
      }
      // Lifecycle: route the verdict through the shared helper
      // (WL-0MX9EEG0G003VIXV) so the delivered-evidence gate and provenance
      // comment apply on the prefixed route too. Best-effort as above.
      let lifecycle = noLifecycleChange();
      if (updateAuditResult && !updateAuditResult.readyToClose) {
        lifecycle = applyRestAuditLifecycle(db, req.params.id, current, updateAuditResult, {
          demoteDelivered: parseBooleanOption(req.body?.demoteDelivered) === true,
          priorRawOutput: priorAuditResult?.rawOutput ?? null,
        });
      }
      res.json(withAuditLifecycle(item, lifecycle));
    } catch (error) {
      const message = (error as Error).message || 'Invalid request';
      res.status(400).json({ error: message });
    }
  });

  // Delete a work item with prefix
  app.delete('/projects/:prefix/items/:id', setPrefixMiddleware, async (req: Request, res: Response) => {
    const recursive = req.query.recursive !== 'false';
    const deletedBy = (req.query.deletedBy as string) || (await getConfiguredUserEmail()) || '';
    const deleteReason = (req.query.deleteReason as string) || 'deleted via API';
    const deleted = db.delete(req.params.id, recursive, { deletedBy, deleteReason });
    if (!deleted) {
      res.status(404).json({ error: 'Work item not found' });
      return;
    }
    res.status(204).send();
  });

  // List work items with prefix
  app.get('/projects/:prefix/items', setPrefixMiddleware, (req: Request, res: Response) => {
    const query: WorkItemQuery = {};
    
    if (req.query.status) {
      const raw = Array.isArray(req.query.status) ? (req.query.status as string[]).join(',') : req.query.status as string;
      query.status = raw.split(',').map(s => s.trim()) as WorkItemStatus[];
    }
    if (req.query.priority) {
      query.priority = req.query.priority as WorkItemPriority;
    }
    if (req.query.parentId !== undefined) {
      query.parentId = req.query.parentId === 'null' ? null : req.query.parentId as string;
    }
    if (req.query.tags) {
      query.tags = Array.isArray(req.query.tags) ? req.query.tags as string[] : [req.query.tags as string];
    }
    if (req.query.assignee) {
      query.assignee = req.query.assignee as string;
    }
    if (req.query.stage) {
      query.stage = req.query.stage as string;
    }
    if (req.query.needsProducerReview !== undefined) {
      const parsed = parseBooleanOption(req.query.needsProducerReview);
      if (parsed === undefined) {
        res.status(400).json({ error: 'Invalid needsProducerReview value' });
        return;
      }
      query.needsProducerReview = parsed;
    }

    // Interoperability metadata filters
    if (req.query.issueType) {
      (query as any).issueType = req.query.issueType as string;
    }
    if (req.query.createdBy) {
      (query as any).createdBy = req.query.createdBy as string;
    }
    if (req.query.deletedBy) {
      (query as any).deletedBy = req.query.deletedBy as string;
    }
    if (req.query.deleteReason) {
      (query as any).deleteReason = req.query.deleteReason as string;
    }

    const items = db.list(query);
    res.json(items);
  });

  // Get children of a work item with prefix
  app.get('/projects/:prefix/items/:id/children', setPrefixMiddleware, (req: Request, res: Response) => {
    const children = db.getChildren(req.params.id);
    res.json(children);
  });

  // Get descendants of a work item with prefix
  app.get('/projects/:prefix/items/:id/descendants', setPrefixMiddleware, (req: Request, res: Response) => {
    const descendants = db.getDescendants(req.params.id);
    res.json(descendants);
  });

  // Comment routes with prefix
  // Create a comment for a work item with prefix
  app.post('/projects/:prefix/items/:id/comments', setPrefixMiddleware, (req: Request, res: Response) => {
    try {
      const input: CreateCommentInput = {
        workItemId: req.params.id,
        author: req.body.author,
        comment: req.body.comment,
        references: req.body.references,
      };
      const comment = db.createComment(input);
      if (!comment) {
        res.status(404).json({ error: 'Work item not found' });
        return;
      }
      res.status(201).json(comment);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Get all comments for a work item with prefix
  app.get('/projects/:prefix/items/:id/comments', setPrefixMiddleware, (req: Request, res: Response) => {
    const comments = db.getCommentsForWorkItem(req.params.id);
    res.json(comments);
  });

  // Get a specific comment by ID with prefix
  app.get('/projects/:prefix/comments/:commentId', setPrefixMiddleware, (req: Request, res: Response) => {
    const comment = db.getComment(req.params.commentId);
    if (!comment) {
      res.status(404).json({ error: 'Comment not found' });
      return;
    }
    res.json(comment);
  });

  // Update a comment with prefix
  app.put('/projects/:prefix/comments/:commentId', setPrefixMiddleware, (req: Request, res: Response) => {
    try {
      const input: UpdateCommentInput = req.body;
      const comment = db.updateComment(req.params.commentId, input);
      if (!comment) {
        res.status(404).json({ error: 'Comment not found' });
        return;
      }
      res.json(comment);
    } catch (error) {
      res.status(400).json({ error: (error as Error).message });
    }
  });

  // Delete a comment with prefix
  app.delete('/projects/:prefix/comments/:commentId', setPrefixMiddleware, (req: Request, res: Response) => {
    const deleted = db.deleteComment(req.params.commentId);
    if (!deleted) {
      res.status(404).json({ error: 'Comment not found' });
      return;
    }
    res.status(204).send();
  });

  // Export to JSONL
  app.post('/export', async (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      const filepath = req.body.filepath || getDefaultDataPath();
      const items = db.getAll();
      const comments = db.getAllComments();
      const dependencyEdges = db.getAllDependencyEdges();
      const acceptanceCriteria = db.getAllAcceptanceCriteria();
      await exportToJsonlAsync(items, comments, filepath, dependencyEdges, [], { acceptanceCriteria });
      res.json({ message: 'Export successful', filepath, count: items.length, commentCount: comments.length });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  // Import from JSONL
  app.post('/import', (req: Request, res: Response) => {
    try {
      db.setPrefix(defaultPrefix);
      const filepath = req.body.filepath || getDefaultDataPath();
      const { items, comments, dependencyEdges, auditResults, acceptanceCriteria } = importFromJsonl(filepath);
      // SAFETY: db.import() is destructive (clears all items before inserting).
      // This is intentional here — the API import endpoint replaces the entire
      // database with the contents of the JSONL file.
      db.import(items, dependencyEdges, auditResults);
      db.importComments(comments);
      db.importAcceptanceCriteria(acceptanceCriteria);
      res.json({ message: 'Import successful', count: items.length, commentCount: comments.length, auditCount: auditResults.length });
    } catch (error) {
      res.status(500).json({ error: (error as Error).message });
    }
  });

  return app;
}
