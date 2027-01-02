/**
 * packages/herdr/scripts/live-dispatch-branch-evidence.ts — capture ONE live
 * decision-log entry proving the resolved free-slot branch
 * (WL-0MX4TH1IZ002M5DU AC5).
 *
 * Runs ONE real downtime-worker tick against the LIVE proxy with the shipped
 * settings, through the production poll/evaluate path, then reads the
 * `downtime-*.log` entry it wrote back and prints it. The entry must name
 * `thresholdMetCount`, `requiredFreeSlots` (the RESOLVED requirement) and
 * `totalSlots`, which is what makes the branch the dispatcher took auditable
 * from the log alone — at the shipped four-slot pool `requiredFreeSlots` is 2
 * (2-of-4 spare capacity, the configured ceiling 2 binding below N−1=3).
 *
 * Safety: the `wl`/pane seams are stubs (the same shape the scripted
 * decision-log scenario uses), so this NEVER claims an item, writes a
 * dispatch marker or opens a pane. The only side effect is the decision-log
 * entry itself.
 *
 * Usage:
 *   npx tsx packages/herdr/scripts/live-dispatch-branch-evidence.ts [worklogRoot] [proxyUrl]
 *
 * Exit 0 when a matching entry was recorded, 1 otherwise.
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';

import {
  appendCoordinationLogEntry,
  readCoordinationLogEntries,
  type CoordinationLogEntry,
} from '../src/downtime-log.js';
import {
  createDowntimePoller,
  createDowntimeWorker,
  type DowntimeWorkerDeps,
} from '../src/downtime-worker.js';
import {
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
} from '../src/downtime-worker.constants.js';

const DEFAULT_PROXY_URL = 'http://192.168.0.199:8000';

/** The fields AC5 requires on the captured entry. */
const REQUIRED_FIELDS = ['thresholdMetCount', 'requiredFreeSlots', 'totalSlots'] as const;

function findWorklogRoot(start: string): string {
  let dir = resolve(start);
  for (;;) {
    if (existsSync(join(dir, '.worklog'))) return dir;
    const parent = join(dir, '..');
    if (parent === dir) throw new Error(`no .worklog found upward from ${start}`);
    dir = parent;
  }
}

/** Inert `wl`/pane seams: one tick can evaluate, but never dispatch. */
function evidenceDeps(writes: Array<Promise<void>>): DowntimeWorkerDeps {
  return {
    getHerdrListHead: async () => ({ ok: true, items: [] }),
    getNextAuditCandidate: async () => ({ ok: true, candidate: null }),
    getAuditCandidateScope: async () => ({ ok: true, scope: 'parent' }),
    getActiveAudit: async () => ({ ok: true, active: false }),
    getNextItem: async () => ({ ok: true, candidate: null }),
    getNextImplementCandidate: async () => null,
    getNextCriticalCandidate: async () => ({ ok: true, candidate: null }),
    getReviewQueueCount: async () => 0,
    hasFreshAudit: async () => false,
    readCodeFreezeStatus: () => 'not-frozen',
    claimItem: async () => ({ ok: false, reason: 'evidence-run' }),
    // Delegate to the SAME production append so the entry really lands in
    // `<cwd>/.worklog/downtime-coordination.log`, and keep the promise so the
    // caller can await the worker's fire-and-forget write.
    recordDecision: async (entry, dir) => {
      const write = appendCoordinationLogEntry(dir, entry);
      writes.push(write);
      await write;
    },
    spawnAgentPane: async () => ({ ok: false, reason: 'evidence-run: never spawn' }),
    recordDispatch: async () => false,
    recordDispatchFailure: async () => undefined,
    rollbackClaim: async () => true,
    recordError: async () => undefined,
    getDueScheduledPrompt: async () => null,
    recordScheduledPromptTrigger: async () => true,
  };
}

/** The entry fields this evidence run must see. */
function isBranchEntry(entry: CoordinationLogEntry): boolean {
  return REQUIRED_FIELDS.every((field) => typeof (entry as Record<string, unknown>)[field] === 'number');
}

async function main(): Promise<number> {
  const worklogRoot = findWorklogRoot(process.argv[2] ?? process.cwd());
  const proxyUrl = process.argv[3] ?? process.env.DOWNTIME_PROXY_URL ?? DEFAULT_PROXY_URL;

  const writes: Array<Promise<void>> = [];
  const worker = createDowntimeWorker({
    poller: createDowntimePoller(proxyUrl),
    // Force the ENABLED seam for this one evidence tick: a root whose manual
    // `d`-toggle disabled the dispatcher must still be able to produce the
    // branch evidence, and `override` is the documented per-instance seam
    // (it never rewrites the disable marker).
    override: true,
    deps: evidenceDeps(writes),
    config: () => ({
      enabled: true,
      thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
      requiredFreeSlots: DEFAULT_DOWNTIME_REQUIRED_FREE_SLOTS,
      model: 'plan',
      cwd: worklogRoot,
      noCandidateCooldownMs: 3_600_000,
    }),
  });

  console.log(`live proxy: ${proxyUrl}`);
  console.log(`worklog root: ${worklogRoot}`);
  const result = await worker.tick();
  await Promise.allSettled(writes); // the worker fires decisions with `void`
  console.log(`tick: ${JSON.stringify(result)}`);

  const entries = await readCoordinationLogEntries(worklogRoot);
  const entry = [...entries].reverse().find(isBranchEntry);
  if (entry === undefined) {
    console.error(
      `no decision entry carried ${REQUIRED_FIELDS.join(', ')} — run again when the proxy answers a poll`,
    );
    return 1;
  }
  console.log('decision entry:');
  console.log(JSON.stringify(entry, null, 2));
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      process.exit(1);
    },
  );
}
