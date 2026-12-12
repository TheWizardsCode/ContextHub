/**
 * src/sync/push.ts — publishing the serialized worklog data file.
 *
 * Incremental `gitPushDataFileToBranch` and force-rewrite
 * `rewriteAndForcePushDataFile` share the private `withDataFileInTempWorktree`
 * helper. Their divergence stays explicit via the `emptyStage` and `missingFile`
 * policies (`'skip' | 'throw'`), `forceOrphan`, `skipPrePushHint` and the
 * incremental `prepareWorktree` cleanup. Extracted from `src/sync.ts`
 * (WL-0MVP9RW4Z006VLW1, child 5/6 of WL-0MVGKGMU400631VZ); preamble
 * deduplicated in WL-0MVRN3EIY004UPWF.
 */

import * as fs from 'fs';
import * as path from 'path';
import { execAsync, boundedGitExecAsync, escapeShellArg, type GitTimeoutKnob } from './git-exec.js';
import { loadConfigRelaxed, resolveSyncPushTimeoutMs } from '../config.js';
import { getRemoteTrackingRef } from './refs.js';
import { getRepoRoot, getRepoRelativePath, assertDataFileInCwdRepo } from './repo-context.js';
import { enforcePushAuthorIdentity } from './author-identity.js';
import { withTempWorktree, listTrackedFiles, ensureDir } from './worktree.js';
import type { GitTarget, PushAuthorityOptions } from './types.js';

/** Knob pair named in a push-bound timeout diagnostic (WL-0MXI98ZQY000D5VK). */
const SYNC_PUSH_TIMEOUT_KNOB: GitTimeoutKnob = {
  configKey: 'syncPushTimeoutMs',
  envVar: 'WL_SYNC_PUSH_TIMEOUT_MS',
};

/**
 * Bound options for a network push: the configured ceiling (config → env →
 * default) and the push knob label, so a stalled connection is cut short and
 * the diagnostic names the right knob rather than the fetch pair.
 */
function pushBoundOptions(): { timeoutMs: number; knob: GitTimeoutKnob } {
  return {
    timeoutMs: resolveSyncPushTimeoutMs(loadConfigRelaxed()),
    knob: SYNC_PUSH_TIMEOUT_KNOB,
  };
}

interface DataFilePreambleOptions {
  /** `'skip'` no-op (tail not invoked); `'throw'` raises. */
  emptyStage: 'skip' | 'throw';
  /** `'skip'` resolves silently; `'throw'` raises the not-found error. */
  missingFile: 'skip' | 'throw';
  forceOrphan?: boolean;
  skipPrePushHint?: boolean;
  prepareWorktree?: (ctx: { worktreePath: string; relativePath: string }) => Promise<void>;
}

/** Mode-specific tail invoked after the shared preamble has committed. */
type DataFilePushTail<T> = (ctx: { worktreePath: string; relativePath: string; pushTarget: string }) => Promise<T>;

async function withDataFileInTempWorktree<T>(file: string, msg: string, target: GitTarget, run: DataFilePushTail<T>, opts: DataFilePreambleOptions & { emptyStage: 'throw'; missingFile: 'throw' }): Promise<T>;
async function withDataFileInTempWorktree<T>(file: string, msg: string, target: GitTarget, run: DataFilePushTail<T>, opts: DataFilePreambleOptions): Promise<T | undefined>;
/** Shared preamble; the overload keeps the return honest (only all-throw returns `T`). */
async function withDataFileInTempWorktree<T>(
  repoDataFilePath: string,
  commitMessage: string,
  target: GitTarget,
  run: DataFilePushTail<T>,
  options: DataFilePreambleOptions
): Promise<T | undefined> {
  // Cross-project safety guard: never push the data file to a different
  // repository's remote ref than the one owning the file.
  await assertDataFileInCwdRepo(repoDataFilePath);

  // SAFETY GUARD: reject pushes to regular branches or tags. Worklog data must
  // only be stored on dedicated refs under refs/worklog/ to prevent accidental
  // corruption of the project working tree (see WL-0MQRBT8BS00355AB).
  const branch = target.branch;
  if (branch.startsWith('refs/heads/') || branch.startsWith('refs/tags/')) {
    const hint = options.skipPrePushHint
      ? ' Use WORKLOG_SKIP_PRE_PUSH=1 to bypass the pre-push hook.'
      : '';
    throw new Error(
      `Refusing to push worklog data to '${branch}'. ` +
      `Worklog data must be pushed to a dedicated ref under refs/worklog/ ` +
      `(e.g. refs/worklog/data).${hint}`
    );
  }

  // Push ONLY the data file, committing it on a dedicated branch in a temp
  // worktree based on the remote branch tip.
  await execAsync('git rev-parse --git-dir');

  const repoRootPath = await getRepoRoot();
  const { relativePath } = getRepoRelativePath(repoRootPath, repoDataFilePath);
  const srcAbsPath = path.resolve(repoDataFilePath);

  if (!fs.existsSync(srcAbsPath)) {
    if (options.missingFile === 'throw') throw new Error(`Worklog data file not found: ${srcAbsPath}`);
    return undefined;
  }

  const pushTarget = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;

  return withTempWorktree(
    repoRootPath,
    target,
    async (worktreePath) => {
      if (options.prepareWorktree) await options.prepareWorktree({ worktreePath, relativePath });

      const dstAbsPath = path.join(worktreePath, relativePath);
      ensureDir(path.dirname(dstAbsPath));
      fs.copyFileSync(srcAbsPath, dstAbsPath);

      const escapedMsg = escapeShellArg(commitMessage);
      const escapedRel = escapeShellArg(relativePath);

      // Stage and commit only the JSONL file. `.worklog/` is commonly
      // gitignored, so force-add it to this dedicated ref.
      await execAsync(`git -C ${escapeShellArg(worktreePath)} add -f -- ${escapedRel}`);
      const { stdout: staged } = await execAsync(
        `git -C ${escapeShellArg(worktreePath)} diff --cached --name-only -- ${escapedRel}`
      );
      if (!staged.trim()) {
        if (options.emptyStage === 'throw') throw new Error('Nothing staged for the rewrite; aborting to avoid an empty ref');
        return undefined;
      }

      await execAsync(`git -C ${escapeShellArg(worktreePath)} commit -m ${escapedMsg}`);

      return run({ worktreePath, relativePath, pushTarget });
    },
    { forceOrphan: options.forceOrphan ?? false }
  );
}

/**
 * Transfer-progress wiring for the push (WL-0MXI991F8009E53E AC2/AC3).
 *
 * `enabled` means the operator is attached to a TTY: git's `--progress` meter
 * is then requested and its stderr chunks are forwarded verbatim (a carriage
 * return updates the meter in place). Progress lives on stderr, so it can
 * never pollute a `--json` payload on stdout; the sync layer disables it for
 * `--json` anyway.
 */
export interface PushTransferProgressOptions {
  /** Request `--progress` from git and stream its stderr to `stderr`. */
  enabled?: boolean;
  /** Sink for git's progress chunks (default `process.stderr.write`). */
  stderr?: (chunk: string) => void;
}

/**
 * Push the serialized worklog data file to the dedicated remote ref.
 *
 * Delta-aware (WL-0MSAKUBKW006FN8Q): the file is a FULL snapshot or a DELTA;
 * both become a new commit on the existing branch history so
 * `replayRemoteDeltaChain` can walk back to the newest full snapshot.
 */
export async function gitPushDataFileToBranch(
  repoDataFilePath: string,
  commitMessage: string,
  target: GitTarget,
  authorityOptions: PushAuthorityOptions = {},
  progressOptions: PushTransferProgressOptions = {}
): Promise<void> {
  // Push-side identity guard (WL-0MWGO58KL00187CO): refuse BEFORE committing or
  // pushing when user.email is empty or an incident-era sentinel. The empty
  // refusal is absolute; a sentinel is refused unless `--allow-sentinel-author`.
  await enforcePushAuthorIdentity(authorityOptions);

  await withDataFileInTempWorktree(
    repoDataFilePath,
    commitMessage,
    target,
    // Push only this commit to the dedicated ref.
    async ({ worktreePath, pushTarget }) => {
      const showProgress = progressOptions.enabled === true;
      const progressFlag = showProgress ? ' --progress' : '';
      const progressStderr =
        progressOptions.stderr ??
        ((chunk: string) => {
          process.stderr.write(chunk);
        });
      await boundedGitExecAsync(
        `git -C ${escapeShellArg(worktreePath)} push --no-verify${progressFlag} ${escapeShellArg(target.remote)} HEAD:${escapeShellArg(pushTarget)}`,
        {
          ...pushBoundOptions(),
          // Surface the transfer meter as it arrives; supplying the sink also
          // caps the retained stderr so the chatty progress stream is never
          // accumulated indefinitely (AC3 / Constraints).
          ...(showProgress ? { onStderrData: progressStderr } : {}),
        }
      );
    },
    {
      emptyStage: 'skip',
      missingFile: 'skip',
      skipPrePushHint: true,
      prepareWorktree: async ({ worktreePath, relativePath }) => {
        // Keep the dedicated data branch to ONLY the JSONL file: prune foreign
        // tracked files here, before the data file is copied (a later clean
        // would delete the not-yet-staged copy).
        try {
          const tracked = await listTrackedFiles(worktreePath);
          const others = tracked.filter(p => p !== relativePath);
          if (others.length > 0) {
            for (const p of others) {
              await execAsync(`git -C ${escapeShellArg(worktreePath)} rm -r -- ${escapeShellArg(p)}`);
            }
            await execAsync(`git -C ${escapeShellArg(worktreePath)} clean -fdx`);
          }
        } catch {
          // ignore; we'll still proceed to commit the JSONL file
        }
      },
    }
  );
}

/**
 * Rewrite a project's worklog data ref so it contains ONLY the given JSONL,
 * force-pushing a fresh orphan commit that bypasses the polluted history. The
 * remote-ref cleanup half of `wl doctor foreign-items --apply --push`: never
 * fetches the remote, creates an orphan branch with only the clean JSONL,
 * force-pushes it, and updates the local tracking ref. Returns the new tip SHA.
 */
export async function rewriteAndForcePushDataFile(
  repoDataFilePath: string,
  commitMessage: string,
  target: GitTarget
): Promise<string> {
  // Push-side identity guard (WL-0MWGO58KL00187CO): no escape hatch here —
  // remote-pollution remediation is never a reason to publish a sentinel.
  await enforcePushAuthorIdentity();

  const remoteTrackingRef = getRemoteTrackingRef(target.remote, target.branch);

  // Both skip policies throw, so the overload returns a definite SHA the caller
  // cannot silently drop.
  const tipSha = await withDataFileInTempWorktree(
    repoDataFilePath,
    commitMessage,
    target,
    async ({ worktreePath, pushTarget }) => {
      // Force-push the orphan commit, replacing the polluted remote ref. Same
      // stall bound as the incremental push: a dead uplink must not hang an
      // operator-driven `wl doctor foreign-items --apply --push`
      // (WL-0MXI98ZQY000D5VK AC4).
      await boundedGitExecAsync(
        `git -C ${escapeShellArg(worktreePath)} push --force --no-verify ${escapeShellArg(target.remote)} HEAD:${escapeShellArg(pushTarget)}`,
        pushBoundOptions()
      );
      const { stdout } = await execAsync(`git -C ${escapeShellArg(worktreePath)} rev-parse HEAD`);
      return stdout.trim();
    },
    { emptyStage: 'throw', missingFile: 'throw', forceOrphan: true }
  );

  // Point the local tracking ref at the clean ref so a subsequent `wl sync`
  // does not read the polluted one.
  if (tipSha) await execAsync(`git update-ref ${escapeShellArg(remoteTrackingRef)} ${escapeShellArg(tipSha)}`);

  return tipSha;
}
