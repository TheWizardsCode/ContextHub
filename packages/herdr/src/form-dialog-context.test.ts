/**
 * Unit tests for the optional form-page context header and the submit guard
 * (WL-0MX4IN4ZY001B45I).
 *
 * `FormContext` is a reusable capability of the shared form page: a caller may
 * supply metadata rows and a description summary to render above the input
 * fields, plus an optional validation guard that keeps the form open. These
 * tests lock the contract without depending on the worklist:
 *
 *   - metadata rows and the summary render above the fields;
 *   - the summary is line-capped with a `… (N more lines)` marker;
 *   - a validation error blocks submission, does not fire `onSubmit`, and is
 *     rendered;
 *   - a valid re-submit clears the error and fires `onSubmit`;
 *   - a context-free form renders exactly as before (no context heading).
 *
 * Run: npx vitest run packages/herdr/src/form-dialog-context.test.ts
 */

import { describe, it, expect, vi } from 'vitest';
import { FormState, type FormContext } from './form-dialog.js';

const visible = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '');

function makeForm(
  context?: FormContext,
  onSubmit: (result: string) => void = () => {},
): FormState {
  return new FormState(
    '!!wl comment add <id> --comment <comment> --author producer',
    'Add a comment to the selected work item (c c).',
    [{ name: 'comment', default: '' }],
    onSubmit,
    () => {},
    context,
  );
}

describe('FormState context header (WL-0MX4IN4ZY001B45I)', () => {
  it('renders metadata rows above the comment field', () => {
    const state = makeForm({
      metadataRows: [
        ['ID', 'TEST-1'],
        ['Title', 'Fix the thing'],
        ['Status', 'open'],
        ['Stage', 'plan_complete'],
        ['Priority', 'high'],
        ['Assignee', 'producer'],
      ],
      summary: 'A short description of the work item.',
    });

    const out = visible(state.render(100, 30));
    for (const expected of [
      'ID: TEST-1',
      'Title: Fix the thing',
      'Status: open',
      'Stage: plan_complete',
      'Priority: high',
      'Assignee: producer',
      'A short description of the work item.',
    ]) {
      expect(out).toContain(expected);
    }

    // Context appears above the field label.
    const idIdx = out.indexOf('ID: TEST-1');
    const commentIdx = out.indexOf('comment:');
    expect(idIdx).toBeGreaterThanOrEqual(0);
    expect(commentIdx).toBeGreaterThan(idIdx);
  });

  it('renders the summary under a Summary: label', () => {
    const state = makeForm({ summary: 'Some description text here.' });
    const out = visible(state.render(100, 30));
    expect(out).toContain('Summary: Some description text here.');
  });

  it('caps the summary at summaryMaxLines with a more-lines marker', () => {
    // A summary long enough to wrap well past two lines at width 40.
    const long = 'word '.repeat(60).trim();
    const state = makeForm({ summary: long, summaryMaxLines: 2 });
    const out = visible(state.render(40, 30));
    expect(out).toMatch(/… \(\d+ more lines?\)/);
  });

  it('does not render any context heading when no context is supplied', () => {
    const state = makeForm(undefined);
    const out = visible(state.render(100, 30));
    // Existing layout is preserved: field label present, no injected summary.
    expect(out).toContain('comment:');
    expect(out).not.toContain('Summary:');
  });
});

describe('FormState submit guard (WL-0MX4IN4ZY001B45I)', () => {
  it('blocks submission and renders the message when validate returns an error', () => {
    const onSubmit = vi.fn();
    const state = makeForm(
      {
        validate: (values) =>
          (values.comment ?? '').trim() === '' ? 'Comment cannot be empty.' : null,
      },
      onSubmit,
    );

    const result = state.handleInput('\r');
    expect(result.type).toBe('none');
    expect(onSubmit).not.toHaveBeenCalled();
    expect(visible(state.render(100, 30))).toContain('Comment cannot be empty.');
  });

  it('rejects a whitespace-only comment', () => {
    const onSubmit = vi.fn();
    const state = makeForm(
      {
        validate: (values) =>
          (values.comment ?? '').trim() === '' ? 'Comment cannot be empty.' : null,
      },
      onSubmit,
    );
    state.insertIntoActiveField('   \n\t ');
    const result = state.handleInput('\r');
    expect(result.type).toBe('none');
    expect(onSubmit).not.toHaveBeenCalled();
  });

  it('submits once the comment is non-empty and clears the error', () => {
    const onSubmit = vi.fn();
    const state = makeForm(
      {
        validate: (values) =>
          (values.comment ?? '').trim() === '' ? 'Comment cannot be empty.' : null,
      },
      onSubmit,
    );

    // Blocked first…
    expect(state.handleInput('\r').type).toBe('none');
    // …then a real comment submits.
    state.insertIntoActiveField('Looks good');
    const result = state.handleInput('\r');
    expect(result.type).toBe('submitted');
    expect(onSubmit).toHaveBeenCalledTimes(1);
    expect(onSubmit).toHaveBeenCalledWith(
      "!!wl comment add <id> --comment 'Looks good' --author producer",
    );
  });

  it('permits submission when no validate guard is supplied', () => {
    const onSubmit = vi.fn();
    const state = makeForm(undefined, onSubmit);
    expect(state.handleInput('\r').type).toBe('submitted');
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
});

describe('FormState with context still honours Esc / cancel', () => {
  it('cancels with Esc and never fires onSubmit', () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    const state = new FormState(
      '!!wl comment add <id> --comment <comment> --author producer',
      'Add a comment',
      [{ name: 'comment', default: '' }],
      onSubmit,
      onCancel,
      { metadataRows: [['ID', 'TEST-1']] },
    );
    state.insertIntoActiveField('draft');
    expect(state.handleInput('\x1b').type).toBe('cancelled');
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(onSubmit).not.toHaveBeenCalled();
  });
});
