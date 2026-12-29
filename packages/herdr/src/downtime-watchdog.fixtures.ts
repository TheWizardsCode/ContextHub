/**
 * packages/herdr/src/downtime-watchdog.fixtures.ts — fixture loader helpers
 * and the recording `WatchdogDeps` double for the watchdog test family
 * (WL-0MXZCT2TT004XTPJ, child of WL-0MXYMK2K1005ONZC).
 *
 * Conventions mirror `downtime-worker.fixtures.ts` (the shared test
 * scaffolding module): pure functions over plain data, one import site for
 * every watchdog suite, and the recording double that makes the injected
 * boundary AUDITABLE — every seam call is recorded with its seam name, so a
 * safety test can prove a remediation flow touched nothing outside the
 * allow-list.
 *
 * Every loader returns a fresh deep clone: fixtures are replayable and no
 * test can mutate the corpus for its successors.
 */

import type { WatchdogSnapshotFixture } from './__fixtures__/watchdog-golden-corpus.js';
import {
  GOLDEN_ROOT_STARVATION_FIXTURE,
  WATCHDOG_FIXTURE_CORPUS,
} from './__fixtures__/watchdog-golden-corpus.js';
import type {
  WatchdogCursorChargeRequest,
  WatchdogCursorChargeResult,
  WatchdogDeps,
  WatchdogDepsSeam,
  WatchdogExecResult,
  WatchdogHttpResponse,
} from './downtime-watchdog.deps.js';

// ── Corpus loaders ─────────────────────────────────────────────────────

/**
 * Deep-clone one fixture. The corpus is plain JSON-safe data (the corpus
 * test pins the JSON round-trip as lossless), so a JSON round-trip is the
 * dependency-free clone; `structuredClone` is deliberately not used because
 * it is not globally typed in this package's compile environment.
 */
function cloneFixture(fixture: WatchdogSnapshotFixture): WatchdogSnapshotFixture {
  return JSON.parse(JSON.stringify(fixture)) as WatchdogSnapshotFixture;
}

/** Every corpus fixture (one positive + five negative), fresh clones. */
export function loadWatchdogCorpus(): WatchdogSnapshotFixture[] {
  return WATCHDOG_FIXTURE_CORPUS.map((fixture) => cloneFixture(fixture));
}

/** The positive golden fixture: the 2026-12-21/22 AI_Hell root-starvation livelock. */
export function loadGoldenRootStarvationFixture(): WatchdogSnapshotFixture {
  return cloneFixture(GOLDEN_ROOT_STARVATION_FIXTURE);
}

/** The five negative (legitimate "not dispatching") fixtures, in corpus order. */
export function loadNegativeWatchdogFixtures(): WatchdogSnapshotFixture[] {
  return loadWatchdogCorpus().filter((fixture) => !fixture.expectation.stall);
}

// ── Structural validation ──────────────────────────────────────────────

/**
 * Validate one fixture against the corpus contract. Returns the list of
 * violations (empty = valid): every snapshot field present and well-typed,
 * the expectation consistent with the fixture's own evidence, and the
 * decision-log rows using the documented vocabulary.
 */
export function validateWatchdogFixture(fixture: WatchdogSnapshotFixture): string[] {
  const violations: string[] = [];
  const require = (condition: boolean, message: string): void => {
    if (!condition) violations.push(message);
  };

  require(typeof fixture.name === 'string' && fixture.name.length > 0, 'fixture.name missing');
  require(typeof fixture.observedAt === 'string' && !Number.isNaN(Date.parse(fixture.observedAt)), 'fixture.observedAt not an ISO instant');
  require(fixture.expectation !== undefined && typeof fixture.expectation.stall === 'boolean', 'fixture.expectation.stall missing');
  require(Array.isArray(fixture.coordinationEntries), 'coordinationEntries missing');
  require(fixture.cursorFile !== undefined && fixture.cursorFile.version === 2, 'cursorFile not schema v2');
  require(fixture.proxyStatus !== undefined && fixture.proxyStatus.totalSlots > 0, 'proxyStatus missing or totalSlots <= 0');
  require(Array.isArray(fixture.panes), 'panes missing');
  require(Array.isArray(fixture.decisionLogExcerpt), 'decisionLogExcerpt missing');
  require(fixture.holds !== undefined && typeof fixture.holds.manualDisable === 'boolean', 'holds missing');
  require(fixture.implementCap !== undefined && fixture.implementCap.cap >= 0, 'implementCap missing');

  // Every coordination entry's gate holds reference one of its own offers.
  for (const entry of fixture.coordinationEntries) {
    const offerIds = new Set(entry.offers.map((offer) => offer.workItemId));
    for (const hold of entry.gateHolds) {
      require(offerIds.has(hold.workItemId), `entry ${entry.worklogRoot}: gate hold names unknown offer ${hold.workItemId}`);
    }
  }

  // Decision rows use the documented outcome vocabulary; a dispatched row
  // carries a dispatchingRoot, a no-dispatch row never fabricates one.
  for (const row of fixture.decisionLogExcerpt) {
    require(row.outcome === 'dispatched' || row.outcome === 'no-dispatch', `decision row ${row.at}: unknown outcome "${row.outcome}"`);
    require(typeof row.reason === 'string' && row.reason.length > 0, `decision row ${row.at}: reason missing`);
    if (row.outcome === 'dispatched') {
      require(typeof row.dispatchingRoot === 'string', `decision row ${row.at}: dispatched row without dispatchingRoot`);
    } else {
      require(row.dispatchingRoot === undefined, `decision row ${row.at}: no-dispatch row fabricates dispatchingRoot`);
    }
  }

  // Cursor history entries and root records agree with the schema-v2 shape.
  for (const charge of fixture.cursorFile.history) {
    require(typeof charge.root === 'string' && !Number.isNaN(Date.parse(charge.at)), `cursor history entry invalid: ${JSON.stringify(charge)}`);
  }
  for (const [root, record] of Object.entries(fixture.cursorFile.roots)) {
    require(typeof record.lastServed === 'string' && !Number.isNaN(Date.parse(record.lastServed)), `cursor root record invalid for ${root}`);
    // Consistency pin: the root's lastServed IS the `at` of its most recent
    // history entry (the cursor file records one charge per consumption).
    const charges = fixture.cursorFile.history.filter((charge) => charge.root === root);
    if (charges.length > 0) {
      const latest = charges.map((charge) => Date.parse(charge.at)).reduce((a, b) => Math.max(a, b));
      require(Date.parse(record.lastServed) === latest, `cursor root ${root}: lastServed ${record.lastServed} does not match its last history charge`);
    }
  }

  return violations;
}

// ── The recording WatchdogDeps double ──────────────────────────────────

/** One recorded seam call. */
export interface WatchdogDepsCallRecord {
  seam: WatchdogDepsSeam;
  args: readonly unknown[];
}

/** The recording double plus its call ledger. */
export interface RecordingWatchdogDeps {
  /** The injected boundary — pass this to any watchdog code under test. */
  deps: WatchdogDeps;
  /** Every seam call, in order, with its arguments. */
  calls: WatchdogDepsCallRecord[];
  /** The recorded calls that hit a mutation seam (`writeCursor`) — live view. */
  readonly mutations: WatchdogDepsCallRecord[];
  /** The recorded bookkeeping writes (`writeState`) — live view. */
  readonly stateWrites: WatchdogDepsCallRecord[];
  /** The recorded bookkeeping log appends (`appendLog`) — live view. */
  readonly logAppends: WatchdogDepsCallRecord[];
  /** The recorded outbound Discord webhook posts (`postWebhook`) — live view. */
  readonly webhookPosts: WatchdogDepsCallRecord[];
  /** Reset the ledger without replacing the deps object. */
  reset(): void;
}

/**
 * Build the recording `WatchdogDeps` double. Defaults answer neutrally
 * (read seams succeed with empty payloads; the cursor charge succeeds), so a
 * test only overrides the seam it exercises — the same convention as
 * `makeDeps()` in `downtime-worker.fixtures.ts`. Plain closures, no `vi.fn()`:
 * the ledger IS the spy.
 */
export function makeRecordingWatchdogDeps(
  overrides: Partial<WatchdogDeps> = {},
): RecordingWatchdogDeps {
  const calls: WatchdogDepsCallRecord[] = [];
  const record = (seam: WatchdogDepsSeam, args: readonly unknown[]): void => {
    calls.push({ seam, args });
  };

  const deps: WatchdogDeps = {
    async exec(argv: readonly string[], cwd?: string): Promise<WatchdogExecResult> {
      record('exec', [argv, cwd]);
      return overrides.exec?.(argv, cwd) ?? { ok: true, stdout: '[]', stderr: '', exitCode: 0 };
    },
    async httpGet(url: string): Promise<WatchdogHttpResponse> {
      record('httpGet', [url]);
      return overrides.httpGet?.(url) ?? { ok: true, status: 200, body: '{}' };
    },
    async postWebhook(url: string, body: string): Promise<WatchdogHttpResponse> {
      record('postWebhook', [url, body]);
      return overrides.postWebhook?.(url, body) ?? { ok: true, status: 204, body: '' };
    },
    async readState(path: string): Promise<string | null> {
      record('readState', [path]);
      return overrides.readState?.(path) ?? null;
    },
    async writeCursor(request: WatchdogCursorChargeRequest): Promise<WatchdogCursorChargeResult> {
      record('writeCursor', [request]);
      return overrides.writeCursor?.(request) ?? { ok: true, lockAcquired: true };
    },
    async writeState(path: string, content: string): Promise<boolean> {
      record('writeState', [path, content]);
      return overrides.writeState?.(path, content) ?? true;
    },
    async appendLog(path: string, line: string): Promise<boolean> {
      record('appendLog', [path, line]);
      return overrides.appendLog?.(path, line) ?? true;
    },
  };

  return {
    deps,
    calls,
    // Live views: `calls` is mutated in place, so filter on read.
    get mutations(): WatchdogDepsCallRecord[] {
      return calls.filter((call) => call.seam === 'writeCursor');
    },
    get stateWrites(): WatchdogDepsCallRecord[] {
      return calls.filter((call) => call.seam === 'writeState');
    },
    get logAppends(): WatchdogDepsCallRecord[] {
      return calls.filter((call) => call.seam === 'appendLog');
    },
    get webhookPosts(): WatchdogDepsCallRecord[] {
      return calls.filter((call) => call.seam === 'postWebhook');
    },
    reset() {
      calls.length = 0;
    },
  };
}