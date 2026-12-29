/**
 * packages/herdr/src/downtime-watchdog.snapshot.ts — the read-only snapshot
 * collector for the machine-level downtime-dispatch watchdog
 * (WL-0MXZCT4BD0088C25, child of WL-0MXYMK2K1005ONZC).
 *
 * One read-only snapshot per run, assembled EXCLUSIVELY through the injected
 * `WatchdogDeps` boundary (`exec`, `httpGet`, `readState`) — this module never
 * touches a subprocess, the network or the filesystem directly, and it never
 * calls the mutation seam (`writeCursor`). The run is strictly read-only.
 *
 * Sources (parent design §1 Observe):
 *  - leader lease (`downtime-leader-lease.json`) + coordination entries /
 *    check-in rows (`downtime-coordination.json`, per-root coordination log);
 *  - all roots' dispatch logs (`downtime-dispatches.log`), the host dispatch
 *    budget ledger (`dispatch-budget.json` + `budget.json` caps) and
 *    `herdr pane list`;
 *  - offered-item re-reads (`wl show` / `wl dep list`) deriving per-offer gate
 *    holds;
 *  - proxy `/llama/local/status` + `/llama/local/audit/availability`;
 *  - host CPU sample (`/proc/loadavg` ÷ `/proc/cpuinfo` cores);
 *  - the current leader's rotated coordination log (`downtime-coordination.log*`)
 *    decision history, leader root resolved by matching the lease `leaderId` to
 *    the newest `instanceId` row across roots;
 *  - holds/overrides (code-freeze marker, `.herdr-downtime-disabled`, quiet
 *    hours) and the fair-share cursor file.
 *
 * Fail-open reads, fail-closed semantics: every read degrades to an empty /
 * absent value (never throws), so a missing source is reported honestly as
 * absent evidence rather than fabricated state.
 */

import { join } from 'node:path';

import { getMachineCoordinationDir } from './machine-coordination.js';
import { COORDINATION_FILE, LEADER_LEASE_FILE } from './coordination.js';
import { ROUND_ROBIN_BY_ROOT_FILE_NAME } from './downtime-round-robin-by-root.js';
import {
  DEFAULT_HOST_BUDGET_CONFIG,
  DISPATCH_BUDGET_FILE,
  HOST_BUDGET_CONFIG_FILE,
  HOST_BUDGET_KINDS,
  HOST_BUDGET_STALE_WINDOW_MS,
  parseBudgetConfig,
} from './host-dispatch-budget.js';
import {
  COORDINATION_LOG_FILE,
  COORDINATION_LOG_MAX_ROTATED_FILES_CEILING,
  DOWNTIME_LOG_FILE,
  parseJsonlLines,
} from './downtime-log-storage.js';
import { DOWNTIME_DISABLE_MARKER_FILE } from './downtime-disable-marker.js';
import { CODE_FREEZE_MARKER_FILENAME } from './code-freeze.js';
import {
  DEFAULT_COORDINATION_STALE_WINDOW_MS,
  DEFAULT_DOWNTIME_PROXY_URL,
  DOWNTIME_ERROR_STRIKE_LIMIT,
  DOWNTIME_STATUS_PATH,
} from './downtime-worker.constants.js';
import { parseLlamaStatus } from './downtime-worker.poller.js';
import { createAuditAvailabilityClient } from './downtime-worker.audit-availability.js';
import {
  parseDepListBlockersOutput,
  parseShowItemOutput,
  type DepListBlockerEdge,
} from './downtime-worker.parsers.js';
import type { DowntimeItemInfo } from './downtime-worker.types.js';
import { isPaneAgentLive, parseHerdrPaneListOutput } from './pane-discovery.js';
import { isDowntimePaneLabel } from './pane-label.js';
import { loadPerCorePercent, parseLoadAvgLoad1 } from './host-cpu.js';
import type {
  WatchdogDeps,
  WatchdogExecResult,
  WatchdogHttpResponse,
} from './downtime-watchdog.deps.js';
import type {
  WatchdogAuditAvailability,
  WatchdogBudgetEvidence,
  WatchdogCoordinationEntry,
  WatchdogCursorSnapshot,
  WatchdogDecisionRow,
  WatchdogErrorPause,
  WatchdogHostCpu,
  WatchdogLeaderLease,
  WatchdogOffer,
  WatchdogOfferKind,
  WatchdogPane,
  WatchdogProxyStatus,
  WatchdogSnapshot,
} from './downtime-watchdog.types.js';

// ── Collector options ────────────────────────────────────────────────

/** Options for one read-only snapshot collection (all optional). */
export interface WatchdogCollectOptions {
  /** Coordination directory (default: machine-wide `~/.herdr/downtime`). */
  coordinationDir?: string | null;
  /** Proxy base URL (default: the dispatcher's configured default). */
  proxyUrl?: string;
  /** Frozen evaluation instant (default: now; tests inject it). */
  now?: string;
  /** Extra worklog roots to inspect beside the coordinated ones. */
  roots?: readonly string[];
  /** Quiet-hour/night hold override (default false). */
  quietHours?: boolean;
  /** Cap on the decision-log excerpt returned (default 50). */
  decisionExcerptLimit?: number;
  /** Highest rotated coordination-log sibling probed (default: ceiling 20). */
  maxRotatedLogFiles?: number;
}

/** Default excerpt bound (the full window counts stay complete). */
export const WATCHDOG_DECISION_EXCERPT_LIMIT = 50;

/** Default proxy URL when none is passed (mirrors the dispatcher default). */
export const WATCHDOG_DEFAULT_PROXY_URL = DEFAULT_DOWNTIME_PROXY_URL;

// ── The read-only exec allow-list ────────────────────────────────────

/**
 * Subcommands the collector's `exec` seam is allowed to invoke. The watchdog
 * is strictly read-only: no `wl update`/claim/release write, no `herdr pane
 * close`, no git/worktree operation. `isReadOnlyWatchdogExecArgv` pins the
 * allow-list so a new exec call site must be added deliberately.
 */
export const WATCHDOG_READ_ONLY_EXEC_ALLOWLIST: readonly string[] = [
  'wl --worklog-dir <dir> show <id> --json',
  'wl --worklog-dir <dir> dep list <id> --json',
  'herdr pane list',
];

/** True when one exec argv is on the read-only allow-list. */
export function isReadOnlyWatchdogExecArgv(argv: readonly string[]): boolean {
  const [cmd, ...rest] = argv;
  if (cmd === 'herdr') return rest.length === 2 && rest[0] === 'pane' && rest[1] === 'list';
  if (cmd !== 'wl') return false;
  // Shape: ['wl', '--worklog-dir', <dir>, <verb...>]
  if (rest.length < 5 || rest[0] !== '--worklog-dir') return false;
  const verb = rest.slice(2);
  if (verb[0] === 'show') return verb.length === 3 && verb[2] === '--json' && verb[1].length > 0;
  if (verb[0] === 'dep') {
    return (
      verb.length === 4 &&
      verb[1] === 'list' &&
      verb[2].length > 0 &&
      verb[3] === '--json'
    );
  }
  return false;
}

/** Build a read-only `wl` argv targeting one worklog root. */
function wlReadArgv(root: string, args: readonly string[]): string[] {
  return ['wl', '--worklog-dir', join(root, '.worklog'), ...args];
}

// ── Pure parsers ─────────────────────────────────────────────────────

/** Parse a leader-lease JSON document (tolerant, fail-open). */
export function parseLeaderLease(raw: string | null): {
  leaderId: string;
  acquiredAt: string;
  ttlSeconds?: number;
} | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.leaderId !== 'string' || obj.leaderId.length === 0) return null;
  const acquiredAt = typeof obj.acquiredAt === 'string' ? obj.acquiredAt : '';
  const ttlSeconds =
    typeof obj.ttlSeconds === 'number' && Number.isFinite(obj.ttlSeconds) && obj.ttlSeconds > 0
      ? obj.ttlSeconds
      : undefined;
  return ttlSeconds === undefined
    ? { leaderId: obj.leaderId, acquiredAt }
    : { leaderId: obj.leaderId, acquiredAt, ttlSeconds };
}

/** Empty fair-share cursor state. */
function emptyCursor(): WatchdogCursorSnapshot {
  return { version: 2, roots: {}, history: [] };
}

/**
 * Parse the schema-v2 `downtime-round-robin-by-root.json` cursor file,
 * migrating the legacy v1 flat `{ root: ISO }` map on read. Missing/corrupt →
 * empty state (fail-open, mirrors the dispatcher's own cursor loader).
 */
export function parseCursorSnapshot(raw: string | null): WatchdogCursorSnapshot {
  if (raw === null) return emptyCursor();
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return emptyCursor();
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return emptyCursor();
  }
  const obj = parsed as Record<string, unknown>;
  const isIso = (value: unknown): value is string =>
    typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value));

  if (typeof obj.roots === 'object' && obj.roots !== null && !Array.isArray(obj.roots)) {
    const cursor = emptyCursor();
    for (const [root, record] of Object.entries(obj.roots as Record<string, unknown>)) {
      if (typeof record !== 'object' || record === null) continue;
      const lastServed = (record as Record<string, unknown>).lastServed;
      if (isIso(lastServed)) cursor.roots[root] = { lastServed };
    }
    if (Array.isArray(obj.history)) {
      for (const entry of obj.history) {
        if (typeof entry !== 'object' || entry === null) continue;
        const e = entry as Record<string, unknown>;
        if (typeof e.root === 'string' && e.root.length > 0 && isIso(e.at)) {
          cursor.history.push({ root: e.root, at: e.at });
        }
      }
    }
    return cursor;
  }

  // Legacy v1 flat map: `{ "<root>": "<ISO>" }`.
  const legacy = emptyCursor();
  for (const [root, value] of Object.entries(obj)) {
    if (root === 'version') continue;
    if (isIso(value)) legacy.roots[root] = { lastServed: value };
  }
  return legacy;
}

/** Parse one root's dispatch log (JSONL) for the last real dispatch + errors. */
export function parseDispatchLogText(raw: string | null): {
  lastDispatchAt: string | null;
  errorEntries: Array<{
    at: string;
    attempt?: number;
    message: string;
    error?: string;
  }>;
} {
  if (raw === null) return { lastDispatchAt: null, errorEntries: [] };
  let lastMs: number | null = null;
  let lastAt: string | null = null;
  const errorEntries: Array<{ at: string; attempt?: number; message: string; error?: string }> = [];
  for (const line of parseJsonlLines(raw)) {
    const e = line as Record<string, unknown>;
    if (
      typeof e.dispatchedAt === 'string' &&
      typeof e.itemId === 'string' &&
      e.entryType === undefined &&
      e.outcome !== 'spawn-failed'
    ) {
      const ms = Date.parse(e.dispatchedAt);
      if (!Number.isNaN(ms) && (lastMs === null || ms > lastMs)) {
        lastMs = ms;
        lastAt = e.dispatchedAt;
      }
      continue;
    }
    if (
      typeof e.at === 'string' &&
      typeof e.message === 'string' &&
      e.entryType === undefined &&
      e.dispatchedAt === undefined
    ) {
      const entry: { at: string; attempt?: number; message: string; error?: string } = {
        at: e.at,
        message: e.message,
      };
      if (typeof e.attempt === 'number' && Number.isFinite(e.attempt)) entry.attempt = e.attempt;
      if (typeof e.error === 'string') entry.error = e.error;
      errorEntries.push(entry);
    }
  }
  return { lastDispatchAt: lastAt, errorEntries };
}

/** Parse a code-freeze marker file into the tri-state status (ambiguous ⇒ frozen). */
export function parseCodeFreezeStatusText(raw: string | null): 'frozen' | 'not-frozen' | 'ambiguous' {
  if (raw === null) return 'not-frozen';
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return 'ambiguous';
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return 'ambiguous';
  const active = (parsed as Record<string, unknown>).active;
  if (active === true) return 'frozen';
  if (active === false) return 'not-frozen';
  return 'ambiguous';
}

/** Parse the host dispatch-budget ledger + config caps into evidence. */
export function parseBudgetEvidence(
  ledgerRaw: string | null,
  configRaw: string | null,
  observedAtMs: number,
): WatchdogBudgetEvidence | null {
  if (ledgerRaw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(ledgerRaw);
  } catch {
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
  const doc = parsed as Record<string, unknown>;
  if (!Array.isArray(doc.entries)) return null;

  const liveByKind: Record<string, number> = {};
  for (const kind of HOST_BUDGET_KINDS) liveByKind[kind] = 0;
  for (const rawEntry of doc.entries) {
    if (typeof rawEntry !== 'object' || rawEntry === null) continue;
    const entry = rawEntry as Record<string, unknown>;
    if (typeof entry.kind !== 'string' || !(HOST_BUDGET_KINDS as readonly string[]).includes(entry.kind)) {
      continue;
    }
    const heartbeatMs =
      typeof entry.heartbeatAt === 'string' ? Date.parse(entry.heartbeatAt) : Number.NaN;
    const startedMs = typeof entry.startedAt === 'string' ? Date.parse(entry.startedAt) : Number.NaN;
    const stampMs = !Number.isNaN(heartbeatMs) ? heartbeatMs : startedMs;
    if (Number.isNaN(stampMs)) continue;
    if (observedAtMs - stampMs > HOST_BUDGET_STALE_WINDOW_MS) continue;
    liveByKind[entry.kind] = (liveByKind[entry.kind] ?? 0) + 1;
  }

  let caps: Record<string, number> = { ...DEFAULT_HOST_BUDGET_CONFIG };
  if (configRaw !== null) {
    try {
      const configParsed = parseBudgetConfig(JSON.parse(configRaw));
      caps = { ...caps, ...configParsed.config };
    } catch {
      // corrupt budget.json → keep the documented defaults
    }
  }
  return { liveByKind, caps };
}

/** One parsed coordination entry coming from the shared coordination file. */
interface RawCoordEntry {
  instanceId: string;
  worklogRoot: string;
  directory: string;
  assignedAt: string;
  lastUpdated: string;
  offers: WatchdogOffer[];
  heldReason?: string;
}

/** Parse the shared coordination file (entries + leader block). */
export function parseCoordinationFile(raw: string | null): {
  entries: RawCoordEntry[];
  leaderRoot: string | null;
} {
  if (raw === null) return { entries: [], leaderRoot: null };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { entries: [], leaderRoot: null };
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { entries: [], leaderRoot: null };
  }
  const doc = parsed as Record<string, unknown>;
  const entries: RawCoordEntry[] = [];
  const rawEntries = Array.isArray(doc.entries) ? doc.entries : [];
  for (const candidate of rawEntries) {
    if (typeof candidate !== 'object' || candidate === null) continue;
    const e = candidate as Record<string, unknown>;
    if (typeof e.instanceId !== 'string' || e.instanceId.length === 0) continue;
    const worklogRoot =
      typeof e.worklogRoot === 'string' && e.worklogRoot.length > 0
        ? e.worklogRoot
        : typeof e.directory === 'string'
          ? e.directory
          : '';
    const directory = typeof e.directory === 'string' ? e.directory : worklogRoot;
    const offers: WatchdogOffer[] = [];
    if (Array.isArray(e.offers)) {
      for (const rawOffer of e.offers) {
        if (typeof rawOffer !== 'object' || rawOffer === null) continue;
        const o = rawOffer as Record<string, unknown>;
        const kind = o.kind;
        if (kind !== 'implement' && kind !== 'audit' && kind !== 'prep') continue;
        if (typeof o.workItemId !== 'string' || o.workItemId.length === 0) continue;
        offers.push({ kind: kind as WatchdogOfferKind, workItemId: o.workItemId });
      }
    } else if (typeof e.workItemId === 'string' && e.workItemId.length > 0) {
      // Legacy v1 entry: one offer, no explicit bucket — treat as implement.
      offers.push({ kind: 'implement', workItemId: e.workItemId });
    }
    const entry: RawCoordEntry = {
      instanceId: e.instanceId,
      worklogRoot,
      directory,
      assignedAt: typeof e.assignedAt === 'string' ? e.assignedAt : '',
      lastUpdated: typeof e.lastUpdated === 'string' ? e.lastUpdated : '',
      offers,
    };
    if (typeof e.heldReason === 'string' && e.heldReason.length > 0) {
      entry.heldReason = e.heldReason;
    }
    entries.push(entry);
  }
  let leaderRoot: string | null = null;
  if (typeof doc.leader === 'object' && doc.leader !== null) {
    const leader = doc.leader as Record<string, unknown>;
    if (typeof leader.worklogRoot === 'string' && leader.worklogRoot.length > 0) {
      leaderRoot = leader.worklogRoot;
    }
  }
  return { entries, leaderRoot };
}

/** Parse decision rows out of raw coordination-log JSONL lines. */
export function parseDecisionRows(raw: string | null): Array<{
  row: WatchdogDecisionRow;
  instanceId: string | null;
}> {
  if (raw === null) return [];
  const out: Array<{ row: WatchdogDecisionRow; instanceId: string | null }> = [];
  for (const line of parseJsonlLines(raw)) {
    const e = line as Record<string, unknown>;
    if (e.kind !== 'decision') continue;
    if (typeof e.at !== 'string' || Number.isNaN(Date.parse(e.at))) continue;
    const dispatchingRoot =
      typeof e.dispatchingRoot === 'string' && e.dispatchingRoot.length > 0
        ? e.dispatchingRoot
        : undefined;
    let outcome: 'dispatched' | 'no-dispatch';
    if (e.outcome === 'dispatched') {
      outcome = 'dispatched';
    } else if (e.outcome === 'no-dispatch') {
      outcome = 'no-dispatch';
    } else if (typeof e.outcome === 'string' && e.outcome.length > 0) {
      continue; // applied/warning rows are not decision outcomes
    } else {
      outcome = dispatchingRoot !== undefined ? 'dispatched' : 'no-dispatch';
    }
    // A dispatched row without a dispatchingRoot is malformed — never fabricate.
    if (outcome === 'dispatched' && dispatchingRoot === undefined) continue;
    const row: WatchdogDecisionRow = {
      at: e.at,
      outcome,
      selectedRoot: typeof e.selectedRoot === 'string' ? e.selectedRoot : null,
      reason: typeof e.reason === 'string' && e.reason.length > 0 ? e.reason : 'unknown',
    };
    if (dispatchingRoot !== undefined) row.dispatchingRoot = dispatchingRoot;
    if (typeof e.itemId === 'string' && e.itemId.length > 0) row.itemId = e.itemId;
    out.push({
      row,
      instanceId: typeof e.instanceId === 'string' && e.instanceId.length > 0 ? e.instanceId : null,
    });
  }
  return out;
}

/** Terminal worklog statuses — a blocker edge in one of these is not live. */
const TERMINAL_BLOCKER_STATUSES = new Set(['completed', 'closed', 'deleted', 'cancelled']);

/**
 * Derive the watchdog's per-offer gate hold from an offered item's re-read
 * (`wl show` + `wl dep list`): returns the FIRST holding gate token, or null
 * when the offer is admissible. Gate vocabulary mirrors the dispatcher's
 * decision-log tokens (`producer-review`, `dependency-blocked`, …).
 */
export function deriveOfferGateHold(
  item: DowntimeItemInfo,
  blockers: readonly DepListBlockerEdge[],
  nowMs: number,
): { workItemId: string; reason: string; detail?: string } | null {
  if (typeof item.deletedBy === 'string' && item.deletedBy.length > 0) {
    return { workItemId: item.id, reason: 'not-open', detail: `deleted by ${item.deletedBy}` };
  }
  if (typeof item.status === 'string' && item.status.length > 0 && item.status !== 'open') {
    return { workItemId: item.id, reason: 'not-open', detail: `status ${item.status}` };
  }
  if (item.needsProducerReview === true) {
    return { workItemId: item.id, reason: 'producer-review' };
  }
  if (typeof item.assignee === 'string' && item.assignee.length > 0) {
    return { workItemId: item.id, reason: 'scheduling-hold', detail: item.assignee };
  }
  if (typeof item.startOn === 'string' && item.startOn.length > 0) {
    const startMs = Date.parse(item.startOn);
    if (!Number.isNaN(startMs) && startMs > nowMs) {
      return { workItemId: item.id, reason: 'not-started', detail: item.startOn };
    }
  }
  const liveBlocker = blockers.find(
    (blocker) => !TERMINAL_BLOCKER_STATUSES.has(blocker.status),
  );
  if (liveBlocker !== undefined) {
    return {
      workItemId: item.id,
      reason: 'dependency-blocked',
      detail: `${liveBlocker.id} (status ${liveBlocker.status})`,
    };
  }
  return null;
}

// ── Internal read helpers ────────────────────────────────────────────

/** Parse a JSON HTTP body without throwing. */
function parseJsonBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Read the proxy status through the boundary; failure → unavailable shape. */
async function collectProxyStatus(
  deps: WatchdogDeps,
  proxyBase: string,
): Promise<WatchdogProxyStatus> {
  const unavailable: WatchdogProxyStatus = {
    llamaServerRunning: false,
    availableSlots: 0,
    totalSlots: 0,
    capacityHint: 'busy',
    idleAgeSeconds: 0,
  };
  let response: WatchdogHttpResponse;
  try {
    response = await deps.httpGet(`${proxyBase}${DOWNTIME_STATUS_PATH}`);
  } catch {
    return unavailable;
  }
  if (!response.ok || response.status < 200 || response.status > 299) return unavailable;
  const status = parseLlamaStatus(parseJsonBody(response.body));
  if (status === null) return unavailable;
  const availableSlots = Math.max(0, status.available_slots);
  const totalSlots = Math.max(0, status.total_slots);
  const hint = status.capacity_hint;
  const capacityHint: 'idle' | 'busy' =
    hint === 'idle' ? 'idle' : hint === 'prefill_bound' || hint === 'saturated' ? 'busy' : availableSlots > 0 ? 'idle' : 'busy';
  const idleAgeSeconds =
    typeof status.local_idle_seconds === 'number' && Number.isFinite(status.local_idle_seconds)
      ? Math.max(0, status.local_idle_seconds)
      : 0;
  return {
    llamaServerRunning: status.llama_server_running,
    availableSlots,
    totalSlots,
    capacityHint,
    idleAgeSeconds,
  };
}

/**
 * Read audit availability through the boundary using the dispatcher's own
 * pinned audit-availability client (single-sourced endpoint path, timeout and
 * fail-closed parse). Unusable → null (absent evidence, never fabricated).
 */
async function collectAuditAvailability(
  deps: WatchdogDeps,
  proxyBase: string,
): Promise<WatchdogAuditAvailability | null> {
  const client = createAuditAvailabilityClient(
    proxyBase,
    async (url: string) => {
      const response = await deps.httpGet(url);
      return {
        ok: response.ok,
        status: response.status,
        async json(): Promise<unknown> {
          return JSON.parse(response.body);
        },
      };
    },
    15_000,
  );
  let outcome;
  try {
    outcome = await client();
  } catch {
    return null;
  }
  if (outcome.status !== 'ok') return null;
  const availability = outcome.availability;
  const evidence: WatchdogAuditAvailability = {
    available: availability.available,
    cap: availability.cap,
    live: availability.live,
  };
  if (availability.reason !== undefined) evidence.reason = availability.reason;
  return evidence;
}

/** Read `herdr pane list` through the boundary; failure → empty list. */
async function collectPanes(deps: WatchdogDeps): Promise<WatchdogPane[]> {
  let result: WatchdogExecResult;
  try {
    result = await deps.exec(['herdr', 'pane', 'list']);
  } catch {
    return [];
  }
  if (!result.ok) return [];
  const records = parseHerdrPaneListOutput(result.stdout);
  if (records === null) return [];
  return records.map((record) => ({
    paneId: record.paneId,
    label: record.label ?? '',
    kind: isDowntimePaneLabel(record.label) ? 'downtime' : 'operator',
    alive: isPaneAgentLive(record),
  }));
}

/** Read the host CPU sample (`/proc/loadavg` ÷ `/proc/cpuinfo` cores). */
async function collectHostCpu(deps: WatchdogDeps): Promise<WatchdogHostCpu | null> {
  let loadRaw: string | null = null;
  let cpuInfoRaw: string | null = null;
  try {
    loadRaw = await deps.readState('/proc/loadavg');
    cpuInfoRaw = await deps.readState('/proc/cpuinfo');
  } catch {
    return null;
  }
  if (loadRaw === null || cpuInfoRaw === null) return null;
  const load1 = parseLoadAvgLoad1(loadRaw);
  if (load1 === null) return null;
  const cores = cpuInfoRaw
    .split('\n')
    .filter((line) => /^processor\s*:/.test(line.trim())).length;
  if (cores < 1) return null;
  return { load1, cores, percent: loadPerCorePercent(load1, cores) };
}

/**
 * Read one root's rotated coordination log through the boundary: numbered
 * siblings `.1`…`.<max>` (probed contiguously, newest suffix `.1`) in
 * chronological order, then the current file.
 */
async function readRotatedCoordinationLog(
  deps: WatchdogDeps,
  root: string,
  maxRotated: number,
): Promise<string | null> {
  const base = join(root, '.worklog', COORDINATION_LOG_FILE);
  const siblings: Array<{ index: number; raw: string }> = [];
  for (let index = 1; index <= maxRotated; index += 1) {
    let raw: string | null;
    try {
      raw = await deps.readState(`${base}.${index}`);
    } catch {
      break;
    }
    if (raw === null) break;
    siblings.push({ index, raw });
  }
  const parts: string[] = [];
  // Chronological order: oldest rotated sibling (highest index) first.
  siblings.sort((a, b) => b.index - a.index);
  for (const sibling of siblings) parts.push(sibling.raw);
  let current: string | null = null;
  try {
    current = await deps.readState(base);
  } catch {
    current = null;
  }
  if (current !== null) parts.push(current);
  return parts.length > 0 ? parts.join('\n') : null;
}

/** Aggregate the per-root manual-disable / code-freeze holds. */
function aggregateCodeFreeze(statuses: readonly ('frozen' | 'not-frozen' | 'ambiguous')[]): {
  codeFreeze: 'frozen' | 'not-frozen' | 'ambiguous';
} {
  if (statuses.includes('frozen')) return { codeFreeze: 'frozen' };
  if (statuses.includes('ambiguous')) return { codeFreeze: 'ambiguous' };
  return { codeFreeze: 'not-frozen' };
}

// ── The collector ────────────────────────────────────────────────────

/**
 * Collect one complete read-only watchdog snapshot through the injected
 * `WatchdogDeps` boundary. Every external read is fail-open (a missing or
 * unreadable source becomes absent/empty evidence, never a throw), and the
 * mutation seam (`writeCursor`) is never called.
 */
export async function collectWatchdogSnapshot(
  deps: WatchdogDeps,
  options: WatchdogCollectOptions = {},
): Promise<WatchdogSnapshot> {
  const observedAt = options.now ?? new Date().toISOString();
  const nowMs = Date.parse(observedAt);
  const effectiveNowMs = Number.isNaN(nowMs) ? 0 : nowMs;
  const coordinationDir =
    options.coordinationDir !== undefined
      ? options.coordinationDir
      : getMachineCoordinationDir();
  const proxyBase = (options.proxyUrl ?? WATCHDOG_DEFAULT_PROXY_URL).replace(/\/+$/, '');
  const maxRotated = Math.max(
    0,
    Math.min(
      options.maxRotatedLogFiles ?? COORDINATION_LOG_MAX_ROTATED_FILES_CEILING,
      COORDINATION_LOG_MAX_ROTATED_FILES_CEILING,
    ),
  );
  const excerptLimit = Math.max(1, options.decisionExcerptLimit ?? WATCHDOG_DECISION_EXCERPT_LIMIT);

  // ── Coordination directory reads ────────────────────────────────────
  const readCoordFile = async (name: string): Promise<string | null> => {
    if (coordinationDir === null || coordinationDir === '') return null;
    try {
      return await deps.readState(join(coordinationDir, name));
    } catch {
      return null;
    }
  };

  const [coordRaw, leaseRaw, cursorRaw, budgetRaw, budgetCfgRaw] = await Promise.all([
    readCoordFile(COORDINATION_FILE),
    readCoordFile(LEADER_LEASE_FILE),
    readCoordFile(ROUND_ROBIN_BY_ROOT_FILE_NAME),
    readCoordFile(DISPATCH_BUDGET_FILE),
    readCoordFile(HOST_BUDGET_CONFIG_FILE),
  ]);

  const { entries: rawCoordEntries, leaderRoot: coordLeaderRoot } = parseCoordinationFile(coordRaw);
  const parsedLease = parseLeaderLease(leaseRaw);
  const cursorFile = parseCursorSnapshot(cursorRaw);
  const budget = parseBudgetEvidence(budgetRaw, budgetCfgRaw, effectiveNowMs);

  // ── Roots to inspect ────────────────────────────────────────────────
  const rootSet = new Set<string>();
  for (const entry of rawCoordEntries) {
    if (entry.worklogRoot.length > 0) rootSet.add(entry.worklogRoot);
  }
  for (const root of Object.keys(cursorFile.roots)) rootSet.add(root);
  for (const charge of cursorFile.history) rootSet.add(charge.root);
  for (const root of options.roots ?? []) {
    if (root.length > 0) rootSet.add(root);
  }
  if (coordLeaderRoot !== null) rootSet.add(coordLeaderRoot);
  const entryRootByInstance = new Map<string, string>();
  for (const entry of rawCoordEntries) {
    if (entry.worklogRoot.length > 0) entryRootByInstance.set(entry.instanceId, entry.worklogRoot);
  }
  let leaseRoot = '';
  if (parsedLease !== null) {
    leaseRoot = entryRootByInstance.get(parsedLease.leaderId) ?? coordLeaderRoot ?? '';
    if (leaseRoot.length > 0) rootSet.add(leaseRoot);
  }
  const roots = [...rootSet];

  // ── Per-root reads (dispatch + coordination logs, markers) ──────────
  const lastDispatchByRoot: Record<string, string> = {};
  const allErrorEntries: Array<{ at: string; attempt?: number; message: string }> = [];
  const allDecisionRows: Array<{ row: WatchdogDecisionRow; root: string; instanceId: string | null }> = [];
  const decisionRowsByRoot = new Map<string, WatchdogDecisionRow[]>();
  const checkinInstances = new Set<string>();
  const codeFreezeStatuses: Array<'frozen' | 'not-frozen' | 'ambiguous'> = [];
  let manualDisable = false;

  const readStateSafe = async (path: string): Promise<string | null> => {
    try {
      return await deps.readState(path);
    } catch {
      return null;
    }
  };

  for (const root of roots) {
    const dispatchRaw = await readStateSafe(join(root, '.worklog', DOWNTIME_LOG_FILE));
    const dispatchParsed = parseDispatchLogText(dispatchRaw);
    if (dispatchParsed.lastDispatchAt !== null) {
      lastDispatchByRoot[root] = dispatchParsed.lastDispatchAt;
    }
    for (const errorEntry of dispatchParsed.errorEntries) {
      allErrorEntries.push(errorEntry);
    }

    const coordLogRaw = await readRotatedCoordinationLog(deps, root, maxRotated);
    const rootDecisionRows: WatchdogDecisionRow[] = [];
    if (coordLogRaw !== null) {
      for (const line of parseJsonlLines(coordLogRaw)) {
        const e = line as Record<string, unknown>;
        if (
          e.operation === 'checkin' &&
          typeof e.instanceId === 'string' &&
          e.instanceId.length > 0 &&
          typeof e.at === 'string' &&
          !Number.isNaN(Date.parse(e.at)) &&
          effectiveNowMs - Date.parse(e.at) <= DEFAULT_COORDINATION_STALE_WINDOW_MS
        ) {
          checkinInstances.add(e.instanceId);
        }
      }
      for (const parsedRow of parseDecisionRows(coordLogRaw)) {
        rootDecisionRows.push(parsedRow.row);
        allDecisionRows.push({ row: parsedRow.row, root, instanceId: parsedRow.instanceId });
      }
    }
    decisionRowsByRoot.set(root, rootDecisionRows);

    const codeFreezeRaw = await readStateSafe(
      join(root, '.worklog', CODE_FREEZE_MARKER_FILENAME),
    );
    codeFreezeStatuses.push(parseCodeFreezeStatusText(codeFreezeRaw));
    if (!manualDisable) {
      const marker = await readStateSafe(join(root, DOWNTIME_DISABLE_MARKER_FILE));
      if (marker !== null) manualDisable = true;
    }
  }

  // Instances checking in: fresh coordination entries + recent check-in rows.
  const liveInstances = new Set<string>(checkinInstances);
  for (const entry of rawCoordEntries) {
    const updatedMs = Date.parse(entry.lastUpdated);
    if (
      !Number.isNaN(updatedMs) &&
      effectiveNowMs - updatedMs <= DEFAULT_COORDINATION_STALE_WINDOW_MS
    ) {
      liveInstances.add(entry.instanceId);
    }
  }

  // ── Leader root: match lease leaderId to the newest instanceId row ──
  let leaderRoot: string | null = null;
  if (parsedLease !== null) {
    let newestMs = -Infinity;
    for (const candidate of allDecisionRows) {
      if (candidate.instanceId !== parsedLease.leaderId) continue;
      const ms = Date.parse(candidate.row.at);
      if (Number.isNaN(ms)) continue;
      if (ms > newestMs) {
        newestMs = ms;
        leaderRoot = candidate.root;
      }
    }
  }
  if (leaderRoot === null && leaseRoot.length > 0) leaderRoot = leaseRoot;

  // Decision history of the leader's root (fallback: merged rows of all roots).
  let windowRows: WatchdogDecisionRow[];
  if (leaderRoot !== null && decisionRowsByRoot.has(leaderRoot)) {
    windowRows = [...(decisionRowsByRoot.get(leaderRoot) ?? [])];
  } else {
    windowRows = allDecisionRows
      .map((candidate) => candidate.row)
      .sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  if (leaderRoot !== null && decisionRowsByRoot.has(leaderRoot)) {
    windowRows.sort((a, b) => Date.parse(a.at) - Date.parse(b.at));
  }
  const decisionRowCounts: Record<string, number> = {};
  for (const row of windowRows) {
    decisionRowCounts[row.reason] = (decisionRowCounts[row.reason] ?? 0) + 1;
  }
  const decisionLogExcerpt = windowRows.slice(Math.max(0, windowRows.length - excerptLimit));

  // ── Offered-item re-reads (wl show / wl dep list) ───────────────────
  let wlErrorCount = allErrorEntries.length;
  for (const row of windowRows) {
    if (row.reason === 'wl-error') wlErrorCount += 1;
  }

  const coordinationEntries: WatchdogCoordinationEntry[] = [];
  for (const rawEntry of rawCoordEntries) {
    const gateHolds: WatchdogCoordinationEntry['gateHolds'] = [];
    const seenOfferIds = new Set<string>();
    for (const offer of rawEntry.offers) {
      if (seenOfferIds.has(offer.workItemId)) continue;
      seenOfferIds.add(offer.workItemId);
      let showResult: WatchdogExecResult | null;
      try {
        showResult = await deps.exec(
          wlReadArgv(rawEntry.worklogRoot, ['show', offer.workItemId, '--json']),
          rawEntry.worklogRoot,
        );
      } catch {
        showResult = null;
      }
      if (showResult === null || !showResult.ok) {
        wlErrorCount += 1;
        gateHolds.push({ workItemId: offer.workItemId, reason: 'wl-error', detail: 'wl show failed' });
        continue;
      }
      const item = parseShowItemOutput(showResult.stdout);
      if (item === null) {
        wlErrorCount += 1;
        gateHolds.push({
          workItemId: offer.workItemId,
          reason: 'wl-error',
          detail: 'wl show output unparseable',
        });
        continue;
      }
      let depResult: WatchdogExecResult | null;
      try {
        depResult = await deps.exec(
          wlReadArgv(rawEntry.worklogRoot, ['dep', 'list', offer.workItemId, '--json']),
          rawEntry.worklogRoot,
        );
      } catch {
        depResult = null;
      }
      const blockers =
        depResult !== null && depResult.ok
          ? parseDepListBlockersOutput(depResult.stdout)
          : null;
      if (blockers === null) {
        wlErrorCount += 1;
        gateHolds.push({
          workItemId: offer.workItemId,
          reason: 'wl-error',
          detail: 'wl dep list failed',
        });
        continue;
      }
      const hold = deriveOfferGateHold(item, blockers, effectiveNowMs);
      if (hold !== null) gateHolds.push(hold);
    }
    const entry: WatchdogCoordinationEntry = {
      instanceId: rawEntry.instanceId,
      worklogRoot: rawEntry.worklogRoot,
      directory: rawEntry.directory,
      assignedAt: rawEntry.assignedAt,
      lastUpdated: rawEntry.lastUpdated,
      offers: rawEntry.offers,
      gateHolds,
    };
    if (rawEntry.heldReason !== undefined) entry.heldReason = rawEntry.heldReason;
    coordinationEntries.push(entry);
  }

  // ── External reads: panes, proxy, audit availability, host CPU ──────
  const [panes, proxyStatus, auditAvailability, hostCpu] = await Promise.all([
    collectPanes(deps),
    collectProxyStatus(deps, proxyBase),
    collectAuditAvailability(deps, proxyBase),
    collectHostCpu(deps),
  ]);

  // ── Error-pause evidence (latest three-strike / pausing entry) ──────
  let errorPause: WatchdogErrorPause | null = null;
  let newestErrorMs = -Infinity;
  for (const entry of allErrorEntries) {
    const isPause =
      (entry.attempt !== undefined && entry.attempt >= DOWNTIME_ERROR_STRIKE_LIMIT) ||
      entry.message.includes('pausing dispatch');
    if (!isPause) continue;
    const ms = Date.parse(entry.at);
    if (Number.isNaN(ms)) continue;
    if (ms > newestErrorMs) {
      newestErrorMs = ms;
      errorPause = { at: entry.at, message: entry.message };
      if (entry.attempt !== undefined) errorPause.attempt = entry.attempt;
    }
  }

  // ── Leader lease snapshot ───────────────────────────────────────────
  let leaderLease: WatchdogLeaderLease | null = null;
  if (parsedLease !== null) {
    leaderLease = {
      leaderId: parsedLease.leaderId,
      root: leaseRoot,
      updatedAt: parsedLease.acquiredAt,
    };
    if (parsedLease.ttlSeconds !== undefined) {
      leaderLease.ttlSeconds = parsedLease.ttlSeconds;
      const acquiredMs = Date.parse(parsedLease.acquiredAt);
      if (!Number.isNaN(acquiredMs)) {
        leaderLease.expiresAt = new Date(acquiredMs + parsedLease.ttlSeconds * 1000).toISOString();
      }
    }
  }

  // ── Holds aggregation ───────────────────────────────────────────────
  const { codeFreeze } = aggregateCodeFreeze(codeFreezeStatuses);

  // ── Implement cap from the host budget ledger ───────────────────────
  const liveImplement = budget?.liveByKind.implement ?? 0;
  const implementCapValue = budget?.caps.implement ?? 0;

  const snapshot: WatchdogSnapshot = {
    name: 'live-snapshot',
    description: 'One read-only watchdog snapshot collected through the injected boundary.',
    observedAt,
    leaderLease,
    instancesCheckingIn: [...liveInstances],
    coordinationEntries,
    cursorFile,
    proxyStatus,
    panes,
    implementCap: { cap: implementCapValue, inFlight: liveImplement },
    decisionLogExcerpt,
    decisionRowCounts,
    lastDispatchByRoot,
    holds: {
      codeFreeze,
      manualDisable,
      quietHours: options.quietHours ?? false,
    },
    auditAvailability,
    budget,
    errorPause,
    wlErrorCount,
    hostCpu,
    roots,
  };
  return snapshot;
}
