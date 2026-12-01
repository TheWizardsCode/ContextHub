/**
 * Regression guard: herdr tests that build the REAL downtime-deps seams
 * (`createDowntimeDeps`) and exercise dispatch/admission must pin
 * `HERDR_COORDINATION_DIR` to an isolated temp dir (WL-0MX4K8676004IRII).
 *
 * ## Why a guard
 *
 * `createDowntimeDeps` wires the production `admitHostDispatch`, which reserves
 * a slot through `admitHostBudgetDispatch` and writes the MACHINE-WIDE ledger
 * (`<machine coordination dir>/dispatch-budget.json`). A test that calls it
 * without isolating the machine dir reserves for real — in the developer's live
 * `~/.herdr/downtime/dispatch-budget.json`.
 *
 * That is exactly how `WL-AUD-ONE` (a `downtime-worker.audit-availability-
 * single-read.test.ts` fixture) leaked an audit reservation into the live
 * ledger and made the worklist header report a phantom `audit 1/1` with no
 * audit running.
 *
 * ## What is checked
 *
 * For every `.test.ts` under `packages/herdr/src/` and `tests/herdr/`:
 *
 *  - the file builds the real deps (`createDowntimeDeps(`), and
 *  - exercises the dispatch/admission path (`dispatchDowntimeWork`,
 *    `dispatchFromHerdrList`, `admitHostDispatch` or `admitHostBudgetDispatch`),
 *
 * it must reference at least one isolation mechanism:
 * `HERDR_COORDINATION_DIR`, `useIsolatedCoordinationDir()` or
 * `withMachineDir(...)`. A file that only mocks `admitHostDispatch` (e.g.
 * `makeDeps({ admitHostDispatch: vi.fn() })`) is not flagged: it never reaches
 * the real ledger.
 *
 * The sibling guard `no-tsx-cli-spawn.test.ts` establishes the source-scan
 * pattern this test follows.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Directories scanned for herdr test files. */
const SCAN_ROOTS = [
  path.join(repoRoot, 'packages', 'herdr', 'src'),
  path.join(repoRoot, 'tests', 'herdr'),
];

/** Isolation mechanisms that keep a test off the live machine ledger. */
const ISOLATION_TOKENS = [
  'HERDR_COORDINATION_DIR',
  'useIsolatedCoordinationDir',
  'withMachineDir',
];

/** Path tokens that prove a test exercises the real dispatch/admission path. */
const DISPATCH_TOKENS = [
  'dispatchDowntimeWork',
  'dispatchFromHerdrList',
  'admitHostDispatch',
  'admitHostBudgetDispatch',
];

/** Every `.test.ts` file under `dir`, excluding dependency/build dirs. */
function testSourceFiles(dir: string, found: string[] = []): string[] {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found; // a missing scan root is a no-op, not a failure
  }
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '__fixtures__') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      testSourceFiles(full, found);
    } else if (entry.isFile() && entry.name.endsWith('.test.ts')) {
      found.push(full);
    }
  }
  return found;
}

describe('herdr dispatch-budget test isolation guard', () => {
  it('real-deps tests that dispatch or admit must isolate HERDR_COORDINATION_DIR', () => {
    const offenders: string[] = [];

    for (const root of SCAN_ROOTS) {
      for (const file of testSourceFiles(root)) {
        const source = fs.readFileSync(file, 'utf-8');
        const buildsRealDeps = source.includes('createDowntimeDeps(');
        const exercisesDispatch = DISPATCH_TOKENS.some((token) => source.includes(token));
        if (!buildsRealDeps || !exercisesDispatch) continue;

        const isolated = ISOLATION_TOKENS.some((token) => source.includes(token));
        if (!isolated) offenders.push(path.relative(repoRoot, file));
      }
    }

    expect(
      offenders,
      'these tests build the real `createDowntimeDeps` seams and exercise ' +
        'dispatch/admission without pinning HERDR_COORDINATION_DIR, so they ' +
        'reserve slots in the live ~/.herdr/downtime/dispatch-budget.json ' +
        '(phantom audit/implement counts with no work running). Add ' +
        '`useIsolatedCoordinationDir()` (packages/herdr/src/index.fixtures.ts), ' +
        '`withMachineDir(...)` (host-dispatch-budget.fixtures.ts), or a direct ' +
        '`HERDR_COORDINATION_DIR` pin:\n' +
        offenders.map((f) => `  - ${f}`).join('\n')
    ).toEqual([]);
  });
});
