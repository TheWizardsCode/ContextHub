/**
 * packages/herdr/src/downtime-worker.assignee-claim.test.ts — dispatch/claim
 * contracts for the status-neutral audit-tier claim (epic WL-0MV82CHGQ000HAZZ,
 * test-first child WL-0MV85WARS000THEC; implementation child C4
 * WL-0MV85WCJJ0087VMP).
 *
 * The audit-tier claim must be STATUS-NEUTRAL: it changes only the assignee
 * (CAS-guarded), so an audited `completed`/`in_review` item never enters the
 * `in-progress`/`in_review` hybrid that stranding autocracies were built on
 * (root cause WL-0MV7W77AY005MGBL). Tests here pin:
 *
 *   AC1/AC5 — herdr dispatch claim → simulated audit Phase-2 failure → item
 *             back at completed/in_review, re-selectable (no
 *             needsProducerReview-column dependency).
 *   C4 AC    — `claimWorkItem` is status-neutral for the audit tier (writes
 *             NO --status/--stage); `rollbackClaimWorkItem` clears the
 *             assignee guarded by `--if-assignee <agent>`.
 *   C4 AC    — `selectAuditCandidate` excludes audit candidates with a
 *             non-empty assignee (the scheduling hold).
 *
 * The dispatch-level claim→failure→rollback→re-selection WIRING is already
 * covered by the existing audit-tier suite (WL-0MT32F908002YFFA /
 * WL-0MSRBFFLN005W3VT markers + rollbacks); this file pins the parts that
 * CHANGE under Option A — the fetcher command shape and the assignee-based
 * selection exclusion — plus one cross-seam regression that runs the real
 * fetcher against a real shared DB through a small wl-command interpreter
 * (a harness that maps emitted CLI args onto `updateIfMatches`; the CAS
 * primitive itself is the production code under test).
 *
 * Test-first discipline: specs that pinned the TARGET were committed under
 * vitest `it.fails(...)` (expected-failure) so the suite stayed green while
 * the contract was red; C4 flipped `it.fails(` → `it(` as it landed.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WorklogDatabase } from '@worklog/shared';
import { claimWorkItem, rollbackClaimWorkItem, setExecFileAsync, resetExecFileAsync } from './fetcher.js';
import { selectAuditCandidate, type AuditCandidate } from './downtime-worker.js';
import { DISPATCHER_ASSIGNEE } from './assignee-identities.js';
import { createDowntimeDeps } from './index.js';
import type { DowntimeSkillKind } from './downtime-worker.types.js';

// ── Test seam: a minimal wl-command interpreter over a real shared DB ──
//
// `claimWorkItem`/`rollbackClaimWorkItem` shell out to the `wl` CLI through
// `execFileAsync`. This harness replaces that seam with an interpreter that
// maps the emitted CLI args onto the shared DB's `updateIfMatches` CAS
// primitive — so the spec exercises the real fetcher arg construction and
// the real database semantics without subprocess latency. It covers only
// the update surface the contracts above rely on.
type FakeExecResult = { stdout: string; stderr?: string };
function makeWlInterpreter(db: WorklogDatabase) {
  return async (_binary: string, args: string[]): Promise<FakeExecResult> => {
    // Args arrive as [<global...>, 'update' | 'show', <id>, ...] with a
    // trailing '--json'. Normalise by locating the command token.
    if (args.includes('show')) {
      const showIdx = args.findIndex((a) => a === 'show');
      const id = args[showIdx + 1];
      const item = db.get(id);
      if (!item) {
        throw new Error(JSON.stringify({ success: false, error: 'not-found' }));
      }
      return { stdout: JSON.stringify({ success: true, workItem: item }) };
    }
    const cmdIdx = args.findIndex((a) => a === 'update');
    if (cmdIdx === -1) {
      throw new Error(JSON.stringify({ success: false, error: 'unsupported-command', args }));
    }
    const id = args[cmdIdx + 1];
    const opts: Record<string, string> = {};
    for (let i = cmdIdx + 2; i < args.length; i += 1) {
      if (args[i].startsWith('--') && i + 1 < args.length) {
        opts[args[i].slice(2)] = args[i + 1];
        i += 1;
      }
    }

    const input: Record<string, string> = {};
    if (opts.assignee !== undefined) input.assignee = opts.assignee;
    if (opts.status !== undefined) input.status = opts.status;
    if (opts.stage !== undefined) input.stage = opts.stage;

    const expected: Record<string, string> = {};
    if (opts['if-status'] !== undefined) expected.status = opts['if-status'];
    if (opts['if-stage'] !== undefined) expected.stage = opts['if-stage'];
    if (opts['if-assignee'] !== undefined) expected.assignee = opts['if-assignee'];

    const result = db.updateIfMatches(id, input, expected);
    if (result.ok) {
      return { stdout: JSON.stringify({ success: true, workItem: result.item }) };
    }
    if (result.reason === 'stale') {
      throw new Error(JSON.stringify({ success: false, error: 'stale' }));
    }
    throw new Error(JSON.stringify({ success: false, error: 'not-found' }));
  };
}

const FIXED_TS = '2026-01-01T00:00:00.000Z';

function makeItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'WL-AUD',
    title: 'Review me',
    description: 'needs audit',
    status: 'completed',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: FIXED_TS,
    updatedAt: FIXED_TS,
    tags: [],
    assignee: '',
    stage: 'in_review',
    issueType: 'task',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
    needsProducerReview: false,
    ...overrides,
  };
}

describe('status-neutral audit-tier claim (WL-0MV85WARS000THEC)', () => {
  beforeEach(() => {
    resetExecFileAsync();
  });

  afterEach(() => {
    resetExecFileAsync();
  });

  // ── C4 AC: claimWorkItem command shape ────────────────────────────

  it('claimWorkItem for the audit tier is status-neutral: assignee CAS only, no --status/--stage', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      return { stdout: '{"success":true}' };
    }) as any);

    const result = await claimWorkItem('WL-AUD', 'audit-tier', { status: 'completed', stage: 'in_review' });
    expect(result.success).toBe(true);

    const callArgs = recorded[0];
    // The audit tier must NOT flip the item to in_progress (the hybrid the
    // failure-restore path could not represent) — no status/stage writes.
    expect(callArgs).not.toContain('--status');
    expect(callArgs).not.toContain('--stage');
    // The claim IS a guarded assignee write: the item is only claimed while
    // it is still audit-bucket AND still unassigned.
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('audit-tier');
    expect(callArgs[callArgs.indexOf('--if-status') + 1]).toBe('completed');
    expect(callArgs[callArgs.indexOf('--if-stage') + 1]).toBe('in_review');
    expect(callArgs[callArgs.indexOf('--if-assignee') + 1]).toBe('');
  });

  it('non-audit tiers keep the status-flip claim (in_progress) — unchanged behaviour', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      return { stdout: '{"success":true}' };
    }) as any);

    await claimWorkItem('WL-IMP', 'Map', { status: 'open', stage: 'plan_complete' });

    const callArgs = recorded[0];
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('in_progress');
    expect(callArgs).not.toContain('--if-assignee');
  });

  // ── C4 AC: rollbackClaimWorkItem command shape ────────────────────

  it('rollbackClaimWorkItem for the audit tier clears the assignee guarded by --if-assignee <agent>', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      return { stdout: '{"success":true}' };
    }) as any);

    const ok = await rollbackClaimWorkItem(
      'WL-AUD',
      // Contract: the claimed agent rides on the original expected state;
      // only THIS claim's assignee may be cleared (no clobbering).
      { status: 'completed', stage: 'in_review', assignee: 'audit-tier' } as any,
    );
    expect(ok).toBe(true);

    const callArgs = recorded[0];
    expect(callArgs).toContain('update');
    expect(callArgs).toContain('--assignee');
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('');
    expect(callArgs[callArgs.indexOf('--if-assignee') + 1]).toBe('audit-tier');
    // Status-neutral rollback: never rewrites status/stage (keeps the item
    // at completed/in_review without a hybrid write).
    expect(callArgs).not.toContain('--status');
    expect(callArgs).not.toContain('--stage');
  });

  // ── AC1/AC5 regression: claim → simulated audit Phase-2 failure ─────
  // The item must read back completed/in_review (never a hybrid) and be
  // RE-SELECTABLE by the audit tier without any needsProducerReview column.

  it('dispatch claim → simulated audit Phase-2 failure → completed/in_review again, re-selectable', async () => {
    const tempDir = mkdtempSync(join(tmpdir(), 'wl-herdr-assignee-'));
    const db = new WorklogDatabase('TEST', join(tempDir, 'worklog.db'), join(tempDir, 'data.jsonl'), true);
    try {
      db.import([makeItem()] as any);

      setExecFileAsync(makeWlInterpreter(db) as any);

      // Phase 1: the herdr audit dispatcher claims the item.
      const claim = await claimWorkItem('WL-AUD', 'audit-tier', { status: 'completed', stage: 'in_review' });
      expect(claim.success).toBe(true);

      // Between claim and Phase-2 completion the item stays in the audit
      // bucket — never in-progress/in_review.
      let stored = db.get('WL-AUD');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      expect(stored?.assignee).toBe('audit-tier');

      // Phase 2 FAILS (timeout/infra) → the guarded rollback releases the
      // claim.
      const rollbackOk = await rollbackClaimWorkItem(
        'WL-AUD',
        { status: 'completed', stage: 'in_review', assignee: 'audit-tier' } as any,
      );
      expect(rollbackOk).toBe(true);

      // The item is back at completed/in_review — and the claim residue is
      // gone (assignee cleared) — no needsProducerReview involvement.
      stored = db.get('WL-AUD');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      expect(stored?.assignee).toBe('');
      expect(stored?.needsProducerReview).toBe(false);

      // Re-selectable: the audit tier's own selector picks it again.
      const candidate: AuditCandidate = {
        id: 'WL-AUD',
        title: 'Review me',
        auditedAt: null, // missing → not fresh → eligible for re-dispatch
        updatedAt: new Date().toISOString(),
        sortIndex: 0,
      };
      expect(selectAuditCandidate([candidate], Date.now())?.id).toBe('WL-AUD');
    } finally {
      resetExecFileAsync();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // ── C4 AC: scheduling hold — assigned items are not audit-selected ──

  it('selectAuditCandidate excludes audit candidates with a non-empty assignee', () => {
    const now = Date.now();
    const due: AuditCandidate = {
      id: 'WL-FREE',
      title: 'Free to audit',
      auditedAt: null,
      updatedAt: new Date(now - 3600_000).toISOString(),
      sortIndex: 1,
    };
    // The producer-hold item would win on sortIndex but must be excluded.
    const held = {
      ...due,
      id: 'WL-HELD',
      assignee: 'producer',
      sortIndex: 0,
    } as AuditCandidate;

    const selected = selectAuditCandidate([held, due], now);
    expect(selected?.id).toBe('WL-FREE');
  });
});

// ── Dispatcher claim family (WL-0MXL32NYG009SOTL AC1/AC3/AC4) ──────────
//
// The dispatcher no longer writes the opaque literal `dispatcher`: each tier
// claims with the skill it dispatched — `Implement (D)`, `Audit (D)`, … — so
// the worklist shows WHAT is running. These specs pin the write through the
// production `createDowntimeDeps` implementation (real argument construction,
// stubbed CLI seam) for all five tiers, and pin the audit tier's
// status-neutrality for the new values.

describe('dispatcher claim family: the claim write (WL-0MXL32NYG009SOTL)', () => {
  const CASES: ReadonlyArray<[DowntimeSkillKind, string, { status: string; stage: string }]> = [
    ['audit', 'Audit (D)', { status: 'completed', stage: 'in_review' }],
    ['implement', 'Implement (D)', { status: 'open', stage: 'plan_complete' }],
    ['plan', 'Plan (D)', { status: 'open', stage: 'intake_complete' }],
    ['intake', 'Intake (D)', { status: 'open', stage: 'idea' }],
    ['risk-effort', 'Risk-effort (D)', { status: 'open', stage: 'plan_complete' }],
  ];

  beforeEach(() => {
    resetExecFileAsync();
  });

  afterEach(() => {
    resetExecFileAsync();
  });

  function recordClaims(): string[][] {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      return { stdout: '{"success":true}' };
    }) as any);
    return recorded;
  }

  it('writes each tier’s skill-derived `* (D)` claim', async () => {
    const recorded = recordClaims();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    for (const [kind, claim, expected] of CASES) {
      const result = await deps.claimItem('WL-CLAIM', expected, '/repo', undefined, kind);
      expect(result, kind).toEqual({ ok: true });
      const args = recorded[recorded.length - 1];
      expect(args[args.indexOf('--assignee') + 1], kind).toBe(claim);
    }
    // Every tier wrote a claim; none wrote the retired literal.
    expect(recorded.map((args) => args[args.indexOf('--assignee') + 1])).not.toContain(
      DISPATCHER_ASSIGNEE,
    );
  });

  it('keeps the audit tier status-neutral for its family claim', async () => {
    const recorded = recordClaims();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.claimItem(
      'WL-AUD',
      { status: 'completed', stage: 'in_review' },
      '/repo',
      undefined,
      'audit',
    );

    const args = recorded[0];
    expect(args[args.indexOf('--assignee') + 1]).toBe('Audit (D)');
    // Assignee CAS only: an audited item never enters the in_progress hybrid.
    expect(args).not.toContain('--status');
    expect(args).not.toContain('--stage');
    expect(args[args.indexOf('--if-status') + 1]).toBe('completed');
    expect(args[args.indexOf('--if-stage') + 1]).toBe('in_review');
    expect(args[args.indexOf('--if-assignee') + 1]).toBe('');
  });

  it('keeps the retired-stage migrate argument intact for a family claim', async () => {
    const recorded = recordClaims();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.claimItem(
      'WL-STUCK',
      { status: 'open', stage: 'in_progress' },
      '/repo',
      'plan_complete',
      'implement',
    );

    const args = recorded[0];
    expect(args[args.indexOf('--assignee') + 1]).toBe('Implement (D)');
    // CAS guard = the item's ACTUAL stage; --stage migrates it atomically.
    expect(args[args.indexOf('--if-stage') + 1]).toBe('in_progress');
    expect(args[args.indexOf('--stage') + 1]).toBe('plan_complete');
  });

  it('falls back to the legacy assignee for callers that pass no kind', async () => {
    const recorded = recordClaims();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);

    await deps.claimItem('WL-LEGACY', { status: 'open', stage: 'idea' }, '/repo');

    const args = recorded[0];
    expect(args[args.indexOf('--assignee') + 1]).toBe(DISPATCHER_ASSIGNEE);
  });
});

// ── Stale dispatcher-claim self-heal (WL-0MXRJ6TI3007W4YV) ────────────
//
// A completed/in_review item whose audit dispatch left its `Audit (D)` claim
// behind (a failed rollback or a pane that died before the audit session took
// the claim) refuses the audit claim's `--if-assignee ""` CAS forever: the
// in-progress-only hydrator and the 24 h stale-claim reaper both skip
// completed items. The audit claim path therefore self-heals: when its CAS is
// refused `stale` and the item is still completed/in_review carrying a
// dispatcher-FAMILY claim, it releases that orphan (CAS-guarded on the value
// observed) and retries the claim. A genuine non-family hold is never stolen.

describe('audit claim self-heals a leftover dispatcher-family claim (WL-0MXRJ6TI3007W4YV)', () => {
  beforeEach(() => {
    resetExecFileAsync();
  });

  afterEach(() => {
    resetExecFileAsync();
  });

  function withDb(
    item: Record<string, unknown>,
    run: (db: WorklogDatabase, recorded: string[][]) => Promise<void>,
  ) {
    return async () => {
      const tempDir = mkdtempSync(join(tmpdir(), 'wl-herdr-heal-'));
      const db = new WorklogDatabase(
        'TEST',
        join(tempDir, 'worklog.db'),
        join(tempDir, 'data.jsonl'),
        true,
      );
      try {
        db.import([makeItem(item)] as any);
        const inner = makeWlInterpreter(db);
        const recorded: string[][] = [];
        setExecFileAsync((async (b: string, args: string[]) => {
          recorded.push(args);
          return inner(b, args);
        }) as any);
        await run(db, recorded);
      } finally {
        resetExecFileAsync();
        rmSync(tempDir, { recursive: true, force: true });
      }
    };
  }

  it(
    'reclaims a completed/in_review item whose stranded Audit (D) claim refused the CAS',
    withDb({ assignee: 'Audit (D)' }, async (db, recorded) => {
      const claim = await claimWorkItem('WL-AUD', 'Audit (D)', {
        status: 'completed',
        stage: 'in_review',
      });

      expect(claim.success).toBe(true);
      const stored = db.get('WL-AUD');
      // Status-neutral: the item never leaves the review queue.
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      expect(stored?.assignee).toBe('Audit (D)');
      // The heal released the orphan (CAS on the observed value) before the
      // retried empty-assignee claim.
      const release = recorded.find(
        (a) =>
          a.includes('update') &&
          a[a.indexOf('--assignee') + 1] === '' &&
          a[a.indexOf('--if-assignee') + 1] === 'Audit (D)',
      );
      expect(release).toBeDefined();
      const retried = recorded.filter(
        (a) =>
          a.includes('update') &&
          a[a.indexOf('--assignee') + 1] === 'Audit (D)' &&
          a[a.indexOf('--if-assignee') + 1] === '',
      );
      expect(retried.length).toBeGreaterThanOrEqual(2);
    }),
  );

  it(
    'reclaims a leftover claim from ANOTHER dispatcher family member (legacy dispatcher)',
    withDb({ assignee: DISPATCHER_ASSIGNEE }, async (db) => {
      const claim = await claimWorkItem('WL-AUD', 'Audit (D)', {
        status: 'completed',
        stage: 'in_review',
      });

      expect(claim.success).toBe(true);
      const stored = db.get('WL-AUD');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      expect(stored?.assignee).toBe('Audit (D)');
    }),
  );

  it(
    'never steals a genuine non-dispatcher hold: stale, item untouched',
    withDb({ assignee: 'Map' }, async (db, recorded) => {
      const claim = await claimWorkItem('WL-AUD', 'Audit (D)', {
        status: 'completed',
        stage: 'in_review',
      });

      expect(claim.success).toBe(false);
      expect(claim.stale).toBe(true);
      const stored = db.get('WL-AUD');
      expect(stored?.assignee).toBe('Map');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
      // No release write was issued — only the read (`show`) and the failed claim.
      expect(
        recorded.some(
          (a) => a.includes('update') && a[a.indexOf('--assignee') + 1] === '',
        ),
      ).toBe(false);
    }),
  );

  it(
    'does not heal when the item is still unassigned (a genuine lost race)',
    withDb({ assignee: '' }, async (db) => {
      // Simulate a race: the item is unassigned but the claim still reports
      // stale (the state moved on between the failed CAS and the read).
      setExecFileAsync((async (_b: string, args: string[]) => {
        if (args.includes('show')) {
          return { stdout: JSON.stringify({ success: true, workItem: db.get('WL-AUD') }) };
        }
        throw new Error(
          '{"success":false,"error":"stale","message":"Conditional update skipped"}',
        );
      }) as any);

      const claim = await claimWorkItem('WL-AUD', 'Audit (D)', {
        status: 'completed',
        stage: 'in_review',
      });

      expect(claim.success).toBe(false);
      expect(claim.stale).toBe(true);
      expect(db.get('WL-AUD')?.assignee).toBe('');
    }),
  );

  it(
    'rollback with the actual tier claim identity clears the Audit (D) claim (no stranded hold)',
    withDb({ assignee: 'Audit (D)' }, async (db) => {
      const ok = await rollbackClaimWorkItem('WL-AUD', {
        status: 'completed',
        stage: 'in_review',
        assignee: 'Audit (D)',
      });

      expect(ok).toBe(true);
      const stored = db.get('WL-AUD');
      expect(stored?.assignee).toBe('');
      expect(stored?.status).toBe('completed');
      expect(stored?.stage).toBe('in_review');
    }),
  );
});
