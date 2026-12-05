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
 *
 * Delivered-evidence gate (WL-0MX9EE40H003E9L9, parent WL-0MX8WKH1S0068QZ9):
 * a `No` verdict must no longer demote work that has demonstrably shipped — a
 * top-level item whose persisted audit report records a positive merge-gate
 * verification, or a parent whose every direct child is already
 * `completed`/`in_review` (or `done`). The contract pinned below is
 * RED-first: the delivered specs are `it.fails` until the implementation
 * child (WL-0MX9EE6SA0078FCP) lands the gate, and self-activate to plain `it`
 * the moment `mergeGateDeliveredFromReport` is exported. The fail-safe side of
 * the matrix (no/mixed evidence still demotes) runs today and must stay green.
 */

import { describe, it, expect } from 'vitest';
import * as auditLifecycleModule from '../../src/audit-lifecycle.js';
import {
  applyAuditLifecycle,
  mergeGateDeliveredFromReport,
  allDirectChildrenDelivered,
  type AuditLifecycleInput,
  type AuditLifecycleStore,
} from '../../src/audit-lifecycle.js';
import type { Comment, RevertedItem } from '../../src/types.js';

// ── Delivered-evidence contract (declared locally, RED-first) ──────────
// The fields land with the implementation child (WL-0MX9EE6SA0078FCP); the
// local types let this suite compile and run before the module exposes them.

/** Direct child state used by the parent-scope delivered rule. */
interface DirectChildState {
  status: string;
  stage: string;
}

/** Evidence that the audited item is already delivered. */
interface DeliveredEvidence {
  /** Persisted audit report text carrying `## Merge Gate Evidence (Phase 1)`. */
  mergeGateReport?: string | null;
  /** Direct children; all delivered ⇒ a delivered chain exists. */
  children?: DirectChildState[];
}

type ExtendedInput = AuditLifecycleInput & {
  deliveredEvidence?: DeliveredEvidence;
  /** Explicit escape hatch: deliberately demote delivered work. */
  demoteDelivered?: boolean;
};

type ExtendedOutcome = {
  reverted: RevertedItem | null;
  lifecyclePreserved: boolean;
  /** Why the lifecycle was preserved (`null`/absent when it was not). */
  preservedReason?: 'preserve-lifecycle' | 'delivered' | null;
  comment: Comment | null;
  failure: string | null;
};

const apply = applyAuditLifecycle as unknown as (
  input: ExtendedInput,
) => ExtendedOutcome;

/** Self-activating red pin: `it.fails` until the gate helper is exported. */
const deliveredSpec =
  typeof (auditLifecycleModule as unknown as { mergeGateDeliveredFromReport?: unknown })
    .mergeGateDeliveredFromReport === 'function'
    ? it
    : it.fails;

/**
 * A positive Phase-1 merge-gate section exactly as the audit runner emits it
 * (`skill/audit/scripts/audit_runner.py`): ancestor verification plus the
 * documented positive line.
 */
const DELIVERED_MERGE_GATE = [
  '## Merge Gate Evidence (Phase 1)',
  '',
  'git merge-base --is-ancestor abc123 origin/dev -> exit 0 (ancestor)',
  'Merge gate: item work verified merged into origin/dev.',
].join('\n');

/** The integration completed mid-audit variant of the positive marker. */
const DELIVERED_VIA_INTEGRATION = [
  '## Merge Gate Evidence (Phase 1)',
  '',
  'Merge gate: integration completed; item work now present in origin/dev (post-merge verification above).',
].join('\n');

/** A merge-gate section with no positive verification (fail-safe → demote). */
const UNDELIVERED_MERGE_GATE = [
  '## Merge Gate Evidence (Phase 1)',
  '',
  'Merge gate: WL-0TEST work NOT present in origin/dev — integrating.',
  'Merge gate error: integration could not complete.',
].join('\n');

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

function baseInput(store: AuditLifecycleStore, overrides: Partial<ExtendedInput> = {}): ExtendedInput {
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

describe('applyAuditLifecycle — delivered-evidence gate', () => {
  it('(b) demotes when there is no delivered evidence (behaviour preserved)', () => {
    const { store, comments, calls } = stubStore({ acRows: 2 });

    const outcome = apply(baseInput(store));

    expect(calls.revert).toBe(1);
    expect(outcome.reverted).not.toBeNull();
    expect(outcome.lifecyclePreserved).toBe(false);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('Audit lifecycle reversion');
    expect(comments[0].comment).toContain('completed/in_review');
    expect(comments[0].comment).toContain('open/plan_complete');
  });

  it('(d) demotes a parent when one direct child is not delivered', () => {
    const { store, comments, calls } = stubStore({ acRows: 1 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: {
          children: [
            { status: 'completed', stage: 'in_review' },
            { status: 'open', stage: 'plan_complete' },
          ],
        },
      }),
    );

    expect(calls.revert).toBe(1);
    expect(outcome.reverted).not.toBeNull();
    expect(outcome.lifecyclePreserved).toBe(false);
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('Audit lifecycle reversion');
  });

  it('demotes when the merge-gate section carries no positive marker (fail-safe)', () => {
    const { store, comments, calls } = stubStore({ acRows: 1 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: { mergeGateReport: UNDELIVERED_MERGE_GATE },
      }),
    );

    expect(calls.revert).toBe(1);
    expect(outcome.reverted).not.toBeNull();
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toContain('Audit lifecycle reversion');
  });

  deliveredSpec('(a) preserves a delivered top-level item and records why', () => {
    const { store, comments, calls } = stubStore({ acRows: 2 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: { mergeGateReport: DELIVERED_MERGE_GATE },
      }),
    );

    // Never demoted.
    expect(calls.revert).toBe(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(true);
    expect(outcome.preservedReason).toBe('delivered');

    // The verdict is still visible: a provenance comment names the prior
    // lifecycle and the evidence that withheld the demotion.
    expect(comments).toHaveLength(1);
    expect(comments[0].workItemId).toBe('WL-0TESTCHILD0000001');
    expect(comments[0].author).toBe('wl-audit-set');
    const body = comments[0].comment;
    expect(body).toMatch(/Audit lifecycle/i);
    expect(body).toMatch(/delivered/i);
    expect(body).toMatch(/merge gate/i);
    expect(body).toMatch(/origin\/dev/);
    expect(body).toContain('completed/in_review');
    expect(body).toContain('not ready to close');
  });

  deliveredSpec('treats the integration-completed marker as delivered evidence', () => {
    const { store, comments, calls } = stubStore({ acRows: 1 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: { mergeGateReport: DELIVERED_VIA_INTEGRATION },
      }),
    );

    expect(calls.revert).toBe(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(true);
    expect(outcome.preservedReason).toBe('delivered');
    expect(comments[0].comment).toMatch(/delivered/i);
  });

  deliveredSpec('(c) preserves a parent whose every direct child is delivered', () => {
    const { store, comments, calls } = stubStore({ acRows: 1 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: {
          children: [
            { status: 'completed', stage: 'in_review' },
            { status: 'in-progress', stage: 'done' },
          ],
        },
      }),
    );

    expect(calls.revert).toBe(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(true);
    expect(outcome.preservedReason).toBe('delivered');
    expect(comments).toHaveLength(1);
    expect(comments[0].comment).toMatch(/delivered/i);
    expect(comments[0].comment).toContain('completed/in_review');
  });

  deliveredSpec('(e) honours demoteDelivered as a deliberate demotion of delivered work', () => {
    const { store, comments, calls } = stubStore({ acRows: 2 });

    const outcome = apply(
      baseInput(store, {
        deliveredEvidence: { mergeGateReport: DELIVERED_MERGE_GATE },
        demoteDelivered: true,
      }),
    );

    // The escape hatch is the only way to demote delivered work.
    expect(calls.revert).toBe(1);
    expect(outcome.reverted).not.toBeNull();
    expect(comments).toHaveLength(1);
    const body = comments[0].comment;
    expect(body).toContain('completed/in_review');
    expect(body).toContain('open/plan_complete');
    expect(body).toMatch(/deliberate/i);
  });

  deliveredSpec('parses positive merge-gate prose amid surrounding report text', () => {
    const { store, calls } = stubStore({ acRows: 1 });
    const report = [
      'Ready to close: No',
      '',
      '## Acceptance Criteria',
      '',
      '| # | Criterion | Verdict |',
      '| 1 | Something | adjusted |',
      '',
      '## Merge Gate Evidence (Phase 1)',
      '',
      'The gate verified integration before screening.',
      'Merge gate: item work verified merged into origin/dev.',
      '',
      '## Code Quality',
      '',
      'No issues.',
    ].join('\n');

    const outcome = apply(
      baseInput(store, { deliveredEvidence: { mergeGateReport: report } }),
    );

    expect(calls.revert).toBe(0);
    expect(outcome.reverted).toBeNull();
    expect(outcome.lifecyclePreserved).toBe(true);
  });
});

describe('delivered-evidence helpers', () => {
  describe('mergeGateDeliveredFromReport', () => {
    it('treats a missing or empty report as no evidence (fail-safe)', () => {
      expect(mergeGateDeliveredFromReport(null)).toBe(false);
      expect(mergeGateDeliveredFromReport('')).toBe(false);
    });

    it('matches the verified-merged marker', () => {
      expect(mergeGateDeliveredFromReport(DELIVERED_MERGE_GATE)).toBe(true);
    });

    it('matches the integration-completed marker', () => {
      expect(mergeGateDeliveredFromReport(DELIVERED_VIA_INTEGRATION)).toBe(true);
    });

    it('ignores a negative merge-gate section (no positive marker)', () => {
      expect(mergeGateDeliveredFromReport(UNDELIVERED_MERGE_GATE)).toBe(false);
    });

    it('tolerates re-wrapped whitespace around a positive marker', () => {
      expect(
        mergeGateDeliveredFromReport(
          'Merge gate: integration completed; item work now present\n in origin/dev (post-merge verification above).',
        ),
      ).toBe(true);
    });
  });

  describe('allDirectChildrenDelivered', () => {
    it('is false for an empty child list (no delivered chain)', () => {
      expect(allDirectChildrenDelivered([])).toBe(false);
    });

    it('is true when every child is completed/in_review or done', () => {
      expect(
        allDirectChildrenDelivered([
          { status: 'completed', stage: 'in_review' },
          { status: 'in-progress', stage: 'done' },
        ]),
      ).toBe(true);
    });

    it('is false when one child is still undelivered', () => {
      expect(
        allDirectChildrenDelivered([
          { status: 'completed', stage: 'in_review' },
          { status: 'open', stage: 'plan_complete' },
        ]),
      ).toBe(false);
    });
  });
});
