/**
 * packages/herdr/src/index.downtime-scheduled.test.ts — scheduled-prompt
 * reading/triggering and round-robin rotation wiring tests (work item
 * WL-0MVOA238A0078J2H).
 */

import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

import { createDowntimeDeps } from './index.js';
import { DISPATCHER_ASSIGNEE } from './index.claim.js';
import { reserve } from './host-dispatch-budget.js';
import type { ScheduledPrompt } from './downtime-worker.js';
import {
  SCHEDULED_PROMPTS_FILE,
  SCHEDULED_PROMPTS_STATE_FILE,
  scheduledPromptsPath,
  scheduledPromptsStatePath,
} from './scheduled-prompts.js';
import { resetExecFileAsync, resetWorklogDir, setExecFileAsync, setWorklogDir } from './fetcher.js';
import { setupHostCpuPin, makeTempDir, resetTempDirs } from './index.fixtures.js';

setupHostCpuPin();

/** Provision the ignored run-data state file the way `wl init` does. */
function seedEmptyState(cwd: string): void {
  mkdirSync(join(cwd, '.worklog'), { recursive: true });
  writeFileSync(
    scheduledPromptsStatePath(cwd),
    JSON.stringify({ version: 1, entries: {} }),
    'utf8',
  );
}

// ---------------------------------------------------------------------------
// createDowntimeDeps scheduled-prompts wiring (WL-0MSS1Q5ER007QDKX)
//
// The scheduled-prompts tier reads the project-local SCHEDULE at
// <cwd>/.worklog/scheduled-prompts.json plus the ignored RUN DATA at
// <cwd>/.worklog/scheduled-prompts.state.json through getDueScheduledPrompt
// and persists lastTriggeredAt to the state file through
// recordScheduledPromptTrigger (atomic tmp+rename). Both are fail-closed:
// absent/malformed config or malformed state ⇒ no dispatch.
// ---------------------------------------------------------------------------

describe('createDowntimeDeps getDueScheduledPrompt', () => {
  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
    resetTempDirs();
  });

  const refactor: ScheduledPrompt = {
    id: '/skill:refactor',
    prompt: '/skill:refactor',
    intervalDays: 3,
    lastTriggeredAt: null,
    // Absent in the file ⇒ parseScheduledPrompt normalizes it to the
    // scheduled-prompt default (`high`, WL-0MVIDWJ090090J3Q AC3).
    priority: 'high',
  };

  it('reads the config and returns the first due entry (null lastTriggeredAt = due)', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactor] }),
      'utf8',
    );
    seedEmptyState(cwd);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const due = await deps.getDueScheduledPrompt(cwd);

    expect(due).toEqual(refactor);
  });

  it('returns null when the state file is absent (fail-closed; the dispatch aborts before spawning)', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactor] }),
      'utf8',
    );

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();
  });

  it('returns null when the only entries are not yet due', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          {
            ...refactor,
            lastTriggeredAt: new Date(Date.now() - 86_400_000).toISOString(), // 1 day ago, due in 2
          },
        ],
      }),
      'utf8',
    );
    seedEmptyState(cwd);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();
  });

  it('returns null for an absent config (fail-closed, logged)' , async () => {
    const cwd = makeTempDir();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();
  });

  it('returns null for a malformed config (fail-closed, logged)', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), '{broken json', 'utf8');

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();
  });

  it('skips invalid entries (fail-closed) and still returns the first valid due one', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          { id: 'broken', prompt: '', intervalDays: 0, lastTriggeredAt: null },
          refactor,
        ],
      }),
      'utf8',
    );
    seedEmptyState(cwd);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toEqual(refactor);
  });

  it('migrates a legacy schedule lastTriggeredAt into the state file without touching the schedule', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    const legacy = new Date(Date.now() - 86_400_000).toISOString(); // 1 day ago → not due (3d interval)
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [{ ...refactor, lastTriggeredAt: legacy }] }),
      'utf8',
    );
    const scheduleBefore = readFileSync(scheduledPromptsPath(cwd), 'utf8');

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();

    // The tracked schedule is untouched; the legacy value was seeded into state.
    expect(readFileSync(scheduledPromptsPath(cwd), 'utf8')).toBe(scheduleBefore);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as {
      version: number;
      entries: Record<string, { lastTriggeredAt: string }>;
    };
    expect(state.version).toBe(1);
    expect(state.entries['/skill:refactor'].lastTriggeredAt).toBe(legacy);
  });

  it('fails closed when the state file is malformed', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), JSON.stringify({ entries: [refactor] }), 'utf8');
    writeFileSync(scheduledPromptsStatePath(cwd), '{broken', 'utf8');

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    expect(await deps.getDueScheduledPrompt(cwd)).toBeNull();
  });
});

describe('createDowntimeDeps recordScheduledPromptTrigger', () => {
  afterEach(() => {
    resetTempDirs();
  });

  const refactor: ScheduledPrompt = {
    id: '/skill:refactor',
    prompt: '/skill:refactor',
    intervalDays: 3,
    lastTriggeredAt: null,
  };
  const at = '2026-08-17T12:00:00.000Z';

  it('persists lastTriggeredAt atomically to the state file, leaving the tracked schedule untouched', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactor, { ...refactor, id: 'weekly', intervalDays: 7 }] }),
      'utf8',
    );
    seedEmptyState(cwd);
    const scheduleBefore = readFileSync(scheduledPromptsPath(cwd), 'utf8');

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    await expect(deps.recordScheduledPromptTrigger(cwd, '/skill:refactor', at)).resolves.toBe(true);

    // The tracked schedule file is never rewritten by the runtime persist.
    expect(readFileSync(scheduledPromptsPath(cwd), 'utf8')).toBe(scheduleBefore);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as {
      version: number;
      entries: Record<string, { lastTriggeredAt: string }>;
    };
    expect(state.entries['/skill:refactor'].lastTriggeredAt).toBe(at);
    expect(state.entries['weekly']).toBeUndefined();
    // No tmp file left behind (atomic tmp+rename).
    expect(readdirSync(join(cwd, '.worklog')).sort()).toEqual(
      [SCHEDULED_PROMPTS_FILE, SCHEDULED_PROMPTS_STATE_FILE].sort(),
    );
  });

  it('resolves false when the config is absent or malformed (fail-closed, never throws)', async () => {
    const cwd = makeTempDir();
    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    await expect(deps.recordScheduledPromptTrigger(cwd, '/skill:refactor', at)).resolves.toBe(false);

    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), '{broken', 'utf8');
    await expect(deps.recordScheduledPromptTrigger(cwd, '/skill:refactor', at)).resolves.toBe(false);
  });

  it('resolves false for an unknown entry id (fail-closed)', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), JSON.stringify({ entries: [refactor] }), 'utf8');
    seedEmptyState(cwd);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    await expect(deps.recordScheduledPromptTrigger(cwd, 'nope', at)).resolves.toBe(false);
  });

  it('resolves false when the state file is absent (fail-closed; the dispatch aborts before spawning)', async () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), JSON.stringify({ entries: [refactor] }), 'utf8');

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    await expect(deps.recordScheduledPromptTrigger(cwd, '/skill:refactor', at)).resolves.toBe(false);
  });
});

describe('createDowntimeDeps rotation wiring (WL-0MSSRED76008LGB6)', () => {
  afterEach(() => {
    resetExecFileAsync();
    resetWorklogDir();
  });

  it('getNextItem rotates within a tied-priority group via the shared cursor file', async () => {
    const cwd = makeTempDir();
    const worklogDir = join(cwd, '.worklog');
    mkdirSync(worklogDir, { recursive: true });
    // Two same-priority candidates; a pre-advanced cursor file selects the second first.
    writeFileSync(
      join(worklogDir, 'downtime-round-robin.json'),
      JSON.stringify({ high: { cursor: 1, version: 2 } }),
    );
    const mockExec = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        success: true,
        workItems: [
          { workItem: { id: 'WL-A', title: 'A', status: 'open', priority: 'high', sortIndex: 10 } },
          { workItem: { id: 'WL-B', title: 'B', status: 'open', priority: 'high', sortIndex: 20 } },
        ],
      }),
      stderr: '',
    });
    setExecFileAsync(mockExec as never);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    // Cursor 1 % 2 = 1 → selects WL-B first
    const result = await deps.getNextItem('intake_complete', cwd);
    expect(result).toEqual({
      ok: true,
      candidate: { id: 'WL-B', title: 'B', stage: 'intake_complete', status: 'open', sortIndex: 20, priority: 'high' },
    });
  });

  it('getNextItem persists the cursor advance so a second call rotates to the next tied item', async () => {
    const cwd = makeTempDir();
    const worklogDir = join(cwd, '.worklog');
    mkdirSync(worklogDir, { recursive: true });
    const mockExec = vi.fn().mockResolvedValue({
      stdout: JSON.stringify({
        success: true,
        workItems: [
          { workItem: { id: 'WL-A', title: 'A', status: 'open', priority: 'high', sortIndex: 10 } },
          { workItem: { id: 'WL-B', title: 'B', status: 'open', priority: 'high', sortIndex: 20 } },
        ],
      }),
      stderr: '',
    });
    setExecFileAsync(mockExec as never);

    const deps = createDowntimeDeps('/path/to/send-to-pi.sh', DISPATCHER_ASSIGNEE);
    const first = await deps.getNextItem('intake_complete', cwd);
    expect(first.ok && first.candidate?.id).toBe('WL-A'); // cursor 0 % 2 = 0

    const second = await deps.getNextItem('intake_complete', cwd);
    expect(second.ok && second.candidate?.id).toBe('WL-B'); // cursor advanced → 1 % 2 = 1
  });
});
