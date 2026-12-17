/**
 * packages/herdr/src/index.claim.cross-root-blockers.test.ts — freezes
 * `fetchCriticalBlockers` to the OFFER'S OWN worklog root
 * (WL-0MXRJ6QYE0058SKL, parent WL-0MXRJ5W81008PHXE).
 *
 * ## The regression
 *
 * `fetchCriticalBlockers(cwd, itemId)` never used its `cwd` argument: it
 * called `buildWlArgs(['dep','list',…])` and `buildWlArgs(['show',…])`, which
 * resolve against the module-level `_worklogDir` override (the leader pane's
 * OWN worklog root). For a cross-root coordination offer the dependency
 * lookup therefore hit the WRONG database: when the offer's item prefix was
 * not declared in the leader's project discovery the `wl` call exited
 * non-zero, the lookup threw, and the claim-boundary guard failed closed as
 * `dependency-lookup-failed` on every tick.
 *
 * ## What this pins
 *
 *  - the `wl dep list` call and EVERY local `wl show` enrichment carry
 *    `--worklog-dir <offer root>/.worklog` (the passed `cwd`), never the
 *    module-level override (AC1/AC2);
 *  - the override is not mutated (stateless per-call root targeting);
 *  - a genuine failing lookup still yields `dependency-lookup-failed`
 *    through the claim-boundary guard (AC3, fail-closed unchanged).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { join } from 'node:path';

import { fetchCriticalBlockers } from './index.claim.js';
import {
  resetExecFileAsync,
  resetWorklogDir,
  setExecFileAsync,
  setWorklogDir,
} from './fetcher.js';
import {
  DEPENDENCY_LOOKUP_FAILED_REASON,
  recheckDependenciesForClaim,
} from './downtime-worker.claim-dependency-guard.js';

/** The foreign offer's root (a project dir CONTAINING `.worklog/`). */
const OFFER_ROOT = '/home/user/projects/Tableau-Card-Engine';
/** The leader pane's module-level override (a DIFFERENT project). */
const LEADER_WORKLOG = '/home/user/projects/ContextHub/.worklog';

interface WlCall {
  command: string;
  args: string[];
}

/** A `wl dep list --json` envelope with ONE local outbound edge. */
function depListLocal(): string {
  return JSON.stringify({
    success: true,
    item: 'CG-DEP',
    inbound: [],
    outbound: [
      { direction: 'depends-on', id: 'CG-LOCAL', title: 'Local blocker', status: 'open', priority: 'high' },
    ],
  });
}

const SHOWN_LOCAL = JSON.stringify({
  success: true,
  workItem: {
    id: 'CG-LOCAL',
    title: 'Local blocker',
    status: 'open',
    stage: 'plan_complete',
    risk: 'Low',
    effort: 'S',
    sortIndex: 3,
    priority: 'high',
  },
});

function stubWl(answer: (commandArgs: string[]) => { stdout: string }): WlCall[] {
  const calls: WlCall[] = [];
  const mock = vi.fn(async (command: string, args: string[]) => {
    calls.push({ command, args: [...args] });
    // The subcommand starts after the leading `--worklog-dir <dir>` pair.
    const commandArgs = args[0] === '--worklog-dir' ? args.slice(2) : args;
    return { stdout: answer(commandArgs).stdout, stderr: '' };
  });
  setExecFileAsync(mock as never);
  return calls;
}

afterEach(() => {
  resetExecFileAsync();
  resetWorklogDir();
});

describe('fetchCriticalBlockers — cross-root dependency lookup (AC2)', () => {
  it('targets the offer root for BOTH `wl dep list` and the `wl show` enrichment, not the pane override', async () => {
    setWorklogDir(LEADER_WORKLOG);
    const calls = stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListLocal() };
      if (args[0] === 'show') return { stdout: SHOWN_LOCAL };
      throw new Error(`unexpected wl command: ${args.join(' ')}`);
    });

    const blockers = await fetchCriticalBlockers(OFFER_ROOT, 'CG-DEP');

    expect(blockers.map((b) => b.id)).toEqual(['CG-LOCAL']);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.command).toBe('wl');
      expect(call.args.slice(0, 2)).toEqual(['--worklog-dir', join(OFFER_ROOT, '.worklog')]);
    }
    // The leader pane's module override is NEVER the target for this lookup.
    expect(calls.some((c) => c.args.includes(LEADER_WORKLOG))).toBe(false);
  });

  it('uses the offer root even when no module override is configured', async () => {
    const calls = stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListLocal() };
      return { stdout: SHOWN_LOCAL };
    });

    await fetchCriticalBlockers(OFFER_ROOT, 'CG-DEP');

    expect(calls.map((c) => c.args.slice(0, 2))).toEqual([
      ['--worklog-dir', join(OFFER_ROOT, '.worklog')],
      ['--worklog-dir', join(OFFER_ROOT, '.worklog')],
    ]);
  });

  it('never mutates the module-level override (stateless per-call root targeting)', async () => {
    setWorklogDir(LEADER_WORKLOG);
    stubWl((args) => {
      if (args[0] === 'dep') return { stdout: depListLocal() };
      return { stdout: SHOWN_LOCAL };
    });

    await fetchCriticalBlockers(OFFER_ROOT, 'CG-DEP');

    const { getWorklogDir } = await import('./fetcher.js');
    expect(getWorklogDir()).toBe(LEADER_WORKLOG);
  });
});

describe('claim boundary — failing cross-root lookup still fails closed (AC3)', () => {
  it('yields `dependency-lookup-failed` when the offer-root lookup throws', async () => {
    setWorklogDir(LEADER_WORKLOG);
    stubWl(() => {
      throw new Error('wl dep list exploded');
    });

    const verdict = await recheckDependenciesForClaim(
      { fetchCriticalBlockers },
      'implement',
      'CG-DEP',
      OFFER_ROOT,
    );

    expect(verdict).toEqual({
      ok: false,
      reason: DEPENDENCY_LOOKUP_FAILED_REASON,
      itemId: 'CG-DEP',
    });
  });
});
