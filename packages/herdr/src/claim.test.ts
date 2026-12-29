/**
 * Tests for the herdr plugin's work-item claiming behaviour:
 * - extractWorkItemId — pulls the work-item ID out of an agent command
 * - claimWorkItem — runs `wl update <id> --status in_progress` (fetcher)
 * - claimItemForAgentCommand — the onCommand seam used before spawning the
 *   agent pane (AC1: set in_progress before spawning; AC2: non-blocking)
 *
 * Run: npx vitest run packages/herdr/src/claim.test.ts
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { createDowntimeDeps, extractWorkItemId, claimItemForAgentCommand } from './index.js';
import {
  AGENT_ASSIGNEE,
  DISPATCHER_ASSIGNEE,
  dispatcherClaimFor,
} from './index.claim.js';
import {
  claimWorkItem,
  rollbackClaimWorkItem,
  markNeedsProducerReviewWorkItem,
  setWorklogDir,
  resetWorklogDir,
  setExecFileAsync,
  resetExecFileAsync,
} from './fetcher.js';

describe('extractWorkItemId', () => {
  it('extracts the work-item ID from /skill: commands', () => {
    expect(extractWorkItemId('/skill:implement WL-0MS9NPHQU005Y3VE')).toBe(
      'WL-0MS9NPHQU005Y3VE',
    );
    expect(extractWorkItemId('/skill:audit WL-0MRMBRK750042QC9')).toBe(
      'WL-0MRMBRK750042QC9',
    );
  });

  it('extracts the work-item ID from /intake and /plan commands', () => {
    expect(extractWorkItemId('/intake WL-0MS9NPHQU005Y3VE')).toBe(
      'WL-0MS9NPHQU005Y3VE',
    );
    expect(extractWorkItemId('/plan WL-0MS9NPHQU005Y3VE')).toBe(
      'WL-0MS9NPHQU005Y3VE',
    );
  });

  it('returns the last ID when multiple ID-shaped tokens are present', () => {
    expect(extractWorkItemId('/skill:implement WL-0MSAAAAA WL-0MSBBBBB')).toBe(
      'WL-0MSBBBBB',
    );
  });

  it('returns undefined when the command has no work-item ID', () => {
    expect(extractWorkItemId('/intake')).toBeUndefined();
    expect(extractWorkItemId('/plan')).toBeUndefined();
    expect(extractWorkItemId('/skill:implement')).toBeUndefined();
  });

  it('returns undefined for empty or whitespace-only commands', () => {
    expect(extractWorkItemId('')).toBeUndefined();
    expect(extractWorkItemId('   ')).toBeUndefined();
  });

  it('returns undefined for unresolved <id> placeholders', () => {
    expect(extractWorkItemId('/skill:implement <id>')).toBeUndefined();
  });
});

describe('claimWorkItem (fetcher)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('runs wl update with --status in_progress and the assignee', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    const result = await claimWorkItem('WL-0MS9NPHQU005Y3VE', 'Map');

    expect(result.success).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('update');
    expect(callArgs).toContain('WL-0MS9NPHQU005Y3VE');
    expect(callArgs).toContain('--status');
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('in_progress');
    expect(callArgs).toContain('--assignee');
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('Map');
    // JSON output for machine-readable status
    expect(callArgs).toContain('--json');
  });

  it('passes --if-status/--if-stage when an expected state is given (CAS claim)', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    const result = await claimWorkItem('WL-ABC', 'Map', { status: 'open', stage: 'idea' });

    expect(result.success).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--if-status');
    expect(callArgs[callArgs.indexOf('--if-status') + 1]).toBe('open');
    expect(callArgs).toContain('--if-stage');
    expect(callArgs[callArgs.indexOf('--if-stage') + 1]).toBe('idea');
  });

  it('appends --stage when a migration stage is given (retired-stage recovery, WL-0MTYL7DX9000MZOH)', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    // Retired-stage claim: CAS matches the item's ACTUAL (retired) stage
    // while --stage advances the stored value to a valid stage atomically.
    const result = await claimWorkItem(
      'WL-ABC',
      'Map',
      { status: 'open', stage: 'in_progress' },
      undefined,
      'plan_complete',
    );

    expect(result.success).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--if-status');
    expect(callArgs[callArgs.indexOf('--if-status') + 1]).toBe('open');
    // CAS uses the item's actual stage; the write migrates it.
    expect(callArgs).toContain('--if-stage');
    expect(callArgs[callArgs.indexOf('--if-stage') + 1]).toBe('in_progress');
    expect(callArgs).toContain('--stage');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('plan_complete');
  });

  it('marks a lost CAS race as stale (another pane won)', async () => {
    const mockFn = vi
      .fn()
      .mockRejectedValue(new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}'));
    setExecFileAsync(mockFn as any);

    const result = await claimWorkItem('WL-ABC', 'Map', { status: 'completed', stage: 'in_review' });

    expect(result.success).toBe(false);
    expect(result.stale).toBe(true);
  });

  it('surfaces a startOn claim-guard refusal as start_on_not_reached (WL-0MWMGEUT10056MUI)', async () => {
    const mockFn = vi.fn().mockRejectedValue(
      new Error(
        '{"success":false,"id":"WL-ABC","error":"start_on_not_reached",'
          + '"reason":"start_on_not_reached","startOn":"2099-11-19T10:25:00.000Z",'
          + '"msUntilStart":3600000,"message":"Work item WL-ABC cannot be claimed"}',
      ),
    );
    setExecFileAsync(mockFn as any);

    const result = await claimWorkItem('WL-ABC', 'Map');

    expect(result.success).toBe(false);
    // A scheduling refusal is NOT a lost CAS race and not a generic error.
    expect(result.stale).toBeFalsy();
    expect(result.reason).toBe('start_on_not_reached');
    expect(result.startOn).toBe('2099-11-19T10:25:00.000Z');
  });

  it('includes --worklog-dir when the fetcher is configured', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);
    setWorklogDir('/project/.worklog');

    await claimWorkItem('WL-0MS9NPHQU005Y3VE', 'Map');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--worklog-dir');
    expect(callArgs[callArgs.indexOf('--worklog-dir') + 1]).toBe(
      '/project/.worklog',
    );
  });

  it('returns success:false (does not throw) when wl update fails', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('worklog: no such item'));
    setExecFileAsync(mockFn as any);

    const result = await claimWorkItem('WL-NOTREAL', 'Map');

    expect(result.success).toBe(false);
    expect(result.error).toBeDefined();
    // A non-stale failure is NOT a lost race.
    expect(result.stale).toBeFalsy();
  });
});

describe('rollbackClaimWorkItem (fetcher, WL-0MT32F908002YFFA)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('reverses the CAS claim: --status open guarded by --if-status in_progress, restoring the stage', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    const ok = await rollbackClaimWorkItem('WL-ABC', {
      status: 'open',
      stage: 'intake_complete',
    });

    expect(ok).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('update');
    expect(callArgs).toContain('WL-ABC');
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('open');
    expect(callArgs[callArgs.indexOf('--if-status') + 1]).toBe('in_progress');
    expect(callArgs[callArgs.indexOf('--if-stage') + 1]).toBe('intake_complete');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('intake_complete');
    expect(callArgs).toContain('--json');
  });

  it('restores the AUDIT tier to completed/in_review, not open', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    const ok = await rollbackClaimWorkItem('WL-AUD', {
      status: 'completed',
      stage: 'in_review',
    });

    expect(ok).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('completed');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('in_review');
  });

  it('non-audit rollback clears the claim assignee guarded by --if-assignee <agent> (WL-0MV85WD400091OZ6)', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    const ok = await rollbackClaimWorkItem('WL-IMP', {
      status: 'open',
      stage: 'plan_complete',
      assignee: 'herdr-1',
    });

    expect(ok).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('open');
    expect(callArgs[callArgs.indexOf('--if-status') + 1]).toBe('in_progress');
    expect(callArgs[callArgs.indexOf('--stage') + 1]).toBe('plan_complete');
    // The failed dispatch must release the scheduling hold (empty assignee).
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('');
    expect(callArgs[callArgs.indexOf('--if-assignee') + 1]).toBe('herdr-1');
  });

  it('defaults to status open and omits the stage guard when no original state is given', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    await rollbackClaimWorkItem('WL-ABC');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('open');
    expect(callArgs).not.toContain('--if-stage');
    expect(callArgs).not.toContain('--stage');
  });

  it('targets the given worklog root with --worklog-dir (cross-root rollback)', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    await rollbackClaimWorkItem('AH-ABC', { status: 'open', stage: 'idea' }, '/foreign/root');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--worklog-dir');
    expect(callArgs[callArgs.indexOf('--worklog-dir') + 1]).toBe('/foreign/root/.worklog');
  });

  it('returns false (never throws) when the item was already moved (stale CAS)', async () => {
    const mockFn = vi
      .fn()
      .mockRejectedValue(
        new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}'),
      );
    setExecFileAsync(mockFn as any);

    await expect(
      rollbackClaimWorkItem('WL-ABC', { status: 'open', stage: 'idea' }),
    ).resolves.toBe(false);
  });

  it('returns false (never throws) when wl update errors', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('worklog: no such item'));
    setExecFileAsync(mockFn as any);

    await expect(rollbackClaimWorkItem('WL-NOTREAL')).resolves.toBe(false);
  });
});

describe('markNeedsProducerReviewWorkItem (fetcher, WL-0MUKYEXMK0033MFK)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('runs `wl reviewed <id> true --json`', async () => {
    const mockFn = vi.fn().mockResolvedValue({ stdout: '{"success":true}', stderr: '' });
    setExecFileAsync(mockFn as any);

    const ok = await markNeedsProducerReviewWorkItem('WL-ABC');

    expect(ok).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('reviewed');
    expect(callArgs).toContain('WL-ABC');
    expect(callArgs).toContain('true');
    expect(callArgs).toContain('--json');
  });

  it('targets the given worklog root with --worklog-dir (cross-root flag)', async () => {
    const mockFn = vi.fn().mockResolvedValue({ stdout: '{"success":true}', stderr: '' });
    setExecFileAsync(mockFn as any);

    await markNeedsProducerReviewWorkItem('AH-ABC', '/foreign/root');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('--worklog-dir');
    expect(callArgs[callArgs.indexOf('--worklog-dir') + 1]).toBe('/foreign/root/.worklog');
  });

  it('returns false (never throws) when wl reviewed errors', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('worklog: no such item'));
    setExecFileAsync(mockFn as any);

    await expect(markNeedsProducerReviewWorkItem('WL-NOTREAL')).resolves.toBe(false);
  });
});

describe('claimItemForAgentCommand (onCommand seam)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
    vi.restoreAllMocks();
  });

  it('claims the item referenced in an agent command', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    await claimItemForAgentCommand('/skill:implement WL-0MS9NPHQU005Y3VE');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs).toContain('WL-0MS9NPHQU005Y3VE');
    expect(callArgs).toContain('--status');
    expect(callArgs[callArgs.indexOf('--status') + 1]).toBe('in_progress');
    // An interactive agent claim keeps the `Map` producer sentinel — it is
    // NOT the downtime dispatcher identity (WL-0MW55V82X009JYRV AC2).
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe(AGENT_ASSIGNEE);
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('Map');
  });

  it('skips the wl update (no error) when the command has no work-item ID', async () => {
    const mockFn = vi.fn().mockResolvedValue({
      stdout: '{"success":true}',
      stderr: '',
    });
    setExecFileAsync(mockFn as any);

    await expect(claimItemForAgentCommand('/intake')).resolves.toBeUndefined();

    expect(mockFn).not.toHaveBeenCalled();
  });

  it('logs failures to stderr without throwing (non-blocking)', async () => {
    const mockFn = vi.fn().mockRejectedValue(new Error('wl CLI exploded'));
    setExecFileAsync(mockFn as any);
    const stderrSpy = vi
      .spyOn(process.stderr, 'write')
      .mockImplementation(() => true);

    await expect(
      claimItemForAgentCommand('/intake WL-0MS9NPHQU005Y3VE'),
    ).resolves.toBeUndefined();

    expect(stderrSpy).toHaveBeenCalledWith(
      expect.stringContaining('Failed to set WL-0MS9NPHQU005Y3VE'),
    );
    stderrSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// Dispatcher claim identity vs producer sentinel (WL-0MW55V82X009JYRV)
// ---------------------------------------------------------------------------

describe('dispatcher claim identity (WL-0MW55V82X009JYRV)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  // Legacy read (WL-0MXL32ULQ005QW0T AC3): the retired literal is still
  // DEFINED and readable so in-flight items carrying it keep being treated as
  // dispatcher claims. New writes use `dispatcherClaimFor(kind)` below.
  it('defines a single dispatcher identity distinct from the Map producer sentinel', () => {
    expect(DISPATCHER_ASSIGNEE).toBe('dispatcher');
    expect(AGENT_ASSIGNEE).toBe('Map');
    expect(DISPATCHER_ASSIGNEE).not.toBe(AGENT_ASSIGNEE);
  });

  it('claims a downtime dispatch with the tier’s skill-derived claim (releasable, not a producer hold)', async () => {
    const mockFn = vi.fn().mockResolvedValue({ stdout: '{"success":true}', stderr: '' });
    setExecFileAsync(mockFn as any);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const result = await deps.claimItem(
      'WL-ABC',
      { status: 'open', stage: 'plan_complete' },
      undefined,
      undefined,
      'implement',
    );

    expect(result).toEqual({ ok: true });
    const callArgs = mockFn.mock.calls[0][1] as string[];
    const written = callArgs[callArgs.indexOf('--assignee') + 1];
    // The tier names the skill it started, never the retired opaque literal.
    expect(written).toBe(dispatcherClaimFor('implement'));
    expect(written).toBe('Implement (D)');
    expect(written).not.toBe(DISPATCHER_ASSIGNEE);
    // The producer sentinel must never appear on a dispatcher claim.
    expect(written).not.toBe(AGENT_ASSIGNEE);
  });
});

// ── Claim release on every terminal outcome (WL-0MXRJ6TI3007W4YV) ─────
//
// The audit claim CASes on the empty assignee, so a leftover dispatcher-family
// claim (`Audit (D)`, `Implement (D)`, legacy `dispatcher`) on a
// completed/in_review item refuses every later claim as `stale` — forever, as
// the in-progress-only hydrator and the stale-claim reaper skip completed
// items. Two fixes are pinned here: the rollback clears the claim identity the
// tier actually WROTE (not the legacy configured literal), and the audit claim
// path self-heals an orphaned dispatcher-family claim.

describe('audit claim self-heal + rollback claim identity (WL-0MXRJ6TI3007W4YV)', () => {
  beforeEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('audit claim heals a leftover dispatcher-family claim: show → release (CAS) → retry claim', async () => {
    const recorded: string[][] = [];
    let updates = 0;
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      if (args.includes('show')) {
        return {
          stdout: JSON.stringify({
            success: true,
            workItem: { id: 'WL-AUD', status: 'completed', stage: 'in_review', assignee: 'Audit (D)' },
          }),
        };
      }
      if (args.includes('update')) {
        updates += 1;
        if (updates === 1) {
          throw new Error(
            '{"success":false,"error":"stale","message":"Conditional update skipped"}',
          );
        }
        return { stdout: '{"success":true}' };
      }
      throw new Error('unexpected command');
    }) as any);

    const result = await claimWorkItem('WL-AUD', 'Audit (D)', {
      status: 'completed',
      stage: 'in_review',
    });

    expect(result.success).toBe(true);
    const commands = recorded.map((a) => (a.includes('show') ? 'show' : 'update'));
    expect(commands).toEqual(['update', 'show', 'update', 'update']);

    // The release is CAS-guarded on the value OBSERVED (never a blind clear).
    const release = recorded[2];
    expect(release[release.indexOf('--assignee') + 1]).toBe('');
    expect(release[release.indexOf('--if-assignee') + 1]).toBe('Audit (D)');
    expect(release[release.indexOf('--if-status') + 1]).toBe('completed');
    expect(release[release.indexOf('--if-stage') + 1]).toBe('in_review');
    // The retried claim is the normal status-neutral empty-assignee CAS.
    const retry = recorded[3];
    expect(retry[retry.indexOf('--assignee') + 1]).toBe('Audit (D)');
    expect(retry[retry.indexOf('--if-assignee') + 1]).toBe('');
    expect(retry).not.toContain('--status');
    expect(retry).not.toContain('--stage');
  });

  it('does NOT heal a genuine non-dispatcher hold (producer Map) — reports stale', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      if (args.includes('show')) {
        return {
          stdout: JSON.stringify({
            success: true,
            workItem: { id: 'WL-AUD', status: 'completed', stage: 'in_review', assignee: 'Map' },
          }),
        };
      }
      throw new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}');
    }) as any);

    const result = await claimWorkItem('WL-AUD', 'Audit (D)', {
      status: 'completed',
      stage: 'in_review',
    });

    expect(result.success).toBe(false);
    expect(result.stale).toBe(true);
    // Only the failed claim and the read were issued — no release write.
    expect(recorded.map((a) => (a.includes('show') ? 'show' : 'update'))).toEqual([
      'update',
      'show',
    ]);
  });

  it('does NOT heal when the item left completed/in_review (state moved on)', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      if (args.includes('show')) {
        return {
          stdout: JSON.stringify({
            success: true,
            workItem: { id: 'WL-AUD', status: 'open', stage: 'plan_complete', assignee: 'Audit (D)' },
          }),
        };
      }
      throw new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}');
    }) as any);

    const result = await claimWorkItem('WL-AUD', 'Audit (D)', {
      status: 'completed',
      stage: 'in_review',
    });

    expect(result.success).toBe(false);
    expect(result.stale).toBe(true);
    expect(recorded.map((a) => (a.includes('show') ? 'show' : 'update'))).toEqual([
      'update',
      'show',
    ]);
  });

  it('fails closed (stale) when the heal release itself is refused', async () => {
    const recorded: string[][] = [];
    let updates = 0;
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      if (args.includes('show')) {
        return {
          stdout: JSON.stringify({
            success: true,
            workItem: { id: 'WL-AUD', status: 'completed', stage: 'in_review', assignee: 'Audit (D)' },
          }),
        };
      }
      updates += 1;
      throw new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}');
    }) as any);

    const result = await claimWorkItem('WL-AUD', 'Audit (D)', {
      status: 'completed',
      stage: 'in_review',
    });

    expect(result.success).toBe(false);
    expect(result.stale).toBe(true);
    // The failed claim, the read and the refused release — no blind retry.
    expect(updates).toBe(2);
  });

  it('non-audit tiers never trigger the audit self-heal on a stale claim', async () => {
    const recorded: string[][] = [];
    setExecFileAsync((async (_b: string, args: string[]) => {
      recorded.push(args);
      throw new Error('{"success":false,"error":"stale","message":"Conditional update skipped"}');
    }) as any);

    const result = await claimWorkItem('WL-IMP', 'Implement (D)', {
      status: 'open',
      stage: 'plan_complete',
    });

    expect(result.success).toBe(false);
    expect(result.stale).toBe(true);
    expect(recorded).toHaveLength(1);
  });

  it('deps.rollbackClaim clears the tier claim identity carried on the rollback expectation', async () => {
    const mockFn = vi.fn().mockResolvedValue({ stdout: '{"success":true}', stderr: '' });
    setExecFileAsync(mockFn as any);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const ok = await deps.rollbackClaim(
      'WL-AUD',
      { status: 'completed', stage: 'in_review', assignee: dispatcherClaimFor('audit') },
      '/repo',
    );

    expect(ok).toBe(true);
    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs[callArgs.indexOf('--assignee') + 1]).toBe('');
    // The CAS guard matches the claim the tier WROTE (`Audit (D)`), not the
    // legacy `dispatcher` literal — otherwise the clear is stale and the
    // claim is stranded forever.
    expect(callArgs[callArgs.indexOf('--if-assignee') + 1]).toBe('Audit (D)');
    expect(callArgs).not.toContain('--status');
    expect(callArgs).not.toContain('--stage');
  });

  it('deps.rollbackClaim falls back to the configured assignee when no claim identity is carried', async () => {
    const mockFn = vi.fn().mockResolvedValue({ stdout: '{"success":true}', stderr: '' });
    setExecFileAsync(mockFn as any);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    await deps.rollbackClaim('WL-AUD', { status: 'completed', stage: 'in_review' }, '/repo');

    const callArgs = mockFn.mock.calls[0][1] as string[];
    expect(callArgs[callArgs.indexOf('--if-assignee') + 1]).toBe(DISPATCHER_ASSIGNEE);
  });
});
