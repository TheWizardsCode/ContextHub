/**
 * Unit tests for packages/herdr/src/grouping.ts — the duplicated grouping
 * algorithm applied to the merged (selected) worklist.
 *
 * The grouping algorithm is intentionally duplicated per TUI (decision Q2c
 * in WL-0MS8W5LTW006YZ4B) because Herdr has zero npm dependencies and cannot
 * import from src/commands/. This suite mirrors the core grouping-utility
 * tests plus the merged-list regression for the duplicate "In Review"
 * sections bug (WL-0MSAK8YLB0025EGW).
 *
 * Run: npx vitest run packages/herdr/src/grouping.test.ts
 */

import { describe, it, expect } from 'vitest';
import {
  assignItemGroups,
  regroupWorkItems,
  regroupWorkItemsWithPlacements,
  hashKeyFiles,
  sectionKeyFor,
  type Placement,
  compareGroupableItems,
  compareGroupingContentKey,
  groupItemsByFilePaths,
  extractFilePaths,
  inReviewBucket,
  compareInReviewItems,
  type GroupableItem,
} from './grouping.js';
import type { WorkItem } from './fetcher.js';
import { WorkItemListState } from './worklist.js';

/** Every ordering of `items` (all permutations) — used by the stability tests. */
function permutations<T>(items: T[]): T[][] {
  if (items.length <= 1) return [items.slice()];
  const result: T[][] = [];
  items.forEach((item, index) => {
    const rest = [...items.slice(0, index), ...items.slice(index + 1)];
    for (const tail of permutations(rest)) result.push([item, ...tail]);
  });
  return result;
}

/**
 * Build a minimal WorkItem.
 */
function makeItem(id: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return {
    id,
    title: `Item ${id}`,
    status: 'open',
    priority: 'medium',
    stage: 'idea',
    description: `**Key Files:**\n- \`src/${id.toLowerCase()}.ts\``,
    ...overrides,
  };
}

describe('grouping.ts — duplicated algorithm mirrors core spec', () => {
  // Red witness — priority-band section ordering (WL-0MWMQ6AV6007ZUNK). The
  // old stage-first order is replaced by critical → high → medium → low →
  // In Review; the assertions below throw against today's sources.
  it('produces the band-first group order: Critical → High → Medium → Low → In Review', () => {
    const items: GroupableItem[] = [
      { id: 'WL-C1', stage: 'plan_complete', filePaths: ['src/c.ts'], priority: 'critical' },
      { id: 'WL-P1', stage: 'plan_complete', filePaths: ['src/p1.ts'], priority: 'high' },
      { id: 'WL-I1', stage: 'intake_complete', filePaths: ['src/i1.ts'], priority: 'medium' },
      { id: 'WL-idea', stage: 'idea', filePaths: [], priority: 'low' },
      { id: 'WL-other', stage: 'custom', filePaths: [], priority: 'medium' },
      { id: 'WL-R1', stage: 'in_review', filePaths: [], priority: 'medium' },
    ];
    const groups = assignItemGroups(items, 3);
    const groupOf = (id: string): number => groups.get(id)!.group;
    expect(groups.get('WL-C1')!.groupLabel).toBe('Critical Group 1');
    expect(groups.get('WL-P1')!.groupLabel).toBe('High Group 1');
    expect(groups.get('WL-I1')!.groupLabel).toBe('Medium Group 1');
    expect(groups.get('WL-other')!.groupLabel).toBe('Medium Other');
    expect(groups.get('WL-idea')!.groupLabel).toBe('Low Idea');
    expect(groups.get('WL-R1')!.groupLabel).toBe('In Review');
    // Band order dominates stage: critical → high → medium → low → In Review.
    expect(groupOf('WL-C1'), 'critical band precedes the high band').toBeLessThan(groupOf('WL-P1'));
    expect(groupOf('WL-P1'), 'high band precedes the medium band').toBeLessThan(groupOf('WL-I1'));
    expect(groupOf('WL-I1'), 'medium band precedes the low band').toBeLessThan(groupOf('WL-idea'));
    expect(groupOf('WL-other'), 'the medium band precedes the low band').toBeLessThan(groupOf('WL-idea'));
    expect(groupOf('WL-idea'), 'low band precedes the pinned In Review section').toBeLessThan(groupOf('WL-R1'));
  });

  it('partitions critical items into Critical Group N by file-path conflicts', () => {
    const items: GroupableItem[] = [
      { id: 'WL-C1', stage: 'plan_complete', filePaths: ['src/foo.ts'], priority: 'critical' },
      { id: 'WL-C2', stage: 'plan_complete', filePaths: ['src/foo.ts'], priority: 'critical' },
      { id: 'WL-C3', stage: 'idea', filePaths: [], priority: 'critical' },
    ];
    const groups = assignItemGroups(items, 3);
    expect(groups.get('WL-C1')!.groupLabel).toBe('Critical Group 1');
    expect(groups.get('WL-C2')!.groupLabel).toBe('Critical Group 2');
    expect(groups.get('WL-C3')!.groupLabel).toBe('Critical Group 3');
    for (const [, assignment] of groups) {
      expect(assignment.groupLabel).not.toBe('Critical');
    }
  });

  it('sorts within a group by priority first, then stage sub-order (WL-0MVVLBTTP003Y4XO)', () => {
    // Priority became the primary key: every high item ranks ahead of every
    // medium item, which ranks ahead of every low item. The stage sub-order is
    // the secondary key (it decides ties inside a priority band).
    const items: GroupableItem[] = [
      { id: 'I-low', stage: 'intake_complete', filePaths: [], priority: 'low' },
      { id: 'P-med', stage: 'plan_complete', filePaths: [], priority: 'medium' },
      { id: 'I-high', stage: 'intake_complete', filePaths: [], priority: 'high' },
      { id: 'P-high', stage: 'plan_complete', filePaths: [], priority: 'high' },
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['P-high', 'I-high', 'P-med', 'I-low']);
  });

  it('never places canonical stages in a band "Other" group (plan_complete + intake_complete join a band Group N)', () => {
    const items: GroupableItem[] = [
      { id: 'WL-idea', stage: 'idea', filePaths: ['src/idea.ts'], priority: 'medium' },
      { id: 'WL-intake', stage: 'intake_complete', filePaths: ['src/intake.ts'], priority: 'medium' },
      { id: 'WL-plan', stage: 'plan_complete', filePaths: ['src/plan.ts'], priority: 'medium' },
      { id: 'WL-review', stage: 'in_review', filePaths: ['src/review.ts'], priority: 'medium' },
    ];
    const groups = assignItemGroups(items, 3);
    for (const [, assignment] of groups) {
      expect(assignment.groupLabel).not.toBe('Other');
    }
    // Unknown/custom stages still fall back to a band-prefixed "Other" group.
    const unknown = assignItemGroups([{ id: 'WL-x', stage: 'custom', filePaths: [], priority: 'medium' }], 3);
    expect(unknown.get('WL-x')!.groupLabel).toBe('Medium Other');
  });

  it('breaks a same-priority tie by stage sub-order (plan_complete before intake_complete)', () => {
    const items: GroupableItem[] = [
      { id: 'I-high', stage: 'intake_complete', filePaths: [], priority: 'high' },
      { id: 'P-high', stage: 'plan_complete', filePaths: [], priority: 'high' },
      { id: 'I-low', stage: 'intake_complete', filePaths: [], priority: 'low' },
      { id: 'P-low', stage: 'plan_complete', filePaths: [], priority: 'low' },
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['P-high', 'I-high', 'P-low', 'I-low']);
  });

  it('places actively-worked items (status in-progress) in a band Group N (WL-0MUY1CSQG007TCYX)', () => {
    const items: GroupableItem[] = [
      { id: 'WL-active', status: 'in-progress', stage: 'plan_complete', filePaths: ['src/active.ts'], priority: 'medium' },
      { id: 'WL-idea', stage: 'idea', filePaths: ['src/idea.ts'], priority: 'medium' },
    ];
    const groups = assignItemGroups(items, 3);
    expect(groups.get('WL-active')!.groupLabel).toBe('Medium Group 1');
    expect(groups.get('WL-idea')!.groupLabel).toBe('Medium Idea');
    expect(groups.get('WL-active')!.group).toBeLessThan(groups.get('WL-idea')!.group);
  });

  it('sorts actively-worked items before plan_complete and intake_complete within the same priority band', () => {
    const items: GroupableItem[] = [
      { id: 'WL-intake', stage: 'intake_complete', filePaths: [], priority: 'high' },
      { id: 'WL-plan', stage: 'plan_complete', filePaths: [], priority: 'high' },
      { id: 'WL-active', status: 'in-progress', stage: 'plan_complete', filePaths: [], priority: 'high' },
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    // Priority first (WL-0MVVLBTTP003Y4XO): inside the same priority band the
    // actively-worked sub-order still leads.
    expect(sorted.map(i => i.id)).toEqual(['WL-active', 'WL-plan', 'WL-intake']);
  });

  it('does not let the actively-worked sub-order outrank a higher priority (WL-0MVVLBTTP003Y4XO)', () => {
    const items: GroupableItem[] = [
      { id: 'WL-active-low', status: 'in-progress', stage: 'plan_complete', filePaths: [], priority: 'low' },
      { id: 'WL-plan-high', stage: 'plan_complete', filePaths: [], priority: 'high' },
      { id: 'WL-plan-med', stage: 'plan_complete', filePaths: [], priority: 'medium' },
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['WL-plan-high', 'WL-plan-med', 'WL-active-low']);
  });

  it('treats the removed in_progress stage as a band Other group (fail-soft legacy rows)', () => {
    const groups = assignItemGroups(
      [{ id: 'WL-legacy', stage: 'in_progress', filePaths: ['src/legacy.ts'], priority: 'medium' }],
      3,
    );
    expect(groups.get('WL-legacy')!.groupLabel).toBe('Medium Other');
  });
});

describe('grouping stability — content-deterministic grouping (WL-0MVVLBTTP003Y4XO)', () => {
  /**
   * A set whose greedy first-fit packing genuinely depends on the input order
   * when it is *not* canonicalised: with A→x, B→x+y, C→y, feeding A,B,C puts
   * A and C together in group 1, while feeding B,A,C puts A and C together in
   * group 2. Canonicalisation must erase that difference.
   */
  const conflictSet: GroupableItem[] = [
    { id: 'WL-A', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'medium' },
    { id: 'WL-B', stage: 'plan_complete', filePaths: ['src/x.ts', 'src/y.ts'], priority: 'medium' },
    { id: 'WL-C', stage: 'plan_complete', filePaths: ['src/y.ts'], priority: 'medium' },
  ];

  it('packs the same item set into the same groups for every input order', () => {
    const reference = groupItemsByFilePaths(conflictSet, 3);
    expect(reference.get('WL-A')).toBe(1);
    expect(reference.get('WL-B')).toBe(2);
    expect(reference.get('WL-C')).toBe(1);
    for (const permuted of permutations(conflictSet)) {
      expect(groupItemsByFilePaths(permuted, 3)).toEqual(reference);
    }
  });

  it('assignItemGroups assigns identical groups and labels for every input order', () => {
    const items: GroupableItem[] = [
      ...conflictSet,
      { id: 'WL-D', stage: 'intake_complete', filePaths: [], priority: 'high' },
      { id: 'WL-E', stage: 'idea', filePaths: ['src/z.ts'], priority: 'low' },
      { id: 'WL-F', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'critical' },
      { id: 'WL-G', stage: 'in_review', filePaths: [], priority: 'medium' },
    ];
    const reference = assignItemGroups(items, 3);
    for (const permuted of permutations(items)) {
      const got = assignItemGroups(permuted, 3);
      expect(got.size).toBe(reference.size);
      for (const [id, assignment] of reference) {
        expect(got.get(id)).toEqual(assignment);
      }
    }
  });

  it('never changes group membership when only updatedAt changes (comment/audit churn)', () => {
    const reference = assignItemGroups(conflictSet, 3);
    const churned = conflictSet.map((item, index) => ({
      ...item,
      // A stationary item can gain a comment or an audit result at any time.
      updatedAt: `2026-01-0${index + 1}T00:00:00.000Z`,
      auditedAt: index % 2 === 0 ? `2026-01-0${index + 1}T00:00:00.000Z` : null,
      auditResult: index % 2 === 0,
    }));
    expect(assignItemGroups(churned, 3)).toEqual(reference);
  });

  it('regroupWorkItems renders the same order for every input order and updatedAt set', () => {
    const merged: WorkItem[] = [
      makeItem('WL-NEXT-1', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-ACTIVE', { stage: 'plan_complete', priority: 'high', status: 'in-progress' }),
      makeItem('WL-NEXT-2', { stage: 'intake_complete', priority: 'low' }),
      makeItem('WL-REVIEW', { stage: 'in_review', priority: 'medium' }),
      makeItem('WL-IDEA', { stage: 'idea', priority: 'low' }),
    ];
    const render = (items: WorkItem[]): string[] =>
      regroupWorkItems(items, 3).map(i => `${i.id}|${i.group}|${i.groupLabel}`);
    const reference = render(merged);
    for (const permuted of permutations(merged)) {
      const churned = permuted.map((item, index) => ({
        ...item,
        updatedAt: `2026-02-1${index}T00:00:00.000Z`,
      }));
      expect(render(churned)).toEqual(reference);
    }
  });

  it('moves an item between groups only when a material input changes (key files)', () => {
    const before: GroupableItem[] = [
      { id: 'WL-A', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'medium' },
      { id: 'WL-B', stage: 'plan_complete', filePaths: ['src/y.ts'], priority: 'medium' },
    ];
    expect(assignItemGroups(before, 3).get('WL-B')!.groupLabel).toBe('Medium Group 1');
    const after = before.map(item =>
      item.id === 'WL-B' ? { ...item, filePaths: ['src/x.ts'] } : item,
    );
    expect(assignItemGroups(after, 3).get('WL-B')!.groupLabel).toBe('Medium Group 2');
  });

  it('moves an item into the Critical band when its priority becomes critical (material change)', () => {
    const before: GroupableItem[] = [
      { id: 'WL-A', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'high' },
    ];
    expect(assignItemGroups(before, 3).get('WL-A')!.groupLabel).toBe('High Group 1');
    const after = before.map(item => ({ ...item, priority: 'critical' }));
    expect(assignItemGroups(after, 3).get('WL-A')!.groupLabel).toBe('Critical Group 1');
  });

  it('compareGroupingContentKey is a pure function of priority, stage sub-order and id', () => {
    const base: GroupableItem = {
      id: 'WL-A',
      stage: 'plan_complete',
      filePaths: [],
      priority: 'high',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    // Same content, different timestamps → equal keys (timestamps are not an input).
    expect(compareGroupingContentKey(base, { ...base, updatedAt: '2030-01-01T00:00:00.000Z' })).toBe(0);
    // Priority dominates stage.
    expect(
      compareGroupingContentKey(
        { ...base, id: 'WL-Z', priority: 'high', stage: 'intake_complete' },
        { ...base, id: 'WL-A', priority: 'medium', stage: 'plan_complete' },
      ),
    ).toBeLessThan(0);
    // Stage sub-order breaks a same-priority tie.
    expect(
      compareGroupingContentKey(
        { ...base, id: 'WL-Z', stage: 'plan_complete' },
        { ...base, id: 'WL-A', stage: 'intake_complete' },
      ),
    ).toBeLessThan(0);
    // Id breaks a full tie.
    expect(
      compareGroupingContentKey({ ...base, id: 'WL-A' }, { ...base, id: 'WL-B' }),
    ).toBeLessThan(0);
  });
});

describe('regroupWorkItems — merged-list regression (WL-0MSAK8YLB0025EGW)', () => {
  it('assigns group metadata to every displayed item (mandatory wl list items included)', () => {
    // Simulated merged list: wl next items carry group metadata, mandatory
    // wl list items (critical + completed/in_review) do NOT.
    const merged: WorkItem[] = [
      // From wl next — already grouped by the CLI.
      makeItem('WL-NEXT-1', { stage: 'plan_complete', priority: 'high', group: 2, groupLabel: 'Group 1' }),
      makeItem('WL-NEXT-2', { stage: 'in_review', priority: 'medium', status: 'in-progress', group: 5, groupLabel: 'In Review' }),
      // From wl list (mandatory subset) — NO group metadata.
      makeItem('WL-LIST-CRIT', { stage: 'intake_complete', priority: 'critical' }),
      makeItem('WL-LIST-REV', { stage: 'in_review', priority: 'medium', status: 'completed' }),
    ];

    const regrouped = regroupWorkItems(merged, 3);

    // Every item receives a group assignment.
    for (const item of regrouped) {
      expect(item.group).toBeDefined();
      expect(item.groupLabel).toBeDefined();
    }

    // The merged mandatory in_review items (one non-completed from wl next,
    // one completed from wl list) land in the SAME "In Review" group.
    const inReviewItems = regrouped.filter(i => i.id === 'WL-NEXT-2' || i.id === 'WL-LIST-REV');
    expect(inReviewItems.every(i => i.groupLabel === 'In Review')).toBe(true);
    expect(inReviewItems[0].group).toBe(inReviewItems[1].group);
    // Exactly one distinct In Review group number exists.
    expect(new Set(regrouped.filter(i => i.groupLabel === 'In Review').map(i => i.group)).size).toBe(1);
  });

  it('regression: merged list renders exactly one In Review section, positioned after the last band', () => {
    const merged: WorkItem[] = [
      // wl next results (grouped) — including a non-completed in_review item
      // that previously fell into the "others" bucket while carrying its
      // "In Review" group label, producing a second In Review section.
      makeItem('WL-NEXT-PLAN', { stage: 'plan_complete', priority: 'high', group: 2, groupLabel: 'Group 1' }),
      makeItem('WL-NEXT-REVIEW', { stage: 'in_review', priority: 'medium', status: 'in-progress', group: 5, groupLabel: 'In Review' }),
      makeItem('WL-NEXT-OTHER', { stage: 'custom', priority: 'medium', group: 3, groupLabel: 'Other' }),
      // Mandatory wl list subsets (no group metadata).
      makeItem('WL-LIST-CRIT', { stage: 'plan_complete', priority: 'critical' }),
      makeItem('WL-LIST-REV', { stage: 'in_review', priority: 'medium', status: 'completed' }),
    ];

    const regrouped = regroupWorkItems(merged, 3);

    // Simulate the renderer: separator lines are emitted when the group
    // number changes between consecutive items.
    const renderedSections: string[] = [];
    let lastGroup: number | undefined;
    for (const item of regrouped) {
      if (item.group !== undefined) {
        if (lastGroup === undefined || item.group !== lastGroup) {
          renderedSections.push(item.groupLabel!);
        }
        lastGroup = item.group;
      }
    }

    // Exactly one "In Review" section.
    const inReviewCount = renderedSections.filter(s => s === 'In Review').length;
    expect(inReviewCount).toBe(1);
    // "In Review" is the LAST section (after Other).
    expect(renderedSections[renderedSections.length - 1]).toBe('In Review');
    const otherIndex = renderedSections.indexOf('Medium Other');
    expect(otherIndex).toBeGreaterThan(-1);
    expect(renderedSections.indexOf('In Review')).toBeGreaterThan(otherIndex);
    // No duplicate section headings at all.
    expect(new Set(renderedSections).size).toBe(renderedSections.length);
  });

  it('preserves every item across regroup (no filtering) — mandatory guarantee intact', () => {
    const merged: WorkItem[] = [
      makeItem('WL-A', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-B', { stage: 'in_review', priority: 'medium', status: 'completed' }),
      makeItem('WL-C', { stage: 'idea', priority: 'low' }),
    ];
    const regrouped = regroupWorkItems(merged, 3);
    expect(regrouped.map(i => i.id).sort()).toEqual(['WL-A', 'WL-B', 'WL-C']);
  });

  it('orders the regrouped list by group then within-group order', () => {
    const merged: WorkItem[] = [
      makeItem('WL-I-low', { stage: 'intake_complete', priority: 'low' }),
      makeItem('WL-P-med', { stage: 'plan_complete', priority: 'medium' }),
      makeItem('WL-idea', { stage: 'idea', priority: 'low' }),
      makeItem('WL-R', { stage: 'in_review', priority: 'medium' }),
    ];
    const regrouped = regroupWorkItems(merged, 3);
    // plan_complete before intake_complete inside Group 1; Idea; In Review last.
    const order = regrouped.map(i => i.id);
    expect(order.indexOf('WL-P-med')).toBeLessThan(order.indexOf('WL-I-low'));
    expect(order.indexOf('WL-I-low')).toBeLessThan(order.indexOf('WL-idea'));
    expect(order.indexOf('WL-idea')).toBeLessThan(order.indexOf('WL-R'));
  });

  it('treats status=in-progress as a band Group N and orders it by priority band (WL-0MUY1CSQG007TCYX, WL-0MVVLBTTP003Y4XO)', () => {
    const merged: WorkItem[] = [
      makeItem('WL-plan', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-active', { stage: 'plan_complete', priority: 'low', status: 'in-progress' }),
      makeItem('WL-idea', { stage: 'idea', priority: 'low' }),
    ];
    const regrouped = regroupWorkItems(merged, 3);
    expect(regrouped.find(i => i.id === 'WL-active')!.groupLabel).toBe('Low Group 1');
    expect(regrouped.find(i => i.id === 'WL-plan')!.groupLabel).toBe('High Group 1');
    // Priority is the primary within-group key, so the high plan item leads the
    // low actively-worked one; the actively-worked sub-order only decides ties.
    expect(regrouped[0].id).toBe('WL-plan');
  });

  it('orders a same-priority Group N by the actively-worked sub-order first', () => {
    const merged: WorkItem[] = [
      makeItem('WL-plan', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-active', { stage: 'plan_complete', priority: 'high', status: 'in-progress' }),
      makeItem('WL-idea', { stage: 'idea', priority: 'low' }),
    ];
    const regrouped = regroupWorkItems(merged, 3);
    expect(regrouped[0].id).toBe('WL-active');
    expect(regrouped[1].id).toBe('WL-plan');
  });
});

describe('extractFilePaths (duplicated)', () => {
  it('extracts paths from a **Key Files:** section', () => {
    const description = `## Summary\nDo the thing.\n\n**Key Files:**\n- \`src/commands/next.ts\`\n- \`docs/CLI.md\``;
    expect(extractFilePaths(description)).toEqual(['src/commands/next.ts', 'docs/CLI.md']);
  });

  it('returns an empty array when no Key Files section exists', () => {
    expect(extractFilePaths('Just a description.')).toEqual([]);
  });
});

describe('in_review 6-bucket sort (WL-0MSLPM5ZB003TADT)', () => {
  // isAuditFresh(auditedAt, updatedAt): auditedAt within
  // AUDIT_FRESHNESS_AT_NEAR_TOLERANCE_MS of updatedAt → fresh
  // So auditedAt === updatedAt is fresh; auditedAt 10m before updatedAt is stale.
  const updatedAt = '2026-01-10T10:00:00.000Z';
  const freshAuditedAt = '2026-01-10T10:00:00.000Z'; // same instant → fresh
  const staleAuditedAt = '2026-01-10T09:40:00.000Z'; // 20m earlier → stale

  function inReviewItem(id: string, overrides: Partial<GroupableItem> = {}): GroupableItem {
    return { id, stage: 'in_review', filePaths: [], priority: 'medium', ...overrides } as GroupableItem;
  }

  it('orders the six buckets: needsProducerReview → failed fresh → failed stale → no audit → passed stale → passed fresh', () => {
    const items: GroupableItem[] = [
      inReviewItem('WL-passed-fresh', { auditResult: true, auditedAt: freshAuditedAt, updatedAt }),
      inReviewItem('WL-passed-stale', { auditResult: true, auditedAt: staleAuditedAt, updatedAt }),
      inReviewItem('WL-no-audit', { auditResult: null, auditedAt: null, updatedAt }),
      inReviewItem('WL-failed-stale', { auditResult: false, auditedAt: staleAuditedAt, updatedAt }),
      inReviewItem('WL-failed-fresh', { auditResult: false, auditedAt: freshAuditedAt, updatedAt }),
      inReviewItem('WL-needs-producer', { needsProducerReview: true, auditResult: false, auditedAt: freshAuditedAt, updatedAt }),
    ];
    // Shuffle then sort
    const shuffled = [items[0], items[3], items[1], items[5], items[2], items[4]];
    const sorted = shuffled.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual([
      'WL-needs-producer',
      'WL-failed-fresh',
      'WL-failed-stale',
      'WL-no-audit',
      'WL-passed-stale',
      'WL-passed-fresh',
    ]);
  });

  it('needsProducerReview wins regardless of audit state', () => {
    const a = inReviewItem('WL-a', { needsProducerReview: true, auditResult: true, auditedAt: freshAuditedAt, updatedAt });
    const b = inReviewItem('WL-b', { auditResult: false, auditedAt: freshAuditedAt, updatedAt });
    expect(compareGroupableItems(a, b)).toBeLessThan(0);
    expect(compareGroupableItems(b, a)).toBeGreaterThan(0);
  });

  it('within the same bucket orders by priority high → medium → low', () => {
    const items: GroupableItem[] = [
      inReviewItem('WL-low', { priority: 'low', auditResult: null }),
      inReviewItem('WL-high', { priority: 'high', auditResult: null }),
      inReviewItem('WL-med', { priority: 'medium', auditResult: null }),
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['WL-high', 'WL-med', 'WL-low']);
  });

  it('within same bucket and priority orders by updatedAt older first', () => {
    const items: GroupableItem[] = [
      inReviewItem('WL-newer', { auditResult: null, updatedAt: '2026-01-10T12:00:00.000Z' }),
      inReviewItem('WL-older', { auditResult: null, updatedAt: '2026-01-10T08:00:00.000Z' }),
      inReviewItem('WL-mid', { auditResult: null, updatedAt: '2026-01-10T10:00:00.000Z' }),
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['WL-older', 'WL-mid', 'WL-newer']);
  });

  it('uses id as deterministic tie-break when bucket, priority, and timestamp are equal', () => {
    const items: GroupableItem[] = [
      inReviewItem('WL-b', { auditResult: null, updatedAt }),
      inReviewItem('WL-a', { auditResult: null, updatedAt }),
      inReviewItem('WL-c', { auditResult: null, updatedAt }),
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id)).toEqual(['WL-a', 'WL-b', 'WL-c']);
  });

  it('does not apply bucket sort to non-in_review items', () => {
    const a: GroupableItem = { id: 'WL-a', stage: 'plan_complete', filePaths: [], priority: 'medium', needsProducerReview: true } as any;
    const b: GroupableItem = { id: 'WL-b', stage: 'plan_complete', filePaths: [], priority: 'medium' } as any;
    // Both are plan_complete, so needsProducerReview is irrelevant — ordering is by id
    expect(compareGroupableItems(a, b)).toBeLessThan(0); // WL-a < WL-b lexicographically
  });

  it('regroupWorkItems respects bucket order within the In Review section', () => {
    const merged: WorkItem[] = [
      makeItem('WL-passed-fresh', { stage: 'in_review', priority: 'medium', auditResult: true, auditedAt: freshAuditedAt, updatedAt }),
      makeItem('WL-no-audit', { stage: 'in_review', priority: 'medium', auditResult: null, auditedAt: null as any, updatedAt }),
      makeItem('WL-failed-fresh', { stage: 'in_review', priority: 'medium', auditResult: false, auditedAt: freshAuditedAt, updatedAt }),
      makeItem('WL-needs-producer', { stage: 'in_review', priority: 'medium', needsProducerReview: true, auditResult: null, updatedAt }),
      makeItem('WL-other', { stage: 'custom', priority: 'medium' }),
    ];
    const regrouped = regroupWorkItems(merged, 3);
    const inReviewOrder = regrouped.filter(i => i.stage === 'in_review').map(i => i.id);
    expect(inReviewOrder).toEqual([
      'WL-needs-producer',
      'WL-failed-fresh',
      'WL-no-audit',
      'WL-passed-fresh',
    ]);
  });

  it('fingerprint match keeps a passed audit fresh (bucket 6) despite stale-looking updatedAt (AC4/AC7)', () => {
    const fingerprint = 'sha256-match';
    // auditedAt is 20m before updatedAt (would be stale by the time gate),
    // but the stored and current fingerprints match → fresh.
    const item = inReviewItem('WL-fingerprint-fresh', {
      auditResult: true,
      auditedAt: staleAuditedAt,
      updatedAt,
      fingerprint,
      currentFingerprint: fingerprint,
    });
    expect(inReviewBucket(item)).toBe(6);
  });

  it('fingerprint mismatch marks a passed audit stale (bucket 5) even when timestamps are close (AC5/AC7)', () => {
    const item = inReviewItem('WL-fingerprint-stale', {
      auditResult: true,
      auditedAt: freshAuditedAt,
      updatedAt,
      fingerprint: 'sha256-old',
      currentFingerprint: 'sha256-new',
    });
    expect(inReviewBucket(item)).toBe(5);
  });

  it('regroupWorkItems honours fingerprint freshness so a fingerprint-fresh item is not ranked behind a lower-priority one (WL-0MUWDW0N6003KF6G)', () => {
    // Regression: regroupWorkItems used to drop `fingerprint`/`currentFingerprint`
    // when building its sort comparator. The medium item below is fresh by the
    // primary content gate (fingerprints match) but stale by the 60s time gate;
    // without the fingerprint fields it was classified bucket 5 (passed-stale)
    // while the high item was bucket 6 (passed-fresh), so the medium appeared
    // BEFORE the high. With the fingerprint fields forwarded, both land in
    // bucket 6 and priority decides (high first).
    const fingerprint = 'sha256-match';
    const merged: WorkItem[] = [
      makeItem('WL-medium-fp-fresh', {
        stage: 'in_review',
        priority: 'medium',
        auditResult: true,
        auditedAt: staleAuditedAt,
        updatedAt,
        fingerprint,
        currentFingerprint: fingerprint,
      }),
      makeItem('WL-high-time-fresh', {
        stage: 'in_review',
        priority: 'high',
        auditResult: true,
        auditedAt: updatedAt,
        updatedAt,
      }),
    ];

    const inReviewOrder = regroupWorkItems(merged, 3)
      .filter((i) => i.stage === 'in_review')
      .map((i) => i.id);

    expect(inReviewOrder).toEqual(['WL-high-time-fresh', 'WL-medium-fp-fresh']);
  });

  it('regroupWorkItems keeps a fingerprint-mismatch item in bucket 5 but priority still dominates a passed-fresh item (WL-0MUWDW0N6003KF6G)', () => {
    // A medium item whose stored/current fingerprints disagree is stale even
    // though its timestamps look fresh (bucket 5). Priority is the primary
    // sort key (WL-0MUWDW0N6003KF6G): the high passed-fresh item (bucket 6)
    // must still rank first; the bucket only orders items within the same
    // priority band.
    const merged: WorkItem[] = [
      makeItem('WL-high-time-fresh', {
        stage: 'in_review',
        priority: 'high',
        auditResult: true,
        auditedAt: freshAuditedAt,
        updatedAt,
      }),
      makeItem('WL-medium-fp-stale', {
        stage: 'in_review',
        priority: 'medium',
        auditResult: true,
        auditedAt: freshAuditedAt,
        updatedAt,
        fingerprint: 'sha256-old',
        currentFingerprint: 'sha256-new',
      }),
    ];

    // Sanity: the mismatch is still classified as bucket 5.
    expect(inReviewBucket(merged[1])).toBe(5);

    const inReviewOrder = regroupWorkItems(merged, 3)
      .filter((i) => i.stage === 'in_review')
      .map((i) => i.id);

    expect(inReviewOrder).toEqual(['WL-high-time-fresh', 'WL-medium-fp-stale']);
  });

  it('ranks a high no-audit item ahead of a medium failed-audit item (WL-0MUWDW0N6003KF6G)', () => {
    // Regression for the producer-reported symptom: a medium-priority item
    // with a failed (stale) audit was ranking ahead of a high-priority item
    // with no audit because the audit bucket was the primary sort key. With
    // priority primary the high item must lead, and the two medium items are
    // then ordered by their bucket (failed-stale 3 before no-audit 4).
    const merged: WorkItem[] = [
      makeItem('WL-medium-no-audit', {
        stage: 'in_review',
        priority: 'medium',
        auditResult: null,
        auditedAt: null as unknown as string,
        updatedAt,
      }),
      makeItem('WL-medium-failed-stale', {
        stage: 'in_review',
        priority: 'medium',
        auditResult: false,
        auditedAt: staleAuditedAt,
        updatedAt,
      }),
      makeItem('WL-high-no-audit', {
        stage: 'in_review',
        priority: 'high',
        auditResult: null,
        auditedAt: null as unknown as string,
        updatedAt,
      }),
    ];

    const inReviewOrder = regroupWorkItems(merged, 3)
      .filter((i) => i.stage === 'in_review')
      .map((i) => i.id);

    expect(inReviewOrder).toEqual([
      'WL-high-no-audit',
      'WL-medium-failed-stale',
      'WL-medium-no-audit',
    ]);
  });
});


// ── Pinned blockers share the blocked item's group (WL-0MW7YJYS5009H7WC) ───
//
// RED WITNESS (test-first child WL-0MWDOL08L000L3ZG). The blocker-pin contract
// drives two implementation children:
//
//   - WL-0MWDOL9J4008K3YR (selection): pins each active blocker of a visible
//     blocked item into the selected list and emits a pin map
//     `blockerItemId → blockedItemId(s)`;
//   - WL-0MWDOL7I1001SXXA (grouping): consumes that map. `regroupWorkItems`
//     gains an optional third parameter — the pin map — and overrides each
//     pinned blocker's `group`/`groupLabel` to the blocked item's group,
//     sorts it immediately after the blocked item within the group, and
//     collapses a blocker that blocks several blocked items in different
//     groups into the FIRST (lowest-numbered) group, exactly once.
//
// Today the third parameter does not exist, so every spec below is committed
// with `it.fails` (the repo's documented TDD pattern — the suite stays GREEN
// while the assertions are RED); the grouping child flips each `it.fails` to
// `it` as it lands.

/** Pin map contract: blocker item id → the visible blocked item id(s) it blocks. */
type BlockerPins = ReadonlyMap<string, string | string[]>;

/** Call `regroupWorkItems` with the (future) pin map — no-op today, so the
 *  pin-override assertions fail until the grouping child lands. */
function regroupPinned(items: WorkItem[], pins: BlockerPins, maxFilePathGroups = 3): WorkItem[] {
  return (regroupWorkItems as unknown as (
    items: WorkItem[],
    maxFilePathGroups: number,
    pins: BlockerPins,
  ) => WorkItem[])(items, maxFilePathGroups, pins);
}

/** A blocker with no shared key files (would group on its own today). */
function blocker(id: string, overrides: Partial<WorkItem> = {}): WorkItem {
  return makeItem(id, {
    stage: 'idea',
    status: 'open',
    priority: 'medium',
    description: undefined as unknown as string, // no Key Files section
    ...overrides,
  });
}

describe('regroupWorkItems — blocker pin overrides (WL-0MW7YJYS5009H7WC)', () => {
  it('pins a blocker into the blocked item\'s group and label despite no shared key files (AC2)', () => {
    const blocked = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const pinned = blocker('WL-P1');

    const items = regroupPinned([blocked, pinned], pinMap([['WL-P1', 'WL-B1']]));
    const blockedRow = items.find((i) => i.id === 'WL-B1')!;
    const pinnedRow = items.find((i) => i.id === 'WL-P1')!;

    // The blocker would land in "Idea" on its own (no shared key files), but
    // the pin carries it into the blocked item's group with the SAME label.
    expect(pinnedRow.group).toBe(blockedRow.group);
    expect(pinnedRow.groupLabel).toBe(blockedRow.groupLabel);
    expect(blockedRow.groupLabel).toBe('High Group 1');
  });

  it('appears exactly once in the first (lowest-numbered) group when it blocks two visible blocked items in different groups (AC2)', () => {
    const blocked1 = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const blocked2 = makeItem('WL-B2', { stage: 'idea', priority: 'medium' });
    const pinned = blocker('WL-P1');

    const items = regroupPinned(
      [blocked1, blocked2, pinned],
      pinMap([['WL-P1', ['WL-B1', 'WL-B2']]]),
    );
    const blocked1Row = items.find((i) => i.id === 'WL-B1')!;
    const blocked2Row = items.find((i) => i.id === 'WL-B2')!;
    const pinnedRows = items.filter((i) => i.id === 'WL-P1');

    // The two blocked items genuinely land in different groups.
    expect(blocked1Row.group).not.toBe(blocked2Row.group);
    // The blocker appears exactly once, in the FIRST (lowest) group.
    expect(pinnedRows).toHaveLength(1);
    expect(pinnedRows[0].group).toBe(Math.min(blocked1Row.group!, blocked2Row.group!));
    expect(pinnedRows[0].groupLabel).toBe(blocked1Row.groupLabel);
  });

  it('places the pinned blocker immediately after the blocked item within the group (AC3)', () => {
    const blocked = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const other = makeItem('WL-X1', { stage: 'plan_complete', priority: 'high' });
    const pinned = blocker('WL-P1');

    const items = regroupPinned(
      [blocked, other, pinned],
      pinMap([['WL-P1', 'WL-B1']]),
    );
    const indexOf = (id: string): number => items.findIndex((i) => i.id === id);

    // Same group first…
    expect(items[indexOf('WL-P1')]!.group).toBe(items[indexOf('WL-B1')]!.group);
    // …and immediately after the blocked item, before the other group member.
    expect(indexOf('WL-P1')).toBe(indexOf('WL-B1') + 1);
    expect(indexOf('WL-P1')).toBeLessThan(indexOf('WL-X1'));
  });

  it('never duplicates an id and never drops an item visible today (AC4)', () => {
    // Both the blocked item and its (already-selected) blocker are in the
    // input. The pin pass is additive: the grouped list keeps every input
    // item exactly once, whatever the overrides.
    const blocked = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const blocked2 = makeItem('WL-B2', { stage: 'idea', priority: 'medium' });
    const pinned = blocker('WL-P1');
    const input = [blocked, blocked2, pinned];

    const items = regroupPinned(input, pinMap([['WL-P1', ['WL-B1', 'WL-B2']]]));
    const ids = items.map((i) => i.id);

    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual(input.map((i) => i.id).sort());
  });

  it('is byte-identical to today\'s output when no visible item has an active blocker (AC5)', () => {
    const input = [
      blocker('WL-P1'),
      makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-I1', { stage: 'idea', priority: 'low' }),
      makeItem('WL-R1', { stage: 'in_review', priority: 'medium', status: 'completed' }),
    ];

    // An empty pin map (no active blockers) must leave the output — ids,
    // groups, labels and order — byte-identical to today's grouping.
    const today = regroupWorkItems(input, 3).map((i) => `${i.id}|${i.group}|${i.groupLabel}`);
    const withEmptyPins = regroupPinned(input, new Map()).map(
      (i) => `${i.id}|${i.group}|${i.groupLabel}`,
    );

    expect(withEmptyPins).toEqual(today);
    expect(today).toEqual([
      'WL-B1|1|High Group 1',
      'WL-P1|2|Medium Idea',
      'WL-I1|3|Low Idea',
      'WL-R1|4|In Review',
    ]);
  });

  it('keeps pinned grouping a pure function of content + edges, never of arrival order (AC9)', () => {
    const blocked1 = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const blocked2 = makeItem('WL-B2', { stage: 'idea', priority: 'medium' });
    const blocked3 = makeItem('WL-B3', { stage: 'plan_complete', priority: 'medium' });
    const pinned = blocker('WL-P1');

    // Same item set + same edges, two pin-map insertion orders.
    const pinsA: BlockerPins = new Map([
      ['WL-P1', ['WL-B1', 'WL-B2']],
    ]);
    const pinsB: BlockerPins = new Map([
      ['WL-P1', ['WL-B2', 'WL-B1']],
    ]);
    const itemSet = [blocked1, blocked2, blocked3, pinned];

    const groupedKey = (rows: WorkItem[]): string =>
      rows.map((i) => `${i.id}|${i.group}|${i.groupLabel}`).join(';');

    // Reference pinned grouping from one canonical order.
    const reference = groupedKey(regroupPinned(itemSet, pinsA));
    // The pin is actually applied: the blocker rides in the blocked item's
    // group, not its own.
    const referenceBlocker = regroupPinned(itemSet, pinsA).find((i) => i.id === 'WL-P1')!;
    expect(referenceBlocker.group).toBe(
      regroupPinned(itemSet, pinsA).find((i) => i.id === 'WL-B1')!.group,
    );

    for (const permuted of permutations(itemSet)) {
      expect(groupedKey(regroupPinned(permuted, pinsA))).toBe(reference);
      expect(groupedKey(regroupPinned(permuted, pinsB))).toBe(reference);
    }
  });
});

/** Convenience pin-map builder (blocker id → one or more blocked item ids). */
function pinMap(entries: Array<[string, string | string[]]>): BlockerPins {
  return new Map(entries);
}

// ── Blocker-pin / band-first regression guard (WL-0MWMRG9GQ000P52S) ───
//
// The band-first re-bucketing (WL-0MWMQ6AV6007ZUNK) changed how section
// numbers are derived: priority band is now the primary section key and the
// label counter restarts per band. The pin override still has to hold under
// that structure — a pinned blocker shares the blocked item's *band* section
// and group number, and multi-band pins resolve to the lowest-numbered group
// in display order (which is now the most urgent band). These specs guard
// that interaction so a future grouping change cannot silently regress it.
describe('regroupWorkItems — blocker pin under band-first grouping (WL-0MWMRG9GQ000P52S)', () => {
  it('AC1: carries a pinned blocker across bands into the blocked item\'s band section and group', () => {
    const blocked = makeItem('WL-B1', { stage: 'plan_complete', priority: 'high' });
    const medium = makeItem('WL-M1', { stage: 'plan_complete', priority: 'medium' });
    // The blocker's own band is Low — the pin must lift it into the blocked
    // item's High band section.
    const pinned = blocker('WL-P1', { priority: 'low' });
    const input = [blocked, medium, pinned];

    const unpinned = regroupWorkItems(input, 3);
    const withPin = regroupPinned(input, pinMap([['WL-P1', 'WL-B1']]));

    const unpinnedBlocker = unpinned.find((i) => i.id === 'WL-P1')!;
    const blockedRow = withPin.find((i) => i.id === 'WL-B1')!;
    const pinnedRow = withPin.find((i) => i.id === 'WL-P1')!;

    // Without the pin the blocker rides its own (Low) band.
    expect(unpinnedBlocker.groupLabel.startsWith('Low')).toBe(true);

    // With the pin it shares the blocked item's band section, group number
    // and label — the High band, not its own Low band.
    expect(pinnedRow.group).toBe(blockedRow.group);
    expect(pinnedRow.groupLabel).toBe(blockedRow.groupLabel);
    expect(blockedRow.groupLabel.startsWith('High')).toBe(true);
    expect(pinnedRow.groupLabel.startsWith('Low')).toBe(false);

    // …and sorts immediately after the blocked item within that band group.
    expect(withPin.findIndex((i) => i.id === 'WL-P1')).toBe(
      withPin.findIndex((i) => i.id === 'WL-B1') + 1,
    );
  });

  it('AC2: a blocker of two visible items in different bands appears once in the lowest-numbered group', () => {
    const blockedHigh = makeItem('WL-BH', { stage: 'plan_complete', priority: 'high' });
    const blockedLow = makeItem('WL-BL', { stage: 'plan_complete', priority: 'low' });
    const pinned = blocker('WL-P1', { priority: 'medium' });
    const input = [blockedHigh, blockedLow, pinned];

    const items = regroupPinned(input, pinMap([['WL-P1', ['WL-BH', 'WL-BL']]]));
    const highRow = items.find((i) => i.id === 'WL-BH')!;
    const lowRow = items.find((i) => i.id === 'WL-BL')!;
    const pinnedRows = items.filter((i) => i.id === 'WL-P1');

    // The two blocked items genuinely sit in different priority bands and the
    // High band's group number is lower in display order.
    expect(highRow.groupLabel.startsWith('High')).toBe(true);
    expect(lowRow.groupLabel.startsWith('Low')).toBe(true);
    expect(highRow.group).toBeLessThan(lowRow.group);

    // Exactly one row, in the lowest-numbered (High) group, labelled with the
    // band of that group — not its own Medium band or the Low anchor.
    expect(pinnedRows).toHaveLength(1);
    expect(pinnedRows[0].group).toBe(highRow.group);
    expect(pinnedRows[0].groupLabel).toBe(highRow.groupLabel);
    expect(pinnedRows[0].groupLabel.startsWith('High')).toBe(true);

    // …immediately after the anchor whose group won.
    expect(items.findIndex((i) => i.id === 'WL-P1')).toBe(
      items.findIndex((i) => i.id === 'WL-BH') + 1,
    );

    // Independent of the order the blocked ids are listed in the pin map.
    const reversed = regroupPinned(
      input,
      pinMap([['WL-P1', ['WL-BL', 'WL-BH']]]),
    );
    const reversedPinned = reversed.find((i) => i.id === 'WL-P1')!;
    expect(reversedPinned.group).toBe(highRow.group);
    expect(reversedPinned.groupLabel).toBe(highRow.groupLabel);
  });

  it('AC3: an absent or empty pin map is byte-identical to unpinned band-first grouping', () => {
    const input = [
      makeItem('WL-H', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-M', { stage: 'plan_complete', priority: 'medium' }),
      makeItem('WL-L', { stage: 'idea', priority: 'low' }),
      makeItem('WL-R', { stage: 'in_review', priority: 'high', status: 'completed' }),
    ];
    const serialise = (rows: WorkItem[]): string[] =>
      rows.map((i) => `${i.id}|${i.group}|${i.groupLabel}`);

    // ABSENT pin map (argument omitted) vs EMPTY pin map — both must be a
    // no-op against the unpinned band-first grouping.
    const absent = serialise(regroupWorkItems(input, 3));
    const empty = serialise(regroupWorkItems(input, 3, new Map()));

    expect(empty).toEqual(absent);
    // The shared output is the band-first order: High → Medium → Low → In Review.
    expect(absent).toEqual([
      'WL-H|1|High Group 1',
      'WL-M|2|Medium Group 1',
      'WL-L|3|Low Idea',
      'WL-R|4|In Review',
    ]);
  });
});

// ── Priority-band section ordering (WL-0MWMQ6AV6007ZUNK) ──────────────
//
// RED WITNESS (test-first child WL-0MWMRFX27007NC0G). The parent epic moves
// section assembly from a stage-derived bucket order to a priority-band-first
// order: critical → high → medium → low → In Review (last). Inside a band the
// stage sub-order is in-progress → plan_complete → intake_complete → idea →
// other, and the greedy file-path conflict grouping applies *within* the band
// with its label counter restarting at 1 per band.
//
// Contract witness (test-first child WL-0MWMRFX27007NC0G, implemented by
// WL-0MWMRG0BY002WEGJ). The parent epic moves section assembly from a
// stage-derived bucket order to a priority-band-first order: critical → high →
// medium → low → In Review (last). Inside a band the stage sub-order is
// in-progress → plan_complete → intake_complete → idea → other, and the greedy
// file-path conflict grouping applies *within* the band with its label counter
// restarting at 1 per band.
describe('assignItemGroups — priority-band first ordering (WL-0MWMQ6AV6007ZUNK)', () => {
  it('regroups a high@idea item below every medium@plan_complete item (the inversion)', () => {
    const items: GroupableItem[] = [
      { id: 'WL-idea-high', stage: 'idea', filePaths: [], priority: 'high' },
      { id: 'WL-plan-med-1', stage: 'plan_complete', filePaths: ['src/a.ts'], priority: 'medium' },
      { id: 'WL-plan-med-2', stage: 'plan_complete', filePaths: ['src/b.ts'], priority: 'medium' },
    ];
    const groups = assignItemGroups(items, 3);
    const highGroup = groups.get('WL-idea-high')!.group;
    expect(
      highGroup,
      'high@idea must group ABOVE medium@plan_complete — priority band must beat the stage bucket',
    ).toBeLessThan(groups.get('WL-plan-med-1')!.group);
    expect(
      highGroup,
      'high@idea must group above EVERY medium@plan_complete item',
    ).toBeLessThan(groups.get('WL-plan-med-2')!.group);
  });

  it('orders every high item before every medium item before every low item, regardless of stage', () => {
    const items: GroupableItem[] = [
      { id: 'WL-low-plan', stage: 'plan_complete', filePaths: ['src/l.ts'], priority: 'low' },
      { id: 'WL-med-intake', stage: 'intake_complete', filePaths: ['src/m.ts'], priority: 'medium' },
      { id: 'WL-high-idea', stage: 'idea', filePaths: [], priority: 'high' },
    ];
    const groups = assignItemGroups(items, 3);
    expect(groups.get('WL-high-idea')!.group, 'the high band must precede the medium band').toBeLessThan(
      groups.get('WL-med-intake')!.group,
    );
    expect(groups.get('WL-med-intake')!.group, 'the medium band must precede the low band').toBeLessThan(
      groups.get('WL-low-plan')!.group,
    );
  });

  it('labels sections with the band scheme: <Band> Group N, <Band> Idea, <Band> Other', () => {
    const items: GroupableItem[] = [
      { id: 'WL-C', stage: 'plan_complete', filePaths: ['src/c.ts'], priority: 'critical' },
      { id: 'WL-H', stage: 'plan_complete', filePaths: ['src/h.ts'], priority: 'high' },
      { id: 'WL-M', stage: 'plan_complete', filePaths: ['src/m.ts'], priority: 'medium' },
      { id: 'WL-L', stage: 'plan_complete', filePaths: ['src/l.ts'], priority: 'low' },
      { id: 'WL-H-idea', stage: 'idea', filePaths: [], priority: 'high' },
      { id: 'WL-L-other', stage: 'custom', filePaths: [], priority: 'low' },
    ];
    const groups = assignItemGroups(items, 3);
    expect(groups.get('WL-C')!.groupLabel).toBe('Critical Group 1');
    expect(groups.get('WL-H')!.groupLabel).toBe('High Group 1');
    expect(groups.get('WL-M')!.groupLabel).toBe('Medium Group 1');
    expect(groups.get('WL-L')!.groupLabel).toBe('Low Group 1');
    expect(groups.get('WL-H-idea')!.groupLabel).toBe('High Idea');
    expect(groups.get('WL-L-other')!.groupLabel).toBe('Low Other');
  });

  it('restarts the file-path label counter at 1 for each band', () => {
    const groups = assignItemGroups([
      { id: 'WL-h1', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'high' },
      { id: 'WL-h2', stage: 'plan_complete', filePaths: ['src/x.ts'], priority: 'high' },
      { id: 'WL-m1', stage: 'plan_complete', filePaths: ['src/y.ts'], priority: 'medium' },
    ], 3);
    expect(groups.get('WL-h1')!.groupLabel).toBe('High Group 1');
    expect(groups.get('WL-h2')!.groupLabel).toBe('High Group 2');
    expect(groups.get('WL-m1')!.groupLabel, 'the medium band counter restarts at 1, not 3').toBe('Medium Group 1');
  });

  it('applies file-path conflict grouping per band: a same-band Key-File share never shares a group', () => {
    const groups = assignItemGroups([
      { id: 'WL-h1', stage: 'plan_complete', filePaths: ['src/shared.ts'], priority: 'high' },
      { id: 'WL-h2', stage: 'plan_complete', filePaths: ['src/shared.ts'], priority: 'high' },
      { id: 'WL-m1', stage: 'plan_complete', filePaths: ['src/shared.ts'], priority: 'medium' },
    ], 3);
    expect(groups.get('WL-h1')!.groupLabel).toBe('High Group 1');
    expect(groups.get('WL-h2')!.groupLabel, 'same-band Key-File share must split groups').toBe('High Group 2');
    expect(groups.get('WL-m1')!.groupLabel, 'a different band restarts its own file-path groups').toBe('Medium Group 1');
  });

  it('keeps no-Key-Files items in singleton groups within their band', () => {
    const groups = assignItemGroups([
      { id: 'WL-h1', stage: 'plan_complete', filePaths: [], priority: 'high' },
      { id: 'WL-h2', stage: 'plan_complete', filePaths: ['src/a.ts'], priority: 'high' },
      { id: 'WL-h3', stage: 'plan_complete', filePaths: [], priority: 'high' },
    ], 3);
    expect(groups.get('WL-h1')!.groupLabel).toBe('High Group 1');
    expect(groups.get('WL-h2')!.groupLabel).toBe('High Group 2');
    expect(groups.get('WL-h3')!.groupLabel).toBe('High Group 3');
  });

  it('orders intra-band stage sub-sections: in-progress → plan_complete → intake_complete → idea → other', () => {
    // Ids deliberately sort against the expected stage order so a pure id
    // tie-break cannot accidentally satisfy the test.
    const items: GroupableItem[] = [
      { id: 'a-other', stage: 'custom', filePaths: [], priority: 'high' },
      { id: 'z-idea', stage: 'idea', filePaths: [], priority: 'high' },
      { id: 'c-intake', stage: 'intake_complete', filePaths: [], priority: 'high' },
      { id: 'b-plan', stage: 'plan_complete', filePaths: [], priority: 'high' },
      { id: 'a-active', status: 'in-progress', stage: 'plan_complete', filePaths: [], priority: 'high' },
    ];
    const sorted = items.slice().sort(compareGroupableItems);
    expect(sorted.map(i => i.id), 'intra-band stage sub-order must be in-progress → plan → intake → idea → other').toEqual([
      'a-active',
      'b-plan',
      'c-intake',
      'z-idea',
      'a-other',
    ]);
  });

  // Unchanged by this work — kept green as a regression guard: the review
  // queue stays a single global section pinned last, whatever its members'
  // priorities (it never becomes a priority band of its own).
  it('pins In Review as the final single section regardless of member priority', () => {
    const groups = assignItemGroups([
      { id: 'WL-r-high', stage: 'in_review', filePaths: [], priority: 'high' },
      { id: 'WL-r-low', stage: 'in_review', filePaths: [], priority: 'low' },
      { id: 'WL-plan-high', stage: 'plan_complete', filePaths: ['src/p.ts'], priority: 'high' },
    ], 3);
    expect(groups.get('WL-r-high')!.groupLabel).toBe('In Review');
    expect(groups.get('WL-r-low')!.groupLabel).toBe('In Review');
    expect(groups.get('WL-r-high')!.group).toBe(groups.get('WL-r-low')!.group);
    expect(groups.get('WL-plan-high')!.group, 'In Review renders after every priority band').toBeLessThan(
      groups.get('WL-r-high')!.group,
    );
  });
});

// ── Sticky placement (WL-0MXHUOV2K0018RZI) ─────────────────────────────
//
// Content-determinism (WL-0MVVLBTTP003Y4XO) removed the `updatedAt`/order
// dependence, but placement stayed a function of the whole SELECTED SET: greedy
// first-fit packing, the per-band label counter and the sequential renumbering
// all shifted when the `wl next` browse window rotated, an item entered/left
// `In Review` or a blocker pin appeared. The operator watching the pane lost
// their place (and `collapsedGroups`, keyed by group number, collapsed the
// wrong section).
//
// These specs pin the sticky contract: a prior placement is carried forward
// verbatim while the item's Key Files list and stage section are unchanged,
// only genuinely changed items are re-placed, and no existing group is ever
// renumbered or compacted.

/** Render a refresh as `id|group|groupLabel`, plus the placements it produced. */
function refresh(
  items: WorkItem[],
  prior?: ReadonlyMap<string, Placement>,
  pins?: ReadonlyMap<string, string | string[]>,
): { rows: string[]; placements: Map<string, Placement> } {
  const result = regroupWorkItemsWithPlacements(items, 3, pins, prior);
  return {
    rows: result.items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`),
    placements: result.placements,
  };
}

/** The exact group/label placement of one item, read back off a rendered row. */
function placementOf(items: WorkItem[], id: string): string {
  const row = items.find((i) => i.id === id)!;
  return `${row.id}|${row.group}|${row.groupLabel}`;
}

describe('sticky placement — an item keeps its place across refreshes (WL-0MXHUOV2K0018RZI)', () => {
  /** A cross-section fixture: two bands, an Idea section and the review queue. */
  function fixture(): WorkItem[] {
    return [
      makeItem('WL-HIGH-PLAN', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-HIGH-OTHER', { stage: 'plan_complete', priority: 'high' }),
      makeItem('WL-MED-PLAN', { stage: 'plan_complete', priority: 'medium' }),
      makeItem('WL-MED-IDEA', { stage: 'idea', priority: 'medium' }),
      makeItem('WL-REVIEW', { stage: 'in_review', priority: 'high', status: 'completed' }),
    ];
  }

  it('AC1: two consecutive refreshes over unchanged data render an identical list', () => {
    const first = refresh(fixture());
    // Second refresh over the same data, with `updatedAt` churn on every row
    // (a comment/audit landing between the two ticks).
    const churned = fixture().map((item, index) => ({
      ...item,
      updatedAt: `2026-03-0${index + 1}T00:00:00.000Z`,
    }));
    const second = refresh(churned, first.placements);

    expect(second.rows).toEqual(first.rows);
    // No group was renumbered: every placement is unchanged (map iteration
    // order is an implementation detail of the two code paths, the placements
    // are not).
    const entries = (map: Map<string, Placement>): string[] =>
      [...map].map(([id, p]) => `${id}|${p.group}|${p.groupLabel}|${p.sectionKey}`).sort();
    expect(entries(second.placements)).toEqual(entries(first.placements));
  });

  it('AC2: only the item whose Key Files list changed moves', () => {
    const before = [
      makeItem('WL-A', { stage: 'plan_complete', priority: 'medium', description: '**Key Files:**\n- `src/a.ts`' }),
      makeItem('WL-B', { stage: 'plan_complete', priority: 'medium', description: '**Key Files:**\n- `src/b.ts`' }),
    ];
    const first = refresh(before);
    expect(first.rows).toEqual(['WL-A|1|Medium Group 1', 'WL-B|1|Medium Group 1']);

    // A's Key Files now conflict with the group it is in → only A moves.
    const after = before.map((item) =>
      item.id === 'WL-A'
        ? { ...item, description: '**Key Files:**\n- `src/a.ts`\n- `src/b.ts`' }
        : item,
    );
    const second = regroupWorkItemsWithPlacements(after, 3, undefined, first.placements);
    expect(placementOf(second.items, 'WL-B'), 'B keeps its group and label verbatim').toBe(
      'WL-B|1|Medium Group 1',
    );
    expect(second.placements.get('WL-A')!.group).not.toBe(1);
  });

  it('AC2: `updatedAt`, comments, audit fields and assignee churn never move an item', () => {
    const first = refresh(fixture());
    const churned = fixture().map((item) => ({
      ...item,
      updatedAt: '2030-01-01T00:00:00.000Z',
      needsProducerReview: true,
      auditResult: false,
      auditedAt: '2030-01-01T00:00:00.000Z',
      fingerprint: 'fp-old',
      currentFingerprint: 'fp-new',
    }));
    expect(refresh(churned, first.placements).rows).toEqual(first.rows);
  });

  it('AC3: adding and removing an unrelated item leaves every other placement untouched', () => {
    const first = refresh(fixture());
    const unrelated = makeItem('WL-NEW', {
      stage: 'plan_complete',
      priority: 'medium',
      description: '**Key Files:**\n- `src/unrelated.ts`',
    });

    const withExtra = refresh([...fixture(), unrelated], first.placements);
    for (const row of first.rows) {
      expect(withExtra.rows, 'an unrelated addition must not move an existing item').toContain(row);
    }

    // …and removing it again changes nothing for the survivors either.
    const backAgain = refresh(fixture(), withExtra.placements);
    expect(backAgain.rows).toEqual(first.rows);
  });

  it('AC4: a conflicting item joins the lowest-numbered conflict-free group without renumbering', () => {
    // Two high groups: group 1 holds `src/x.ts`, group 2 holds `src/y.ts`.
    const before = [
      makeItem('WL-X', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' }),
      makeItem('WL-Y', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/y.ts`' }),
      makeItem('WL-Z', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' }),
    ];
    const first = refresh(before);
    expect(first.placements.get('WL-X')!.group).toBe(1);
    expect(first.placements.get('WL-Y')!.group).toBe(1);
    expect(first.placements.get('WL-Z')!.group).toBe(2);

    // A newcomer sharing `src/y.ts` conflicts with group 1 only → joins group 2
    // (the lowest-numbered conflict-free existing group), nobody is renumbered.
    const joiner = makeItem('WL-J', {
      stage: 'plan_complete',
      priority: 'high',
      description: '**Key Files:**\n- `src/y.ts`',
    });
    const second = refresh([...before, joiner], first.placements);
    expect(second.placements.get('WL-J')!.group).toBe(2);
    expect(second.placements.get('WL-J')!.groupLabel).toBe(first.placements.get('WL-Z')!.groupLabel);
    for (const row of first.rows) expect(second.rows).toContain(row);

    // A newcomer conflicting with BOTH groups gets a new number, still without
    // renumbering the existing ones.
    const conflicting = makeItem('WL-K', {
      stage: 'plan_complete',
      priority: 'high',
      description: '**Key Files:**\n- `src/x.ts`\n- `src/y.ts`',
    });
    const third = refresh([...before, joiner, conflicting], second.placements);
    expect(third.placements.get('WL-K')!.group).not.toBe(1);
    expect(third.placements.get('WL-K')!.group).not.toBe(2);
    for (const row of second.rows) expect(third.rows).toContain(row);
  });

  it('AC4: an emptied group number is reused by the next new group', () => {
    // Two conflicting items open groups 1 and 2.
    const before = [
      makeItem('WL-X', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' }),
      makeItem('WL-Y', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' }),
    ];
    const first = refresh(before);
    expect(first.placements.get('WL-X')!.group).toBe(1);
    const emptiedGroup = first.placements.get('WL-Y')!.group;
    expect(emptiedGroup).toBe(2);

    // Y disappears: group 2 is now empty, and nothing is renumbered.
    const second = refresh([before[0]], first.placements);
    expect(second.placements.get('WL-X')!.group).toBe(1);

    // The next new (conflicting) group reuses that emptied number instead of
    // allocating a higher one.
    const newcomer = makeItem('WL-W', {
      stage: 'plan_complete',
      priority: 'high',
      description: '**Key Files:**\n- `src/x.ts`',
    });
    const third = refresh([before[0], newcomer], second.placements);
    expect(third.placements.get('WL-W')!.group).toBe(emptiedGroup);
    expect(third.placements.get('WL-X')!.group).toBe(1);
  });

  it('AC5: a new lower-band group never takes a number freed above it (band-first order holds)', () => {
    // Two conflicting high items open groups 1 and 2; a medium item opens
    // group 3; the review queue is pinned last (4).
    const highA = makeItem('WL-HA', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/shared.ts`' });
    const highB = makeItem('WL-HB', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/shared.ts`' });
    const medA = makeItem('WL-MA', { stage: 'plan_complete', priority: 'medium', description: '**Key Files:**\n- `src/med.ts`' });
    const review = makeItem('WL-R', { stage: 'in_review', priority: 'high', status: 'completed' });
    const first = refresh([highA, highB, medA, review]);
    expect(first.placements.get('WL-HA')!.group).toBe(1);
    expect(first.placements.get('WL-HB')!.group).toBe(2);
    expect(first.placements.get('WL-MA')!.group).toBe(3);

    // WL-HA disappears (group 1 empties, number 1 is free again) and a new
    // medium-band item conflicting with WL-MA needs its own group. Allocating
    // the globally lowest free number (1) would render the medium section ABOVE
    // High Group 2 — inverting band-first order (WL-0MXHUOV2K0018RZI AC5).
    const medNew = makeItem('WL-MB', { stage: 'plan_complete', priority: 'medium', description: '**Key Files:**\n- `src/med.ts`' });
    const second = refresh([highB, medA, medNew, review], first.placements);
    const newGroup = second.placements.get('WL-MB')!.group;
    expect(newGroup, 'a medium group must never sit above a high group').toBeGreaterThan(
      second.placements.get('WL-HB')!.group,
    );
    // Existing placements are untouched (no renumbering).
    expect(second.placements.get('WL-HB')!.group).toBe(2);
    expect(second.placements.get('WL-MA')!.group).toBe(3);
    // …and the review queue still renders last.
    expect(second.placements.get('WL-R')!.group).toBeGreaterThan(newGroup);
  });

  it('AC5: a new group in a HIGHER band is also numbered above the groups it renders after', () => {
    // A high, a medium and a low group each hold one item: 1 / 2 / 3.
    const highA = makeItem('WL-HA', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/shared.ts`' });
    const med = makeItem('WL-M', { stage: 'plan_complete', priority: 'medium', description: '**Key Files:**\n- `src/med.ts`' });
    const low = makeItem('WL-L', { stage: 'plan_complete', priority: 'low', description: '**Key Files:**\n- `src/low.ts`' });
    const first = refresh([highA, med, low]);
    expect(first.placements.get('WL-HA')!.group).toBe(1);
    expect(first.placements.get('WL-M')!.group).toBe(2);
    expect(first.placements.get('WL-L')!.group).toBe(3);

    // A second, conflicting HIGH item needs a High group of its own. Taking the
    // next free number above the high band (4) would render it below the medium
    // and low bands, inverting band-first order — the second half of AC5.
    const highB = makeItem('WL-HB', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/shared.ts`' });
    const second = refresh([highA, highB, med, low], first.placements);
    const newHighGroup = second.placements.get('WL-HB')!.group;
    expect(newHighGroup, 'a new high group must stay above the medium band').toBeLessThan(
      second.placements.get('WL-M')!.group,
    );
    expect(second.placements.get('WL-M')!.group).toBeLessThan(second.placements.get('WL-L')!.group);
    // The high band keeps its own internal order and label numbering.
    expect(second.placements.get('WL-HA')!.group).toBeLessThan(newHighGroup);
    expect(second.placements.get('WL-HB')!.groupLabel).toBe('High Group 2');
  });

  it('AC4: In Review stays a single global section pinned last, even when a band group is added', () => {
    const before = [
      makeItem('WL-H1', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' }),
      makeItem('WL-R', { stage: 'in_review', priority: 'high', status: 'completed' }),
    ];
    const first = refresh(before);
    expect(first.placements.get('WL-R')!.groupLabel).toBe('In Review');
    expect(first.placements.get('WL-R')!.group!).toBeGreaterThan(first.placements.get('WL-H1')!.group!);

    // A new *conflicting* high item needs a band group; the review section must
    // still render after it and stay a single section.
    const extra = makeItem('WL-H2', { stage: 'plan_complete', priority: 'high', description: '**Key Files:**\n- `src/x.ts`' });
    const second = refresh([...before, extra], first.placements);
    const review = second.placements.get('WL-R')!;
    expect(review.groupLabel).toBe('In Review');
    expect(review.group).toBeGreaterThan(second.placements.get('WL-H2')!.group);
    expect(second.rows[second.rows.length - 1].startsWith('WL-R|')).toBe(true);
  });

  it('AC5: blocker pinning still places a pinned blocker next to its anchor under sticky placement', () => {
    const blocked = makeItem('WL-B', { stage: 'plan_complete', priority: 'high' });
    const pinned = makeItem('WL-P', { stage: 'idea', priority: 'medium', description: undefined });
    const first = refresh([blocked, pinned]);
    expect(first.placements.get('WL-P')!.groupLabel).toBe('Medium Idea');

    const second = regroupWorkItemsWithPlacements(
      [blocked, pinned],
      3,
      new Map([['WL-P', 'WL-B']]),
      first.placements,
    );
    const blockedRow = second.items.find((i) => i.id === 'WL-B')!;
    const pinnedRow = second.items.find((i) => i.id === 'WL-P')!;
    expect(pinnedRow.group).toBe(blockedRow.group);
    expect(pinnedRow.groupLabel).toBe(blockedRow.groupLabel);
    expect(second.items.findIndex((i) => i.id === 'WL-P')).toBe(
      second.items.findIndex((i) => i.id === 'WL-B') + 1,
    );
    // The pin is re-derived every refresh, so the stored placement stays the
    // blocker's OWN content-derived one (never the pin-forced group).
    expect(second.placements.get('WL-P')!.groupLabel).toBe('Medium Idea');
    expect(second.placements.get('WL-P')!.group).toBe(first.placements.get('WL-P')!.group);
  });

  it('AC5: a stable group number keeps collapse state attached to the same work', () => {
    const first = refresh(fixture());
    const mediumGroup = first.placements.get('WL-MED-PLAN')!.group;
    const state = new WorkItemListState(regroupWorkItems(fixture(), 3), { rows: 40, cols: 120 });
    state.toggleGroupCollapse(mediumGroup);

    // Refresh with set churn (an unrelated item appears) — the collapsed group
    // number must still address the same section.
    const second = refresh(
      [...fixture(), makeItem('WL-EXTRA', { stage: 'idea', priority: 'low' })],
      first.placements,
    );
    state.refreshItems(
      regroupWorkItemsWithPlacements(
        [...fixture(), makeItem('WL-EXTRA', { stage: 'idea', priority: 'low' })],
        3,
        undefined,
        first.placements,
      ).items,
    );

    expect(second.placements.get('WL-MED-PLAN')!.group).toBe(mediumGroup);
    expect(state.collapsedGroups.has(mediumGroup)).toBe(true);
  });

  it('AC6: placement is a pure function of (items, maxGroups, prior) — an incoherent or stale prior fails open', () => {
    // A prior for an id that is no longer visible, and a prior whose material
    // inputs no longer match, are both simply re-placed from content.
    const stale: Map<string, Placement> = new Map([
      ['WL-GONE', { group: 9, groupLabel: 'High Group 9', keyFilesHash: 'x', sectionKey: 'high:group' }],
      ['WL-A', { group: 4, groupLabel: 'High Group 4', keyFilesHash: 'stale', sectionKey: 'medium:group' }],
    ]);
    const items = [makeItem('WL-A', { stage: 'plan_complete', priority: 'medium' })];
    const result = regroupWorkItemsWithPlacements(items, 3, undefined, stale);
    expect(result.items[0].group).toBe(1);
    expect(result.placements.has('WL-GONE')).toBe(false);

    // A prior claiming a section that the item no longer belongs to is a
    // material change (its band/section moved) → re-place in the new section.
    const moved: Map<string, Placement> = new Map([
      ['WL-A', { group: 1, groupLabel: 'High Group 1', keyFilesHash: hashKeyFiles(['src/wl-a.ts']), sectionKey: 'high:group' }],
    ]);
    const reprioritised = [makeItem('WL-A', { stage: 'plan_complete', priority: 'medium' })];
    const after = regroupWorkItemsWithPlacements(reprioritised, 3, undefined, moved);
    expect(after.items[0].groupLabel).toBe('Medium Group 1');
  });

  it('an empty or absent prior placement reproduces the set-derived grouping exactly', () => {
    const items = fixture();
    const absent = regroupWorkItemsWithPlacements(items, 3);
    const empty = regroupWorkItemsWithPlacements(items, 3, undefined, new Map());

    expect(empty.items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`)).toEqual(
      absent.items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`),
    );
    // …and the sticky path over those placements reproduces the same list.
    const sticky = regroupWorkItemsWithPlacements(items, 3, undefined, absent.placements);
    expect(sticky.items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`)).toEqual(
      absent.items.map((i) => `${i.id}|${i.group}|${i.groupLabel}`),
    );
  });
});

describe('hashKeyFiles / sectionKeyFor (WL-0MXHUOV2K0018RZI)', () => {
  it('hashes the Key Files list order- and duplicate-insensitively', () => {
    expect(hashKeyFiles(['src/b.ts', 'src/a.ts'])).toBe(hashKeyFiles(['src/a.ts', 'src/b.ts']));
    expect(hashKeyFiles(['src/a.ts', 'src/a.ts'])).toBe(hashKeyFiles(['src/a.ts']));
    expect(hashKeyFiles([])).toBe(hashKeyFiles([]));
  });

  it('changes the hash when a path is added or removed (the one material trigger)', () => {
    const before = hashKeyFiles(['src/a.ts']);
    expect(hashKeyFiles(['src/a.ts', 'src/b.ts'])).not.toBe(before);
    expect(hashKeyFiles(['src/c.ts'])).not.toBe(before);
    expect(hashKeyFiles([])).not.toBe(before);
  });

  it('distinguishes path splits that would collide without a separator', () => {
    expect(hashKeyFiles(['ab', 'c'])).not.toBe(hashKeyFiles(['a', 'bc']));
  });

  it('maps items onto their stage section key', () => {
    expect(sectionKeyFor({ stage: 'plan_complete', priority: 'high' })).toBe('high:group');
    expect(sectionKeyFor({ stage: 'plan_complete', priority: 'high', status: 'in-progress' })).toBe('high:group');
    expect(sectionKeyFor({ stage: 'intake_complete', priority: 'medium' })).toBe('medium:group');
    expect(sectionKeyFor({ stage: 'idea', priority: 'low' })).toBe('low:idea');
    expect(sectionKeyFor({ stage: 'custom', priority: 'low' })).toBe('low:other');
    expect(sectionKeyFor({ stage: 'plan_complete', priority: 'critical' })).toBe('critical:group');
    // Unknown priority falls back to the medium band, exactly like grouping.
    expect(sectionKeyFor({ stage: 'idea' })).toBe('medium:idea');
    // In Review is one global section whatever the priority.
    expect(sectionKeyFor({ stage: 'in_review', priority: 'critical' })).toBe('in_review');
  });
});
