/**
 * src/sync/types.ts — shared type declarations of the sync module.
 *
 * Concern: the public data shapes exchanged by sync — the git target a sync
 * pushes to / pulls from, the merge options and result, the author-identity
 * gate inputs and outputs and the delta-replay result. These are the leaf
 * declarations every other sync concern depends on, so they live here to keep
 * `src/sync.ts` a thin barrel.
 *
 * Moved verbatim from `src/sync.ts` (WL-0MVP9PCOU004L8HN, child 2 of 6 of the
 * WL-0MVGKGMU400631VZ `src/sync.ts` decomposition). Move-only: no member
 * added, removed or re-typed; optionality and doc comments preserved.
 * `MergeOptions` lives here (not in `merge-utils.ts`) so the merge primitives
 * can import it without a barrel round-trip.
 */

import type { WorkItem, Comment, ConflictDetail, DependencyEdge, AuditResult, AcceptanceCriterion } from '../types.js';
import type { ClaimHoldDecision } from '../claim-hold.js';
import type { SyncPhaseTimings } from '../sync-phase-timings.js';
import type { FileLockInfo } from '../file-lock.js';

export interface GitTarget {
  remote: string;
  branch: string; // may be a branch name or a full ref (e.g. refs/worklog/data)
}

/**
 * Result of a sync operation
 */
export interface SyncResult {
  itemsAdded: number;
  itemsUpdated: number;
  itemsUnchanged: number;
  commentsAdded: number;
  commentsUnchanged: number;
  conflicts: string[]; // Legacy text-based conflicts (for backward compatibility)
  conflictDetails: ConflictDetail[]; // Detailed conflict information
  /**
   * Held-claim downgrades the sync refused to write (SA-0MVE34D9B005TUYJ).
   * Empty unless a claim landed during the sync window or a stale remote row
   * tried to downgrade a held claim. Present for the sync log / `--json`.
   */
  claimHolds?: ClaimHoldDecision[];
  /**
   * Dependency edges the persist step could not store locally, formatted
   * `fromId->toId` (WL-0MWXIT6H3006TY2I AC5). Typically a `foreign → local`
   * edge, whose owner is not a local item and which the `dependency_edges`
   * `fromId` foreign key rejects. Present for the sync log / `--json` so edge
   * loss is never silent; absent/empty when nothing was dropped.
   */
  droppedEdges?: string[];
  /**
   * Wall-clock milliseconds per sync phase (`pull`, `persist-items`,
   * `persist-comments`, `export`, `push` — {@link SyncPhaseTimings}).
   * Populated by `performSync` so the `--json` summary and the sync log can
   * attribute the wall-clock cost (WL-0MVK6SD5O001K901). Skipped phases
   * report 0 rather than disappearing.
   */
  phaseTimings?: SyncPhaseTimings;
  /**
   * Set when the host-scoped push semaphore was busy, so this sync **deferred**
   * its push instead of overlapping another `wl` push to the same remote host
   * (WL-0MXIHZJ6T003L3I3). A deferral is a success: the local JSONL and the
   * export watermarks are left untouched so the next sync publishes the same
   * data. `holder` identifies the process that held the slot (`pid`,
   * `hostname`, `acquiredAt`) so an operator can see why nothing was pushed.
   */
  pushDeferred?: PushDeferral;
}

/** Why (and for whom) a sync deferred its push (WL-0MXIHZJ6T003L3I3). */
export interface PushDeferral {
  /** Human-readable reason, naming the contended host. */
  reason: string;
  /** Normalised remote host key the semaphore is scoped to. */
  host: string;
  /** Holder of the busy push slot, when its lock file was readable. */
  holder: FileLockInfo | null;
  /** Lock file that was busy (the slot the deferring sync would have taken). */
  lockPath: string;
}

export interface MergeOptions {
  defaultValueFields?: Array<keyof WorkItem>;
  sameTimestampStrategy?: 'lexicographic' | 'local' | 'remote';
  /** When true, allow remote defaults to overwrite local non-defaults (accept regressions). Default: false. */
  acceptRegressions?: boolean;
}

export interface IncomingCommit {
  hash: string;         // short commit hash (e.g. '5fc880a')
  authorEmail: string;  // may be '' when the commit has an empty author email
}

export type SyncAllowedAuthors = string[] | null | boolean;

export interface AuthorIdentityOptions {
  remoteTrackingRef: string;     // e.g. refs/worklog/remotes/origin/worklog/data
  expectedAuthorEmail?: string;  // repo `git config user.email`; undefined = not configured
  allowForeignAuthor?: boolean;  // `wl sync --allow-foreign-author` (legacy override)
  allowedAuthors?: SyncAllowedAuthors; // whitelist: []=strict, string[]=allow listed, null/true=allow all
}

export interface AuthorIdentityViolation {
  commit: string;
  authorEmail: string;
  reason: 'empty-email' | 'foreign-email';
}

export interface AuthorIdentityResult {
  allowed: boolean;
  violations: AuthorIdentityViolation[];
  message: string;   // refusal message naming the offending commit(s) + remote ref; '' when allowed
}

/**
 * Inputs to the push-side identity guard (WL-0MWGO58KL00187CO) — the outbound
 * mirror of {@link AuthorIdentityOptions}: which identity is about to author a
 * worklog-data commit, and whether the operator opted into a one-off override.
 */
export interface PushAuthorityOptions {
  /** Effective `git config user.email`; read from git when omitted. */
  effectiveEmail?: string;
  /** Configured/expected store identity (informational; sentinels are refused regardless). */
  configuredEmail?: string;
  /** `wl sync --allow-sentinel-author` — never bypasses the empty-email refusal. */
  allowSentinelAuthor?: boolean;
  /** `syncAllowedAuthors` — non-sentinel allow-listed identities are never refused. */
  allowedAuthors?: SyncAllowedAuthors;
}

/**
 * Verdict of the push-side identity guard (WL-0MWGO58KL00187CO). Pure and
 * deterministic, so a dry-run and a real sync reach the same decision.
 */
export interface PushAuthorityResult {
  /** True when a worklog-data commit may be authored under this identity. */
  allowed: boolean;
  /** Machine-readable refusal reason; '' when allowed. */
  reason: '' | 'empty-email' | 'sentinel-identity';
  /** Normalized offending identity; '' when allowed or empty. */
  identity: string;
  /** True when a sentinel was deliberately overridden via `allowSentinelAuthor`. */
  bypassed: boolean;
  /** Operator-facing refusal naming the identity + remedy; '' when allowed. */
  message: string;
}

/**
 * Result of reconstructing a remote worklog stream from ref history.
 */
export interface DeltaReplayResult {
  items: WorkItem[];
  comments: Comment[];
  dependencyEdges: DependencyEdge[];
  auditResults: AuditResult[];
  /** Acceptance criteria reconstructed from the replayed history (WL-0MWXJGXSM009QA25). */
  acceptanceCriteria: AcceptanceCriterion[];
}
