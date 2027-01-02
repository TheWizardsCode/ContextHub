/**
 * packages/shared/src/database/work-items-soft-deleted.test.ts — unit tests
 * for the `isSoftDeleted` predicate (WL-0MW8ESCYL0080I9F).
 *
 * These tests exercise all four status/deletedBy quadrants to ensure the
 * shared soft-delete predicate behaves consistently before the read/write
 * path tasks consume it.
 *
 * The predicate is imported through the consumer-facing
 * `@worklog/shared/predicates` subpath (the module that re-exports it from
 * `./database/work-items.js`) so these tests pin the README-documented import
 * path, not merely the internal definition.
 *
 * Run: npx vitest run packages/shared/src/database/work-items-soft-deleted.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { isSoftDeleted } from '../predicates.js';
import { WorklogDatabase } from '../database.js';

describe('isSoftDeleted predicate (WL-0MW8ESCYL0080I9F)', () => {
  describe('quadrant tests', () => {
    it('returns true when status is deleted and deletedBy is empty', () => {
      // status=deleted + no attribution — still soft-deleted
      expect(
        isSoftDeleted({ status: 'deleted', deletedBy: '' }),
      ).toBe(true);
    });

    it('returns true when status is deleted and deletedBy is non-empty', () => {
      // status=deleted + attribution — clearly soft-deleted
      expect(
        isSoftDeleted({ status: 'deleted', deletedBy: 'user@example.com' }),
      ).toBe(true);
    });

    it('returns true when status is alive and deletedBy is non-empty', () => {
      // status=completed + attribution — the key reconciliation case:
      // a repaired item that still carries deletedBy is excluded.
      expect(
        isSoftDeleted({ status: 'completed', deletedBy: 'user@example.com' }),
      ).toBe(true);
    });

    it('returns false when status is alive and deletedBy is empty', () => {
      // Fully live item — never soft-deleted.
      expect(
        isSoftDeleted({ status: 'completed', deletedBy: '' }),
      ).toBe(false);
    });

    it('returns false for an open item with no deletedBy', () => {
      expect(
        isSoftDeleted({ status: 'open', deletedBy: '' }),
      ).toBe(false);
    });

    it('returns true for an open item whose deletedBy is set (deleted then status restored)', () => {
      // Any non-empty deletedBy marks the row soft-deleted regardless of
      // status — this is the reconciliation core (Option A).
      expect(
        isSoftDeleted({ status: 'open', deletedBy: 'user@example.com' }),
      ).toBe(true);
    });
  });

  describe('deletedBy whitespace handling', () => {
    it('treats whitespace-only deletedBy as empty (not soft-deleted)', () => {
      // Consistent with the wl update guard: trim() === '' means empty.
      expect(
        isSoftDeleted({ status: 'completed', deletedBy: '   ' }),
      ).toBe(false);
    });

    it('treats empty string deletedBy as not soft-deleted', () => {
      expect(
        isSoftDeleted({ status: 'in-progress', deletedBy: '' }),
      ).toBe(false);
    });
  });

  describe('shared façade exposure', () => {
    it('exposes isSoftDeleted on the WorklogDatabase façade (one definition for read + write)', () => {
      // The class member delegates to the same module function, so list/update
      // consumers can reach the predicate without importing the module directly.
      expect(typeof (WorklogDatabase.prototype as unknown as { isSoftDeleted?: unknown }).isSoftDeleted).toBe('function');
    });
  });
});

/**
 * Duplicate-closure shapes and the search alignment they require
 * (WL-0MY8U4KW40049QXH, parent AC2/AC4).
 *
 * A duplicate-closed row is a soft-deleted row: `wl duplicate` writes the
 * canonical link into `deleteReason` alongside the tombstone (`deletedBy`), so
 * the shared predicate — not a duplicate-specific flag — decides visibility.
 * Search must agree with that single definition.
 */
describe('duplicate-closed rows and search exclusion alignment (AC4)', () => {
  let tempDir: string;
  let db: WorklogDatabase;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'worklog-soft-deleted-'));
    db = new WorklogDatabase('TEST', join(tempDir, 'worklog.db'), join(tempDir, 'data.jsonl'), true);
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('treats a duplicate-closed row (deleted + attribution + canonical-link reason) as soft-deleted', () => {
    const duplicateClosed = {
      status: 'deleted' as const,
      deletedBy: 'closer@example.com',
      deleteReason: 'Duplicate of TEST-0001',
    };
    expect(isSoftDeleted(duplicateClosed)).toBe(true);

    // The canonical item itself carries no tombstone and stays visible.
    expect(isSoftDeleted({ status: 'open', deletedBy: '' })).toBe(false);
  });

  // RED-pinned with `it.fails(...)` (repo convention): `searchFts` currently
  // filters only `status != 'deleted'`, so a row with a live status and a
  // non-empty `deletedBy` still surfaces in default search. The list/search
  // alignment child (`WL-0MY8U4RUH008OND6`) flips `it.fails(` -> `it(` once the
  // query filter matches the shared `isSoftDeleted` predicate.
  it.fails('excludes a deletedBy-only soft-deleted row from default search and returns it with deleted: true', () => {
    const item = db.create({
      title: 'Quarantined token qzzsoftdeletedsearch',
      description: 'soft-deleted by attribution only',
      priority: 'medium',
    });
    // Administrative attribution write: status stays live, deletedBy is set.
    db.update(item.id, { deletedBy: 'ghost@example.com' });

    const stored = db.get(item.id)!;
    expect(stored.status).not.toBe('deleted');
    expect(isSoftDeleted(stored)).toBe(true);

    const defaultIds = db.search('qzzsoftdeletedsearch').results.map((r) => r.itemId);
    expect(defaultIds).not.toContain(item.id);

    const withDeletedIds = db.search('qzzsoftdeletedsearch', { deleted: true }).results.map(
      (r) => r.itemId,
    );
    expect(withDeletedIds).toContain(item.id);
  });
});
