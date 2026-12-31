/**
 * packages/herdr/src/scheduled-prompts.ts — Scheduled-prompts config for the
 * downtime dispatcher (WL-0MSS1Q5ER007QDKX)
 *
 * Project-local config file consumed by the downtime worker's scheduled-
 * prompts tier: `<cwd>/.worklog/scheduled-prompts.json` (provisioned by
 * `wl init` from `templates/scheduled-prompts.json`, create-if-absent).
 *
 * The file is VERSIONED and holds ONLY the schedule (WL-0MYA3QORU00430W0):
 * the dispatcher never writes it. Run data (`lastTriggeredAt` per entry id)
 * lives in the separate, gitignored `<cwd>/.worklog/scheduled-prompts.state.json`
 * (`{ "version": 1, "entries": { "<id>": { "lastTriggeredAt": "<iso>" } } }`).
 * A legacy `lastTriggeredAt` still present on a schedule entry is parsed as a
 * first-run MIGRATION SEED (seeded into the state file, never written back to
 * the tracked schedule file).
 *
 * Each entry carries:
 *  - a stable `id` (used for the pane name `Downtime <id>` — set it to the
 *    command itself, e.g. `/skill:refactor`, so the pane name clearly
 *    identifies the scheduled command — and the rolling log marker itemId),
 *  - the `prompt` text (any text the pi agent pane can run, e.g.
 *    `/skill:refactor`),
 *  - a best-effort `intervalDays` frequency (whole days; a delayed dispatch
 *    never fires more often than the frequency),
 *  - optional `time` (wall-clock `HH:MM`, e.g. `06:05`) — when present,
 *    dispatch waits until the first idle window at/after that time (local
 *    wall-clock) and the interval gate has elapsed; when absent, the
 *    existing `now - last >= intervalDays` semantics are unchanged,
 *  - optional `priority` (`low|medium|high|critical`) — the dispatch request
 *    priority forwarded to the pane as `HERDR_REQUEST_PRIORITY` (and hence
 *    the `X-Priority` provider header). ABSENT defaults to `high`: the
 *    maintenance routines must be served even during peak periods. An entry
 *    that wants to be more polite sets `low`/`medium` explicitly
 *    (WL-0MVIDWJ090090J3Q AC3).
 *
 * Fail-closed philosophy (mirrors settings.ts + the downtime worker): an
 * absent config is an EMPTY set (silent — absence is the expected state;
 * `wl init` is the provisioning path); a malformed config is an EMPTY set
 * (logged error); an invalid entry is skipped (logged warning). Run data
 * (the state file) is fail-closed BOTH ways: a malformed state file and an
 * ABSENT state file each resolve an EMPTY set (logged error, no scheduled
 * dispatch) — `wl init` provisions the empty state file, and the first-run
 * migration seeds an existing repo's legacy `lastTriggeredAt` values into
 * it. None of these ever throw or crash the worker.
 */

import { existsSync, readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

/** File name of the scheduled-prompts config (schedule, versioned) inside `.worklog/`. */
export const SCHEDULED_PROMPTS_FILE = 'scheduled-prompts.json';

/** File name of the scheduled-prompts run data (ignored) inside `.worklog/`. */
export const SCHEDULED_PROMPTS_STATE_FILE = 'scheduled-prompts.state.json';

/** Schema version of `.worklog/scheduled-prompts.state.json`. */
export const SCHEDULED_PROMPTS_STATE_VERSION = 1 as const;

/** One day in milliseconds (best-effort frequency granularity is whole days). */
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The request-priority alphabet a scheduled prompt may declare. */
export type ScheduledPromptPriority = 'low' | 'medium' | 'high' | 'critical';

/** Every accepted `priority` value, in dispatch-politeness order. */
export const SCHEDULED_PROMPT_PRIORITIES: readonly ScheduledPromptPriority[] = [
  'low',
  'medium',
  'high',
  'critical',
];

/**
 * Default dispatch priority for a scheduled prompt when the entry declares
 * none (WL-0MVIDWJ090090J3Q AC3, producer decision Q1). Deliberately different
 * from the downtime default (`medium`, `mapDowntimeRequestPriority(undefined)`):
 * scheduled prompts are the project's maintenance routines (daily test,
 * standup, refactor) and must be served even during peak periods.
 */
export const SCHEDULED_PROMPT_DEFAULT_PRIORITY: ScheduledPromptPriority = 'high';

// ── Types ─────────────────────────────────────────────────────────────

/** One scheduled-prompt entry from the config file. */
export interface ScheduledPrompt {
  /** Stable entry id (pane name `Downtime <id>`, rolling-log marker itemId).
   * Best practice: use the command itself (e.g. `/skill:refactor`) so the
   * pane name clearly identifies the scheduled command. */
  id: string;
  /** Prompt text run by the pi agent pane (any text, e.g. `/skill:refactor`). */
  prompt: string;
  /** Best-effort frequency in whole days (> 0). */
  intervalDays: number;
  /** ISO-8601 UTC datetime of the last dispatch; null = never run. */
  lastTriggeredAt: string | null;
  /** Optional wall-clock time `HH:MM` (local calendar day, e.g. `06:05`). When
   * present the entry is due only when BOTH the interval gate and the
   * at-or-after-time check pass; when absent behaviour is identical to
   * today (backward-compatible). Invalid values cause the entry to be
   * skipped (fail-closed). */
  time?: string;
  /** Optional dispatch request priority (`low|medium|high|critical`) forwarded
   * to the pane as `HERDR_REQUEST_PRIORITY` (→ the `X-Priority` provider
   * header). `parseScheduledPrompt` normalizes an absent value to `high`
   * (`SCHEDULED_PROMPT_DEFAULT_PRIORITY`); an invalid value causes the entry
   * to be skipped (fail-closed). */
  priority?: ScheduledPromptPriority;
}

/** Root shape of `.worklog/scheduled-prompts.json`. */
export interface ScheduledPromptsConfig {
  entries: ScheduledPrompt[];
}

/** One entry's run data in `.worklog/scheduled-prompts.state.json`. */
export interface ScheduledPromptRunData {
  /** ISO-8601 UTC datetime of the last dispatch. */
  lastTriggeredAt: string;
}

/** Root shape of `.worklog/scheduled-prompts.state.json` (ignored run data). */
export interface ScheduledPromptsState {
  version: typeof SCHEDULED_PROMPTS_STATE_VERSION;
  entries: Record<string, ScheduledPromptRunData>;
}

/** Result of loading the run-data state file (fail-closed). */
export interface ScheduledPromptsStateLoadResult {
  state: ScheduledPromptsState;
  /** true when the state file is absent (fresh repo / nothing recorded yet). */
  absent: boolean;
  /** true when the state file exists but is unreadable/malformed (fail-closed). */
  malformed: boolean;
}

/** Result of loading the config (entries are ALWAYS the valid subset). */
export interface ScheduledPromptsLoadResult {
  entries: ScheduledPrompt[];
  /** true when the config file was absent (fail-closed empty set, silent). */
  absent: boolean;
  /** true when the file existed but could not be parsed (fail-closed empty set, error logged). */
  malformed: boolean;
  /** true when the run-data state file existed but was malformed (fail-closed). */
  stateMalformed?: boolean;
  /** true when the run-data state file was ABSENT (fail-closed: missing run data never dispatches). */
  stateAbsent?: boolean;
}

/** Injectable logger (defaults to the plugin's stderr channel). */
export type ScheduledPromptLog = (message: string) => void;

/**
 * Default logger: the plugin's established `[worklog-plugin]` stderr
 * channel. Fail-closed logging must never crash the worker, so a throwing
 * logger is a non-issue here (these writes are best-effort diagnostics).
 */
export function defaultScheduledPromptLog(message: string): void {
  process.stderr.write(`[worklog-plugin] ${message}\n`);
}

// ── Path / parse ──────────────────────────────────────────────────────

/** Resolve the config file path for a worklog ROOT (`<cwd>/.worklog/...`). */
export function scheduledPromptsPath(cwd: string): string {
  return join(cwd, '.worklog', SCHEDULED_PROMPTS_FILE);
}

/** Resolve the run-data state file path for a worklog ROOT (`<cwd>/.worklog/...`). */
export function scheduledPromptsStatePath(cwd: string): string {
  return join(cwd, '.worklog', SCHEDULED_PROMPTS_STATE_FILE);
}

/** Empty run-data state ("nothing triggered yet"). */
export function emptyScheduledPromptsState(): ScheduledPromptsState {
  return { version: SCHEDULED_PROMPTS_STATE_VERSION, entries: {} };
}

/**
 * Parse one raw config entry into a typed `ScheduledPrompt`, or null when
 * the entry is invalid (fail-closed, AC7):
 *
 *  - id must be a non-empty string,
 *  - prompt text must be a non-empty (non-whitespace) string,
 *  - intervalDays must be a finite number > 0,
 *  - lastTriggeredAt must be null, absent (⇒ normalized to null = due), or
 *    an ISO-8601 string; a non-string or unparseable value rejects the
 *    whole entry (skipped with a warning — never a crash),
 *  - time, when present, must be a wall-clock `HH:MM` 24-hour time
 *    (e.g. `06:05`); an invalid value rejects the whole entry (skipped
 *    with a warning — fail-closed). When absent, the field is omitted
 *    and the due check is interval-only (backward-compatible),
 *  - priority, when present, must be one of `low|medium|high|critical`; an
 *    invalid value rejects the whole entry (skipped with a warning —
 *    fail-closed). When absent it is normalized to `high`
 *    (`SCHEDULED_PROMPT_DEFAULT_PRIORITY`), so every parsed entry carries a
 *    resolved priority (WL-0MVIDWJ090090J3Q AC3).
 */
export function parseScheduledPrompt(entry: unknown): ScheduledPrompt | null {
  if (typeof entry !== 'object' || entry === null) return null;
  const o = entry as Record<string, unknown>;

  if (typeof o.id !== 'string' || o.id.length === 0) return null;
  if (typeof o.prompt !== 'string' || o.prompt.trim().length === 0) return null;
  if (typeof o.intervalDays !== 'number' || !Number.isFinite(o.intervalDays) || o.intervalDays <= 0) {
    return null;
  }

  let lastTriggeredAt: string | null = null;
  if (o.lastTriggeredAt !== undefined && o.lastTriggeredAt !== null) {
    if (typeof o.lastTriggeredAt !== 'string') return null;
    if (Number.isNaN(new Date(o.lastTriggeredAt).getTime())) return null;
    lastTriggeredAt = o.lastTriggeredAt;
  }

  let time: string | undefined;
  if (o.time !== undefined) {
    if (typeof o.time !== 'string' || !isValidTimeHHMM(o.time)) return null;
    time = o.time;
  }

  let priority: ScheduledPromptPriority;
  if (o.priority === undefined) {
    // Absent ⇒ the scheduled-prompt default (`high`, producer decision Q1).
    priority = SCHEDULED_PROMPT_DEFAULT_PRIORITY;
  } else if (typeof o.priority !== 'string' || !isValidScheduledPromptPriority(o.priority)) {
    // Invalid value ⇒ skip the whole entry (fail-closed, like `time`).
    return null;
  } else {
    priority = o.priority;
  }

  const parsed: ScheduledPrompt = {
    id: o.id,
    prompt: o.prompt,
    intervalDays: o.intervalDays,
    lastTriggeredAt,
    priority,
  };
  if (time !== undefined) parsed.time = time;
  return parsed;
}

/** Validate a scheduled-prompt `priority` value. */
export function isValidScheduledPromptPriority(
  value: unknown,
): value is ScheduledPromptPriority {
  return (
    typeof value === 'string' &&
    (SCHEDULED_PROMPT_PRIORITIES as readonly string[]).includes(value)
  );
}

/**
 * Resolve the dispatch priority of a scheduled prompt: the entry's own
 * `priority`, or `SCHEDULED_PROMPT_DEFAULT_PRIORITY` (`high`) when absent —
 * so a directly-constructed entry (bypassing `parseScheduledPrompt`) still
 * dispatches at the scheduled-prompt default rather than the polite downtime
 * default.
 */
export function resolveScheduledPromptPriority(
  entry: Pick<ScheduledPrompt, 'priority'>,
): ScheduledPromptPriority {
  return isValidScheduledPromptPriority(entry.priority)
    ? entry.priority
    : SCHEDULED_PROMPT_DEFAULT_PRIORITY;
}

/** Validate `HH:MM` 24-hour wall-clock time (e.g. `06:05`, `23:59`). */
export function isValidTimeHHMM(value: string): boolean {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  return m !== null;
}

/** Parse predicate: true when the entry is a valid scheduled prompt. */
export function isValidScheduledPrompt(entry: unknown): entry is ScheduledPrompt {
  return parseScheduledPrompt(entry) !== null;
}

// ── Due check (AC3: due iff null or now - last >= intervalDays) ───────

/**
 * Due-check for ONE entry (best-effort frequency): due iff
 * `lastTriggeredAt` is null (never run) or the interval has fully elapsed
 * (`now - last >= intervalDays * DAY_MS`). A `lastTriggeredAt` in the
 * future (clock skew) is not due.
 */
export function isAtOrAfterScheduledTime(entry: ScheduledPrompt, now: number = Date.now()): boolean {
  if (entry.time === undefined) return true;
  // Fail-closed: an invalid time (constructed directly, bypassing
  // parseScheduledPrompt) is never due — invalid entries should have
  // been skipped at load time.
  if (!isValidTimeHHMM(entry.time)) return false;
  const [hh, mm] = entry.time.split(':').map(Number) as [number, number];
  const d = new Date(now);
  const tMs = hh * 60 * 60 * 1000 + mm * 60 * 1000;
  const nowMs = d.getHours() * 60 * 60 * 1000 + d.getMinutes() * 60 * 1000 + d.getSeconds() * 1000 + d.getMilliseconds();
  return nowMs >= tMs;
}

/**
 * Due-check for ONE entry (best-effort frequency): due iff
 * `lastTriggeredAt` is null (never run) or the interval has fully elapsed
 * (`now - last >= intervalDays * DAY_MS`) AND (when `time` is set) `now`
 * is at or after `time` on the calendar day of `now` (local wall-clock).
 * A `lastTriggeredAt` in the future (clock skew) is not due.
 * When `time` is absent the check is identical to today (backward-compatible).
 */
export function isDueScheduledPrompt(entry: ScheduledPrompt, now: number = Date.now()): boolean {
  // Interval gate: when `time` is set, compare calendar days (so a daily
  // 06:05 entry dispatched late at 08:00 is still due tomorrow at 06:05
  // and does not drift; AC3). Without `time`, use the existing 24h gate
  // (backward-compatible).
  let intervalDue: boolean;
  if (entry.lastTriggeredAt === null) {
    intervalDue = true;
  } else if (entry.time !== undefined) {
    const last = new Date(entry.lastTriggeredAt);
    if (Number.isNaN(last.getTime())) return false;
    // Calendar-day difference in local time.
    const nowDate = new Date(now);
    const lastDay = new Date(last.getFullYear(), last.getMonth(), last.getDate()).getTime();
    const nowDay = new Date(nowDate.getFullYear(), nowDate.getMonth(), nowDate.getDate()).getTime();
    const daysDiff = Math.floor((nowDay - lastDay) / DAY_MS);
    intervalDue = daysDiff >= entry.intervalDays;
  } else {
    const last = new Date(entry.lastTriggeredAt).getTime();
    if (Number.isNaN(last)) return false;
    intervalDue = now - last >= entry.intervalDays * DAY_MS;
  }
  if (!intervalDue) return false;
  return isAtOrAfterScheduledTime(entry, now);
}

/**
 * Select the first due entry in CONFIG ORDER (AC6/AC7): entries dispatch
 * one per idle slot in config order. Returns null when none are due.
 */
export function getDueScheduledPrompt(
  entries: ScheduledPrompt[],
  now: number = Date.now(),
): ScheduledPrompt | null {
  return entries.find((entry) => isDueScheduledPrompt(entry, now)) ?? null;
}

// ── Schedule raw read (shared by loader + migration) ──────────────────

interface RawScheduleRead {
  root: Record<string, unknown> | null;
  entries: unknown[];
  absent: boolean;
  malformed: boolean;
}

function readScheduleRaw(cwd: string, log: ScheduledPromptLog): RawScheduleRead {
  const file = scheduledPromptsPath(cwd);

  if (!existsSync(file)) {
    // Silent fail-closed: absence is the expected/provisioned state for most
    // projects (WL-0MTF5UAJ4000LLZ9) — every poll cycle would otherwise spam
    // stderr. All error paths below (unreadable/corrupt/wrong-shape) still log.
    return { root: null, entries: [], absent: true, malformed: false };
  }

  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    log(
      `scheduled-prompts: unreadable config at ${file} (${(err as Error).message}) — ` +
        `no scheduled dispatch (fail-closed).`,
    );
    return { root: null, entries: [], absent: false, malformed: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log(
      `scheduled-prompts: malformed JSON in ${file} — no scheduled dispatch (fail-closed).`,
    );
    return { root: null, entries: [], absent: false, malformed: true };
  }

  if (typeof parsed !== 'object' || parsed === null || !Array.isArray((parsed as { entries?: unknown }).entries)) {
    log(
      `scheduled-prompts: config at ${file} has no entries list — no scheduled ` +
        `dispatch (fail-closed).`,
    );
    return { root: null, entries: [], absent: false, malformed: true };
  }

  const root = parsed as Record<string, unknown>;
  return { root, entries: root.entries as unknown[], absent: false, malformed: false };
}

// ── Load schedule + run data (fail-closed) ────────────────────────────

/**
 * Load the scheduled-prompts config for a worklog root, fail-closed:
 *
 *  - absent schedule file ⇒ `{ entries: [], absent: true }` (silent — absence
 *    is the expected state; `wl init` is the provisioning path, no synthesis
 *    of defaults here),
 *  - unreadable/corrupt schedule JSON/wrong shape ⇒ `{ entries: [], malformed: true }`
 *    with a logged error,
 *  - malformed run-data state file ⇒ `{ entries: [], malformed: true, stateMalformed: true }`
 *    with a logged error (fail-closed: an untrusted run-data file never
 *    re-dispatches an entry),
 *  - absent run-data state file ⇒ `{ entries: [], stateAbsent: true }` with a
 *    logged error (fail-closed: missing run data never dispatches — `wl init`
 *    provisions the empty state file and the first-run migration seeds an
 *    existing repo's legacy `lastTriggeredAt` values into it),
 *  - valid files ⇒ the VALID entries (invalid ones are skipped with a logged
 *    warning, AC7 — never a crash), with each entry's `lastTriggeredAt`
 *    resolved as state entry → legacy schedule `lastTriggeredAt` → null.
 *
 * Never throws.
 */
export function loadScheduledPrompts(
  cwd: string,
  log: ScheduledPromptLog = defaultScheduledPromptLog,
): ScheduledPromptsLoadResult {
  const sched = readScheduleRaw(cwd, log);
  if (sched.absent) return { entries: [], absent: true, malformed: false };
  if (sched.malformed) return { entries: [], absent: false, malformed: true };

  const stateResult = loadScheduledPromptsState(cwd, log);
  if (stateResult.malformed) {
    return { entries: [], absent: false, malformed: true, stateMalformed: true };
  }
  if (stateResult.absent) {
    log(
      `scheduled-prompts: run-data state at ${scheduledPromptsStatePath(cwd)} is absent — ` +
        `no scheduled dispatch (fail-closed); run \`wl init\` to provision it.`,
    );
    return { entries: [], absent: false, malformed: false, stateAbsent: true };
  }

  const file = scheduledPromptsPath(cwd);
  const entries: ScheduledPrompt[] = [];
  for (const [index, rawEntry] of sched.entries.entries()) {
    const entry = parseScheduledPrompt(rawEntry);
    if (entry === null) {
      log(
        `scheduled-prompts: skipping invalid entry #${index + 1} in ${file} ` +
          `(missing/invalid id, prompt, intervalDays, lastTriggeredAt, time or ` +
          `priority) — fail-closed.`,
      );
      continue;
    }
    // Run data precedence: state entry → legacy schedule lastTriggeredAt → null.
    const stateLast = stateResult.state.entries[entry.id]?.lastTriggeredAt;
    entries.push({
      ...entry,
      lastTriggeredAt: stateLast ?? entry.lastTriggeredAt ?? null,
    });
  }
  return { entries, absent: false, malformed: false };
}

// ── Run data (ignored state file) ─────────────────────────────────────

function normalizeScheduledPromptsState(raw: unknown): ScheduledPromptsState | null {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return null;
  const root = raw as Record<string, unknown>;
  if (root.version !== SCHEDULED_PROMPTS_STATE_VERSION) return null;
  const rawEntries = root.entries;
  if (typeof rawEntries !== 'object' || rawEntries === null || Array.isArray(rawEntries)) {
    return null;
  }
  const entries: Record<string, ScheduledPromptRunData> = {};
  for (const [id, value] of Object.entries(rawEntries as Record<string, unknown>)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
    const last = (value as Record<string, unknown>).lastTriggeredAt;
    if (typeof last !== 'string' || Number.isNaN(new Date(last).getTime())) return null;
    entries[id] = { lastTriggeredAt: last };
  }
  return { version: SCHEDULED_PROMPTS_STATE_VERSION, entries };
}

/**
 * Load `.worklog/scheduled-prompts.state.json`. An absent file reports
 * `absent: true` (callers FAIL CLOSED on it — a missing run-data file never
 * dispatches; `wl init` provisions the empty state file and the first-run
 * migration seeds legacy values into it); an unreadable/corrupt/wrong-shape
 * state file is `malformed: true` and an empty state (logged).
 * Never throws.
 */
export function loadScheduledPromptsState(
  cwd: string,
  log: ScheduledPromptLog = defaultScheduledPromptLog,
): ScheduledPromptsStateLoadResult {
  const file = scheduledPromptsStatePath(cwd);
  if (!existsSync(file)) {
    return { state: emptyScheduledPromptsState(), absent: true, malformed: false };
  }

  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (err) {
    log(
      `scheduled-prompts: unreadable run-data state at ${file} (${(err as Error).message}) — ` +
        `no scheduled dispatch (fail-closed).`,
    );
    return { state: emptyScheduledPromptsState(), absent: false, malformed: true };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    log(
      `scheduled-prompts: malformed JSON in run-data state ${file} — no scheduled ` +
        `dispatch (fail-closed).`,
    );
    return { state: emptyScheduledPromptsState(), absent: false, malformed: true };
  }

  const normalized = normalizeScheduledPromptsState(parsed);
  if (normalized === null) {
    log(
      `scheduled-prompts: run-data state at ${file} has an unexpected shape — no ` +
        `scheduled dispatch (fail-closed).`,
    );
    return { state: emptyScheduledPromptsState(), absent: false, malformed: true };
  }
  return { state: normalized, absent: false, malformed: false };
}

// ── Atomic persist (tmp+rename; failures fail closed) ─────────────────

async function writeFileAtomic(dir: string, fileName: string, payload: string): Promise<void> {
  await mkdir(dir, { recursive: true });
  const tmp = join(
    dir,
    `${fileName}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await writeFile(tmp, payload, 'utf8');
  await rename(tmp, join(dir, fileName));
}

/** Strip run data (`lastTriggeredAt`) from an entry, keeping schedule fields. */
function stripRunData(entry: unknown): unknown {
  if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) return entry;
  const copy: Record<string, unknown> = { ...(entry as Record<string, unknown>) };
  delete copy.lastTriggeredAt;
  return copy;
}

/**
 * Atomically write the SCHEDULE file: write to a unique tmp file in the same
 * directory, then rename over the target (a reader never sees a partial
 * write). Creates `.worklog/` when missing. Run data (`lastTriggeredAt`) is
 * never written to the tracked schedule — it lives in the state file.
 * Throws on failure — callers catch and fail closed.
 */
export async function saveScheduledPrompts(cwd: string, config: ScheduledPromptsConfig): Promise<void> {
  const dir = join(cwd, '.worklog');
  const root = config as unknown as Record<string, unknown>;
  const sanitized = {
    ...root,
    entries: Array.isArray(root.entries)
      ? (root.entries as unknown[]).map(stripRunData)
      : root.entries,
  };
  await writeFileAtomic(dir, SCHEDULED_PROMPTS_FILE, `${JSON.stringify(sanitized, null, 2)}\n`);
}

/** Atomically write the run-data state file (tmp+rename). Throws on failure. */
export async function saveScheduledPromptState(
  cwd: string,
  state: ScheduledPromptsState,
): Promise<void> {
  const dir = join(cwd, '.worklog');
  await writeFileAtomic(
    dir,
    SCHEDULED_PROMPTS_STATE_FILE,
    `${JSON.stringify(state, null, 2)}\n`,
  );
}

/**
 * First-run migration: seed run data from legacy `lastTriggeredAt` values in
 * the tracked schedule file into the ignored state file (writing ONLY the
 * state file — the tracked schedule is never rewritten). Existing state
 * entries win; a malformed state file fails closed (`ok: false`, nothing
 * written). Never throws.
 */
export async function migrateScheduledPromptState(
  cwd: string,
  log: ScheduledPromptLog = defaultScheduledPromptLog,
): Promise<{ seeded: number; ok: boolean }> {
  try {
    // Silent read here: the subsequent loadScheduledPrompts reports a
    // malformed schedule exactly once (no duplicate diagnostic).
    const sched = readScheduleRaw(cwd, () => {});
    if (sched.absent) return { seeded: 0, ok: true };
    if (sched.malformed) return { seeded: 0, ok: true }; // loader fails closed

    const stateResult = loadScheduledPromptsState(cwd, log);
    if (stateResult.malformed) {
      log(
        `scheduled-prompts: cannot migrate legacy lastTriggeredAt — run-data state ` +
          `malformed (fail-closed).`,
      );
      return { seeded: 0, ok: false };
    }

    const nextEntries: Record<string, ScheduledPromptRunData> = { ...stateResult.state.entries };
    let seeded = 0;
    for (const rawEntry of sched.entries) {
      const entry = parseScheduledPrompt(rawEntry);
      if (entry === null) continue;
      if (entry.lastTriggeredAt === null) continue;
      if (nextEntries[entry.id] !== undefined) continue;
      nextEntries[entry.id] = { lastTriggeredAt: entry.lastTriggeredAt };
      seeded += 1;
    }
    if (seeded === 0) return { seeded: 0, ok: true };

    await saveScheduledPromptState(cwd, {
      version: SCHEDULED_PROMPTS_STATE_VERSION,
      entries: nextEntries,
    });
    return { seeded, ok: true };
  } catch (err) {
    log(
      `scheduled-prompts: legacy lastTriggeredAt migration failed ` +
        `(${(err as Error).message}) — no scheduled dispatch (fail-closed).`,
    );
    return { seeded: 0, ok: false };
  }
}

/**
 * Persist a scheduled prompt's `lastTriggeredAt` into the ignored RUN-DATA
 * state file (atomic tmp+rename) after a successful dispatch, so a delayed
 * dispatch never fires more often than its frequency. The tracked schedule
 * file is only READ (to validate the entry id) and never written. Re-reads
 * the state file immediately before writing (last-writer-wins vs a concurrent
 * update is the accepted risk) and preserves other entries.
 *
 * Resolves FALSE on any failure (absent/malformed schedule, ABSENT or
 * malformed state, unknown id, I/O error) — the caller ABORTS the spawn (an
 * unrecorded dispatch never runs) and the entry stays due for the next idle
 * slot. Never throws.
 */
export async function updateScheduledPromptLastTriggered(
  cwd: string,
  id: string,
  at: string,
): Promise<boolean> {
  try {
    const sched = readScheduleRaw(cwd, () => {});
    if (sched.absent || sched.malformed) return false;

    const idx = sched.entries.findIndex(
      (entry) => typeof entry === 'object' && entry !== null && (entry as Record<string, unknown>).id === id,
    );
    if (idx < 0) return false; // unknown id — fail closed

    const stateResult = loadScheduledPromptsState(cwd, () => {});
    if (stateResult.malformed || stateResult.absent) return false;

    await saveScheduledPromptState(cwd, {
      version: SCHEDULED_PROMPTS_STATE_VERSION,
      entries: {
        ...stateResult.state.entries,
        [id]: { lastTriggeredAt: at },
      },
    });
    return true;
  } catch {
    // Fail-closed: any I/O/parse error means the state could not be
    // persisted — the dispatch must not proceed unrecorded.
    return false;
  }
}
