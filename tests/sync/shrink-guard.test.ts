/**
 * Pure-function tests for the fail-closed full-snapshot shrink guard
 * (WL-0MXIGVMQQ007LCVT, extending WL-0MXIGUY0B008JJFK).
 *
 * The guard decides whether a full snapshot that is about to be pushed would
 * shrink a populated remote by an order of magnitude. The end-to-end coverage
 * lives in `tests/cli/sync-divergence-detection.test.ts` (real git, real
 * remote); these tests drive the *real* exported decision function over an
 * input matrix, so the threshold boundaries and the per-record-type comparison
 * are pinned without spawning a CLI process.
 *
 * Why per record type: an aggregate (items + comments) comparison lets a
 * snapshot that lost every item slip through when its comment count happens to
 * lift the total above the ratio — the populated type would still be wiped.
 * The guard therefore refuses when *either* populated type falls below the
 * ratio, and the verdict names every offending type so the error is actionable.
 *
 * The function lives in `src/sync/shrink-guard.ts` (not the frozen
 * `src/sync.ts` barrel surface pinned by `tests/sync/split-guard.test.ts`), so
 * it is imported from its module path.
 */

import { describe, it, expect } from 'vitest';
import {
  SHRINK_GUARD_MIN_REMOTE_RECORDS,
  SHRINK_GUARD_RATIO,
  describeShrinkShortfalls,
  evaluateFullSnapshotShrink,
} from '../../src/sync/shrink-guard.js';

describe('shrink guard — thresholds', () => {
  it('pins the documented threshold constants', () => {
    // The operator-facing docs quote these two numbers; a silent retune must
    // fail here so the docs and the guard change together.
    expect(SHRINK_GUARD_MIN_REMOTE_RECORDS).toBe(100);
    expect(SHRINK_GUARD_RATIO).toBe(10);
  });

  it('does not guard an empty remote', () => {
    const verdict = evaluateFullSnapshotShrink(
      { items: 0, comments: 0 },
      { items: 0, comments: 0 },
    );
    expect(verdict.refused).toBe(false);
    expect(verdict.shortfalls).toEqual([]);
  });

  it('does not guard a remote below the populated-record threshold', () => {
    // 99 remote items is a tiny store: a legitimate small-project re-anchor
    // must push even when the snapshot carries none of them.
    const verdict = evaluateFullSnapshotShrink(
      { items: 0, comments: 0 },
      { items: SHRINK_GUARD_MIN_REMOTE_RECORDS - 1, comments: 0 },
    );
    expect(verdict.refused).toBe(false);
  });

  it('guards a remote at exactly the populated-record threshold', () => {
    const verdict = evaluateFullSnapshotShrink(
      { items: 0, comments: 0 },
      { items: SHRINK_GUARD_MIN_REMOTE_RECORDS, comments: 0 },
    );
    expect(verdict.refused).toBe(true);
    expect(verdict.shortfalls).toEqual([
      { kind: 'items', snapshot: 0, remote: SHRINK_GUARD_MIN_REMOTE_RECORDS },
    ]);
  });

  it('allows exactly one tenth of the remote (the guard is strictly below the ratio)', () => {
    // 12 of 120 is exactly 1/10: the documented "less than one tenth" rule
    // permits it.
    expect(
      evaluateFullSnapshotShrink({ items: 12, comments: 0 }, { items: 120, comments: 0 }).refused,
    ).toBe(false);
  });

  it('refuses one record below one tenth of the remote', () => {
    expect(
      evaluateFullSnapshotShrink({ items: 11, comments: 0 }, { items: 120, comments: 0 }).refused,
    ).toBe(true);
  });
});

describe('shrink guard — legitimate full snapshots', () => {
  it('allows a snapshot equal to the remote', () => {
    expect(
      evaluateFullSnapshotShrink({ items: 120, comments: 40 }, { items: 120, comments: 40 })
        .refused,
    ).toBe(false);
  });

  it('allows a snapshot larger than the remote', () => {
    expect(
      evaluateFullSnapshotShrink({ items: 500, comments: 0 }, { items: 120, comments: 0 })
        .refused,
    ).toBe(false);
  });

  it('allows a comments-only snapshot when the remote holds no comments', () => {
    expect(
      evaluateFullSnapshotShrink({ items: 200, comments: 0 }, { items: 120, comments: 0 })
        .refused,
    ).toBe(false);
  });
});

describe('shrink guard — per record type (aggregate masking)', () => {
  it('refuses when the item count is wiped even though comments lift the total', () => {
    // Aggregate: 20 of 140 records is ~14% (would pass a mixed sum test), but
    // every one of the 120 remote items would be lost.
    const verdict = evaluateFullSnapshotShrink(
      { items: 0, comments: 20 },
      { items: 120, comments: 20 },
    );
    expect(verdict.refused).toBe(true);
    expect(verdict.shortfalls).toEqual([{ kind: 'items', snapshot: 0, remote: 120 }]);
  });

  it('refuses when the comment count is wiped even though items lift the total', () => {
    const verdict = evaluateFullSnapshotShrink(
      { items: 20, comments: 0 },
      { items: 20, comments: 120 },
    );
    expect(verdict.refused).toBe(true);
    expect(verdict.shortfalls).toEqual([{ kind: 'comments', snapshot: 0, remote: 120 }]);
  });

  it('names every offending type, items before comments', () => {
    const verdict = evaluateFullSnapshotShrink(
      { items: 1, comments: 2 },
      { items: 120, comments: 130 },
    );
    expect(verdict.refused).toBe(true);
    expect(verdict.shortfalls).toEqual([
      { kind: 'items', snapshot: 1, remote: 120 },
      { kind: 'comments', snapshot: 2, remote: 130 },
    ]);
  });

  it('does not report a type whose remote population is below the threshold', () => {
    // 99 remote comments are unpopulated: only the wiped item type is named.
    const verdict = evaluateFullSnapshotShrink(
      { items: 0, comments: 0 },
      { items: 120, comments: 99 },
    );
    expect(verdict.shortfalls).toEqual([{ kind: 'items', snapshot: 0, remote: 120 }]);
  });

  it('applies the ratio boundary per type for comments', () => {
    expect(
      evaluateFullSnapshotShrink({ items: 0, comments: 12 }, { items: 0, comments: 120 })
        .refused,
    ).toBe(false);
    expect(
      evaluateFullSnapshotShrink({ items: 0, comments: 11 }, { items: 0, comments: 120 })
        .refused,
    ).toBe(true);
  });
});

describe('shrink guard — actionable shortfall description', () => {
  it('names both counts for a single offending type', () => {
    const verdict = evaluateFullSnapshotShrink({ items: 2, comments: 0 }, { items: 120, comments: 0 });
    const text = describeShrinkShortfalls(verdict.shortfalls);
    expect(text).toContain('2 work item');
    expect(text).toContain('120');
  });

  it('names every offending type in one description', () => {
    const verdict = evaluateFullSnapshotShrink(
      { items: 1, comments: 2 },
      { items: 120, comments: 130 },
    );
    const text = describeShrinkShortfalls(verdict.shortfalls);
    expect(text).toContain('1 work item');
    expect(text).toContain('2 comment');
    expect(text).toContain('120');
    expect(text).toContain('130');
  });
});
