/**
 * Unlock command – inspect and remove stale worklog lock files.
 *
 * Two-lock model (WL-0MXIHA7JQ000YV4V, parent WL-0MXI995OE0058FIY): the store
 * has both a mutation lock (`<store>.jsonl.lock`, local read-modify-write and
 * the sync persist window) and a publishing lock
 * (`<store>.jsonl.publish.lock`, network/publish phases). `wl unlock` inspects
 * and removes **both**, so a stale publishing lock left by a crashed sync is
 * recoverable as well as a stale mutation lock.
 *
 * Usage:
 *   wl unlock              Display lock status (interactive prompt to remove)
 *   wl unlock --force      Remove the lock without prompting
 *   wl --json unlock       JSON output (names which lock(s) were found/removed)
 */

import * as fs from 'fs';
import type { PluginContext } from '../plugin-types.js';
import type { UnlockOptions } from '../cli-types.js';
import {
  getLockPathForJsonl,
  getLockPathForPublish,
  readLockInfo,
  isProcessAlive,
  formatLockAge,
} from '../file-lock.js';

/** Which of the store's two locks a report row describes. */
type LockKind = 'mutation' | 'publishing';

interface LockTarget {
  kind: LockKind;
  path: string;
}

interface LockInfoOutput {
  pid: number;
  hostname: string;
  acquiredAt: string;
  age: string;
}

interface LockReport {
  kind: LockKind;
  path: string;
  found: boolean;
  removed: boolean;
  corrupted?: boolean;
  lockInfo?: LockInfoOutput;
}

export default function register(ctx: PluginContext): void {
  const { program, dataPath, output, utils } = ctx;

  program
    .command('unlock')
    .description('Inspect or remove stale worklog lock files (mutation and publishing)')
    .option('--force', 'Remove the lock file without prompting')
    .action((options: UnlockOptions) => {
      const jsonMode = utils.isJsonMode();
      const targets: LockTarget[] = [
        { kind: 'mutation', path: getLockPathForJsonl(dataPath) },
        { kind: 'publishing', path: getLockPathForPublish(dataPath) },
      ];

      const reports: LockReport[] = [];
      const found: LockReport[] = [];

      for (const target of targets) {
        // ----------------------------------------------------------------
        // Lock file absent
        // ----------------------------------------------------------------
        if (!fs.existsSync(target.path)) {
          reports.push({ kind: target.kind, path: target.path, found: false, removed: false });
          continue;
        }

        // ----------------------------------------------------------------
        // Lock file exists – try to read metadata
        // ----------------------------------------------------------------
        const lockInfo = readLockInfo(target.path);
        const corrupted = lockInfo === null;
        const report: LockReport = {
          kind: target.kind,
          path: target.path,
          found: true,
          removed: false,
        };

        if (corrupted) {
          report.corrupted = true;
          if (!jsonMode) {
            console.log(`${labelFor(target.kind)} (${target.path}):`);
            console.log('Lock file is corrupted (could not parse metadata).');
          }
          if (options.force) {
            fs.unlinkSync(target.path);
            report.removed = true;
            if (!jsonMode) {
              console.log('Lock file removed.');
            }
          } else if (!jsonMode) {
            console.log("Run 'wl unlock --force' to remove it.");
          }
          reports.push(report);
          found.push(report);
          continue;
        }

        const alive = isProcessAlive(lockInfo.pid);
        const age = formatLockAge(lockInfo.acquiredAt);
        report.lockInfo = {
          pid: lockInfo.pid,
          hostname: lockInfo.hostname,
          acquiredAt: lockInfo.acquiredAt,
          age,
        };

        if (!jsonMode) {
          console.log(`${labelFor(target.kind)} (${target.path}):`);
          console.log(`Lock held by PID ${lockInfo.pid} on ${lockInfo.hostname}`);
          console.log(`Acquired: ${lockInfo.acquiredAt} (${age})`);
          if (alive) {
            console.log(`PID ${lockInfo.pid} is still running.`);
          } else {
            console.log(`PID ${lockInfo.pid} is no longer running.`);
          }
        }

        if (options.force) {
          fs.unlinkSync(target.path);
          report.removed = true;
          if (!jsonMode) {
            console.log('Lock file removed.');
          }
        } else if (!jsonMode) {
          console.log("Run 'wl unlock --force' to remove the lock file.");
        }

        reports.push(report);
        found.push(report);
      }

      if (jsonMode) {
        // Backwards-compatible top-level fields: `lockFound`/`removed` cover
        // any lock, `corrupted` is true when any found lock is unparseable,
        // and `lockInfo` is set when exactly one lock was found (the previous
        // single-lock shape). The `locks` array names each lock inspected.
        const payload: Record<string, unknown> = {
          success: true,
          lockFound: found.length > 0,
          removed: reports.some((r) => r.removed),
          locks: reports,
        };
        if (found.some((r) => r.corrupted)) {
          payload.corrupted = true;
        }
        if (found.length === 1 && !found[0].corrupted) {
          payload.lockInfo = found[0].lockInfo;
        }
        output.json(payload);
        return;
      }

      if (found.length === 0) {
        console.log('No lock file found.');
      }
    });
}

/** Human-readable label for a lock kind. */
function labelFor(kind: LockKind): string {
  return kind === 'publishing' ? 'Publishing lock' : 'Mutation lock';
}
