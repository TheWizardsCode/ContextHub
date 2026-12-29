/**
 * packages/herdr/src/downtime-worker.dispatch.test.ts — dispatch wiring tests
 *
 * Split out of the monolithic `downtime-worker.test.ts`
 * (WL-0MV28X3SL005R5KX / WL-0MV4V3WJN0013EZZ) to keep each test file focused
 * on one concern.
 *
 * Covers dispatch selection and the dispatcher-anchor wiring paths:
 *   - `dispatch selection` — the plan/intake tier selection contract,
 *   - `dispatcher anchor wiring (C0 dispatcher workspace)`,
 *   - `per-prefix Dispatcher tab dispatch wiring (C1 fallback)`, and
 *   - `project workspace + item-ID tab dispatch wiring (primary path)`.
 *
 * Shared scaffolding (`makeDeps`, etc.) is imported from
 * `downtime-worker.fixtures.ts`; no setup logic is re-implemented here.
 */

import { describe, it, expect, vi } from 'vitest';
import { rmSync } from 'node:fs';
import {
  dispatchDowntimeWork,
  buildDowntimePaneArgs,
  createDowntimeWorker,
  createDowntimePoller,
  DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
  DEFAULT_DOWNTIME_POLL_INTERVAL_MS,
  type DowntimeWorkerDeps,
  type DowntimeHerdrItem,
} from './downtime-worker.js';
import {
  getDispatcherTabAnchor as resolveDispatcherTabAnchor,
} from './dispatcher-anchor.tab-anchors.js';
import {
  seedStaleAnchorState,
} from './__fixtures__/stale-dispatcher-anchors.js';
import {
  ago,
  idleAllSlotsFree,
  jsonResponseFixture,
  makeDeps,
  makeTempDir,
} from './downtime-worker.fixtures.js';
import type { StalledPaneCandidate } from './stalled-work.js';

describe('dispatch selection', () => {
  it('runs /skill:plan on the next intake_complete item', async () => {
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete', status: 'open' },
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(deps.getNextItem).toHaveBeenCalledTimes(1);
    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('plan');
    expect(outcome.candidate?.id).toBe('WL-ABC');
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:plan WL-ABC'),
      { model: 'plan', cwd: '/repo', itemId: 'WL-ABC', itemTitle: 'Some task' },
    );
  });

  it('claims the item BEFORE the pane spawns with the tier CAS guard', async () => {
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete', status: 'open' },
      }),
    });

    await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // The claim carries the expected state the tier selected the item in
    // (RCA WL-0MSRBFFLN005W3VT design point 1 — compare-and-swap).
    // Observable contract: deps.claimItem boundary CAS call — sole channel proving the claim args (status/stage guard)
    expect(deps.claimItem).toHaveBeenCalledWith(
      'WL-ABC',
      { status: 'open', stage: 'intake_complete', assignee: 'Plan (D)' },
      '/repo',
      undefined,
      'plan',
    );
    const claimOrder = (deps.claimItem as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    const spawnOrder = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(claimOrder).toBeLessThan(spawnOrder);
  });

  it('falls back to /skill:intake on the next idea item when none is intake_complete', async () => {
    const deps = makeDeps({
      getNextItem: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, candidate: null })
        .mockResolvedValueOnce({ ok: true, candidate: { id: 'WL-DEF', title: 'An idea', stage: 'idea', status: 'open' } }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(1, 'intake_complete', '/repo');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(2, 'idea', '/repo');
    expect(outcome.kind).toBe('intake');
    expect(outcome.candidate?.id).toBe('WL-DEF');
    // Observable contract: deps.claimItem boundary CAS call — sole channel proving the claim args (status/stage guard)
    expect(deps.claimItem).toHaveBeenCalledWith(
      'WL-DEF',
      { status: 'open', stage: 'idea', assignee: 'Intake (D)' },
      '/repo',
      undefined,
      'intake',
    );
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:intake WL-DEF'),
      expect.anything(),
    );
  });

  it('does not dispatch when no item exists in either stage', async () => {
    const deps = makeDeps();

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(1, 'intake_complete', '/repo');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(2, 'idea', '/repo');
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('no-candidate');
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
  it('fails closed to wl-error when the intake_complete lookup errors AND the idea lookup errors', async () => {
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({ ok: false }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Tier 2 error does NOT short-circuit: tier 3 is still attempted.
    expect(deps.getNextItem).toHaveBeenCalledTimes(2);
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(1, 'intake_complete', '/repo');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(2, 'idea', '/repo');
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('wl-error');
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('still checks the idea tier after an intake_complete error and dispatches its candidate', async () => {
    const deps = makeDeps({
      getNextItem: vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: true, candidate: { id: 'WL-IDE', title: 'An idea', stage: 'idea', status: 'open' } }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('intake');
    expect(outcome.candidate?.id).toBe('WL-IDE');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(1, 'intake_complete', '/repo');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(2, 'idea', '/repo');
    // Observable contract: deps.claimItem boundary CAS call — sole channel proving the claim args (status/stage guard)
    expect(deps.claimItem).toHaveBeenCalledWith(
      'WL-IDE',
      { status: 'open', stage: 'idea', assignee: 'Intake (D)' },
      '/repo',
      undefined,
      'intake',
    );
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:intake WL-IDE'),
      expect.anything(),
    );
  });

  it('fails closed to wl-error when the intake_complete lookup errors and idea answers empty', async () => {
    const deps = makeDeps({
      getNextItem: vi
        .fn()
        .mockResolvedValueOnce({ ok: false })
        .mockResolvedValueOnce({ ok: true, candidate: null }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    // Backlog is not provably empty (intake_complete state unknown) → the
    // worker must NOT treat this as a genuine no-candidate (no cooldown).
    expect(outcome.reason).toBe('wl-error');
    expect(deps.claimItem).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('fails closed to wl-error when the idea lookup errors after an empty intake_complete stage', async () => {
    const deps = makeDeps({
      getNextItem: vi
        .fn()
        .mockResolvedValueOnce({ ok: true, candidate: null })
        .mockResolvedValueOnce({ ok: false }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(1, 'intake_complete', '/repo');
    // Observable contract: Nth tier-ordering assertion — outcome.kind alone cannot prove the query sequence; retained per ordering rule
    expect(deps.getNextItem).toHaveBeenNthCalledWith(2, 'idea', '/repo');
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('wl-error');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});

// ── Dispatcher anchor wiring (C0 WL-0MTR01EU7005SYZG / F2 WL-0MTR2HLLJ009PTPJ) ──

describe('dispatcher anchor wiring (C0 dispatcher workspace)', () => {
  it('AC1: buildDowntimePaneArgs appends --anchor <id> when an anchorId is provided', () => {
    const args = buildDowntimePaneArgs('plan', 'Run /skill:plan WL-ABC — Some task.', {
      model: 'plan',
      cwd: '/repo',
      anchorId: 'wD:pANCHOR',
    });
    expect(args).toContain('--anchor');
    expect(args).toContain('wD:pANCHOR');
    expect(args).toContain('--no-focus');
    expect(args).toContain('--cwd');
    expect(args).toContain('/repo');
    expect(args).toContain('--model');
    expect(args).toContain('plan');
  });

  it('AC1 backward-compat: buildDowntimePaneArgs omits --anchor when no anchorId is given', () => {
    const args = buildDowntimePaneArgs('plan', 'Run /skill:plan WL-ABC — Some task.', {
      model: 'plan',
      cwd: '/repo',
    });
    expect(args).not.toContain('--anchor');
    expect(args).not.toContain('wD:pANCHOR');
    expect(args[0]).toBe('--pane-name');
  });

  it('AC3: dispatchDowntimeWork resolves the anchor and passes its pane id to spawnAgentPane', async () => {
    const deps = makeDeps({
      getDispatcherAnchor: vi.fn().mockResolvedValue({
        paneId: 'wD:pANCHOR',
        workspaceId: 'wD',
      }),
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete', status: 'open' },
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(deps.getDispatcherAnchor).toHaveBeenCalled();
    // The resolved anchor pane id flows into the spawn opts (→ --anchor in
    // the send-to-pi.sh args built by buildDowntimePaneArgs).
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:plan WL-ABC'),
      expect.objectContaining({ anchorId: 'wD:pANCHOR' }),
    );
  });

  it('AC1 legacy wiring: without the getDispatcherAnchor dep no anchorId key is added (backward compat)', async () => {
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete', status: 'open' },
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:plan WL-ABC'),
      expect.not.objectContaining({ anchorId: expect.anything() }),
    );
  });

  it('fail-safe: a null anchor (provisioning failed) aborts the dispatch with anchor-unavailable', async () => {
    const deps = makeDeps({
      getDispatcherAnchor: vi.fn().mockResolvedValue(null),
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-ABC', title: 'Some task', stage: 'intake_complete', status: 'open' },
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    // Diagnosable refusal (WL-0MWHCUZ5C000I7S6): a stub that fails closed
    // without naming a more specific boundary reports the generic herdr
    // unreadable boundary.
    expect(outcome.detail).toBe('herdr-unreadable');
    // Provisioning now runs AFTER the CAS claim (WL-0MW5JE0SZ0057K30), so the
    // claim exists and must be rolled back — the item is never stranded
    // `in_progress` with no pane and no marker.
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('scheduled-prompt spawns resolve the anchor and forward anchorId (dispatchDowntimeWork path)', async () => {
    const deps = makeDeps({
      getDispatcherAnchor: vi.fn().mockResolvedValue({
        paneId: 'wD:pANCHOR',
        workspaceId: 'wD',
      }),
      getDueScheduledPrompt: vi.fn().mockResolvedValue({
        id: 'prompt-1',
        prompt: 'Run the nightly sweep',
        frequencyMinutes: 60,
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('scheduled');
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      'Run the nightly sweep',
      expect.objectContaining({ anchorId: 'wD:pANCHOR' }),
    );
  });
});

// ── Per-prefix tab dispatch wiring (C1 fallback, WL-0MUR5FUWD00024XN) ───────

describe('per-prefix Dispatcher tab dispatch wiring (C1 fallback)', () => {
  const candidate = {
    id: 'WL-ABC',
    title: 'Some task',
    stage: 'intake_complete' as const,
    status: 'open',
  };

  it('AC1: resolves the per-prefix tab and forwards its anchor pane (primary path)', async () => {
    const getDispatcherTabAnchor = vi.fn().mockResolvedValue({
      workspaceId: 'wD', tabId: 'wD:tWL', paneId: 'wD:tWL:p1',
    });
    const deps = makeDeps({
      getDispatcherTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing report callback (WL-0MWHCUZ5C000I7S6) collects
    // the fail-closed boundary detail; a healthy resolution never calls it.
    expect(getDispatcherTabAnchor).toHaveBeenCalledWith('/repo', 'WL', expect.any(Function));
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:plan WL-ABC'),
      expect.objectContaining({ anchorId: 'wD:tWL:p1' }),
    );
  });

  it('AC1: each prefix routes to its own tab (WL vs TCE)', async () => {
    const wlDeps = makeDeps({
      getDispatcherTabAnchor: vi.fn().mockResolvedValue({
        workspaceId: 'wD', tabId: 'wD:tWL', paneId: 'wD:tWL:p1',
      }),
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-1', title: 'wl', stage: 'intake_complete', status: 'open' },
      }),
    });
    const tceDeps = makeDeps({
      getDispatcherTabAnchor: vi.fn().mockResolvedValue({
        workspaceId: 'wD', tabId: 'wD:tTCE', paneId: 'wD:tTCE:p1',
      }),
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'TCE-2', title: 'tce', stage: 'intake_complete', status: 'open' },
      }),
    });

    await dispatchDowntimeWork(wlDeps, { model: 'plan', cwd: '/repo-wl' });
    await dispatchDowntimeWork(tceDeps, { model: 'plan', cwd: '/repo-tce' });

    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing report callback (WL-0MWHCUZ5C000I7S6) is always
    // passed so a fail-closed boundary is diagnosable from the log.
    expect(wlDeps.getDispatcherTabAnchor).toHaveBeenCalledWith('/repo-wl', 'WL', expect.any(Function));
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    expect(tceDeps.getDispatcherTabAnchor).toHaveBeenCalledWith('/repo-tce', 'TCE', expect.any(Function));
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(wlDeps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:tWL:p1', cwd: '/repo-wl' }),
    );
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(tceDeps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:tTCE:p1', cwd: '/repo-tce' }),
    );
  });

  it('AC2/AC4: a resolved project workspace wins and the per-prefix dep is not called', async () => {
    const resolveProjectWorkspace = vi
      .fn()
      .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' });
    const getItemTabAnchor = vi
      .fn()
      .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' });
    const getDispatcherTabAnchor = vi.fn().mockResolvedValue({
      workspaceId: 'wD', tabId: 'wD:tWL', paneId: 'wD:tWL:p1',
    });
    const deps = makeDeps({
      getDispatcherTabAnchor,
      resolveProjectWorkspace,
      getItemTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing near-miss reporter (WL-0MWHCV3PR002WSQM) is additive.
    expect(resolveProjectWorkspace).toHaveBeenCalledWith('/repo', expect.any(Function), expect.any(Function));
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    expect(getItemTabAnchor).toHaveBeenCalledWith('/repo', 'wC', 'WL-ABC');
    expect(getDispatcherTabAnchor).not.toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wC:tWL-ABC:p1' }),
    );
  });

  it('AC5: the per-prefix Dispatcher path is used when the project workspace resolves to null', async () => {
    const getDispatcherTabAnchor = vi.fn().mockResolvedValue({
      workspaceId: 'wD', tabId: 'wD:tWL', paneId: 'wD:tWL:p1',
    });
    const resolveProjectWorkspace = vi.fn().mockResolvedValue(null);
    const getItemTabAnchor = vi.fn();
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:LEGACY', workspaceId: 'wD' });
    const deps = makeDeps({
      getDispatcherTabAnchor,
      resolveProjectWorkspace,
      getItemTabAnchor,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing near-miss reporter (WL-0MWHCV3PR002WSQM) is additive.
    expect(resolveProjectWorkspace).toHaveBeenCalledWith('/repo', expect.any(Function), expect.any(Function));
    expect(getItemTabAnchor).not.toHaveBeenCalled();
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing report callback (WL-0MWHCUZ5C000I7S6) collects
    // the fail-closed boundary detail; a healthy resolution never calls it.
    expect(getDispatcherTabAnchor).toHaveBeenCalledWith('/repo', 'WL', expect.any(Function));
    expect(getDispatcherAnchor).not.toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:tWL:p1' }),
    );
  });

  it('AC1 fail-safe: a null per-prefix anchor aborts with anchor-unavailable (no fallback)', async () => {
    const getDispatcherTabAnchor = vi.fn().mockResolvedValue(null);
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:LEGACY', workspaceId: 'wD' });
    const deps = makeDeps({
      getDispatcherTabAnchor,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    // Diagnosable refusal (WL-0MWHCUZ5C000I7S6): a stub that fails closed
    // without naming a more specific boundary reports the generic herdr
    // unreadable boundary.
    expect(outcome.detail).toBe('herdr-unreadable');
    expect(getDispatcherAnchor).not.toHaveBeenCalled();
    // Claimed before placement now → rollback keeps the item re-selectable
    // (WL-0MW5JE0SZ0057K30).
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('AC1 fail-safe: a throwing per-prefix resolver aborts with anchor-unavailable', async () => {
    const deps = makeDeps({
      getDispatcherTabAnchor: vi.fn().mockRejectedValue(new Error('herdr down')),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
  });
});

// ── Stale anchor self-healing (WL-0MWHCUTDM003B39Q) ────────────────────

describe('stale Dispatcher anchor self-healing (WL-0MWHCUTDM003B39Q)', () => {
  const candidateFor = (id: string) => ({
    id,
    title: 'Some task',
    stage: 'intake_complete' as const,
    status: 'open',
  });

  // Real per-prefix resolver deps over an in-memory herdr — built here in
  // describe scope so the test block stays within the per-test `vi.fn()`
  // mock budget (scripts/check-mock-budget.ts caps inline mocks at 5).
  function makeRecoveringAnchorDeps() {
    const tabs: Record<string, { tabId: string; label: string; paneId: string }> = {};
    return {
      createWorkspace: vi.fn(async () => ({ workspaceId: 'wB', paneId: 'wB:p1' })),
      createTab: vi.fn(async (ws: string, label: string) => {
        const tabId = `${ws}:t${label}`;
        const rec = { tabId, label, paneId: `${tabId}:p1` };
        tabs[tabId] = rec;
        return rec;
      }),
      listTabs: vi.fn(async (ws: string) =>
        Object.values(tabs)
          .filter((rec) => rec.tabId.startsWith(`${ws}:`))
          .map((rec) => ({ tabId: rec.tabId, label: rec.label })),
      ),
      listPanes: vi.fn(async (ws: string) =>
        Object.values(tabs)
          .filter((rec) => rec.tabId.startsWith(`${ws}:`))
          .map((rec) => ({ paneId: rec.paneId, tabId: rec.tabId })),
      ),
      isPaneAlive: vi.fn(async (paneId: string) => paneId.startsWith('wB')),
      probeWorkspace: vi.fn(async () => 'missing'),
    };
  }

  // AC6 (parent AC5) — orchestrator-level: with a stale anchor store written
  // to a real machine coordination dir, consecutive dispatcher ticks show NO
  // repeated `anchor-unavailable`. The first tick validates the persisted
  // workspace, recovers it and dispatches; the second tick reuses the
  // persisted anchor via the healthy fast path (or is refused only for an
  // unrelated, non-anchor reason).
  it('AC6: consecutive ticks never repeat anchor-unavailable — the stale workspace is recovered once and reused', async () => {
    const coordDir = makeTempDir('da-stale-');
    const previous = process.env.HERDR_COORDINATION_DIR;
    try {
      process.env.HERDR_COORDINATION_DIR = coordDir;
      seedStaleAnchorState(coordDir);

      const anchorDeps = makeRecoveringAnchorDeps();
      const deps = makeDeps({
        getDispatcherTabAnchor: (cwd: string, prefix: string) =>
          resolveDispatcherTabAnchor(cwd, anchorDeps, prefix),
        resolveProjectWorkspace: async () => null,
        getNextItem: vi.fn()
          .mockResolvedValueOnce({ ok: true, candidate: candidateFor('WL-1') })
          .mockResolvedValueOnce({ ok: true, candidate: candidateFor('WL-2') }),
      });

      const tick1 = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });
      expect(tick1.dispatched).toBe(true);
      expect(tick1.reason).not.toBe('anchor-unavailable');

      const tick2 = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });
      expect(tick2.dispatched).toBe(true);
      expect(tick2.reason).not.toBe('anchor-unavailable');

      // Exactly one replacement workspace across BOTH ticks — the second
      // tick reuses the recovered anchor via the healthy fast path: no
      // per-tick re-provisioning loop and no repeated probe.
      expect(anchorDeps.createWorkspace).toHaveBeenCalledTimes(1);
      expect(anchorDeps.probeWorkspace).toHaveBeenCalledTimes(1);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(2);
    } finally {
      if (previous !== undefined) process.env.HERDR_COORDINATION_DIR = previous;
      else delete process.env.HERDR_COORDINATION_DIR;
      rmSync(coordDir, { recursive: true, force: true });
    }
  });
});

// ── Diagnosable anchor-unavailable refusal (WL-0MWHCUZ5C000I7S6) ──────

describe('diagnosable anchor-unavailable refusal (detail field)', () => {
  const candidateFor = (id: string) => ({
    id,
    title: 'Some task',
    stage: 'intake_complete' as const,
    status: 'open',
  });

  /**
   * Real per-prefix resolver deps over an in-memory herdr (describe-scope
   * factory so each test body stays within the 5-`vi.fn()` mock budget —
   * WL-0MV4VSNI00002WFM). Fresh mocks per call; `probeVerdict` drives the
   * workspace probe and `createFails` forces an unprovisionable replacement.
   */
  function makeUnreadableOrUnprovisionableAnchorDeps(opts: {
    probeVerdict: 'missing' | 'unreadable';
    createFails?: boolean;
  }) {
    return {
      createWorkspace: vi.fn(async () => {
        if (opts.createFails === true) throw new Error('herdr workspace create failed');
        return { workspaceId: 'wB', paneId: 'wB:p1' };
      }),
      createTab: vi.fn(async (ws: string, label: string) => ({
        tabId: `${ws}:t${label}`,
        paneId: `${ws}:t${label}:p1`,
      })),
      listTabs: vi.fn(async () => []),
      listPanes: vi.fn(async () => []),
      isPaneAlive: vi.fn(async () => false),
      probeWorkspace: vi.fn(async () => opts.probeVerdict),
    };
  }

  it('AC5: an item id with no extractable prefix fails closed with detail prefix-empty', async () => {
    const getDispatcherTabAnchor = vi.fn().mockResolvedValue(null);
    const deps = makeDeps({
      resolveProjectWorkspace: async () => null,
      getDispatcherTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: candidateFor('') }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    expect(outcome.detail).toBe('prefix-empty');
    // The prefix gate fails the placement BEFORE the anchor resolver is
    // consulted — a bare/empty id can never route by prefix.
    expect(getDispatcherTabAnchor).not.toHaveBeenCalled();
  });

  it('AC5: a stale persisted workspace with an unreadable probe fails closed with detail herdr-unreadable (nothing provisioned)', async () => {
    const coordDir = makeTempDir('da-unreadable-');
    const previous = process.env.HERDR_COORDINATION_DIR;
    try {
      process.env.HERDR_COORDINATION_DIR = coordDir;
      seedStaleAnchorState(coordDir);
      const anchorDeps = makeUnreadableOrUnprovisionableAnchorDeps({
        probeVerdict: 'unreadable',
      });
      const deps = makeDeps({
        resolveProjectWorkspace: async () => null,
        // Forward the trailing report callback so the real resolver's
        // boundary detail reaches the placement collector.
        getDispatcherTabAnchor: (cwd, prefix, report) =>
          resolveDispatcherTabAnchor(cwd, anchorDeps, prefix, report),
        getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: candidateFor('WL-1') }),
      });

      const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

      expect(outcome.dispatched).toBe(false);
      expect(outcome.reason).toBe('anchor-unavailable');
      expect(outcome.detail).toBe('herdr-unreadable');
      // Missing ≠ unreadable: an unreadable probe must never provision a
      // duplicate Dispatcher workspace (parent decision).
      expect(anchorDeps.createWorkspace).not.toHaveBeenCalled();
      expect(deps.rollbackClaim).toHaveBeenCalled();
    } finally {
      if (previous !== undefined) process.env.HERDR_COORDINATION_DIR = previous;
      else delete process.env.HERDR_COORDINATION_DIR;
      rmSync(coordDir, { recursive: true, force: true });
    }
  });

  it('AC3: a positively missing persisted workspace whose replacement cannot be provisioned yields detail dispatcher-workspace-unprovisionable', async () => {
    const coordDir = makeTempDir('da-unprovisionable-');
    const previous = process.env.HERDR_COORDINATION_DIR;
    try {
      process.env.HERDR_COORDINATION_DIR = coordDir;
      seedStaleAnchorState(coordDir);
      const anchorDeps = makeUnreadableOrUnprovisionableAnchorDeps({
        probeVerdict: 'missing',
        createFails: true,
      });
      const deps = makeDeps({
        resolveProjectWorkspace: async () => null,
        getDispatcherTabAnchor: (cwd, prefix, report) =>
          resolveDispatcherTabAnchor(cwd, anchorDeps, prefix, report),
        getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate: candidateFor('WL-1') }),
      });

      const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

      expect(outcome.dispatched).toBe(false);
      expect(outcome.reason).toBe('anchor-unavailable');
      // Exactly one recovery attempt is made against the positively-missing
      // workspace; its failure names the boundary.
      expect(outcome.detail).toBe('dispatcher-workspace-unprovisionable');
      expect(anchorDeps.createWorkspace).toHaveBeenCalledTimes(1);
    } finally {
      if (previous !== undefined) process.env.HERDR_COORDINATION_DIR = previous;
      else delete process.env.HERDR_COORDINATION_DIR;
      rmSync(coordDir, { recursive: true, force: true });
    }
  });
});

// ── Project workspace + item-ID tab dispatch wiring (WL-0MU321YK70035AYT) ──

// These tests exercise the PRIMARY project-workspace + item-ID tab path,
// reaffirmed as primary in WL-0MUR5FUWD00024XN. The per-prefix Dispatcher tab
// and the legacy single anchor are fallbacks used only when no project
// workspace resolves for the item's root.
describe('project workspace + item-ID tab dispatch wiring (primary path)', () => {
  const candidate = {
    id: 'WL-ABC',
    title: 'Some task',
    stage: 'intake_complete' as const,
    status: 'open',
  };

  /**
   * Build deps for a single project root: its project workspace, its item-ID
   * tab anchor and a plan candidate. Factored out of the per-project
   * separation test so each root's setup stays small and within the per-test
   * mock budget (WL-0MV4VSNI00002WFM).
   */
  const makeRootDeps = (opts: {
    workspaceId: string;
    paneId: string;
    tabId: string;
    anchorTabId: string;
    anchorPaneId: string;
    itemId: string;
    itemTitle: string;
  }): DowntimeWorkerDeps =>
    makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: opts.paneId, workspaceId: opts.workspaceId, tabId: opts.tabId }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: opts.anchorTabId, paneId: opts.anchorPaneId }),
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: {
          id: opts.itemId,
          title: opts.itemTitle,
          stage: 'intake_complete',
          status: 'open',
        },
      }),
    });

  it('AC1/AC2: resolves the project workspace, ensures the item-ID tab and forwards its anchor pane', async () => {
    const resolveProjectWorkspace = vi
      .fn()
      .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' });
    const getItemTabAnchor = vi
      .fn()
      .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' });
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:LEGACY', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getItemTabAnchor,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing near-miss reporter (WL-0MWHCV3PR002WSQM) is additive.
    expect(resolveProjectWorkspace).toHaveBeenCalledWith('/repo', expect.any(Function), expect.any(Function));
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    expect(getItemTabAnchor).toHaveBeenCalledWith('/repo', 'wC', 'WL-ABC');
    expect(getDispatcherAnchor).not.toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.stringContaining('/skill:plan WL-ABC'),
      expect.objectContaining({ anchorId: 'wC:tWL-ABC:p1' }),
    );
  });

  it('AC4: no project workspace → falls back to the Dispatcher anchor', async () => {
    const resolveProjectWorkspace = vi.fn().mockResolvedValue(null);
    const getItemTabAnchor = vi.fn();
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:pFALLBACK', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getItemTabAnchor,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    // The optional trailing report callback (WL-0MWHCUZ5C000I7S6) collects
    // the fail-closed boundary detail; a healthy resolution never calls it.
    expect(getDispatcherAnchor).toHaveBeenCalledWith('/repo', expect.any(Function));
    expect(getItemTabAnchor).not.toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:pFALLBACK' }),
    );
  });

  it('AC4 fail-safe: workspace resolves but item tab fails → anchor-unavailable, no Dispatcher fallback', async () => {
    const resolveProjectWorkspace = vi
      .fn()
      .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:t1' });
    const getItemTabAnchor = vi.fn().mockResolvedValue(null);
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:LEGACY', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getItemTabAnchor,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    // Diagnosable refusal (WL-0MWHCUZ5C000I7S6): a workspace that resolved
    // but whose item tab could not be provisioned names that boundary.
    expect(outcome.detail).toBe('item-tab-unavailable');
    expect(getDispatcherAnchor).not.toHaveBeenCalled();
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('AC4 fail-safe: no project workspace and Dispatcher anchor null → anchor-unavailable, no marker/spawn', async () => {
    const deps = makeDeps({
      resolveProjectWorkspace: vi.fn().mockResolvedValue(null),
      getDispatcherAnchor: vi.fn().mockResolvedValue(null),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('AC4 fail-safe: a throwing project-workspace resolver falls back to the Dispatcher anchor', async () => {
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:pFALLBACK', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace: vi.fn().mockRejectedValue(new Error('herdr down')),
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(getDispatcherAnchor).toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:pFALLBACK' }),
    );
  });

  it('AC4 fail-safe: a throwing item-tab resolver aborts with anchor-unavailable', async () => {
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:t1' }),
      getItemTabAnchor: vi.fn().mockRejectedValue(new Error('tab create blew up')),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    expect(deps.claimItem).toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalled();
  });

  it('legacy wiring: without the per-prefix dep the item-ID tab path is used (backward compat)', async () => {
    const getItemTabAnchor = vi.fn().mockResolvedValue({ tabId: 'wC:tX', paneId: 'wC:tX:p1' });
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:t1' }),
      getItemTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // Observable contract: injected boundary adapter (anchor/window/item-tab lookup) — args (cwd, prefix, itemId) are the observable routing contract
    expect(getItemTabAnchor).toHaveBeenCalledWith('/repo', 'wC', 'WL-ABC');
    expect('getDispatcherTabAnchor' in deps).toBe(false);
  });

  it('AC1/AC2 per-project separation: each root resolves its own workspace and tab', async () => {
    const wl = makeRootDeps({
      workspaceId: 'wC',
      paneId: 'wC:pB',
      tabId: 'wC:t1',
      anchorTabId: 'wC:tWL-1',
      anchorPaneId: 'wC:tWL-1:p1',
      itemId: 'WL-1',
      itemTitle: 'wl',
    });
    const tce = makeRootDeps({
      workspaceId: 'wY',
      paneId: 'wY:pW',
      tabId: 'wY:t1',
      anchorTabId: 'wY:tTCE-2',
      anchorPaneId: 'wY:tTCE-2:p1',
      itemId: 'TCE-2',
      itemTitle: 'tce',
    });

    const first = await dispatchDowntimeWork(wl, { model: 'plan', cwd: '/repo-wl' });
    const second = await dispatchDowntimeWork(tce, { model: 'plan', cwd: '/repo-tce' });

    expect(first.dispatched).toBe(true);
    expect(second.dispatched).toBe(true);
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(wl.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wC:tWL-1:p1', cwd: '/repo-wl' }),
    );
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(tce.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wY:tTCE-2:p1', cwd: '/repo-tce' }),
    );
  });

  it('scheduled-prompt spawns keep the Dispatcher anchor (no work-item id)', async () => {
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:pSCHED', workspaceId: 'wD' });
    const resolveProjectWorkspace = vi.fn();
    const deps = makeDeps({
      getDispatcherAnchor,
      resolveProjectWorkspace,
      getDueScheduledPrompt: vi
        .fn()
        .mockResolvedValue({ id: 'prompt-1', prompt: 'Run the nightly sweep', frequencyMinutes: 60 }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('scheduled');
    expect(resolveProjectWorkspace).not.toHaveBeenCalled();
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      'Run the nightly sweep',
      expect.objectContaining({ anchorId: 'wD:pSCHED' }),
    );
  });

  it('AC2 audit-log context: the marker records the item and its project root before the spawn', async () => {
    const recordDispatch = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wY:pW', workspaceId: 'wY', tabId: 'wY:t1' }),
      getItemTabAnchor: vi.fn().mockResolvedValue({ tabId: 'wY:tTCE-9', paneId: 'wY:tTCE-9:p1' }),
      recordDispatch,
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'TCE-9', title: 'Engine task', stage: 'intake_complete', status: 'open' },
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo-tce' });

    expect(outcome.dispatched).toBe(true);
    // Observable contract: recordDispatch boundary dep — marker payload (id/project root) is the observable audit-log contract
    expect(recordDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ itemId: 'TCE-9', kind: 'plan', cwd: '/repo-tce' }),
    );
    // Observable contract: deps.spawnAgentPane boundary call — sole observable channel for the pane-spawn side effect
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ cwd: '/repo-tce', anchorId: 'wY:tTCE-9:p1' }),
    );
    const markerOrder = recordDispatch.mock.invocationCallOrder[0];
    const spawnOrder = (deps.spawnAgentPane as ReturnType<typeof vi.fn>).mock.invocationCallOrder[0];
    expect(markerOrder).toBeLessThan(spawnOrder);
  });

  // ── Root-pane cleanup (WL-0MU2EOHK900425VU) ────────────────────────

  it('AC1: closes the project-workspace item tab root pane after a successful dispatch', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      // No live downtime pane carries the anchor id → the anchor IS the root
      // pane and must be closed.
      getRunningDowntimePanes: vi
        .fn()
        .mockResolvedValue({ ok: true, count: 0, paneIds: [], records: [] }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).toHaveBeenCalledTimes(1);
    // Observable contract: closePane boundary dep — pane-key + root args are the observable close contract
    expect(closePane).toHaveBeenCalledWith('wC:tWL-ABC:p1', '/repo');
  });

  it('AC2: NEVER closes the Dispatcher-fallback anchor (would re-provision a blank pane)', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi.fn().mockResolvedValue(null),
      getDispatcherAnchor: vi
        .fn()
        .mockResolvedValue({ paneId: 'wD:pFALLBACK', workspaceId: 'wD' }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).not.toHaveBeenCalled();
  });

  it('AC2: NEVER closes an anchor that is itself a live downtime dispatch pane', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      // The anchor id is a recorded downtime pane → it is a previous
      // dispatch's agent pane and must stay open.
      getRunningDowntimePanes: vi.fn().mockResolvedValue({
        ok: true,
        count: 1,
        paneIds: ['wC:tWL-ABC:p1'],
        records: [{ paneId: 'wC:tWL-ABC:p1', label: 'Downtime triggered plan X - WL-ABC' }],
      }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).not.toHaveBeenCalled();
  });

  it('AC5 fail-safe: a throwing closePane never blocks the dispatch outcome', async () => {
    const closePane = vi.fn().mockRejectedValue(new Error('herdr close blew up'));
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).toHaveBeenCalledTimes(1);
  });

  it('AC5 backward-compat: without the closePane dep no cleanup call is attempted', async () => {
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(deps.closePane).toBeUndefined();
  });

  // ── Audit-rejection regressions (WL-0MU2EOHK900425VU) ─────────────────
  // The producer rejected the first fix because the empty shell pane was
  // still present after creating a tab in an existing workspace. Root cause:
  // the cleanup preferred `records` (the FULL machine-wide pane set, which
  // always contains the anchor itself) over `paneIds` (the running DOWNTIME
  // panes), so `liveIds.includes(anchorId)` was always true and every close
  // was suppressed. The cleanup now uses the running-downtime set.

  it('AC1 regression: closes the root pane even when records contains the anchor (full pane set)', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      // Production `records` = the FULL pane list: it contains the blank
      // anchor (which is not a downtime pane). `paneIds` (running downtime
      // panes) is empty → the anchor must be closed.
      getRunningDowntimePanes: vi.fn().mockResolvedValue({
        ok: true,
        count: 0,
        paneIds: [],
        records: [
          { paneId: 'wC:tWL-ABC:p1', label: 'bash' },
          { paneId: 'wC:other', label: 'bash' },
        ],
      }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).toHaveBeenCalledTimes(1);
    // Observable contract: closePane boundary dep — pane-key + root args are the observable close contract
    expect(closePane).toHaveBeenCalledWith('wC:tWL-ABC:p1', '/repo');
  });

  it('AC1 regression: records-only payload is filtered to downtime panes (anchor still closed)', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      // Legacy payload without `paneIds`; `records` holds the blank anchor
      // (not a downtime pane) → filtering yields no live downtime pane.
      getRunningDowntimePanes: vi.fn().mockResolvedValue({
        ok: true,
        count: 0,
        records: [{ paneId: 'wC:tWL-ABC:p1', label: 'bash' }],
      }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).toHaveBeenCalledTimes(1);
    // Observable contract: closePane boundary dep — pane-key + root args are the observable close contract
    expect(closePane).toHaveBeenCalledWith('wC:tWL-ABC:p1', '/repo');
  });

  it('AC2 fail-safe regression: leaves the anchor open when liveness fails (ok:false)', async () => {
    const closePane = vi.fn().mockResolvedValue(true);
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:tPlugin' }),
      getItemTabAnchor: vi
        .fn()
        .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' }),
      // Liveness query FAILED → cannot confirm → leave the anchor open.
      getRunningDowntimePanes: vi.fn().mockResolvedValue({ ok: false, error: 'herdr unavailable' }),
      closePane,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(closePane).not.toHaveBeenCalled();
  });

  // ── Project-workspace near-miss diagnostics (WL-0MWHCV3PR002WSQM) ─────
  // AC4: `resolveDispatchPlacement` records the mismatch (expected vs actual
  // root, pane/workspace ids) on the DECISION ENTRY. On a successful fallback
  // the dispatch marker carries it; on an `anchor-unavailable` refusal the
  // outcome carries it alongside the fail-closed boundary detail.

  it('AC4: a primary near-miss is recorded on the dispatch marker even when the Dispatcher fallback succeeds', async () => {
    const mismatch = {
      expectedRoot: '/repo',
      actualRoot: '/repo/packages/herdr',
      paneId: 'wC:pB',
      workspaceId: 'wC',
    };
    const resolveProjectWorkspace = vi.fn(
      async (_cwd: string, report?: (m: typeof mismatch) => void) => {
        report?.(mismatch);
        return null;
      },
    );
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:pFALLBACK', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // The fallback succeeded, but the mismatch is STILL logged on the dispatch
    // marker — the decision entry of a successful dispatch (AC4).
    // Observable contract: deps.recordDispatch marker event — sole channel that
    // the mismatch reaches the dispatches log verbatim.
    expect(deps.recordDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ projectWorkspaceMismatch: mismatch }),
    );
    // Observable contract: deps.spawnAgentPane boundary call — the fallback
    // anchor is still the spawn anchor (placement behaviour unchanged).
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'wD:pFALLBACK' }),
    );
  });

  it('AC3: a successful Dispatcher fallback records placementFallbackReason on the dispatch marker', async () => {
    const resolveProjectWorkspace = vi.fn(
      async (_cwd: string, _report?: unknown, reason?: (r: string) => void) => {
        reason?.('project-workspace-missing');
        return null;
      },
    );
    const getDispatcherAnchor = vi
      .fn()
      .mockResolvedValue({ paneId: 'wD:pFALLBACK', workspaceId: 'wD' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // AC3: every "separate dispatch worktree" placement is attributable — the
    // primary-failure reason rides the dispatch marker verbatim.
    expect(deps.recordDispatch).toHaveBeenCalledWith(
      expect.objectContaining({ placementFallbackReason: 'project-workspace-missing' }),
    );
  });

  it('AC3: a PROJECT-workspace placement (durable hit) records NO fallback reason on the marker', async () => {
    // Primary SUCCESS via the durable source (workspaceId only — no live pane).
    const resolveProjectWorkspace = vi
      .fn()
      .mockResolvedValue({ workspaceId: 'w77' });
    const getItemTabAnchor = vi
      .fn()
      .mockResolvedValue({ tabId: 'w77:tWL-ABC', paneId: 'w77:tWL-ABC:p1' });
    const deps = makeDeps({
      resolveProjectWorkspace,
      getItemTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    const markerEvent = deps.recordDispatch.mock.calls[0][0];
    expect(markerEvent.placementFallbackReason).toBeUndefined();
    // The item tab is provisioned in the item's project workspace (AC1) — the
    // pane lands in the project workspace even with no live plugin pane.
    expect(deps.spawnAgentPane).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ anchorId: 'w77:tWL-ABC:p1' }),
    );
  });

  it('AC4: a primary near-miss rides the anchor-unavailable outcome when the fallback also fails', async () => {
    const mismatch = {
      expectedRoot: '/repo',
      actualRoot: '/repo/packages/herdr',
      paneId: 'wC:pB',
      workspaceId: 'wC',
    };
    const resolveProjectWorkspace = vi.fn(
      async (_cwd: string, report?: (m: typeof mismatch) => void) => {
        report?.(mismatch);
        return null;
      },
    );
    const getDispatcherAnchor = vi.fn().mockResolvedValue(null);
    const deps = makeDeps({
      resolveProjectWorkspace,
      getDispatcherAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('anchor-unavailable');
    expect(outcome.detail).toBe('herdr-unreadable');
    // The fallback failure names its own boundary but NEVER hides the
    // recorded primary-path mismatch (AC4 — recorded on the decision entry).
    expect(outcome.projectWorkspaceMismatch).toEqual(mismatch);
    expect(deps.rollbackClaim).toHaveBeenCalled();
  });

  it('AC3: a matching project workspace records NO near-miss on the dispatch marker', async () => {
    const getItemTabAnchor = vi
      .fn()
      .mockResolvedValue({ tabId: 'wC:tWL-ABC', paneId: 'wC:tWL-ABC:p1' });
    const deps = makeDeps({
      resolveProjectWorkspace: vi
        .fn()
        .mockResolvedValue({ paneId: 'wC:pB', workspaceId: 'wC', tabId: 'wC:t1' }),
      getItemTabAnchor,
      getNextItem: vi.fn().mockResolvedValue({ ok: true, candidate }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    const markerEvent = (deps.recordDispatch as ReturnType<typeof vi.fn>).mock.calls[0][0];
    expect(markerEvent).not.toHaveProperty('projectWorkspaceMismatch');
  });
});

// ── Bounded model-cooldown wake (WL-0MV5639GG00085Q7) ──────────────────

// These tests exercise the dispatcher seam: a due model cooldown candidate
// sourced by the scan is resumed through the existing stalled-resume path,
// at most one per cycle, and it is preferred over opening a new pane.
describe('bounded model-cooldown wake (WL-0MV5639GG00085Q7)', () => {
  const ITEM_ID = 'WL-COOL';
  const NOW = Date.now();

  function cooldownCandidate(paneId: string): StalledPaneCandidate {
    return {
      pane: {
        paneId,
        label: `Downtime triggered implement Cooled job - ${ITEM_ID}`,
        agent: 'pi',
        agentStatus: 'idle',
      },
      item: {
        id: ITEM_ID,
        status: 'open',
        stage: 'plan_complete',
        risk: 'low',
        effort: 'small',
        updatedAt: new Date(NOW - 1000).toISOString(),
      },
      cwd: '/repo',
      kind: 'implement',
      modelCooldown: {
        paneId,
        sessionId: null,
        itemId: ITEM_ID,
        kind: 'implement',
        reason: 'all providers exhausted',
        createdAt: NOW - 60 * 1000,
        cooldownUntil: NOW - 1,
      },
    };
  }

  it('resumes at most ONE due cooldown job and opens no new pane', async () => {
    const resumeStalledPane = vi.fn().mockResolvedValue({
      resumed: true,
      via: 'prompt',
      paneId: 'p1',
      itemId: ITEM_ID,
      kind: 'implement',
    });
    const deps = makeDeps({
      scanStalledPanes: vi.fn().mockResolvedValue([cooldownCandidate('p1'), cooldownCandidate('p2')]),
      resumeStalledPane,
      getHerdrListHead: vi.fn().mockResolvedValue({
        ok: true,
        items: [{ id: ITEM_ID, title: 'Cooled job', stage: 'plan_complete' }],
      }),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'implement', cwd: '/repo', freeSlots: 5 });

    expect(outcome).toEqual({ dispatched: false, reason: 'stalled-resume' });
    // At most one resume: the loop short-circuits on the first success.
    expect(resumeStalledPane).toHaveBeenCalledTimes(1);
    // Preferred over opening a new pane: no head read, no spawn.
    expect(deps.getHerdrListHead).not.toHaveBeenCalled();
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.getDueScheduledPrompt).not.toHaveBeenCalled();
  });

  it('still resumes at most one job when an earlier cooldown candidate fails', async () => {
    const resumeStalledPane = vi
      .fn()
      .mockResolvedValueOnce({
        resumed: false,
        reason: 'agent-prompt-stalled',
        paneId: 'p1',
        itemId: ITEM_ID,
        kind: 'implement',
      })
      .mockResolvedValueOnce({
        resumed: true,
        via: 'prompt',
        paneId: 'p2',
        itemId: ITEM_ID,
        kind: 'implement',
      });
    const deps = makeDeps({
      scanStalledPanes: vi.fn().mockResolvedValue([cooldownCandidate('p1'), cooldownCandidate('p2')]),
      resumeStalledPane,
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'implement', cwd: '/repo', freeSlots: 5 });

    expect(outcome).toEqual({ dispatched: false, reason: 'stalled-resume' });
    expect(resumeStalledPane).toHaveBeenCalledTimes(2);
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});

// ── Audit-batch: shallow depth keeps single-dispatch (parent AC6a) ────
//
// Test-first specs for the depth-derived audit batch (parent
// WL-0MVEDM8OT007WDRS AC6a). When the audit-eligible backlog is SHALLOW
// (depth < `browseItemCount`) the dispatcher must keep today's behaviour
// exactly:
//
//  - exactly ONE audit dispatch per continuous idle window,
//  - a full idle-tracker reset after it (`tracker.record(false)` /
//    `perSlotTracker.record([])`) — a fresh full idle period is required
//    before the next audit,
//  - and NO `audit-batch-continue` decision token.
//
// Pinned dispatch-outcome contract (shared by all audit-batch specs): a
// successful AUDIT dispatch carries
//   `outcome.auditBatch = { active, depth, cap, remaining }`
// where `active` is true only while batching is engaged (depth >=
// `browseItemCount` AND clamped `auditBatchMax` > 1), `depth` is the
// audit-eligible depth measured from the Herdr head, `cap` is the clamped
// `auditBatchMax`, and `remaining` is the number of continuation audits
// still available AFTER this dispatch (0 when batching is off or the cap is
// consumed). Non-audit dispatches never carry `auditBatch`.
//
// RED WITNESS. The batch surface does not exist yet, so each body below
// asserts post-implementation behaviour and is committed with `it.fails`
// (see `docs/dev/downtime-dispatcher-post-fix-verification.md`). The suite
// stays GREEN while the assertions are RED. Implementation child
// WL-0MVFE1BTB0084T17 flips each `it.fails` to `it`.
describe('audit-batch: shallow depth keeps single-dispatch (parent AC6a)', () => {
  /** A root completed/in_review item with no fresh audit (audit-eligible). */
  const auditItem = (id: string, sortIndex = 0): DowntimeHerdrItem => ({
    id,
    title: `Audit ${id}`,
    status: 'completed',
    stage: 'in_review',
    updatedAt: ago(60_000),
    sortIndex,
  });

  it('reports an inactive batch when depth is below browseItemCount', async () => {
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [auditItem('WL-AUD-1')] }),
    });

    const outcome = await dispatchDowntimeWork(deps, {
      model: 'plan',
      cwd: '/repo',
      browseItemCount: 3,
      auditBatchMax: 3,
    });

    expect(outcome.dispatched).toBe(true);
    expect(outcome.kind).toBe('audit');
    // Shallow depth (1 < 3): the batch never engages.
    expect(outcome.auditBatch?.active).toBe(false);
    expect(outcome.auditBatch?.depth).toBe(1);
    expect(outcome.auditBatch?.cap).toBe(3);
    expect(outcome.auditBatch?.remaining).toBe(0);
  });

  // Regression pin (GREEN before AND after implementation): a shallow-depth
  // audit dispatch must keep today's full idle-tracker reset and never arm a
  // continuation. The RED witness for AC6a is the direct-dispatch spec above
  // (`outcome.auditBatch.active === false` does not exist yet).
  it('a shallow-depth worker resets the idle tracker and never arms a continuation', async () => {
    vi.useFakeTimers();
    try {
      const recordDecision = vi.fn().mockResolvedValue(undefined);
      const deps = makeDeps({
        getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [auditItem('WL-AUD-1')] }),
        recordDecision,
      });
      const worker = createDowntimeWorker({
        poller: createDowntimePoller(
          'http://proxy:8000',
          vi.fn().mockResolvedValue(jsonResponseFixture(idleAllSlotsFree)),
        ),
        deps,
        config: () => ({
          enabled: true,
          thresholdMs: DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS,
          requiredFreeSlots: 0,
          model: 'plan',
          cwd: '/repo',
          noCandidateCooldownMs: 3_600_000,
          browseItemCount: 3,
          auditBatchMax: 3,
        }),
      });
      const start = 1_000_000;
      vi.setSystemTime(start);
      await worker.tick(); // idle run starts
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS);
      const first = await worker.tick();

      expect(first.dispatched).toBe(true);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);
      // AC6a: today's full idle-tracker reset is preserved (no carried window).
      expect(worker.idleSince).toBeNull();

      // Still inside what WOULD be a batch window: no continuation fires.
      vi.setSystemTime(start + DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS + DEFAULT_DOWNTIME_POLL_INTERVAL_MS);
      const second = await worker.tick();
      expect(second.dispatched).toBe(false);
      expect(deps.spawnAgentPane).toHaveBeenCalledTimes(1);

      // And no `audit-batch-continue` decision token was ever recorded.
      const batchTokens = recordDecision.mock.calls.filter(
        ([entry]) => (entry as { reason?: string }).reason === 'audit-batch-continue',
      );
      expect(batchTokens).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

// ── Host-wide dispatch budget (WL-0MVXY0YG7009JMHI F3) ────────────────
//
// The machine-scoped ledger is consulted exactly once per implement dispatch
// in the claim→marker→spawn choke point (`dispatchClaimedTier`), so BOTH
// dispatcher paths funnel through it. These tests drive the direct path
// (`dispatchDowntimeWork`); the coordination path is asserted in
// `coordination-dispatch.test.ts`, and the ledger/config semantics in
// `host-dispatch-budget.machine.test.ts`.
describe('host-wide dispatch budget (F3)', () => {
  const implementCandidate = {
    id: 'WL-IMP',
    title: 'Implement me',
    stage: 'plan_complete' as const,
    status: 'open',
  };

  it('consults the host-budget ledger exactly once per implement dispatch', async () => {
    const admitHostDispatch = vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 2 });
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch,
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(admitHostDispatch).toHaveBeenCalledTimes(1);
    expect(admitHostDispatch).toHaveBeenCalledWith({
      itemId: 'WL-IMP',
      kind: 'implement',
      cwd: '/repo',
    });
  });

  it('refuses at the cap: no spawn, no marker, claim rolled back, neutral reason + evidence', async () => {
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch: vi
        .fn()
        .mockResolvedValue({ admitted: false, live: 2, max: 2, reason: 'host-budget-implement' }),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    // AC2: refusal carries the reason and {live, max} evidence; nothing spawns
    // and no marker is written.
    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('host-budget-implement');
    expect(outcome.budget).toEqual({ live: 2, max: 2 });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    // AC2/AC3: the successful CAS claim is rolled back (never stuck
    // in_progress) and the reservation is released on that abort path.
    expect(deps.claimItem).toHaveBeenCalledTimes(1);
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(1);
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-IMP', '/repo', {
      kind: 'implement',
      reason: 'admission-refused',
    });
    // AC5: the tick ends on the neutral refusal — never 'no-candidate' — so the
    // worker enters no cooldown and no strike.
    expect(outcome.reason).not.toBe('no-candidate');
  });

  it('fails closed to host-budget-unknown when the admission reader throws', async () => {
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch: vi.fn().mockRejectedValue(new Error('ledger exploded')),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome).toMatchObject({
      dispatched: false,
      reason: 'host-budget-unknown',
      budget: { live: 0, max: 0 },
    });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(1);
  });

  it('releases the reservation when the dispatch marker cannot be written', async () => {
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch: vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 2 }),
      recordDispatch: vi.fn().mockResolvedValue(false),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.reason).toBe('claim-rolled-back');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    // AC3: marker-write failure is an abort path — no leaked reservation.
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-IMP', '/repo', {
      kind: 'implement',
      reason: 'marker-write-failed',
    });
  });

  it('releases the reservation when the pane spawn fails', async () => {
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch: vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 2 }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.reason).toBe('spawn-failed');
    // AC3: spawn failure is an abort path — no leaked reservation.
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-IMP', '/repo', {
      kind: 'implement',
      reason: 'spawn-failed',
    });
  });

  it('confirms the reservation with the spawned pane id', async () => {
    const deps = makeDeps({
      getNextImplementCandidate: vi.fn().mockResolvedValue(implementCandidate),
      admitHostDispatch: vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 2 }),
      recordDispatchEnrichment: vi.fn().mockResolvedValue(undefined),
      getRunningDowntimePanes: vi.fn().mockResolvedValue({
        ok: true,
        count: 1,
        paneIds: ['pane-9'],
        records: [{ paneId: 'pane-9', label: 'Downtime triggered implement Implement me - WL-IMP' }],
      }),
      confirmHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    // AC3: the entry only counts once its pane id is known.
    expect(deps.confirmHostDispatch).toHaveBeenCalledWith('WL-IMP', 'implement', 'pane-9', '/repo');
  });
});

// ── Host-wide dispatch budget — audit tier (WL-0MVXY0XPF006YUHA F2) ────
//
// The audit tier joins the SAME claim→marker→spawn choke point as the implement
// tier, so both dispatcher paths admit it exactly once per dispatch attempt.
// These tests drive the direct path; the ledger/cap matrix itself (0/1/2, legacy
// read-compatibility, stale reap, fail-closed self-heal) is asserted against the
// real ledger file in `host-dispatch-budget.machine.test.ts`.
describe('host-wide dispatch budget — audit tier (F2)', () => {
  const auditCandidate = {
    id: 'WL-AUD',
    title: 'Audit me',
    stage: 'audit' as const,
  };

  it('consults the host-budget ledger exactly once per audit dispatch (AC1)', async () => {
    const admitHostDispatch = vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 2 });
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      admitHostDispatch,
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(true);
    expect(admitHostDispatch).toHaveBeenCalledTimes(1);
    expect(admitHostDispatch).toHaveBeenCalledWith({
      itemId: 'WL-AUD',
      kind: 'audit',
      cwd: '/repo',
    });
  });

  it('refuses at the cap: no spawn, no marker, claim rolled back, neutral reason + evidence (AC3/AC4/AC5)', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      admitHostDispatch: vi
        .fn()
        .mockResolvedValue({ admitted: false, live: 2, max: 2, reason: 'host-budget-audit' }),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('host-budget-audit');
    expect(outcome.budget).toEqual({ live: 2, max: 2 });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
    expect(deps.rollbackClaim).toHaveBeenCalledTimes(1);
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-AUD', '/repo', {
      kind: 'audit',
      reason: 'admission-refused',
    });
    // AC4: a neutral skip — never a strike/cooldown token.
    expect(outcome.reason).not.toBe('no-candidate');
  });

  it('releases the audit reservation when the dispatch marker cannot be written (AC5)', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      admitHostDispatch: vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 1 }),
      recordDispatch: vi.fn().mockResolvedValue(false),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.reason).toBe('claim-rolled-back');
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-AUD', '/repo', {
      kind: 'audit',
      reason: 'marker-write-failed',
    });
  });

  it('releases the audit reservation when the pane spawn fails (AC5)', async () => {
    const deps = makeDeps({
      getNextAuditCandidate: vi.fn().mockResolvedValue({ ok: true, candidate: auditCandidate }),
      admitHostDispatch: vi.fn().mockResolvedValue({ admitted: true, live: 0, max: 1 }),
      spawnAgentPane: vi.fn().mockResolvedValue({ ok: false, error: 'boom' }),
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.reason).toBe('spawn-failed');
    expect(deps.releaseHostDispatch).toHaveBeenCalledWith('WL-AUD', '/repo', {
      kind: 'audit',
      reason: 'spawn-failed',
    });
  });

  it('reports the host-budget token the pre-check returned, with its evidence (AC1/AC3)', async () => {
    // maxAudit > 1 (or 0) reports `host-budget-audit` rather than the legacy
    // token; the dispatcher must report the decision, not infer it.
    const deps = makeDeps({
      getActiveAudit: vi.fn().mockResolvedValue({
        ok: true,
        active: true,
        source: 'host-wide',
        reason: 'host-budget-audit',
        budget: { live: 2, max: 2 },
      }),
      getNextImplementCandidate: vi.fn().mockResolvedValue(null),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome.dispatched).toBe(false);
    expect(outcome.reason).toBe('host-budget-audit');
    expect(outcome.budget).toEqual({ live: 2, max: 2 });
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
  });

  it('reports host-budget-unknown when the ledger had to be repaired, never a silent fall-through (AC6)', async () => {
    const deps = makeDeps({
      getActiveAudit: vi.fn().mockResolvedValue({
        ok: true,
        active: true,
        source: 'host-wide',
        reason: 'host-budget-unknown',
        budget: { live: 0, max: 1 },
      }),
      getNextImplementCandidate: vi.fn().mockResolvedValue(null),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(outcome).toMatchObject({
      dispatched: false,
      reason: 'host-budget-unknown',
      budget: { live: 0, max: 1 },
    });
    expect(deps.getNextAuditCandidate).not.toHaveBeenCalled();
  });
});

// ── Host-wide dispatch budget — generalised kinds (T1 contract) ────────
//
// Tests-first slice for WL-0MW50EHZ6007QBPB (parent AC1/AC8): the DIRECT
// dispatcher path (`dispatchDowntimeWork`) must consult admission for plan /
// intake / risk-effort exactly as it does for implement/audit, and honour a
// unified `host-budget-<kind>` refusal (no spawn, no marker, claim rolled
// back). Committed RED as vitest `it.fails(...)` (the repo's documented TDD
// pattern); F2 (WL-0MWF34932000SNTX) flipped them to plain `it`s once the
// generic admission landed.
describe('host-wide dispatch budget — generalised kinds (T1 contract; F2 green)', () => {
  it('consults admission for a plan dispatch and honours host-budget-plan', async () => {
    const admitHostDispatch = vi.fn().mockResolvedValue({
      admitted: false,
      live: 1,
      max: 1,
      reason: 'host-budget-plan',
    });
    const deps = makeDeps({
      getNextItem: vi.fn().mockResolvedValue({
        ok: true,
        candidate: { id: 'WL-PLAN', title: 'Plan me', stage: 'intake_complete', status: 'open' },
      }),
      admitHostDispatch,
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(admitHostDispatch).toHaveBeenCalledWith({
      itemId: 'WL-PLAN',
      kind: 'plan',
      cwd: '/repo',
    });
    expect(outcome).toMatchObject({
      dispatched: false,
      reason: 'host-budget-plan',
      budget: { live: 1, max: 1 },
    });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
    expect(deps.recordDispatch).not.toHaveBeenCalled();
  });

  it('consults admission for an intake dispatch and honours host-budget-intake', async () => {
    const admitHostDispatch = vi.fn().mockResolvedValue({
      admitted: false,
      live: 1,
      max: 1,
      reason: 'host-budget-intake',
    });
    const deps = makeDeps({
      // Tier 2 (intake_complete → plan) must answer empty so the idea tier
      // (`intake`) is the one that dispatches.
      getNextItem: vi.fn(async (stage: string) =>
        stage === 'idea'
          ? {
              ok: true as const,
              candidate: { id: 'WL-INTAKE', title: 'Intake me', stage: 'idea', status: 'open' },
            }
          : { ok: true as const, candidate: null },
      ),
      admitHostDispatch,
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(admitHostDispatch).toHaveBeenCalledWith({
      itemId: 'WL-INTAKE',
      kind: 'intake',
      cwd: '/repo',
    });
    expect(outcome).toMatchObject({
      dispatched: false,
      reason: 'host-budget-intake',
      budget: { live: 1, max: 1 },
    });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });

  it('consults admission for a risk-effort dispatch and honours host-budget-risk-effort', async () => {
    // A plan_complete item missing risk/effort classifies as `risk-effort` on
    // the Herdr-head scan (the production ranking path).
    const riskItem = {
      id: 'WL-RISK',
      title: 'Risk me',
      status: 'open',
      stage: 'plan_complete',
      sortIndex: 0,
    } as DowntimeHerdrItem;
    const admitHostDispatch = vi.fn().mockResolvedValue({
      admitted: false,
      live: 1,
      max: 1,
      reason: 'host-budget-risk-effort',
    });
    const deps = makeDeps({
      getHerdrListHead: vi.fn().mockResolvedValue({ ok: true, items: [riskItem] }),
      admitHostDispatch,
      releaseHostDispatch: vi.fn().mockResolvedValue(undefined),
    });

    const outcome = await dispatchDowntimeWork(deps, { model: 'plan', cwd: '/repo' });

    expect(admitHostDispatch).toHaveBeenCalledWith({
      itemId: 'WL-RISK',
      kind: 'risk-effort',
      cwd: '/repo',
    });
    expect(outcome).toMatchObject({
      dispatched: false,
      reason: 'host-budget-risk-effort',
      budget: { live: 1, max: 1 },
    });
    expect(deps.spawnAgentPane).not.toHaveBeenCalled();
  });
});
