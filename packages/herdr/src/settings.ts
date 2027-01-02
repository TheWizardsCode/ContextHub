/**
 * packages/herdr/src/settings.ts — Settings system & config persistence
 *
 * Provides a typed settings store backed by a JSON file, with
 * sensible defaults and merge semantics.
 */

import { readFileSync, writeFileSync, mkdirSync, existsSync, realpathSync, statSync } from 'node:fs';
import { clampSyncInterval } from './auto-sync.js';
import {
  DOWNTIME_LOCAL_PREFERENCE,
  clampDowntimeLocalPreference,
  isLocalPreference,
  type LocalPreference,
} from './local-preference.js';
import {
  clampBrowseItemCount,
  DEFAULT_BROWSE_ITEM_COUNT,
  MIN_BROWSE_ITEM_COUNT,
  MAX_BROWSE_ITEM_COUNT,
} from './browse-window.js';

// Re-exported for backward compatibility: the sprint-view window bounds and
// clamp moved to the leaf `browse-window.ts` module so the downtime dispatcher
// (`downtime-worker.ts`) can share them without an import cycle
// (WL-0MUNS8X97007C9H9 AC1).
export { clampBrowseItemCount, MIN_BROWSE_ITEM_COUNT, MAX_BROWSE_ITEM_COUNT, DEFAULT_BROWSE_ITEM_COUNT };
import {
  clampDowntimeAuditBatchMax,
  clampDowntimeCoordinationEntryStaleMs,
  clampDowntimeIdleThresholdMs,
  clampDowntimeLongRunningThresholdMs,
  clampDowntimeMarkerStaleWindowMs,
  clampDowntimeMaxAttempts,
  clampDowntimeNoCandidateCooldownMs,
  clampDowntimeNonTerminalCooldownMs,
  clampDowntimePollInterval,
  clampDowntimeRequiredFreeSlots,
  clampDowntimeStallThresholdMs,
  clampDowntimeWorklogRoots,
  DEFAULT_DOWNTIME_AUDIT_BATCH_MAX,
  DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE,
  DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS,
  DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  DEFAULT_DOWNTIME_MODEL,
  DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS,
  DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
  DEFAULT_DOWNTIME_OFFER_ONLY,
  DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
  DEFAULT_DOWNTIME_PROXY_URL,
  DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
  DEFAULT_DOWNTIME_STALL_SCAN_ENABLED,
  DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  MAX_DOWNTIME_WORKLOG_ROOTS,
} from './downtime-worker.js';
import {
  clampDowntimeOvernightEndHour,
  clampDowntimeOvernightStartHour,
  DEFAULT_DOWNTIME_OVERNIGHT_AUDIT_ONLY,
  DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR,
  DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR,
} from './overnight-band.js';
import {
  clampPaneCloseGracePeriodMinutes,
  clampPaneCloseIdleThresholdMinutes,
  DEFAULT_PANE_CLOSE_ENABLED,
  DEFAULT_PANE_CLOSE_GRACE_PERIOD_MINUTES,
  DEFAULT_PANE_CLOSE_IDLE_THRESHOLD_MINUTES,
} from './pane-close-scheduler.js';
import {
  clampDowntimeCapacityStarvationAlertMs,
  DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS,
} from './capacity-starvation.js';
import { dirname } from 'node:path';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import {
  clampDowntimeCpuGatePercent,
  DEFAULT_DOWNTIME_CPU_GATE_PERCENT,
} from './host-cpu.js';
// Claim grace window (parent WL-0MWH56SWX004HSKQ AC5): the default constant
// and clamp live in hydrator.ts next to the other HYDRATOR_* budgets, so a
// confirmed default is a one-line change there.
import {
  clampHydratorClaimGraceMs,
  HYDRATOR_CLAIM_GRACE_MS,
} from './hydrator.js';

// ── Types ─────────────────────────────────────────────────────────────

export interface PluginSettings {
  /** Enable periodic auto-refresh of the item list. */
  autoRefresh: boolean;
  /** Interval in ms between refreshes. */
  refreshIntervalMs: number;
  /** Show emoji icons in item lines. */
  showIcons: boolean;
  /** Enable periodic background wl sync. */
  autoSync: boolean;
  /** Interval in ms between background `wl sync` calls. 0 = disabled. Minimum 60000ms. */
  syncIntervalMs: number;
  /** Number of items to fetch and display (1-50). */
  browseItemCount: number;
  /** Show chord help bar at the bottom of the list. */
  showHelpText: boolean;
  /** Enable the downtime worker (local-LLM idle dispatch). */
  downtimeEnabled: boolean;
  /** Minimum continuous idle duration before dispatch (ms). */
  downtimeIdleThresholdMs: number;
  /**
   * Required free slots; 0 = all slots free, or a positive integer CEILING N
   * (default 2). The EFFECTIVE requirement is resolved against the live pool
   * as `min(N, total_slots - 1)` so one slot always stays reserved for the
   * operator session: **2-of-4 at the shipped four-slot pool** (the ceiling 2
   * binding below N−1=3), 1-of-2 at an N=2 pool, 2-of-3 if the
   * pool returns to three slots (WL-0MX4TH1IZ002M5DU).
   */
  downtimeRequiredFreeSlots: number;
  /** Poll interval for the proxy status endpoint (hard floor 10s). */
  downtimePollIntervalMs: number;
  /** Base URL of the llama-proxy (e.g. http://192.168.0.199:8000). */
  downtimeProxyUrl: string;
  /** pi model pattern for dispatched agent panes (default `plan`). */
  downtimeModel: string;
  /**
   * Per-turn locality preference for downtime-dispatched panes
   * (WL-0MVLJTV03000KIQZ, parent WL-0MVIKRFP0005JDL8 AC4; default flipped
   * in WL-0MXNWTM1O000V03P): `local-preferred` (default) keeps a prompt
   * local while it fits and defers it with a retryable 429 rather than
   * going remote; `remote-ok` (explicit opt-out) lets unattended work go
   * remote rather than queue a contended local slot. Forwarded to the pane as
   * `HERDR_LOCAL_PREFERENCE`, which the Worklog pi extension turns into the
   * `X-Local-Preference` request header. `local-only` was retired in
   * WL-0MVSI1RX2005O9NE and is NOT an alias: like any other out-of-alphabet
   * value it clamps to `local-preferred` (the current default).
   */
  downtimeLocalPreference: LocalPreference;
  /**
   * Derived — NEVER persisted (WL-0MVNUIW77000VYAX AC3). True only when the
   * settings file contains a valid `local-preferred`/`remote-ok`
   * `downtimeLocalPreference` value; an absent key, a missing file and
   * out-of-alphabet values — including the retired `local-only` — all resolve
   * `false` so the low-priority rule applies. `saveSettings` strips it and `loadSettings` always recomputes it
   * from the file, so it can never become a persisted second alphabet.
   *
   * The dispatch layer uses it to pick the locality precedence: explicit
   * operator setting > priority rule > deployment default.
   */
  downtimeLocalPreferenceExplicit: boolean;
  /**
   * Full pause (no proxy polling, no idle tracking, no dispatch) after the
   * worker finds no candidate in either stage (genuine empty backlog).
   * Floor 60s; default 3_600_000 ms (60 min).
   */
  downtimeNoCandidateCooldownMs: number;
  /**
   * Minimum cooldown (WL-0MUKYERLZ006ELL5) between successive downtime
   * dispatches of the same `(item, kind)` after a pane closed without reaching
   * a terminal stage (`agent-ended-no-terminal`, `audit-ended-no-result`).
   * Neutral skip, never a strike. Default 30 min; clamped to [1 min, 24 h].
   */
  downtimeNonTerminalCooldownMs: number;
  /**
   * Per-item, per-kind dispatch-ATTEMPT cap (WL-0MUKYEXMK0033MFK). Once an
   * item has been dispatched this many times for a kind at its current
   * worklog stage (including non-terminal pane closes), it is flagged
   * `needsProducerReview` and excluded from further automatic dispatch of
   * that kind. A stage advancement resets the budget. Default 3; clamped to
   * [1, 10].
   */
  downtimeMaxAttempts: number;
  /**
   * Depth-aware audit-batch cap (parent WL-0MVEDM8OT007WDRS AC1): bounds
   * how many SEQUENTIAL audit dispatches one continuous idle window may
   * issue when the audit-eligible depth reaches `browseItemCount`. Default
   * 2; clamped to [1, 5]; `1` disables batching (legacy single-dispatch
   * behaviour). Non-finite/missing/invalid values fall back to the default.
   */
  downtimeAuditBatchMax: number;
  /**
   * Overnight audit-only mode (parent WL-0MY1K4TY0004R02W AC4): while the
   * UTC hour is inside the configured band and audit-eligible work exists,
   * the dispatcher holds non-audit candidates. Enabled by default; a
   * non-boolean value falls back to the default `true`.
   */
  downtimeOvernightAuditOnly: boolean;
  /**
   * Start hour (0–23, UTC, inclusive) of the overnight audit-only band.
   * Default `0` (the documented 00:00–07:00 UTC quiet band); non-integer
   * values are rounded and clamped, non-finite values fall back to default.
   */
  downtimeOvernightStartHour: number;
  /**
   * End hour (0–23, UTC, exclusive) of the overnight audit-only band.
   * Default `7`; `start > end` wraps midnight, `start === end` is empty.
   * Non-integer values are rounded and clamped, non-finite values fall back
   * to default.
   */
  downtimeOvernightEndHour: number;
  /**
   * Dispatched success-marker staleness window (WL-0MU6UL0RJ008IHGT): a
   * SUCCESS dispatch marker whose item is still at the marker's dispatched-at
   * stage is released once its age exceeds this window, so a pane that
   * spawned but whose agent never advanced the item (crash, manual close,
   * silent failure) cannot strand the item permanently. Default 24 h;
   * clamped to [1 h, 7 days].
   */
  downtimeMarkerStaleWindowMs: number;
  /**
   * Dead-coordination-entry staleness window (WL-0MWFJTULD005DTQI): how
   * long a copy of the entry can go without refreshing before the leader's
   * dead-entry prune removes it as a crashed instance. Default 10 min —
   * twice the coordination check-in cadence (2 × 5 min), so exactly one
   * missed check-in is tolerated; clamped to [1 × cadence, 24 h], so a
   * cadence-refreshing follower can never be pruned and a ghost entry
   * cannot linger for days. Overridable via the `downtimeCoordinationEntryStaleMs`
   * settings key, following the `downtimeMarkerStaleWindowMs` pattern.
   */
  downtimeCoordinationEntryStaleMs: number;
  /**
   * Enable the pre-dispatch stalled-work scan (WL-0MUYMBK6H005PY16). When on,
   * the dispatcher prefers resuming an existing stalled pane over opening a new
   * one. Default `true`.
   */
  downtimeStallScanEnabled: boolean;
  /**
   * Machine-wide budget relief (WL-0MWTAD9NV000IVK5). When `true` (default),
   * a capped kind whose panes are parked in a machine-wide model cooldown is
   * admitted up to exactly 2x its configured cap; when `false` the configured
   * cap always applies. The 2x multiplier is a fixed module constant and can
   * NOT be raised by settings or environment.
   */
  downtimeBudgetReliefEnabled: boolean;
  /**
   * Minimum continuous not-`working` duration before a pane is considered
   * stalled (WL-0MUYMBK6H005PY16). Default 5 min (300000 ms); clamped to
   * [60 s, 60 min]; invalid/missing values fall back to the default.
   */
  downtimeStallThresholdMs: number;
  /**
   * Continuous capacity-refusal window (WL-0MVKNC2N50025HXE AC3) before the
   * dispatcher writes a `capacity-starved` observation naming the panes that
   * hold the local model. Observation only — it never gates dispatch. Default
   * **2 h**; clamped to [5 min, 24 h]; invalid/missing values fall back to the
   * default.
   */
  downtimeCapacityStarvationAlertMs: number;
  /**
   * Host-CPU dispatch gate (WL-0MVK0UO3Q002TXW6): at or above this measured
   * host CPU utilisation (percent, from `/proc/stat` deltas with a
   * load-average fallback) the dispatcher refuses NEW audit/implement work on
   * every dispatch path while intake/plan/risk-effort keep flowing. `0`
   * disables the gate. Default **75**; clamped to [0, 100]; invalid/missing
   * values fall back to the default. Re-read live on every dispatch tick.
   */
  downtimeCpuGatePercent: number;
  /**
   * Progress window (WL-0MVKNC2N50025HXE AC2) before a live-agent pane whose
   * item has not advanced is reported as long-running on a starvation signal.
   * Panes are never resumed/closed from this signal. Default **3 h**; clamped
   * to [1 h, 48 h]; invalid/missing values fall back to the default.
   */
  downtimeLongRunningThresholdMs: number;
  /**
   * OPT-IN race-accepting leaf-audit admission (WL-0MVV1F1P1005PO5M, parent
   * WL-0MSORQ8Y4004YT63 AC5; default `false`).
   *
   * OFF (default, fail-closed policy): a **leaf** audit waits for the same
   * free slot to have been continuously free for the full
   * `downtimeIdleThresholdMs` before the relaxed single-slot admission
   * applies (C4, WL-0MVV1F0HK009JQAP).
   *
   * ON: a positively classified leaf audit dispatches on ONE trusted free
   * unowned slot **without waiting the full idle threshold** — it races an
   * interactive request for that slot, accepting that the request may take it
   * and the audit's first call then falls back to the remote model. Every
   * fail-closed check still applies (untrustworthy per-slot detail, a
   * saturated pool, live contention, the prefill gate, owned slots, the
   * active-audit single flight and an unclassifiable/parent candidate), and
   * the relaxed slot stays pinned to that one leaf audit. Re-read live on
   * every tick; absent/malformed → `false`. See
   * docs/dev/downtime-dispatcher.md.
   */
  downtimeLeafAuditImmediate: boolean;
  /**
   * Offer-only mode (WL-0MWDDHOK6009GJCC): when dispatch is disabled
   * (`downtimeEnabled: false` or a live manual disable marker) AND this is
   * `true`, the tick still performs the leader-election check-in and writes/
   * refreshes this instance's coordination entry with its computed offer —
   * the fleet leader can see (and dispatch) this root's work even though the
   * local instance never polls the proxy for capacity, takes the leader
   * lease, claims an item, reserves capacity or spawns a pane. Default
   * `false`; absent/malformed → `false`. Re-read each tick like the other
   * downtime knobs. See docs/dev/downtime-dispatcher.md.
   */
  downtimeOfferOnly: boolean;
  /**
   * Enable periodic auto-close of settled/abandoned agent panes
   * (WL-0MUJL1NAH0042GOS). Default `true`; disable to turn off the reaper
   * without editing code.
   */
  paneCloseEnabled: boolean;
  /**
   * Marker-less idle threshold, in minutes, after which an agent pane with no
   * `</end_session>` marker is reaped. 0 = never close on idle; clamped to [0, 1440].
   */
  paneCloseIdleThresholdMinutes: number;
  /**
   * Grace period, in minutes, since a pane's first dispatch before it is
   * eligible for auto-close (parent AC5). No pane is closed within this
   * window, giving the agent time to start working and producer-review state
   * time to propagate. Default 5; clamped to [1, 1440].
   */
  paneCloseGracePeriodMinutes: number;
  /**
   * Registration reconciliation cadence, in minutes (WL-0MXH1A2BP002OBCX):
   * the elected leader reconciles the project-workspace registration map
   * against live `Work Items` panes at most once per window. Default 10;
   * clamped to [0, 1440]; `0` disables reconciliation. Re-read live per tick.
   */
  downtimeRegistrationReconcileMinutes: number;
  /**
   * Maximum acceptable staleness (ms) for the last successful `wl sync` before
   * forcing a sync even when the DB hasn't changed locally. Bounded by the
   * auto-sync interval so remote changes are pulled at least once per interval.
   * Default 60000 (60 s), clamped to [1000, 300000] (1 s – 5 min).
   */
  maxSyncStalenessMs: number;
  /**
   * Registered worklog roots (parent WL-0MVR8GDJ3008WY3Y, option O1): extra
   * worklog ROOT directories — the parent of `.worklog/`, matching the
   * coordinator's `worklogRoot` / `opts.cwd` semantics, NOT the `.worklog`
   * directory itself — that the downtime leader may sweep for dispatchable
   * work even when no herdr instance is running in them.
   *
   * Strictly additive and fail-safe: an absent, empty, or wholly unresolvable
   * registry leaves today's candidate universe (`offerList ∪
   * ownBacklog(cwd)`) byte-for-byte unchanged (parent AC6).
   *
   * Entries are clamped by `clampDowntimeWorklogRoots` (non-string/blank/
   * duplicate rejection, bounded by `MAX_DOWNTIME_WORKLOG_ROOTS`) and then
   * validated at load time by `resolveDowntimeWorklogRoots`: only ABSOLUTE
   * paths whose realpath is a directory containing `.worklog/worklog.db`
   * survive, and the stored value is that realpath so a symlinked root can
   * never dispatch into an unexpected workspace.
   */
  downtimeWorklogRoots: string[];
  /**
   * Claim grace window (ms) — bounded spawn→pane-title gap budget
   * (parent WL-0MWH56SWX004HSKQ AC5): an item claimed within this window is
   * never released by the hydrator even when no pane is visible yet; past
   * the window today's rule applies. Default 120 s;
   * clamped to [0, 600000] — `0` disables the window (today's rule always).
   */
  hydratorClaimGraceMs: number;
}

/** Registration reconciliation cadence default/floor/ceiling, minutes. */
export const DEFAULT_DOWNTIME_REGISTRATION_RECONCILE_MINUTES = 10;
export const MAX_DOWNTIME_REGISTRATION_RECONCILE_MINUTES = 1440;

// ── Defaults ──────────────────────────────────────────────────────────

export const defaultSettings: PluginSettings = {
  autoRefresh: true,
  refreshIntervalMs: 30000,
  showIcons: true,
  autoSync: true,
  syncIntervalMs: 60000,
  browseItemCount: DEFAULT_BROWSE_ITEM_COUNT,
  showHelpText: true,
  downtimeEnabled: true,
  downtimeIdleThresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  downtimeRequiredFreeSlots: DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
  downtimePollIntervalMs: DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
  downtimeProxyUrl: DEFAULT_DOWNTIME_PROXY_URL,
  downtimeModel: DEFAULT_DOWNTIME_MODEL,
  downtimeLocalPreference: DOWNTIME_LOCAL_PREFERENCE,
  // Derived (never persisted): the default settings carry no persisted key,
  // so the priority rule is free to apply (WL-0MVNUIW77000VYAX AC3).
  downtimeLocalPreferenceExplicit: false,
  downtimeNoCandidateCooldownMs: DEFAULT_DOWNTIME_NO_CANDIDATE_COOLDOWN_MS,
  downtimeNonTerminalCooldownMs: DEFAULT_DOWNTIME_NON_TERMINAL_COOLDOWN_MS,
  downtimeMaxAttempts: DEFAULT_DOWNTIME_MAX_ATTEMPTS,
  downtimeAuditBatchMax: DEFAULT_DOWNTIME_AUDIT_BATCH_MAX,
  downtimeOvernightAuditOnly: DEFAULT_DOWNTIME_OVERNIGHT_AUDIT_ONLY,
  downtimeOvernightStartHour: DEFAULT_DOWNTIME_OVERNIGHT_START_HOUR,
  downtimeOvernightEndHour: DEFAULT_DOWNTIME_OVERNIGHT_END_HOUR,
  downtimeMarkerStaleWindowMs: DEFAULT_DOWNTIME_MARKER_STALE_WINDOW_MS,
  // Dead-coordination-entry staleness window (WL-0MWFJTULD005DTQI).
  downtimeCoordinationEntryStaleMs: DEFAULT_DOWNTIME_COORDINATION_ENTRY_STALE_MS,
  downtimeStallScanEnabled: DEFAULT_DOWNTIME_STALL_SCAN_ENABLED,
  downtimeBudgetReliefEnabled: true,
  downtimeStallThresholdMs: DEFAULT_DOWNTIME_STALL_THRESHOLD_MS,
  downtimeCapacityStarvationAlertMs: DEFAULT_DOWNTIME_CAPACITY_STARVATION_ALERT_MS,
  downtimeLongRunningThresholdMs: DEFAULT_DOWNTIME_LONG_RUNNING_THRESHOLD_MS,
  downtimeLeafAuditImmediate: DEFAULT_DOWNTIME_LEAF_AUDIT_IMMEDIATE,
  // Offer-only mode (WL-0MWDDHOK6009GJCC AC1): OFF by default — a
  // dispatch-disabled instance stays silent (no check-in, no offer).
  downtimeOfferOnly: DEFAULT_DOWNTIME_OFFER_ONLY,
  downtimeCpuGatePercent: DEFAULT_DOWNTIME_CPU_GATE_PERCENT,
  paneCloseEnabled: DEFAULT_PANE_CLOSE_ENABLED,
  paneCloseIdleThresholdMinutes: DEFAULT_PANE_CLOSE_IDLE_THRESHOLD_MINUTES,
  paneCloseGracePeriodMinutes: DEFAULT_PANE_CLOSE_GRACE_PERIOD_MINUTES,
  downtimeRegistrationReconcileMinutes: DEFAULT_DOWNTIME_REGISTRATION_RECONCILE_MINUTES,
  maxSyncStalenessMs: 60_000,
  // Fail-safe default (parent AC6): no registered roots ⇒ today's
  // offer-only + own-backlog candidate universe is unchanged. Never aliased
  // out of `defaultSettings` (see `freshDefaults`).
  downtimeWorklogRoots: [],
  // Claim grace window (parent WL-0MWH56SWX004HSKQ AC5): counted from the
  // single exported constant in hydrator.ts so a confirmed default is a
  // one-line change.
  hydratorClaimGraceMs: HYDRATOR_CLAIM_GRACE_MS,
};

/** Clamp `downtimeRegistrationReconcileMinutes` to [0, 1440]; non-finite → default. */
export function clampDowntimeRegistrationReconcileMinutes(value: number): number {
  if (!Number.isFinite(value)) return DEFAULT_DOWNTIME_REGISTRATION_RECONCILE_MINUTES;
  return Math.min(
    Math.max(Math.round(value), 0),
    MAX_DOWNTIME_REGISTRATION_RECONCILE_MINUTES,
  );
}

/** Minimum allowed maxSyncStalenessMs (1 s). */
export const MIN_MAX_SYNC_STALENESS_MS = 1_000;
/** Maximum allowed maxSyncStalenessMs (5 min). */
export const MAX_MAX_SYNC_STALENESS_MS = 300_000;

/**
 * Clamp maxSyncStalenessMs to the supported [1000, 300000] range.
 */
export function clampMaxSyncStalenessMs(value: number): number {
  if (!Number.isFinite(value)) return defaultSettings.maxSyncStalenessMs;
  return Math.min(Math.max(Math.round(value), MIN_MAX_SYNC_STALENESS_MS), MAX_MAX_SYNC_STALENESS_MS);
}

/**
 * Resolve the registered-worklog-root registry (`downtimeWorklogRoots`) at
 * load time — the validation seam for registered-root discovery (parent
 * WL-0MVR8GDJ3008WY3Y, assumption A1; test-first WL-0MW4ZNYSV002LJDZ).
 *
 * Each entry is a WORKLOG ROOT — the parent directory of `.worklog/`,
 * matching `worklogRoot` / `opts.cwd` semantics, NOT the `.worklog` directory
 * itself. An entry is kept only when it is an ABSOLUTE path that
 * realpath-resolves to a directory containing `.worklog/worklog.db`.
 *
 * - The stored value is the REALPATH, so a symlinked root can never dispatch
 *   into an unexpected workspace (the brief's failure-mode mitigation).
 * - An invalid entry is dropped on its own (fail-open per root, parent AC5): a
 *   missing/unreadable root never crashes settings load and never invalidates
 *   a good neighbour.
 * - A relative entry is unresolvable by construction and is dropped.
 * - Duplicates collapse by realpath (first-seen order preserved) and the
 *   result is bounded by `MAX_DOWNTIME_WORKLOG_ROOTS`.
 *
 * Empty in → empty out: an absent/empty/unresolvable registry leaves the
 * leader's candidate universe byte-for-byte unchanged (parent AC6).
 */
export function resolveDowntimeWorklogRoots(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const roots: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const candidate = value.trim();
    if (candidate.length === 0 || !isAbsolute(candidate)) continue;
    let real: string;
    try {
      real = realpathSync(candidate);
      if (!statSync(real).isDirectory()) continue;
      if (!statSync(join(real, '.worklog', 'worklog.db')).isFile()) continue;
    } catch {
      // Missing/unreadable path or dangling symlink — drop this entry only.
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    roots.push(real);
    if (roots.length >= MAX_DOWNTIME_WORKLOG_ROOTS) break;
  }
  return roots;
}

/**
 * A FRESH copy of the defaults for `loadSettings` fallbacks.
 *
 * `defaultSettings` is a shared module singleton, so a plain spread is a
 * SHALLOW copy: an array-valued setting (currently `downtimeWorklogRoots`)
 * would be aliased and a caller mutation would leak into every later load —
 * silently breaking the fail-safe empty registry. Every fallback path takes
 * its arrays from a new literal explicitly.
 */
function freshDefaults(): PluginSettings {
  return { ...defaultSettings, downtimeWorklogRoots: [] };
}

// ── Default config path ───────────────────────────────────────────────

/**
 * Get the default settings file path.
 * Creates the config directory if it doesn't exist.
 */
export function getDefaultSettingsPath(): string {
  const configDir = join(homedir(), '.config', 'herdr');
  if (!existsSync(configDir)) {
    try {
      mkdirSync(configDir, { recursive: true });
    } catch {
      // Ignore permission errors — fall back to default path
    }
  }
  return join(configDir, 'worklog-plugin.json');
}

// ── Load/Save ─────────────────────────────────────────────────────────

/**
 * Load settings from a JSON file, merging with defaults.
 * Missing keys are filled from defaultSettings.
 */
export function loadSettings(settingsPath?: string): PluginSettings {
  const path = settingsPath ?? getDefaultSettingsPath();

  try {
    if (!existsSync(path)) return freshDefaults();

    const raw = readFileSync(path, 'utf-8');
    const parsed = JSON.parse(raw);

    if (typeof parsed !== 'object' || parsed === null) {
      return freshDefaults();
    }

    return {
      autoRefresh: typeof parsed.autoRefresh === 'boolean'
        ? parsed.autoRefresh : defaultSettings.autoRefresh,
      refreshIntervalMs: typeof parsed.refreshIntervalMs === 'number'
        ? parsed.refreshIntervalMs : defaultSettings.refreshIntervalMs,
      showIcons: typeof parsed.showIcons === 'boolean'
        ? parsed.showIcons : defaultSettings.showIcons,
      autoSync: typeof parsed.autoSync === 'boolean'
        ? parsed.autoSync : defaultSettings.autoSync,
      syncIntervalMs: typeof parsed.syncIntervalMs === 'number'
        ? clampSyncInterval(parsed.syncIntervalMs)
        : defaultSettings.syncIntervalMs,
      browseItemCount: typeof parsed.browseItemCount === 'number'
        ? clampBrowseItemCount(parsed.browseItemCount) : defaultSettings.browseItemCount,
      showHelpText: typeof parsed.showHelpText === 'boolean'
        ? parsed.showHelpText : defaultSettings.showHelpText,
      downtimeEnabled: typeof parsed.downtimeEnabled === 'boolean'
        ? parsed.downtimeEnabled : defaultSettings.downtimeEnabled,
      downtimeIdleThresholdMs: typeof parsed.downtimeIdleThresholdMs === 'number'
        ? clampDowntimeIdleThresholdMs(parsed.downtimeIdleThresholdMs)
        : defaultSettings.downtimeIdleThresholdMs,
      downtimeRequiredFreeSlots: typeof parsed.downtimeRequiredFreeSlots === 'number'
        ? clampDowntimeRequiredFreeSlots(parsed.downtimeRequiredFreeSlots)
        : defaultSettings.downtimeRequiredFreeSlots,
      downtimePollIntervalMs: typeof parsed.downtimePollIntervalMs === 'number'
        ? clampDowntimePollInterval(parsed.downtimePollIntervalMs)
        : defaultSettings.downtimePollIntervalMs,
      downtimeProxyUrl: typeof parsed.downtimeProxyUrl === 'string' && parsed.downtimeProxyUrl.length > 0
        ? parsed.downtimeProxyUrl : defaultSettings.downtimeProxyUrl,
      downtimeModel: typeof parsed.downtimeModel === 'string' && parsed.downtimeModel.length > 0
        ? parsed.downtimeModel : defaultSettings.downtimeModel,
      downtimeLocalPreference: clampDowntimeLocalPreference(parsed.downtimeLocalPreference),
      // Derived explicitness signal (WL-0MVNUIW77000VYAX AC3): true ONLY when
      // the file holds a valid two-value preference. Deliberately computed
      // here (never read from the file, never persisted) so a clamped default
      // is distinguishable from an operator's explicit choice.
      downtimeLocalPreferenceExplicit: isLocalPreference(parsed.downtimeLocalPreference),
      downtimeNoCandidateCooldownMs: typeof parsed.downtimeNoCandidateCooldownMs === 'number'
        ? clampDowntimeNoCandidateCooldownMs(parsed.downtimeNoCandidateCooldownMs)
        : defaultSettings.downtimeNoCandidateCooldownMs,
      downtimeNonTerminalCooldownMs: typeof parsed.downtimeNonTerminalCooldownMs === 'number'
        ? clampDowntimeNonTerminalCooldownMs(parsed.downtimeNonTerminalCooldownMs)
        : defaultSettings.downtimeNonTerminalCooldownMs,
      downtimeMaxAttempts: typeof parsed.downtimeMaxAttempts === 'number'
        ? clampDowntimeMaxAttempts(parsed.downtimeMaxAttempts)
        : defaultSettings.downtimeMaxAttempts,
      downtimeAuditBatchMax: typeof parsed.downtimeAuditBatchMax === 'number'
        ? clampDowntimeAuditBatchMax(parsed.downtimeAuditBatchMax)
        : defaultSettings.downtimeAuditBatchMax,
      // Overnight audit-only band (parent WL-0MY1K4TY0004R02W AC4): the
      // boolean follows the existing guard (only literal booleans accepted),
      // the hours follow the browseItemCount clamp-on-read pattern.
      downtimeOvernightAuditOnly: typeof parsed.downtimeOvernightAuditOnly === 'boolean'
        ? parsed.downtimeOvernightAuditOnly : defaultSettings.downtimeOvernightAuditOnly,
      downtimeOvernightStartHour: typeof parsed.downtimeOvernightStartHour === 'number'
        ? clampDowntimeOvernightStartHour(parsed.downtimeOvernightStartHour)
        : defaultSettings.downtimeOvernightStartHour,
      downtimeOvernightEndHour: typeof parsed.downtimeOvernightEndHour === 'number'
        ? clampDowntimeOvernightEndHour(parsed.downtimeOvernightEndHour)
        : defaultSettings.downtimeOvernightEndHour,
      downtimeMarkerStaleWindowMs: typeof parsed.downtimeMarkerStaleWindowMs === 'number'
        ? clampDowntimeMarkerStaleWindowMs(parsed.downtimeMarkerStaleWindowMs)
        : defaultSettings.downtimeMarkerStaleWindowMs,
      // Dead-coordination-entry staleness window (WL-0MWFJTULD005DTQI):
      // follows the marker-window pattern — non-number → default, then
      // clamped to [1 × check-in cadence, 24 h].
      downtimeCoordinationEntryStaleMs:
        typeof parsed.downtimeCoordinationEntryStaleMs === 'number'
          ? clampDowntimeCoordinationEntryStaleMs(parsed.downtimeCoordinationEntryStaleMs)
          : defaultSettings.downtimeCoordinationEntryStaleMs,
      downtimeStallScanEnabled: typeof parsed.downtimeStallScanEnabled === 'boolean'
        ? parsed.downtimeStallScanEnabled : defaultSettings.downtimeStallScanEnabled,
      downtimeBudgetReliefEnabled:
        typeof parsed.downtimeBudgetReliefEnabled === 'boolean'
          ? parsed.downtimeBudgetReliefEnabled
          : defaultSettings.downtimeBudgetReliefEnabled,
      downtimeStallThresholdMs: typeof parsed.downtimeStallThresholdMs === 'number'
        ? clampDowntimeStallThresholdMs(parsed.downtimeStallThresholdMs)
        : defaultSettings.downtimeStallThresholdMs,
      downtimeCapacityStarvationAlertMs:
        typeof parsed.downtimeCapacityStarvationAlertMs === 'number'
          ? clampDowntimeCapacityStarvationAlertMs(parsed.downtimeCapacityStarvationAlertMs)
          : defaultSettings.downtimeCapacityStarvationAlertMs,
      downtimeLongRunningThresholdMs:
        typeof parsed.downtimeLongRunningThresholdMs === 'number'
          ? clampDowntimeLongRunningThresholdMs(parsed.downtimeLongRunningThresholdMs)
          : defaultSettings.downtimeLongRunningThresholdMs,
      downtimeCpuGatePercent: typeof parsed.downtimeCpuGatePercent === 'number'
        ? clampDowntimeCpuGatePercent(parsed.downtimeCpuGatePercent)
        : defaultSettings.downtimeCpuGatePercent,
      // Opt-in race-accepting leaf-audit variant (WL-0MVV1F1P1005PO5M): a
      // boolean knob read live per tick. Anything that is not literally
      // `true`/`false` (absent, string, number, null) resolves to the
      // fail-closed default `false` — the clamp path for a boolean.
      downtimeLeafAuditImmediate:
        typeof parsed.downtimeLeafAuditImmediate === 'boolean'
          ? parsed.downtimeLeafAuditImmediate
          : defaultSettings.downtimeLeafAuditImmediate,
      // Offer-only mode (WL-0MWDDHOK6009GJCC AC1): a boolean knob read live
      // per tick. Anything that is not literally `true`/`false` (absent,
      // string, number, null) resolves to the fail-closed default `false`.
      downtimeOfferOnly: typeof parsed.downtimeOfferOnly === 'boolean'
        ? parsed.downtimeOfferOnly : defaultSettings.downtimeOfferOnly,
      paneCloseEnabled: typeof parsed.paneCloseEnabled === 'boolean'
        ? parsed.paneCloseEnabled : defaultSettings.paneCloseEnabled,
      paneCloseIdleThresholdMinutes: typeof parsed.paneCloseIdleThresholdMinutes === 'number'
        ? clampPaneCloseIdleThresholdMinutes(parsed.paneCloseIdleThresholdMinutes)
        : defaultSettings.paneCloseIdleThresholdMinutes,
      paneCloseGracePeriodMinutes: typeof parsed.paneCloseGracePeriodMinutes === 'number'
        ? clampPaneCloseGracePeriodMinutes(parsed.paneCloseGracePeriodMinutes)
        : defaultSettings.paneCloseGracePeriodMinutes,
      downtimeRegistrationReconcileMinutes:
        typeof parsed.downtimeRegistrationReconcileMinutes === 'number'
          ? clampDowntimeRegistrationReconcileMinutes(parsed.downtimeRegistrationReconcileMinutes)
          : defaultSettings.downtimeRegistrationReconcileMinutes,
      maxSyncStalenessMs: typeof parsed.maxSyncStalenessMs === 'number'
        ? clampMaxSyncStalenessMs(parsed.maxSyncStalenessMs)
        : defaultSettings.maxSyncStalenessMs,
      // Registered worklog roots (parent WL-0MVR8GDJ3008WY3Y AC6): clamped
      // (pure, deterministic) then validated against the filesystem. An
      // absent/non-array value clamps to `[]` and an unresolvable entry is
      // dropped per root, so an invalid registry can never crash the load.
      downtimeWorklogRoots: resolveDowntimeWorklogRoots(
        clampDowntimeWorklogRoots(parsed.downtimeWorklogRoots),
      ),
      // Claim grace window (parent WL-0MWH56SWX004HSKQ AC5): number-typed
      // read with a clamp like the neighbouring settings (e.g.
      // `downtimeMarkerStaleWindowMs`); a non-number value falls back to the
      // default.
      hydratorClaimGraceMs: typeof parsed.hydratorClaimGraceMs === 'number'
        ? clampHydratorClaimGraceMs(parsed.hydratorClaimGraceMs)
        : defaultSettings.hydratorClaimGraceMs,
      // NOTE (WL-0MU2EP6JL006A1U3): `downtimeMaxRunningPanes` and its legacy
      // alias `downtimeMaxConcurrentDispatches` are deliberately NOT read.
      // Dispatched panes stay open until an operator closes them, so a
      // client-side pane count can never be the concurrency limiter — the
      // local LLM idle check is (see downtime-worker.ts). A config file still
      // carrying either key loads cleanly and the key is simply ignored.
    };
  } catch {
    return freshDefaults();
  }
}

/**
 * Save settings to a JSON file.
 * Creates parent directories if they don't exist.
 */
export function saveSettings(settingsPath: string, settings: PluginSettings): void {
  const dir = dirname(settingsPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  // `downtimeLocalPreferenceExplicit` is a DERIVED signal
  // (WL-0MVNUIW77000VYAX AC3): persisting it would turn every explicit
  // deployment permanently explicit after one save. Strip it so the settings
  // file keeps only the two-value `downtimeLocalPreference` alphabet, and keep
  // the preference KEY absent for a deployment that was not explicit (its
  // value is only the clamped default) so saving settings never silently
  // disables the priority rule.
  const {
    downtimeLocalPreferenceExplicit: explicit,
    downtimeLocalPreference,
    ...rest
  } = settings;
  const persisted = explicit ? { ...rest, downtimeLocalPreference } : rest;
  writeFileSync(settingsPath, JSON.stringify(persisted, null, 2), 'utf-8');
}
