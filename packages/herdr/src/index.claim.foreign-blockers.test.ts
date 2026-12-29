/**
 * packages/herdr/src/index.claim.foreign-blockers.test.ts — the
 * foreign-aware blocker read of the claim boundary
 * (WL-0MXFE9LYA0064APG, parent WL-0MXEYU9EW005P9GI).
 *
 * ## The regression
 *
 * `wl dep list` ALREADY resolves a cross-project `depends-on` edge and reports
 * the sibling store's `status`/`stage`, but a LOCAL edge is enriched only by a
 * `wl show`. `fetchCriticalBlockers` called `wl show` for EVERY blocker, so a
 * foreign blocker (an id in a sibling project's store) could never be read: the
 * lookup failed, the whole tick aborted as `dependency-lookup-failed`, and
 * every scheduling path starved.
 *
 * ## What this pins
 *
 *  - a foreign edge is answered from the EDGE ITSELF (`status`/`stage`), with
 *    no `wl show` call at all (AC2);
 *  - local edges keep the `wl show` enrichment, and a local parse failure still
 *    throws (AC3);
 *  - a terminal foreign blocker yields a non-active candidate → dispatch
 *    proceeds (AC4);
 *  - an ACTIVE foreign blocker still refuses the claim as `dependency-blocked`
 *    from the edge's own status/stage (AC5);
 *  - an untrustworthy read still fails closed: a `wl dep list` failure, an
 *    unparseable payload, or a foreign edge whose resolution is `unavailable`
 *    (or absent) yields `dependency-lookup-failed`, while an `unresolved`
 *    foreign edge (id absent from the sibling store, reported `deleted`) reads
 *    as terminal (AC6).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { fetchCriticalBlockers } from './index.claim.js';
import { resetExecFileAsync, setExecFileAsync } from './fetcher.js';
import {
  DEPENDENCY_BLOCKED_REASON,
  DEPENDENCY_LOOKUP_FAILED_REASON,
  recheckDependenciesForClaim,
} from './downtime-worker.claim-dependency-guard.js';

// ── Fixtures ────────────────────────────────────────────────────────────

type WlArgs = string[];

/** A `wl` call as the module recorded it. */
interface WlCall {
  command: string;
  args: WlArgs;
}

/**
 * Install a fake `wl` exec seam. `answer` receives the argument vector and
 * returns the `{ stdout }` the CLI would print; throwing simulates a CLI
 * failure. Every call is recorded so a test can prove `wl show` was not run.
 */
/** The recorded vector after any leading `--worklog-dir <dir>` pair. */
function commandArgs(args: WlArgs): WlArgs {
  return args[0] === '--worklog-dir' ? args.slice(2) : args;
}

function stubWl(answer: (args: WlArgs) => { stdout: string }): WlCall[] {
  const calls: WlCall[] = [];
  const mock = vi.fn(async (command: string, args: WlArgs) => {
    calls.push({ command, args: [...args] });
    return { stdout: answer(commandArgs(args)).stdout, stderr: '' };
  });
  setExecFileAsync(mock as never);
  return calls;
}

/** The `dep list` verb of a recorded call (`args[0]` + `args[1]`). */
function isDepList(call: WlCall): boolean {
  const args = commandArgs(call.args);
  return args[0] === 'dep' && args[1] === 'list';
}

/** The `show` verb of a recorded call. */
function isShow(call: WlCall): boolean {
  return commandArgs(call.args)[0] === 'show';
}

/** A `wl dep list --json` envelope with ONE outbound `depends-on` edge. */
function depListEnvelope(edge: Record<string, unknown>): string {
  return JSON.stringify({
    success: true,
    item: 'WL-DEP',
    inbound: [],
    outbound: [{ direction: 'depends-on', ...edge }],
  });
}

/** A foreign (cross-project) `depends-on` edge as `wl dep list` emits it. */
function foreignEdge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'SA-DONOR',
    title: 'Foreign blocker (other project)',
    status: 'completed',
    stage: 'done',
    priority: 'high',
    foreign: true,
    foreign_dependency: 'resolved',
    ...overrides,
  };
}

/** A local `depends-on` edge — no foreign markers, no `stage` (needs `wl show`). */
function localEdge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'WL-LOCAL',
    title: 'Local blocker',
    status: 'open',
    priority: 'medium',
    ...overrides,
  };
}

const SHOWN_LOCAL = JSON.stringify({
  success: true,
  workItem: {
    id: 'WL-LOCAL',
    title: 'Local blocker',
    status: 'open',
    stage: 'plan_complete',
    risk: 'Medium',
    effort: 'S',
    sortIndex: 12,
    priority: 'medium',
  },
});

afterEach(() => {
  resetExecFileAsync();
});

// ── AC2: a foreign edge answers for itself ─────────────────────────────

describe('fetchCriticalBlockers — foreign edges (AC2)', () => {
  it('builds the candidate from the edge and NEVER runs `wl show` for it', async () => {
    const calls = stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListEnvelope(foreignEdge()) };
      // A `wl show` against THIS store cannot see a sibling project's item.
      throw new Error('wl show must not be invoked for a foreign blocker');
    });

    const blockers = await fetchCriticalBlockers('/repo', 'WL-DEP');

    expect(blockers).toEqual([
      {
        id: 'SA-DONOR',
        title: 'Foreign blocker (other project)',
        status: 'completed',
        stage: 'done',
        priority: 'high',
      },
    ]);
    expect(calls.filter(isDepList)).toHaveLength(1);
    expect(calls.filter(isShow)).toHaveLength(0);
  });

  it('mixes foreign and local edges: only the local one is enriched by `wl show`', async () => {
    const calls = stubWl((args) => {
      if (args[0] === 'dep') {
        return {
          stdout: JSON.stringify({
            success: true,
            item: 'WL-DEP',
            inbound: [],
            outbound: [
              { ...foreignEdge(), direction: 'depends-on' },
              { ...localEdge(), direction: 'depends-on' },
            ],
          }),
        };
      }
      return { stdout: SHOWN_LOCAL };
    });

    const blockers = await fetchCriticalBlockers('/repo', 'WL-DEP');

    expect(blockers.map((b) => b.id)).toEqual(['SA-DONOR', 'WL-LOCAL']);
    const shows = calls.filter(isShow);
    expect(shows).toHaveLength(1);
    expect(shows[0].args).toContain('WL-LOCAL');
  });
});

// ── AC3: the local path is unchanged ───────────────────────────────────

describe('fetchCriticalBlockers — local edges (AC3)', () => {
  it('keeps the `wl show` enrichment for a non-foreign blocker', async () => {
    const calls = stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListEnvelope(localEdge()) };
      return { stdout: SHOWN_LOCAL };
    });

    const blockers = await fetchCriticalBlockers('/repo', 'WL-DEP');

    // The FULL shown item — the frontier walk needs risk/effort/sortIndex.
    expect(blockers).toEqual([
      {
        id: 'WL-LOCAL',
        title: 'Local blocker',
        status: 'open',
        stage: 'plan_complete',
        risk: 'Medium',
        effort: 'S',
        sortIndex: 12,
        priority: 'medium',
      },
    ]);
    expect(calls.filter(isShow)).toHaveLength(1);
  });

  it('still throws when a local blocker’s `wl show` output is unparseable', async () => {
    stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListEnvelope(localEdge()) };
      return { stdout: 'not json' };
    });

    await expect(fetchCriticalBlockers('/repo', 'WL-DEP')).rejects.toThrow(
      /wl show parse failure for WL-LOCAL/,
    );
  });

  it('treats an edge whose `foreign` marker is false/absent as LOCAL (it gets `wl show`)', async () => {
    const calls = stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListEnvelope(localEdge({ foreign: false })) };
      return { stdout: SHOWN_LOCAL };
    });

    const blockers = await fetchCriticalBlockers('/repo', 'WL-DEP');

    expect(blockers[0].stage).toBe('plan_complete');
    expect(calls.filter(isShow)).toHaveLength(1);
  });
});

// ── AC4: a terminal foreign blocker no longer starves dispatch ─────────

describe('claim boundary — terminal foreign blocker (AC4)', () => {
  it.each([
    ['completed status', { status: 'completed', stage: '' }],
    ['deleted status', { status: 'deleted', stage: '' }],
    ['in_review stage', { status: 'open', stage: 'in_review' }],
    ['done stage', { status: 'open', stage: 'done' }],
    ['unresolved resolution (id absent from sibling store)', { foreign_dependency: 'unresolved', status: 'deleted', stage: '' }],
  ])('admits the claim when the foreign edge is terminal (%s)', async (_label, overrides) => {
    stubWl((args) => {
      if (args[0] !== 'dep') throw new Error('wl show must not be invoked for a foreign blocker');
      return { stdout: depListEnvelope(foreignEdge(overrides)) };
    });

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'WL-DEP',
      '/repo',
    );

    expect(verdict).toEqual({ ok: true });
  });
});

// ── AC5: an active foreign blocker still blocks ───────────────────────

describe('claim boundary — active foreign blocker (AC5)', () => {
  it('refuses with `dependency-blocked` using the EDGE status/stage (no `wl show` failure)', async () => {
    stubWl((args) => {
      if (args[0] !== 'dep') throw new Error('wl show must not be invoked for a foreign blocker');
      return {
        stdout: depListEnvelope(
          foreignEdge({ status: 'open', stage: 'plan_complete', foreign_dependency: 'resolved' }),
        ),
      };
    });

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'WL-DEP',
      '/repo',
    );

    expect(verdict).toEqual({
      ok: false,
      reason: DEPENDENCY_BLOCKED_REASON,
      itemId: 'WL-DEP',
    });
  });
});

// ── AC6: untrustworthy reads still fail closed ────────────────────────

describe('claim boundary — untrustworthy reads fail closed (AC6)', () => {
  it('fails closed when `wl dep list` itself throws', async () => {
    stubWl(() => {
      throw new Error('database is locked');
    });

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'WL-DEP',
      '/repo',
    );

    expect(verdict).toEqual({
      ok: false,
      reason: DEPENDENCY_LOOKUP_FAILED_REASON,
      itemId: 'WL-DEP',
    });
  });

  it('fails closed when `wl dep list` output is unparseable', async () => {
    stubWl(() => ({ stdout: 'not json' }));

    await expect(fetchCriticalBlockers('/repo', 'WL-DEP')).rejects.toThrow(
      /wl dep list parse failure/,
    );

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'WL-DEP',
      '/repo',
    );
    expect(verdict.reason).toBe(DEPENDENCY_LOOKUP_FAILED_REASON);
  });

  it('fails closed on a foreign edge whose resolution is `unavailable`', async () => {
    // The CLI reports `status: deleted` for an unavailable foreign target, so
    // the resolution state — not the emitted status — is the trust signal.
    stubWl((args) => {
      if (args[0] !== 'dep') throw new Error('wl show must not be invoked for a foreign blocker');
      return {
        stdout: depListEnvelope(
          foreignEdge({ foreign_dependency: 'unavailable', status: 'deleted', stage: '' }),
        ),
      };
    });

    await expect(fetchCriticalBlockers('/repo', 'WL-DEP')).rejects.toThrow(/SA-DONOR/);

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'WL-DEP',
      '/repo',
    );
    expect(verdict).toEqual({
      ok: false,
      reason: DEPENDENCY_LOOKUP_FAILED_REASON,
      itemId: 'WL-DEP',
    });
  });

  it('fails closed on a foreign edge with NO resolution state', async () => {
    stubWl((args) => {
      if (args[0] !== 'dep') throw new Error('wl show must not be invoked for a foreign blocker');
      const edge = foreignEdge();
      delete edge.foreign_dependency;
      return { stdout: depListEnvelope(edge) };
    });

    await expect(fetchCriticalBlockers('/repo', 'WL-DEP')).rejects.toThrow(/SA-DONOR/);
  });
});
