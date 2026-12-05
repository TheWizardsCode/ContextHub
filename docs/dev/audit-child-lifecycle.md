# Audit child lifecycle: demotion, preservation and recovery

> Work items: **WL-0MX58L8GA003HXM6** (an audit lifecycle write silently
> demoted delivered epic children to `open`/`plan_complete`, which left the
> parent epic permanently un-auditable) and **WL-0MX8WKH1S0068QZ9** (a failing
> audit demoted delivered top-level items and delivered parents, dropping them
> — and their `in_review` children — out of release scope).
>
> Repo boundary: the audit runner that orchestrates parent → child audits lives
> in the SorraAgents skill tree (`skill/audit/scripts/audit_runner.py`); the
> `wl audit-set` primitive it calls lives here. This page documents the contract
> both halves share.

## The contract

An audit verdict has a **lifecycle side effect** only where that item is the
subject of the audit, and a `No` verdict never demotes work that has
demonstrably shipped. Three rules follow:

| Audit kind | Verdict "not ready to close" | Why |
|---|---|---|
| **Independent — undelivered** (a producer or agent audits the item itself, with no delivered evidence) | The item is demoted `completed`/`in_review` → `open`/`plan_complete` (WL-0MSKHYI5U0069FVV) **and** a provenance comment is persisted (below). | The item must leave the ready-to-close queue, and the move must be recoverable rather than silent. |
| **Independent — delivered** (the item carries delivered evidence: a positive merge-gate marker or a fully delivered direct-child chain) | The item **stays** `completed`/`in_review`; the verdict is persisted and a *preserved-because-delivered* comment is written. `--demote-delivered` is the only way to demote it. | Shipped work must stay a release candidate. Demoting it without a restore erased it from release scope (WL-0MX8WKH1S0068QZ9). |
| **Cascade** (a parent audit persisting a *child* audit) | The verdict is persisted; the child's lifecycle is **never** touched — `wl audit-set --preserve-lifecycle`. | The child audit is a read-only side effect of the parent run. Demoting the child is never intended, and the old undo-after-the-fact restore raced: a lost restore parked a delivered child at `open`/`plan_complete` and blocked the parent's next audit. |

The old cascade flow was *demote then restore*, with the restore failures
logged to stderr only and the audit still exiting `0`. `--preserve-lifecycle`
removes the window entirely: one write, no restore, nothing to race.

`--preserve-lifecycle` is ignored for a "ready to close: yes" verdict (nothing
would have moved) and reports `lifecyclePreserved: true` in JSON output so the
caller can assert the contract.

## Delivered evidence

The delivered-evidence gate lives in the one shared primitive,
`applyAuditLifecycle` (`src/audit-lifecycle.ts`), and is therefore applied by
**every** demotion write path: `wl audit-set`, `wl update --audit-text` and the
REST API `PUT` endpoints. A `No` verdict is only demoted when the item shows
**no** delivered evidence.

Two evidence forms count:

- **Merge gate (top-level item).** The just-persisted audit report's
  `## Merge Gate Evidence (Phase 1)` section records a positive marker —
  `item work verified merged into origin/dev`, or
  `integration completed; item work now present in origin/dev` (both emitted by
  the SorraAgents runner's `_verify_merged_in_dev`).
- **Delivered chain (parent).** The item has at least one direct child and
  **every** direct child is already `completed` or staged `in_review`/`done`.
  A mixed chain is not a delivered chain and still demotes; deeper descendants
  are covered by their own parent's rule.

**Fail-safe default.** Anything unparsable or absent is *no evidence*, so the
demotion proceeds exactly as before. The gate is intentionally biased towards
preserving shipped work: a false negative (evidence present but not parsed)
still demotes and leaves the provenance comment for recovery, while a false
positive (wrongly preserved) merely leaves an undelivered item in the review
queue, where a producer can demote it with `--demote-delivered`.

The text-format coupling is a known limitation: the merge-gate check matches
only the two documented positive markers. Restructuring the SorraAgents report
layout means updating this page and `MERGE_GATE_DELIVERED_MARKERS` together; a
structured `--merge-gate-merged` flag on `persist_audit.py` is the cleaner
longer-term replacement.

## Every demotion is persisted as a comment

`wl audit-set --ready-to-close no` (without `--preserve-lifecycle`, and without
delivered evidence that withholds it) writes a comment on the demoted item,
authored `wl-audit-set`, containing:

- the prior lifecycle and the new one (`completed/in_review` → `open/plan_complete`);
- the reason (`audit verdict "not ready to close" persisted by wl audit-set`) and the audit author;
- the acceptance-criteria row count — **0 rows is called out explicitly**: an
  item with no acceptance-criteria rows can never produce an acceptable
  verdict, so such a demotion is usually spurious;
- the exact recovery command.

When a demotion was *deliberate* over delivered evidence, the comment also
records that `demoteDelivered` (the escape hatch) was set, so a producer can
tell an intentional override from the automatic path.

A demotion that **fails** (or whose provenance comment cannot be written) is
reported the same way — a comment naming the prior lifecycle and the error — so
a failed reversion is never only ephemeral stderr.

## Preservation because the work is delivered

When the gate withholds a demotion, the verdict is still persisted and a
comment authored `wl-audit-set` records:

- that the item was preserved and its prior lifecycle (`completed/in_review`);
- the verdict and the audit author;
- which evidence form withheld the demotion (the merge-gate marker, or the
  fully delivered direct-child chain);
- that delivered work is only demoted deliberately with `--demote-delivered`,
  and how to do it.

JSON output reports `lifecyclePreserved: true` with
`lifecyclePreservedReason: "delivered"`; the human/CLI output prints
`Lifecycle preserved: completed/in_review`. `--preserve-lifecycle` reports the
distinct reason `"preserve-lifecycle"`.

## The `--demote-delivered` escape hatch

A delivered item is never demoted by a `No` verdict unless the caller asks for
it explicitly:

```bash
# CLI: audit-set and update --audit-text both accept the flag
wl audit-set <id> --ready-to-close no --demote-delivered
wl update <id> --audit-text "Ready to close: No" --demote-delivered

# REST: set demoteDelivered: true on the PUT body
curl -X PUT .../api/items/<id> -d '{"audit": {"readyToClose": false}, "demoteDelivered": true}'
```

The flag is the **only** way to demote delivered work through an audit verdict.
It is a no-op for a `Yes` verdict, and it never changes the delivered evidence
itself — it just authorises the demotion and records that it was deliberate.

## Why an AC-less child is special

`_assemble_child_audit_report` marks a child unacceptable when it has no
acceptance-criteria rows (`all_acceptable` is `False` for empty `ac_results`),
so *any* audit that touches an AC-less child returns "no". Combined with an
unconditional demotion, that alone is enough to knock a delivered child out of
`completed`/`in_review`. The cascade path is fixed by `--preserve-lifecycle`;
for an independent audit the demotion comment names the empty-AC case, so the
producer can see the verdict was structural rather than a real regression.

## Recovering a demoted epic child (producer runbook)

1. **Confirm the work is delivered.** Its commit(s) are on `origin/dev` and the
   item's audit history shows a prior "yes" verdict:

   ```bash
   wl show <child-id> --json | jq '{status: .workItem.status, stage: .workItem.stage, audit: .auditResult}'
   wl comment list <child-id> --json | jq -r '.comments[] | "\(.author): \(.comment[0:120])"'
   ```

   A demotion recorded by `wl-audit-set` explains when and why it happened.

2. **Restore the lifecycle** (status *and* stage — a revert sets both):

   ```bash
   wl update <child-id> --status completed --stage in_review
   ```

3. **Re-audit the parent epic.** Once every child is `completed`/`in_review`
   (or `done`) the parent audit no longer reports "N children not yet in
   in_review/done stage".

4. **If the parent was flagged `needsProducerReview`** by the failed audit, the
   flag is a persistent hold: clear it deliberately once the children are
   restored and the epic re-audits clean.

Never "fix" this by re-implementing the child: the work is already merged, so an
implementation re-run is a no-op and the epic cannot recover that way (the
original incident).

## Demoting a wrongly-preserved item (producer runbook)

A `No` verdict on delivered work is preserved by design, so a genuinely stale
release candidate is not demoted automatically. To demote one deliberately:

1. **Confirm it really is stale.** A delivered item lingers in the review queue
   only because the gate preserved it; if it is a false positive, its work is
   *not* on `origin/dev` (re-check the audit's merge-gate evidence).
2. **Demote it through the audit path**, so the provenance comment records the
   deliberate override:

   ```bash
   wl audit-set <id> --ready-to-close no --summary "stale candidate" --demote-delivered
   ```

   Or move the lifecycle directly if no re-audit is warranted:

   ```bash
   wl update <id> --status open --stage plan_complete
   ```

3. **Recover a demoted delivered item** the same way as a demoted child (the
   runbook above): confirm the merge, then restore
   `wl update <id> --status completed --stage in_review` and re-audit.

## References

- Lifecycle gate + provenance logic — `src/audit-lifecycle.ts`
  (`applyAuditLifecycle`, `mergeGateDeliveredFromReport`,
  `allDirectChildrenDelivered`, `--preserve-lifecycle`, `--demote-delivered`).
- CLI write paths — `src/commands/audit-result.ts` (`wl audit-set`),
  `src/commands/update.ts` (`wl update --audit-text`).
- REST write path — `src/api.ts` (routed through the same helper).
- Tests — `tests/unit/audit-lifecycle.test.ts` (unit contract),
  `tests/cli/audit-lifecycle-preserve.test.ts` (cascade preservation),
  `tests/cli/audit-lifecycle-delivered.test.ts` (delivered-evidence gate),
  `tests/cli/audit-lifecycle-demote-delivered.test.ts` (escape hatch),
  `tests/api-audit-revert.test.ts` (REST parity).
- Demotion primitive — `revertToPlanComplete` in
  `packages/shared/src/database/hierarchy.ts` (WL-0MSKHYI5U0069FVV).
- CLI flag reference — `CLI.md` (`audit-set` and `update` sections).
- Runner side — SorraAgents `skill/audit/scripts/audit_runner.py`
  (`_persist_child_audit`, `_restore_child_pre_audit_lifecycle`,
  `_verify_merged_in_dev`).
