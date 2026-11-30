# Acceptance criteria as first-class records

Acceptance criteria (ACs) moved out of the free-text `## Acceptance Criteria`
section of a work item's description and into the `acceptance_criteria` table.
This page records the **compatibility contract** that keeps the two
representations consistent while the migration lands in stages.

> This page is deliberately seeded by `WL-0MWXJHG8M003F4BQ` (the cross-repo
> blocker contract). `WL-0MWXJHCVR0056VMB` expands it with the table shape,
> the `wl ac` command contract and the migration details once landing 2 ships.
> Until then this page is authoritative for the delivery sequence, the interim
> compatibility rule and the cross-repo blocker.

## Why criteria left the description

Every consumer — agents, reviewers and reporting tools — used to re-parse the
`## Acceptance Criteria` prose with its own regex. There was no identity or
status for an individual criterion, no way to record that one was re-worded
(and why), and no queryable index across the worklog. The table gives each
criterion a stable id, its own status (`met|unmet|partial|modified`) and a
stable ordering column. Criteria are written to the table **first**; the prose
section is only removed once every consumer reads the table.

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
   migration (a second, separately-runnable migration) and the audit content
   fingerprint schema-3 bump over the ordered AC rows. The bump ships in
   **lockstep** with `../SorraAgents/skill/audit/scripts/audit_runner.py`
   (`_AUDIT_CONTENT_FINGERPRINT_SCHEMA`, `_compute_content_fingerprint`); the
   parity check is fail-on-skew, so both sides accept a declared-schema **set**
   (the union of the old and new schema) during the transition window. Only
   then does the parent epic reach `in_review`.

The apparent dependency cycle (this epic ships the CLI that the skills need,
while the skills switch blocks the strip) is broken by landing the back-fill
**without** the strip: nothing in the interim depends on the two
representations staying consistent, because the table is written first and the
strip only removes text already represented as rows.

## The strip migration (landing 3)

Once the skills read the table, `20261128-strip-acceptance-criteria`
(`WL-0MWXJHABR009PRVP`) removes the prose section so the two representations
can no longer drift. It is separately runnable (the back-fill does not strip)
and runs after the back-fill in the catalogue, inside the migration runner's
single transaction.

- **Only the section is removed.** The `## Acceptance Criteria` heading and its
  body — up to the next level-2 heading or the end of the description — are
  deleted. The title, preceding content, every other `##` section and any
  trailing content are preserved byte for byte.
- **No prose is dropped without a table copy.** An item that still has a
  section but zero `acceptance_criteria` rows is refused and recorded as
  `skipped: no rows`; its description is left as it was. This is what makes
  the strip safe to run on a store whose back-fill gaps have not been
  investigated.
- **Idempotent and resumable.** Each stripped id is appended to the
  `acceptanceCriteriaStripped` metadata record as the run proceeds, so a
  partially applied run resumes and strips exactly the remainder. The
  completion sentinel is a different key (`acceptanceCriteriaStripComplete`)
  because the runner treats a sentinel's existence as "applied"; sharing the
  key with the progress record would retire a partial run.
- **Evidence before applying.** `wl doctor upgrade --dry-run` prints the same
  counts the applying run logs (items scanned, items with a section, criteria
  inserted — always `0` — descriptions stripped, and the ids refused as
  `skipped: no rows`), human and `--json`, without writing.

## Interim compatibility rule

Until landing 3 runs the strip migration:

- **Prose stays the fallback.** A consumer reads the table when the item has
  AC rows; when it has none (an unmigrated store, or an item created between
  the two migrations) it falls back to the `## Acceptance Criteria` prose
  exactly as it does today. No consumer is allowed to require one
  representation exclusively.
- **`wl show` falls back to the prose section** for an item with no AC rows, so
  a store that has not run the back-fill still renders its criteria.
- **AC status is advisory.** By producer decision Q3 = A no gate — not
  `wl next`, `worklist`, `audit`, `doctor` or any skill — may block, warn or
  branch on a criterion's status. Statuses are stored, rendered and queryable
  only. `tests/cli/ac-advisory-status.test.ts` is the regression guard: it
  requires byte-identical gate output for an item with every criterion `met`
  and the same item with every criterion `unmet`, and it greps `src/` for any
  status comparison, filter or selection outside `wl ac`, `wl show` and the AC
  data layer.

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

- [Audit fingerprint](./audit-fingerprint.md) — why the description hash moved
  to schema 3 over the ordered AC rows.
- [Doctor and Migration Policy](../../DOCTOR_AND_MIGRATIONS.md) — the
  multi-landing migration sequencing rule.
