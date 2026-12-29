/**
 * local-preference.test.ts — Pi Worklog extension per-turn local preference
 * (WL-0MVLJTV03000KIQZ, parent WL-0MVIKRFP0005JDL8 AC4, slice C4).
 *
 * The llama-proxy honours a per-request locality preference:
 *   `X-Local-Preference: local-preferred | remote-ok`
 * and reports the route it actually took on responses:
 *   `X-Local-Route` / `X-Local-Fallback-Reason`.
 *
 * This extension module:
 *   - turns the pane-launch env var `HERDR_LOCAL_PREFERENCE` into the
 *     `X-Local-Preference` provider request header on every request
 *     (C4-AC1);
 *   - parses the response route headers and appends ONE bounded JSONL
 *     route-log line per response to `<cwd>/.worklog/local-route.log`
 *     (C4-AC2), carrying the pi session id and reservation ticket when
 *     forwarded (C4-AC4);
 *   - is fail-open (C4-AC3): an unset/invalid knob injects no header
 *     (byte-identical request), absent/malformed route headers write no
 *     log entry, and a capture/write failure never breaks a turn.
 *
 * The retired `local-only` spelling is NOT an alias (WL-0MVSI1S5P003UAMB):
 * it resolves to `undefined` like any other invalid value, so it sends no
 * header and writes no route log.
 *
 * These specs were authored first (test-first). Pure functions are tested
 * directly; the registered hook behaviour is tested through a mock pi API.
 *
 * Run: npx vitest run packages/tui/extensions/local-preference/local-preference.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** Non-literal specifier so the not-yet-created module is loaded dynamically. */
const MODULE_SPECIFIER = './local-preference.js';

type LocalPreference = 'local-preferred' | 'remote-ok';

interface RouteLogEntry {
  at?: string;
  sessionId?: string;
  preference?: LocalPreference;
  route?: string;
  fallbackReason?: string;
  model?: string;
  ticket?: string;
}

interface LocalPreferenceModule {
  LOCAL_PREFERENCE_ENV_VAR: string;
  LOCAL_PREFERENCE_HEADER: string;
  LOCAL_RESERVATION_HEADER: string;
  LOCAL_RESERVATION_TICKET_ENV_VAR: string;
  resetReservationTicketState(): void;
  LOCAL_ROUTE_HEADER: string;
  LOCAL_FALLBACK_REASON_HEADER: string;
  LOCAL_ROUTE_LOG_FILE: string;
  LOCAL_ROUTE_LOG_MAX_ENTRIES: number;
  resolveLocalPreference(
    env?: Record<string, string | undefined>,
  ): LocalPreference | undefined;
  readRouteHeaders(headers: Record<string, string>): {
    route?: string;
    fallbackReason?: string;
  };
  buildRouteLogEntry(opts: {
    sessionId?: string;
    preference?: LocalPreference;
    model?: string;
    ticket?: string;
    at?: string;
    route?: string;
    fallbackReason?: string;
  }): RouteLogEntry | null;
  appendRouteLogEntry(cwd: string, entry: RouteLogEntry): Promise<void>;
  registerLocalPreference(pi: {
    on(event: string, handler: (event: Record<string, unknown>, ctx?: unknown) => void): () => void;
  }): void;
}

async function loadModule(): Promise<LocalPreferenceModule> {
  return (await import(MODULE_SPECIFIER)) as unknown as LocalPreferenceModule;
}

const ENV_VAR = 'HERDR_LOCAL_PREFERENCE';
const originalEnvValue = process.env[ENV_VAR];

const tempDirs: string[] = [];

function makeTempCwd(): string {
  const dir = mkdtempSync(join(tmpdir(), 'local-pref-test-'));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  delete process.env[ENV_VAR];
  delete process.env.PI_LOCAL_RESERVATION_TICKET;
});

afterEach(() => {
  if (originalEnvValue === undefined) {
    delete process.env[ENV_VAR];
  } else {
    process.env[ENV_VAR] = originalEnvValue;
  }
  delete process.env.PI_LOCAL_RESERVATION_TICKET;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Constants (C1-pinned contract) ──────────────────────────────────────

describe('wire contract constants (C1-pinned)', () => {
  it('pins the env var, request header and response headers', async () => {
    const m = await loadModule();
    expect(m.LOCAL_PREFERENCE_ENV_VAR).toBe('HERDR_LOCAL_PREFERENCE');
    expect(m.LOCAL_PREFERENCE_HEADER).toBe('X-Local-Preference');
    expect(m.LOCAL_ROUTE_HEADER).toBe('X-Local-Route');
    expect(m.LOCAL_FALLBACK_REASON_HEADER).toBe('X-Local-Fallback-Reason');
  });

  it('pins the bounded route-log location and cap (C4-AC2)', async () => {
    const m = await loadModule();
    expect(m.LOCAL_ROUTE_LOG_FILE).toBe('local-route.log');
    expect(m.LOCAL_ROUTE_LOG_MAX_ENTRIES).toBe(2000);
  });
});

// ── Preference resolution (C4-AC1) ─────────────────────────────────────

describe('resolveLocalPreference (C4-AC1)', () => {
  it('accepts both preference values verbatim', async () => {
    const { resolveLocalPreference } = await loadModule();
    expect(resolveLocalPreference({ [ENV_VAR]: 'local-preferred' })).toBe('local-preferred');
    expect(resolveLocalPreference({ [ENV_VAR]: 'remote-ok' })).toBe('remote-ok');
  });

  it('returns undefined when the variable is unset or empty (fail-open)', async () => {
    const { resolveLocalPreference } = await loadModule();
    expect(resolveLocalPreference({})).toBeUndefined();
    expect(resolveLocalPreference({ [ENV_VAR]: '' })).toBeUndefined();
  });

  it('rejects the retired local-only spelling — no alias, no normalisation', async () => {
    const { resolveLocalPreference } = await loadModule();
    expect(resolveLocalPreference({ [ENV_VAR]: 'local-only' })).toBeUndefined();
    expect(resolveLocalPreference({ [ENV_VAR]: ' local-only' })).toBeUndefined();
    expect(resolveLocalPreference({ [ENV_VAR]: 'local-only ' })).toBeUndefined();
    expect(resolveLocalPreference({ [ENV_VAR]: 'local_only' })).toBeUndefined();
  });

  it('rejects any other value (never invents a preference)', async () => {
    const { resolveLocalPreference } = await loadModule();
    for (const invalid of [
      'LOCAL',
      'local',
      'remote',
      'both',
      'auto',
      'local-preferred ',
      ' local-preferred',
      'Local-Preferred',
    ]) {
      expect(resolveLocalPreference({ [ENV_VAR]: invalid })).toBeUndefined();
    }
  });
});

// ── Response header parsing (C4-AC2) ───────────────────────────────────

describe('readRouteHeaders (C4-AC2)', () => {
  it('finds the route and fallback-reason headers case-insensitively', async () => {
    const { readRouteHeaders } = await loadModule();
    expect(
      readRouteHeaders({ 'x-local-route': 'local', 'X-Local-Fallback-Reason': 'queue-full' }),
    ).toEqual({ route: 'local', fallbackReason: 'queue-full' });
    expect(
      readRouteHeaders({ 'X-Local-Route': 'remote:opencode-go' }),
    ).toEqual({ route: 'remote:opencode-go' });
  });

  it('returns nothing for absent or blank headers (malformed → no entry)', async () => {
    const { readRouteHeaders } = await loadModule();
    expect(readRouteHeaders({ 'content-type': 'application/json' })).toEqual({});
    expect(readRouteHeaders({ 'x-local-route': '   ' })).toEqual({});
    expect(readRouteHeaders({ 'x-local-fallback-reason': '' })).toEqual({});
  });
});

// ── Route-log entry building (C4-AC2/AC4) ──────────────────────────────

describe('buildRouteLogEntry (C4-AC2/AC4)', () => {
  it('builds a full entry when route headers are present', async () => {
    const { buildRouteLogEntry } = await loadModule();
    const entry = buildRouteLogEntry({
      sessionId: 'herdr-1-2-3',
      preference: 'local-preferred',
      model: 'local-qwen3',
      ticket: 'tkt-1',
      at: '2026-01-01T00:00:00.000Z',
      route: 'local',
      fallbackReason: 'queue-full',
    });
    expect(entry).toEqual({
      at: '2026-01-01T00:00:00.000Z',
      sessionId: 'herdr-1-2-3',
      preference: 'local-preferred',
      model: 'local-qwen3',
      ticket: 'tkt-1',
      route: 'local',
      fallbackReason: 'queue-full',
    });
  });

  it('returns null when neither route header is present (absent → no entry)', async () => {
    const { buildRouteLogEntry } = await loadModule();
    expect(
      buildRouteLogEntry({ sessionId: 's1', at: 'x', route: undefined, fallbackReason: undefined }),
    ).toBeNull();
    expect(
      buildRouteLogEntry({ sessionId: 's1', at: 'x', fallbackReason: '   ' }),
    ).toBeNull();
  });
});

// ── Bounded route log (C4-AC2) ─────────────────────────────────────────

describe('appendRouteLogEntry (C4-AC2)', () => {
  it('appends one JSONL line per response under .worklog/', async () => {
    const { appendRouteLogEntry, LOCAL_ROUTE_LOG_FILE } = await loadModule();
    const cwd = makeTempCwd();
    await appendRouteLogEntry(cwd, {
      at: '2026-01-01T00:00:00.000Z',
      sessionId: 'herdr-1',
      preference: 'local-preferred',
      route: 'local',
    });
    await appendRouteLogEntry(cwd, {
      at: '2026-01-01T00:00:01.000Z',
      sessionId: 'herdr-1',
      preference: 'local-preferred',
      route: 'remote:opencode-go',
      fallbackReason: 'stall_after_reasoning',
    });
    const lines = readFileSync(join(cwd, '.worklog', LOCAL_ROUTE_LOG_FILE), 'utf8')
      .split('\n')
      .filter((ln) => ln.trim() !== '');
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toMatchObject({ route: 'local', sessionId: 'herdr-1' });
    expect(JSON.parse(lines[1])).toMatchObject({
      route: 'remote:opencode-go',
      fallbackReason: 'stall_after_reasoning',
    });
  });

  it('rolls the file back to the cap (2000 entries), keeping the newest', async () => {
    const { appendRouteLogEntry, LOCAL_ROUTE_LOG_FILE, LOCAL_ROUTE_LOG_MAX_ENTRIES } =
      await loadModule();
    const cwd = makeTempCwd();
    // Pre-seed a FULL log (appending 2000 lines one at a time would rewrite
    // the file 2000 times — the trim path only needs a full file + 2 appends).
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    const seeded = Array.from({ length: LOCAL_ROUTE_LOG_MAX_ENTRIES }, (_, i) =>
      JSON.stringify({ at: `t${i}`, sessionId: 's', route: 'local' }),
    );
    writeFileSync(join(cwd, '.worklog', LOCAL_ROUTE_LOG_FILE), seeded.join('\n') + '\n');

    await appendRouteLogEntry(cwd, { at: 'newest-1', sessionId: 's', route: 'local' });
    await appendRouteLogEntry(cwd, { at: 'newest-2', sessionId: 's', route: 'local' });

    const lines = readFileSync(join(cwd, '.worklog', LOCAL_ROUTE_LOG_FILE), 'utf8')
      .split('\n')
      .filter((ln) => ln.trim() !== '');
    expect(lines).toHaveLength(LOCAL_ROUTE_LOG_MAX_ENTRIES);
    // Newest entries survive; the two oldest seeds rolled off.
    expect(JSON.parse(lines[lines.length - 1])).toMatchObject({ at: 'newest-2' });
    expect(JSON.parse(lines[0])).toMatchObject({ at: 't2' });
  });
});

// ── X-Local-Reservation ticket injection (WL-0MXSIH134009QTG6 AC1) ─────
//
// A dispatched pane is granted a single-use reservation ticket
// (`PI_LOCAL_RESERVATION_TICKET`, forwarded by herdr as `--reservation-ticket`).
// The pane's FIRST provider request must carry it as `X-Local-Reservation` so
// the proxy can claim the reservation; later turns must NEVER reuse it.

describe('X-Local-Reservation ticket injection (WL-0MXSIH134009QTG6 AC1)', () => {
  const TICKET_ENV = 'PI_LOCAL_RESERVATION_TICKET';

  /** Register a fresh hook set with the in-process ticket state reset. */
  async function registerFresh(): Promise<{
    mod: LocalPreferenceModule;
    handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => void>;
  }> {
    const mod = await loadModule();
    mod.resetReservationTicketState();
    const handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => void> = {};
    mod.registerLocalPreference({
      on: (event, handler) => {
        handlers[event] = handler;
        return () => {
          delete handlers[event];
        };
      },
    });
    return { mod, handlers };
  }

  it('pins the reservation header and ticket env-var contract', async () => {
    const { mod } = await registerFresh();
    expect(mod.LOCAL_RESERVATION_HEADER).toBe('X-Local-Reservation');
    expect(mod.LOCAL_RESERVATION_TICKET_ENV_VAR).toBe(TICKET_ENV);
  });

  it('AC1: the first request carries the granted ticket; later requests never reuse it', async () => {
    const { handlers } = await registerFresh();
    process.env[TICKET_ENV] = 'tkt-first-request';

    const h1: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h1 });
    expect(h1['X-Local-Reservation']).toBe('tkt-first-request');

    // Second (and every later) request in the same pane: the ticket is
    // single-use — consumed by the first request, never re-sent.
    const h2: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h2 });
    expect(h2['X-Local-Reservation']).toBeUndefined();

    // The env var is NOT deleted (the route log still correlates on it);
    // the single-use rule is enforced in-process.
    expect(process.env[TICKET_ENV]).toBe('tkt-first-request');
  });

  it('AC1: injection is independent of the preference knob (no knob, ticket still sent)', async () => {
    const { handlers } = await registerFresh();
    // HERDR_LOCAL_PREFERENCE deliberately unset — a dispatched pane always
    // has one, but the ticket must never depend on the preference knob.
    delete process.env[ENV_VAR];
    process.env[TICKET_ENV] = 'tkt-no-knob';

    const h: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h });
    expect(h['X-Local-Reservation']).toBe('tkt-no-knob');
    expect(h['X-Local-Preference']).toBeUndefined();
  });

  it('AC1: never overrides an explicitly set X-Local-Reservation header (any casing)', async () => {
    const { handlers } = await registerFresh();
    process.env[TICKET_ENV] = 'tkt-explicit';

    const lower: Record<string, string | null> = {
      'content-type': 'application/json',
      'x-local-reservation': 'explicit-ticket',
    };
    handlers.before_provider_headers({ headers: lower });
    expect(lower['x-local-reservation']).toBe('explicit-ticket');
    expect(lower['X-Local-Reservation']).toBeUndefined();

    // The explicit header consumed the pane's single send: even a later
    // request WITHOUT an explicit header never injects the env ticket.
    const later: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: later });
    expect(later['X-Local-Reservation']).toBeUndefined();
  });

  it('AC1: absent, empty or blank ticket env injects nothing (fail-open)', async () => {
    const { handlers } = await registerFresh();

    const hNone: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: hNone });
    expect(hNone['X-Local-Reservation']).toBeUndefined();

    process.env[TICKET_ENV] = '';
    const hEmpty: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: hEmpty });
    expect(hEmpty['X-Local-Reservation']).toBeUndefined();

    process.env[TICKET_ENV] = '   ';
    const hBlank: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: hBlank });
    expect(hBlank['X-Local-Reservation']).toBeUndefined();
  });

  it('AC1: the preference header and the ticket travel together on the first request', async () => {
    const { handlers } = await registerFresh();
    process.env[ENV_VAR] = 'local-preferred';
    process.env[TICKET_ENV] = 'tkt-both';

    const h: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h });
    expect(h['X-Local-Preference']).toBe('local-preferred');
    expect(h['X-Local-Reservation']).toBe('tkt-both');
  });
});

// ── Hook registration (C4-AC1/AC3) ─────────────────────────────────────

describe('registerLocalPreference hooks', () => {
  interface MockPi {
    on(event: string, handler: (event: Record<string, unknown>, ctx?: unknown) => void): () => void;
  }

  async function register(): Promise<{
    handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => void>;
    on: MockPi['on'];
  }> {
    const { registerLocalPreference } = await loadModule();
    const handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => void> = {};
    const on: MockPi['on'] = (event, handler) => {
      handlers[event] = handler;
      return () => {
        delete handlers[event];
      };
    };
    registerLocalPreference({ on });
    return { handlers, on };
  }

  function ctx(cwd: string): Record<string, unknown> {
    return {
      cwd,
      model: { id: 'local-qwen3' },
      sessionManager: { getSessionId: () => 'herdr-42' },
    };
  }

  it('injects X-Local-Preference for both values (C4-AC1)', async () => {
    const { handlers } = await register();
    process.env[ENV_VAR] = 'local-preferred';
    const h1: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h1 });
    expect(h1['X-Local-Preference']).toBe('local-preferred');

    process.env[ENV_VAR] = 'remote-ok';
    const h2: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h2 });
    expect(h2['X-Local-Preference']).toBe('remote-ok');
  });

  it('uses the canonical header name and leaves other request headers intact', async () => {
    const { handlers } = await register();
    process.env[ENV_VAR] = 'local-preferred';
    const headers: Record<string, string | null> = {
      'content-type': 'application/json',
      'x-local-preference': null,
    };
    handlers.before_provider_headers({ headers });
    // The wire name is exactly `X-Local-Preference` (C1-pinned), and the
    // lower-case carrier is left untouched.
    expect(headers['X-Local-Preference']).toBe('local-preferred');
    expect(headers['x-local-preference']).toBeNull();
    expect(headers['content-type']).toBe('application/json');
  });

  it('leaves the request untouched when the knob is absent, empty or invalid (C4-AC3)', async () => {
    const { handlers } = await register();
    const h = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h });
    expect(h).toEqual({ 'content-type': 'application/json' });

    process.env[ENV_VAR] = '';
    const hEmpty = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: hEmpty });
    expect(hEmpty).toEqual({ 'content-type': 'application/json' });

    process.env[ENV_VAR] = 'locale-only';
    const h2 = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers: h2 });
    expect(h2).toEqual({ 'content-type': 'application/json' });
  });

  it('treats the retired local-only value as invalid — no header, no route log', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    process.env[ENV_VAR] = 'local-only';

    const headers: Record<string, string | null> = { 'content-type': 'application/json' };
    handlers.before_provider_headers({ headers });
    expect(headers).toEqual({ 'content-type': 'application/json' });

    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response({ status: 200, headers: { 'x-local-route': 'local' } }, ctx(cwd));
    // Give any accidental async append a chance to land, then assert absence.
    await new Promise((r) => setTimeout(r, 50));
    expect(() =>
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8'),
    ).toThrow();
  });

  it('writes one route-log line per response with session id, model and ticket (C4-AC4)', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    process.env[ENV_VAR] = 'local-preferred';
    process.env.PI_LOCAL_RESERVATION_TICKET = 'tkt-granted-1';
    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response(
      { status: 200, headers: { 'x-local-route': 'local' } },
      ctx(cwd),
    );
    // The append is async — allow microtasks to settle.
    await vi.waitFor(() => {
      const raw = readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8');
      expect(raw).toContain('"route":"local"');
    });
    const line = JSON.parse(
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8').trim(),
    );
    expect(line.sessionId).toBe('herdr-42');
    expect(line.model).toBe('local-qwen3');
    expect(line.ticket).toBe('tkt-granted-1');
    expect(line.preference).toBe('local-preferred');
  });

  it('writes the entry for a headless (pi -p) print-mode ctx with no UI (WL-0MVTN5M3E007DU9Z)', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    process.env[ENV_VAR] = 'local-preferred';

    // The ctx pi delivers on the `-p` (print) path: mode "print", no UI, and
    // cwd/model/sessionManager resolved from the headless session.
    // (WL-0MVTN5M3E007DU9Z recorded a headless turn that produced no line; the
    // real cause was a turn whose only responses were refusals, not a missing
    // ctx.) A UI access throws here, so a hook that starts depending on TUI
    // context fails loudly instead of going quiet in headless dispatches.
    const headlessCtx = {
      mode: 'print',
      cwd,
      get ui(): never {
        throw new Error('no UI in a headless session');
      },
      hasUI: () => false,
      model: { id: 'plan' },
      sessionManager: {
        getSessionId: () => '01a187e9-2e34-72c3-b1b0-cf42d269c1a0',
      },
    };

    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response(
      { status: 200, headers: { 'x-local-route': 'local' } },
      headlessCtx,
    );

    // Fire-and-forget write: it must land without the caller awaiting it.
    await vi.waitFor(() => {
      const raw = readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8');
      expect(raw).toContain('"route":"local"');
    });
    const line = JSON.parse(
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8').trim(),
    );
    // The same evidence an interactive pane records, so a headless dispatch
    // turn can be audited through the route log (the item's motivation).
    expect(line).toMatchObject({
      sessionId: '01a187e9-2e34-72c3-b1b0-cf42d269c1a0',
      preference: 'local-preferred',
      route: 'local',
      model: 'plan',
    });
  });

  it('records preference "remote-ok" in the route log for a remote-ok pane (WL-0MVNUHWH500196K1 AC4)', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    process.env[ENV_VAR] = 'remote-ok';
    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response(
      { status: 200, headers: { 'x-local-route': 'remote:opencode-go' } },
      ctx(cwd),
    );
    // The append is async — allow microtasks to settle.
    await vi.waitFor(() => {
      const raw = readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8');
      expect(raw).toContain('"route":"remote:opencode-go"');
    });
    const line = JSON.parse(
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8').trim(),
    );
    // The observable route log matches the default downtime preference.
    expect(line.preference).toBe('remote-ok');
  });

  it('writes no entry when no route header is present, even with the knob set (C4-AC2)', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    process.env[ENV_VAR] = 'local-preferred';
    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response({ status: 200, headers: { 'content-type': 'application/json' } }, ctx(cwd));
    // Give any accidental async append a chance to land, then assert absence.
    await new Promise((r) => setTimeout(r, 50));
    expect(() =>
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8'),
    ).toThrow();
  });

  it('writes no entry when the knob is unset (no header, no log — C4-AC3)', async () => {
    const { handlers } = await register();
    const cwd = makeTempCwd();
    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    response({ status: 200, headers: { 'x-local-route': 'local' } }, ctx(cwd));
    await new Promise((r) => setTimeout(r, 50));
    expect(() =>
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8'),
    ).toThrow();
  });

  it('never throws on a capture or write failure (C4-AC3)', async () => {
    const { handlers } = await register();
    process.env[ENV_VAR] = 'local-preferred';
    const response = handlers.after_provider_response as (
      event: Record<string, unknown>,
      c: unknown,
    ) => void;
    // Unwritable cwd must not break the turn.
    expect(() =>
      response({ status: 200, headers: { 'x-local-route': 'local' } }, ctx('/nonexistent-root-none')),
    ).not.toThrow();
    // A malformed ctx (no session manager) must not break the turn either.
    expect(() =>
      response(
        { status: 200, headers: { 'x-local-route': 'local' } },
        { cwd: makeTempCwd() },
      ),
    ).not.toThrow();
  });
});

// ── Per-turn admission gate (WL-0MX6O1BP6005LK8K) ───────────────────────
//
// The dispatch-time reservation is single-use and covers only a pane's FIRST
// provider request, so turns 2..N arrive unreserved and are refused by the
// proxy's admission guard (measured: 38 refusals in 7.5 h on this host). The
// gate below asks the proxy's OWN estimator (`POST /llama/local/reserve`
// with `dry_run: true`) before each request and waits out a refusal instead
// of letting the turn fail with a 429.
//
// Fail-open is mandatory: no knob, no baseUrl, an older proxy, a network
// error or an unusable body must leave the request unmodified and un-delayed.

describe('resolveAdmissionUrl (AC8)', () => {
  it('derives the reserve endpoint from the model baseUrl origin', async () => {
    const { resolveAdmissionUrl } = await loadModule();
    expect(resolveAdmissionUrl('http://192.168.0.199:8000/v1')).toBe(
      'http://192.168.0.199:8000/llama/local/reserve',
    );
    expect(resolveAdmissionUrl('http://proxy.local:8000')).toBe(
      'http://proxy.local:8000/llama/local/reserve',
    );
    expect(resolveAdmissionUrl('http://proxy.local:8000/v1/')).toBe(
      'http://proxy.local:8000/llama/local/reserve',
    );
  });

  it('returns undefined for an absent or unparseable baseUrl (gate inert)', async () => {
    const { resolveAdmissionUrl } = await loadModule();
    expect(resolveAdmissionUrl(undefined)).toBeUndefined();
    expect(resolveAdmissionUrl('')).toBeUndefined();
    expect(resolveAdmissionUrl('not-a-url')).toBeUndefined();
  });
});

describe('estimatePromptTokens (AC6)', () => {
  it('estimates from the serialised payload, floored at 1', async () => {
    const { estimatePromptTokens } = await loadModule();
    const payload = { messages: [{ role: 'user', content: 'x'.repeat(400) }] };
    const estimate = estimatePromptTokens(payload);
    expect(Number.isFinite(estimate)).toBe(true);
    expect(estimate).toBeGreaterThan(50);
    expect(estimate).toBeLessThan(400);
  });

  it('floors at 1 for an empty or unserialisable payload', async () => {
    const { estimatePromptTokens } = await loadModule();
    expect(estimatePromptTokens({})).toBe(1);
    expect(estimatePromptTokens(undefined)).toBe(1);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    expect(estimatePromptTokens(circular)).toBe(1);
  });
});

describe('resolveAdmissionMaxWaitMs (AC4)', () => {
  it('defaults to 300 s and honours a valid override', async () => {
    const m = await loadModule();
    expect(m.ADMISSION_MAX_WAIT_ENV_VAR).toBe('HERDR_LOCAL_ADMISSION_MAX_WAIT_S');
    expect(m.resolveAdmissionMaxWaitMs({})).toBe(300_000);
    expect(m.resolveAdmissionMaxWaitMs({ [m.ADMISSION_MAX_WAIT_ENV_VAR]: '45' })).toBe(45_000);
  });

  it('falls open to the default on an invalid override', async () => {
    const m = await loadModule();
    for (const bad of ['', 'abc', '0', '-5', 'NaN']) {
      expect(m.resolveAdmissionMaxWaitMs({ [m.ADMISSION_MAX_WAIT_ENV_VAR]: bad })).toBe(300_000);
    }
  });
});

// The wire contract of a REFUSAL (WL-0MX6SP3Y0008USZ0): the proxy answers a
// refused reserve with HTTP 429 and a JSON body, whose wait key is
// `retry_after_s` and whose projected-wait key is `queue_eta_s`. A 200 body
// with `admit: false` stays supported and `projected_wait_s` remains the
// admit-body key. Both shapes must defer; anything else fails open.
describe('parseAdmissionVerdict refusal wire contract (AC2)', () => {
  it('reads projected_wait_s on an ADMIT body', async () => {
    const { parseAdmissionVerdict } = (await loadModule()) as unknown as {
      parseAdmissionVerdict(body: unknown): Record<string, unknown> | undefined;
    };
    expect(parseAdmissionVerdict({ admit: true, projected_wait_s: 21.8 })).toEqual({
      admit: true,
      projectedWaitS: 21.8,
    });
    // A `queue_eta_s` on an admit body is not the admit projection.
    expect(parseAdmissionVerdict({ admit: true, queue_eta_s: 9 })).toEqual({ admit: true });
  });

  it('reads retry_after_s and queue_eta_s on a REFUSAL body', async () => {
    const { parseAdmissionVerdict } = (await loadModule()) as unknown as {
      parseAdmissionVerdict(body: unknown): Record<string, unknown> | undefined;
    };
    expect(
      parseAdmissionVerdict({
        admit: false,
        reason: 'saturated',
        retry_after_s: 4,
        queue_eta_s: 33,
      }),
    ).toEqual({ admit: false, retryAfterS: 4, projectedWaitS: 33, reason: 'saturated' });
  });

  it('never reads projected_wait_s on a refusal — it is the admit-body key', async () => {
    const { parseAdmissionVerdict } = (await loadModule()) as unknown as {
      parseAdmissionVerdict(body: unknown): Record<string, unknown> | undefined;
    };
    expect(
      parseAdmissionVerdict({ admit: false, retry_after_s: 4, projected_wait_s: 999 }),
    ).toEqual({ admit: false, retryAfterS: 4 });
  });

  it('rejects a refusal without a usable retry_after_s (fail open, never invent one)', async () => {
    const { parseAdmissionVerdict } = (await loadModule()) as unknown as {
      parseAdmissionVerdict(body: unknown): Record<string, unknown> | undefined;
    };
    for (const body of [
      { admit: false, queue_eta_s: 33 },
      { admit: false, retry_after_s: 0, queue_eta_s: 33 },
      { admit: false, retry_after_s: -2 },
      { admit: false, retry_after_s: '5' },
      { admit: false, retry_after_s: Number.POSITIVE_INFINITY },
      { admit: false, retry_after_s: Number.NaN },
    ]) {
      expect(parseAdmissionVerdict(body)).toBeUndefined();
    }
  });

  it('rejects a non-boolean admit and a non-object body', async () => {
    const { parseAdmissionVerdict } = (await loadModule()) as unknown as {
      parseAdmissionVerdict(body: unknown): Record<string, unknown> | undefined;
    };
    expect(parseAdmissionVerdict({ retry_after_s: 4 })).toBeUndefined();
    expect(parseAdmissionVerdict({ admit: 'no', retry_after_s: 4 })).toBeUndefined();
    expect(parseAdmissionVerdict(null)).toBeUndefined();
  });
});

describe('awaitAdmission (AC2/AC3/AC4/AC5)', () => {
  /** Build an injectable fetch returning the given bodies in order. */
  function fetchSequence(
    bodies: Array<{ status?: number; json: unknown } | 'network-error'>,
  ): { fetchImpl: typeof fetch; calls: Array<{ url: string; body: unknown }> } {
    const calls: Array<{ url: string; body: unknown }> = [];
    let index = 0;
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const spec = bodies[Math.min(index, bodies.length - 1)];
      index += 1;
      calls.push({ url: String(input), body: JSON.parse(String(init?.body ?? '{}')) });
      if (spec === 'network-error') throw new Error('ECONNREFUSED');
      const status = spec.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => spec.json,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  function deps(fetchImpl: typeof fetch) {
    const sleeps: number[] = [];
    let clock = 0;
    return {
      deps: {
        fetchImpl,
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
      sleeps,
    };
  }

  it('proceeds immediately when the proxy admits (AC2)', async () => {
    const { fetchImpl, calls } = fetchSequence([{ json: { admit: true, projected_wait_s: 2 } }]);
    const d = deps(fetchImpl);
    const outcome = await loadModule().then((m) =>
      m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 120,
        maxWaitMs: 300_000,
        deps: d.deps,
      }),
    );
    expect(outcome.deferred).toBe(false);
    expect(outcome.exhausted).toBe(false);
    expect(outcome.attempts).toBe(1);
    expect(outcome.waitedMs).toBe(0);
    expect(d.sleeps).toEqual([]);
    expect(calls[0].body).toEqual({ estimated_tokens: 120, dry_run: true });
  });

  it('waits retry_after_s and re-checks until admitted (AC3)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      { json: { admit: false, reason: 'prefill-eta', retry_after_s: 7, queue_eta_s: 277 } },
      { json: { admit: false, reason: 'prefill-eta', retry_after_s: 3, queue_eta_s: 90 } },
      { json: { admit: true } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls).toHaveLength(3);
    expect(d.sleeps).toEqual([7_000, 3_000]);
    expect(outcome.attempts).toBe(3);
    expect(outcome.waitedMs).toBe(10_000);
    expect(outcome.deferred).toBe(true);
    expect(outcome.exhausted).toBe(false);
    expect(outcome.lastReason).toBe('prefill-eta');
    // The LAST refusal's projection (the first reported 277 s).
    expect(outcome.lastProjectedWaitS).toBe(90);
    // AC8: a reserve refusal is an occupancy deferral.
    expect(outcome.phase).toBe('occupancy');
  });

  it('stops at the wait budget and reports exhaustion, without a huge sleep (AC4)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      { json: { admit: false, reason: 'prefill-eta', retry_after_s: 400 } },
      { json: { admit: false, reason: 'prefill-eta', retry_after_s: 400 } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 60_000,
      deps: d.deps,
    });
    expect(outcome.exhausted).toBe(true);
    expect(outcome.deferred).toBe(true);
    expect(calls).toHaveLength(1);
    expect(d.sleeps).toEqual([]);
    expect(outcome.waitedMs).toBe(0);
  });

  it('does not spin when the verdict carries no usable retry_after_s (AC5)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      { json: { admit: false, reason: 'prefill-eta' } },
      { json: { admit: false, reason: 'prefill-eta' } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls).toHaveLength(1);
    expect(outcome.exhausted).toBe(false);
    expect(outcome.failOpen).toBe(true);
  });

  it('fails open on an older proxy (404) and on a network error (AC5)', async () => {
    const m = await loadModule();
    for (const spec of [{ status: 404, json: { detail: 'Not Found' } }, 'network-error'] as const) {
      const { fetchImpl, calls } = fetchSequence([spec]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      expect(calls).toHaveLength(1);
      expect(outcome.failOpen).toBe(true);
      expect(outcome.exhausted).toBe(false);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('fails open on a malformed body and never throws (AC5)', async () => {
    const m = await loadModule();
    for (const body of [{}, { admit: 'yes' }, null, { admit: false, retry_after_s: 'soon' }]) {
      const { fetchImpl } = fetchSequence([{ json: body }]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      expect(outcome.failOpen).toBe(true);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('defers on a real 429 refusal body (AC1)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      {
        status: 429,
        json: { admit: false, reason: 'saturated', retry_after_s: 4, queue_eta_s: 33 },
      },
      { json: { admit: true } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls).toHaveLength(2);
    expect(d.sleeps).toEqual([4_000]);
    expect(outcome.deferred).toBe(true);
    expect(outcome.failOpen).toBe(false);
    expect(outcome.exhausted).toBe(false);
    expect(outcome.attempts).toBe(2);
    expect(outcome.waitedMs).toBe(4_000);
    // AC2: the refusal's wait is `retry_after_s`, its projection `queue_eta_s`.
    expect(outcome.lastRetryAfterS).toBe(4);
    expect(outcome.lastProjectedWaitS).toBe(33);
    expect(outcome.lastReason).toBe('saturated');
  });

  it('treats a 429 refusal exactly like a 200 admit:false body (AC1)', async () => {
    const m = await loadModule();
    const refusal = { admit: false, reason: 'saturated', retry_after_s: 6, queue_eta_s: 45 };
    const shapes: Array<{ status: number; sleeps: number[]; deferred: boolean }> = [];
    for (const status of [429, 200]) {
      const { fetchImpl } = fetchSequence([{ status, json: refusal }, { json: { admit: true } }]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      shapes.push({
        status,
        sleeps: d.sleeps,
        deferred: outcome.deferred,
      });
      expect(outcome.lastProjectedWaitS).toBe(45);
      expect(outcome.failOpen).toBe(false);
    }
    // Neither refusal shape is a transport failure: both wait identically.
    expect(shapes[0]).toEqual({ status: 429, sleeps: [6_000], deferred: true });
    expect(shapes[1]).toEqual({ status: 200, sleeps: [6_000], deferred: true });
  });

  it('fails open on a non-429 non-2xx response and on an unparseable 429 (AC1)', async () => {
    const m = await loadModule();
    const specs = [
      { status: 404, json: { detail: 'Not Found' } },
      { status: 405, json: { detail: 'Method Not Allowed' } },
      { status: 500, json: { detail: 'boom' } },
      { status: 429, json: { detail: 'not a verdict' } },
      { status: 429, json: null },
    ];
    for (const spec of specs) {
      const { fetchImpl, calls } = fetchSequence([spec]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      expect(calls).toHaveLength(1);
      expect(d.sleeps).toEqual([]);
      expect(outcome.failOpen).toBe(true);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('fails open on a 429 whose retry_after_s is absent or unusable (AC1/AC2)', async () => {
    const m = await loadModule();
    for (const body of [
      { admit: false, reason: 'saturated', queue_eta_s: 33 },
      { admit: false, reason: 'saturated', retry_after_s: 0, queue_eta_s: 33 },
      { admit: false, reason: 'saturated', retry_after_s: 'soon', queue_eta_s: 33 },
      { admit: false, reason: 'saturated', retry_after_s: -1, queue_eta_s: 33 },
    ]) {
      const { fetchImpl, calls } = fetchSequence([{ status: 429, json: body }]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      // No invented default, no sleep, no hot loop.
      expect(calls).toHaveLength(1);
      expect(d.sleeps).toEqual([]);
      expect(outcome.deferred).toBe(false);
      expect(outcome.failOpen).toBe(true);
    }
  });

  it('sends session_id in the probe body when the caller supplies one (AC5)', async () => {
    const { fetchImpl, calls } = fetchSequence([{ json: { admit: true } }]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 120,
      sessionId: '01a187e9-2e34-72c3-b1b0-cf42d269c1a0',
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls[0].body).toEqual({
      estimated_tokens: 120,
      dry_run: true,
      session_id: '01a187e9-2e34-72c3-b1b0-cf42d269c1a0',
    });
  });

  it('omits session_id when the caller has none, and still probes (AC5)', async () => {
    const m = await loadModule();
    for (const sessionId of [undefined, '']) {
      const { fetchImpl, calls } = fetchSequence([{ json: { admit: true } }]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 120,
        ...(sessionId !== undefined ? { sessionId } : {}),
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      expect(calls).toHaveLength(1);
      expect(calls[0].body).toEqual({ estimated_tokens: 120, dry_run: true });
      expect(outcome.failOpen).toBe(false);
    }
  });

  // ── Non-healable send-anyway + probe floor (WL-0MX6SP6ZD0094V9K, AC3/AC4) ──
  //
  // `prefill_budget_exceeded`, `context_too_large` and
  // `prefill_eta_exceeds_capacity` come back with `retry_after_s: 1` because
  // the hint is `ceil(eta - budget)`; waiting cannot heal them. The correct
  // client move is SEND ANYWAY with no sleep and no further probe. Every
  // other (healable) refusal keeps waiting, floored at
  // ADMISSION_MIN_PROBE_INTERVAL_MS so `retry_after_s: 1` cannot spin the
  // loop, with the budget check using the floored value.

  it('pins the non-healable vocabulary and the probe floor (AC3/AC4)', async () => {
    const m = (await loadModule()) as unknown as {
      NON_HEALABLE_REFUSAL_REASONS: readonly string[];
      ADMISSION_MIN_PROBE_INTERVAL_MS: number;
    };
    // The only reasons the client acts on, in one auditable, adjustable tuple.
    expect(m.NON_HEALABLE_REFUSAL_REASONS).toEqual([
      'prefill_budget_exceeded',
      'context_too_large',
      'prefill_eta_exceeds_capacity',
    ]);
    // Default floor = the proxy's 1 s `retry_after_s` floor.
    expect(m.ADMISSION_MIN_PROBE_INTERVAL_MS).toBe(1_000);
  });

  it('sends anyway on every non-healable refusal: zero sleeps, zero further probes (AC3)', async () => {
    const m = (await loadModule()) as unknown as {
      NON_HEALABLE_REFUSAL_REASONS: readonly string[];
      awaitAdmission(opts: Record<string, unknown>): Promise<Record<string, unknown>>;
    };
    for (const reason of m.NON_HEALABLE_REFUSAL_REASONS) {
      const { fetchImpl, calls } = fetchSequence([
        // `retry_after_s: 1` — the exact hint that cannot heal these reasons.
        { status: 429, json: { admit: false, reason, retry_after_s: 1, queue_eta_s: 0 } },
        { json: { admit: true } },
      ]);
      const d = deps(fetchImpl);
      const outcome = await m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        estimatedTokens: 900,
        maxWaitMs: 300_000,
        deps: d.deps,
      });
      // Sent anyway: exactly one probe, no sleep, no re-probe.
      expect(calls).toHaveLength(1);
      expect(d.sleeps).toEqual([]);
      expect(outcome.deferred).toBe(true);
      expect(outcome.exhausted).toBe(false);
      expect(outcome.failOpen).toBe(false);
      expect(outcome.nonHealable).toBe(true);
      // The verbatim reason is recorded, never normalised.
      expect(outcome.lastReason).toBe(reason);
    }
  });

  it('still waits a healable refusal (the floor does not make it send anyway) (AC3)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      { status: 429, json: { admit: false, reason: 'saturated', retry_after_s: 1 } },
      { json: { admit: true } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls).toHaveLength(2);
    expect(d.sleeps).toEqual([1_000]);
    expect(outcome.nonHealable).toBeUndefined();
    expect(outcome.failOpen).toBe(false);
  });

  it('floors a sub-second retry_after_s at ADMISSION_MIN_PROBE_INTERVAL_MS (AC4)', async () => {
    const { fetchImpl, calls } = fetchSequence([
      { status: 429, json: { admit: false, reason: 'saturated', retry_after_s: 0.5 } },
      { json: { admit: true } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 300_000,
      deps: d.deps,
    });
    expect(calls).toHaveLength(2);
    // max(0.5 * 1000, 1000) = 1000 — never a sub-floor inter-probe gap.
    expect(d.sleeps).toEqual([1_000]);
    expect(outcome.waitedMs).toBe(1_000);
  });

  it('uses the floored wait in the budget check, so the floor cannot overshoot the budget (AC4)', async () => {
    // The natural 500 ms would fit an 800 ms budget, but the floored 1000 ms
    // must stop the loop instead of sleeping past the budget.
    const { fetchImpl, calls } = fetchSequence([
      { status: 429, json: { admit: false, reason: 'saturated', retry_after_s: 0.5 } },
    ]);
    const d = deps(fetchImpl);
    const m = await loadModule();
    const outcome = await m.awaitAdmission({
      reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
      estimatedTokens: 21,
      maxWaitMs: 800,
      deps: d.deps,
    });
    expect(calls).toHaveLength(1);
    expect(d.sleeps).toEqual([]);
    expect(outcome.exhausted).toBe(true);
    expect(outcome.deferred).toBe(true);
  });

  it('builds a send-anyway deferral entry with the verbatim reason and marker (AC3)', async () => {
    const { buildDeferralLogEntry } = (await loadModule()) as unknown as {
      buildDeferralLogEntry(opts: Record<string, unknown>): {
        deferred?: Record<string, unknown>;
      } | null;
    };
    const entry = buildDeferralLogEntry({
      sessionId: 'herdr-gate',
      preference: 'local-preferred',
      model: 'local-qwen3',
      at: '2026-01-01T00:00:00.000Z',
      attempts: 1,
      waitedMs: 0,
      reason: 'context_too_large',
      nonHealable: true,
    });
    expect(entry?.deferred).toEqual({
      attempts: 1,
      waitedMs: 0,
      reason: 'context_too_large',
      nonHealable: true,
    });
    // A healable (waited) deferral carries no send-anyway marker.
    const waited = buildDeferralLogEntry({
      attempts: 2,
      waitedMs: 4_000,
      reason: 'saturated',
      retryAfterS: 4,
    });
    expect(waited?.deferred).not.toHaveProperty('nonHealable');
  });
});

// ── Deferral evidence phase (WL-0MX6SPB9Y003DFF2, AC8) ────────────────────
//
// A deferral line must answer the operator's question — was this turn held
// back by a route cooldown or by slot contention? The deferral object
// therefore carries an explicit `phase` beside the verbatim `reason`:
// `route-cooldown` when the gate waited on `/llama/local/status`,
// `occupancy` when it waited on a reserve refusal. The LAST wait wins, so a
// refusal that follows a cooldown wait is an occupancy deferral (its
// verbatim reason is what the operator acts on). `nonHealable: true` still
// marks a send-anyway.

describe('deferral evidence phase (AC8)', () => {
  type Build = (opts: Record<string, unknown>) => {
    deferred?: Record<string, unknown>;
  } | null;

  it('emits `route-cooldown` for a cooldown deferral with no refusal reason', async () => {
    const { buildDeferralLogEntry } = (await loadModule()) as unknown as {
      buildDeferralLogEntry: Build;
    };
    const entry = buildDeferralLogEntry({
      sessionId: 'herdr-gate',
      preference: 'local-preferred',
      at: '2026-01-01T00:00:00.000Z',
      attempts: 1,
      waitedMs: 12_000,
      phase: 'route-cooldown',
    });
    expect(entry?.deferred).toEqual({
      attempts: 1,
      waitedMs: 12_000,
      phase: 'route-cooldown',
    });
    // A cooldown deferral has no occupancy reason to report.
    expect(entry?.deferred).not.toHaveProperty('reason');
  });

  it('emits `occupancy` beside the verbatim refusal reason', async () => {
    const { buildDeferralLogEntry } = (await loadModule()) as unknown as {
      buildDeferralLogEntry: Build;
    };
    const entry = buildDeferralLogEntry({
      attempts: 2,
      waitedMs: 5_000,
      retryAfterS: 5,
      projectedWaitS: 277,
      reason: 'prefill-eta',
      phase: 'occupancy',
    });
    expect(entry?.deferred).toEqual({
      attempts: 2,
      waitedMs: 5_000,
      retryAfterS: 5,
      projectedWaitS: 277,
      reason: 'prefill-eta',
      phase: 'occupancy',
    });
  });

  it('marks a send-anyway with the verbatim reason and the occupancy phase', async () => {
    const { buildDeferralLogEntry } = (await loadModule()) as unknown as {
      buildDeferralLogEntry: Build;
    };
    const entry = buildDeferralLogEntry({
      attempts: 1,
      waitedMs: 0,
      reason: 'prefill_budget_exceeded',
      phase: 'occupancy',
      nonHealable: true,
    });
    expect(entry?.deferred).toEqual({
      attempts: 1,
      waitedMs: 0,
      reason: 'prefill_budget_exceeded',
      phase: 'occupancy',
      nonHealable: true,
    });
  });

  it('keeps the rest of the evidence shape unchanged', async () => {
    const { buildDeferralLogEntry } = (await loadModule()) as unknown as {
      buildDeferralLogEntry: Build;
    };
    // `phase` is additive: an entry built without one keeps the old shape.
    const withoutPhase = buildDeferralLogEntry({
      attempts: 2,
      waitedMs: 4_000,
    });
    expect(withoutPhase?.deferred).toEqual({ attempts: 2, waitedMs: 4_000 });
    // The < 1 attempt guard still wins over every new field.
    expect(
      buildDeferralLogEntry({
        attempts: 0,
        waitedMs: 1_000,
        phase: 'route-cooldown',
        nonHealable: true,
      }),
    ).toBeNull();
  });

  it('reports the phase on the gate outcome, with the last wait winning', async () => {
    const fetched = (bodies: Array<{ status?: number; json: unknown }>): typeof fetch => {
      let index = 0;
      return (async () => {
        const spec = bodies[Math.min(index, bodies.length - 1)];
        index += 1;
        const status = spec.status ?? 200;
        return {
          ok: status >= 200 && status < 300,
          status,
          json: async () => spec.json,
        } as unknown as Response;
      }) as unknown as typeof fetch;
    };
    const deps = (fetchImpl: typeof fetch) => ({
      fetchImpl,
      now: () => 0,
      sleep: async () => undefined,
    });
    const m = await loadModule();
    const admission = (statusUrl: string | undefined, fetchImpl: typeof fetch) =>
      m.awaitAdmission({
        reserveUrl: 'http://proxy.test:8000/llama/local/reserve',
        ...(statusUrl !== undefined ? { statusUrl } : {}),
        estimatedTokens: 21,
        maxWaitMs: 300_000,
        deps: deps(fetchImpl),
      });

    const occupancy = await admission(
      undefined,
      fetched([
        { status: 429, json: { admit: false, reason: 'saturated', retry_after_s: 1 } },
        { json: { admit: true } },
      ]),
    );
    expect(occupancy.phase).toBe('occupancy');

    const cooldown = await admission(
      'http://proxy.test:8000/llama/local/status',
      fetched([
        { json: { local_route_available: false, local_route_cooldown_remaining_s: 9 } },
        { json: { local_route_available: true } },
        { json: { admit: true } },
      ]),
    );
    expect(cooldown.phase).toBe('route-cooldown');

    // A refusal after the cooldown wait: the LAST wait wins, so the line
    // names occupancy while `waitedMs` still covers both waits.
    const both = await admission(
      'http://proxy.test:8000/llama/local/status',
      fetched([
        { json: { local_route_available: false, local_route_cooldown_remaining_s: 9 } },
        { json: { local_route_available: true } },
        { status: 429, json: { admit: false, reason: 'saturated', retry_after_s: 6 } },
        { json: { admit: true } },
      ]),
    );
    expect(both.phase).toBe('occupancy');
    expect(both.waitedMs).toBe(15_000);

    // An admitted turn is not a deferral: it carries no phase at all.
    const admitted = await admission(undefined, fetched([{ json: { admit: true } }]));
    expect(admitted.deferred).toBe(false);
    expect(admitted.phase).toBeUndefined();
  });
});

// ── Route cooldown pre-check (WL-0MX6SP7PO0039896, AC6/AC7) ───────────────
//
// `/reserve` considers only occupancy, so during a route cooldown it answers
// `admit: true` and the very next request is refused with
// `local_provider_cooldown`. Before the FIRST probe the gate therefore reads
// `GET <origin>/llama/local/status`: `local_route_available === false` waits
// `local_route_cooldown_remaining_s` within the same total budget, re-reads
// once, then probes. The pre-check is an optimisation, never a gate: every
// unreadable/unknown/over-budget/aborted path probes immediately and throws
// nothing.

describe('resolveStatusUrl (AC6)', () => {
  it('derives the status endpoint from the same origin as the reserve endpoint', async () => {
    const m = (await loadModule()) as unknown as {
      ADMISSION_STATUS_PATH: string;
      resolveStatusUrl(baseUrl?: string): string | undefined;
    };
    expect(m.ADMISSION_STATUS_PATH).toBe('/llama/local/status');
    expect(m.resolveStatusUrl('http://192.168.0.199:8000/v1')).toBe(
      'http://192.168.0.199:8000/llama/local/status',
    );
    expect(m.resolveStatusUrl('http://proxy.local:8000/v1/')).toBe(
      'http://proxy.local:8000/llama/local/status',
    );
  });

  it('returns undefined for an absent or unparseable baseUrl (fail-open)', async () => {
    const m = (await loadModule()) as unknown as {
      resolveStatusUrl(baseUrl?: string): string | undefined;
    };
    expect(m.resolveStatusUrl(undefined)).toBeUndefined();
    expect(m.resolveStatusUrl('')).toBeUndefined();
    expect(m.resolveStatusUrl('not-a-url')).toBeUndefined();
  });
});

describe('parseRouteStatus (AC6/AC7)', () => {
  it('reads a disabled route and a positive cooldown', async () => {
    const { parseRouteStatus } = (await loadModule()) as unknown as {
      parseRouteStatus(body: unknown): Record<string, unknown> | undefined;
    };
    expect(
      parseRouteStatus({ local_route_available: false, local_route_cooldown_remaining_s: 12 }),
    ).toEqual({ available: false, cooldownRemainingS: 12 });
    expect(parseRouteStatus({ local_route_available: true })).toEqual({ available: true });
  });

  it('ignores absent, unknown or unusable route fields (probe as today)', async () => {
    const { parseRouteStatus } = (await loadModule()) as unknown as {
      parseRouteStatus(body: unknown): Record<string, unknown> | undefined;
    };
    expect(parseRouteStatus({})).toEqual({});
    expect(parseRouteStatus({ local_route_available: 'maybe' })).toEqual({});
    expect(parseRouteStatus({ local_route_available: false })).toEqual({ available: false });
    // A non-positive/non-numeric cooldown is not a usable timer: no wait.
    for (const cooldown of [0, -3, '12', null, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        parseRouteStatus({
          local_route_available: false,
          local_route_cooldown_remaining_s: cooldown,
        }),
      ).toEqual({ available: false });
    }
  });

  it('rejects a non-object body', async () => {
    const { parseRouteStatus } = (await loadModule()) as unknown as {
      parseRouteStatus(body: unknown): Record<string, unknown> | undefined;
    };
    expect(parseRouteStatus(null)).toBeUndefined();
    expect(parseRouteStatus('not-json')).toBeUndefined();
    expect(parseRouteStatus(undefined)).toBeUndefined();
  });
});

describe('awaitAdmission route cooldown pre-check (AC6/AC7)', () => {
  const STATUS_URL = 'http://proxy.test:8000/llama/local/status';
  const RESERVE_URL = 'http://proxy.test:8000/llama/local/reserve';

  type Spec = { status?: number; json: unknown } | 'network-error';
  interface RouteCall {
    url: string;
    method: string;
    body?: unknown;
    signal?: unknown;
  }

  /** Route the fetch stub by URL so a status read and a probe are separable. */
  function routedFetch(handlers: {
    status?: (call: number) => Spec;
    reserve?: (call: number) => Spec;
  }): { fetchImpl: typeof fetch; calls: RouteCall[] } {
    const calls: RouteCall[] = [];
    let statusCalls = 0;
    let reserveCalls = 0;
    const fetchImpl = (async (input: unknown, init?: RequestInit) => {
      const url = String(input);
      const isStatus = url === STATUS_URL;
      calls.push({
        url,
        method: init?.method ?? 'GET',
        ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
        signal: init?.signal,
      });
      const spec = isStatus
        ? (handlers.status ?? (() => ({ json: { local_route_available: true } })))(statusCalls++)
        : (handlers.reserve ?? (() => ({ json: { admit: true } })))(reserveCalls++);
      if (spec === 'network-error') throw new Error('ECONNREFUSED');
      const status = spec.status ?? 200;
      return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => spec.json,
      } as unknown as Response;
    }) as unknown as typeof fetch;
    return { fetchImpl, calls };
  }

  function deps(fetchImpl: typeof fetch) {
    const sleeps: number[] = [];
    let clock = 0;
    return {
      deps: {
        fetchImpl,
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
      sleeps,
    };
  }

  async function gate(opts: {
    deps: Record<string, unknown>;
    statusUrl?: string;
    maxWaitMs?: number;
    signal?: AbortSignal;
  }) {
    const m = await loadModule();
    return m.awaitAdmission({
      reserveUrl: RESERVE_URL,
      ...(opts.statusUrl !== undefined ? { statusUrl: opts.statusUrl } : {}),
      estimatedTokens: 21,
      maxWaitMs: opts.maxWaitMs ?? 300_000,
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
      deps: opts.deps,
    });
  }

  it('waits the cooldown, re-reads once, then probes (AC6)', async () => {
    const { fetchImpl, calls } = routedFetch({
      status: (call) => ({
        json:
          call === 0
            ? { local_route_available: false, local_route_cooldown_remaining_s: 12 }
            : { local_route_available: true },
      }),
      reserve: () => ({ json: { admit: true } }),
    });
    const d = deps(fetchImpl);
    const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });

    expect(d.sleeps).toEqual([12_000]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${STATUS_URL}`,
      `GET ${STATUS_URL}`,
      `POST ${RESERVE_URL}`,
    ]);
    // The cooldown wait is real deferral: it is counted in the budget and
    // reported through the existing evidence fields.
    expect(outcome.deferred).toBe(true);
    expect(outcome.waitedMs).toBe(12_000);
    expect(outcome.cooldownWaitMs).toBe(12_000);
    expect(outcome.attempts).toBe(1);
    expect(outcome.failOpen).toBe(false);
    expect(outcome.exhausted).toBe(false);
    // AC8: the cooldown deferral names its own phase.
    expect(outcome.phase).toBe('route-cooldown');
  });

  it('marks the last wait: a refusal after the cooldown wait is occupancy (AC8)', async () => {
    const { fetchImpl } = routedFetch({
      status: (call) => ({
        json:
          call === 0
            ? { local_route_available: false, local_route_cooldown_remaining_s: 4 }
            : { local_route_available: true },
      }),
      reserve: (call) =>
        call === 0
          ? {
              status: 429,
              json: { admit: false, reason: 'saturated', retry_after_s: 3 },
            }
          : { json: { admit: true } },
    });
    const d = deps(fetchImpl);
    const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });

    expect(d.sleeps).toEqual([4_000, 3_000]);
    expect(outcome.deferred).toBe(true);
    expect(outcome.lastReason).toBe('saturated');
    expect(outcome.phase).toBe('occupancy');
  });

  it('carries the same timeout/abort handling on the status read as on the probe (AC6)', async () => {
    const { fetchImpl, calls } = routedFetch({
      status: () => ({ json: { local_route_available: true } }),
    });
    const d = deps(fetchImpl);
    await gate({ statusUrl: STATUS_URL, deps: d.deps });

    expect(calls).toHaveLength(2);
    for (const call of calls) {
      // The per-attempt timeout/abort signal is attached to BOTH reads.
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('probes immediately when the route is available (AC6)', async () => {
    const { fetchImpl, calls } = routedFetch({
      status: () => ({ json: { local_route_available: true } }),
    });
    const d = deps(fetchImpl);
    const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });

    expect(d.sleeps).toEqual([]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${STATUS_URL}`,
      `POST ${RESERVE_URL}`,
    ]);
    expect(outcome.deferred).toBe(false);
    expect(outcome.waitedMs).toBe(0);
    expect(outcome.cooldownWaitMs).toBeUndefined();
  });

  it('probes immediately on absent or unknown route fields (AC7)', async () => {
    const bodies = [
      {},
      { local_route_available: 'maybe' },
      { local_route_cooldown_remaining_s: 30 },
    ];
    for (const body of bodies) {
      const { fetchImpl, calls } = routedFetch({ status: () => ({ json: body }) });
      const d = deps(fetchImpl);
      const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });
      expect(d.sleeps).toEqual([]);
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
      expect(outcome.failOpen).toBe(false);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('probes immediately on a non-positive or unusable cooldown (AC7)', async () => {
    for (const cooldown of [0, -3, '12', null]) {
      const { fetchImpl, calls } = routedFetch({
        status: () => ({
          json: { local_route_available: false, local_route_cooldown_remaining_s: cooldown },
        }),
      });
      const d = deps(fetchImpl);
      const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });
      expect(d.sleeps).toEqual([]);
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('fails open when the status read is unreachable or not-ok (AC7)', async () => {
    for (const spec of [
      'network-error',
      { status: 404, json: { detail: 'Not Found' } },
      { status: 500, json: { detail: 'boom' } },
    ] as const) {
      const { fetchImpl, calls } = routedFetch({ status: () => spec });
      const d = deps(fetchImpl);
      const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });
      expect(d.sleeps).toEqual([]);
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
      expect(outcome.failOpen).toBe(false);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('fails open on a malformed status body, never throwing (AC7)', async () => {
    for (const body of [null, 'not-json', 42]) {
      const { fetchImpl, calls } = routedFetch({ status: () => ({ json: body }) });
      const d = deps(fetchImpl);
      const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });
      expect(d.sleeps).toEqual([]);
      expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
      expect(outcome.deferred).toBe(false);
    }
  });

  it('does not sleep past the total wait budget — it probes instead (AC6)', async () => {
    const { fetchImpl, calls } = routedFetch({
      status: () => ({
        json: { local_route_available: false, local_route_cooldown_remaining_s: 400 },
      }),
    });
    const d = deps(fetchImpl);
    const outcome = await gate({ statusUrl: STATUS_URL, maxWaitMs: 60_000, deps: d.deps });

    expect(d.sleeps).toEqual([]);
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(outcome.deferred).toBe(false);
    expect(outcome.waitedMs).toBe(0);
  });

  it('probes regardless of the re-read outcome — the pre-check is not a gate (AC6)', async () => {
    const { fetchImpl, calls } = routedFetch({
      status: () => ({
        json: { local_route_available: false, local_route_cooldown_remaining_s: 12 },
      }),
    });
    const d = deps(fetchImpl);
    const outcome = await gate({ statusUrl: STATUS_URL, deps: d.deps });

    // Exactly one wait and one re-read: never a polling loop.
    expect(d.sleeps).toEqual([12_000]);
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([
      `GET ${STATUS_URL}`,
      `GET ${STATUS_URL}`,
      `POST ${RESERVE_URL}`,
    ]);
    expect(outcome.attempts).toBe(1);
  });

  it('probes immediately when the turn is already aborted (AC7)', async () => {
    const controller = new AbortController();
    controller.abort();
    const { fetchImpl, calls } = routedFetch({});
    const d = deps(fetchImpl);
    const outcome = await gate({
      statusUrl: STATUS_URL,
      signal: controller.signal,
      deps: d.deps,
    });

    // No status read and no wait: the turn proceeds to the probe.
    expect(d.sleeps).toEqual([]);
    expect(calls.map((c) => c.method)).toEqual(['POST']);
    expect(outcome.deferred).toBe(false);
  });

  it('stops the wait when the turn aborts mid-cooldown and never re-reads (AC7)', async () => {
    const controller = new AbortController();
    const { fetchImpl, calls } = routedFetch({
      status: () => ({
        json: { local_route_available: false, local_route_cooldown_remaining_s: 12 },
      }),
    });
    const sleeps: number[] = [];
    let clock = 0;
    const outcome = await gate({
      statusUrl: STATUS_URL,
      signal: controller.signal,
      deps: {
        fetchImpl,
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
          controller.abort();
        },
      },
    });

    expect(sleeps).toEqual([12_000]);
    // Abort during the wait: no re-read, straight to the probe.
    expect(calls.map((c) => c.method)).toEqual(['GET', 'POST']);
    expect(outcome.deferred).toBe(true);
  });

  it('does not read the status endpoint when no statusUrl is supplied', async () => {
    const { fetchImpl, calls } = routedFetch({});
    const d = deps(fetchImpl);
    const outcome = await gate({ deps: d.deps });

    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual([`POST ${RESERVE_URL}`]);
    expect(outcome.deferred).toBe(false);
  });
});

describe('admission gate wiring (AC1/AC7)', () => {
  interface GateModule extends LocalPreferenceModule {
    ADMISSION_MAX_WAIT_ENV_VAR: string;
    resolveAdmissionUrl(baseUrl?: string): string | undefined;
    estimatePromptTokens(payload: unknown): number;
    resolveAdmissionMaxWaitMs(env?: Record<string, string | undefined>): number;
    buildDeferralLogEntry(opts: {
      sessionId?: string;
      preference?: LocalPreference;
      model?: string;
      at?: string;
      attempts: number;
      waitedMs: number;
      retryAfterS?: number;
      projectedWaitS?: number;
      reason?: string;
      phase?: string;
      nonHealable?: boolean;
    }): Record<string, unknown> | null;
  }

  const PROXY_MODEL = { id: 'code', baseUrl: 'http://proxy.test:8000/v1' };

  async function registerWithDeps(fetchImpl: typeof fetch): Promise<{
    handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => unknown>;
    sleeps: number[];
  }> {
    const m = (await loadModule()) as unknown as GateModule & {
      registerLocalPreference(
        pi: {
          on(event: string, handler: (event: Record<string, unknown>, ctx?: unknown) => unknown): () => void;
        },
        deps?: Record<string, unknown>,
      ): void;
    };
    const handlers: Record<string, (event: Record<string, unknown>, ctx?: unknown) => unknown> = {};
    const sleeps: number[] = [];
    let clock = 0;
    m.registerLocalPreference(
      {
        on(event, handler) {
          handlers[event] = handler;
          return () => {
            delete handlers[event];
          };
        },
      },
      {
        fetchImpl,
        now: () => clock,
        sleep: async (ms: number) => {
          sleeps.push(ms);
          clock += ms;
        },
      },
    );
    return { handlers, sleeps };
  }

  function gateCtx(cwd: string, model: unknown = PROXY_MODEL): Record<string, unknown> {
    return {
      cwd,
      model,
      sessionManager: { getSessionId: () => 'herdr-gate' },
    };
  }

  it('does not probe when the pane is not local-preferred (AC1)', async () => {
    const { fetchImpl, calls } = { fetchImpl: vi.fn(), calls: [] as unknown[] };
    void calls;
    const { handlers } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;

    // Knob unset, then remote-ok, then the retired spelling.
    for (const value of [undefined, 'remote-ok', 'local-only']) {
      if (value === undefined) delete process.env[ENV_VAR];
      else process.env[ENV_VAR] = value;
      await request({ payload: { messages: [] } }, gateCtx(makeTempCwd()));
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('does not probe when the model has no baseUrl (AC8)', async () => {
    const fetchImpl = vi.fn();
    const { handlers } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request({ payload: { messages: [] } }, gateCtx(makeTempCwd(), { id: 'code' }));
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('probes the derived reserve endpoint with a dry run (AC2/AC6)', async () => {
    const fetchImpl = vi.fn(async (input: unknown) =>
      String(input).endsWith('/llama/local/status')
        ? { ok: true, status: 200, json: async () => ({ local_route_available: true }) }
        : { ok: true, status: 200, json: async () => ({ admit: true }) },
    );
    const { handlers } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request(
      { payload: { messages: [{ role: 'user', content: 'hello there' }] } },
      gateCtx(makeTempCwd()),
    );
    // The status pre-check reads first, then the reserve probe runs.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(
      'http://proxy.test:8000/llama/local/status',
    );
    const [url, init] = fetchImpl.mock.calls[1] as [string, RequestInit];
    expect(url).toBe('http://proxy.test:8000/llama/local/reserve');
    const body = JSON.parse(String(init.body)) as {
      dry_run: boolean;
      estimated_tokens: number;
      session_id?: string;
    };
    expect(body.dry_run).toBe(true);
    expect(body.estimated_tokens).toBeGreaterThanOrEqual(1);
    // AC5: the probe is priced against the pi session's cached prefix.
    expect(body.session_id).toBe('herdr-gate');
  });

  it('omits session_id on a ctx without a session manager, and still probes (AC5)', async () => {
    const fetchImpl = vi.fn(async (input: unknown) =>
      String(input).endsWith('/llama/local/status')
        ? { ok: true, status: 200, json: async () => ({ local_route_available: true }) }
        : { ok: true, status: 200, json: async () => ({ admit: true }) },
    );
    const { handlers } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request(
      { payload: { messages: [{ role: 'user', content: 'hello' }] } },
      { cwd: makeTempCwd(), model: PROXY_MODEL },
    );
    const probeCall = fetchImpl.mock.calls.find(([u]) =>
      String(u).endsWith('/llama/local/reserve'),
    ) as [string, RequestInit] | undefined;
    expect(probeCall).toBeDefined();
    const body = JSON.parse(String(probeCall?.[1].body)) as Record<string, unknown>;
    expect(body).not.toHaveProperty('session_id');
    expect(body.dry_run).toBe(true);
  });

  it('waits out a real 429 refusal and records one deferral line (AC1/AC2/AC8)', async () => {
    const cwd = makeTempCwd();
    let reserveCall = 0;
    const fetchImpl = vi.fn(async (input: unknown) => {
      if (String(input).endsWith('/llama/local/status')) {
        return { ok: true, status: 200, json: async () => ({ local_route_available: true }) };
      }
      reserveCall += 1;
      return reserveCall === 1
        ? {
            ok: false,
            status: 429,
            json: async () => ({
              admit: false,
              reason: 'prefill-eta',
              retry_after_s: 5,
              queue_eta_s: 277,
            }),
          }
        : { ok: true, status: 200, json: async () => ({ admit: true }) };
    });
    const { handlers, sleeps } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request({ payload: { messages: [{ role: 'user', content: 'hi' }] } }, gateCtx(cwd));
    // The evidence write is fire-and-forget; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(sleeps).toEqual([5_000]);
    const lines = readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as {
      sessionId?: string;
      preference?: string;
      deferred?: {
        attempts?: number;
        waitedMs?: number;
        projectedWaitS?: number;
        retryAfterS?: number;
        reason?: string;
        phase?: string;
      };
    };
    expect(entry.sessionId).toBe('herdr-gate');
    expect(entry.preference).toBe('local-preferred');
    expect(entry.deferred?.attempts).toBe(2);
    expect(entry.deferred?.waitedMs).toBe(5_000);
    // AC2: both the refusal wait and the `queue_eta_s` projection are recorded.
    expect(entry.deferred?.retryAfterS).toBe(5);
    expect(entry.deferred?.projectedWaitS).toBe(277);
    expect(entry.deferred?.reason).toBe('prefill-eta');
    // AC8: a reserve refusal is an occupancy deferral.
    expect(entry.deferred?.phase).toBe('occupancy');
  });

  it('sends anyway on a non-healable refusal and records the marker (AC3)', async () => {
    const cwd = makeTempCwd();
    const fetchImpl = vi.fn(async (input: unknown) => {
      if (String(input).endsWith('/llama/local/status')) {
        return { ok: true, status: 200, json: async () => ({ local_route_available: true }) };
      }
      return {
        ok: false,
        status: 429,
        json: async () => ({
          admit: false,
          reason: 'context_too_large',
          retry_after_s: 1,
          queue_eta_s: 44,
        }),
      };
    });
    const { handlers, sleeps } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request({ payload: { messages: [{ role: 'user', content: 'hi' }] } }, gateCtx(cwd));
    // The evidence write is fire-and-forget; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Sent anyway: no sleep, a single reserve probe.
    expect(sleeps).toEqual([]);
    const reserveCalls = fetchImpl.mock.calls.filter(([u]) =>
      String(u).endsWith('/llama/local/reserve'),
    );
    expect(reserveCalls).toHaveLength(1);

    const lines = readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '');
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]) as {
      deferred?: {
        attempts?: number;
        waitedMs?: number;
        reason?: string;
        phase?: string;
        nonHealable?: boolean;
      };
    };
    expect(entry.deferred?.attempts).toBe(1);
    expect(entry.deferred?.waitedMs).toBe(0);
    // The verbatim reason plus the send-anyway marker.
    expect(entry.deferred?.reason).toBe('context_too_large');
    expect(entry.deferred?.nonHealable).toBe(true);
    // AC8: the send-anyway carries the phase of the refusal that triggered it.
    expect(entry.deferred?.phase).toBe('occupancy');
  });

  it('pre-checks the route status and records the cooldown wait (AC6/AC7)', async () => {
    const cwd = makeTempCwd();
    const calls: string[] = [];
    let statusCall = 0;
    const fetchImpl = vi.fn(async (input: unknown) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/llama/local/status')) {
        statusCall += 1;
        return statusCall === 1
          ? {
              ok: true,
              status: 200,
              json: async () => ({
                local_route_available: false,
                local_route_cooldown_remaining_s: 8,
              }),
            }
          : { ok: true, status: 200, json: async () => ({ local_route_available: true }) };
      }
      return { ok: true, status: 200, json: async () => ({ admit: true }) };
    });
    const { handlers, sleeps } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await request({ payload: { messages: [{ role: 'user', content: 'hi' }] } }, gateCtx(cwd));
    // The evidence write is fire-and-forget; let it settle.
    await new Promise((resolve) => setTimeout(resolve, 50));

    // Status read, one bounded cooldown wait, one re-read, then the probe.
    expect(sleeps).toEqual([8_000]);
    expect(calls).toEqual([
      'http://proxy.test:8000/llama/local/status',
      'http://proxy.test:8000/llama/local/status',
      'http://proxy.test:8000/llama/local/reserve',
    ]);
    const entry = JSON.parse(
      readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8').trim(),
    ) as { deferred?: { attempts?: number; waitedMs?: number; phase?: string } };
    expect(entry.deferred?.attempts).toBe(1);
    expect(entry.deferred?.waitedMs).toBe(8_000);
    // AC8: a route cooldown deferral is labelled as such, with no refusal reason.
    expect(entry.deferred?.phase).toBe('route-cooldown');
    expect(entry.deferred).not.toHaveProperty('reason');
  });

  it('never throws into the turn when the probe fails (AC5)', async () => {
    const cwd = makeTempCwd();
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    const { handlers } = await registerWithDeps(fetchImpl as unknown as typeof fetch);
    process.env[ENV_VAR] = 'local-preferred';
    const request = handlers.before_provider_request as (
      event: Record<string, unknown>,
      c: unknown,
    ) => Promise<void>;
    await expect(
      request({ payload: { messages: [] } }, gateCtx(cwd)),
    ).resolves.toBeUndefined();
    // No evidence line: nothing was deferred.
    expect(() => readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8')).toThrow();
  });

  // ── End-to-end turn path through the registered hook ────────────────────
  //
  // The per-slice specs each prove ONE refusal shape. These specs drive the
  // whole `before_provider_request` hook (the turn's real entry point) with a
  // URL-routing fetch stub and a fake clock, so the integrated behaviour is
  // proven: a cooldown wait followed by an occupancy refusal inside ONE
  // budget writes exactly one deferral line describing the LAST wait; and an
  // unreachable status read followed by a network-error probe leaves the turn
  // un-delayed, un-logged and unbroken (WL-0MX6SPCSS005M48N).
  describe('end-to-end turn-path integration (WL-0MX6SPCSS005M48N)', () => {
    it('waits a route cooldown then a 429 occupancy refusal in one turn, recording the last refusal', async () => {
      const cwd = makeTempCwd();
      const previousBudget = process.env.HERDR_LOCAL_ADMISSION_MAX_WAIT_S;
      // ONE 10 s budget for the whole turn: 4 s cooldown + 3 s occupancy.
      process.env.HERDR_LOCAL_ADMISSION_MAX_WAIT_S = '10';
      try {
        const calls: Array<{ method: string; url: string }> = [];
        let statusCalls = 0;
        let reserveCalls = 0;
        const fetchImpl = vi.fn(async (input: unknown, init?: RequestInit) => {
          const url = String(input);
          calls.push({ method: init?.method ?? 'GET', url });
          if (url.endsWith('/llama/local/status')) {
            const first = statusCalls === 0;
            statusCalls += 1;
            return {
              ok: true,
              status: 200,
              json: async () =>
                first
                  ? { local_route_available: false, local_route_cooldown_remaining_s: 4 }
                  : { local_route_available: true },
            };
          }
          const firstProbe = reserveCalls === 0;
          reserveCalls += 1;
          return firstProbe
            ? {
                ok: false,
                status: 429,
                json: async () => ({
                  admit: false,
                  reason: 'saturated',
                  retry_after_s: 3,
                  queue_eta_s: 41,
                }),
              }
            : { ok: true, status: 200, json: async () => ({ admit: true }) };
        });
        const { handlers, sleeps } = await registerWithDeps(
          fetchImpl as unknown as typeof fetch,
        );
        process.env[ENV_VAR] = 'local-preferred';
        const request = handlers.before_provider_request as (
          event: Record<string, unknown>,
          c: unknown,
        ) => Promise<void>;

        await request(
          { payload: { messages: [{ role: 'user', content: 'hi' }] } },
          gateCtx(cwd),
        );

        // Both waits happen in order, inside the single budget.
        expect(sleeps).toEqual([4_000, 3_000]);
        expect(calls.map((c) => `${c.method} ${c.url.split('/').pop()}`)).toEqual([
          'GET status',
          'GET status',
          'POST reserve',
          'POST reserve',
        ]);

        // Exactly ONE deferral line for the whole turn.
        const lines = await vi.waitFor(() => {
          const raw = readFileSync(
            join(cwd, '.worklog', 'local-route.log'),
            'utf8',
          );
          const parsed = raw.split('\n').filter((line) => line.trim() !== '');
          expect(parsed).toHaveLength(1);
          return parsed;
        });
        const entry = JSON.parse(lines[0]) as {
          sessionId?: string;
          preference?: string;
          deferred?: {
            attempts?: number;
            waitedMs?: number;
            retryAfterS?: number;
            projectedWaitS?: number;
            reason?: string;
            phase?: string;
          };
        };
        expect(entry.sessionId).toBe('herdr-gate');
        expect(entry.preference).toBe('local-preferred');
        // The LAST wait wins: the occupancy refusal, not the cooldown.
        expect(entry.deferred?.phase).toBe('occupancy');
        // The reason is verbatim and the projection is the refusal's
        // `queue_eta_s` (never the admit body's `projected_wait_s`).
        expect(entry.deferred?.reason).toBe('saturated');
        expect(entry.deferred?.projectedWaitS).toBe(41);
        expect(entry.deferred?.retryAfterS).toBe(3);
        // Both waits are accounted for under the one budget.
        expect(entry.deferred?.waitedMs).toBe(7_000);
        expect(entry.deferred?.attempts).toBe(2);
      } finally {
        if (previousBudget === undefined) {
          delete process.env.HERDR_LOCAL_ADMISSION_MAX_WAIT_S;
        } else {
          process.env.HERDR_LOCAL_ADMISSION_MAX_WAIT_S = previousBudget;
        }
      }
    });

    it('fails open end-to-end: unreachable status read then a dropped probe, no delay and no line', async () => {
      const cwd = makeTempCwd();
      const calls: string[] = [];
      const fetchImpl = vi.fn(async (input: unknown) => {
        calls.push(String(input));
        throw new Error('ECONNREFUSED');
      });
      const { handlers, sleeps } = await registerWithDeps(
        fetchImpl as unknown as typeof fetch,
      );
      process.env[ENV_VAR] = 'local-preferred';
      const request = handlers.before_provider_request as (
        event: Record<string, unknown>,
        c: unknown,
      ) => Promise<void>;

      // Never throws into the turn.
      await expect(
        request(
          { payload: { messages: [{ role: 'user', content: 'hi' }] } },
          gateCtx(cwd),
        ),
      ).resolves.toBeUndefined();

      // The unreachable status read falls through to exactly one probe, in
      // order — the pre-check is not a gate and does not retry.
      expect(calls.map((url) => url.split('/').pop())).toEqual(['status', 'reserve']);
      // Neither the failed read nor the dropped probe waits the turn.
      expect(sleeps).toEqual([]);
      // Nothing was deferred, so the turn leaves no evidence line.
      expect(() =>
        readFileSync(join(cwd, '.worklog', 'local-route.log'), 'utf8'),
      ).toThrow();
    });
  });
});
