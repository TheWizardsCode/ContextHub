/**
 * packages/herdr/src/host-identity.test.ts — stable host identity tests
 * (WL-0MX3LR5JE002Z4PS).
 *
 * Pins the four things the item's ACs turn on:
 *
 *  - AC2: the id is STABLE — the same machine yields the same value across
 *    process restarts (the persisted file wins) and across instances (the
 *    exclusive-create race agrees on one id) — and its derivation is
 *    documented in `host-identity.ts` / `docs/dev/downtime-dispatcher.md`.
 *  - AC6: every resolution path is fail-open — an unreadable/unwritable home or
 *    a broken hostname yields `null` (never a throw, never a fabricated id).
 *  - AC1/AC3: the additive log fields are present when the ambient identity is
 *    configured and ABSENT when it is not — on the decision log (including the
 *    `deps.recordDecision` seam) and on the dispatch marker/enrichment.
 *  - AC5: resolution is once-per-process; `dispatchHostFields()` is a pure
 *    projection (no filesystem work), which the ambient tests exercise.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  HOSTNAME_HOST_ID_PREFIX,
  configureDispatcherHostIdentity,
  dispatchHostFields,
  getDispatcherHostIdentity,
  hostIdentityDir,
  hostIdentityPath,
  hostIdentityFields,
  normaliseHostname,
  parsePersistedHostId,
  resetDispatcherHostIdentityForTests,
  resolveHostIdentity,
  type RuntimeHostIdentity,
} from './host-identity.js';
import {
  appendCoordinationLogEntry,
  readCoordinationLogEntries,
  type CoordinationLogEntry,
} from './downtime-log.js';
import { recordDecision, type OrchestratorContext } from './downtime-worker.orchestrator-dispatch.js';
import { dispatchDowntimeWork, type DowntimeHerdrItem } from './downtime-worker.js';
import { makeDeps } from './downtime-worker.fixtures.js';

const tempDirs: string[] = [];
const UUID = '11111111-2222-4333-8444-555555555555';

function makeTempHome(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-host-id-'));
  tempDirs.push(dir);
  return dir;
}

function identity(overrides: Partial<RuntimeHostIdentity> = {}): RuntimeHostIdentity {
  return { hostId: 'host-id-123', derivation: 'persisted-uuid', ...overrides };
}

afterEach(() => {
  resetDispatcherHostIdentityForTests();
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ── Derivation helpers ────────────────────────────────────────────────

describe('normaliseHostname', () => {
  it('lowercases and trims a hostname', () => {
    expect(normaliseHostname('  MyHost.Local  ')).toBe('myhost.local');
  });

  it('replaces unsafe characters and trims edge separators', () => {
    expect(normaliseHostname('  bad host/name!  ')).toBe('bad-host-name');
  });

  it('returns undefined for empty/non-string input', () => {
    expect(normaliseHostname('')).toBeUndefined();
    expect(normaliseHostname('   ')).toBeUndefined();
    expect(normaliseHostname(undefined)).toBeUndefined();
    expect(normaliseHostname(42)).toBeUndefined();
  });
});

describe('parsePersistedHostId', () => {
  it('accepts a single-token id', () => {
    expect(parsePersistedHostId(`${UUID}\n`)).toBe(UUID);
    expect(parsePersistedHostId('operator-pinned:host-1')).toBe('operator-pinned:host-1');
  });

  it('rejects empty, multi-line and oversized content', () => {
    expect(parsePersistedHostId('')).toBeNull();
    expect(parsePersistedHostId('   \n')).toBeNull();
    expect(parsePersistedHostId('a b')).toBeNull();
    expect(parsePersistedHostId('x'.repeat(129))).toBeNull();
    expect(parsePersistedHostId('{"id":"x"}')).toBeNull();
    expect(parsePersistedHostId(undefined)).toBeNull();
  });
});

// ── AC2: stability (persisted + race) ─────────────────────────────────

describe('resolveHostIdentity — persisted UUID (AC2)', () => {
  it('creates and persists an id on first run, then reuses it across restarts', () => {
    const home = makeTempHome();
    const first = resolveHostIdentity({
      homeDir: home,
      hostname: () => 'machine-a',
      createUuid: () => UUID,
    });
    expect(first).toEqual({
      hostId: UUID,
      derivation: 'persisted-uuid',
      hostName: 'machine-a',
    });
    // The file is the persisted identity an operator can inspect.
    expect(readFileSync(hostIdentityPath(home), 'utf8').trim()).toBe(UUID);

    // A second "process" (fresh call, different uuid generator) agrees.
    const second = resolveHostIdentity({
      homeDir: home,
      hostname: () => 'machine-a',
      createUuid: () => '22222222-3333-4444-8555-666666666666',
    });
    expect(second?.hostId).toBe(UUID);
  });

  it('agrees with the winner when two instances race the first create (EEXIST)', () => {
    const home = makeTempHome();
    const winner = '33333333-4444-4555-8666-777777777777';
    const resolved = resolveHostIdentity({
      homeDir: home,
      hostname: () => 'machine-a',
      createUuid: () => '44444444-5555-4666-8777-888888888888',
      ensureDir: () => {},
      // Simulate losing the exclusive-create race: the file already holds the
      // other instance's id, and our write throws EEXIST.
      writeFileExclusive: () => {
        const err = new Error('exists') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      },
      readFile: () => `${winner}\n`,
    });
    expect(resolved).toEqual({
      hostId: winner,
      derivation: 'persisted-uuid',
      hostName: 'machine-a',
    });
  });

  it('trusts an existing persisted id without writing', () => {
    const home = makeTempHome();
    const writeFileExclusive = vi.fn();
    const resolved = resolveHostIdentity({
      homeDir: home,
      hostname: () => 'machine-a',
      writeFileExclusive,
      readFile: () => 'pinned-id\n',
      ensureDir: () => {},
    });
    expect(resolved?.hostId).toBe('pinned-id');
    expect(writeFileExclusive).not.toHaveBeenCalled();
  });
});

// ── AC6: fail-open ───────────────────────────────────────────────────

describe('resolveHostIdentity — fail-open (AC6)', () => {
  it('falls back to a hostname-derived id when persistence fails', () => {
    const resolved = resolveHostIdentity({
      homeDir: makeTempHome(),
      hostname: () => 'Fallback.Host',
      ensureDir: () => {
        throw new Error('EACCES');
      },
      writeFileExclusive: () => {},
      readFile: () => {
        throw new Error('ENOENT');
      },
    });
    expect(resolved).toEqual({
      hostId: `${HOSTNAME_HOST_ID_PREFIX}fallback.host`,
      derivation: 'hostname',
      hostName: 'fallback.host',
    });
  });

  it('returns null when neither the file nor the hostname resolves', () => {
    expect(
      resolveHostIdentity({
        homeDir: makeTempHome(),
        hostname: () => '',
        readFile: () => {
          throw new Error('ENOENT');
        },
        ensureDir: () => {},
        writeFileExclusive: () => {
          throw new Error('EACCES');
        },
      }),
    ).toBeNull();
  });

  it('never throws on hostile seams', () => {
    expect(() =>
      resolveHostIdentity({
        homeDir: '/nope',
        hostname: () => {
          throw new Error('hostname blew up');
        },
        readFile: () => {
          throw new Error('read blew up');
        },
        ensureDir: () => {
          throw new Error('mkdir blew up');
        },
        writeFileExclusive: () => {
          throw new Error('write blew up');
        },
      }),
    ).not.toThrow();
    expect(
      resolveHostIdentity({
        homeDir: '/nope',
        hostname: () => {
          throw new Error('hostname blew up');
        },
        readFile: () => {
          throw new Error('read blew up');
        },
        ensureDir: () => {
          throw new Error('mkdir blew up');
        },
        writeFileExclusive: () => {
          throw new Error('write blew up');
        },
      }),
    ).toBeNull();
  });

  it('rejects a corrupt persisted file and degrades to the hostname', () => {
    const resolved = resolveHostIdentity({
      homeDir: makeTempHome(),
      hostname: () => 'machine-a',
      readFile: () => '{"not":"a-token"}\n',
      ensureDir: () => {},
      // The corrupt file already exists, so the create loses the race and the
      // re-read still yields the same unusable content.
      writeFileExclusive: () => {
        const err = new Error('exists') as NodeJS.ErrnoException;
        err.code = 'EEXIST';
        throw err;
      },
    });
    expect(resolved?.hostId).toBe(`${HOSTNAME_HOST_ID_PREFIX}machine-a`);
  });

  it('exposes the documented directory/file path', () => {
    expect(hostIdentityDir('/home/x')).toBe(join('/home/x', '.herdr', 'downtime'));
    expect(hostIdentityPath('/home/x')).toBe(join('/home/x', '.herdr', 'downtime', 'host-id'));
  });
});

// ── Field projection + ambient identity (AC5) ─────────────────────────

describe('hostIdentityFields / ambient identity (AC5)', () => {
  it('projects a resolved identity onto log fields', () => {
    expect(hostIdentityFields(identity({ hostName: 'machine-a' }))).toEqual({
      hostId: 'host-id-123',
      hostName: 'machine-a',
    });
    // No hostname → only hostId (never fabricated).
    expect(hostIdentityFields(identity())).toEqual({ hostId: 'host-id-123' });
  });

  it('projects an unresolved identity to no fields', () => {
    expect(hostIdentityFields(null)).toEqual({});
  });

  it('defaults the ambient identity to null (tests/unwired callers unchanged)', () => {
    expect(getDispatcherHostIdentity()).toBeNull();
    expect(dispatchHostFields()).toEqual({});
  });

  it('exposes the configured ambient identity to log writers', () => {
    configureDispatcherHostIdentity(identity({ hostName: 'machine-a' }));
    expect(getDispatcherHostIdentity()).not.toBeNull();
    expect(dispatchHostFields()).toEqual({ hostId: 'host-id-123', hostName: 'machine-a' });
  });
});

// ── AC1: decision-log field, central append + seam ────────────────────

describe('decision log carries hostId (AC1)', () => {
  it('appends hostId/hostName to a decision entry via the central append', async () => {
    const cwd = makeTempHome();
    configureDispatcherHostIdentity(identity({ hostName: 'machine-a' }));
    await appendCoordinationLogEntry(cwd, {
      kind: 'decision',
      operation: 'no-dispatch',
      outcome: 'no-dispatch',
      reason: 'no-candidate',
      at: '2026-12-01T00:00:00.000Z',
    });
    const [entry] = await readCoordinationLogEntries(cwd);
    expect(entry).toMatchObject({
      kind: 'decision',
      reason: 'no-candidate',
      hostId: 'host-id-123',
      hostName: 'machine-a',
    });
  });

  it('omits the field entirely when the host is unresolved', async () => {
    const cwd = makeTempHome();
    await appendCoordinationLogEntry(cwd, {
      kind: 'decision',
      operation: 'no-dispatch',
      reason: 'no-candidate',
      at: '2026-12-01T00:00:00.000Z',
    });
    const [entry] = await readCoordinationLogEntries(cwd);
    expect(entry.hostId).toBeUndefined();
    expect(entry.hostName).toBeUndefined();
  });

  it('stamps the entry even through the deps.recordDecision seam', async () => {
    configureDispatcherHostIdentity(identity({ hostName: 'machine-a' }));
    const entries: CoordinationLogEntry[] = [];
    const ctx = {
      opts: {
        deps: {
          recordDecision: async (entry: CoordinationLogEntry) => {
            entries.push(entry);
          },
        },
        config: () => ({}),
        coordinationDir: undefined,
      },
      starvationTracker: { observe: () => null },
      instanceId: 'inst-1',
      leaderState: false,
      lastDecisionReason: null,
      lastDecisionAt: 0,
      blockReason: null,
    } as unknown as OrchestratorContext;

    await recordDecision(ctx, '/repo', 'no-candidate', {}, {});

    expect(entries).toHaveLength(1);
    expect(entries[0]).toMatchObject({
      kind: 'decision',
      reason: 'no-candidate',
      hostId: 'host-id-123',
      hostName: 'machine-a',
    });
  });
});

// ── AC3: dispatch marker + enrichment ─────────────────────────────────

function criticalItem(): DowntimeHerdrItem {
  return {
    id: 'CR-HOST',
    title: 'Host identity dispatch',
    status: 'open',
    stage: 'plan_complete',
    risk: 'Low',
    effort: 'S',
    priority: 'critical',
    sortIndex: 10,
  };
}

describe('dispatch marker and enrichment carry hostId (AC3)', () => {
  it('stamps hostId on the marker and the post-spawn enrichment', async () => {
    configureDispatcherHostIdentity(identity({ hostName: 'machine-a' }));
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [criticalItem()] }),
      recordDispatchEnrichment: vi.fn().mockResolvedValue(undefined),
      // 1st call (pre-spawn in-flight guard): no pane. 2nd call (post-spawn
      // enrichment resolver): the pane is live, so an enrichment is written.
      getRunningDowntimePanes: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, count: 0, paneIds: [], records: [] })
        .mockResolvedValue({
          ok: true,
          count: 1,
          paneIds: ['w1:p1'],
          records: [
            {
              paneId: 'w1:p1',
              label: 'Downtime triggered implement Host identity dispatch - CR-HOST',
              agent: 'pi',
              agentStatus: 'working',
            },
          ],
        }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });
    expect(outcome.dispatched).toBe(true);

    const marker = (deps.recordDispatch as ReturnType<typeof vi.fn>).mock.calls[0][0];
    const enrichment = (deps.recordDispatchEnrichment as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(marker).toMatchObject({ itemId: 'CR-HOST', hostId: 'host-id-123', hostName: 'machine-a' });
    expect(enrichment).toMatchObject({ paneId: 'w1:p1', hostId: 'host-id-123', hostName: 'machine-a' });
  });

  it('omits hostId on the marker when the host is unresolved (still writes)', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [criticalItem()] }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });
    expect(outcome.dispatched).toBe(true);

    const marker = (deps.recordDispatch as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(marker.hostId).toBeUndefined();
    expect(marker.hostName).toBeUndefined();
  });
});
