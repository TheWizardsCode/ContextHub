/**
 * Tests for the API-level audit write path reversion.
 *
 * The REST API (src/api.ts) routes an `audit` field in PUT /items/:id (and
 * the prefixed variant) to the audit_results table. For consistency with the
 * CLI audit write paths, a "not ready to close" verdict on an in_review
 * (completed) item reverts it to open/plan_complete and the response carries
 * a `reverted` field.
 *
 * Work item: WL-0MSKHYI5U0069FVV (child WL-0MT0T1EQJ009DHO8)
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { WorklogDatabase } from '../src/database.js';
import { createAPI } from '../src/api.js';
import { createTempDir, cleanupTempDir, createTempDbPath, createTempJsonlPath } from './test-utils.js';

describe('API audit write path reversion', () => {
  let tempDir: string;
  let dbPath: string;
  let jsonlPath: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    dbPath = createTempDbPath(tempDir);
    jsonlPath = createTempJsonlPath(tempDir);
    if (fs.existsSync(jsonlPath)) fs.unlinkSync(jsonlPath);
    db = new WorklogDatabase('APIT', dbPath, jsonlPath, true, true);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  async function putAudit(
    id: string,
    auditText: string,
    route = `/items/${id}`,
    extraBody: Record<string, unknown> = {},
  ): Promise<any> {
    const app = createAPI(db);
    const server = app.listen(0);
    const port = (server.address() as any).port;
    try {
      const res = await globalThis.fetch(`http://127.0.0.1:${port}${route}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ audit: auditText, ...extraBody }),
      });
      return { status: res.status, body: await res.json() };
    } finally {
      server.close();
    }
  }

  function seedDeliveredReport(itemId: string): void {
    db.saveAuditResult({
      workItemId: itemId,
      readyToClose: true,
      auditedAt: new Date().toISOString(),
      summary: 'Ready to close: Yes',
      rawOutput: [
        'Ready to close: Yes',
        '',
        '## Merge Gate Evidence (Phase 1)',
        'integration completed; item work now present in origin/dev',
      ].join('\n'),
      author: 'audit-runner',
      fingerprint: null,
    });
  }

  function provenanceComment(itemId: string, marker: string): string | undefined {
    return db
      .getCommentsForWorkItem(itemId)
      .find((comment) => comment.comment.includes(marker))?.comment;
  }

  it('reverts an in_review/completed item on a not-ready-to-close audit and reports it', async () => {
    const item = db.create({ title: 'API item', status: 'completed', stage: 'in_review' });

    const { status, body } = await putAudit(item.id, 'Ready to close: No\nStill needs work');

    expect(status).toBe(200);
    expect(body.reverted).toBeDefined();
    expect(body.reverted.item.id).toBe(item.id);
    expect(body.reverted.from).toEqual({ status: 'completed', stage: 'in_review' });
    expect(body.reverted.to).toEqual({ status: 'open', stage: 'plan_complete' });
    expect(body.status).toBe('open');
    expect(body.stage).toBe('plan_complete');

    const refreshed = db.get(item.id);
    expect(refreshed?.status).toBe('open');
    expect(refreshed?.stage).toBe('plan_complete');
  });

  it('preserves priority on API reversion', async () => {
    const item = db.create({ title: 'API item', status: 'completed', stage: 'in_review', priority: 'high' });

    const { body } = await putAudit(item.id, 'Ready to close: No\nNope');

    expect(body.reverted).toBeDefined();
    expect(db.get(item.id)?.priority).toBe('high');
  });

  it('does not revert when the verdict is ready-to-close yes', async () => {
    const item = db.create({ title: 'API item', status: 'completed', stage: 'in_review' });

    const { status, body } = await putAudit(item.id, 'Ready to close: Yes\nAll good');

    expect(status).toBe(200);
    expect(body.reverted).toBeUndefined();
    const refreshed = db.get(item.id);
    expect(refreshed?.status).toBe('completed');
    expect(refreshed?.stage).toBe('in_review');
  });

  it('does not revert done items', async () => {
    const item = db.create({ title: 'API item', status: 'completed', stage: 'done' });

    const { body } = await putAudit(item.id, 'Ready to close: No\nNope');

    expect(body.reverted).toBeUndefined();
    expect(db.get(item.id)?.stage).toBe('done');
  });

  it('reverts via the prefixed route for consistency', async () => {
    const item = db.create({ title: 'API item', status: 'completed', stage: 'in_review' });

    const { status, body } = await putAudit(
      item.id,
      'Ready to close: No\nNope',
      `/projects/APIT/items/${item.id}`
    );

    expect(status).toBe(200);
    expect(body.reverted).toBeDefined();
    expect(body.reverted.to).toEqual({ status: 'open', stage: 'plan_complete' });
  });

  describe('delivered-evidence gate (WL-0MX9EEG0G003VIXV)', () => {
    it('preserves a delivered item whose persisted report carries a merge-gate marker', async () => {
      const item = db.create({ title: 'Delivered API item', status: 'completed', stage: 'in_review' });
      seedDeliveredReport(item.id);

      const { status, body } = await putAudit(item.id, 'Ready to close: No\nStill some gaps');

      expect(status).toBe(200);
      expect(body.reverted).toBeUndefined();
      expect(body.lifecyclePreserved).toBe(true);
      expect(body.lifecyclePreservedReason).toBe('delivered');
      expect(body.status).toBe('completed');
      expect(body.stage).toBe('in_review');

      const refreshed = db.get(item.id);
      expect(refreshed?.status).toBe('completed');
      expect(refreshed?.stage).toBe('in_review');

      const recorded = provenanceComment(item.id, 'Audit lifecycle preserved');
      expect(recorded).toBeDefined();
      expect(recorded).toContain('merge gate');
      expect(recorded).toMatch(/audit author: \S+/);
      expect(db.getAuditResult(item.id)?.readyToClose).toBe(false);
    });

    it('preserves via the prefixed route too', async () => {
      const item = db.create({ title: 'Delivered API item', status: 'completed', stage: 'in_review' });
      seedDeliveredReport(item.id);

      const { status, body } = await putAudit(
        item.id,
        'Ready to close: No\nNope',
        `/projects/APIT/items/${item.id}`,
      );

      expect(status).toBe(200);
      expect(body.reverted).toBeUndefined();
      expect(body.lifecyclePreserved).toBe(true);
      expect(body.lifecyclePreservedReason).toBe('delivered');
      expect(db.get(item.id)?.status).toBe('completed');
      expect(db.get(item.id)?.stage).toBe('in_review');
    });

    it('preserves a parent whose direct children are all delivered', async () => {
      const parent = db.create({ title: 'Delivered parent', status: 'completed', stage: 'in_review' });
      db.create({ title: 'child one', parentId: parent.id, status: 'completed', stage: 'in_review' });
      db.create({ title: 'child two', parentId: parent.id, status: 'completed', stage: 'done' });

      const { status, body } = await putAudit(parent.id, 'Ready to close: No\nParent not ready');

      expect(status).toBe(200);
      expect(body.reverted).toBeUndefined();
      expect(body.lifecyclePreserved).toBe(true);
      expect(body.lifecyclePreservedReason).toBe('delivered');
      expect(db.get(parent.id)?.stage).toBe('in_review');

      const recorded = provenanceComment(parent.id, 'Audit lifecycle preserved');
      expect(recorded).toBeDefined();
      expect(recorded).toContain('direct child');
    });

    it('demotes a parent with a mixed child chain (no delivered chain)', async () => {
      const parent = db.create({ title: 'Mixed parent', status: 'completed', stage: 'in_review' });
      db.create({ title: 'delivered child', parentId: parent.id, status: 'completed', stage: 'in_review' });
      db.create({ title: 'open child', parentId: parent.id, status: 'open', stage: 'plan_complete' });

      const { status, body } = await putAudit(parent.id, 'Ready to close: No\nStill open work');

      expect(status).toBe(200);
      expect(body.reverted).toBeDefined();
      expect(body.reverted.to).toEqual({ status: 'open', stage: 'plan_complete' });
      expect(db.get(parent.id)?.stage).toBe('plan_complete');
    });

    it('demotes a delivered item when the escape hatch is set deliberately', async () => {
      const item = db.create({ title: 'Delivered API item', status: 'completed', stage: 'in_review' });
      seedDeliveredReport(item.id);

      const { status, body } = await putAudit(
        item.id,
        'Ready to close: No\nDeliberate demotion',
        `/items/${item.id}`,
        { demoteDelivered: true },
      );

      expect(status).toBe(200);
      expect(body.reverted).toBeDefined();
      expect(body.reverted.to).toEqual({ status: 'open', stage: 'plan_complete' });
      expect(body.lifecyclePreserved).toBeUndefined();
      expect(db.get(item.id)?.stage).toBe('plan_complete');

      const recorded = provenanceComment(item.id, 'Audit lifecycle reversion');
      expect(recorded).toBeDefined();
      expect(recorded).toContain('deliberate');
    });

    it('resolves the audit author like the CLI so the provenance comment is complete', async () => {
      const previous = process.env.WL_USER;
      process.env.WL_USER = 'rest-auditor';
      try {
        const item = db.create({ title: 'Delivered API item', status: 'completed', stage: 'in_review' });
        seedDeliveredReport(item.id);

        await putAudit(item.id, 'Ready to close: No\nStill some gaps');

        const recorded = provenanceComment(item.id, 'Audit lifecycle preserved');
        expect(recorded).toContain('audit author: rest-auditor');
      } finally {
        if (previous === undefined) delete process.env.WL_USER;
        else process.env.WL_USER = previous;
      }
    });

    it('surfaces a lifecycle failure in the response without failing the request', async () => {
      const item = db.create({ title: 'API item', status: 'completed', stage: 'in_review' });
      const original = db.revertToPlanComplete;
      db.revertToPlanComplete = (() => {
        throw new Error('lifecycle boom');
      }) as typeof db.revertToPlanComplete;
      try {
        const { status, body } = await putAudit(item.id, 'Ready to close: No\nNope');

        expect(status).toBe(200);
        expect(body.reverted).toBeUndefined();
        expect(body.lifecycleFailure).toBe('lifecycle boom');
        expect(db.get(item.id)?.stage).toBe('in_review');
      } finally {
        db.revertToPlanComplete = original;
      }
    });
  });
});
