/**
 * Probe for the installed audit skill's fingerprint implementation and
 * evaluate whether it is compatible with this repository's expectations.
 *
 * Contract: the installed skill's `_compute_content_fingerprint` must accept
 * the documented `work_item` and `acceptance_criteria` parameters, and its
 * declared schema (`_AUDIT_CONTENT_FINGERPRINT_SCHEMA`) must be one this
 * repository accepts — `{2, 3}` during the schema-2 → schema-3 lockstep
 * transition (WL-0MWXJH6GF004A7KF), not a single hard-coded literal. A
 * **schema skew** — a declared schema outside the accepted set — is a **hard
 * failure** because a stale or ahead fingerprint algorithm cannot be trusted
 * to produce comparable digests. An **undeclared schema** (pre-v2 install)
 * is also a hard failure: without a version number the installed algorithm
 * cannot be proven compatible (fail-safe). A host whose declared set
 * (`_AUDIT_CONTENT_FINGERPRINT_SCHEMAS`) shares no formula with this
 * repository's set fails too, so the transition can never silently pass two
 * installs that compute nothing in common.
 *
 * Genuine **environment unavailability** (no scripts dir, no python3, or
 * unimportable module) remains a **skip** so CI images stay green.
 */

import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** The fingerprint schema this repository implements. */
export { AUDIT_CONTENT_FINGERPRINT_SCHEMA } from './audit-fingerprint.js';

/** The fingerprint schemas this repository accepts (see the module doc). */
export {
  AUDIT_CONTENT_FINGERPRINT_SCHEMAS,
  isAcceptedFingerprintSchema,
} from './audit-fingerprint.js';

/* ------------------------------------------------------------------ */
/*  Public contract & outcome model                                   */
/* ------------------------------------------------------------------ */

/** Contract of the INSTALLED helper: schema constants and signature. */
export interface InstalledContract {
  schema: number | null;
  params: string[];
  /**
   * Accepted-schema set the installed helper declares
   * (`_AUDIT_CONTENT_FINGERPRINT_SCHEMAS`), `[]` when it declares none.
   * Optional so a probe of an older install keeps working.
   */
  schemas?: number[];
}

/**
 * Why the probe failed: `signature` (the installed function cannot take the
 * documented parameters), `schema` (its declared schema is outside the
 * accepted set, or undeclared) or `schema-set` (both sides are schema-aware but
 * share no common formula). Consumers such as `wl doctor` report schema skew
 * only, so the code keeps the two apart without parsing prose.
 */
export type InstalledContractFailureCode = 'signature' | 'schema' | 'schema-set';

/** Discriminated outcome of the installed-skill probe. */
export type InstalledContractOutcome =
  | { kind: 'ok'; contract: InstalledContract }
  | { kind: 'skip'; reason: string }
  | { kind: 'fail'; reason: string; code: InstalledContractFailureCode };

/* ------------------------------------------------------------------ */
/*  Helpers — environment probes                                      */
/* ------------------------------------------------------------------ */

/** Locate the installed audit skill's scripts directory (or null). */
export function findAuditScripts(): string | null {
  const candidates = [
    process.env.AUDIT_SKILL_SCRIPTS,
    path.join(os.homedir(), '.pi', 'agent', 'skills', 'audit', 'scripts'),
    path.join(process.cwd(), '..', 'SorraAgents', 'skill', 'audit', 'scripts'),
  ].filter((p): p is string => Boolean(p));
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'audit_runner.py'))) return dir;
  }
  return null;
}

export function pythonAvailable(): boolean {
  try {
    execFileSync('python3', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Probe the installed audit skill for its schema version and function
 * signature via a tiny inline Python script.
 *
 * Returns `null` when the module cannot be imported or the function is
 * absent — this is an *environment* issue, not a schema mismatch.
 */
export function probeInstalledContract(
  scriptsDir: string,
): InstalledContract | null {
  const probe = [
    'import inspect, json, sys',
    'sys.path.insert(0, sys.argv[1])',
    'import audit_runner as ar',
    'fn = getattr(ar, "_compute_content_fingerprint", None)',
    'declared = getattr(ar, "_AUDIT_CONTENT_FINGERPRINT_SCHEMAS", None)',
    'print(json.dumps({',
    '    "schema": getattr(ar, "_AUDIT_CONTENT_FINGERPRINT_SCHEMA", None),',
    '    "schemas": sorted(declared) if declared is not None else [],',
    '    "params": list(inspect.signature(fn).parameters) if fn else [],',
    '    "available": fn is not None,',
    '}))',
  ].join('\n');
  try {
    const out = execFileSync('python3', ['-c', probe, scriptsDir], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    const parsed = JSON.parse(out) as InstalledContract & { available?: boolean };
    if (parsed.available === false) return null;
    return {
      schema: parsed.schema ?? null,
      params: parsed.params ?? [],
      schemas: Array.isArray(parsed.schemas) ? parsed.schemas : [],
    };
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/*  Public evaluation — fail-on-skew policy                           */
/* ------------------------------------------------------------------ */

/**
 * Decide whether the installed helper can be compared with this
 * repository's implementation.
 *
 * **Fail-on-skew:** any declared schema outside the accepted set is a hard
 * **failure** (not a skip). An undeclared schema (null) is also a failure
 * because the algorithm cannot be proven compatible. During the schema-2 →
 * schema-3 transition *both* accepted schemas pass, so a peer that has not
 * yet shipped the bump stays comparable (WL-0MWXJH6GF004A7KF).
 *
 * *acceptedSchemas* is the set of formulas this repository can validate —
 * `AUDIT_CONTENT_FINGERPRINT_SCHEMAS` (`[2, 3]`) in production. A bare number
 * is accepted for callers that genuinely expect one literal.
 *
 * Genuine **environment unavailability** — no scripts dir, no python3,
 * or unimportable module — returns a **skip** with a descriptive reason.
 *
 * Returns `null` only when the helper matches the contract exactly.
 */
export function evaluateInstalledContract(
  contract: InstalledContract | null,
  scriptsDir: string | null,
  acceptedSchemas: number | readonly number[],
  pythonOk = true,
): InstalledContractOutcome {
  const accepted = typeof acceptedSchemas === 'number' ? [acceptedSchemas] : [...acceptedSchemas];
  const acceptedLabel = accepted.map(n => `schema ${n}`).join(' or ');
  // --- environment: skip ---
  if (!scriptsDir) {
    return {
      kind: 'skip',
      reason:
        'installed audit skill not found (set AUDIT_SKILL_SCRIPTS to its scripts dir)',
    };
  }
  if (!pythonOk) {
    return { kind: 'skip', reason: 'python3 not available on PATH' };
  }
  if (!contract) {
    return {
      kind: 'skip',
      reason: `could not import _compute_content_fingerprint from ${scriptsDir}`,
    };
  }

  // --- signature check: fail ---
  if (!contract.params.includes('work_item')) {
    return {
      kind: 'fail',
      code: 'signature',
      reason:
        `installed audit skill signature (${contract.params.join(', ') || '<none>'}) ` +
        `cannot accept work_item= — update the framework install ` +
        `(scripts/install_pi.sh) or set AUDIT_SKILL_SCRIPTS`,
    };
  }
  // A schema-3 helper must also accept the acceptance-criteria rows that make
  // up the schema-3 payload; a schema-2 peer cannot have that parameter.
  if (contract.schema === 3 && !contract.params.includes('acceptance_criteria')) {
    return {
      kind: 'fail',
      code: 'signature',
      reason:
        `installed audit skill signature (${contract.params.join(', ')}) ` +
        `declares schema 3 but cannot accept acceptance_criteria= — its digests ` +
        `would ignore the AC rows. Update the framework install ` +
        `(scripts/install_pi.sh) or set AUDIT_SKILL_SCRIPTS`,
    };
  }

  // --- schema check: fail-on-skew ---
  if (contract.schema === null || !accepted.includes(contract.schema)) {
    // `contract.schema` comes from the installed skill's
    // `_AUDIT_CONTENT_FINGERPRINT_SCHEMA` constant — null means the lookup
    // found no declared schema (pre-v2 install), which cannot be proven
    // compatible (fail-safe: never claim parity on unprovable data).
    const installed =
      contract.schema === null
        ? `no declared _AUDIT_CONTENT_FINGERPRINT_SCHEMA (lookup returned <none>)`
        : `schema ${contract.schema}`;
    return {
      kind: 'fail',
      code: 'schema',
      reason:
        `installed audit skill at ${scriptsDir} implements ${installed} ` +
        `but this repository accepts ${acceptedLabel}` +
        ` — reinstall via scripts/install_pi.sh or set AUDIT_SKILL_SCRIPTS`,
    };
  }

  // --- declared-set check: fail when the two sets share no formula ---
  // A transition window is only safe while both sides can compute at least one
  // common schema; otherwise every digest comparison is meaningless.
  const declaredSet = contract.schemas ?? [];
  if (declaredSet.length > 0 && !declaredSet.some(schema => accepted.includes(schema))) {
    return {
      kind: 'fail',
      code: 'schema-set',
      reason:
        `installed audit skill at ${scriptsDir} accepts schema ` +
        `{${declaredSet.join(', ')}} but this repository accepts ${acceptedLabel}` +
        ` — no common fingerprint formula; reinstall via scripts/install_pi.sh ` +
        `or set AUDIT_SKILL_SCRIPTS`,
    };
  }

  // --- all clear ---
  return { kind: 'ok', contract };
}
