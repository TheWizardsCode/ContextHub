/**
 * src/validators/finding-key.ts — acceptance-shape validation of the
 * `--finding-key` CLI flag (WL-0MYA7R843005A5A2, parent WL-0MY632TU8006N7W7).
 *
 * ## Why the acceptance shape is strict about three things only
 *
 * A finding key is a *stable identity*: the same logical finding must produce
 * the same key across runs, machines and checkouts. Three shapes break that
 * guarantee and are therefore rejected rather than stored silently:
 *
 * - an **absolute path** (`complexity:/home/user/project/src/foo.ts`) ties the
 *   identity to one machine's filesystem layout;
 * - a **`.worklog/worktrees/<id>/` prefix** ties it to one ephemeral worktree
 *   (the id changes per item, the worktree is removed after delivery);
 * - a **trailing `:<line>` component** ties it to a line number that shifts on
 *   every edit above the finding.
 *
 * Everything else the stable content-based form
 * `<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or
 * code-span digest>]` admits is accepted **byte-identically**: this validator
 * deliberately does not normalise, re-root or rewrite a key. Scanner-side path
 * normalisation is the caller's responsibility (stated assumption of the
 * item); the validator's job is acceptance shape, not correction.
 *
 * A rule code may itself contain a colon (e.g. `sonarjs:cognitive-complexity`)
 * and a digest/symbol suffix is fine — only the three forbidden shapes above
 * are rejected (deliberately not over-strict).
 *
 * A blank value is *not* an error: it is the documented **clear** form,
 * matching `--start-on ""`.
 */

/** The CLI flag this validator guards (named in every error message). */
export const FINDING_KEY_FLAG = '--finding-key';

/** Accepted example shown in every rejection; itself an accepted key. */
export const FINDING_KEY_EXAMPLE = 'complexity:src/foo.ts';

/** Why a value was rejected — machine-readable for tests and callers. */
export type FindingKeyRejectionReason =
  | 'absolute-path'
  | 'worktree-prefix'
  | 'line-suffix';

/** A successfully accepted `--finding-key` value. */
export interface FindingKeyOptionAccepted {
  ok: true;
  /**
   * The accepted key, **byte-identical** to the input (never normalised or
   * rewritten), or the empty string for the clear form.
   */
  value: string;
  /** True when the input was blank, i.e. "clear the finding key". */
  clear: boolean;
}

/** A rejected `--finding-key` value with an actionable message. */
export interface FindingKeyOptionRejected {
  ok: false;
  reason: FindingKeyRejectionReason;
  /** The received value, echoed in the message. */
  value: string;
  /** Actionable message naming the flag, the value and an accepted example. */
  message: string;
}

export type FindingKeyOptionResult = FindingKeyOptionAccepted | FindingKeyOptionRejected;

/** Prefix of the ephemeral worktree layout the identity must never carry. */
const WORKTREE_PREFIX = '.worklog/worktrees/';

/** A purely-numeric trailing component (a `:<line>` number). */
const NUMERIC_SUFFIX = /^\d+$/;

/**
 * Validate a `--finding-key` value against the stable acceptance shape.
 *
 * Accepted values are returned byte-identically — the validator does not
 * normalise, re-root or rewrite them (path normalisation is the caller's
 * responsibility, per the item's stated assumption).
 *
 * @param raw - The flag value as typed (empty for the documented clear form).
 * @param flag - The flag name to name in the error message (defaults to
 *   `--finding-key`; a sibling option can reuse the same contract).
 * @returns The accepted key, or an actionable rejection.
 */
export function parseFindingKeyOption(
  raw: string,
  flag: string = FINDING_KEY_FLAG,
): FindingKeyOptionResult {
  const value = raw === undefined || raw === null ? '' : String(raw);

  // The documented clear form: `--finding-key ""` clears the key.
  if (value === '') {
    return { ok: true, value: '', clear: true };
  }

  const reject = (reason: FindingKeyRejectionReason): FindingKeyOptionRejected => ({
    ok: false,
    reason,
    value,
    message: formatRejection(flag, value, reason),
  });

  // Split on every colon: the first component is the rule/smell code (which
  // may itself contain colons), the remaining components carry the
  // repository-relative path and an optional digest/symbol suffix.
  const parts = value.split(':');
  const rest = parts.slice(1);

  // An absolute path component (e.g. `/home/user/project/src/foo.ts`).
  if (rest.some((part) => part.startsWith('/'))) {
    return reject('absolute-path');
  }

  // An ephemeral worktree path component (`.worklog/worktrees/<id>/…`).
  if (rest.some((part) => part.startsWith(WORKTREE_PREFIX))) {
    return reject('worktree-prefix');
  }

  // A trailing `:<line>` component — the final component is a bare line
  // number, which shifts on every edit above the finding.
  const last = rest[rest.length - 1];
  if (last !== undefined && NUMERIC_SUFFIX.test(last)) {
    return reject('line-suffix');
  }

  // Accepted: returned byte-identically, never rewritten.
  return { ok: true, value, clear: false };
}

/**
 * Build the actionable rejection message: it names the flag, echoes the
 * received value, explains why the shape is unstable, and shows the accepted
 * content-based example and the clear form.
 */
function formatRejection(
  flag: string,
  value: string,
  reason: FindingKeyRejectionReason,
): string {
  const explanation: Record<FindingKeyRejectionReason, string> = {
    'absolute-path':
      'its path component is absolute, tying the identity to one machine\'s filesystem layout',
    'worktree-prefix':
      `its path component is inside ${WORKTREE_PREFIX}<id>/…, an ephemeral worktree whose identity changes per item`,
    'line-suffix':
      'it ends with a `:<line>` number, which shifts on every edit above the finding',
  };

  return (
    `Invalid ${flag} value "${value}": ${explanation[reason]}. ` +
    `Expected the stable content-based form ` +
    `<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>], ` +
    `e.g. "${FINDING_KEY_EXAMPLE}". ` +
    `Pass ${flag} "" to clear the value.`
  );
}