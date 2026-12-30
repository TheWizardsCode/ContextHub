/**
 * packages/herdr/src/downtime-worker.producer-review-provenance.reexport.test.ts —
 * the AC3 single-implementation guard (SA-0MY36817D0022LQD, child of
 * SA-0MXV4BN2J004P5HD).
 *
 * The producer-review provenance rule lives once, in
 * `@worklog/shared/producer-review-provenance`, so the `wl` CLI and the
 * batched herdr interview consume the same rule. This grep-based test fails if
 * a second implementation reappears:
 *
 * 1. The herdr module is a thin re-export of the shared module (no rule body).
 * 2. The shared module holds the only `classifyProducerReviewProvenance`
 *    definition in the repository's source (outside tests).
 * 3. The herdr and shared exports are the SAME functions at runtime.
 * 4. The shared module imports nothing from `packages/herdr` (AC2).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import * as herdrRule from './downtime-worker.producer-review-provenance.js';
import * as sharedRule from '@worklog/shared/producer-review-provenance';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..', '..');
const HERDR_MODULE = path.join(HERE, 'downtime-worker.producer-review-provenance.ts');
const SHARED_MODULE = path.join(REPO_ROOT, 'packages/shared/src/producer-review-provenance.ts');

function read(file: string): string {
  return fs.readFileSync(file, 'utf-8');
}

function walkSourceFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkSourceFiles(full, out);
    } else if (/\.(ts|tsx|mts|js|mjs|cjs)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
      out.push(full);
    }
  }
  return out;
}

describe('AC3: one implementation of the producer-review provenance rule', () => {
  const herdrSource = read(HERDR_MODULE);
  const sharedSource = read(SHARED_MODULE);

  it('the herdr module is a thin re-export of the shared module', () => {
    expect(herdrSource).toContain("export * from '@worklog/shared/producer-review-provenance'");
    // No rule body in herdr: no exported implementation, no question regexes.
    expect(herdrSource).not.toMatch(/function\s+classifyProducerReviewProvenance/);
    expect(herdrSource).not.toMatch(/QUESTION_PATTERNS/);
    expect(herdrSource).not.toMatch(/export\s+const\s+PRODUCER_REVIEW_SOURCES/);
    // The herdr re-export imports nothing from the herdr constants module.
    expect(herdrSource).not.toMatch(/from\s+['"]\.\//);
  });

  it('the shared module holds the implementation', () => {
    expect(sharedSource).toMatch(/export function classifyProducerReviewProvenance/);
    expect(sharedSource).toMatch(/export const PRODUCER_REVIEW_SOURCES/);
    expect(sharedSource).not.toMatch(/from\s+['"][^'"]*herdr/);
    expect(sharedSource).not.toMatch(/from\s+['"]\.\//);
  });

  it('no other non-test source file defines the rule', () => {
    const definers = [
      ...walkSourceFiles(path.join(REPO_ROOT, 'packages')),
      ...walkSourceFiles(path.join(REPO_ROOT, 'src')),
    ]
      .filter((file) => file !== SHARED_MODULE)
      .filter((file) => /function\s+classifyProducerReviewProvenance/.test(read(file)));
    expect(definers).toEqual([]);
  });

  it('the herdr exports are identical to the shared exports at runtime', () => {
    expect(herdrRule.classifyProducerReviewProvenance).toBe(sharedRule.classifyProducerReviewProvenance);
    expect(herdrRule.assembleProducerReviewProvenance).toBe(sharedRule.assembleProducerReviewProvenance);
    expect(herdrRule.formatProducerReviewAge).toBe(sharedRule.formatProducerReviewAge);
    expect([...herdrRule.PRODUCER_REVIEW_SOURCES]).toEqual([...sharedRule.PRODUCER_REVIEW_SOURCES]);
    expect([...herdrRule.PRODUCER_REVIEW_GROUPS]).toEqual([...sharedRule.PRODUCER_REVIEW_GROUPS]);
  });

  it('AC2: the herdr constants re-export the shared attempt-cap default', () => {
    const constantsSource = read(path.join(HERE, 'downtime-worker.constants.ts'));
    expect(constantsSource).toContain(
      "export { PRODUCER_REVIEW_DEFAULT_MAX_ATTEMPTS as DEFAULT_DOWNTIME_MAX_ATTEMPTS } from '@worklog/shared/producer-review-provenance'",
    );
    expect(constantsSource).not.toMatch(/export\s+const\s+DEFAULT_DOWNTIME_MAX_ATTEMPTS\s*=/);
  });
});