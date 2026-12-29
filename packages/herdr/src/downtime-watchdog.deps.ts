/**
 * packages/herdr/src/downtime-watchdog.deps.ts — the watchdog's injected
 * exec/deps boundary (WL-0MXZCT2TT004XTPJ, child of WL-0MXYMK2K1005ONZC).
 *
 * The machine-level downtime-dispatch watchdog performs EVERY external
 * read/write through this single seam — `herdr` CLI and `wl` invocations,
 * HTTP reads (proxy status, audit availability), Discord webhook delivery
 * (`postWebhook`, the escalation slice), filesystem state reads, and the one
 * remediation mutation. No production watchdog code
 * may reach for the child-process, network or filesystem-mutation node
 * modules directly: `downtime-watchdog.safety.test.ts` scans the watchdog
 * module family for bypass imports and pins the remediation allow-list as
 * the only mutation surface.
 *
 * Seam classification (the contract the safety tests pin):
 *
 *   - READ seams (`exec`, `httpGet`, `readState`) — may observe, never
 *     mutate. The `exec` seam's argv contract is read-only commands
 *     (`herdr pane list`, `wl show`, `wl dep list`, …); the command
 *     allow-list is pinned by a later watchdog item, but the boundary type
 *     already withholds every mutating capability behind dedicated seams.
 *   - MUTATION seams (`writeCursor`) — the ONLY remediation surface.
 *     Initially exactly one entry: charge the stuck root's fair-share
 *     cursor (the `advanceRoot` semantics — coordination-lock guarded,
 *     fail-open on contention). Never a work item, claim, assignee, pane,
 *     worktree, budget entry or leader lease.
 *   - BOOKKEEPING seams (`writeState`, `appendLog`) — the watchdog's own
 *     bounded state file (`watchdog-state.json`) and log (`watchdog.log`).
 *     These are NOT remediation mutations: they never touch the dispatcher,
 *     a work item, a pane or git. They are kept in a separate registry so
 *     the remediation allow-list stays exactly `['writeCursor']`
 *     (WL-0MXZCT5SA005EBU1).
 *
 * Test-first ordering: this module lands BEFORE any production watchdog code
 * exists, so every later watchdog feature is built against the seam rather
 * than widening it.
 */

// ── Seam result shapes ─────────────────────────────────────────────────

/** Result of one subprocess invocation through the `exec` seam. */
export interface WatchdogExecResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  /** `null` when the process could not be started or timed out. */
  exitCode: number | null;
}

/** Result of one HTTP GET through the `httpGet` seam. */
export interface WatchdogHttpResponse {
  ok: boolean;
  status: number;
  body: string;
}

/**
 * Request for the boundary's ONLY mutation: charge one root's fair-share
 * cursor. Mirrors `advanceRoot` semantics (parent design §3): the charge
 * happens under the existing coordination lock and fails open on contention.
 */
export interface WatchdogCursorChargeRequest {
  /** The coordination directory the cursor file lives in. */
  coordinationDir: string;
  /** The stuck root to charge (the `root-starvation` verdict's `stuckRoot`). */
  root: string;
  /** Fixed ISO timestamp — deterministic replay, never a live clock read. */
  now: string;
}

/** Result of one cursor charge through the `writeCursor` seam. */
export interface WatchdogCursorChargeResult {
  ok: boolean;
  /** `false` when the coordination lock was contended (fail-open: no state change). */
  lockAcquired: boolean;
}

// ── The boundary ───────────────────────────────────────────────────────

/**
 * The watchdog's single external boundary. Production wiring injects real
 * implementations of the same operations (subprocess, HTTP, state reads, the
 * cursor module); every test injects the recording double from
 * `downtime-watchdog.fixtures.ts`. The
 * interface is exhaustive on purpose: a capability that is NOT a member of
 * this shape cannot be reached by watchdog code at all.
 */
export interface WatchdogDeps {
  /**
   * READ seam — run one read-only subprocess (`herdr pane list`, `wl show`,
   * …). Fail-closed on the caller side: `{ok:false}` is never silently
   * treated as "no data".
   */
  exec(argv: readonly string[], cwd?: string): Promise<WatchdogExecResult>;
  /** READ seam — one HTTP GET (proxy status and audit availability). */
  httpGet(url: string): Promise<WatchdogHttpResponse>;
  /**
   * NOTIFICATION seam — POST one Discord webhook payload (WL-0MXZCT7360028Q2J).
   * Outbound delivery only: never touches a work item, claim, pane, git or
   * the dispatcher ledger, so it is NOT a remediation mutation. Failures are
   * reported as `{ok:false}` and never throw (fire-and-forget semantics).
   */
  postWebhook(url: string, body: string): Promise<WatchdogHttpResponse>;
  /**
   * READ seam — read one state file (lease, coordination file, cursor file,
   * decision log, markers). `null` means missing/unreadable; the caller's
   * fail-open/fail-closed policy is the dispatcher's own convention.
   */
  readState(path: string): Promise<string | null>;
  /**
   * MUTATION seam (the ONLY remediation one) — charge the stuck root's
   * fair-share cursor. Guarded by the coordination lock inside the
   * implementation; fail-open on contention (`lockAcquired:false`, no state
   * change).
   */
  writeCursor(request: WatchdogCursorChargeRequest): Promise<WatchdogCursorChargeResult>;
  /**
   * BOOKKEEPING seam — persist the watchdog's own state file
   * (`watchdog-state.json`). Not a remediation mutation; never touches the
   * dispatcher, a work item, a pane or git. Returns false when the write
   * could not be completed (the caller reports it, never throws).
   */
  writeState(path: string, content: string): Promise<boolean>;
  /**
   * BOOKKEEPING seam — append one line to the bounded watchdog log
   * (`watchdog.log`). Not a remediation mutation. Returns false when the
   * append could not be completed (the caller reports it, never throws).
   */
  appendLog(path: string, line: string): Promise<boolean>;
}

// ── Seam registry (the surface the safety tests enumerate) ─────────────

/** Every seam the boundary exposes — the complete method surface. */
export const WATCHDOG_DEPS_SEAMS = [
  'exec',
  'httpGet',
  'readState',
  'postWebhook',
  'writeCursor',
  'writeState',
  'appendLog',
] as const;
export type WatchdogDepsSeam = (typeof WATCHDOG_DEPS_SEAMS)[number];

/** READ seams: may observe, never mutate. */
export const WATCHDOG_READ_ONLY_SEAMS = ['exec', 'httpGet', 'readState'] as const;
export type WatchdogReadOnlySeam = (typeof WATCHDOG_READ_ONLY_SEAMS)[number];

/**
 * MUTATION seams: the complete set of REMEDIATION state-changing capabilities
 * the boundary exposes. Growing this list is a REMEDIATION-SURFACE change and
 * must widen `WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST` deliberately — the
 * allow-list pinning test fails otherwise.
 */
export const WATCHDOG_MUTATION_SEAMS = ['writeCursor'] as const;
export type WatchdogMutationSeam = (typeof WATCHDOG_MUTATION_SEAMS)[number];

/**
 * BOOKKEEPING seams: the watchdog's own state/log persistence. Deliberately
 * NOT remediation mutations — they cannot touch the dispatcher, a work item,
 * a pane or git, and they are excluded from the remediation allow-list.
 */
export const WATCHDOG_BOOKKEEPING_SEAMS = ['writeState', 'appendLog'] as const;
export type WatchdogBookkeepingSeam = (typeof WATCHDOG_BOOKKEEPING_SEAMS)[number];

/**
 * NOTIFICATION seams: outbound Discord delivery (the escalation slice,
 * WL-0MXZCT7360028Q2J). Deliberately NOT remediation mutations (they change
 * nothing on the machine or in any work item) and NOT bookkeeping (they are
 * not the watchdog's own state/log).
 */
export const WATCHDOG_NOTIFICATION_SEAMS = ['postWebhook'] as const;
export type WatchdogNotificationSeam = (typeof WATCHDOG_NOTIFICATION_SEAMS)[number];

/** True when `seam` is a remediation mutation seam (state-changing capability). */
export function isWatchdogMutationSeam(seam: string): seam is WatchdogMutationSeam {
  return (WATCHDOG_MUTATION_SEAMS as readonly string[]).includes(seam);
}

/** True when `seam` is a read-only seam. */
export function isWatchdogReadOnlySeam(seam: string): seam is WatchdogReadOnlySeam {
  return (WATCHDOG_READ_ONLY_SEAMS as readonly string[]).includes(seam);
}

/** True when `seam` is a watchdog bookkeeping seam (state/log persistence). */
export function isWatchdogBookkeepingSeam(seam: string): seam is WatchdogBookkeepingSeam {
  return (WATCHDOG_BOOKKEEPING_SEAMS as readonly string[]).includes(seam);
}

/** True when `seam` is a watchdog notification seam (outbound Discord delivery). */
export function isWatchdogNotificationSeam(seam: string): seam is WatchdogNotificationSeam {
  return (WATCHDOG_NOTIFICATION_SEAMS as readonly string[]).includes(seam);
}

/**
 * The remediation allow-list: the mutation seams the watchdog may perform,
 * keyed by nothing yet (a later item keys it by fault class). Initially
 * EXACTLY the fair-share cursor charge — no offer removal (it flaps back on
 * the owner's 5-min check-in), no pane/work-item/claim/git surface.
 */
export const WATCHDOG_INITIAL_REMEDIATION_ALLOWLIST: readonly WatchdogMutationSeam[] = [
  'writeCursor',
];

/** Verdict of one allow-list check. */
export interface WatchdogAllowlistVerdict {
  ok: boolean;
  /** Mutation seams that were used but are NOT in the allow-list. */
  violations: string[];
}

/**
 * Check every mutation seam a (simulated or real) remediation used against
 * the allow-list. Any seam outside the allow-list is a violation — the
 * safety contract of parent AC4: the allow-list is the ONLY mutation
 * surface.
 */
export function checkRemediationAllowlist(
  usedMutationSeams: readonly string[],
  allowlist: readonly string[],
): WatchdogAllowlistVerdict {
  const allowed = new Set(allowlist);
  const violations: string[] = [];
  for (const seam of usedMutationSeams) {
    if (!allowed.has(seam)) violations.push(seam);
  }
  return { ok: violations.length === 0, violations };
}

/**
 * Enumerate the boundary's actual method surface: an object whose keys are
 * exactly `WATCHDOG_DEPS_SEAMS`, every member throwing when called. The
 * safety tests enumerate THIS object (not just the constant array), so a
 * seam added to the interface but forgotten in the registry — or vice
 * versa — fails the enumeration test.
 */
export function watchdogDepsSurface(): WatchdogDeps {
  const unusable = (seam: string) => () => {
    throw new Error(`watchdog deps seam "${seam}" must be injected — the surface is a contract witness, not a runtime`);
  };
  return {
    exec: unusable('exec'),
    httpGet: unusable('httpGet'),
    readState: unusable('readState'),
    postWebhook: unusable('postWebhook'),
    writeCursor: unusable('writeCursor'),
    writeState: unusable('writeState'),
    appendLog: unusable('appendLog'),
  };
}