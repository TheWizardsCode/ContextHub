# Audit child lifecycle: demotion, preservation and recovery

> Work item: **WL-0MX58L8GA003HXM6** (bug: an audit lifecycle write silently
> demoted delivered epic children to `open`/`plan_complete`, which left the
> parent epic permanently un-auditable).
>
> Repo boundary: the audit runner that orchestrates parent → child audits lives
> in the SorraAgents skill tree (`skill/audit/scripts/audit_runner.py`); the
> `wl audit-set` primitive it calls lives here. This page documents the contract
> both halves share.

## The contract

An audit verdict has a **lifecycle side effect** only where that item is the
subject of the audit. Two rules follow:

| Audit kind | Verdict "not ready to close" | Why |
|---|---|---|
| **Independent** (a producer or agent audits the item itself) | The item is demoted `completed`/`in_review` → `open`/`plan_complete` (WL-0MSKHYI5U0069FVV) **and** a provenance comment is persisted (below). | The item must leave the ready-to-close queue, and the move must be recoverable rather than silent. |
| **Cascade** (a parent audit persisting a *child* audit) | The verdict is persisted; the child's lifecycle is **never** touched — `wl audit-set --preserve-lifecycle`. | The child audit is a read-only side effect of the parent run. Demoting the child is never intended, and the old undo-after-the-fact restore raced: a lost restore parked a delivered child at `open`/`plan_complete` and blocked the parent's next audit. |

The old cascade flow was *demote then restore*, with the restore failures
logged to stderr only and the audit still exiting `0`. `--preserve-lifecycle`
removes the window entirely: one write, no restore, nothing to race.

`--preserve-lifecycle` is ignored for a "ready to close: yes" verdict (nothing
would have moved) and reports `lifecyclePreserved: true` in JSON output so the
caller can assert the contract.

## Every demotion is persisted as a comment

`wl audit-set --ready-to-close no` (without `--preserve-lifecycle`) writes a
comment on the demoted item, authored `wl-audit-set`, containing:

- the prior lifecycle and the new one (`completed/in_review` → `open/plan_complete`);
- the reason (`audit verdict "not ready to close" persisted by wl audit-set`) and the audit author;
- the acceptance-criteria row count — **0 rows is called out explicitly**: an
  item with no acceptance-criteria rows can never produce an acceptable
  verdict, so such a demotion is usually spurious;
- the exact recovery command.

A demotion that **fails** (or whose provenance comment cannot be written) is
reported the same way — a comment naming the prior lifecycle and the error — so
a failed reversion is never only ephemeral stderr.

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

## References

- `wl audit-set --preserve-lifecycle` — `src/commands/audit-result.ts`,
  `src/audit-lifecycle.ts` (comment/provenance logic).
- Tests — `tests/unit/audit-lifecycle.test.ts` (contract),
  `tests/cli/audit-lifecycle-preserve.test.ts` (CLI shape, demotion comment).
- Demotion primitive — `revertToPlanComplete` in
  `packages/shared/src/database/hierarchy.ts` (WL-0MSKHYI5U0069FVV).
- Runner side — SorraAgents `skill/audit/scripts/audit_runner.py`
  (`_persist_child_audit`, `_restore_child_pre_audit_lifecycle`).
