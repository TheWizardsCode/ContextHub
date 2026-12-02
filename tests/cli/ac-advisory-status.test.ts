/**
 * Acceptance-criterion status is **advisory** — it is stored, rendered and
 * queryable, but no gate may branch on it (WL-0MWXJGTPD006MZ3R, parent
 * WL-0MWXBHODR002ZLJG; producer decision Q3 = A).
 *
 * This suite is the regression guard for that decision. It has two halves:
 *
 *  1. **Behavioural** — run the four gate surfaces (`wl next`,
 *     `wl worklist --json`, `wl audit`, `wl doctor`) against the same item with
 *     every criterion `met` and then with every criterion `unmet`, and require
 *     byte-identical output. `wl audit` is exercised twice: once through the
 *     CLI and once through the real `runPiAudit` report generator with the
 *     criteria present in the fetched item payload, so a future report change
 *     that starts reading status cannot slip through.
 *  2. **Source-level** — an `rg`-style assertion that no module outside the AC
 *     data layer and the display/query commands (`wl ac`, `wl show`) compares,
 *     filters or otherwise branches on an acceptance criterion's status.
 *
 * The behavioural test pins `Date` so the item's `updatedAt`/`activityAt`
 * stamps do not differ between the two runs. An AC write legitimately bumps the
 * owning item's recency (the delta export relies on it); freezing the clock
 * isolates the one variable under test — the criterion status.
 *
 * Rationale for the source-grep half: the AC explicitly requires it, so it is a
 * deliberate, contract-mandated guard rather than an anti-pattern placeholder.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import { createOwner, addCriterion, runAcJson } from './ac-helpers.js';
import { runPiAudit } from '../../src/pi-audit.js';

const PROJECT_ROOT = path.resolve(__dirname, '../..');

/** A frozen instant keeps AC-write recency stamps out of the comparison. */
const FROZEN_INSTANT = new Date('2026-02-01T00:00:00.000Z');

/**
 * Paths allowed to know about a criterion's status.
 *
 * - `src/commands/ac.ts` and `src/commands/show.ts` render/query it;
 * - the AC data layer (`packages/shared/src/database/`) owns the column.
 *
 * The scan-wide patterns below are decision-shaped (comparison, predicate or
 * SQL filter), so the transport (`src/jsonl.ts`) and type re-export
 * (`src/types.ts`) that merely carry the field never match.
 */
const STATUS_AWARE_MODULES = new Set([
  path.join('src', 'commands', 'ac.ts'),
  path.join('src', 'commands', 'show.ts'),
]);
const AC_DATA_LAYER_PREFIX = path.join('packages', 'shared', 'src', 'database') + path.sep;

/**
 * Patterns that indicate a *decision* was taken on an AC status — a
 * comparison, a membership test or a SQL selection/filter. Displaying
 * `[${criterion.status}]` or copying the field during serialisation does not
 * match, so the guard catches gates without flagging the data/display layers.
 */
const AC_STATUS_GATE_PATTERNS: Array<{ name: string; re: RegExp }> = [
  {
    name: 'status compared with an AC status literal',
    re: /\.status\s*(?:===|!==|==|!=)\s*['"](?:met|unmet|partial|modified)['"]/,
  },
  {
    name: 'AC status literal compared with status',
    re: /['"](?:met|unmet|partial|modified)['"]\s*(?:===|!==|==|!=)\s*[\w.$]*?\.status\b/,
  },
  {
    name: 'criterion status compared with another value',
    re: /\b(?:criterion|criteri[ao]n|acRow|acCriterion)\w*\s*\.status\s*(?:===|!==|==|!=|&&|\|\|)/,
  },
  {
    name: 'AC status vocabulary used as a predicate',
    re: /ACCEPTANCE_CRITERION_STATUSES\s*\.\s*(?:includes|indexOf|some|every|filter|find)/,
  },
  {
    name: 'explicit acceptance_criteria.status column',
    re: /acceptance_criteria\s*\.\s*status/i,
  },
  {
    name: 'status selected or filtered from acceptance_criteria',
    re: /SELECT[\s\S]{0,120}?\bstatus\b[\s\S]{0,120}?FROM\s+acceptance_criteria|FROM\s+acceptance_criteria[\s\S]{0,200}?\bWHERE\b[\s\S]{0,120}?\bstatus\b/i,
  },
];

/** First matching gate pattern (or `null`) for a source snippet. */
function findAcStatusGate(snippet: string): string | null {
  for (const pattern of AC_STATUS_GATE_PATTERNS) {
    if (pattern.re.test(snippet)) return pattern.name;
  }
  return null;
}

/** Recursively list `*.ts` sources under `root`, skipping `.test.ts` files. */
function listSourceFiles(root: string): string[] {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) {
        files.push(full);
      }
    }
  };
  walk(root);
  return files;
}

/** A spawn stub that emits one JSON payload and exits cleanly. */
function stubSpawnWith(payload: unknown): typeof spawn {
  return (() => {
    const child = new EventEmitter() as any;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    process.nextTick(() => {
      child.stdout.emit('data', Buffer.from(JSON.stringify(payload)));
      child.emit('close', 0);
    });
    return child;
  }) as unknown as typeof spawn;
}

describe('AC status is advisory', () => {
  let state: { tempDir: string; originalCwd: string };
  let ownerId: string;
  let criterionIds: string[];

  beforeEach(async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(FROZEN_INSTANT);

    state = enterTempDir();
    writeConfig(state.tempDir, 'AC advisory guard', 'TEST');
    writeInitSemaphore(state.tempDir);

    ownerId = await createOwner('AC advisory owner');
    criterionIds = [];
    for (const text of ['first criterion', 'second criterion', 'third criterion']) {
      criterionIds.push((await addCriterion(ownerId, text, '--status met')).id);
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    leaveTempDir(state);
  });

  /** Flip every criterion to `unmet`, leaving the item otherwise untouched. */
  async function markEveryCriterionUnmet(): Promise<void> {
    for (const id of criterionIds) {
      await runAcJson(`update ${id} --status unmet`);
    }
  }

  /** Run one gate surface and return its raw stdout. */
  async function capture(command: string): Promise<string> {
    const { stdout } = await execAsync(`tsx ${cliPath} ${command}`);
    return stdout;
  }

  it('produces byte-identical `wl next` output for all-met and all-unmet criteria', async () => {
    const met = await capture(`--json next`);
    await markEveryCriterionUnmet();
    const unmet = await capture(`--json next`);

    // Sanity: the item really was selected in both runs.
    expect(JSON.parse(met).workItem.id).toBe(ownerId);
    expect(JSON.parse(unmet).workItem.id).toBe(ownerId);
    expect(unmet).toBe(met);
  });

  it('produces byte-identical `wl worklist --json` output for all-met and all-unmet criteria', async () => {
    const met = await capture(`--json worklist`);
    await markEveryCriterionUnmet();
    const unmet = await capture(`--json worklist`);

    expect(unmet).toBe(met);
  });

  it('produces byte-identical `wl doctor` output for all-met and all-unmet criteria', async () => {
    const met = await capture(`doctor`);
    await markEveryCriterionUnmet();
    const unmet = await capture(`doctor`);

    expect(unmet).toBe(met);
  });

  it('produces byte-identical `wl audit` CLI output for all-met and all-unmet criteria', async () => {
    const met = await capture(`--json audit ${ownerId}`);
    await markEveryCriterionUnmet();
    const unmet = await capture(`--json audit ${ownerId}`);

    expect(unmet).toBe(met);
  });

  it('audit report ignores criterion status even when the fetched item carries it', async () => {
    const showPayload = JSON.parse(await capture(`--json show ${ownerId}`));
    const item = showPayload.workItem;
    const criteria = (await runAcJson(`show ${ownerId}`)).criteria as Array<Record<string, unknown>>;

    const met = await runPiAudit({
      workItemId: ownerId,
      spawnImpl: stubSpawnWith({
        ...item,
        acceptanceCriteria: criteria.map((criterion) => ({ ...criterion, status: 'met' })),
      }),
    });
    const unmet = await runPiAudit({
      workItemId: ownerId,
      spawnImpl: stubSpawnWith({
        ...item,
        acceptanceCriteria: criteria.map((criterion) => ({ ...criterion, status: 'unmet' })),
      }),
    });

    // Non-vacuous: the report is a real report for this item …
    expect(met.auditText).toContain(`Audit Report for ${ownerId}`);
    expect(met.auditText).toContain(item.title);
    // … and the only difference in the input was the advisory status.
    expect(unmet.auditText).toBe(met.auditText);
  });
});

describe('AC status source-level guard', () => {
  it('flags gate-shaped AC status decisions (guard self-check)', () => {
    // Branching on status must be caught.
    expect(findAcStatusGate("if (criterion.status === 'unmet') return;")).toBeTruthy();
    expect(findAcStatusGate("criteria.filter((c) => c.status === 'met')")).toBeTruthy();
    expect(findAcStatusGate("ACCEPTANCE_CRITERION_STATUSES.includes(row.status)")).toBeTruthy();
    expect(findAcStatusGate('SELECT status FROM acceptance_criteria WHERE work_item_id = ?')).toBeTruthy();

    // Rendering and serialisation must not be flagged.
    expect(findAcStatusGate('lines.push(`[${criterion.status}] ${criterion.text}`);')).toBeNull();
    expect(findAcStatusGate('status: criterion.status,')).toBeNull();
    // Work-item / audit / GitHub status decisions are unrelated to AC status.
    expect(findAcStatusGate("if (item.status === 'completed') return;")).toBeNull();
    expect(findAcStatusGate("if (auditEntry.status === 'Partial') return;")).toBeNull();
    expect(findAcStatusGate('if (item.status !== rule.status) return;')).toBeNull();
  });

  it('no module outside the AC data/display layer branches on AC status', () => {
    const scanRoots = [
      path.join(PROJECT_ROOT, 'src'),
      path.join(PROJECT_ROOT, 'packages', 'shared', 'src'),
    ];
    const offenders: Array<{ file: string; pattern: string }> = [];

    const files = scanRoots.flatMap((root) => listSourceFiles(root));
    for (const file of files) {
      const relative = path.relative(PROJECT_ROOT, file);
      if (STATUS_AWARE_MODULES.has(relative)) continue;
      if (relative.startsWith(AC_DATA_LAYER_PREFIX)) continue;

      const source = fs.readFileSync(file, 'utf-8');
      const pattern = findAcStatusGate(source);
      if (pattern) offenders.push({ file: relative, pattern });
    }

    expect(offenders).toEqual([]);
  });
});
