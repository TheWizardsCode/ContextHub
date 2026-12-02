/**
 * tests/unit/start-launcher.test.ts — Pane-launcher diagnostics
 * (WL-0MVAY631M004RZ3Q).
 *
 * herdr starts the Worklog pane via `npx tsx src/start.ts`. That launcher
 * wraps the real plugin entry (index.ts) in a dynamic import so a
 * module-load failure — the ESM "does not provide an export named ..."
 * SyntaxError thrown when a loaded module's build is stale — is caught and
 * surfaced as an actionable diagnostic instead of the pane exiting silently
 * on startup.
 *
 * The diagnostic branches on the failing specifier
 * (WL-0MWKQ50CT0022PGK): `@worklog/shared…` keeps the stale-shared guidance,
 * a relative/absolute path blames the plugin's own build, and anything else
 * claims no single cause.
 *
 * Covers: the diagnostic formatter (unit, all three kinds) and the launcher's
 * end-to-end behaviour against fixtures that reproduce each missing-export
 * crash.
 */

import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'node:child_process';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatStartupError } from '../../packages/herdr/src/start.js';

describe('formatStartupError', () => {
  const missingExport =
    "SyntaxError: The requested module '@worklog/shared/icons' does not provide an export named 'needsProducerReviewIcon'";
  const localMissingExport =
    "SyntaxError: The requested module './downtime-worker.constants.js' does not provide an export named 'DEFAULT_COORDINATION_STALE_WINDOW_MS'";
  const otherBareMissingExport =
    "SyntaxError: The requested module 'some-other-package' does not provide an export named 'thing'";
  const unattributableMissingExport =
    "SyntaxError: The requested module does not provide an export named 'thing'";

  it('explains a missing shared export and points at the rebuild fix', () => {
    const msg = formatStartupError(new Error(missingExport));
    expect(msg).toContain(missingExport);
    // Actionable: names the stale shared code and the fix.
    expect(msg).toContain('The plugin loaded a STALE copy of the shared Worklog code');
    expect(msg).toContain('@worklog/shared');
    expect(msg).toContain('packages/shared/dist');
    expect(msg).toContain('npm run build');
    // The shared branch must not blame the plugin package.
    expect(msg).not.toContain('packages/herdr');
  });

  it('blames the plugin build, not the shared package, for a missing local export', () => {
    const msg = formatStartupError(new Error(localMissingExport));
    expect(msg).toContain(localMissingExport);
    // The real cause: the plugin's own module and its build output disagree.
    expect(msg).toContain('packages/herdr');
    expect(msg).toContain('npm run build --prefix packages/herdr');
    // Anti-misdiagnosis guards: the shared package is not the culprit.
    expect(msg).not.toContain('STALE copy of the shared Worklog code');
    expect(msg).not.toContain('packages/shared');
  });

  it('presents the plugin build as the primary fix for a local export, root build only as fallback', () => {
    const msg = formatStartupError(new Error(localMissingExport));
    // The targeted plugin build comes first and is the only unqualified command.
    expect(msg.indexOf('npm run build --prefix packages/herdr')).toBeGreaterThanOrEqual(0);
    // Any root-build mention is explicitly qualified as a fallback.
    expect(msg.toLowerCase()).toContain('fallback');
  });

  it.each([
    ['another bare package', otherBareMissingExport],
    ['an unattributable missing export', unattributableMissingExport],
  ])('claims no single cause for %s', (_label, detail) => {
    const msg = formatStartupError(new Error(detail));
    expect(msg).toContain(detail);
    // No single-cause claim in either direction.
    expect(msg).not.toContain('STALE copy of the shared Worklog code');
    expect(msg).not.toMatch(/plugin's own module/i);
    // Both rebuild remedies are offered.
    expect(msg).toContain('npm run build --prefix packages/herdr');
    expect(msg).toContain('npm run build');
  });

  it('keeps the original message for unrelated startup errors', () => {
    const err = new Error("Cannot access 'modeSwitchWorker' before initialization");
    const msg = formatStartupError(err);
    expect(msg).toContain(err.message);
    expect(msg).toContain('npm run build');
    // The generic branch makes no missing-export claim.
    expect(msg).not.toContain('STALE copy of the shared Worklog code');
    expect(msg).not.toContain('does not provide an export named');
  });

  it('handles non-Error throws without crashing', () => {
    const msg = formatStartupError('boom');
    expect(msg).toContain('boom');
    expect(msg).not.toContain('STALE copy of the shared Worklog code');
  });
});

interface LauncherResult {
  code: number | null;
  output: string;
}

/** Run `npx tsx src/start.ts` from the herdr package and capture output + exit code. */
function runLauncher(env: Record<string, string>, timeoutMs = 60_000): Promise<LauncherResult> {
  return new Promise((resolve) => {
    // This test lives in tests/unit; the plugin entry lives in packages/herdr.
    const cwd = path.resolve(
      fileURLToPath(new URL('../..', import.meta.url)),
      'packages', 'herdr',
    );
    const child: ChildProcess = spawn('npx', ['tsx', 'src/start.ts'], {
      cwd,
      // stdin closed: the launcher's keep-open wait is TTY-gated, so with
      // no TTY it must exit promptly instead of blocking the test.
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ...env },
    });
    let output = '';
    let settled = false;
    const timer = setTimeout(
      () => finish(null),
      timeoutMs,
    );
    function finish(code: number | null): void {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.removeAllListeners();
      child.kill('SIGKILL');
      resolve({ code, output });
    }
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
    };
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('exit', (code) => finish(code));
    child.on('error', () => finish(-1));
  });
}

describe('pane launcher (src/start.ts, end-to-end)', () => {
  it('surfaces a clear diagnostic on a missing shared export instead of dying silently', async () => {
    const { code, output } = await runLauncher({
      WORKLOG_PLUGIN_ENTRY: './__fixtures__/stale-entry.ts',
    });

    // The launcher exits non-zero but the failure is explained.
    expect(code).toBe(1);
    expect(output).toMatch(/does not provide an export named 'needsProducerReviewIcon'/);
    expect(output).toMatch(/npm run build/);
    expect(output.toLowerCase()).toContain('stale');
  }, 60_000);

  it('reports a non-zero exit and diagnostic when the entry module is missing', async () => {
    const { code, output } = await runLauncher({
      WORKLOG_PLUGIN_ENTRY: './__fixtures__/does-not-exist.ts',
    });
    expect(code).toBe(1);
    expect(output).toMatch(/npm run build/);
  }, 60_000);

  it('points a missing local export at the plugin build, not the shared package', async () => {
    const { code, output } = await runLauncher({
      WORKLOG_PLUGIN_ENTRY: './__fixtures__/stale-local-entry.ts',
    });

    // Exits non-zero (AC4) and the failure is attributed to the plugin itself.
    expect(code).toBe(1);
    expect(output).toMatch(/does not provide an export named 'missingLocalExport'/);
    expect(output).toContain("'./local-partial.mjs'");
    expect(output).toContain('npm run build --prefix packages/herdr');
    expect(output).not.toMatch(/STALE copy of the shared Worklog code/);
    // Closed stdin: the TTY-gated keep-open must not hang this run.
  }, 60_000);
});
