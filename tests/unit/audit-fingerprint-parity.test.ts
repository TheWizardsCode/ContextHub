/**
 * Byte-for-byte parity between the TypeScript canonical content fingerprint
 * and the audit skill's Python implementation
 * (`audit_runner._compute_content_fingerprint`) — WL-0MUN7QWFP0010EQC,
 * schema 2 in WL-0MVK5SWZE00254Y7, schema 3 (ordered AC rows) in
 * WL-0MWXJH6GF004A7KF.
 *
 * The TS port exists so `wl list` can emit `currentFingerprint` without a
 * runtime Python dependency; this test guards against drift by computing
 * the same fingerprint both ways for the same work item and AC rows. The
 * payload is the item's own title/description plus (schema 3) its ordered
 * acceptance-criteria rows, so no git repository is needed.
 *
 * **Fail-on-skew contract (accepted-schema set, WL-0MWXJH6GF004A7KF):** the
 * schema-2 → schema-3 bump is a lockstep release with the installed audit
 * skill, so the probe validates the installed declaration against the accepted
 * **set** `{2, 3}` rather than a single literal: a schema-2 peer and a schema-3
 * peer both pass, and only a declaration outside the set (or undeclared) is a
 * **hard failure**.  A schema-3 helper must also accept `acceptance_criteria=`,
 * and a helper whose signature cannot accept `work_item=` fails. Paths outside
 * the set are a hard failure (not a skip) because a stale or ahead fingerprint
 * algorithm cannot be trusted. Genuine environment unavailability (no scripts
 * dir, no python3, or unimportable module) remains a **skip** so CI images
 * stay green. At a common schema, any digest mismatch still fails.
 *
 * The probe lives in `src/audit-fingerprint-installed.ts` and is shared with
 * `wl doctor`'s `audit-fingerprint.schema-skew` warning, so the two cannot
 * disagree about what "skewed" means; remediation is documented in
 * `docs/dev/audit-fingerprint.md` § "Parity check and host tooling skew".
 *
 * The policy is only *enforced* by the live-host gate below: probing the
 * installed helper and then quietly skipping the digest comparison is exactly
 * how a skewed install shipped green and produced the false-stale audit badge
 * (LP-0MVKSXR4P001V0CM). A `fail` outcome now turns this file red on the
 * machine running the suite (WL-0MVOE11V60050Q6Y AC1/AC2).
 *
 * The final block pins the **description-only** case (WL-0MXJ4XEBT00183JE): an
 * item whose criteria live only in the `## Acceptance Criteria` prose must
 * digest identically on the `wl` side and the runner's prose fallback. It is
 * RED-pinned with `it.fails` until the prose resolver lands and self-activates
 * afterwards — see the block's own header.
 *
 * The closing blocks drive the audit runner's **child-reuse** path against a
 * temp worklog: a session-persisted child audit must be reused (`ready`)
 * rather than re-screened, and the in-main-slot pending-screens signal must
 * clear once every emitted child screen is serviced (WL-0MXLZN6E1000Z8UE,
 * WL-0MXJ4XFZK003QVUX). They execute the runner's own decision functions, so
 * no `pi` LLM call is involved and the outcome is deterministic.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import {
  computeContentFingerprint,
  canonicalJson,
  sha256Hex,
} from '../../src/audit-fingerprint.js';
import {
  AUDIT_CONTENT_FINGERPRINT_SCHEMA,
  AUDIT_CONTENT_FINGERPRINT_SCHEMAS,
  findAuditScripts,
  pythonAvailable,
  probeInstalledContract,
  evaluateInstalledContract,
  type InstalledContractOutcome,
} from '../../src/audit-fingerprint-installed.js';
import { isAuditFresh } from '@worklog/shared/icons';
import { extractAcceptanceCriteria } from '@worklog/shared/acceptance-criteria';
import { createTempDir, cleanupTempDir } from '../test-utils.js';
import {
  cliPath,
  enterTempDir,
  execAsync,
  leaveTempDir,
  writeConfig,
  writeInitSemaphore,
} from '../cli/cli-helpers.js';
import { cliInvocation } from '../cli/cli-bundle.js';

const AUDIT_SCRIPTS = findAuditScripts();
const PYTHON = pythonAvailable();
const CONTRACT = AUDIT_SCRIPTS && PYTHON ? probeInstalledContract(AUDIT_SCRIPTS) : null;
const OUTCOME = evaluateInstalledContract(
  CONTRACT,
  AUDIT_SCRIPTS,
  AUDIT_CONTENT_FINGERPRINT_SCHEMAS,
  PYTHON,
);

/** Parameters a current (schema-3) installed helper must expose. */
const SCHEMA3_PARAMS = [
  'runner',
  'issue_id',
  'worklog_dir',
  'work_item',
  'schema',
  'acceptance_criteria',
];

/** Parameters a schema-2 peer exposes (it predates the AC-row payload). */
const SCHEMA2_PARAMS = ['runner', 'issue_id', 'worklog_dir', 'work_item'];

/** Installed schema the live helper declares (schema 3 when it is current). */
const INSTALLED_SCHEMA =
  OUTCOME.kind === 'ok' ? (OUTCOME.contract.schema ?? AUDIT_CONTENT_FINGERPRINT_SCHEMA) : null;

/**
 * Decision of the live-host gate: `null` means the suite may proceed, a string
 * is the loud, actionable failure the suite must report.
 *
 * Kept pure so the fail-on-skew contract is pinned deterministically — CI
 * cannot be handed a skewed host on demand — while the live test below applies
 * it to the machine actually running the suite.
 */
function liveHostSkewFailure(
  outcome: InstalledContractOutcome,
): string | null {
  return outcome.kind === 'fail' ? outcome.reason : null;
}

describe('installed-audit-skill accepted-schema policy', () => {
  const accepted = AUDIT_CONTENT_FINGERPRINT_SCHEMAS;

  it('accepts a schema-2 peer (the pre-bump install) as comparable', () => {
    const result = evaluateInstalledContract(
      { schema: 2, params: SCHEMA2_PARAMS, schemas: [2] },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(result.kind).toBe('ok');
  });

  it('accepts a schema-3 peer and declares schema 3 as current', () => {
    const result = evaluateInstalledContract(
      { schema: 3, params: SCHEMA3_PARAMS, schemas: [2, 3] },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(result.kind).toBe('ok');
    expect(AUDIT_CONTENT_FINGERPRINT_SCHEMA).toBe(3);
    expect(accepted).toEqual([2, 3]);
  });

  it('fails an out-of-set peer (ahead or behind), naming both sets', () => {
    for (const schema of [1, 4]) {
      const outcome = evaluateInstalledContract(
        { schema, params: SCHEMA3_PARAMS, schemas: [schema] },
        '/tmp/audit/scripts',
        accepted,
      );
      expect(outcome.kind, `schema ${schema} must fail`).toBe('fail');
      const fail = outcome as { kind: 'fail'; reason: string; code: string };
      expect(fail.code).toBe('schema');
      expect(fail.reason).toContain(`schema ${schema}`);
      expect(fail.reason).toContain('schema 2 or schema 3');
      expect(fail.reason).toContain('/tmp/audit/scripts');
      expect(fail.reason).toContain('install_pi.sh');
    }
  });

  it('fails when the schema is undeclared (pre-v2 install)', () => {
    const outcome = evaluateInstalledContract(
      { schema: null, params: SCHEMA3_PARAMS },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(outcome.kind).toBe('fail');
    const fail = outcome as { kind: 'fail'; reason: string; code: string };
    expect(fail.code).toBe('schema');
    expect(fail.reason).toContain('<none>');
    expect(fail.reason).toContain('schema 2 or schema 3');
  });

  it('fails a schema-3 helper whose signature cannot accept acceptance_criteria=', () => {
    const outcome = evaluateInstalledContract(
      { schema: 3, params: SCHEMA2_PARAMS, schemas: [2, 3] },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(outcome.kind).toBe('fail');
    const fail = outcome as { kind: 'fail'; reason: string; code: string };
    expect(fail.code).toBe('signature');
    expect(fail.reason).toContain('cannot accept acceptance_criteria=');
  });

  it('fails when the two declared sets share no fingerprint formula', () => {
    const outcome = evaluateInstalledContract(
      { schema: 2, params: SCHEMA2_PARAMS, schemas: [4, 5] },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(outcome.kind).toBe('fail');
    const fail = outcome as { kind: 'fail'; reason: string; code: string };
    expect(fail.code).toBe('schema-set');
    expect(fail.reason).toContain('no common fingerprint formula');
    expect(fail.reason).toContain('{4, 5}');
  });

  it('fails with the installed signature when it cannot accept work_item=', () => {
    const outcome = evaluateInstalledContract(
      { schema: 3, params: ['runner', 'issue_id'] },
      '/tmp/audit/scripts',
      accepted,
    );
    expect(outcome.kind).toBe('fail');
    const fail = outcome as { kind: 'fail'; reason: string; code: string };
    expect(fail.code).toBe('signature');
    expect(fail.reason).toContain('cannot accept work_item=');
    expect(fail.reason).toContain('runner, issue_id');
  });

  it('fails the live-host gate on every out-of-set declaration, and only those', () => {
    // Environment unavailability: unverifiable, so the gate stays quiet (CI
    // images without the agent framework keep passing).
    expect(
      liveHostSkewFailure(evaluateInstalledContract(null, null, accepted)),
    ).toBeNull();
    expect(
      liveHostSkewFailure(
        evaluateInstalledContract(null, '/tmp/audit/scripts', accepted, false),
      ),
    ).toBeNull();

    // Both accepted schemas pass the gate: the transition cannot go red on a
    // peer that has not shipped the same side of the bump yet.
    expect(
      liveHostSkewFailure(
        evaluateInstalledContract(
          { schema: 2, params: SCHEMA2_PARAMS, schemas: [2] },
          '/tmp/audit/scripts',
          accepted,
        ),
      ),
    ).toBeNull();
    expect(
      liveHostSkewFailure(
        evaluateInstalledContract(
          { schema: 3, params: SCHEMA3_PARAMS, schemas: [2, 3] },
          '/tmp/audit/scripts',
          accepted,
        ),
      ),
    ).toBeNull();

    // Out-of-set and undeclared schemas fail the gate with the actionable
    // probe message (installed schema, accepted set, scripts dir, remediation)
    // — never a silent skip.
    for (const schema of [1, 4, null]) {
      const reason = liveHostSkewFailure(
        evaluateInstalledContract(
          { schema, params: SCHEMA3_PARAMS },
          '/tmp/audit/scripts',
          accepted,
        ),
      );
      expect(reason, `schema ${String(schema)} must fail the gate`).toContain(
        '/tmp/audit/scripts',
      );
      expect(reason).toContain('schema 2 or schema 3');
      expect(reason).toContain('install_pi.sh');
    }
  });

  it('skips (never fails) when the skill or python is missing', () => {
    const r1 = evaluateInstalledContract(null, null, accepted);
    expect(r1.kind).toBe('skip');
    expect((r1 as { kind: 'skip'; reason: string }).reason).toContain('not found');

    const r2 = evaluateInstalledContract(null, '/tmp/audit/scripts', accepted, false);
    expect(r2.kind).toBe('skip');
    expect((r2 as { kind: 'skip'; reason: string }).reason).toContain('python3');

    const r3 = evaluateInstalledContract(null, '/tmp/audit/scripts', accepted);
    expect(r3.kind).toBe('skip');
    expect((r3 as { kind: 'skip'; reason: string }).reason).toContain('could not import');
  });
});

/**
 * Live-host enforcement of the fail-on-skew contract
 * (WL-0MVOE11V60050Q6Y AC1/AC2).
 *
 * The matrix above proves the *policy*; this block makes it bite on the host
 * running the suite. A skewed install must turn this file **red** with the
 * probe's actionable message instead of the digest comparison quietly
 * skipping — the exact silence that let a schema-1 host ship a false-stale
 * audit badge (LP-0MVKSXR4P001V0CM). Environment unavailability remains a
 * skip (AC3): CI images without the agent framework stay green.
 */
describe('live installed audit skill (fail-on-skew)', () => {
  it('passes only when the installed helper matches or is unverifiable', () => {
    // Failing here means this host's installed audit skill is skewed. The
    // remediation is in the message: reinstall the framework
    // (`cd ~/projects/SorraAgents && git pull && scripts/install_pi.sh`) or
    // point AUDIT_SKILL_SCRIPTS at a schema-2 install.
    expect(
      liveHostSkewFailure(OUTCOME),
      `installed audit skill at ${AUDIT_SCRIPTS ?? '<not found>'}`,
    ).toBeNull();
  });
});

describe('canonical fingerprint parity (TS vs audit skill Python)', () => {
  it('documents that a schema-1 report fingerprint can never match the current schema', () => {
    // A pre-v2 (schema 1) audit stored its digest under the OLD payload:
    //   sha256( json.dumps({
    //     "path_states":      { <touched path>: {"head","worktree"} },
    //     "description_hash": sha256(description),
    //     "key_files":        [ ...Key Files from the description... ],
    //   }, sort_keys=True) )
    // with raw `description` (no title, no schema version).  Schema 2 hashes
    // ONLY title_hash + description_hash under an explicit `"schema": 2`
    // key — a different arrangement for the same content — so a stored
    // schema-1 digest can never validate against the current
    // `computeContentFingerprint` (fail-safe degradation to the time gate
    // until the next audit).  This is the observed failure behind treating
    // an undeclared pre-v2 schema as a hard skew.
    const title = 'Parity fixture title';
    const description = [
      '## Summary',
      'Parity fixture.',
      '## Key Files',
      '- `implementation.ts`',
    ].join('\n');
    const keyFiles = ['implementation.ts'];
    const schema1Payload = canonicalJson({
      path_states: {
        'implementation.ts': { head: 'abc123', worktree: '' },
      },
      description_hash: sha256Hex(description),
      key_files: keyFiles,
    });
    const schema1Digest = sha256Hex(schema1Payload);

    const currentDigest = computeContentFingerprint({ title, description });

    expect(currentDigest).toMatch(/^[0-9a-f]{64}$/);
    // Same title/description, different schema: the stored digest NEVER
    // matches the current one — the incompatibility is structural, not a
    // content change.
    expect(schema1Digest).not.toBe(currentDigest);
  });

  it.skipIf(OUTCOME.kind !== 'ok')(
    'produces the same digest as audit_runner._compute_content_fingerprint',
    () => {
      const description = [
        '## Summary',
        'Parity fixture.',
        '## Key Files',
        '- `implementation.ts`',
      ].join('\n');
      const workItem = { id: 'CFP-PARITY001', title: 'Parity fixture title', description };
      // AC rows the schema-3 payload hashes. Fields deliberately cover the
      // whole status vocabulary and a non-zero position so a dropped or
      // re-ordered row changes the digest.
      const acRows = [
        { id: 'CFP-A000000000001', position: 0, text: 'First criterion (met)', status: 'met' },
        { id: 'CFP-A000000000002', position: 1, text: 'Second criterion (unmet)', status: 'unmet' },
        { id: 'CFP-A000000000003', position: 2, text: 'Third criterion (modified)', status: 'modified' },
      ];
      const schema = INSTALLED_SCHEMA as number;

      const dir = createTempDir();
      try {
        const fixtureFile = path.join(dir, 'parity.json');
        fs.writeFileSync(
          fixtureFile,
          JSON.stringify({ work_item: workItem, acceptance_criteria: acRows, schema }),
        );

        const script = path.join(dir, 'parity.py');
        fs.writeFileSync(
          script,
          [
            'import json, sys',
            'sys.path.insert(0, sys.argv[2])',
            'import audit_runner as ar',
            'fixture = json.loads(open(sys.argv[1]).read())',
            'print(json.dumps({',
            '    "fingerprint": ar._compute_content_fingerprint(',
            '        None, fixture["work_item"]["id"],',
            '        work_item=fixture["work_item"],',
            '        schema=fixture["schema"],',
            '        acceptance_criteria=fixture["acceptance_criteria"]),',
            '}))',
          ].join('\n'),
        );

        const pythonOut = JSON.parse(
          execFileSync('python3', [script, fixtureFile, AUDIT_SCRIPTS as string], {
            encoding: 'utf8',
          }).trim(),
        ) as { fingerprint: string | null };

        // Compare at the *installed* declared schema: a schema-2 peer computes
        // the description-only payload, a schema-3 peer the AC-aware one. This
        // is what keeps the lockstep transition from failing on a peer that
        // has not shipped the same side of the bump yet.
        const tsOut = computeContentFingerprint({
          title: workItem.title,
          description: workItem.description,
          acceptanceCriteria: acRows,
          schema,
        });

        expect(pythonOut.fingerprint).toMatch(/^[0-9a-f]{64}$/);
        expect(tsOut).toBe(pythonOut.fingerprint);
      } finally {
        cleanupTempDir(dir);
      }
    },
  );

  it('a schema-2 peer digest differs from the schema-3 digest (the bump is structural)', () => {
    const title = 'Parity fixture title';
    const description = '## Summary\nParity fixture.';
    const acRows = [
      { id: 'CFP-A000000000001', position: 0, text: 'First criterion', status: 'met' },
    ];
    const schema2 = computeContentFingerprint({ title, description, acceptanceCriteria: acRows, schema: 2 });
    const schema3 = computeContentFingerprint({ title, description, acceptanceCriteria: acRows, schema: 3 });
    expect(schema2).toMatch(/^[0-9a-f]{64}$/);
    expect(schema3).toMatch(/^[0-9a-f]{64}$/);
    expect(schema2).not.toBe(schema3);
  });

  it('returns null for a fingerprint schema outside the accepted set (fail open)', () => {
    const title = 'Parity fixture title';
    const description = '## Summary';
    const acRows = [{ id: 'CFP-A1', position: 0, text: 'x', status: 'met' }];
    expect(computeContentFingerprint({ title, description, acceptanceCriteria: acRows, schema: 1 })).toBeNull();
    expect(computeContentFingerprint({ title, description, acceptanceCriteria: acRows, schema: 4 })).toBeNull();
  });
});

/**
 * A fingerprint-schema skew must never read as fresh (WL-0MVS2PQ7C005IFA2).
 *
 * Before the schema-2 port (WL-0MVK5SWZE00254Y7) an audit stored its
 * fingerprint under the pre-v2 payload
 * `{path_states, description_hash, key_files}` (verified against
 * `git show 213a96b7^:src/audit-fingerprint.ts`). The current
 * `computeContentFingerprint` emits `{schema: 2, title_hash,
 * description_hash}` instead, so an audit persisted by the old algorithm can
 * never match the current digest for unchanged content — the false-stale
 * badge reported in LP-0MVKSXR4P001V0CM.
 *
 * The tests are self-contained: the item fixture and both digests are built
 * in-test with the canonical-JSON/SHA-256 utilities (no DB, no git, no
 * Python, no live worklog data), because this repository currently holds no
 * fingerprint-bearing audits from before the port.
 */
describe('fingerprint schema skew is never fresh (WL-0MVS2PQ7C005IFA2)', () => {
  const title = 'Freshness skew fixture title';
  const description = [
    '## Summary',
    'Freshness skew fixture.',
    '## Key Files',
    '- `src/fixture.ts`',
  ].join('\n');
  const keyFiles = ['src/fixture.ts'];

  // `auditedAt` is deliberately AFTER `updatedAt`: the legacy 60 s time gate
  // would call this audit fresh, so only the fingerprint comparison can make
  // the skew read as stale.
  const auditedAt = '2026-10-20T12:00:00.000Z';
  const updatedAt = '2026-10-20T11:00:00.000Z';

  /** The pre-v2 payload, reproduced because its emitter no longer exists. */
  function schema1Fingerprint(): string {
    return sha256Hex(
      canonicalJson({
        path_states: {
          'src/fixture.ts': { head: 'abc123', worktree: '' },
        },
        description_hash: sha256Hex(description),
        key_files: keyFiles,
      }),
    );
  }

  it('reads an identical current-schema fingerprint as fresh', () => {
    const stored = computeContentFingerprint({ title, description });
    const current = computeContentFingerprint({ title, description });

    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(AUDIT_CONTENT_FINGERPRINT_SCHEMA).toBe(3);
    expect(isAuditFresh(auditedAt, updatedAt, stored, current)).toBe(true);
  });

  it('reads a stored schema-1 (or schema-2) fingerprint as stale, so a schema skew is never fresh', () => {
    const storedSchema1 = schema1Fingerprint();
    const storedSchema2 = computeContentFingerprint({ title, description, schema: 2 });
    const currentSchema3 = computeContentFingerprint({ title, description });

    // Same content, different schema: the digests differ structurally, not
    // because anything about the item changed. A schema-2 digest stored before
    // the bump is stale for exactly the same reason — the re-audit wave.
    expect(storedSchema1).toMatch(/^[0-9a-f]{64}$/);
    expect(storedSchema1).not.toBe(currentSchema3);
    expect(storedSchema2).toMatch(/^[0-9a-f]{64}$/);
    expect(storedSchema2).not.toBe(currentSchema3);
    expect(isAuditFresh(auditedAt, updatedAt, storedSchema1, currentSchema3)).toBe(false);
    expect(isAuditFresh(auditedAt, updatedAt, storedSchema2, currentSchema3)).toBe(false);
  });

  it('is a bare string compare, so the 60 s time gate cannot rescue a skew', () => {
    const storedSchema1 = schema1Fingerprint();
    const current = computeContentFingerprint({ title, description });

    // Without fingerprints the same timestamps read as fresh (time gate).
    expect(isAuditFresh(auditedAt, updatedAt)).toBe(true);
    // With both fingerprints present the string compare decides: no
    // tolerance and no time-gate fallback, so the skew stays stale.
    expect(isAuditFresh(auditedAt, updatedAt, storedSchema1, current)).toBe(false);

    // A matching fingerprint is fresh even when `updatedAt` post-dates the
    // audit by far more than the tolerance, proving the comparison ignores
    // the clock rather than merely narrowing it.
    const muchLater = '2026-10-20T13:00:00.000Z';
    expect(isAuditFresh(auditedAt, muchLater)).toBe(false);
    expect(isAuditFresh(auditedAt, muchLater, current, current)).toBe(true);
  });
});

/**
 * Description-only AC parity (WL-0MXJ4XEBT00183JE, parent WL-0MXIVZJ3Z004PX8J).
 *
 * Most work items keep their acceptance criteria in the `## Acceptance
 * Criteria` prose section and have **zero** `acceptance_criteria` table rows.
 * `wl`'s stored digest hashed the table rows only (an empty list), while the
 * audit runner hashes what it parses out of the description
 * (`shared.tree_coverage.fetch_acceptance_criteria`, prose fallback) whenever
 * `acceptance_criteria` is omitted — so the two digests could never match and
 * every session-persisted child audit read as stale.
 *
 * This suite pins both halves of the contract end to end:
 *
 * * the digest `wl` actually stores (`wl audit-set` → `wl audit-show --json`
 *   → `audit.fingerprint`) equals
 *   `audit_runner._compute_content_fingerprint(..., acceptance_criteria=None)`
 *   at schema 3 — the runner's prose fallback. If the TS and Python prose
 *   readers ever disagree on a marker, the digests diverge and this same
 *   assertion names the drift.
 * * the schema-2 (description-only) formula still agrees with the runner's,
 *   byte for byte, so a prose fallback cannot leak into the legacy formula.
 *   `wl` stores exactly one digest, at the current schema 3; the schema-2 half
 *   therefore compares the runner against the same `computeContentFingerprint`
 *   entry point `wl` computes for a schema-2 peer.
 *
 * **Red-first pin.** The zero-row skew still ships, so the parity spec lands
 * red without turning the tree red: it runs as `it.fails` while the prose
 * fallback is absent from `src/audit-fingerprint.ts` and self-activates to a
 * plain `it` the moment the sibling implementation item
 * (WL-0MXJ4XM3Q000C46J) imports the shared `extractAcceptanceCriteria` parser
 * there. If the resolver lands on a different path, flip `it.fails` to `it` by
 * hand. The observed pre-fix digests are recorded on the work item.
 */

const DESCRIPTION_ONLY_TITLE = 'Description-only parity fixture';

/**
 * AC3 marker coverage: both readers must recognise `1. `, `1) `, `- ` and
 * `+ `, and a deeper-indented marker is nested detail — never a criterion and
 * never appended to its parent.
 */
const DESCRIPTION_ONLY_DESCRIPTION = [
  '# Description-only parity fixture',
  '',
  'This item keeps its acceptance criteria in the description prose only.',
  '',
  '## Key Files',
  '',
  '- `src/audit-fingerprint.ts`',
  '',
  '## Acceptance Criteria',
  '',
  '1. The first criterion uses an ordered dot marker.',
  '1) The second criterion uses an ordered paren marker.',
  '- The third criterion uses a dash bullet.',
  '   - Nested detail that must not become a criterion.',
  '+ The fourth criterion uses a plus bullet.',
].join('\n');

const DESCRIPTION_ONLY_CRITERIA = [
  'The first criterion uses an ordered dot marker.',
  'The second criterion uses an ordered paren marker.',
  'The third criterion uses a dash bullet.',
  'The fourth criterion uses a plus bullet.',
];

/**
 * Self-activating red pin: `it.fails` until the wl fingerprint module imports
 * the shared prose parser (the sibling resolver item's contract), plain `it`
 * afterwards. A filesystem read (not an import) so the file still loads while
 * the resolver is absent.
 */
const FINGERPRINT_MODULE_SOURCE = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  '..',
  'src',
  'audit-fingerprint.ts',
);

const PROSE_RESOLVER_PRESENT = ((): boolean => {
  try {
    return fs
      .readFileSync(FINGERPRINT_MODULE_SOURCE, 'utf8')
      .includes('extractAcceptanceCriteria');
  } catch {
    return false;
  }
})();

const paritySpec = PROSE_RESOLVER_PRESENT ? it : it.fails;

interface RunnerDigests {
  schema2: string | null;
  schema3: string | null;
}

/**
 * Compute the audit skill's schema-2 and schema-3 digests for *workItem*.
 *
 * The runner is called **without** `acceptance_criteria=` so it takes its own
 * prose fallback (`fetch_acceptance_criteria`), exactly as it does for a real
 * description-only item. The custom runner rewrites `wl` calls to this
 * checkout's CLI entry (`cliInvocation()` — the pre-compiled bundle when the
 * harness has built it, otherwise `node tsx src/cli.ts`, the same entry either
 * way) so the store under test is the current source, not the host's
 * installed build; `--worklog-dir` is injected by the runner itself and
 * pointed at the temp store.
 */
function runnerDigests(
  dir: string,
  workItem: { id: string; title: string; description: string },
): RunnerDigests {
  const fixtureFile = path.join(dir, 'description-only.json');
  fs.writeFileSync(
    fixtureFile,
    JSON.stringify({
      work_item: workItem,
      worklog_dir: path.join(dir, '.worklog'),
    }),
  );

  const script = path.join(dir, 'description-only.py');
  fs.writeFileSync(
    script,
    [
      'import json, subprocess, sys',
      'sys.path.insert(0, sys.argv[2])',
      'import audit_runner as ar',
      'fixture = json.loads(open(sys.argv[1], encoding="utf-8").read())',
      'cli_argv = json.loads(sys.argv[3])',
      'def runner(cmd, **kwargs):',
      '    argv = list(cmd)',
      '    if argv and argv[0] == "wl":',
      '        argv = cli_argv + argv[1:]',
      '    return subprocess.run(argv, check=False, text=True, capture_output=True, **kwargs)',
      'item = fixture["work_item"]',
      'out = {}',
      'for schema in (2, 3):',
      '    out["schema%d" % schema] = ar._compute_content_fingerprint(',
      '        runner, item["id"],',
      '        worklog_dir=fixture["worklog_dir"],',
      '        work_item=item,',
      '        schema=schema)',
      'print(json.dumps(out))',
    ].join('\n'),
  );

  const output = execFileSync(
    'python3',
    [script, fixtureFile, AUDIT_SCRIPTS as string, JSON.stringify(cliInvocation())],
    { encoding: 'utf8' },
  ).trim();
  return JSON.parse(output) as RunnerDigests;
}

describe('description-only acceptance criteria parity (WL-0MXJ4XEBT00183JE)', () => {
  it('the fixture exercises every prose marker both readers support', () => {
    // Green before and after the fix: the digest assertion below is what
    // catches TS/Python drift, this one pins the fixture's marker coverage so
    // a later edit cannot silently reduce it.
    expect(extractAcceptanceCriteria(DESCRIPTION_ONLY_DESCRIPTION)).toEqual(
      DESCRIPTION_ONLY_CRITERIA,
    );
  });

  describe('stored digest vs the runner prose fallback', () => {
    let state: { tempDir: string; originalCwd: string };

    beforeEach(() => {
      state = enterTempDir();
      writeConfig(state.tempDir, 'Description-only parity', 'TEST');
      writeInitSemaphore(state.tempDir);
    });

    afterEach(() => {
      leaveTempDir(state);
    });

    paritySpec.skipIf(OUTCOME.kind !== 'ok')(
      'stores the same digest as the runner for a description-only item (schema 2 and 3)',
      async () => {
        const descriptionFile = path.join(state.tempDir, 'description-only.md');
        fs.writeFileSync(descriptionFile, DESCRIPTION_ONLY_DESCRIPTION);

        const created = JSON.parse(
          (
            await execAsync(
              `tsx ${cliPath} --json create -t "${DESCRIPTION_ONLY_TITLE}" --description-file ${descriptionFile}`,
            )
          ).stdout,
        ) as { workItem: { id: string } };
        const itemId = created.workItem.id;

        // The premise: zero acceptance-criteria table rows, prose only.
        const acTable = JSON.parse(
          (await execAsync(`tsx ${cliPath} --json ac show ${itemId}`)).stdout,
        ) as { count: number };
        expect(acTable.count, 'the fixture must have zero table rows').toBe(0);

        // The digest `wl` writes for this item.
        await execAsync(
          `tsx ${cliPath} --json audit-set ${itemId} --ready-to-close yes --summary "Ready to close: Yes"`,
        );
        const stored = (
          JSON.parse(
            (await execAsync(`tsx ${cliPath} --json audit-show ${itemId}`)).stdout,
          ) as { audit: { fingerprint: string | null } }
        ).audit.fingerprint;
        expect(stored).toMatch(/^[0-9a-f]{64}$/);

        const workItem = {
          id: itemId,
          title: DESCRIPTION_ONLY_TITLE,
          description: DESCRIPTION_ONLY_DESCRIPTION,
        };
        const digests = runnerDigests(state.tempDir, workItem);
        const wlSchema2 = computeContentFingerprint({
          title: workItem.title,
          description: workItem.description,
          acceptanceCriteria: [],
          schema: 2,
        });

        // Schema 3 — the zero-row skew: pre-fix `stored` hashes `[]` and the
        // runner hashes the four parsed prose rows, so this is the assertion
        // that starts red and goes green when the resolver lands.
        expect(digests.schema3).toMatch(/^[0-9a-f]{64}$/);
        expect(
          stored,
          'wl stored digest must equal the runner prose-fallback digest',
        ).toBe(digests.schema3);

        // Schema 2 — description-only on both sides, unchanged by the fix.
        expect(wlSchema2).toMatch(/^[0-9a-f]{64}$/);
        expect(wlSchema2, 'schema 2 stays the description-only formula').toBe(
          digests.schema2,
        );
      },
    );
  });
});

/**
 * Session-persisted child reuse honours the recorded digest schema
 * (WL-0MXLZN6E1000Z8UE).
 *
 * `wl audit-set --audit-file` stores the item's schema-3 content digest but the
 * report itself carries no embedded `Audit content fingerprint:` line. The
 * audit runner therefore reads the digest from the audit RECORD
 * (`audit.fingerprint`) and re-derives it under the schema the record declares
 * (`audit.fingerprintSchema`). A record without that declaration defaults to
 * schema 2, whose description-only digest can never equal the stored schema-3
 * digest — so an unchanged child is reported `stale` and the in-main-slot
 * screen never converges.
 *
 * This oracle drives the runner's own functions against a real `wl` store:
 *
 *  - `_resolve_stored_content_fingerprint` must resolve `(3, <stored digest>)`
 *    from the record, and still default to schema 2 when the declaration is
 *    stripped (the pre-fix shape);
 *  - `_get_child_audit_verdict` must return `(True, 'ready', audited_at)` for
 *    the unchanged child, proving the verdict is reused rather than
 *    re-screened.
 */

interface ChildReuseOracle {
  resolved: [number, string] | null;
  withoutSchema: [number, string] | null;
  verdict: [boolean | null, string, string | null];
  currentSchema3: string | null;
  currentSchema2: string | null;
}

/**
 * Run the runner's session-persisted reuse path against the store in *dir*.
 *
 * The custom runner rewrites `wl` calls to this checkout's CLI entry (the
 * same `cliInvocation()` used by `runnerDigests`), and `_run_wl` injects
 * `--worklog-dir` so every read targets the temp store.
 */
function childReuseOracle(dir: string, childId: string, audit: unknown): ChildReuseOracle {
  const fixtureFile = path.join(dir, 'child-reuse.json');
  fs.writeFileSync(
    fixtureFile,
    JSON.stringify({
      child_id: childId,
      worklog_dir: path.join(dir, '.worklog'),
      audit,
    }),
  );

  const script = path.join(dir, 'child-reuse.py');
  fs.writeFileSync(
    script,
    [
      'import json, subprocess, sys',
      'sys.path.insert(0, sys.argv[2])',
      'import audit_runner as ar',
      'fixture = json.loads(open(sys.argv[1], encoding="utf-8").read())',
      'cli_argv = json.loads(sys.argv[3])',
      'def runner(cmd, **kwargs):',
      '    argv = list(cmd)',
      '    if argv and argv[0] == "wl":',
      '        argv = cli_argv + argv[1:]',
      '    return subprocess.run(argv, check=False, text=True, capture_output=True, **kwargs)',
      'audit = fixture["audit"]',
      'raw = audit["rawOutput"]',
      'resolved = ar._resolve_stored_content_fingerprint(raw, audit)',
      'without_schema = dict(audit)',
      'without_schema.pop("fingerprintSchema", None)',
      'legacy = ar._resolve_stored_content_fingerprint(raw, without_schema)',
      'verdict = ar._get_child_audit_verdict(',
      '    runner, fixture["child_id"], worklog_dir=fixture["worklog_dir"])',
      'print(json.dumps({',
      '    "resolved": list(resolved) if resolved is not None else None,',
      '    "withoutSchema": list(legacy) if legacy is not None else None,',
      '    "verdict": list(verdict),',
      '    "currentSchema3": ar._compute_content_fingerprint(',
      '        runner, fixture["child_id"],',
      '        worklog_dir=fixture["worklog_dir"], schema=3),',
      '    "currentSchema2": ar._compute_content_fingerprint(',
      '        runner, fixture["child_id"],',
      '        worklog_dir=fixture["worklog_dir"], schema=2),',
      '}))',
    ].join('\n'),
  );

  const output = execFileSync(
    'python3',
    [script, fixtureFile, AUDIT_SCRIPTS as string, JSON.stringify(cliInvocation())],
    { encoding: 'utf8' },
  ).trim();
  return JSON.parse(output) as ChildReuseOracle;
}

/**
 * Run only the runner's `_get_child_audit_verdict` against the store in *dir*.
 *
 * `childReuseOracle` additionally derives the schema-2 and schema-3 digests
 * (four more `wl` reads). A stale/ready transition needs only the verdict, so
 * the row-backed test uses this light probe between content edits to stay
 * inside its timeout budget on a loaded host.
 */
function childAuditVerdict(
  dir: string,
  childId: string,
): [boolean | null, string, string | null] {
  const fixtureFile = path.join(dir, 'child-verdict.json');
  fs.writeFileSync(
    fixtureFile,
    JSON.stringify({ child_id: childId, worklog_dir: path.join(dir, '.worklog') }),
  );

  const script = path.join(dir, 'child-verdict.py');
  fs.writeFileSync(
    script,
    [
      'import json, subprocess, sys',
      'sys.path.insert(0, sys.argv[2])',
      'import audit_runner as ar',
      'fixture = json.loads(open(sys.argv[1], encoding="utf-8").read())',
      'cli_argv = json.loads(sys.argv[3])',
      'def runner(cmd, **kwargs):',
      '    argv = list(cmd)',
      '    if argv and argv[0] == "wl":',
      '        argv = cli_argv + argv[1:]',
      '    return subprocess.run(argv, check=False, text=True, capture_output=True, **kwargs)',
      'print(json.dumps(list(ar._get_child_audit_verdict(',
      '    runner, fixture["child_id"], worklog_dir=fixture["worklog_dir"]))))',
    ].join('\n'),
  );

  const output = execFileSync(
    'python3',
    [script, fixtureFile, AUDIT_SCRIPTS as string, JSON.stringify(cliInvocation())],
    { encoding: 'utf8' },
  ).trim();
  return JSON.parse(output) as [boolean | null, string, string | null];
}

describe('session-persisted child reuse honours the recorded schema (WL-0MXLZN6E1000Z8UE)', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Child reuse schema', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  it.skipIf(OUTCOME.kind !== 'ok')(
    'reuses the verdict when the record declares schema 3 (AC2)',
    async () => {
      const descriptionFile = path.join(state.tempDir, 'child-description.md');
      fs.writeFileSync(descriptionFile, DESCRIPTION_ONLY_DESCRIPTION);
      const created = JSON.parse(
        (
          await execAsync(
            `tsx ${cliPath} --json create -t "${DESCRIPTION_ONLY_TITLE}" --description-file ${descriptionFile}`,
          )
        ).stdout,
      ) as { workItem: { id: string } };
      const childId = created.workItem.id;

      // A session-persisted report: no embedded `Audit content fingerprint:`
      // line, so the runner must read the digest from the audit record.
      const reportFile = path.join(state.tempDir, 'child-audit.md');
      fs.writeFileSync(
        reportFile,
        'Ready to close: Yes\n\nAll criteria on the child are acceptable.\n',
      );
      await execAsync(
        `tsx ${cliPath} --json audit-set ${childId} --ready-to-close yes --audit-file ${reportFile}`,
      );

      const shown = JSON.parse(
        (await execAsync(`tsx ${cliPath} --json audit-show ${childId}`)).stdout,
      ) as {
        audit: {
          fingerprint: string | null;
          fingerprintSchema: number | null;
          auditedAt: string;
          rawOutput: string | null;
        };
      };
      expect(shown.audit.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(shown.audit.fingerprintSchema).toBe(3);

      const oracle = childReuseOracle(state.tempDir, childId, shown.audit);

      // The record's declared schema is honoured: resolve (3, stored digest).
      expect(oracle.resolved).toEqual([3, shown.audit.fingerprint]);
      // And the runner's current schema-3 digest equals the stored one.
      expect(oracle.currentSchema3).toBe(shown.audit.fingerprint);

      // The unchanged child is reused, not re-screened.
      expect(oracle.verdict[0]).toBe(true);
      expect(oracle.verdict[1]).toBe('ready');
      expect(oracle.verdict[2]).toBe(shown.audit.auditedAt);

      // Pre-fix shape (no declared schema) fails safe to schema 2, whose
      // description-only digest can never match the stored schema-3 digest.
      expect(oracle.withoutSchema?.[0]).toBe(2);
      expect(oracle.currentSchema2).not.toBe(shown.audit.fingerprint);
    },
  );
});

/**
 * Row-backed acceptance criteria reuse honours the recorded schema
 * (WL-0MXM1OTIZ001KXKJ).
 *
 * The sibling block above proves the marker only for a **description-only**
 * child, where the runner's prose fallback and `wl`'s resolver happen to agree
 * on the same four rows. The field failure this block pins was on a child whose
 * criteria live in the `acceptance_criteria` **table**: `wl audit-set` stored a
 * schema-3 digest over the table rows, the runner (guessing schema 2 when no
 * marker was declared) re-derived the description-only digest, and the child
 * was reported `stale` forever, so the parent audit never converged.
 *
 * Provenance (AC3 — the Phonon case): child `PH-0MX0BO5AF003II30`'s stored
 * digest was
 * `aa68931cf5424f856035b712e28512323ffb69d9209b9eff25e1f7b20e41c711` — the
 * schema-3 (table-row) derivation — while the schema-2 (description-only)
 * derivation was
 * `af84f5ad7f7cffcce5bb09c5be63b79ae4f668e0a788514e46ae928a13d7510e`.
 * Those two quantities can never be equal, which is precisely the false-stale
 * verdict this test makes impossible to reintroduce silently.
 *
 * The test drives the runner's own functions against a real `wl` store, so a
 * divergence between `resolveFingerprintAcceptanceCriteria` (writer) and
 * `_fingerprint_ac_rows` (reader) fails the digest equality assertion.
 */

const ROW_BACKED_TITLE = 'Row-backed AC reuse fixture';

/**
 * No `## Acceptance Criteria` prose at all: the persisted table rows are the
 * only AC source, so the prose fallback cannot mask a reader/writer drift.
 */
const ROW_BACKED_DESCRIPTION = [
  '# Row-backed AC reuse fixture',
  '',
  'This item keeps its acceptance criteria only in the `acceptance_criteria` table.',
  '',
  '## Key Files',
  '',
  '- `src/audit-fingerprint.ts`',
].join('\n');

/** The table rows persisted before the audit is written. */
const ROW_BACKED_CRITERIA = [
  'The first table-backed criterion is met.',
  'The second table-backed criterion is met.',
  'The third table-backed criterion is met.',
];

describe('row-backed acceptance criteria reuse honours the recorded schema (WL-0MXM1OTIZ001KXKJ)', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'Row-backed AC reuse schema', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  /** Write *description* to a file and apply it to *itemId*. */
  async function setDescription(itemId: string, description: string): Promise<void> {
    const file = path.join(state.tempDir, `description-${Date.now()}-${Math.random()}.md`);
    fs.writeFileSync(file, description);
    await execAsync(`tsx ${cliPath} --json update ${itemId} --description-file ${file}`);
  }

  it.skipIf(OUTCOME.kind !== 'ok')(
    'stores schema 3 over the AC rows and reuses it until those rows change (AC1/AC2)',
    async () => {
      const descriptionFile = path.join(state.tempDir, 'child-description.md');
      fs.writeFileSync(descriptionFile, ROW_BACKED_DESCRIPTION);
      const created = JSON.parse(
        (
          await execAsync(
            `tsx ${cliPath} --json create -t "${ROW_BACKED_TITLE}" --description-file ${descriptionFile}`,
          )
        ).stdout,
      ) as { workItem: { id: string } };
      const childId = created.workItem.id;

      // The premise: the criteria are persisted table rows, not prose.
      for (const criterion of ROW_BACKED_CRITERIA) {
        await execAsync(`tsx ${cliPath} --json ac add ${childId} "${criterion}"`);
      }
      const acTable = JSON.parse(
        (await execAsync(`tsx ${cliPath} --json ac show ${childId}`)).stdout,
      ) as { count: number; criteria: Array<{ id: string; text: string }> };
      expect(acTable.count, 'the fixture must have table rows').toBe(ROW_BACKED_CRITERIA.length);
      expect(acTable.criteria.map(row => row.text)).toEqual(ROW_BACKED_CRITERIA);

      // A session-persisted report: no embedded `Audit content fingerprint:`
      // line, so the runner must read the digest from the audit record.
      const reportFile = path.join(state.tempDir, 'child-audit.md');
      fs.writeFileSync(
        reportFile,
        'Ready to close: Yes\n\nAll table-backed criteria on the child are acceptable.\n',
      );
      await execAsync(
        `tsx ${cliPath} --json audit-set ${childId} --ready-to-close yes --audit-file ${reportFile}`,
      );

      const shown = JSON.parse(
        (await execAsync(`tsx ${cliPath} --json audit-show ${childId}`)).stdout,
      ) as {
        audit: {
          fingerprint: string | null;
          fingerprintSchema: number | null;
          auditedAt: string;
          rawOutput: string | null;
        };
      };
      expect(shown.audit.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      // AC1: the marker names the formula that produced the digest.
      expect(shown.audit.fingerprintSchema).toBe(3);
      // AC2: the report body carries no embedded versioned marker; the digest
      // comes from the audit record only.
      expect(shown.audit.rawOutput ?? '').not.toMatch(/Audit content fingerprint \(v/);

      const oracle = childReuseOracle(state.tempDir, childId, shown.audit);

      // The runner's schema-3 derivation (its own table-first AC read) is
      // byte-identical to the digest `wl` stored from its resolver payload.
      expect(oracle.currentSchema3).toMatch(/^[0-9a-f]{64}$/);
      expect(oracle.currentSchema3).toBe(shown.audit.fingerprint);
      expect(oracle.resolved).toEqual([3, shown.audit.fingerprint]);

      // The unchanged, row-backed child is reused, not re-screened.
      expect(oracle.verdict[0]).toBe(true);
      expect(oracle.verdict[1]).toBe('ready');
      expect(oracle.verdict[2]).toBe(shown.audit.auditedAt);

      // A description-only derivation cannot equal the row-backed digest, so
      // guessing schema 2 is what turned this child `stale` in the field.
      expect(oracle.currentSchema2).not.toBe(shown.audit.fingerprint);

      // ── The gate never blanket-trusts a stored audit: content changes go
      // `stale`, and restoring the content goes `ready` again.
      await setDescription(childId, `${ROW_BACKED_DESCRIPTION}\n\nA later description edit.\n`);
      const afterDescriptionChange = childAuditVerdict(state.tempDir, childId);
      expect(afterDescriptionChange[0]).toBe(null);
      expect(afterDescriptionChange[1]).toBe('stale');
      expect(afterDescriptionChange[2]).toBe(shown.audit.auditedAt);

      await setDescription(childId, ROW_BACKED_DESCRIPTION);
      const afterRestore = childAuditVerdict(state.tempDir, childId);
      expect(afterRestore[0]).toBe(true);
      expect(afterRestore[1]).toBe('ready');

      // Re-wording a single AC row must invalidate the stored audit too, and
      // must move the schema-3 digest itself (proof the rows are hashed).
      const firstRow = acTable.criteria[0];
      await execAsync(
        `tsx ${cliPath} --json ac update ${firstRow.id} --text "${ROW_BACKED_CRITERIA[0]} (reworded)"`,
      );
      const afterAcRowChange = childReuseOracle(state.tempDir, childId, shown.audit);
      expect(afterAcRowChange.verdict[0]).toBe(null);
      expect(afterAcRowChange.verdict[1]).toBe('stale');
      expect(afterAcRowChange.verdict[2]).toBe(shown.audit.auditedAt);
      expect(afterAcRowChange.currentSchema3).not.toBe(shown.audit.fingerprint);
    },
    // This test spawns ~10 CLI processes and three Python oracles; the default
    // 30 s budget is exceeded under the full suite's six-worker load (the
    // failure it produced was a timeout, not a verdict change).
    180_000,
  );
});

/**
 * In-main-slot child reuse converges (WL-0MXJ4XFZK003QVUX).
 *
 * The runner's in-main-slot child gate is reproduced end to end against a temp
 * worklog holding a parent plus two description-only children. The harness
 * executes the runner's OWN decision sequence — no `pi` call — and persists the
 * pending-screens signal exactly as report assembly does:
 *
 *  1. `_read_pending_screens_signal` reads the previous run's signal.
 *  2. For each child, `_get_child_audit_verdict` consults the persisted audit
 *     record (`wl audit-show`), resolves its declared `fingerprintSchema`,
 *     recomputes the content digest and returns `(verdict, reason, auditedAt)`.
 *  3. A child resolving a verdict collects `_child_acs_from_own_audit` (its own
 *     audit table, else the prose criteria marked `met`); an unresolved child
 *     keeps the in-main-slot `partial` + "main-session review" placeholder that
 *     `_pending_main_slot_child_ids` detects.
 *  4. `_pending_main_slot_child_ids` is the single pending-resolution point.
 *  5. `_write_pending_screens_signal` writes/removes
 *     `<parent>.pending-screens.json` (the runner does this at report time), so
 *     an empty pending set removes the file.
 *  6. `_assemble_issue_report` renders the final report; the literal
 *     "Child screens pending" line appears only while the set is non-empty.
 *
 * The harness therefore proves convergence without a live `pi` run. The one
 * remaining live step (running the parent audit through `pi` after servicing
 * the emitted screens) is recorded as a documented limitation on the work
 * item.
 */

interface InMainSlotGateRun {
  /** `childId -> (verdict, reason, auditedAt)` from `_get_child_audit_verdict`. */
  verdicts: Record<string, [boolean | null, string, string | null]>;
  /** `_pending_main_slot_child_ids` over the resolved child results. */
  pending: string[];
  /** `pending_child_screens` in the persisted signal, or null when absent. */
  signalPending: string[] | null;
  /** Whether the assembled report carries the "Child screens pending" line. */
  reportHasPendingLine: boolean;
}

interface InMainSlotFixture {
  parent: { id: string; title: string; description: string };
  parentAcs: Array<{ text: string; verdict: string; evidence: string }>;
  children: Array<{
    id: string;
    title: string;
    description: string;
    status: string;
    stage: string;
    criteria: string[];
  }>;
}

/**
 * Run the runner's in-main-slot child gate sequence against the store in *dir*.
 *
 * The custom runner rewrites `wl` calls to this checkout's CLI entry (the same
 * `cliInvocation()` used by `runnerDigests`) and `_run_wl` injects
 * `--worklog-dir`, so every read targets the temp store. `AUDIT_CHECKPOINT_DIR`
 * is dropped from the child environment so the signal lands in the documented
 * default `<owning_root>/.worklog/audit-checkpoints`.
 */
function inMainSlotGateRun(dir: string, fixture: InMainSlotFixture): InMainSlotGateRun {
  const fixtureFile = path.join(dir, 'in-main-slot-gate.json');
  fs.writeFileSync(
    fixtureFile,
    JSON.stringify({
      ...fixture,
      worklog_dir: path.join(dir, '.worklog'),
      owning_root: dir,
    }),
  );

  const script = path.join(dir, 'in-main-slot-gate.py');
  fs.writeFileSync(
    script,
    [
      'import json, subprocess, sys',
      'from pathlib import Path',
      'sys.path.insert(0, sys.argv[2])',
      'import audit_runner as ar',
      'fixture = json.loads(open(sys.argv[1], encoding="utf-8").read())',
      'cli_argv = json.loads(sys.argv[3])',
      'def runner(cmd, **kwargs):',
      '    argv = list(cmd)',
      '    if argv and argv[0] == "wl":',
      '        argv = cli_argv + argv[1:]',
      '    return subprocess.run(argv, check=False, text=True, capture_output=True, **kwargs)',
      'worklog_dir = fixture["worklog_dir"]',
      'owning_root = fixture["owning_root"]',
      'parent_id = fixture["parent"]["id"]',
      'gate = {"verdicts": {}, "pending": [], "signalPending": None,',
      '        "reportHasPendingLine": False}',
      '# 1. The previous run\'s pending signal, read before this run rewrites it.',
      'stale_pending_ids = ar._read_pending_screens_signal(parent_id, owning_root)',
      '# 2-3. The Phase 1 child-verdict reuse pre-pass.',
      'child_results = []',
      'for child in fixture["children"]:',
      '    verdict, reason, audited_at = ar._get_child_audit_verdict(',
      '        runner, child["id"], worklog_dir=worklog_dir, child=child)',
      '    gate["verdicts"][child["id"]] = [verdict, reason, audited_at]',
      '    if verdict is not None:',
      '        ac_results = ar._child_acs_from_own_audit(',
      '            child, runner, worklog_dir=worklog_dir)',
      '        child_results.append({',
      '            "id": child["id"], "title": child["title"],',
      '            "status": child.get("status", "open"),',
      '            "stage": child.get("stage", ""),',
      '            "ac_results": ac_results,',
      '            "child_audit_ready": verdict is True,',
      '            "child_audit_not_ready": verdict is False,',
      '            "reused_from": audited_at,',
      '        })',
      '    else:',
      '        # Unserviced screen: the in-main-slot Phase 1 placeholder.',
      '        child_results.append({',
      '            "id": child["id"], "title": child["title"],',
      '            "status": child.get("status", "open"),',
      '            "stage": child.get("stage", ""),',
      '            "ac_results": [',
      '                {"text": text, "verdict": ar.VERDICT_PARTIAL,',
      '                 "evidence": ar.MAIN_SLOT_PENDING_EVIDENCE}',
      '                for text in child.get("criteria", [])',
      '            ],',
      '        })',
      '# 4. The single pending-resolution point.',
      'gate["pending"] = ar._pending_main_slot_child_ids(child_results)',
      '# 5. Persist/clear the resumable signal exactly as report assembly does.',
      'ar._write_pending_screens_signal(gate["pending"], parent_id, owning_root)',
      'checkpoint_dir = ar.resolve_checkpoint_dir(owning_root)',
      'signal = Path(checkpoint_dir) / (',
      '    parent_id + ar.PENDING_SCREENS_SIGNAL_SUFFIX)',
      'gate["signalPending"] = (',
      '    json.loads(signal.read_text(encoding="utf-8"))',
      '    .get("pending_child_screens")',
      '    if signal.is_file() else None)',
      '# 6. The final report\'s "Child screens pending" gate line.',
      'report = ar._assemble_issue_report(',
      '    fixture["parent"], fixture["parentAcs"], child_results,',
      '    stale_pending_ids=stale_pending_ids)',
      'gate["reportHasPendingLine"] = "Child screens pending" in report',
      'print(json.dumps(gate))',
    ].join('\n'),
  );

  const env = { ...process.env };
  delete env.AUDIT_CHECKPOINT_DIR;
  const output = execFileSync(
    'python3',
    [script, fixtureFile, AUDIT_SCRIPTS as string, JSON.stringify(cliInvocation())],
    { encoding: 'utf8', env },
  ).trim();
  return JSON.parse(output) as InMainSlotGateRun;
}

describe('in-main-slot child reuse converges (WL-0MXJ4XFZK003QVUX)', () => {
  let state: { tempDir: string; originalCwd: string };

  beforeEach(() => {
    state = enterTempDir();
    writeConfig(state.tempDir, 'In-main-slot child reuse', 'TEST');
    writeInitSemaphore(state.tempDir);
  });

  afterEach(() => {
    leaveTempDir(state);
  });

  /** Create the parent plus two description-only child items. */
  async function createFixture(): Promise<{
    parent: { id: string; title: string; description: string };
    children: Array<{ id: string; title: string; description: string }>;
    signalPath: string;
  }> {
    const parentTitle = 'In-main-slot parent';
    const parentDescription = '# In-main-slot parent\n\nParent of two prose-only children.\n';
    const parentFile = path.join(state.tempDir, 'parent.md');
    fs.writeFileSync(parentFile, parentDescription);
    const parent = JSON.parse(
      (
        await execAsync(
          `tsx ${cliPath} --json create -t "${parentTitle}" --description-file ${parentFile}`,
        )
      ).stdout,
    ).workItem as { id: string; title: string; description: string };

    const children: Array<{ id: string; title: string; description: string }> = [];
    for (const title of ['Child one', 'Child two']) {
      const descriptionFile = path.join(
        state.tempDir,
        `${title.replace(/\s+/g, '-').toLowerCase()}.md`,
      );
      fs.writeFileSync(descriptionFile, DESCRIPTION_ONLY_DESCRIPTION);
      const child = JSON.parse(
        (
          await execAsync(
            `tsx ${cliPath} --json create -t "${title}" --parent ${parent.id} --description-file ${descriptionFile}`,
          )
        ).stdout,
      ).workItem as { id: string; title: string; description: string };
      // The premise: the criteria live only in the description prose, so the
      // AC table has zero rows and the runner takes its prose fallback.
      const acTable = JSON.parse(
        (await execAsync(`tsx ${cliPath} --json ac show ${child.id}`)).stdout,
      ) as { count: number };
      expect(acTable.count, 'the fixture must have zero AC table rows').toBe(0);
      children.push(child);
    }

    return {
      parent,
      children,
      signalPath: path.join(
        state.tempDir,
        '.worklog',
        'audit-checkpoints',
        `${parent.id}.pending-screens.json`,
      ),
    };
  }

  /** Persist a session-persisted child audit (no embedded fingerprint line). */
  async function serviceChild(childId: string): Promise<{ auditedAt: string }> {
    const reportFile = path.join(state.tempDir, `${childId}-audit.md`);
    fs.writeFileSync(
      reportFile,
      'Ready to close: Yes\n\nAll criteria on the child are acceptable.\n',
    );
    await execAsync(
      `tsx ${cliPath} --json audit-set ${childId} --ready-to-close yes --audit-file ${reportFile}`,
    );
    const shown = JSON.parse(
      (await execAsync(`tsx ${cliPath} --json audit-show ${childId}`)).stdout,
    ) as { audit: { fingerprintSchema: number | null; auditedAt: string } };
    // The wl side records the formula, which is what makes reuse possible.
    expect(shown.audit.fingerprintSchema).toBe(3);
    return { auditedAt: shown.audit.auditedAt };
  }

  /**
   * Re-read the children from the store, as the runner's Phase 1 does via
   * `wl show --children` before passing `child` into the reuse gate.
   */
  async function refreshChildren(
    children: Array<{ id: string; title: string; description: string }>,
  ): Promise<Array<{ id: string; title: string; description: string }>> {
    const refreshed: Array<{ id: string; title: string; description: string }> = [];
    for (const child of children) {
      const shown = JSON.parse(
        (await execAsync(`tsx ${cliPath} --json show ${child.id}`)).stdout,
      ).workItem as { id: string; title: string; description: string };
      refreshed.push({
        id: shown.id,
        title: shown.title,
        description: shown.description,
      });
    }
    return refreshed;
  }

  function gateFixture(fixture: {
    parent: { id: string; title: string; description: string };
    children: Array<{ id: string; title: string; description: string }>;
  }): InMainSlotFixture {
    return {
      parent: fixture.parent,
      parentAcs: [
        {
          text: 'The parent is acceptable.',
          verdict: 'met',
          evidence: 'Fixture parent criterion.',
        },
      ],
      children: fixture.children.map((child) => ({
        ...child,
        status: 'open',
        stage: '',
        criteria: DESCRIPTION_ONLY_CRITERIA,
      })),
    };
  }

  it.skipIf(OUTCOME.kind !== 'ok')(
    'reuses both unchanged children and clears the pending-screens signal (AC1, AC3)',
    async () => {
      const { parent, children, signalPath } = await createFixture();
      const ids = children.map((c) => c.id);

      // Pre-service run: both screens are emitted and the signal is written.
      const before = inMainSlotGateRun(state.tempDir, gateFixture({ parent, children }));
      expect(before.verdicts[ids[0]][1]).toBe('no_audit');
      expect(before.verdicts[ids[1]][1]).toBe('no_audit');
      expect(before.pending.sort()).toEqual([...ids].sort());
      expect(before.signalPending?.sort()).toEqual([...ids].sort());
      expect(before.reportHasPendingLine).toBe(true);
      expect(fs.existsSync(signalPath)).toBe(true);

      // Service both emitted screens through the documented command.
      const audited = await Promise.all(ids.map((id) => serviceChild(id)));

      // Post-service run: every screen is serviced, so the gate converges.
      const after = inMainSlotGateRun(state.tempDir, gateFixture({ parent, children }));

      // AC1 — unchanged description-only children are reused, with auditedAt.
      ids.forEach((id, index) => {
        expect(after.verdicts[id]).toEqual([true, 'ready', audited[index].auditedAt]);
      });
      expect(after.pending).toEqual([]);

      // AC1/AC3 — the signal is cleared and the report carries no pending line.
      expect(after.signalPending).toBeNull();
      expect(fs.existsSync(signalPath)).toBe(false);
      expect(after.reportHasPendingLine).toBe(false);
    },
    // The python oracle plus several CLI spawns exceed the 30s default under
    // full-suite load; the same budget the sibling CLI-heavy suites use.
    120000,
  );

  it.skipIf(OUTCOME.kind !== 'ok')(
    'reports stale after a serviced child description changes (AC2)',
    async () => {
      const { parent, children, signalPath } = await createFixture();
      const [childA, childB] = children;

      // Service both screens so the baseline run converges.
      const auditedA = await serviceChild(childA.id);
      const auditedB = await serviceChild(childB.id);
      const converged = inMainSlotGateRun(
        state.tempDir,
        gateFixture({ parent, children }),
      );
      expect(converged.pending).toEqual([]);
      expect(converged.reportHasPendingLine).toBe(false);

      // Change one serviced child's description: the stored audit must not be
      // blanket-trusted. The other child's verdict still resolves.
      const changedFile = path.join(state.tempDir, 'child-two-changed.md');
      fs.writeFileSync(
        changedFile,
        DESCRIPTION_ONLY_DESCRIPTION.replace(
          'This item keeps its acceptance criteria in the description prose only.',
          'This item was edited after its audit and must be re-screened.',
        ),
      );
      await execAsync(
        `tsx ${cliPath} --json update ${childB.id} --description-file ${changedFile}`,
      );

      // Re-read the children so the gate sees the edited description (the
      // runner passes the item it fetched, not a cached copy).
      const refreshed = await refreshChildren(children);
      expect(refreshed[1].description).not.toBe(childB.description);

      const after = inMainSlotGateRun(
        state.tempDir,
        gateFixture({ parent, children: refreshed }),
      );

      // AC2 — the edited child is stale; the untouched child is still ready.
      expect(after.verdicts[childB.id]).toEqual([null, 'stale', auditedB.auditedAt]);
      expect(after.verdicts[childA.id]).toEqual([true, 'ready', auditedA.auditedAt]);

      // Only the still-stale screen remains pending, so it is re-emitted.
      expect(after.pending).toEqual([childB.id]);
      expect(after.signalPending).toEqual([childB.id]);
      expect(after.reportHasPendingLine).toBe(true);
      expect(fs.existsSync(signalPath)).toBe(true);
    },
    120000,
  );
});
