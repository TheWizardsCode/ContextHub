/**
 * HTTP API audit writes record a content fingerprint
 * (WL-0MVYUJZBS0094OJJ).
 *
 * `normalizeCreateInputWithAudit` and `normalizeUpdateInputWithAudit` in
 * `src/api.ts` used to resolve `fingerprint = null` when the caller supplied
 * only an `audit` payload. `isAuditFresh` then degraded to the fragile 60 s
 * time gate, so non-content `updatedAt` churn (a worklog-sync re-timestamp)
 * wrongly invalidated an audit performed through the API.
 *
 * The fix mirrors the CLI (`wl audit-set` / `wl update --audit-text`): after
 * the explicit/embedded resolution, fall back to the item's
 * `computeContentFingerprint`. These tests exercise the real Express handlers
 * and assert observable behaviour — the stored fingerprint, its precedence,
 * AC-row parity, and the freshness gate.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { WorklogDatabase } from '../src/database.js';
import { createAPI } from '../src/api.js';
import { computeContentFingerprint } from '../src/audit-fingerprint.js';
import { isAuditFresh } from '@worklog/shared/icons';
import { createTempDir, cleanupTempDir, createTempDbPath, createTempJsonlPath } from './test-utils.js';

const DESCRIPTION = ['## Summary', 'API audit fingerprint fixture.', '## Key Files', '- `package.json`'].join(
  '\n',
);

describe('HTTP API audit writes record a content fingerprint (WL-0MVYUJZBS0094OJJ)', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = createTempDir();
    const dbPath = createTempDbPath(tempDir);
    const jsonlPath = createTempJsonlPath(tempDir);
    if (fs.existsSync(jsonlPath)) fs.unlinkSync(jsonlPath);
    db = new WorklogDatabase('APIT', dbPath, jsonlPath, true, true);
  });

  afterEach(() => {
    db.close();
    cleanupTempDir(tempDir);
  });

  /** Start a short-lived API server for one request. */
  async function request(
    method: 'POST' | 'PUT',
    route: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: any }> {
    const app = createAPI(db);
    const server = app.listen(0);
    const port = (server.address() as any).port;
    try {
      const res = await globalThis.fetch(`http://127.0.0.1:${port}${route}`, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
      return { status: res.status, body: await res.json() };
    } finally {
      server.close();
    }
  }

  const AUDIT = 'Ready to close: Yes\nAll checks passed';

  /** Read-time fingerprint the freshness gate compares against. */
  function currentFingerprint(id: string): string | null {
    const item = db.get(id)!;
    return computeContentFingerprint({
      title: item.title,
      description: item.description,
      acceptanceCriteria: db.getAcceptanceCriteria(item.id),
    });
  }

  describe('create endpoint (POST /items)', () => {
    it('stores the content fingerprint when the audit carries no fingerprint', async () => {
      const { status, body } = await request('POST', '/items', {
        title: 'API create audit target',
        description: DESCRIPTION,
        audit: AUDIT,
      });

      expect(status).toBe(201);
      const stored = db.getAuditResult(body.id)!;
      expect(stored.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.fingerprint).toBe(
        computeContentFingerprint({ title: 'API create audit target', description: DESCRIPTION }),
      );
      // Parity with the value the read path computes at freshness-check time.
      expect(stored.fingerprint).toBe(currentFingerprint(body.id));
    });

    it('parses the description default the item is actually stored with', async () => {
      const { status, body } = await request('POST', '/items', {
        title: 'API create no-description target',
        audit: AUDIT,
      });

      expect(status).toBe(201);
      const stored = db.getAuditResult(body.id)!;
      expect(stored.fingerprint).toBe(
        computeContentFingerprint({ title: 'API create no-description target', description: '' }),
      );
      expect(stored.fingerprint).toBe(currentFingerprint(body.id));
    });

    it('keeps an explicit auditFingerprint field over the computed value', async () => {
      const { status, body } = await request('POST', '/items', {
        title: 'API create explicit target',
        description: DESCRIPTION,
        audit: AUDIT,
        auditFingerprint: 'sha256-api-create-explicit',
      });

      expect(status).toBe(201);
      expect(db.getAuditResult(body.id)!.fingerprint).toBe('sha256-api-create-explicit');
    });

    it('keeps a fingerprint embedded in the audit text over the computed value', async () => {
      const { status, body } = await request('POST', '/items', {
        title: 'API create embedded target',
        description: DESCRIPTION,
        audit: 'Ready to close: Yes\nAudit content fingerprint: sha256-api-create-embedded',
      });

      expect(status).toBe(201);
      expect(db.getAuditResult(body.id)!.fingerprint).toBe('sha256-api-create-embedded');
    });

    it('a create-time approval survives updatedAt churn while content is unchanged', async () => {
      const { body } = await request('POST', '/items', {
        title: 'API create churn-survivor target',
        description: DESCRIPTION,
        audit: AUDIT,
      });

      const audit = db.getAuditResult(body.id)!;
      const item = db.get(body.id)!;
      const syncedUpdatedAt = new Date(new Date(audit.auditedAt).getTime() + 30 * 60 * 1000).toISOString();

      expect(
        isAuditFresh(audit.auditedAt, syncedUpdatedAt, audit.fingerprint, currentFingerprint(body.id)),
      ).toBe(true);
      // The regression the fix closes: without a stored fingerprint the same
      // churn falls back to the 60 s time gate and marks the approval stale.
      expect(isAuditFresh(audit.auditedAt, syncedUpdatedAt, null, currentFingerprint(item.id))).toBe(
        false,
      );
    });
  });

  describe('update endpoint (PUT /items/:id)', () => {
    it('stores the content fingerprint when the audit carries no fingerprint', async () => {
      const item = db.create({ title: 'API update audit target', description: DESCRIPTION });

      const { status } = await request('PUT', `/items/${item.id}`, { audit: AUDIT });

      expect(status).toBe(200);
      const stored = db.getAuditResult(item.id)!;
      expect(stored.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(stored.fingerprint).toBe(currentFingerprint(item.id));
    });

    it('includes the item\u2019s ordered acceptance-criterion rows (schema-3 parity)', async () => {
      const item = db.create({ title: 'API update AC target', description: DESCRIPTION });
      db.addAcceptanceCriterion({ workItemId: item.id, text: 'First criterion', position: 0 });
      db.addAcceptanceCriterion({ workItemId: item.id, text: 'Second criterion', position: 1 });

      const { status } = await request('PUT', `/items/${item.id}`, { audit: AUDIT });

      expect(status).toBe(200);
      const stored = db.getAuditResult(item.id)!;
      expect(stored.fingerprint).toBe(currentFingerprint(item.id));
      // Sanity: the AC rows genuinely participate in the digest.
      expect(
        computeContentFingerprint({
          title: item.title,
          description: item.description,
          acceptanceCriteria: [],
        }),
      ).not.toBe(stored.fingerprint);
    });

    it('keeps an explicit auditFingerprint field over the computed value', async () => {
      const item = db.create({ title: 'API update explicit target', description: DESCRIPTION });

      const { status } = await request('PUT', `/items/${item.id}`, {
        audit: AUDIT,
        auditFingerprint: 'sha256-api-update-explicit',
      });

      expect(status).toBe(200);
      expect(db.getAuditResult(item.id)!.fingerprint).toBe('sha256-api-update-explicit');
    });

    it('keeps a fingerprint embedded in the audit text over the computed value', async () => {
      const item = db.create({ title: 'API update embedded target', description: DESCRIPTION });

      const { status } = await request('PUT', `/items/${item.id}`, {
        audit: 'Ready to close: Yes\nAudit content fingerprint: sha256-api-update-embedded',
      });

      expect(status).toBe(200);
      expect(db.getAuditResult(item.id)!.fingerprint).toBe('sha256-api-update-embedded');
    });

    it('stores the pre-update fingerprint when the same request edits content (fail-safe stale)', async () => {
      const item = db.create({ title: 'API update edit target', description: DESCRIPTION });
      const preEditFingerprint = currentFingerprint(item.id);

      const { status } = await request('PUT', `/items/${item.id}`, {
        audit: AUDIT,
        title: 'API update edit target (edited)',
      });

      expect(status).toBe(200);
      expect(db.getAuditResult(item.id)!.fingerprint).toBe(preEditFingerprint);
      // The audit was performed on the old content, so it must not look fresh.
      expect(currentFingerprint(item.id)).not.toBe(db.getAuditResult(item.id)!.fingerprint);
    });

    it('works through the prefixed route too', async () => {
      const item = db.create({ title: 'API prefixed update target', description: DESCRIPTION });

      const { status } = await request('PUT', `/projects/APIT/items/${item.id}`, { audit: AUDIT });

      expect(status).toBe(200);
      expect(db.getAuditResult(item.id)!.fingerprint).toBe(currentFingerprint(item.id));
    });

    it('a content edit after an API approval invalidates the audit', async () => {
      const item = db.create({ title: 'API update content-change target', description: DESCRIPTION });
      await request('PUT', `/items/${item.id}`, { audit: AUDIT });
      const audit = db.getAuditResult(item.id)!;

      db.update(item.id, { title: 'API update content-change target (edited)' });

      const syncedUpdatedAt = new Date(new Date(audit.auditedAt).getTime() + 30 * 60 * 1000).toISOString();
      expect(
        isAuditFresh(audit.auditedAt, syncedUpdatedAt, audit.fingerprint, currentFingerprint(item.id)),
      ).toBe(false);
    });
  });
});
