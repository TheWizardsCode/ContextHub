/**
 * Unit tests for the form-page context helpers in `worklist.meta.ts`
 * (WL-0MX4IN4ZY001B45I):
 *
 *   - `buildFormMetaRows` reuses `buildMetaRows` and keeps only the
 *     comment/context-relevant fields (ID, Title, Status, Stage, Priority,
 *     Assignee), in that order, dropping incidental rows.
 *   - `buildFormContextSummary` condenses a markdown description into a
 *     single capped line, stripping heading markers and collapsing whitespace.
 *
 * Run: npx vitest run packages/herdr/src/worklist-form-context.test.ts
 */

import { describe, it, expect } from 'vitest';
import { buildFormContextSummary, buildFormMetaRows } from './worklist.meta.js';
import type { WorkItem } from './fetcher.js';

const ITEM: WorkItem = {
  id: 'TEST-1',
  title: 'Fix the thing',
  status: 'open',
  stage: 'plan_complete',
  priority: 'high',
  assignee: 'producer',
  issueType: 'feature',
  risk: 'Low',
  effort: 'Small',
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-02T00:00:00.000Z',
  description: 'A description.',
};

describe('buildFormMetaRows', () => {
  it('keeps only the context-relevant fields in a stable order', () => {
    const labels = buildFormMetaRows(ITEM, true).map(([label]) => label);
    expect(labels).toEqual(['ID', 'Title', 'Status', 'Stage', 'Priority', 'Assignee']);
  });

  it('drops incidental metadata (type, risk, effort, timestamps)', () => {
    const labels = new Set(buildFormMetaRows(ITEM, true).map(([label]) => label));
    for (const incidental of ['Type', 'Risk', 'Effort', 'Created', 'Updated']) {
      expect(labels.has(incidental)).toBe(false);
    }
  });

  it('omits unset fields (no Assignee row when the item is unassigned)', () => {
    const rows = buildFormMetaRows({ ...ITEM, assignee: '' }, true);
    expect(rows.map(([label]) => label)).not.toContain('Assignee');
  });

  it('carries the values through from buildMetaRows', () => {
    const map = new Map(buildFormMetaRows(ITEM, true));
    expect(map.get('ID')).toBe('TEST-1');
    // Title carries the shared `[assignee] ` prefix.
    expect(map.get('Title')).toBe('[producer] Fix the thing');
    expect(map.get('Status')).toBe('open');
    expect(map.get('Stage')).toBe('plan_complete');
    expect(map.get('Priority')).toBe('high');
    expect(map.get('Assignee')).toBe('producer');
  });
});

describe('buildFormContextSummary', () => {
  it('returns undefined for an empty description', () => {
    expect(buildFormContextSummary('')).toBeUndefined();
    expect(buildFormContextSummary('   \n  ')).toBeUndefined();
    expect(buildFormContextSummary(undefined)).toBeUndefined();
  });

  it('strips markdown heading markers', () => {
    expect(buildFormContextSummary('# Intake Brief\n\nSome text.')).toBe(
      'Intake Brief Some text.',
    );
  });

  it('collapses runs of whitespace into a single line', () => {
    expect(buildFormContextSummary('line one\n\nline   two\tthree')).toBe(
      'line one line two three',
    );
  });

  it('caps long descriptions with an ellipsis', () => {
    const long = 'x'.repeat(500);
    const summary = buildFormContextSummary(long, 100);
    expect(summary).toBeDefined();
    expect(summary!.length).toBeLessThanOrEqual(101);
    expect(summary!.endsWith('…')).toBe(true);
  });

  it('leaves a short description unchanged', () => {
    expect(buildFormContextSummary('A short description.', 300)).toBe('A short description.');
  });
});
