/**
 * packages/herdr/src/host-identity.ts — stable, fail-open machine identity for
 * the downtime dispatcher (WL-0MX3LR5JE002Z4PS).
 *
 * ## Why this module exists
 *
 * Cross-host fairness is measured from the llama-proxy's structured log, but its
 * general `local_dispatch_outcome` / lease events carry `session` and **not**
 * `client_ip`, so per-host local slot-seconds could not be computed without a
 * proxy change (WL-0MWNYIL3Y0093GY0 attributed 39 sessions to no host). This
 * module gives the dispatcher's OWN records a stable host identifier, so the
 * proxy's session-keyed evidence can be joined to a host through
 * `sessionId`/`paneId` (see `cross-host-slot-fairness.ts`).
 *
 * ## Derivation (documented so an operator can reproduce it)
 *
 * Resolution has, in order:
 *
 *  1. **Persisted UUID** — `~/.herdr/downtime/host-id`. One token, read and
 *     validated on startup; when absent it is created ONCE with an exclusive
 *     create (`O_EXCL`), so two dispatcher instances racing on first run agree
 *     on the same value. The file survives process restarts and pane
 *     restarts, which is what makes the id stable.
 *  2. **Hostname fallback** — when the file cannot be read or created (a
 *     read-only home, a corrupt file the operator must repair, …) a normalised
 *     `os.hostname()` yields `host:<hostname>`. Stable in the normal case, and
 *     honest about its derivation.
 *  3. **Absent** — when neither resolves, there is NO id. The field stays absent
 *     rather than becoming the string `unknown`, because a fabricated identity
 *     would corrupt per-host attribution.
 *
 * The OS hostname is recorded alongside the id (`hostName`) when it resolves, so
 * an auditor can map a `hostId` to the proxy's `client_ip` by other means.
 *
 * ## Fail-open by construction
 *
 * Every filesystem and hostname read is wrapped: a resolution failure yields
 * `null` and never an exception, so host observability can never delay, block
 * or refuse a dispatch. Resolution happens ONCE per process (in `index.ts`); the
 * per-entry `dispatchHostFields()` is a pure projection of the cached ambient
 * identity, so the dispatch hot path pays no subprocess, network or filesystem
 * cost.
 *
 * The module deliberately mirrors `source-identity.ts` (the resolve-once,
 * ambient, spread-on-every-entry pattern) so the two identities behave the same
 * way and a reader who knows one knows the other.
 */

import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir, hostname as osHostname } from 'node:os';
import { join } from 'node:path';

/** Directory (under the operator's home) that holds the persisted host id. */
export const HOST_IDENTITY_DIR = join('.herdr', 'downtime');

/** File name of the persisted host id inside {@link HOST_IDENTITY_DIR}. */
export const HOST_IDENTITY_FILE = 'host-id';

/** Prefix on a hostname-derived id, so its derivation is obvious in a log. */
export const HOSTNAME_HOST_ID_PREFIX = 'host:';

/**
 * A persisted host id is one printable token. Deliberately permissive enough to
 * let an operator pin a value by hand, strict enough that a stray file (a
 * JSON blob, an empty file, whitespace) is rejected rather than trusted.
 */
const HOST_ID_TOKEN = /^[A-Za-z0-9._:-]{1,128}$/;

/** Shape of the host identity recorded for one dispatcher process. */
export interface RuntimeHostIdentity {
  /** The stable host identifier (a UUID, or `host:<name>` on the fallback). */
  hostId: string;
  /** How the id was derived (documented above). */
  derivation: 'persisted-uuid' | 'hostname';
  /** The normalised OS hostname when it resolves (never fabricated). */
  hostName?: string;
}

/** Injectable seams for {@link resolveHostIdentity} (tests and callers). */
export interface HostIdentityDeps {
  /** Home directory that holds `.herdr/downtime/host-id`; defaults to `os.homedir()`. */
  homeDir?: string;
  /** OS hostname provider; defaults to `os.hostname()`. */
  hostname?: () => string;
  /** UUID generator used on first run; defaults to `crypto.randomUUID`. */
  createUuid?: () => string;
  /** Reads the persisted id as text; defaults to `fs.readFileSync` (utf8). */
  readFile?: (path: string) => string;
  /** Creates the containing directory; defaults to `fs.mkdirSync({recursive:true})`. */
  ensureDir?: (dir: string) => void;
  /**
   * Writes the id with an EXCLUSIVE create so two racing instances cannot
   * clobber each other; defaults to `fs.writeFileSync(path, data, {flag:'wx'})`.
   * Must throw a `code: 'EEXIST'` error when the file already exists.
   */
  writeFileExclusive?: (path: string, contents: string) => void;
}

/** The identity fields attached to coordination/dispatch log entries. */
export interface HostIdentityFields {
  /** Stable host identifier (absent when unresolved). */
  hostId?: string;
  /** Normalised OS hostname for auditor mapping to the proxy `client_ip` (absent when unresolved). */
  hostName?: string;
}

/** Normalise a hostname into a stable, log-safe token, or `undefined`. */
export function normaliseHostname(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === '') return undefined;
  // Replace anything outside the safe token set so the value cannot break a
  // JSONL line or a query. Collapsing runs keeps it deterministic.
  const safe = trimmed.replace(/[^a-z0-9._:-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe === '' ? undefined : safe;
}

/** The directory holding the persisted host id for a home directory. */
export function hostIdentityDir(homeDir: string): string {
  return join(homeDir, HOST_IDENTITY_DIR);
}

/** The persisted-id file path for a home directory. */
export function hostIdentityPath(homeDir: string): string {
  return join(hostIdentityDir(homeDir), HOST_IDENTITY_FILE);
}

/** Validate a persisted id token; returns the trimmed token or `null`. */
export function parsePersistedHostId(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return HOST_ID_TOKEN.test(trimmed) ? trimmed : null;
}

/** Default exclusive write: create, never overwrite. */
function defaultWriteFileExclusive(path: string, contents: string): void {
  writeFileSync(path, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
}

/** Default persisted-id read. */
function defaultReadFile(path: string): string {
  return readFileSync(path, 'utf8');
}

/** True for a filesystem "already exists" error (the exclusive-create race). */
function isAlreadyExists(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { code?: unknown }).code === 'EEXIST'
  );
}

/**
 * Resolve the stable host identity for this machine. Pure w.r.t. its seams and
 * totally fail-open: any read/write/hostname failure degrades to the next
 * derivation, and a total failure yields `null` (never a throw, never a
 * fabricated id).
 *
 * Resolution is intended to run ONCE per process — callers cache the result in
 * the ambient identity below. It is not safe to call per tick (it may touch the
 * filesystem on first run).
 */
export function resolveHostIdentity(deps: HostIdentityDeps = {}): RuntimeHostIdentity | null {
  const home = deps.homeDir ?? safeHomeDir();
  const readFile = deps.readFile ?? defaultReadFile;
  const ensureDir = deps.ensureDir ?? ((dir: string) => mkdirSync(dir, { recursive: true }));
  const writeExclusive = deps.writeFileExclusive ?? defaultWriteFileExclusive;
  const hostName = normaliseHostname(safeHostname(deps.hostname));
  const withName = (base: { hostId: string; derivation: RuntimeHostIdentity['derivation'] }) =>
    hostName === undefined ? base : { ...base, hostName };

  if (home !== undefined) {
    const path = hostIdentityPath(home);
    // 1a. An existing persisted id wins outright.
    const existing = safeReadPersisted(path, readFile);
    if (existing !== null) {
      return withName({ hostId: existing, derivation: 'persisted-uuid' });
    }
    // 1b. Create one exactly once. A racing instance's EEXIST means IT won:
    // re-read so both processes agree on the same id.
    try {
      const uuid = (deps.createUuid ?? randomUUID)();
      ensureDir(hostIdentityDir(home));
      writeExclusive(path, `${uuid}\n`);
      // Only trust what we can read back; a write that produced nothing usable
      // falls through to the hostname rather than inventing an id.
      const written = safeReadPersisted(path, readFile);
      if (written !== null) {
        return withName({ hostId: written, derivation: 'persisted-uuid' });
      }
    } catch (err) {
      if (isAlreadyExists(err)) {
        const raced = safeReadPersisted(path, readFile);
        if (raced !== null) {
          return withName({ hostId: raced, derivation: 'persisted-uuid' });
        }
      }
      // Any other failure → the hostname fallback below.
    }
  }

  // 2. Hostname fallback — a real, reproducible machine identity.
  if (hostName !== undefined) {
    return { hostId: `${HOSTNAME_HOST_ID_PREFIX}${hostName}`, derivation: 'hostname', hostName };
  }

  // 3. Absent — honest, never a fabricated id.
  return null;
}

/** `os.homedir()` behind a guard (a broken environment must not throw). */
function safeHomeDir(): string | undefined {
  try {
    const home = homedir();
    return typeof home === 'string' && home !== '' ? home : undefined;
  } catch {
    return undefined;
  }
}

/** The hostname provider behind a guard, tolerating a throwing override. */
function safeHostname(provider?: () => string): string | undefined {
  try {
    return (provider ?? osHostname)();
  } catch {
    return undefined;
  }
}

/** Read + validate the persisted id, swallowing every failure. */
function safeReadPersisted(
  path: string,
  readFile: (path: string) => string,
): string | null {
  try {
    return parsePersistedHostId(readFile(path));
  } catch {
    return null;
  }
}

/** Project an identity onto log fields (`null` → `{}`). */
export function hostIdentityFields(
  identity: RuntimeHostIdentity | null,
): HostIdentityFields {
  if (identity === null) return {};
  return {
    hostId: identity.hostId,
    ...(identity.hostName !== undefined ? { hostName: identity.hostName } : {}),
  };
}

// ── Ambient dispatcher host identity ─────────────────────────────────
// One dispatcher runs per plugin pane process, and every pane on a machine
// shares the same host id. An ambient holder (configured ONCE by the production
// wiring in `index.ts`) keeps the dozens of log-write sites free of a threaded
// parameter, and defaults to `null` so tests and any unwired caller see the
// exact pre-feature log shape.

let dispatcherHostIdentity: RuntimeHostIdentity | null = null;

/**
 * Configure the host identity attached to every coordination-log and dispatch
 * record written by this process. Production calls this once at dispatcher
 * start; tests may pin it and must restore it with
 * {@link resetDispatcherHostIdentityForTests}.
 */
export function configureDispatcherHostIdentity(identity: RuntimeHostIdentity | null): void {
  dispatcherHostIdentity = identity;
}

/** The configured ambient identity (`null` when host observability is off). */
export function getDispatcherHostIdentity(): RuntimeHostIdentity | null {
  return dispatcherHostIdentity;
}

/**
 * The host fields to spread into a log entry for this process. A pure
 * projection of the cached ambient identity — no I/O, no subprocess — so it is
 * safe on the dispatch hot path.
 */
export function dispatchHostFields(): HostIdentityFields {
  return hostIdentityFields(dispatcherHostIdentity);
}

/**
 * Spread the ambient host fields onto a log entry/event (WL-0MX3LR5JE002Z4PS).
 * An explicit host field on the entry wins, matching `appendCoordinationLogEntry`'s
 * source-field precedence. The generic keeps the caller's concrete type, so a
 * stamped event still satisfies its declared `hostId?`/`hostName?` contract.
 */
export function withHostIdentity<T extends object>(entry: T): T & HostIdentityFields {
  return { ...dispatchHostFields(), ...entry };
}

/** Reset the ambient identity to its default (tests). */
export function resetDispatcherHostIdentityForTests(): void {
  dispatcherHostIdentity = null;
}
