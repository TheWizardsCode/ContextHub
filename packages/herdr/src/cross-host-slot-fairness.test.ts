/**
 * packages/herdr/src/cross-host-slot-fairness.test.ts — unit tests for the
 * off-log cross-host slot fairness reduction (WL-0MWNYIL3Y0093GY0,
 * child WL-0MWO36PZ800887BI AC6: the measurement helper's reduction logic must
 * be unit-tested).
 *
 * The reducer is the only thing measured here: it parses proxy log text and
 * reduces it. Every fixture is an inline log sample, so the suite is
 * deterministic and never touches the network, the filesystem or the dispatch
 * loop (the module is deliberately a hot-path-free leaf).
 */

import { describe, it, expect } from 'vitest';
import {
  buildSessionHostMap,
  parseProxyLogLine,
  parseProxyLogText,
  unwrapProxyLogPayload,
  unionIntervalSeconds,
  reduceCrossHostSlotFairness,
  formatCrossHostFairnessTable,
  formatShare,
  type DispatchHostRecord,
  type ProxyLogLine,
} from './cross-host-slot-fairness.js';

/** Build one log line with the real proxy prefix. */
function line(ts: string, event: string, rest = ''): string {
  return `2026-11-30 ${ts} - INFO - ${event} ${rest}`.trimEnd();
}

// ── parseProxyLogLine ─────────────────────────────────────────────────

describe('parseProxyLogLine', () => {
  it('parses the timestamp, event and key=value fields', () => {
    const parsed = parseProxyLogLine(
      line('14:46:35,129', 'status_request', 'client_ip=192.168.0.191 available_slots=0 local_owner_session_id=herdr-1'),
    );
    expect(parsed).not.toBeNull();
    expect(parsed!.event).toBe('status_request');
    expect(parsed!.fields.client_ip).toBe('192.168.0.191');
    expect(parsed!.fields.available_slots).toBe('0');
    expect(parsed!.fields.local_owner_session_id).toBe('herdr-1');
    // 2026-11-30T14:46:35.129Z
    expect(parsed!.timestampMs).toBe(Date.UTC(2026, 10, 30, 14, 46, 35, 129));
  });

  it('accepts warning/error prefixes and dotted event names', () => {
    expect(parseProxyLogLine('2026-11-30 14:48:47,628 - WARNING - lease_released session=x')!.event).toBe(
      'lease_released',
    );
    expect(parseProxyLogLine('2026-11-30 14:48:47,628 - ERROR - some.event a=b')!.event).toBe(
      'some.event',
    );
  });

  it('returns null for blank, SSE and unrecognised lines', () => {
    expect(parseProxyLogLine('')).toBeNull();
    expect(parseProxyLogLine(': keepalive')).toBeNull();
    expect(parseProxyLogLine('not a log line at all')).toBeNull();
    expect(parseProxyLogLine('data: {"initial":"x"}')).toBeNull();
  });

  it('keeps the last value of a repeated field (deterministic)', () => {
    const parsed = parseProxyLogLine(line('10:00:00,000', 'x', 'a=1 a=2'));
    expect(parsed!.fields.a).toBe('2');
  });
});

// ── unwrapProxyLogPayload / parseProxyLogText ─────────────────────────

describe('unwrapProxyLogPayload', () => {
  it('returns a plain log unchanged', () => {
    const plain = line('10:00:00,000', 'status_request', 'client_ip=1.2.3.4');
    expect(unwrapProxyLogPayload(plain)).toBe(plain);
  });

  it('extracts and concatenates initial + line SSE payloads', () => {
    const sse = [
      'data: ' + JSON.stringify({ initial: 'A\nB' }),
      '',
      ': keepalive',
      'data: ' + JSON.stringify({ line: 'C' }),
    ].join('\n');
    expect(unwrapProxyLogPayload(sse)).toBe('A\nB\nC');
  });

  it('falls back to the raw text when no data payload parses', () => {
    const raw = 'data: not-json';
    expect(unwrapProxyLogPayload(raw)).toBe(raw);
  });
});

describe('parseProxyLogText', () => {
  it('parses a plain multi-line log and skips blank/keepalive lines', () => {
    const text = [
      line('10:00:00,000', 'status_request', 'client_ip=1.1.1.1'),
      '',
      line('10:00:01,000', 'audit_lease_acquired', 'client_ip=1.1.1.1 ttl_s=60'),
    ].join('\n');
    const parsed = parseProxyLogText(text);
    expect(parsed).toHaveLength(2);
    expect(parsed[0].event).toBe('status_request');
    expect(parsed[1].event).toBe('audit_lease_acquired');
  });

  it('parses an SSE-wrapped payload too', () => {
    const inner = [line('10:00:00,000', 'status_request', 'client_ip=1.1.1.1')].join('\n');
    const sse = 'data: ' + JSON.stringify({ initial: inner }) + '\n';
    expect(parseProxyLogText(sse)).toHaveLength(1);
  });
});

// ── unionIntervalSeconds ──────────────────────────────────────────────

describe('unionIntervalSeconds', () => {
  it('totals disjoint intervals', () => {
    expect(unionIntervalSeconds([[0, 1000], [2000, 3000]])).toBe(2);
  });

  it('merges overlapping and adjacent intervals (hourly renewal counted once)', () => {
    expect(unionIntervalSeconds([[0, 3600_000], [3600_000, 7200_000]])).toBe(7200);
    expect(unionIntervalSeconds([[0, 2000], [1000, 3000]])).toBe(3);
  });

  it('ignores inverted, zero and non-finite intervals', () => {
    expect(unionIntervalSeconds([[1000, 1000], [2000, 1000], [NaN, 5]])).toBe(0);
  });

  it('returns 0 for an empty set', () => {
    expect(unionIntervalSeconds([])).toBe(0);
  });
});

// ── reduceCrossHostSlotFairness ───────────────────────────────────────

/** Two hosts: .191 polls 4× (2 free-observed), .5 polls 1× (0 free). */
function twoHostFixture(): ProxyLogLine[] {
  return parseProxyLogText(
    [
      line('10:00:00,000', 'status_request', 'client_ip=192.168.0.191 available_slots=1 local_owner_session_id=herdr-A'),
      line('10:00:10,000', 'status_request', 'client_ip=192.168.0.191 available_slots=0 local_owner_session_id=herdr-A'),
      line('10:00:20,000', 'status_request', 'client_ip=192.168.0.5  available_slots=0 local_owner_session_id=herdr-B'),
      line('10:00:30,000', 'status_request', 'client_ip=192.168.0.191 available_slots=1 local_owner_session_id=herdr-B'),
      line('10:00:40,000', 'status_request', 'client_ip=192.168.0.191 available_slots=2 local_owner_session_id=herdr-B'),
    ].join('\n'),
  );
}

describe('reduceCrossHostSlotFairness — participation', () => {
  it('counts per-host polls and shares', () => {
    const r = reduceCrossHostSlotFairness(twoHostFixture());
    expect(r.totalStatusPolls).toBe(5);
    expect(r.windowSeconds).toBe(40);
    const byHost = Object.fromEntries(r.hosts.map((h) => [h.host, h]));
    expect(byHost['192.168.0.191'].statusPolls).toBe(4);
    expect(byHost['192.168.0.5'].statusPolls).toBe(1);
    expect(byHost['192.168.0.191'].pollShare).toBeCloseTo(4 / 5);
    expect(byHost['192.168.0.5'].pollShare).toBeCloseTo(1 / 5);
    // Ordered by poll count descending.
    expect(r.hosts[0].host).toBe('192.168.0.191');
  });

  it('counts free-slot and busy observations, ignoring unusable counts', () => {
    const lines = parseProxyLogText(
      [
        line('10:00:00,000', 'status_request', 'client_ip=h1 available_slots=1'),
        line('10:00:10,000', 'status_request', 'client_ip=h1 available_slots=0'),
        line('10:00:20,000', 'status_request', 'client_ip=h1 available_slots=bad'),
        line('10:00:30,000', 'status_request', 'client_ip=h1'),
      ].join('\n'),
    );
    const [h] = reduceCrossHostSlotFairness(lines).hosts;
    expect(h.pollsObservingFreeSlot).toBe(1);
    expect(h.pollsObservingNoFreeSlot).toBe(1);
    // 2 usable samples, 1 free → 50 %.
    expect(h.observedFreeSlotFraction).toBeCloseTo(0.5);
  });

  it('reports an unknown free fraction (null) when no usable count exists', () => {
    const lines = parseProxyLogText(
      [line('10:00:00,000', 'status_request', 'client_ip=h1'), line('10:00:01,000', 'status_request', 'client_ip=h1')].join('\n'),
    );
    expect(reduceCrossHostSlotFairness(lines).hosts[0].observedFreeSlotFraction).toBeNull();
  });
});

describe('reduceCrossHostSlotFairness — audit slot attribution', () => {
  it('attributes audit lease acquisitions, refusals and slot-seconds per host', () => {
    const lines = parseProxyLogText(
      [
        // .191 holds the audit slot for 60 s, then renews for 60 s (back-to-back).
        line('10:00:00,000', 'audit_lease_acquired', 'client_ip=192.168.0.191 ttl_s=60 lease_id=l1'),
        line('10:01:00,000', 'audit_lease_acquired', 'client_ip=192.168.0.191 ttl_s=60 lease_id=l2'),
        line('10:01:10,000', 'audit_lease_refused', 'client_ip=192.168.0.191 reason=audit-budget-saturated'),
        line('10:01:20,000', 'audit_lease_reclaimed', 'client_ip=192.168.0.191'),
        // Another host is refused outright.
        line('10:01:30,000', 'audit_lease_refused', 'client_ip=192.168.0.5 reason=audit-budget-saturated'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    const byHost = Object.fromEntries(r.hosts.map((h) => [h.host, h]));
    const dominant = byHost['192.168.0.191'];
    expect(dominant.auditLeaseAcquisitions).toBe(2);
    expect(dominant.auditLeaseRefusals).toBe(1);
    expect(dominant.auditLeaseReclaimed).toBe(1);
    // Two adjacent 60 s leases → 120 s once (union).
    expect(dominant.auditSlotSeconds).toBe(120);
    expect(dominant.auditSlotShare).toBe(1);
    const starved = byHost['192.168.0.5'];
    expect(starved.auditLeaseAcquisitions).toBe(0);
    expect(starved.auditLeaseRefusals).toBe(1);
    expect(starved.auditSlotSeconds).toBe(0);
    expect(starved.auditSlotShare).toBe(0);
    expect(r.totalAuditSlotSeconds).toBe(120);
  });

  it('ignores audit events with no client_ip (cannot be attributed)', () => {
    const lines = parseProxyLogText(
      line('10:00:00,000', 'audit_lease_acquired', 'ttl_s=60'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    expect(r.hosts).toHaveLength(0);
    expect(r.totalAuditSlotSeconds).toBe(0);
  });
});

describe('reduceCrossHostSlotFairness — local dispatch attribution', () => {
  it('attributes a session outcome to its host only when client_ip is seen for it', () => {
    const lines = parseProxyLogText(
      [
        // Attribution source: an audit event naming both session and host.
        line('10:00:00,000', 'audit_lease_acquired', 'client_ip=192.168.0.191 session=herdr-A ttl_s=5'),
        line('10:00:01,000', 'local_dispatch_outcome', 'session=herdr-A outcome=local_accepted'),
        // No client_ip anywhere for herdr-Z.
        line('10:00:02,000', 'local_dispatch_outcome', 'session=herdr-Z outcome=local_accepted'),
        line('10:00:03,000', 'local_dispatch_outcome', 'session=herdr-Z outcome=remote'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    const a = r.hosts.find((h) => h.host === '192.168.0.191')!;
    expect(a.localAcceptedDispatches).toBe(1);
    expect(a.dispatchOutcomes).toEqual({ local_accepted: 1 });
    // Global counts include both sessions.
    expect(r.dispatchOutcomes).toEqual({ local_accepted: 2, remote: 1 });
    expect(r.unattributedSessions).toEqual(['herdr-Z']);
  });

  it('tracks local_accepted even when no host is ever attributed', () => {
    const lines = parseProxyLogText(
      line('10:00:00,000', 'local_dispatch_outcome', 'session=herdr-Z outcome=local_accepted'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    expect(r.dispatchOutcomes.local_accepted).toBe(1);
    expect(r.hosts).toHaveLength(0);
    expect(r.unattributedSessions).toEqual(['herdr-Z']);
  });
});

// ── dispatcher hostId join (WL-0MX3LR5JE002Z4PS) ─────────────────────

describe('buildSessionHostMap (AC4)', () => {
  it('links a route-outcome session to the marker hostId through the shared paneId', () => {
    const records: DispatchHostRecord[] = [
      // Dispatch marker / enrichment: hostId + paneId, no sessionId.
      { itemId: 'WL-A', paneId: 'w1:p1', hostId: 'host-1' },
      // Route outcome (pane close): sessionId + paneId, joining the two.
      { entryType: 'route-outcome', paneId: 'w1:p1', sessionId: 'herdr-A' },
    ];
    expect([...buildSessionHostMap(records)]).toEqual([['herdr-A', 'host-1']]);
  });

  it('uses a direct sessionId+hostId record when present', () => {
    expect([...buildSessionHostMap([{ sessionId: 'herdr-B', hostId: 'host-2' }])]).toEqual([
      ['herdr-B', 'host-2'],
    ]);
  });

  it('is total over malformed records and empty input', () => {
    expect(buildSessionHostMap([]).size).toBe(0);
    expect(
      buildSessionHostMap([
        {},
        { hostId: 42, paneId: 'p1' },
        { hostId: '', sessionId: 's' },
        { paneId: 'p2', sessionId: 's2' },
      ]).size,
    ).toBe(0);
  });

  it('lets the latest record win (append-only log, last-entry-wins)', () => {
    const map = buildSessionHostMap([
      { paneId: 'p1', hostId: 'old' },
      { paneId: 'p1', hostId: 'new' },
      { paneId: 'p1', sessionId: 's1' },
    ]);
    expect(map.get('s1')).toBe('new');
  });
});

describe('reduceCrossHostSlotFairness — per-host local slot-seconds (AC4)', () => {
  /** A owns 20 s, B owns 20 s (one owner session each). */
  function ownerFixture(): ProxyLogLine[] {
    return parseProxyLogText(
      [
        line('10:00:00,000', 'status_request', 'client_ip=10.0.0.1 local_owner_session_id=herdr-A'),
        line('10:00:20,000', 'status_request', 'client_ip=10.0.0.2 local_owner_session_id=herdr-B'),
        line('10:00:40,000', 'status_request', 'client_ip=10.0.0.2 local_owner_session_id=herdr-B'),
      ].join('\n'),
    );
  }

  it('attributes each owner session’s seconds to its dispatcher hostId', () => {
    const r = reduceCrossHostSlotFairness(ownerFixture(), {
      hostOfSession: new Map([
        ['herdr-A', 'host-1'],
        ['herdr-B', 'host-2'],
      ]),
    });
    expect(r.attributedLocalSlotSeconds).toBe(40);
    expect(r.unattributedLocalSlotSeconds).toBe(0);
    expect(r.unattributedLocalSlotSessions).toEqual([]);
    const byHost = Object.fromEntries(r.localSlotAttribution.map((h) => [h.hostId, h]));
    expect(byHost['host-1']).toMatchObject({ localSlotSeconds: 20, ownerSessions: 1 });
    expect(byHost['host-2']).toMatchObject({ localSlotSeconds: 20, ownerSessions: 1 });
    expect(byHost['host-1'].localSlotShare).toBeCloseTo(0.5);
    expect(byHost['host-2'].localSlotShare).toBeCloseTo(0.5);
  });

  it('counts a session with no hostId explicitly instead of dropping it', () => {
    const r = reduceCrossHostSlotFairness(ownerFixture(), {
      hostOfSession: { 'herdr-A': 'host-1' },
    });
    expect(r.attributedLocalSlotSeconds).toBe(20);
    expect(r.unattributedLocalSlotSeconds).toBe(20);
    expect(r.unattributedLocalSlotSessions).toEqual(['herdr-B']);
    expect(r.localSlotAttribution).toHaveLength(1);
  });

  it('reports every owned second as unattributed without a host map (total, no NaN)', () => {
    const r = reduceCrossHostSlotFairness(ownerFixture());
    expect(r.localSlotAttribution).toEqual([]);
    expect(r.attributedLocalSlotSeconds).toBe(0);
    expect(r.unattributedLocalSlotSeconds).toBe(40);
    expect(r.unattributedLocalSlotSessions).toEqual(['herdr-A', 'herdr-B']);
    expect(Number.isNaN(r.unattributedLocalSlotSeconds)).toBe(false);
  });

  it('attributes local_dispatch_outcome evidence through the dispatcher hostId (the 39-session gap)', () => {
    const lines = parseProxyLogText(
      [
        // No client_ip anywhere: the proxy cannot attribute these sessions.
        line('10:00:00,000', 'local_dispatch_outcome', 'session=herdr-A outcome=local_accepted'),
        line('10:00:01,000', 'local_dispatch_outcome', 'session=herdr-A outcome=local_refused'),
        line('10:00:02,000', 'local_dispatch_outcome', 'session=herdr-Z outcome=local_accepted'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines, {
      hostOfSession: new Map([['herdr-A', 'host-1']]),
    });
    // Proxy-client_ip attribution is unchanged (still unattributed here) …
    expect(r.unattributedSessions).toEqual(['herdr-A', 'herdr-Z'].sort());
    // … but the dispatcher hostId attributes herdr-A's outcomes.
    expect(r.localSlotAttribution).toEqual([
      expect.objectContaining({
        hostId: 'host-1',
        dispatchOutcomes: { local_accepted: 1, local_refused: 1 },
        localAcceptedDispatches: 1,
      }),
    ]);
  });
});

describe('reduceCrossHostSlotFairness — global local-slot ownership', () => {
  it('integrates the owner-session step function across interleaved polls', () => {
    // herdr-A owns 0–20 s (10 s + 10 s), then herdr-B owns 20–40 s.
    const lines = twoHostFixture();
    const r = reduceCrossHostSlotFairness(lines);
    // Interleaved: 10 s A, 10 s A, 10 s B, 10 s B → owned 40 s over 40 s window.
    expect(r.ownedSlotSeconds).toBe(40);
    expect(r.idleSlotSeconds).toBe(0);
    expect(r.ownedSlotShare).toBe(1);
    const owners = Object.fromEntries(r.topOwnerShares.map((o) => [o.session, o.seconds]));
    expect(owners['herdr-A']).toBe(20);
    expect(owners['herdr-B']).toBe(20);
  });

  it('counts an absent owner as idle and omits it from the top owners', () => {
    const lines = parseProxyLogText(
      [
        line('10:00:00,000', 'status_request', 'client_ip=h1 local_owner_session_id=herdr-A'),
        line('10:00:10,000', 'status_request', 'client_ip=h1'),
        line('10:00:20,000', 'status_request', 'client_ip=h1'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    expect(r.ownedSlotSeconds).toBe(10);
    expect(r.idleSlotSeconds).toBe(10);
    expect(r.ownedSlotShare).toBeCloseTo(0.5);
    expect(r.topOwnerShares).toHaveLength(1);
    expect(r.topOwnerShares[0].session).toBe('herdr-A');
  });

  it('limits the reported owner shares to the largest', () => {
    const lines = parseProxyLogText(
      [
        // a owns 30 s, b owns 30 s, c owns 60 s.
        line('10:00:00,000', 'status_request', 'client_ip=h1 local_owner_session_id=a'),
        line('10:00:30,000', 'status_request', 'client_ip=h1 local_owner_session_id=b'),
        line('10:01:00,000', 'status_request', 'client_ip=h1 local_owner_session_id=c'),
        line('10:02:00,000', 'status_request', 'client_ip=h1 local_owner_session_id=c'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines, { topOwners: 1 });
    expect(r.topOwnerShares).toHaveLength(1);
    expect(r.topOwnerShares[0].session).toBe('c');
    expect(r.topOwnerShares[0].seconds).toBe(60);
  });
});

describe('reduceCrossHostSlotFairness — fail-open edge cases', () => {
  it('returns a zeroed report for empty input (no NaN)', () => {
    const r = reduceCrossHostSlotFairness([]);
    expect(r).toMatchObject({
      windowStartMs: null,
      windowEndMs: null,
      windowSeconds: 0,
      totalStatusPolls: 0,
      totalAuditSlotSeconds: 0,
      ownedSlotSeconds: 0,
      idleSlotSeconds: 0,
      ownedSlotShare: 0,
    });
    expect(r.hosts).toEqual([]);
    expect(r.topOwnerShares).toEqual([]);
    expect(r.dispatchOutcomes).toEqual({});
    expect(r.localSlotAttribution).toEqual([]);
    expect(r.attributedLocalSlotSeconds).toBe(0);
    expect(r.unattributedLocalSlotSeconds).toBe(0);
    expect(r.unattributedLocalSlotSessions).toEqual([]);
  });

  it('returns a zeroed report for input with no parseable lines', () => {
    const r = reduceCrossHostSlotFairness(parseProxyLogText('garbage\ndata: nope'));
    expect(r.totalStatusPolls).toBe(0);
    expect(Number.isNaN(r.ownedSlotShare)).toBe(false);
  });

  it('never emits NaN shares when a host has zero polls', () => {
    // A host that only appears on audit events has statusPolls 0.
    const lines = parseProxyLogText(
      line('10:00:00,000', 'audit_lease_refused', 'client_ip=h1 reason=x'),
    );
    const r = reduceCrossHostSlotFairness(lines);
    expect(r.hosts[0].pollShare).toBe(0);
    expect(r.hosts[0].observedFreeSlotFraction).toBeNull();
  });
});

// ── Rendering ─────────────────────────────────────────────────────────

describe('formatShare / formatCrossHostFairnessTable', () => {
  it('formats shares and unknown values', () => {
    expect(formatShare(0.942)).toBe('94.2%');
    expect(formatShare(null)).toBe('-');
    expect(formatShare(NaN)).toBe('-');
  });

  it('renders a table containing each host and the window', () => {
    const r = reduceCrossHostSlotFairness(twoHostFixture());
    const text = formatCrossHostFairnessTable(r);
    expect(text).toContain('Cross-host local-slot fairness');
    expect(text).toContain('192.168.0.191');
    expect(text).toContain('192.168.0.5');
    expect(text).toContain('status polls: 5');
    expect(text).toContain('global local-slot occupancy');
  });

  it('renders without throwing on an empty report', () => {
    const text = formatCrossHostFairnessTable(reduceCrossHostSlotFairness([]));
    expect(text).toContain('window: - → -');
  });

  it('renders the per-host local slot-seconds section and the unattributed remainder', () => {
    const lines = parseProxyLogText(
      [
        line('10:00:00,000', 'status_request', 'client_ip=10.0.0.1 local_owner_session_id=herdr-A'),
        line('10:00:20,000', 'status_request', 'client_ip=10.0.0.2 local_owner_session_id=herdr-B'),
        line('10:00:40,000', 'status_request', 'client_ip=10.0.0.2 local_owner_session_id=herdr-B'),
      ].join('\n'),
    );
    const r = reduceCrossHostSlotFairness(lines, {
      hostOfSession: new Map([['herdr-A', 'host-1']]),
    });
    const text = formatCrossHostFairnessTable(r);
    expect(text).toContain('local slot-seconds by dispatcher hostId');
    expect(text).toContain('host-1');
    expect(text).toContain('unattributed: 20 s');
  });
});
