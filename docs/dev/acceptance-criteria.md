# Acceptance criteria as first-class records

Acceptance criteria (ACs) moved out of the free-text `## Acceptance Criteria`
section of a work item's description and into the `acceptance_criteria` table.
Each criterion is now a row with a stable id, its own status and an explicit
position; the description parse remains a documented fallback until the strip
migration removes the prose.

This page is the authoritative contract for that delivery: the table shape and
status vocabulary, the `wl ac` command surface (including the `--json` shapes
and exit codes), the two separately-runnable data migrations and their summary
output, the audit-fingerprint schema-3 change and its re-audit wave, and the
compatibility rule that keeps the description-based parse working in the
interim. Work items: `WL-0MWXBHODR002ZLJG` (epic),
`WL-0MWXJGVOQ0068QWK` (schema), `WL-0MWXJGXSM009QA25` (persistence/JSONL),
`WL-0MWXJGZZB005JANC` (CLI), `WL-0MWXJH2DA007IGC2` (`wl show`),
`WL-0MWXJH4CC001V5G9` (back-fill), `WL-0MWXJH6GF004A7KF` (fingerprint
schema 3), `WL-0MWXJHABR009PRVP` (strip) and `WL-0MWXJHCVR0056VMB` (this page).

## Why criteria left the description

Every consumer — agents, reviewers and reporting tools — used to re-parse the
`## Acceptance Criteria` prose with its own regex. There was no identity or
status for an individual criterion, no way to record that one was re-worded
(and why), and no queryable index across the worklog. The table gives each
criterion a stable id, its own status (`met|unmet|partial|modified`) and a
stable ordering column. Criteria are written to the table **first**; the prose
section is only removed once every consumer reads the table.

## The `acceptance_criteria` table

Schema version **11** adds the table (`SCHEMA_VERSION` in
`packages/shared/src/persistent-store.ts` and `CURRENT_SCHEMA_VERSION` in
`src/migrations/index.ts` move together by one step). The DDL is exported once
(`ACCEPTANCE_CRITERIA_DDL` / `ACCEPTANCE_CRITERIA_INDEXES_DDL`) so a fresh
`wl init`, the table-creation migration and the self-healing schema path create
exactly the same table.

| Column | Type | Contract |
|---|---|---|
| `id` | TEXT PRIMARY KEY | Stable AC id in the `<prefix>-A<unique>` namespace, so it never collides with a work-item id (`<prefix>-<unique>`) or a comment id (`<prefix>-C<unique>`). |
| `work_item_id` | TEXT NOT NULL | Owning work item, `FOREIGN KEY … REFERENCES workitems(id) ON DELETE CASCADE` — deleting an item discards its criteria. |
| `position` | INTEGER NOT NULL | Stated order within the owning item, 0-based. Explicit, not derived from the id, so a criterion can be inserted or reordered without renumbering the rest. |
| `text` | TEXT NOT NULL | The criterion as it currently stands. |
| `status` | TEXT NOT NULL DEFAULT `'unmet'` | `CHECK`-constrained to `met`, `unmet`, `partial`, `modified`. The vocabulary is declared once (`ACCEPTANCE_CRITERION_STATUSES`). |
| `original_text` | TEXT NULL | Original wording, populated for `modified` rows. |
| `modification_justification` | TEXT NULL | Why the criterion changed, populated for `modified` rows. |

A unique index (`idx_acceptance_criteria_work_item_position`) enforces
`(work_item_id, position)`; reads order by `position`, then id. Every
single-row write rewrites the owning item's ordered set, so positions stay
compact and the unique index is never transiently violated.

### Status vocabulary

| Status | Meaning |
|---|---|
| `met` | The criterion is satisfied. |
| `unmet` | Not satisfied yet. This is the default, including every back-filled row — checkbox state is not a status signal (61 ticked of 3,103 checkboxes measured on the 2026-11 store). |
| `partial` | Partly satisfied. |
| `modified` | Re-worded; `original_text` preserves the previous wording and `modification_justification` records why. |

**Status is advisory** (producer decision Q3 = A): no gate — `wl next`,
`wl worklist`, `audit`, `doctor` or any skill — may block, warn or branch on a
criterion's status. Statuses are stored, rendered and queryable only.
`tests/cli/ac-advisory-status.test.ts` is the regression guard: it requires
byte-identical gate output for an item with every criterion `met` and the same
item with every criterion `unmet`, and it greps `src/` for any status
comparison, filter or selection outside `wl ac`, `wl show` and the AC data
layer.

## The `wl ac` command contract

`wl ac add|delete|update|show|search` is registered in `src/command-registry.ts`
and appears in grouped `wl --help` output and shell completion. All five
support `--json` and print a `{ success, … }` payload; the human output is a
rendering of the same data.

### Subcommands and flags

`wl ac add <workItemId> [text]`

- `-t, --text <text>` — criterion text (alternative to the positional
  argument; passing both is an error).
- `-s, --status <status>` — `met|unmet|partial|modified` (default `unmet`).
- `-p, --position <position>` — insert at this 0-based position, shifting the
  following criteria; default is append.
- `--prefix <prefix>` — override the default id prefix.

`wl ac update <criterionId>`

- `-t, --text <text>` — new text (empty is rejected).
- `-s, --status <status>` — new status.
- `-p, --position <position>` — move to this 0-based position.
- `--original-text <text>` / `--justification <text>` — the modified record.
  `--status modified` requires both (either supplied now or already stored);
  the invocation exits non-zero when either is missing.
- At least one update field is required.

`wl ac delete <criterionId>` — delete the row; the owning item's remaining
positions stay compact.

`wl ac show <workItemId>` — the item's criteria in document order with their
status. An item with no rows reports that explicitly (it does not fall back to
prose — that fallback is `wl show`'s).

`wl ac search <text>` — substring search (case-insensitive, `%`/`_` escaped)
over the current **and** original wording, ordered by owning item then
position. Each hit carries its owning work item id and title.

### `--json` shapes

A criterion object is always:

```json
{
  "id": "WL-A000000000001",
  "workItemId": "WL-ABC123",
  "position": 0,
  "text": "Full suite is green",
  "status": "met",
  "originalText": null,
  "modificationJustification": null
}
```

| Command | Payload |
|---|---|
| `add` | `{ success, workItemId, criterion, criteria }` — the created row plus the item's full ordered set after the write. |
| `update` | `{ success, workItemId, criterion, criteria }` — the updated row plus the item's full ordered set. |
| `delete` | `{ success, message, deletedId, workItemId, criteria }` — the deleted id plus the item's remaining set. |
| `show` | `{ success, workItemId, count, criteria }`. |
| `search` | `{ success, count, criteria }`, where each hit adds `workItemTitle`. |

Errors are `{ success: false, error: "<message>" }` on stdout in `--json` mode.

### Exit codes

| Code | Meaning |
|---|---|
| `0` | Success, including an empty `show`/`search` result (the payload says so). |
| `1` | Unknown work-item or criterion id, invalid `--status`, invalid `--position` (not a non-negative integer), empty or missing criterion text, missing search text, `--status modified` without `--original-text`/`--justification`, conflicting positional and `--text`, or an `update` with no fields. |

### `wl show`

`wl show <id>` renders the item's criteria from the table (position order,
status, and the original/justification lines for a `modified` row). In `--json`
mode the item carries `acceptanceCriteria` (and `--children` adds
`acceptanceCriteriaByItemId`), so a consumer needs no second query.

## Migrations

The delivery is three catalogue entries in `src/migrations/index.ts`, all
`safe: true` and applied inside the runner's existing single transaction
(with the usual pre-upgrade backup). The back-fill and the strip are
**separately runnable**: the back-fill never rewrites a description, so the
description-based parse keeps working until the strip's landing.

| Migration | Guard | What it does |
|---|---|---|
| `20261128-add-acceptance-criteria` | `__table:acceptance_criteria` | Creates the table and its unique index from the shared DDL. |
| `20261128-backfill-acceptance-criteria` | `__meta:acceptanceCriteriaBackfilled` | Inserts one row per criterion parsed from every non-deleted item's `## Acceptance Criteria` section, in document order, `position` from `0`, status `unmet`. **Descriptions are untouched.** |
| `20261128-strip-acceptance-criteria` | `__meta:acceptanceCriteriaStripComplete` | Removes the `## Acceptance Criteria` heading and body so the table is the sole source of truth. Never strips an item whose table rows are missing. |

### Extraction rules

The back-fill uses the TypeScript extractor
`packages/shared/src/acceptance-criteria.ts` (`extractAcceptanceCriteria`,
guarded by a parity test against the Python oracle
`skill/shared/tree_coverage.py::extract_acceptance_criteria`). It recognises
dash `-`, plus `+`, `1.` and `1)` markers in document order; deeper-indented
markers are nested detail, not criteria; hard-wrapped continuation lines are
joined; star `*` bullets are not recognised. A heading is any line whose
trimmed form matches `#+ Acceptance Criteria` case-insensitively.

### Back-fill guarantees

- **No description is changed** — the two representations agree while both
  exist.
- **Scope** — only non-deleted work items are scanned; deleted items insert
  zero rows. A partial/legacy `workitems` table without a `description` column
  back-fills nothing rather than failing the upgrade.
- **Idempotent** — keyed on the `acceptanceCriteriaBackfilled` sentinel, and an
  item that already has criteria rows is never clobbered.
- **Ids** — `<prefix>-A<unique>` from the existing id generator, unique against
  every row already in the table.

### Strip guarantees

- **Section surgery only** — the heading line and its body (up to the next
  level-2 `## ` heading or the end of the description) are removed. The title,
  preceding content, every other `##` section and trailing content are
  preserved byte for byte.
- **No prose dropped without a table copy** — an item with a section but zero
  `acceptance_criteria` rows is refused and recorded as `skipped: no rows`;
  its description is left as it was. Deleted items are never scanned.
- **Idempotent and resumable** — each stripped id is appended to the
  `acceptanceCriteriaStripped` metadata record as the run proceeds, so a
  partially applied run resumes and strips exactly the remainder. The
  completion sentinel is deliberately a **different** key
  (`acceptanceCriteriaStripComplete`): the runner treats a sentinel's mere
  existence as "applied", so sharing the key with the progress record would
  retire a partial run.

### Summary and dry-run output

Both data migrations report the same shape
(`AcceptanceCriteriaBackfillSummary`): `itemsScanned`, `itemsWithSection`,
`criteriaInserted`, `descriptionsStripped` and `skippedUnparseable` (the ids of
skipped items, listed rather than only counted so a gap is visible).

Human output from `wl doctor upgrade --dry-run` (figures from the 2026-11
store: 4,865 items, 376 deleted):

```text
 - items scanned: 4489
 - items with an AC section: 3020
 - criteria to insert: 15172
 - descriptions to strip: 0
 - skipped/unparseable: 432
```

The 432 skipped items are sections that parsed to zero criteria (3,020 with a
section minus 2,588 that parse to at least one); the back-fill lists their ids
so the gap can be investigated rather than silently dropped.

The strip renders the same five lines, with `criteria to insert: 0` and
`skipped: no rows (<n>)` in place of the back-fill's skip label.

With `--json`, the same counts appear under `acceptanceCriteriaBackfill` and
`acceptanceCriteriaStrip` respectively, and the field names are exactly the
summary keys above. `--dry-run` computes them read-only and writes nothing;
the applying run logs the same counts through the runner logger, so the
operator can approve on evidence rather than faith.

Run the whole sequence on a copy of the store and confirm the dry-run counts
match the real run before applying it to a live worklog.

## Audit fingerprint schema 3

The audit content fingerprint is now **schema 3**: `sha256` over the
Python-`json.dumps(sort_keys=True)` form of

```text
{ "schema": 3,
  "title_hash": sha256(title),
  "description_hash": sha256(description),
  "acceptance_criteria": [
    { "id": <ac id>, "position": <0-based order>,
      "text": <criterion text>, "status": <met|unmet|partial|modified> },
    … in the item's stated order
  ] }
```

Schema 2 was the same document without `acceptance_criteria`. The rows are
hashed because criteria no longer live in the description: without them,
re-wording, re-ordering or re-statusing a criterion would move neither
`title` nor `description`, and an audit of the old wording would wrongly read
fresh. `original_text` and `modification_justification` are **not** hashed —
they describe how a criterion changed, not the criterion being audited.

The accepted schemas are a declared **set**, `{2, 3}`
(`AUDIT_CONTENT_FINGERPRINT_SCHEMAS`), for the lockstep transition with
`../SorraAgents/skill/audit/scripts/audit_runner.py`
(`_AUDIT_CONTENT_FINGERPRINT_SCHEMAS`, and
`_compute_content_fingerprint` for the digest itself). The parity check
(`tests/unit/audit-fingerprint-parity.test.ts` via
`src/audit-fingerprint-installed.ts`) fails on skew in either direction, so a
one-sided bump cannot silently turn `dev` red or make every audit read stale.
Once both repositories have shipped schema 3, the transition set collapses to
`{3}`.

### The re-audit wave

A stored schema-2 digest can never match a schema-3 digest, so every existing
fingerprint (358 on the 2026-11 store, mostly old completed items) reads stale
and those items re-enter the audit gate until they are re-audited (or
favourably re-instated). No data migration rewrites fingerprints: a digest
cannot be recomputed retroactively without marking changed content as fresh.

The wave is **scheduled, not discovered**: `wl doctor` emits the informational
`audit-fingerprint.stale-wave` finding with the total, stale and fresh counts
and the sorted list of affected work-item ids. It recomputes each stored
fingerprint with the same `computeContentFingerprint` the read path uses, so it
cannot disagree with `isAuditFresh`. The check is advisory (`info`, never
auto-fixable, never a gate). Run it **before** the strip migration lands, so the
re-audit cost is known before the descriptions change too.

See [Audit fingerprint](./audit-fingerprint.md) for the full digest contract,
the parity matrix and the remediation steps.

## Three-step delivery sequence

The two producer decisions that interlock here are Q1 = A (strip the section;
the table is the sole source of truth) and Q2 = C (the SorraAgents skills
switch is a recorded blocker). Together they make the delivery a three-step
sequence rather than one atomic change:

1. **Landing 1 — ContextHub: table, back-fill, CLI.** Ship the
   `acceptance_criteria` table (`20261128-add-acceptance-criteria`), the
   back-fill migration (`20261128-backfill-acceptance-criteria`), `wl ac
   add|delete|update|show|search`, `wl show` rendering, JSONL/sync support and
   the docs. **Descriptions are left untouched.** Every existing skill keeps
   parsing prose, so nothing breaks.
2. **Landing 2 — `SA-0MWXFFD9N0050SP5` (SorraAgents): skills read the table.**
   The skills that parse AC prose (at least `find-related` and `implement`, plus
   the shared `tree_coverage.py` extraction) switch to the table, keeping the
   description parse as a **documented fallback** for unmigrated stores.
3. **Landing 3 — ContextHub: strip and fingerprint.** Ship the AC-strip
   migration and the audit content fingerprint schema-3 bump over the ordered
   AC rows. The bump ships in **lockstep** with the SorraAgents audit skill, so
   both sides accept the declared-schema set during the transition window. Only
   then does the parent epic reach `in_review`.

The apparent dependency cycle (this epic ships the CLI that the skills need,
while the skills switch blocks the strip) is broken by landing the back-fill
**without** the strip: nothing in the interim depends on the two
representations staying consistent, because the table is written first and the
strip only removes text already represented as rows.

## Sync and JSONL

`acceptance_criterion` is a first-class JSONL record type alongside `workitem`,
`comment` and `audit_result`, exported in deterministic owning-item-then-
position order:

```json
{"type":"acceptance_criterion","data":{"id":"WL-A…","workItemId":"WL-ABC123","position":0,"text":"…","status":"met","originalText":null,"modificationJustification":null}}
```

A full export → import reproduces every row exactly, including the modified
provenance fields. A parser that only knows the legacy record types skips the
new one without error. Criteria carry no per-row timestamp, so a single-row
write advances the owning work item's `updatedAt`; the delta export then
carries the item's **complete** criterion set, which is how a deletion travels
with the item instead of being silently omitted. Bulk sync/migration persists
do not stamp recency, so a pull cannot create a sync feedback loop. See
[DATA_FORMAT.md](../../DATA_FORMAT.md#acceptance-criterion-structure).

## Interim compatibility rule

Until landing 3 runs the strip migration:

- **Prose stays the fallback.** A consumer reads the table when the item has
  AC rows; when it has none (an unmigrated store, or an item created between
  the two migrations) it falls back to the `## Acceptance Criteria` prose
  exactly as it does today. No consumer is allowed to require one
  representation exclusively.
- **`wl show` falls back to the prose section** for an item with no AC rows, so
  a store that has not run the back-fill still renders its criteria.
- **AC status is advisory** — see the status vocabulary above.

## The in-review guard

The audit reads the `acceptance_criteria` table, so an item at `in_review` with
no rows cannot be audited: every audit returns "No acceptance criteria defined"
and the item becomes a stale release candidate (WL-0MX9I8TPS00127GV). The guard
therefore checks every **transition** into `in_review`:

| target stage | already `in_review` | AC rows | extractable prose | outcome |
|---|---|---|---|---|
| not `in_review` | — | — | — | proceed (guard does not apply) |
| `in_review` | yes | — | — | proceed (not a transition) |
| `in_review` | no | ≥ 1 | — | proceed |
| `in_review` | no | 0 | ≥ 1 | proceed, back-fill rows from prose |
| `in_review` | no | 0 | 0 | **refused** with an actionable comment |

Every workflow stage advance funnels through `wl update --stage …` (the CLI,
`StatusLifecycle.update_status` and the skills' `_advance_stage` all shell into
it), and `wl create --stage in_review` is the other entry point, so the rule
lives at those two write sites (`src/acceptance-criteria-guard.ts`) rather than
in each skill. Transport paths that write already-decided state directly to the
database (`wl sync`, `wl import`, the GitHub import merge) are not guarded —
they carry verdicts, not new transitions — and items that predate the guard are
reported read-only by `wl doctor acceptance-criteria`.

- **Rows exist** → the transition proceeds unchanged.
- **No rows, description carries a parseable `## Acceptance Criteria` section** →
  the rows are back-filled in document order (status `unmet`) and the transition
  proceeds; a comment records the back-fill.
- **Neither** → the transition is refused with the machine-readable error
  `acceptance-criteria-required`, the item keeps its lifecycle, and a comment
  names the requirement and both remedies (`wl ac add <id> "<criterion>"`, or
  add the section and retry).

Repeating `--stage in_review` on an item that is already there is not a
transition and is never blocked (a repeat write must not deadlock legacy items).
A create-time audit (`wl create --stage in_review --audit-text …`) hashes the
back-filled rows, so it reads fresh rather than stale.

## Cross-repo blocker contract

The parent epic `WL-0MWXBHODR002ZLJG` must not reach `in_review` before
`SA-0MWXFFD9N0050SP5` completes, because landing 3 cannot start until the
skills read the table. That constraint is recorded twice, on purpose:

- **As a dependency edge** — `WL-0MWXBHODR002ZLJG` → `SA-0MWXFFD9N0050SP5`
  (`wl dep add`). `wl dep list` reports it as a foreign outbound edge
  (`"foreign": true`, plus a `foreign_dependency` resolution status when the
  sibling store is reachable).
- **As prose in the parent description** — the parent's description names
  `SA-0MWXFFD9N0050SP5` as the blocker in its dependencies, risks and
  delivery-sequence sections. This is the safety net: foreign edges have been
  silently dropped by the sync prefix filter (`WL-0MWXIT6H3006TY2I`), so a
  dropped edge must never silently unblock the epic. The prose statement
  survives a dropped edge; the edge is the machine-readable signal.

### Verifying the edge

Run the check immediately before marking the epic (or the cross-repo contract
child) `in_review`:

```bash
# Scripted check (exit 0 = edge present, 1 = missing, 2 = usage/infra)
node scripts/check-ac-blocker-edge.mjs

# Equivalent one-liner
wl dep list WL-0MWXBHODR002ZLJG --json \
  | jq -e '.outbound[] | select(.id == "SA-0MWXFFD9N0050SP5")'
```

The same assertion must be repeated **after a full `wl sync` cycle** whenever
the edge is added or re-added, because the sync path is exactly where foreign
edges were historically lost. `WL-0MWXIT6H3006TY2I` (the sync prefix-filter
fix) makes a `local → foreign` edge storable and reports any edge the persist
cannot store (`droppedEdges`), so a silent drop is no longer possible — but the
assertion is still the proof.

## Related documentation

- [Audit fingerprint](./audit-fingerprint.md) — the schema-3 digest contract,
  parity matrix and remediation.
- [Data format](../../DATA_FORMAT.md#acceptance-criterion-structure) — the
  `acceptance_criterion` JSONL record type and sync behaviour.
- [CLI reference](../../CLI.md#ac-subcommands) — the `wl ac` command surface.
- [Doctor and Migration Policy](../../DOCTOR_AND_MIGRATIONS.md) — the
  multi-landing migration sequencing rule and the strip's guarantees.
- [Migration catalogue](../../docs/migrations.md) — the back-fill and strip
  entries in the catalogue.
