/**
 * Regression: `wl undelete` auto-sync must honour the project's
 * `syncAllowedAuthors` allow-list (WL-0MWRQYK3X007RQ1T).
 *
 * The restore auto-sync calls the internal `performSync`, and before this fix
 * it did not forward `allowedAuthors`/`allowForeignAuthor` from
 * `getSyncDefaults()`. The author-identity gate therefore ran in *strict*
 * mode and refused any incoming commit authored by an allow-listed identity —
 * the same false refusal `wl delete` exhibited.
 *
 * The tests drive the real CLI against the mock git, seeding the gate's inputs
 * the same way `sync-author-gate.test.ts` does:
 *   - `.git/worklog-log-commits` — `git log` commit+author store
 *     (lines "<hash> <email|-> <state>")
 *   - `.git/user-email`           — `git config user.email` get-form
 *   - `.worklog/config.yaml`      — `syncAllowedAuthors` allow-list
 *
 * Each scenario first soft-deletes the item with `--no-sync` (so the restore
 * is the only auto-sync in play).
 *
 * Scenarios:
 *   (allow-listed)  a commit authored by an allow-listed identity merges with
 *                   no identity-gate refusal — the buggy code refuses it.
 *   (strict)        with `syncAllowedAuthors: []` a foreign author is still
 *                   refused, warns, and does NOT abort the restore.
 *   (--no-sync)     skips the auto-sync entirely (no gate, no warning).
 *   (empty-email)   an empty author is refused unconditionally, even with a
 *                   populated allow-list (the allow-list can never admit it).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { execWithInput, writeConfig, writeInitSemaphore, cliPath } from './cli-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';

const OWN_EMAIL = '250240+SorraTheOrc@users.noreply.github.com';
const ALLOWED_EMAIL = 'sorra@thewizardscode.com';
const FOREIGN_EMAIL = 'intruder@example.com';

function makeItem(id: string, title: string): Record<string, unknown> {
  return {
    id,
    title,
    description: '',
    status: 'open',
    priority: 'medium',
    sortIndex: 0,
    parentId: null,
    createdAt: '2024-01-01T00:00:00.000Z',
    updatedAt: '2024-01-01T00:00:00.000Z',
    tags: [],
    assignee: '',
    stage: '',
    issueType: '',
    createdBy: '',
    deletedBy: '',
    deleteReason: '',
    risk: '',
    effort: '',
  };
}

function jsonlLine(type: string, data: unknown): string {
  return JSON.stringify({ data, type });
}

/** Seed the mock `git log` commit store (lines "<hash> <email|-> <state>"). */
function writeLogCommits(repo: string, lines: Array<[hash: string, email: string, state: 'new' | 'synced']>): void {
  const content = lines
    .map(([hash, email, state]) => `${hash} ${email === '' ? '-' : email} ${state}`)
    .join('\n');
  fs.writeFileSync(path.join(repo, '.git', 'worklog-log-commits'), `${content}\n`, 'utf8');
}

/** Seed the mock `git config user.email` get-form value. */
function writeUserEmail(repo: string, email: string): void {
  fs.writeFileSync(path.join(repo, '.git', 'user-email'), `${email}\n`, 'utf8');
}

/** Append YAML lines to repoA's `.worklog/config.yaml`. */
function appendConfig(repo: string, lines: string[]): void {
  const configPath = path.join(repo, '.worklog', 'config.yaml');
  const base = fs.readFileSync(configPath, 'utf8');
  fs.writeFileSync(configPath, `${base}\n${lines.join('\n')}\n`, 'utf8');
}

describe('wl undelete auto-sync — honours syncAllowedAuthors (WL-0MWRQYK3X007RQ1T)', () => {
  let repoA: string; // target project / store (prefix UDL)
  let repoB: string; // "remote" whose ref repoA syncs

  beforeEach(() => {
    repoA = createTempDir();
    repoB = createTempDir();
    for (const repo of [repoA, repoB]) {
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    }
    writeConfig(repoA, 'Undelete Allow-List Test', 'UDL');
    writeInitSemaphore(repoA);
    // Point repoA's remote at repoB so the mock git fetch reads repoB's .worklog.
    fs.writeFileSync(path.join(repoA, '.git', 'remote_origin'), repoB, 'utf8');
    // Configured store identity (the gate compares incoming authors against this).
    writeUserEmail(repoA, OWN_EMAIL);

    // Seed the "remote" with an item so a successful pull has something to merge.
    fs.mkdirSync(path.join(repoB, '.worklog'), { recursive: true });
    fs.writeFileSync(
      path.join(repoB, '.worklog', 'worklog-data.jsonl'),
      `${jsonlLine('workitem', makeItem('UDL-100', 'Remote item'))}\n`,
      'utf8'
    );
  });

  afterEach(() => {
    cleanupTempDir(repoA);
    cleanupTempDir(repoB);
  });

  async function run(args: string, timeout = 60000): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return execWithInput(
      `tsx ${cliPath} --json --worklog-dir ${repoA}/.worklog ${args}`,
      '',
      { cwd: repoA, timeout }
    );
  }

  /** Create an item, then soft-delete it with --no-sync so the restore is the only auto-sync. */
  async function createAndSoftDelete(title: string): Promise<string> {
    const created = await run(`create -t "${title}"`);
    expect(created.exitCode, `${created.stdout}\n${created.stderr}`).toBe(0);
    const id = JSON.parse(created.stdout).workItem.id as string;

    const deleted = await run(`delete ${id} --no-sync`);
    expect(deleted.exitCode, `${deleted.stdout}\n${deleted.stderr}`).toBe(0);
    return id;
  }

  it('merges a commit authored by an allow-listed identity without a gate refusal', async () => {
    appendConfig(repoA, ['syncAllowedAuthors:', `  - ${ALLOWED_EMAIL}`]);
    const id = await createAndSoftDelete('Restore me (allow-listed author)');
    writeLogCommits(repoA, [['und3l301', ALLOWED_EMAIL, 'new']]);

    const result = await run(`undelete ${id}`);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);

    // RED on the buggy code: strict mode refuses the allow-listed author and
    // the warning names it. GREEN after forwarding the allow-list.
    expect(output, output).not.toContain('author-identity gate');
    expect(output, output).not.toContain(ALLOWED_EMAIL);
  }, 90000);

  it('still refuses a foreign author in strict mode; warns but does not abort the restore', async () => {
    appendConfig(repoA, ['syncAllowedAuthors: []']);
    const id = await createAndSoftDelete('Restore me (strict mode)');
    writeLogCommits(repoA, [['f0r31gn11', FOREIGN_EMAIL, 'new']]);

    const result = await run(`undelete ${id}`);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);
    expect(output, output).toContain('auto-sync after undelete failed');
    expect(output, output).toContain('author-identity gate');
    expect(output, output).toContain(FOREIGN_EMAIL);

    // The item really is restored locally despite the refused sync.
    const shown = await run(`show ${id}`, 30000);
    expect(shown.exitCode, `${shown.stdout}\n${shown.stderr}`).toBe(0);
    expect(JSON.parse(shown.stdout).workItem.status).not.toBe('deleted');
  }, 90000);

  it('--no-sync skips the synchronous auto-sync entirely', async () => {
    const id = await createAndSoftDelete('Restore me (no-sync)');
    writeLogCommits(repoA, [['f0r31gn12', FOREIGN_EMAIL, 'new']]);

    const result = await run(`undelete ${id} --no-sync`);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);
    expect(output, output).not.toContain('auto-sync');
    expect(output, output).not.toContain('author-identity gate');
  }, 90000);

  it('refuses an empty author unconditionally, even with a populated allow-list', async () => {
    appendConfig(repoA, ['syncAllowedAuthors:', `  - ${ALLOWED_EMAIL}`]);
    const id = await createAndSoftDelete('Restore me (empty author)');
    writeLogCommits(repoA, [['3mpty4ut2', '', 'new']]);

    const result = await run(`undelete ${id}`);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);
    expect(output, output).toContain('auto-sync after undelete failed');
    expect(output, output).toContain('author-identity gate');
  }, 90000);
});
