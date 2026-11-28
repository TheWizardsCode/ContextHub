/**
 * Acceptance-criteria delta merge (WL-0MWXJGXSM009QA25, parent
 * WL-0MWXBHODR002ZLJG).
 *
 * Pins AC5: `mergeAcceptanceCriteria` is the AC peer of `mergeComments`.
 * Because criteria carry no per-row timestamp, recency is decided per owning
 * item from the item's `updatedAt`: the newer side's complete criterion set
 * wins, so a deletion travels with the item and an older peer cannot resurrect
 * a criterion the newer store deleted. A remote snapshot with no criterion
 * records at all is AC-unaware and never wipes local rows.
 */

import { describe, it, expect } from 'vitest';
import type { AcceptanceCriterion, WorkItem } from '../../src/types.js';
import { mergeAcceptanceCriteria } from '../../src/sync/merge-collateral.js';

function criterion(
  overrides: Partial<AcceptanceCriterion> & { id: string; workItemId: string; position: number },
): AcceptanceCriterion {
  return {
    id: overrides.id,
    workItemId: overrides.workItemId,
    position: overrides.position,
    text: overrides.text ?? `criterion ${overrides.id}`,
    status: overrides.status ?? 'unmet',
    originalText: overrides.originalText ?? null,
    modificationJustification: overrides.modificationJustification ?? null,
  };
}

function item(id: string, updatedAt: string): WorkItem {
  return {
    id,
    title: id,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt,
    tags: [],
    assignee: '',
    stage: '',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
  };
}

const OLD = '2026-01-01T00:00:00.000Z';
const NEW = '2026-02-01T00:00:00.000Z';

describe('mergeAcceptanceCriteria', () => {
  it('carries a remote addition when the remote item is newer', () => {
    const local = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0, text: 'local' })];
    const remote = [
      criterion({ id: 'A-1', workItemId: 'WI-1', position: 0, text: 'local' }),
      criterion({ id: 'A-2', workItemId: 'WI-1', position: 1, text: 'added' }),
    ];

    const { merged } = mergeAcceptanceCriteria(
      local,
      remote,
      [item('WI-1', OLD)],
      [item('WI-1', NEW)],
    );

    expect(merged.map((c) => c.id)).toEqual(['A-1', 'A-2']);
    expect(merged.find((c) => c.id === 'A-2')?.text).toBe('added');
  });

  it('takes the newer side for an in-place update', () => {
    const local = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0, text: 'old text' })];
    const remote = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0, text: 'new text' })];

    const { merged } = mergeAcceptanceCriteria(
      local,
      remote,
      [item('WI-1', OLD)],
      [item('WI-1', NEW)],
    );

    expect(merged).toHaveLength(1);
    expect(merged[0].text).toBe('new text');
  });

  it('does not resurrect a deleted criterion from an older peer', () => {
    // Local deleted A-2 (its item is newer); the older remote still has it.
    const local = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 })];
    const remote = [
      criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 }),
      criterion({ id: 'A-2', workItemId: 'WI-1', position: 1 }),
    ];

    const { merged } = mergeAcceptanceCriteria(
      local,
      remote,
      [item('WI-1', NEW)],
      [item('WI-1', OLD)],
    );

    expect(merged.map((c) => c.id)).toEqual(['A-1']);
  });

  it('propagates a deletion from a newer remote', () => {
    // Remote deleted A-2; local (older) still has it.
    const local = [
      criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 }),
      criterion({ id: 'A-2', workItemId: 'WI-1', position: 1 }),
    ];
    const remote = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 })];

    const { merged } = mergeAcceptanceCriteria(
      local,
      remote,
      [item('WI-1', OLD)],
      [item('WI-1', NEW)],
    );

    expect(merged.map((c) => c.id)).toEqual(['A-1']);
  });

  it('never lets an AC-unaware remote snapshot wipe local criteria', () => {
    const local = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 })];

    const { merged } = mergeAcceptanceCriteria(local, [], [item('WI-1', NEW)], [item('WI-1', NEW)]);

    expect(merged.map((c) => c.id)).toEqual(['A-1']);
  });

  it('keeps criteria of local items absent from the remote set', () => {
    const local = [
      criterion({ id: 'A-1', workItemId: 'WI-1', position: 0 }),
      criterion({ id: 'A-2', workItemId: 'WI-2', position: 0 }),
    ];
    // Remote only carries WI-1 rows, so WI-2's local rows survive.
    const remote = [criterion({ id: 'A-1', workItemId: 'WI-1', position: 0, text: 'remote' })];

    const { merged } = mergeAcceptanceCriteria(
      local,
      remote,
      [item('WI-1', OLD), item('WI-2', OLD)],
      [item('WI-1', NEW)],
    );

    expect(merged.map((c) => c.id)).toEqual(['A-1', 'A-2']);
    expect(merged.find((c) => c.id === 'A-1')?.text).toBe('remote');
  });

  it('returns a deterministic owning-item-then-position order', () => {
    const local = [
      criterion({ id: 'A-3', workItemId: 'WI-2', position: 0 }),
      criterion({ id: 'A-1', workItemId: 'WI-1', position: 1 }),
      criterion({ id: 'A-2', workItemId: 'WI-1', position: 0 }),
    ];

    const { merged } = mergeAcceptanceCriteria(local, [], [], []);

    expect(merged.map((c) => c.id)).toEqual(['A-2', 'A-1', 'A-3']);
  });
});
