/**
 * Watchdog contract documentation (WL-0MXIGSVY2005LR01).
 *
 * This work item is documentation-only, so the documented contract is the
 * behaviour under test. The assertions pin the operator-facing page
 * (`docs/PROCESS_LIFECYCLE.md`) to the authoritative code-level description
 * (the module header of `src/process-lifecycle.ts`) and to the defaults that
 * actually ship, so the two descriptions cannot drift:
 *
 *  - the page cross-references the module header as the source of truth;
 *  - the escalation grace, the settle grace and the watchdog-kill error name
 *    stated in the prose equal the shipped constants/class;
 *  - detached process-group spawn/kill, bounded SIGTERM → SIGKILL escalation
 *    and `killProcessesForWorktree` survivor reporting are all described;
 *  - no other documentation still states the old single-SIGTERM contract
 *    (including the RCA note `docs/dev/wl-process-spawning-investigation.md`).
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { walkRepoMarkdownFiles } from '../helpers/repo-file-walk.js';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
}

const lifecycleDoc = read('docs/PROCESS_LIFECYCLE.md');
const lifecycleSrc = read('src/process-lifecycle.ts');
const moduleHeader = lifecycleSrc.split('*/')[0];
const worktreeIsolationDoc = read('docs/dev/worktree-isolation.md');

/** Parse an integer constant from the shipped module (underscores allowed). */
function sourceIntegerConstant(name: string): number {
  const match = lifecycleSrc.match(
    new RegExp(`const ${name}\\s*=\\s*([0-9_]+)\\s*;`),
  );
  expect(match, `src/process-lifecycle.ts has no ${name} constant`).not.toBeNull();
  return Number(match![1].replace(/_/g, ''));
}

/** Stale watchdog-contract claims that must not survive in any document. */
export const STALE_SINGLE_SIGTERM_PATTERNS: readonly RegExp[] = [
  /single\s+SIGTERM/i,
  /kills?\s+PIDs?\s+exceeding/i,
  /PIDs\s+that\s+exceed\s+the\s+threshold\s+are\s+killed/i,
  /exceed\s+the\s+threshold\s+are\s+killed\s+automatically/i,
  /only\s+(?:sends?|issues?)\s+(?:a\s+)?SIGTERM/i,
];

/**
 * Collect every Markdown file under `root` as absolute paths. The walk goes
 * through the shared race-tolerant walker (`walkRepoMarkdownFiles` in
 * `tests/helpers/repo-file-walk.ts`), whose exclusions are derived from the
 * single-sourced `EXCLUDED_DIRS` set — so `.worklog/` (the worktree and
 * tmp-worktree roots) is never returned and leftover worktree copies of
 * checked-in documents at older base commits cannot be judged here
 * (WL-0MY7YVG69006K8YK, AC1).
 */
export function allMarkdownFiles(root: string): string[] {
  const files: string[] = [];
  walkRepoMarkdownFiles(root, (filePath) => {
    files.push(filePath);
  });
  return files.sort();
}

/**
 * Walk `root` for Markdown files carrying a stale single-SIGTERM claim and
 * return the offending paths relative to `root`. The Markdown collection is
 * `allMarkdownFiles()` above, which ignores `.worklog/` — so leftover
 * worktree copies of checked-in documents at older base commits are never
 * judged (WL-0MY7YVG69006K8YK). `exceptions` holds absolute paths of
 * documents allowed to quote the stale wording (only the authoritative
 * page).
 *
 * Exported so the offender check can be exercised against a temporary
 * fixture tree instead of the host checkout's real worktrees.
 */
export function findStaleSingleSigtermOffenders(
  root: string,
  exceptions: ReadonlySet<string> = new Set(),
): string[] {
  const offenders: string[] = [];
  for (const filePath of allMarkdownFiles(root)) {
    if (exceptions.has(filePath)) continue;
    const content = fs.readFileSync(filePath, 'utf8');
    if (STALE_SINGLE_SIGTERM_PATTERNS.some((pattern) => pattern.test(content))) {
      offenders.push(path.relative(root, filePath));
    }
  }
  return offenders.sort();
}

describe('watchdog contract documentation', () => {
  it('cross-references the module header as the authoritative source of truth', () => {
    expect(lifecycleDoc).toContain('src/process-lifecycle.ts');
    expect(lifecycleDoc).toMatch(/module header/i);
    expect(lifecycleDoc).toMatch(/source of truth/i);
    expect(lifecycleDoc).toMatch(/if the two disagree[^.]*module header wins/i);

    // The referenced header really carries the watchdog contract.
    expect(moduleHeader).toContain('Watchdog contract');
    expect(moduleHeader).toMatch(/detached/i);
    expect(moduleHeader).toMatch(/process group/i);
    expect(moduleHeader).toMatch(/SIGTERM[\s\S]{0,120}SIGKILL/i);
  });

  it('states the escalation grace that actually ships', () => {
    const graceMs = sourceIntegerConstant('DEFAULT_WATCHDOG_KILL_GRACE_MS');
    expect(graceMs).toBe(1000);

    // The operator page names both the constant and its human value.
    expect(lifecycleDoc).toContain('DEFAULT_WATCHDOG_KILL_GRACE_MS');
    expect(lifecycleDoc).toContain(`${graceMs.toLocaleString('en-GB').replace(/,/g, ' ')} ms`);
    expect(lifecycleDoc).toMatch(/default[^.]{0,60}1 second/i);
    expect(lifecycleDoc).toMatch(/startWatchdog\([^)]*killGraceMs[^)]*\)/);

    // The module header states the same default.
    expect(moduleHeader).toMatch(/default\s+1\s*s/i);
  });

  it('names the watchdog-kill error and its marker that actually ship', () => {
    expect(lifecycleSrc).toMatch(/class WatchdogKillError extends Error/);
    expect(lifecycleSrc).toMatch(/this\.name\s*=\s*'WatchdogKillError'/);
    expect(lifecycleSrc).toContain('(watchdog-kill)');

    expect(lifecycleDoc).toContain('WatchdogKillError');
    expect(lifecycleDoc).toContain('(watchdog-kill)');
    expect(moduleHeader).toContain('WatchdogKillError');
  });

  it('describes detached process-group spawning and bounded escalation', () => {
    expect(lifecycleDoc).toMatch(/detached/i);
    expect(lifecycleDoc).toMatch(/process group/i);
    expect(lifecycleDoc).toMatch(/SIGTERM[\s\S]{0,200}SIGKILL/i);
    expect(lifecycleDoc).toMatch(/bounded/i);
    expect(lifecycleSrc).toMatch(/detached:\s*true/);
  });

  it('documents settlement on exit within the shipped close grace', () => {
    const settleGraceMs = sourceIntegerConstant('EXIT_SETTLE_GRACE_MS');
    expect(settleGraceMs).toBe(100);

    expect(lifecycleDoc).toMatch(/settles? on `exit`/);
    expect(lifecycleDoc).toContain(`${settleGraceMs} ms`);
    expect(lifecycleDoc).toMatch(/inherited pipes|holds the stdio pipes/i);
  });

  it('documents survivor reporting from killProcessesForWorktree', () => {
    const verifyGraceMs = sourceIntegerConstant('KILL_VERIFY_GRACE_MS');
    expect(verifyGraceMs).toBe(100);
    expect(lifecycleSrc).toMatch(/return \{ killed:[\s\S]{0,120}survivors \}/);

    expect(lifecycleDoc).toContain('killProcessesForWorktree');
    expect(lifecycleDoc).toContain('{ killed, survivors }');
    expect(lifecycleDoc).toMatch(/survivors/i);
    expect(lifecycleDoc).toContain(`${verifyGraceMs} ms`);
    expect(lifecycleDoc).toContain('wl cleanup-worktree');
    expect(lifecycleDoc).toMatch(/success: false/);
  });

  it('leaves no stale single-SIGTERM description in any other document', () => {
    const exceptions = new Set([
      path.join(REPO_ROOT, 'docs/PROCESS_LIFECYCLE.md'),
    ]);

    const offenders = findStaleSingleSigtermOffenders(REPO_ROOT, exceptions);
    expect(offenders).toEqual([]);

    // The RCA note was checked and carries no stale watchdog-contract claim.
    const rca = read('docs/dev/wl-process-spawning-investigation.md');
    expect(STALE_SINGLE_SIGTERM_PATTERNS.some((pattern) => pattern.test(rca))).toBe(false);
    // Any mention of the teardown kill in worktree-isolation.md stays factual:
    // it must not claim the kill is silent/unreported.
    expect(worktreeIsolationDoc).toContain('killProcessesForWorktree');
    expect(worktreeIsolationDoc).not.toMatch(/silently swallowed|silent pass/i);
  });
});

describe('stale single-SIGTERM offender detection (fixture tree)', () => {
  // Regression pin (WL-0MY7YVG69006K8YK): leftover worktrees under
  // `.worklog/` hold copies of every checked-in document at older base
  // commits, where the pre-fix "single SIGTERM" wording still legitimately
  // appears. The guard must judge only the checkout's own documents.
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(tmpdir(), 'wl-stale-sigterm-'));
  });

  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const staleText =
    'Historical note: the watchdog kills PIDs exceeding the threshold with a single SIGTERM.';

  it('does not report stale copies under .worklog/ worktree and tmp-worktree roots', () => {
    mkdirSync(path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs'), { recursive: true });
    mkdirSync(path.join(root, '.worklog', 'tmp-worktrees'), { recursive: true });
    writeFileSync(
      path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs', 'PROCESS_LIFECYCLE.md'),
      staleText,
    );
    writeFileSync(
      path.join(root, '.worklog', 'tmp-worktrees', 'PROCESS_LIFECYCLE.md'),
      staleText,
    );

    expect(findStaleSingleSigtermOffenders(root)).toEqual([]);
  });

  it('still reports the same phrase elsewhere in the repository tree', () => {
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeFileSync(path.join(root, 'docs', 'elsewhere.md'), staleText);

    expect(findStaleSingleSigtermOffenders(root)).toEqual([
      path.join('docs', 'elsewhere.md'),
    ]);
  });

  it('reports both when the fixture tree holds one stale copy in each place', () => {
    mkdirSync(path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs'), { recursive: true });
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeFileSync(
      path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs', 'PROCESS_LIFECYCLE.md'),
      staleText,
    );
    writeFileSync(path.join(root, 'docs', 'elsewhere.md'), staleText);

    expect(findStaleSingleSigtermOffenders(root)).toEqual([
      path.join('docs', 'elsewhere.md'),
    ]);
  });

  it('allMarkdownFiles() ignores .worklog/ copies (exclusion derived from EXCLUDED_DIRS)', () => {
    mkdirSync(path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs'), { recursive: true });
    mkdirSync(path.join(root, '.worklog', 'tmp-worktrees'), { recursive: true });
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeFileSync(
      path.join(root, '.worklog', 'worktrees', 'wl-FAKE-item', 'docs', 'PROCESS_LIFECYCLE.md'),
      staleText,
    );
    writeFileSync(path.join(root, '.worklog', 'tmp-worktrees', 'PROCESS_LIFECYCLE.md'), staleText);
    writeFileSync(path.join(root, 'docs', 'kept.md'), 'current wording');

    expect(allMarkdownFiles(root).map((file) => path.relative(root, file))).toEqual([
      path.join('docs', 'kept.md'),
    ]);
  });

  it('honours the exception set for the authoritative document', () => {
    mkdirSync(path.join(root, 'docs'), { recursive: true });
    writeFileSync(path.join(root, 'docs', 'PROCESS_LIFECYCLE.md'), staleText);

    expect(
      findStaleSingleSigtermOffenders(root, new Set([path.join(root, 'docs', 'PROCESS_LIFECYCLE.md')])),
    ).toEqual([]);
    expect(findStaleSingleSigtermOffenders(root)).toEqual([path.join('docs', 'PROCESS_LIFECYCLE.md')]);
  });
});
