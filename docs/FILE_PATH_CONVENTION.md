# File Path Convention for Work Item Descriptions

## Purpose

The `wl next --groups/-g` grouping feature determines parallel-work safety by
extracting file paths from work item descriptions. To make this work reliably,
all `intake_complete` and `plan_complete` work items **should** include a
`**Key Files:**` or `## Key Files` section
listing the files the work item will touch.

## Convention Specification

### Format

Add a `**Key Files:**` or `## Key Files` section near the **end** of the work item description
with bullet-pointed file paths:

```markdown
**Key Files:**
- `path/to/file.ext`
- `another/file.ts`
- `docs/guide.md`
```

A Markdown heading (without a trailing colon) is also accepted:

```markdown
## Key Files
- `path/to/file.ext`
- `another/file.ts`
- `docs/guide.md`
```

### Rules

1. **Section header**: Use `**Key Files:**` (bold with colon) or `## Key Files`
   (Markdown heading without colon). The header is case-insensitive
   (`key files:`, `Key Files:`, `KEY FILES:`) — any casing works.
   Bold markers are optional but recommended. A trailing colon after `key files`
   is also optional — the parser accepts both `Key Files:` and `Key Files`.

2. **Bullet items**: List paths as Markdown bullet items using `- ` or `* `.
   Each line starting with `- ` or `* ` after the header is processed as a
   path candidate.

3. **Backticks**: Paths may be wrapped in backticks or plain text:
   - `` - `src/commands/next.ts` `` (recommended, visually distinct)
   - `- src/commands/next.ts` (also valid)

4. **Trailing description**: Paths with backticks may have descriptive text
   after the closing backtick. The parser extracts only the text between
   backticks as the path:
   - `` - `src/commands/next.ts` — New file for next command ``
   - `` - `src/commands/helpers.ts`: Shared helpers ``
   - `` - `src/foo.ts` (some context) ``

5. **Valid path criteria**: Each extracted path must:
   - Contain at least one `/` (indicating a file in a directory)
   - End with a file extension (e.g., `.ts`, `.md`, `.json`)
   - Not be a URL (`http://...`, `https://...`)

6. **Single section**: Only the first `**Key Files:**` section in the
   description is processed. Any subsequent sections are ignored.

7. **Section termination**: The parser stops at the next Markdown heading
   (`#`, `##`, `###`) or the next bold section header (e.g., `**Risks:**`).

### Examples

#### Valid

```markdown
## Summary

Implement the new grouping feature.

**Key Files:**
- `src/commands/grouping.ts`
- `src/commands/helpers.ts`
- `tests/grouping-utility.test.ts`

## Risks

None identified.
```

```markdown
Key Files:
- src/commands/next.ts
- docs/CLI.md
```

#### Invalid

Missing section entirely:

```markdown
## Summary

Do the thing. No file paths listed.
```

Section exists but no valid paths:

```markdown
**Key Files:**
- https://example.com
- Some random text
```

### When to Include

| Stage | Required? |
|---|---|
| `idea` | No (optional) |
| `plan_complete` | **Should** include (groups items into `<Band> Group N`) |
| `intake_complete` | **Should** include (groups items into `<Band> Group N`) |
| `intake_complete` | **Should** include (groups items into `<Band> Group N`) |
| `plan_complete` | **Should** include (groups items into `<Band> Group N`) |
| `in_review` | No |

### Group display order

`wl next -n N` displays groups in this bucket order (WL-0MWMQ6AV6007ZUNK,
extending WL-0MSAK8YLB0025EGW):

1. **Critical Group N** — `critical` priority items partitioned by file-path conflicts (items sharing a file path land in different groups; items with unknown paths get singleton groups).
2. **High, Medium and Low bands**, in that order, each contributing in turn:
   - **<Band> Group N** — the band's actively-worked (`status: in-progress`), `plan_complete` and `intake_complete` items partitioned by file-path conflicts; the `N` counter restarts at `1` in every band. Within each group, items sort by **priority first (high → medium → low)**, then by stage sub-order (actively-worked → `plan_complete` → `intake_complete` → remaining, no headings between sub-groups), then by id.
   - **<Band> Idea** — single group holding the band's `idea` items, sorted by priority.
   - **<Band> Other** — single group for the band's remaining items (safety net for unknown/custom stages and stale stage/status combinations; empty for all canonical stages in the default selection list).
3. **In Review** — single group (last), whatever the priority of its members.

Stage never reorders across bands: a `high@idea` item's group always precedes
a `medium@plan_complete` item's group.

### Grouping stability

The grouping is **content-deterministic** (WL-0MVVLBTTP003Y4XO): before the greedy first-fit packing runs, the input items are canonicalised by a purely content-derived key — priority band (critical → high → medium → low) → stage sub-order (`in-progress` → `plan_complete` → `intake_complete` → `idea` → remaining) → id. Timestamps are never part of the key, so an item only changes group when a material input changes:

| Material (may move the item) | Non-material (never moves the item) |
|---|---|
| The `**Key Files:**` section | `updatedAt` (comments, audit runs) |
| `priority` | The order the database returns items in |
| `stage` / `status` | Description prose outside the Key Files section |
| The selected item set (`wl next --groups` only — see below) | Audit result fields (`auditResult`, `auditedAt`) |

### Placement is sticky (WL-0MXHUOV2K0018RZI)

In the Herdr selection list, group placement is **sticky**: an item keeps its
group number, label and position across refreshes, and is placed again only
when it materially changes. A change to the item's `**Key Files:**` list is the
one *content* trigger — it is the only way the file-path conflict invariant can
be broken or repaired — together with a change of priority band or stage
section, which necessarily moves the item to another section. Everything else,
in particular **which other items are visible in this refresh**, is not a
placement input: adding or removing an unrelated item, a rotating `wl next`
browse window, an item entering or leaving the review queue, or a blocker pin
appearing/disappearing leaves every other item where it was, and never
renumbers an existing section.

The practical consequence for Key Files: keep the section accurate and stable.
Editing it re-places the item (that is the intended, deliberate effect);
rewriting the same paths in a different order or repeating a path does not.
When a changed Key Files list conflicts with the group the item occupies, it
moves to the lowest-numbered conflict-free group of its section, or to a new
group number if every candidate conflicts. `In Review` remains a single global
section pinned last.

The guarantee covers the default selection list. The stage / priority / future
filtered views and expanded child reads render disjoint subsets and stay
set-derived.

### Programmatic Access

The `extractFilePaths()` function in `src/commands/helpers.ts` implements
the extraction logic. It is shared between:

- The `wl next --groups/-g` grouping algorithm
- The `wl doctor file-paths` subcommand
- The `wl doctor` podcast-script check (`src/doctor/podcast-scripts-check.ts`),
  which additionally verifies that a podcast item's `.podcast.md` `Key Files:`
  entry resolves to an existing file (see [DOCTOR_AND_MIGRATIONS.md](../DOCTOR_AND_MIGRATIONS.md))
- The automatic advisory check on transition to `intake_complete`

## Related

- [CLI.md](../CLI.md) — `wl next` and `wl doctor` command documentation
- [`wl doctor file-paths`](../CLI.md#doctor-options) — On-demand validation
- [Work Item Descriptions](../CLI.md#create-options) — Description format guidance
