/**
 * packages/herdr/src/host-dispatch-budget.ts — machine-scoped dispatch budget
 * ledger and configuration (WL-0MVXY0WQF0069YDJ, parent WL-0MVXWQFGV000D2AB).
 *
 * ─────────────────────────────────────────────────────────────────────────
 * THIS HEADER COMMENT IS THE CONTRACT OF RECORD.
 * ─────────────────────────────────────────────────────────────────────────
 *
 * One machine-scoped record of every in-flight budgeted dispatch (any
 * {@link HostBudgetKind}, i.e. every `DowntimeSkillKind` member), plus a
 * configurable per-kind cap, so a host budget is authoritative across every
 * herdr instance and project on the machine.
 *
 * Enforcement lives elsewhere: the dispatcher's admission read (one generic
 * path for every capped kind) and the per-kind wiring are in
 * `host-dispatch-budget.admission.ts` (implement tier F3, audit tier F2 — which
 * also replaces the retired host-wide `active-audit` marker — generalised to
 * every `DowntimeSkillKind` by WL-0MWF34932000SNTX F2),
 * consumable per-kind caps come from `readBudgetConfig`, and the interactive
 * over-quota dialog / observability surfaces are F4/F5.
 *
 * ## Audit admission authority (WL-0MW95GBEG005ERHS)
 *
 * For the **audit tier** this ledger's audit entries and `budget.json`
 * `maxAudit` are **observability only**: the authoritative audit budget and
 * live audit-lease registry are the PROXY's, read by herdr over HTTP
 * (`GET {proxyUrl}/llama/local/audit/availability`). The ledger still records audit
 * entries so the header, the interactive dialog, the dead-pane sweep and the
 * release paths work, but an audit entry can never refuse an audit. `maxAudit`
 * is the one-release legacy cap (`HERDR_AUDIT_LOCAL_BUDGET=1`) and the local
 * figure the divergence log compares against. The **implement tier** keeps the
 * per-host ledger + `maxImplement` cap unchanged.
 *
 * ## Files (machine coordination dir — `~/.herdr/downtime` or
 * ## `HERDR_COORDINATION_DIR`, see `machine-coordination.ts`)
 *
 *  - `dispatch-budget.json` — the ledger (this module's only write target).
 *  - `dispatch-budget.log` — the append-only audit trail of every mutation
 *    (reserve/confirm/release/reap/sweep/repair), written by
 *    `host-dispatch-budget.audit.ts` from inside the ledger lock. Bounded by
 *    the coordination-log retention policy; fail-open, so it can never block
 *    a dispatch or change a decision (WL-0MWFJDGXQ001OXP8).
 *  - `budget.json` — the per-kind caps (read-only here; the operator writes it)
 *    as a map over kinds, e.g. `{ "implement": 2, "audit": 1, "plan": 3 }`.
 *    A kind ABSENT from the file is uncapped (no default cap is invented).
 *    The legacy `maxImplement` / `maxAudit` keys are still read, so existing
 *    operator files keep their meaning. The legacy `maxAudit` figure is the
 *    observability-only audit cap (see the audit-admission-authority note
 *    above).
 *
 * ## Ledger shape (version 1)
 *
 *     { "version": 1,
 *       "entries": [ { "kind": "implement" | "audit" | "plan" | "intake"
 *                            | "risk-effort",
 *                      "itemId": "WL-…",
 *                      "instanceId": "…",
 *                      "paneId": "…"?,          // absent until a pane exists
 *                      "root": "/abs/worklog/root",
 *                      "startedAt": "<ISO-8601>",
 *                      "heartbeatAt": "<ISO-8601>",
 *                      "override": { "by": "user" }? } ] }
 *
 * `itemId` + `kind` is the entry key (WL-0MWFJD5T4003OM91): an implement and an
 * audit dispatch of the same work item are two distinct entries, so neither can
 * overwrite or release the other. `reserve` upserts within that key (preserving
 * the entry's `startedAt`/`paneId`/`attemptId`), and `release` removes ONLY the
 * entry the caller's identity names — `itemId` + `kind` plus either the
 * `attemptId` minted by `reserve` or the confirmed `paneId`. A release whose
 * identity does not match the stored entry is REFUSED (`refused: true`,
 * `reason: 'identity-mismatch'`) instead of deleting someone else's slot:
 * keying release on the item id alone is what let an aborted attempt, a sibling
 * pane close or a kind change destroy a still-running dispatch's entry.
 * Entries are written by this module only; a hand-edited or future-format
 * document is `unknown`, never silently reinterpreted (a dropped entry would
 * under-count and admit too much work).
 *
 * ## Audit trail (WL-0MWFJDGXQ001OXP8)
 *
 * Every mutation writes one JSONL line to `dispatch-budget.log` (`at`, `op`,
 * `kind`, `itemId`, `paneId`, `instanceId`, `reason`, `actor`, `liveBefore`,
 * `liveAfter`) — one line per removed entry for `reap`/`sweep`, so a
 * disappeared entry is attributable to the operation, item, pane and instance
 * that removed it. The write happens inside the ledger lock after the document
 * write succeeds and is fail-open: a broken trail never changes a ledger
 * result. See `host-dispatch-budget.audit.ts` for the line contract.
 *
 * ## Concurrency (no new locking scheme)
 *
 * Every read-modify-write runs under the existing `withCoordLock`
 * (`coordination.ts`, atomic `O_CREAT|O_EXCL`) and writes via atomic
 * tmp+rename. There is no daemon, no poller and no background refresh path:
 * the ledger is read and written only when a dispatch path asks about it.
 * Lock contention fails the operation (`lock-contention`) rather than
 * clobbering another writer; a kernel-released lock can therefore never wedge
 * the host.
 *
 * ## Semantics
 *
 *  - `readBudget()` — tolerant read. Missing ledger/file is an empty ledger
 *    (first run). Corrupt/unreadable bytes are `{ ok: false, unknown: true }`
 *    so each caller can apply its own fail direction (dispatcher fails
 *    closed, the interactive path fails open with a notice — parent AC9).
 *  - `reserve(input)` — under the lock, upsert one entry for `itemId`.
 *    Refuses (`unknown`) to rewrite a corrupt ledger.
 *  - `release(itemId)` — under the lock, remove that entry (idempotent:
 *    `removed: false` when absent). Called on pane close, dispatch failure and
 *    a failed claim.
 *  - `reap(livePanes?)` — under the lock, drop entries whose heartbeat is stale
 *    **and** whose pane is not in the caller's live pane list. `livePanes` of
 *    `undefined` means pane liveness UNKNOWN (a failed/unparseable pane read,
 *    WL-0MW9VQX5T001GCUP): nothing is reaped and nothing is written, so a
 *    reap on unknown state is a pure read.
 *  - `liveCount(kind, livePanes?)` — the admission read: counts entries of that
 *    kind whose `paneId` is in the live pane list, and reaps stale, pane-less
 *    entries on read so a crashed leader cannot wedge the host. With `livePanes`
 *    `undefined` (unknown) it counts fresh entries by the freshness rule and
 *    reaps NOTHING — an admission read on an unknown pane state is a pure read
 *    that never mutates the ledger (AC1/AC3 of WL-0MW9VQX5T001GCUP). A reap
 *    write is best-effort: the count already excludes those entries, so lock
 *    contention only defers the cleanup. Since WL-0MW9VQ08W000SN63 the
 *    IMPLEMENT tier counts a confirmed entry with a live pane REGARDLESS of
 *    heartbeat age (pane-derived freshness — see the liveness table).
 *  - `freshCount(kind)` — the AUDIT tier's **legacy/observability** read:
 *    counts every entry of that kind whose heartbeat is fresh, with no
 *    live-pane requirement, and reaps every stale entry. This is the audit
 *    tier's over-hold rule (WL-0MVXY0XPF006YUHA F2): an audit slot is held from
 *    the dispatch until a release point fires (pane close, dispatch failure,
 *    claim rollback) and is released by staleness after the 2 h window — the
 *    pane list is not a release point for the audit tier. Since
 *    WL-0MW95GBEG005ERHS the audit tier's ADMISSION
 *    authority is the proxy's audit-availability read; this count is used for
 *    the observability surfaces, the divergence evidence and the one-release
 *    `HERDR_AUDIT_LOCAL_BUDGET=1` legacy path — never to refuse an audit on the
 *    default proxy path.
 *
 * The composite liveness rules are deliberately explicit, because the
 * in-between states matter and are pinned by tests:
 *
 * | heartbeat | pane in live list | counted | reaped |
 * |-----------|-------------------|---------|--------|
 * | fresh     | yes               | yes     | no     |
 * | fresh     | no                | no      | no (spawn/reconcile window) |
 * | stale     | yes               | yes¹    | no (pane still alive) |
 * | stale     | no                | no      | yes    |
 *
 * A pane list that is **UNKNOWN** (a failed/unparseable read — the tri-state
 * `{ok:false}` from `hostBudgetLivePanes`, WL-0MW9VQX5T001GCUP) is NOT the
 * same fact as "no panes": the pane-derived requirement is dropped, the
 * freshness rule applies (fresh entries count) and NOTHING is reaped. Reap
 * must never act on an unknown state — an empty list derived from a broken
 * read would permanently delete entries for work that is still running
 * (heartbeats are only written at reserve/confirm, so a reaped live entry
 * never comes back). The same value therefore cannot serve admission and
 * reap: admission fails open on unknown (never wedges dispatch), reap must
 * fail safe (never delete on unknown).
 *
 * ¹ Pane-derived freshness (WL-0MW9VQ08W000SN63): for the IMPLEMENT tier a
 * confirmed entry (non-empty `paneId`) whose pane is in the trusted live list
 * counts regardless of heartbeat age — the pane is conclusive evidence the
 * dispatch is still in flight, and `heartbeatAt` is only written at
 * `reserve`/`confirmHostDispatch` (no refresh path), so a >2 h implement must
 * not silently drop out of the counter or the cap. The AUDIT tier keeps the
 * freshness rule (staleness is its release; see {@link reduceFreshCounts}).
 *
 * A CONFIRMED entry (non-empty `paneId`) whose pane is absent from a trusted
 * live list is additionally swept by {@link sweepClosedPanes} regardless of
 * freshness (WL-0MW5KC8J300942EA), so a closed pane cannot pin a budget slot.
 * Since WL-0MW9VQ08W000SN63 the sweep applies pane-derived freshness to the
 * implement tier too: a stale-but-live implement entry is retained (never
 * swept), matching the counting rule.
 *
 * The window where a freshly reserved entry has no pane yet is why the
 * admission path must pass the `paneId` at reserve time whenever one exists;
 * reaping is bounded by the 2 h stale convention
 * ({@link HOST_BUDGET_STALE_WINDOW_MS}).
 *
 * ## Configuration
 *
 * Resolution order: `budget.json` (a map over kinds; an absent kind is
 * uncapped) → defaults (`implement: 2`, `audit: 1`; every other kind absent,
 * hence uncapped) → `HERDR_HOST_MAX_<KIND>` env override → clamp to
 * `0..HOST_BUDGET_MAX`. {@link HOST_BUDGET_ENV_KEYS} is the single source of
 * the env override vocabulary (one key per kind, `implement` and `audit`
 * included); there is no separate fixed two-key path. `0` disables that kind
 * host-wide (a per-kind kill switch)
 * on the paths that read these caps (the implement tier always; the audit
 * tier only under the one-release legacy flag — the proxy owns the default
 * audit cap). A malformed `budget.json` never throws: an invalid value for a
 * defaulted kind keeps that default with a warning, any other invalid value is
 * left uncapped. An unresolvable coordination dir yields defaults + env and
 * never throws.
 *
 * ## Layering
 *
 * Pure decision helpers (`clampHostBudget`, `parseBudgetConfig`,
 * `applyBudgetEnvOverrides`, `resolveBudgetConfig`, `computeOverQuota`,
 * `isOverQuota`, `isEntryStale`, `reduceLedgerCounts`) touch no filesystem
 * and are unit-tested without fs; every fs read/write lives in the
 * I/O sections below.
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { withCoordLock } from './coordination.js';
import {
  appendBudgetAuditLine,
  type BudgetAuditKind,
  type BudgetAuditOp,
} from './host-dispatch-budget.audit.js';
import {
  excludeRemoteWork,
  isEntryMarkedRemote,
  observeRemoteSessions,
  pruneRemoteSessionMarks,
  readRemoteSessionMarks,
  stateFromRemoteMarks,
  type HostBudgetRemoteState,
} from './host-dispatch-budget.remote.js';
import {
  ensureMachineCoordinationDir,
  getMachineCoordinationDir,
} from './machine-coordination.js';

// ── Contract constants ─────────────────────────────────────────────────

/** Ledger file name inside the machine coordination dir. */
export const DISPATCH_BUDGET_FILE = 'dispatch-budget.json';

/** Ledger document schema version written by this module. */
export const DISPATCH_BUDGET_VERSION = 1;

/** Budget configuration file name inside the machine coordination dir. */
export const HOST_BUDGET_CONFIG_FILE = 'budget.json';

/** Every dispatch kind the host budget can cap. */
export const HOST_BUDGET_KINDS = [
  'implement',
  'audit',
  'plan',
  'intake',
  'risk-effort',
] as const satisfies readonly HostBudgetKind[];

/** Env override key for each kind (`HERDR_HOST_MAX_<KIND>`). */
export const HOST_BUDGET_ENV_KEYS = {
  implement: 'HERDR_HOST_MAX_IMPLEMENT',
  audit: 'HERDR_HOST_MAX_AUDIT',
  plan: 'HERDR_HOST_MAX_PLAN',
  intake: 'HERDR_HOST_MAX_INTAKE',
  'risk-effort': 'HERDR_HOST_MAX_RISK_EFFORT',
} as const satisfies Record<HostBudgetKind, string>;

/**
 * Legacy `budget.json` keys still honoured for operator-file compatibility
 * (kind-named keys win when both are present).
 */
export const LEGACY_HOST_BUDGET_CONFIG_KEYS = {
  implement: 'maxImplement',
  audit: 'maxAudit',
} as const satisfies Partial<Record<HostBudgetKind, string>>;

/** Ceiling for a configured cap — guards typos/overflow, never a policy. */
export const HOST_BUDGET_MAX = 32;

/**
 * One-release escape hatch restoring the pre-proxy audit-budget behaviour
 * (WL-0MWAMSK9H005BOHD AC3, parent WL-0MW95GBEG005ERHS AC3).
 *
 * The audit tier's capacity is normally the proxy's shared audit-availability
 * verdict. Setting this environment variable to `1` restores the pre-change
 * per-host decision (`budget.json` `maxAudit` + the local
 * `dispatch-budget.json` ledger) WITHOUT consulting the proxy, so an operator
 * can revert during the rollout of the proxy-owned budget.
 *
 * ONE RELEASE ONLY. This flag and the legacy branch it selects are removed
 * after the proxy side (LP-0MW95FYMH006XYNK) is deployed everywhere; it is an
 * environment variable (not a persisted setting) so it can be reverted without
 * editing a file, matching the `HERDR_HOST_MAX_*` precedent.
 */
export const HERDR_AUDIT_LOCAL_BUDGET_ENV = 'HERDR_AUDIT_LOCAL_BUDGET';

/**
 * Default kind map: two implements, one audit. Every other kind is absent
 * from the map and therefore uncapped — no default cap is invented for a kind
 * the operator has not configured.
 */
export const DEFAULT_HOST_BUDGET_CONFIG = Object.freeze({
  implement: 2,
  audit: 1,
}) satisfies HostBudgetConfig;

/**
 * The default cap for `kind`, or `undefined` when that kind is uncapped by
 * default (every kind except `implement` / `audit`).
 */
export function defaultHostBudgetCap(kind: HostBudgetKind): number | undefined {
  return kind === 'implement'
    ? DEFAULT_HOST_BUDGET_CONFIG.implement
    : kind === 'audit'
      ? DEFAULT_HOST_BUDGET_CONFIG.audit
      : undefined;
}

/**
 * Staleness window for heartbeat-based reaping: the long-standing 2 h
 * convention the retired host-wide `active-audit` marker used (a crashed
 * audit pane may leave its entry behind; staleness is its release).
 */
export const HOST_BUDGET_STALE_WINDOW_MS = 2 * 60 * 60 * 1000; // 2 hours

// ── Types ──────────────────────────────────────────────────────────────

/** Dispatch kinds the budget covers (every `DowntimeSkillKind` member). */
export type HostBudgetKind = 'implement' | 'audit' | 'plan' | 'intake' | 'risk-effort';

/** One in-flight dispatch, exactly the on-disk shape. */
export interface HostBudgetEntry {
  kind: HostBudgetKind;
  /** Entry key, with `kind` — one entry per (work item, tier). */
  itemId: string;
  /**
   * Attempt token minted by {@link reserve} (WL-0MWFJD5T4003OM91): the release
   * identity that proves the caller owns THIS entry. Absent on entries written
   * by an older version; such a legacy entry is only releasable by pane id.
   */
  attemptId?: string;
  /** herdr instance that owns the dispatch. */
  instanceId: string;
  /** herdr pane id, once a pane exists. */
  paneId?: string;
  /** Absolute worklog root the dispatch operates on. */
  root: string;
  /** ISO-8601 creation time (preserved across re-reserves). */
  startedAt: string;
  /** ISO-8601 liveness timestamp, refreshed by a re-reserve. */
  heartbeatAt: string;
  /** Present when a human deliberately proceeded over quota. */
  override?: { by: 'user' };
}

/** Full ledger document. */
export interface HostBudgetLedger {
  version: number;
  entries: HostBudgetEntry[];
}

/**
 * Per-kind caps. A kind ABSENT from the map is uncapped: admission admits it
 * on budget grounds without reserving a ledger entry and no cap is invented
 * for it.
 */
export type HostBudgetConfig = Partial<Record<HostBudgetKind, number>>;

/** A resolved configuration plus any non-fatal warnings. */
export interface HostBudgetConfigResult {
  config: HostBudgetConfig;
  warnings: string[];
}

/** One live pane as a pane-list read reports it (title is optional here). */
export interface HostBudgetLivePane {
  paneId: string;
  title?: string;
  /**
   * pi session id derived from the pane's agent-session path (WL-0MWTAD9NV000IVK5).
   * Optional: a `paneIds`-only read has none. It lets a session-only
   * model-cooldown entry match its pane for budget relief, and is the route-log
   * key the remote-session exclusion reads (WL-0MY7IEXX50099YJB).
   */
  sessionId?: string;
  /**
   * Absolute worklog root the pane operates on (from the pane's cwd), when
   * known. Locates the pane's route log (`<root>/.worklog/local-route.log`)
   * for the remote-session exclusion (WL-0MY7IEXX50099YJB).
   */
  root?: string;
}

/**
 * The machine-wide live pane read for the dispatch budget — tri-state
 * (mirroring the `InFlightPanes` precedent in `downtime-worker.types.ts`,
 * WL-0MW9VQX5T001GCUP).
 *
 *  - `{ ok: true; panes: [...] }` — the read succeeded; the list is
 *    AUTHORITATIVE. An empty list means "genuinely no downtime panes".
 *  - `{ ok: false }` — the read failed, was unparseable (a malformed-but-`ok`
 *    payload with neither `records` nor `paneIds`), or was not wired: pane
 *    liveness is UNKNOWN. Unknown must never be conflated with "no panes":
 *    the reap-bearing paths retain every entry and admission falls back to
 *    the documented freshness rule, so a herdr hiccup can never delete ledger
 *    state nor silently under-count in-flight work.
 */
export type HostBudgetLivePanesResult =
  | { ok: true; panes: HostBudgetLivePane[] }
  | { ok: false };

/** Injected seams; every field falls back to production behaviour. */
export interface HostBudgetOptions {
  /** Coordination dir override; `null` means "unresolvable" (AC7). */
  dir?: string | null;
  /** Epoch-ms "now" for staleness/arithmetic. */
  now?: number;
  /** Heartbeat staleness window (defaults to the 2 h convention). */
  staleWindowMs?: number;
  /** Environment view for the config env overrides. */
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Audit-trail `actor` — who performed the mutation
   * (`host-dispatch-budget.audit.ts`, WL-0MWFJDGXQ001OXP8). Defaults to
   * `herdr:<pid>`; the dispatcher passes its own label so a deletion can be
   * attributed to the process that made it.
   */
  actor?: string;
  /**
   * Audit-trail `reason` — why this mutation happened (`pane-close`,
   * `anchor-unavailable`, …). Defaults to a per-operation reason, so a caller
   * with nothing to add still gets a meaningful line.
   */
  reason?: string;
  /**
   * Absolute worklog root of the dispatch being counted/admitted. Fallback
   * route-log location for a live pane whose record carries no cwd
   * (WL-0MY7IEXX50099YJB).
   */
  root?: string;
}

/** Inputs to {@link reserve}. */
export interface HostBudgetReserveInput {
  kind: HostBudgetKind;
  itemId: string;
  instanceId: string;
  root: string;
  paneId?: string;
  override?: { by: 'user' };
  /**
   * Which audit-trail operation this write is: a first reservation or the
   * post-spawn `confirm` that writes the pane id back
   * (`host-dispatch-budget.audit.ts`). Defaults to `reserve`.
   */
  op?: 'reserve' | 'confirm';
  /**
   * Attempt token the caller already owns. Omitted for a NEW reservation (one
   * is minted), supplied when a caller must keep or prove an existing attempt's
   * identity (WL-0MWFJD5T4003OM91).
   */
  attemptId?: string;
}

/**
 * A release request's identity (WL-0MWFJD5T4003OM91).
 *
 * `itemId` alone is NOT an identity: it names *what* was dispatched, not *which
 * attempt* owns the entry. The caller must also prove ownership with either the
 * `attemptId` returned by {@link reserve}/{@link reserve} or the `paneId` the
 * dispatch confirmed. A request that proves neither is refused
 * (`incomplete-identity`), and one that proves a DIFFERENT identity is refused
 * (`identity-mismatch`) rather than deleting another dispatch's slot.
 */
export interface HostBudgetReleaseInput {
  itemId: string;
  /**
   * Dispatch kind. Optional ONLY for the pane-close path, which knows the pane
   * it just closed but not the tier; the pane id still restricts the removal to
   * the entry that owns that pane.
   */
  kind?: HostBudgetKind;
  /** The confirmed pane the caller owns. */
  paneId?: string;
  /** The attempt token {@link reserve} returned to the caller. */
  attemptId?: string;
}

/** Why a release was refused (never thrown, never silent). */
export type HostBudgetReleaseRefusalReason =
  | 'incomplete-identity'
  | 'identity-mismatch';

/** Why a budget operation could not complete. */
export type HostBudgetFailureReason =
  | 'no-coordination-dir'
  | 'corrupt'
  | 'unreadable'
  | 'lock-contention'
  | 'io-error'
  | 'invalid-input'
  | 'identity-mismatch'
  /**
   * The ledger holds no entry matching the requested identity
   * (WL-0MXMH5WB10025E19 heartbeat refresh) — a terminal dispatch already
   * released it.
   */
  | 'not-found';

/** Shared failure arm. `unknown` distinguishes "cannot tell" from "no ledger". */
export interface HostBudgetFailure {
  ok: false;
  /** `true` when the ledger exists but cannot be trusted (corrupt/unreadable). */
  unknown: boolean;
  reason: HostBudgetFailureReason;
}

/** Result of {@link readBudget}. */
export type BudgetReadout =
  | { ok: true; unknown: false; ledger: HostBudgetLedger }
  | HostBudgetFailure;

/** Result of {@link reserve}. */
export type ReserveResult = { ok: true; entry: HostBudgetEntry } | HostBudgetFailure;

/** Result of {@link refreshHostBudgetHeartbeat}. */
export type HeartbeatRefreshResult =
  | { ok: true; entry: HostBudgetEntry }
  | HostBudgetFailure;

/** Result of {@link release}. */
export type ReleaseResult =
  | {
      ok: true;
      /** True when an entry was removed. */
      removed: boolean;
      /** True when an entry matched the item but NOT the caller's identity. */
      refused: boolean;
      /** Present only on a refusal. */
      reason?: HostBudgetReleaseRefusalReason;
    }
  | HostBudgetFailure;

/** Result of {@link replaceBudget} (`count` = entries written). */
export type ReplaceBudgetResult = { ok: true; count: number } | HostBudgetFailure;

/** Live counts per kind. Every kind is present, defaulting to 0. */
export type HostBudgetCounts = Record<HostBudgetKind, number>;

/** Result of {@link reap}. */
export type ReapResult =
  | { ok: true; reaped: number; counts: HostBudgetCounts }
  | HostBudgetFailure;

/** Result of {@link liveCount}. */
export type LiveCountResult =
  | { ok: true; kind: HostBudgetKind; count: number; counts: HostBudgetCounts }
  | HostBudgetFailure;

/** Pure ledger reduction (counts + which entries survive/reap). */
export interface HostBudgetReduction {
  counts: HostBudgetCounts;
  retained: HostBudgetEntry[];
  reaped: HostBudgetEntry[];
}

// ── Pure decision helpers (no filesystem) ───────────────────────────────

/**
 * Clamp one configured cap to `[0, HOST_BUDGET_MAX]`.
 *
 * A non-number, a non-finite value or a negative value is invalid and keeps
 * `fallback` (the repo's clamp convention: garbage never silently changes a
 * setting — in particular, garbage must not silently disable a tier).
 * Invalid `fallback` values are the caller's bug; the defaults are in range.
 */
export function clampHostBudget(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return fallback;
  return Math.min(Math.round(value), HOST_BUDGET_MAX);
}

/** Type guard for a {@link HostBudgetKind} (`unknown` input from JSON/env). */
export function isHostBudgetKind(value: unknown): value is HostBudgetKind {
  return (
    typeof value === 'string' &&
    (HOST_BUDGET_KINDS as readonly string[]).includes(value)
  );
}

/** A zero count for every kind — the starting point for every reduction. */
export function emptyHostBudgetCounts(): HostBudgetCounts {
  return {
    implement: 0,
    audit: 0,
    plan: 0,
    intake: 0,
    'risk-effort': 0,
  };
}

/**
 * Parse a raw `budget.json` document (already JSON-parsed) into a kind map.
 *
 * Absent (`undefined`/`null`) means "no file": the defaults, no warning.
 * For a document that IS present, only the kinds it names are configured — a
 * kind absent from the file is uncapped (no default cap is invented). A
 * kind-named key wins over its legacy `max*` alias. An invalid value records
 * a warning and keeps the default for a defaulted kind (`implement`/`audit`),
 * or leaves any other kind uncapped: a malformed file must never throw, and
 * never half-apply a nonsense cap. Unknown extra keys are ignored (additive
 * format evolution).
 */
export function parseBudgetConfig(raw: unknown): HostBudgetConfigResult {
  if (raw === undefined || raw === null) {
    return { config: { ...DEFAULT_HOST_BUDGET_CONFIG }, warnings: [] };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return {
      config: { ...DEFAULT_HOST_BUDGET_CONFIG },
      warnings: ['budget.json is not a JSON object; falling back to defaults'],
    };
  }
  const doc = raw as Record<string, unknown>;
  const warnings: string[] = [];
  const config: HostBudgetConfig = {};
  for (const kind of HOST_BUDGET_KINDS) {
    const legacyKey = (LEGACY_HOST_BUDGET_CONFIG_KEYS as Partial<
      Record<HostBudgetKind, string>
    >)[kind];
    // Kind-named key wins over the legacy alias when both are present.
    const key =
      doc[kind] !== undefined
        ? kind
        : legacyKey !== undefined && doc[legacyKey] !== undefined
          ? legacyKey
          : undefined;
    if (key === undefined) continue;
    const value = doc[key];
    const fallback = defaultHostBudgetCap(kind);
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
      warnings.push(
        `budget.json ${key} is not a non-negative number; ` +
          (fallback === undefined ? 'leaving the kind uncapped' : `using ${fallback}`),
      );
      if (fallback !== undefined) config[kind] = fallback;
      continue;
    }
    config[kind] = clampHostBudget(value, fallback ?? 0);
  }
  return { config, warnings };
}

/**
 * Apply `HERDR_HOST_MAX_<KIND>` over a config.
 *
 * One env key per kind (`HERDR_HOST_MAX_IMPLEMENT`, `HERDR_HOST_MAX_AUDIT`,
 * `HERDR_HOST_MAX_PLAN`, `HERDR_HOST_MAX_INTAKE`,
 * `HERDR_HOST_MAX_RISK_EFFORT`). Unset and empty values are "no override". A
 * non-numeric or negative value is ignored with a warning (keeping the
 * file/default figure). A valid value is clamped to `[0, HOST_BUDGET_MAX]`, so
 * `0` is the documented per-kind kill switch.
 */
export function applyBudgetEnvOverrides(
  config: HostBudgetConfig,
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostBudgetConfigResult {
  const next: HostBudgetConfig = { ...config };
  const warnings: string[] = [];
  for (const kind of HOST_BUDGET_KINDS) {
    const envKey = HOST_BUDGET_ENV_KEYS[kind];
    const raw = env[envKey];
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      const kept = next[kind];
      warnings.push(
        `${envKey}="${raw}" is not a non-negative number; ` +
          (kept === undefined ? 'leaving the kind uncapped' : `keeping ${kept}`),
      );
      continue;
    }
    next[kind] = clampHostBudget(parsed, next[kind] ?? defaultHostBudgetCap(kind) ?? 0);
  }
  return { config: next, warnings };
}

/** Resolve a config from a raw document plus an environment view (pure). */
export function resolveBudgetConfig(
  raw: unknown,
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostBudgetConfigResult {
  const parsed = parseBudgetConfig(raw);
  const overridden = applyBudgetEnvOverrides(parsed.config, env);
  return {
    config: overridden.config,
    warnings: [...parsed.warnings, ...overridden.warnings],
  };
}

/**
 * How far a dispatch would overshoot its tier after the current one starts.
 *
 * `0` means "within quota". At cap (`current === maximum`) the next dispatch
 * is over by 1; already `n` over cap it is over by `n + 1`. A disabled tier
 * (`maximum === 0`) is over by 1 at `current === 0` — the arithmetic the
 * over-quota dialog and the dispatcher's log both quote.
 */
export function computeOverQuota(current: number, maximum: number): number {
  return Math.max(0, Math.trunc(current) + 1 - Math.trunc(maximum));
}

/** True when a tier at `current` already admits no further dispatch. */
export function isOverQuota(current: number, maximum: number): boolean {
  return Math.trunc(current) >= Math.trunc(maximum);
}

/**
 * True when the ONE-RELEASE legacy audit budget is explicitly enabled
 * ({@link HERDR_AUDIT_LOCAL_BUDGET_ENV} `=1`).
 *
 * Read per tick so an operator can revert without restarting: an unset value,
 * `0`, an empty string or any other value keeps the proxy-derived path. The
 * comparison is deliberately narrow (`1`) so a typo can never silently
 * resurrect the per-host cap.
 */
export function isLegacyAuditBudgetEnabled(
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  const raw = env[HERDR_AUDIT_LOCAL_BUDGET_ENV];
  return typeof raw === 'string' && raw.trim() === '1';
}

/**
 * True when an entry's heartbeat is at or beyond `staleWindowMs` old.
 *
 * An age of exactly the window is stale. An unparseable/missing heartbeat is
 * stale: a corrupt timestamp can never pin an entry forever. A future
 * heartbeat (clock skew) is fresh.
 */
export function isEntryStale(
  entry: Pick<HostBudgetEntry, 'heartbeatAt'>,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
): boolean {
  const heartbeat = Date.parse(entry.heartbeatAt);
  if (Number.isNaN(heartbeat)) return true;
  return now - heartbeat >= staleWindowMs;
}

/** Build the live-pane-id set from a pane list (pure). */
export function livePaneIdSet(
  panes: readonly HostBudgetLivePane[],
): ReadonlySet<string> {
  const ids = new Set<string>();
  for (const pane of panes) {
    if (typeof pane.paneId === 'string' && pane.paneId.length > 0) ids.add(pane.paneId);
  }
  return ids;
}

/**
 * True when a confirmed entry with a live pane counts for a NON-AUDIT kind
 * (WL-0MW9VQ08W000SN63 pane-derived freshness — the ONE counting rule;
 * generalised to every capped kind by WL-0MWF34932000SNTX F2).
 *
 * Every kind except `audit` treats a confirmed entry (non-empty `paneId`)
 * whose pane is in the trusted live list as fresh REGARDLESS of heartbeat age:
 * the pane is conclusive evidence the dispatch is still in flight, and
 * `heartbeatAt` is only written at `reserve`/`confirmHostDispatch` (there is no
 * refresh path), so a >2 h dispatch would otherwise silently drop out of the
 * counter and the cap while its pane is demonstrably alive. The audit tier is
 * the ONLY over-hold: it keeps the freshness rule (staleness is its release;
 * see {@link reduceFreshCounts}). That asymmetry is deliberate (parent AC4).
 */
export function isPaneDerivedFresh(
  entry: { kind: HostBudgetKind },
  hasLivePane: boolean,
  stale: boolean,
): boolean {
  return hasLivePane && (entry.kind !== 'audit' || !stale);
}

/**
 * The capped dispatch kinds whose in-flight state makes a project "active" for
 * the per-project offer-spreading rule (WL-0MXBZ1O7K001WI0X AC1). Only
 * `implement` and `audit` consume the machine-wide implement/audit budget that
 * the rule spreads; a plan/intake/risk-effort dispatch never suppresses
 * offers.
 */
export const HOST_BUDGET_PROJECT_ACTIVITY_KINDS: readonly HostBudgetKind[] = [
  'implement',
  'audit',
];

/**
 * True when at least one `implement` or `audit` entry rooted at `root` is a
 * GENUINELY live dispatch — the read-only per-project liveness test behind
 * the offer-spreading rule (WL-0MXBZ1O7K001WI0X AC5). Pure.
 *
 * "Live" is the ledger's OWN liveness rule applied to a CONFIRMED entry:
 *
 *  - the entry must carry a non-empty `paneId` — a pane-less entry (the
 *    reserve→spawn window, a legacy row) has no liveness evidence and never
 *    counts, so it can never suppress another project's offers;
 *  - that pane id must be in `livePaneIds`, the caller's trusted projection of
 *    the machine-wide pane read (`liveBudgetPaneIdsFromRecords`, which drops
 *    terminal-status and marker-finished panes — a dispatch marker alone never
 *    counts);
 *  - the entry must NOT be stale ({@link isEntryStale}) — AC5 excludes a
 *    stale ledger row from this per-project test even when its pane is still
 *    listed. A missed detection only reproduces the pre-change behaviour.
 *
 * `livePaneIds` MUST come from the SAME machine-wide pane read the caller
 * already performed — this helper never spawns a process and never writes.
 */
export function hasLiveRootImplementOrAudit(
  entries: readonly HostBudgetEntry[],
  root: string,
  livePaneIds: ReadonlySet<string>,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
): boolean {
  if (root.length === 0) return false;
  for (const entry of entries) {
    if (entry.root !== root) continue;
    if (!HOST_BUDGET_PROJECT_ACTIVITY_KINDS.includes(entry.kind)) continue;
    const paneId = entry.paneId;
    if (typeof paneId !== 'string' || paneId.length === 0) continue;
    if (!livePaneIds.has(paneId)) continue;
    if (isEntryStale(entry, now, staleWindowMs)) continue;
    return true;
  }
  return false;
}

/**
 * Fs-backed counterpart of {@link hasLiveRootImplementOrAudit}: read the
 * ledger and answer the same question (WL-0MXBZ1O7K001WI0X AC1/AC5).
 *
 * FAIL-OPEN: an unreadable/corrupt ledger or an unresolvable dir resolves
 * `false` ("not active"), so the check-in behaves exactly as today rather than
 * blocking, emptying or failing on an unknown read. `opts.dir` is the
 * caller's coordination dir — the read is a local file read, never a
 * `wl`/`herdr` subprocess.
 */
export function rootHasLiveImplementOrAudit(
  root: string,
  livePaneIds: ReadonlySet<string>,
  opts: HostBudgetOptions = {},
): boolean {
  const read = readBudget(opts);
  if (!read.ok) return false;
  return hasLiveRootImplementOrAudit(
    read.ledger.entries,
    root,
    livePaneIds,
    opts.now ?? Date.now(),
    staleWindowOf(opts),
  );
}

/**
 * Reduce a ledger against a live pane list: per-kind live counts, surviving
 * entries and entries to reap (see the liveness table in the header).
 *
 * `livePaneIds` of `undefined` means pane liveness is UNKNOWN (a failed or
 * unparseable pane read, WL-0MW9VQX5T001GCUP): the pane-derived requirement
 * is dropped and the documented FRESHNESS rule applies — fresh entries count
 * with no pane requirement, every entry is retained and NOTHING is reaped.
 * Unknown is never treated as "no panes", and reap must not act on it (a
 * stale-but-live entry reaped on an unknown read is gone forever, because
 * heartbeats are only written at reserve/confirm).
 *
 * Pure — the single place the counting and reaping rules live, so
 * `liveCount`, `reap` and the future observability surfaces cannot drift.
 */
export function reduceLedgerCounts(
  entries: readonly HostBudgetEntry[],
  livePaneIds: ReadonlySet<string> | undefined,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
): HostBudgetReduction {
  const counts = emptyHostBudgetCounts();
  const retained: HostBudgetEntry[] = [];
  const reaped: HostBudgetEntry[] = [];
  for (const entry of entries) {
    if (livePaneIds === undefined) {
      // Pane liveness UNKNOWN: freshness rule only — count fresh entries
      // (no pane requirement), retain everything, never reap.
      retained.push(entry);
      if (!isEntryStale(entry, now, staleWindowMs)) counts[entry.kind] += 1;
      continue;
    }
    const hasLivePane =
      typeof entry.paneId === 'string' &&
      entry.paneId.length > 0 &&
      livePaneIds.has(entry.paneId);
    const stale = isEntryStale(entry, now, staleWindowMs);
    if (stale && !hasLivePane) {
      reaped.push(entry);
      continue;
    }
    retained.push(entry);
    // Pane-derived freshness (WL-0MW9VQ08W000SN63, generalised by
    // WL-0MWF34932000SNTX F2): for EVERY kind except `audit` a confirmed entry
    // whose pane is in the trusted live list is counted REGARDLESS of heartbeat
    // age — a live pane is conclusive evidence the dispatch is still in flight,
    // and `heartbeatAt` is only written at reserve/confirm (no refresh path),
    // so a >2 h dispatch must not silently drop out of the cap. The AUDIT tier
    // keeps the freshness rule here (its authoritative counts live in
    // reduceFreshCounts / reduceAuditDisplayCounts) and is the only over-hold.
    if (isPaneDerivedFresh(entry, hasLivePane, stale)) counts[entry.kind] += 1;
  }
  return { counts, retained, reaped };
}

/**
 * Reduce a ledger with the audit tier's freshness rule: count every fresh
 * entry, ignoring pane liveness.
 *
 * The audit tier holds a host-wide slot from dispatch until a release point
 * fires (audit pane close, dispatch/spawn failure, claim rollback) and is
 * ignored once older than the 2 h stale window — the live pane list is not
 * consulted (WL-0MVXY0XPF006YUHA F2 AC1): a fresh entry counts even in the
 * reserve→spawn window, and staleness is the only time-based release.
 *
 * Pure — the sibling of {@link reduceLedgerCounts}, which keeps the
 * pane-liveness rule for the implement tier.
 */
export function reduceFreshCounts(
  entries: readonly HostBudgetEntry[],
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
  remote?: HostBudgetRemoteState,
): HostBudgetReduction {
  const counts = emptyHostBudgetCounts();
  const retained: HostBudgetEntry[] = [];
  const reaped: HostBudgetEntry[] = [];
  for (const entry of entries) {
    if (isEntryStale(entry, now, staleWindowMs)) {
      reaped.push(entry);
      continue;
    }
    retained.push(entry);
    // A persisted-remote session does not consume local capacity
    // (WL-0MY7IEXX50099YJB): excluded from the COUNT only — retention/reap is
    // unchanged so a reap write can never drop a live entry because of a mark.
    if (isEntryMarkedRemote(entry, remote)) continue;
    counts[entry.kind] += 1;
  }
  return { counts, retained, reaped };
}

/**
 * Reduce a ledger for the AUDIT tier's DISPLAY count — pane-aware
 * (WL-0MW8D4UQH002TWJV).
 *
 * The audit tier's LEGACY (pre-proxy) admission rule was deliberately
 * freshness-only: it counted every fresh entry and ignored pane liveness
 * ({@link reduceFreshCounts}), so a slot was held from dispatch until an
 * explicit release point or the 2 h staleness window. That remains the rule
 * only under the one-release `HERDR_AUDIT_LOCAL_BUDGET=1` path; the DEFAULT
 * (proxy-derived) audit admission does not read this count at all. For the
 * header the marker-compatible rule is wrong regardless: a CONFIRMED entry
 * whose pane has closed is a dead audit, and the display must not claim it is
 * still in flight for the rest of the staleness window.
 *
 * Display rule for a fresh entry:
 *  - no `paneId` (reserve→spawn window, no pane evidence yet) → counted;
 *  - `paneId` present in the trusted live-pane set → counted;
 *  - `paneId` present but absent from the trusted live-pane set → NOT counted.
 * Stale entries are excluded exactly as {@link reduceFreshCounts} excludes
 * them. The `implement` count is always 0 here — callers pair this reduction
 * with {@link reduceLedgerCounts} for that tier.
 *
 * Pure and non-mutating: the display path NEVER reaps or rewrites the ledger
 * (unlike {@link freshCount}), so `retained`/`reaped` are reported for symmetry
 * only. `livePaneIds` MUST come from a trusted pane read; the caller decides
 * what to do when it has no pane list (see `readHostBudgetStatus`).
 */
export function reduceAuditDisplayCounts(
  entries: readonly HostBudgetEntry[],
  livePaneIds: ReadonlySet<string>,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
): HostBudgetReduction {
  const counts = emptyHostBudgetCounts();
  const retained: HostBudgetEntry[] = [];
  const reaped: HostBudgetEntry[] = [];
  for (const entry of entries) {
    const confirmed =
      typeof entry.paneId === 'string' && entry.paneId.length > 0;
    const stale = isEntryStale(entry, now, staleWindowMs);
    const deadConfirmed =
      confirmed && !livePaneIds.has(entry.paneId as string);
    if (stale || deadConfirmed) {
      reaped.push(entry);
      continue;
    }
    retained.push(entry);
    if (entry.kind === 'audit') counts.audit += 1;
  }
  return { counts, retained, reaped };
}

/**
 * The audit tier's LOCAL-EVIDENCE count — pane-aware
 * (WL-0MXMH6G3N008JNCU, parent WL-0MXM21EC800532WG AC5).
 *
 * The proxy/local divergence evidence used to count the audit tier with the
 * freshness-only rule ({@link reduceFreshCounts}), so a multi-hour audit whose
 * heartbeat was written once at dispatch silently dropped out of
 * `local.live` after the 2 h stale window — the log then claimed
 * `local {live: 0}` while four audit panes were alive (the state that started
 * the 2026-12-13 report).
 *
 * The rule, given a TRUSTED live pane list:
 *
 *  - CONFIRMED entry (non-empty `paneId`): the PANE decides, not the
 *    heartbeat. A live pane counts the audit however old its heartbeat is (a
 *    live pane is conclusive evidence the audit is still in flight, and the
 *    audit-lease renewal pass refreshes the heartbeat of a live audit
 *    independently — WL-0MXMH5WB10025E19); a pane ABSENT from the trusted list
 *    means the audit is dead and is not counted, so closing the pane drops the
 *    figure back to zero rather than holding a slot for the rest of the
 *    staleness window.
 *  - UNCONFIRMED entry (no `paneId` — the reserve→spawn window): falls back to
 *    freshness, exactly as {@link reduceFreshCounts} does, so a just-reserved
 *    audit is never invisible to the evidence.
 *
 * The ledger partition is the SHARED {@link reduceLedgerCounts} reduction, so
 * the 2 h stale window still bounds every entry with no live pane: a stale and
 * pane-less (or dead-pane) entry is reaped from the partition and never
 * counted.
 *
 * `livePanes` of `undefined` means pane liveness is UNKNOWN (a failed
 * `herdr pane list`, WL-0MW9VQX5T001GCUP): the figure falls back to the
 * freshness rule — the same tri-state contract `readHostBudgetStatus` obeys —
 * so a broken pane read can neither invent a live audit nor report a false
 * zero.
 *
 * Pure and non-mutating (evidence only, like
 * {@link reduceAuditDisplayCounts}): a divergence read must never reap or
 * rewrite the ledger.
 */
export function countAuditLocalEvidence(
  entries: readonly HostBudgetEntry[],
  livePanes: readonly HostBudgetLivePane[] | undefined,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
  remote?: HostBudgetRemoteState,
): number {
  const scoped = excludeRemoteWork(entries, livePanes, remote);
  const scopedEntries = scoped.entries;
  const scopedPanes = scoped.livePanes;
  if (scopedPanes === undefined) {
    return reduceFreshCounts(scopedEntries, now, staleWindowMs).counts.audit;
  }
  const livePaneIds = livePaneIdSet(scopedPanes);
  const reduction = reduceLedgerCounts(scopedEntries, livePaneIds, now, staleWindowMs);
  let live = 0;
  for (const entry of reduction.retained) {
    if (entry.kind !== 'audit') continue;
    const confirmed =
      typeof entry.paneId === 'string' && entry.paneId.length > 0;
    // Unconfirmed entries only survive the reduction while fresh, so
    // freshness alone decides them; a confirmed entry is decided by its pane.
    if (!confirmed || livePaneIds.has(entry.paneId as string)) live += 1;
  }
  return live;
}

/**
 * Reduce a ledger by dropping CONFIRMED entries whose pane has closed
 * (WL-0MW5KC8J300942EA).
 *
 * A "confirmed" entry is one whose `paneId` is non-empty — the dispatcher
 * wrote the pane id back after the pane existed (`confirmHostDispatch`). When
 * such a pane is absent from a TRUSTED machine-wide live pane list, the pane
 * has closed: the entry is reaped immediately instead of waiting for the 2 h
 * heartbeat-staleness window.
 *
 * Entries with NO `paneId` are the reserve→spawn window: there is no pane
 * evidence to judge, so they are retained (and stay counted while fresh) —
 * exactly the behaviour the staleness rule already provides. Stale entries are
 * reaped as before, with one exception pinned by WL-0MW9VQ08W000SN63: an
 * IMPLEMENT entry whose pane IS in the trusted live list is pane-derived
 * fresh and is never reaped by staleness alone (mirroring the counting rule in
 * {@link reduceLedgerCounts}), so the dead-pane sweep cannot drop a
 * long-running implement off the ledger.
 *
 * Pure — the sibling of {@link reduceLedgerCounts} / {@link reduceFreshCounts}.
 * `livePaneIds` MUST come from a trusted pane read; a failed read must not be
 * passed as an empty set or every confirmed entry would be reaped.
 */
export function reduceClosedPaneSweep(
  entries: readonly HostBudgetEntry[],
  livePaneIds: ReadonlySet<string>,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
): HostBudgetReduction {
  const counts = emptyHostBudgetCounts();
  const retained: HostBudgetEntry[] = [];
  const reaped: HostBudgetEntry[] = [];
  for (const entry of entries) {
    const confirmed =
      typeof entry.paneId === 'string' && entry.paneId.length > 0;
    const hasLivePane = confirmed && livePaneIds.has(entry.paneId as string);
    const stale = isEntryStale(entry, now, staleWindowMs);
    // Pane-derived freshness for every non-audit kind (WL-0MW9VQ08W000SN63,
    // generalised by WL-0MWF34932000SNTX F2): a stale-but-live entry is
    // retained, never reaped on staleness. Audit keeps the 2 h release.
    const staleDespiteLivePane = stale && (entry.kind === 'audit' || !hasLivePane);
    if (staleDespiteLivePane || (confirmed && !hasLivePane)) {
      reaped.push(entry);
      continue;
    }
    retained.push(entry);
    if (isPaneDerivedFresh(entry, hasLivePane, stale)) counts[entry.kind] += 1;
  }
  return { counts, retained, reaped };
}

// ── Filesystem seams ───────────────────────────────────────────────────

/** Absolute ledger path inside `dir`. */
export function budgetLedgerPath(dir: string): string {
  return path.join(dir, DISPATCH_BUDGET_FILE);
}

/** Absolute config path inside `dir`. */
export function budgetConfigPath(dir: string): string {
  return path.join(dir, HOST_BUDGET_CONFIG_FILE);
}

/**
 * Resolve the effective coordination dir: an explicit override wins (`null`
 * stays `null` = unresolvable), otherwise the machine resolver is consulted.
 */
function resolveBudgetDir(opts: HostBudgetOptions): string | null {
  if (opts.dir !== undefined) return opts.dir;
  return getMachineCoordinationDir();
}

function staleWindowOf(opts: HostBudgetOptions): number {
  return opts.staleWindowMs ?? HOST_BUDGET_STALE_WINDOW_MS;
}

function emptyLedger(): HostBudgetLedger {
  return { version: DISPATCH_BUDGET_VERSION, entries: [] };
}

function noDir(): HostBudgetFailure {
  return { ok: false, unknown: false, reason: 'no-coordination-dir' };
}

function ioError(): HostBudgetFailure {
  return { ok: false, unknown: false, reason: 'io-error' };
}

/**
 * Validate one raw ledger entry. Returns `null` for anything this module did
 * not write (or a future shape it must not guess about) — a single invalid
 * entry makes the whole document corrupt rather than silently dropping it.
 */
function normalizeLedgerEntry(raw: unknown): HostBudgetEntry | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const o = raw as Record<string, unknown>;
  if (!isHostBudgetKind(o.kind)) return null;
  if (typeof o.itemId !== 'string' || o.itemId.length === 0) return null;
  if (typeof o.instanceId !== 'string' || o.instanceId.length === 0) return null;
  if (typeof o.root !== 'string') return null;
  if (typeof o.startedAt !== 'string' || Number.isNaN(Date.parse(o.startedAt))) return null;
  if (typeof o.heartbeatAt !== 'string' || Number.isNaN(Date.parse(o.heartbeatAt))) return null;
  if (
    o.paneId !== undefined &&
    (typeof o.paneId !== 'string' || o.paneId.length === 0)
  ) {
    return null;
  }
  if (
    o.attemptId !== undefined &&
    (typeof o.attemptId !== 'string' || o.attemptId.length === 0)
  ) {
    return null;
  }
  let override: { by: 'user' } | undefined;
  if (o.override !== undefined) {
    if (typeof o.override !== 'object' || o.override === null) return null;
    const by = (o.override as Record<string, unknown>).by;
    if (by !== 'user') return null;
    override = { by: 'user' };
  }
  return {
    kind: o.kind,
    itemId: o.itemId,
    ...(typeof o.attemptId === 'string' ? { attemptId: o.attemptId } : {}),
    instanceId: o.instanceId,
    ...(typeof o.paneId === 'string' ? { paneId: o.paneId } : {}),
    root: o.root,
    startedAt: o.startedAt,
    heartbeatAt: o.heartbeatAt,
    ...(override !== undefined ? { override } : {}),
  };
}

/** Validate a whole ledger document; `null` means corrupt. */
function normalizeLedgerDocument(raw: unknown): HostBudgetLedger | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const doc = raw as Record<string, unknown>;
  if (doc.version !== DISPATCH_BUDGET_VERSION) return null;
  if (!Array.isArray(doc.entries)) return null;
  const entries: HostBudgetEntry[] = [];
  for (const candidate of doc.entries) {
    const entry = normalizeLedgerEntry(candidate);
    if (entry === null) return null;
    entries.push(entry);
  }
  return { version: DISPATCH_BUDGET_VERSION, entries };
}

/**
 * Tolerant read of `<dir>/dispatch-budget.json`.
 *
 * Missing file/directory → an empty ledger (first run). Empty bytes, invalid
 * JSON or a structurally invalid document → `unknown` (never a silent zero).
 * An I/O error other than ENOENT (permissions, EISDIR) → `unknown` too.
 */
function readBudgetAt(dir: string): BudgetReadout {
  let content: string;
  try {
    content = fs.readFileSync(budgetLedgerPath(dir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
      return { ok: true, unknown: false, ledger: emptyLedger() };
    }
    return { ok: false, unknown: true, reason: 'unreadable' };
  }
  if (!content.trim()) return { ok: false, unknown: true, reason: 'corrupt' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { ok: false, unknown: true, reason: 'corrupt' };
  }
  const ledger = normalizeLedgerDocument(parsed);
  if (ledger === null) return { ok: false, unknown: true, reason: 'corrupt' };
  return { ok: true, unknown: false, ledger };
}

/**
 * Atomically replace the ledger (tmp + rename): a concurrent reader never
 * sees a partial document and a crash leaves the previous file intact.
 */
function writeBudgetAt(dir: string, ledger: HostBudgetLedger): boolean {
  if (!ensureMachineCoordinationDir(dir)) return false;
  const target = budgetLedgerPath(dir);
  const tmp = `${target}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(ledger, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, target);
    return true;
  } catch {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // best effort — the rename never happened
    }
    return false;
  }
}

/** Outcome shape for a critical section: success payload or a failure arm. */
type LockedOutcome<T extends object> = ({ ok: true } & T) | HostBudgetFailure;

/**
 * Run one ledger read-modify-write under `withCoordLock`.
 *
 * Lock contention returns `lock-contention` without running `fn` (no lost
 * update, no clobber). A corrupt ledger is surfaced as `unknown` before `fn`
 * runs, so no mutation ever rewrites bytes it cannot trust.
 */
function withLedgerLock<T extends object>(
  dir: string,
  fn: (ledger: HostBudgetLedger) => LockedOutcome<T>,
): LockedOutcome<T> {
  if (!ensureMachineCoordinationDir(dir)) return ioError();
  const outcome = withCoordLock(dir, (): LockedOutcome<T> => {
    const read = readBudgetAt(dir);
    if (!read.ok) return read;
    return fn(read.ledger);
  });
  if (outcome === null) return { ok: false, unknown: false, reason: 'lock-contention' };
  return outcome;
}

// ── Attempt identity (WL-0MWFJD5T4003OM91) ────────────────────────────

/**
 * Monotonic counter so two attempts minted inside the same millisecond (a
 * re-dispatch right after an abort) still get distinct tokens.
 */
let attemptCounter = 0;

/**
 * Mint a fresh attempt token.
 *
 * The token is the release identity that proves a caller owns the entry it is
 * about to delete: `reserve` returns it, `release` must present it. It carries
 * the pid and a timestamp/counter so a ledger read by an operator shows which
 * process and which attempt owns each slot.
 */
export function newAttemptId(): string {
  attemptCounter += 1;
  return `att-${process.pid}-${Date.now().toString(36)}-${attemptCounter.toString(36)}`;
}

// ── Audit trail (WL-0MWFJDGXQ001OXP8) ──────────────────────────────────

/**
 * Default audit-trail `reason` per operation, used when the caller supplied
 * none. Deliberately operation-shaped rather than prose: the trail is grepped
 * by reason during an RCA.
 */
const DEFAULT_AUDIT_REASON: Readonly<Record<BudgetAuditOp, string>> = {
  reserve: 'dispatch-reserve',
  confirm: 'dispatch-confirm',
  release: 'dispatch-release',
  reap: 'reap-stale',
  sweep: 'sweep-closed-pane',
  repair: 'repair-from-live-panes',
  heartbeat: 'lease-renewed',
};

/**
 * Earliest epoch-ms instant the audit trail accepts as a real wall clock
 * (`2000-01-01T00:00:00Z`).
 *
 * The trail is a wall-clock record: a value below this floor (zero, negative,
 * NaN, or a small monotonic/faked figure such as `10_000_000` ms) is not a
 * timestamp, it is a clock defect. The live `~/.herdr/downtime/dispatch-budget.log`
 * carried `sweep` rows dated `1970-01-01` from vitest fake-timer harnesses
 * driving a worker tick against the real machine ledger (WL-0MXPECNEM001ZNG8).
 */
export const BUDGET_AUDIT_EARLIEST_PLAUSIBLE_MS = Date.UTC(2000, 0, 1);

/** True when `ms` is a plausible wall-clock instant for the audit trail. */
function isPlausibleAuditInstant(ms: number): boolean {
  return Number.isFinite(ms) && ms >= BUDGET_AUDIT_EARLIEST_PLAUSIBLE_MS;
}

/**
 * The wall-clock instant to stamp on this mutation's audit lines.
 *
 * An explicit `opts.now` is honoured only when it is a plausible wall clock;
 * otherwise the real `Date.now()` is used, and when THAT is implausible too
 * (a fake-timer harness running against the live ledger — the 1970-row bug)
 * `null` is returned so the caller writes NO fictional timestamp.
 */
function auditInstantOf(opts: HostBudgetOptions): string | null {
  const supplied = opts.now;
  if (supplied !== undefined && isPlausibleAuditInstant(supplied)) {
    return new Date(supplied).toISOString();
  }
  const wallClock = Date.now();
  if (isPlausibleAuditInstant(wallClock)) {
    return new Date(wallClock).toISOString();
  }
  return null;
}

/** Entries of `kind` (or the whole document for `all`) — the trail's evidence. */
function auditCountOf(
  entries: readonly HostBudgetEntry[],
  kind: BudgetAuditKind,
): number {
  if (kind === 'all') return entries.length;
  return entries.filter((entry) => entry.kind === kind).length;
}

/** One audit-trail line to write for a completed mutation. */
interface BudgetAuditEmission {
  op: BudgetAuditOp;
  kind: BudgetAuditKind;
  itemId: string;
  paneId?: string;
  instanceId: string;
  liveBefore: number;
  liveAfter: number;
}

/**
 * Write the audit-trail lines for one completed mutation
 * (WL-0MWFJDGXQ001OXP8).
 *
 * Fail-open by contract: the trail writer never throws and a failure here
 * never turns into a ledger failure, so a broken/read-only/unwritable
 * `dispatch-budget.log` can never block a dispatch or change an admission
 * decision. Called from INSIDE the ledger lock, after the ledger write
 * succeeded, so the trail and the document cannot disagree about what
 * happened.
 */
function emitBudgetAudit(
  dir: string,
  opts: HostBudgetOptions,
  emissions: readonly BudgetAuditEmission[],
): void {
  if (emissions.length === 0) return;
  try {
    // Never write a fictional (epoch-1970) timestamp: an implausible clock is
    // normalised to the wall clock, and when no plausible wall clock exists at
    // all the line is dropped (the trail is fail-open, not a gate).
    const at = auditInstantOf(opts);
    if (at === null) return;
    const actor = opts.actor ?? `herdr:${process.pid}`;
    for (const emission of emissions) {
      appendBudgetAuditLine(dir, {
        at,
        op: emission.op,
        kind: emission.kind,
        itemId: emission.itemId,
        ...(emission.paneId !== undefined && emission.paneId !== ''
          ? { paneId: emission.paneId }
          : {}),
        instanceId: emission.instanceId,
        reason: opts.reason ?? DEFAULT_AUDIT_REASON[emission.op],
        actor,
        liveBefore: emission.liveBefore,
        liveAfter: emission.liveAfter,
      });
    }
  } catch {
    // logging is not a gate (fail-open, belt-and-suspenders)
  }
}

// ── Public ledger API ──────────────────────────────────────────────────

/**
 * Read the ledger (tolerant; see the header contract). Never throws.
 *
 * An unresolvable coordination dir is `no-coordination-dir` with
 * `unknown: false`: distinct from `unknown: true`, so a caller's fail
 * direction is never chosen from an ambiguous zero.
 */
export function readBudget(opts: HostBudgetOptions = {}): BudgetReadout {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  return readBudgetAt(dir);
}

/**
 * Reserve (upsert) one entry for `input.itemId`.
 *
 * The entry key is `itemId`, so re-reserving refreshes `heartbeatAt`, adopts
 * a newly known `paneId` and preserves the original `startedAt`. A corrupt
 * ledger is never rewritten (`unknown`), so the caller fails closed.
 */
export function reserve(
  input: HostBudgetReserveInput,
  opts: HostBudgetOptions = {},
): ReserveResult {
  if (
    input.itemId.length === 0 ||
    input.instanceId.length === 0 ||
    !isHostBudgetKind(input.kind)
  ) {
    return { ok: false, unknown: false, reason: 'invalid-input' };
  }
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  return withLedgerLock(dir, (ledger) => {
    // Entry key is (itemId, kind) since WL-0MWFJD5T4003OM91: an implement and an
    // audit dispatch of the same item are distinct entries and can never
    // overwrite each other.
    const existing = ledger.entries.find(
      (entry) => entry.itemId === input.itemId && entry.kind === input.kind,
    );
    const paneId = input.paneId ?? existing?.paneId;
    const override = input.override ?? existing?.override;
    // Attempt identity. A `confirm` is the SAME attempt writing its pane id
    // back, so it keeps the reservation's token; a fresh `reserve` mints one.
    // An explicit token must agree with the stored entry, otherwise the caller
    // is a different attempt and the write is refused (never a silent takeover).
    let attemptId: string;
    if (input.attemptId !== undefined) {
      if (existing?.attemptId !== undefined && existing.attemptId !== input.attemptId) {
        return { ok: false as const, unknown: false, reason: 'identity-mismatch' as const };
      }
      attemptId = input.attemptId;
    } else if (input.op === 'confirm' && existing?.attemptId !== undefined) {
      attemptId = existing.attemptId;
    } else {
      attemptId = newAttemptId();
    }
    const entry: HostBudgetEntry = {
      kind: input.kind,
      itemId: input.itemId,
      attemptId,
      instanceId: input.instanceId,
      ...(paneId !== undefined ? { paneId } : {}),
      root: input.root,
      startedAt: existing?.startedAt ?? nowIso,
      heartbeatAt: nowIso,
      ...(override !== undefined ? { override } : {}),
    };
    const next: HostBudgetLedger = {
      version: DISPATCH_BUDGET_VERSION,
      entries: [
        ...ledger.entries.filter(
          (candidate) => !(candidate.itemId === input.itemId && candidate.kind === input.kind),
        ),
        entry,
      ],
    };
    if (!writeBudgetAt(dir, next)) return ioError();
    emitBudgetAudit(dir, opts, [
      {
        op: input.op === 'confirm' ? 'confirm' : 'reserve',
        kind: input.kind,
        itemId: input.itemId,
        ...(paneId !== undefined ? { paneId } : {}),
        instanceId: input.instanceId,
        liveBefore: auditCountOf(ledger.entries, input.kind),
        liveAfter: auditCountOf(next.entries, input.kind),
      },
    ]);
    return { ok: true as const, entry };
  });
}

/**
 * Refresh ONE entry's `heartbeatAt` in place (WL-0MXMH5WB10025E19).
 *
 * The audit-lease renewal pass uses this narrow writer instead of
 * {@link reserve}: a re-reserve would mint/allocate identity fields and
 * (through `op: 'reserve'`) look like a fresh dispatch, while this refresh
 * only proves the entry is still alive. Every other field — `startedAt`,
 * `attemptId`, `instanceId`, `root`, `override` — is preserved byte-for-byte,
 * so the 2 h stale reap (`HOST_BUDGET_STALE_WINDOW_MS`) can never drop a
 * genuinely live multi-hour audit from the ledger.
 *
 * Identity: `itemId` + `kind`, refined by `paneId` when the caller supplies
 * one, so a heartbeat can never refresh a DIFFERENT pane's entry for the same
 * item. Outcomes:
 *
 *  - a matching entry ⇒ rewritten with a fresh `heartbeatAt`, and one
 *    `heartbeat` audit-trail line (`liveBefore === liveAfter`: membership is
 *    unchanged);
 *  - no matching entry ⇒ `not-found` (the dispatch already reached a terminal
 *    path and released it);
 *  - an unusable input ⇒ `invalid-input`; an unresolvable dir, a corrupt
 *    ledger, lock contention or an I/O failure surface their usual arm.
 *
 * Never throws; a caller may invoke it on every renewal pass.
 */
export function refreshHostBudgetHeartbeat(
  itemId: string,
  kind: HostBudgetKind,
  paneId: string | undefined,
  opts: HostBudgetOptions = {},
): HeartbeatRefreshResult {
  if (itemId.length === 0 || !isHostBudgetKind(kind)) {
    return { ok: false, unknown: false, reason: 'invalid-input' };
  }
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const nowIso = new Date(opts.now ?? Date.now()).toISOString();
  return withLedgerLock(dir, (ledger) => {
    const found = ledger.entries.find(
      (candidate) =>
        candidate.itemId === itemId
        && candidate.kind === kind
        && (paneId === undefined || candidate.paneId === paneId),
    );
    if (found === undefined) {
      return { ok: false as const, unknown: false, reason: 'not-found' as const };
    }
    const entry: HostBudgetEntry = { ...found, heartbeatAt: nowIso };
    const next: HostBudgetLedger = {
      version: DISPATCH_BUDGET_VERSION,
      entries: ledger.entries.map((candidate) => (candidate === found ? entry : candidate)),
    };
    if (!writeBudgetAt(dir, next)) return ioError();
    emitBudgetAudit(dir, opts, [
      {
        op: 'heartbeat',
        kind: entry.kind,
        itemId: entry.itemId,
        ...(entry.paneId !== undefined ? { paneId: entry.paneId } : {}),
        instanceId: entry.instanceId,
        liveBefore: auditCountOf(ledger.entries, entry.kind),
        liveAfter: auditCountOf(next.entries, entry.kind),
      },
    ]);
    return { ok: true as const, entry };
  });
}

/**
 * Does `entry` match the caller's release identity?
 *
 * `attemptId` is the primary proof (it names one specific attempt); `paneId` is
 * the fallback for a confirmed dispatch and for the pane-close path, which
 * knows the closed pane but not the attempt token. A legacy entry (written
 * before the token existed) can only be matched by pane id.
 */
function entryMatchesReleaseIdentity(
  entry: HostBudgetEntry,
  identity: HostBudgetReleaseInput,
): boolean {
  if (identity.attemptId !== undefined) return entry.attemptId === identity.attemptId;
  if (identity.paneId !== undefined) {
    return entry.paneId !== undefined && entry.paneId === identity.paneId;
  }
  return false;
}

/**
 * Release ONE entry by full identity (pane close, dispatch failure, failed
 * claim, `anchor-unavailable`).
 *
 * Since WL-0MWFJD5T4003OM91 the caller must name what it owns: the entry key
 * (`itemId` + optional `kind`) plus the `attemptId` returned by {@link reserve}
 * or the confirmed `paneId`. Outcomes:
 *
 *  - no entry for that item (and kind) ⇒ `{ removed: false, refused: false }`:
 *    an idempotent no-op, so every release path may call unconditionally;
 *  - an entry exists but the identity does not match it ⇒
 *    `{ removed: false, refused: true, reason: 'identity-mismatch' }` — the
 *    slot belongs to another attempt/kind/pane and is LEFT ALONE;
 *  - the caller proves nothing (`paneId` and `attemptId` both absent) ⇒
 *    `{ refused: true, reason: 'incomplete-identity' }` — an identity-less
 *    release could delete any entry for the item, which is exactly the defect
 *    this replaces;
 *  - a matching entry ⇒ removed.
 */
export function release(
  identity: HostBudgetReleaseInput,
  opts: HostBudgetOptions = {},
): ReleaseResult {
  if (identity.itemId.length === 0) {
    return { ok: false, unknown: false, reason: 'invalid-input' };
  }
  if (identity.attemptId === undefined && identity.paneId === undefined) {
    // Refused BEFORE touching the ledger: an identity-less release is the
    // item-id-keyed primitive that deleted live entries on 2026-11-13.
    return { ok: true, removed: false, refused: true, reason: 'incomplete-identity' };
  }
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  let releasedPaneId: string | undefined;
  const outcome = withLedgerLock(dir, (ledger) => {
    const candidates = ledger.entries.filter(
      (entry) =>
        entry.itemId === identity.itemId &&
        (identity.kind === undefined || entry.kind === identity.kind),
    );
    const removedEntry = candidates.find((entry) =>
      entryMatchesReleaseIdentity(entry, identity),
    );
    if (removedEntry === undefined) {
      // Idempotent no-op when nothing was there; a refusal (reported, never
      // silent) when someone else's entry occupies the key.
      return candidates.length === 0
        ? { ok: true as const, removed: false, refused: false }
        : ({ ok: true, removed: false, refused: true, reason: 'identity-mismatch' } as const);
    }
    releasedPaneId = removedEntry.paneId;
    const next = ledger.entries.filter((entry) => entry !== removedEntry);
    if (!writeBudgetAt(dir, { version: DISPATCH_BUDGET_VERSION, entries: next })) {
      return ioError();
    }
    // The trail line names the REMOVED entry's own identity (kind, item, pane,
    // owning instance, attempt): an unattributable deletion is exactly what the
    // RCA could not resolve (WL-0MWFJDGXQ001OXP8).
    emitBudgetAudit(dir, opts, [
      {
        op: 'release',
        kind: removedEntry.kind,
        itemId: removedEntry.itemId,
        ...(removedEntry.paneId !== undefined ? { paneId: removedEntry.paneId } : {}),
        instanceId: removedEntry.instanceId,
        liveBefore: auditCountOf(ledger.entries, removedEntry.kind),
        liveAfter: auditCountOf(next, removedEntry.kind),
      },
    ]);
    return { ok: true as const, removed: true, refused: false };
  });
  // A release is a normal release path: the released entry's remote mark is
  // freed with it (WL-0MY7IEXX50099YJB). Runs OUTSIDE the ledger lock.
  if (outcome !== null && outcome.ok && outcome.removed && releasedPaneId !== undefined) {
    pruneRemoteSessionMarks(dir, { paneIds: [releasedPaneId] });
  }
  return outcome;
}

/**
 * Replace the WHOLE ledger with `entries` (WL-0MVXY0YG7009JMHI F3 AC6).
 *
 * The deliberate repair path: unlike `reserve`/`release`/`reap` — which refuse
 * (`unknown`) to touch a ledger they cannot trust — this WRITES over the
 * document, because rewriting an unreadable ledger from observed live state is
 * the point. It is the one caller-side recovery the dispatcher's fail-closed
 * `host-budget-unknown` branch performs before it skips an idle tick.
 *
 * Same safety envelope as every other write: the existing coordination lock
 * (contention is `lock-contention`, never a clobber) and an atomic
 * tmp+rename. Entries are validated with the same normaliser the reader uses;
 * an invalid input entry is `invalid-input` rather than silently dropped (a
 * dropped entry would under-count and admit too much work).
 */
export function replaceBudget(
  entries: readonly HostBudgetEntry[],
  opts: HostBudgetOptions = {},
): ReplaceBudgetResult {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const normalized: HostBudgetEntry[] = [];
  for (const candidate of entries) {
    const entry = normalizeLedgerEntry(candidate);
    if (entry === null) return { ok: false, unknown: false, reason: 'invalid-input' };
    normalized.push(entry);
  }
  if (!ensureMachineCoordinationDir(dir)) return ioError();
  const outcome = withCoordLock(dir, (): ReplaceBudgetResult => {
    // The pre-write count is best-effort: a repair exists precisely because the
    // document may be unreadable, so `-1` (unknown) is the honest evidence
    // (WL-0MWFJDGXQ001OXP8).
    const before = readBudgetAt(dir);
    const liveBefore = before.ok ? before.ledger.entries.length : -1;
    const written = writeBudgetAt(dir, {
      version: DISPATCH_BUDGET_VERSION,
      entries: normalized,
    });
    if (written) {
      emitBudgetAudit(dir, opts, [
        {
          op: 'repair',
          kind: 'all',
          itemId: '',
          instanceId: opts.actor ?? `herdr:${process.pid}`,
          liveBefore,
          liveAfter: normalized.length,
        },
      ]);
    }
    return written ? { ok: true as const, count: normalized.length } : ioError();
  });
  if (outcome === null) return { ok: false, unknown: false, reason: 'lock-contention' };
  return outcome;
}

/**
 * Reap entries whose heartbeat is stale **and** whose pane is not live.
 *
 * Fresh entries and entries whose pane is still live are retained. Writes
 * only when something is reaped, so an idle reap is a pure read. A corrupt
 * ledger is `unknown` and is never rewritten.
 *
 * `livePanes` of `undefined` means pane liveness UNKNOWN (WL-0MW9VQX5T001GCUP):
 * the freshness rule applies and NOTHING is reaped — no write at all, so a
 * reap on an unknown pane state is a pure read. Reap must never act on an
 * unknown state: an empty list from a broken read would delete live entries.
 */
export function reap(
  livePanes: readonly HostBudgetLivePane[] | undefined,
  opts: HostBudgetOptions = {},
): ReapResult {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const now = opts.now ?? Date.now();
  const windowMs = staleWindowOf(opts);
  const livePaneIds = livePanes === undefined ? undefined : livePaneIdSet(livePanes);
  const reapedPaneIds: string[] = [];
  const outcome = withLedgerLock(dir, (ledger) => {
    const reduction = reduceLedgerCounts(ledger.entries, livePaneIds, now, windowMs);
    if (
      reduction.reaped.length > 0 &&
      !writeBudgetAt(dir, { version: DISPATCH_BUDGET_VERSION, entries: reduction.retained })
    ) {
      return ioError();
    }
    for (const entry of reduction.reaped) {
      if (entry.paneId !== undefined) reapedPaneIds.push(entry.paneId);
    }
    emitBudgetAudit(
      dir,
      opts,
      reduction.reaped.map((entry) => ({
        op: 'reap' as const,
        kind: entry.kind,
        itemId: entry.itemId,
        ...(entry.paneId !== undefined ? { paneId: entry.paneId } : {}),
        instanceId: entry.instanceId,
        liveBefore: auditCountOf(ledger.entries, entry.kind),
        liveAfter: auditCountOf(reduction.retained, entry.kind),
      })),
    );
    return { ok: true as const, reaped: reduction.reaped.length, counts: reduction.counts };
  });
  if (outcome !== null && outcome.ok && reapedPaneIds.length > 0) {
    pruneRemoteSessionMarks(dir, { paneIds: reapedPaneIds });
  }
  return outcome;
}

/**
 * Sweep CONFIRMED entries whose pane has closed (WL-0MW5KC8J300942EA).
 *
 * The dispatcher releases a ledger entry on every close path it owns, but a
 * pane can also be closed by the operator, by herdr, or by a crashed session
 * where no release fired. Waiting for the 2 h heartbeat-staleness window then
 * leaves a dead audit entry holding `maxAudit` (the 2026-11-06 incident). This
 * sweep uses a TRUSTED machine-wide live pane list to drop such entries as
 * soon as their pane is gone, regardless of heartbeat freshness.
 *
 * `livePanes` must be a trusted list: a failed pane read must not be passed as
 * an empty list, or every confirmed entry would be reaped (over-admission).
 * Unconfirmed entries (no `paneId`) are retained; stale entries are reaped too.
 * Idempotent and safe under the ledger lock; a corrupt ledger is never
 * rewritten (the read fails and the sweep is a reported no-op).
 */
export function sweepClosedPanes(
  livePanes: readonly HostBudgetLivePane[],
  opts: HostBudgetOptions = {},
): ReapResult {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const now = opts.now ?? Date.now();
  const windowMs = staleWindowOf(opts);
  const livePaneIds = livePaneIdSet(livePanes);
  const sweptPaneIds: string[] = [];
  const outcome = withLedgerLock(dir, (ledger) => {
    const reduction = reduceClosedPaneSweep(ledger.entries, livePaneIds, now, windowMs);
    if (
      reduction.reaped.length > 0 &&
      !writeBudgetAt(dir, { version: DISPATCH_BUDGET_VERSION, entries: reduction.retained })
    ) {
      return ioError();
    }
    for (const entry of reduction.reaped) {
      if (entry.paneId !== undefined) sweptPaneIds.push(entry.paneId);
    }
    emitBudgetAudit(
      dir,
      opts,
      reduction.reaped.map((entry) => ({
        op: 'sweep' as const,
        kind: entry.kind,
        itemId: entry.itemId,
        ...(entry.paneId !== undefined ? { paneId: entry.paneId } : {}),
        instanceId: entry.instanceId,
        liveBefore: auditCountOf(ledger.entries, entry.kind),
        liveAfter: auditCountOf(reduction.retained, entry.kind),
      })),
    );
    return { ok: true as const, reaped: reduction.reaped.length, counts: reduction.counts };
  });
  if (outcome !== null && outcome.ok && sweptPaneIds.length > 0) {
    pruneRemoteSessionMarks(dir, { paneIds: sweptPaneIds });
  }
  return outcome;
}

/**
 * Count one tier's live dispatches and reap stale, pane-less entries on read.
 *
 * Counted = `paneId` in the trusted live pane list (see the header table):
 * an IMPLEMENT entry with a live pane counts regardless of heartbeat age
 * (pane-derived freshness, WL-0MW9VQ08W000SN63), while the audit tier keeps
 * the fresh-plus-live rule here. The reap write is best-effort: the returned
 * count already excludes reaped entries, so lock contention only defers
 * cleanup — a crashed leader can never wedge the host.
 *
 * `livePanes` of `undefined` means pane liveness UNKNOWN (WL-0MW9VQX5T001GCUP):
 * the admission read becomes a PURE READ — fresh entries count by the
 * freshness rule and nothing is reaped, so an unknown pane state can never
 * delete ledger state (a failed herdr read must not be treated as "no panes").
 */
export function liveCount(
  kind: HostBudgetKind,
  livePanes: readonly HostBudgetLivePane[] | undefined,
  opts: HostBudgetOptions = {},
): LiveCountResult {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const now = opts.now ?? Date.now();
  const windowMs = staleWindowOf(opts);
  const read = readBudgetAt(dir);
  if (!read.ok) return read;
  const remote = observeRemoteSessions({
    dir,
    ...(opts.root !== undefined ? { root: opts.root } : {}),
    entries: read.ledger.entries,
    livePanes,
    now,
  });
  const scoped = excludeRemoteWork(read.ledger.entries, livePanes, remote);
  const livePaneIds =
    scoped.livePanes === undefined ? undefined : livePaneIdSet(scoped.livePanes);
  const reduction = reduceLedgerCounts(scoped.entries, livePaneIds, now, windowMs);
  const counts = reduction.counts;
  if (reduction.reaped.length > 0) {
    // Best-effort cleanup of exactly the entries the rule already excluded; the
    // returned figure is the remote-scoped reduction above, so lock contention
    // or a full-ledger recount can never re-count a remote session.
    reap(livePanes, { ...opts, dir, now, staleWindowMs: windowMs });
  }
  return { ok: true, kind, count: counts[kind], counts };
}

/**
 * The audit tier's pane-aware DISPLAY count, shared by the worklist header and
 * the interactive over-quota dialog (WL-0MW8IQNY7003JIOL).
 *
 * Both operator-facing surfaces must quote the same number: a confirmed audit
 * entry whose pane has closed is a dead audit and must not render as in flight,
 * even though the admission rule keeps counting it until an explicit release or
 * the staleness window ({@link reduceFreshCounts}). This helper is the ONE
 * place that rule is spelled out, so the header and the dialog cannot drift.
 *
 * `livePaneIds` MUST come from a trusted machine-wide pane read. When it is
 * `undefined` (no trusted list available) the freshness rule is used instead
 * of excluding every confirmed entry — the same fallback `readHostBudgetStatus`
 * applies, rather than inventing a zero. Read-only: unlike `freshCount`, it
 * never reaps or rewrites the ledger (a TUI render and the interactive gate
 * must never mutate machine state).
 */
export function auditDisplayCount(
  entries: readonly HostBudgetEntry[],
  livePaneIds: ReadonlySet<string> | undefined,
  now: number,
  staleWindowMs: number = HOST_BUDGET_STALE_WINDOW_MS,
  remote?: HostBudgetRemoteState,
): number {
  // The display helper receives only a pane-id set (no session join), so the
  // remote exclusion uses the persisted pane-id marks (WL-0MY7IEXX50099YJB).
  const scopedEntries =
    remote === undefined || remote.marks.length === 0
      ? entries
      : entries.filter((entry) => !isEntryMarkedRemote(entry, remote));
  const scopedPaneIds =
    livePaneIds === undefined || remote === undefined || remote.marks.length === 0
      ? livePaneIds
      : new Set([...livePaneIds].filter((id) => !remote.paneIds.has(id)));
  const reduction =
    scopedPaneIds === undefined
      ? reduceFreshCounts(scopedEntries, now, staleWindowMs)
      : reduceAuditDisplayCounts(scopedEntries, scopedPaneIds, now, staleWindowMs);
  return reduction.counts.audit;
}

/**
 * Count a tier's FRESH entries without requiring a live pane, and reap every
 * stale entry (see {@link reduceFreshCounts} for the semantics and why the
 * audit tier uses them).
 *
 * `count` and `counts.audit` are exactly what the one-release LEGACY path
 * compares with `maxAudit` (and what the divergence log uses as local
 * evidence). The DEFAULT proxy-derived audit admission does not compare this
 * count with `maxAudit` at all. The reap write is best-effort, like
 * `liveCount`: the returned count already excludes reaped entries, so lock
 * contention only defers the cleanup.
 */
export function freshCount(
  kind: HostBudgetKind,
  opts: HostBudgetOptions = {},
  remote?: HostBudgetRemoteState,
): LiveCountResult {
  const dir = resolveBudgetDir(opts);
  if (dir === null) return noDir();
  const now = opts.now ?? Date.now();
  const windowMs = staleWindowOf(opts);
  const read = readBudgetAt(dir);
  if (!read.ok) return read;
  // Without a caller-supplied observation (a path with no live-pane list), the
  // persisted remote marks still exclude already-marked entries.
  const marks = remote ?? stateFromRemoteMarks(readRemoteSessionMarks(dir));
  const reduction = reduceFreshCounts(read.ledger.entries, now, windowMs, marks);
  let counts = reduction.counts;
  if (reduction.reaped.length > 0) {
    const reaped = withLedgerLock(dir, (ledger) => {
      const again = reduceFreshCounts(ledger.entries, now, windowMs, marks);
      if (
        again.reaped.length > 0 &&
        !writeBudgetAt(dir, { version: DISPATCH_BUDGET_VERSION, entries: again.retained })
      ) {
        return ioError();
      }
      return { ok: true as const, counts: again.counts };
    });
    if (reaped !== null && reaped.ok) counts = reaped.counts;
  }
  return { ok: true, kind, count: counts[kind], counts };
}

/**
 * Resolve the effective per-kind caps from `budget.json` + env overrides.
 *
 * Never throws. A missing file is silent (defaults); malformed/unreadable
 * content records a warning and uses defaults; an unresolvable coordination
 * dir records a warning and still applies env overrides, so behaviour stays
 * exactly as today (AC7).
 */
export function readBudgetConfig(opts: HostBudgetOptions = {}): HostBudgetConfigResult {
  const env = opts.env ?? process.env;
  const dir = resolveBudgetDir(opts);
  if (dir === null) {
    const resolved = resolveBudgetConfig(undefined, env);
    return {
      config: resolved.config,
      warnings: [
        'budget.json not read: coordination dir unresolvable; using defaults and env overrides',
        ...resolved.warnings,
      ],
    };
  }
  const file = budgetConfigPath(dir);
  let raw: unknown;
  const warnings: string[] = [];
  let content: string;
  try {
    content = fs.readFileSync(file, 'utf8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (code !== 'ENOENT') {
      warnings.push(`budget.json unreadable at ${file} (${code ?? 'unknown error'}); using defaults`);
    }
    const resolved = resolveBudgetConfig(undefined, env);
    return { config: resolved.config, warnings: [...warnings, ...resolved.warnings] };
  }
  try {
    raw = JSON.parse(content);
  } catch {
    warnings.push(`budget.json at ${file} is not valid JSON; using defaults`);
    raw = undefined;
  }
  const resolved = resolveBudgetConfig(raw, env);
  return { config: resolved.config, warnings: [...warnings, ...resolved.warnings] };
}
