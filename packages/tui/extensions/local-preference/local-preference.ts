/**
 * local-preference.ts — per-turn local preference and route logging
 * (WL-0MVLJTV03000KIQZ, parent WL-0MVIKRFP0005JDL8 AC4, slice C4).
 *
 * The llama-proxy honours a per-request locality preference and reports the
 * route it took:
 *
 *   request:  `X-Local-Preference: local-preferred | remote-ok`
 *               local-preferred → the prompt stays local while it fits and is
 *               deferred with a retryable 429 + `Retry-After` when the local
 *               slot is contended (never a silent remote fallback);
 *               remote-ok       → background work may go remote without queuing
 *               local capacity.
 *   response: `X-Local-Route`            (e.g. `local`, `remote:<provider>`)
 *             `X-Local-Fallback-Reason`  (why the request left the local route)
 *
 * The retired `local-only` spelling (WL-0MVSI1S5P003UAMB, following herdr
 * WL-0MVSI1RX2005O9NE) is **not** an alias and is **not** normalised: it is
 * handled like any other invalid value — no header, no route log (fail-open).
 * Migration is a one-line setting change,
 * `HERDR_LOCAL_PREFERENCE=local-preferred` (herdr `downtimeLocalPreference:
 * local-preferred`).
 *
 * Herdr conveys the policy per spawn as the pane-launch environment variable
 * `HERDR_LOCAL_PREFERENCE` (`--local-preference` in send-to-pi.sh); this
 * module turns it into the request header on EVERY request and appends one
 * bounded JSONL route-log line per **route-bearing** response to
 * `<cwd>/.worklog/local-route.log`, carrying the pi session id and the
 * forwarded reservation ticket so a dispatcher decision can be correlated
 * with the turns it produced (C4-AC4).
 *
 * One line is written per provider response: `after_provider_response` fires
 * for every HTTP response, including error responses (4xx/5xx) and responses
 * to retried attempts, so a refused attempt **does** write a line — as
 * `route:"refused"` with its `fallbackReason` — **when the response carries**
 * `X-Local-Route` / `X-Local-Fallback-Reason` (the proxy emits both on a 429
 * refusal; observed 2026-12-02, WL-0MX5MQR8U0027AMQ). A response with neither
 * header writes nothing, so header coverage decides whether a line exists, not
 * admission. The hook is mode-agnostic — an interactive pane and a headless
 * (`pi -p`) session record the same line, and the headless ctx carries `cwd`,
 * `model` and `sessionManager` exactly as the interactive one does
 * (WL-0MVTN5M3E007DU9Z).
 *
 * Fail-open is mandatory (C4-AC3):
 *   - an unset/empty/invalid knob injects no header and writes no log —
 *     requests are byte-identical to today;
 *   - absent/malformed route headers write no entry;
 *   - a capture or write failure never throws into the turn.
 *
 * No new polling loop: the route log is written per response only.
 *
 * Per-turn admission deferral (WL-0MX6O1BP6005LK8K). A dispatch-time
 * reservation is **single-use** and covers only a pane's FIRST provider
 * request, so every later turn arrives unreserved and is judged by the
 * proxy's admission guard — where a contended local slot surfaces as
 * `Error: 429 "Local admission refused"` (measured: 38 such refusals in
 * 7.5 h on this host after the `local-preferred` opt-in). Before each
 * request from a `local-preferred` pane this module therefore asks the
 * proxy's OWN estimator — `POST {origin}/llama/local/reserve` with
 * `{estimated_tokens, dry_run: true, session_id}`, whose verdict is identical
 * to the admission guard's — and WAITS the refusal's `retry_after_s` and
 * re-asks instead of letting the turn fail.
 *
 * Before the FIRST probe it also reads `GET {origin}/llama/local/status`
 * (WL-0MX6SP7PO0039896): `/reserve` considers only occupancy, so during a
 * route cooldown it answers `admit: true` and the next request is refused
 * with `local_provider_cooldown` — 13 of 26 measured refusals. When the body
 * reports `local_route_available: false`, the gate waits
 * `local_route_cooldown_remaining_s` within the same total budget, re-reads
 * the status once, then probes. The pre-check runs once per turn (never a
 * polling loop) and is an optimisation, never a gate: an unreachable read, a
 * malformed body, an absent/unknown route field, a non-positive cooldown, an
 * abort or an over-budget wait all fall through to probing immediately.
 *
 * In practice a refusal arrives as HTTP **429** with a JSON body rather than
 * a 200 with `admit: false` (WL-0MX6SP3Y0008USZ0); both shapes are parsed by
 * `parseAdmissionVerdict` and both defer, so neither is treated as a
 * transport failure. A refusal's wait key is `retry_after_s`, its projected
 * wait is `queue_eta_s`; `projected_wait_s` remains the admit-body projection.
 * Every other non-2xx (404/405 from an older proxy) still fails open.
 *
 * A **non-healable** refusal (`prefill_budget_exceeded`, `context_too_large`,
 * `prefill_eta_exceeds_capacity`) is SENT ANYWAY — waiting cannot heal it —
 * with zero sleeps and no further probe, recording the verbatim reason and a
 * `nonHealable: true` marker (WL-0MX6SP6ZD0094V9K). Every other refusal waits
 * `max(retry_after_s × 1000, ADMISSION_MIN_PROBE_INTERVAL_MS)` (default
 * 1000 ms), so `retry_after_s: 1` cannot spin the loop; the budget check uses
 * the floored wait and still bounds the deferral.
 *
 * The deferral evidence names the wait that most recently held the turn back
 * (WL-0MX6SPB9Y003DFF2): `phase: 'route-cooldown'` for a `/llama/local/status`
 * cooldown wait, `phase: 'occupancy'` for a reserve refusal. The phase sits
 * beside the verbatim `reason`, so a cooldown deferral (no reason) and an
 * occupancy refusal are distinguishable; a send-anyway carries the phase of
 * the refusal that triggered it.
 *
 * The gate is fail-open in every direction: a pane that is not
 * `local-preferred`, a model whose `baseUrl` does not resolve (so the gate
 * cannot know the proxy), an older proxy (404), a network error or an
 * unusable body all leave the request unmodified and un-delayed.
 */

import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

/** The proxy's per-turn locality preference alphabet (fixed wire contract). */
export type LocalPreference = 'local-preferred' | 'remote-ok';

/** The pane-launch environment variable herdr sets for a dispatched pane. */
export const LOCAL_PREFERENCE_ENV_VAR = 'HERDR_LOCAL_PREFERENCE';

/** The provider request header consumed by the proxy (C1-pinned). */
export const LOCAL_PREFERENCE_HEADER = 'X-Local-Preference';

/** The response header reporting the route the proxy actually took. */
export const LOCAL_ROUTE_HEADER = 'X-Local-Route';

/** The response header reporting why a request left the local route. */
export const LOCAL_FALLBACK_REASON_HEADER = 'X-Local-Fallback-Reason';

/** Pane-launch env var carrying a granted reservation ticket (slice C2). */
export const LOCAL_RESERVATION_TICKET_ENV_VAR = 'PI_LOCAL_RESERVATION_TICKET';

/**
 * The provider request header that CLAIMS a granted reservation ticket
 * (WL-0MXSIH134009QTG6 AC1). The proxy's admission guard only calls its
 * claim step when a request carries this header, so without the injection a
 * granted ticket was never consumed (`local_admission_reserve_claimed` never
 * logged). Single-use: sent on the pane's FIRST provider request only.
 */
export const LOCAL_RESERVATION_HEADER = 'X-Local-Reservation';

/** File name of the bounded route log inside `.worklog/`. */
export const LOCAL_ROUTE_LOG_FILE = 'local-route.log';

/**
 * Rolling bound: keep at most this many entries in the route log
 * (C4-AC2 — same rolling convention as the downtime logs, larger because a
 * busy pane writes one line per provider response).
 */
export const LOCAL_ROUTE_LOG_MAX_ENTRIES = 2000;

/** Proxy endpoint answering the admission verdict (`dry_run` = no ticket). */
export const ADMISSION_RESERVE_PATH = '/llama/local/reserve';

/**
 * Proxy endpoint reporting whether the local route can launch and, when it
 * cannot, the bounded cooldown left (WL-0MX6SP7PO0039896). `/reserve` sees
 * only occupancy, so during a route cooldown it admits and the next request
 * is refused with `local_provider_cooldown`; this read is the pre-check.
 */
export const ADMISSION_STATUS_PATH = '/llama/local/status';

/**
 * Environment knob bounding the TOTAL per-turn deferral, in seconds.
 * Beyond it the request is sent anyway and the proxy decides — a turn must
 * never be blocked indefinitely behind a long local occupant.
 */
export const ADMISSION_MAX_WAIT_ENV_VAR = 'HERDR_LOCAL_ADMISSION_MAX_WAIT_S';

/** Default total deferral budget (5 minutes) when the knob is absent/invalid. */
export const DEFAULT_ADMISSION_MAX_WAIT_S = 300;

/** Per-attempt HTTP timeout for the verdict probe; never blocks the turn. */
export const ADMISSION_PROBE_TIMEOUT_MS = 5_000;

/** Hard attempt ceiling, so a misbehaving proxy can never spin the turn. */
export const ADMISSION_MAX_ATTEMPTS = 64;

/**
 * Refusal reasons that CANNOT be healed by waiting (proxy answer 3,
 * 2026-12-02). `prefill_budget_exceeded`, `context_too_large` and
 * `prefill_eta_exceeds_capacity` come back with `retry_after_s: 1` because the
 * hint is `ceil(eta - budget)`; waiting cannot change that, so the correct
 * client move is SEND ANYWAY — a pinned too-large request is declined and
 * served remotely, never refused. Recorded verbatim; this single exported
 * tuple is the only place the client acts on a reason, so the list is
 * auditable and one-line adjustable (additions are additive).
 */
export const NON_HEALABLE_REFUSAL_REASONS = [
  'prefill_budget_exceeded',
  'context_too_large',
  'prefill_eta_exceeds_capacity',
] as const;

/**
 * Minimum inter-probe interval, in milliseconds (default 1000 ms — the floor
 * of the proxy's documented 1–60 s `retry_after_s` range). Every retry sleep
 * is `max(retry_after_s × 1000, ADMISSION_MIN_PROBE_INTERVAL_MS)`, so a
 * pathological stream of `retry_after_s: 1` refusals cannot spin the loop;
 * the total wait budget still bounds the deferral. One-line adjustable.
 */
export const ADMISSION_MIN_PROBE_INTERVAL_MS = 1_000;

/**
 * True when a refusal reason is one the client must not wait out
 * ({@link NON_HEALABLE_REFUSAL_REASONS}). Matched verbatim — the vocabulary is
 * never normalised.
 */
export function isNonHealableRefusal(reason: string | undefined): boolean {
  return (
    reason !== undefined &&
    (NON_HEALABLE_REFUSAL_REASONS as readonly string[]).includes(reason)
  );
}

const VALID_PREFERENCES: readonly LocalPreference[] = ['local-preferred', 'remote-ok'];

/**
 * Validate a raw `HERDR_LOCAL_PREFERENCE` value.
 *
 * Strict by design: the retired `local-only` spelling is not accepted and is
 * not normalised onto `local-preferred` — it resolves exactly like any other
 * unknown value.
 *
 * @param env - Environment mapping to read (defaults to `process.env`).
 * @returns The accepted preference, or `undefined` when absent/empty/invalid.
 */
export function resolveLocalPreference(
  env: Record<string, string | undefined> = process.env,
): LocalPreference | undefined {
  const raw = env[LOCAL_PREFERENCE_ENV_VAR];
  if (typeof raw !== 'string' || raw === '') return undefined;
  return (VALID_PREFERENCES as readonly string[]).includes(raw)
    ? (raw as LocalPreference)
    : undefined;
}

/** Trim a header value, treating blank values as absent. */
function headerValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

/**
 * Parse the proxy's route headers from an `after_provider_response` header
 * map. Header names are matched case-insensitively (pi normalises to
 * lower-case, but a provider may pass the canonical form through).
 *
 * Malformed/blank values are treated as absent — never as a partial entry.
 */
export function readRouteHeaders(headers: Record<string, string>): {
  route?: string;
  fallbackReason?: string;
} {
  // Match by lower-cased name so every casing a provider may pass through
  // (`x-local-route`, `X-Local-Route`, …) is found.
  const source = headers ?? {};
  const found = new Map<string, string>();
  for (const [name, value] of Object.entries(source)) {
    if (typeof value === 'string') found.set(name.toLowerCase(), value);
  }
  const route = headerValue(found.get(LOCAL_ROUTE_HEADER.toLowerCase()));
  const fallbackReason = headerValue(
    found.get(LOCAL_FALLBACK_REASON_HEADER.toLowerCase()),
  );
  return {
    ...(route !== undefined ? { route } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
  };
}

/** One route-log line: the per-response route evidence (C4-AC2/AC4). */
export interface RouteLogEntry {
  /** ISO-8601 UTC timestamp of the response. */
  at: string;
  /** Pi session id, so dispatcher decisions correlate with turns (C4-AC4). */
  sessionId?: string;
  /** Preference actually sent (present only when the knob was set). */
  preference?: LocalPreference;
  /** Route reported by the proxy (`X-Local-Route`). */
  route?: string;
  /** Why the request left the local route (`X-Local-Fallback-Reason`). */
  fallbackReason?: string;
  /** Model id the response was produced with, when available. */
  model?: string;
  /** Reservation ticket forwarded to this pane, when one was (C4-AC4). */
  ticket?: string;
  /** Present only on a turn the admission gate held back (WL-0MX6O1BP6005LK8K). */
  deferred?: DeferralEvidence;
}

/** Evidence of one deferred turn: how long we waited and why. */
export interface DeferralEvidence {
  /** Verdict probes issued (1 refused + N re-checks). */
  attempts: number;
  /** Total milliseconds spent waiting between probes. */
  waitedMs: number;
  /** The last refusal's wait, in seconds (`retry_after_s`). */
  retryAfterS?: number;
  /** The proxy's last projected wait, in seconds (`queue_eta_s` on a refusal). */
  projectedWaitS?: number;
  /** The proxy's last refusal reason, recorded verbatim (e.g. `saturated`). */
  reason?: string;
  /**
   * Which wait most recently held the turn back (AC8): a route cooldown
   * (`/llama/local/status`) or a reserve refusal (occupancy). The phase sits
   * beside the verbatim `reason`, so the two deferral kinds are
   * distinguishable — a cooldown deferral has no occupancy reason.
   */
  phase?: DeferralPhase;
  /** True when the gate sent anyway on a non-healable refusal (AC3). */
  nonHealable?: boolean;
}

/** Which wait held a deferred turn back (AC8). */
export type DeferralPhase = 'route-cooldown' | 'occupancy';

/**
 * Build a route-log entry from one response's parsed headers.
 *
 * Returns `null` when NO usable route evidence is present — an older proxy
 * (no route headers) writes no entry (C4-AC2), and C4-AC3 requires no
 * behaviour change for requests that carry no preference.
 */
export function buildRouteLogEntry(opts: {
  sessionId?: string;
  preference?: LocalPreference;
  model?: string;
  ticket?: string;
  at?: string;
  route?: string;
  fallbackReason?: string;
}): RouteLogEntry | null {
  const route = headerValue(opts.route);
  const fallbackReason = headerValue(opts.fallbackReason);
  if (route === undefined && fallbackReason === undefined) return null;
  return {
    at: opts.at ?? new Date().toISOString(),
    ...(opts.sessionId !== undefined && opts.sessionId !== ''
      ? { sessionId: opts.sessionId }
      : {}),
    ...(opts.preference !== undefined ? { preference: opts.preference } : {}),
    ...(route !== undefined ? { route } : {}),
    ...(fallbackReason !== undefined ? { fallbackReason } : {}),
    ...(opts.model !== undefined && opts.model !== ''
      ? { model: opts.model }
      : {}),
    ...(opts.ticket !== undefined && opts.ticket !== '' ? { ticket: opts.ticket } : {}),
  };
}

/**
 * Append one entry to `<cwd>/.worklog/local-route.log`, bounded to the most
 * recent {@link LOCAL_ROUTE_LOG_MAX_ENTRIES} entries.
 *
 * ATOMIC: the new content is written to a temporary sibling and renamed over
 * the target, so a concurrent reader never observes a truncated log.
 * Throws on I/O failure — callers on the turn path must catch (see
 * {@link recordRouteEntry}).
 */
export async function appendRouteLogEntry(cwd: string, entry: RouteLogEntry): Promise<void> {
  const dir = join(cwd, '.worklog');
  const filePath = join(dir, LOCAL_ROUTE_LOG_FILE);
  await mkdir(dir, { recursive: true });

  let lines: string[] = [];
  try {
    const existing = await readFile(filePath, 'utf8');
    lines = existing.split('\n').filter((ln) => ln.trim() !== '');
  } catch {
    lines = []; // first entry or unreadable file → start fresh
  }

  lines.push(JSON.stringify(entry));
  if (lines.length > LOCAL_ROUTE_LOG_MAX_ENTRIES) {
    lines = lines.slice(lines.length - LOCAL_ROUTE_LOG_MAX_ENTRIES);
  }

  // Temp name carries pid + a random suffix so two concurrent writers never
  // collide on the same temp path. Same directory → same filesystem, so the
  // rename is atomic.
  const tmpPath = join(dir, `.${LOCAL_ROUTE_LOG_FILE}.${process.pid}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    await writeFile(tmpPath, lines.join('\n') + '\n', 'utf8');
    await rename(tmpPath, filePath);
  } catch (err) {
    await rm(tmpPath, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Fail-open wrapper around {@link appendRouteLogEntry}: a capture or write
 * failure must never break a turn (C4-AC3). Resolves to whether the entry
 * was written (observability only — callers never branch on it).
 */
export async function recordRouteEntry(
  cwd: string,
  entry: RouteLogEntry,
): Promise<boolean> {
  try {
    await appendRouteLogEntry(cwd, entry);
    return true;
  } catch {
    return false;
  }
}

// ── Per-turn admission deferral (WL-0MX6O1BP6005LK8K) ───────────────

/**
 * Derive the proxy origin from the active model's `baseUrl`.
 *
 * The provider base URL points at the proxy with an API prefix
 * (`http://host:8000/v1`), while the local endpoints hang off the ORIGIN
 * (`http://host:8000/llama/...`), so the prefix is dropped rather than
 * concatenated.
 *
 * @returns The origin, or `undefined` when the base URL is absent or
 *   unparseable — the caller then leaves the gate inert (AC8).
 */
function resolveProxyOrigin(baseUrl?: string): string | undefined {
  if (typeof baseUrl !== 'string' || baseUrl.trim() === '') return undefined;
  try {
    const origin = new URL(baseUrl).origin;
    return origin === 'null' ? undefined : origin;
  } catch {
    return undefined;
  }
}

/**
 * Derive the reserve endpoint from the active model's `baseUrl`.
 *
 * @returns The endpoint, or `undefined` when the base URL is absent or
 *   unparseable — the caller then leaves the gate inert (AC8).
 */
export function resolveAdmissionUrl(baseUrl?: string): string | undefined {
  const origin = resolveProxyOrigin(baseUrl);
  return origin === undefined ? undefined : `${origin}${ADMISSION_RESERVE_PATH}`;
}

/**
 * Derive the route-status endpoint from the same `baseUrl` origin as the
 * reserve endpoint, so the pre-check and the probe always address the same
 * proxy.
 *
 * @returns The endpoint, or `undefined` when the base URL is absent or
 *   unparseable — the pre-check is then skipped (fail-open).
 */
export function resolveStatusUrl(baseUrl?: string): string | undefined {
  const origin = resolveProxyOrigin(baseUrl);
  return origin === undefined ? undefined : `${origin}${ADMISSION_STATUS_PATH}`;
}

/**
 * Estimate the prompt size the proxy's estimator needs, from the outgoing
 * payload (AC6).
 *
 * Deliberately crude — serialised characters / 4, rounded up and floored at
 * 1. An over-estimate is the SAFE direction (it makes the gate defer sooner),
 * and the proxy's own `cached_ratio` accounts for the cached prefix. Never
 * throws: an unserialisable payload estimates 1.
 */
export function estimatePromptTokens(payload: unknown): number {
  try {
    const serialised = JSON.stringify(payload);
    if (typeof serialised !== 'string') return 1;
    return Math.max(1, Math.ceil(serialised.length / 4));
  } catch {
    return 1;
  }
}

/** Total per-turn deferral budget in milliseconds (AC4). */
export function resolveAdmissionMaxWaitMs(
  env: Record<string, string | undefined> = process.env,
): number {
  const raw = env[ADMISSION_MAX_WAIT_ENV_VAR];
  if (typeof raw === 'string' && raw.trim() !== '') {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds > 0) return Math.round(seconds * 1000);
  }
  return DEFAULT_ADMISSION_MAX_WAIT_S * 1000;
}

/** One parsed verdict from the reserve endpoint. */
export interface AdmissionVerdict {
  admit: boolean;
  retryAfterS?: number;
  projectedWaitS?: number;
  reason?: string;
}

/** Read a finite, positive number, or `undefined`. */
function positiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** What `GET /llama/local/status` reported about the local route. */
export interface RouteStatus {
  /** `local_route_available`; absent when the field was not a boolean. */
  available?: boolean;
  /** `local_route_cooldown_remaining_s`; present only when finite and > 0. */
  cooldownRemainingS?: number;
}

/**
 * Parse a `GET /llama/local/status` body.
 *
 * Only two fields matter to the pre-check: `local_route_available` (a false
 * means "don't launch") and the bounded `local_route_cooldown_remaining_s`
 * (the wait to sit out). Everything else is ignored. An absent/unknown route
 * field, or a non-positive/non-numeric cooldown, simply leaves the field out
 * so the caller probes as it does today (fail-open).
 *
 * Returns `undefined` for a non-object body; the caller treats that exactly
 * like an unreachable read (probe immediately).
 */
export function parseRouteStatus(body: unknown): RouteStatus | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  const status: RouteStatus = {};
  if (typeof record.local_route_available === 'boolean') {
    status.available = record.local_route_available;
  }
  const cooldown = positiveNumber(record.local_route_cooldown_remaining_s);
  if (cooldown !== undefined) status.cooldownRemainingS = cooldown;
  return status;
}

/**
 * Parse a `POST /llama/local/reserve` body.
 *
 * The proxy answers a refusal with HTTP **429** and the same JSON verdict
 * shape (WL-0MX6SP3Y0008USZ0), so the caller parses both the 200 admit body
 * and the 429 refusal body with this one parser:
 *
 *   admit:    `{ admit: true, projected_wait_s }`
 *   refusal:  `{ admit: false, retry_after_s, queue_eta_s, reason }`
 *
 * `projected_wait_s` is the ADMIT-body projection; a refusal's projection is
 * `queue_eta_s`, and its wait is `retry_after_s`. Reading the wrong key would
 * either invent a delay from an admit-only field or wait the wrong amount.
 *
 * Returns `undefined` for anything unusable — a non-object body, a missing or
 * non-boolean `admit`, or a refusal without a usable `retry_after_s`. The
 * caller treats `undefined` as fail-open (AC5), never as a refusal: guessing
 * "refused" would delay a turn on the strength of a malformed answer, and
 * inventing a default wait would hot-loop.
 */
export function parseAdmissionVerdict(body: unknown): AdmissionVerdict | undefined {
  if (body === null || typeof body !== 'object') return undefined;
  const record = body as Record<string, unknown>;
  if (typeof record.admit !== 'boolean') return undefined;
  const reason =
    typeof record.reason === 'string' && record.reason !== '' ? record.reason : undefined;
  const withReason = reason !== undefined ? { reason } : {};
  if (record.admit) {
    const projectedWaitS = positiveNumber(record.projected_wait_s);
    return {
      admit: true,
      ...(projectedWaitS !== undefined ? { projectedWaitS } : {}),
      ...withReason,
    };
  }
  const retryAfterS = positiveNumber(record.retry_after_s);
  if (retryAfterS === undefined) return undefined;
  const projectedWaitS = positiveNumber(record.queue_eta_s);
  return {
    admit: false,
    retryAfterS,
    ...(projectedWaitS !== undefined ? { projectedWaitS } : {}),
    ...withReason,
  };
}

/** Injectable time/IO seams so the gate is unit-testable without network. */
export interface AdmissionDeps {
  fetchImpl?: typeof fetch;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** What one call to the gate did, for evidence and for tests. */
export interface AdmissionOutcome {
  /** Verdict probes issued. */
  attempts: number;
  /** Total milliseconds waited between probes. */
  waitedMs: number;
  /** True when at least one verdict refused. */
  deferred: boolean;
  /** True when the wait budget ran out with the proxy still refusing. */
  exhausted: boolean;
  /** True when the gate stopped for a reason that is not a refusal. */
  failOpen: boolean;
  /** The proxy's last refusal reason. */
  lastReason?: string;
  /** The proxy's last refusal wait, in seconds (`retry_after_s`). */
  lastRetryAfterS?: number;
  /** The proxy's last projected wait, in seconds (refusal `queue_eta_s`). */
  lastProjectedWaitS?: number;
  /**
   * Milliseconds of `waitedMs` spent sitting out a route cooldown
   * (`GET /llama/local/status`), so a cooldown deferral is distinguishable
   * from an occupancy deferral.
   */
  cooldownWaitMs?: number;
  /**
   * Which wait most recently held the turn back, when deferred (AC8), so the
   * evidence line can name the deferral's phase. The LAST wait wins: a
   * refusal that follows a cooldown wait is an occupancy deferral. `undefined`
   * on an admitted turn.
   */
  phase?: DeferralPhase;
  /**
   * True when the gate stopped because the refusal reason is non-healable
   * (send anyway): zero sleeps and no further probe (AC3).
   */
  nonHealable?: boolean;
}

/** Abortable sleep; resolves early (never rejects) when the signal aborts. */
function sleepWithSignal(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted === true) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const finish = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

/** Combine the caller's signal with a per-probe timeout, defensively. */
function probeSignal(signal: AbortSignal | undefined): AbortSignal | undefined {
  const timeoutFn = (AbortSignal as unknown as { timeout?: (ms: number) => AbortSignal }).timeout;
  if (typeof timeoutFn !== 'function') return signal;
  const timeout = timeoutFn(ADMISSION_PROBE_TIMEOUT_MS);
  if (signal === undefined) return timeout;
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return typeof anyFn === 'function' ? anyFn([signal, timeout]) : signal;
}

type ProbeResult =
  | { kind: 'admit'; verdict: AdmissionVerdict }
  | { kind: 'refuse'; verdict: AdmissionVerdict }
  | { kind: 'fail' };

/** One verdict probe; every error path is `fail` (never throws). */
async function probeAdmission(
  opts: {
    reserveUrl: string;
    estimatedTokens: number;
    sessionId?: string;
    signal?: AbortSignal;
  },
  deps: AdmissionDeps,
): Promise<ProbeResult> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const signal = probeSignal(opts.signal);
  // AC5: the proxy prices a probe against the session's measured reusable
  // prefix (`cached_ratio_source: "live"`) and excludes that session's own
  // record from the occupancy term. Omitted when the context exposes no
  // session, so a pane without one still probes (fail-open).
  const body: Record<string, unknown> = {
    estimated_tokens: opts.estimatedTokens,
    dry_run: true,
  };
  if (typeof opts.sessionId === 'string' && opts.sessionId !== '') {
    body.session_id = opts.sessionId;
  }
  try {
    const response = await fetchImpl(opts.reserveUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      ...(signal !== undefined ? { signal } : {}),
    });
    // AC1: a real refusal answers HTTP **429** with a JSON verdict body, not a
    // 200 with `admit: false`. Parse it with the same parser and DEFER —
    // treating it as a transport failure is the defect this gate repairs
    // (a 429 that is not a refusal, or a body that will not parse, still
    // fails open).
    if (response.status === 429) {
      const verdict = parseAdmissionVerdict(await response.json());
      if (verdict === undefined || verdict.admit) return { kind: 'fail' };
      return { kind: 'refuse', verdict };
    }
    // Any other non-2xx (e.g. 404/405 from an older proxy): no verdict, no
    // delay (fail-open).
    if (!response.ok) return { kind: 'fail' };
    const verdict = parseAdmissionVerdict(await response.json());
    if (verdict === undefined) return { kind: 'fail' };
    return verdict.admit ? { kind: 'admit', verdict } : { kind: 'refuse', verdict };
  } catch {
    return { kind: 'fail' };
  }
}

/**
 * Read the proxy's route status once. Every error path is `undefined`
 * (fail-open): an unreachable read, a non-2xx (an older proxy without the
 * endpoint), an unparseable body or an abort never delays or breaks a turn.
 *
 * The read carries the same per-attempt timeout and caller-abort signal as
 * the reserve probe ({@link probeSignal}).
 */
async function readRouteStatus(
  statusUrl: string,
  signal: AbortSignal | undefined,
  deps: AdmissionDeps,
): Promise<RouteStatus | undefined> {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const probeAbort = probeSignal(signal);
  try {
    const response = await fetchImpl(statusUrl, {
      method: 'GET',
      ...(probeAbort !== undefined ? { signal: probeAbort } : {}),
    });
    if (!response.ok) return undefined;
    return parseRouteStatus(await response.json());
  } catch {
    return undefined;
  }
}

/**
 * Sit out ONE route cooldown before the first probe (AC6).
 *
 * `/reserve` considers only occupancy, so during a cooldown it answers
 * `admit: true` and the next request is refused with
 * `local_provider_cooldown`. Reading the route status first turns that
 * refusal into a bounded wait.
 *
 * The pre-check is an optimisation, never a gate. It runs once per turn —
 * one wait and one re-read, never a polling loop — and falls through to the
 * probe immediately when the read is unreachable/malformed, the route field
 * is absent or unknown, the cooldown is not a usable positive number, the
 * turn is already aborted, or the wait would exceed the total budget. After
 * the wait it re-reads once and probes regardless of the result.
 */
async function preCheckRouteCooldown(
  opts: {
    statusUrl?: string;
    maxWaitMs: number;
    signal?: AbortSignal;
  },
  deps: AdmissionDeps,
  outcome: AdmissionOutcome,
  startedAt: number,
): Promise<void> {
  if (opts.statusUrl === undefined || opts.signal?.aborted === true) return;

  const status = await readRouteStatus(opts.statusUrl, opts.signal, deps);
  if (status === undefined || status.available !== false) return;

  const cooldownS = status.cooldownRemainingS;
  if (cooldownS === undefined) return;
  const waitMs = cooldownS * 1000;
  if (!Number.isFinite(waitMs) || waitMs <= 0) return;

  const now = deps.now ?? Date.now;
  // Sleeping past the budget is pointless — probe and let admission decide.
  if (now() - startedAt + waitMs > opts.maxWaitMs) return;

  const sleep = deps.sleep ?? sleepWithSignal;
  await sleep(waitMs, opts.signal);
  outcome.waitedMs += waitMs;
  outcome.cooldownWaitMs = (outcome.cooldownWaitMs ?? 0) + waitMs;
  outcome.deferred = true;
  outcome.phase = 'route-cooldown';

  // Aborted mid-wait: do not re-read; the probe fails open immediately.
  if (opts.signal?.aborted === true) return;

  // One re-read, whose outcome never gates the probe.
  await readRouteStatus(opts.statusUrl, opts.signal, deps);
}

/**
 * Ask the proxy's own admission estimator whether a turn will be admitted,
 * waiting out refusals within the budget.
 *
 * The gate never decides to drop a request: it either proceeds at once, or
 * waits and proceeds. `exhausted`, `failOpen` and `deferred` describe WHY it
 * proceeded, for the deferral evidence line.
 */
export async function awaitAdmission(opts: {
  reserveUrl: string;
  statusUrl?: string;
  estimatedTokens: number;
  sessionId?: string;
  maxWaitMs: number;
  signal?: AbortSignal;
  deps?: AdmissionDeps;
}): Promise<AdmissionOutcome> {
  const deps = opts.deps ?? {};
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepWithSignal;
  const startedAt = now();

  const outcome: AdmissionOutcome = {
    attempts: 0,
    waitedMs: 0,
    deferred: false,
    exhausted: false,
    failOpen: false,
  };

  // AC6: read the route status once, before the first probe, so a route
  // cooldown is sat out instead of surfacing as a `local_provider_cooldown`
  // refusal after an `admit: true`.
  await preCheckRouteCooldown(
    {
      ...(opts.statusUrl !== undefined ? { statusUrl: opts.statusUrl } : {}),
      maxWaitMs: opts.maxWaitMs,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    },
    deps,
    outcome,
    startedAt,
  );

  while (outcome.attempts < ADMISSION_MAX_ATTEMPTS) {
    const probe = await probeAdmission(
      {
        reserveUrl: opts.reserveUrl,
        estimatedTokens: opts.estimatedTokens,
        ...(opts.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
        ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      },
      deps,
    );
    outcome.attempts += 1;

    if (probe.kind === 'fail') {
      outcome.failOpen = true;
      return outcome;
    }
    if (probe.kind === 'admit') return outcome;

    outcome.deferred = true;
    // AC8: a reserve refusal is an occupancy deferral — the last wait wins,
    // so a refusal after a cooldown wait replaces the cooldown phase.
    outcome.phase = 'occupancy';
    if (probe.verdict.reason !== undefined) outcome.lastReason = probe.verdict.reason;
    if (probe.verdict.retryAfterS !== undefined) {
      outcome.lastRetryAfterS = probe.verdict.retryAfterS;
    }
    if (probe.verdict.projectedWaitS !== undefined) {
      outcome.lastProjectedWaitS = probe.verdict.projectedWaitS;
    }

    // AC3: a non-healable refusal cannot be healed by waiting — send anyway
    // with zero sleeps and zero further probes. `retry_after_s: 1` is
    // `ceil(eta - budget)` and is explicitly NOT a timer to sit out.
    if (isNonHealableRefusal(probe.verdict.reason)) {
      outcome.nonHealable = true;
      return outcome;
    }

    const retryAfterS = probe.verdict.retryAfterS;
    // A refusal without a usable retry_after_s cannot make progress: stop
    // rather than spin (parseAdmissionVerdict already rejects most of these).
    if (retryAfterS === undefined || !Number.isFinite(retryAfterS) || retryAfterS <= 0) {
      outcome.failOpen = true;
      return outcome;
    }
    // AC4: floor each inter-probe gap so `retry_after_s: 1` cannot spin the
    // loop. The budget check uses the FLOORED wait, so the floor can never
    // push a sleep past the budget — an over-budget floored wait simply stops
    // the loop (the request is sent anyway).
    const waitMs = Math.max(retryAfterS * 1000, ADMISSION_MIN_PROBE_INTERVAL_MS);
    if (now() - startedAt + waitMs > opts.maxWaitMs) {
      outcome.exhausted = true;
      return outcome;
    }

    await sleep(waitMs, opts.signal);
    outcome.waitedMs += waitMs;
    if (opts.signal?.aborted === true) return outcome;
  }

  outcome.exhausted = true;
  return outcome;
}

/**
 * Build the evidence line for a deferred turn (AC7).
 *
 * Only called when the gate actually waited: an admitted turn keeps exactly
 * the one per-response route line it always had.
 */
export function buildDeferralLogEntry(opts: {
  sessionId?: string;
  preference?: LocalPreference;
  model?: string;
  at?: string;
  attempts: number;
  waitedMs: number;
  retryAfterS?: number;
  projectedWaitS?: number;
  reason?: string;
  phase?: DeferralPhase;
  nonHealable?: boolean;
}): RouteLogEntry | null {
  if (!Number.isFinite(opts.attempts) || opts.attempts < 1) return null;
  const deferred: DeferralEvidence = {
    attempts: opts.attempts,
    waitedMs: Math.max(0, opts.waitedMs),
    ...(opts.retryAfterS !== undefined ? { retryAfterS: opts.retryAfterS } : {}),
    ...(opts.projectedWaitS !== undefined ? { projectedWaitS: opts.projectedWaitS } : {}),
    ...(opts.reason !== undefined && opts.reason !== '' ? { reason: opts.reason } : {}),
    // AC8: the phase sits beside the verbatim reason, so a cooldown deferral
    // (no reason) is distinguishable from an occupancy refusal.
    ...(opts.phase !== undefined ? { phase: opts.phase } : {}),
    // A send-anyway deferral carries an explicit marker, so the evidence
    // distinguishes "we gave up waiting" from "we waited and proceeded".
    ...(opts.nonHealable === true ? { nonHealable: true } : {}),
  };
  return {
    at: opts.at ?? new Date().toISOString(),
    ...(opts.sessionId !== undefined && opts.sessionId !== ''
      ? { sessionId: opts.sessionId }
      : {}),
    ...(opts.preference !== undefined ? { preference: opts.preference } : {}),
    ...(opts.model !== undefined && opts.model !== '' ? { model: opts.model } : {}),
    deferred,
  };
}

/** Minimal shape of the header map mutated by the `before_provider_headers` hook. */
type MutableHeaders = Record<string, string | null | undefined>;

// ── Single-use reservation ticket (WL-0MXSIH134009QTG6 AC1) ──────────
//
// A dispatched pane is granted ONE single-use reservation ticket
// (`PI_LOCAL_RESERVATION_TICKET`, 10 s TTL). The ticket must ride the pane's
// FIRST provider request as `X-Local-Reservation` — that header is what makes
// the proxy claim the reservation — and NEVER a later one. The single-use
// rule is enforced in-process (a consumed flag), not by deleting the env var:
// the route log still correlates every response on the forwarded ticket
// (C4-AC4).
//
// Known race (accepted, documented on the work item): if the first request is
// aborted/retried before it reaches the proxy, the consumed ticket is lost —
// the proxy's pending-ticket de-duplication (LLM Proxy LP-0MXRHA6FE004T3X6)
// is the backstop.

/** True once the pane's ticket has been sent (or explicitly superseded). */
let reservationTicketConsumed = false;

/**
 * Consume the pane's reservation ticket: returns it ONCE (trimmed, non-empty
 * only) and marks the pane's ticket spent, so every later request in the same
 * process never re-sends it. Returns `undefined` when already consumed or the
 * env var is absent/empty/blank (fail-open — no header, request unchanged).
 *
 * The env var itself is never mutated: the route log's `ticket` field keeps
 * correlating on it after the header send.
 */
export function takeReservationTicket(
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  if (reservationTicketConsumed) return undefined;
  const raw = env[LOCAL_RESERVATION_TICKET_ENV_VAR];
  if (typeof raw !== 'string') return undefined;
  const ticket = raw.trim();
  if (ticket === '') return undefined;
  reservationTicketConsumed = true;
  return ticket;
}

/**
 * Test seam: clear the in-process single-use state so a fresh registration
 * sees an unconsumed ticket. Never called on the production path (a pane is
 * a fresh process; the ticket is spent at most once per process lifetime).
 */
export function resetReservationTicketState(): void {
  reservationTicketConsumed = false;
}

/**
 * True when the outgoing headers already carry an explicit reservation header
 * (any casing — providers may pass the canonical or lower-case form).
 */
function hasExplicitReservationHeader(headers: MutableHeaders): boolean {
  const name = LOCAL_RESERVATION_HEADER.toLowerCase();
  return Object.keys(headers ?? {}).some((key) => key.toLowerCase() === name);
}

/**
 * Inject the pane's single-use reservation ticket into the outgoing headers
 * (WL-0MXSIH134009QTG6 AC1): `X-Local-Reservation: <ticket>` on the FIRST
 * request only, never overriding an explicitly-set reservation header (an
 * explicit header consumes the pane's one send — the ticket is spent either
 * way, so a later request never injects it). Fail-open: absent/blank env, an
 * already-consumed ticket or a broken header map leave the request untouched.
 */
function injectReservationTicket(headers: MutableHeaders): void {
  const ticket = takeReservationTicket();
  if (ticket === undefined) return;
  if (hasExplicitReservationHeader(headers)) return;
  headers[LOCAL_RESERVATION_HEADER] = ticket;
}

/** The extension context fields this module reads (kept loose for tests). */
interface RouteContext {
  cwd?: string;
  model?: { id?: string; baseUrl?: string };
  sessionManager?: { getSessionId?: () => string };
  signal?: AbortSignal;
}

/** Read the pi session id from a context, never throwing. */
function safeSessionId(ctx: RouteContext | undefined): string | undefined {
  try {
    return ctx?.sessionManager?.getSessionId?.() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * Register the per-turn local-preference hooks on a pi extension instance.
 *
 * - `before_provider_headers` — inject `X-Local-Preference` from
 *   `HERDR_LOCAL_PREFERENCE` on every request (read per request, never
 *   cached, so a re-launched session is never stale), AND inject the pane's
 *   single-use reservation ticket as `X-Local-Reservation` on its FIRST
 *   request only (WL-0MXSIH134009QTG6 AC1 — the header the proxy's claim
 *   step keys on; never re-sent, never overriding an explicit header);
 * - `after_provider_response` — parse `X-Local-Route` /
 *   `X-Local-Fallback-Reason` and append one bounded route-log line,
 *   carrying the session id, model and forwarded reservation ticket.
 *
 * Both hooks are no-ops when the knob is unset (byte-identical requests, no
 * log) and never throw. The ticket injection is independent of the preference
 * knob — it keys on `PI_LOCAL_RESERVATION_TICKET` alone. @param pi - The pi
 * extension API. @param admissionDeps - Injectable time/IO seams for the
 * admission gate (tests only).
 */
export function registerLocalPreference(
  pi: ExtensionAPI,
  admissionDeps?: AdmissionDeps,
): void {
  pi.on('before_provider_headers', (event) => {
    try {
      const headers = event.headers as MutableHeaders;
      const preference = resolveLocalPreference();
      if (preference !== undefined) {
        headers[LOCAL_PREFERENCE_HEADER] = preference;
      }
      // WL-0MXSIH134009QTG6 AC1: the granted ticket rides the FIRST request
      // as `X-Local-Reservation` — independent of the preference knob, single-
      // use, never overriding an explicit header. Fail-open.
      injectReservationTicket(headers);
    } catch {
      // fail-open: a broken header hook must never break a request (C4-AC3)
    }
  });

  // Per-turn admission deferral (WL-0MX6O1BP6005LK8K): a `local-preferred`
  // pane asks the proxy's own estimator before each request and waits out a
  // refusal, so contention DEFERS the turn instead of failing it with a 429.
  // Fail-open: anything unusable returns without touching the request.
  pi.on('before_provider_request', async (event, ctx) => {
    try {
      if (resolveLocalPreference() !== 'local-preferred') return;
      const routeCtx = ctx as unknown as RouteContext | undefined;
      const reserveUrl = resolveAdmissionUrl(routeCtx?.model?.baseUrl);
      if (reserveUrl === undefined) return;
      const statusUrl = resolveStatusUrl(routeCtx?.model?.baseUrl);

      const payload = (event as { payload?: unknown }).payload;
      const sessionId = safeSessionId(routeCtx);
      const outcome = await awaitAdmission({
        reserveUrl,
        ...(statusUrl !== undefined ? { statusUrl } : {}),
        estimatedTokens: estimatePromptTokens(payload),
        ...(sessionId !== undefined ? { sessionId } : {}),
        maxWaitMs: resolveAdmissionMaxWaitMs(),
        ...(routeCtx?.signal !== undefined ? { signal: routeCtx.signal } : {}),
        ...(admissionDeps !== undefined ? { deps: admissionDeps } : {}),
      });
      if (!outcome.deferred) return;

      const cwd = routeCtx?.cwd;
      if (cwd === undefined || cwd === '') return;
      const entry = buildDeferralLogEntry({
        sessionId,
        preference: 'local-preferred',
        model: routeCtx?.model?.id,
        attempts: outcome.attempts,
        waitedMs: outcome.waitedMs,
        ...(outcome.lastRetryAfterS !== undefined
          ? { retryAfterS: outcome.lastRetryAfterS }
          : {}),
        ...(outcome.lastProjectedWaitS !== undefined
          ? { projectedWaitS: outcome.lastProjectedWaitS }
          : {}),
        ...(outcome.lastReason !== undefined ? { reason: outcome.lastReason } : {}),
        ...(outcome.phase !== undefined ? { phase: outcome.phase } : {}),
        ...(outcome.nonHealable === true ? { nonHealable: true } : {}),
      });
      if (entry !== null) void recordRouteEntry(cwd, entry);
    } catch {
      // fail-open: the deferral gate must never break a turn
    }
  });

  pi.on('after_provider_response', (event, ctx) => {
    try {
      const preference = resolveLocalPreference();
      // No knob → no header was sent, so there is no per-turn preference
      // evidence to record (C4-AC3: no behaviour change).
      if (preference === undefined) return;

      const headers = (event.headers ?? {}) as Record<string, string>;
      const { route, fallbackReason } = readRouteHeaders(headers);
      const routeCtx = ctx as unknown as RouteContext | undefined;
      const cwd = routeCtx?.cwd;
      if (cwd === undefined || cwd === '') return;

      const entry = buildRouteLogEntry({
        sessionId: safeSessionId(routeCtx),
        preference,
        model: routeCtx?.model?.id,
        ticket: process.env[LOCAL_RESERVATION_TICKET_ENV_VAR],
        route,
        fallbackReason,
      });
      if (entry === null) return;

      // Fire-and-forget: the response stream must never wait on the log, and
      // a write failure is swallowed (fail-open).
      void recordRouteEntry(cwd, entry);
    } catch {
      // fail-open: route capture must never break a turn (C4-AC3)
    }
  });
}
