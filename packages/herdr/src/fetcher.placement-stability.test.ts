/**
 * packages/herdr/src/fetcher.placement-stability.test.ts — the default-view
 * refresh keeps every item in place across ticks (WL-0MXHUOV2K0018RZI).
 *
 * `regroupWorkItems` is content-deterministic (WL-0MVVLBTTP003Y4XO) but its
 * result still depended on WHICH items the refresh selected: the `wl next`
 * browse window rotates with score/`updatedAt` churn, items enter and leave
 * `In Review`, blocker pins appear and disappear. Every such change shifted
 * greedy first-fit packing and renumbered the band sections, so the operator
 * watching the pane lost their place.
 *
 * These specs drive the REAL pipeline twice through the consolidated bundle
 * path (`fetchNextItems` → `mergeMandatoryAndSelect` → regroup) and assert
 * that a second refresh over the same data is byte-identical, and that set
 * churn moves only the items it genuinely affects.
 *
 * Run: npx vitest run packages/herdr/src/fetcher.placement-stability.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  clearFetchMemo,
  fetchNextItems,
  resetExecFileAsync,
  resetWorklogDir,
  setExecFileAsync,
  setWorklogDir,
  type WorkItem,
} from './fetcher.js';
import { clearPriorPlacements } from './grouping.placement-store.js';

const now = '2026-10-27T10:00:00.000Z';

function item(id: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    title: `Item ${id}`,
    status: 'open',
    priority: 'medium',
    stage: 'idea',
    parentId: null,
    description: `**Key Files:**\n- \`src/${id.toLowerCase()}.ts\``,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function entry(workItem: Record<string, unknown>): Record<string, unknown> {
  return { workItem, reason: 'selected' };
}

/**
 * Install a mock `wl` whose `worklist` read returns `browse` as the browse
 * feed (the mandatory subsets stay empty, so nothing is pinned/substituted and
 * the browse window alone composes the selected set).
 */
function mockWorklist(browse: Array<Record<string, unknown>>): void {
  setExecFileAsync((async (_binary: string, args: string[]) => {
    if (args.includes('worklist')) {
      return {
        stdout: JSON.stringify({
          success: true,
          worklogDir: '/tmp/worklog/.worklog',
          requestedCount: 20,
          subsets: {
            critical: [],
            reviewQueue: [],
            inProgressRoots: [],
            blockedRoots: [],
            browse: browse.map((workItem) => entry(workItem)),
          },
        }),
        stderr: '',
      };
    }
    // Anything else (ancestor `wl show` fallbacks) fails open.
    throw new Error(`unexpected wl invocation: ${args.join(' ')}`);
  }) as never);
}

/** `id|group|groupLabel` for every rendered row, in render order. */
function render(items: WorkItem[]): string[] {
  return items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`);
}

/** One refresh of the default view over the given browse window. */
async function refresh(browse: Array<Record<string, unknown>>): Promise<string[]> {
  mockWorklist(browse);
  clearFetchMemo();
  return render(await fetchNextItems(20));
}

describe('default-view refresh — sticky placement across ticks (WL-0MXHUOV2K0018RZI)', () => {
  beforeEach(() => {
    clearPriorPlacements();
    resetWorklogDir();
    // A distinct worklog root per spec: the placement store is process-global.
    setWorklogDir('/tmp/wl-placement-stability/.worklog');
  });

  afterEach(() => {
    clearPriorPlacements();
    resetExecFileAsync();
    resetWorklogDir();
  });

  const stable = (): Array<Record<string, unknown>> => [
    item('P-HIGH-PLAN', { stage: 'plan_complete', priority: 'high' }),
    item('P-HIGH-OTHER', { stage: 'plan_complete', priority: 'high' }),
    item('P-MED-PLAN', { stage: 'plan_complete', priority: 'medium' }),
    // Shares a Key File with P-MED-PLAN, so the medium band really has two
    // groups and a re-placement is visible.
    item('P-MED-PLAN-2', {
      stage: 'plan_complete',
      priority: 'medium',
      description: '**Key Files:**\n- `src/p-med-plan.ts`',
    }),
    item('P-MED-IDEA', { priority: 'medium' }),
    item('P-REVIEW', { stage: 'in_review', status: 'completed', priority: 'high' }),
  ];

  it('AC1: two consecutive refreshes over the same data render an identical list', async () => {
    const first = await refresh(stable());
    // `updatedAt` churn between the two ticks (comments/audits landing) must
    // not move anything.
    const churned = stable().map((workItem, index) => ({
      ...workItem,
      updatedAt: `2026-11-0${index + 1}T00:00:00.000Z`,
    }));
    const second = await refresh(churned);

    expect(second).toEqual(first);
  });

  it('AC3: set churn (an unrelated item entering/leaving the browse window) moves nobody else', async () => {
    const first = await refresh(stable());

    // A newly visible item that shares no Key Files with any group.
    const withExtra = await refresh([
      ...stable(),
      item('P-NEWCOMER', { stage: 'plan_complete', priority: 'high' }),
    ]);
    for (const row of first) {
      expect(withExtra, 'an unrelated addition must not move an existing row').toContain(row);
    }

    // …and it leaving again restores exactly the original render.
    const backAgain = await refresh(stable());
    expect(backAgain).toEqual(first);
  });

  it('AC2: an item re-places only when its own Key Files list changes', async () => {
    const first = await refresh(stable());

    // P-MED-PLAN stops touching `src/p-med-plan.ts`, so it is no longer in
    // conflict with P-MED-PLAN-2 and may join its group.
    const moved = stable().map((workItem) =>
      workItem.id === 'P-MED-PLAN'
        ? { ...workItem, description: '**Key Files:**\n- `src/p-med-other.ts`' }
        : workItem,
    );
    const afterMove = await refresh(moved);

    // Every unchanged row keeps its exact group and label…
    for (const row of first) {
      if (row.startsWith('P-MED-PLAN|')) continue;
      expect(afterMove, 'an unaffected row must keep its exact group and label').toContain(row);
    }
    // …and the changed item moved, into the group it now belongs to.
    const placementOf = (rows: string[], id: string): string =>
      rows.find((row) => row.startsWith(`${id}|`))!.split('|').slice(1).join('|');
    expect(placementOf(afterMove, 'P-MED-PLAN')).not.toBe(placementOf(first, 'P-MED-PLAN'));
    expect(placementOf(afterMove, 'P-MED-PLAN')).toBe(placementOf(afterMove, 'P-MED-PLAN-2'));
  });

  it('a root change re-derives placement (no cross-root inheritance)', async () => {
    const first = await refresh(stable());

    // A different worklog root starts cold: the very first render there is the
    // set-derived grouping, and it must not inherit the other root's numbers.
    setWorklogDir('/tmp/wl-placement-stability-other/.worklog');
    const other = await refresh(stable());

    // Same fixture → same computed placement, because the cold render derives
    // it from content exactly as the first root's cold render did.
    expect(other).toEqual(first);
  });
});
