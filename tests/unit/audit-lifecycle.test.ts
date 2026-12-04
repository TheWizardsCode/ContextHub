/**
 * Unit tests for the audit-verdict lifecycle side effect
 * (WL-0MX58L8GA003HXM6 AC1/AC2).
 *
 * The important invariants:
 * - a cascade (parent → child) audit asks for `--preserve-lifecycle` and the
 *   child's lifecycle is *never* touched — no undo-after-the-fact restore that
 *   can race;
 * - a real demotion is never silent: a persisted comment names the reason and
 *   the prior lifecycle, and an AC-less item gets the spurious-demotion note;
 * - a demotion that fails is persisted as a comment too (never only stderr)
 *   and never aborts the verdict write.
 */

import { describe, it, expect } from 'vitest';
import {
  applyAuditLifecycle,
  type AuditLifecycleInput,
  type AuditLifecycleStore,
} from '../../src/audit-lifecycle.js';
import type { Comment, RevertedItem } from '../../src/types.js';

interface StubOptions {
  acRows?: number;
  revertThrows?: string;
  commentThrows?: string;
  commentReturnsNull?: boolean;
  eligible?: boolean;
}

function stubStore(options: StubOptions = {}) {
  const comments: { workItemId: string; author: string; comment: string }[] = [];
  const calls = { revert: 0 };

  const store: AuditLifecycleStore = {
    revertToPlanComplete(itemId: string): LifecycleRevert | null {
      calls.revert += 1;
      if (options.revertThrows) throw new Error(options.revertThrows);
      if (options.eligible === false) return null;
      return {
        item: { id: itemId, status: 'open', stage: 'plan_complete' },
        from: { status: 'completed', stage: 'in_review' },
        to: { status: 'open', stage: 'plan_complete' },
      } as unknown as RevertedItem;
    },
    createComment(input) {
      if (options.commentThrows) throw new Error(options.commentThrows);
      if (options.commentReturnsNull) return null;
      comments.push(input);
      return { ...input, id: 'WL-C00000000000000001', createdAt: '', references: [] } as Comment;
    },
    countAcceptanceCriteria() {
      return options.acRows ?? 0;
    },
  };

  return { store, comments, calls };
}

function baseInput(store: AuditLifecycleStore, overrides: Partial<AuditLifecycleInput> = {}): AuditLifecycleInput {
  return {
    store,
    itemId: 'WL-0TESTCHILD0000001',
    priorStatus: 'completed',
    priorStage: 'in_review',
    readyToClose: false,
    author: 'audit-agent',
    ...overrides,
  };
}

describe('applyAuditLifecycle', () => {
  it('does nothing for a "ready to close" verdict', () => {
    const { store, comments, calls } = stubStore();

    const outcome = applyAuditLifecycle(baseInput(store, { readyToClose: true }));

    expect(calls.revert).toBe(0);
    expect(comments).toHaveLength(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(false);
    expect(outcome.failure).toBeNull();
  });

  it('never touches the lifecycle when preserveLifecycle is requested (cascade audit)', () => {
    const { store, comments, calls } = stubStore();

    const outcome = applyAuditLifecycle(baseInput(store, { preserveLifecycle: true }));

    expect(calls.revert).toBe(0);
    expect(comments).toHaveLength(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(true);
    expect(outcome.failure).toBeNull();
  });

  it('records a provenance comment naming the reason and prior lifecycle on demotion', () => {
    const { store, comments } = stubStore({ acRows: 3 });

    const outcome = applyAuditLifecycle(baseInput(store));

    expect(outcome.reverted).not.toBeNull();
    expect(outcome.lifecyclePreserved).toBe(false);
    expect(comments).toHaveLength(1);
    const body = comments[0].comment;
    expect(comments[0].workItemId).toBe('WL-0TESTCHILD0000001');
    expect(comments[0].author).toBe('wl-audit-set');
    expect(body).toContain('completed/in_review');
    expect(body).toContain('open/plan_complete');
    expect(body).toContain('not ready to close');
    expect(body).toContain('Acceptance criteria rows: 3');
    expect(body).toContain('--status completed --stage in_review');
    expect(outcome.comment).not.toBeNull();
  });

  it('flags the spurious-demotion case for an item with no acceptance-criteria rows (AC2)', () => {
    const { store, comments } = stubStore({ acRows: 0 });

    applyAuditLifecycle(baseInput(store));

    expect(comments[0].comment).toContain('Acceptance criteria rows: 0');
    expect(comments[0].comment).toContain('can never return an acceptable verdict');
  });

  it('leaves an ineligible item alone without commenting', () => {
    const { store, comments, calls } = stubStore({ eligible: false });

    const outcome = applyAuditLifecycle(baseInput(store));

    expect(calls.revert).toBe(1);
    expect(comments).toHaveLength(0);
    expect(outcome.reverted).toBeNull();
  });

  it('persists a comment and reports the failure when the demotion fails (AC1)', () => {
    const { store, comments } = stubStore({ revertThrows: 'database is locked' });
    const warnings: string[] = [];

    const outcome = applyAuditLifecycle(
      baseInput(store, { onWarning: (message) => warnings.push(message) }),
    );

    expect(outcome.reverted).toBeNull();
    expect(outcome.failure).toContain('database is locked');
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('FAILED');
    expect(comments[0].comment).toContain('completed/in_review');
    expect(comments[0].comment).toContain('database is locked');
    expect(warnings).toHaveLength(1);
  });

  it('reports a comment write failure instead of throwing', () => {
    const { store } = stubStore({ commentThrows: 'read-only store' });
    const warnings: string[] = [];

    const outcome = applyAuditLifecycle(
      baseInput(store, { onWarning: (message) => warnings.push(message) }),
    );

    expect(outcome.reverted).not.toBeNull();
    expect(outcome.comment).toBeNull();
    expect(outcome.failure).toContain('read-only store');
    expect(warnings).toHaveLength(1);
  });

  it('reports a null comment write as a failure', () => {
    const { store } = stubStore({ commentReturnsNull: true });

    const outcome = applyAuditLifecycle(baseInput(store));

    expect(outcome.comment).toBeNull();
    expect(outcome.failure).toContain('not persisted');
  });
});
