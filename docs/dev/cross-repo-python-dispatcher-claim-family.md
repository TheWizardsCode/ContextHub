# Cross-repo companion — Python dispatcher-claim family predicate

> Work item: WL-0MXL332W9005IV3T (child of epic WL-0MXL2FRY2009GFWR).
> Repo boundary: `skill/shared` is a gitignored symlink into SorraAgents and
> `docs/dev/assignee-release.md` / `AGENTS_GLOBAL.md` are SorraAgents files, so
> the Python half of the dispatcher-claim family was implemented there under a
> companion SA work item (not edited from the ContextHub worktree).

## Why

The TypeScript side (WL-0MXL32NYG009SOTL) renamed the downtime dispatcher's
claim from the single literal `dispatcher` to a skill-derived family —
`Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`, `Risk-effort (D)` —
while keeping the legacy `dispatcher` value readable. The Python release
predicate (`skill/shared/claim_release.py::is_dispatcher_assignee`) had to agree
on the same value set so the two sides cannot drift.

## Delivered

| SA item | Scope | Commit |
|---|---|---|
| SA-0MXNBZ02M007VUDG | `is_dispatcher_assignee` recognises the whole family (legacy `dispatcher` + the five `* (D)` values), normalising like the TS `isDispatcherAssignee` (trim, collapse internal whitespace, casefold). New `DISPATCHER_CLAIM_ASSIGNEES` / `DISPATCHER_CLAIM_FAMILY`; release/reap/review-flag tests for `Implement (D)`; updated `docs/dev/assignee-release.md`, the module docstring and `AGENTS_GLOBAL.md` (context-budget thresholds regenerated for the +297 B claim paragraph). | `2d53ef300` |

SA item is `completed`/`in_review`. SA changed-scope: 938 passed
(`skill/shared` group); SA full suite: GREEN (dev-push gate verdict).

## Verification

- Python and TypeScript predicates agree on the same accepted/rejected set:
  accepted `dispatcher`, `Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`,
  `Risk-effort (D)` and case/whitespace variants (` implement (d) `); rejected
  `Map`, `Implement`, `dispatcher (D)`, `''`, `None` and non-strings.
- Release/reap behaviour unchanged for the new values: `Implement (D)` is
  released on terminal outcomes, reaped after the TTL, and `needsProducerReview`
  remains the only persistent hold.

## Related

- ContextHub WL-0MXL2FRY2009GFWR (epic), WL-0MXL332W9005IV3T (this item)
- ContextHub WL-0MXL32NYG009SOTL (TypeScript predicate/map, canonical value set)
- SA-0MXNBZ02M007VUDG (delivery)
