/**
 * CLI e2e tests for FTS index freshness + query-error surfacing
 * (WL-0MSLW8UCP001771K).
 *
 *   - `wl search` finds freshly imported / created items without a manual
 *     `--rebuild-index` (upstream: import()/upsertItems() now upsert FTS rows).
 *   - Punctuated unquoted queries (e.g. `v0.1.11`) are auto-quoted as a
 *     phrase and surface a visible warning in both human and JSON output
 *     (never a silent empty result list).
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { writeConfig, writeInitSemaphore } from './cli-helpers.js';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import { runCliProcess } from './cli-bundle.js';

function runCli(
  args: string[],
  cwd: string,
): { stdout: string; stderr: string; status: number | null } {
  return runCliProcess(args, { cwd });
}

function setup(): string {
  const tempDir = createTempDir();
  writeConfig(tempDir, 'Search FTS Freshness', 'SFF');
  writeInitSemaphore(tempDir);
  return tempDir;
}

describe('wl search — FTS freshness & query-error surfacing', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = setup();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  it('finds a freshly created punctate item without rebuilding the index', () => {
    // Create an item whose title contains a version string
    const create = runCli(['create', '-t', 'Release v0.1.11'], tempDir);
    expect(create.status).toBe(0);

    // Searching the unquoted punctuated term must NOT be a silent no-match:
    // the item is found (fresh FTS index) and a warning is issued.
    const search = runCli(['search', 'v0.1.11'], tempDir);
    expect(search.status).toBe(0);
    expect(search.stdout).toContain('Release v0.1.11');
    expect(search.stdout.toLowerCase()).toContain('auto-quoted');
  });

  it('surfaces the auto-quote warning in JSON output', () => {
    const create = runCli(['create', '-t', 'Release v0.1.11'], tempDir);
    expect(create.status).toBe(0);

    const search = runCli(['search', 'v0.1.11', '--json'], tempDir);
    expect(search.status).toBe(0);
    const parsed = JSON.parse(search.stdout);
    expect(parsed.success).toBe(true);
    expect(parsed.count).toBeGreaterThanOrEqual(1);
    expect(parsed.warning).toBeDefined();
    expect(String(parsed.warning).toLowerCase()).toContain('auto-quoted');
  });

  it('does not warn for valid quoted-phrase searches', () => {
    const create = runCli(['create', '-t', 'Release v0.1.11'], tempDir);
    expect(create.status).toBe(0);

    const search = runCli(['search', '"v0.1.11"', '--json'], tempDir);
    expect(search.status).toBe(0);
    const parsed = JSON.parse(search.stdout);
    expect(parsed.count).toBeGreaterThanOrEqual(1);
    expect(parsed.warning).toBeUndefined();
  });

  it('returns genuine empty results without a warning', () => {
    const create = runCli(['create', '-t', 'Some work item'], tempDir);
    expect(create.status).toBe(0);

    const search = runCli(['search', 'zzzznonexistentkeyword', '--json'], tempDir);
    expect(search.status).toBe(0);
    const parsed = JSON.parse(search.stdout);
    expect(parsed.count).toBe(0);
    expect(parsed.warning).toBeUndefined();
  });

  it('finds items imported via JSONL without a manual index rebuild', () => {
    // Build a minimal JSONL file and `wl sync-import`/import it.
    const itemId = 'SFF-0000000000000001';
    const item = {
      id: itemId,
      title: 'Imported fresh item',
      description: 'brought in via import',
      status: 'open',
      priority: 'medium',
      sortIndex: 1,
      tags: ['fresh'],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const jsonl = tempDir + '/import.jsonl';
    fs.writeFileSync(jsonl, JSON.stringify(item) + '\n');

    const imp = runCli(['import', '--file', jsonl], tempDir);
    expect(imp.status).toBe(0);

    const search = runCli(['search', 'imported fresh', '--json'], tempDir);
    expect(search.status).toBe(0);
    const parsed = JSON.parse(search.stdout);
    expect(parsed.count).toBeGreaterThanOrEqual(1);
    const ids = parsed.workItems.map((r: { id: string }) => r.id);
    expect(ids).toContain(itemId);
  });
});

/**
 * Soft-deleted row exclusion alignment (WL-0MY8U4KW40049QXH, parent AC4).
 *
 * `isSoftDeleted()` is the shared definition of "soft-deleted": `status ===
 * 'deleted'` OR a non-empty `deletedBy`. `wl search` must exclude every row
 * matching it by default and return them with `--deleted`.
 *
 * Both specs below are RED-pinned with `it.fails(...)` (repo convention):
 * `deleteSingle` removes the FTS row, so `--deleted` currently cannot return a
 * `status = 'deleted'` item, and `searchFts` filters only `status != 'deleted'`,
 * so a row with a live status and a non-empty `deletedBy` still surfaces in
 * default search. The list/search alignment child (`WL-0MY8U4RUH008OND6`) flips
 * `it.fails(` -> `it(` once search honours the shared `isSoftDeleted`
 * definition in both directions.
 */
describe('wl search — soft-deleted row exclusion (AC4)', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = setup();
  });

  afterEach(() => {
    cleanupTempDir(tempDir);
  });

  function createItem(title: string): string {
    const res = runCli(['--json', 'create', '-t', title], tempDir);
    expect(res.status).toBe(0);
    return JSON.parse(res.stdout).workItem.id;
  }

  function searchIds(token: string, extra: string[] = []): string[] {
    const res = runCli(['--json', 'search', token, ...extra], tempDir);
    expect(res.status).toBe(0);
    return (JSON.parse(res.stdout).workItems ?? []).map((w: { id: string }) => w.id);
  }

  it.fails('excludes a status=deleted row by default and returns it with --deleted', () => {
    const id = createItem('Tombstoned searchable qzzdeletedtoken');
    const del = runCli(
      ['--json', 'delete', id, '--no-sync', '--deleted-by', 'ghost@example.com'],
      tempDir,
    );
    expect(del.status).toBe(0);

    expect(searchIds('qzzdeletedtoken')).not.toContain(id);
    expect(searchIds('qzzdeletedtoken', ['--deleted'])).toContain(id);
  });

  it.fails('excludes a deletedBy-only row (non-deleted status) by default and returns it with --deleted', () => {
    const id = createItem('Quarantined searchable qzztombstonetoken');
    // Administrative attribution write: the row keeps a live status but is
    // soft-deleted per the shared `isSoftDeleted` predicate.
    const upd = runCli(['--json', 'update', id, '--deleted-by', 'ghost@example.com'], tempDir);
    expect(upd.status).toBe(0);

    const shown = JSON.parse(runCli(['--json', 'show', id], tempDir).stdout).workItem;
    expect(shown.status).not.toBe('deleted');
    expect(shown.deletedBy).toBe('ghost@example.com');

    expect(searchIds('qzztombstonetoken')).not.toContain(id);
    expect(searchIds('qzztombstonetoken', ['--deleted'])).toContain(id);
  });
});
