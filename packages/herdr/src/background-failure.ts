/**
 * packages/herdr/src/background-failure.ts — classification of a failed
 * background (`open_pane: false`) dispatch and the retry-eligibility rule
 * (WL-0MXF5H3OE00106SL).
 *
 * A no-pane shortcut has no pane and no exit status the operator can see, so
 * the failure has to be *described*: this module maps a non-zero exit plus the
 * run's log tail to an actionable classification, and decides whether the
 * command may be retried automatically (idempotent `wl update` only).
 *
 * Leaf module: no runtime imports from the rest of the plugin (parent split
 * family contract — keeps `index.ts`/`index.background.ts` cycle-free).
 */

import type { BackgroundFailureNotice } from './worklist.types.js';

/** How a background failure is reported to the operator. */
export type BackgroundFailureKind =
  /** The mutation lock could not be acquired (another writer is syncing). */
  | 'lock-timeout'
  /** Anything else: the command exited non-zero for its own reasons. */
  | 'generic';

/**
 * Operator-facing classification of a failed background dispatch. `null` from
 * {@link classifyBackgroundFailure} means the run succeeded (exit 0).
 */
export interface BackgroundFailureClassification {
  kind: BackgroundFailureKind;
  /** Box title (rendered in the accent colour by the notice dialog). */
  title: string;
  /** Multi-line body: what happened, the command, and the log path. */
  body: string;
}

/**
 * Bounded automatic retry for an idempotent background mutation: after a
 * failed attempt wait 2s, then a further 5s — three attempts in total
 * (WL-0MXF5H3OE00106SL AC3). Never an unbounded loop.
 */
export const BACKGROUND_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000];

/** Body length cap for a generic failure before the log tail is truncated. */
const EXCERPT_LIMIT = 200;

/**
 * `wl` names the mutation lock and the timeout when it cannot acquire it.
 * Matching on this (rather than any timeout) keeps an unrelated network or
 * command timeout on the generic path.
 */
const LOCK_TIMEOUT_PATTERN = /failed to acquire (?:a )?file lock/i;

/**
 * Strip the `!!`/`!` shell-history prefixes a shortcut command may carry before
 * inspecting its words (mirrors `stripCommandPrefix`, duplicated here so this
 * leaf module stays dependency-free).
 */
function stripShellPrefix(command: string): string {
  if (command.startsWith('!!')) return command.slice(2);
  if (command.startsWith('!')) return command.slice(1);
  return command;
}

/**
 * True when the background command may be retried automatically
 * (WL-0MXF5H3OE00106SL AC3).
 *
 * Restricted to `wl update …`: the update command sets absolute values, so a
 * repeat is idempotent. `wl create`, `wl comment add`, agent dispatches and
 * everything else must fail fast — a repeat could duplicate an item or a
 * comment.
 */
export function isRetryableBackgroundCommand(command: string): boolean {
  return /^wl\s+update\b/.test(stripShellPrefix(command).trim());
}

/** Compact whitespace and bound the log tail shown to the operator. */
function shortExcerpt(excerpt: string | null | undefined): string {
  return (excerpt ?? '').trim().replace(/\s+/g, ' ').slice(0, EXCERPT_LIMIT);
}

/**
 * Classify a non-zero background exit into operator-facing text
 * (WL-0MXF5H3OE00106SL AC1/AC2). Returns `null` for a clean (exit 0) run.
 *
 * A lock-acquire timeout is reported as an actionable "worklog is busy, retry
 * shortly" message: `wl`'s own advice ("Run 'wl unlock'") is wrong when the
 * lock is held by a live sync (WL-0MLZJ6J500NLB8FI), so the raw excerpt stays
 * in the log file instead of being echoed at the operator.
 *
 * @param command - the dispatched command (shown so the operator knows what failed)
 * @param code - process exit code (null when terminated by a signal)
 * @param signal - termination signal (null when exited normally)
 * @param excerpt - tail of the run's log file (used for classification)
 * @param logPath - the per-run log file holding the full output
 */
export function classifyBackgroundFailure(
  command: string,
  code: number | null,
  signal: string | null,
  excerpt: string | null | undefined,
  logPath: string,
): BackgroundFailureClassification | null {
  if (code === 0) return null;

  const reason =
    code !== null ? `exit ${code}` : signal ? `signal ${signal}` : 'unknown failure';

  if (excerpt && LOCK_TIMEOUT_PATTERN.test(excerpt)) {
    return {
      kind: 'lock-timeout',
      title: '⚠ WORKLOG BUSY — CHANGE NOT APPLIED',
      body: [
        'Worklog is busy (sync in progress) — your change was NOT applied. Retry shortly.',
        `Command: ${command}`,
        `Reason: ${reason} (mutation lock timeout)`,
        `Log: ${logPath}`,
      ].join('\n'),
    };
  }

  const short = shortExcerpt(excerpt);
  return {
    kind: 'generic',
    title: '⚠ BACKGROUND COMMAND FAILED',
    body: [
      `Command: ${command}`,
      `Reason: ${reason}`,
      ...(short ? [`Output: ${short}`] : []),
      `Log: ${logPath}`,
    ].join('\n'),
  };
}

/**
 * Build the durable notice payload the worklist paints for a final background
 * failure (WL-0MXF5H3OE00106SL AC1). The per-run log path doubles as the
 * notice's identity: every dispatch writes its own log file, so a dismissed
 * notice can never suppress a newer failure.
 */
export function createBackgroundFailureNotice(
  command: string,
  failure: BackgroundFailureClassification,
  logPath: string,
): BackgroundFailureNotice {
  return { ...failure, key: logPath, command, logPath };
}
