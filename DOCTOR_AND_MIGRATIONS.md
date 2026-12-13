# Doctor and Migration Policy

This document describes the `wl doctor` command and the migration policy for Worklog database schema changes.

## Overview

`wl doctor` validates your work items against the configured status/stage rules and provides subcommands for database schema upgrades and data pruning. It is the primary tool for maintaining database health.

### What `wl doctor` checks

- **Status/stage compatibility** — validates every work item's status and stage against the rules defined in `.worklog/config.yaml` (see `docs/validation/status-stage-inventory.md` for the full rule set).
- **Dependency edges** — checks that all dependency edges reference existing work items.
- **Podcast script `Key Files:`** — flags a `podcast` item at a script-bearing stage (`plan_complete` / `in_review` / `done`) whose `Key Files:` contains no `.podcast.md` path that resolves to an existing file under the worklog root, and any `podcast` item whose listed `.podcast.md` path does not resolve. Detection is artifact-based (filesystem), not stage/status-based. `wl doctor --fix` backfills the path when a matching script is found (see `docs/FILE_PATH_CONVENTION.md`).
- **Pending migrations** — the top-level `wl doctor` reports pending schema migrations and outdated git hooks (read-only) and instructs you to run `wl doctor upgrade`; the `upgrade` subcommand detects and applies them.
- **Outdated git hooks** — the top-level `wl doctor` reports worklog-managed hooks whose committed content differs from the installed hook, alongside pending migrations.
- **Missing git hooks** — a `hooks.not-installed` finding when the worklog hooks were never installed in the repository's effective hooks directory (e.g. `wl init` ran before `git init`); `wl doctor --fix` installs them.
- **Stale deleted items** — the `prune` subcommand removes soft-deleted items older than a configurable threshold.
- **Orphaned children** — a `parent.missing-endpoint` finding for every live item whose `parentId` no longer resolves to a live row — including a **soft-deleted** parent (R3b) — summarised by lost-parent id (see [Orphan retention and remediation](#orphan-retention-and-remediation)).
- **Audit gaps** — the `audit-gaps` subcommand reports `completed`/`in_review` items with no audit record (read-only).
- **Acceptance-criteria gaps** — the `acceptance-criteria` subcommand reports items at or past `in_review` with no acceptance-criteria rows (read-only).
- **Acceptance criteria at review** — as of WL-0MX9I8TPS00127GV, a transition into `in_review` is refused when the item has no acceptance-criteria rows and its description carries no parseable `## Acceptance Criteria` section; see `docs/dev/acceptance-criteria.md`.

## Running `wl doctor`

### Basic validation

```bash
# Check for issues (read-only)
wl doctor

# JSON output for scripting
wl doctor --json

# Apply safe fixes interactively (prompts for non-safe findings)
wl doctor --fix
```

When issues are found, doctor prints each work item ID with its findings and suggested fixes. Findings that require manual intervention are grouped by type at the end.

### Pending-upgrade notice

`wl doctor` also surfaces pending `wl doctor upgrade` work — schema migrations
and outdated git hooks — before you would otherwise notice it. The check is
**read-only**: it detects what `wl doctor upgrade` would apply but never changes
the database or hooks itself. Exit status stays `0`; the notice is advisory,
mirroring `wl doctor upgrade --dry-run`.

```bash
$ wl doctor
Doctor: pending upgrades detected.
Pending migrations (2):
 - 20260315-add-audit: Legacy: Add audit TEXT column to workitems (now replaced by audit_results table) (safe=true)
 - 20260401-add-example: Add example column (safe=true)
Run `wl doctor upgrade` to preview pending upgrades, or `wl doctor upgrade --confirm` to apply them.
```

When there are no validation findings and no pending upgrades, doctor still
prints `Doctor: no issues found.` When validation findings exist, the
pending-upgrade notice is appended after the existing findings and manual-fix
sections without altering them.

In `--json` mode the output remains a single, parseable JSON array of findings
(unchanged top-level shape). Pending-upgrade information is added additively as
a synthetic finding:

```json
{
  "checkId": "upgrade.pending",
  "type": "pending-upgrade",
  "severity": "info",
  "itemId": null,
  "message": "Pending upgrades: 2 pending migrations. Run `wl doctor upgrade`.",
  "proposedFix": null,
  "safe": false,
  "context": {
    "pendingMigrations": [{ "id": "20260315-add-audit", "description": "...", "safe": true }],
    "pendingMigrationCount": 1,
    "outdatedHooks": ["pre-push"],
    "outdatedHookCount": 1
  }
}
```

Consumers that iterate findings should skip `itemId: null` / `type:
"pending-upgrade"` entries when grouping by work item.

### Missing git hooks (`hooks.not-installed`)

`wl init` installs three sets of git hooks: the canonical `pre-push` hook, the
post-pull wrapper hooks (`post-merge`, `post-checkout`, `post-rewrite`) plus the
central `worklog-post-pull` script, and the committed `.githooks/` directory.
Each installer bails out with `not a git repository` when it runs outside a git
work tree, so running `wl init` **before** `git init` leaves a repository with
no hooks and no warning — its branch-policy, context-budget and full-suite push
gates are silently absent.

The root `wl doctor` closes that gap with a global (`itemId: null`)
`hooks.not-installed` finding. Detection is read-only and independent of
`.githooks/` (a repository whose committed hooks directory was never created is
still flagged), and resolves the directory git actually uses via
`git rev-parse --git-path hooks` — so `core.hooksPath` projects and linked
worktrees are handled correctly. A hook is considered installed when the file
exists and carries a `worklog:<kind>-hook:vN` marker; a pre-existing non-worklog
hook is reported as foreign and never counted as installed.

```json
{
  "checkId": "hooks.not-installed",
  "type": "hooks-not-installed",
  "severity": "warning",
  "itemId": null,
  "message": "Worklog git hooks are not installed in /repo/.git/hooks — missing: pre-push, post-merge, post-checkout, post-rewrite, worklog-post-pull. Run `wl doctor --fix` (or `wl init`) to install them.",
  "proposedFix": null,
  "safe": false,
  "context": {
    "hooksDir": "/repo/.git/hooks",
    "missingHooks": ["pre-push", "post-merge", "post-checkout", "post-rewrite", "worklog-post-pull"],
    "foreignHooks": []
  }
}
```

`wl doctor --fix` installs the missing hooks by calling the existing `wl init`
installers (`installPrePushHook`, `installPostPullHooks`,
`installCommittedHooks`) rather than duplicating hook templates, so installed
content can never drift from `PRE_PUSH_HOOK_CONTENT` / the committed
`.githooks/` tree. Installation is additive: a pre-existing non-worklog hook is
never overwritten; it remains a foreign entry and the refreshed finding explains
why it was left alone. The probe stays silent (no finding, no error, exit code
unchanged) outside a git work tree and when every hook is already installed.

The finding is advisory and does not change `wl doctor`'s exit status.
Regression guard: `tests/doctor-hooks-installed.test.ts` (real git, including a
linked worktree and `core.hooksPath`) and
`tests/cli/doctor-hooks-not-installed.test.ts` (CLI `--fix`, foreign-hook
preservation, no-op cases).

### Schema migrations (`wl doctor upgrade`)

Preview pending migrations before applying:

```bash
wl doctor upgrade --dry-run
```

Apply pending migrations (creates a backup first, then prompts for confirmation):

```bash
wl doctor upgrade
```

Apply non-interactively (for CI or automation):

```bash
wl doctor upgrade --confirm
```

### Drift-resistant writes (connect-time column repair)

Opening a database also checks that every column the current code requires is
present, and adds any missing column with additive-only, idempotent DDL
(`REQUIRED_COLUMNS` in `packages/shared/src/persistent-store.ts`). This is what
keeps core writes working on a database that is behind the installed build but
repairable — most importantly `wl update --audit-text`, which otherwise fails
with `table audit_results has no column named fingerprint` and leaves the audit
result unpersisted (the 2026-11-06 AI_Hell release failure).

The repair is deliberately narrow:

- it only ever **adds** a nullable column, never drops or rewrites data;
- it does **not** claim the current schema — `metadata.schemaVersion` stays at
  its recorded value, so the `schemaVersion=X but the application expects Y`
  notice keeps appearing until `wl doctor upgrade --confirm` brings the
  database to HEAD. Seeing both the notice and a successful write is expected.
- once the repair has added a column it records the same metadata sentinel the
  equivalent migration uses, so the two paths converge.

Regression guard: `tests/cli/update-audit-text-schema-drift.test.ts` drives the
real `wl update --audit-text` command — and the `wl audit-set` →
`wl update --audit-text` sequence the audit skill's persister uses — against a
`schemaVersion=8` database whose `audit_results.fingerprint` column has been
dropped. Both tests fail if the connect-time repair is removed. A third test
(`red/green witness: connect-time repair restores the fingerprint column so
saveAuditResult works`) opens `SqlitePersistentStore` directly against the same
drifted shape, proves the exact `saveAuditResult` INSERT fails with
`no column named fingerprint` **before** the store opens (the repair-disabled
failure mode — red), then proves the connect-time repair restores the column,
sets the `audit_fingerprint_added` sentinel and lets the write succeed (green).
(WL-0MW56RBFD003J5WB, AH-0MW4W2CAJ000NUJZ).

### Pruning deleted items (`wl doctor prune`)

Remove soft-deleted work items older than a threshold:

```bash
# Preview what would be pruned (default: 30 days)
wl doctor prune --dry-run

# Prune items deleted more than 30 days ago
wl doctor prune

# Custom threshold
wl doctor prune --days 90
```

Notes on GitHub-linked items:

- By default `wl doctor prune` skips any deleted work item that is linked to a GitHub issue (has `githubIssueNumber`) when the local `updatedAt` is newer than the recorded `githubIssueUpdatedAt` on the work item. This prevents accidentally orphaning GitHub issues that have local changes not yet reflected on GitHub.

Cascade-or-refuse (R1, WL-0MWGRK52Z0078SJJ):

- By default a candidate that still has **live children** (children that are not themselves deleted) is **refused** — it is not hard-deleted, so its children keep a resolvable `parentId`. Refused ids are reported in the `refusedIds` array (dry-run and actual) and never appear in `prunedIds`.
- `--cascade-children` is the explicit destructive opt-in: the candidate **and all of its descendants are hard-deleted with it** (deepest-first), so no child is left pointing at a parent that no longer exists. There is no default cascade.
- After a prune that actually removes rows, any lingering local `.worklog/worklog-data.jsonl` is dropped (ephemeral JSONL pattern) so a later open of an emptied store cannot re-import it and resurrect the pruned rows.

```bash
# Preview (refused candidates are listed, not pruned)
wl doctor prune --dry-run

# Force-prune a parent together with its live children (destructive)
wl doctor prune --days 90 --cascade-children
```

JSON output from `--json` includes `skippedIds` (GitHub-linked with newer local changes) and `refusedIds` (cascade-or-refuse guard) arrays during a dry-run or actual prune.

### Detecting foreign work items (`wl doctor foreign-items`)

Reports work items whose ID prefix does not match the project's configured prefix (from `.worklog/config.yaml`). This is used to detect cross-project worklog pollution: a work item is *foreign* when the substring before the first `-` in its ID differs from the configured prefix (e.g. `WL-` items in a `SA` project). IDs without a `-` separator cannot be classified and are left alone.

```bash
# Report foreign items (read-only; default)
wl doctor foreign-items --dry-run

# JSON output for scripting
wl doctor foreign-items --dry-run --json

# Override the prefix used for classification
wl doctor foreign-items --prefix SA

# Hard-delete all foreign items (destructive; explicit opt-in required)
wl doctor foreign-items --apply

# Also hard-delete own-prefix children of a removed foreign item (destructive)
wl doctor foreign-items --apply --cascade-children

# Clean the DB and rewrite the remote worklog ref so it contains only own items
wl doctor foreign-items --apply --push
```

The report includes total items scanned, the foreign count, counts grouped by prefix, the deleted/non-deleted breakdown, and the full list of foreign IDs. Dry-run mode never modifies the database.

`--apply` hard-deletes every foreign item with full cascade: the work item row, its comments, dependency edges referencing it, its `audit_results` row, and its FTS index entry. Own items are never touched. The result reports before/after totals, per-prefix removed counts, and any errors. Run `--dry-run` first to preview exactly what will be removed.

Cascade-or-refuse (R1, WL-0MWGRK52Z0078SJJ):

- By default a foreign item that is still referenced as the `parentId` of an **own-prefix live child** is **protected** — it is not removed, and its own-prefix child keeps a resolvable parent. Protected ids are reported in the `protectedIds` array and never appear in `removedIds`.
- `--cascade-children` is the explicit destructive opt-in: the foreign item is removed together with its own-prefix descendants (hard-deleted), reported in `cascadedIds`, so no live own item is left pointing at a vanished foreign parent. There is no default cascade.
- After an `--apply` that actually removes rows (and does not `--push`), any lingering local `.worklog/worklog-data.jsonl` is dropped (ephemeral JSONL pattern) so a later open of an emptied store cannot resurrect the removed rows.

See [docs/CROSS_PROJECT_POLLUTION_CLEANUP.md](docs/CROSS_PROJECT_POLLUTION_CLEANUP.md) for the full usage guide, recommended workflow, and the pollution-source sweep findings.

Adding `--push` rewrites the project's remote worklog ref (`origin refs/worklog/data`, or the configured `syncBranch`) so it contains only the project's own items, bypassing the polluted remote history entirely (a fresh orphan commit is force-pushed and the local tracking ref is updated to match). `--push` requires `--apply` — rewriting the ref without cleaning the DB would publish foreign items. After the push, a subsequent `wl sync` pulls the clean ref and cannot re-import foreign items.

### Healing hybrid rows (`wl doctor repair`)

A **hybrid row** is a work item whose `status` is *live* — anything other than `deleted` (`open`, `in-progress`, `blocked`, `completed`) — but which still carries a non-empty delete attribution (`deletedBy` **or** `deleteReason`). The soft-delete model treats any non-empty `deletedBy` as deleted, so a hybrid row is invisible to `wl list` / `wl next` / `wl worklist` and un-updatable (`wl update` refuses it as "soft-deleted … cannot be updated"), even though its `status` says it is live. Such rows can accumulate from before the tombstone-convergence fix (WL-0MWUSJTZN000MXTF); `wl doctor repair` is the reviewed repair path for them.

```bash
# Report hybrid rows (read-only; default — no writes)
wl doctor repair

# Same read-only report (explicit alias)
wl doctor repair --dry-run

# Machine-readable report
wl doctor repair --json

# Clear the stale attribution on every hybrid row (a normal write; never a hard delete)
wl doctor repair --apply

# Record an explicit repairing identity on the audit comment
wl doctor repair --apply --repaired-by operator@example.com
```

The report lists each hybrid row's id, title, live `status`, and the stale `deletedBy`/`deleteReason` (grouped by status in `byStatus`, with the full id list in `hybridIds`). Report and `--dry-run` are strictly read-only.

`--apply` heals each reported row through the normal `db.update` path: it clears `deletedBy` and `deleteReason` and re-stamps `updatedAt`, so the clear is a tracked content change that wins the sync merge (matching the authoritative-clear rule in [DATA_SYNCING.md](DATA_SYNCING.md#restoring-a-soft-deleted-item)). `status` and every other field are left unchanged — a `completed` hybrid row stays `completed`. Each healed row gets one audit comment naming the previous attribution, the live status it honoured, and the repairing identity.

The repair is idempotent (a second `--apply` finds nothing to heal) and **never** touches a `status === 'deleted'` tombstone, whether attributed or not, and never hard-deletes anything. `--dry-run` wins over `--apply` when both are passed. Run the report first to review the exact row list before applying.

> **Trade-off:** a live `status` is treated as authoritative, so healing an `open`/`in-progress`/`blocked` hybrid row makes it live and dispatch-eligible again. If a row was a deliberate retirement, review the report before running `--apply`.

### Orphan retention and remediation

A child **survives** its parent — it becomes an orphan — whenever its `parentId` no longer resolves to a live row. That happens through an explicit `wl delete --no-recursive`, a hard delete that bypassed descendants (`wl doctor prune`, `wl doctor foreign-items --apply` before their cascade-or-refuse guards), or a soft-deleted parent (a soft-deleted parent is as unreachable as a hard-deleted one for every rollup and report).

A stranded child belongs in no rollup, is never closed by its parent's closure path, and is invisible to every parent-level report, so an operator has to decide what it is for. That decision is the **retention rule**:

- **Promote** when the child's subject is **still live** — the work is still worth doing, so it is promoted to a top-level item and stays reachable.
- **Retire** when the child is **superseded** (a newer item already covers it), when its **target is gone** (the code/feature it pointed at no longer exists), or when the abandoned parent's **feature was never delivered** and the child has no standalone value.

#### Reporting orphans (grouped by lost parent)

`wl doctor` emits a per-item `parent.missing-endpoint` finding (type `missing-parent`) for every live item whose `parentId` does not resolve, carrying the lost parent id in `context.parentId` and a safe `parentId: null` proposed fix. Because orphans are inherently a **group** problem — one lost parent strands N children — the report also prints an **orphan summary grouped by the lost parent id**, with the child count and the child ids:

```text
Orphan summary (children grouped by lost parent):
  - WL-GONE: 3 child(ren) [WL-CHILD1, WL-CHILD2, WL-CHILD3]
```

`wl doctor dangling-parents --dry-run` (the default) reports the same grouping — per-child rows plus one grouped row per lost parent, with the JSON `groups` array (`{ parentId, count, childIds }`) for automation. A soft-deleted **parent** is treated as unresolvable, so its live children appear in the report (R3b); a soft-deleted **child** is already retired and is not re-reported. `wl doctor --fix` detaches the safe findings, which empties the grouped summary once the repair is applied.

#### Remediation path

Detaching is only the mechanical repair; the retention rule decides what the child is for.

**Promotion** (keep a live child) clears `parentId` so the item becomes top-level and stays reachable:

```sh
wl update WL-CHILD --parent null                 # detach a single item
wl doctor dangling-parents --apply               # detach every orphan
wl doctor --fix                                  # apply the safe parentId: null fixes
```

**Retirement** (drop a stale child) uses the normal lifecycle paths:

```sh
wl close WL-CHILD -r "Superseded by WL-NEW"      # resolve/retire
wl delete WL-CHILD -r "Target removed"           # remove it outright
```

#### Attribution and rationale

Every orphaning and promotion is recorded so the history is never lost:

- `wl delete --no-recursive` records a comment on **each surviving child** naming the **previous parent** and the explicit decision (plus the delete reason, when given).
- Promotion (`parentId -> null`, via `wl update --parent null`, `wl doctor dangling-parents --apply` or `wl doctor --fix`) records a comment naming the previous parent and the rationale token:
  - `promote-because-live` — the child's subject is still live, so it was promoted rather than retired.
  - `retire-because-stale` — the previous parent no longer resolves to a live item, so the stale link was retired and the live child promoted.

The comments are best-effort: a comment-write failure never undoes the orphaning/promotion or aborts the command. See [`wl doctor dangling-parents`](CLI.md#doctor-dangling-parents-options) and the `delete`/`update` entries in [CLI.md](CLI.md) for the exact console and JSON output.

### Renaming the project prefix (`wl doctor prefix`)

`wl doctor prefix` is the supported way to change a project's ID prefix once
work items exist (WL-0MVZ2U4E0003IVSZ). Without it, hand-editing `prefix:` in
`.worklog/config.yaml` would make the whole backlog look *foreign* to
`wl doctor foreign-items` and break cross-project lookups.

```bash
# Preview (default; read-only): current prefix, counts and sample renames
wl doctor prefix --to CC

# Machine-readable preview
wl --json doctor prefix --to CC

# Apply non-interactively (required when stdin is not a TTY)
wl doctor prefix --to CC --confirm

# Request the rename interactively (prompts for an explicit `y`; when stdin
# is not a TTY it fails closed and writes nothing)
wl doctor prefix --to CC --apply
```

**Preview is the default and never writes.** It reports the current prefix, the
target prefix, `counts` (`items`, `comments`, `dependencyEdges`,
`auditRecords`), up to 10 sample `{ from, to }` ID pairs and `renamedCount`.
Only an explicit write request (`--apply` or `--confirm`) reaches the rename
path.

**Confirmation gate.** `--confirm` applies without prompting (required when
stdin is not a TTY). `--apply` runs the interactive gate: it asks for an
explicit `y` — `yes`, `n`, an empty answer and anything else decline — and a
non-TTY run without `--confirm` fails closed with a non-zero exit and **zero
writes**.

**`--to <PREFIX>`** must be non-empty and ASCII alphanumeric: `-` (the ID
separator), whitespace, punctuation and non-ASCII characters are rejected with
a non-zero exit and no writes.

**`--confirm`** performs the rename. The rewrite is a single SQLite
transaction covering every ID-bearing record:

- `workitems.id` and `workitems.parentId`;
- `comments.id`, `comments.workItemId` and the IDs inside the `refs` JSON array;
- `dependency_edges.fromId` / `toId`;
- `audit_results.work_item_id`;
- `worklog_fts.itemId` / `parentId` (so `wl search` keeps resolving);
- the top-level `prefix:` entry in `.worklog/config.yaml`.

Only the substring before the first `-` changes, so `OSL-0MVK31VYQ007CN37`
becomes `CC-0MVK31VYQ007CN37`.

**Recoverability.** The store rewrite and the config-prefix rewrite commit
together or not at all: a mid-run failure rolls the whole transaction back
(including the `prefix:` line) and no rename map is written, leaving the store
exactly as it was. There is therefore no partial rename to repair by hand.

After a successful rename a machine-readable map is written to
`.worklog/prefix-rename-<timestamp>.json`:

```json
{
  "fromPrefix": "OSL",
  "toPrefix": "CC",
  "renamedAt": "2026-11-02T21:00:00.000Z",
  "ids": { "OSL-0MVK31VYQ007CN37": "CC-0MVK31VYQ007CN37" }
}
```

Use it to sweep ID references that live **outside** the store (code comments,
docs, test fixtures, commit messages, branch and worktree names). Re-running the
same `--confirm` rename is an idempotent no-op: `applied` is `false`,
`renamedCount` is `0`, `renameMapPath` is `null` and no second map file is
written.

**Out of scope: the external reference sweep.** The command never rewrites ID
references held outside the worklog store — code comments, documentation, test
fixtures, git commit messages, branch and worktree names. Those references keep
their old prefix until the owning project sweeps them, and the rename map is
the machine-readable hand-off for that sweep (it lists every old ID → new ID
pair, so the sweep can be scripted and audited). Hand-editing references inside
the store is never necessary: the rename covers every ID-bearing column above.

Because the rename deliberately does not touch record timestamps (bumping
`updatedAt` would mark every audit stale), push a full sync afterwards so the
renumbered rows reach the remote data file. Then verify with
`wl doctor foreign-items` (it must report `foreignCount: 0`) and
`wl show <new-id>`.

### Reporting audit gaps (`wl doctor audit-gaps`)

Work items can reach `completed`/`in_review` — and ship — without an audit record. `wl doctor audit-gaps` is a **read-only** report of every such item (WL-0MUBVH9FV0027COG):

```bash
# Report completed/in_review items with no audit record (read-only)
wl doctor audit-gaps

# Machine-readable report
wl doctor audit-gaps --json
```

Each reported row shows:

- **relationship** — `root` or `child of <parent-id>`.
- **age** — derived from `activityAt` (falling back to `updatedAt`), in milliseconds and whole days.
- **classification** — one of:
  - `uncovered` — a genuine gap (flagged);
  - `covered` — a child whose **direct** parent has a fresh audit (derived depth-1 coverage; never dispatched independently);
  - `waived` — an explicit, durable waiver is recorded.

Items with a *fresh* audit are omitted; stale-but-present audits are handled by the closure guard and the icon surfaces. The report has **no** `--apply`: it never mutates the database. The JSON payload exposes `items` (all no-audit items with their classification) and `flagged` (the `uncovered` subset), plus `noAuditCount`, `flaggedCount`, `coveredCount`, and `waivedCount`.

#### Recording a waiver (`wl audit-waive` / `wl audit-unwaive`)

To deliberately accept an audit gap, record a waiver with a reason:

```bash
wl audit-waive WL-ABC123 --reason "Legacy item completed before audits were enforced"
wl audit-unwaive WL-ABC123   # remove the waiver
```

The waiver is stored durably in the nullable `workitems.auditWaiver` JSON column (`{ reason, author, waivedAt }`), surfaced by `wl show --json`, and round-trips through JSONL sync. A waived item is excluded from the `audit-gaps` flagged set and produces no closure warning. Absence of a waiver is fail-safe: it never suppresses a flag. This is the only schema addition made by WL-0MUBVH9FV0027COG, applied through `wl doctor upgrade` (migration `20260928-add-audit-waiver`).

### Reporting acceptance-criteria gaps (`wl doctor acceptance-criteria`)

An item at the `in_review` stage that has no acceptance-criteria rows cannot be
audited (the audit reads `wl ac show`, not the description prose), so it becomes
a stale release candidate. The in-review guard
(`docs/dev/acceptance-criteria.md`) prevents *new* occurrences by refusing the
transition; this **read-only** report surfaces the items that got there first
(WL-0MX9I8TPS00127GV AC4):

```bash
# Items at or past in_review with no acceptance-criteria rows (read-only)
wl doctor acceptance-criteria

# Machine-readable report
wl doctor acceptance-criteria --json
```

Each row shows the stage (`in_review` first, then `done`/legacy `completed`),
the root/child relationship, the item's age, and `proseCriteriaCount` — how many
criteria the description's `## Acceptance Criteria` section would yield. A
description with extractable prose is marked `backfillable`: re-running the
`in_review` transition back-fills the rows, while `wl ac add <id> "<criterion>"`
adds one directly. The JSON payload exposes `items`, `ids`, `missingCount`,
`backfillableCount` and `totalScanned`. There is no `--apply`: triage is an
explicit `wl ac add` (or a re-advance) per item.

## Backups

When `wl doctor upgrade` applies migrations, it automatically:

1. Creates a timestamped backup of the database in `.worklog/backups/`.
2. Prunes backups to keep only the 5 most recent copies.

Backup filenames follow the pattern `worklog.db.<ISO-timestamp>`.

You can also create a manual backup before any risky operation:

```bash
wl export --file backup-before-change.jsonl
```

## Migration Policy

### How migrations work

- Migrations are defined in `src/migrations/index.ts` as an ordered list.
- Each migration has an `id`, `description`, and `safe` flag (indicating whether it is non-destructive).
- `wl doctor upgrade --dry-run` lists pending migrations without applying them.
- `wl doctor upgrade` prompts interactively before applying; `--confirm` bypasses the prompt.
- All migrations run inside a single database transaction — if any migration fails, the entire batch is rolled back.
- After successful application, the `metadata.schemaVersion` value is incremented.

### Safe vs non-safe migrations

- **Safe** migrations are non-destructive (e.g., adding a column with a default value). They can be applied with `--fix` or `--confirm` without risk.
- **Non-safe** migrations may alter or remove data. They require explicit confirmation and are listed separately in the dry-run output.

### Adding a new migration (for developers)

1. Add an entry to the `MIGRATIONS` array in `src/migrations/index.ts`.
2. Include an `id` (date-prefixed, e.g., `20260301-add-new-column`), a human-readable `description`, and set `safe: true` if the migration is non-destructive.
3. Implement the `apply` function. Make it **idempotent** — check whether the change has already been applied before executing it.
4. Run `wl doctor upgrade --dry-run` to verify the migration is detected.
5. Run `wl doctor upgrade --confirm` to apply and verify.
6. Update this document if the migration changes operational guidance.

### Sequencing a multi-landing migration

A migration that changes the **source of truth** read by another repository (or
by consumers not shipped in the same release) must not be one atomic step.
Split it into separately-runnable, idempotent migrations and order them so that
no consumer ever sees the new representation disappear before it can read it.

The `acceptance_criteria` table is the worked example
(see [acceptance criteria](./docs/dev/acceptance-criteria.md)):

1. **Landing 1 — write the new representation, leave the old one in place.**
   The table-creation (`20261128-add-acceptance-criteria`) and back-fill
   (`20261128-backfill-acceptance-criteria`) migrations insert one row per
   criterion while the `## Acceptance Criteria` prose section is left
   untouched. Every existing consumer keeps working unchanged.
2. **Landing 2 — switch the consumers.** The external skills read the table,
   keeping the description parse as a documented fallback for stores that have
   not run the back-fill.
3. **Landing 3 — remove the old representation.** A second, separately-runnable
   strip migration removes the prose section, and the audit content-fingerprint
   schema bumps in lockstep with its external counterpart. Only after both
   have shipped may the depending work item reach `in_review`.

The strip landing is `20261128-strip-acceptance-criteria`
(`WL-0MWXJHABR009PRVP`). It removes only the `## Acceptance Criteria` heading
and its body (up to the next level-2 heading or the end of the description),
refuses to remove a section for an item whose `acceptance_criteria` rows are
missing (recording it as `skipped: no rows`), and records each stripped id in
the `acceptanceCriteriaStripped` metadata record so a resumed run strips
exactly the remainder. Its completion sentinel is a separate key
(`acceptanceCriteriaStripComplete`): the runner treats a sentinel's existence
as "applied", so keying on the progress record would retire a partial run
instead of resuming it.

Rules for this pattern:

- Each stage is its own migration entry (own `id`, own `requiredColumn`/
  `requiredMeta` guard) and is idempotent on its own; a partially applied
  delivery can be resumed stage by stage.
- The destructive stage is **last** and gated on the external consumer having
  shipped.
- When a digest or version is shared with another repository, bump it in
  lockstep and accept a declared **set** of versions (the union of old and new)
  for the transition window rather than a single exact value; otherwise a
  one-sided bump turns the parity check red or makes stored data read stale.
- Rehearse the whole sequence on a copy of the store; measure the run time on a
  live-sized store and confirm `--dry-run` reports the same counts as the real
  run.

## CI and Automation

### Running doctor in CI

```bash
# Validate work items (fails with non-zero exit if issues found)
wl doctor --json

# Check for pending migrations (informational)
wl doctor upgrade --dry-run --json
```

### Applying migrations in CI

If your CI pipeline needs to apply migrations automatically:

```bash
wl doctor upgrade --confirm --json
```

**Important:** Applying migrations in CI modifies the database. Ensure your pipeline:

- Has write access to the `.worklog/` directory.
- Creates or preserves backups (automatic via `wl doctor upgrade`).
- Commits the updated `.worklog/worklog-data.jsonl` after migration if data changes occur.

### Data migration (`wl migrate`)

The `wl migrate` command handles data-level migrations (as opposed to schema-level migrations handled by `wl doctor upgrade`):

```bash
# Preview sort_index migration
wl migrate sort-index --dry-run

# Apply sort_index migration with custom gap
wl migrate sort-index --gap 100
```

See `docs/migrations/sort_index.md` for details on the sort_index migration.

## Troubleshooting

### "Migrations present but not confirmed"

This error occurs when `wl doctor upgrade` finds pending migrations but no `--confirm` flag was provided and the user declined the interactive prompt. Rerun with `--confirm` to apply.

### Backup failures

If backup creation fails, the migration is aborted. Check:

- Write permissions on `.worklog/backups/`.
- Available disk space.
- That the database file is not locked by another process.

### Rolling back a migration

If a migration causes issues:

1. Stop all Worklog processes.
2. Copy the most recent backup from `.worklog/backups/` over the current database:
   ```bash
   cp .worklog/backups/worklog.db.<timestamp> .worklog/worklog.db
   ```
3. Verify with `wl doctor`.

## Related documentation

- [CLI Reference — doctor](CLI.md#doctor-options) — full flag reference
- [CLI Reference — migrate](CLI.md#migrate-subcommands) — data migration commands
- [Sort Index Migration Guide](docs/migrations/sort_index.md) — sort_index migration details
- [Status/Stage Inventory](docs/validation/status-stage-inventory.md) — validation rules
