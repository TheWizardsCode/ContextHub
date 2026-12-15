/**
 * src/sync/shrink-guard.ts — fail-closed full-snapshot shrink guard.
 *
 * The divergence repair repairs a remote that is missing local records. The
 * reverse failure is just as destructive: a full snapshot rebuilt from a
 * partial or near-empty local store pushing fewer records over a POPULATED
 * remote, shrinking it by an order of magnitude (the incident where the remote
 * kept reverting to eight items). A count comparison cannot repair that — the
 * missing records are simply not in this store — so the push fails closed.
 *
 * The decision lives here as a pure function so its boundaries are pinned
 * without spawning a CLI process (`tests/sync/shrink-guard.test.ts`); the
 * end-to-end wiring (refusal before any local write, `--accept-shrink`
 * override, sync-log lines) is covered by
 * `tests/cli/sync-divergence-detection.test.ts`.
 *
 * The comparison is PER RECORD TYPE. An aggregate (items + comments) check
 * lets a snapshot that lost every item slip through whenever its comment count
 * lifts the total above the ratio — the populated type would still be wiped.
 *
 * Extracted from `src/commands/sync.ts` (WL-0MXIGVMQQ007LCVT), extending the
 * test-first guard added by WL-0MXIGUY0B008JJFK.
 */

/** Record types the guard compares (the two that define a snapshot's size). */
export type ShrinkRecordKind = 'items' | 'comments';

/** Item/comment counts for one side of the comparison. */
export interface ShrinkRecordCounts {
  items: number;
  comments: number;
}

/** One record type whose count would fall below the guard ratio. */
export interface ShrinkShortfall {
  kind: ShrinkRecordKind;
  /** How many records of this type the full snapshot would carry. */
  snapshot: number;
  /** How many records of this type the remote currently holds. */
  remote: number;
}

/** The guard's verdict for one candidate full snapshot. */
export interface ShrinkVerdict {
  /** True when the snapshot would shrink at least one populated record type. */
  refused: boolean;
  /** Every offending record type, `items` before `comments` (empty ⇒ not refused). */
  shortfalls: ShrinkShortfall[];
}

/**
 * A remote holding fewer than this many records of a type is treated as
 * unpopulated and never guarded: a fresh/small project re-anchoring its own
 * remote is normal, and tiny counts make the ratio meaningless.
 */
export const SHRINK_GUARD_MIN_REMOTE_RECORDS = 100;

/**
 * The guard refuses a snapshot carrying less than `1 / SHRINK_GUARD_RATIO` of
 * a populated remote's records (strictly less: exactly one tenth is allowed).
 */
export const SHRINK_GUARD_RATIO = 10;

/**
 * Decide whether a full snapshot must be refused because it would shrink a
 * populated remote by an order of magnitude.
 *
 * @param snapshot - record counts the full snapshot would carry (the merged set)
 * @param remote - record counts on the remote tip, before any local filtering
 */
export function evaluateFullSnapshotShrink(
  snapshot: ShrinkRecordCounts,
  remote: ShrinkRecordCounts,
): ShrinkVerdict {
  const shortfalls: ShrinkShortfall[] = [];
  for (const kind of ['items', 'comments'] as const) {
    const remoteCount = remote[kind];
    if (remoteCount < SHRINK_GUARD_MIN_REMOTE_RECORDS) continue;
    if (snapshot[kind] * SHRINK_GUARD_RATIO < remoteCount) {
      shortfalls.push({ kind, snapshot: snapshot[kind], remote: remoteCount });
    }
  }
  return { refused: shortfalls.length > 0, shortfalls };
}

/**
 * Render the offending types as one operator-facing clause naming both counts,
 * e.g. `1 work item(s) where the remote holds 120`. Every offending type is
 * named so a refusal is actionable from its message alone.
 */
export function describeShrinkShortfalls(shortfalls: ShrinkShortfall[]): string {
  return shortfalls
    .map(({ kind, snapshot, remote }) => {
      const label = kind === 'items' ? 'work item(s)' : 'comment(s)';
      return `${snapshot} ${label} where the remote holds ${remote}`;
    })
    .join(' and ');
}
