/**
 * Audit content fingerprint schema 3 — end-to-end sensitivity and the
 * `wl doctor` stale-wave report (WL-0MWXJH6GF004A7KF).
 *
 * An audit fingerprint must move when *only* an acceptance criterion changes,
 * exactly as it does when the description changes: the schema-3 payload covers
 * the item's ordered AC rows. These tests exercise the two read/write paths
 * that must agree — `wl list`'s `currentFingerprint` and the fingerprint stored
 * by `wl audit-set` — and the `wl doctor` report that surfaces the resulting
 * re-audit wave.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execAsync, cliPath, enterTempDir, leaveTempDir, writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createOwner, addCriterion } from './ac-helpers.js';
import { isAuditFresh } from '@worklog/shared/icons';

interface ListedItem {
  id: string;
  fingerprint: string | null;
  currentFingerprint: string | null;
  auditedAt: string | null;
  updatedAt: string;
}

interface DoctorFinding {
  checkId: string;
  type: string;
  severity: string;
  itemId: string | null;
  message: string;
  context?: Record<string, unknown>;
}

describe('audit fingerprint schema 3 (WL-0MWXJH6GF004A7KF)', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Fingerprint schema 3', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  async function runJson(args: string): Promise<any> {
    const { stdout } = await execAsync(`tsx ${cliPath} --json ${args}`);
    return JSON.parse(stdout);
  }

  async function listItem(id: string): Promise<ListedItem> {
    const payload = await runJson('list');
    const item = payload.workItems.find((workItem: ListedItem) => workItem.id === id);
    expect(item, `item ${id} must appear in wl list`).toBeTruthy();
    return item;
  }

  /** Manual approval with no explicit fingerprint → schema-3 digest stored. */
  async function auditManually(id: string): Promise<void> {
    const result = await runJson(
      `audit-set ${id} --ready-to-close yes --summary "Ready to close: Yes"`,
    );
    expect(result.success).toBe(true);
  }

  it('stores a schema-3 fingerprint that stays fresh until a criterion is re-worded', async () => {
    const ownerId = await createOwner('schema 3 owner');
    await addCriterion(ownerId, 'first criterion', '--status met');
    const second = await addCriterion(ownerId, 'second criterion');

    await auditManually(ownerId);

    const before = await listItem(ownerId);
    expect(before.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(before.currentFingerprint).toBe(before.fingerprint);
    expect(
      isAuditFresh(before.auditedAt, before.updatedAt, before.fingerprint, before.currentFingerprint),
    ).toBe(true);

    // Re-word one criterion only — title and description are untouched.
    await runJson(`ac update ${second.id} --text "second criterion, re-worded"`);

    const after = await listItem(ownerId);
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.currentFingerprint).not.toBe(before.currentFingerprint);
    expect(
      isAuditFresh(after.auditedAt, after.updatedAt, after.fingerprint, after.currentFingerprint),
    ).toBe(false);
  });

  it('moves the digest when only a criterion status changes', async () => {
    const ownerId = await createOwner('schema 3 status owner');
    const criterion = await addCriterion(ownerId, 'criterion to re-status');
    await auditManually(ownerId);
    const before = await listItem(ownerId);

    await runJson(`ac update ${criterion.id} --status met`);

    const after = await listItem(ownerId);
    expect(after.currentFingerprint).not.toBe(before.currentFingerprint);
    expect(
      isAuditFresh(after.auditedAt, after.updatedAt, after.fingerprint, after.currentFingerprint),
    ).toBe(false);
  });

  it('leaves another item\'s digest untouched when one item\'s criteria change', async () => {
    const editedId = await createOwner('edited owner');
    const untouchedId = await createOwner('untouched owner');
    const editedCriterion = await addCriterion(editedId, 'edited criterion');
    await addCriterion(untouchedId, 'untouched criterion');

    await auditManually(editedId);
    await auditManually(untouchedId);

    const untouchedBefore = await listItem(untouchedId);
    expect(untouchedBefore.currentFingerprint).toBe(untouchedBefore.fingerprint);

    await runJson(`ac update ${editedCriterion.id} --text "edited criterion, re-worded"`);

    const untouchedAfter = await listItem(untouchedId);
    expect(untouchedAfter.currentFingerprint).toBe(untouchedBefore.currentFingerprint);
    expect(
      isAuditFresh(
        untouchedAfter.auditedAt,
        untouchedAfter.updatedAt,
        untouchedAfter.fingerprint,
        untouchedAfter.currentFingerprint,
      ),
    ).toBe(true);

    const editedAfter = await listItem(editedId);
    expect(editedAfter.currentFingerprint).not.toBe(editedAfter.fingerprint);
  });

  it('wl doctor reports the stale-fingerprint wave with counts and affected ids', async () => {
    const staleId = await createOwner('stale owner');
    const freshId = await createOwner('fresh owner');
    const staleCriterion = await addCriterion(staleId, 'criterion that will move');
    await addCriterion(freshId, 'criterion that will not move');

    await auditManually(staleId);
    await auditManually(freshId);

    await runJson(`ac update ${staleCriterion.id} --text "criterion that moved"`);

    const findings = (await runJson('doctor')) as DoctorFinding[];
    const wave = findings.find(finding => finding.checkId === 'audit-fingerprint.stale-wave');
    expect(wave, 'wl doctor must report the stale-fingerprint wave').toBeTruthy();
    expect(wave!.severity).toBe('info');
    expect(wave!.itemId).toBeNull();
    expect(wave!.context).toMatchObject({
      totalFingerprints: 2,
      staleFingerprints: 1,
      freshFingerprints: 1,
      staleItemIds: [staleId],
      schema: 3,
    });
    // Counts and the affected id list are in the human-readable message too.
    expect(wave!.message).toContain('1 of 2');
    expect(wave!.message).toContain(staleId);
    expect(wave!.message).not.toContain(freshId);

    // Informational only: it never gates, and it stays out of the
    // auto-fixable / per-item problem sets.
    expect(wave!.type).toBe('audit-fingerprint-stale-wave');

    // Human output surfaces the wave as an advisory, never as a "manual fix".
    const human = await execAsync(`tsx ${cliPath} doctor`);
    expect(human.stdout).toContain('Audit fingerprints:');
    expect(human.stdout).not.toContain('Type: audit-fingerprint-stale-wave');
  });
});
