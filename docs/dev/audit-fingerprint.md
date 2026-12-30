# Canonical audit content fingerprint (schema 3)

Work items: `WL-0MUN7QWFP0010EQC` (original TS port), `SA-0MVIDI8E00063OOP`
(schema 2 in the audit skill), `WL-0MVK5SWZE00254Y7` (this repository's
alignment), `WL-0MWXJH6GF004A7KF` and `SA-0MX1TWA02003XA6F` (schema 3 over the
ordered acceptance-criteria rows).

## Why it exists

**Not the finding identity.** This digest is the audit *content-freshness*
fingerprint stored in `audit_results.fingerprint`. It is unrelated to the
work-item finding identity `workitems.findingKey` (`WL-0MY632TU8006N7W7`), a
stable key recording which code-quality/refactor/lint finding an item
represents; see [`docs/migrations/finding_key.md`](../migrations/finding_key.md)
and the `--finding-key` CLI reference. Changing a `findingKey` never affects
audit freshness, and the digest is never used to identify findings.

A stored audit (`audit_results.fingerprint`) is compared with the work item's
*current* content by the single freshness predicate
`isAuditFresh(auditedAt, updatedAt, storedFingerprint, currentFingerprint)` in
`packages/shared/src/icons.ts` — consumed by the TUI icon path, the `in_review`
ordering tier and the downtime dispatcher (see `docs/AUDIT_STATUS.md`).

`wl list --json` and `wl worklist --json` emit `currentFingerprint` so those
consumers can take the **primary content gate** instead of the 60 s time gate.
The digest must be byte-for-byte identical to the value the audit skill stores,
otherwise every audit looks stale.

## The contract (schema 3, schema 2 accepted during the transition)

```text
sha256( json.dumps({
  "schema":             3,
  "title_hash":         sha256(title),
  "description_hash":   sha256(description),
  "acceptance_criteria": [
    {"id": <ac id>, "position": <0-based order>,
     "text": <criterion text>, "status": <met|unmet|partial|modified>},
    ... in the item's stated order
  ],
}, sort_keys=True) )
```

Schema 2 — the previous payload — is the same document **without**
`acceptance_criteria` (and with `"schema": 2`). Schema 3 exists because
criteria moved out of the description into the `acceptance_criteria` table
(`WL-0MWXBHODR002ZLJG`): without the rows, re-wording a criterion would change
neither the title nor the description and an audit of the old wording would
wrongly read fresh.

- **Item data only.** The description carries the Key Files section, so it is
  covered by `description_hash`; the ordered AC rows are hashed explicitly.
- **AC rows are hashed verbatim.** Only `text` goes through the deterministic
  string coercion; `id`, `position` and `status` hash as stored (`null` when
  absent). The caller's order is preserved, so reordering criteria moves the
  digest. `originalText`/`modificationJustification` are **not** hashed: they
  describe how a criterion changed, not the criterion being audited.
- **One AC-row source, table first with a prose fallback.**
  `resolveFingerprintAcceptanceCriteria({ acceptanceCriteria, description })`
  returns the item's persisted rows when it has any, otherwise the criteria
  parsed from the description's `## Acceptance Criteria` section
  (`extractAcceptanceCriteria`, the same parser the back-fill migration uses)
  as `{id: null, position: <0-based>, text, status: null}`. This mirrors
  `shared.tree_coverage.fetch_acceptance_criteria`, so a description-only item
  no longer hashes zero rows and its digest matches the audit runner's. The
  resolver is pure (one description parse, no I/O), so it adds no subprocess to
  the `wl list` read path; it only runs for an item that has a stored
  fingerprint.
- **What makes an item fingerprint-reusable.** A stored audit is reused when
  its stored digest equals the item's *current* digest — i.e. when both sides
  hash the same inputs: an unchanged `title`, an unchanged `description`, and
  the same ordered AC rows. "The same rows" is decided by the one resolver on
  each side (`resolveFingerprintAcceptanceCriteria` here, `fetch_acceptance_criteria`
  in the audit runner): the item's persisted table rows when it has any,
  otherwise the description's `## Acceptance Criteria` prose. A description-only
  item is therefore fingerprint-reusable exactly like a table-backed one —
  both sides hash the prose-derived rows (`id`/`status` `null`, zero-based
  `position`) — provided every write path resolves through the shared resolver
  (see the write-path table below). An item with neither table rows nor prose
  hashes the empty list, which both sides agree on.
- **No git state, no comments, no lifecycle fields.** The computation performs
  zero git invocations: unrelated commits, touched-file edits, a dirty working
  tree, comments, assignee changes and stage transitions never invalidate an
  audit. Only the item's own `title`/`description`/AC rows do.
- **Deterministic for garbage.** Missing/non-string values are coerced exactly
  as the Python side does (`None` → empty string, others → canonical JSON), so
  both implementations still agree. No AC rows hashes as the empty list.
- **Serialisation.** Python `json.dumps(..., sort_keys=True)` form: recursively
  sorted keys, `", "` / `": "` separators, `ensure_ascii` escaping, hashed as
  UTF-8. `src/audit-fingerprint.ts` implements this in `canonicalJson`.

Implementation: `computeContentFingerprint({ title, description,
acceptanceCriteria, schema? })` in `src/audit-fingerprint.ts`. It takes no git
runner and is I/O-free, so a `wl list` / `wl worklist` read computes it for
every item cheaply — relevant on large worklogs (`WL-0MVJC1EQX001QR9W`), where
the previous git-based scheme spawned `git` per touched path. `schema`
defaults to the accepted newest (`AUDIT_CONTENT_FINGERPRINT_SCHEMA = 3`);
schema 2 is computed byte-for-byte only so a transition peer can be compared.
A schema outside `AUDIT_CONTENT_FINGERPRINT_SCHEMAS` (`[2, 3]`) returns `null`
(fail open — an unknown formula is never trusted).

Every write path threads the item's AC rows through the **shared resolver**
`resolveFingerprintAcceptanceCriteria({ acceptanceCriteria, description })`
(table first, description-prose fallback — WL-0MXJ4XM3Q000C46J), so the stored
digest and the read-time `currentFingerprint` hash the same list the audit
runner hashes. No write site reads AC rows on its own (`db.getAcceptanceCriteria`
appears only as the resolver's input, never as a second row source):

| Path | Call |
|---|---|
| `src/list-enrichment.ts` (`wl list` / `wl worklist`) | `computeContentFingerprint({ title, description, acceptanceCriteria: resolveFingerprintAcceptanceCriteria({ acceptanceCriteria, description }) })` — rows via the shared resolver |
| `src/commands/update.ts` (`wl update --audit-text`) | same, over the **pre-update** item and rows, through the shared resolver |
| `src/commands/audit-result.ts` (`wl audit-set`) | same, over the **pre-write** item and rows, through the shared resolver |
| `src/commands/create.ts` (`wl create --audit-text` / `--audit`) | `computeContentFingerprint({ title, description, acceptanceCriteria: resolveFingerprintAcceptanceCriteria({ description }) })` — the item does not exist yet and `create` persists no AC rows, so the fallback hashes the description's `## Acceptance Criteria` prose, exactly as the read path does for the row-less item |
| `src/api.ts` (`POST /items`, create) | same as `wl create --audit-text` |
| `src/api.ts` (`PUT /items/:id`, update) | same as `wl update --audit-text` — over the **pre-update** item and rows (`db.get`) |

Python counterpart: `audit_runner._compute_content_fingerprint` with
`_AUDIT_CONTENT_FINGERPRINT_SCHEMA = 3` and
`_AUDIT_CONTENT_FINGERPRINT_SCHEMAS = frozenset({2, 3})` (SorraAgents
`skill/audit`). It reads the rows through
`shared.tree_coverage.fetch_acceptance_criteria` (table first, prose fallback),
and `resolveFingerprintAcceptanceCriteria` mirrors that reader: table rows when
present, otherwise the description prose parsed by the shared
`extractAcceptanceCriteria` (`id`/`status` `null`, zero-based `position`).
Passing raw rows or omitting the description reintroduces the zero-row skew
(`WL-0MXIVZJ3Z004PX8J`), so a source guard in
`tests/unit/audit-fingerprint-ac-resolver.test.ts` asserts every call site binds
`acceptanceCriteria` to the resolver and threads the description.

### The freshness gate and the re-audit verdict diff (WL-0MXMGGPZC009V7RS)

The freshness gate stays authoritative: a re-audit whose stored fingerprint
still matches the item's current content short-circuits to the stored report,
so the diff below can only appear after a **forced** (`--force`) or **stale**
re-audit. On that path the SorraAgents audit runner
(`skill/audit/scripts/audit_runner.py`) compares the new AC verdicts with the
verdicts parsed from the stored audit report, keyed on unchanged criterion
text. When a criterion's verdict differs, the runner prints
`Verdict changed vs previous audit:` on stderr and records the same difference
under `## Verdict Changes vs Previous Audit` in the report.

The diff is **advisory only**: it adds no blocking condition and never changes
`Ready to close` (`readyToClose`) — the run's own verdict computation stands.
An absent or unparsable stored audit, or an identical verdict set, emits
nothing and is not an error. The runner-side change is tracked by SorraAgents
work item **SA-0MXTB7UIP005ZC8H** (cross-repo origin: this ContextHub epic,
**WL-0MXMGGPZC009V7RS**).

## Manual (synthetic) audit writes

Every manual audit write records a fingerprint, including manual approvals
(WL-0MVK01BBD005V7KK, extended to create and the HTTP API by
WL-0MVYUJZBS0094OJJ). The four write surfaces — `wl audit-set`,
`wl update --audit-text`, `wl create --audit-text` and the HTTP API
(`POST /items` + `PUT /items/:id`) — resolve the fingerprint in the order
below, and the first available value wins:

| Order | `wl audit-set` | `wl update --audit-text` | `wl create --audit-text` | HTTP API (`audit` field) |
|---|---|---|---|---|
| 1 | `--fingerprint <value>` | `--audit-fingerprint <value>` | `--audit-fingerprint <value>` | `auditFingerprint` field |
| 2 | `Audit content fingerprint:` line in `--raw-output`/`--audit-file` | `Audit content fingerprint:` line in the audit text | `Audit content fingerprint:` line in the audit text | `Audit content fingerprint:` line in the `audit` text |
| 3 | `Audit content fingerprint:` line in `--summary` | — | — | — |
| 4 | **auto-computed** `computeContentFingerprint({ title, description, acceptanceCriteria })` over the pre-write item (rows via `resolveFingerprintAcceptanceCriteria`) | same, over the **pre-update** item | **auto-computed** `computeContentFingerprint({ title, description, acceptanceCriteria })` — no item/AC rows exist yet, so the resolver's prose fallback hashes the description's criteria | create: same as `wl create --audit-text`; update: over the **pre-update** item and rows |

The fallback exists because manual approvals — the herdr `a-y` chord
(`wl audit-set --ready-to-close yes --summary 'Approved by manual review'`)
and every other write without a fingerprint input — previously stored
`fingerprint = null`. `isAuditFresh` then had no stored fingerprint, degraded
to the 60 s time gate, and any non-content `updatedAt` churn (a worklog-sync
re-timestamp, for example) marked an unchanged approval stale, re-queuing an
already-approved item for audit or dropping it from a release gate.

Properties of the fallback:

- **Pure fallback.** Explicit flags and embedded fingerprint lines always take
  precedence; the auto-compute never overrides an explicitly supplied value.
- **Both verdicts.** The fallback applies to `--ready-to-close yes` and
  `--ready-to-close no` alike — a rejected audit is time-bound the same way.
- **Parity by construction.** It calls the same `computeContentFingerprint`
  `list-enrichment` uses to compute `currentFingerprint` at read time, with the
  same `resolveFingerprintAcceptanceCriteria` row source, so a stored digest
  matches the read-time digest whenever the content is unchanged. Zero git
  invocations on the write path. The create surfaces have no AC rows to hash
  (the item does not exist yet, and `create` cannot persist criteria), so the
  resolver falls back to the description prose — the same rows the read-time
  fingerprint parses for that freshly created item. The HTTP update surface
  reads the **pre-update** item and rows for the same fail-safe reason as
  `wl update --audit-text`.
- **Not a backfill.** Audits already stored without a fingerprint are left
  untouched: the content they were performed against cannot be proven
  retroactively, so backfilling could mark changed content as fresh. Affected
  legacy items are re-audited (or re-instated) via the existing routes.
- **Content edits still invalidate.** `saveAuditResult` sets
  `updatedAt = auditedAt` atomically, so a fresh manual approval is immediately
  fresh; a later title/description edit changes the computed fingerprint and
  the audit becomes stale. An audit written in the same invocation as a
  title/description edit is stored against the pre-edit content and is
  therefore immediately stale (fail-safe → re-audit, never falsely fresh).

The automated audit-skill path is unchanged: `persist_audit.py` supplies the
fingerprint explicitly (flag or embedded report line), so resolution stops at
step 1 or 2.

### The audit record declares its digest's schema (`fingerprintSchema`)

The digest's formula cannot be derived from the digest itself, so `wl` records
it beside the digest in `audit_results.fingerprint_schema` and exposes it as
`audit.fingerprintSchema` from `wl audit-show --json`
(`WL-0MXLZN6E1000Z8UE`). `fingerprint` is unchanged and never renamed.

- A digest `wl` **computed** during this write records schema `3` — the
  current formula. A consumer (the audit skill's
  `_resolve_stored_content_fingerprint`) re-derives the digest under the
  declared schema, so a session-persisted report with no embedded fingerprint
  line (`wl audit-set --audit-file`) is reused instead of defaulting to schema
  2 and reading the unchanged item as stale. Schema 3 covers **both** AC
  sources: an item whose criteria are persisted `acceptance_criteria` table
  rows hashes those rows, and only a row-less item falls back to the
  description prose, so the marker names a formula that is correct for either.
  `tests/unit/audit-fingerprint-parity.test.ts` pins the reuse-and-stale
  contract for a table-row-backed item as well as a description-only one
  (`WL-0MXM1OTIZ001KXKJ`); without that coverage a change to either side of the
  row source could silently restore the false-stale verdict.
- An **explicit** `--fingerprint` / `--audit-fingerprint` value, or an embedded
  `Audit content fingerprint:` line, has no schema provenance: the schema is
  left unset, so the consumer fails safe to a re-audit rather than trusting a
  guess.
- A legacy row's schema is unset (`NULL`) until it is re-audited. The row stays
  valid and fails safe: a record written *before* the marker existed is
  indistinguishable from an explicit digest, so the consumer re-audits rather
  than guessing a formula. The `20261213-add-audit-fingerprint-schema` migration
  adds the nullable column to older stores, and the additive store repair does
  the same on open (sentinel `audit_fingerprint_schema_added`), so the two
  paths converge and the migration cannot stay pending after a normal open.

## Parity check and host tooling skew

`tests/unit/audit-fingerprint-parity.test.ts` computes the digest both ways for
the same work item and asserts equality. The installed audit skill is a symlink
into the agent framework (`scripts/install_pi.sh` → `~/.pi/agent/skills/audit`,
typically `~/projects/SorraAgents/skill/audit`), so its contract can move ahead
of (or behind) this repository between installs.

The test therefore probes the **installed** helper's contract
(`inspect.signature` + `_AUDIT_CONTENT_FINGERPRINT_SCHEMA` +
`_AUDIT_CONTENT_FINGERPRINT_SCHEMAS`) through the shared probe in
`src/audit-fingerprint-installed.ts`. The schema-2 → schema-3 bump ships **in
lockstep** with `../SorraAgents/skill/audit/scripts/audit_runner.py`, so the
probe validates the declared schema against the accepted **set** `{2, 3}`
rather than a single literal — a one-sided bump must not turn `dev` red:

| Installed helper | Result |
|---|---|
| schema 2 (accepted peer), accepts `work_item=` | digests compared at schema 2; a mismatch **fails** |
| schema 3 (accepted peer), accepts `work_item=` and `acceptance_criteria=` | digests compared at schema 3; a mismatch **fails** |
| schema 3 but **no** `acceptance_criteria=` parameter | **fail** — a schema-3 digest that ignores the AC rows is not comparable |
| schema outside `{2, 3}` (ahead **or** behind) | **fail** with an actionable message naming the installed path, its schema, the accepted set and the remediation |
| schema undeclared (`_AUDIT_CONTENT_FINGERPRINT_SCHEMA` lookup returned nothing, i.e. a pre-v2 install) | **fail** — an undeclared schema cannot be proven compatible (fail-safe) |
| declared set shares no formula with `{2, 3}` | **fail** — the transition has no common schema to compare |
| cannot accept `work_item=` | **fail** naming the installed signature |
| skill or `python3` missing (or the helper is unimportable) | **skip** naming what is missing |

The digest comparison is made **at the installed declared schema** (2 or 3), so
the transition stays green whichever side of the lockstep bump this host has:
`computeContentFingerprint({ ..., schema })` can reproduce the schema-2 payload
byte for byte.

The fail-on-skew policy is enforced by a **live-host gate** in the same file
(`liveHostSkewFailure`): when the probe returns `fail` the suite goes **red on
the machine running it**, quoting the probe's actionable message. A skew is
therefore never silent — probing the install and then quietly skipping the
digest comparison is exactly how a schema-1 host shipped a false-stale audit
badge (`LP-0MVKSXR4P001V0CM`). `skip` stays green so CI images without the
agent framework are unaffected.

Fail-on-skew is the contract: a declaration outside the accepted set **fails**
the parity test loudly, with the installed schema, the accepted set and the
remediation, and never masquerades as a code regression. `wl doctor` reports the same skew as the
warning-level `audit-fingerprint.schema-skew` check, built on the same probe, so
operators who never run the suite still see it. Only genuine environment
unavailability (no scripts directory, no `python3`, or an unimportable helper)
is not a failure, keeping CI images without the agent framework green.

Remediation on a skewed host:

```sh
# Re-install the agent framework skills from the canonical source
cd ~/projects/SorraAgents && git pull
scripts/install_pi.sh          # from this repo, or the framework's installer
# ...or point the test and wl doctor at a schema-2 install:
AUDIT_SKILL_SCRIPTS=/path/to/skill/audit/scripts npm --silent test -- tests/unit/audit-fingerprint-parity.test.ts
```

A host whose installed skill declares a schema **outside** the accepted set
(e.g. schema 4) fails by design: the message names both sides, and the remedy is
to port this repository forward to that schema (bump
`AUDIT_CONTENT_FINGERPRINT_SCHEMA`/`AUDIT_CONTENT_FINGERPRINT_SCHEMAS` and
`computeContentFingerprint`, and update the parity fixtures) — not to suppress
the test.

To re-run just the parity check and the fingerprint unit tests:

```sh
npm --silent test -- tests/unit/audit-fingerprint.test.ts tests/unit/audit-fingerprint-parity.test.ts
# ...plus the schema-3 sensitivity / doctor wave suites:
npm --silent test -- tests/unit/audit-fingerprint-stale-wave.test.ts tests/cli/audit-fingerprint-schema3.test.ts
```

## Migration note and the re-audit wave

Changing the schema invalidates previously stored fingerprints exactly once:
a stored schema-2 digest can never match a schema-3 digest, so every existing
fingerprint (358 on the 2026-11 store, mostly old completed items) reads stale
and those items re-enter the audit gate until they are re-audited (or
favourably re-instated by `assessAuditInvalidate`). No data migration is
required — a fingerprint cannot be rewritten retroactively without marking
changed content as fresh.

The wave is **scheduled, not discovered**: `wl doctor` emits the
informational `audit-fingerprint.stale-wave` finding
(`src/doctor/audit-fingerprint-stale-wave.ts`) with the total, stale and fresh
counts and the sorted list of affected work-item ids. It recomputes each stored
fingerprint with the same `computeContentFingerprint` the read path uses, so it
can never disagree with `isAuditFresh`. The check is advisory — severity
`info`, never auto-fixable, never a gate — matching the "AC status is advisory"
decision for this delivery.

Run it before the AC strip migration lands, so the re-audit cost is known
before the descriptions change too.

### The description-only zero-row wave (WL-0MXIVZJ3Z004PX8J)

A second, independent wave follows the AC-source fix (WL-0MXJ4XM3Q000C46J).
Before it, the `wl` write paths (`wl audit-set`, `wl update --audit-text`,
`wl create --audit-text` and the HTTP API) hashed **only the item's persisted
AC table rows**. Most items keep their criteria in the **description prose
only**, so for those the write paths stored a digest computed from **zero AC
rows**, while the audit runner (`audit_runner._compute_content_fingerprint`)
always parsed the prose criteria out of the description. The two digests could
never be equal: every session-persisted child audit of a description-only item
read `stale` at the runner's verdict-reuse gate, and the in-main-slot child
workflow never converged (`WL-0MXIVZJ3Z004PX8J`).

After the fix, every write path and the read path resolve rows through the
shared resolver, so a description-only item's **current** digest now includes
its prose-derived rows. The digests **stored before** the fix were computed
from zero rows and therefore no longer match — a **one-shot re-audit wave**
confined to items whose stored digest was computed from zero rows (in practice,
description-only items audited before WL-0MXJ4XM3Q000C46J). It is one-shot:
re-auditing (or favourably re-instating) an affected item stores a digest over
the same prose rows the runner hashes, and the item is reusable from then on.
No data migration rewrites the old digests — for the same reason as the
schema wave above, a stored digest cannot be recomputed retroactively without
risking marking changed content as fresh.

`wl doctor`'s informational `audit-fingerprint.stale-wave` finding
(`src/doctor/audit-fingerprint-stale-wave.ts`) reports this wave with the same
machinery as the schema wave: it recomputes every stored fingerprint with the
same `computeContentFingerprint` and the same `resolveFingerprintAcceptanceCriteria`
(table first, prose fallback), so it can never disagree with `isAuditFresh`.
The finding carries `totalFingerprints`, `staleFingerprints` and
`freshFingerprints` counts plus the sorted affected work-item ids (first 40
listed inline in the message; the full list in `context.staleItemIds`).
Description-only items whose stored digest came from zero rows appear in that
list; the remedy is the same re-audit route, and the finding is advisory —
severity `info`, never auto-fixable, never a gate.

## Retained utilities

`resolveTouchedFiles`, `computePathFingerprints`, `extractKeyFiles`,
`normaliseRepoPath`, `parsePorcelainPath` and `createGitRunner` remain exported
from `src/audit-fingerprint.ts` with their own unit tests, but they are **no
longer part of the fingerprint**. They have no production callers since schema
2; removing them is tracked separately so this contract change stays surgical.
