/**
 * packages/herdr/src/background-failure.test.ts — classification of a
 * background (`open_pane: false`) dispatch failure, its operator-facing
 * wording, and the retry-eligibility matrix (WL-0MXF5H3OE00106SL).
 *
 * Regression coverage for the reported 2026-12-08 defect: a user-fired
 * `u p c` (priority → critical) shortcut fired against a held mutation lock,
 * failed with `Failed to acquire file lock … (30000ms timeout)` and the user
 * saw nothing change and no durable explanation (AC5a/AC5b).
 */

import { describe, it, expect } from 'vitest';

import {
  BACKGROUND_RETRY_DELAYS_MS,
  classifyBackgroundFailure,
  createBackgroundFailureNotice,
  isRetryableBackgroundCommand,
} from './background-failure.js';

/** The stderr `wl` writes when the mutation lock cannot be acquired. */
const LOCK_TIMEOUT_EXCERPT = [
  'Error: Failed to acquire file lock /home/u/project/.worklog/mutation.lock after 30000ms timeout',
  'Holder: pid 4242 (wl sync)',
  "Run 'wl unlock' to remove a stale lock.",
].join('\n');

describe('classifyBackgroundFailure', () => {
  it('returns null for a clean (exit 0) run so nothing is reported', () => {
    expect(
      classifyBackgroundFailure('wl update WL-1 --priority critical', 0, null, '', '/tmp/x.log'),
    ).toBeNull();
  });

  it('maps a lock-acquire timeout to the actionable busy message (AC2)', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1 --priority critical',
      1,
      null,
      LOCK_TIMEOUT_EXCERPT,
      '/tmp/herdr-background-logs/run.log',
    );
    expect(failure).not.toBeNull();
    expect(failure?.kind).toBe('lock-timeout');
    // Actionable: says busy, says the change did not apply, says retry.
    expect(failure?.body).toMatch(/busy/i);
    expect(failure?.body).toMatch(/not applied/i);
    expect(failure?.body).toMatch(/retry/i);
    // The raw `wl` advice is wrong for the live-sync holder case — it must
    // never reach the operator (WL-0MLZJ6J500NLB8FI).
    expect(failure?.body).not.toMatch(/wl unlock/i);
  });

  it('carries the command and the log path for a lock timeout (AC1)', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1 --priority critical',
      1,
      null,
      LOCK_TIMEOUT_EXCERPT,
      '/tmp/herdr-background-logs/run.log',
    );
    expect(failure?.body).toContain('wl update WL-1 --priority critical');
    expect(failure?.body).toContain('exit 1');
    expect(failure?.body).toContain('/tmp/herdr-background-logs/run.log');
  });

  it('surfaces command, exit reason and log path for a generic failure (AC1, AC5a)', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1 --priority low',
      5,
      null,
      'Error: no such work item',
      '/tmp/herdr-background-logs/run.log',
    );
    expect(failure?.kind).toBe('generic');
    expect(failure?.body).toContain('wl update WL-1 --priority low');
    expect(failure?.body).toContain('exit 5');
    expect(failure?.body).toContain('/tmp/herdr-background-logs/run.log');
    expect(failure?.body).toContain('no such work item');
  });

  it('reports a termination signal when there is no exit code', () => {
    const failure = classifyBackgroundFailure('wl update WL-1', null, 'SIGTERM', null, '/tmp/x.log');
    expect(failure?.kind).toBe('generic');
    expect(failure?.body).toContain('signal SIGTERM');
  });

  it('keeps a generic failure body bounded when the excerpt is long', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1',
      1,
      null,
      'x'.repeat(5_000),
      '/tmp/x.log',
    );
    expect(failure!.body.length).toBeLessThan(600);
  });

  it('does not mistake an unrelated timeout for a lock timeout', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1',
      1,
      null,
      'Error: request timeout after 30000ms',
      '/tmp/x.log',
    );
    expect(failure?.kind).toBe('generic');
  });
});

describe('createBackgroundFailureNotice', () => {
  it('builds a dismissable notice keyed by the per-run log path', () => {
    const failure = classifyBackgroundFailure(
      'wl update WL-1 --priority critical',
      1,
      null,
      LOCK_TIMEOUT_EXCERPT,
      '/tmp/herdr-background-logs/a.log',
    )!;
    const notice = createBackgroundFailureNotice(
      'wl update WL-1 --priority critical',
      failure,
      '/tmp/herdr-background-logs/a.log',
    );
    expect(notice.kind).toBe('lock-timeout');
    expect(notice.title).toBe(failure.title);
    expect(notice.body).toBe(failure.body);
    expect(notice.command).toBe('wl update WL-1 --priority critical');
    expect(notice.logPath).toBe('/tmp/herdr-background-logs/a.log');
    // Distinct dispatches (distinct log paths) are distinct notices, so a
    // dismissed notice never suppresses a newer failure.
    expect(notice.key).toBe('/tmp/herdr-background-logs/a.log');
  });
});

describe('isRetryableBackgroundCommand — idempotent updates only (AC3)', () => {
  it.each([
    'wl update WL-1 --priority critical',
    '!!wl update WL-1 --priority high',
    '!wl update WL-1 --assignee ""',
    '  wl update WL-1 --stage plan_complete',
  ])('accepts the idempotent update command %j', (command) => {
    expect(isRetryableBackgroundCommand(command)).toBe(true);
  });

  it.each([
    'wl create "a new item" --json',
    'wl comment add WL-1 --comment hi',
    '/skill:implement WL-1',
    '/intake',
    'git push origin dev',
    'wl updates',
    'wl',
  ])('rejects the non-idempotent or unrelated command %j', (command) => {
    expect(isRetryableBackgroundCommand(command)).toBe(false);
  });
});

describe('BACKGROUND_RETRY_DELAYS_MS', () => {
  it('retries after 2s then 5s — three attempts in total, never an endless loop', () => {
    expect(BACKGROUND_RETRY_DELAYS_MS).toEqual([2_000, 5_000]);
  });
});
