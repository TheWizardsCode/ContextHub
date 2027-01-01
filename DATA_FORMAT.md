# Data Format

Work items, comments, acceptance criteria and audit results are stored in JSONL (JSON Lines) format, with each line representing one record. This format is Git-friendly as changes to individual records create minimal diffs.

## Storage Architecture

Worklog uses a **dual-storage model** to combine the benefits of persistent databases and Git-friendly text files:

### SQLite Database (`.worklog/worklog.db`)

- Primary runtime storage
- Persists across CLI and API executions
- Fast queries and transactions
- Located in `.worklog/worklog.db` (not committed to Git)

### JSONL Export (`.worklog/worklog-data.jsonl`)

- Git-friendly text format (one JSON object per line)
- Automatically exported and backed up to Git (in a Ref branch) on every push
- Used for collaboration via Git (pull/push)
- Located in `.worklog/worklog-data.jsonl` (not committed to Git)

## How It Works

**On Startup (CLI or API)**:

- Database connects to persistent SQLite file
- Checks if JSONL file is newer than database's last import
- If JSONL is newer (e.g., after `git pull`), automatically refreshes database from JSONL
- If database is empty and JSONL exists, imports from JSONL

**On Write Operations** (create/update/delete):

- Changes saved to database immediately
- Database automatically exports current state to JSONL
- If auto-sync is enabled, Worklog pushes updates to the git data ref automatically

## Source of Truth Model

- **Database**: Runtime source of truth for CLI and API operations
- **JSONL**: Import/export boundary for Git workflows
- If auto-sync is enabled, the git JSONL ref acts as the team-wide canonical source

## Work Item Structure

```json
{
  "id": "WI-0J8L1JQ3H8ZQ2K6D",
  "title": "Example task",
  "description": "Task description",
  "status": "open",
  "priority": "medium",
  "parentId": null,
  "createdAt": "2024-01-01T00:00:00.000Z",
  "startOn": "2024-01-01T00:00:00.000Z",
  "findingKey": "complexity:src/app/foo.ts",
  "claimedAt": "2024-01-01T00:00:00.000Z",
  "updatedAt": "2024-01-01T00:00:00.000Z",
  "activityAt": "2024-01-01T00:00:00.000Z",
  "tags": ["feature", "backend"],
  "assignee": "john.doe",
  "stage": "development",
  "auditWaiver": null
}
```

### Work Item Fields

- **id**: Unique identifier (auto-generated)
- **title**: Short title of the work item
- **description**: Detailed description
- **status**: `open`, `in-progress`, `completed`, `blocked`, or `deleted`
- **priority**: `low`, `medium`, `high`, or `critical`
- **parentId**: ID of parent work item (null for root items)
- **createdAt**: ISO timestamp of creation
- **startOn**: Earliest instant at which the item may be worked on, as an ISO-8601 UTC timestamp (WL-0MWMGEPY2004EDZ8). It is always stored **populated with the effective instant**, `startOn ?? createdAt`, so an item with no explicit schedule carries its `createdAt` and behaves exactly as it did before the field existed — the default is "already started", never "blocked". A write normalises a parseable value to canonical `...Z` form (an explicit offset such as `+01:00` is accepted and read identically), an explicit blank clears back to `createdAt`, and a legacy JSONL/Git record without the field imports as `createdAt`. Every CLI JSON surface and the REST API return it; see [`docs/migrations/start_on.md`](docs/migrations/start_on.md) for the storage invariant and sync behaviour
- **findingKey** (optional, nullable): Machine-readable **finding identity** (WL-0MY632TU8006N7W7) — the stable content-based key `<rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>]` recorded with `wl create --finding-key <key>` or `wl update --finding-key <key>` (`--finding-key ""` clears it to `null`). It is indexed (`idx_workitems_findingKey`) for exact-match `wl list --finding-key` lookups, survives JSONL export/import and sync merges, and editing title/description never alters or removes it. Legacy items created before the field existed read it as `null`/absent (no back-fill). It is **not** the audit freshness digest `audit_results.fingerprint` (WL-0MUBVH5S0008NQ9K); see [`docs/migrations/finding_key.md`](docs/migrations/finding_key.md) for the additive migration and [`docs/dev/audit-fingerprint.md`](docs/dev/audit-fingerprint.md) for the freshness digest
- **claimedAt** (optional, nullable): ISO timestamp of the last *claim* (WL-0MYBS242M0032F04) — store-derived from the `assignee` field, never edited directly. It is set when `assignee` becomes non-empty, re-stamped when `assignee` changes to a different non-empty value, and cleared to `null` when `assignee` is cleared; status/stage edits, comments, re-sort and sync merges that leave the assignee untouched never move it. Every CLI JSON surface and export exposes it (`null` when unclaimed). Already-assigned legacy rows are back-filled once with `claimedAt = max(activityAt, updatedAt)`; see [`docs/migrations/claimed_at.md`](docs/migrations/claimed_at.md) for the migration and back-fill procedure
- **updatedAt**: ISO timestamp of the last *content* change. Comment writes do not move this field (audit freshness is computed against it), and audit persistence sets it to `auditedAt`
- **activityAt** (optional): ISO timestamp of last activity, including comment create/update/delete. Always `>= updatedAt`. Recency/ordering surfaces (`wl recent`, score recency) read this field and fall back to `updatedAt` when absent (WL-0MUBVH6JM0093KVM)
- **tags**: Array of string tags
- **assignee**: Person assigned to the work item
- **stage**: Current stage of the work item in the workflow
- **childCount** (computed, `wl next --json` only): Number of direct children for this work item. Not stored in JSONL; computed at query time from parent-child relationships. Items with no children return `0`. See [`wl next` JSON output](CLI.md#next-options) for details.
- **issueType**: Optional interoperability field for imported issue types
- **createdBy**: Optional interoperability field for imported creator/actor
- **deletedBy**: Optional interoperability field for imported deleter/actor
- **deleteReason**: Optional interoperability field for imported deletion reason
- **auditWaiver** (optional, nullable): Explicit audit-gap waiver record `{ reason, author, waivedAt }`, or `null`/absent when the item is not waived. Suppresses the non-fatal closure warning and excludes the item from `wl doctor audit-gaps`; absence is fail-safe (never suppresses a flag). Managed with `wl audit-waive` / `wl audit-unwaive` (WL-0MUBVH9FV0027COG)

## Comment Structure

```json
{
  "id": "WI-C0J8L1JQ3H8ZQ2K6F",
  "workItemId": "WI-0J8L1JQ3H8ZQ2K6D",
  "author": "Jane Doe",
  "comment": "This is a comment with **markdown** support!",
  "createdAt": "2024-01-01T00:00:00.000Z",
  "references": [
    "WI-0J8L1JQ3H8ZQ2K6E",
    "src/api.ts",
    "https://example.com/docs"
  ]
}
```

### Comment Fields

- **id**: Unique identifier (auto-generated, format: `PREFIX-C<unique>`)
- **workItemId**: ID of the work item this comment belongs to
- **author**: Name of the comment author (freeform string)
- **comment**: Comment text in markdown format
- **createdAt**: ISO timestamp of creation
- **references**: Array of references (work item IDs, relative file paths, or URLs)

## Acceptance Criterion Structure

Acceptance criteria are first-class records (WL-0MWXJGXSM009QA25), exported as
their own `acceptance_criterion` JSONL record type alongside `workitem`,
`comment` and `audit_result`. Criteria are emitted in deterministic
owning-item-then-position order:

```json
{
  "type": "acceptance_criterion",
  "data": {
    "id": "WI-A0J8L1JQ3H8ZQ2K6F",
    "workItemId": "WI-0J8L1JQ3H8ZQ2K6D",
    "position": 0,
    "text": "Full project test suite must pass",
    "status": "unmet",
    "originalText": null,
    "modificationJustification": null
  }
}
```

### Acceptance Criterion Fields

- **id**: Stable criterion id (auto-generated, format: `PREFIX-A<unique>`; never collides with a work-item or comment id)
- **workItemId**: ID of the owning work item; the row is deleted with the item (`ON DELETE CASCADE`)
- **position**: 0-based stated order within the owning item; unique per item and kept compact, so inserting, reordering or deleting a criterion renumbers the owning item's set rather than leaving gaps
- **text**: The criterion as it currently stands
- **status**: `met`, `unmet`, `partial` or `modified` (default `unmet`). Status is advisory: no gate blocks or warns on it
- **originalText**: Original wording, populated only for a `modified` row (otherwise `null`)
- **modificationJustification**: Why the criterion changed, populated only for a `modified` row (otherwise `null`)

A full export → import into an empty store reproduces every row exactly. A
parser that only knows the legacy record types skips `acceptance_criterion`
records without error. Criteria carry no per-record timestamp, so a single-row
change advances the owning work item's `updatedAt`; the delta export then
carries the item's complete criterion set, which is how a deletion travels with
the item instead of being silently omitted. See the
[acceptance-criteria contract](docs/dev/acceptance-criteria.md) for the table
shape, `wl ac` CLI and migrations.

## Git Workflow

The JSONL format enables team collaboration:

```bash
# Pull latest changes from team
git pull

# Your next CLI/API call automatically refreshes from the updated JSONL
wl list

# Make changes
wl create -t "New task"

# JSONL is automatically updated, commit and push
git add .worklog/worklog-data.jsonl
git commit -m "Add new task"
git push
```

The `sync` command provides automated Git workflow:

```bash
# Pull, merge, and push in one command
wl sync

# Dry run to preview changes
wl sync --dry-run

# Diagnostics for troubleshooting sync setup
wl sync debug
wl --json sync debug
# Inspect a non-default remote/ref
wl sync debug --git-remote upstream --git-branch refs/worklog/custom
```

See [DATA_SYNCING.md](DATA_SYNCING.md) for full sync workflow details and [GIT_WORKFLOW.md](GIT_WORKFLOW.md) for team collaboration patterns.
