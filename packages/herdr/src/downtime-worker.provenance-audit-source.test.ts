/**
 * packages/herdr/src/downtime-worker.provenance-audit-source.test.ts — the
 * ACQUISITION half of the producer-review provenance audit
 * (WL-0MWU734IB008Y9VX, child 1 of WL-0MWTWQSN8005FK5P).
 *
 * Pins the single read seam the audit command uses:
 *
 *  - the flagged set — `wl list --json --needs-producer-review
 *    --include-not-started` filtered to `PREP_SUPPLY_STAGES`;
 *  - per-item `wl show <id> --json` comments mapped onto
 *    `ProducerReviewComment`;
 *  - per-item `wl audit-show <id> --json` mapped onto
 *    `ProducerReviewAuditRecord` (`audit: null` = "no stored record");
 *  - outbound-only dependency edges (batched in-process read first, the
 *    `wl dep list <id> --json` fallback filtered by
 *    `parseDepListBlockersOutput`);
 *  - fail-closed per root, so one broken root cannot read as an empty healthy
 *    set while the other roots still report;
 *  - strictly read-only: every write surface throws if called and the rolling
 *    dispatch log's bytes are unchanged.
 *
 * Every subprocess is a fake: no live worklog, no `wl`, no sleeps.
 */

import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { readDowntimeLogEntries } from './downtime-log-entries.js';
import { PREP_SUPPLY_STAGES } from './downtime-worker.prep-supply.js';
import {
  captureReadOnlyState,
  compareReadOnlyState,
} from './downtime-worker.provenance-audit.harness.js';
import {
  PROVENANCE_AUDIT_READ_FLAGS,
  createProvenanceAuditDeps,
  parseAuditRecord,
  parseFlaggedPrepItems,
  parseOutboundBlockers,
  parseShowComments,
} from './downtime-worker.provenance-audit-source.js';
import type { DependencyTargetRef } from './fetcher.types.js';

const ROOT = '/home/x/projects/ContextHub';

interface CapturedCall {
  file: string;
  args: readonly string[];
}

interface RoutedCall {
  subcommand: string;
  /** The item id of `show` / `audit-show` / `dep list`, when the call has one. */
  id: string | undefined;
  args: readonly string[];
}

/** The `wl` subcommand of a `--worklog-dir <dir> <subcommand> …` argument vector. */
function subcommandOf(args: readonly string[]): string {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--worklog-dir') {
      index += 1;
      continue;
    }
    if (args[index].startsWith('-')) continue;
    return args[index];
  }
  return '';
}

/** The item id a routed call names (`dep list <id>` carries it one step later). */
function idOf(subcommand: string, args: readonly string[]): string | undefined {
  const index = args.indexOf(subcommand);
  if (index < 0) return undefined;
  if (subcommand === 'dep') {
    const id = args[index + 2];
    return id !== undefined && !id.startsWith('-') ? id : undefined;
  }
  const id = args[index + 1];
  return id !== undefined && !id.startsWith('-') ? id : undefined;
}

/** A fake exec whose stdout is routed by (subcommand, item id). */
function makeExec(handler: (call: RoutedCall) => string | Error): {
  exec: (file: string, args: readonly string[], options?: unknown) => Promise<unknown>;
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  return {
    calls,
    exec: async (file, args) => {
      calls.push({ file, args: [...args] });
      const subcommand = subcommandOf(args);
      const response = handler({ subcommand, id: idOf(subcommand, args), args });
      if (response instanceof Error) throw response;
      return { stdout: response };
    },
  };
}

/** The default read routes shared by most cases. */
function readRouter(overrides: Partial<Record<string, string | Error>> = {}) {
  return ({ subcommand, id }: RoutedCall): string | Error => {
    const override = overrides[subcommand];
    if (override !== undefined) return override;
    if (subcommand === 'list') return LIST_PAYLOAD;
    if (subcommand === 'show') return showPayload(id ?? '');
    if (subcommand === 'audit-show') return auditPayload(id ?? '');
    if (subcommand === 'dep') return depPayload(id ?? '');
    return new Error(`unexpected wl call: ${subcommand}`);
  };
}

// ── Payloads ──────────────────────────────────────────────────────────

const FLAGGED_INTAKE = {
  id: 'WL-INTAKE',
  title: 'Intake-ready item',
  status: 'open',
  stage: 'intake_complete',
  priority: 'medium',
  description: '## Goal\nAn intake-complete item.\n\n## Appendix\nOPEN QUESTION: which root?',
  assignee: 'Map',
  startOn: '2026-11-24T00:00:00.000Z',
  createdAt: '2026-11-17T00:00:00.000Z',
  updatedAt: '2026-11-19T00:00:00.000Z',
  needsProducerReview: true,
};

const FLAGGED_IDEA = {
  id: 'WL-IDEA',
  title: 'Idea-stage item',
  status: 'open',
  stage: 'idea',
  priority: 'medium',
  description: '## Goal\nAn idea.',
  assignee: '',
  startOn: '2026-11-18T00:00:00.000Z',
  createdAt: '2026-11-16T00:00:00.000Z',
  updatedAt: '2026-11-16T00:00:00.000Z',
  needsProducerReview: true,
};

/** Flagged, but past the prep stages — never in the audited set. */
const FLAGGED_PLAN_COMPLETE = {
  ...FLAGGED_INTAKE,
  id: 'WL-PLANNED',
  title: 'Planned item',
  stage: 'plan_complete',
};

/** In a prep stage but NOT producer-review flagged — never in the audited set. */
const UNFLAGGED_INTAKE = {
  ...FLAGGED_INTAKE,
  id: 'WL-UNFLAGGED',
  title: 'Unflagged intake item',
  needsProducerReview: false,
};

const LIST_PAYLOAD = JSON.stringify({
  success: true,
  workItems: [FLAGGED_INTAKE, UNFLAGGED_INTAKE, FLAGGED_PLAN_COMPLETE, FLAGGED_IDEA],
});

const COMMENTS_BY_ID: Record<string, unknown[]> = {
  'WL-INTAKE': [
    {
      id: 'WL-C1',
      workItemId: 'WL-INTAKE',
      author: 'intake',
      comment: 'Question: which root should this target?',
      createdAt: '2026-11-21T00:00:00.000Z',
      references: [],
    },
    {
      id: 'WL-C2',
      workItemId: 'WL-INTAKE',
      author: 'producer',
      comment: 'Answer: ContextHub.',
      createdAt: '2026-11-22T00:00:00.000Z',
      references: [],
    },
  ],
  'WL-IDEA': [],
};

function showPayload(id: string): string {
  const item = [FLAGGED_INTAKE, FLAGGED_IDEA, FLAGGED_PLAN_COMPLETE, UNFLAGGED_INTAKE].find(
    (candidate) => candidate.id === id,
  );
  return JSON.stringify({
    success: true,
    workItem: item ?? {},
    comments: COMMENTS_BY_ID[id] ?? [],
    auditResult: null,
    auditWaiver: null,
  });
}

function auditPayload(id: string): string {
  if (id === 'WL-INTAKE') {
    return JSON.stringify({
      success: true,
      workItemId: id,
      audit: {
        workItemId: id,
        readyToClose: false,
        auditedAt: '2026-11-22T12:00:00.000Z',
        summary: 'not ready to close',
        rawOutput: JSON.stringify({ generatedAt: '2026-11-22T11:00:00.000Z' }),
        author: 'audit',
        fingerprint: 'fp-1',
      },
    });
  }
  return JSON.stringify({ success: true, workItemId: id, audit: null });
}

function depPayload(id: string): string {
  if (id === 'WL-INTAKE') {
    return JSON.stringify({
      success: true,
      inbound: [{ id: 'WL-INBOUND', status: 'open', direction: 'depended-on-by' }],
      outbound: [
        { id: 'WL-BLOCKER-OPEN', status: 'open', direction: 'depends-on', title: 'Open' },
        { id: 'WL-BLOCKER-UNRESOLVED', direction: 'depends-on', title: 'Unknown' },
        // A defensive pin: an inbound-looking row in the outbound array is dropped.
        { id: 'WL-INBOUND', status: 'open', direction: 'depended-on-by' },
      ],
    });
  }
  return JSON.stringify({ success: true, inbound: [], outbound: [] });
}

// ── Parsers ───────────────────────────────────────────────────────────

describe('parseFlaggedPrepItems', () => {
  it('keeps only prep-stage producer-review-flagged rows', () => {
    const items = parseFlaggedPrepItems(LIST_PAYLOAD);
    expect(items?.map((item) => item.id)).toEqual(['WL-INTAKE', 'WL-IDEA']);
    expect(items?.every((item) => item.needsProducerReview !== false)).toBe(true);
    for (const item of items ?? []) {
      expect(PREP_SUPPLY_STAGES as ReadonlyArray<string>).toContain(item.stage);
    }
  });

  it('follows the imported PREP_SUPPLY_STAGES constant rather than a local list', () => {
    const payload = JSON.stringify({
      workItems: PREP_SUPPLY_STAGES.map((stage, index) => ({
        ...FLAGGED_INTAKE,
        id: `WL-STAGE-${index}`,
        stage,
      })),
    });
    expect(parseFlaggedPrepItems(payload)?.map((item) => item.stage)).toEqual([
      ...PREP_SUPPLY_STAGES,
    ]);
  });

  it('keeps the fields the rule and the gate predicates read', () => {
    const [intake] = parseFlaggedPrepItems(LIST_PAYLOAD) ?? [];
    expect(intake).toEqual({
      id: 'WL-INTAKE',
      title: 'Intake-ready item',
      status: 'open',
      stage: 'intake_complete',
      description: FLAGGED_INTAKE.description,
      assignee: 'Map',
      startOn: FLAGGED_INTAKE.startOn,
      createdAt: FLAGGED_INTAKE.createdAt,
      updatedAt: FLAGGED_INTAKE.updatedAt,
      needsProducerReview: true,
    });
    expect(intake).not.toHaveProperty('priority');
  });

  it('fails closed on malformed or shapeless output, and reads an empty list as empty', () => {
    expect(parseFlaggedPrepItems('not json')).toBeNull();
    expect(parseFlaggedPrepItems('[]')).toBeNull();
    expect(parseFlaggedPrepItems('{"success":true}')).toBeNull();
    expect(parseFlaggedPrepItems('{"workItems":"nope"}')).toBeNull();
    expect(parseFlaggedPrepItems('{"success":true,"workItems":[]}')).toEqual([]);
  });
});

describe('parseShowComments', () => {
  it('maps comments[] onto ProducerReviewComment and drops unknown fields', () => {
    const comments = parseShowComments(showPayload('WL-INTAKE'));
    expect(comments).toEqual([
      {
        id: 'WL-C1',
        author: 'intake',
        comment: 'Question: which root should this target?',
        createdAt: '2026-11-21T00:00:00.000Z',
      },
      {
        id: 'WL-C2',
        author: 'producer',
        comment: 'Answer: ContextHub.',
        createdAt: '2026-11-22T00:00:00.000Z',
      },
    ]);
  });

  it('reads an item with no comments as an empty list', () => {
    expect(parseShowComments(showPayload('WL-IDEA'))).toEqual([]);
  });

  it('fails closed on malformed payloads and on a comment without an id', () => {
    expect(parseShowComments('not json')).toBeNull();
    expect(parseShowComments('[]')).toBeNull();
    expect(parseShowComments('{"workItem":{}}')).toBeNull();
    expect(
      parseShowComments(
        JSON.stringify({ workItem: {}, comments: [{ comment: 'no id', createdAt: 'x' }] }),
      ),
    ).toBeNull();
  });
});

describe('parseAuditRecord', () => {
  it('maps a stored record onto ProducerReviewAuditRecord', () => {
    expect(parseAuditRecord(auditPayload('WL-INTAKE'))).toEqual({
      ok: true,
      audit: {
        readyToClose: false,
        generatedAt: '2026-11-22T11:00:00.000Z',
        auditedAt: '2026-11-22T12:00:00.000Z',
      },
    });
  });

  it('maps `audit: null` to "no stored record", never an error', () => {
    expect(parseAuditRecord(auditPayload('WL-IDEA'))).toEqual({ ok: true, audit: null });
  });

  it('leaves generatedAt null when the raw output carries none', () => {
    const payload = JSON.stringify({
      success: true,
      workItemId: 'WL-X',
      audit: { readyToClose: true, auditedAt: '2026-11-22T12:00:00.000Z', rawOutput: null },
    });
    expect(parseAuditRecord(payload).audit).toEqual({
      readyToClose: true,
      generatedAt: null,
      auditedAt: '2026-11-22T12:00:00.000Z',
    });
  });

  it('fails closed on malformed payloads and payloads without an audit key', () => {
    expect(parseAuditRecord('not json')).toEqual({ ok: false, audit: null });
    expect(parseAuditRecord('[]')).toEqual({ ok: false, audit: null });
    expect(parseAuditRecord('{"success":false}')).toEqual({ ok: false, audit: null });
  });
});

describe('parseOutboundBlockers', () => {
  it('keeps only outbound depends-on edges, inbound edges never survive', () => {
    expect(parseOutboundBlockers(depPayload('WL-INTAKE'))).toEqual([
      { id: 'WL-BLOCKER-OPEN', status: 'open' },
      { id: 'WL-BLOCKER-UNRESOLVED', status: '' },
    ]);
  });

  it('fails closed on malformed output', () => {
    expect(parseOutboundBlockers('not json')).toBeNull();
    expect(parseOutboundBlockers('{"inbound":[]}')).toBeNull();
  });
});

// ── The seam ──────────────────────────────────────────────────────────

describe('createProvenanceAuditDeps().readRoot', () => {
  it('reads the flagged prep set with the documented flags, scoped per root', async () => {
    const { exec, calls } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    await deps.readRoot(ROOT);

    const listCall = calls.find((call) => subcommandOf(call.args) === 'list');
    expect(listCall?.file).toBe('wl');
    expect(listCall?.args).toEqual([
      '--worklog-dir',
      join(ROOT, '.worklog'),
      'list',
      '--json',
      ...PROVENANCE_AUDIT_READ_FLAGS,
    ]);
    expect(PROVENANCE_AUDIT_READ_FLAGS).toEqual([
      '--needs-producer-review',
      '--include-not-started',
    ]);
  });

  it('returns the flagged items with their comments, audit record and blockers', async () => {
    const { exec } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(
        async (_root: string, ids: readonly string[]): Promise<Map<string, DependencyTargetRef[]>> => {
          expect(ids).toEqual(['WL-INTAKE', 'WL-IDEA']);
          return new Map([
            ['WL-INTAKE', [{ id: 'WL-BLOCKER-OPEN', status: 'open', title: 'Open' }]],
          ]);
        },
      ),
    });

    const read = await deps.readRoot(ROOT);
    expect(read.items.map((entry) => entry.item.id)).toEqual(['WL-INTAKE', 'WL-IDEA']);
    expect(read.items[0].comments.map((comment) => comment.id)).toEqual(['WL-C1', 'WL-C2']);
    expect(read.items[0].audit).toEqual({
      readyToClose: false,
      generatedAt: '2026-11-22T11:00:00.000Z',
      auditedAt: '2026-11-22T12:00:00.000Z',
    });
    expect(read.items[0].blockers).toEqual([{ id: 'WL-BLOCKER-OPEN', status: 'open' }]);
    expect(read.items[1].comments).toEqual([]);
    expect(read.items[1].audit).toBeNull();
    expect(read.items[1].blockers).toEqual([]);
  });

  it('reads per-item comments and the stored audit only for the flagged set', async () => {
    const { exec, calls } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    await deps.readRoot(ROOT);

    const readIds = (subcommand: string) =>
      calls
        .filter((call) => subcommandOf(call.args) === subcommand)
        .map((call) => idOf(subcommand, call.args));
    expect(readIds('show')).toEqual(['WL-INTAKE', 'WL-IDEA']);
    expect(readIds('audit-show')).toEqual(['WL-INTAKE', 'WL-IDEA']);
    // No fan-out: no per-item read for a non-flagged or non-prep id.
    expect(readIds('show')).not.toContain('WL-UNFLAGGED');
    expect(readIds('show')).not.toContain('WL-PLANNED');
    const showCall = calls.find((call) => idOf('show', call.args) === 'WL-INTAKE');
    expect(showCall?.args).toEqual([
      '--worklog-dir',
      join(ROOT, '.worklog'),
      'show',
      'WL-INTAKE',
      '--json',
    ]);
    const auditCall = calls.find((call) => idOf('audit-show', call.args) === 'WL-INTAKE');
    expect(auditCall?.args).toEqual([
      '--worklog-dir',
      join(ROOT, '.worklog'),
      'audit-show',
      'WL-INTAKE',
      '--json',
    ]);
  });

  it('reads the rolling dispatch log through the injected seam', async () => {
    const { exec } = makeExec(readRouter());
    const readLogEntries = vi.fn(async () => [
      {
        itemId: 'WL-INTAKE',
        kind: 'plan' as const,
        stage: 'intake_complete',
        dispatchedAt: '2026-11-20T00:00:00.000Z',
      },
    ]);
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries,
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    const read = await deps.readRoot(ROOT);
    expect(readLogEntries).toHaveBeenCalledWith(ROOT);
    expect(read.logEntries).toHaveLength(1);
  });

  it('prefers the batched in-process dependency read over per-item spawns', async () => {
    const { exec, calls } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    await deps.readRoot(ROOT);
    expect(calls.some((call) => subcommandOf(call.args) === 'dep')).toBe(false);
  });

  it('falls back to `wl dep list <id> --json` and keeps outbound edges only', async () => {
    const { exec, calls } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => undefined),
    });
    const read = await deps.readRoot(ROOT);

    expect(read.items[0].blockers).toEqual([
      { id: 'WL-BLOCKER-OPEN', status: 'open' },
      { id: 'WL-BLOCKER-UNRESOLVED', status: '' },
    ]);
    expect(read.items[1].blockers).toEqual([]);
    const depCalls = calls.filter((call) => subcommandOf(call.args) === 'dep');
    expect(depCalls.map((call) => idOf('dep', call.args))).toEqual(['WL-INTAKE', 'WL-IDEA']);
    expect(depCalls[0].args).toEqual([
      '--worklog-dir',
      join(ROOT, '.worklog'),
      'dep',
      'list',
      'WL-INTAKE',
      '--json',
    ]);
  });

  it('skips the dependency read when nothing is flagged', async () => {
    const { exec } = makeExec(readRouter({ list: '{"success":true,"workItems":[]}' }));
    const readDependencyTargets = vi.fn(async () => new Map());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets,
    });
    const read = await deps.readRoot(ROOT);
    expect(read.items).toEqual([]);
    expect(readDependencyTargets).not.toHaveBeenCalled();
  });

  it.each([
    ['wl list', { list: 'not json' }, /unparseable wl list --json output for \/home\/x\/projects\/ContextHub/],
    ['wl show', { show: 'not json' }, /unparseable wl show --json output for \/home\/x\/projects\/ContextHub \(item WL-INTAKE\)/],
    ['wl audit-show', { 'audit-show': 'not json' }, /unparseable wl audit-show --json output for \/home\/x\/projects\/ContextHub \(item WL-INTAKE\)/],
  ])('fails closed and names the root on unparseable %s output', async (_label, overrides, pattern) => {
    const { exec } = makeExec(readRouter(overrides));
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    await expect(deps.readRoot(ROOT)).rejects.toThrow(pattern);
  });

  it('fails closed and names the root and item on unparseable dep list output', async () => {
    const { exec } = makeExec(readRouter({ dep: 'not json' }));
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => undefined),
    });
    await expect(deps.readRoot(ROOT)).rejects.toThrow(
      /unparseable wl dep list output for \/home\/x\/projects\/ContextHub \(item WL-INTAKE\)/,
    );
  });
});

describe('createProvenanceAuditDeps().readRoots', () => {
  it('surfaces a broken root as that root\'s error while the other roots still read', async () => {
    const { exec } = makeExec((call) =>
      call.subcommand === 'list' && call.args.includes('/home/x/projects/Broken/.worklog')
        ? 'not json'
        : readRouter()(call),
    );
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });

    const results = await deps.readRoots([
      '/home/x/projects/ContextHub',
      '/home/x/projects/Broken',
    ]);
    expect(results.map((result) => result.root)).toEqual([
      '/home/x/projects/Broken',
      '/home/x/projects/ContextHub',
    ]);
    const byRoot = new Map(results.map((result) => [result.root, result]));
    const healthy = byRoot.get('/home/x/projects/ContextHub');
    expect(healthy?.read?.items.map((entry) => entry.item.id)).toEqual(['WL-INTAKE', 'WL-IDEA']);
    expect(healthy?.error).toBeUndefined();
    const broken = byRoot.get('/home/x/projects/Broken');
    expect(broken?.read).toBeUndefined();
    expect(broken?.error).toMatch(/unparseable wl list --json output/);
    expect(broken?.error).toContain('/home/x/projects/Broken');
  });

  it('dedupes roots and emits them sorted by path', async () => {
    const { exec } = makeExec(readRouter());
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: vi.fn(async () => []),
      readDependencyTargets: vi.fn(async () => new Map()),
    });
    const results = await deps.readRoots([
      '/home/x/projects/ContextHub',
      '/home/x/projects/Alpha',
      '/home/x/projects/ContextHub',
    ]);
    expect(results.map((result) => result.root)).toEqual([
      '/home/x/projects/Alpha',
      '/home/x/projects/ContextHub',
    ]);
  });
});

// ── Read-only regression ──────────────────────────────────────────────

/** `wl` subcommands the seam is allowed to issue: reads only. */
const READ_SUBCOMMANDS = new Set(['list', 'show', 'audit-show', 'dep']);

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

describe('read-only guarantee', () => {
  it('never calls a write surface and leaves the dispatch-log bytes unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'provenance-audit-source-'));
    tempRoots.push(root);
    await mkdir(join(root, '.worklog'), { recursive: true });
    const logPath = join(root, '.worklog', 'downtime-dispatches.log');
    const logBytes =
      '{"itemId":"WL-INTAKE","kind":"plan","stage":"intake_complete","dispatchedAt":"2026-11-20T00:00:00.000Z"}\n';
    await writeFile(logPath, logBytes, 'utf8');

    // Every non-read `wl` invocation is a write surface: it throws if reached.
    const { exec, calls } = makeExec((call) => {
      if (!READ_SUBCOMMANDS.has(call.subcommand)) {
        throw new Error(`write surface called: wl ${call.args.join(' ')}`);
      }
      return readRouter()(call);
    });

    const before = captureReadOnlyState({
      items: { list: LIST_PAYLOAD, show: showPayload('WL-INTAKE') },
      dispatchLog: await readFile(logPath, 'utf8'),
    });

    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: readDowntimeLogEntries,
      readDependencyTargets: vi.fn(async () => undefined),
    });
    const read = await deps.readRoot(root);
    expect(read.items.map((entry) => entry.item.id)).toEqual(['WL-INTAKE', 'WL-IDEA']);

    const after = captureReadOnlyState({
      items: { list: LIST_PAYLOAD, show: showPayload('WL-INTAKE') },
      dispatchLog: await readFile(logPath, 'utf8'),
    });
    expect(compareReadOnlyState(before, after)).toEqual({
      identical: true,
      itemsIdentical: true,
      dispatchLogIdentical: true,
    });
    // Every call is a read: no flag, assignee, comment or marker write exists.
    expect(calls.every((call) => READ_SUBCOMMANDS.has(subcommandOf(call.args)))).toBe(true);
  });
});
