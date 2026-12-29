# Audit Status: Readiness Semantics

This document explains how Worklog derives and surfaces a conservative "readiness" status for structured audit metadata stored on work items.

## Overview

Worklog stores audit results in a dedicated `audit_results` table, separate from the `workitems` table. Each work item has at most one audit result (latest-only storage). The audit result captures:

- **work_item_id** — Foreign key to the work item
- **ready_to_close** — Boolean (stored as INTEGER): `1` = Complete, `0` = Partial
- **audited_at** — ISO 8601 timestamp of when the audit was performed
- **summary** — Human-readable summary text (the full audit text)
- **raw_output** — Optional machine-readable output (null if not provided)
- **author** — Who performed the audit

## Migration

The `audit_results` table was introduced in schema version 8. A migration backfills data from the legacy `workitems.audit` JSON column and then drops that column. The migration is:

1. **20260604-add-audit-results** — Creates the `audit_results` table
2. **20260604-backfill-audit-results** — Reads `workitems.audit` JSON and inserts rows into `audit_results`
3. **20260604-drop-audit-column** — Drops the `audit` column from `workitems`
4. **20260923-add-audit-fingerprint** — Adds the nullable `fingerprint` column used by the content-fingerprint freshness gate (WL-0MUBVH5S0008NQ9K)
5. **20260923-add-activity-at** — Adds the nullable `workitems.activityAt` last-activity column so comment writes no longer move the audit-relevant `updatedAt` (WL-0MUBVH6JM0093KVM)

The legacy `20260315-add-audit` migration is now a no-op since the audit column is no longer needed.

> **Automatic repair (WL-0MUEBQLRD00288VV).** `CREATE TABLE IF NOT EXISTS` never alters an existing table, so a database created before migration `20260923-add-audit-fingerprint` lacks the `fingerprint` column and `wl audit-set` would fail with `table audit_results has no column named fingerprint` — silently, for the `a-y`/`a-r` background shortcuts. The store now repairs this additively on open (idempotent `ALTER TABLE audit_results ADD COLUMN fingerprint TEXT`) and records the same `audit_fingerprint_added` sentinel the doctor migration uses, so no manual `wl doctor upgrade` is required. The same additive repair adds `workitems.activityAt` on open for databases created before `20260923-add-activity-at`. `wl doctor upgrade` remains the path for any other pending migrations.

## CLI Commands

### Setting audit results

```bash
# Set audit via --audit-text (existing interface, now writes to audit_results)
wl update SA-123 --audit-text "Ready to close: Yes
All acceptance criteria verified."

# Set audit via the new dedicated command
wl audit-set SA-123 --ready-to-close --summary "All acceptance criteria verified." --author agent

# Mark an audit as approved by manual review
wl audit-set SA-123 --ready-to-close yes --summary "Manual review approved." --author "reviewer-name"

# Mark an audit as not yet ready (e.g., after a failed review)
wl audit-set SA-123 --ready-to-close no --summary "Manual review failed: criteria X not met."

# Persist a *cascade* verdict without touching the item's lifecycle
# (a parent audit persisting a child audit — see docs/dev/audit-child-lifecycle.md)
wl audit-set SA-123 --ready-to-close no --preserve-lifecycle --summary "Child screen: not met"
```

> **Note:** `--ready-to-close` accepts both a bare flag (`--ready-to-close`) which defaults to `yes`,
> and an explicit value (`--ready-to-close yes` or `--ready-to-close no`).

### Viewing audit results

```bash
# View audit for a work item (JSON output)
wl audit-show SA-123 --json

# Audit result is also included in wl show --json as workItem.auditResult
wl show SA-123 --json
```

## Status Derivation

- Only the first non-empty line of the audit text is inspected.
- The trimmed line must exactly match one of:
  - `Ready to close: Yes` → `Complete` (ready_to_close = 1)
  - `Ready to close: No` → `Partial` (ready_to_close = 0)
- Any other first line is invalid for CLI `--audit-text` writes and is rejected with:
  - `error: audit-invalid-first-line`
  - a `message` containing the found trimmed first line and indicators for BOM/non-printable/gutter characters.

## Auto-revert on "not ready to close" verdict

When an item in `in_review` (status `completed`) receives a **not-ready-to-close** verdict, it is automatically reverted to status `open` / stage `plan_complete` so it drops out of the ready-to-close queue (release tooling) and returns to the planning queue for further work. The item's priority is preserved.

> **Note — herdr `a-r` shortcut:** the automatic reversion above (triggered by `wl update --audit-text` / `wl audit-set`) never changes priority. The bundled herdr `a-r` (audit reject) chord is a *separate* compound command that additionally runs `wl update <id> --priority critical`, so a producer rejection promotes the item to `critical` and keeps it in the worklist's mandatory set (WL-0MX95BX7J002XPQS). This was a deliberate reversal of WL-0MUUAEDAU001GT1L, motivated by rejected items silently dropping out of the browse window.

Triggers (both produce the same behavior):

- `wl update <id> --audit-text "Ready to close: No\n..."`
- `wl audit-set <id> --ready-to-close no`
- REST API `PUT /items/:id` (or `/projects/:prefix/items/:id`) with an `audit` body field whose first line is `Ready to close: No`

The reversion fires **only** when all of these hold:

1. The audit verdict is exactly "Ready to close: No" (no other audit text triggers it).
2. The item's current state is exactly `completed` / `in_review` (a `done` item, an already-`open`/`in-progress` item, or any other state is left untouched).
3. The reversion was not already applied (it is idempotent — a second not-ready write on an already-open item is a no-op).

Reporting (mirrors the priority-downgrade cascade / `demotedParent` convention):

- **JSON output** of `wl update` / `wl audit-set` includes a `reverted` field: `{ item, from: { status, stage }, to: { status, stage } }`, e.g. `{ "from": { "status": "completed", "stage": "in_review" }, "to": { "status": "open", "stage": "plan_complete" } }`. When no reversion occurs the field is absent.
- **Human output** prints a summary line: `[WL-XXX reverted from completed/in_review to open/plan_complete]`.
- **REST API** `PUT` responses include the same `reverted` field when the update caused a reversion, and report `lifecyclePreserved: true` / `lifecyclePreservedReason: "delivered"` when the delivered-evidence gate withheld it.

The reversion is **best-effort**: if the lifecycle write fails (e.g. database lock), the audit write still succeeds and a warning is surfaced — the command never crashes. The REST response surfaces the failure as `lifecycleFailure` without failing the request.

**Every demotion is recorded (WL-0MX58L8GA003HXM6).** A demotion writes a comment on the item, authored `wl-audit-set`, naming the prior lifecycle, the reason and the audit author, the acceptance-criteria row count (0 rows is flagged as a spurious-demotion risk) and the exact recovery command. A demotion that *fails* is recorded the same way, so it is never only ephemeral stderr.

### Lifecycle preservation for cascade audits (`--preserve-lifecycle`)

A parent audit persisting a **child** audit must not move the child: the verdict is a read-only side effect of the parent run. `wl audit-set <child> --ready-to-close no --preserve-lifecycle` persists the verdict and skips the reversion entirely — no demote-then-restore window to race. JSON output reports `lifecyclePreserved: true`; the flag is a no-op for a `yes` verdict. Full contract and the producer recovery runbook: [audit-child-lifecycle.md](./dev/audit-child-lifecycle.md).

The REST API path applies the same reversion for consistency with the CLI (decision recorded in WL-0MT0T1EQJ009DHO8). The `audit` field in a `PUT` body is routed to the `audit_results` table (the sole source of truth); a not-ready verdict then triggers the same reversion as the CLI commands — through the same shared helper, so the delivered-evidence gate below applies over HTTP too (WL-0MX9EEG0G003VIXV).

### Delivered-evidence gate: a `No` verdict never demotes shipped work

A not-ready verdict must not erase the lifecycle of work that has demonstrably shipped (WL-0MX8WKH1S0068QZ9, helper WL-0MX9EE6SA0078FCP). Every audit write path — `wl update --audit-text`, `wl audit-set` and the REST `PUT` endpoints — calls the shared `applyAuditLifecycle` helper, which withholds the demotion when **either** form of delivered evidence is present:

- **Merge gate:** the persisted audit `rawOutput` contains a positive merge-gate marker (`item work verified merged into origin/dev` or `integration completed; item work now present in origin/dev`). A missing or unparsable report is *no evidence* (fail-safe → demotion).
- **Delivered chain:** the item has at least one direct child and every direct child is already `completed` or staged `in_review`/`done`. A mixed chain is not a delivered chain and still demotes (the parent scope rule).

When the gate preserves the lifecycle the verdict is still persisted, JSON reports `lifecyclePreserved: true` with `lifecyclePreservedReason: "delivered"`, and a provenance comment names the verdict, the prior lifecycle and the evidence that withheld the demotion. Delivered work can only be demoted deliberately, with `--demote-delivered` on the CLI or `demoteDelivered: true` in a REST body; the demotion comment then records that the override was intentional.

## Valid Examples

```text
Ready to close: Yes

## Summary
All acceptance criteria verified.
```

```text
  Ready to close: No

## Summary
Two checks still failing.
```

## Invalid Examples

```text
Ready to close
```

```text
Looks good to me
```

```text
┃ Ready to close: No
```

## Redaction

- Email-like strings are redacted deterministically before being persisted: local part becomes first-character + `***` and the domain is kept (e.g. `alice@example.com` → `a***@example.com`).

## JSON Output Format

When using `wl show <id> --json`, the audit data is included in two formats:

### `workItem.audit` (backwards-compatible format)

```json
{
  "text": "Ready to close: Yes\nAll acceptance criteria verified.",
  "author": "agent-name",
  "time": "2026-06-07T12:30:00.000Z",
  "status": "Complete"
}
```

Fields:
- **text** — The full audit text with email addresses redacted
- **author** — Who performed the audit
- **time** — ISO 8601 timestamp of when the audit was performed
- **status** — Derived from the first line: `Complete` or `Partial`

### `workItem.auditResult` (normalized format)

```json
{
  "readyToClose": true,
  "summary": "Ready to close: Yes\nAll acceptance criteria verified.",
  "auditedAt": "2026-06-07T12:30:00.000Z",
  "author": "agent-name"
}
```

Fields:
- **readyToClose** — Boolean: `true` if ready to close, `false` otherwise
- **summary** — The full audit text
- **auditedAt** — ISO 8601 timestamp
- **author** — Who performed the audit

## Why Strict First-Line Matching?

- It provides deterministic behavior and clear operator expectations.
- It avoids accidental status inference from arbitrary prose.
- It makes validation errors precise and actionable.

## Audit Freshness

`isAuditFresh(auditedAt, updatedAt, storedFingerprint, currentFingerprint)` in
`packages/shared/src/icons.ts` is the **single freshness definition** consumed by
the TUI icon path (`stageDisplayIcon`), the `in_review` ordering predicate
(`inReviewBucket` / `compareInReviewItems`), and the downtime dispatcher
(`classifyItemForDispatch` / `selectAuditCandidate`). It evaluates two gates:

1. **Content-fingerprint gate (primary, WL-0MUBVH5S0008NQ9K).** When both a
   stored fingerprint (persisted on the `audit_results` row) and a current
   fingerprint are supplied, the audit is fresh iff they are equal. This makes
   freshness content-based: a metadata-only write that moves `updatedAt` — a
   post-audit comment, a sync-merge re-timestamp, or a `sortIndex` re-sort —
   leaves a fingerprinted audit fresh. A change to the auditable content
   (title, description, Key Files, or any of its ordered acceptance-criteria
   rows) changes the fingerprint and marks the audit stale. The fingerprint is
   the audit skill's canonical **schema 3** algorithm
   (`sha256` over `{schema: 3, title_hash, description_hash,
   acceptance_criteria: [{id, position, text, status}, ...]}`): the work item's
   OWN data only, with no git state (`SA-0MVIDI8E00063OOP`,
   `WL-0MVK5SWZE00254Y7`, `WL-0MWXJH6GF004A7KF`). A stored schema-2 digest
   (description-only) can never match, so those audits read stale once and are
   re-audited; `wl doctor` reports that wave. Unrelated commits and
   working-tree changes therefore never invalidate an audit.
2. **Time gate (legacy fallback).** When no stored fingerprint is present
   (legacy audits) or the caller cannot supply a current fingerprint (e.g. a TUI
   render), the audit is fresh iff `auditedAt > updatedAt -
   AUDIT_FRESHNESS_AT_NEAR_TOLERANCE_MS` (60 s, one-sided; WL-0MUBVH7ZR009PP80).
   That is: an audit at or after the item's content timestamp is always fresh
   (it covers the content), and an audit that precedes a later content edit is
   stale once the gap exceeds the tolerance. The ordering tier, the icon path
   and the dispatcher all share this single comparison — the earlier competing
   `auditedAt >= updatedAt` (no tolerance) form in the ordering tier has been
   removed. (SorraAgents' runner uses a stricter `updatedAt + 60 s` reuse gate;
   that is a different, pipeline-skip decision and is deliberately not used as
   the currency predicate here.)

On a forced or stale re-audit the SorraAgents audit runner additionally prints a
`Verdict changed vs previous audit:` line on stderr when a criterion's verdict
differs from the stored audit — advisory only, never changing `Ready to close`
(WL-0MXMGGPZC009V7RS; see
[`docs/dev/audit-fingerprint.md`](./dev/audit-fingerprint.md)).

Freshness is **atomic**: `saveAuditResult` — the path behind `wl audit-set`,
`wl update --audit-text`, and the audit runner's `persist_audit.py` (see
`packages/shared/src/persistent-store.ts`) — writes the `audit_results` row
(including the optional `fingerprint`) and sets `workitems.updatedAt = auditedAt`
in the same transaction, so `isAuditFresh` is true immediately after an audit
(WL-0MT8KTE3E001Q1D9 / WL-0MTHRW3770014H51).

**Smart re-instatement (WL-0MU1EWMHN000YUCG).** When an audit is stale by the
*time gate*, `assessAuditInvalidate({ auditedAt, updatedAt, fingerprint,
currentFingerprint })` in `packages/shared/src/icons.ts` decides between
treating it as fresh, **re-instating** it, or flagging it for re-audit:

- `fresh` — already current by the time gate; no action.
- `reinstate` — time-stale, but `fingerprint === currentFingerprint`, i.e. the
  change since the audit was non-semantic (a comment/metadata/sync re-timestamp,
  or any edit that did not alter the audited content).
  `WorklogDatabase.reconcileAuditInvalidation(id, currentFingerprint)` then
  resets `workitems.updatedAt = auditedAt` (the `saveAuditResult` pattern,
  preserving `activityAt`), so consumers that cannot compute the current
  fingerprint — notably the `wl next` ordering tier — no longer treat the
  unchanged audit as stale.
- `re-audit` — no prior audit, a changed fingerprint (semantic change), or no
  fingerprints available to prove the content is unchanged (fail-safe).

The decision delegates the timestamp comparison to `isAuditFresh` itself (its
fingerprint-less path), so exactly one `auditedAt`-vs-`updatedAt` comparison
exists in the codebase.

Fingerprint sources: `wl audit-set --fingerprint <hex>`, or an
`Audit content fingerprint: <hex>` line embedded in `--summary`/`--raw-output`
(the audit skill's report format), or `wl update --audit-text` carrying the same
line. An explicit `--fingerprint`/`--audit-fingerprint` flag wins over an
embedded line.

**Current fingerprint at read time.** `wl list --json` emits
`currentFingerprint` for every item: the schema-3 canonical fingerprint
recomputed from the item's own `title` + `description` + ordered
acceptance-criteria rows via a TypeScript port of the audit skill's algorithm
(`src/audit-fingerprint.ts`). The computation does
**no git work and no I/O**, so it is safe to run for every listed item on a
large worklog. It is computed for items that carry a stored `fingerprint` and
is `null` otherwise. Consumers that only have `wl list` output — the herdr
selection list, the TUI extension, the review-queue banner — can therefore take
the primary content gate instead of the 60 s time gate
(`WL-0MUN7QWFP0010EQC`). The port is parity-tested against
`audit_runner._compute_content_fingerprint`; when the installed audit skill
implements a different schema (or cannot accept the documented call) the parity
test reports an explicit, actionable skip naming the installed schema/path
rather than failing the suite, while a digest mismatch at the same schema still
fails. Contract and remediation: `docs/dev/audit-fingerprint.md`.

Flag-only flips of `needsProducerReview` do not bump `updatedAt`
(WL-0MSN6ZCTN0027U2R), and neither do comment writes (WL-0MUBVH6JM0093KVM):
comment create/update/delete bump `activityAt` only. `updatedAt` therefore
changes only when tracked *content* changes (or an audit is persisted), so a
fingerprinted audit stays fresh on a content match and a fingerprint-less
(legacy) audit also stays fresh across comment activity — the time gate is no
longer consumed by comments. Recency/ordering surfaces (`wl recent`, the score
recency policy) read `activityAt`.

## Canonical Source of Truth

The `audit_results` row is the **sole consumer** of the audit verdict. No flow parses audit-content comments: ship gate, TUI, and implement all read `auditResult`/`auditedAt` from the record. Audit verdicts duplicated into work-item comments are deprecated/legacy and must not be added by audit flows. (Comment writes no longer affect freshness — they bump `activityAt`, not `updatedAt` — but the duplicated verdict still misleads human readers, so the record remains the only supported place for it.)

## Operational Notes

- Config: `auditWriteEnabled` controls whether audit writes are allowed.
- Storage: audit data is stored in the `audit_results` table with foreign key constraints and CASCADE DELETE semantics.
- Migration: Use `wl doctor upgrade --confirm` to apply schema migrations on existing databases. Required columns such as `audit_results.fingerprint` are repaired automatically on open, so audit writes work even when doctor has not been run (WL-0MUEBQLRD00288VV).
- Tests: Unit and integration tests cover valid first-line parsing, invalid first-line errors, redaction, whitespace handling, CRUD operations on the `audit_results` table, migration backfill, legacy column removal, and the atomic `updatedAt = auditedAt` freshness guarantee (`tests/database-sort-audit-sync.test.ts` — audit-then-comment ordering and audit-text parity; split from `tests/database.test.ts`).

### Error Behavior

Both `wl audit-set` and `wl update --audit-text/--audit-file` now detect write failures (e.g., permissions issues, disk errors, database corruption) and return an error rather than silently succeeding:

- In **JSON mode** (`--json`): outputs `{ "success": false, "error": "<message>" }` with a non-zero exit code.
- In **human mode**: prints an error message to stderr and exits with code 1.

Previously, these commands always returned `success: true` regardless of whether the data was actually persisted.