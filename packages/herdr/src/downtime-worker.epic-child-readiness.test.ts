/**
 * packages/herdr/src/downtime-worker.epic-child-readiness.test.ts — the
 * downtime worker must never spend a dispatch slot on an epic whose every
 * child is blocked (WL-0MXHSMXF8006QFDL).
 *
 * Parent: WL-0MXHSMQH40011TG4 ("`wl next`: an epic with no startable child
 * must not be offered"). Cross-repo reference: Phonon `PH-0MXHS851J001QF4G`
 * (two sessions spawned on an epic with 6/6 blocked children; each loaded the
 * implement skill, drove 0 sessions and exited).
 *
 * ## What the shared side already does, and what the dispatcher sees
 *
 * The gate is derived at read time by the shared `wl next` pipeline: a held
 * epic is excluded from the default selection and named under `held_items`,
 * carrying `child_readiness` when a caller deliberately inspects it
 * (`--include-blocked`). The Herdr worklist browse feed deliberately includes
 * blocked work, so the dispatch head (`getHerdrListHead` → `fetchNextItems`)
 * STILL lists the held epic — with its `child_readiness` evidence attached.
 * The dispatcher therefore has to refuse it itself; that refusal is the
 * evidence-gated dispatch filter pinned here.
 *
 * Fixtures:
 *  AC1 — the production head read carries the evidence; a held epic is not
 *        dispatched while the next head candidate still is; the literal
 *        "`wl next` output with the epic excluded" shape is also covered.
 *  AC2 — once a child is startable the CLI stops attaching the evidence and
 *        the SAME epic is dispatched again (derived hold, no status write).
 *  AC3 — the dispatcher's parsers tolerate the new evidence keys: the
 *        candidate list is unchanged by `child_readiness` / `held_items`.
 *
 * The EdgeCache no-N+1 spy (AC4) lives beside the gate it measures, in
 * `tests/next-epic-child-readiness.test.ts`.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  computeMostImportantItem,
  dispatchDowntimeWork,
  type DowntimeHerdrItem,
} from './downtime-worker.js';
import { classifyItemForDispatchDetail } from './downtime-worker.gates.js';
import { makeDeps } from './downtime-worker.fixtures.js';
import {
  parseImplementCandidatesOutput,
  parseNextCandidatesOutput,
} from './downtime-worker.parsers.js';
import {
  clearFetchMemo,
  fetchNextItems,
  resetExecFileAsync,
  resetWorklogDir,
  setExecFileAsync,
} from './fetcher.js';

// ── Fixtures ──────────────────────────────────────────────────────────

/** The CLI's derived child-readiness evidence for a held epic. */
const heldEvidence = (epicId: string, childIds: string[], blockerId: string) => ({
  id: epicId,
  holding_children: childIds.map((id) => ({ id, status: 'blocked', blockers: [blockerId] })),
});

/** A dispatchable epic (populated risk/effort at `plan_complete` → implement). */
const epicHeadItem = (overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem => ({
  id: 'WL-EPIC',
  title: 'Held epic',
  status: 'open',
  stage: 'plan_complete',
  priority: 'medium',
  risk: 'Low',
  effort: 'S',
  sortIndex: 10,
  ...overrides,
});

/** A held epic: every non-closed child is blocked on the same prerequisite. */
const heldEpic = (overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem =>
  epicHeadItem({
    childReadiness: heldEvidence('WL-EPIC', ['WL-C1', 'WL-C2'], 'WL-PREREQ'),
    ...overrides,
  });

/** A genuinely dispatchable non-critical head item. */
const dispatchableLeaf = (id: string, overrides: Partial<DowntimeHerdrItem> = {}): DowntimeHerdrItem => ({
  id,
  title: `Dispatchable ${id}`,
  status: 'open',
  stage: 'plan_complete',
  priority: 'high',
  risk: 'Low',
  effort: 'S',
  sortIndex: 900,
  ...overrides,
});

/** The claim ids the dispatcher actually attempted, in order. */
const claimedIds = (claimItem: unknown): unknown[] =>
  (claimItem as { mock: { calls: unknown[][] } }).mock.calls.map((call) => call[0]);

// ── AC1 — a held epic is never dispatched ─────────────────────────────

describe('held epic: the production head read carries the derived hold (WL-0MXHSMXF8006QFDL AC1)', () => {
  beforeEach(() => {
    clearFetchMemo();
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    clearFetchMemo();
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('fetchNextItems attaches the browse entry’s child_readiness to the head item', async () => {
    const epic = {
      id: 'WL-EPIC',
      title: 'Held epic',
      status: 'open',
      stage: 'plan_complete',
      priority: 'medium',
      risk: 'Low',
      effort: 'S',
      sortIndex: 10,
    };
    const leaf = {
      id: 'WL-LEAF',
      title: 'Dispatchable leaf',
      status: 'open',
      stage: 'plan_complete',
      priority: 'high',
      risk: 'Low',
      effort: 'S',
      sortIndex: 900,
    };
    const spawns: string[] = [];
    setExecFileAsync((async (_binary: string, args: string[]) => {
      spawns.push(args.join(' '));
      if (!args.includes('worklist')) {
        throw new Error(`unexpected wl spawn: ${args.join(' ')}`);
      }
      // The production shape: the browse ENTRY carries `child_readiness`
      // beside its `workItem` (see `wl worklist --json`).
      return {
        stdout: JSON.stringify({
          success: true,
          requestedCount: 20,
          subsets: {
            browse: [
              {
                workItem: epic,
                reason: 'Next open item by sort_index',
                child_readiness: heldEvidence('WL-EPIC', ['WL-C1', 'WL-C2'], 'WL-PREREQ'),
              },
              { workItem: leaf, reason: 'Next open item by sort_index' },
            ],
            critical: [],
            reviewQueue: [],
            inProgressRoots: [],
            blockedRoots: [],
          },
        }),
        stderr: '',
      };
    }) as never);

    const head = await fetchNextItems(20);

    // Display is unchanged: the epic is still in the head (the worklist feed
    // deliberately includes blocked work). The head is regrouped, so assert
    // membership rather than a brittle order …
    expect([...head.map((item) => item.id)].sort()).toEqual(['WL-EPIC', 'WL-LEAF']);
    // … and the evidence the dispatch gate needs survives the read.
    expect(head.find((item) => item.id === 'WL-EPIC')?.childReadiness).toEqual(
      heldEvidence('WL-EPIC', ['WL-C1', 'WL-C2'], 'WL-PREREQ'),
    );
    expect(head.find((item) => item.id === 'WL-LEAF')?.childReadiness).toBeUndefined();
    // One consolidated read, no per-item repair spawn.
    expect(spawns).toHaveLength(1);
  });

  it('skips a head candidate carrying the hold and dispatches the next one', async () => {
    const getHerdrListHead = vi
      .fn()
      .mockResolvedValue({ ok: true, items: [heldEpic(), dispatchableLeaf('WL-LEAF')] });
    const deps = makeDeps({ getHerdrListHead });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 20,
    });

    // The held epic is refused; the scan steps to the next candidate instead
    // of ending the tick (prep work ranked behind a hold still dispatches).
    expect(outcome.dispatched).toBe(true);
    expect(outcome.candidate?.id).toBe('WL-LEAF');
    expect(claimedIds(deps.claimItem)).toEqual(['WL-LEAF']);
    expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
  });

  it('reports the neutral child-readiness hold when the head holds nothing else', async () => {
    const getHerdrListHead = vi.fn().mockResolvedValue({ ok: true, items: [heldEpic()] });
    const deps = makeDeps({ getHerdrListHead });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 20,
    });

    // A hold is not an empty backlog: never 'no-candidate' (which arms the
    // no-candidate cooldown for a backlog that still has parked work).
    expect(outcome).toMatchObject({ dispatched: false, reason: 'child-readiness-hold' });
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('does not offer a held epic in the coordination offer computation', async () => {
    const getHerdrListHead = vi
      .fn()
      .mockResolvedValue({ ok: true, items: [heldEpic(), dispatchableLeaf('WL-LEAF')] });
    const deps = makeDeps({ getHerdrListHead });

    const result = await computeMostImportantItem(deps, '/repo', Date.now(), 20);

    expect(result.ok).toBe(true);
    expect(result).toMatchObject({ candidate: { id: 'WL-LEAF' } });
  });

  it('dispatches nothing when the default `wl next` read excludes the held epic', async () => {
    // The literal AC1 shape: the real default selection omits the epic and
    // names it under `held_items`, so the parsed candidate list never
    // contains it.
    // `wl next -n N --json` emits the same entry list under BOTH keys.
    const entry = {
      workItem: {
        id: 'WL-LEAF',
        title: 'Dispatchable leaf',
        status: 'open',
        stage: 'plan_complete',
        priority: 'high',
        risk: 'Low',
        effort: 'S',
        sortIndex: 900,
      },
      reason: 'Next open item by sort_index',
    };
    const payload = {
      success: true,
      results: [entry],
      workItems: [entry],
      held_items: [heldEvidence('WL-EPIC', ['WL-C1', 'WL-C2'], 'WL-PREREQ')],
    };
    const candidates = parseNextCandidatesOutput(JSON.stringify(payload), 'plan_complete');
    expect(candidates?.map((candidate) => candidate.id)).toEqual(['WL-LEAF']);

    const head = (candidates ?? []).map((candidate) => ({
      id: candidate.id,
      title: candidate.title,
      status: candidate.status,
      stage: candidate.stage,
      priority: candidate.priority,
      sortIndex: candidate.sortIndex,
    }));
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: head }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 20,
    });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.candidate?.id).toBe('WL-LEAF');
    expect(claimedIds(deps.claimItem)).not.toContain('WL-EPIC');
  });
});

// ── AC2 — a startable child releases the hold ─────────────────────────

describe('held epic: a startable child releases the derived hold (WL-0MXHSMXF8006QFDL AC2)', () => {
  it('dispatches the SAME epic once the CLI no longer attaches child_readiness', async () => {
    // Same epic, same stage/priority; only the derived evidence differs —
    // exactly what the CLI emits before and after one child becomes startable.
    const heldDeps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [heldEpic()] }),
    });
    const heldOutcome = await dispatchDowntimeWork(heldDeps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 20,
    });
    expect(heldOutcome.dispatched).toBe(false);
    expect(heldDeps.claimItem).not.toHaveBeenCalled();

    const releasedDeps = makeDeps({
      // A startable child ⇒ the shared pipeline attaches no hold at all.
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [epicHeadItem()] }),
    });
    const releasedOutcome = await dispatchDowntimeWork(releasedDeps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 20,
    });

    expect(releasedOutcome.dispatched).toBe(true);
    expect(releasedOutcome.kind).toBe('implement');
    expect(releasedOutcome.candidate?.id).toBe('WL-EPIC');
    expect(claimedIds(releasedDeps.claimItem)).toEqual(['WL-EPIC']);
  });
});

// ── AC3 — the parsers tolerate the new evidence keys ──────────────────

describe('held epic: parsers tolerate the child-readiness evidence keys (WL-0MXHSMXF8006QFDL AC3)', () => {
  const withoutEvidenceEntries = [
    {
      workItem: {
        id: 'WL-EPIC',
        title: 'Held epic',
        status: 'open',
        stage: 'plan_complete',
        priority: 'medium',
        risk: 'Low',
        effort: 'S',
        sortIndex: 10,
      },
      reason: 'Next open item by sort_index',
    },
    {
      workItem: {
        id: 'WL-LEAF',
        title: 'Dispatchable leaf',
        status: 'open',
        stage: 'plan_complete',
        priority: 'high',
        risk: 'Low',
        effort: 'S',
        sortIndex: 900,
      },
      reason: 'Next open item by sort_index',
    },
  ];
  const evidence = heldEvidence('WL-EPIC', ['WL-C1', 'WL-C2'], 'WL-PREREQ');
  const withEvidenceOnFirst = (withHold: boolean) =>
    withoutEvidenceEntries.map((entry, index) =>
      withHold && index === 0 ? { ...entry, child_readiness: evidence } : entry,
    );

  it('parseNextCandidatesOutput yields the same candidates with or without the evidence', () => {
    // The CLI emits the same entry list under BOTH `results` and `workItems`.
    const payload = (withHold: boolean) => {
      const entries = withEvidenceOnFirst(withHold);
      return {
        success: true,
        results: entries,
        workItems: entries,
        ...(withHold ? { held_items: [evidence] } : {}),
      };
    };

    const plain = parseNextCandidatesOutput(JSON.stringify(payload(false)), 'plan_complete');
    const withKeys = parseNextCandidatesOutput(JSON.stringify(payload(true)), 'plan_complete');

    expect(withKeys).toEqual(plain);
    expect(withKeys?.map((candidate) => candidate.id)).toEqual(['WL-EPIC', 'WL-LEAF']);
  });

  it('parseImplementCandidatesOutput also ignores the evidence on a `workItems` entry', () => {
    const payload = (withHold: boolean) => ({
      success: true,
      workItems: withEvidenceOnFirst(withHold),
    });

    const plain = parseImplementCandidatesOutput(JSON.stringify(payload(false)));
    const withKeys = parseImplementCandidatesOutput(JSON.stringify(payload(true)));

    expect(withKeys).toEqual(plain);
    expect(withKeys?.map((candidate) => candidate.id)).toEqual(['WL-EPIC', 'WL-LEAF']);
  });
});

// ── The gate itself ───────────────────────────────────────────────────

describe('held epic: the classifier names the derived hold (WL-0MXHSMXF8006QFDL)', () => {
  it('refuses an evidence-bearing epic with the children-held gate', () => {
    const detail = classifyItemForDispatchDetail(heldEpic(), Date.now());

    expect(detail.kind).toBeNull();
    expect(detail.gate).toBe('children-held');
  });

  it('leaves the same epic dispatchable when the evidence is absent', () => {
    expect(classifyItemForDispatchDetail(epicHeadItem(), Date.now()).kind).toBe('implement');
  });
});
