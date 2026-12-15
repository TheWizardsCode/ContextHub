/**
 * Tests for the `wl unlock` CLI command.
 *
 * TDD: These tests are written first; the command implementation follows.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  cliPath,
  execAsync,
  enterTempDir,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from './cli-helpers.js';
import type { FileLockInfo } from '../../src/file-lock.js';

describe('wl unlock', () => {
  let tempState: { tempDir: string; originalCwd: string };
  let lockPath: string;
  let publishLockPath: string;

  beforeEach(() => {
    tempState = enterTempDir();
    writeConfig(tempState.tempDir, 'Test Project', 'TEST');
    writeInitSemaphore(tempState.tempDir);
    lockPath = path.join(tempState.tempDir, '.worklog', 'worklog-data.jsonl.lock');
    publishLockPath = path.join(tempState.tempDir, '.worklog', 'worklog-data.jsonl.publish.lock');
  });

  afterEach(() => {
    leaveTempDir(tempState);
  });

  // -----------------------------------------------------------------------
  // No lock file present
  // -----------------------------------------------------------------------
  it('should print no lock file found when none exists (text mode)', async () => {
    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toMatch(/no lock file found/i);
  });

  it('should return success JSON when no lock file exists', async () => {
    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(false);
    // Both lock files are reported even when absent, so JSON consumers can
    // see which lock the two-lock model inspects.
    expect(result.locks.map((l: { kind: string }) => l.kind)).toEqual(['mutation', 'publishing']);
    expect(result.locks.every((l: { found: boolean }) => l.found === false)).toBe(true);
  });

  // -----------------------------------------------------------------------
  // Lock file with valid metadata
  // -----------------------------------------------------------------------
  it('should display lock metadata and remove with --force', async () => {
    const lockInfo: FileLockInfo = {
      pid: 99999,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    };
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo));

    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toContain('PID 99999');
    expect(stdout).toContain(os.hostname());
    expect(stdout).toMatch(/removed/i);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should return metadata in JSON mode with --force', async () => {
    const lockInfo: FileLockInfo = {
      pid: 99999,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 2 * 60 * 1000).toISOString(),
    };
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo));

    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(true);
    expect(result.removed).toBe(true);
    expect(result.lockInfo.pid).toBe(99999);
    expect(result.lockInfo.hostname).toBe(os.hostname());
    expect(result.lockInfo.acquiredAt).toBeTruthy();
    expect(result.lockInfo.age).toMatch(/ago|just now/);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Corrupted lock file
  // -----------------------------------------------------------------------
  it('should handle corrupted lock file and remove with --force', async () => {
    fs.writeFileSync(lockPath, 'not-valid-json!!!');

    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toMatch(/corrupted/i);
    expect(stdout).toMatch(/removed/i);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should return corrupted status in JSON with --force', async () => {
    fs.writeFileSync(lockPath, '');

    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(true);
    expect(result.removed).toBe(true);
    expect(result.corrupted).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // -----------------------------------------------------------------------
  // --force flag removes without prompting
  // -----------------------------------------------------------------------
  it('should remove the lock file without interactive prompt when --force is used', async () => {
    const lockInfo: FileLockInfo = {
      pid: process.pid,
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
    };
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo));

    // --force should succeed without stdin input
    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.removed).toBe(true);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // -----------------------------------------------------------------------
  // PID alive warning
  // -----------------------------------------------------------------------
  it('should warn when lock is held by a live PID', async () => {
    const lockInfo: FileLockInfo = {
      pid: process.pid, // current process — definitely alive
      hostname: os.hostname(),
      acquiredAt: new Date().toISOString(),
    };
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo));

    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toMatch(/still running|alive|active/i);
    expect(stdout).toMatch(/removed/i);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  it('should indicate PID is not running when dead', async () => {
    const lockInfo: FileLockInfo = {
      pid: 99999, // almost certainly not running
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 60000).toISOString(),
    };
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo));

    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toMatch(/not running|no longer running|dead/i);
    expect(fs.existsSync(lockPath)).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Two-lock model: the publishing lock is inspected and removed too
  // -----------------------------------------------------------------------
  it('should inspect and remove both lock files with --force', async () => {
    const lockInfo = (pid: number): FileLockInfo => ({
      pid,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 5 * 60 * 1000).toISOString(),
    });
    fs.writeFileSync(lockPath, JSON.stringify(lockInfo(99999)));
    fs.writeFileSync(publishLockPath, JSON.stringify(lockInfo(99998)));

    const { stdout } = await execAsync(`tsx ${cliPath} unlock --force`);
    expect(stdout).toMatch(/mutation/i);
    expect(stdout).toMatch(/publishing/i);
    expect(stdout).toMatch(/PID 99999/);
    expect(stdout).toMatch(/PID 99998/);
    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(publishLockPath)).toBe(false);
  });

  it('should name both lock files found and removed in JSON output', async () => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999, hostname: os.hostname(), acquiredAt: new Date().toISOString() }));
    fs.writeFileSync(publishLockPath, JSON.stringify({ pid: 99998, hostname: os.hostname(), acquiredAt: new Date().toISOString() }));

    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(true);
    expect(result.removed).toBe(true);

    const byKind = Object.fromEntries(
      result.locks.map((l: { kind: string }) => [l.kind, l]),
    ) as Record<string, { path: string; found: boolean; removed: boolean; lockInfo?: { pid: number } }>;
    expect(byKind.mutation.found).toBe(true);
    expect(byKind.mutation.removed).toBe(true);
    expect(byKind.mutation.lockInfo?.pid).toBe(99999);
    expect(byKind.publishing.found).toBe(true);
    expect(byKind.publishing.removed).toBe(true);
    expect(byKind.publishing.lockInfo?.pid).toBe(99998);
    expect(byKind.publishing.path).toContain('.publish.lock');

    expect(fs.existsSync(lockPath)).toBe(false);
    expect(fs.existsSync(publishLockPath)).toBe(false);
  });

  it('should recover a stale publishing lock even when no mutation lock exists', async () => {
    const lockInfo: FileLockInfo = {
      pid: 99998,
      hostname: os.hostname(),
      acquiredAt: new Date(Date.now() - 60 * 1000).toISOString(),
    };
    fs.writeFileSync(publishLockPath, JSON.stringify(lockInfo));

    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(true);
    expect(result.removed).toBe(true);

    const publishing = result.locks.find((l: { kind: string }) => l.kind === 'publishing');
    expect(publishing.found).toBe(true);
    expect(publishing.removed).toBe(true);
    const mutation = result.locks.find((l: { kind: string }) => l.kind === 'mutation');
    expect(mutation.found).toBe(false);
    expect(mutation.removed).toBe(false);

    expect(fs.existsSync(publishLockPath)).toBe(false);
  });

  it('should remove a corrupted publishing lock with --force', async () => {
    fs.writeFileSync(publishLockPath, 'not-valid-json!!!');

    const { stdout } = await execAsync(`tsx ${cliPath} --json unlock --force`);
    const result = JSON.parse(stdout);
    expect(result.success).toBe(true);
    expect(result.lockFound).toBe(true);
    expect(result.removed).toBe(true);
    expect(result.corrupted).toBe(true);

    const publishing = result.locks.find((l: { kind: string }) => l.kind === 'publishing');
    expect(publishing.corrupted).toBe(true);
    expect(publishing.removed).toBe(true);
    expect(fs.existsSync(publishLockPath)).toBe(false);
  });

  // -----------------------------------------------------------------------
  // Command is registered
  // -----------------------------------------------------------------------
  it('should appear in wl --help output', async () => {
    const { stdout } = await execAsync(`tsx ${cliPath} --help`);
    expect(stdout).toContain('unlock');
  });
});
