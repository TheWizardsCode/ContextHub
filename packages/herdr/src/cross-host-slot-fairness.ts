/**
 * packages/herdr/src/cross-host-slot-fairness.ts — off-log cross-host slot
 * fairness measurement (WL-0MWNYIL3Y0093GY0, child WL-0MWO36PZ800887BI).
 *
 * ## Why this module exists
 *
 * Slot arbitration is keyed to the SESSION, not the HOST, and no dispatch or
 * accounting path consumes host identity (see `docs/dev/cross-host-slot-fairness.md`).
 * Before any fairness change can be justified — or its absence verified — the
 * distribution of the shared local slots must be measurable from the evidence
 * that already exists: the llama-proxy's structured log, whose `status_request`
 * and `audit_lease_*` events carry `client_ip` (LP-0MSKV3IEQ004ZV88).
 *
 * This module is the PURE reduction behind that measurement. It is deliberately
 * a leaf:
 *
 *  - it reads a proxy log TEXT (a raw `proxy.log` or an `/logs/tail` SSE
 *    `initial` payload) and never touches the network, the filesystem, the
 *    coordination dir or the dispatch loop;
 *  - it is **hot-path free by construction**: nothing in the dispatcher imports
 *    it, so it can never add a `wl` spawn, a poll or a lock to a tick (parent
 *    constraint "Hot-path budget");
 *  - every reduction is **total and fail-open**: a malformed line, a missing
 *    field or an empty input yields zeroed figures, never a throw.
 *
 * The CLI `scripts/cross-host-slot-fairness-report.ts` is the only caller, so
 * the measurement runs off-log exactly as the parent item requires.
 *
 * ## What the proxy log can and cannot attribute to a host
 *
 *  - `status_request` — carries `client_ip` (the POLLER) and the GLOBAL
 *    `local_owner_session_id`. It measures participation and observed free
 *    capacity per host, but the owner session it reports is global.
 *  - `audit_lease_acquired` / `_refused` / `_reclaimed` — carry `client_ip` on
 *    BOTH sides, so the audit slot (the one genuinely cross-machine serialised
 *    resource) is attributable per host.
 *  - `local_dispatch_outcome` — carries `session` only. A host is assigned only
 *    when the same session appears on an event that also carries `client_ip`;
 *    otherwise the dispatch is counted globally and its session is reported as
 *    unattributed. That gap is itself the mechanism-(d) finding: general local
 *    leases have no host identity.
 *
 * See {@link CrossHostFairnessReport} for the shape and
 * `formatCrossHostFairnessTable` for the human table.
 */

// ── Parsing ───────────────────────────────────────────────────────────

/** One parsed proxy log line. */
export interface ProxyLogLine {
  /** Epoch ms parsed from the leading timestamp, or `null` when absent. */
  timestampMs: number | null;
  /** The event name (the token after ` - LEVEL - `), or `null`. */
  event: string | null;
  /** Every `key=value` field on the line (values are the raw tokens). */
  fields: Record<string, string>;
}

/**
 * The proxy's log line prefix:
 * `2026-11-30 14:46:35,129 - INFO - status_request …`.
 *
 * The event token is captured so a line without one is still usable for its
 * timestamp. The timestamp is parsed without `Date.parse` ambiguity by
 * assembling an ISO-8601 string (the log is always `YYYY-MM-DD HH:MM:SS,mmm`).
 */
const LOG_PREFIX = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}),(\d{3}) - [A-Z]+ - ([\w.-]+)/;
const FIELD = /(\w+)=(\S+)/g;

/**
 * Parse one log line. Returns `null` for a blank line, an SSE framing line
 * (`data:`/`: keepalive`), or a line with no recognisable prefix — the caller
 * skips it. Never throws.
 */
export function parseProxyLogLine(line: string): ProxyLogLine | null {
  if (typeof line !== 'string' || line.length === 0) return null;
  const m = LOG_PREFIX.exec(line);
  if (m === null) return null;
  const [, y, mo, d, h, mi, s, ms, event] = m;
  const timestampMs = Date.UTC(
    Number(y),
    Number(mo) - 1,
    Number(d),
    Number(h),
    Number(mi),
    Number(s),
    Number(ms),
  );
  const fields: Record<string, string> = {};
  FIELD.lastIndex = 0;
  let f: RegExpExecArray | null;
  while ((f = FIELD.exec(line)) !== null) {
    fields[f[1]] = f[2];
  }
  return {
    timestampMs: Number.isFinite(timestampMs) ? timestampMs : null,
    event,
    fields,
  };
}

/**
 * Extract the text from an `/logs/tail` SSE payload when present.
 *
 * `GET /logs/tail` streams `data: {"initial": "<lines>"}` followed by
 * `data: {"line": …}` events; the CLI captures the `initial` payload so a live
 * window can be measured without shelling onto the proxy host. A plain
 * `proxy.log` file (no SSE framing) is returned unchanged, so the same reducer
 * serves both sources. Never throws.
 */
export function unwrapProxyLogPayload(text: string): string {
  if (typeof text !== 'string') return '';
  const trimmed = text.trimStart();
  if (!trimmed.startsWith('data:')) return text;
  const parts: string[] = [];
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('data:')) continue;
    const body = line.slice('data:'.length).trim();
    if (body.length === 0) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    if (typeof parsed !== 'object' || parsed === null) continue;
    const record = parsed as Record<string, unknown>;
    if (typeof record.initial === 'string') parts.push(record.initial);
    if (typeof record.line === 'string') parts.push(record.line);
  }
  if (parts.length === 0) return text;
  return parts.join('\n');
}

/** Parse a whole log text (unwrapping an SSE payload first). Never throws. */
export function parseProxyLogText(text: string): ProxyLogLine[] {
  const plain = unwrapProxyLogPayload(text);
  const out: ProxyLogLine[] = [];
  for (const line of plain.split('\n')) {
    const parsed = parseProxyLogLine(line);
    if (parsed !== null) out.push(parsed);
  }
  return out;
}

// ── Reduction shapes ──────────────────────────────────────────────────

/** One host's participation and audited-slot share. */
export interface HostSlotStats {
  /** The `client_ip` the proxy saw for this host. */
  host: string;
  /** `status_request` polls from this host. */
  statusPolls: number;
  /** `statusPolls / totalStatusPolls` (0 when no polls). */
  pollShare: number;
  /** Polls whose `available_slots` was a number ≥ 1. */
  pollsObservingFreeSlot: number;
  /** Polls whose `available_slots` was exactly 0. */
  pollsObservingNoFreeSlot: number;
  /**
   * `pollsObservingFreeSlot / statusPolls`, or `null` when the host never
   * reported a usable `available_slots` (unknown, never a fabricated 0).
   */
  observedFreeSlotFraction: number | null;
  /** `audit_lease_acquired` events from this host. */
  auditLeaseAcquisitions: number;
  /** `audit_lease_refused` events from this host. */
  auditLeaseRefusals: number;
  /** `audit_lease_reclaimed` events from this host. */
  auditLeaseReclaimed: number;
  /** Union of this host's audit-lease intervals, clipped to the window. */
  auditSlotSeconds: number;
  /** `auditSlotSeconds / total audit slot-seconds` (0 when none). */
  auditSlotShare: number;
  /** Local dispatch outcomes for sessions attributable to this host. */
  dispatchOutcomes: Record<string, number>;
  /** `local_accepted` outcomes for sessions attributable to this host. */
  localAcceptedDispatches: number;
}

/** One session's share of the GLOBAL local-slot ownership timeline. */
export interface OwnerSlotShare {
  session: string | null;
  seconds: number;
  share: number;
}

/**
 * One dispatcher record that can contribute a session→hostId link
 * (WL-0MX3LR5JE002Z4PS). Structurally the subset of the rolling dispatch log
 * (`downtime-log-entries.ts`) the join needs: a dispatch marker/enrichment
 * carries `hostId` + `paneId`, a `route-outcome` entry carries `sessionId` +
 * `paneId`, and a record carrying `sessionId` + `hostId` directly is used as-is.
 * Every field is `unknown` so a malformed record is ignored rather than trusted.
 */
export interface DispatchHostRecord {
  hostId?: unknown;
  paneId?: unknown;
  sessionId?: unknown;
}

/** Per-hostId local-slot usage, joined from the dispatcher's own records. */
export interface LocalHostSlotStats {
  /** Stable dispatcher host id (`host-identity.ts`). */
  hostId: string;
  /** Seconds this host's sessions owned the global local slots in the window. */
  localSlotSeconds: number;
  /** `localSlotSeconds / total owned local-slot seconds` (0 when none). */
  localSlotShare: number;
  /** Distinct owner sessions attributed to this host. */
  ownerSessions: number;
  /** `local_dispatch_outcome` counts for this host's sessions. */
  dispatchOutcomes: Record<string, number>;
  /** `local_accepted` outcomes for this host's sessions. */
  localAcceptedDispatches: number;
}

/** The complete cross-host fairness measurement for one log window. */
export interface CrossHostFairnessReport {
  /** Earliest parsed timestamp in the window (epoch ms), or `null`. */
  windowStartMs: number | null;
  /** Latest parsed timestamp in the window (epoch ms), or `null`. */
  windowEndMs: number | null;
  /** Window length in seconds (0 when fewer than two timestamps). */
  windowSeconds: number;
  /** Total `status_request` polls observed. */
  totalStatusPolls: number;
  /** Per-host stats, ordered by poll count descending. */
  hosts: HostSlotStats[];
  /** Sum of every host's audit-lease seconds. */
  totalAuditSlotSeconds: number;
  /**
   * Seconds the GLOBAL local slots carried an owner session (the owner field
   * is singular in the log, so this is aggregate local-slot occupancy).
   */
  ownedSlotSeconds: number;
  /** Seconds those local slots reported no owner. */
  idleSlotSeconds: number;
  /** `ownedSlotSeconds / windowSeconds` (0 when the window is empty). */
  ownedSlotShare: number;
  /** The largest owner-session shares of the local-slot timeline. */
  topOwnerShares: OwnerSlotShare[];
  /** Global `local_dispatch_outcome` counts by outcome. */
  dispatchOutcomes: Record<string, number>;
  /** Sessions that dispatched locally but had no host attribution. */
  unattributedSessions: string[];
  /**
   * Local-slot-seconds by dispatcher `hostId` (WL-0MX3LR5JE002Z4PS AC4): the
   * JOIN product. A session's ownership seconds come from the proxy's
   * `local_owner_session_id` timeline; its host comes from the dispatcher's
   * `session → hostId` map. Empty when no map was supplied, in which case every
   * owned second is reported as unattributed (honest, never silently dropped).
   */
  localSlotAttribution: LocalHostSlotStats[];
  /** Owned local-slot seconds attributable to a host. */
  attributedLocalSlotSeconds: number;
  /** Owned local-slot seconds whose session has no `hostId` (never dropped). */
  unattributedLocalSlotSeconds: number;
  /** Owner sessions that could not be attributed to a host (sorted). */
  unattributedLocalSlotSessions: string[];
}

/** Options for {@link reduceCrossHostSlotFairness}. */
export interface CrossHostFairnessOptions {
  /** How many owner-session shares to report (default 10). */
  topOwners?: number;
  /**
   * The dispatcher's `sessionId → hostId` map (WL-0MX3LR5JE002Z4PS AC4). Build
   * it with {@link buildSessionHostMap} from the rolling dispatch log. Absent
   * on a proxy-only measurement, where every owned second is unattributed.
   */
  hostOfSession?: ReadonlyMap<string, string> | Record<string, string>;
}

/**
 * Build the `sessionId → hostId` join map from parsed rolling-dispatch-log
 * records (WL-0MX3LR5JE002Z4PS AC4). Pure and total:
 *
 *  1. A record carrying BOTH `hostId` and `sessionId` links them directly.
 *  2. A record carrying BOTH `hostId` and `paneId` (the dispatch marker and its
 *     post-spawn enrichment) builds `paneId → hostId`.
 *  3. A record carrying BOTH `sessionId` and `paneId` (the `route-outcome`
 *     entry written at pane close) is then joined through step 2.
 *
 * Later records win (the log is append-only and last-entry-wins elsewhere).
 * Non-string / empty values are ignored; an empty input yields an empty map;
 * never throws.
 */
export function buildSessionHostMap(
  records: readonly DispatchHostRecord[],
): Map<string, string> {
  const paneHost = new Map<string, string>();
  const direct = new Map<string, string>();
  const sessionPane = new Map<string, string>();
  for (const record of records) {
    if (typeof record !== 'object' || record === null) continue;
    const hostId = stringField(record.hostId);
    const paneId = stringField(record.paneId);
    const sessionId = stringField(record.sessionId);
    if (hostId !== null && paneId !== null) paneHost.set(paneId, hostId);
    if (hostId !== null && sessionId !== null) direct.set(sessionId, hostId);
    if (sessionId !== null && paneId !== null) sessionPane.set(sessionId, paneId);
  }
  const out = new Map<string, string>(direct);
  for (const [sessionId, paneId] of sessionPane) {
    const hostId = paneHost.get(paneId);
    if (hostId !== undefined) out.set(sessionId, hostId);
  }
  return out;
}

/** A non-empty string field, or `null`. */
function stringField(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Normalise a supplied `session → hostId` map into a `Map`, dropping empties. */
function normaliseHostMap(
  input: CrossHostFairnessOptions['hostOfSession'],
): Map<string, string> {
  const out = new Map<string, string>();
  if (input === undefined) return out;
  const entries: Iterable<[string, string]> =
    input instanceof Map ? input.entries() : Object.entries(input);
  for (const [session, host] of entries) {
    if (typeof session === 'string' && session !== '' && typeof host === 'string' && host !== '') {
      out.set(session, host);
    }
  }
  return out;
}

// ── Reduction ─────────────────────────────────────────────────────────

const DEFAULT_TOP_OWNERS = 10;

/** A parsed numeric field, or `null` when absent/non-numeric. */
function numeric(fields: Record<string, string>, key: string): number | null {
  const raw = fields[key];
  if (raw === undefined) return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

/** A non-empty string field, or `null`. */
function text(fields: Record<string, string>, key: string): string | null {
  const raw = fields[key];
  return typeof raw === 'string' && raw.length > 0 && raw !== 'None' ? raw : null;
}

/** A fresh per-host accumulator. */
interface HostAccumulator {
  statusPolls: number;
  pollsObservingFreeSlot: number;
  pollsObservingNoFreeSlot: number;
  pollsWithUsableFreeCount: number;
  auditLeaseAcquisitions: number;
  auditLeaseRefusals: number;
  auditLeaseReclaimed: number;
  auditIntervals: Array<[number, number]>;
  dispatchOutcomes: Record<string, number>;
  localAcceptedDispatches: number;
}

function emptyHostAccumulator(): HostAccumulator {
  return {
    statusPolls: 0,
    pollsObservingFreeSlot: 0,
    pollsObservingNoFreeSlot: 0,
    pollsWithUsableFreeCount: 0,
    auditLeaseAcquisitions: 0,
    auditLeaseRefusals: 0,
    auditLeaseReclaimed: 0,
    auditIntervals: [],
    dispatchOutcomes: {},
    localAcceptedDispatches: 0,
  };
}

/**
 * Merge a set of `[start, end]` epoch-ms intervals and total their length.
 * Overlapping renewals are counted once, so a host that renews an hourly lease
 * back-to-back is not double-counted. Pure; ignores inverted/zero intervals.
 */
export function unionIntervalSeconds(
  intervals: ReadonlyArray<readonly [number, number]>,
): number {
  const valid = intervals
    .filter(([start, end]) => Number.isFinite(start) && Number.isFinite(end) && end > start)
    .map(([start, end]) => [start, end] as [number, number])
    .sort((a, b) => a[0] - b[0]);
  if (valid.length === 0) return 0;
  let total = 0;
  let [curStart, curEnd] = valid[0];
  for (let i = 1; i < valid.length; i += 1) {
    const [start, end] = valid[i];
    if (start <= curEnd) {
      curEnd = Math.max(curEnd, end);
    } else {
      total += curEnd - curStart;
      curStart = start;
      curEnd = end;
    }
  }
  total += curEnd - curStart;
  return total / 1000;
}

/**
 * Reduce parsed proxy log lines into a cross-host fairness report.
 *
 * Pure and total. The caller supplies lines from {@link parseProxyLogText};
 * malformed lines are simply absent. Division is guarded everywhere, so an
 * empty input produces a zeroed report rather than `NaN`.
 */
export function reduceCrossHostSlotFairness(
  lines: readonly ProxyLogLine[],
  options: CrossHostFairnessOptions = {},
): CrossHostFairnessReport {
  const topOwners = Math.max(0, Math.trunc(options.topOwners ?? DEFAULT_TOP_OWNERS));
  const hostOfSession = normaliseHostMap(options.hostOfSession);

  // Session → host attribution, gathered from EVERY event that carries both.
  // Deliberately first pass: a dispatch outcome may precede the client_ip line.
  const sessionHost = new Map<string, string>();
  for (const line of lines) {
    const session = text(line.fields, 'session');
    const host = text(line.fields, 'client_ip');
    if (session !== null && host !== null) sessionHost.set(session, host);
  }

  const hosts = new Map<string, HostAccumulator>();
  const hostOf = (host: string): HostAccumulator => {
    let acc = hosts.get(host);
    if (acc === undefined) {
      acc = emptyHostAccumulator();
      hosts.set(host, acc);
    }
    return acc;
  };

  const dispatchOutcomes: Record<string, number> = {};
  const unattributed = new Set<string>();
  const pollSamples: Array<{ ts: number; owner: string | null }> = [];
  // Per-hostId local-dispatch evidence (WL-0MX3LR5JE002Z4PS AC4): the 39-session
  // gap this closes — a session the proxy names WITHOUT a client_ip is still
  // attributable through the dispatcher's hostId.
  const hostDispatchOutcomes = new Map<
    string,
    { dispatchOutcomes: Record<string, number>; localAcceptedDispatches: number }
  >();
  const hostOutcomeAcc = (hostId: string) => {
    let acc = hostDispatchOutcomes.get(hostId);
    if (acc === undefined) {
      acc = { dispatchOutcomes: {}, localAcceptedDispatches: 0 };
      hostDispatchOutcomes.set(hostId, acc);
    }
    return acc;
  };

  let minTs: number | null = null;
  let maxTs: number | null = null;
  const seeTs = (ts: number | null): void => {
    if (ts === null) return;
    if (minTs === null || ts < minTs) minTs = ts;
    if (maxTs === null || ts > maxTs) maxTs = ts;
  };

  for (const line of lines) {
    seeTs(line.timestampMs);
    const event = line.event;
    if (event === null) continue;

    if (event === 'status_request') {
      const host = text(line.fields, 'client_ip');
      if (host === null) continue;
      const acc = hostOf(host);
      acc.statusPolls += 1;
      const free = numeric(line.fields, 'available_slots');
      if (free !== null) {
        acc.pollsWithUsableFreeCount += 1;
        if (free >= 1) acc.pollsObservingFreeSlot += 1;
        else if (free === 0) acc.pollsObservingNoFreeSlot += 1;
      }
      if (line.timestampMs !== null) {
        pollSamples.push({ ts: line.timestampMs, owner: text(line.fields, 'local_owner_session_id') });
      }
      continue;
    }

    if (
      event === 'audit_lease_acquired' ||
      event === 'audit_lease_refused' ||
      event === 'audit_lease_reclaimed'
    ) {
      const host = text(line.fields, 'client_ip');
      if (host === null) continue;
      const acc = hostOf(host);
      if (event === 'audit_lease_acquired') {
        acc.auditLeaseAcquisitions += 1;
        const ttl = numeric(line.fields, 'ttl_s');
        if (line.timestampMs !== null && ttl !== null && ttl > 0) {
          acc.auditIntervals.push([line.timestampMs, line.timestampMs + ttl * 1000]);
        }
      } else if (event === 'audit_lease_refused') {
        acc.auditLeaseRefusals += 1;
      } else {
        acc.auditLeaseReclaimed += 1;
      }
      continue;
    }

    if (event === 'local_dispatch_outcome') {
      const outcome = text(line.fields, 'outcome') ?? 'unknown';
      dispatchOutcomes[outcome] = (dispatchOutcomes[outcome] ?? 0) + 1;
      const session = text(line.fields, 'session');
      if (session === null) continue;
      // Dispatcher-host attribution (AC4): an explicit session → hostId join
      // attributes the outcome even when the proxy never logged a client_ip.
      const dispatcherHost = hostOfSession.get(session);
      if (dispatcherHost !== undefined) {
        const acc = hostOutcomeAcc(dispatcherHost);
        acc.dispatchOutcomes[outcome] = (acc.dispatchOutcomes[outcome] ?? 0) + 1;
        if (outcome === 'local_accepted') acc.localAcceptedDispatches += 1;
      }
      const host = sessionHost.get(session);
      if (host === undefined) {
        unattributed.add(session);
        continue;
      }
      const acc = hostOf(host);
      acc.dispatchOutcomes[outcome] = (acc.dispatchOutcomes[outcome] ?? 0) + 1;
      if (outcome === 'local_accepted') acc.localAcceptedDispatches += 1;
    }
  }

  // Window length: first→last parsed timestamp across ALL lines (the window a
  // reader cares about), not just poll timestamps.
  const windowSeconds =
    minTs !== null && maxTs !== null && maxTs > minTs ? (maxTs - minTs) / 1000 : 0;

  // Global local-slot ownership: consecutive poll samples give a step function
  // of the (singular) owner session. Sorted because two hosts interleave.
  pollSamples.sort((a, b) => a.ts - b.ts);
  const ownerSeconds = new Map<string | null, number>();
  let ownedMs = 0;
  let idleMs = 0;
  let prev: { ts: number; owner: string | null } | null = null;
  for (const sample of pollSamples) {
    if (prev !== null) {
      const delta = sample.ts - prev.ts;
      if (delta > 0) {
        ownerSeconds.set(prev.owner, (ownerSeconds.get(prev.owner) ?? 0) + delta);
        if (prev.owner === null) idleMs += delta;
        else ownedMs += delta;
      }
    }
    prev = sample;
  }
  const pollWindowMs =
    pollSamples.length >= 2 ? pollSamples[pollSamples.length - 1].ts - pollSamples[0].ts : 0;

  const totalStatusPolls = pollSamples.length;
  const totalAuditSlotSeconds = sumAuditSeconds(hosts);

  const hostStats: HostSlotStats[] = [...hosts.entries()]
    .map(([host, acc]) => {
      const auditSlotSeconds = unionIntervalSeconds(acc.auditIntervals);
      return {
        host,
        statusPolls: acc.statusPolls,
        pollShare: totalStatusPolls === 0 ? 0 : acc.statusPolls / totalStatusPolls,
        pollsObservingFreeSlot: acc.pollsObservingFreeSlot,
        pollsObservingNoFreeSlot: acc.pollsObservingNoFreeSlot,
        observedFreeSlotFraction:
          acc.pollsWithUsableFreeCount === 0
            ? null
            : acc.pollsObservingFreeSlot / acc.pollsWithUsableFreeCount,
        auditLeaseAcquisitions: acc.auditLeaseAcquisitions,
        auditLeaseRefusals: acc.auditLeaseRefusals,
        auditLeaseReclaimed: acc.auditLeaseReclaimed,
        auditSlotSeconds,
        auditSlotShare: totalAuditSlotSeconds === 0 ? 0 : auditSlotSeconds / totalAuditSlotSeconds,
        dispatchOutcomes: { ...acc.dispatchOutcomes },
        localAcceptedDispatches: acc.localAcceptedDispatches,
      };
    })
    .sort((a, b) => b.statusPolls - a.statusPolls || b.auditSlotSeconds - a.auditSlotSeconds);

  const topOwnerShares: OwnerSlotShare[] = [...ownerSeconds.entries()]
    .filter(([session]) => session !== null)
    .map(([session, ms]) => ({
      session,
      seconds: ms / 1000,
      share: pollWindowMs === 0 ? 0 : ms / pollWindowMs,
    }))
    .sort((a, b) => b.seconds - a.seconds)
    .slice(0, topOwners);

  // Local-slot-seconds per dispatcher hostId (WL-0MX3LR5JE002Z4PS AC4): join
  // each owner session's timeline seconds to its host. A session with no host
  // is counted EXPLICITLY rather than dropped — the unattributed remainder is
  // the measurement's honesty contract.
  const localHostMs = new Map<string, number>();
  const localHostSessions = new Map<string, Set<string>>();
  const unattributedSlotSessions: string[] = [];
  let attributedMs = 0;
  let unattributedMs = 0;
  for (const [session, ms] of ownerSeconds) {
    if (session === null || ms <= 0) continue;
    const hostId = hostOfSession.get(session);
    if (hostId === undefined) {
      unattributedMs += ms;
      unattributedSlotSessions.push(session);
      continue;
    }
    attributedMs += ms;
    localHostMs.set(hostId, (localHostMs.get(hostId) ?? 0) + ms);
    let sessions = localHostSessions.get(hostId);
    if (sessions === undefined) {
      sessions = new Set<string>();
      localHostSessions.set(hostId, sessions);
    }
    sessions.add(session);
  }
  const ownedSeconds = ownedMs / 1000;
  // Union of hosts that OWNED slot time and hosts that only DISPATCHED in the
  // window: a host with local dispatch evidence but no observed ownership is
  // still reported (0 s) rather than silently omitted.
  const attributedHostIds = new Set<string>([
    ...localHostMs.keys(),
    ...hostDispatchOutcomes.keys(),
  ]);
  const localSlotAttribution: LocalHostSlotStats[] = [...attributedHostIds]
    .map((hostId) => {
      const ms = localHostMs.get(hostId) ?? 0;
      const outcomes = hostDispatchOutcomes.get(hostId);
      return {
        hostId,
        localSlotSeconds: ms / 1000,
        localSlotShare: ownedMs === 0 ? 0 : ms / ownedMs,
        ownerSessions: localHostSessions.get(hostId)?.size ?? 0,
        dispatchOutcomes: { ...(outcomes?.dispatchOutcomes ?? {}) },
        localAcceptedDispatches: outcomes?.localAcceptedDispatches ?? 0,
      };
    })
    .sort(
      (a, b) => b.localSlotSeconds - a.localSlotSeconds || a.hostId.localeCompare(b.hostId),
    );

  return {
    windowStartMs: minTs,
    windowEndMs: maxTs,
    windowSeconds,
    totalStatusPolls,
    hosts: hostStats,
    totalAuditSlotSeconds,
    ownedSlotSeconds: ownedSeconds,
    idleSlotSeconds: idleMs / 1000,
    ownedSlotShare: pollWindowMs === 0 ? 0 : ownedMs / pollWindowMs,
    topOwnerShares,
    dispatchOutcomes,
    unattributedSessions: [...unattributed].sort(),
    localSlotAttribution,
    attributedLocalSlotSeconds: attributedMs / 1000,
    unattributedLocalSlotSeconds: unattributedMs / 1000,
    unattributedLocalSlotSessions: unattributedSlotSessions.sort(),
  };
}

function sumAuditSeconds(hosts: ReadonlyMap<string, HostAccumulator>): number {
  let total = 0;
  for (const acc of hosts.values()) total += unionIntervalSeconds(acc.auditIntervals);
  return total;
}

// ── Rendering ─────────────────────────────────────────────────────────

/** Format epoch ms as the log's `YYYY-MM-DD HH:MM:SSZ` (UTC), or `-`. */
export function formatWindowTimestamp(ms: number | null): string {
  if (ms === null || !Number.isFinite(ms)) return '-';
  return new Date(ms).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/, 'Z');
}

/** Format a `0..1` share as a percentage string, or `-` when unknown. */
export function formatShare(share: number | null): string {
  if (share === null || !Number.isFinite(share)) return '-';
  return `${(share * 100).toFixed(1)}%`;
}

/**
 * Render the report as a human table (the CLI's default output). Pure, so the
 * table shape is unit-tested alongside the reduction.
 */
export function formatCrossHostFairnessTable(report: CrossHostFairnessReport): string {
  const lines: string[] = [];
  lines.push('Cross-host local-slot fairness');
  lines.push(
    `window: ${formatWindowTimestamp(report.windowStartMs)} → ` +
      `${formatWindowTimestamp(report.windowEndMs)} (${report.windowSeconds.toFixed(0)} s)`,
  );
  lines.push(`status polls: ${report.totalStatusPolls}`);
  lines.push('');
  lines.push(
    [
      'host'.padEnd(16),
      'polls'.padStart(7),
      'poll%'.padStart(7),
      'free-obs'.padStart(9),
      'busy-obs'.padStart(9),
      'audit-acq'.padStart(10),
      'audit-ref'.padStart(10),
      'audit-s'.padStart(9),
      'audit%'.padStart(8),
      'local-acc'.padStart(10),
    ].join(' '),
  );
  lines.push('-'.repeat(108));
  for (const h of report.hosts) {
    lines.push(
      [
        h.host.padEnd(16),
        String(h.statusPolls).padStart(7),
        formatShare(h.pollShare).padStart(7),
        String(h.pollsObservingFreeSlot).padStart(9),
        String(h.pollsObservingNoFreeSlot).padStart(9),
        String(h.auditLeaseAcquisitions).padStart(10),
        String(h.auditLeaseRefusals).padStart(10),
        h.auditSlotSeconds.toFixed(0).padStart(9),
        formatShare(h.auditSlotShare).padStart(8),
        String(h.localAcceptedDispatches).padStart(10),
      ].join(' '),
    );
  }
  lines.push('');
  lines.push(
    `global local-slot occupancy: owned ${report.ownedSlotSeconds.toFixed(0)} s ` +
      `(${formatShare(report.ownedSlotShare)}), idle ${report.idleSlotSeconds.toFixed(0)} s`,
  );
  if (report.topOwnerShares.length > 0) {
    lines.push('top owner-session shares of local-slot time:');
    for (const o of report.topOwnerShares) {
      lines.push(`  ${String(o.session).slice(0, 46).padEnd(48)} ${o.seconds.toFixed(0).padStart(8)} s ${formatShare(o.share).padStart(7)}`);
    }
  }
  const outcomeKeys = Object.keys(report.dispatchOutcomes).sort();
  if (outcomeKeys.length > 0) {
    lines.push(
      `local dispatch outcomes: ${outcomeKeys.map((k) => `${k}=${report.dispatchOutcomes[k]}`).join(', ')}`,
    );
  }
  if (report.unattributedSessions.length > 0) {
    lines.push(
      `sessions with no host attribution: ${report.unattributedSessions.length} ` +
        '(general local leases carry no client_ip — see the report)',
    );
  }
  // Per-host local slot-seconds (WL-0MX3LR5JE002Z4PS AC4): the join of the
  // proxy's owner-session timeline to the dispatcher's hostId. The unattributed
  // remainder is printed explicitly, never silently folded into a host.
  if (report.localSlotAttribution.length > 0 || report.unattributedLocalSlotSeconds > 0) {
    lines.push('');
    lines.push('local slot-seconds by dispatcher hostId:');
    lines.push(
      ['hostId'.padEnd(40), 'slot-s'.padStart(9), 'share'.padStart(8), 'sessions'.padStart(9), 'local-acc'.padStart(10)].join(' '),
    );
    for (const h of report.localSlotAttribution) {
      lines.push(
        [
          h.hostId.slice(0, 38).padEnd(40),
          h.localSlotSeconds.toFixed(0).padStart(9),
          formatShare(h.localSlotShare).padStart(8),
          String(h.ownerSessions).padStart(9),
          String(h.localAcceptedDispatches).padStart(10),
        ].join(' '),
      );
    }
    if (report.unattributedLocalSlotSeconds > 0) {
      lines.push(
        `  unattributed: ${report.unattributedLocalSlotSeconds.toFixed(0)} s ` +
          `from ${report.unattributedLocalSlotSessions.length} session(s) ` +
          '(pass --dispatch-log to attribute them)',
      );
    }
  }
  return lines.join('\n');
}
