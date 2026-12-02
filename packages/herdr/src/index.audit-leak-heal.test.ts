/**
 * packages/herdr/src/index.audit-leak-heal.test.ts — the dispatcher's bounded
 * audit-lease self-heal, wired through the REAL pre-check
 * (WL-0MX1V0QWV001ZOMY, parent WL-0MX1QOWNX003CO98 AC2/AC3/AC4).
 *
 * The unit suite (`host-dispatch-budget.audit-leak-heal.test.ts`) pins the pure
 * decision and executor. This suite drives `getActiveAudit` through
 * `createDowntimeDeps` — the production seam — over an injected availability
 * client and lease client, so the pre-check wiring itself is covered:
 *
 *  - a persisted leak past the grace window releases the SAME stale lease once
 *    via the shared DELETE verb, keeps the audit tier REFUSED (fail closed) and
 *    writes ONE `audit-budget-leak-healed` recovery entry;
 *  - a failed release escalates with the DISTINCT `audit-budget-leak-escalated`
 *    token and still refuses;
 *  - a genuinely live lease (future expiry) is never released and the armed
 *    episode clears (AC4);
 *  - the persisted `healAttempted` bit stops a repeated tick from releasing or
 *    escalating again (idempotence).
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { createDowntimeDeps } from './index.js';
import { DISPATCHER_ASSIGNEE } from './index.claim.js';
import {
  readAuditLeakMarker,
  writeAuditLeakMarker,
} from './host-dispatch-budget.audit-leak.js';
import { readCoordinationLogEntries } from './downtime-log.js';
import { auditLeaseSessionId } from './downtime-worker.audit-lease.js';
import { DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS } from './downtime-worker.constants.js';
import type { AuditAvailabilityOutcome } from './downtime-worker.audit-availability.contract.js';
import { withMachineDir } from './host-dispatch-budget.fixtures.js';

const WINDOW = DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS;
const ITEM_ID = 'WL-0MX0HTUAO0023VIJ';
const SESSION_ID = auditLeaseSessionId(ITEM_ID);

/** Worklog roots created by a test body, removed afterwards. */
const tempDirs: string[] = [];

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'herdr-audit-heal-int-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

/** The proxy's leaked-slot verdict: a stale lease it still believes live. */
function leaked(): AuditAvailabilityOutcome {
  return {
    status: 'ok',
    availability: {
      cap: 1,
      live: 1,
      available: false,
      leases: [{ id: SESSION_ID, expiresAt: Date.now() - 60_000 }],
    },
  };
}

/** The proxy's genuinely-live verdict: the lease expiry is still in the FUTURE. */
function genuinelyLive(): AuditAvailabilityOutcome {
  return {
    status: 'ok',
    availability: {
      cap: 1,
      live: 1,
      available: false,
      leases: [{ id: SESSION_ID, expiresAt: Date.now() + WINDOW }],
    },
  };
}

/** Build production-shaped deps over an injected availability + lease release. */
function depsWith(
  availability: AuditAvailabilityOutcome,
  releaseStatus: 'ok' | 'not-found' | 'unreachable' = 'ok',
): { deps: ReturnType<typeof createDowntimeDeps>; release: ReturnType<typeof vi.fn> } {
  const deps = createDowntimeDeps(
    '/path/to/send-to-pi.sh',
    DISPATCHER_ASSIGNEE,
    undefined,
    undefined,
    async () => ({ ok: false }),
  );
  deps.readAuditAvailability = vi.fn(async () => availability);
  const release = vi.fn(async () =>
    releaseStatus === 'unreachable'
      ? ({ status: 'unreachable', reason: 'timeout' } as const)
      : ({ status: releaseStatus } as const),
  );
  deps.auditLeaseClient = {
    acquire: vi.fn(async (sessionId: string) => ({ status: 'ok' as const, lease: { sessionId } })),
    renew: vi.fn(async (sessionId: string) => ({ status: 'ok' as const, lease: { sessionId } })),
    release,
  };
  return { deps, release };
}

/** The heal/escalation decision entries written to the coordination log. */
async function leakEntries(cwd: string): Promise<Array<Record<string, unknown>>> {
  const entries = await readCoordinationLogEntries(cwd);
  return entries.filter(
    (entry) =>
      entry.operation === 'audit-budget-leak-healed' ||
      entry.operation === 'audit-budget-leak-escalated',
  );
}

describe('dispatcher pre-check self-heals a leaked audit lease (AC2/AC3/AC4)', () => {
  it('releases the stale lease once, keeps the tier refused, and writes one healed entry', () =>
    withMachineDir(async (dir) => {
      const cwd = makeRoot();
      // A prior tick already armed the persisted clock past the window.
      writeAuditLeakMarker(dir, { firstSeenAt: Date.now() - WINDOW - 1_000, announced: false });
      const { deps, release } = depsWith(leaked());

      const result = await deps.getActiveAudit(cwd);

      // The proxy stays authoritative: the tier is still refused.
      expect(result).toMatchObject({ ok: true, active: true, source: 'proxy', reason: 'audit-budget-saturated' });
      // The SAME stale lease was released through the shared DELETE verb.
      expect(release).toHaveBeenCalledTimes(1);
      expect(release).toHaveBeenCalledWith(SESSION_ID);
      // The attempt is persisted so a repeated tick cannot release again.
      expect(readAuditLeakMarker(dir)).toMatchObject({ healAttempted: true });
      // ONE recovery entry with the DISTINCT healed token.
      await vi.waitFor(async () => {
        const entries = await leakEntries(cwd);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          kind: 'decision',
          operation: 'audit-budget-leak-healed',
          reason: 'audit-budget-leak-healed',
          auditLeakHeal: { itemIds: [ITEM_ID] },
        });
      });

      // A second tick is idempotent: no second release, no second entry.
      expect(await deps.getActiveAudit(cwd)).toMatchObject({ active: true, reason: 'audit-budget-saturated' });
      expect(release).toHaveBeenCalledTimes(1);
      // Give the fire-and-forget writer a beat to prove nothing new lands.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await leakEntries(cwd)).toHaveLength(1);
    }));

  it('escalates with the distinct token when the release cannot be confirmed (fail closed)', () =>
    withMachineDir(async (dir) => {
      const cwd = makeRoot();
      writeAuditLeakMarker(dir, { firstSeenAt: Date.now() - WINDOW - 1_000, announced: false });
      const { deps, release } = depsWith(leaked(), 'unreachable');

      const result = await deps.getActiveAudit(cwd);

      expect(result).toMatchObject({ active: true, reason: 'audit-budget-saturated' });
      // The release was attempted once and failed; the tier never admits.
      expect(release).toHaveBeenCalledTimes(1);
      expect(readAuditLeakMarker(dir)).toMatchObject({ healAttempted: true });
      await vi.waitFor(async () => {
        const entries = await leakEntries(cwd);
        expect(entries).toHaveLength(1);
        expect(entries[0]).toMatchObject({
          operation: 'audit-budget-leak-escalated',
          reason: 'audit-budget-leak-escalated',
          detail: 'release-failed',
          auditLeakHeal: { itemIds: [ITEM_ID], detail: 'release-failed' },
        });
      });

      // Idempotent: a repeated tick neither re-releases nor re-escalates.
      expect(await deps.getActiveAudit(cwd)).toMatchObject({ active: true });
      expect(release).toHaveBeenCalledTimes(1);
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await leakEntries(cwd)).toHaveLength(1);
    }));

  it('never releases a genuinely live lease, and the armed episode clears (AC4)', () =>
    withMachineDir(async (dir) => {
      const cwd = makeRoot();
      // The persisted clock says "leak", but the proxy now serves a lease whose
      // expiry is still in the future — a renewal landed.
      writeAuditLeakMarker(dir, { firstSeenAt: Date.now() - WINDOW - 1_000, announced: false });
      const { deps, release } = depsWith(genuinelyLive());

      const result = await deps.getActiveAudit(cwd);

      expect(result).toMatchObject({ active: true, reason: 'audit-budget-saturated' });
      expect(release).not.toHaveBeenCalled();
      // The detector clears the whole episode (recovery), including any bit.
      expect(readAuditLeakMarker(dir)).toBeNull();
      // No heal/escalation entry for a genuinely live lease.
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await leakEntries(cwd)).toHaveLength(0);
      expect(await readCoordinationLogEntries(cwd)).not.toContainEqual(
        expect.objectContaining({ operation: 'audit-budget-leak-healed' }),
      );
    }));

  it('changes nothing before the grace window: still refused, no release, no heal entry (AC4)', () =>
    withMachineDir(async (dir) => {
      const cwd = makeRoot();
      // A FRESH episode: the disagreement has only just been observed.
      writeAuditLeakMarker(dir, { firstSeenAt: Date.now(), announced: false });
      const { deps, release } = depsWith(leaked());

      const result = await deps.getActiveAudit(cwd);

      // Fail-closed: the tier is refused exactly as before the window elapsed.
      expect(result).toMatchObject({ active: true, source: 'proxy', reason: 'audit-budget-saturated' });
      expect(release).not.toHaveBeenCalled();
      // The episode clock is retained (no heal attempt recorded yet).
      expect(readAuditLeakMarker(dir)).toMatchObject({ announced: false });
      expect(readAuditLeakMarker(dir)).not.toHaveProperty('healAttempted');
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(await leakEntries(cwd)).toHaveLength(0);
    }));
});
