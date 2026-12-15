/**
 * Unit tests for the in-review acceptance-criteria guard
 * (WL-0MX9I8TPS00127GV).
 *
 * The guard is the single predicate behind both write paths that can put an
 * item into `in_review` (`wl update` and `wl create`), so its decision table is
 * pinned here independently of the CLI: no rows + no parseable prose must be
 * refused, no rows + prose must back-fill, and a transition that is not a
 * transition (already in review, or another target stage) must never block.
 */

import { describe, it, expect } from 'vitest';
import {
  ACCEPTANCE_CRITERIA_REQUIRED,
  IN_REVIEW_STAGE,
  backfillCriteriaFromProse,
  buildAcceptanceCriteriaBackfillComment,
  buildAcceptanceCriteriaBlockedMessage,
  evaluateInReviewAcceptanceCriteriaGuard,
  type AcceptanceCriteriaWriter,
} from '../../src/acceptance-criteria-guard.js';

const PROSE_WITH_ACS = [
  '## Problem',
  '',
  'Something is wrong.',
  '',
  '## Acceptance Criteria',
  '',
  '- Rows exist for every criterion.',
  '- The audit can read them.',
  '',
  '## Notes',
  '',
  'Not a criterion.',
].join('\n');

describe('evaluateInReviewAcceptanceCriteriaGuard', () => {
  it('does not apply to a transition to another stage', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'done',
      currentStage: 'in_review',
      description: '',
      existingCriteriaCount: 0,
    });
    expect(decision).toEqual({ blocked: false, backfill: [] });
  });

  it('does not apply when no stage is written', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: undefined,
      currentStage: 'plan_complete',
      description: '',
      existingCriteriaCount: 0,
    });
    expect(decision).toEqual({ blocked: false, backfill: [] });
  });

  it('is a constant identifying the review stage', () => {
    expect(IN_REVIEW_STAGE).toBe('in_review');
  });

  it('proceeds when the item already has criteria rows', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'in_review',
      currentStage: 'plan_complete',
      description: '',
      existingCriteriaCount: 2,
    });
    expect(decision).toEqual({ blocked: false, backfill: [] });
  });

  it('back-fills from prose when rows are missing but the description carries criteria', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'in_review',
      currentStage: 'plan_complete',
      description: PROSE_WITH_ACS,
      existingCriteriaCount: 0,
    });
    expect(decision).toEqual({
      blocked: false,
      backfill: ['Rows exist for every criterion.', 'The audit can read them.'],
    });
  });

  it('blocks when there are neither rows nor extractable prose criteria', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      itemId: 'TEST-ITEM',
      targetStage: 'in_review',
      currentStage: 'plan_complete',
      description: '## Problem\n\nNo criteria section here.',
      existingCriteriaCount: 0,
    });
    expect(decision.blocked).toBe(true);
    if (decision.blocked) {
      expect(decision.message).toContain('TEST-ITEM');
      expect(decision.message).toContain('in_review');
      expect(decision.message).toContain('acceptance criteria');
    }
  });

  it('blocks when the description is absent entirely', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'in_review',
      currentStage: 'idea',
      description: null,
      existingCriteriaCount: 0,
    });
    expect(decision.blocked).toBe(true);
  });

  it('blocks when the criteria section exists but parses to nothing', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'in_review',
      currentStage: 'plan_complete',
      description: '## Acceptance Criteria\n\nProse with no bullet markers.',
      existingCriteriaCount: 0,
    });
    expect(decision.blocked).toBe(true);
  });

  it('never blocks an item already at in_review (a repeat write is not a transition)', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: 'in_review',
      currentStage: 'in_review',
      description: '',
      existingCriteriaCount: 0,
    });
    expect(decision).toEqual({ blocked: false, backfill: [] });
  });

  it('trims whitespace around the compared stage names', () => {
    const decision = evaluateInReviewAcceptanceCriteriaGuard({
      targetStage: ' in_review ',
      currentStage: ' in_review ',
      description: '',
      existingCriteriaCount: 0,
    });
    expect(decision.blocked).toBe(false);
  });

  it('exposes a stable machine-readable reason code', () => {
    expect(ACCEPTANCE_CRITERIA_REQUIRED).toBe('acceptance-criteria-required');
  });
});

describe('buildAcceptanceCriteriaBlockedMessage', () => {
  it('names the item, the requirement and both remedies', () => {
    const message = buildAcceptanceCriteriaBlockedMessage('TEST-123');
    expect(message).toContain('TEST-123');
    expect(message).toContain('cannot be moved to the in_review stage');
    expect(message).toContain('no acceptance criteria');
    expect(message).toContain('wl ac add TEST-123');
    expect(message).toContain('## Acceptance Criteria');
  });

  it('stays actionable without an item id (creation path)', () => {
    const message = buildAcceptanceCriteriaBlockedMessage();
    expect(message).toContain('A work item');
    expect(message).toContain('wl ac add <id>');
  });
});

describe('buildAcceptanceCriteriaBackfillComment', () => {
  it('reports the created count and the remedy', () => {
    expect(buildAcceptanceCriteriaBackfillComment(3)).toContain('3 criteria created');
    expect(buildAcceptanceCriteriaBackfillComment(1)).toContain('1 criterion created');
    expect(buildAcceptanceCriteriaBackfillComment(1)).toContain('wl ac update');
  });
});

describe('backfillCriteriaFromProse', () => {
  function fakeStore(): { store: AcceptanceCriteriaWriter; calls: Array<{ workItemId: string; text: string }> } {
    const calls: Array<{ workItemId: string; text: string }> = [];
    return {
      calls,
      store: {
        addAcceptanceCriterion(input) {
          calls.push({ ...input });
          return { id: `AC-${calls.length}`, ...input };
        },
      },
    };
  }

  it('creates one row per criterion, in order, trimmed', () => {
    const { store, calls } = fakeStore();
    const created = backfillCriteriaFromProse(store, 'TEST-1', [' First ', 'Second']);
    expect(created).toBe(2);
    expect(calls).toEqual([
      { workItemId: 'TEST-1', text: 'First' },
      { workItemId: 'TEST-1', text: 'Second' },
    ]);
  });

  it('skips blank criteria and counts only successful writes', () => {
    let attempts = 0;
    const store: AcceptanceCriteriaWriter = {
      addAcceptanceCriterion(input) {
        attempts += 1;
        // Simulate a row the store refused to create for the second text.
        return input.text === 'refused' ? null : { id: 'AC', ...input };
      },
    };
    const created = backfillCriteriaFromProse(store, 'TEST-1', ['ok', '   ', 'refused']);
    expect(attempts).toBe(2);
    expect(created).toBe(1);
  });
});
