/**
 * Regression: `wl delete` auto-sync must honour the project's
 * `syncAllowedAuthors` allow-list (WL-0MWRQYK3X007RQ1T).
 *
 * The delete auto-sync calls the internal `performSync`, and before this fix
 * it did not forward `allowedAuthors`/`allowForeignAuthor` from
 * `getSyncDefaults()`. The author-identity gate therefore ran in *strict*
 * mode and refused any incoming commit authored by an allow-listed identity
 * — the exact false-refusal reported against the SorraAgents store.
 *
 * The tests drive the real CLI (`src/cli.ts`) against the mock git, seeding
 * the gate's inputs the same way `sync-author-gate.test.ts` does:
 *   - `.git/worklog-log-commits` — `git log` commit+author store
 *     (lines "<hash> <email|-> <state>")
 *   - `.git/user-email`           — `git config user.email` get-form
 *   - `.worklog/config.yaml`      — `syncAllowedAuthors` allow-list
 *
 * Scenarios:
 *   (allow-listed)  a commit authored by an allow-listed identity merges with
 *                   no identity-gate refusal — the buggy code refuses it.
 *   (strict)        with `syncAllowedAuthors: []` a foreign author is still
 *                   refused, warns, and does NOT abort the delete.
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

describe('wl delete auto-sync — honours syncAllowedAuthors (WL-0MWRQYK3X007RQ1T)', () => {
  let repoA: string; // target project / store (prefix DEL)
  let repoB: string; // "remote" whose ref repoA syncs

  beforeEach(() => {
    repoA = createTempDir();
    repoB = createTempDir();
    for (const repo of [repoA, repoB]) {
      fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    }
    writeConfig(repoA, 'Delete Allow-List Test', 'DEL');
    writeInitSemaphore(repoA);
    // Point repoA's remote at repoB so the mock git fetch reads repoB's .worklog.
    fs.writeFileSync(path.join(repoA, '.git', 'remote_origin'), repoB, 'utf8');
    // Configured store identity (the gate compares incoming authors against this).
    writeUserEmail(repoA, OWN_EMAIL);

    // Seed the "remote" with an item so a successful pull has something to merge.
    fs.mkdirSync(path.join(repoB, '.worklog'), { recursive: true });
    fs.writeFileSync(
      path.join(repoB, '.worklog', 'worklog-data.jsonl'),
      `${jsonlLine('workitem', makeItem('DEL-100', 'Remote item'))}\n`,
      'utf8'
    );
  });

  afterEach(() => {
    cleanupTempDir(repoA);
    cleanupTempDir(repoB);
  });

  async function createItem(title: string): Promise<string> {
    const created = await execWithInput(
      `tsx ${cliPath} --json --worklog-dir ${repoA}/.worklog create -t "${title}"`,
      '',
      { cwd: repoA, timeout: 60000 }
    );
    expect(created.exitCode, `${created.stdout}\n${created.stderr}`).toBe(0);
    return JSON.parse(created.stdout).workItem.id as string;
  }

  async function deleteItem(
    id: string,
    extraArgs = ''
  ): Promise<{ stdout: string; stderr: string; exitCode: number | null }> {
    return execWithInput(
      `tsx ${cliPath} --json --worklog-dir ${repoA}/.worklog delete ${id}${extraArgs ? ` ${extraArgs}` : ''}`,
      '',
      { cwd: repoA, timeout: 60000 }
    );
  }

  it('merges a commit authored by an allow-listed identity without a gate refusal', async () => {
    appendConfig(repoA, ['syncAllowedAuthors:', `  - ${ALLOWED_EMAIL}`]);
    writeLogCommits(repoA, [['d3l3t301', ALLOWED_EMAIL, 'new']]);

    const id = await createItem('Delete me (allow-listed author)');
    const result = await deleteItem(id);
    const output = `${result.stdout}\n${result.stderr}`;

    // The delete itself always succeeds (sync failure never aborts it).
    expect(JSON.parse(result.stdout).success, output).toBe(true);

    // RED on the buggy code: strict mode refuses the allow-listed author and
    // the warning names it. GREEN after forwarding the allow-list.
    expect(output, output).not.toContain('author-identity gate');
    expect(output, output).not.toContain(ALLOWED_EMAIL);
  }, 90000);

  it('still refuses a foreign author in strict mode; warns but does not abort the delete', async () => {
    // Explicit strict mode — an empty allow-list must never widen the gate.
    appendConfig(repoA, ['syncAllowedAuthors: []']);
    writeLogCommits(repoA, [['f0r31gn01', FOREIGN_EMAIL, 'new']]);

    const id = await createItem('Delete me (strict mode)');
    const result = await deleteItem(id);
    const output = `${result.stdout}\n${result.stderr}`;

    // Mutation is not aborted by the refusal.
    expect(JSON.parse(result.stdout).success, output).toBe(true);
    // The gate refuses, the warning is printed, and the foreign author is named.
    expect(output, output).toContain('auto-sync after delete failed');
    expect(output, output).toContain('author-identity gate');
    expect(output, output).toContain(FOREIGN_EMAIL);

    // The item really is deleted locally despite the refused sync.
    const shown = await execWithInput(
      `tsx ${cliPath} --json --worklog-dir ${repoA}/.worklog show ${id}`,
      '',
      { cwd: repoA, timeout: 30000 }
    );
    expect(shown.exitCode, `${shown.stdout}\n${shown.stderr}`).toBe(0);
    expect(JSON.parse(shown.stdout).workItem.status).toBe('deleted');
  }, 90000);

  it('--no-sync skips the synchronous auto-sync entirely', async () => {
    // Even with a foreign author seeded, --no-sync must not run the gate.
    writeLogCommits(repoA, [['f0r31gn02', FOREIGN_EMAIL, 'new']]);

    const id = await createItem('Delete me (no-sync)');
    const result = await deleteItem(id, '--no-sync');
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);
    expect(output, output).not.toContain('auto-sync');
    expect(output, output).not.toContain('author-identity gate');
  }, 90000);

  it('refuses an empty author unconditionally, even with a populated allow-list', async () => {
    appendConfig(repoA, ['syncAllowedAuthors:', `  - ${ALLOWED_EMAIL}`]);
    writeLogCommits(repoA, [['3mpty4uth', '', 'new']]);

    const id = await createItem('Delete me (empty author)');
    const result = await deleteItem(id);
    const output = `${result.stdout}\n${result.stderr}`;

    expect(JSON.parse(result.stdout).success, output).toBe(true);
    expect(output, output).toContain('auto-sync after delete failed');
    expect(output, output).toContain('author-identity gate');
  }, 90000);
});
