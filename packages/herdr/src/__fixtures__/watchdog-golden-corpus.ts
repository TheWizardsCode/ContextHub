// packages/herdr/src/__fixtures__/watchdog-golden-corpus.ts
//
// Golden-fixture corpus for the machine-level downtime-dispatch watchdog
// (WL-0MXZCT2TT004XTPJ, child of WL-0MXYMK2K1005ONZC — test-first ordering:
// the corpus lands BEFORE any production watchdog code exists).
//
// The corpus covers the parent AC2 witness set:
//
//   (a) ONE positive golden fixture — the 2026-12-21/22 AI_Hell
//       `root-starvation` livelock (RCA: WL-0MXYKKJGH000TMMS). A terminal
//       `dependency-blocked` tick on the first fair-share root starved every
//       other project for ~12 h with zero notifications: the tick neither
//       tried the entry's other offers nor charged the round-robin cursor,
//       so the next tick selected the same root again — a permanent livelock.
//
//   (b) FIVE negative fixtures — the legitimate "not dispatching" shapes that
//       must NEVER classify as a stall: full implement cap with a live pane,
//       `idle-age-pending`, all offers gated, code freeze and the manual
//       disable marker.
//
// Every fixture is derived from the real incident's DATA SHAPE (the
// decision-log vocabulary and cursor schema documented in
// `docs/dev/downtime-dispatcher.md` — `outcome` / `selectedRoot` /
// `dispatchingRoot` / `reason` rows, the schema-v2
// `downtime-round-robin-by-root.json` file, check-in entries with bounded
// `offers`) and is deterministic and replayable: plain data only, no clocks,
// no randomness, no filesystem access. Item ids carry the `AH-` prefix are
// verbatim incident ids; peer-root offers use synthetic `*-GOLDEN-*` stand-ins
// because the incident report names no peer item ids.

// ── Fault-class vocabulary (parent WL-0MXYMK2K1005ONZC design §2) ─────

/** Exactly one fault class per watchdog run, in the parent's precedence order. */
export type WatchdogFaultClass =
  | 'none'
  | 'no-leader'
  | 'instances-down'
  | 'paused-errors'
  | 'expected-hold'
  | 'proxy-unavailable'
  | 'proxy-not-idle'
  | 'budget-full'
  | 'audit-budget-saturated'
  | 'all-offers-gated'
  | 'root-starvation'
  | 'wl-error'
  | 'unknown-stall';

/** Bounded offer buckets (the classifier's output union, v2 coordination). */
export type WatchdogOfferKind = 'implement' | 'audit' | 'prep';

// ── Snapshot fixture shape ─────────────────────────────────────────────

/** One advertised offer of a coordination entry (v2 `offers` payload). */
export interface WatchdogOfferFixture {
  kind: WatchdogOfferKind;
  workItemId: string;
}

/** A gate refusal recorded against one offer (decision-log vocabulary). */
export interface WatchdogGateHoldFixture {
  workItemId: string;
  reason: string;
  detail?: string;
}

/** A coordination-file entry (check-in) as the watchdog's read-state sees it. */
export interface WatchdogCoordinationEntryFixture {
  instanceId: string;
  worklogRoot: string;
  directory: string;
  assignedAt: string;
  lastUpdated: string;
  offers: WatchdogOfferFixture[];
  /** Per-offer gate refusals (empty when every offer is admissible). */
  gateHolds: WatchdogGateHoldFixture[];
  /** Retained held-demand entry marker (empty offers + stable heldReason). */
  heldReason?: string;
}

/**
 * One leader decision-log row. The incident's terminal refusal rows carry no
 * `itemId` (a documented observability gap the parent closes in its own AC8)
 * — the fixture mirrors that shape so the future classifier cannot depend on
 * a field the real 12 h case never had.
 */
export interface WatchdogDecisionRowFixture {
  at: string;
  outcome: 'dispatched' | 'no-dispatch';
  selectedRoot: string | null;
  dispatchingRoot?: string;
  reason: string;
  itemId?: string;
}

/** Schema-v2 `downtime-round-robin-by-root.json` cursor file. */
export interface WatchdogCursorFixture {
  version: 2;
  roots: Record<string, { lastServed: string }>;
  history: Array<{ root: string; at: string }>;
}

/** `GET /llama/local/status` fields the watchdog's capacity read consumes. */
export interface WatchdogProxyStatusFixture {
  llamaServerRunning: boolean;
  availableSlots: number;
  totalSlots: number;
  capacityHint: 'idle' | 'busy';
  idleAgeSeconds: number;
}

/** A pane from `herdr pane list` (liveness evidence). */
export interface WatchdogPaneFixture {
  paneId: string;
  label: string;
  kind: 'downtime' | 'operator';
  alive: boolean;
}

/** Leader-lease evidence (`downtime-leader-lease.json`). */
export interface WatchdogLeaderLeaseFixture {
  leaderId: string;
  root: string;
  updatedAt: string;
}

/** Holds/overrides evidence: code-freeze marker, manual disable, quiet hours. */
export interface WatchdogHoldsFixture {
  codeFreeze: 'frozen' | 'not-frozen' | 'ambiguous';
  manualDisable: boolean;
  quietHours: boolean;
}

/** What the classifier must report for this snapshot (the fixture's contract). */
export interface WatchdogFixtureExpectation {
  /** `"Not dispatching" is NOT "blocked"` — a stall requires opportunity. */
  stall: boolean;
  faultClass: WatchdogFaultClass;
}

/**
 * One complete read-only watchdog snapshot. Every field maps to a source the
 * parent design §1 (Observe) lists; the future classifier consumes exactly
 * these shapes through the injected `WatchdogDeps` boundary.
 */
export interface WatchdogSnapshotFixture {
  name: string;
  description: string;
  /** The frozen evaluation instant of the snapshot (deterministic replay). */
  observedAt: string;
  expectation: WatchdogFixtureExpectation;
  leaderLease: WatchdogLeaderLeaseFixture | null;
  /** Instance ids checking in every ~5 min (liveness evidence). */
  instancesCheckingIn: string[];
  coordinationEntries: WatchdogCoordinationEntryFixture[];
  cursorFile: WatchdogCursorFixture;
  proxyStatus: WatchdogProxyStatusFixture;
  panes: WatchdogPaneFixture[];
  /** Implement-cap evidence: cap and in-flight count (full cap ⇒ no slot). */
  implementCap: { cap: number; inFlight: number };
  /** Bounded excerpt of the leader decision log (full window is far larger). */
  decisionLogExcerpt: WatchdogDecisionRowFixture[];
  /** Counts of the FULL window the excerpt stands for (evidence of scale). */
  decisionRowCounts: Record<string, number>;
  /** Last real work-item dispatch per root (`downtime-dispatches.log`). */
  lastDispatchByRoot: Record<string, string>;
  holds: WatchdogHoldsFixture;
}

// ── Incident constants (2026-12-21/22 AI_Hell livelock, WL-0MXYKKJGH000TMMS) ──

export const AI_HELL_ROOT = '/home/rgardler/projects/AI_Hell';
export const SORRAAGENTS_ROOT = '/home/rgardler/projects/SorraAgents';
export const CONTEXT_HUB_ROOT = '/home/rgardler/projects/ContextHub';
export const TCE_ROOT = '/home/rgardler/projects/tce-the-rising';
export const LEADER_ROOT = '/home/rgardler/projects/tce-main-street';

/** The incident's leader instance (id abbreviated in the RCA; deterministic stand-in). */
export const GOLDEN_LEADER_ID = '6de27c5e-0000-4000-8000-000000000000';

/** The stall window the RCA records: 2026-12-21T22:20Z → 2026-12-22T10:36Z. */
export const GOLDEN_STALL_WINDOW_START = '2026-12-21T22:20:00.000Z';
export const GOLDEN_STALL_WINDOW_END = '2026-12-22T10:36:00.000Z';

/** Verbatim incident item ids (AI_Hell entry offers and the blocking dependency). */
export const GOLDEN_ITEM_IMPLEMENT = 'AH-0MXWEX0X8003VDAR'; // review-queue-hold
export const GOLDEN_ITEM_AUDIT = 'AH-0MXBYRJ1G005YWRW'; // admissible, silently refused
export const GOLDEN_ITEM_PREP = 'AH-0MXTGQ8PE0053GBZ'; // dependency-blocked
export const GOLDEN_ITEM_BLOCKER = 'AH-0MXLTK4JW0021ZGM'; // status: blocked

/**
 * AI_Hell's cursor `lastServed` (RCA: "12 dispatches in window, lastServed
 * 2026-12-20T23:07Z, oldest of the tie group"). Fair-share sorted AI_Hell
 * first on the in-window dispatch COUNT; `lastServed` is only the tie-break.
 */
export const GOLDEN_AI_HELL_LAST_SERVED = '2026-12-20T23:07:00.000Z';
/** Last cursor history entry of the livelock: tce-the-rising, 2026-12-21T11:14Z. */
export const GOLDEN_LAST_HISTORY_ENTRY = '2026-12-21T11:14:00.000Z';
/** Last work-item dispatch in ANY root's log: ContextHub, 2026-12-20T23:49Z. */
export const GOLDEN_LAST_DISPATCH = '2026-12-20T23:49:00.000Z';

/** The incident's full-window decision-row counts (evidence of the livelock). */
export const GOLDEN_DECISION_ROW_COUNTS: Record<string, number> = {
  'dependency-blocked': 915,
  'idle-age-qualified': 911,
};

/** The proxy's incident readings: idle, 3/4 slots free, idle age ~4457 s. */
export const GOLDEN_PROXY_IDLE_AGE_SECONDS = 4457;

/**
 * The idle-age wait threshold the negative `idle-age-pending` fixture stays
 * under (the dispatcher's idle-age gate; the watchdog reuses the dispatcher's
 * own parser semantics). Kept fixture-local until the production config lands.
 */
export const WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS = 600;

// ── Deterministic builders ─────────────────────────────────────────────

function iso(ms: number): string {
  return new Date(ms).toISOString();
}

function atOffset(baseIso: string, seconds: number): string {
  return iso(Date.parse(baseIso) + seconds * 1000);
}

/**
 * A bounded, deterministic excerpt of the livelock decision log: the two
 * repeating row shapes the RCA records (terminal `dependency-blocked`
 * selections of AI_Hell interleaved with `idle-age-qualified` markers), at
 * the leader's ~tick cadence. 24 rows stand in for the incident's 915 + 911
 * (the counts live in `GOLDEN_DECISION_ROW_COUNTS`).
 */
export function buildGoldenDecisionExcerpt(): WatchdogDecisionRowFixture[] {
  const rows: WatchdogDecisionRowFixture[] = [];
  for (let i = 0; i < 12; i += 1) {
    rows.push({
      at: atOffset(GOLDEN_STALL_WINDOW_START, i * 120),
      outcome: 'no-dispatch',
      selectedRoot: AI_HELL_ROOT,
      reason: 'idle-age-qualified',
    });
    rows.push({
      at: atOffset(GOLDEN_STALL_WINDOW_START, i * 120 + 60),
      outcome: 'no-dispatch',
      selectedRoot: AI_HELL_ROOT,
      // Terminal for the whole tick: no itemId, no dispatchingRoot, no
      // offerRejections — the incident's evidence-loss shape, verbatim.
      reason: 'dependency-blocked',
    });
  }
  return rows;
}

// ── (a) Positive golden fixture: the root-starvation livelock ─────────

/**
 * The 2026-12-21/22 AI_Hell livelock. Stall evidence: four roots advertising
 * admissible offers, six instances checking in, idle proxy capacity and a
 * healthy leader — yet 915 consecutive `dependency-blocked` decisions pinned
 * `selectedRoot=AI_Hell` for ~12 h with the cursor never charged.
 */
export const GOLDEN_ROOT_STARVATION_FIXTURE: WatchdogSnapshotFixture = {
  name: 'root-starvation-livelock-2026-12-21',
  description:
    'Positive golden fixture: terminal dependency-blocked tick on the first ' +
    'fair-share root (AI_Hell) starves every other project for ~12 h ' +
    '(WL-0MXYKKJGH000TMMS).',
  observedAt: GOLDEN_STALL_WINDOW_END,
  expectation: { stall: true, faultClass: 'root-starvation' },
  leaderLease: {
    leaderId: GOLDEN_LEADER_ID,
    root: LEADER_ROOT,
    updatedAt: atOffset(GOLDEN_STALL_WINDOW_END, -30),
  },
  instancesCheckingIn: [
    'inst-golden-1',
    'inst-golden-2',
    'inst-golden-3',
    'inst-golden-4',
    'inst-golden-5',
    'inst-golden-6',
  ],
  coordinationEntries: [
    {
      instanceId: 'inst-golden-1',
      worklogRoot: AI_HELL_ROOT,
      directory: AI_HELL_ROOT,
      assignedAt: atOffset(GOLDEN_STALL_WINDOW_START, -86400),
      lastUpdated: atOffset(GOLDEN_STALL_WINDOW_END, -120),
      offers: [
        { kind: 'implement', workItemId: GOLDEN_ITEM_IMPLEMENT },
        { kind: 'audit', workItemId: GOLDEN_ITEM_AUDIT },
        { kind: 'prep', workItemId: GOLDEN_ITEM_PREP },
      ],
      gateHolds: [
        {
          workItemId: GOLDEN_ITEM_IMPLEMENT,
          reason: 'review-queue-hold',
          detail: 'AI_Hell has 79 items in_review',
        },
        {
          workItemId: GOLDEN_ITEM_PREP,
          reason: 'dependency-blocked',
          detail: `depends on ${GOLDEN_ITEM_BLOCKER} (status blocked)`,
        },
      ],
    },
    {
      instanceId: 'inst-golden-2',
      worklogRoot: SORRAAGENTS_ROOT,
      directory: SORRAAGENTS_ROOT,
      assignedAt: atOffset(GOLDEN_STALL_WINDOW_START, -86400),
      lastUpdated: atOffset(GOLDEN_STALL_WINDOW_END, -180),
      offers: [{ kind: 'implement', workItemId: 'SA-GOLDEN-IMPL-0001' }],
      gateHolds: [],
    },
    {
      instanceId: 'inst-golden-3',
      worklogRoot: CONTEXT_HUB_ROOT,
      directory: CONTEXT_HUB_ROOT,
      assignedAt: atOffset(GOLDEN_STALL_WINDOW_START, -86400),
      lastUpdated: atOffset(GOLDEN_STALL_WINDOW_END, -240),
      offers: [{ kind: 'audit', workItemId: 'WL-GOLDEN-AUDIT-0001' }],
      gateHolds: [],
    },
    {
      instanceId: 'inst-golden-4',
      worklogRoot: TCE_ROOT,
      directory: TCE_ROOT,
      assignedAt: atOffset(GOLDEN_STALL_WINDOW_START, -86400),
      lastUpdated: atOffset(GOLDEN_STALL_WINDOW_END, -300),
      offers: [{ kind: 'prep', workItemId: 'TCE-GOLDEN-PREP-0001' }],
      gateHolds: [],
    },
  ],
  cursorFile: {
    version: 2,
    roots: {
      // AI_Hell: oldest of the tie group → fair-share ordering picks it first,
      // every tick, forever (the livelock).
      [AI_HELL_ROOT]: { lastServed: GOLDEN_AI_HELL_LAST_SERVED },
      [SORRAAGENTS_ROOT]: { lastServed: '2026-12-20T21:30:00.000Z' },
      // ContextHub's last cursor charge matches the incident's last real
      // work-item dispatch (2026-12-20T23:49Z, from its dispatch log).
      [CONTEXT_HUB_ROOT]: { lastServed: GOLDEN_LAST_DISPATCH },
      // tce-the-rising's LAST cursor write is the livelock's final history
      // entry (the incident's last charge — a consumed spawn-failed charge);
      // `lastServed` tracks the cursor file, not the dispatch log.
      [TCE_ROOT]: { lastServed: GOLDEN_LAST_HISTORY_ENTRY },
    },
    // The cursor's LAST history entry predates the stall window: no offer was
    // ever consumed during the livelock, so the cursor was never charged.
    history: [
      { root: SORRAAGENTS_ROOT, at: '2026-12-20T21:30:00.000Z' },
      { root: CONTEXT_HUB_ROOT, at: '2026-12-20T22:40:00.000Z' },
      { root: AI_HELL_ROOT, at: GOLDEN_AI_HELL_LAST_SERVED },
      { root: CONTEXT_HUB_ROOT, at: GOLDEN_LAST_DISPATCH },
      // A consumed spawn-failed charge after the last real dispatch (the
      // incident's last cursor write) — and then NOTHING for the whole stall.
      { root: TCE_ROOT, at: GOLDEN_LAST_HISTORY_ENTRY },
    ],
  },
  proxyStatus: {
    llamaServerRunning: true,
    availableSlots: 3,
    totalSlots: 4,
    capacityHint: 'idle',
    idleAgeSeconds: GOLDEN_PROXY_IDLE_AGE_SECONDS,
  },
  panes: [],
  implementCap: { cap: 2, inFlight: 0 },
  decisionLogExcerpt: buildGoldenDecisionExcerpt(),
  decisionRowCounts: { ...GOLDEN_DECISION_ROW_COUNTS },
  lastDispatchByRoot: {
    [AI_HELL_ROOT]: GOLDEN_AI_HELL_LAST_SERVED,
    [SORRAAGENTS_ROOT]: '2026-12-20T21:30:00.000Z',
    [CONTEXT_HUB_ROOT]: GOLDEN_LAST_DISPATCH,
    [TCE_ROOT]: '2026-12-20T19:15:00.000Z',
  },
  holds: { codeFreeze: 'not-frozen', manualDisable: false, quietHours: false },
};

// ── (b) Negative fixtures: legitimate "not dispatching" shapes ────────

/**
 * Shared healthy base the negative fixtures vary: healthy leader, six
 * checking-in instances, idle proxy, no holds. Each negative overrides the
 * ONE signal that makes its shape legitimate.
 */
function negativeBase(name: string, description: string, expectation: WatchdogFixtureExpectation): WatchdogSnapshotFixture {
  const observedAt = '2026-12-22T14:00:00.000Z';
  return {
    name,
    description,
    observedAt,
    expectation,
    leaderLease: {
      leaderId: GOLDEN_LEADER_ID,
      root: LEADER_ROOT,
      updatedAt: atOffset(observedAt, -30),
    },
    instancesCheckingIn: [
      'inst-neg-1',
      'inst-neg-2',
      'inst-neg-3',
      'inst-neg-4',
      'inst-neg-5',
      'inst-neg-6',
    ],
    coordinationEntries: [
      {
        instanceId: 'inst-neg-1',
        worklogRoot: CONTEXT_HUB_ROOT,
        directory: CONTEXT_HUB_ROOT,
        assignedAt: atOffset(observedAt, -86400),
        lastUpdated: atOffset(observedAt, -120),
        offers: [{ kind: 'implement', workItemId: 'WL-GOLDEN-IMPL-0001' }],
        gateHolds: [],
      },
    ],
    cursorFile: {
      version: 2,
      roots: { [CONTEXT_HUB_ROOT]: { lastServed: atOffset(observedAt, -3600) } },
      history: [{ root: CONTEXT_HUB_ROOT, at: atOffset(observedAt, -3600) }],
    },
    proxyStatus: {
      llamaServerRunning: true,
      availableSlots: 4,
      totalSlots: 4,
      capacityHint: 'idle',
      idleAgeSeconds: 900,
    },
    panes: [],
    implementCap: { cap: 2, inFlight: 0 },
    decisionLogExcerpt: [],
    decisionRowCounts: {},
    lastDispatchByRoot: { [CONTEXT_HUB_ROOT]: atOffset(observedAt, -3600) },
    holds: { codeFreeze: 'not-frozen', manualDisable: false, quietHours: false },
  };
}

/**
 * Negative 1 — full implement cap with a live pane. Proxy idle and an
 * admissible offer exist, but the implement cap is full and a live pane is
 * in flight: NO opportunity, so no stall (parent AC2: a long implement pane
 * under a full cap never produces a false positive).
 */
export const NEGATIVE_FULL_CAP_LIVE_PANE: WatchdogSnapshotFixture = {
  ...negativeBase(
    'full-implement-cap-live-pane',
    'Negative: implement cap full with a live in-flight pane — no opportunity, not a stall.',
    { stall: false, faultClass: 'none' },
  ),
  implementCap: { cap: 2, inFlight: 2 },
  panes: [
    { paneId: 'pane-golden-cap-1', label: 'Downtime implement WL-GOLDEN-IMPL-0001', kind: 'downtime', alive: true },
  ],
  proxyStatus: {
    llamaServerRunning: true,
    availableSlots: 4,
    totalSlots: 4,
    capacityHint: 'idle',
    idleAgeSeconds: 900,
  },
  decisionLogExcerpt: [
    {
      at: '2026-12-22T13:58:00.000Z',
      outcome: 'no-dispatch',
      selectedRoot: CONTEXT_HUB_ROOT,
      reason: 'implement-cap-full',
    },
  ],
};

/**
 * Negative 2 — `idle-age-pending`. The proxy is idle but its idle age is
 * under the threshold: the dispatcher is legitimately waiting out the idle
 * age, so no stall (parent AC2).
 */
export const NEGATIVE_IDLE_AGE_PENDING: WatchdogSnapshotFixture = {
  ...negativeBase(
    'idle-age-pending',
    'Negative: proxy idle below the idle-age threshold — legitimate wait, not a stall.',
    { stall: false, faultClass: 'proxy-not-idle' },
  ),
  proxyStatus: {
    llamaServerRunning: true,
    availableSlots: 4,
    totalSlots: 4,
    capacityHint: 'idle',
    idleAgeSeconds: 120, // < WATCHDOG_IDLE_AGE_THRESHOLD_SECONDS
  },
  decisionLogExcerpt: [
    {
      at: '2026-12-22T13:59:00.000Z',
      outcome: 'no-dispatch',
      selectedRoot: CONTEXT_HUB_ROOT,
      reason: 'idle-age-pending',
    },
  ],
};

/**
 * Negative 3 — all offers gated. Every advertised offer is gate-refused
 * (review-queue hold, non-terminal cooldown): demand exists but nothing is
 * admissible, so no stall — and the state is deliberately not notified.
 */
export const NEGATIVE_ALL_OFFERS_GATED: WatchdogSnapshotFixture = {
  ...negativeBase(
    'all-offers-gated',
    'Negative: every offer gate-refused — legitimate, not a stall.',
    { stall: false, faultClass: 'all-offers-gated' },
  ),
  coordinationEntries: [
    {
      instanceId: 'inst-neg-1',
      worklogRoot: CONTEXT_HUB_ROOT,
      directory: CONTEXT_HUB_ROOT,
      assignedAt: '2026-12-21T14:00:00.000Z',
      lastUpdated: '2026-12-22T13:58:00.000Z',
      offers: [
        { kind: 'implement', workItemId: 'WL-GOLDEN-IMPL-0002' },
        { kind: 'audit', workItemId: 'WL-GOLDEN-AUDIT-0002' },
      ],
      gateHolds: [
        { workItemId: 'WL-GOLDEN-IMPL-0002', reason: 'review-queue-hold' },
        { workItemId: 'WL-GOLDEN-AUDIT-0002', reason: 'non-terminal-cooldown' },
      ],
    },
  ],
  decisionLogExcerpt: [
    {
      at: '2026-12-22T13:58:30.000Z',
      outcome: 'no-dispatch',
      selectedRoot: CONTEXT_HUB_ROOT,
      reason: 'review-queue-hold',
    },
  ],
};

/**
 * Negative 4 — code freeze. The code-freeze marker is `frozen`: an
 * `expected-hold`, never a stall.
 */
export const NEGATIVE_CODE_FREEZE: WatchdogSnapshotFixture = {
  ...negativeBase(
    'code-freeze',
    'Negative: code-freeze marker frozen — expected hold, not a stall.',
    { stall: false, faultClass: 'expected-hold' },
  ),
  holds: { codeFreeze: 'frozen', manualDisable: false, quietHours: false },
  decisionLogExcerpt: [
    {
      at: '2026-12-22T13:58:30.000Z',
      outcome: 'no-dispatch',
      selectedRoot: CONTEXT_HUB_ROOT,
      reason: 'code-freeze',
    },
  ],
};

/**
 * Negative 5 — manual disable marker. `.herdr-downtime-disabled` is present:
 * an `expected-hold`, never a stall.
 */
export const NEGATIVE_MANUAL_DISABLE: WatchdogSnapshotFixture = {
  ...negativeBase(
    'manual-disable-marker',
    'Negative: manual disable marker present — expected hold, not a stall.',
    { stall: false, faultClass: 'expected-hold' },
  ),
  holds: { codeFreeze: 'not-frozen', manualDisable: true, quietHours: false },
  decisionLogExcerpt: [],
};

/** The complete corpus: one positive + five negative fixtures. */
export const WATCHDOG_FIXTURE_CORPUS: readonly WatchdogSnapshotFixture[] = [
  GOLDEN_ROOT_STARVATION_FIXTURE,
  NEGATIVE_FULL_CAP_LIVE_PANE,
  NEGATIVE_IDLE_AGE_PENDING,
  NEGATIVE_ALL_OFFERS_GATED,
  NEGATIVE_CODE_FREEZE,
  NEGATIVE_MANUAL_DISABLE,
];