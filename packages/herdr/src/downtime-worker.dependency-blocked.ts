/**
 * packages/herdr/src/downtime-worker.dependency-blocked.ts — the per-offer
 * quarantine for `dependency-blocked` coordination offers.
 *
 * Parent: WL-0MXYKKJGH000TMMS (the downtime dispatcher livelocked on a
 * dependency-blocked offer on the first fair-share root).
 *
 * ## The regression this module breaks
 *
 * The leader re-attempts every admissible offer on every tick (~6 s). An offer
 * whose item carries a live outbound `depends-on` edge is refused by the
 * claim-boundary dependency guard (`dependency-blocked`) — a fact about the
 * ITEM that does not change between ticks. Without a quarantine the leader
 * repeats the refusal (a `wl dep list` read + a claim-boundary refusal) at the
 * full tick cadence forever, and a persistently blocked offer keeps being
 * re-attempted even after the tick itself learned to step on to its peers
 * (WL-0MXYKKJGH000TMMS AC1).
 *
 * ## The quarantine
 *
 * A machine-scoped JSON store in the coordination directory
 * (`downtime-dependency-quarantine.json`, keyed `worklogRoot \0 workItemId`)
 * records `until: <epoch ms>` for each live-refused offer. While the TTL has
 * not elapsed the offer loop attributes the offer as `dependency-blocked` and
 * STEPS OVER it without re-running the dispatch attempt (AC2); once the TTL
 * lifts the offer is re-attempted once, and re-quarantined if still blocked, so
 * an unblocked item is never pinned past the TTL.
 *
 * ## Contract
 *
 *  - Fail-open: a missing/corrupt file reads as "nothing quarantined" and an
 *    I/O failure on write is swallowed — a quarantine failure can never block
 *    or delay a dispatch (the dispatch attempt itself still fails closed on the
 *    dependency guard).
 *  - Bounded: expired entries are pruned on every write and the store keeps at
 *    most {@link MAX_QUARANTINE_ENTRIES} records (the newest by expiry), so the
 *    file cannot grow without bound.
 *  - Atomic: tmp + rename, the same pattern as `downtime-round-robin-by-root.ts`.
 *  - The TTL is short (15 min by default): an item unblocked by its blocker's
 *    completion becomes dispatchable again after at most one TTL window.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** File name of the quarantine store inside the coordination directory. */
export const DEPENDENCY_QUARANTINE_FILE = 'downtime-dependency-quarantine.json';

/** Default quarantine window: a blocked offer is re-attempted at most once per 15 min. */
export const DEFAULT_DEPENDENCY_QUARANTINE_MS = 15 * 60_000;

/** Upper bound on retained quarantine records (newest expiry kept). */
const MAX_QUARANTINE_ENTRIES = 512;

/** One stored record: the instant (epoch ms) the quarantine lifts. */
interface QuarantineRecord {
  until: number;
}

function quarantineKey(worklogRoot: string, itemId: string): string {
  return `${worklogRoot}\u0000${itemId}`;
}

function quarantinePath(coordinationDir: string): string {
  return join(coordinationDir, DEPENDENCY_QUARANTINE_FILE);
}

/**
 * Read the live quarantine records (pruning expired ones in memory). Fail-open:
 * missing/unreadable/corrupt resolves to an empty record — never throws.
 */
async function readQuarantine(
  coordinationDir: string,
  now: number,
): Promise<Record<string, QuarantineRecord>> {
  try {
    const raw = await readFile(quarantinePath(coordinationDir), 'utf-8');
    if (!raw.trim()) return {};
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    const live: Record<string, QuarantineRecord> = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof value !== 'object' || value === null) continue;
      const until = (value as { until?: unknown }).until;
      if (typeof until === 'number' && Number.isFinite(until) && until > now) {
        live[key] = { until };
      }
    }
    return live;
  } catch {
    return {}; // missing, unreadable or corrupt → nothing quarantined (fail-open)
  }
}

/**
 * True when this offer is quarantined and its TTL has not elapsed — the offer
 * loop attributes it as `dependency-blocked` and steps over it. Fail-open:
 * any read problem answers false (attempt the dispatch, which still fails
 * closed on the dependency guard).
 */
export async function isDependencyOfferQuarantined(
  coordinationDir: string,
  worklogRoot: string,
  itemId: string,
  now: number,
): Promise<boolean> {
  if (itemId.length === 0) return false;
  const live = await readQuarantine(coordinationDir, now);
  const record = live[quarantineKey(worklogRoot, itemId)];
  return record !== undefined && record.until > now;
}

/**
 * Quarantine one offer refused by a LIVE outbound dependency: it is skipped
 * (attributed, no re-attempt) until `now + ttlMs`. Fail-open: an I/O failure is
 * swallowed and dispatch is never blocked.
 */
export async function quarantineDependencyOffer(
  coordinationDir: string,
  worklogRoot: string,
  itemId: string,
  now: number,
  ttlMs: number = DEFAULT_DEPENDENCY_QUARANTINE_MS,
): Promise<void> {
  if (itemId.length === 0 || !Number.isFinite(ttlMs) || ttlMs <= 0) return;
  try {
    const live = await readQuarantine(coordinationDir, now);
    live[quarantineKey(worklogRoot, itemId)] = { until: now + ttlMs };
    const entries = Object.entries(live)
      .sort((a, b) => b[1].until - a[1].until)
      .slice(0, MAX_QUARANTINE_ENTRIES);
    const bounded = Object.fromEntries(entries);
    const path = quarantinePath(coordinationDir);
    await mkdir(coordinationDir, { recursive: true });
    const tmpPath = `${path}.${process.pid}.tmp`;
    await writeFile(tmpPath, JSON.stringify(bounded), 'utf-8');
    await rename(tmpPath, path);
  } catch {
    // I/O failure — fail-open: the next tick re-attempts the offer (still fails closed at the claim guard).
  }
}
