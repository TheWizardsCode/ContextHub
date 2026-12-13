/**
 * Canonical audit content fingerprint — TypeScript port (schema 3).
 *
 * Mirrors the audit skill's `audit_runner._compute_content_fingerprint`
 * (SorraAgents) so a stored audit `fingerprint` can be compared against the
 * item's *current* content at read time by the shared `isAuditFresh`
 * predicate (WL-0MUBVH5S0008NQ9K). Without this, `wl list` emits no
 * `currentFingerprint` and freshness always degrades to the fragile 60 s time
 * gate (WL-0MUN7QWFP0010EQC).
 *
 * The canonical fingerprint is **schema 3** — the work item's OWN data only:
 *
 * ```text
 * sha256( json.dumps({
 *   "schema":             3,
 *   "title_hash":         sha256(title),
 *   "description_hash":   sha256(description),
 *   "acceptance_criteria": [
 *     {"id": <ac id>, "position": <0-based order>,
 *      "text": <criterion text>, "status": <met|unmet|partial|modified>},
 *     ...in the item's stated order
 *   ],
 * }, sort_keys=True) )
 * ```
 *
 * Schema 3 (WL-0MWXJH6GF004A7KF) hashes the item's ordered
 * `acceptance_criteria` rows in addition to schema 2's `title_hash` +
 * `description_hash`, so re-wording, re-ordering or re-statusing a criterion
 * invalidates a stored audit exactly as a description edit does. Schema 2 —
 * the description-only payload — is still computed for a peer that declares it
 * during the lockstep transition (`AUDIT_CONTENT_FINGERPRINT_SCHEMAS`); an
 * already-stored schema-2 digest can never match a schema-3 digest, so those
 * audits are stale until re-run.
 *
 * The description carries the Key Files section (and, until the strip
 * migration lands, may still carry the criteria prose), so that content is
 * covered by `description_hash`. No comment-derived input
 * and no repository state are hashed: the computation performs **zero git
 * invocations** (SA-0MVIDI8E00063OOP), so only a change to this work item's
 * own title/description invalidates a stored audit — unrelated commits,
 * working-tree changes, touched-file edits, comments and lifecycle-field
 * changes never do. On a large worklog that also removes a per-item git
 * subprocess cost from the `wl list` / `wl worklist` read path
 * (WL-0MVK5SWZE00254Y7).
 *
 * The payload is serialised with Python's `json.dumps(..., sort_keys=True)`
 * canonical form (`, ` / `: ` separators, recursively sorted keys,
 * `ensure_ascii` escaping) and hashed as UTF-8, so the digest is byte-for-byte
 * identical to the Python implementation. `json.dumps` semantics are covered
 * by tests; the arrangement of the payload mirrors the Python source.
 *
 * **One AC-row source (WL-0MXJ4XM3Q000C46J).** The schema-3 payload hashes the
 * same ordered rows the audit skill hashes: the item's persisted
 * `acceptance_criteria` table rows when present, otherwise the criteria parsed
 * out of the description prose (the legacy path, rows with `id`/`status`
 * `null` and a zero-based `position`). Every fingerprint call site obtains its
 * rows through {@link resolveFingerprintAcceptanceCriteria} — never by passing
 * raw table rows and never by omitting the description — so a
 * description-only item digest agrees with the runner's prose fallback
 * (`shared.tree_coverage.fetch_acceptance_criteria`).
 *
 * **Fail-on-skew contract.** A digest is only meaningful against an installed
 * audit skill built to the same schema. The parity test
 * (`tests/unit/audit-fingerprint-parity.test.ts`) probes the installed helper's
 * `inspect.signature`, `_AUDIT_CONTENT_FINGERPRINT_SCHEMA` and
 * `_AUDIT_CONTENT_FINGERPRINT_SCHEMAS` through the shared probe in
 * `audit-fingerprint-installed.ts` and **fails** on any declared schema outside
 * the accepted set (`{2, 3}` during the lockstep transition), on an undeclared
 * schema, on an installed accepted set that shares no formula with this
 * repository, and on a signature that cannot accept `work_item=` or
 * `acceptance_criteria=`. A skew must never be a silent skip: a schema-1
 * digest can never match the current one, so the failure is the signal to fix
 * the host. Only missing host tooling (no scripts directory, no `python3`, or
 * an unimportable helper) is skipped, keeping CI images green.
 * `wl doctor` surfaces the same skew as the warning-level
 * `audit-fingerprint.schema-skew` check; remediation is in
 * `docs/dev/audit-fingerprint.md` § "Parity check and host tooling skew".
 *
 * The git/path helpers below (`resolveTouchedFiles`, `computePathFingerprints`,
 * `extractKeyFiles`, `normaliseRepoPath`) are no longer part of the fingerprint;
 * they are retained because they are exported utilities with their own tests
 * (removal is tracked separately rather than widening this contract change).
 */

import { createHash } from 'crypto';
import { execFileSync } from 'child_process';
import { extractAcceptanceCriteria } from '@worklog/shared/acceptance-criteria';

/** Result of a git invocation. A non-zero exit is `ok: false`, never thrown. */
export interface GitResult {
  ok: boolean;
  stdout: string;
}

/**
 * Injectable git runner. Receives the git arguments (without the leading
 * `git`) and returns their result. Production callers supply a
 * `child_process`-backed runner rooted at the repository; tests supply a
 * fixture so no real repository is needed.
 */
export type GitRunner = (args: string[]) => GitResult;

/** Marker used to delimit commit headers in `git log --format`. */
const TOUCHED_FILES_COMMIT_MARKER = '__WL_COMMIT__';

/**
 * Build the production git runner for a repository working directory.
 *
 * Non-zero exits are returned as `{ ok: false, stdout }` rather than thrown,
 * mirroring the audit skill's `subprocess.run(check=False)` contract: several
 * probes (`git rev-parse HEAD:<path>`) legitimately fail for untracked paths
 * and must fall back rather than abort the whole computation.
 */
export function createGitRunner(cwd: string): GitRunner {
  return (args: string[]): GitResult => {
    try {
      const stdout = execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      return { ok: true, stdout };
    } catch (error) {
      const stdout = (error as { stdout?: string | Buffer }).stdout;
      return { ok: false, stdout: stdout ? stdout.toString() : '' };
    }
  };
}

/** SHA-256 hex digest of a UTF-8 string. */
export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Normalise a git-reported or Key-Files path for comparison.
 *
 * Mirrors `audit_runner._normalise_repo_path`: strips surrounding
 * whitespace/backticks/quotes and a leading `./`, so the same file resolved
 * from `git log --name-only` (which may quote paths with special characters)
 * and from the description's Key Files section compares equal.
 */
export function normaliseRepoPath(path: string | null | undefined): string {
  let p = (path ?? '').trim();
  // Python str.strip("`") removes leading/trailing backticks only.
  p = p.replace(/^`+/, '').replace(/`+$/, '').trim();
  if (p.length >= 2 && p.startsWith('"') && p.endsWith('"')) {
    p = p.slice(1, -1);
  }
  p = p.replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  while (p.startsWith('./')) p = p.slice(2);
  return p.trim();
}

/**
 * Extract file paths from a work item's Key Files section.
 *
 * Mirrors `audit_runner._extract_key_files`: finds a markdown heading like
 * `## Key Files` (or `## Key Files (predicted)`) and returns the
 * backtick-quoted paths listed beneath it (one per bullet/numbered line),
 * falling back to the first whitespace-delimited token on a bullet line.
 * Returns an empty list when no Key Files section is present.
 */
export function extractKeyFiles(description: string | null | undefined): string[] {
  if (!description) return [];
  const heading = /^#{0,4}\s*Key Files.*?$/im.exec(description);
  if (!heading) return [];

  const files: string[] = [];
  const rest = description.slice(heading.index + heading[0].length);
  for (const rawLine of rest.split('\n')) {
    const stripped = rawLine.trim();
    if (!stripped) continue;
    if (/^#{1,6}\s/.test(stripped)) break; // next heading ends the section
    const backtick = /`([^`]+)`/.exec(stripped);
    let candidate = '';
    if (backtick) {
      candidate = backtick[1].trim();
    } else {
      const bullet = /^[-*]\s+(\S+)/.exec(stripped);
      candidate = bullet ? bullet[1] : '';
    }
    if (candidate) files.push(candidate);
  }
  return files;
}

/**
 * Serialise a value exactly as Python's `json.dumps(value, sort_keys=True)`
 * does: recursively sorted object keys, `, ` / `: ` separators, and
 * `ensure_ascii=True` string escaping (non-ASCII as `\uXXXX`, surrogate
 * pairs for supplementary-plane characters).
 *
 * The fingerprint payload contains only strings, string arrays and nested
 * string objects, so number/bool/null handling is present for completeness
 * but is not exercised by the payload.
 */
export function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return JSON.stringify(value);
  if (typeof value === 'string') return pythonJsonString(value);
  if (Array.isArray(value)) {
    return '[' + value.map(canonicalJson).join(', ') + ']';
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    return (
      '{' +
      keys.map(k => pythonJsonString(k) + ': ' + canonicalJson(record[k])).join(', ') +
      '}'
    );
  }
  throw new TypeError(`canonicalJson: unsupported value type ${typeof value}`);
}

/**
 * Python `json.dumps(ensure_ascii=True)` string encoding, quoted.
 *
 * Control characters use the short escapes Python emits (`\b \f \n \r \t`),
 * other control characters and non-ASCII code points use `\uXXXX` (with a
 * surrogate pair above U+FFFF). DEL (U+007F) is ASCII in Python's encoder and
 * is therefore left literal, as are `/` and every other printable ASCII
 * character.
 */
function pythonJsonString(text: string): string {
  let out = '"';
  for (const ch of text) {
    const cp = ch.codePointAt(0) as number;
    switch (ch) {
      case '"':
        out += '\\"';
        break;
      case '\\':
        out += '\\\\';
        break;
      case '\b':
        out += '\\b';
        break;
      case '\f':
        out += '\\f';
        break;
      case '\n':
        out += '\\n';
        break;
      case '\r':
        out += '\\r';
        break;
      case '\t':
        out += '\\t';
        break;
      default:
        if (cp < 0x20) {
          out += '\\u' + cp.toString(16).padStart(4, '0');
        } else if (cp > 0x7f) {
          if (cp > 0xffff) {
            const offset = cp - 0x10000;
            const high = 0xd800 + (offset >> 10);
            const low = 0xdc00 + (offset & 0x3ff);
            out += '\\u' + high.toString(16).padStart(4, '0');
            out += '\\u' + low.toString(16).padStart(4, '0');
          } else {
            out += '\\u' + cp.toString(16).padStart(4, '0');
          }
        } else {
          out += ch;
        }
    }
  }
  return out + '"';
}

/**
 * Resolve the set of repository paths a work item touched.
 *
 * Mirrors `audit_runner._resolve_touched_files` (without the optional
 * comment-hash source, matching the canonical read path): the union of
 * files in commits whose message references the work item id and the
 * `Key Files` entries from the description. Normalised, de-duplicated and
 * sorted. Returns `null` (fail-open) when the set cannot be determined — git
 * unavailable, or no paths recorded.
 */
export function resolveTouchedFiles(
  id: string,
  description: string,
  runGit: GitRunner
): string[] | null {
  const issueId = (id || '').trim();
  const paths = new Set<string>();

  if (issueId) {
    const proc = runGit([
      'log',
      '--all',
      '--fixed-strings',
      `--grep=${issueId}`,
      '--name-only',
      `--format=${TOUCHED_FILES_COMMIT_MARKER}%H`,
    ]);
    if (!proc.ok) return null;
    for (const line of proc.stdout.split('\n')) {
      const stripped = line.trim();
      if (!stripped || stripped.startsWith(TOUCHED_FILES_COMMIT_MARKER)) continue;
      const normalised = normaliseRepoPath(stripped);
      if (normalised) paths.add(normalised);
    }
  }

  for (const keyFile of extractKeyFiles(description)) {
    const normalised = normaliseRepoPath(keyFile);
    if (normalised) paths.add(normalised);
  }

  if (paths.size === 0) return null;
  return [...paths].sort();
}

/**
 * Parse the path from a `git status --porcelain` entry.
 *
 * Mirrors `audit_runner._parse_porcelain_path`. Handles the rename/copy form
 * (`R  old -> new` → `new`). The leading status column is significant, so
 * only trailing whitespace is stripped before slicing.
 */
export function parsePorcelainPath(line: string): string {
  let entry = line.replace(/\s+$/, '');
  if (!entry) return '';
  if (entry.includes(' -> ')) {
    entry = entry.split(' -> ')[1];
  } else if (entry.length > 3) {
    entry = entry.slice(3);
  } else {
    return '';
  }
  return normaliseRepoPath(entry);
}

/**
 * Capture the current state of each touched path.
 *
 * Mirrors `audit_runner._compute_path_fingerprints`: for each path records
 * `head` (its blob hash at HEAD, else the latest commit touching it, else
 * empty for a never-committed path) and `worktree` (the narrowed
 * working-tree state from `git status --porcelain --` and
 * `git diff --name-only HEAD --`). Returns `null` when a required git call
 * fails, so callers fail open.
 */
export function computePathFingerprints(
  paths: string[],
  runGit: GitRunner
): Record<string, { head: string; worktree: string }> | null {
  if (paths.length === 0) return null;

  const worktree: Record<string, string[]> = {};
  for (const path of paths) worktree[path] = [];

  const commands: string[][] = [
    ['status', '--porcelain', '--', ...paths],
    ['diff', '--name-only', 'HEAD', '--', ...paths],
  ];
  for (const cmd of commands) {
    const proc = runGit(cmd);
    if (!proc.ok) return null;
    const diffOnly = cmd[0] === 'diff';
    for (const line of proc.stdout.split('\n')) {
      const stripped = line.trim();
      if (!stripped) continue;
      const path = diffOnly ? normaliseRepoPath(stripped) : parsePorcelainPath(line);
      if (path && path in worktree) worktree[path].push(stripped);
    }
  }

  const states: Record<string, { head: string; worktree: string }> = {};
  for (const path of paths) {
    let head = '';
    const revParse = runGit(['rev-parse', `HEAD:${path}`]);
    if (revParse.ok && revParse.stdout.trim()) {
      head = revParse.stdout.trim();
    } else {
      // Not present at HEAD (deleted / untracked): fall back to the latest
      // commit that touched the path (empty when never committed).
      const logProc = runGit(['log', '-1', '--format=%H', '--', path]);
      if (!logProc.ok) return null;
      head = logProc.stdout.trim();
    }
    const unique = [...new Set(worktree[path])].sort();
    states[path] = { head, worktree: unique.join('\n') };
  }
  return states;
}

/** Schema version of the canonical content fingerprint (mirrors
 * `audit_runner._AUDIT_CONTENT_FINGERPRINT_SCHEMA`). */
export const AUDIT_CONTENT_FINGERPRINT_SCHEMA = 3;

/**
 * Content-fingerprint schemas this repository accepts, oldest first
 * (mirrors `audit_runner._AUDIT_CONTENT_FINGERPRINT_SCHEMAS`).
 *
 * The schema-2 → schema-3 transition (WL-0MWXJH6GF004A7KF) is a lockstep
 * release with `../SorraAgents`' audit skill: schema 2 hashes
 * `title` + `description` only, schema 3 additionally hashes the item's
 * ordered acceptance-criteria rows. Until both repositories have shipped the
 * bump, a peer declaring **either** schema is comparable — the parity probe
 * validates the installed declaration against this set rather than a single
 * literal, so a one-sided release cannot turn `dev` red. Any declaration
 * outside the set is still a hard skew.
 */
export const AUDIT_CONTENT_FINGERPRINT_SCHEMAS: readonly number[] = [2, 3];

/**
 * Acceptance-criterion fields hashed by the schema-3 payload.
 *
 * Structural, so both a full `AcceptanceCriterion` row and a parsed
 * `wl ac show` row can be passed. Only these four fields participate: the
 * `original*`/`justification` columns describe *how* a criterion changed, not
 * the criterion being audited, and `workItemId` is redundant with the item
 * being hashed.
 */
export interface FingerprintAcceptanceCriterion {
  id?: string | null;
  position?: number | null;
  text?: string | null;
  status?: string | null;
}

/** Whether this repository can validate a fingerprint declaring `schema`. */
export function isAcceptedFingerprintSchema(schema: number | null | undefined): boolean {
  return typeof schema === 'number' && AUDIT_CONTENT_FINGERPRINT_SCHEMAS.includes(schema);
}

/**
 * Coerce a work-item field to the deterministic string the Python side hashes.
 *
 * Mirrors `audit_runner._fingerprint_text`: strings pass through, `null` /
 * `undefined` become the empty string, and anything else (a garbage value from
 * a hand-edited store) is canonicalised as JSON — the same canonical form the
 * Python `json.dumps(..., sort_keys=True)` fallback produces — so both sides
 * still agree.
 */
function fingerprintText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return '';
  if (typeof value === 'number' || typeof value === 'boolean') return canonicalJson(value);
  if (typeof value === 'object') {
    try {
      return canonicalJson(value);
    } catch {
      return typeof value;
    }
  }
  return typeof value;
}

/**
 * Ordered `{id, position, text, status}` rows for the schema-3 payload.
 *
 * Mirrors `audit_runner._fingerprint_ac_rows` exactly: only `text` goes
 * through the deterministic string coercion, while `id`/`position`/`status`
 * are hashed as-is (`null` when absent) so the two implementations agree on
 * every row. Order is the caller's (position order), never re-sorted here —
 * reordering criteria must move the digest.
 */
function fingerprintAcceptanceCriteriaRows(
  rows: readonly FingerprintAcceptanceCriterion[] | null | undefined,
): Record<string, unknown>[] {
  return (rows ?? []).map(row => ({
    id: row.id ?? null,
    position: row.position ?? null,
    text: fingerprintText(row.text),
    status: row.status ?? null,
  }));
}

/**
 * Inputs for {@link resolveFingerprintAcceptanceCriteria}.
 *
 * Structural, so a database `AcceptanceCriterion[]` and a parsed prose row
 * list both fit.
 */
export interface FingerprintAcceptanceCriteriaSource {
  /** The item's persisted AC table rows, when it has any. */
  acceptanceCriteria?: readonly FingerprintAcceptanceCriterion[] | null;
  /** The item description, parsed for the prose fallback when the table is empty. */
  description?: string | null;
}

/**
 * Resolve the ordered AC rows the schema-3 payload hashes — table first,
 * prose fallback (WL-0MXJ4XM3Q000C46J).
 *
 * Mirrors `audit_runner._fingerprint_ac_rows` over
 * `shared.tree_coverage.fetch_acceptance_criteria`:
 *
 * * the item's persisted rows win whenever it has at least one, hashed
 *   exactly as stored (`id`, `position`, `text`, `status`);
 * * otherwise the `## Acceptance Criteria` prose is parsed with the shared
 *   `extractAcceptanceCriteria` (never a second parser), yielding
 *   `{id: null, position: <0-based>, text, status: null}` per criterion;
 * * an item with neither hashes the empty list.
 *
 * Pure and I/O-free: it only parses the description string, so it adds no git
 * invocation (or any other subprocess) to the `wl list` read path. The prose
 * parse only runs for an item with a stored fingerprint and no table rows.
 */
export function resolveFingerprintAcceptanceCriteria(
  source: FingerprintAcceptanceCriteriaSource,
): FingerprintAcceptanceCriterion[] {
  const rows = source.acceptanceCriteria;
  if (rows && rows.length > 0) return [...rows];
  const description = source.description;
  if (!description) return [];
  return extractAcceptanceCriteria(description).map((text, position) => ({
    id: null,
    position,
    text,
    status: null,
  }));
}

/**
 * Compute the canonical content fingerprint for a work item.
 *
 * Hashes only the item's own content — never git state, comments or lifecycle
 * fields — and performs no I/O, so it is safe to call for every item in a list
 * read.
 *
 * * schema 3 (default): `title_hash` + `description_hash` + the item's ordered
 *   `acceptance_criteria` rows, so re-wording, re-ordering or re-statusing a
 *   criterion invalidates a stored audit exactly as a `description` edit does
 *   (WL-0MWXJH6GF004A7KF). Callers resolve `acceptanceCriteria` through
 *   {@link resolveFingerprintAcceptanceCriteria} so a row-less item hashes its
 *   description prose instead of an empty list
 *   (WL-0MXJ4XM3Q000C46J).
 * * schema 2 (transition only): the legacy item-data-only payload, byte for
 *   byte, so a peer still declaring schema 2 can be compared against it.
 *
 * *schema* selects the formula and defaults to
 * {@link AUDIT_CONTENT_FINGERPRINT_SCHEMA}. A value outside
 * {@link AUDIT_CONTENT_FINGERPRINT_SCHEMAS} returns `null` (fail open) — an
 * unknown formula must never be trusted.
 *
 * Returns the SHA-256 hex digest, or `null` only when the payload cannot be
 * built (unknown schema, non-JSON-able field value); callers treat `null` as
 * "cannot prove freshness" and fall back to the time gate (fail-safe).
 */
export function computeContentFingerprint(input: {
  title?: string | null;
  description?: string | null;
  acceptanceCriteria?: readonly FingerprintAcceptanceCriterion[] | null;
  schema?: number;
}): string | null {
  const schema = input.schema ?? AUDIT_CONTENT_FINGERPRINT_SCHEMA;
  if (!isAcceptedFingerprintSchema(schema)) return null;
  try {
    const payload: Record<string, unknown> = {
      schema,
      title_hash: sha256Hex(fingerprintText(input.title)),
      description_hash: sha256Hex(fingerprintText(input.description)),
    };
    // Schema 2 is byte-for-byte the legacy payload: the AC rows are
    // deliberately absent from it.
    if (schema === 3) {
      payload.acceptance_criteria = fingerprintAcceptanceCriteriaRows(input.acceptanceCriteria);
    }
    return sha256Hex(canonicalJson(payload));
  } catch {
    return null;
  }
}
