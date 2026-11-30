/**
 * packages/herdr/src/start.ts — resilient pane entry point
 * (WL-0MVAY631M004RZ3Q, diagnostic split WL-0MWKQ50CT0022PGK).
 *
 * herdr launches the Worklog pane with `npx tsx src/start.ts` (see
 * herdr-plugin.toml). This launcher dynamically imports the real plugin
 * entry (`index.ts`, via its compiled `./index.js` form) so that
 * module-LOAD failures are catchable.
 *
 * Why this exists: the plugin imports named exports from other modules.
 * When a loaded module's compiled output is STALE (built before the current
 * source — or a vendored copy from before an export was added), the ESM
 * linker throws at instantiation, e.g.
 *
 *   SyntaxError: The requested module '@worklog/shared/icons' does not
 *   provide an export named 'needsProducerReviewIcon'
 *
 * A static top-level import crashes the whole pane before `main()` (and its
 * `.catch`) ever runs, so herdr closed the pane with no explanation. By
 * importing the entry dynamically we can catch that failure, print an
 * actionable diagnostic, and keep the pane open for the user to read when
 * stdin is a TTY.
 *
 * The missing export can name one of two different builds (see
 * `classifyMissingExport`), so the diagnostic branches on the specifier in
 * the error text instead of assuming a single cause:
 *
 *   - `@worklog/shared…` → the shared package is stale; rebuild from the
 *     repository root.
 *   - a relative/absolute path → the plugin's own module and its build
 *     output disagree; rebuild `packages/herdr`.
 *   - anything else (another bare package, or no readable specifier) → the
 *     evidence does not support a single cause, so both rebuilds are offered.
 *
 * The launcher is transparent on the happy path: it just awaits the real
 * `main()` exactly as index.ts would.
 */

import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** Real plugin entry, resolved relative to this file (index.ts under tsx, index.js when compiled). */
const DEFAULT_ENTRY = './index.js';

/** Which build a missing-export error can be attributed to. */
type MissingExportKind = 'shared' | 'local' | 'unknown';

/** Node/tsx quote the failing specifier: `The requested module '…' …`. */
const REQUESTED_MODULE = /The requested module ['"]([^'"]+)['"]/i;

/** Is this import specifier a path into the plugin's own source/output? */
function isLocalSpecifier(specifier: string): boolean {
  return (
    specifier.startsWith('.') ||
    specifier.startsWith('/') ||
    specifier.startsWith('file:') ||
    /^[a-zA-Z]:[\\/]/.test(specifier)
  );
}

/**
 * Attribute a missing-export error to the build that most likely drifted.
 *
 * Returns `unknown` — never a guess — when the error text carries no
 * specifier or names a bare package this launcher knows nothing about.
 */
function classifyMissingExport(detail: string): MissingExportKind {
  const specifier = REQUESTED_MODULE.exec(detail)?.[1];
  if (!specifier) return 'unknown';
  if (specifier === '@worklog/shared' || specifier.startsWith('@worklog/shared/')) return 'shared';
  if (isLocalSpecifier(specifier)) return 'local';
  return 'unknown';
}

/**
 * Format a startup failure into an actionable diagnostic.
 *
 * The ESM missing-export case is split by specifier (see `classifyMissingExport`)
 * and gets the rebuild command that actually repairs the named build; every
 * other failure keeps its original message plus the same rebuild hint, so
 * nothing is ever swallowed silently.
 */
export function formatStartupError(err: unknown): string {
  const detail = err instanceof Error ? err.message : String(err);
  const isMissingExport = /does not provide an export named/i.test(detail);
  const lines: string[] = ['', '  ⚠ Worklog plugin failed to start.'];
  if (isMissingExport) {
    const kind = classifyMissingExport(detail);
    if (kind === 'local') {
      lines.push(
        '',
        "  The plugin's own module and its build output disagree:",
        `    ${detail}`,
        '',
        '  This usually means `packages/herdr` was built before the current',
        '  source (for example after a merge or an interrupted build). Rebuild',
        '  the plugin:',
        '',
        '      npm run build --prefix packages/herdr',
        '',
        '  A repository-root `npm run build` also rebuilds the plugin, so it',
        '  works as a fallback if you would rather do a full build.',
        '',
        '  Then reopen the Worklog tab.',
      );
    } else if (kind === 'shared') {
      lines.push(
        '',
        '  The plugin loaded a STALE copy of the shared Worklog code:',
        `    ${detail}`,
        '',
        '  This usually means `packages/shared/dist` was built before the',
        '  current source. Rebuild and re-link from the repository root:',
        '',
        '      npm run build',
        '',
        '  Then reopen the Worklog tab.',
      );
    } else {
      lines.push(
        '',
        '  A module the plugin loads is missing an expected export:',
        `    ${detail}`,
        '',
        '  The error does not identify which build has drifted — it may be the',
        '  shared Worklog package or a stale plugin build. Rebuild both:',
        '',
        '      npm run build --prefix packages/herdr',
        '      npm run build',
        '',
        '  Then reopen the Worklog tab.',
      );
    }
  } else {
    lines.push('', `  ${detail}`);
    if (!/npm run build/.test(detail)) {
      lines.push(
        '',
        '  Rebuild from the repository root with `npm run build` and reopen',
        '  the Worklog tab. If the problem persists, refresh the plugin',
        '  dependencies with `npm install --prefix packages/herdr`.',
      );
    }
  }
  lines.push('');
  return lines.join('\n');
}

/** When attached to a real terminal, hold the pane open until dismissed. */
async function waitForDismiss(): Promise<void> {
  if (!process.stdin.isTTY) return;
  process.stderr.write('\n  [worklog-plugin] Press Enter to close this pane.\n');
  await new Promise<void>((resolve0) => {
    process.stdin.resume();
    process.stdin.once('data', () => resolve0());
    process.stdin.once('end', () => resolve0());
  });
}

/**
 * Launch the real plugin entry, surfacing module-load errors.
 *
 * `WORKLOG_PLUGIN_ENTRY` may override the entry (used by tests to point at
 * fixtures); production always uses ./index.js.
 */
export async function launch(entry = process.env.WORKLOG_PLUGIN_ENTRY || DEFAULT_ENTRY): Promise<void> {
  try {
    const mod = (await import(entry)) as { main?: () => Promise<void> | void };
    if (typeof mod.main === 'function') {
      await mod.main();
    } else {
      throw new Error(
        `entry module '${entry}' does not export main() — the plugin build is incomplete; run 'npm run build'.`,
      );
    }
  } catch (err) {
    process.stderr.write(formatStartupError(err));
    process.exitCode = 1;
    await waitForDismiss();
  }
}

// Only auto-run when this module is the entry point (launched directly by
// herdr/tsx), not when imported by tests.
const isEntryPoint = (() => {
  try {
    return !!process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isEntryPoint) {
  void launch();
}
