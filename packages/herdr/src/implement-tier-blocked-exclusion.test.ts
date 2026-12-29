/**
 * End-to-end fixture test for the implement tier's dependency-blocked
 * exclusion (WL-0MSMYP1CB003XVTZ, closes the parent AC8 coverage gap):
 * creates a REAL blocked fixture in a temp worklog and proves the exact
 * implement-tier invocation — `wl next --stage plan_complete --risk low
 * --effort small -n 10 --json` (packages/herdr/src/index.ts
 * getNextImplementCandidate) — never yields the dependency-blocked item.
 * Feeding the real CLI output through the implement tier's own parser
 * (`parseImplementCandidatesOutput`) and selector
 * (`selectImplementCandidate`) proves a blocked candidate can never be
 * dispatched.
 */

import * as path from 'path';
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execAsync, writeConfig, writeInitSemaphore, cliPath } from '../../../tests/cli/cli-helpers.js';
import { runInProcess } from '../../../tests/cli/cli-inproc.js';
import { createTempDir, cleanupTempDir } from '../../../tests/test-utils.js';
import { parseImplementCandidatesOutput, selectImplementCandidate } from './downtime-worker.js';

/**
 * Build a CLI command pinned explicitly to `worklogDir` via `--worklog-dir`.
 * The explicit flag (flag > env > cwd) keeps every fixture invocation in its
 * own temp store even when an invoking driven session exports
 * `WL_WORKLOG_DIR`, or the cwd resolves elsewhere.
 */
function cliCommandForStore(worklogDir: string, args: string[]): string {
  return `tsx ${cliPath} --worklog-dir ${worklogDir} ${args.join(' ')}`;
}

describe('implement tier dependency-blocked exclusion (fixture, WL-0MSMYP1CB003XVTZ)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = createTempDir();
    writeConfig(tempDir, 'Test Project', 'TEST');
    writeInitSemaphore(tempDir);
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  function fixtureWorklogDir(): string {
    return path.join(tempDir, '.worklog');
  }

  async function createItemGetId(args: string[]): Promise<string> {
    const { stdout } = await execAsync(cliCommandForStore(fixtureWorklogDir(), ['--json', 'create', ...args]), {
      cwd: tempDir,
    });
    const parsed = JSON.parse(stdout);
    return parsed.workItem.id;
  }

  it(
    'the implement-tier invocation never yields a dependency-blocked candidate, so dispatch can never select one',
    async () => {
      // Fixture: a high-priority eligible blocker and an eligible item that
      // depends on it. While the blocker is open, the dependent is
      // dependency-blocked and must be excluded by wl next's default
      // (includeBlocked=false) — the same exclusion the implement tier
      // relies on (never passing --include-blocked).
      const blockerId = await createItemGetId(['-t', '"Blocker"', '-p', 'high', '--stage', 'plan_complete', '--risk', 'Low', '--effort', 'Small', '--no-re-sort']);
      const blockedId = await createItemGetId(['-t', '"Blocked"', '--stage', 'plan_complete', '--risk', 'Low', '--effort', 'Small', '--no-re-sort']);
      await execAsync(cliCommandForStore(fixtureWorklogDir(), ['--json', 'dep', 'add', blockedId, blockerId]), {
        cwd: tempDir,
      });

      // The exact implement-tier invocation (packages/herdr/src/index.ts).
      const { stdout } = await execAsync(
        cliCommandForStore(fixtureWorklogDir(), [
          '--json',
          'next',
          '--stage',
          'plan_complete',
          '--risk',
          'low',
          '--effort',
          'small',
          '-n',
          '10',
        ]),
        { cwd: tempDir },
      );

      // Feed the real CLI output through the implement tier's own parser
      // and selector — the blocked candidate must never reach dispatch.
      const candidates = parseImplementCandidatesOutput(stdout);
      expect(candidates).not.toBeNull();
      const ids = (candidates ?? []).map((c) => c.id);
      expect(ids).toContain(blockerId);
      expect(ids).not.toContain(blockedId);

      const selected = selectImplementCandidate(candidates ?? [], new Set());
      expect(selected).not.toBeNull();
      expect(selected?.id).toBe(blockerId);
      expect(selected?.id).not.toBe(blockedId);
    },
    60_000,
  );

  it(
    'pins the fixture rows to its temp store even when WL_WORKLOG_DIR points at another store',
    async () => {
      // Regression for the 2026-12-15/16 leak: driven sessions export
      // WL_WORKLOG_DIR, which outranks cwd discovery. The fixture's explicit
      // --worklog-dir pin must keep its rows in the temp store regardless.
      const sentinelDir = createTempDir();
      try {
        writeConfig(sentinelDir, 'Sentinel Project', 'SENT');
        writeInitSemaphore(sentinelDir);
        const sentinelWorklogDir = path.join(sentinelDir, '.worklog');
        await execAsync(
          cliCommandForStore(sentinelWorklogDir, ['--json', 'create', '-t', '"Sentinel item"', '--no-re-sort']),
          { cwd: sentinelDir },
        );
        const listSentinel = async () => {
          const { stdout } = await execAsync(cliCommandForStore(sentinelWorklogDir, ['--json', 'list']), {
            cwd: sentinelDir,
          });
          return (JSON.parse(stdout).workItems as Array<{ id: string }>).map((item) => item.id);
        };
        const sentinelBefore = await listSentinel();
        expect(sentinelBefore.length).toBeGreaterThan(0);

        const originalWorklogDir = process.env.WL_WORKLOG_DIR;
        process.env.WL_WORKLOG_DIR = sentinelWorklogDir;
        let blockerId: string;
        let blockedId: string;
        try {
          // Drive the fixture's command builder through runInProcess WITHOUT
          // execAsync's WL_WORKLOG_DIR scrub, so the inherited pointer is live:
          // only the explicit --worklog-dir pin can keep the rows in tempDir.
          const blocker = await runInProcess(
            cliCommandForStore(fixtureWorklogDir(), [
              '--json',
              'create',
              '-t',
              '"Blocker"',
              '-p',
              'high',
              '--stage',
              'plan_complete',
              '--risk',
              'Low',
              '--effort',
              'Small',
              '--no-re-sort',
            ]),
          );
          blockerId = JSON.parse(blocker.stdout).workItem.id;
          const blocked = await runInProcess(
            cliCommandForStore(fixtureWorklogDir(), [
              '--json',
              'create',
              '-t',
              '"Blocked"',
              '--stage',
              'plan_complete',
              '--risk',
              'Low',
              '--effort',
              'Small',
              '--no-re-sort',
            ]),
          );
          blockedId = JSON.parse(blocked.stdout).workItem.id;
        } finally {
          if (originalWorklogDir === undefined) delete process.env.WL_WORKLOG_DIR;
          else process.env.WL_WORKLOG_DIR = originalWorklogDir;
        }

        expect(blockedId).not.toBe(blockerId);
        const sentinelAfter = await listSentinel();
        expect(sentinelAfter).toEqual(sentinelBefore);

        const { stdout: fixtureListStdout } = await execAsync(
          cliCommandForStore(fixtureWorklogDir(), ['--json', 'list']),
          { cwd: tempDir },
        );
        const fixtureIds = (JSON.parse(fixtureListStdout).workItems as Array<{ id: string }>).map(
          (item) => item.id,
        );
        expect(fixtureIds).toEqual(expect.arrayContaining([blockerId, blockedId]));
      } finally {
        cleanupTempDir(sentinelDir);
      }
    },
    60_000,
  );
});
