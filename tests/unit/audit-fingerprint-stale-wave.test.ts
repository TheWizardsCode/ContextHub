/**
 * `audit-fingerprint.stale-wave` — `wl doctor`'s report of stored audit
 * fingerprints that no longer match the item's current digest
 * (WL-0MWXJH6GF004A7KF).
 *
 * The schema-3 bump makes every stored schema-2 digest stale at once, and the
 * AC strip migration re-writes those items' descriptions too. The report must
 * therefore carry the counts **and** the affected ids before the strip runs,
 * so the re-audit cost is scheduled rather than discovered. These tests pin
 * the pure classifier and the finding shape; the end-to-end `wl doctor`
 * behaviour is in `tests/cli/audit-fingerprint-schema3.test.ts`.
 */

import { describe, it, expect } from 'vitest';
import {
  AUDIT_FINGERPRINT_STALE_WAVE_CHECK_ID,
  AUDIT_FINGERPRINT_STALE_WAVE_TYPE,
  buildStaleWaveFinding,
  computeStaleFingerprintWave,
  probeAuditFingerprintStaleWaveFinding,
  type StaleWaveAudit,
  type StaleWaveDb,
  type StaleWaveItem,
} from '../../src/doctor/audit-fingerprint-stale-wave.js';
import { computeContentFingerprint } from '../../src/audit-fingerprint.js';
import type { AcceptanceCriterion } from '../../src/types.js';

function criterion(
  id: string,
  position: number,
  text: string,
  status: AcceptanceCriterion['status'] = 'unmet',
): AcceptanceCriterion {
  return {
    id,
    workItemId: 'TEST-1',
    position,
    text,
    status,
    originalText: null,
    modificationJustification: null,
  };
}

const itemA: StaleWaveItem = {
  id: 'TEST-A',
  title: 'Item A',
  description: 'Body A',
};
const itemB: StaleWaveItem = {
  id: 'TEST-B',
  title: 'Item B',
  description: 'Body B',
};

function digestFor(item: StaleWaveItem, criteria: AcceptanceCriterion[], schema?: number): string {
  const digest = computeContentFingerprint({
    title: item.title,
    description: item.description,
    acceptanceCriteria: criteria,
    schema,
  });
  if (digest === null) throw new Error('fixture digest must not be null');
  return digest;
}

const criteriaByItem: Record<string, AcceptanceCriterion[]> = {
  'TEST-A': [criterion('TEST-A001', 0, 'A first')],
  'TEST-B': [criterion('TEST-B001', 0, 'B first')],
};
const criteriaFor = (id: string): AcceptanceCriterion[] => criteriaByItem[id] ?? [];

describe('computeStaleFingerprintWave', () => {
  it('counts a stored legacy schema-2 fingerprint as stale', () => {
    const wave = computeStaleFingerprintWave(
      [itemA, itemB],
      [
        { workItemId: 'TEST-A', fingerprint: digestFor(itemA, criteriaFor('TEST-A'), 2) },
        { workItemId: 'TEST-B', fingerprint: digestFor(itemB, criteriaFor('TEST-B')) },
      ],
      criteriaFor,
    );

    expect(wave.schema).toBe(3);
    expect(wave.totalFingerprints).toBe(2);
    expect(wave.staleFingerprints).toBe(1);
    expect(wave.freshFingerprints).toBe(1);
    expect(wave.staleItemIds).toEqual(['TEST-A']);
  });

  it('moves a stored schema-3 fingerprint to stale when only a criterion changes', () => {
    const before = digestFor(itemA, criteriaFor('TEST-A'));
    const audits: StaleWaveAudit[] = [{ workItemId: 'TEST-A', fingerprint: before }];

    expect(computeStaleFingerprintWave([itemA], audits, criteriaFor).staleFingerprints).toBe(0);

    // Re-word the criterion only: title/description are untouched.
    const edited = (_id: string): AcceptanceCriterion[] => [
      criterion('TEST-A001', 0, 'A first, re-worded'),
    ];
    const wave = computeStaleFingerprintWave([itemA], audits, edited);
    expect(wave.staleFingerprints).toBe(1);
    expect(wave.staleItemIds).toEqual(['TEST-A']);
  });

  it('ignores audits with no stored fingerprint and audits for missing items', () => {
    const wave = computeStaleFingerprintWave(
      [itemA],
      [
        { workItemId: 'TEST-A', fingerprint: null },
        { workItemId: 'TEST-A' },
        { workItemId: 'TEST-GONE', fingerprint: 'deadbeef' },
      ],
      criteriaFor,
    );
    expect(wave).toMatchObject({
      totalFingerprints: 0,
      staleFingerprints: 0,
      freshFingerprints: 0,
      staleItemIds: [],
    });
  });

  it('sorts the affected ids so the report is stable', () => {
    const wave = computeStaleFingerprintWave(
      [itemB, itemA],
      [
        { workItemId: 'TEST-B', fingerprint: 'stale-b' },
        { workItemId: 'TEST-A', fingerprint: 'stale-a' },
      ],
      criteriaFor,
    );
    expect(wave.staleItemIds).toEqual(['TEST-A', 'TEST-B']);
  });
});

describe('buildStaleWaveFinding', () => {
  it('emits nothing when no stored fingerprint is stale', () => {
    const wave = computeStaleFingerprintWave(
      [itemA],
      [{ workItemId: 'TEST-A', fingerprint: digestFor(itemA, criteriaFor('TEST-A')) }],
      criteriaFor,
    );
    expect(wave.staleFingerprints).toBe(0);
    expect(buildStaleWaveFinding(wave)).toBeNull();
  });

  it('caps the inline id list but keeps every id in the context', () => {
    const many: StaleWaveItem[] = Array.from({ length: 45 }, (_, index) => ({
      id: `TEST-${String(index).padStart(3, '0')}`,
      title: `Item ${index}`,
      description: 'Body',
    }));
    const wave = computeStaleFingerprintWave(
      many,
      many.map(item => ({ workItemId: item.id, fingerprint: 'stale' })),
      () => [],
    );
    const finding = buildStaleWaveFinding(wave);
    expect(finding).not.toBeNull();
    expect(finding!.context.staleItemIds).toHaveLength(45);
    expect(finding!.message).toContain('(+5 more — see context.staleItemIds)');
  });

  it('reports counts and the affected work-item ids in message and context', () => {
    const wave = computeStaleFingerprintWave(
      [itemA, itemB],
      [
        { workItemId: 'TEST-A', fingerprint: 'stale-a' },
        { workItemId: 'TEST-B', fingerprint: digestFor(itemB, criteriaFor('TEST-B')) },
      ],
      criteriaFor,
    );
    const finding = buildStaleWaveFinding(wave);

    expect(finding).not.toBeNull();
    expect(finding!.checkId).toBe(AUDIT_FINGERPRINT_STALE_WAVE_CHECK_ID);
    expect(finding!.type).toBe(AUDIT_FINGERPRINT_STALE_WAVE_TYPE);
    // Informational only: never a gate, never auto-fixable.
    expect(finding!.severity).toBe('info');
    expect(finding!.itemId).toBeNull();
    expect(finding!.proposedFix).toBeNull();
    expect(finding!.safe).toBe(false);

    // Counts.
    expect(finding!.message).toContain('1 of 2');
    expect(finding!.message).toContain('schema-3');
    // The affected id list, not only a count.
    expect(finding!.message).toContain('TEST-A');
    expect(finding!.message).not.toContain('TEST-B');
    expect(finding!.message).toContain('AC strip migration');

    expect(finding!.context).toMatchObject({
      totalFingerprints: 2,
      staleFingerprints: 1,
      freshFingerprints: 1,
      staleItemIds: ['TEST-A'],
      schema: 3,
    });
  });
});

describe('probeAuditFingerprintStaleWaveFinding', () => {
  it('reads audits and AC rows from the database surface', () => {
    const db: StaleWaveDb = {
      getAllAuditResults: () => [{ workItemId: 'TEST-A', fingerprint: 'stale' }],
      getAcceptanceCriteria: criteriaFor,
    };
    const finding = probeAuditFingerprintStaleWaveFinding(db, [itemA]);
    expect(finding?.context.staleItemIds).toEqual(['TEST-A']);
  });

  it('degrades to no finding when the store read fails (best-effort)', () => {
    const db: StaleWaveDb = {
      getAllAuditResults: () => {
        throw new Error('boom');
      },
      getAcceptanceCriteria: criteriaFor,
    };
    expect(probeAuditFingerprintStaleWaveFinding(db, [itemA])).toBeNull();
  });
});
