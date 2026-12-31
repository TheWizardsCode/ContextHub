/**
 * Unit tests for scheduled-prompts.ts — project-local scheduled-prompts
 * config for the downtime dispatcher (WL-0MSS1Q5ER007QDKX).
 *
 * Covers the AC8 matrix for the scheduled-prompts tier: config
 * parse/defaults, due-check arithmetic (null lastTriggeredAt, boundary,
 * not-yet-due), absent/malformed-config fail-closed, invalid-entry
 * skipping, config-order selection, and the atomic tmp+rename persist
 * (updateScheduledPromptLastTriggered).
 *
 * Also covers the per-entry `priority` field (WL-0MVIDWJ090090J3Q AC3): the
 * accepted alphabet, the `high` default for an absent value, the fail-closed
 * rejection of an invalid value, and priority round-tripping through the
 * atomic persist.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  mkdirSync,
  writeFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  mkdtempSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  DAY_MS,
  SCHEDULED_PROMPTS_FILE,
  SCHEDULED_PROMPTS_STATE_FILE,
  SCHEDULED_PROMPTS_STATE_VERSION,
  SCHEDULED_PROMPT_DEFAULT_PRIORITY,
  SCHEDULED_PROMPT_PRIORITIES,
  isValidScheduledPromptPriority,
  resolveScheduledPromptPriority,
  scheduledPromptsPath,
  scheduledPromptsStatePath,
  parseScheduledPrompt,
  isValidScheduledPrompt,
  isDueScheduledPrompt,
  getDueScheduledPrompt,
  loadScheduledPrompts,
  loadScheduledPromptsState,
  saveScheduledPrompts,
  saveScheduledPromptState,
  migrateScheduledPromptState,
  updateScheduledPromptLastTriggered,
  type ScheduledPrompt,
  type ScheduledPromptsState,
} from './scheduled-prompts.js';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'scheduled-prompts-test-'));
  tempDirs.push(dir);
  return dir;
}

/** Provision the ignored run-data state file the way `wl init` does. */
function writeEmptyState(cwd: string): void {
  mkdirSync(join(cwd, '.worklog'), { recursive: true });
  writeFileSync(
    scheduledPromptsStatePath(cwd),
    JSON.stringify({ version: SCHEDULED_PROMPTS_STATE_VERSION, entries: {} }),
    'utf8',
  );
}

const refactorPrompt: ScheduledPrompt = {
  id: '/skill:refactor',
  prompt: '/skill:refactor',
  intervalDays: 3,
  lastTriggeredAt: null,
  priority: 'high',
};

describe('scheduledPromptsPath', () => {
  it('resolves the config file inside <cwd>/.worklog', () => {
    expect(scheduledPromptsPath('/repo')).toBe(
      join('/repo', '.worklog', SCHEDULED_PROMPTS_FILE),
    );
  });

  it('resolves the run-data state file beside the schedule', () => {
    expect(scheduledPromptsStatePath('/repo')).toBe(
      join('/repo', '.worklog', SCHEDULED_PROMPTS_STATE_FILE),
    );
  });
});

// ── Parsing (AC7: invalid entries are rejected fail-closed) ──────────

describe('parseScheduledPrompt', () => {
  it('accepts a well-formed entry', () => {
    expect(parseScheduledPrompt(refactorPrompt)).toEqual(refactorPrompt);
  });

  it('rejects a missing/empty id', () => {
    expect(parseScheduledPrompt({ ...refactorPrompt, id: '' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, id: 42 })).toBeNull();
  });

  it('rejects a missing or empty prompt text', () => {
    expect(parseScheduledPrompt({ ...refactorPrompt, prompt: '' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, prompt: '   ' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, prompt: 7 })).toBeNull();
  });

  it('rejects missing/non-finite/zero/negative intervalDays', () => {
    expect(parseScheduledPrompt({ ...refactorPrompt, intervalDays: undefined })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, intervalDays: Number.NaN })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, intervalDays: 0 })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, intervalDays: -3 })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, intervalDays: '3' })).toBeNull();
  });

  it('accepts a missing lastTriggeredAt and normalizes it to null (treated as due, AC7)', () => {
    const { lastTriggeredAt: _omit, ...rest } = refactorPrompt;
    const parsed = parseScheduledPrompt(rest);
    expect(parsed).toEqual({ ...refactorPrompt, lastTriggeredAt: null });
  });

  it('rejects a non-string or unparseable lastTriggeredAt (fail-closed)', () => {
    expect(parseScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: 123 })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: 'not-a-date' })).toBeNull();
  });

  it('rejects non-object entries', () => {
    expect(parseScheduledPrompt(null)).toBeNull();
    expect(parseScheduledPrompt('refactor')).toBeNull();
    expect(parseScheduledPrompt(42)).toBeNull();
  });
});

// ── Due-check arithmetic (AC3: due iff null or now - last >= intervalDays) ──

describe('isDueScheduledPrompt', () => {
  const now = Date.parse('2026-08-17T00:00:00.000Z');

  it('null lastTriggeredAt means never run → due', () => {
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: null }, now)).toBe(true);
  });

  it('is exactly due when now - last == intervalDays (boundary, >=)', () => {
    const last = new Date(now - 3 * DAY_MS).toISOString();
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: last }, now)).toBe(true);
  });

  it('is not yet due one ms before the boundary', () => {
    const last = new Date(now - 3 * DAY_MS + 1).toISOString();
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: last }, now)).toBe(false);
  });

  it('is due once past the interval', () => {
    const last = new Date(now - 10 * DAY_MS).toISOString();
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: last }, now)).toBe(true);
  });

  it('a lastTriggeredAt in the future (clock skew) is not due', () => {
    const last = new Date(now + DAY_MS).toISOString();
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: last }, now)).toBe(false);
  });

  it('applies the entry-specific intervalDays', () => {
    const weekly = { ...refactorPrompt, id: 'weekly', intervalDays: 7 };
    const last = new Date(now - 3 * DAY_MS).toISOString();
    // 3 days elapsed; due for the 3-day entry, NOT for the weekly entry.
    expect(isDueScheduledPrompt({ ...refactorPrompt, lastTriggeredAt: last }, now)).toBe(true);
    expect(isDueScheduledPrompt({ ...weekly, lastTriggeredAt: last }, now)).toBe(false);
  });
});

// ── Selection (AC6/AC7: first due entry in config order) ─────────────

describe('getDueScheduledPrompt', () => {
  const now = Date.parse('2026-08-17T00:00:00.000Z');
  const due = { ...refactorPrompt, lastTriggeredAt: null };
  const notDue = {
    ...refactorPrompt,
    id: 'not-yet',
    lastTriggeredAt: new Date(now - DAY_MS).toISOString(), // due in 2 days
  };

  it('returns null when no entry is due', () => {
    expect(getDueScheduledPrompt([notDue], now)).toBeNull();
    expect(getDueScheduledPrompt([], now)).toBeNull();
  });

  it('returns the FIRST due entry in config order when several are due', () => {
    const first = { ...due, id: 'first' };
    const second = { ...due, id: 'second' };
    expect(getDueScheduledPrompt([first, second], now)?.id).toBe('first');
    // Unconfigured order is preserved — the input order is authoritative.
    expect(getDueScheduledPrompt([second, first], now)?.id).toBe('second');
  });

  it('skips non-due entries before the first due one', () => {
    expect(getDueScheduledPrompt([notDue, due], now)?.id).toBe('/skill:refactor');
  });
});

// ── Load (AC2: absent ⇒ empty set + notice; malformed ⇒ empty set + error) ──

describe('loadScheduledPrompts', () => {
  let cwd: string;
  const logs: string[] = [];
  const collectLog = (msg: string) => logs.push(msg);

  beforeEach(() => {
    cwd = makeTempDir();
    logs.length = 0;
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    }
    tempDirs.length = 0;
  });

  it('treats an absent config as an empty set (fail-closed) with NO log output', () => {
    // Absence is the expected/provisioned state — the loader is silent here
    // (WL-0MTF5UAJ4000LLZ9); only malformed/unreadable configs log.
    const result = loadScheduledPrompts(cwd, collectLog);
    expect(result.entries).toEqual([]);
    expect(result.absent).toBe(true);
    expect(result.malformed).toBe(false);
    expect(logs).toEqual([]);
  });

  it('treats malformed JSON as an empty set (fail-closed) and logs an error', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), '{not json', 'utf8');
    const result = loadScheduledPrompts(cwd, collectLog);
    expect(result.entries).toEqual([]);
    expect(result.absent).toBe(false);
    expect(result.malformed).toBe(true);
    expect(logs.join('\n')).toContain('fail-closed');
  });

  it('treats a config without an entries list as malformed (fail-closed)', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), JSON.stringify({ version: 1 }), 'utf8');
    const result = loadScheduledPrompts(cwd, collectLog);
    expect(result.entries).toEqual([]);
    expect(result.malformed).toBe(true);
  });

  it('parses a valid config, skipping invalid entries with a warning (AC7)', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          refactorPrompt,
          { id: 'broken', prompt: '', intervalDays: 0, lastTriggeredAt: null },
          { id: 'weekly', prompt: '/skill:refactor', intervalDays: 7, lastTriggeredAt: null },
        ],
      }),
      'utf8',
    );
    writeEmptyState(cwd);
    const result = loadScheduledPrompts(cwd, collectLog);
    expect(result.absent).toBe(false);
    expect(result.malformed).toBe(false);
    expect(result.entries.map((e) => e.id)).toEqual(['/skill:refactor', 'weekly']);
    expect(logs.join('\n')).toContain('invalid entry');
  });

  it('loads a config written by saveScheduledPrompts', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    writeEmptyState(cwd);
    const result = loadScheduledPrompts(cwd, collectLog);
    expect(result.entries).toEqual([refactorPrompt]);
  });
});

// ── Atomic persist (AC4: tmp+rename; failures fail closed) ───────────

describe('saveScheduledPrompts', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = makeTempDir();
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    }
    tempDirs.length = 0;
  });

  it('creates the .worklog directory and writes the config JSON (schedule only, no run data)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    const file = scheduledPromptsPath(cwd);
    expect(existsSync(file)).toBe(true);
    const parsed = JSON.parse(readFileSync(file, 'utf8')) as { entries: Record<string, unknown>[] };
    // The tracked schedule never carries lastTriggeredAt (run data lives in the state file).
    expect(parsed.entries).toEqual([
      {
        id: '/skill:refactor',
        prompt: '/skill:refactor',
        intervalDays: 3,
        priority: 'high',
      },
    ]);
    expect(parsed.entries[0]).not.toHaveProperty('lastTriggeredAt');
  });

  it('leaves no tmp file behind after a successful write (atomic tmp+rename)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    const dirEntries = readdirSync(join(cwd, '.worklog'));
    expect(dirEntries).toEqual([SCHEDULED_PROMPTS_FILE]);
  });

  it('overwrites an existing file atomically (create-if-absent is the CLI contract, not the save contract)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    await saveScheduledPrompts(cwd, {
      entries: [{ ...refactorPrompt, id: 'weekly', intervalDays: 7 }],
    });
    const parsed = JSON.parse(readFileSync(scheduledPromptsPath(cwd), 'utf8')) as { entries: ScheduledPrompt[] };
    expect(parsed.entries.map((e) => e.id)).toEqual(['weekly']);
  });
});

describe('updateScheduledPromptLastTriggered', () => {
  let cwd: string;
  const at = '2026-08-17T12:00:00.000Z';

  /** Provision the ignored run-data state file the way `wl init` does. */
  async function seedEmptyState(): Promise<void> {
    await saveScheduledPromptState(cwd, { version: SCHEDULED_PROMPTS_STATE_VERSION, entries: {} });
  }

  beforeEach(() => {
    cwd = makeTempDir();
  });

  afterEach(() => {
    for (const dir of tempDirs) {
      try { rmSync(dir, { recursive: true }); } catch { /* ignore */ }
    }
    tempDirs.length = 0;
  });

  it('writes lastTriggeredAt to the state file, preserving other entries and the schedule bytes', async () => {
    const weekly = { ...refactorPrompt, id: 'weekly', intervalDays: 7 };
    await saveScheduledPrompts(cwd, { entries: [weekly, refactorPrompt] });
    await seedEmptyState();
    const scheduleBefore = readFileSync(scheduledPromptsPath(cwd), 'utf8');

    const ok = await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at);
    expect(ok).toBe(true);

    // The tracked schedule is NEVER written by the runtime persist.
    expect(readFileSync(scheduledPromptsPath(cwd), 'utf8')).toBe(scheduleBefore);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state.version).toBe(SCHEDULED_PROMPTS_STATE_VERSION);
    expect(state.entries['/skill:refactor']).toEqual({ lastTriggeredAt: at });
    expect(state.entries['weekly']).toBeUndefined();

    // A second persist preserves the first entry.
    const at2 = '2026-08-18T12:00:00.000Z';
    expect(await updateScheduledPromptLastTriggered(cwd, 'weekly', at2)).toBe(true);
    const state2 = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state2.entries).toEqual({
      '/skill:refactor': { lastTriggeredAt: at },
      weekly: { lastTriggeredAt: at2 },
    });
  });

  it('leaves no tmp file behind in the state write (atomic tmp+rename)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    await seedEmptyState();
    expect(await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at)).toBe(true);
    const names = readdirSync(join(cwd, '.worklog')).sort();
    expect(names).toEqual([SCHEDULED_PROMPTS_FILE, SCHEDULED_PROMPTS_STATE_FILE].sort());
  });

  it('leaves the schedule file (and its unknown top-level fields) untouched on persist', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ version: 2, entries: [refactorPrompt] }),
      'utf8',
    );
    await seedEmptyState();
    const before = readFileSync(scheduledPromptsPath(cwd), 'utf8');
    await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at);
    expect(readFileSync(scheduledPromptsPath(cwd), 'utf8')).toBe(before);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state.entries['/skill:refactor'].lastTriggeredAt).toBe(at);
  });

  it('returns false when the entry id is unknown (fail-closed)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    expect(await updateScheduledPromptLastTriggered(cwd, 'nope', at)).toBe(false);
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(false);
  });

  it('returns false when the schedule config is absent or malformed (fail-closed, never throws)', async () => {
    expect(await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at)).toBe(false);
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(scheduledPromptsPath(cwd), '{broken', 'utf8');
    expect(await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at)).toBe(false);
  });

  it('returns false when the state file is malformed (fail-closed, never throws)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    writeFileSync(scheduledPromptsStatePath(cwd), '{broken', 'utf8');
    expect(await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at)).toBe(false);
    // The malformed state file is left untouched for operator inspection.
    expect(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')).toBe('{broken');
  });

  it('returns false when the state file is absent (fail-closed — a missing state file never dispatches)', async () => {
    await saveScheduledPrompts(cwd, { entries: [refactorPrompt] });
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(false);
    expect(await updateScheduledPromptLastTriggered(cwd, '/skill:refactor', at)).toBe(false);
    // Fail-closed: no state file is created behind the missing-state failure.
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(false);
  });

  it('returns false when the target entry is not an object (fail-closed)', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: ['refactor'] }),
      'utf8',
    );
    expect(await updateScheduledPromptLastTriggered(cwd, 'refactor', at)).toBe(false);
  });
});

// ── isValidScheduledPrompt is the parse predicate ─────────────────────

describe('isValidScheduledPrompt', () => {
  it('mirrors parseScheduledPrompt', () => {
    expect(isValidScheduledPrompt(refactorPrompt)).toBe(true);
    expect(isValidScheduledPrompt({ ...refactorPrompt, prompt: '' })).toBe(false);
    expect(isValidScheduledPrompt({ ...refactorPrompt, intervalDays: -1 })).toBe(false);
  });
});
// ── time field (WL-0MTMN7W63001FCQR) ───────────────────────────────────

import { isValidTimeHHMM, isAtOrAfterScheduledTime } from './scheduled-prompts.js';

describe('isValidTimeHHMM', () => {
  it('accepts valid HH:MM values', () => {
    expect(isValidTimeHHMM('00:00')).toBe(true);
    expect(isValidTimeHHMM('06:05')).toBe(true);
    expect(isValidTimeHHMM('23:59')).toBe(true);
    expect(isValidTimeHHMM('09:09')).toBe(true);
  });
  it('rejects invalid HH:MM values', () => {
    expect(isValidTimeHHMM('24:00')).toBe(false);
    expect(isValidTimeHHMM('6:05')).toBe(false);  // no leading zero
    expect(isValidTimeHHMM('06:5')).toBe(false);
    expect(isValidTimeHHMM('06:05:00')).toBe(false);
    expect(isValidTimeHHMM('')).toBe(false);
    expect(isValidTimeHHMM('ab:cd')).toBe(false);
    expect(isValidTimeHHMM(' 06:05')).toBe(false);
  });
});

describe('parseScheduledPrompt with time', () => {
  it('accepts a valid time field', () => {
    const parsed = parseScheduledPrompt({ ...refactorPrompt, time: '06:05' });
    expect(parsed).not.toBeNull();
    expect(parsed!.time).toBe('06:05');
  });
  it('omits time when absent (backward-compatible)', () => {
    const parsed = parseScheduledPrompt(refactorPrompt);
    expect(parsed).not.toBeNull();
    expect(parsed!.time).toBeUndefined();
  });
  it('rejects an entry with an invalid time (fail-closed)', () => {
    expect(parseScheduledPrompt({ ...refactorPrompt, time: '24:00' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, time: '6:05' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, time: '' })).toBeNull();
    expect(parseScheduledPrompt({ ...refactorPrompt, time: 605 })).toBeNull();
  });
  it('loadScheduledPrompts skips entries with invalid time', async () => {
    const cwd = makeTempDir();
    const { mkdirSync: mk, writeFileSync: wf } = await import('node:fs');
    const { scheduledPromptsPath: spp } = await import('./scheduled-prompts.js');
    mk(join(cwd, '.worklog'), { recursive: true });
    const logs: string[] = [];
    wf(
      spp(cwd),
      JSON.stringify({ entries: [{ ...refactorPrompt, time: 'bad' }, refactorPrompt] }),
      'utf8',
    );
    wf(
      scheduledPromptsStatePath(cwd),
      JSON.stringify({ version: SCHEDULED_PROMPTS_STATE_VERSION, entries: {} }),
      'utf8',
    );
    const result = loadScheduledPrompts(cwd, (m) => logs.push(m));
    expect(result.entries.map((e) => e.id)).toEqual(['/skill:refactor']);
    expect(logs.join('\n')).toContain('invalid entry');
    const { rmSync: rm } = await import('node:fs');
    try { rm(cwd, { recursive: true }); } catch {}
  });
});

describe('isAtOrAfterScheduledTime', () => {
  it('returns true when time is absent (backward-compatible)', () => {
    const now = new Date(2026, 8, 4, 0, 0).getTime();
    expect(isAtOrAfterScheduledTime(refactorPrompt, now)).toBe(true);
  });
  it('returns false before the scheduled time, true at and after', () => {
    const e: ScheduledPrompt = { ...refactorPrompt, time: '06:05' };
    expect(isAtOrAfterScheduledTime(e, new Date(2026, 8, 4, 6, 4, 59, 999).getTime())).toBe(false);
    expect(isAtOrAfterScheduledTime(e, new Date(2026, 8, 4, 6, 5, 0).getTime())).toBe(true);
    expect(isAtOrAfterScheduledTime(e, new Date(2026, 8, 4, 12, 0).getTime())).toBe(true);
  });
  it('returns false for an invalid time (fail-closed)', () => {
    const e = { ...refactorPrompt, time: 'bad' } as ScheduledPrompt;
    expect(isAtOrAfterScheduledTime(e, Date.now())).toBe(false);
  });
});

describe('isDueScheduledPrompt with time (WL-0MTMN7W63001FCQR AC2/AC3)', () => {
  const dailyAt0605: ScheduledPrompt = {
    id: '/skill:standup', prompt: '/skill:standup', intervalDays: 1, lastTriggeredAt: null, time: '06:05',
  };

  it('null lastTriggeredAt: due only at/after time (not before)', () => {
    expect(isDueScheduledPrompt(dailyAt0605, new Date(2026, 8, 4, 5, 59).getTime())).toBe(false);
    expect(isDueScheduledPrompt(dailyAt0605, new Date(2026, 8, 4, 6, 5).getTime())).toBe(true);
    expect(isDueScheduledPrompt(dailyAt0605, new Date(2026, 8, 4, 7, 0).getTime())).toBe(true);
  });

  it('not due again the same calendar day after dispatch', () => {
    const dispatched: ScheduledPrompt = {
      ...dailyAt0605, lastTriggeredAt: new Date(2026, 8, 4, 7, 0).toISOString(),
    };
    expect(isDueScheduledPrompt(dispatched, new Date(2026, 8, 4, 8, 0).getTime())).toBe(false);
    expect(isDueScheduledPrompt(dispatched, new Date(2026, 8, 4, 23, 59).getTime())).toBe(false);
  });

  it('due the next calendar day at/after time even if dispatched late the prior day (no drift)', () => {
    const dispatchedLate: ScheduledPrompt = {
      ...dailyAt0605, lastTriggeredAt: new Date(2026, 8, 4, 8, 0).toISOString(),
    };
    // Same day before midnight: not due (interval gate: 0 days elapsed)
    expect(isDueScheduledPrompt(dispatchedLate, new Date(2026, 8, 4, 23, 59).getTime())).toBe(false);
    // Next day before time: not due (after-time gate)
    expect(isDueScheduledPrompt(dispatchedLate, new Date(2026, 8, 5, 6, 0).getTime())).toBe(false);
    // Next day at time: due even though only ~22h elapsed — calendar day gate, not 24h
    expect(isDueScheduledPrompt(dispatchedLate, new Date(2026, 8, 5, 6, 5).getTime())).toBe(true);
    expect(isDueScheduledPrompt(dispatchedLate, new Date(2026, 8, 5, 8, 0).getTime())).toBe(true);
  });

  it('intervalDays > 1 with time: every N calendar days after time', () => {
    const every3: ScheduledPrompt = {
      id: 'every3', prompt: '/skill:refactor', intervalDays: 3, lastTriggeredAt: new Date(2026, 8, 1, 8, 0).toISOString(), time: '06:05',
    };
    expect(isDueScheduledPrompt(every3, new Date(2026, 8, 3, 6, 5).getTime())).toBe(false); // 2 days
    expect(isDueScheduledPrompt(every3, new Date(2026, 8, 4, 6, 4).getTime())).toBe(false); // 3 days but before time
    expect(isDueScheduledPrompt(every3, new Date(2026, 8, 4, 6, 5).getTime())).toBe(true);  // 3 days + after time
  });

  it('without time: existing 24h interval semantics are unchanged (backward-compatible)', () => {
    const noTime: ScheduledPrompt = { ...refactorPrompt, lastTriggeredAt: new Date(2026, 8, 1, 12, 0).toISOString() };
    expect(isDueScheduledPrompt(noTime, new Date(2026, 8, 4, 12, 0).getTime() - 1)).toBe(false);
    expect(isDueScheduledPrompt(noTime, new Date(2026, 8, 4, 12, 0).getTime())).toBe(true);
  });

  it('getDueScheduledPrompt respects time: skips not-yet-time entries, returns first due in order', () => {
    const early: ScheduledPrompt = { ...dailyAt0605, id: 'early', lastTriggeredAt: null };
    const laterReady: ScheduledPrompt = { ...refactorPrompt, id: 'later' }; // no time, interval due
    // Before 06:05: early is not due, later is due → later wins
    expect(getDueScheduledPrompt([early, laterReady], new Date(2026, 8, 4, 5, 0).getTime())?.id).toBe('later');
    // At 07:00: both due → first in order wins
    expect(getDueScheduledPrompt([early, laterReady], new Date(2026, 8, 4, 7, 0).getTime())?.id).toBe('early');
  });

  it('invalid time entry is never due', () => {
    const bad = { ...refactorPrompt, time: 'bad' } as ScheduledPrompt;
    expect(isDueScheduledPrompt(bad, Date.now())).toBe(false);
    expect(isAtOrAfterScheduledTime(bad, Date.now())).toBe(false);
  });
});

// ── priority field (WL-0MVIDWJ090090J3Q AC3) ───────────────────────────

describe('scheduled-prompt priority', () => {
  it('defaults an absent priority to high (maintenance routines are not polite)', () => {
    expect(SCHEDULED_PROMPT_DEFAULT_PRIORITY).toBe('high');
    const { priority: _omit, ...legacy } = refactorPrompt;
    const parsed = parseScheduledPrompt(legacy);
    expect(parsed).not.toBeNull();
    expect(parsed!.priority).toBe('high');
  });

  it('accepts every documented priority value and preserves it', () => {
    expect(SCHEDULED_PROMPT_PRIORITIES).toEqual(['low', 'medium', 'high', 'critical']);
    for (const priority of SCHEDULED_PROMPT_PRIORITIES) {
      const parsed = parseScheduledPrompt({ ...refactorPrompt, priority });
      expect(parsed).not.toBeNull();
      expect(parsed!.priority).toBe(priority);
    }
  });

  it('rejects an invalid priority (fail-closed: the whole entry is skipped)', () => {
    for (const priority of ['urgent', 'HIGH', '', 3, null, true]) {
      expect(parseScheduledPrompt({ ...refactorPrompt, priority })).toBeNull();
    }
  });

  it('loadScheduledPrompts skips an entry with an invalid priority and keeps the valid ones', () => {
    const cwd = makeTempDir();
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    const logs: string[] = [];
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          { ...refactorPrompt, id: 'bad', priority: 'urgent' },
          { ...refactorPrompt, id: 'quiet', priority: 'low' },
        ],
      }),
      'utf8',
    );
    writeEmptyState(cwd);

    const result = loadScheduledPrompts(cwd, (message) => logs.push(message));

    expect(result.entries.map((entry) => entry.id)).toEqual(['quiet']);
    expect(result.entries[0].priority).toBe('low');
    expect(logs.join('\n')).toContain('invalid entry');
  });

  it('isValidScheduledPromptPriority mirrors the accepted alphabet', () => {
    expect(isValidScheduledPromptPriority('high')).toBe(true);
    expect(isValidScheduledPromptPriority('critical')).toBe(true);
    expect(isValidScheduledPromptPriority('urgent')).toBe(false);
    expect(isValidScheduledPromptPriority(undefined)).toBe(false);
  });

  it('resolveScheduledPromptPriority falls back to high for a directly-constructed entry', () => {
    expect(resolveScheduledPromptPriority({ priority: 'medium' })).toBe('medium');
    expect(resolveScheduledPromptPriority({})).toBe('high');
    expect(resolveScheduledPromptPriority({ priority: 'urgent' as never })).toBe('high');
  });

  it('preserves the priority verbatim across a lastTriggeredAt persist', async () => {
    const cwd = makeTempDir();
    await saveScheduledPrompts(cwd, {
      entries: [refactorPrompt, { ...refactorPrompt, id: 'quiet', priority: 'low' }],
    });
    writeEmptyState(cwd);

    const ok = await updateScheduledPromptLastTriggered(
      cwd,
      '/skill:refactor',
      '2026-11-05T07:00:00.000Z',
    );

    expect(ok).toBe(true);
    const parsed = JSON.parse(readFileSync(scheduledPromptsPath(cwd), 'utf8')) as {
      entries: ScheduledPrompt[];
    };
    expect(parsed.entries.map((entry) => entry.priority)).toEqual(['high', 'low']);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state.entries['/skill:refactor'].lastTriggeredAt).toBe('2026-11-05T07:00:00.000Z');
  });
});

// ── Schedule/run-data split (WL-0MYA3QORU00430W0) ─────────────────────

describe('run-data state store', () => {
  let cwd: string;

  beforeEach(() => {
    cwd = makeTempDir();
  });

  it('reports an absent state file as absent with an empty state (the loader then fails closed)', () => {
    const logs: string[] = [];
    const result = loadScheduledPromptsState(cwd, (m) => logs.push(m));
    expect(result.absent).toBe(true);
    expect(result.malformed).toBe(false);
    expect(result.state).toEqual({ version: 1, entries: {} });
    expect(logs).toEqual([]);
  });

  it('round-trips a state file through saveScheduledPromptState', async () => {
    const state: ScheduledPromptsState = {
      version: 1,
      entries: {
        '/skill:test': { lastTriggeredAt: '2026-12-30T07:00:00.000Z' },
        '/skill:refactor': { lastTriggeredAt: '2026-12-29T09:00:00.000Z' },
      },
    };
    await saveScheduledPromptState(cwd, state);
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(true);
    const loaded = loadScheduledPromptsState(cwd, () => {});
    expect(loaded.absent).toBe(false);
    expect(loaded.malformed).toBe(false);
    expect(loaded.state).toEqual(state);
    // Atomic tmp+rename leaves only the final state file behind.
    expect(readdirSync(join(cwd, '.worklog'))).toEqual([SCHEDULED_PROMPTS_STATE_FILE]);
  });

  it('fails closed on malformed JSON, wrong shape or invalid timestamps', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    const cases = [
      '{not json',
      JSON.stringify({ version: 2, entries: {} }),
      JSON.stringify({ version: 1, entries: [] }),
      JSON.stringify({ version: 1, entries: { a: { lastTriggeredAt: 'nope' } } }),
      JSON.stringify({ version: 1, entries: { a: 'not-an-object' } }),
    ];
    for (const raw of cases) {
      writeFileSync(scheduledPromptsStatePath(cwd), raw, 'utf8');
      const logs: string[] = [];
      const result = loadScheduledPromptsState(cwd, (m) => logs.push(m));
      expect(result.malformed).toBe(true);
      expect(result.state.entries).toEqual({});
      expect(logs.join('\n')).toContain('fail-closed');
    }
  });
});

describe('loadScheduledPrompts with run data', () => {
  let cwd: string;
  const at = '2026-12-30T07:00:00.000Z';

  beforeEach(() => {
    cwd = makeTempDir();
  });

  it('resolves lastTriggeredAt from the state file (precedence over legacy schedule value)', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    // Legacy schedule file still carries an old lastTriggeredAt.
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          { ...refactorPrompt, lastTriggeredAt: '2026-01-01T00:00:00.000Z' },
          refactorPrompt,
        ],
      }),
      'utf8',
    );
    await saveScheduledPromptState(cwd, {
      version: 1,
      entries: { '/skill:refactor': { lastTriggeredAt: at } },
    });

    const result = loadScheduledPrompts(cwd, () => {});
    expect(result.malformed).toBe(false);
    expect(result.entries).toHaveLength(2);
    expect(result.entries.map((e) => e.lastTriggeredAt)).toEqual([at, at]);
  });

  it('falls back to a legacy schedule lastTriggeredAt when that id is absent from the state file', () => {
    const legacy = '2026-11-01T08:00:00.000Z';
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [{ ...refactorPrompt, lastTriggeredAt: legacy }] }),
      'utf8',
    );
    writeFileSync(
      scheduledPromptsStatePath(cwd),
      JSON.stringify({ version: 1, entries: {} }),
      'utf8',
    );
    const result = loadScheduledPrompts(cwd, () => {});
    expect(result.entries[0].lastTriggeredAt).toBe(legacy);
  });

  it('treats an entry missing from both state and legacy schedule as never run (due)', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactorPrompt] }),
      'utf8',
    );
    writeFileSync(
      scheduledPromptsStatePath(cwd),
      JSON.stringify({ version: 1, entries: {} }),
      'utf8',
    );
    const result = loadScheduledPrompts(cwd, () => {});
    expect(result.entries[0].lastTriggeredAt).toBeNull();
  });

  it('fails closed (no entries) when the state file is absent', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactorPrompt] }),
      'utf8',
    );
    const logs: string[] = [];
    const result = loadScheduledPrompts(cwd, (m) => logs.push(m));
    expect(result.entries).toEqual([]);
    expect(result.stateAbsent).toBe(true);
    expect(result.stateMalformed).toBeUndefined();
    expect(logs.join('\n')).toContain('fail-closed');
  });

  it('fails closed (no entries) when the state file is malformed', () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactorPrompt] }),
      'utf8',
    );
    writeFileSync(scheduledPromptsStatePath(cwd), '{broken', 'utf8');
    const logs: string[] = [];
    const result = loadScheduledPrompts(cwd, (m) => logs.push(m));
    expect(result.entries).toEqual([]);
    expect(result.malformed).toBe(true);
    expect(result.stateMalformed).toBe(true);
    expect(logs.join('\n')).toContain('fail-closed');
  });
});

describe('migrateScheduledPromptState (first-run migration)', () => {
  let cwd: string;
  const legacy = '2026-12-20T07:00:00.000Z';
  const now = Date.parse('2026-12-30T07:00:00.000Z');

  beforeEach(() => {
    cwd = makeTempDir();
  });

  it('seeds state from legacy schedule values without rewriting the tracked schedule file', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({
        entries: [
          { ...refactorPrompt, lastTriggeredAt: legacy },
          { ...refactorPrompt, id: 'never-run' }, // no legacy lastTriggeredAt
        ],
      }),
      'utf8',
    );
    const scheduleBefore = readFileSync(scheduledPromptsPath(cwd), 'utf8');

    const result = await migrateScheduledPromptState(cwd, () => {});
    expect(result).toEqual({ seeded: 1, ok: true });

    // The tracked schedule file is byte-identical after migration.
    expect(readFileSync(scheduledPromptsPath(cwd), 'utf8')).toBe(scheduleBefore);
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state).toEqual({
      version: 1,
      entries: { '/skill:refactor': { lastTriggeredAt: legacy } },
    });

    // Honoured for the due check: interval 3d, last triggered 10 days ago → due.
    const loaded = loadScheduledPrompts(cwd, () => {});
    expect(loaded.entries[0].lastTriggeredAt).toBe(legacy);
    expect(isDueScheduledPrompt(loaded.entries[0], now)).toBe(true);

    // A recent legacy value keeps the entry NOT due.
    writeFileSync(scheduledPromptsStatePath(cwd), JSON.stringify({
      version: 1,
      entries: { '/skill:refactor': { lastTriggeredAt: '2026-12-29T07:00:00.000Z' } },
    }), 'utf8');
    const recent = loadScheduledPrompts(cwd, () => {});
    expect(isDueScheduledPrompt(recent.entries[0], now)).toBe(false);
  });

  it('is idempotent: a second migration seeds nothing and does not rewrite state', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [{ ...refactorPrompt, lastTriggeredAt: legacy }] }),
      'utf8',
    );
    expect(await migrateScheduledPromptState(cwd, () => {})).toEqual({ seeded: 1, ok: true });
    const stateBefore = readFileSync(scheduledPromptsStatePath(cwd), 'utf8');
    expect(await migrateScheduledPromptState(cwd, () => {})).toEqual({ seeded: 0, ok: true });
    expect(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')).toBe(stateBefore);
  });

  it('keeps an existing state entry instead of overwriting it with the legacy value', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [{ ...refactorPrompt, lastTriggeredAt: legacy }] }),
      'utf8',
    );
    const fresh = '2026-12-29T23:00:00.000Z';
    await saveScheduledPromptState(cwd, {
      version: 1,
      entries: { '/skill:refactor': { lastTriggeredAt: fresh } },
    });
    expect(await migrateScheduledPromptState(cwd, () => {})).toEqual({ seeded: 0, ok: true });
    const state = JSON.parse(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')) as ScheduledPromptsState;
    expect(state.entries['/skill:refactor'].lastTriggeredAt).toBe(fresh);
  });

  it('fails closed on a malformed state file without touching it', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [{ ...refactorPrompt, lastTriggeredAt: legacy }] }),
      'utf8',
    );
    writeFileSync(scheduledPromptsStatePath(cwd), '{broken', 'utf8');
    const logs: string[] = [];
    const result = await migrateScheduledPromptState(cwd, (m) => logs.push(m));
    expect(result.ok).toBe(false);
    expect(result.seeded).toBe(0);
    expect(readFileSync(scheduledPromptsStatePath(cwd), 'utf8')).toBe('{broken');
    expect(logs.join('\n')).toContain('fail-closed');
  });

  it('is a no-op when the schedule is absent', async () => {
    expect(await migrateScheduledPromptState(cwd, () => {})).toEqual({ seeded: 0, ok: true });
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(false);
  });

  it('writes nothing when the state is absent and no legacy value needs seeding (missing state stays fail-closed)', async () => {
    mkdirSync(join(cwd, '.worklog'), { recursive: true });
    writeFileSync(
      scheduledPromptsPath(cwd),
      JSON.stringify({ entries: [refactorPrompt] }),
      'utf8',
    );
    expect(await migrateScheduledPromptState(cwd, () => {})).toEqual({ seeded: 0, ok: true });
    expect(existsSync(scheduledPromptsStatePath(cwd))).toBe(false);
    // The loader therefore fails closed: no dispatch from unprovisioned run data.
    expect(loadScheduledPrompts(cwd, () => {}).entries).toEqual([]);
  });
});

// ── Provisioning templates ────────────────────────────────────────────

describe('provisioning templates', () => {
  const templateUrl = (name: string) => new URL(`../../../templates/${name}`, import.meta.url);

  it('templates/scheduled-prompts.json carries schedule fields only (no lastTriggeredAt)', () => {
    const parsed = JSON.parse(readFileSync(templateUrl('scheduled-prompts.json'), 'utf8')) as {
      entries: Record<string, unknown>[];
    };
    expect(parsed.entries.length).toBeGreaterThan(0);
    for (const entry of parsed.entries) {
      expect(entry).not.toHaveProperty('lastTriggeredAt');
    }
  });

  it('templates/GITIGNORE_WORKLOG.txt keeps the schedule tracked and the run data ignored', () => {
    const content = readFileSync(templateUrl('GITIGNORE_WORKLOG.txt'), 'utf8');
    const lines = content.split(/\r?\n/).map((line) => line.trim());
    expect(lines).toContain('.worklog/');
    expect(lines).toContain('!.worklog/scheduled-prompts.json');
    // Run data stays ignored via the directory ignore (not allow-listed).
    expect(lines).not.toContain('!.worklog/scheduled-prompts.state.json');
  });
});
