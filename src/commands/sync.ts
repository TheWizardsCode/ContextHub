/**
 * Sync command - Sync work items with git repository
 */

import type { Command } from 'commander';
import type { PluginContext } from '../plugin-types.js';
import type { SyncOptions, SyncDebugOptions } from '../cli-types.js';
import type { WorkItem, Comment, DependencyEdge, AcceptanceCriterion } from '../types.js';
import type { GitTarget, SyncResult } from '../sync.js';
import { getRemoteDataFileContent, getRemoteDataFileContentWithRef, gitPushDataFileToBranch, mergeWorkItems, mergeComments, mergeDependencyEdges, assertDataFileInCwdRepo, filterRemoteDataByPrefix, enforceAuthorIdentityGate, getConfiguredUserEmail, getRemoteTrackingRefSha, readLastSyncedRef, writeLastSyncedRef, replayRemoteDeltaChain } from '../sync.js';
import { enforcePushAuthorIdentity } from '../sync/author-identity.js';
// `isAncestorOf` is the delta-tip lineage probe (WL-0MXF5GLUX000E8HY). It is
// imported from its family module rather than the frozen `../sync.js` barrel
// surface (tests/sync/sync.split-baseline.json): like `escapeShellArg` and
// `enforcePushAuthorIdentity` above, it is internal plumbing, not public API.
import { isAncestorOf } from '../sync/refs.js';
import { DEFAULT_GIT_REMOTE, DEFAULT_GIT_BRANCH } from '../sync-defaults.js';
import { importFromJsonlContent } from '../jsonl.js';
import { mergeAuditResults } from '../sync.js';
import { mergeAcceptanceCriteria } from '../sync/merge-collateral.js';
import { isOwnProjectItemId } from '../sync/prefix-filter.js';
import { createSyncPhaseTimer, formatSyncPhaseTimings } from '../sync-phase-timings.js';
import { loadConfig, getDefaultPrefix, resolveSyncMaxConcurrentPushes } from '../config.js';
import { applyClaimHold, resolveClaimHoldTtlHours, type ClaimHoldDecision } from '../claim-hold.js';
import { readCurrentClaimRows } from '../claim-hold-read.js';
import { detectSecondStore, isInsideWorktreeRoot } from '../worklog-paths.js';
import { displayConflictDetails } from './helpers.js';
import { autoReSort } from './auto-resort.js';
import { createLogFileWriter, getWorklogLogPath, logConflictDetails } from '../logging.js';
import { LockBusyError } from '../file-lock.js';
import { withStoreMutationLock, withStorePublishLock } from '../mutation-lock.js';
import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { contextExec } from '../process-lifecycle.js';
import { escapeShellArg } from '../sync/git-exec.js';
import {
  pushPhaseAnnouncement,
  startPushHeartbeat,
  type PushHeartbeat,
} from '../sync/push-progress.js';
import { invalidateCacheForWrite } from '../read-cache-cli.js';
import {
  acquirePushSlot,
  formatPushSlotHolder,
  resolveRemoteHostKey,
  type PushSlot,
} from '../sync/push-semaphore.js';
import {
  SHRINK_GUARD_MIN_REMOTE_RECORDS,
  SHRINK_GUARD_RATIO,
  describeShrinkShortfalls,
  evaluateFullSnapshotShrink,
} from '../sync/shrink-guard.js';

const execAsync = contextExec;

export function getAllowedAuthors(config?: ReturnType<typeof loadConfig>): string[] | null | boolean | undefined {
  if (config && (config as any).syncAllowedAuthors !== undefined) {
    return (config as any).syncAllowedAuthors as string[] | null | boolean;
  }
  // Deprecated alias: syncAllowForeignAuthor:true -> allow-all, false -> strict []
  if (config?.syncAllowForeignAuthor === true) return null;
  return undefined;
}

export function getSyncDefaults(config?: ReturnType<typeof loadConfig>) {
  const allowedAuthors = getAllowedAuthors(config);
  // allowForeignAuthor effective value: CLI flag handled separately; config-derived value here
  // is true only when legacy boolean allows all and no whitelist overrides it.
  const allowForeignAuthor =
    allowedAuthors === null || allowedAuthors === true
      ? true
      : config?.syncAllowForeignAuthor === true;
  return {
    gitRemote: config?.syncRemote || DEFAULT_GIT_REMOTE,
    gitBranch: config?.syncBranch || DEFAULT_GIT_BRANCH,
    allowForeignAuthor,
    allowedAuthors,
  };
}

// Full-snapshot cadence defaults (WL-0MT2KY0RQ008F50Q §5.3): force a full
// (non-incremental) JSONL snapshot after every N delta syncs, or once the
// accumulated delta payload exceeds this many bytes. Configurable via
// `sync.fullSnapshotEveryN` / `sync.deltaSizeThreshold`.
export const DEFAULT_FULL_SNAPSHOT_EVERY_N = 10;
export const DEFAULT_DELTA_SIZE_THRESHOLD = 1_000_000;

// Fail-closed shrink guard (WL-0MXIGUY0B008JJFK, per-record-type comparison
// WL-0MXIGVMQQ007LCVT): a full snapshot that would carry less than
// 1/SHRINK_GUARD_RATIO of a populated remote's records is refused unless the
// operator explicitly overrides it with --accept-shrink. Remotes below
// SHRINK_GUARD_MIN_REMOTE_RECORDS are considered tiny and are never guarded (a
// fresh/small project re-anchoring its own remote is normal). The thresholds
// and the decision live in `../sync/shrink-guard.js`; re-exported here for
// callers that already import them from the command module.
export { SHRINK_GUARD_MIN_REMOTE_RECORDS, SHRINK_GUARD_RATIO };

export interface PerformSyncOptions {
  file: string;
  prefix?: string;
  gitRemote: string;
  gitBranch: string;
  push: boolean;
  dryRun: boolean;
  silent?: boolean;
  isJsonMode?: boolean;
  isVerbose?: boolean;
  allowForeignAuthor?: boolean;
  allowedAuthors?: string[] | null | boolean;
  acceptRegressions?: boolean;
  /** Allow a full snapshot that would shrink a populated remote by an order of magnitude (deliberate shrink). */
  acceptShrink?: boolean;
  /** Incident-only: allow a one-off sentinel-author push (never bypasses empty-email). */
  allowSentinelAuthor?: boolean;
}

/**
 * Run a sync under the store's two-lock model (WL-0MXIH9PRZ003S1B3, parent
 * WL-0MXI995OE0058FIY).
 *
 * The publishing lock is acquired HERE, before any network work, and is held
 * for the whole fetch/pull → export → push run. The mutation lock is taken
 * only inside the local snapshot → merge → persist window and the short
 * post-push write-back window, so a slow network phase never holds the store
 * mutation lock (RCA 2026-12-10: a 619 s push froze every other mutating
 * command on the machine).
 *
 * Acquiring both here means no caller has to hold the mutation lock around
 * `performSync` — and none may: `withStorePublishLock` refuses the reverse
 * order (publishing inside mutation) with `LockOrderError`, which keeps every
 * call site on the one deadlock-free global order (publishing → mutation).
 */
export async function performSync(
  dataPath: string,
  getDatabase: (prefix?: string) => any,
  options: PerformSyncOptions
): Promise<SyncResult> {
  return withStorePublishLock(options.file, () =>
    performSyncUnderPublishLock(dataPath, getDatabase, options),
  );
}

/**
 * The body of `performSync`, called with the store's publishing lock held.
 * Network phases run here directly; every local read-modify-write is wrapped
 * in `withStoreMutationLock` (a permitted nested acquisition: publishing
 * before mutation).
 */
async function performSyncUnderPublishLock(
  dataPath: string,
  getDatabase: (prefix?: string) => any,
  options: PerformSyncOptions
): Promise<SyncResult> {
  const isJsonMode = options.isJsonMode ?? false;
  const isVerbose = options.isVerbose ?? false;
  const isSilent = options.silent || false;

  // Cross-project safety guard (WL-0MSAH26DD001XXST): fail loudly BEFORE any
  // merge work if the data file belongs to a different git repo than the
  // process cwd (e.g. `wl sync --worklog-dir <other-proj>/.worklog` run from
  // inside this repo). Without this, sync would merge the cwd repo's remote
  // worklog ref into the target project's database and push the pollution.
  await assertDataFileInCwdRepo(options.file);

  // Freshness for the whole sync (SA-0MVE34D9B005TUYJ AC2): the claim-hold
  // guard must see claims written by another process during this sync, and
  // `import()`/`upsertItems()` compare the incoming rows against the store's
  // *current* rows when deciding whether to re-stamp `updatedAt`. A cached
  // snapshot (5 s TTL by default) on either read would re-introduce exactly
  // the stale view the claim guard exists to reject, so the sync process runs
  // with the store's in-memory query cache disabled. A sync is a single bulk
  // read→merge→write, so the cache buys nothing here.
  process.env.WL_CACHE_TTL_MS = '0';

  const logPath = getWorklogLogPath('sync.log');
  const logLine = createLogFileWriter(logPath);
  logLine(`--- sync start ${new Date().toISOString()} file=${options.file} ---`);
  logLine(`Options json=${isJsonMode} verbose=${isVerbose} dryRun=${options.dryRun} push=${options.push}`);
  logLine(`Starting sync for ${options.file}...`);

  // Store identity + second-store detection (SA-0MVE34D9B005TUYJ AC2/AC4):
  // record which store this sync is operating on, and shout when that store
  // sits inside an implement/audit worktree (a second store for the same
  // project prefix — its own DB, mutation lock and last-synced-ref watermark).
  const storeInfo = detectSecondStore(options.file);
  logLine(
    `Store: root=${storeInfo.worklogDir} db=${storeInfo.databasePath} ` +
      `secondStore=${storeInfo.secondStore}` +
      (storeInfo.secondStore ? ` (worktree=${storeInfo.worktreeRoot ?? 'unknown'})` : '')
  );
  if (storeInfo.secondStore) {
    const warning =
      `Second worklog store detected: this sync is operating on ${storeInfo.worklogDir} ` +
      `(inside the managed worktree ${storeInfo.worktreeRoot ?? 'unknown'}) instead of the ` +
      `main checkout's store. Two stores for one project prefix hold independent mutation ` +
      `locks and last-synced-ref watermarks and can clobber each other — pass ` +
      `--worklog-dir <main-checkout>/.worklog.`;
    logLine(warning);
    if (!isJsonMode && !isSilent) {
      console.log(`\n⚠ ${warning}`);
    }
  }
  
  // Phase-timing observability (WL-0MVK6SD5O001K901): attribute the
  // wall-clock cost of pull/persist-items/persist-comments/export/push so the
  // F2 probe's before/after table (packages/herdr/test/perf/wl-sync-phase-probe.ts)
  // lines up with the CLI. `pull` spans the local read through the
  // fetch/parse/merge work; the other phases are locked in around their exact
  // statements below. Timing is silent by default: log-line only (written to
  // the sync log, never machine-readable stdout) plus added `--json` fields.
  const phaseTimer = createSyncPhaseTimer();
  phaseTimer.start('pull');

  const db = getDatabase(options.prefix);
  // Pre-fetch local state — used for the progress line, the delta-chain
  // fallback trigger below (a delta tip with an empty local store cannot be
  // applied) and the deletion reconciliation in the mutation window. The MERGE
  // inputs themselves are re-read inside the mutation window after the fetch,
  // so a mutation that landed during the network phase is merged instead of
  // being overwritten by this pre-fetch snapshot (WL-0MXIH9PRZ003S1B3 AC2/AC3).
  const localItemsBeforeFetch: WorkItem[] = db.getAll();
  const localCommentsBeforeFetch: Comment[] = db.getAllComments();
  const localEdgesBeforeFetch: DependencyEdge[] = db.getAllDependencyEdges();
  const localCriteriaBeforeFetch: AcceptanceCriterion[] = db.getAllAcceptanceCriteria();
  // Export-decision baseline (WL-0MXIH9PRZ003S1B3 AC2/AC5): the dirty count is
  // sampled BEFORE the network phase, so a mutation that lands during the fetch
  // is merged into the local store by this run but published by the NEXT sync —
  // exactly the ordering the single-lock sync gave, where the mutation waited
  // for the sync to finish rather than riding along with this cycle's export.
  const dirtyBeforeFetch = db.countDirtyRecords();
  logLine(`Local state: ${localItemsBeforeFetch.length} work items, ${localCommentsBeforeFetch.length} comments`);
  
  if (!isJsonMode && !isSilent) {
    console.log(`Starting sync for ${options.file}...`);
    console.log(`Local state: ${localItemsBeforeFetch.length} work items, ${localCommentsBeforeFetch.length} comments`);
    
    if (options.dryRun) {
      console.log('\n[DRY RUN MODE - No changes will be made]');
    }
    
    console.log('\nPulling latest changes from git...');
  }
  
  const gitTarget: GitTarget = {
    remote: options.gitRemote,
    branch: options.gitBranch,
  };

  let remoteItems: WorkItem[] = [];
  let remoteComments: Comment[] = [];
  // Raw record counts on the remote tip BEFORE the cross-project prefix filter.
  // The shrink guard compares the snapshot it would push against these (a
  // filtered remote must not silently lose its foreign records either).
  let remoteRawCounts = { items: 0, comments: 0 };
  let remoteEdges: DependencyEdge[] = [];
  let remoteCriteria: AcceptanceCriterion[] = [];

  // Incremental-sync pull header detection (WL-0MT2KYCNB000CYWV, §6.1): the
  // remote JSONL's first line may carry the sync header describing whether
  // the file is a FULL snapshot or a DELTA (records changed since the last
  // export). Legacy files are headerless and mean full. This decides how the
  // pulled records are persisted (§6.1/AC3): full → replace local state with
  // the merged set (existing behavior); delta → merge onto the local base
  // non-destructively so local records absent from the delta are kept (AC2).
  let remoteSyncKind: 'full' | 'delta' | undefined;

  const remoteContentResult = await getRemoteDataFileContentWithRef(options.file, gitTarget);
  const remoteContent = remoteContentResult.content;

  // Author-identity gate (WL-0MSOYWWS4009HTCB): before any merge/import
  // side-effect, refuse when the remote tracking ref contains commits whose
  // author email is empty or differs from the store's configured user.email.
  // Runs after the remote fetch; dry-run and normal modes report the same
  // refusal deterministically (AC4). An absent remote (no ref) is allowed.
  if (remoteContentResult.remoteTrackingRef) {
    const expectedAuthorEmail = await getConfiguredUserEmail();
    await enforceAuthorIdentityGate(remoteContentResult.remoteTrackingRef, options.file, {
      expectedAuthorEmail,
      allowForeignAuthor: options.allowForeignAuthor,
      allowedAuthors: options.allowedAuthors,
    });
  }

  let remoteAudits: any[] = [];
  // Full-snapshot fallback (WL-0MT2KZ5GJ000OJIP, §6.2 trigger 1): a remote
  // DELTA tip with NO local records cannot be applied — a delta only carries
  // *changed* records, so merging it onto an empty store would lose every
  // record untouched since the last full snapshot (brand-new clone, or a
  // store recovered from corruption). Reconstruct the full chain from the
  // remote ref history instead (replayRemoteDeltaChain). If the chain is
  // unrepairable we fail closed: never merge the partial delta and never push
  // a (possibly empty) full snapshot over a populated remote (AC5).
  let brokenDeltaChain = false;
  if (remoteContent) {
    let remoteData = importFromJsonlContent(remoteContent);
    remoteSyncKind = remoteData.kind;
    if (
      remoteSyncKind === 'delta' &&
      localItemsBeforeFetch.length === 0 &&
      localCommentsBeforeFetch.length === 0 &&
      remoteContentResult.remoteTrackingRef
    ) {
      const replay = await replayRemoteDeltaChain(
        options.file,
        remoteContentResult.remoteTrackingRef
      );
      if (replay) {
        // Reconstructed state = newest full snapshot + every delta after it,
        // i.e. a complete remote view. Treat it as a FULL snapshot so the
        // normal merge applies and the subsequent export is full (no baseline
        // → §5.1), re-anchoring the remote for other readers (AC4 resets the
        // delta counters on the full push).
        remoteData = {
          items: replay.items,
          comments: replay.comments,
          dependencyEdges: replay.dependencyEdges,
          auditResults: replay.auditResults,
          acceptanceCriteria: replay.acceptanceCriteria,
          kind: 'full' as const,
        };
        remoteSyncKind = 'full';
        logLine(`Delta-chain fallback: reconstructed full state from remote history (${replay.items.length} items, ${replay.comments.length} comments)`);
        if (!isJsonMode && !isSilent) {
          console.log(`\nDelta-chain fallback: remote tip is a delta but local has no base — replaying remote history to reconstruct the full snapshot (${replay.items.length} items)`);
        }
      } else {
        brokenDeltaChain = true;
        remoteSyncKind = undefined;
        logLine('Delta-chain fallback FAILED: no repairable full snapshot in remote history — failing closed (no merge, no push)');
        if (!isJsonMode && !isSilent) {
          console.log('\nDelta-chain fallback FAILED: the remote ref history contains no repairable full snapshot. ' +
            'Skipping the pull and push to avoid data loss. Manual intervention required (AC5).');
        }
      }
    }
    // Cross-project prefix filter (SA-0MSC0BM1V0032UYT): never import work
    // items whose ID prefix does not match the project prefix, and drop their
    // comments/edges/audits too. Defense-in-depth behind the repo-context
    // guard (WL-0MSAH26DD001XXST) for stale/daemon processes that loaded
    // pre-fix code: foreign items cannot re-enter even if a sync reaches the
    // merge step with a polluted remote snapshot.
    if (!brokenDeltaChain) {
      remoteRawCounts = {
        items: remoteData.items.length,
        comments: remoteData.comments.length,
      };
      const configForPrefix = loadConfig();
      const projectPrefix = (options.prefix || configForPrefix?.prefix || 'WI').toUpperCase();
      const filtered = filterRemoteDataByPrefix(
        remoteData.items,
        remoteData.comments,
        remoteData.dependencyEdges || [],
        remoteData.auditResults || [],
        projectPrefix
      );
      if (filtered.droppedItems.length > 0) {
        const preview = filtered.droppedItems.slice(0, 5).join(', ');
        const ellipsis = filtered.droppedItems.length > 5 ? ', …' : '';
        logLine(`Foreign-prefix filter: dropped ${filtered.droppedItems.length} remote item(s) not matching prefix '${projectPrefix}' (${preview}${ellipsis})`);
        if (!isJsonMode && !isSilent) {
          console.log(`\nForeign-prefix filter: dropped ${filtered.droppedItems.length} remote item(s) not matching project prefix '${projectPrefix}' (${preview}${ellipsis})`);
        }
      }
      if (filtered.droppedEdges.length > 0) {
        const preview = filtered.droppedEdges.slice(0, 5).join(', ');
        const ellipsis = filtered.droppedEdges.length > 5 ? ', …' : '';
        logLine(`Foreign-prefix filter: dropped ${filtered.droppedEdges.length} edge(s) with both endpoints foreign (${preview}${ellipsis})`);
        if (!isJsonMode && !isSilent) {
          console.log(`\nForeign-prefix filter: dropped ${filtered.droppedEdges.length} edge(s) with both endpoints foreign (${preview}${ellipsis})`);
        }
      }
      remoteItems = filtered.items;
      remoteComments = filtered.comments;
      remoteEdges = filtered.edges;
      remoteAudits = filtered.audits;
      // Acceptance criteria belong to own-prefix items, so they are filtered
      // exactly like comments (never carry a foreign owner's rows; the table's
      // work_item_id FK would otherwise reject them on insert).
      remoteCriteria = (remoteData.acceptanceCriteria ?? []).filter(
        criterion => isOwnProjectItemId(criterion.workItemId, projectPrefix),
      );
    } else {
      // Fail-closed (AC5): do not merge the partial delta into local state —
      // a delta alone does not represent the remote store, so importing it
      // would silently drop every record untouched since the last full.
      remoteItems = [];
      remoteComments = [];
      remoteEdges = [];
      remoteAudits = [];
      remoteCriteria = [];
    }
  }

  if (!isJsonMode && !isSilent) {
    console.log(`Remote state: ${remoteItems.length} work items, ${remoteComments.length} comments`);
  }
  logLine(`Remote state: ${remoteItems.length} work items, ${remoteComments.length} comments`);
  
  const finalizeLog = (summary: SyncResult) => {
    logLine(`Sync summary itemsAdded=${summary.itemsAdded} itemsUpdated=${summary.itemsUpdated} itemsUnchanged=${summary.itemsUnchanged}`);
    logLine(`Sync summary commentsAdded=${summary.commentsAdded} commentsUnchanged=${summary.commentsUnchanged}`);
    const timings = phaseTimer.timings();
    logLine(`Sync phase timings: ${formatSyncPhaseTimings(timings)}`);
    // Timing is verbose-only on the console: it never pollutes `--json`
    // (machine-readable) or default human output.
    if (isVerbose && !isJsonMode && !isSilent) {
      console.log(`Sync phase timings: ${formatSyncPhaseTimings(timings)}`);
    }
    logLine(`--- sync end ${new Date().toISOString()} ---`);
  };

  // ── Mutation window: re-read → merge → persist ────────────────────────
  //
  // The fetch/pull above ran under the PUBLISHING lock only, so ordinary
  // mutations were free to land while the network phase was in flight. The
  // merge inputs are therefore re-read HERE, inside the store mutation lock,
  // immediately before the merge/persist (WL-0MXIH9PRZ003S1B3 AC3): a
  // mutation that landed during the network phase is merged, not clobbered by
  // a pre-fetch snapshot. The claim-hold guard, the shrink guard, the
  // divergence counts and the persist itself run against this same in-window
  // view; only the export-decision baseline (`dirtyBeforeFetch`) is sampled at
  // the start, so the mutation is published by the NEXT sync. The lock is
  // released before the export and push phases, so no network call runs under
  // the mutation lock.
  const mutationOutcome = await withStoreMutationLock(options.file, async () => {
    // Re-read the merge inputs NOW, inside the mutation window (AC3): the
    // fetch above held only the publishing lock, so these rows may have
    // changed since the pre-fetch read used for the progress line.
    const localItems: WorkItem[] = db.getAll();
    const localComments: Comment[] = db.getAllComments();
    const localEdges: DependencyEdge[] = db.getAllDependencyEdges();
    const localCriteria: AcceptanceCriterion[] = db.getAllAcceptanceCriteria();
    const localAudits: any[] = db.getAllAuditResults();

    // Deletion reconciliation (WL-0MXIH9PRZ003S1B3 AC2): comments, dependency
    // edges and acceptance criteria merge ADDITIVELY (they dedupe by identity
    // and union the two sides). A record deleted locally while the network phase
    // was in flight is therefore absent from the re-read below but still present
    // in the fetched remote copy — merging would resurrect it, silently undoing
    // the deletion. Records present in the pre-fetch snapshot but gone from the
    // re-read were deleted during this run's network phase; drop them from the
    // remote inputs so the deletion wins (the merge helpers are unchanged).
    const liveCommentIds = new Set(localComments.map(comment => comment.id));
    const deletedCommentIds = new Set(
      localCommentsBeforeFetch
        .map(comment => comment.id)
        .filter(id => !liveCommentIds.has(id)),
    );
    const remoteCommentsToMerge =
      deletedCommentIds.size === 0
        ? remoteComments
        : remoteComments.filter(comment => !deletedCommentIds.has(comment.id));

    const edgeKey = (edge: DependencyEdge): string => `${edge.fromId}::${edge.toId}`;
    const liveEdgeKeys = new Set(localEdges.map(edgeKey));
    const deletedEdgeKeys = new Set(
      localEdgesBeforeFetch.map(edgeKey).filter(key => !liveEdgeKeys.has(key)),
    );
    const remoteEdgesToMerge =
      deletedEdgeKeys.size === 0
        ? remoteEdges || []
        : (remoteEdges || []).filter(edge => !deletedEdgeKeys.has(edgeKey(edge)));

    const liveCriterionIds = new Set(localCriteria.map(criterion => criterion.id));
    const deletedCriterionIds = new Set(
      localCriteriaBeforeFetch
        .map(criterion => criterion.id)
        .filter(id => !liveCriterionIds.has(id)),
    );
    const remoteCriteriaToMerge =
      deletedCriterionIds.size === 0
        ? remoteCriteria
        : remoteCriteria.filter(criterion => !deletedCriterionIds.has(criterion.id));

    if (!isJsonMode && !isSilent) {
      console.log('\nMerging work items...');
    }
    const mergeOptions = options.acceptRegressions ? { acceptRegressions: true } : undefined;
    const itemMergeResult = mergeWorkItems(localItems, remoteItems, mergeOptions);
  
    if (!isJsonMode && !isSilent) {
      console.log('Merging comments...');
    }
    const commentMergeResult = mergeComments(localComments, remoteCommentsToMerge);
    const edgeMergeResult = mergeDependencyEdges(localEdges, remoteEdgesToMerge);
    const criteriaMergeResult = mergeAcceptanceCriteria(
      localCriteria,
      remoteCriteriaToMerge,
      localItems,
      remoteItems,
    );
  
    if (!isJsonMode && !isSilent) {
      console.log('Merging audit results...');
    }
    const auditMergeResult = mergeAuditResults(localAudits, remoteAudits);
    phaseTimer.end('pull');
  
    const itemsAdded = itemMergeResult.merged.length - localItems.length;
    const itemsUpdated = itemMergeResult.conflicts.filter(c => c.includes('Conflicting fields') || c.includes('Same updatedAt')).length;
    const itemsUnchanged = Math.max(0, localItems.length - Math.max(0, itemsUpdated));
    const commentsAdded = commentMergeResult.merged.length - localComments.length;
    const commentsUnchanged = Math.max(0, localComments.length - Math.max(0, commentsAdded));

    const result: SyncResult = {
      itemsAdded,
      itemsUpdated,
      itemsUnchanged,
      commentsAdded,
      commentsUnchanged,
      conflicts: itemMergeResult.conflicts,
      conflictDetails: itemMergeResult.conflictDetails
    };
    result.phaseTimings = phaseTimer.timings();

    if (isJsonMode && !isSilent) {
      if (options.dryRun) {
        console.log(JSON.stringify({
          success: true,
          dryRun: true,
          sync: {
            file: options.file,
            store: storeInfo,
            localState: {
              workItems: localItems.length,
              comments: localComments.length
            },
            remoteState: {
              workItems: remoteItems.length,
              comments: remoteComments.length
            },
            summary: result
          }
        }, null, 2));
        logConflictDetails(result, itemMergeResult.merged, logLine);
        finalizeLog(result);
        return { kind: 'dry-run' as const, result };
      }
    } else if (!isSilent) {
      if (isVerbose) {
        displayConflictDetails(result, itemMergeResult.merged);
      } else {
        logLine('Conflict details suppressed (run with --verbose to print).');
      }
    
      console.log('\nSync summary:');
      console.log(`  Work items added: ${result.itemsAdded}`);
      console.log(`  Work items updated: ${result.itemsUpdated}`);
      console.log(`  Work items unchanged: ${result.itemsUnchanged}`);
      console.log(`  Comments added: ${result.commentsAdded}`);
      console.log(`  Comments unchanged: ${result.commentsUnchanged}`);
      console.log(`  Total work items: ${itemMergeResult.merged.length}`);
      console.log(`  Total comments: ${commentMergeResult.merged.length}`);
    
      if (options.dryRun) {
        console.log('\n[DRY RUN MODE - No changes were made]');
        logConflictDetails(result, itemMergeResult.merged, logLine);
        finalizeLog(result);
        return { kind: 'dry-run' as const, result };
      }
    }
  
    if (options.dryRun) {
      logConflictDetails(result, itemMergeResult.merged, logLine);
      finalizeLog(result);
      return { kind: 'dry-run' as const, result };
    }
  
    const config = loadConfig();
    const autoSyncEnabled = config?.autoSync === true;
    if (autoSyncEnabled) {
      db.setAutoSync(false);
    }

    // ── Claim-hold guard (SA-0MVE34D9B005TUYJ → SA-0MVKWV2V2006JC8E) ──────
    //
    // The merge above works from the local snapshot re-read inside this
    // mutation window. A claim can still land inside the read→write window
    // for a **foreign-host** long sync, whose lock is age-expired because its
    // PID cannot be trusted (a same-host live holder is authoritative and
    // never age-expired — SA-0MVL7YG2S009L6PU); its snapshot then predates
    // the claim, so the merged set can carry the pre-claim row. Persisting it
    // would revert the claim, and `import()`/`upsertItems()` would then re-stamp
    // the losing row as the newest row, making the revert permanent.
    //
    // Re-read the *current* rows (cache-bypassing: they may have been written by
    // another process seconds ago) and refuse any downgrade of a held claim,
    // preserving its status/stage pair and its own timestamps.
    const claimHoldPolicy = {
      ttlHours: resolveClaimHoldTtlHours(config),
    };
    const currentClaimRows = readCurrentClaimRows(options.file) ?? db.getAll();
    const claimHold = applyClaimHold(currentClaimRows, itemMergeResult.merged, claimHoldPolicy);
    const claimHoldDecisions: ClaimHoldDecision[] = claimHold.decisions;
    const itemsToPersist = claimHold.items;
    result.claimHolds = claimHoldDecisions;
    for (const decision of claimHoldDecisions) {
      const line =
        `Claim hold: refused downgrade for ${decision.workItemId} ` +
        `(${decision.fields.join('+')}) ${decision.keptStatus}/${decision.keptStage} ← ` +
        `${decision.attemptedStatus}/${decision.attemptedStage} ` +
        `(claim age ${decision.claimAgeHours}h, TTL ${decision.ttlHours}h)`;
      logLine(line);
      if (!isJsonMode && !isSilent) {
        console.log(`\n${line}`);
      }
    }
    // Delta vs full export decision (WL-0MT2KY0RQ008F50Q AC1, §5.1-§5.4):
    //
    // - First sync / no baseline (no watermarks ever recorded) → full snapshot
    // - Full snapshot cadence due (delta count/bytes threshold, §5.3) → full
    // - WL_DELTA_EXPORT_DISABLED=1 → full
    // - Nothing on remote base (ref not yet created / first push onto a remote)
    //   → full, so readers always have a full snapshot to anchor on
    // - Otherwise → delta (incremental) export
    //
    // Resolved before the persist below because the shrink guard must be able to
    // refuse a dangerous full snapshot WITHOUT writing anything locally. These
    // reads are pure (watermarks + cadence metadata), so evaluating them earlier
    // changes no behaviour.
    const lastTs = db.getLastExportTimestamps();
    const deltaDisabled = process.env.WL_DELTA_EXPORT_DISABLED === '1';
    const hasBaseline = Boolean(
      lastTs.workitems || lastTs.comments || lastTs.edges || lastTs.audit_results
    );
    const deltaMeta = db.getDeltaSyncMetadata();
    const fullSnapshotEveryN =
      config?.syncFullSnapshotEveryN ?? DEFAULT_FULL_SNAPSHOT_EVERY_N;
    const deltaSizeThreshold =
      config?.syncDeltaSizeThreshold ?? DEFAULT_DELTA_SIZE_THRESHOLD;
    const fullSnapshotDue =
      // 0 disables the count-based cadence; a non-positive bytes threshold is
      // corrected to the default.
      (fullSnapshotEveryN > 0 &&
        deltaMeta.deltaSyncCount >= fullSnapshotEveryN) ||
      (deltaSizeThreshold > 0 && deltaMeta.deltaBytes >= deltaSizeThreshold);
    let needsFullSnapshot =
      !hasBaseline || fullSnapshotDue || deltaDisabled || remoteContent === null;

    // ── Fail-closed shrink guard (WL-0MXIGUY0B008JJFK) ──────────────────────
    //
    // A full snapshot rebuilt from a partial/near-empty local store must never
    // overwrite a populated remote: a store whose pull was filtered (cross-
    // project prefix) or failed would export only its few records, replacing a
    // large remote with an order-of-magnitude smaller snapshot (the incident
    // where the remote kept reverting to eight items). The divergence check
    // below repairs `local > remote`; it cannot see `local < remote` because the
    // missing records are not in this store.
    //
    // Compare the record counts the snapshot WOULD carry (the merged set, before
    // it is persisted) with the remote tip's raw counts and refuse when the
    // remote is populated (>= 100 records OF THAT TYPE) and the snapshot would
    // carry less than a tenth of them. The comparison is per record type: an
    // aggregate check lets a snapshot that lost every item slip through when its
    // comment count lifts the total above the ratio, wiping the populated type
    // all the same (WL-0MXIGVMQQ007LCVT). Only a full-state tip is comparable (a
    // delta tip carries just the change set — `undefined` is a legacy headerless
    // FULL snapshot), and only a full snapshot can shrink a remote. Runs BEFORE
    // the persist so a refusal leaves local state untouched; the throw reaches
    // the command layer, which reports it (exit 1). `--accept-shrink` is the
    // explicit, audit-logged override for a deliberate mass-delete / re-anchor.
    if (
      options.push &&
      needsFullSnapshot &&
      remoteContent !== null &&
      remoteSyncKind !== 'delta' &&
      !brokenDeltaChain
    ) {
      const verdict = evaluateFullSnapshotShrink(
        { items: itemsToPersist.length, comments: commentMergeResult.merged.length },
        remoteRawCounts,
      );
      if (verdict.refused) {
        const shortfall = describeShrinkShortfalls(verdict.shortfalls);
        if (options.acceptShrink) {
          const bypass =
            `Shrink guard BYPASSED via --accept-shrink: the full snapshot carries ` +
            `${shortfall} — shrinking the remote deliberately.`;
          logLine(bypass);
          if (!isJsonMode && !isSilent) {
            console.warn(`\n⚠  ${bypass}`);
          }
        } else {
          const detail =
            `Refusing to push a full snapshot that would shrink a populated remote: ` +
            `the snapshot would carry ${shortfall} ` +
            `(fewer than 1/${SHRINK_GUARD_RATIO} of that record type). ` +
            `Nothing was pushed and local state is untouched. ` +
            `This usually means the local store is partial (a fresh clone whose pull was filtered or failed, ` +
            `a cross-project remote, or a recovered/corrupt store). ` +
            `Re-run with --accept-shrink to overwrite the remote deliberately after verifying the local store.`;
          logLine(`Shrink guard: ${detail}`);
          if (!isJsonMode && !isSilent) {
            console.warn(`\n⚠  ${detail}`);
          }
          throw new Error(detail);
        }
      }
    }

    // Persist the merged pull result. Delta remotes are merged onto the local
    // base non-destructively (upsert by ID — local records absent from the
    // delta are untouched, AC2/AC5); full snapshots (and legacy headerless
    // files) replace local state with the merged set, the existing behavior
    // (AC3/AC6).
    if (isVerbose && !isSilent) {
      console.log(`Remote sync kind: ${remoteSyncKind ?? 'full (legacy headerless)'}`);
    }
    logLine(`Remote sync kind: ${remoteSyncKind ?? 'full (legacy headerless)'}`);
    // Dependency edges the persist could not store (e.g. a `foreign → local`
    // edge whose owner is not a local item — the schema's `fromId` foreign key
    // rejects it). Collected from the persist path so the loss is reported
    // alongside the pre-merge filter's dropped-edge line rather than silently
    // discarded (WL-0MWXIT6H3006TY2I AC5).
    let persistDroppedEdges: string[] = [];
    let persistRepairedParentCycles: string[] = [];
    if (remoteSyncKind === 'delta') {
      // Delta persist: items + edges, comments, acceptance criteria, audits. The
      // audit window folds into persist-items (item-derived records) so the
      // phase set stays the documented five; the timer accumulates both item
      // windows.
      phaseTimer.start('persist-items');
      const upsertReport = db.upsertItems(itemsToPersist, edgeMergeResult.merged);
      persistDroppedEdges = upsertReport.droppedEdges;
      persistRepairedParentCycles = upsertReport.repairedParentCycles ?? [];
      phaseTimer.end('persist-items');
      phaseTimer.start('persist-comments');
      db.upsertComments(commentMergeResult.merged);
      db.upsertAcceptanceCriteria(criteriaMergeResult.merged);
      phaseTimer.end('persist-comments');
      phaseTimer.start('persist-items');
      db.importAuditResults(auditMergeResult.merged);
      phaseTimer.end('persist-items');
    } else {
      phaseTimer.start('persist-items');
      const importReport = db.import(itemsToPersist, edgeMergeResult.merged, auditMergeResult.merged);
      persistDroppedEdges = importReport.droppedEdges;
      persistRepairedParentCycles = importReport.repairedParentCycles ?? [];
      phaseTimer.end('persist-items');
      phaseTimer.start('persist-comments');
      db.importComments(commentMergeResult.merged);
      db.importAcceptanceCriteria(criteriaMergeResult.merged);
      phaseTimer.end('persist-comments');
    }
    result.droppedEdges = persistDroppedEdges;
    if (persistDroppedEdges.length > 0) {
      const preview = persistDroppedEdges.slice(0, 5).join(', ');
      const ellipsis = persistDroppedEdges.length > 5 ? ', …' : '';
      const line = `Foreign-edge persist: dropped ${persistDroppedEdges.length} edge(s) that cannot be stored locally (${preview}${ellipsis})`;
      logLine(line);
      if (!isJsonMode && !isSilent) {
        console.log(`\n${line}`);
      }
    }
    if (persistRepairedParentCycles.length > 0) {
      const preview = persistRepairedParentCycles.slice(0, 5).join('; ');
      const ellipsis = persistRepairedParentCycles.length > 5 ? '; …' : '';
      const line = `Parent-cycle repair: detached ${persistRepairedParentCycles.length} item(s) (${preview}${ellipsis})`;
      logLine(line);
      if (!isJsonMode && !isSilent) {
        console.log(`\n${line}`);
      }
    }
    if (autoSyncEnabled) {
      db.setAutoSync(true, () => Promise.resolve());
    }
  
    if (!isJsonMode && !isSilent) {
      console.log('\nMerged data saved locally');
    }


    // Fail-closed (WL-0MT2KZ5GJ000OJIP §6.2/AC5): when the remote delta chain
    // is unrepairable we must NOT push anything — a full snapshot rebuilt from
    // an empty/partial local store would overwrite a populated remote with less
    // data. Throw so the command layer reports the error (exit 1) and local
    // state stays untouched.
    if (brokenDeltaChain) {
      throw new Error(
        'Unrepairable remote delta chain: the remote ref history contains no full snapshot ' +
        'base, so the delta tip cannot be applied without data loss. No changes were made. ' +
        'Manual intervention required (e.g. force a full snapshot from a trusted store).'
      );
    }

    // Divergence detection (WL-0MTGGGP2000642JS §4.1/AC1-AC2):
    // When the local store holds more records than the remote tip, the watermark
    // heuristic alone cannot detect this — records older than the watermark are
    // assumed "already synced" even though the remote never received them
    // (e.g. after a foreign-author full snapshot replaced the remote with fewer
    // records). Compare local item/comment counts against the remote tip to
    // detect divergence; when detected, force a full snapshot so the remote
    // converges to the local state (self-healing, AC2).
    //
    // The count mismatch is only treated as divergence when a delta push CANNOT
    // repair it: if there are dirty records of the same type, the delta export
    // conveys exactly those new/changed records and the remote converges on the
    // push (local count legitimately exceeds remote before a delta push).
    // Gating on the dirty count prevents the divergence force-full from
    // breaking the normal delta path (sync-delta-push/fallback/convergence
    // tests, WL-0MTH1HTTG0033JM9).
    //
    // Delta-tip awareness (WL-0MXF5GLUX000E8HY AC1/AC3): the count comparison is
    // only meaningful against a FULL-STATE tip. A delta tip carries just the
    // changed records, so its counts describe the change set — not the remote
    // store — and comparing them with the full local store reported divergence
    // on every cycle after a delta push (`localComments (23k) > remoteComments
    // (0) && dirty.comments === 0` is always true then; the `dirty` guard cannot
    // help because the delta push has already advanced the watermarks). That
    // false positive forced a full 33k-record snapshot on every other cycle,
    // holding the mutation lock long enough to time out concurrent mutations.
    // A delta tip is therefore judged by lineage instead (below); `undefined`
    // (legacy headerless) keeps the count comparison, so the
    // WL-0MTGGGP2000642JS repair still works for legacy remotes (AC4d) — a
    // `remoteSyncKind === 'full'` gate would silently disable it.
    // Sampled before the network phase (see `dirtyBeforeFetch`).
    const dirty = dirtyBeforeFetch;
    let divergenceDetected = false;
    // Divergence logging contract (WL-0MXIGVFSP008BCDF): every path through the
    // judgement below must log its decision and reason — a forced snapshot
    // (`Divergence detected: ...`), a deliberate non-decision
    // (`Divergence check skipped: ...`) or a delta-tip decision/verdict
    // (`Delta-tip ...`). A branch that stays silent is a bug: from
    // `.worklog/logs/sync.log` alone an operator must be able to tell why a full
    // snapshot was (or was not) forced. The skip lines deliberately avoid the
    // exact phrase "Divergence detected" so a forced snapshot stays
    // unambiguously greppable.
    if (remoteContent !== null && remoteSyncKind !== 'delta') {
      if (localItems.length > remoteItems.length) {
        if (dirty.items === 0) {
          // Remote has data but fewer items than local, and no dirty item could
          // carry the missing records — genuine divergence.
          divergenceDetected = true;
          logLine(`Divergence detected: local has ${localItems.length} items, remote has ${remoteItems.length} — forcing full snapshot`);
        } else {
          logLine(`Divergence check skipped: local has ${localItems.length} items, remote has ${remoteItems.length}, but ${dirty.items} dirty item(s) will carry the missing records via the delta export — no full snapshot needed`);
        }
      }
      if (localComments.length > remoteComments.length) {
        if (dirty.comments === 0) {
          divergenceDetected = true;
          logLine(`Divergence detected: local has ${localComments.length} comments, remote has ${remoteComments.length} — forcing full snapshot`);
        } else {
          logLine(`Divergence check skipped: local has ${localComments.length} comments, remote has ${remoteComments.length}, but ${dirty.comments} dirty comment(s) will carry the missing records via the delta export — no full snapshot needed`);
        }
      }
    }
    if (remoteContent !== null && remoteSyncKind === 'delta') {
      // Log the decision itself, not just its verdict (AC1): a delta tip carries
      // only the change set, so record counts cannot describe the remote state
      // and the count comparison above is deliberately skipped.
      logLine('Delta-tip divergence: judged by lineage, not record counts (a delta tip carries only the change set, so its counts cannot describe the remote store)');
      // A delta tip is a subset of the remote state by construction, so counts
      // prove nothing. What it CAN reveal is a rewritten remote chain: if the
      // tip no longer descends from the ref we last synced, our records are gone
      // from the remote history (foreign full-snapshot rewrite / force push)
      // and only a full snapshot repairs it (AC4b). One cheap local git call
      // (`git merge-base --is-ancestor`) — no history walk, no 33k-record parse,
      // which is why replaying the delta chain as the comparison baseline was
      // rejected. An absent/unresolvable last-synced-ref or a failed probe fails
      // OPEN (log it, never force): an unjustified full snapshot is exactly the
      // storm this check fixes.
      const lastSyncedRef = readLastSyncedRef(options.file);
      if (!lastSyncedRef) {
        logLine('Delta-tip lineage unknown: no last-synced-ref recorded — skipping the divergence judgement');
      } else {
        const verdict = await isAncestorOf(lastSyncedRef, remoteContentResult.remoteTrackingRef);
        // Every verdict is logged, including the healthy `ancestor` one: each
        // divergence decision (and each deliberate non-decision) must carry its
        // reason so a silent fall-through cannot recur (WL-0MXIGURSG0026BS0).
        // The `default` arm keeps that true if `AncestryVerdict` ever grows a
        // new member — the `never` assignment makes an unhandled verdict a
        // compile error, and it is still logged rather than skipped at runtime.
        switch (verdict) {
          case 'ancestor':
            logLine(`Delta-tip lineage confirmed: the remote delta tip descends from the last synced ref ${lastSyncedRef} — no divergence`);
            break;
          case 'not-ancestor':
            divergenceDetected = true;
            logLine(`Divergence detected: the remote delta tip does not descend from the last synced ref ${lastSyncedRef} — forcing full snapshot`);
            break;
          case 'unknown':
            logLine(`Delta-tip lineage unknown: could not resolve ${lastSyncedRef} against the remote tip — skipping the divergence judgement`);
            break;
          default: {
            const unreachable: never = verdict;
            logLine(`Delta-tip lineage unknown: unexpected verdict ${JSON.stringify(unreachable)} — skipping the divergence judgement`);
          }
        }
      }
    }
    if (divergenceDetected) {
      needsFullSnapshot = true;
      logLine('Divergence detected — upgrading to full snapshot export');
      if (!isJsonMode && !isSilent) {
        console.warn(
          `\n⚠  Sync divergence detected: the local store holds ${localItems.length} work items / ${localComments.length} comments while the remote tip has ${remoteItems.length} / ${remoteComments.length}. ` +
          `The remote is missing local records (${remoteSyncKind === 'delta' ? 'the remote delta chain no longer descends from the last synced ref' : 'watermark divergence, WL-0MTGGGP2000642JS'}). ` +
          `Exporting a full snapshot so the remote converges to the local state.`
        );
      }
    }

    const syncMode: 'full' | 'delta' = needsFullSnapshot ? 'full' : 'delta';

    // §5.4 zero-change fast path: skip export+push entirely when nothing is
    // dirty and no full snapshot is due (a 0-record delta is useless — the
    // remote tip would hold an effectively empty file). This preserves the
    // existing last-sync-time optimization.
    const zeroChangeFastPath = syncMode === 'delta' && dirty.total === 0 && !divergenceDetected;
    return {
      kind: 'persist' as const,
      result,
      itemMergeResult,
      commentMergeResult,
      claimHoldDecisions,
      deltaMeta,
      syncMode,
      zeroChangeFastPath,
    };
  });

  if (mutationOutcome.kind === 'dry-run') {
    return mutationOutcome.result;
  }
  const {
    result,
    itemMergeResult,
    commentMergeResult,
    claimHoldDecisions,
    deltaMeta,
    syncMode,
    zeroChangeFastPath,
  } = mutationOutcome;

  // Ephemeral JSONL pattern: Export SQLite → JSONL → Push → Delete local JSONL
  // JSONL only exists transiently during sync operations
  // Provide a small progress handler so CLI users see export progress.
  const progressHandler = (evt: { type: 'progress' | 'done' | 'error'; percent?: number; itemsProcessed?: number; mtimeMs?: number; error?: string }) => {
    if (isJsonMode) return; // avoid polluting JSON output
    try {
      if (evt.type === 'progress') {
        const pct = typeof evt.percent === 'number' ? `${evt.percent}%` : '';
        const items = typeof evt.itemsProcessed === 'number' ? ` ${evt.itemsProcessed} processed` : '';
        // Write to stderr and keep carriage return so it updates in place
        process.stderr.write(`\rExporting JSONL: ${pct}${items}`);
      } else if (evt.type === 'done') {
        process.stderr.write('\rExport complete.                      \n');
      } else if (evt.type === 'error') {
        process.stderr.write('\rExport error: ' + (evt.error || 'unknown') + '\n');
      }
    } catch {
      // ignore handler errors
    }
  };

  let jsonlPath: string | null = null;
  if (!zeroChangeFastPath) {
    jsonlPath = await phaseTimer.measureAsync('export', () =>
      db.exportForSync({ mode: syncMode, onProgress: progressHandler })
    );
  }
  
  if (options.push) {
    if (jsonlPath === null) {
      // Zero-change fast path (§5.4) — nothing exported, nothing to push.
      if (!isJsonMode && !isSilent) {
        console.log('\nNo changes to sync — skipping export and push');
      }
    } else {
      // Push-side identity guard (WL-0MWGO58KL00187CO AC1–AC3): refuse when a
      // push would actually run and the effective user.email is empty or an
      // exact incident-era sentinel. This mirrors the check made inside
      // gitPushDataFileToBranch (defence in depth); running it here lets us
      // audit-log a deliberate --allow-sentinel-author bypass in the sync
      // output and the sync log. `--no-push` and the zero-change fast path
      // never reach this branch, so the guard never fires for them.
      const authority = await enforcePushAuthorIdentity({
        allowSentinelAuthor: options.allowSentinelAuthor,
        allowedAuthors: options.allowedAuthors,
      });
      if (authority.bypassed) {
        const bypassLine =
          `Sentinel-author guard BYPASSED via --allow-sentinel-author: the effective ` +
          `git user.email '${authority.identity}' is an incident-era sentinel identity; ` +
          `pushing worklog data under it for this run only (incident remediation — audit).`;
        logLine(bypassLine);
        if (!isJsonMode && !isSilent) {
          console.log(`\n⚠  ${bypassLine}`);
        }
      }
      // Host-scoped push semaphore (WL-0MXIHZJ6T003L3I3): at most
      // `syncMaxConcurrentPushes` (default 1) pushes may run against one remote
      // host at a time, across every store on this machine (the slot locks
      // live in the shared cache dir, not in a per-store `.worklog/locks`).
      // Acquisition is the existing skip-if-locked fast path, so it never
      // waits or queues; a busy semaphore means this run **defers** its push:
      // the JSONL and the export watermarks stay put so the next sync
      // publishes the same data, and a deferral is never an error.
      const pushHost = await resolveRemoteHostKey(gitTarget.remote);
      const pushSlot: PushSlot | null =
        pushHost === null ? null : acquirePushSlot(pushHost, resolveSyncMaxConcurrentPushes(loadConfig()));

      if (pushHost !== null && pushSlot !== null && !pushSlot.acquired) {
        // Every slot was busy: record the deferral before skipping the push so
        // nothing below (watermark advance, delta metadata, JSONL delete) runs.
        const holderText = formatPushSlotHolder(pushSlot.holder);
        const reason = `push deferred: another sync is publishing to ${pushHost} (${holderText})`;
        result.pushDeferred = {
          reason,
          host: pushHost,
          holder: pushSlot.holder,
          lockPath: pushSlot.lockPath,
        };
        logLine(`${reason}; keeping the local JSONL and leaving export watermarks unmoved for the next sync`);
        if (!isJsonMode && !isSilent) {
          console.log(`\nPush deferred: another sync is publishing to ${pushHost} (${holderText})`);
          console.log('Local JSONL file retained (ephemeral pattern - file will be deleted on next successful push)');
        }
      } else {
        // Push-phase progress (WL-0MXI991F8009E53E). Two operator-facing rules:
        //  1. A silent sync (`wl delete` auto-syncs with `silent: true`) still
        //     names the network phase — silence is for chatter, never for the
        //     fact that a multi-megabyte upload is running. Silent and `--json`
        //     runs get the line on stderr, so a `--json` payload stays valid
        //     JSON on stdout (AC1/AC4/AC5).
        //  2. While the push is in flight, a 10 s elapsed-time heartbeat ticks on
        //     stderr when the operator is attached to a TTY, so a slow upload is
        //     distinguishable from a wedged one (AC2).
        const announcement = pushPhaseAnnouncement({ silent: isSilent, isJsonMode });
        if (announcement.stream === 'stdout') {
          console.log(`\n${announcement.line}`);
        } else {
          console.error(`\n${announcement.line}`);
        }
        // The elapsed-time heartbeat and git's transfer meter are TTY-only and
        // never emitted under `--json` (AC2). `isTTY` is undefined when stderr is
        // captured, which is exactly when the meter would be noise.
        const showOperatorProgress = !isJsonMode && process.stderr.isTTY === true;
        const heartbeat: PushHeartbeat | null = showOperatorProgress
          ? startPushHeartbeat()
          : null;
        // AC3: surface git's own transfer meter when the operator has a TTY;
        // the heartbeat alone is sufficient when it cannot be shown.
        const showTransferProgress = showOperatorProgress;

        try {
          await phaseTimer.measureAsync('push', () =>
            gitPushDataFileToBranch(jsonlPath, 'Sync work items and comments', gitTarget, {
              allowSentinelAuthor: options.allowSentinelAuthor,
              allowedAuthors: options.allowedAuthors,
            }, { enabled: showTransferProgress })
          );
          if (!isJsonMode && !isSilent) {
            console.log('Changes pushed successfully');
          }

          // AC5: advance the per-type watermarks ONLY after a successful push.
          // (exportForSync never auto-advances; a failed push must not advance
          // the baseline past data that was never published.)
          //
          // Post-push local writes run in a SHORT mutation-lock window
          // (WL-0MXIH9PRZ003S1B3 AC4). The publishing lock is already held
          // here — the permitted acquisition order (publishing → mutation).
          // A failed push never reaches this block, so the JSONL is kept for
          // retry and no watermark is advanced; the export baselines above
          // were read inside the earlier mutation window.
          withStoreMutationLock(options.file, () => {
            const now = new Date().toISOString();
            db.markLastExportTimestamps({
              workitems: now,
              comments: now,
              edges: now,
              audit_results: now,
            });

            // §5.3 cadence tracking: each delta accumulates count + JSONL bytes;
            // a full snapshot resets the counters.
            let pushedBytes = 0;
            try {
              pushedBytes = fs.statSync(jsonlPath).size;
            } catch {
              /* best-effort; keep 0 */
            }
            if (syncMode === 'delta') {
              db.setDeltaSyncMetadata(
                deltaMeta.deltaSyncCount + 1,
                deltaMeta.deltaBytes + pushedBytes
              );
            } else {
              db.setDeltaSyncMetadata(0, 0);
            }

            // Delete local JSONL file after successful push (ephemeral pattern)
            // Only delete if push succeeded - keep for retry on failure
            db.deleteLocalJsonl();
          });
          
          if (!isJsonMode && !isSilent) {
            console.log('Local JSONL file cleaned up (ephemeral pattern)');
          }
        } catch (pushError) {
          // Push failed - keep JSONL for retry, but report the error. Name the
          // phase even in the silent flow: the thrown error carries the exact
          // command (e.g. `GitTimeoutError`), so an operator/agent can tell which
          // phase stopped and why (WL-0MXI991F8009E53E).
          if (!isJsonMode) {
            if (isSilent) {
              const message = pushError instanceof Error ? pushError.message : String(pushError);
              console.error(`\nPush phase failed: ${message}`);
            } else {
              console.log('\nPush failed - local JSONL file retained for retry');
            }
          }
          throw pushError;
        } finally {
          heartbeat?.stop();
          // Release the host slot on every outcome (success, failure, throw).
          pushSlot?.release();
        }
      }
    }
  } else {
    if (jsonlPath === null) {
      // Zero-change fast path with --no-push: nothing to export either.
      if (!isJsonMode && !isSilent) {
        console.log('\nNo changes to sync — skipping export (--no-push)');
      }
    } else {
      if (!isJsonMode && !isSilent) {
        console.log('\nSkipping git push (--no-push flag)');
        console.log('Local JSONL file retained (ephemeral pattern - file will be deleted on next successful push)');
      }
    }
  }
  
  // Attach the final per-phase timings (export/push may add windows after the
  // initial snapshot taken at result creation).
  result.phaseTimings = phaseTimer.timings();

  if (isJsonMode && !isSilent) {
    console.log(JSON.stringify({
      success: true,
      message: 'Sync completed successfully',
      sync: {
        file: options.file,
        store: storeInfo,
        summary: result,
        claimHolds: claimHoldDecisions,
        pushed: options.push
      }
    }, null, 2));
  } else if (!isSilent) {
    console.log('\n✓ Sync completed successfully');
  }

  // Record the last successful sync time
  if (!options.dryRun) {
    try {
      const configDir = path.dirname(options.file);
      const lastSyncTimePath = path.join(configDir, 'last-sync-time');
      fs.writeFileSync(lastSyncTimePath, new Date().toISOString(), 'utf-8');
    } catch {
      // Silently ignore write errors - non-critical feature
    }
  }

  // Persist the last-known sync point (remote tracking ref tip) so the next
  // sync only inspects commits since this point (identity gate, AC5). Written
  // only after a successful NON-dry-run sync — a refused sync never reaches
  // here, so the state file still points at the last accepted ref.
  if (!options.dryRun && remoteContentResult.remoteTrackingRef) {
    try {
      const refSha = await getRemoteTrackingRefSha(remoteContentResult.remoteTrackingRef);
      if (refSha) {
        writeLastSyncedRef(options.file, refSha);
      }
    } catch {
      // Non-critical: absent state file just widens the next scan.
    }
  }

  logConflictDetails(result, itemMergeResult.merged, logLine);
  finalizeLog(result);
  
  return result;
}

async function getGitInfo(remote: string): Promise<{ repoRoot?: string; currentBranch?: string; remoteUrl?: string; error?: string }> {
  try {
    const { stdout: repoRoot } = await execAsync('git rev-parse --show-toplevel');
    const { stdout: currentBranch } = await execAsync('git rev-parse --abbrev-ref HEAD');
    let remoteUrl: string | undefined;
    try {
      const { stdout } = await execAsync(`git remote get-url ${escapeShellArg(remote)}`);
      remoteUrl = stdout.trim();
    } catch {
      remoteUrl = undefined;
    }
    return {
      repoRoot: repoRoot.trim(),
      currentBranch: currentBranch.trim(),
      remoteUrl
    };
  } catch (error) {
    return { error: (error as Error).message };
  }
}

// Test-only alias so the shell-escaping unit test can drive getGitInfo()
// directly and inspect the exact command it hands to the shell, without
// spawning the CLI. The `sync debug --git-remote` flag path itself is covered
// end-to-end by tests/cli/sync-debug-git-remote.test.ts (WL-0MX6OP9WQ0012P9H).
// Not part of the public command surface.
export const _testOnly_getGitInfo = getGitInfo;

function getLocalDataInfo(filePath: string): { exists: boolean; items: number; comments: number; bytes: number } {
  if (!fs.existsSync(filePath)) {
    return { exists: false, items: 0, comments: 0, bytes: 0 };
  }

  const content = fs.readFileSync(filePath, 'utf-8');
  const data = importFromJsonlContent(content);
  const bytes = Buffer.byteLength(content, 'utf-8');
  return {
    exists: true,
    items: data.items.length,
    comments: data.comments.length,
    bytes
  };
}

export default function register(ctx: PluginContext): void {
  const { program, dataPath, output, utils } = ctx;

  const syncCommand = program
    .command('sync')
    .description('Sync work items with git repository (pull, merge with conflict resolution, and push)')
    .option('-f, --file <filepath>', 'Data file path', dataPath)
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--git-remote <remote>', 'Git remote to use for syncing data', DEFAULT_GIT_REMOTE)
    .option('--git-branch <ref>', 'Git ref to store worklog data (use refs/worklog/data to avoid GitHub PR banners)', DEFAULT_GIT_BRANCH)
    .option('--no-push', 'Skip pushing changes back to git')
    .option('--dry-run', 'Show what would be synced without making changes')
    .option('--allow-foreign-author', 'Allow any author (allow-all override for sync author gate; syncAllowedAuthors: [] default, list, null/true allow-all). Never bypasses empty-email gate; overrides syncAllowedAuthors/syncAllowForeignAuthor config')
    .option('--allow-sentinel-author', 'Incident remediation only: allow a one-off push even when git user.email is an incident-era sentinel identity (e.g. t@t.com). Never bypasses the empty-email refusal; does not modify syncAllowedAuthors; the bypass is audit-logged')
    .option('--accept-regressions', 'Accept regressions: allow remote defaults to overwrite local non-default values (regression guard bypass)')
    .option('--accept-shrink', 'Allow a full snapshot that would shrink a populated remote by an order of magnitude — deliberate mass-delete/re-anchor override for the fail-closed shrink guard')
    .option('--if-idle', 'Skip (exit 0) if another sync is already in progress — lock-aware guard for auto-sync spawners; prevents process pile-up under lock contention')
    .option('--no-re-sort', 'Skip automatic re-sort after sync')
    .option('--re-sort-sync', 'Force a synchronous re-sort after sync', false)
    .action(async (options: SyncOptions) => {
      utils.requireInitialized();
      const isJsonMode = utils.isJsonMode();

      const config = utils.getConfig();
      const defaults = getSyncDefaults(config || undefined);
      const gitRemote = options.gitRemote || defaults.gitRemote;
      const gitBranch = options.gitBranch || defaults.gitBranch;
      // Author-identity gate: CLI flag --allow-foreign-author overrides config to allow-all.
      // whitelist precedence: explicit syncAllowedAuthors wins; otherwise legacy boolean.
      const cliAllowForeign = options.allowForeignAuthor === true;
      const allowForeignAuthor = cliAllowForeign ? true : defaults.allowForeignAuthor;
      const allowedAuthors = cliAllowForeign ? null : defaults.allowedAuthors;
      // Push-side sentinel guard escape hatch (incident remediation only).
      const allowSentinelAuthor = options.allowSentinelAuthor === true;
      // Regression guard override: CLI flag wins over default (default false).
      const acceptRegressions = options.acceptRegressions ?? false;
      // Shrink-guard override: only an explicit flag bypasses the fail-closed guard.
      const acceptShrink = options.acceptShrink === true;
      
      // Re-sort control options (apply once after batch completes)
      const reSortNo = Boolean((options as any).noReSort) || false;
      const reSortSync = Boolean((options as any).reSortSync) || false;

      try {
        const isVerbose = program.opts().verbose;
        // Two-lock model (WL-0MXIH9PRZ003S1B3 AC5): `performSync` acquires the
        // store's own locks (publishing → mutation), so no caller holds the
        // mutation lock around it. The `--if-idle` guard follows the
        // PUBLISHING lock — a concurrent sync publishing to this store — never
        // the mutation lock an ordinary command holds; the inner acquisition
        // in `performSync` is reentrant.
        await withStorePublishLock(
          options.file || dataPath,
          () =>
            performSync(dataPath, utils.getDatabase, {
              file: options.file || dataPath,
              prefix: options.prefix,
              gitRemote,
              gitBranch,
              push: options.push ?? true,
              dryRun: options.dryRun ?? false,
              silent: false,
              isJsonMode,
              isVerbose,
              allowForeignAuthor,
              allowedAuthors,
              acceptRegressions,
              acceptShrink,
              allowSentinelAuthor
            }),
          options.ifIdle ? { skipIfLocked: true } : undefined
        );

        // Post-sync read-cache invalidation (F3 — WL-0MSGAEJQA005QG3W): a
        // successful sync pulled and merged remote data into the DB. Bump the
        // read-cache state counter so entries cached BEFORE or DURING the
        // sync window are never served — the next identical read must return
        // post-pull data (AC1). Only reached on success: skipped (lock busy)
        // and failed syncs exit before this line and do not refresh the
        // sync heartbeat either (AC3).
        if (process.env.WL_CACHE_DISABLED !== '1') {
          invalidateCacheForWrite();
        }
      } catch (error) {
        // Lock-aware guard: another sync holds the lock — skip gracefully
        // (exit 0, no error) so auto-sync spawners do not pile up waiting.
        if (error instanceof LockBusyError) {
          if (isJsonMode) {
            output.json({
              success: true,
              skipped: true,
              reason: 'another sync is already in progress'
            });
          } else {
            console.log('\nSync skipped: another sync is already in progress');
          }
          process.exit(0);
        }
        if (isJsonMode) {
          output.json({
            success: false,
            error: (error as Error).message
          });
        } else {
          console.error('\n✗ Sync failed:', (error as Error).message);
        }
        process.exit(1);
      }

      // After sync completes, run a single bounded/opt-out re-sort unless
      // disabled (SA-0MXQ490W8005PKUJ: never rewrite the whole backlog per sync).
      try {
        const db = utils.getDatabase(options.prefix);
        if (!reSortNo && typeof (db as any).reSort === 'function') {
          if (reSortSync) autoReSort(db);
          else void Promise.resolve().then(() => autoReSort(db));
        }
      } catch (_e) {}
    });

  syncCommand
    .command('debug')
    .description('Show sync diagnostics (data path, git ref, local/remote counts)')
    .option('-f, --file <filepath>', 'Data file path', dataPath)
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--git-remote <remote>', 'Git remote to use for syncing data', DEFAULT_GIT_REMOTE)
    .option('--git-branch <ref>', 'Git ref to store worklog data (use refs/worklog/data to avoid GitHub PR banners)', DEFAULT_GIT_BRANCH)
    .action(async (_options: SyncDebugOptions, cmd: Command) => {
      utils.requireInitialized();
      const isJsonMode = utils.isJsonMode();

      const config = utils.getConfig();
      const defaults = getSyncDefaults(config || undefined);
      // `--file` / `--prefix` are shadowed exactly the same way as the git
      // options below: both are declared on the parent `sync` command AND on
      // this `debug` subcommand, so Commander 11 attaches a supplied value to
      // the PARENT's option object while the action's own `options` keeps the
      // declared default. Reading `options.file` therefore always reported the
      // default data path and `options.prefix` was ignored entirely
      // (WL-0MX6T4END002OJUL). Resolve both from the merged option set
      // (`optsWithGlobals()`) so the value the command line actually supplied
      // is honoured, whether it appears before or after `debug`. The prefix
      // resolution mirrors `getDatabase()` (explicit flag → config → default)
      // so the reported prefix is the one a real sync would use.
      const mergedOptions = cmd.optsWithGlobals() as SyncDebugOptions;
      const gitRemote = mergedOptions.gitRemote || defaults.gitRemote;
      const gitBranch = mergedOptions.gitBranch || defaults.gitBranch;
      const filePath = mergedOptions.file || dataPath;
      const prefix = mergedOptions.prefix || config?.prefix || getDefaultPrefix();

      const gitInfo = await getGitInfo(gitRemote);
      const localInfo = getLocalDataInfo(filePath);
      let remoteInfo: { exists: boolean; items: number; comments: number; bytes: number; error?: string } = {
        exists: false,
        items: 0,
        comments: 0,
        bytes: 0
      };

      try {
        const gitTarget: GitTarget = { remote: gitRemote, branch: gitBranch };
        const remoteContent = await getRemoteDataFileContent(filePath, gitTarget);
        if (remoteContent) {
          const remoteData = importFromJsonlContent(remoteContent);
          remoteInfo = {
            exists: true,
            items: remoteData.items.length,
            comments: remoteData.comments.length,
            bytes: Buffer.byteLength(remoteContent, 'utf-8')
          };
        }
      } catch (error) {
        remoteInfo = {
          exists: false,
          items: 0,
          comments: 0,
          bytes: 0,
          error: (error as Error).message
        };
      }

      const payload = {
        success: true,
        debug: {
          file: filePath,
          prefix,
          git: {
            remote: gitRemote,
            branch: gitBranch,
            repoRoot: gitInfo.repoRoot,
            currentBranch: gitInfo.currentBranch,
            remoteUrl: gitInfo.remoteUrl,
            error: gitInfo.error
          },
          local: localInfo,
          remote: remoteInfo
        }
      };

      if (isJsonMode) {
        output.json(payload);
        return;
      }

      console.log('Sync Debug');
      console.log(`Data file: ${filePath}`);
      console.log(`Prefix: ${prefix}`);
      console.log(`Git remote: ${gitRemote}`);
      console.log(`Git ref: ${gitBranch}`);
      if (gitInfo.repoRoot) console.log(`Repo root: ${gitInfo.repoRoot}`);
      if (gitInfo.currentBranch) console.log(`Current branch: ${gitInfo.currentBranch}`);
      if (gitInfo.remoteUrl) console.log(`Remote URL: ${gitInfo.remoteUrl}`);
      if (gitInfo.error) console.log(`Git error: ${gitInfo.error}`);
      console.log(`Local data: ${localInfo.exists ? 'present' : 'missing'} (${localInfo.items} items, ${localInfo.comments} comments, ${localInfo.bytes} bytes)`);
      if (remoteInfo.error) {
        console.log(`Remote data: error (${remoteInfo.error})`);
      } else {
        console.log(`Remote data: ${remoteInfo.exists ? 'present' : 'missing'} (${remoteInfo.items} items, ${remoteInfo.comments} comments, ${remoteInfo.bytes} bytes)`);
      }
    });
}
