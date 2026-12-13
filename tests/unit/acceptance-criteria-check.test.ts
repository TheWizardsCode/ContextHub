/**
 * Unit tests for the acceptance-criteria gap report
 * (`wl doctor acceptance-criteria`, WL-0MX9I8TPS00127GV AC4).
 *
 * The report is the read-only back-stop for items that reached `in_review`
 * before the guard existed, so its scope (at or past review), its exclusion of
 * soft-deleted and already-criteria'd items, and its back-fill hint are pinned
 * here without touching a database.
 */

import { describe, it, expect } from 'vitest';
import {
  buildAcceptanceCriteriaGapReport,
  isAcceptanceCriteriaGapScope,
} from '../../src/doctor/acceptance-criteria-check.js';
import type { WorkItem } from '../../src/types.js';

function item(overrides: Partial<WorkItem> & { id: string }): WorkItem {
  const now = '2026-12-01T00:00:00.000Z';
  return {
    title: `Title ${overrides.id}`,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: now,
    updatedAt: now,
    tags: [],
    assignee: '',
    stage: 'idea',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    startOn: now,
    risk: '',
    effort: '',
    needsProducerReview: false,
    ...overrides,
  } as WorkItem;
}

const NOW = '2026-12-11T00:00:00.000Z';

describe('isAcceptanceCriteriaGapScope', () => {
  it('includes items in_review, done, or completed', () => {
    expect(isAcceptanceCriteriaGapScope(item({ id: 'A', stage: 'in_review', status: 'completed' }))).toBe(true);
    expect(isAcceptanceCriteriaGapScope(item({ id: 'B', stage: 'done', status: 'completed' }))).toBe(true);
    expect(isAcceptanceCriteriaGapScope(item({ id: 'C', stage: 'plan_complete', status: 'completed' }))).toBe(true);
  });

  it('excludes items that have not reached review', () => {
    expect(isAcceptanceCriteriaGapScope(item({ id: 'A', stage: 'idea', status: 'open' }))).toBe(false);
    expect(isAcceptanceCriteriaGapScope(item({ id: 'B', stage: 'plan_complete', status: 'in-progress' }))).toBe(false);
  });

  it('excludes soft-deleted items', () => {
    expect(isAcceptanceCriteriaGapScope(item({ id: 'A', stage: 'in_review', status: 'deleted' }))).toBe(false);
    expect(
      isAcceptanceCriteriaGapScope(item({ id: 'B', stage: 'in_review', status: 'completed', deletedBy: 'producer' })),
    ).toBe(false);
  });
});

describe('buildAcceptanceCriteriaGapReport', () => {
  const items: WorkItem[] = [
    item({ id: 'TEST-REVIEW-GAP', stage: 'in_review', status: 'completed', updatedAt: '2026-12-01T00:00:00.000Z' }),
    item({
      id: 'TEST-DONE-GAP',
      stage: 'done',
      status: 'completed',
      description: '## Acceptance Criteria\n\n- Shipped and verified.',
      updatedAt: '2026-12-09T00:00:00.000Z',
    }),
    item({ id: 'TEST-HAS-CRITERIA', stage: 'in_review', status: 'completed' }),
    item({ id: 'TEST-OPEN', stage: 'idea', status: 'open' }),
    item({ id: 'TEST-DELETED', stage: 'in_review', status: 'deleted' }),
    item({ id: 'TEST-CHILD-GAP', stage: 'in_review', status: 'completed', parentId: 'TEST-PARENT' }),
    item({ id: 'TEST-PARENT', stage: 'plan_complete', status: 'in-progress' }),
  ];

  const criteriaCountFor = (id: string): number => (id === 'TEST-HAS-CRITERIA' ? 2 : 0);

  it('lists only at-or-past-review items without criteria rows', () => {
    const report = buildAcceptanceCriteriaGapReport(items, criteriaCountFor, { now: NOW });
    expect(report.success).toBe(true);
    expect(report.totalScanned).toBe(items.length);
    expect(report.ids).toEqual(['TEST-CHILD-GAP', 'TEST-REVIEW-GAP', 'TEST-DONE-GAP']);
    expect(report.missingCount).toBe(3);
  });

  it('orders the live review queue before done, then by id', () => {
    const report = buildAcceptanceCriteriaGapReport(items, criteriaCountFor, { now: NOW });
    const stages = report.items.map((i) => i.stage);
    expect(stages).toEqual(['in_review', 'in_review', 'done']);
    expect(report.items.map((i) => i.id)).toEqual([
      'TEST-CHILD-GAP',
      'TEST-REVIEW-GAP',
      'TEST-DONE-GAP',
    ]);
  });

  it('reports age, relationship and whether the description can back-fill', () => {
    const report = buildAcceptanceCriteriaGapReport(items, criteriaCountFor, { now: NOW });
    const reviewGap = report.items.find((i) => i.id === 'TEST-REVIEW-GAP')!;
    expect(reviewGap.relationship).toBe('root');
    expect(reviewGap.parentId).toBeNull();
    expect(reviewGap.ageDays).toBe(10);
    expect(reviewGap.proseCriteriaCount).toBe(0);
    expect(reviewGap.backfillable).toBe(false);

    const doneGap = report.items.find((i) => i.id === 'TEST-DONE-GAP')!;
    expect(doneGap.ageDays).toBe(2);
    expect(doneGap.proseCriteriaCount).toBe(1);
    expect(doneGap.backfillable).toBe(true);
    expect(report.backfillableCount).toBe(1);

    const childGap = report.items.find((i) => i.id === 'TEST-CHILD-GAP')!;
    expect(childGap.relationship).toBe('child');
    expect(childGap.parentId).toBe('TEST-PARENT');
  });

  it('falls back to updatedAt when activityAt is absent and stays deterministic', () => {
    const report = buildAcceptanceCriteriaGapReport(items, criteriaCountFor, { now: NOW });
    const reviewGap = report.items.find((i) => i.id === 'TEST-REVIEW-GAP')!;
    expect(reviewGap.ageMs).toBe(10 * 86_400_000);
    expect(report.generatedAt).toBe(NOW);
  });

  it('returns an empty report when every item is accounted for', () => {
    const report = buildAcceptanceCriteriaGapReport(
      [item({ id: 'TEST-HAS-CRITERIA', stage: 'in_review', status: 'completed' })],
      () => 1,
      { now: NOW },
    );
    expect(report.missingCount).toBe(0);
    expect(report.items).toEqual([]);
    expect(report.ids).toEqual([]);
  });
});
