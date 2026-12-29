/**
 * packages/herdr/src/downtime-watchdog.cli.test.ts — CLI + verdict rendering
 * tests for `scripts/downtime-watchdog.ts` (WL-0MXZCT4BD0088C25).
 *
 * Pins:
 *  - `--json` emits exactly one classified verdict (parseable JSON with
 *    `faultClass`, `stall`, `summary`, `observedAt`, `evidence`);
 *  - the human form names the fault class, stall state and evidence;
 *  - deterministic replay via `--now`;
 *  - argument validation (unknown args, missing values, invalid `--now`);
 *  - the production boundary's mutation seam is a fail-closed read-only no-op.
 */

import { describe, expect, it } from 'vitest';

import {
  AI_HELL_ROOT,
  GOLDEN_LAST_DISPATCH,
} from './__fixtures__/watchdog-golden-corpus.js';
import { classifyWatchdogSnapshot } from './downtime-watchdog.classifier.js';
import { loadGoldenRootStarvationFixture, makeRecordingWatchdogDeps } from './downtime-watchdog.fixtures.js';
import {
  formatWatchdogVerdictHuman,
  formatWatchdogVerdictJson,
} from './downtime-watchdog.js';
import {
  createProductionWatchdogDeps,
  parseWatchdogCliArgs,
  renderWatchdogVerdict,
  runWatchdogCli,
} from '../../../scripts/downtime-watchdog.js';
import type { WatchdogSnapshot } from './downtime-watchdog.types.js';

const NOW = '2026-12-22T14:00:00.000Z';

/** An empty world: every read fails, every source is absent. */
function emptyWorldDeps() {
  return makeRecordingWatchdogDeps({
    readState: async () => null,
    exec: async () => ({ ok: false, stdout: '', stderr: 'absent', exitCode: 1 }),
    httpGet: async () => ({ ok: false, status: 0, body: '' }),
  });
}

describe('CLI — --json and human output over injected deps', () => {
  it('--json prints one parseable classified verdict with evidence', async () => {
    const recorder = emptyWorldDeps();
    const result = await runWatchdogCli(
      ['--json', '--coordination-dir', '/coord', '--root', '/p/alpha', '--now', NOW],
      recorder.deps,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stderr).toBe('');
    const parsed = JSON.parse(result.stdout) as WatchdogSnapshot extends never ? never : {
      faultClass: string;
      stall: boolean;
      observedAt: string;
      summary: string;
      evidence: Record<string, unknown>;
      remediation: Record<string, unknown>;
    };
    expect(parsed.faultClass).toBe('no-leader');
    expect(parsed.stall).toBe(false);
    expect(parsed.observedAt).toBe(NOW);
    expect(parsed.summary.length).toBeGreaterThan(0);
    expect(parsed.evidence).toMatchObject({
      leaderId: null,
      leaseValid: false,
      admissibleOfferCount: 0,
      inFlightPanes: 0,
    });
    expect(parsed.remediation).toMatchObject({ reason: 'dry-run', attempted: false });
    // Strictly read-only end-to-end (dry-run default).
    expect(recorder.mutations).toEqual([]);
  });

  it('human form names the verdict, stall state and evidence fields', async () => {
    const recorder = emptyWorldDeps();
    const result = await runWatchdogCli(
      ['--coordination-dir', '/coord', '--now', NOW],
      recorder.deps,
    );
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain(`Downtime watchdog — ${NOW}`);
    expect(result.stdout).toContain('Verdict: no-leader (not a stall)');
    expect(result.stdout).toContain('Summary:');
    expect(result.stdout).toContain('free slots: unknown');
    expect(result.stdout).toContain('leader: none');
    expect(result.stdout).toContain('holds: none');
  });

  it('--help prints usage and exits 0', async () => {
    const result = await runWatchdogCli(['--help']);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain('Usage: tsx scripts/downtime-watchdog.ts');
  });

  it('rejects unknown arguments with a non-zero exit and usage', async () => {
    const result = await runWatchdogCli(['--bogus']);
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain('unknown argument: --bogus');
    expect(result.stderr).toContain('Usage: tsx scripts/downtime-watchdog.ts');
  });

  it('rejects missing option values and invalid --now timestamps', async () => {
    expect((await runWatchdogCli(['--coordination-dir'])).exitCode).toBe(2);
    expect((await runWatchdogCli(['--proxy-url'])).exitCode).toBe(2);
    expect((await runWatchdogCli(['--root'])).exitCode).toBe(2);
    const invalidNow = await runWatchdogCli(['--now', 'not-a-time']);
    expect(invalidNow.exitCode).toBe(2);
    expect(invalidNow.stderr).toContain('--now is not a valid ISO timestamp');
  });

  it('parses repeatable --root and all options into a typed object', () => {
    const parsed = parseWatchdogCliArgs([
      '--json',
      '--quiet-hours',
      '--root',
      '/p/a',
      '--root',
      '/p/b',
      '--coordination-dir',
      '/coord',
      '--proxy-url',
      'http://proxy.test:8000',
      '--now',
      NOW,
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    expect(parsed.options).toEqual({
      json: true,
      help: false,
      coordinationDir: '/coord',
      proxyUrl: 'http://proxy.test:8000',
      roots: ['/p/a', '/p/b'],
      now: NOW,
      quietHours: true,
      dryRun: true,
      allowedRoots: [],
    });
  });

  it('parses --apply and repeatable --allow-root, with --dry-run restoring the default', async () => {
    const applied = parseWatchdogCliArgs(['--apply', '--allow-root', '/p/a', '--allow-root', '/p/b']);
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(applied.options.dryRun).toBe(false);
    expect(applied.options.allowedRoots).toEqual(['/p/a', '/p/b']);

    const dry = parseWatchdogCliArgs(['--apply', '--dry-run']);
    expect(dry.ok).toBe(true);
    if (!dry.ok) return;
    expect(dry.options.dryRun).toBe(true);

    expect((await runWatchdogCli(['--allow-root'])).exitCode).toBe(2);
  });
});

describe('verdict rendering — golden root-starvation fixture', () => {
  const verdict = classifyWatchdogSnapshot(loadGoldenRootStarvationFixture() as WatchdogSnapshot);

  it('renders the human report with the stuck root and dominant reason token', () => {
    const human = formatWatchdogVerdictHuman(verdict);
    expect(human).toContain('Verdict: root-starvation (STALL)');
    expect(human).toContain(`stuck root: ${AI_HELL_ROOT}`);
    expect(human).toContain('dominant reason: dependency-blocked (915)');
    expect(human).toContain(`last dispatch: ${GOLDEN_LAST_DISPATCH} (125220s ago)`);
    expect(human).toContain('free slots: 3/4');
    expect(human).toContain('offers: 4 admissible, 2 gated (of 6)');
  });

  it('renders the JSON form that round-trips to the same verdict', () => {
    const json = formatWatchdogVerdictJson(verdict);
    expect(JSON.parse(json)).toEqual(verdict);
    expect(renderWatchdogVerdict(verdict, true)).toBe(json);
    expect(renderWatchdogVerdict(verdict, false)).toBe(formatWatchdogVerdictHuman(verdict));
  });
});

describe('production boundary wiring — remediation seams', () => {
  it('exposes all six boundary seams and fails closed when the coordination dir is unusable', async () => {
    const deps = createProductionWatchdogDeps({ timeoutMs: 50 });
    expect(typeof deps.exec).toBe('function');
    expect(typeof deps.httpGet).toBe('function');
    expect(typeof deps.readState).toBe('function');
    expect(typeof deps.writeCursor).toBe('function');
    expect(typeof deps.writeState).toBe('function');
    expect(typeof deps.appendLog).toBe('function');
    const result = await deps.writeCursor({
      coordinationDir: '/coord',
      root: '/p/alpha',
      now: 'not-a-timestamp',
    });
    expect(result).toEqual({ ok: false, lockAcquired: false });
    // readState is fail-open: a missing path resolves null, never throws.
    expect(await deps.readState('/definitely/not/a/real/path/watchdog-missing')).toBeNull();
  });
});
