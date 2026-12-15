/**
 * Push serialisation documentation tests (WL-0MXII08DM008COOR, parent
 * WL-0MXI99AT7009BWO3).
 *
 * This work item is documentation-only, so the documented contract IS the
 * behaviour under test. These assertions pin the facts an operator must be
 * able to find without reading the source:
 *
 *  - CONFIG.md's `syncMaxConcurrentPushes` section (default, type, env
 *    override, rejection rules, worked example of raising it to 2),
 *  - DATA_SYNCING.md's per-host push semaphore section (host scoping, lock
 *    location in the store-independent cache dir, lock-file shape),
 *  - the deferral contract (success, JSONL + watermarks kept,
 *    `sync.summary.pushDeferred` in `--json`, holder in the sync log) with
 *    sample fragments,
 *  - the persistent-deferral troubleshooting entry and stale-lock
 *    reclamation,
 *  - item-id traceability in both docs,
 *  - every documented knob/field/env var exists in the shipped code.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
);

const CONFIG_DOC = path.join(REPO_ROOT, 'CONFIG.md');
const SYNCING_DOC = path.join(REPO_ROOT, 'DATA_SYNCING.md');
const CONFIG_SRC = path.join(REPO_ROOT, 'src', 'config.ts');
const SYNC_DEFAULTS_SRC = path.join(REPO_ROOT, 'src', 'sync-defaults.ts');
const SEMAPHORE_SRC = path.join(REPO_ROOT, 'src', 'sync', 'push-semaphore.ts');
const SYNC_TYPES_SRC = path.join(REPO_ROOT, 'src', 'sync', 'types.ts');
const SYNC_CMD_SRC = path.join(REPO_ROOT, 'src', 'commands', 'sync.ts');

function read(file: string): string {
  return fs.readFileSync(file, 'utf8');
}

const configDoc = read(CONFIG_DOC);
const syncingDoc = read(SYNCING_DOC);

/** Isolate the CONFIG.md push-concurrency section for scoped assertions. */
const configSection = (() => {
  const start = configDoc.indexOf('## Push concurrency limit (`syncMaxConcurrentPushes`)');
  if (start === -1) return '';
  const end = configDoc.indexOf('\n## ', start + 1);
  return configDoc.slice(start, end === -1 ? undefined : end);
})();

/** Isolate the DATA_SYNCING.md push-serialisation section. */
const syncingSection = (() => {
  const start = syncingDoc.indexOf('### Push Serialisation (Per-Host Semaphore)');
  if (start === -1) return '';
  const end = syncingDoc.indexOf('\n### ', start + 1);
  return syncingDoc.slice(start, end === -1 ? undefined : end);
})();

describe('CONFIG.md documents syncMaxConcurrentPushes', () => {
  it('has the section beside the sync timeout sections', () => {
    expect(configSection).not.toBe('');
    const fetchIdx = configDoc.indexOf('## Sync fetch timeout');
    const concurrencyIdx = configDoc.indexOf(
      '## Push concurrency limit (`syncMaxConcurrentPushes`)',
    );
    expect(concurrencyIdx).toBeGreaterThan(fetchIdx);
  });

  it('documents the default, the positive-integer type and the rejection rules', () => {
    expect(configSection).toContain('Default **1**');
    expect(configSection).toContain('positive integer');
    // 0, negatives, fractions, NaN and strings are rejected at load time.
    expect(configSection).toMatch(/`0`, negatives, fractions, `NaN` and strings are rejected/);
  });

  it('documents the env override and its invalid-value handling', () => {
    expect(configSection).toContain('WL_SYNC_MAX_CONCURRENT_PUSHES');
    expect(configSection).toMatch(/ignored so a typo cannot\s+disable the limit/);
  });

  it('includes a worked example of raising the limit to 2', () => {
    expect(configSection).toMatch(/syncMaxConcurrentPushes: 2/);
    expect(configSection).toMatch(/shared or\s+fat uplink/);
  });

  it('cross-references DATA_SYNCING.md and the documentation item id', () => {
    expect(configSection).toContain(
      'DATA_SYNCING.md#push-serialisation-per-host-semaphore',
    );
    expect(configSection).toContain('WL-0MXII08DM008COOR');
  });
});

describe('DATA_SYNCING.md documents the per-host push semaphore', () => {
  it('has the push-serialisation section and the deferral contract heading', () => {
    expect(syncingSection).not.toBe('');
    expect(syncingSection).toContain('#### The deferral contract');
  });

  it('explains the host scoping and the store-independent lock location', () => {
    expect(syncingSection).toContain('host-scoped semaphore');
    // Keyed by remote host, not the store, because contention spans stores.
    expect(syncingSection).toContain('keyed by the **remote host**, not the store');
    expect(syncingSection).toContain('<cache dir>/locks/');
    expect(syncingSection).toContain('~/.cache/wl/locks/');
    expect(syncingSection).toContain('WL_CACHE_DIR');
    expect(syncingSection).toContain('XDG_CACHE_HOME');
    expect(syncingSection).toContain('**not** in the per-store');
  });

  it('documents the lock-file shape so an operator can inspect it', () => {
    expect(syncingSection).toContain('`push-<host>.lock`');
    expect(syncingSection).toContain('`push-<host>.slot-<index>.lock`');
    // JSON holder shape with pid, hostname and acquiredAt.
    expect(syncingSection).toMatch(/"pid": 4242, "hostname": "workhost", "acquiredAt"/);
  });

  it('states that local, file:// and loopback remotes are never limited', () => {
    expect(syncingSection).toMatch(/Local paths, `file:\/\/` remotes and loopback hosts are never\s+limited/);
  });
});

describe('DATA_SYNCING.md documents the deferral surface', () => {
  it('states a deferral is a success that keeps the JSONL and watermarks', () => {
    expect(syncingSection).toContain('exits 0');
    expect(syncingSection).toContain('export watermarks are left untouched');
    expect(syncingSection).toMatch(/coalesces/);
  });

  it('includes a sample --json fragment with sync.summary.pushDeferred', () => {
    expect(syncingSection).toContain('"pushDeferred"');
    expect(syncingSection).toContain('sync.summary');
    // The holder is attributed with pid, hostname and acquiredAt.
    expect(syncingSection).toMatch(/"holder": \{[^}]*"pid"/s);
    expect(syncingSection).toContain('"lockPath"');
  });

  it('includes a sample sync-log line naming the holder', () => {
    expect(syncingSection).toContain('.worklog/logs/sync.log');
    expect(syncingSection).toContain(
      'push deferred: another sync is publishing to git.example.com (held by pid 4242 on workhost since',
    );
    expect(syncingSection).toContain(
      'keeping the local JSONL and leaving export watermarks unmoved for the next sync',
    );
  });

  it('cross-references the item ids for traceability', () => {
    expect(syncingSection).toContain('WL-0MXII08DM008COOR');
    expect(syncingSection).toContain('WL-0MXIHZJ6T003L3I3');
  });
});

describe('DATA_SYNCING.md troubleshooting covers persistent deferrals', () => {
  const troubleshooting = (() => {
    const start = syncingDoc.indexOf('### Troubleshooting');
    if (start === -1) return '';
    const end = syncingDoc.indexOf('\n## ', start + 1);
    return syncingDoc.slice(start, end === -1 ? undefined : end);
  })();

  it('covers "my syncs keep deferring", the holder check and stale reclamation', () => {
    expect(troubleshooting).toContain('My syncs keep deferring (`pushDeferred` in the output)');
    // How to find the holder: inspect the lock file, check the PID is alive.
    expect(troubleshooting).toContain('kill -0 4242');
    expect(troubleshooting).toContain('cat ~/.cache/wl/locks/');
    // Stale locks are reclaimed automatically — no manual cleanup needed.
    expect(troubleshooting).toMatch(/reclaimed automatically/);
    expect(troubleshooting).toContain('age-expires after 5 minutes');
  });
});

describe('every documented knob and field exists in the shipped code', () => {
  it('config field, env override and default are implemented', () => {
    const configSrc = read(CONFIG_SRC);
    const defaultsSrc = read(SYNC_DEFAULTS_SRC);
    expect(configSrc).toContain('syncMaxConcurrentPushes');
    expect(configSrc).toContain('WL_SYNC_MAX_CONCURRENT_PUSHES');
    expect(configSrc).toContain('validateSyncMaxConcurrentPushes');
    expect(configSrc).toContain('resolveSyncMaxConcurrentPushes');
    expect(defaultsSrc).toMatch(/DEFAULT_SYNC_MAX_CONCURRENT_PUSHES = 1/);
  });

  it('the semaphore, lock-file naming and holder shape are implemented', () => {
    const semaphoreSrc = read(SEMAPHORE_SRC);
    expect(semaphoreSrc).toContain('acquirePushSlot');
    expect(semaphoreSrc).toContain('push-${hostFileKey(host)}.lock');
    expect(semaphoreSrc).toContain('push-${hostFileKey(host)}.slot-${index}.lock');
    expect(semaphoreSrc).toContain('formatPushSlotHolder');
    const typesSrc = read(SYNC_TYPES_SRC);
    expect(typesSrc).toContain('pushDeferred?: PushDeferral');
    expect(typesSrc).toContain('acquiredAt');
  });

  it('the sync command emits pushDeferred in the result and the sync log', () => {
    const syncCmdSrc = read(SYNC_CMD_SRC);
    expect(syncCmdSrc).toContain('result.pushDeferred = {');
    expect(syncCmdSrc).toContain('push deferred: another sync is publishing to');
    // The result is surfaced as sync.summary in --json output.
    expect(syncCmdSrc).toMatch(/summary: result/);
  });
});