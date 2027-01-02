# Worklog Selection List — Herdr Plugin

A Herdr plugin that provides a keyboard-navigable work item selection list for browsing, filtering, and selecting [Worklog](https://github.com/your-org/worklog) work items from within Herdr.

## Features

- **Browse work items** — Lists work items from `wl next` in a scrollable, keyboard-navigable list. The top-level list is root-only: child work items are hidden — **critical items included**; a critical child is represented at the top level by its root ancestor ([Selection List Behaviour](#selection-list-behaviour)) — and appear only under their parent via expand — **at any depth** (epic → feature → task and deeper): any item with children (its `childCount > 0`) can be expanded with **Tab** or by clicking its `▶`/`▼` arrow, its children fetched on demand via `wl list --parent` and shown indented at their hierarchy depth (WL-0MSQ3FH1K000MMJW, WL-0MXGKW6Z9008S9K9). Expanded parents **stay expanded across refreshes**: each auto/manual refresh re-fetches their children in parallel with the top-level list and swaps both in atomically, so the hierarchy never momentarily collapses or flickers (WL-0MSBVBNGH002RDP5).
- **Filter by stage, priority, recent dispatches, or future-dated items** — Press `f` then an axis key (`s`=stage, `p`=priority, `d`=dispatches, `f`=future), then a value key, or type `/wl <stage>` / `/wl --priority <priority>` / `/wl dispatches` / `/wl --future`. Stage axis: `f s i`=idea, `f s n`=intake, `f s p`=plan, `f s r`=review, `f s s`=sprint back to the default view. Priority axis: `f p l`=low, `f p m`=medium, `f p h`=high, `f p c`=critical, `f p s`=clear the priority filter. Dispatches axis: `f d` shows the downtime dispatches from the local rolling log grouped into 4-hour time blocks (see [Recent dispatches view](#recent-dispatches-view)). Future axis: `f f` shows only work items scheduled to start in the future (`startOn` ahead), each with its `[not started until <date>]` marker; the default list hides them (WL-0MX1T2Q3B008070E). Stage, priority, dispatches, and future filters are **mutually exclusive** (replace semantics — applying one clears the others); sprint (`f s s`, `f p s`, or bare `/wl`) clears all four, and pressing `f f` again clears the future view. Filtered views show every root item matching the filter's rule (open items for most stages; `completed`/`in-progress`/`open` for the in_review stage; log-derived rows for the dispatches view; not-yet-started open/in-progress/blocked roots for the future view) — no `browseItemCount` cap and no `wl next` selection omission (WL-0MSDT8X1V003206G, WL-0MSKCRX730052IIW, WL-0MSKC8T46006999S, WL-0MUGLL9SS002E1D2, WL-0MX1T2Q3B008070E)
- **View details** — Press Enter on any item — **always**, including a parent item with children at any depth — to see its full details (description, acceptance criteria, metadata, tags, priority, GitHub issue number, and audit status information such as audit result, review status, and last audit timestamp)
- **Audit indicators** — The list view shows audit icons next to `in_review` items (✅ audited, ❌ failed, ❓ unaudited). The metadata section (list-mode panel and detail view) mirrors the list's icons with text labels — the selected item's Stage row uses the same audit-aware `in_review` icon (✅/❌/❓ fresh, ⏳ stale-passed, 🔍 otherwise), and the Audit/Reviewed rows pair their icons with text (e.g. `✅ ready to close`, `❌ needs review`). The detail view additionally shows the last audit timestamp. **Child coverage (WL-0MUBVH8QG0020H9L):** a `completed`/`in_review` child whose direct parent has a fresh audit is *covered* — its list row and metadata Stage row show the parent's audit-result symbol in a dimmed/grey style (visually distinct from a bright own-audit icon) and the metadata panel adds a `Covered by <parent-id>` row. Coverage is **derived at read time** (`isCoveredByParent` over the parent's audit freshness inputs via the shared `isAuditFresh` predicate) — nothing is persisted and there is no schema migration. A child with its own audit always shows its own verdict; an uncovered child (no own audit, parent demoted/stale) keeps the plain `🔍` stage icon and is never dispatched (see [audit-tier selection](#audit-tier-dispatch)). In text-only (`noIcons`) mode the covered indicator renders as `[COVERED]`.
- **Chord shortcuts** — Multi-key chord sequences provide quick actions like updating priorities, stage/status, title, closing/deleting items, running workflows, and toggling review status (configurable via `shortcuts.json`)
- **Command output** — When a chord resolves to a non-`/wl` command (e.g., `!!wl update <id> --priority high`), the resolved command is executed **visibly in a new herdr pane** (see `scripts/run-in-pane.sh`) so the user sees the command line and its output; the wrapper keeps the pane's process alive so the pane stays open for inspection — dismiss it with Enter or close it with `prefix+x`. Panes spawned from the selection list open **without stealing focus**: the list keeps the keyboard focus while the command-output pane opens in the background (see [Design decisions](#design-decisions)). When the command carries a work-item ID, the pane is placed in that item's work-item-ID tab in the current workspace (see [Interactive pane placement](#interactive-pane-placement-work-item-id-tabs)).
- **Command input form** — When a chord command contains unknown `<identifier>` placeholders (e.g. `!!wl update <id> --status <status> --stage <stage>`), the plugin shows a modal input form so you can fill in the values before the command runs. Known identifiers like `<id>` are still auto-substituted with the selected item's ID. The form is a full-pane page (no border/centering) that wraps text at the pane width and grows downward as content is entered. See [Command input form](#command-input-form).
- **Keyboard navigation** — Arrow keys or j/k to navigate (wraps at list boundaries), Page Up/Down, g/G for first/last, Enter to open the detail view (never to expand — Tab does that), Escape to go back, **Ctrl+r to refresh the list immediately** (re-fetches items from the worklog DB and re-renders, preserving the current selection when the item still exists — WL-0MV85T0LT008UT9H; works regardless of the auto-refresh setting).
- **Mouse and touch** — Click/tap a row to select; **double-click (or double-tap) to open the detail view — always, including on a parent with children**; click the `▶`/`▼` expand arrow of a row with children to expand/collapse it (its children are fetched on demand, exactly as with Tab) without opening the detail view; mouse wheel or touch-scroll to navigate (list mode) or scroll detail; tap stage options in the filter prompt. Requires SGR mouse reporting (enabled on raw-mode entry, disabled on exit). Terminals without it fall back to keyboard-only. **Alt+m toggles mouse tracking** on/off (WL-0MT0AP2LR000JFWN): while tracking is off, the terminal's native drag-select-to-copy works; press Alt+m again to resume mouse interaction. The footer no longer advertises the toggle (the binding is documented here and in the help screen). **Hover tooltip** (WL-0MT9XRZDK006GMUH): hovering the mouse over a row that has an associated agent-pane shows a metadata tooltip in the footer area (ID, Title, Command, Priority, Type, Risk, Effort, Start Time); `Esc` dismisses it until the mouse leaves and re-enters the list. **Drag-to-scroll** (WL-0MSI72S0Y0060BRK): with the left button (or touch contact) held, drag vertically to grab and scroll the content — the worklist scrolls by whole rows and the detail view by whole lines, both clamped to their bounds; the selection never moves from a drag. Motion is split by button state: button-less motion drives the hover tooltip, while left-button-held motion drives drag-to-scroll, so plain clicks and double-clicks are unaffected.
- **Fold indicators** — When the worklist has more items than fit the visible list area, the list shows dim `▼ more` / `▲ more` markers so you always know when items are hidden below the fold or above the current scroll position (WL-0MSG8YXYJ008PWJJ). See [Selection List Behaviour](#selection-list-behaviour).
- **Pi agent pane dispatch** — Agent commands (`/skill:*`, `/intake`, `/plan`) are automatically dispatched to a new pi agent pane opened to the right, where pi receives the command as its initial prompt. Free-form prompts use the `/prompt:` prefix: the routing prefix is stripped so pi receives only the prompt text. The agent pane opens **without stealing focus** from the selection list (see [Design decisions](#design-decisions)). When the command carries a work-item ID, the pane is placed in that item's work-item-ID tab in the current workspace (reused if it already exists) — see [Interactive pane placement](#interactive-pane-placement-work-item-id-tabs).
- **Downtime worker (local-LLM idle dispatch)** — During operator idle time the plugin dispatches pi agent panes to run audits/refactors of completed items against the local llama-server (see [Downtime worker](#downtime-worker-local-llm-idle-dispatch))
- **Hydrator (self-healing `in_progress` claims)** — Every 30 seconds the plugin fetches all `in_progress` work items and decides *busy* from two independent signals: a pane in the current workspace whose title contains the work-item ID (**primary**, producer rule WL-0MV1BWETT005GSUJ) and a **live per-child claim holder** (`<worklog>/locks/child-<id>.lock` currently `flock`ed — the second signal that keeps a pane-less driven session busy, WL-0MVWDAZL10025P8J). Only when both are negative is the claim released — `in_review` items complete, dependency-blocked items are marked `blocked`, everything else returns to `open` at its claimed stage — and every release clears the scheduling hold (`assignee`) and records the previous holder in a `herdr-hydrator` audit comment. The check also runs immediately when the worklog tab regains focus, and is fully visibility-gated (a hidden tab spawns zero `wl`/`herdr` processes). The same pane-title lookup drives the selection list's **in-progress marker**: an item with a matching pane is shown as `in-progress` (marker + `<Band> Group N` placement) even when its worklog status is still `open`, and loses the marker when the pane closes. See [Hydrator](#hydrator-self-healing-in_progress-claims-wl-0msojlzd9004p8pi).
- **Per-request priority (`X-Priority`)** — The proxy's retired fast/cheap operating mode is replaced by a per-request priority. Herdr maps each dispatched work item's priority onto a request priority and conveys it as the pane-launch environment variable `HERDR_REQUEST_PRIORITY`, which the Worklog pi extension turns into the `X-Priority` provider header. See [Request priority](#request-priority-per-request-x-priority).
- **Local capacity reservation** — Before launching a downtime pane the worker claims capacity atomically via `POST /llama/local/reserve`: a granted ticket travels into the pane as `PI_LOCAL_RESERVATION_TICKET` (its first request carries `X-Local-Reservation`), a `429` refusal defers with the proxy's `retry_after_s` and the decision log records the evidence, and an absent/failing endpoint fails open to the pre-reservation polling behaviour. An idle window admits at most one launch: a second launch needs a fresh status tick that shows the launched prefill registered plus its own granted ticket. See [Local capacity reservation](#downtime-worker-local-llm-idle-dispatch).
- **Work-item pane indicator** — The selection list shows a green circle icon (🟢) in the icon prefix of every item with an open work-item pane in the current workspace: a pane whose title carries the work-item ID (the dispatch pane-title convention preserves the ID as a trailing suffix). The icon appears exactly when such a pane is open and never otherwise (producer's rule, WL-0MV1BWETT005GSUJ) — it is pane existence, not a live agent status. The worklist also records which pi agent pane is attached to each dispatched item — including the dispatched command — persisted to the gitignored `.worklog/agent-panes.json`, shared across worklist panes (used for the hover tooltip). The icon occupies a fixed-width slot so the item-ID column never shifts. See [Green-circle icon (work-item pane open)](#green-circle-icon-work-item-pane-open).
- **Open Pi Agent action** — The plugin provides an action to open a fresh interactive pi session pane
- **Tab-based opening** — The worklist opens in a new tab in the current workspace, providing full-screen access without reducing space for existing panes
- **Worklog tab** — The `open-worklog-tab` action (bound to `prefix+l`) opens the worklist pane in a new tab and renames that tab to **`Worklog`** so it is instantly recognisable in the tab row among other open tabs. See [Worklog tab](#worklog-tab).
- **Quit** — Press `q` to exit
- **Metadata panel** — The selected item's metadata (ID, title, status, stage, priority, type, risk, effort, **assignee**, tags, audit info, its **active dependency blockers**, and more, plus a **description preview** — first up-to-3 lines of the item's description) is shown in a panel below the list. The list takes as much vertical space as its content needs, up to the full pane height; the metadata panel fills whatever space remains — expanding when the list is short, and sitting at the bottom (minimum 3 rows) when the list is long. The panel scrolls independently with `m`/`M` (down/up) so long metadata never affects list navigation. See [Metadata panel](#metadata-panel).
- **Command log** — Every plugin-dispatched command that targets a work item (via `<id>` substitution or an explicit item ID) is recorded to a local JSON log. For `in_progress` items the panel shows the **last command** at the bottom, so you can see exactly what was last dispatched against the item. See [Command log](#command-log).
- **Priority-band grouping** — Work items are bucketed by **priority band first** (`critical` → `high` → `medium` → `low`), with `In Review` pinned last as a single global section; stage only sub-divides inside a band (`in-progress` → `plan_complete` → `intake_complete` → `idea` → other), so a high-priority `idea` item always renders above a medium-priority `plan_complete` item (WL-0MWMQ6AV6007ZUNK). Grouping uses the standard lifecycle stages only (`idea`, `intake_complete`, `plan_complete`, `in_review`, `done` — no custom stage values); actively-worked items are identified by `status = in-progress`, not by a stage. Podcast episode items group exactly as their frontmatter stages map 1:1 (PRD §7.2). See [Priority-band grouping](#priority-band-grouping).
- **Stable placement across refreshes** — An item keeps its group, label and position in the selection list while its `**Key Files:**` list and stage section are unchanged; the previous placement is carried forward in process memory, only genuinely changed items are re-placed, and existing sections are never renumbered (WL-0MXHUOV2K0018RZI). See [Placement stickiness](#placement-stickiness-wl-0mxhuov2k0018rzi).
- **Generic md viewer** — When a work item's description carries a `Key Files:` path to a markdown document (e.g. a podcast episode `.podcast.md`), the detail view renders the file with a generic markdown viewer (frontmatter skipped, full GFM rendering: headings, lists, tables, blockquotes, code, links) as a preview. The description section is rendered with the same markdown renderer. A persistent **Related Docs** table of contents at the top of the detail view lists every `.md` Key File (`↑↓/j:k` to navigate, `Enter` to open in the viewer), and the metadata panel shows a display-only `Related Docs` row. See [Markdown viewer](#markdown-viewer).
- **Inline note links** — Inline `[NOTE <id>: ...]` markers (PRD §7.1) render as clickable links to the note work items: the marker is displayed as `<id>↗`, and the note text is never shown in the viewer. Any markdown document opened in the viewer can also be annotated in place (`n,e` add/edit, `n,d` delete); podcast scripts sync notes to the worklog as child work items (PRD §7.3). See [Inline note links](#inline-note-links).
- **Code Freeze awareness** — While a ship-it release is in progress the project is in *Code Freeze*: the worklist shows a prominent banner and blocks all implement commands (`/skill:implement*`) with a notice dialog until the release finishes. See [Code Freeze](#code-freeze).
- **Ship-mode guard** — Pressing `S` runs a pre-dialog guard first: if any live agent pane (machine-wide) is working on a work item from this project, the confirmation dialog is not opened and a notice lists the blocking panes/work items. On `ship` confirmation the plugin writes the Code Freeze marker before dispatching the release, and clears it if the dispatch fails. See [Ship-mode guard](#ship-mode-guard-pre-dialog).

## Requirements

- [Herdr](https://herdr.dev) v0.7.0 or later (the plugin loads on 0.7.0–0.7.4 with polling-only behavior; the event-driven path — immediate pane-existence icon and focus/visibility updates — requires herdr ≥ 0.7.5 and degrades to polling on older versions)
- [Worklog CLI (`wl`)](https://github.com/your-org/worklog) installed and on PATH

## Installation

### From source (development)

```bash
# Clone the repository
cd /path/to/worklog-repo

# Build the repo — compiles the plugin too, then the postbuild hook links it
# and registers the prefix+l keybinding (idempotent; safe to re-run)
npm run build

# Type-check the repo and the plugin before you push (a type error fails the
# canonical suite, CI and the release gate). Also available as the
# typecheck:root / typecheck:shared / typecheck:herdr sub-scripts.
npm run typecheck

# Or build the plugin on its own (also triggered by herdr's own [[build]] step)
cd packages/herdr && npm run build
```

Since WL-0MWKQ51G0006F3KV the root `npm run build` compiles `packages/herdr`
(`build:herdr` → the plugin's `build:only`, after `build:shared`), so a plugin
type error fails the build instead of shipping — the plugin can no longer merge
broken while the root build stays green. `tsc` also runs with
`noEmitOnError: true`, so a red tree leaves `dist/` untouched rather than
writing JS that loads and then crashes the pane.

`npm run build` runs `scripts/install-herdr.sh` via the root `postbuild` hook. The script:

- Links the plugin from the **main checkout** with `herdr plugin link <main-checkout>/packages/herdr/herdr-plugin.toml`. When the build runs inside a linked git worktree (as happens during `/skill:implement`), the main checkout is resolved via `git worktree list` so the global herdr plugin is never registered against a transient worktree path — a worktree-based link would dangle once the worktree is cleaned up and silently break `prefix+l` (WL-0MSRG481O007QVEA). `herdr plugin link` updates an existing link in place, so a stale link from an older build is corrected automatically.
- Inserts the `prefix+l` → `worklog-selection-list.open-worklog-tab` keybinding into your herdr config (`~/.config/herdr/config.toml`, or `$HERDR_CONFIG_PATH` when set) **only if** it is not already present — re-running the build never creates duplicate keybindings.
- Migrates a legacy `prefix+l` → `worklog-selection-list.open-worklist` (or intermediate `open-podcast-editor-tab`) binding in-place to the new action, so the Worklog tab name takes effect without a manual config edit. When the new binding is already present, any leftover legacy block is purged instead, so a stale duplicate `prefix+l` key cannot survive a partially-migrated config (WL-0MSRG4828007ITI4).
- Installs the plugin's npm dependencies (`npm ci`/`npm install` in `packages/herdr`) and then **links `@worklog/shared` to the live workspace package**: `install-herdr.sh` runs `packages/herdr/scripts/link-shared.mjs`, which replaces npm's packaged **copy** of `@worklog/shared` (a `file:` dependency) with a relative symlink to `packages/shared`. A packaged copy goes stale whenever `packages/shared` changes — the plugin would then import a missing export and herdr would close the pane on startup (WL-0MVAY631M004RZ3Q). With the symlink the plugin always reads current Shared code after a build. The plugin's own `postinstall` and `npm run build` (which now compiles `packages/shared` first) re-assert the same link, so a plain `npm install` or `npm run build` inside `packages/herdr` is safe too.
- Warns (without failing the build) when `herdr` is not on PATH or the config cannot be written, so `npm run build` succeeds in CI/offline environments.

Alternatively, `npm run install` (or `npm run install:plugin` for the herdr step alone) runs the same install script outside of a build context.

Manual install (fallback, if you prefer not to run the build):

```bash
# Link the plugin in Herdr
herdr plugin link packages/herdr/herdr-plugin.toml

# Add the keybinding to ~/.config/herdr/config.toml if not already present
# [[keys.command]]
# key = "prefix+l"
# command = "herdr plugin action invoke worklog-selection-list.open-worklog-tab"
# description = "Open the Worklog tab (Worklog work item selection pane)."
```

The plugin pane will then be available via the Herdr plugin system.

## Usage

### From the Herdr UI

1. Open the worklist pane:
   - Press `prefix+l` to open the Worklog tab (worklist pane in a new tab named `Worklog`)
   - Right-click in any pane → Plugins → Worklog Selection List → Open worklist
   - Or use the Herdr command palette: `herdr plugin action run worklog-selection-list open-worklist`

2. Navigate the list:
   - `↑`/`k` — Move up (wraps to last item when at top)
   - `↓`/`j` — Move down (wraps to first item when at bottom)
   - `PgUp` — Page up
   - `PgDn` — Page down
   - `g` — Go to first item
   - `G` — Go to last item (last visible item in expanded hierarchy)
   - `Enter` — View item details — always, including a parent item with children at any depth (never expands)
   - `Tab` — Toggle expand/collapse a parent item with children (at any depth) — the sole keyboard expand/collapse control; `▶`/`▼` is the mouse equivalent
   - `Escape` — Go back (from detail or filter mode); in a child list, return to the parent level at the previous scroll position. When inside a child list the footer shows a `[esc] back` hint (with `(N levels)` when nested deeper than one level).

3. Filter by stage, priority, recent dispatches, or future-dated items using chord shortcuts (or type `/wl <stage>` / `/wl --priority <priority>` / `/wl dispatches` / `/wl --future`):
   - Press `f`, `s`, then a stage key — Filter to a stage:
     - `f`, `s`, `i` — idea-stage items
     - `f`, `s`, `n` — intake_complete items
     - `f`, `s`, `p` — plan_complete items
     - `f`, `s`, `r` — in_review items
     - `f`, `s`, `s` (sprint) — Return to the default unfiltered browse list
   - Press `f`, `p`, then a priority key — Filter to a priority:
     - `f`, `p`, `l` — low priority items
     - `f`, `p`, `m` — medium priority items
     - `f`, `p`, `h` — high priority items
     - `f`, `p`, `c` — critical priority items
     - `f`, `p`, `s` — Clear the priority filter (return to the unfiltered browse list)
   - Press `f`, `d` — Show the downtime dispatches grouped into 4-hour time blocks (see [Recent dispatches view](#recent-dispatches-view))
   - Press `f`, `f` — Show only work items scheduled to start in the future (`startOn` ahead), each with its `[not started until <date>]` marker (equivalent to `/wl --future`); the default list hides them. Press `f f` again, `f s s`, or bare `/wl` to return to the default view (WL-0MX1T2Q3B008070E)
   - Stage, priority, dispatches, and future filters are **mutually exclusive**: applying one replaces whichever other axis was active (single filter slot, replace semantics). Sprint (`f s s`, `f p s`, or `/wl` with no arguments) clears **all** of them.
   - Type `/wl dispatches` directly to activate the dispatches view (equivalent to `f d`).
   - Type `/wl --future` directly to activate the future view (equivalent to `f f`).
   - `/wl <stage>` accepts the five CLI stage names (`idea`, `intake_complete`, `plan_complete`, `in_review`, `done`) plus the shorthand aliases `idea`, `intake`, `plan`, and `review`. The removed `progress` alias and the legacy `completed` value no longer apply a filter — they fail soft (no crash, no filter change) exactly like `/wl <bogus>`
   - `/wl --priority <priority>` accepts the canonical priority names `critical`, `high`, `medium`, `low`; unknown values fall back gracefully (no crash, no filter change)
   - `/wl` with no stage/priority argument returns to the default unfiltered browse list (also clearing an active future view)
   - Filtered views show every root item matching the filter's rule (see [Selection List Behaviour](#selection-list-behaviour))
   - Press `Escape` to cancel an incomplete chord

4. Workflow shortcuts (single-key):
   - Create chords (press `c` then a key):
     - Press `c`, `n` — Run the intake workflow to create a new work item
     - Press `c`, `q` — Quick-create a new work item (title, description, priority) in the background, with no issue-type gating
     - Press `c`, `c` — **Add a comment** to the selected work item. Opens the full-pane form showing the item's ID, title, status, stage, priority and assignee plus a short summary of its description; type the comment (multi-line via `Ctrl+Enter`) and press `Enter` to post it with `wl comment add … --author producer` in the background. An empty/whitespace-only comment is rejected with a message and the form stays open; `Esc` cancels without dispatching. See [Command input form](#command-input-form).
   - Press `d` — **Toggle downtime dispatch for the current pane** (per-pane only — sibling panes and other worklog roots are unaffected; the header shows `[Downtime Off]` while off and the live status when on. The disable persists across plugin restarts via a `.herdr-downtime-disabled` marker in the worklog root; press `d` again to return to following the global setting. The binding remains fully functional — only its inline footer advertisement was replaced (see Help screen below). See [Downtime worker](#downtime-worker-local-llm-idle-dispatch))
   - Press `?` — **Open the help screen**: a full-pane overlay listing every list-view shortcut (grouped by chord leader) plus an icon legend explaining every glyph rendered in a work-item row. `?`, `Esc` or `q` dismiss it back to the list with no state change. The help screen is display-only — it never dispatches commands, spawns panes, or mutates the worklog. The footer advertises it as `?: Help`. When `showHelpText` is `false` the footer hint and the `?` overlay are both hidden. See [Help screen](#help-screen).
   - Press `i` — Run the implement workflow on the selected item (intake_complete, plan_complete)
   - Press `n` — Run the intake workflow on the selected item (idea stage)
   - Press `p` — Run the plan workflow on the selected item (intake_complete stage)
   - Press `s` — Insert a search command
   - Press `S` (Shift+s) — **Ship It**: run the dev→main release. A pre-dialog guard first checks that no other live agent pane is working on a project work item; if one is, a blocked notice lists the offending panes and nothing is dispatched. Otherwise a typed-confirmation dialog anchored to the bottom of the list (the list stays visible above it) asks you to type `ship` (case-insensitive) and press Enter to dispatch `/skill:ship release`; Esc cancels. The release is a global command — no work item id is involved. `S` is distinct from lowercase `s` (Search). See [Ship It confirmation dialog](#ship-it-confirmation-dialog).

5. Review chords (press `r` then a key, then optionally a third key):
   - Press `r`, `p`, `r` — Toggle 'Needs Producer Review' flag (Producer Reject)
   - Press `r`, `p`, `a` — Approve the selected item with an "LGTM" comment (Producer Approve)
   - Press `r`, `i` — Walk through outstanding interview questions on the selected item (`wl interview`); the new pane is **focused** so you can answer immediately (see **Focused shortcuts via `focus: true`** below)

6. Priority update chords (press `u` then `p` then a priority key):
   - Press `u`, `p`, `l` — Set priority to low
   - Press `u`, `p`, `m` — Set priority to medium
   - Press `u`, `p`, `h` — Set priority to high
   - Press `u`, `p`, `c` — Set priority to critical

7. Other update chords (press `u` then a key):
   - Press `u`, `s` — Insert an update stage/status template
   - Press `u`, `t` — Insert an update title template

8. Close/delete chords (press `x` then a key):
   - Press `x`, `c` — Close the selected item
   - Press `x`, `d` — Delete the selected item

9. Audit chords (in_review stage only, press `a` then a key):
   - Press `a`, `a` — Run automatic audit on the selected item
   - Press `a`, `y` — Approve the selected item (mark ready to close)
   - Press `a`, `r` — Reject the selected item (mark not ready to close): reset to
     `open`/`plan_complete`, cleared review flag, and **priority forced to `critical`**
     so the rejected item stays visible at the top of the selection list for rework
     (WL-0MX95BX7J002XPQS)

   The `a` leader is reserved for the audit command family (`a a` / `a y` / `a r`).

10. Assignee chords (owner axis — press `o` then a key):
   - Press `o`, `p` — Set the selected item's assignee to `producer` (a **persistent
     scheduling hold** that the downtime dispatcher respects and never clears on its
     own)
   - Press `o`, `a` — Set the selected item's assignee to `agent` (a **session claim**
     tagging ownership without a full worklog session; released at session end)
   - Press `o`, `n` — **Clear** the selected item's assignee (`wl update <id>
     --assignee ""`), making it dispatchable again without hand-editing via the CLI

   All three run in the background (`open_pane: false`) and the worklist refreshes
   when the update completes, mirroring `c q` quick create. The leader key is `o`
   (owner), keeping `a` reserved for audit. **Hold semantics:** a non-empty assignee is
   a scheduling hold — `producer` is the persistent hold, `agent` is a session claim,
   and an empty assignee is dispatchable. A downtime dispatcher claim (`Audit
   (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`, `Risk-effort (D)`, or the
   legacy `dispatcher`) is an agent claim, **not** a hold: the item stays
   dispatchable and is never reported as held (see [Assignee scheduling-hold
   surface](#assignee-scheduling-hold-surface)).

   A dispatcher chord (`o d`) is **deferred**: the dispatcher claim family
   (`Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`, `Risk-effort (D)`)
   is written only by the downtime dispatcher, and `(D)` records *who set the
   claim* — a hand-pressed chord writing a family value would forge an
   auto-dispatch claim, so no dispatcher chord ships; `o p` / `o a` / `o n`
   cover the hold semantics (`isDispatcherAssignee`, WL-0MW51OB1Y0073TLG /
   WL-0MXL32NYG009SOTL).

11. Quit:
   - Press `q` to close the worklist pane

### Recent dispatches view

Press `f` then `d` (or type `/wl dispatches`) to switch the list into a
**recent dispatches** view. This view restores visibility of work the
downtime worker auto-dispatched after it completed, since those panes are
auto-closed and their items then disappear from the active worklist
(WL-0MUGLL9SS002E1D2).

Semantics:

- **Source of truth is the local log only** — rows are projected from
  `<worklog-root>/.worklog/downtime-dispatches.log`, not from `wl list`.
  The id and title come from the log entry itself, so an item that has
  since been **closed or deleted** still appears. The view never mutates the
  log or any work item; it is display-only and spawns no `wl` processes
  beyond the existing refresh (and the detail fetch below).
- **4-hour time blocks, newest first** — rows are deduplicated by work item id
  (one row per id), then grouped into 4-hour **UTC** time blocks by each item's
  most recent log timestamp (e.g. `00:00–04:00`, `04:00–08:00`, …,
  `20:00–24:00`). Each block renders a heading (`29 Sep 2026, 00:00–04:00`)
  through the existing group-heading path; blocks are ordered **newest first**
  (the most recent activity at the top) while items inside a block stay
  **newest-first**. There is no result cap —
  every item still retained in the log is shown. A row whose timestamp is
  missing or unparseable is collected into a trailing **`Unknown time`** block.
  The log itself is bounded to the most recent 100 entries
  (`DOWNTIME_LOG_MAX_ENTRIES`), which is the effective upper bound on rows.
- **Kind and outcome annotations** — where the log carries them, each row
  also shows the dispatch `kind` (`plan`/`intake`/`audit`/`risk-effort`/
  `implement`) and the latest pane-close **outcome** (e.g.
  `closed-as-plan-complete`, `audit-passed`, `requires-attention`).
- **Rendered from the live item** — the log decides which items appear and
  their order, but when the item still exists in `wl` the row is rendered from
  that live work item (the same data source the other views use), so every
  icon — status, stage, audit verdict, producer-review flag and priority — is
  identical to every other view (WL-0MUGLL9SS002E1D2). Only an item that is no
  longer in `wl` (closed/deleted) falls back to log-derived metadata: it
  renders the dispatch marker's stage icon and shows `—` for fields the log
  does not carry.
- **Selectable** — pressing Enter on a row opens the detail view. The plugin
  makes a best-effort `wl show <id>` fetch so a still-existing item shows
  fresh metadata; a closed/deleted item gracefully falls back to the
  log-derived metadata rather than showing a blank item.
- **Fail-safe empty state** — a missing, unreadable, empty, or malformed log
  yields an empty list (header shows `0 item(s)`) with no crash and no error
  banner. The view participates in the normal auto-refresh cadence, so a
  newly appended log entry appears on the next refresh.
- **Single filter slot** — activating the dispatches view clears any active
  stage/priority filter, and activating a stage/priority filter (or sprint /
  bare `/wl`) clears the dispatches view. The header shows
  `(filtered: dispatches)` and the actual row count.

This view is **per-worklog-root**; machine-wide cross-project aggregation is
out of scope here and tracked separately (WL-0MTJQOZ0K007KD40).

### Green-circle icon (work-item pane open)

The row's green-circle icon (the second icon of the icon prefix) shows whether a **work-item pane is open in the current workspace** — the producer's rule (WL-0MV1BWETT005GSUJ):

| Icon | Meaning |
|------|---------|
| 🟢 | A pane in this workspace has the work-item ID in its title (the item is being worked on) |
| *(none)* | No such pane is open in this workspace |

The icon is pane-existence, not a live agent status: a freshly-spawned or `unknown`-status pane, and even a `done` agent whose pane is still open, show the green circle; the moment the pane closes (or is moved to another workspace) the icon disappears. It is driven by the same `herdr pane list --workspace <id>` pane-title lookup as the in-progress marker (`markItemsActiveByPane` in `packages/herdr/src/hydrator.ts`; see `docs/dev/herdr-hydrator.md`) and is refreshed on the initial load, every refresh, the 30 s hydrator cadence, focus-resume, and pane lifecycle events. The icon occupies a fixed-width slot, so the remaining icons and the item-ID column stay perfectly aligned whether or not a row has a pane. Fail-open: if the pane lookup is unavailable the list renders without green circles rather than failing.

The shared event-driven agent-status tracker (`AgentTracker`, `.worklog/agent-panes.json`) is still used for record-keeping (hover tooltip, dispatch bookkeeping), but it no longer drives the row icon (a pane absent from `herdr agent list` used to be pruned and lose its icon permanently, and a `done` status used to clear the icon while the pane stayed open — both violated the pane-existence rule).

**Event-driven refresh (herdr ≥ 0.7.5, WL-0MSHB7DHO004RHBJ)** — `pane_agent_status_changed`, `pane_agent_detected`, `pane_closed` and `pane_exited` events re-run the pane-title lookup immediately (no 30 s wait), so opening or closing a work-item pane updates the green circle promptly.

**Hover tooltip (WL-0MT9XRZDK006GMUH)** — hovering the mouse over a row with a recorded work-item pane association shows a tooltip in the footer area above the metadata panel, replacing the footer hints while visible:

| Field | Source |
|-------|--------|
| ID | `workItem.id` |
| Title | `workItem.title`, prefixed `[<assignee>] ` when the item has an assignee (WL-0MVTPEB3A0091RDH) |
| Command | recorded command dispatched to the pane (e.g. `/skill:implement WL-123`; omitted when none was recorded) |
| Priority | `workItem.priority` |
| Type | `workItem.issueType` |
| Risk | `workItem.risk` |
| Effort | `workItem.effort` |
| Start Time | `AgentPaneEntry.recordedAt` (ISO timestamp, rendered `DD/MM/YY HH:MM`) |

Pressing `Esc` dismisses the tooltip until the mouse leaves and re-enters the list rows. Rows without an attached agent never show the tooltip. The tooltip is driven by **button-less** mouse motion only (`button & 3 = 3`); left-button-held motion is consumed by drag-to-scroll (WL-0MSI72S0Y0060BRK), so a drag never pops a tooltip and the tooltip never interferes with dragging.
### From the command line

```bash
# Direct invocation (opens in a new tab)
herdr plugin action run worklog-selection-list open-worklist

# Open the Worklog tab (worklist pane renamed to "Worklog")
herdr plugin action run worklog-selection-list open-worklog-tab
```

### Worklog tab

`herdr plugin pane open` has no tab-title option, so a worklist pane opened in a tab gets a generated numeric label. The `open-worklog-tab` action (bound to `prefix+l`) fixes that: it opens the worklist pane in a new tab exactly like `open-worklist` (same flags and working-directory resolution) and then renames the created tab to **`Worklog`** via `herdr tab rename`, so the worklog pane is instantly recognisable among several open tabs. Each press opens a new tab — there is deliberately no focus-if-open toggle.

The underlying script (`scripts/open-worklog-tab.sh`) fails fast with a clear error and non-zero exit when the herdr CLI is unavailable, the pane open fails, or the created `tab_id` cannot be parsed — a missing rename is never silently skipped. The tab label can be overridden with the `TAB_LABEL` environment variable.

### Configuration

The plugin respects the following environment variables:

- `WL_COUNT` — Number of work items to fetch (default: 20, now superseded by `browseItemCount` in settings)
- `HERDR_SOCKET_PATH` — Path to the herdr Unix socket used by the event subscription (default `~/.config/herdr/herdr.sock`). When unset/unreachable the plugin falls back to polling.
- `HERDR_COORDINATION_DIR` — Machine coordination directory override (default `~/.herdr/downtime`); the host dispatch-budget ledger and its `budget.json` live here.
- `HERDR_HOST_MAX_<KIND>` — Per-kind machine-wide dispatch caps, overriding `~/.herdr/downtime/budget.json`. One key per dispatch kind: `HERDR_HOST_MAX_IMPLEMENT`, `HERDR_HOST_MAX_AUDIT`, `HERDR_HOST_MAX_PLAN`, `HERDR_HOST_MAX_INTAKE`, `HERDR_HOST_MAX_RISK_EFFORT`. Values clamp to `0`–`32`; `0` disables that kind host-wide (a per-kind kill switch). Unset/empty/invalid values keep the file/default figure (defaults: implement `2`, audit `1`; every other kind is uncapped unless configured). `HERDR_HOST_MAX_IMPLEMENT` governs the implement tier; **`audit` / `HERDR_HOST_MAX_AUDIT` are implement-tier-only for audit admission** — the audit budget is owned by the proxy (below), and `audit` is only the one-release legacy cap and the local observability figure. See *Host-wide dispatch budget* under the downtime worker.
- `HERDR_AUDIT_LOCAL_BUDGET` — **one-release** escape hatch (`=1`) restoring the pre-proxy audit decision (`budget.json` `maxAudit` + the local ledger, never consulting the proxy). It is removed in the release after the proxy side (`LP-0MW95FYMH006XYNK`) ships. Unset → the proxy-owned audit budget is authoritative. The proxy URL is `downtimeProxyUrl` in `~/.config/herdr/worklog-plugin.json` (default `http://192.168.0.199:8000`), the same URL the status poller and reserve client use.
- `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` — Grace window for leaked-slot detection (default `600000` = 10 minutes). How long a "proxy reports a live audit while the local ledger has 0" disagreement must persist before it is recorded as leaked-slot evidence on the `audit-budget-divergence` entry and one bounded self-heal may release the SAME still-served stale lease. A positive millisecond value wins; absent/blank/invalid keeps the default. A recovery budget only — the proxy stays authoritative, so it never admits a dispatch or releases a genuinely live lease.
- **Budget relief while a pane waits for a model** (WL-0MWTAD9NV000IVK5) — while a capped kind has a pane parked in a machine-wide model cooldown (`~/.herdr/downtime/model-cooldowns.json`), admission raises that kind's cap to **exactly 2x** the configured cap; the blocked panes stay counted (total live cap), relief is per kind, and it ends the moment the last matching cooldown expires or is cleared. The multiplier is a fixed constant. `downtimeBudgetReliefEnabled` (default `true`) in `~/.config/herdr/worklog-plugin.json` is the relay kill switch, and an unreadable/corrupt cooldown file grants no relief (fail closed). Audit relief is scoped to `HERDR_AUDIT_LOCAL_BUDGET=1`; the proxy lease remains authoritative. The worklist counter shows `n/effectiveCap` while relief is active. See [docs/dev/downtime-dispatcher.md → Budget relief](../../docs/dev/downtime-dispatcher.md#host-budget-relief-while-a-pane-waits-for-a-model-wl-0mwtad9nv000ivk5).

#### Plugin Settings (config file)

Settings are persisted in `~/.config/herdr/worklog-plugin.json`. Key settings include:

- `autoRefresh` — Enable periodic auto-refresh of the work item list (default: `true`). Refresh ticks are **DB-change gated**: when the worklog DB has not changed since the last cycle, an auto-refresh tick spawns zero `wl` processes (no `wl next`, no `wl list`, no children fetches, no action-count fetch). The gate uses the wl CLI's monotonic per-worklog-dir state counter (`~/.cache/wl/state/<sha256>.json`) as a cheap cross-process signal; a read error fails **open** (the cycle runs). Manual `Ctrl+r` always runs (WL-0MSJ1OLTL009N4IQ).
- `refreshIntervalMs` — Interval in ms between auto-refreshes (default: `30000`). Refresh cycles are single-flight with a **trailing refresh**: a tick/request that fires while a refresh is still awaiting its `wl` calls sets a pending flag and coalesces to a single trailing cycle that runs after the current cycle completes — without unbounded queuing (at-most-one trailing per in-flight cycle). This guarantees that a background command's `onExit` refresh is never silently dropped when it overlaps another fetch, so Herb-selection style chords such as `u p c` always land after one dispatch (WL-0MSBVYBMD004007C, WL-0MTIB7JAN004MQ8N). Each refresh is **atomic with respect to expanded state**: children of expanded parents are re-fetched in parallel with the top-level list and applied in one synchronous swap, so an expanded hierarchy never momentarily collapses mid-refresh (WL-0MSBVBNGH002RDP5).

  **One consolidated read per refresh** — a default-view refresh tick issues a
  single `wl worklist --json` (WL-0MVI0IW8V007DFM6): the browse feed and the
  four mandatory subsets (critical, review queue, in-progress roots, blocked
  roots) arrive in one payload from one DB open, the review-queue banner state
  derives from the same read, and one read-cache entry serves every pane. The
  per-subset `wl list`/`wl next` spawns remain only as a fail-open fallback when
  the command is unavailable. Measured 5 → 1 spawn per refresh: see
  `docs/dev/herdr-event-driven-refresh.md` § "Cold-refresh cost".
  **Bounded wl spawns** — every `wl` spawn in the refresh/sync fetch path (`wl next`, `wl list`, `wl show`, `wl sync`, …) runs with a bounded `DEFAULT_WL_TIMEOUT_MS` (60s, matching the auto-sync spawn safety timeout) unless the caller supplies an override (e.g. the claim path's 3s `CLAIM_TIMEOUT_MS`). A hung `wl` child is killed after the bound, the refresh fails with a `Refresh failed` toast, the single-flight guard is cleared in `finally`, and the next tick retries — a hung spawn never wedges `refreshInFlight` permanently (WL-0MSJNJXX2001NMHS). The `checkWlAvailable` startup probe (`wl --version`) is bounded the same way so a hung probe cannot block TUI startup.
- `autoSync` — Enable periodic background `wl sync` before auto-refreshes (default: `true`). Background syncs use a single-flight in-process guard and pass `wl sync --if-idle`, so overlapping syncs (from this pane or other panes/TUI instances) are skipped instead of piling up — preventing wl sync lock storms (WL-0MSAB7ZUC004SK7E).
- `syncIntervalMs` — Interval in ms between background `wl sync` calls (default: `60000`, minimum: `60000`; set to `0` to disable auto-sync)
- `maxSyncStalenessMs` — Maximum acceptable staleness (ms) of the last successful `wl sync` before a sync is forced even when the DB hasn't changed locally (default: `60000`, range `1000`–`300000`). Sync ticks are DB-change gated: when the DB is unchanged **and** the last sync (heartbeat marker) is fresher than this cap, the `wl sync` (and its follow-up refresh) is skipped — spawning zero `wl` processes. When the DB changed, or the last sync is older than the cap, the sync runs as before (still subject to the heartbeat / single-flight / `--if-idle` guards). Manual `S` always runs (WL-0MSJ1OLTL009N4IQ).
- `browseItemCount` — Max number of non-mandatory items to show in the list (default: `20`, range `1`–`50`; critical and completed/in_review items are always shown regardless)
- `showHelpText` — Show the shortcut hint line at the bottom of the list (default: `true`). When `false`, **all** shortcut hint lines are hidden — including the chord-in-progress footer (`chord: <keys> _ <hints>`) — consistent with the pi browse widget (WL-0MSGJDSMJ004128E). Chord key *handling* still works while hints are hidden; only rendering is affected. Changes apply on the next render without a plugin restart
- `showIcons` — Toggle icons in the list and metadata (default: `true`); changes apply on the next render without a plugin restart. When disabled, list rows use text fallbacks (`[OPEN]`, `[IDEA]`, …) and metadata values fall back to plain text (no emoji)

### Hydrator (self-healing `in_progress` claims, WL-0MSOJLZD9004P8PI)

**Self-heals the work queue.** Work items claimed as `in_progress` are
correctly excluded from downtime dispatch (single-flight — an active claim
owns them), but a claim with no matching pane (pane closed, session died,
claim abandoned) lingers at the top of the queue and is never re-selected.
The hydrator detects those claims and releases them:

- **Cadence** — every 30 s (scheduler task `hydrate`, single-flight +
  watchdog `HYDRATOR_RUN_TIMEOUT_MS`); the check also runs **immediately**
  when the worklog tab regains focus (same runner as the tick).
- **Signal — two independent busy signals, pane first** — fetch `wl list
  --status in-progress`, fetch `herdr pane list --workspace <id>`, and match
  each item against a pane in the **current workspace** whose **title
  contains** the work-item ID (primary signal, producer rule
  WL-0MV1BWETT005GSUJ). Items with **no** pane match are then checked for a
  **live claim holder**: their per-child lock `<worklog>/locks/child-<id>.lock`
  is currently `flock`ed (or its recorded pid is alive and not recycled). A
  driven `pi -p` session is headless and can never own a pane, so this second,
  mechanically verifiable signal is what keeps its claim alive
  (WL-0MVWDAZL10025P8J / WL-0MVWDB3IG004NRIU). Only when **both** signals are
  negative is the claim stale. The probe is local `fs`/`flock` only — one
  batched lock-directory read per cycle, no per-item `wl`/`herdr` spawn — and
  its heldness comes from the kernel `flock`, never from file existence or
  `started_at` age (lock files persist after release).
- **Pane-title ID survival (F0)** — matching is keyed on the work-item ID, so
  the ID must survive wherever it appears. Every pane spawned for an item
  gets a title ending in ` - WL-<id>` (manual, shell, and downtime builders in
  `pane-title.ts`), and the 60-char truncation always preserves that trailing
  suffix (`truncatePaneTitlePreservingSuffix` — the pane-title amendment
  WL-0MTF5WNRB009RHRU), so the ID stays visible in every pane title and the
  pane-title match is reliable.
- **Release semantics** — `in_review` items → `completed`; items with an
  active outbound dependency blocker → `blocked`; otherwise → `open` at the
  claimed stage (folded-in no-activity/claim-age timeout, WL-0MTTSWE0G008M1VA;
  a no-pane claim is released regardless of activity age). Stage is repaired
  to a status-compatible value when needed. The live-claim-holder check is
  evaluated **after** the `in_review` and `blocked` branches, so a held claim
  only suppresses the `open` release and never overrides those two.
- **Release trail** (WL-0MVWDB7F2003SORI) — a release also clears the
  scheduling hold (`--assignee ""`, CAS-guarded with `--if-assignee
  <observed holder>`) and writes a `herdr-hydrator` audit comment naming the
  deciding signal and the previous holder (e.g. `released because no pane and
  claim holder dead; previous assignee: implement`). A released item is
  therefore immediately dispatchable again and the release is explicable from
  the item alone.
- **Safety** — the cycle is fail-open: an unavailable/unparseable
  `wl`/`herdr` call aborts WITHOUT demoting; an item with a matching pane is
  never touched; a hidden tab spawns zero processes. The claim-holder probe
  joins that rule: an unreadable lock directory, a corrupt lock file, an
  unexpected `fs`/`flock` error, a probe step timeout or a missing verdict
  each **suppress** demotion with a named reason. The asymmetry is
  deliberate — ambiguity never releases, proven death does. The recorded-pid
  fallback is guarded against pid reuse (trusted only when `started_at` is not
  earlier than the process start time).
- **Non-goals** — no wall-clock TTL, no heartbeat, no new protocol, no change
  to dispatch / the selection marker / the drive orchestrator /
  `implement.py`; orphaned-lock cleanup and hydrator log rotation are separate
  items.
- **Selection-list marker** (WL-0MV1BWETT005GSUJ) — the same pane-title lookup
  drives the selection list's in-progress marker: an item with a matching pane
  is rendered `in-progress` (marker + `<Band> Group N` placement) even when its
  worklog status is still `open`, and loses the marker when the pane closes.
  Terminal `in_review`/`completed` items keep their own review marker. Because
  opening/closing a work-item pane does not touch the worklog DB (so the
  DB-change-gated refresh tick cannot update the marker for it), the marker is
  applied on the initial load and every full refresh, and re-applied by the
  dedicated `active-pane-marker` scheduler task on the hydrator cadence
  (`HYDRATOR_INTERVAL_MS`) and on focus-resume. That task spawns only
  `herdr pane list` (never `wl`), preserving the zero-`wl`-when-idle guarantee;
  the helper is idempotent, so a closed pane clears the marker.

See [`docs/dev/herdr-hydrator.md`](../../docs/dev/herdr-hydrator.md) for the
design and test map.

### Downtime worker (local-LLM idle dispatch)

**Cross-host slot fairness (WL-0MWNYIL3Y0093GY0):** the machine-scoped
coordination dir, leader election and dispatch-budget ledger are deliberately
**single-machine**, but the proxy's **local GPU slots are shared** by every
ContextHub host that dispatches. General local-slot admission is **session-keyed
and carries no host identity**, so a host's share grows with the number of
panes/instances it runs — a machine running several dispatchers can take a
disproportionate share while a machine running one starves, even with the GPU
frequently idle. The **invariant** is that a host's share must not scale with
its instance count (with `N` hosts holding demand each is bounded by
`ceil(1/N)`), and it must stay **work-conserving** (a host with no work gets no
reservation). Measurement, root cause and the recommended proxy-side fix
(`LP-0MX3LRE4I0097UJY`, with no-proxy-change interim `WL-0MX3LR4LS004ZBMY`) are
in
[`docs/dev/cross-host-slot-fairness.md`](../../docs/dev/cross-host-slot-fairness.md);
the off-log measurement helper is
`scripts/cross-host-slot-fairness-report.ts` (never imported by the dispatcher).

**Module layout:** the downtime worker is decomposed into a thin re-export
barrel (`packages/herdr/src/downtime-worker.ts`, the public surface every
consumer imports) over single-responsibility sibling modules
(`downtime-worker.dispatch*.ts`, `.orchestrator*.ts`, `.coordination*.ts`,
`.gates.ts`, `.pane.ts`, `.idle.ts`, `.poller.ts`, `.selection.ts`,
`.parsers.ts`, `.constants.ts`, `.types.ts`, `.clamps.ts`, `.prompts.ts`); the
full module → responsibility → key-exports table is in the
[downtime dispatcher module layout](../../docs/dev/downtime-dispatcher.md#module-layout)
(parent WL-0MVF3F9A7000HKP7).

**Dispatcher diagnostics (TUI vs CLI, WL-0MX7YMCBH002L1LQ):** every
modern dispatcher diagnostic is emitted through an injectable
`DispatcherDiagnosticSink` (`downtime-worker.diagnostic-sink.ts`) rather than
writing straight to `process.stderr`. The default sink keeps the historical
`[worklog-plugin] …\n` stderr output, so **CLI/standalone** entrypoints are
unchanged. The **interactive worklist** (`index.ts main()`) injects a
TUI-owned sink that appends to a **bounded** `.worklog/downtime-console.log`
(512 KiB soft cap, rotated in place; fail-closed) so stray dispatcher lines
never contaminate the pane's terminal while it is hidden. The decision/dispatch
logs remain the record of record. On hidden → visible focus regain the worklist
repaints the last-known frame **synchronously** before the async refresh, so a
clean list appears immediately. See
[Dispatcher diagnostics](../../docs/dev/downtime-dispatcher.md#dispatcher-diagnostics-tui-vs-cli-wl-0mx7ymcbh002l1lq).

**Leader-election + shared coordination list (parent WL-0MST3OJ8S0001ROL):**
since the refactor, ONE elected leader handles all llama-proxy polling and
dispatches; the other herdr instances coordinate instead of polling:

- **Leader election** — single machine-wide election at
  `~/.herdr/downtime/downtime-leader.lock` (or `HERDR_COORDINATION_DIR`
  override, WL-0MTF0KLO10043YAN — one lock + lease machine-wide,
  `O_CREAT|O_EXCL`). The leader holds a **5-minute lease**
  (`downtime-leader-lease.json` in the same machine dir), refreshed on
  every proxy-poll cycle; if the lease expires another instance takes
  over within the TTL. Per-worklog lock/lease files are retired (F6
  migration — stale files orphaned, ignored).
- **Shared coordination file** — machine-wide
  `~/.herdr/downtime/downtime-coordination.json` (or
  `HERDR_COORDINATION_DIR`): entries **do not expire by age**; every instance checks in on startup — **leaders every ~4 minutes** (`DEFAULT_LEADER_CHECK_IN_MS`, renewing the 5-min lease inside its TTL) and **followers every 5 minutes** (`DEFAULT_COORDINATION_CHECK_IN_MS`, WL-0MTMPSCL8000O45H) — offering its most-important item as
  `{instanceId, workItemId, worklogRoot/directory, assignedAt, lastUpdated}`
  (`worklogRoot` lets the single leader dispatch across roots — F4). When the leader dispatches an entry and removes it, the owning instance **re-offers immediately on its next tick** (coordination-file observation — no extra poll). Re-offer also refreshes leadership every tick from the lease file.
  **Schema v2 (tier-aware offers, parent WL-0MWDDHQON0015T3P):** the offer
  payload is a bounded `offers` array — at most one nominee per dispatch
  bucket (`implement` / `audit` / `prep`, where `prep` unions the classifier's
  `plan`/`intake`/`risk-effort`), at most three total, duplicate
  `(kind, workItemId)` pairs collapsed. `workItemId` mirrors the FIRST offer so
  an old leader reads one offer and ignores the rest. **Migration:** a v1 file
  (single `workItemId`, no `offers`) is read as a one-offer entry (kind derived
  by the classifier) and rewritten as v2 on the next check-in — no v1 file is
  dropped by the upgrade.
  **Capability advertisement (WL-0MWJE9MIR005SBQK):** an entry may also carry
  an additive `capabilities` array (a modern pane advertises `["audit-lease"]`).
  The field is optional and ignored by old readers; the leader uses it
  **fail-closed** — an audit offer from a peer that does not advertise
  `audit-lease` is refused as a neutral hold (the offer is kept, no strike, no
  `no-candidate` cooldown; the tick reports `lease-capability-absent`), because
  such a pane predates the audit-lease wiring and would fall back to the
  availability-only race. Its implement/prep offers still dispatch. See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#audit-lease-acquisition-and-release-discipline).
  **Per-project implement/audit offer spreading (WL-0MXBZ1O7K001WI0X):** a
  project that already has a **live** implement or audit dispatch — a
  host-dispatch ledger entry rooted at the project whose pane is live
  (non-terminal, non-finished) and fresh — offers **only its `prep` bucket**
  when an offerable plan/intake item exists, so the machine's shared
  implement/audit budget is not monopolised by one active project. When the
  project has **no** offerable plan/intake work it still offers implement/
  audit (the shared budget is never left idle); plan/intake offers are never
  suppressed; an unreadable ledger or an unavailable pane read fails open to
  the previous behaviour. Suppressed candidates are recorded with the stable
  `active-implement-or-audit-in-project` token. See
  [docs/dev/downtime-dispatcher.md → Per-project implement/audit offer spreading](../../docs/dev/downtime-dispatcher.md#per-project-implementaudit-offer-spreading-wl-0mxbz1o7k001wi0x).
- **Leader dispatch** — only the leader polls the proxy; once idle for the
  threshold it walks the single canonical candidate universe, in the one order
  stated in
  [*Which cross-root mechanism applies when*](../../docs/dev/downtime-dispatcher.md#which-cross-root-mechanism-applies-when-offers-passive-instances-or-downtimeworklogroots)
  (a due scheduled prompt dispatches immediately on its own cadence —
  WL-0MSS1Q5ER007QDKX, see *Scheduled prompts*). The offer rung reads the
  machine-wide offer list and orders the **whole admissible candidate set** by
  **least-recently-dispatched root**
  (`orderRootsLeastRecentlyServed`/`orderCoordinationEntriesForDispatch` — a
  pure read that writes nothing; unknown roots first, then oldest dispatch,
  ties alphabetical), iterating the **offers inside each entry** (each entry
  advertises up to one nominee per bucket — see *Shared coordination file*
  above). Every offer is
  re-validated **at dispatch time**
  (`fetchItem` → `classifyItemForDispatch`/stage+status as the sole gate;
  no wall-clock prune — WL-0MTMPIQBE001J41P) and the same sequential
  safety filters (producer-review gate, code-freeze split-by-skill,
  free-slot minimums) are applied **per offer**, unchanged. The cross-root **tier priority** is **retired**
  (WL-0MTK1ILM2009QYB2 — a second ranking on the dispatch path); the root-level
  round-robin cursor is LIVE — the candidate set is ordered by
  least-recently-*dispatched* root (pure read) and only a CONSUMED offer charges
  its root via `advanceRoundRobinCursor`, never at selection
  (WL-0MWFIZ8H5005FVNN). While **a peer root has an admissible offer and
  surplus capacity exists** (any free-slot count — since WL-0MXPE6KG6009F689
  the bound is never disabled by a single free slot), a root that has already
  dispatched **twice in succession** is deferred behind its peers
  (`deferRunLengthCeilingRoot`, `RUN_LENGTH_CEILING = 2`, machine
  run-ledger-sourced and fail-open) — an ordering rule only, never a gate; when
  the ceiling root is the only admissible root it still dispatches and the
  decision row carries the `fairness-run-exceeded` token. A
  selected-but-held root is never charged. The run length is read from the
  **machine-scoped run ledger** (`~/.herdr/downtime/downtime-run-by-root.json`),
  not the leader's own decision log, so a leadership hand-off between roots
  cannot reset a live run to `1` (WL-0MWT3Z9M9002Z9BF). The v2 bucket
  offers are a scoped reversal of that item's single-offer *contract* (what is
  offered, and how the leader walks it), never of that retirement —
  `COORDINATION_TIER_ORDER` stays retired and the classifier remains the single
  gate verdict. Dispatch
  is gated by a single machine-wide slot budget (F5 — one snapshot,
  per-tier minimums audit 2 / single-pane 1). A **stale** offer
  (closed/`in_progress`/`done`, audit-now-fresh, `needsProducerReview ===
  true`, above-caps, or otherwise not currently dispatchable) is **removed
  eagerly without pane or dispatched marker**, and dispatch continues to
  the next offer. Among one entry's admissible offers the leader dispatches
  in a **drain-aware tie-break** (`audit` while that root's review queue is
  at/over `browseItemCount` → `prep` → `implement`); a fixed implement-first
  ladder is deliberately **not** used. A successful dispatch removes **only
  that offer** (`removeOffer`) — the entry keeps its remaining nominees and
  `lastUpdated`, so the next tick can dispatch the next tier without a new
  check-in — and an entry whose last offer is dispatched is removed exactly as
  before. If no offer is dispatchable, the leader continues down the
  canonical candidate universe (link above): it **sweeps the registered worklog
  roots** (`downtimeWorklogRoots`) in round-robin order —
  extra roots with no running instance, read through the same canonical
  ranking and the same sequential safety gates (see *Registered-root
  discovery* below and the
  [dispatcher doc's sweep section](../../docs/dev/downtime-dispatcher.md#registered-root-discovery--sweeping-roots-with-no-running-instance-parent-wl-0mvr8gdj3008wy3y-option-o1))
  — and the own-backlog fallback (a
  bounded window extension of the same ranking beyond the sprint view, own
  root only — see the *Own-backlog fallback & leadership hand-off* paragraph
  below, WL-0MUU4XFU90008E24; a successful own-backlog dispatch voluntarily
  steps down via `releaseLeadership()` so another instance can take over).
  The overall composition order is owned once by the
  [cross-root mechanism section](../../docs/dev/downtime-dispatcher.md#which-cross-root-mechanism-applies-when-offers-passive-instances-or-downtimeworklogroots).
  The dispatched entry is
  **removed**; its owner re-offers its next Herdr head at the next
  check-in. There is **no TTL-based pruning**. **Cost (parent AC10):** the
  per-offer re-validation adds **one `fetchItem` per offered item per tick** —
  up to **3× the pre-v2 single-offer cost**. Measured at 7 instances
  (`npm run benchmark:leader-tick-cost`): 21 fetches, ≈ 4.0–5.8 s tick with a
  190–275 ms `wl show` median, ≈ 4–5 ms logic only — the 10 s poll-interval
  floor is reached only at ≈ 476 ms per fetch, so there is ≈ 4–6 s headroom and
  no bucket/order revision is needed at that fleet size. **Every per-entry `wl`
  invocation — the dispatch-time
  `fetchItem`/audit-enrichment lookups, the CAS claim (`wl update`) and the
  `wl comment add` trail — resolves against the OFFER's own `worklogRoot`
  via stateless per-call `--worklog-dir` (`buildWlArgsForRoot`,
  WL-0MTQ14W7L003II5A), never the leader pane's ambient root: a foreign
  offer (AH-/CG-/…) is claimed, commented and dispatched in its OWN
  project's database. The pre-fix wrong-root resolution fired `wl show` at
  the leader's database ("Work item not found" → 3 strikes → 60-minute
  pause with idle slots unused).
- **Non-leaders** — skip proxy polling and dispatch entirely; they only
  refresh their lease check (a cheap local file read) and their
  coordination entry.
- **Fail-safe** — a missing/unreadable coordination file or a failed
  election degrades to the pre-refactor behavior for that instance (no
  dispatch from it); the existing dispatched-marker exclusion and CAS
  claim guards are preserved unchanged.
- **Pane placement (WL-0MUR5FUWD00024XN)** — automated downtime panes
  spawn in the **owning project's herdr workspace** inside a **tab labelled
  with the exact work-item id**: `resolveProjectWorkspace` finds the `Work
  Items` plugin pane whose logical root (`HERDR_RESOLVED_CWD`) equals the
  item's worklog root, `getItemTabAnchor` ensures/reuses the item-ID tab, and
  the pane is split from that tab's root pane (`send-to-pi.sh --anchor
  <itemTabRootPaneId>`). The machine-wide `Dispatcher` workspace is the
  **fallback only**: when no project plugin pane resolves for the item's root,
  the pane anchors to a **per-prefix tab** (`WL` for ContextHub items,
  `TCE`/`CG` for Tableau Card Engine items, …), created on first use and
  reused thereafter (persisted map
  `~/.herdr/downtime/downtime-dispatch-tab-anchors.json`, shape
  `{ workspaceId, byPrefix: { "<PREFIX>": { tabId, paneId } } }`; tab
  provisioning runs under the coordination lock with a double-check, and a
  dead persisted pane is re-provisioned); when neither yields an anchor the
  retained single `Dispatcher` anchor is used
  (`~/.herdr/downtime/downtime-dispatch-anchor.json`). Resolution is
  fail-closed (never another project's tab, never the leader's pane): a
  null/failed resolution reports `anchor-unavailable` (no dispatch this
  cycle) and rolls the CAS claim back. **Placement is resolved late**
  (WL-0MW5JE0SZ0057K30): after the CAS claim, the reservation gate and the
  host-budget admission, immediately before the marker write — provisioning
  the item tab any earlier left an orphaned empty pane whenever a gate
  refused the tick. Once a tab does exist, every remaining pre-spawn abort
  (marker-write failure, spawn failure) closes its placeholder root pane
  fail-safely (a reused tab's live pane and unknown liveness are left open),
  so a dispatch that never runs a command leaves no pane behind. Scheduled
  prompts (no work-item id) keep the `Dispatcher` anchor.
  **`Dispatcher` workspace lifecycle (WL-0MXHFEBNT007UPFW):** `herdr
  workspace create` auto-provisions a root pane with the workspace; provisioning
  adopts it into a `Downtime` tab and captures it on the persisted anchor as
  `initialTerminalPaneId`. Once a scheduled dispatch's Pi session pane exists
  that empty initial terminal is removed — the spawned pane is named from the
  `Dispatcher` workspace's pane list (`herdr pane list --workspace <id>`), not
  the live-agent downtime read, because herdr attaches the Pi agent only after
  the spawn exits (WL-0MXBWWW9K007ROBM); the worker **repoints the anchor at
  the spawned pane FIRST** (so the next dispatch reuses the same workspace
  instead of provisioning a fresh one, and a later dispatch performs no second
  close), **then closes the captured pane once**, gated on
  **positive-confirmation** liveness: never a pane the running-dispatch read
  reports live, and never a close when that read is unavailable. Removal is
  **fail-open** — an absent capture, an unresolved spawned pane, an unwritable
  anchor or a failed close leaves the terminal in place and never changes the
  dispatch outcome — and **confined** to the scheduled-dispatch success path:
  pre-spawn aborts leave the terminal, and project/item tabs keep their own
  placeholder root-pane cleanup above. See [the lifecycle
  detail](../../docs/dev/downtime-dispatcher.md#dispatcher-workspace-lifecycle-wl-0mxhfebnt007upfw).
  See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#pane-placement-project-workspace-first-dispatcher-fallback-wl-0mur5fuwd00024xn).
- **Stalled-work scan and resume (WL-0MUYMBSA90092QV2)** — before selecting a
  new item on an idle cycle, the dispatcher scans the machine-wide
  `herdr pane list` and resumes a stalled pane **in place** (reusing its
  session) rather than opening a new one. A pane is stalled when it hosts a
  live pi agent, its label parses to a non-terminal work item, its
  `agent_status` is neither `blocked` nor actively working, and its
  not-working state has persisted at least `downtimeStallThresholdMs`
  (default 5 min). A successful resume short-circuits the cycle with the
  neutral reason `stalled-resume` (no new-item dispatch); every skip/failure
  is neutral (never a strike, never a cooldown, never a duplicate) and
  degrades to the unchanged dispatch path. A foreign-root pane is resumed
  against the root resolved from the pane's `cwd` / `agent_session`. See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#stalled-work-scan-and-resume-wl-0muymbsa90092qv2-parent-wl-0muma5omh0024pn1).
- **Capacity starvation signal (WL-0MVKNC2N50025HXE)** — a saturated local
  model NOPs dispatch silently by design; once capacity refusals have run
  continuously for `downtimeCapacityStarvationAlertMs` (default 2 h) the
  dispatcher writes a `capacity-starved` observation to the decision log
  with episode evidence (`starvedSince`, `starvedMs`,
  `consecutiveCapacityRefusals`, `lastCapacityReason`). Observation only —
  the refusal reason/header token are unchanged. See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#capacity-starvation-signal--long-running-pane-detection-wl-0mvknc2n50025hxe).
- **Host-CPU dispatch gate (WL-0MVK0UO3Q002TXW6)** — many concurrent
  implement/audit panes can push the host towards CPU saturation even while
  the local model is idle. At or above `downtimeCpuGatePercent` (default
  75 %, `0` disables) measured host CPU utilisation, the dispatcher refuses
  NEW **audit** and **implement** dispatch on every path (direct Herdr head,
  critical-first scan, coordination offers, registered-root sweep,
  own-backlog fallback and audit-batch continuation) and does **not** resume
  a stalled pane; intake,
  plan and risk-effort keep dispatching and a manual/operator dispatch is
  never gated. The reading is `/proc/stat` delta utilisation normalised
  across all cores, falling back to `1-min load average ÷ cores × 100` when
  `/proc/stat` is unavailable or the sampling window is under 1 s, and
  failing open when neither signal is available. The tick is recorded with
  the distinct neutral reason `cpu-saturated` plus `hostCpuPercent`,
  `hostCpuSource` and `cpuGatePercent` evidence — never a CLI-error strike,
  never a `no-candidate` cooldown, never an evicted coordination entry, and
  deliberately NOT counted as local-model capacity starvation. See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#host-cpu-dispatch-gate-wl-0mvk0uo3q002txw6).
- **Host-wide dispatch budget (WL-0MVXWQFGV000D2AB, F1–F5; audit admission
  proxy-derived by WL-0MW95GBEG005ERHS)** — the operator can cap how many
  agent panes this **machine** runs at once, regardless of how many herdr
  instances or projects are open.
  - **Per-kind cap** — a machine-scoped ledger
    (`~/.herdr/downtime/dispatch-budget.json`, one entry per in-flight
    dispatch) with the caps in `~/.herdr/downtime/budget.json` as a map over
    kinds (`{ "implement": 2, "audit": 1, "plan": 3 }`; a kind absent from
    the file is uncapped; the legacy `maxImplement` / `maxAudit` keys are still
    read; `0` disables a kind host-wide), overridable by
    `HERDR_HOST_MAX_<KIND>` — **not** a per-instance `settings.json` key,
    deliberately: a host cap stored per instance drifts by construction (which
    is why `downtimeRequiredFreeSlots` cannot express it), while one elected
    leader already dispatches for every root so a machine file is
    authoritative. Dispatcher-fired work over quota is a neutral skip
    (`host-budget-<kind>`), never a prompt and never a `no-candidate`
    cooldown; an unreadable ledger **fails closed** there
    (`host-budget-corrupt`). A damaged ledger is never repaired by an admission
    read: the ledger stays byte-identical (WL-0MWFJD8ZO000J1R8) and recovery
    is the explicit `--repair-budget-ledger` flag. A failed/unparseable pane read
    makes liveness UNKNOWN and never rewrites, never reaps, never deletes
    (WL-0MW9VQX5T001GCUP). The pane read is **tri-state**
    (`{ok:true, panes}` authoritative vs `{ok:false}` unknown): on unknown both
    the admission count and the worklist header figures fall back to the
    documented **freshness rule** (fresh entries count, nothing is reaped), so
    a transient herdr hiccup can neither wipe the ledger's record of running
    work nor silently under-count it, and it never refuses a tick on its own
    (the fail-open admission rationale is preserved).
  - **Counting asymmetry is audit-only** — every kind except `audit` counts
    only fresh entries whose pane is in the machine-wide live pane list, so its
    slot frees as soon as the pane leaves that list; `audit` keeps the
    marker-era over-hold (fresh ledger entries with no live-pane requirement,
    held until a release point or the 2 h stale window). An uncapped kind is
    never counted and never recorded in the ledger.
  - **Audit tier is proxy-derived (cross-machine)** — the audit budget and the
    live audit-lease registry are **owned by the proxy** (the one local
    `llama-server` GPU every ContextHub host shares), and herdr queries
    `GET {proxyUrl}/llama/local/audit/availability` (URL from `downtimeProxyUrl`),
    mapping the verdict to a refusal with the proxy's own tokens
    (`audit-budget-saturated`; or `audit-budget-unknown` when the read fails
    closed). A tick that ends on that rung while an implement nominee was held
    by the machine-wide implement cap records `auditBudgetClarity` on the
    decision entry (the advertised buckets plus the silent
    `host-budget-implement` hold with its `live`/`max`), so `audit-budget-saturated`
    is distinguishable from an empty backlog without reading the dispatcher.
    A proxy/local disagreement is logged with both sides' evidence
    (`audit-budget-divergence`); when that disagreement persists past the
    `DEFAULT_DOWNTIME_AUDIT_LEAK_GRACE_WINDOW_MS` grace window (default 10
    minutes, `HERDR_AUDIT_LEAK_GRACE_WINDOW_MS` override) with the proxy serving
    a live audit the local ledger has already finished, the entry gains additive
    leaked-slot evidence and one bounded, idempotent self-heal releases the SAME
    stale lease via the shared `DELETE` verb, recording
    `audit-budget-leak-healed` (or the distinct `audit-budget-leak-escalated`
    token when the lease cannot be released — fail closed). The local ledger's
    audit entries are **observability only** (header/dialog/sweep) and can never refuse an
    audit; `budget.json` `maxAudit` / `HERDR_HOST_MAX_AUDIT` are
    implement-tier-only for admission. The one-release
    `HERDR_AUDIT_LOCAL_BUDGET=1` flag restores the pre-proxy local audit
    decision for a single release.
  - **Audit-lease admission gate (WL-0MWFJH3NW006F5GN).** The availability
    read is only a PRE-CHECK: it observes leases and never reserves one, so two
    hosts reading the same `available: 1` could both dispatch. The admission
    decision is the proxy's atomic
    `POST /llama/local/audit/lease` (session id derived from the item, so a
    re-dispatch renews instead of competing): `200` admits, `429` /
    `503` / unreachable / unparsable refuse that audit candidate (the `429`
    names the proxy's bounded `retry_after_s`). The acquire is attempted only
    when the pre-check admits, so a refused read never churns a lease. One
    availability observation answers the whole attempt — the pre-check threads
    it into admission, which never issues a second `GET` — and a saturated
    pre-check derives the same cooldown from the held lease's `expiresAt`
    instead of going unnamed. The lease is released on **every** terminal
    path: the dispatch abort paths, and — for a closed pane — the
    pane-closure reaper, which is the only ACTIVE close path and performs the
    host-budget release, the lease release and the rolling-log pane-close
    record in one block (the disabled dispatch monitor never runs). Releases
    are idempotent and best-effort. While the audit's pane is live the pane
    sweep renews its lease for the audit's whole lifetime
    (`downtime-worker.audit-lease-renew.ts`), so the shipped 1 h proxy TTL is
    no longer a dispatch cadence; expiry bounds only an unreleased
    crashed/aborted lease, and the pane-close reaper, tick reconciliation and
    bounded leak self-heal/escalation are the backstops. See
    [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#audit-lease-acquisition-and-release-discipline).
  - **A finished session frees its slot without closing its pane
    (WL-0MWJVY6NR001E0FS, WL-0MX7TX1VN003O3OM, WL-0MX7YDJUT006W9YI).** The
    **tick budget reconciliation pass** releases a dispatch's ledger entry
    when its Pi session is **finished** — the final assistant message carries
    the `</end_session>` marker line (as its last content, or immediately
    followed by the documented closing `<work-item-id>: <one-line summary>`
    line; see
    [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#host-wide-dispatch-budget--gate-table-defaults-and-scope)),
    or the herdr agent status is **`exited`** (the
    process is genuinely gone; `done` is NOT finished — it means "ready for
    input", see below) — on its 60 s cadence and **independently of any
    close** and **independently of `paneCloseEnabled`**. The pane-close reaper
    performs the same release (idempotent) when it runs, but it is no longer
    the only caller: an operator who keeps `paneCloseEnabled: false` (no
    auto-close) still gets finished sessions' slots freed. This matters for the
    panes the close policy deliberately leaves open: an `implement` pane is
    never auto-closed and a terminal-status `audit` pane hits the dead-agent
    guard, so before this they held their tier until the 2 h staleness window
    expired. Both the **implement** and **audit** tiers are covered. Only the
    budget is freed; the pane stays open. The release is identity-safe (keyed
    by the finished **pane id**, so a sibling dispatch for the same item keeps
    its entry) and kind-generic (it omits `kind`, so the ledger entry's own
    kind keys it). A still-working or unknown session, and an unreadable pane
    read, never release.
    The release alone is not enough: the in-flight figure is a **union** of
    ledger entries and live dispatcher panes no entry accounts for, so the
    budget's pane feed also projects the full pane list onto the LIVE subset
    (`host-dispatch-budget.live-panes.ts`). The projection excludes **terminal**
    (`done`/`exited`) agents AND **marker-finished** panes (the
    `finishedSessionPaneIds` set), so a finished implement session that settles
    to herdr `idle` (pi alive at the prompt) stops counting too, and a `done`
    agent stops counting — in the admission **and** header paths, within one
    cadence, even while its finished pane remains open for inspection.
    Unknown/blank statuses stay counted (fail-open — never over-admit on a
    herdr quirk).
    **"Closed" is pane-id absence, not agent status (WL-0MX7YDJUT006W9YI).**
    The reconcile sweep keys its "pane closed" test off the RAW `herdr pane
    list` id set, so a freshly-spawned pane that transiently reports
    `done`/`exited` before pi registers `working` is never treated as closed and
    its just-confirmed entry survives. **`done` is not "finished"** for the
    release or the count: herdr documents it as "ready for input", and a
    transient `done` used to free a just-confirmed audit's slot, dropping the
    header to `0/1`. The audit **display** additionally unions a live,
    non-finished audit pane no entry accounts for (`countAuditDisplayWork`), so
    a running audit is shown `1/1` even if its ledger row was wrongly swept.
  - **A refusal is a continuable hold on that candidate, not a whole-tick
    stop.** Both head-scan paths record the refusal (reason + `live`/`max`
    evidence) and keep scanning, so `plan`/`intake` ranked behind a refused
    `implement` — or a `plan`/`intake` behind a refused `audit` — keep
    dispatching. A budget refusal therefore costs only *budgeted* throughput;
    when nothing else dispatches the tick's terminal reason is still the
    neutral refusal (never `no-candidate`, never a strike, never a cooldown).
    See *Continuable vs terminal outcomes* in
    [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#continuable-vs-terminal-outcomes-wl-0mwbt76wy00298ay).
  - **An `audit-budget` refusal is a per-offer refusal, never a whole-tick
    stop.** The leader consumes the next offer of its drain-aware ordering
    (`audit → prep → implement` when the root's review queue is deep, else
    `prep → implement → audit`, then the next entry) and only ends the tick on
    the audit rung when nothing else is admissible — `audit-budget-saturated`
    (or `audit-budget-unknown`), never `no-candidate`. Neither the leaf-audit
    pin nor the review-queue hold is relaxed to manufacture that dispatch, and
    the audit refusal stays an attributable `offerRejections` entry with the
    `audit-budget` token. Because an implement nominee refused by the silent
    machine-wide implement cap writes no `offerRejections` token, the audit
    rung also carries `auditBudgetClarity` (`advertisedOffers` + `silentHolds`),
    so the decision line distinguishes "no non-audit nominee was advertised"
    from "one was held, by which gate". See *Audit-budget fall-through ordering*
    and *Audit-budget clarity evidence on the audit rung* in
    [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#audit-budget-fall-through-ordering-wl-0mx1uysmt00946cs).
  - User-fired `/skill:implement` / `/skill:audit` shortcuts (pane **and**
    headless `open_pane: false`) instead open a bottom-anchored dialog when the
    tier is at cap — `Enter`/`y` proceeds, `Esc`/`n` cancels;
    cancel is the state on open; a proceed records `override: { by: "user" }`
    on the ledger entry so a deliberate human override is distinguishable from
    drift; that path **fails open with a visible notice** if the ledger is corrupt.
    The audit dialog quotes the same pane-aware count the worklist header shows,
    so a dead (pane-gone) audit no longer inflates the prompt (WL-0MW8IQNY7003JIOL).
  - The budget only ever reduces concurrency below the free-slot/prefill gates
    (the WL-0MU2EP6JL006A1U3 "no client-side pane cap" boundary is preserved —
    the inner limiter is unchanged), and it is not capacity starvation. The
    retired `active-audit` marker is read for exactly one release of
    compatibility. See
    [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#host-wide-dispatch-budget--gate-table-defaults-and-scope).
  The ledger covers **dispatched agent panes** only: a release's own
  subprocesses (`audit_runner.py`, `run_tests.py`, `git`/`gh`) and the
  `/skill:ship` command bypass it entirely, and the per-root **code-freeze**
  gate — not a budget slot — is what pauses implement/audit dispatch while a
  release runs. See
  [release-dispatch-budget-evaluation.md](../../docs/dev/release-dispatch-budget-evaluation.md).

Coordination operations (check-ins, elections/takeovers, eligibility drops) are recorded in `.worklog/downtime-coordination.log` — a separate
rolling log from the dispatch log, so the dispatch-marker readers never see
coordination records. Dispatch/coordination logs stay **per worklog root**
(retained location, F6 WL-0MTII4CWT00452HU — per-project observability;
not migrated to the machine dir).

When the local LLM (llama-server behind the llama-proxy) is idle, the plugin
can use that compute to advance the worklog backlog automatically: after the
proxy reports idle continuously for the configured threshold, it opens a
visible (non-focus-stealing) pi agent pane. **Ranking contract (WL-0MTK1ILM2009QYB2):
“dispatcher == Herdr list head”** — the Herdr selection list
(`fetchNextItems` → `selectWorkItems` → `regroupWorkItems`) is the sole ranking path;
the dispatcher derives its candidate from the Herdr list head and applies safety gates as
sequential filters (scheduled-prompt → code-freeze → producer-review gate → dispatched-marker
→ free-slot minimums → host-wide dispatch budget → freshness/recency → CAS claim → spawn).
The filters walk the Herdr sequence in LIST ORDER — a filtered head simply moves the pick
to the first dispatchable item deeper in the same sequence (never a re-ranking). The same
selection feeds the coordination check-in offer (`computeMostImportantItem`), so the
leader's dispatch and each root's check-in agree on the ranking by construction
(the leader orders the whole candidate set by least-recently-dispatched root
  — with the twice-in-succession bound while a peer is admissible and surplus
  capacity exists — and the offers inside each in bucket order; the cross-root
  tier priority is retired and the root-level
  round-robin cursor ordering is live — see the *Leader dispatch* bullet above).
Per-root "critical first" is preserved inside the ranking: smart-selection always places
critical items at the Herdr head, so a critical item dispatches as soon as it is the
first classifyable list item (WL-0MSI8H3HP000K0RG audit, WL-0MSMAYPQP001FLR6 implement,
WL-0MT3FM8VA005XBHE critical).

**Sprint-view-only dispatch window (WL-0MUNS8X97007C9H9; supersedes
WL-0MU6UL3GQ0015AA5 AC1/AC4):** the dispatcher head is the sprint view. Both selection
paths pass the live per-root `browseItemCount` (clamped 1–50) to `getHerdrListHead`, so
the head equals the rendered worklist (mandatory items always included, remaining slots
filled from "other" items). Non-critical work outside the view is never dispatched by
the normal paths: when the head yields no candidate the dispatcher reports the in-view
terminal reason (`no-candidate`, `review-queue-hold`, `code-freeze`, …) and does not scan
hidden backlog — except via the coordination leader's registered-root sweep and
own-backlog fallback below; the sweep serves an explicitly registered root without
handing off leadership, and the own-backlog fallback then hands off.
A bounded out-of-window escape hatch (`DOWNTIME_DISPATCH_EXTEND_MAX`, 30 additional
items) re-reads the **same ranking path** but returns **only** `critical` items — because
critical items are already mandatory in the view this is normally a no-op, and it can
never surface hidden non-critical work. The TUI worklist still renders exactly
`browseItemCount` items.

**Own-backlog fallback & leadership hand-off (WL-0MUU4XFU90008E24;
coordination/leader mode only):** when the coordination offer list yields no
dispatchable candidate, the leader may read its **own** backlog beyond the
sprint view — a bounded window extension of the SAME canonical ranking
(`DOWNTIME_DISPATCH_EXTEND_MAX`, 30 additional items), never a second ranking,
and **own-root only** (never another instance's hidden backlog). Every safety
gate still applies as a sequential filter, and the lookup is fail-open (a
`{ok:false}`/thrown/empty tail leaves the original terminal reason unchanged).
On a successful own-backlog dispatch (claim → marker → spawn already complete)
the leader calls `releaseLeadership()` **exactly once** and stops acting as
leader, so another instance can win the next election; it never steps down
after a normal in-view dispatch, and a fallback that finds nothing retains
leadership and the original terminal reason. **Legacy mode** (no
`leaderManager`) is unchanged. See
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#own-backlog-fallback--leadership-hand-off-wl-0muu4xfu90008e24).

**Registered-root discovery (`downtimeWorklogRoots`, parent
WL-0MVR8GDJ3008WY3Y, option O1):** a root that holds dispatchable work but has
**no running herdr instance** writes no coordination entry, so the offer path
can never see it. The setting registers extra worklog **roots** (the parent of
`.worklog/`, absolute) that the leader sweeps when the offer list yields
nothing dispatchable — before its own out-of-view backlog. Each root is read
through the **same canonical ranking window** (`getHerdrListHead` plus the
bounded extension) with the **full sequential filter chain** applied against
that root's own state (freeze, review queue, in-flight panes, cooldown log,
claim target). The sweep starts at the least-recently-DISPATCHED registry root
via the `downtime-round-robin-by-root` cursor (selection is a pure read — only
a sweep CONSUMPTION charges its root, WL-0MWFIZ8H5005FVNN), applies the same
twice-in-succession deferral as the offer path (a root at the ceiling is
deferred behind its peers at any free-slot count), and visits the rest
in registry order, so no single root can monopolise the leader. An unreadable/missing root
is skipped without a strike, and a swept dispatch is recorded with
`selectionPath: registered-root-sweep` and does **not** hand off leadership.
An **absent or empty registry is a no-op** — the candidate universe stays
today's `offers ∪ ownBacklog` byte-for-byte. See
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#registered-root-discovery--sweeping-roots-with-no-running-instance-parent-wl-0mvr8gdj3008wy3y-option-o1).

A "valid" audit is defined by the review-icon freshness rule: the audit is
current — i.e. the review icon is **neither** the hourglass `⏳` (stale passed)
**nor** the magnifying glass `🔍` (no audit / stale failed). Concretely,
`isAuditFresh(auditedAt, updatedAt, storedFingerprint, currentFingerprint)`
returns `true`. Since WL-0MUBVH5S0008NQ9K freshness is **content-based**: when
both fingerprints are available a match is fresh regardless of `updatedAt`
churn (comment, sync-merge re-timestamp, re-sort), and a mismatch is stale. When
no fingerprint is available (legacy audits, or a TUI render that cannot compute
the current fingerprint) the legacy time gate applies — the audit is fresh iff
`auditedAt > updatedAt - AUDIT_FRESHNESS_AT_NEAR_TOLERANCE_MS` (60 s,
one-sided: an audit at or after `updatedAt` is fresh). Missing audit
timestamps are treated as not-fresh and therefore selected.

Guarantee (WL-0MSN6ZCTN0027U2R): `updatedAt` is bumped only on **content**
changes (title, description, status, stage, priority, tags, assignee, etc.).
Flag-only flips of `needsProducerReview` persist the flag but do **not** move
`updatedAt`, so a previously valid audit stays fresh — the TUI keeps showing
the passed icon (not the stale hourglass) and the audit tier does not
re-dispatch a redundant `/skill:audit` for unchanged content.

Settings (all re-read each poll, so changes apply without a plugin restart):

- `downtimeEnabled` — Enable the downtime worker (default: `true`)
- `downtimeIdleThresholdMs` — Minimum continuous idle duration before a
dispatch (default: `60000` = 60 seconds, floor 1s). Deliberately the top of
the measured 45–60 s knee from the 48 h local-Qwen study (WL-0MX4UR6LO009OIC1):
the mid-task share is flat across thresholds, so 75 s's extra 15 s (the
superseded WL-0MUV0VEFW007ZBB7 ratifier) bought only
~1 pp of collision reduction while discarding ~half the quiet windows. The
per-threshold numbers are the hazard table in `DEFAULT_DOWNTIME_IDLE_THRESHOLD_MS`'s
comment (`downtime-worker.constants.ts`). Re-measured 2026-12-14/15 under the
current cache (dated report
[`docs/dev/idle-gate-hazard-remeasurement-2026-12-14.md`](../../docs/dev/idle-gate-hazard-remeasurement-2026-12-14.md)):
the hazard curve is flat 30 → 90 s (still-quiet 4.65 % at 60 s, mid-task
85–87 %) and collisions no longer incur a cold-prefill penalty, so the
recommendation is to keep the 60 s default (no change). When the proxy serves the
authoritative `local_idle_seconds`, this threshold is compared against that
idle age rather than the locally accumulated idle run (see
*Proxy-authoritative idle age* below)
- `downtimeRequiredFreeSlots` — Required free slots (default: `2`, a
**ceiling** resolved against the live pool as
`min(configured, total_slots - 1)` — **spare-capacity dispatch**, parent
WL-0MT32F90V008UAD2, WL-0MX4TH1IZ002M5DU: one slot always stays reserved for
the operator session. The shipped pool is `N=4` (since 2026-12-22, llm-manager
`LP-0MXXWGOKK004NA6U`), so the default ceiling 2 binds below N−1=3 and resolves
to **2 of 4**; it is 1 of 2 on a two-slot pool, 2 of 3 on three slots, and all-slots-free
on a one-slot pool. `0` means **all** slots must be free. A positive integer N
is accepted (and capped at `total_slots - 1`);
with per-slot identity data the worker requires the **same N slots**
continuously free (see per-slot idle tracking below) for `0 < N < total`;
without per-slot data it fails closed to all-slots-free for `0 < N < total`
(never any-N dispatch); `N > total` never dispatches. This is the
**free-slot** budget; the prefill serialisation gate can reduce the
*effective* budget below it on a given tick (see *Prefill serialisation
pacing* below).
- `downtimePollIntervalMs` — Poll interval for the proxy status endpoint
(default: `10000`, hard floor `10000`)
- `downtimeProxyUrl` — Base URL of the llama-proxy (default:
`http://192.168.0.199:8000`)
- `downtimeModel` — pi model pattern for dispatched panes (default: `plan`)
- `downtimeLocalPreference` — Per-turn locality preference sent to the proxy by
  every dispatched pane (default: `local-preferred` since WL-0MXNWTM1O000V03P;
  the opt-out alternative is `remote-ok`; anything else — including the removed
  `local-only` — clamps back to `local-preferred`). It travels to the
  pane as `HERDR_LOCAL_PREFERENCE`, where the Worklog pi extension turns it
  into the `X-Local-Preference` request header and records the response route
  headers in `.worklog/local-route.log` — see [Per-turn local preference and
  route log](#per-turn-local-preference-x-local-preference-and-route-log-wl-0mvljtv03000kiqz).
  An **explicitly persisted** value wins for every dispatch; when the key is
  absent, `low`-priority candidates and the deployment default both resolve
  `local-preferred` (WL-0MVNUIW77000VYAX, flipped in WL-0MXNWTM1O000V03P);
  scheduled/background work keeps the `remote-ok` fallback unless the operator
  persists a setting.

  > **`local-only` was removed** (WL-0MVSI1RX2005O9NE). It is not a deprecated
  > alias and is not normalised onto `local-preferred`: a settings file still
  > holding it loads as the clamped default (`local-preferred`) with
  > `downtimeLocalPreferenceExplicit: false` (so the low-priority rule applies
  > again) and the key is dropped on the next save. Rewrite the setting to
  > `local-preferred` to keep local-first behaviour.
- `downtimeNoCandidateCooldownMs` — Full pause (no proxy polling, no idle
  tracking, no dispatch) after the worker finds no candidate in either
  stage — a genuine empty backlog (default: `3600000` = 60 minutes, floor
  60s so the pause cannot be disabled or set trivially small)
- `downtimeNonTerminalCooldownMs` — Minimum cooldown between successive
  downtime dispatches of the same item/kind after its pane closes without
  reaching a terminal stage (`agent-ended-no-terminal`,
  `audit-ended-no-result`) — a neutral skip (never a strike, never a
  no-candidate) released early when the item advances past its
  dispatched-at stage (default: `1800000` = 30 minutes, clamped to 1 min –
  24 h)
- `downtimeMaxAttempts` — Per-item, per-kind dispatch-attempt cap. Once an
  item has been dispatched this many times for a kind at its current worklog
  stage (including non-terminal pane closes), it is flagged
  `needsProducerReview` and excluded from further automatic dispatch of that
  kind — a neutral skip (reason `attempt-budget-exhausted`, never a strike,
  never a no-candidate) reset by a stage advancement (default: `3`, clamped
  to 1 – 10)
- `downtimeAuditBatchMax` — Depth-aware audit-batch cap. When the
  audit-eligible depth (root `completed`/`in_review` items without a fresh
  audit) is at or above `browseItemCount`, one continuous idle window may
  issue this many **sequential** audits because the dispatcher's own
  post-dispatch reset is deferred between them (a busy poll still requires a
  fresh idle run). At most the **proxy's audit cap** audits are active at a
  time across hosts (the proxy-owned budget; `maxAudit` only on the one-release
  legacy path — see *Single-active-audit guarantee* below); the cap only drains
  a deep queue faster. `1` disables batching and restores the legacy
  single-dispatch-per-idle-window behaviour (default: `2`, clamped to 1 – 5)
- `downtimeOvernightAuditOnly` — Configures the overnight audit-only band
  (default: `true`, enabled by default). A non-boolean value falls back to the
  default. The band hours below decide *when* it applies. **What an overnight
  run does differently:** while the current UTC hour is inside the band and at
  least one audit-eligible `completed`/`in_review` item exists, the downtime
  dispatcher holds every non-`critical` candidate whose kind is not `audit` —
  critical work is exempt at every hour, and audits (the review-queue drain)
  flow normally. A held tick reports the neutral `overnight-audit-hold`
  decision reason with the audit-eligible depth, never `no-candidate`, so no
  cooldown is armed and polling simply resumes when the band ends. With depth
  0, or the switch off, or the hour outside the band the dispatch chain is
  byte-for-byte unchanged. See
  [docs/dev/downtime-dispatcher.md](../../../docs/dev/downtime-dispatcher.md)
  § *Audit-first precedence and the overnight audit-only mode*
- `downtimeOvernightStartHour` — Start hour (UTC) of the overnight band,
  inclusive (default: `0`, reproducing the documented 00:00–07:00 UTC quiet
  band). Non-integer values are rounded, out-of-range values clamped to `0` –
  `23`, non-finite/missing values fall back to the default
- `downtimeOvernightEndHour` — End hour (UTC) of the overnight band,
  **exclusive** (default: `7`). Same rounding/clamping rules as
  `downtimeOvernightStartHour`. `start > end` wraps midnight (e.g. `22` → `6`),
  `start === end` is an empty band; membership is half-open `[start, end)`
- `downtimeStallScanEnabled` — Enable the pre-dispatch stalled-work scan
  (default: `true`). When on, the dispatcher prefers resuming an existing
  stalled pane over opening a new one (see the *Stalled-work scan and
  resume* bullet above); `false` disables the scan and falls through to the
  normal dispatch path
- `downtimeStallThresholdMs` — Minimum continuous not-`working` duration
  before a pane is considered stalled and resumed in place (default:
  `300000` = 5 minutes, clamped to 60 s – 60 min; invalid/missing falls back
  to the default)
- `downtimeCapacityStarvationAlertMs` — Continuous capacity-refusal window
  before the dispatcher writes a `capacity-starved` observation to the
  decision log (default: `7200000` = 2 hours, clamped to 5 min – 24 h;
  observation only — it never gates dispatch). When the signal fires, the
  long-running pane scan names the panes holding the model
- `downtimeLongRunningThresholdMs` — Progress window before a live-agent
  pane whose non-terminal item has not advanced is reported on a starvation
  signal (default: `10800000` = 3 hours, clamped to 1 h – 48 h; observation
  only — a flagged pane is never resumed, prompted or closed)
- `downtimeCpuGatePercent` — Host-CPU dispatch gate. At or above this
  measured host CPU utilisation (percent, from `/proc/stat` deltas with a
  1-min load-average fallback) the dispatcher refuses NEW **audit** and
  **implement** dispatch (including critical implements) and skips the
  stalled-pane resume, while **intake**, **plan** and **risk-effort** keep
  dispatching. The refusal is neutral: reason `cpu-saturated`, never a
  strike, never a no-candidate cooldown, never an evicted coordination
  entry, and it is NOT reported as capacity starvation. `0` disables the
  gate (default: `75`, clamped to 0 – 100; re-read live on every dispatch
  tick). See the *Host-CPU dispatch gate* bullet above
- `downtimeLeafAuditImmediate` — **Opt-in, default `false`** (see
  *Leaf-aware audit minimum* above for the leaf/parent slot difference and
  the pinned tick admission). A leaf audit candidate (an item with no
  children) normally waits until the same free
  slot has been continuously free for the full `downtimeIdleThresholdMs`
  before it is dispatched on that single slot. Setting this `true` lets a
  positively classified leaf audit dispatch on **one trusted free unowned
  slot immediately**, without that wait — it races any interactive request
  for the slot and accepts that the request may take it, in which case the
  audit's first call falls back to the remote model. Only the wait is
  removed: unusable per-slot detail (`slots: []` / `slots_stale`), a
  `saturated` pool, live contention, the prefill gate, owned slots, the
  host-wide audit budget and a parent (or unclassifiable) candidate all
  still refuse, and the relaxed slot stays pinned to that one leaf audit.
  Boolean; absent/malformed → `false`; re-read live on every tick, and the
  decision log records `leafAuditImmediate` on the `leaf-audit-admission`
  token
- `downtimeOfferOnly` — **Opt-in, default `false`** (WL-0MWDDHOK6009GJCC).
  When dispatch is **disabled** (`downtimeEnabled: false` or a live manual
  `d` disable marker) AND this is `true`, the instance still performs the
  coordination **check-in**: it writes/refreshes its `entries` offer with
  its computed most-important item (same computation, filters and staleness
  semantics as an active instance), so the fleet leader can see — and
  dispatch — this root's work even though the local instance never polls the
  llama proxy, takes the leader lease, claims an item, reserves capacity or
  spawns a pane. It is strictly a check-in concern: a passive instance can
  never dispatch, claim, reserve or lead (fail closed in code, not by
  convention). Use it for instances that must never run agents locally
  (no local model capacity, contested GPU, machine in use) but whose worklog
  root should still be served by the fleet leader — **prefer it over
  `downtimeWorklogRoots` when the root's instance is running but passive**;
  keep the registry for roots with no running instance at all (the two
  mechanisms are independent and compose). Boolean; absent/malformed →
  `false`; re-read live on every tick. See
  [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#offer-only-mode-downtimeofferonly---wl-0mwddhok6009gjcc)
- `downtimeWorklogRoots` — Registered worklog roots the leader may sweep for
  dispatchable work even when **no herdr instance is running** in them
  (default: `[]`). Each entry is a worklog ROOT — the parent of `.worklog/`,
  matching the `worklogRoot`/`opts.cwd` semantics, not the `.worklog`
  directory itself — and must be an absolute path. At settings load the list
  is clamped (`clampDowntimeWorklogRoots`: non-array → `[]`, non-string/
  blank/duplicate entries dropped, bounded to **32** entries) and then
  validated (`resolveDowntimeWorklogRoots`): an entry survives only when it
  realpath-resolves to a directory containing `.worklog/worklog.db`, and the
  stored value is that realpath so a symlinked root can never dispatch into
  an unexpected workspace. Validation is per entry — an invalid/unreadable
  root is dropped on its own and never invalidates a good neighbour. **Empty
  registry is the fail-safe default:** absent, empty or wholly unresolvable
  leaves the candidate universe byte-for-byte unchanged (offers +
  own-backlog only). Re-read each tick, so registry edits apply without a
  plugin restart. See *Registered-root discovery* above
- `downtimeRegistrationReconcileMinutes` — Registration reconciliation cadence,
  in minutes (default **10**, clamped to `[0, 1440]`, `0` disables). The
  elected leader reconciles the persisted project-workspace registration map
  against live `Work Items` panes at most once per window (refresh / prune /
  register, with a decision-log entry per action and a warning for a stale or
  missing registration); the sweep root universe is the union of
  `downtimeWorklogRoots` and the reconciled live roots. Re-read live each tick.

The worker polls `GET {proxyUrl}/llama/local/status` on the poll interval.
Idle means: llama-server running, no active **local** query (the proxy's
`local_active_query` is the sole busy signal, so remote-only streams with free
local slots do not block dispatch; absent on pre-fix proxies it is treated as
busy), no model switch, no active local lease (with schema v2 an
`idle_leased` slot is reserved-but-idle and does **not** count as a busy
lease — see *Truthful slot capacity* below), and the required free-slot
condition met. **Per-slot detail is mandatory (fail-closed contract,
WL-0MUXVPXAZ005RESW):** the free-slot budget always comes from the per-slot
`slots` array, never the `available_slots` count. When per-slot detail is
absent, empty (`slots: []`), or stale (`slots_stale: true`) the dispatcher
refuses to dispatch and records the distinct reason `slots-unavailable`
(header token `no-slots`), so a fail-closed stop is distinguishable from
`slot-owner` / `contention`.
**In per-slot identity mode with `0 < N < total` the query/lease checks are
relaxed** (spare-capacity dispatch, parent WL-0MT32F90V008UAD2): a query or
lease tied to a busy slot is the operator's own session and must not block
dispatch into the free slots — the per-slot `is_processing` signal is the
authoritative busy signal and only llama-server-down and model-switch remain
global gates.
Endpoint failures, timeouts, and ambiguous responses are treated as **busy**
(no dispatch) and never crash the plugin. Each poll is single-flight with a
per-poll timeout.

**Proxy-authoritative idle age** (LP-0MVGD9Z8Z0055Y5J, WL-0MVHSZR9C0012NQY) —
when the proxy serves `local_idle_seconds` (the monotonic age of the last
local activity: updated on dispatch start, on every forwarded SSE chunk and on
request finish) that value is the **authoritative** idle-age signal, and
`downtimeIdleThresholdMs` is compared against it directly:

- `local_idle_seconds >= downtimeIdleThresholdMs` → the duration requirement
  is already satisfied on **this** poll, so a freshly started worker (plugin
  restart, pane restart, resumed session) dispatches immediately instead of
  waiting out another full threshold while the GPU has been idle for hours.
- `local_idle_seconds < downtimeIdleThresholdMs` → **not** qualified, even
  when the worker's own tracker already holds an older idle run — the proxy
  is authoritative.
- Field absent, non-finite or negative (pre-feature proxy, or a malformed
  value) → today's local-tracker behaviour exactly (accumulate continuous
  idle polls until the threshold is met).

The signal qualifies the idle **duration only**: the per-slot availability
budget (`downtimeRequiredFreeSlots`), the `slots-unavailable` /
`capacity-saturated` fail-closed paths and the per-slot continuous-free
semantics are unchanged — `slots_stale: true` or `slots: []` still refuses
even with a large idle age. A poll that shows **live activity** (a processing
or owned slot, a live pre-v2 lease, or a live contention/gate waiter) always
outranks the reported idle age: a contradictory payload (large idle age plus
live work) falls back to the local tracker and never admits a dispatch, and an
idle-age poll reporting a live contention waiter resets the idle run
immediately. Because the idle age is proxy-process-relative, a proxy restart
resets it to a small value; the worker then waits one threshold as before
(documented trade-off — the local tracker remains the fallback).
`local_last_activity_at` and `local_last_activity_source` (`dispatch` /
`chunk` / `finish` / startup …) are operator-facing evidence recorded on every
polled decision-log entry as `localIdleSeconds` / `localLastActivitySource`, so
"why was this tick admitted or deferred?" is answerable from the log alone.

**Per-pane toggle** (parent WL-0MSZ4NSOE007AQEF) — pressing `d` in the
worklist toggles downtime dispatch for the **current pane only**: a
per-instance override flips the worker's effective enabled state
(override takes precedence over the global `downtimeEnabled` setting). The
cycle is a strict disable/follow double-toggle — `d` disables; `d` again
returns to following the global setting. There is **no force-enable state**
(repeated presses can never force dispatch on). While overridden off, the
worker performs no proxy polling, idle tracking, or dispatch (identical to
the settings-disabled path).

**Durability** (WL-0MT5SFP990001FNW) — unlike the original in-memory-only
override, a disable is **persisted per worklog root** in a small marker file
`.herdr-downtime-disabled` created next to the worklog data (in the pane's
resolved worklog root). The marker is written when you press `d` and removed
when you press `d` again (or when you delete the file). On plugin restart
the worker reads the marker back and starts **disabled**, and the header
shows `[Downtime Off (restored)]` so a restored disable is always visible
(never a silent return to the enabled-idle header). Re-enable by pressing
`d` (removes the marker), or delete the marker file manually. The marker is
per root — sibling panes on other roots are unaffected, and the shared
settings file is never written.

**Per-slot idle tracking** (LP-0MSG5TA7Y002GN39) — when the proxy serves
per-slot detail (`slots: [{slot_id, is_processing}]`) in the status payload
AND `downtimeRequiredFreeSlots` is `0 < N < total`, the worker tracks the
idle duration of **each slot individually** and dispatches only when the
**same N slots** have each been continuously free for the full
`downtimeIdleThresholdMs` — a slot that starts processing resets only its
*own* idle timer, so transient any-N availability never counts (and a busy
slot holding the operator's query/lease does not reset the free slots'
timers — spare-capacity dispatch, parent WL-0MT32F90V008UAD2). In per-slot
mode only **server down** and **model switch** remain GLOBAL busy
conditions that reset **all** slot timers and require a fresh full idle
period; an ambiguous/unparseable poll also resets all timers (fail-closed).
This assumes `slot_id` values are stable across polls (they identify the
physical slots on the llama-server). Malformed per-slot data (non-array,
missing/empty `slot_id`, non-boolean `is_processing`, or duplicate ids) is
treated as busy (fail-closed). **Without usable per-slot detail the worker
fails closed** (no dispatch, reason `slots-unavailable` / header token
`no-slots`) rather than falling back to the `available_slots` count. When N
is `0` or ≥ `total`, the full global checks (server, local query, model
switch, lease) apply and the free count still comes from the per-slot array.

**Truthful slot capacity (schema v2, LP-0MVGDUVGE0024YAI)** — when the
proxy serves `status_schema_version >= 2`, availability follows per-slot
`lease_state`: `generating` is busy, `idle_leased` is **reserved-but-idle and
counts as dispatchable capacity**, and `free` is available. This removes the
false-busy behaviour where a post-stream lease blocked dispatch while the GPU
was idle (2,633 of 2,641 measured `local_dispatch_denied` events came from
idle lease holders). `capacity_hint: "saturated"` is a defensive stop — no
dispatch, reason `capacity-saturated`, header token `saturated` — even if the
per-slot detail looks inconsistent. `phase`, `context_tokens` and
`prefill_eta_seconds` are advisory and recorded in the decision log only. On
a pre-v2 payload (fields absent) the legacy rule applies unchanged: any live
`owner_session_id` lease makes the slot busy. Malformed
availability-affecting fields (`lease_state`, `capacity_hint`) fail closed
(poll treated as busy); malformed advisory fields are ignored.

**Prefill serialisation pacing** (LP-0MVGDUUV3001XFRJ, WL-0MVHSZRZQ00482QX) —
the proxy serialises local prefills (`local_max_concurrent_prefills`, default
`1`) and publishes the gate state. A free slot therefore does **not** by
itself mean a new pane can prefill: its request would queue behind the
in-flight prefill and may fall back to a remote provider while the GPU is
only ever prefilling one request. The worker paces its **effective local
dispatch budget** to the same gate on every poll:

```
effectiveBudget = min(freeSlotBudget, prefillCapacityBudget)
prefillCapacityBudget = 0                        when cap > 0 and inFlight >= cap
                      = cap - inFlight           otherwise (at least 1)
                      = unbounded (freeSlotBudget) when the cap is absent or 0
```

- `local_max_concurrent_prefills > 0` with `local_prefills_in_flight >=`
  the cap → budget `0` for that tick: no pane is launched (reason
  `prefill-cap`, header token `prefill-cap`). The budget recovers on the
  first poll where the in-flight count drops below the cap.
- `prefill_gate_waiters > 0` → the gate is contended, exactly like a
  non-empty `contention_queue_depth`: no dispatch, reason `prefill-gate`,
  header token `prefill-gate` (distinct from `contention`).
- **ETA deferral is calibration-gated and occupancy-only.** The proxy's
  `prefill_eta_calibrated` flag gates the guard: `false` (below the proxy's
  `MIN_CALIBRATION_SAMPLES`, so its own admission guard is inert) → no ETA
  deferral (fail open). When calibrated, only the **occupancy** term paces —
  `queue_eta_occupancy_seconds`, the wait behind OTHER in-flight prefills;
  the newcomer's own prefill never blocks dispatch, and a per-slot
  `prefill_eta_seconds` counts only for slots that are actually busy. An
  occupancy ETA (or a busy slot's ETA) above `prefill_budget_seconds` →
  defer, reason `prefill-eta`, header token `prefill-eta`. Both values must
  be present and finite; a missing ETA or budget never blocks dispatch, and
  a legacy proxy (no calibration signal) keeps today's total-ETA behaviour.
- The effective budget paces **only the single-pane tiers**
  (`WL-0MVR8FI4Q0007CGR`): their ≥ 1 slot minimum keeps `effectiveBudget` as
  its input, so a reduced prefill headroom still reduces single-pane
  concurrency. The **audit** tier's ≥ 2 slot minimum is a *slot-count*
  requirement (the audit pane plus its Phase 2 child at
  `AUDIT_PHASE2_PARALLELISM=1`) and is evaluated against the **raw free-slot
  budget** instead: with a prefill headroom of `1` and two genuinely free
  slots the **audit tier dispatches** and the implement tier is not
  consulted. Two panes can still run under a serialised prefill gate — their
  prefills queue on the proxy's gate rather than preempting each other — so
  capping a slot-count requirement with a prefill-concurrency number
  conflated two unrelated resources and made the audit tier unreachable at
  the default `local_max_concurrent_prefills: 1`. When the audit tier is
  skipped because its slot minimum is unmet, the tick emits a distinct
  `audit-tier-budget-skipped` observation token (never a bare
  `no-candidate`). Full rationale, and that token's shape, live in
  `docs/dev/downtime-dispatcher.md` (*Prefill serialisation pacing*).

Pacing **only reduces concurrency**: it never raises the free-slot budget and
never bypasses the fail-closed `slots-unavailable` / `capacity-saturated`
contracts. All fields are absent on a proxy from before
`LP-0MVGDUUV3001XFRJ` → exactly today's free-slot-only behaviour (no new
configuration knob: the pacing follows the proxy's own cap and budget).
Malformed gate counters (`local_prefills_in_flight`,
`local_max_concurrent_prefills`, `prefill_gate_waiters`) fail closed (poll
treated as busy); malformed ETA fields are advisory and ignored. Every
polled decision entry records `prefillsInFlight`, `maxConcurrentPrefills`,
`prefillGateWaiters`, `prefillBudgetSeconds`, `queueEtaSeconds`,
`queueEtaOccupancySeconds`, `queueEtaBusySlots`, `prefillEtaCalibrated` and
the per-slot `slotPrefillEtaSeconds` so a paced tick is diagnosable from the
log alone.

**Local capacity reservation** (LP-0MVIKPCSG002B0NL, parent
WL-0MVIKRFP0005JDL8 slice C2) — polling the status endpoint and then launching
was racy: two herdr instances could both observe the same idle window and both
launch, while the proxy's serialised prefill gate admitted only one. The worker
therefore claims capacity atomically: after winning the CAS claim and **before**
the success marker and the pane spawn it sends one
`POST {proxyUrl}/llama/local/reserve` with
`{ expected_tokens, priority: "background", cache_state: "unknown" }`.

- **Granted** (`200 { ticket_id, ttl_s }`) → the pane launches carrying the
  ticket: `send-to-pi.sh --reservation-ticket <id>` injects
  `PI_LOCAL_RESERVATION_TICKET` into the pane process, so the session's first
  request carries `X-Local-Reservation` (the header injection itself is the
  per-turn preference slice, parent AC4). The dispatch marker records
  `reservationTicketId` / `reservationGrantedAt`.
- **Refused** (`429 { reason, retry_after_s }`) → **no launch**: the tick
  defers by `retry_after_s`, the claim is rolled back (the item is re-selectable
  next idle period) and the decision entry records the proxy's reason,
  `admit: false`, `retryAfterS` and `projectedWaitS`.
- **Absent / 500 / timeout / malformed** → fail open: exactly today's polling
  behaviour, no ticket, no header, no retry loop. An older proxy is fully
  supported.

The call rides the existing single-flight status-poll cadence (at most one
reserve request per poll, no new timer), never raises the free-slot budget and
never bypasses the fail-closed `slots-unavailable` / `capacity-saturated` /
prefill-gate checks that run earlier in the tick. A ticket is single-use: if it
cannot be forwarded (marker/spawn failure) it is recorded as
`reservationReleased` and dropped — never reused or leaked. See
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#local-capacity-reservation-lp-0mvikpcsg002b0nl-parent-wl-0mvikrfp0005jdl8-slice-c2).

**One launch per idle window** (parent WL-0MVIKRFP0005JDL8 AC3, slice C3) — the
reservation is the cross-instance arbiter (one atomic grant per window), and a
per-instance fence makes the same rule hold within one dispatcher. A freshly
launched pane takes seconds to start prefilling, so the next polls can still
report the PRE-launch `local_prefills_in_flight`; launching off that stale
headroom would spend the window twice. The worker therefore admits a further
launch only when a **fresh status tick shows the launched prefill registered**
(`local_prefills_in_flight` advanced past the admission value, and headroom
exists again — `in_flight < cap`) **and a new ticket is granted for that
specific launch**. A second launch from the same window is refused with decision
reason `idle-window-spent` (header token `window-spent`) before any reserve
request or spawn; the fence is inert when the proxy serves no prefill counters
or the cap is `0`, releases when the window ends, and self-releases after a
5-minute grace so a pane that never prefilled cannot wedge the dispatcher. It
runs before BOTH dispatch paths (coordination-leader and own-backlog), holds no
distributed lock and never admits a dispatch the per-slot / saturated / prefill
gates refuse. A reservation refusal is recorded under the distinct token
`reservation-lost` (`reservation-refused` reason, with the proxy's own reason in
`reservationReason`, plus `admit: false` / `retryAfterS` / `projectedWaitS`), so
a lost race is distinguishable from herdr's own `prefill-gate` / `prefill-cap`
pacing in the header alone. See
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#one-launch-per-idle-window-parent-wl-0mvikrfp0005jdl8-ac3-slice-c3).

**Per-tier free-slot minimums** (parent WL-0MT32F90V008UAD2 AC3) — at
selection time, against the latest polled status, each dispatch tier
additionally requires a minimum number of free slots (independent of the
idle-duration gate): the **audit** tier needs **≥ 2 free slots** (a parent
audit's Phase 2 children require up to 2 local slots at `AUDIT_PHASE2_PARALLELISM=2`;
the sequential `AUDIT_PHASE2_PARALLELISM=1` case needs just 1), while the
single-pane tiers (scheduled prompts, critical, implement, plan, intake)
need **≥ 1 free slot**. An unmet minimum skips that tier to the next
eligible one — an ineligible skip, never a three-strike error and never an
empty-backlog cooldown (mirrors the code-freeze skip).

**Leaf-aware audit minimum (parent WL-0MSORQ8Y4004YT63, leaf = 1 slot,
parent = `DOWNTIME_AUDIT_MIN_FREE_SLOTS`).** The audit tier's slot
requirement now depends on the candidate's **scope**: a **leaf** (an item
with **no children**) is audited by a single Pi session, so one free slot
suffices — `DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS` (shipped default `1`); a
**parent** (≥ 1 child, the audit's Phase 2 fan-out) still needs the full
`DOWNTIME_AUDIT_MIN_FREE_SLOTS` (shipped default `2`). The scope comes from
`wl show <id> --children --json` (`getAuditCandidateScope`) classified by
`classifyAuditScope` — **fail-closed** (parent AC1): only an explicit,
trusted `'leaf'` relaxes the gate; a `parent`, or any untrustworthy lookup
(`{ok:false}` result, timeout, missing/malformed `children` payload,
non-root candidate, or a missing scope dependency) keeps the parent
minimum, so an unreadable children query can never loosen dispatch.
The lookup runs **only** inside the leaf band (`isLeafAuditSlotBand`,
`DOWNTIME_LEAF_AUDIT_MIN_FREE_SLOTS <= freeSlots <
DOWNTIME_AUDIT_MIN_FREE_SLOTS` — with the shipped constants exactly one
free slot): at/above the parent minimum the gate is satisfied with **no**
extra `wl` call (AC1), and below the leaf minimum no audit can run. The
same per-item gate (`auditItemEligible`) is the single definition shared
by every selection path — the Herdr-head filter, the critical-first scan
and the legacy tier chain agree on the decision for a given
candidate/free-slot pair (AC3). In the leaf band the tick then waits for
that single slot to be continuously free for the full idle threshold and
admits ONE pinned leaf audit (`leaf-audit-admission`), reserving the slot
for that item alone (pin reason `leaf-audit-pin-hold`, a neutral skip —
never `no-candidate`) — the band → scope lookup → pin admission sequence
and its coordination-path twin are documented in
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#leaf-aware-audit-dispatch-parent-wl-0msorq8y4004yt63).

**Per-slot identity dependency (now met).** The leaf allowance and the
tick's "same N slots continuously free" guarantee both consume the per-slot
detail `slots: [{slot_id, is_processing}]` served by the proxy — the
proxy-side dependency LP-0MSORPUMX002LLIA is **resolved**: herdr trusts
the per-slot payload per the fail-closed contract WL-0MUXVPXAZ005RESW, and
same-slot stability is guaranteed by the existing per-slot idle tracker
(WL-0MSG7P9N8009PCKG). See the *Opt-in race-accepting toggle* setting for
the documented exception to the idle-threshold wait.

**Dispatch behaviour** — once idle has been continuous for the threshold, the
worker first runs `wl list --status completed --stage in_review --root-only
--json` and selects the first completed/in_review **root** item (no parent —
child/sub-task items are excluded server-side by `--root-only`, so only
**root** items are ever dispatched for audit; WL-0MSTLFW14000KPEC — a root
item with **no children** is a *leaf* and dispatches on the single-slot
leaf minimum, see *Leaf-aware audit minimum* above) **without**
a valid audit that was
**modified within the last 7 days** (`updatedAt` recency window; a candidate
with a missing `updatedAt` is still selected — recency cannot be verified —
while an unparseable one is skipped), dispatching `/skill:audit <id>` (pane
named `Downtime audit`). The audit tier additionally applies the
**dispatched-marker exclusion** (WL-0MSLIY8ZR004QUSY): an item the downtime
worker has already dispatched for `/skill:audit` (a `kind:audit` entry in
`.worklog/downtime-dispatches.log`) is never re-selected while it still
lacks a fresh audit — closing the loop where a dispatched audit run reverts
the item to completed/in_review without recording a fresh audit. The
exclusion composes with the freshness rule: a *fresh* audit since the
dispatch still governs (fresh → not a candidate). A missing or unreadable
log is treated as empty (fail-safe), so audit dispatch keeps working on a
fresh worklog. Every dispatch tier — audit, critical, implement, plan,
and intake — additionally excludes items with `needsProducerReview === true`
(WL-0MTIAL65N004T22F): items flagged for producer review are never
auto-dispatched (the `r p r` chord / `wl update --needs-producer-review true`),
so the worker never consumes local slots on items awaiting a human decision.
Absent/false/undefined → dispatchable (`=== true` only). Clearing the flag
makes the item dispatchable again on the next idle poll.

> **Single-active-audit guarantee (WL-0MT3PHW4I002SNOV; host-wide cap
> generalised by WL-0MVXY0XPF006YUHA F2; proxy-derived by WL-0MW95GBEG005ERHS):**
> exactly one audit is dispatched at a time during downtime dispatch by
> **default** — strictly sequential, never fan-out across candidates. The
> **proxy-owned audit budget** is the outermost audit-concurrency gate
> (see *Host-wide dispatch budget* above): the proxy owns the cap and the live
> audit-lease registry, and herdr reads its verdict from
> `GET {proxyUrl}/llama/local/audit/availability`, refusing with
> `audit-budget-saturated` (or `audit-budget-unknown` when the read fails
> closed). A leaked proxy lease that keeps a slot busy while the local ledger
> is empty is detected past a bounded grace window and self-healed (or
> escalated as `audit-budget-leak-escalated`), so the tier cannot starve
> indefinitely on a stuck lease. The local ledger's audit entries are
> **observability only** — they can never refuse an audit; `budget.json` `maxAudit` is only the one-release
> legacy cap (`HERDR_AUDIT_LOCAL_BUDGET=1`). Beneath the proxy gate, before the
> audit tier selects a candidate, the worker runs the host-wide audit-budget
> check (`getActiveAudit`, which reads the proxy availability first and the
> per-worklog dispatch log beneath it): it reads the shared
> `.worklog/downtime-dispatches.log`
> (the cross-instance source of truth — an audit dispatched by ANY
> instance, leader or not, is seen here) and keeps only `kind:audit`
> markers dispatched within the last **2 hours**
> (`DOWNTIME_AUDIT_STALE_WINDOW_MS`). A marker older than the window is
> **stale** — the audit pane may have crashed without updating the work
> item — and is ignored, so a NEW audit dispatch can proceed. The non-stale
> marker ids are intersected with a single `wl list --status in_progress
> --json` query: when a marker maps to an item still `in_progress`
> (dispatched but not yet completed/reviewed), an audit is **in flight**
> and the audit tier is skipped, falling through to the implement tier. The
> skip is logged as reason `audit-in-flight` (never `no-candidate`, so the
> empty-backlog cooldown is not entered while an audit runs — mirrors the
> code-freeze skip) and the worker re-checks on the next idle tick.
> **Fail-open:** if the check cannot complete (e.g. worklog query failure),
> the audit tier is skipped and dispatch falls through to the next tier —
> all dispatch is never blocked by an unanswerable check (a check failure
> with an otherwise empty backlog reports a wl-error strike, never a false
> no-candidate). Only the elected leader dispatches audits (unchanged —
> the check lives in the audit-tier dispatch path with no new
> instance-local state, so non-leader instances never dispatch audits).

> **Bounded audit fan-out (WL-0MSORQ1RG005DGUS, fixed serial by
> WL-0MVE1NZ4J000H5NH AC5):** dispatched panes run with
> `AUDIT_PHASE2_PARALLELISM=1` in the pane environment (inherited by the pi
> process via `send-to-pi.sh`). Audit Phase 2 child deep-analysis therefore
> runs strictly sequentially, so a parent audit needs exactly **2 local
> slots** (parent + at most one child). The former mode-aware `'2'` selection
> was retired together with the proxy's fast/cheap operating mode. Interactive
> (non-downtime) panes are unaffected.

> **Depth-aware audit batching (parent WL-0MVEDM8OT007WDRS):** by default a
> deep audit queue is drained in **sequential batches within one idle
> window** — after a successful audit dispatch, when the audit-eligible depth
> is at/above `browseItemCount` and `downtimeAuditBatchMax > 1`, the worker
> defers only its *own* post-dispatch idle reset and re-checks every gate
> (idle duration, ≥ 2 free slots, slot ownership, contention, code freeze,
> active-audit budget gate, single-flight) before the next continuation. Each
> continuation selects a **distinct** item (dispatched-marker + batch-local
> exclusion) and any non-`dispatched` outcome ends the batch. A busy poll
> (including the audit pane's own proxy activity) resets the idle run and ends
> the batch window, so the batch never relaxes the idle-duration gate. The
> guarantee above is unchanged: with the proxy's default audit cap of one
> lease, exactly one audit runs at a time, and batching is not concurrency
> relaxation. In
> coordination mode the leader continues
> from its own Herdr head and defers its own-backlog leadership hand-off to
> batch end. Set `downtimeAuditBatchMax` to `1` to restore
> single-dispatch-per-window behaviour. See `docs/dev/downtime-dispatcher.md`
> → *Depth-aware audit batching*.

> **Audit-tier error channel (WL-0MSLWJ2KP0002SV0):** the audit lookup
> resolves through the same `DowntimeNextResult` error channel as the
> plan/intake tiers. A `wl`/CLI failure or unparseable output is `{ok:false}`
> — a CLI-error strike, never a `null` that is indistinguishable from a
> genuinely empty audit tier — so a persistently broken audit query fails
> closed to busy (the three-strike rule pauses the worker and logs the
> error) instead of silently falling through to the plan tier looking
> healthy with audit dispatch disabled forever. A genuinely empty audit
> tier (`{ok:true, candidate:null}`) falls through to the implement tier
> exactly as before.

> **Audit-tier selection note (WL-0MSTLFW14000KPEC):** the audit tier keeps
> its `wl list --status completed --stage in_review --json` selection rather
> than converting to `wl next --stage in_review`, but now applies
> `--root-only` so only **parent** items are audit candidates — completed
> children are never dispatched for `/skill:audit` independently (the
> producer reviews deliverable units, and a parent audit covers its
> children). This reverses the earlier WL-0MSMAIP5F003WAGG decision to
> include completed children in the audit tier. `wl next` conversion remains
> scoped to the implement tier only (AC5 escape hatch — decision recorded).
> As a belt-and-suspenders guard (WL-0MUBVH8QG0020H9L), `selectAuditCandidate`
> also drops any candidate carrying a `parentId`, so even a leaking or faulty
> non-root-only response can never dispatch a child independently.

If no scheduled prompt is due, it runs the **critical-first tier** (see below);
if no critical candidate, it runs `wl next --stage intake_complete
--json` and dispatches `/skill:plan <id>`; if no such item it runs `wl next
--stage idea --json` and dispatches `/skill:intake <id>`; if all five are
empty nothing is dispatched. A `wl`/CLI error on the `intake_complete` lookup
does **not** skip the `idea` lookup — a tier-3 candidate can still dispatch.
The item is claimed (`wl update <id> --status in_progress`) *before* the pane
spawns, so it appears in-progress immediately and a second pane's `wl next`
cannot select it. Panes are named `Downtime audit` / `Downtime implement` /
`Downtime plan` /
`Downtime intake` (scheduled prompts: `Downtime <entry id>`), opened
with `--no-focus` (visible, never steals focus), `--cwd <worklog root>` and
`--model <downtimeModel>`.

**Implement tier (WL-0MSMAYPQP001FLR6)** — after the audit tier, the worker
runs `wl next --stage plan_complete --risk low --effort small -n 10 --json`
and selects the first candidate that is `status: open` (wl next keeps
completed epics under a stage filter — the implement tier filters them out
client-side), re-verifying the risk/effort thresholds fail-closed (only risk
exactly `Low`; effort `Small`/`Extra Small`/`XS`; unset values never match),
and excluding items already dispatched for `/skill:implement` (a `kind:
implement` entry in `.worklog/downtime-dispatches.log` — AC6 dispatched-
marker exclusion, same pattern as the audit tier). Dependency-blocked items
are excluded by `wl next` itself. Dispatch is `/skill:implement <id>` (pane
named `Downtime implement`). A `wl`/CLI error or empty result at the
implement tier is fail-closed (never a candidate) and does **not**
short-circuit the plan/intake fallback (AC5/AC6).

**Critical-first tier (WL-0MT3FM8VA005XBHE)** — after the audit tier and
BEFORE the non-critical implement/plan/intake tiers, the worker looks up the
highest-priority open **critical** item at ANY stage via `wl list --priority
critical --status open --json` (which — unlike `wl next` — does NOT exclude
dependency-blocked items) and dispatches it with the stage-appropriate skill:
`idea` → `/skill:intake <id>`, `intake_complete` → `/skill:plan <id>`, and
`plan_complete` → `/skill:implement <id>`. Selection is deterministic
(WL-0MSSRED76008LGB6 round-robin over the `critical` priority group). The
critical tier consults its lookup on EVERY dispatch — including during a
code freeze — and resolves through the same `DowntimeNextResult` error
channel as the audit/plan/intake tiers: `{ok:true, candidate:null}` is a
GENUINELY empty critical tier and falls through to the non-critical tiers;
`{ok:false}` is a `wl`/parse failure — a CLI-error strike, never a silent
fall-through (a broken critical lookup can never masquerade as "no critical
work" and quietly disable the tier). It needs **≥ 1 free slot** (single-pane
tier, parent WL-0MT32F90V008UAD2 AC3).

Three decision points govern the critical tier (Q1/Q2/Q3):

- **Freeze split-by-skill (Q1, WL-0MSQ0RPQP00636JY composition)** — while
the code-freeze marker is frozen OR ambiguous (fail-closed), a critical
`plan_complete` (implement-kind) candidate is SKIPPED — no new code changes
land mid-release — but critical `idea`/`intake_complete` (intake/plan-kind)
candidates STILL dispatch: prep work (intake/plan) is low-risk and allowed
during a freeze, exactly matching the non-critical plan/intake tiers.
- **Caps retention (Q2)** — a critical `plan_complete` item dispatches with
`/skill:implement` only when risk ≤ Medium AND effort ≤ Medium (the caps
from the F2 selection guard); an above-caps critical item is not a
valid candidate and the tier falls through.
- **Dependency-frontier dispatch (Q3)** — when the selected critical item is
dependency-blocked (`wl dep list <id>` outbound `depends-on` edges — a
candidate's blockers), the worker follows the blocking chain to the nearest
OPEN blocker and dispatches THAT blocker with its OWN stage-appropriate
skill (intake/plan/implement). The chain bottoms (blocker closed,
non-dispatchable stage, above-caps, or a cycle — bounded) → no frontier
candidate → the tier falls through to the non-critical order.

The same dependency-frontier rule is enforced on the production **Herdr-head**
paths, so a blocked critical item is never dispatched or offered at itself
there either (WL-0MWWMPBL8003X59M): the direct dispatcher
(`dispatchFromHerdrList`) and the coordination offer computation
(`computeMostImportantItem`) both resolve every critical candidate through the
shared `resolveHeadDependencyFrontier` guard, and the own-backlog fallback /
audit-batch continuation / registered-root sweep (`dispatchFromOwnHead`) skip
a dependency-blocked critical item. **The invariant: the worklist display
still includes dependency-blocked items (the operator must see why an item is
waiting), but dispatch never targets one — on every path.** A `wl dep list`
failure fails closed (no dispatch this tick) with the stable
`dependency-lookup-failed` reason, never a silent wrong target.

A blocker whose id belongs to a **sibling project's** store (a foreign /
cross-project edge) is read from the `wl dep list` edge itself, never from
`wl show` (WL-0MXFE9LYA0064APG): the sibling item is invisible to this store,
so a `wl show` could only fail and would wrongly report
`dependency-lookup-failed` for a perfectly resolvable edge. `wl dep list`
already reports the foreign target's own `status`/`stage`, so a
`foreign: true` edge with `foreign_dependency: resolved` (or `unresolved`,
reported `deleted` — treated as terminal) is answered from those fields:
terminal → dispatch proceeds, live → `dependency-blocked`. Only an
`unavailable` (or absent) foreign resolution — the resolution itself is
untrustworthy, not merely foreign — still fails closed with
`dependency-lookup-failed`. Local edges keep the `wl show` enrichment.

The critical dispatch flows through the same `dispatchClaimedTier` pipeline
as every other tier — CAS claim (with the stage-appropriate `TIER_EXPECTED`
entry, stale-claim aborts), dispatched-marker write before spawn, then the
pane — so the claim-CAS, dispatched-marker change-guard, and single-flight
guards compose unchanged. The rolling-log kind is the skill-mapped
`implement`/`plan`/`intake` (never a distinct critical kind), keeping the
change-guard and observability consistent.

**Round-robin tie-break (WL-0MSSRED76008LGB6)** — within each dispatch tier,
candidates sharing the **same priority level** (critical/high/medium/low —
the grouping key, not sortIndex) are rotated round-robin using a shared,
durable cursor persisted at `.worklog/downtime-round-robin.json`. The cursor
is advanced (and persisted) on each selection, so repeated dispatches of a
tied group never always pick the same item, and two herdr instances selecting
from the same group pick different items once the cursor has advanced. The
file is the source of truth for cross-instance coordination — each selection
re-reads it. Fail-open conventions: a missing, unreadable, or corrupt cursor
file degrades to the pre-rotation sortIndex order (no rotation), and a
cursor-write failure is tolerated (the dispatched-marker in
`.worklog/downtime-dispatches.log` remains the authoritative guard against
re-dispatch). A single-member priority group needs no rotation.

**Probe jitter (WL-0MSSRED76008LGB6)** — the downtime task's effective poll
interval is jittered ±50% of the configured `downtimePollIntervalMs` on every
reschedule (the scheduler's `getIntervalMs` hook recomputes a fresh value per
tick), so two instances with identical configuration do not probe in
lockstep — other machines get a fair chance to win the dispatch race. The
jitter factor is clamped to `[0.5×, 1.5×]` of the configured interval.

### Interactive pane placement (work-item-ID tabs)

Interactive dispatch from the worklist — an agent command (`/skill:*`,
`/intake`, `/plan`, `/prompt:`) or a shell/command-output command (`!!`/`!`
or a plain command) that carries a work-item ID — opens its pane in a **tab
labelled with the exact work-item ID**, in the **invoking pane's current
workspace** (WL-0MUYI3JAO002BTNL, parent WL-0MUKZGEQ2007FECS). This groups
all of one item's panes together and mirrors the automated downtime
dispatcher's item-ID tabs (see [Downtime worker](#downtime-worker-local-llm-idle-dispatch)),
with three deliberate differences:

- **Current workspace, not project workspace** — the item tab lives in the
  workspace of the pane that invoked the shortcut. The plugin reads
  `HERDR_WORKSPACE_ID` from its environment and falls back to the workspace
  component of `HERDR_PANE_ID`; there is no `/proc`-based project
  resolution on this path.
- **Fail-open** — if the item tab cannot be resolved or created (no work-item
  ID, no workspace id, provisioning error), the dispatch falls back to
  today's current-pane split. The operator's dispatch is never dropped or
  blocked. (Tab provisioning itself stays fail-closed internally: it never
  places the pane in a wrong tab.) The automated downtime path, by contrast,
  is fail-closed (`anchor-unavailable`).
- **Both channels** — the placement applies to agent panes (`send-to-pi.sh`)
  **and** to shell/command-output panes (`run-in-pane.sh`), which gained a
  `--anchor <paneId>` flag mirroring `send-to-pi.sh` (with `--anchor` it runs
  `herdr pane split --pane <id>` instead of `--current`).

Semantics:

- **Create on first use, reuse thereafter** — the tab label is the key
  (`herdr tab list`); the shared `getItemTabAnchor` helper creates the tab
  under the coordination lock with a double-check, and a second dispatch for
  the same workspace + item adds a pane to the existing tab rather than
  creating a duplicate.
- **Placement: left of the Worklog/extensions tab** (WL-0MVZ88G51004IYHW) —
  herdr's `tab create` appends a new tab at the right end of the tab row.
  For a **freshly created** interactive item tab, the plugin then repositions
  it immediately to the **left of the extensions/Worklog tab** (the tab that
  hosts the `Work Items` plugin pane, or failing that a tab labelled
  `Worklog`). Repositioning goes through the herdr socket API `tab.move`
  (`insert_index` = the extensions tab's index) because herdr 0.9.5 has no
  `tab move` CLI subcommand. This is **fail-open**: if the extensions tab
  cannot be resolved (absent, ambiguous, unreadable) or the move fails, the
  tab simply stays at herdr's default right-side position — the dispatch is
  never blocked or dropped. **Adopted (reused) tabs are never moved** — a
  reused tab's position is the operator's own arrangement. Automated
  (downtime dispatcher) tabs keep today's right-side placement unchanged.
- **Ship release tab** (WL-0MW6FIZYI0003QEU) — the Ship It shortcut
  (`/skill:ship release`) is a **global** command carrying no work-item ID,
  so it would otherwise fall back to the current-pane split. On this path
  only, the plugin substitutes the literal tab label **`Ship`** for the
  missing item ID and reuses the same create-or-reuse machinery: the release
  pane lands in a `Ship` tab (created on first use, reused thereafter),
  placed left of the extensions tab when fresh, and the release pane is
  focused/zoomed on open (`--focus`). A second Ship command while the first
  release is still live in the `Ship` tab is rejected by the Ship Guard (see
  [Ship It confirmation dialog](#ship-it-confirmation-dialog)).
- **No-ID panes unchanged** — commands with no work-item association (the
  unbound **Open Pi Agent** action, the `P n` blank-prompt session, generic
  commands) still split the current pane in the current tab. The Ship
  release is the only no-ID command with an explicit tab label.
- **Root-pane cleanup** — when a dispatch creates a fresh item tab, the
  tab's placeholder root pane (used only as the first split anchor) is closed
  once the new pane has spawned. Cleanup is **fail-safe** (the anchor is
  closed only when liveness positively confirms it is not a live tracked
  pi/shell pane — a reused tab's live pane survives; unknown liveness leaves
  it open) and **fail-open** (an error never blocks or changes the dispatch).
  A later dispatch for the same item reuses the surviving pane as the split
  anchor.
- **No focus stealing** — item tabs are created with `--no-focus` and the
  existing no-focus dispatch default is preserved, so the selection list
  keeps the keyboard focus.
- **No orphaned pane on a refused dispatch** — an agent dispatch provisions
  its item tab only **after** the host-budget gate has admitted it
  (`resolveInteractiveItemAnchorAfterAdmission`, WL-0MW5JE0SZ0057K30), so
  cancelling the over-quota dialog leaves no empty tab behind; a background
  (`open_pane: false`) dispatch provisions none either. The shell/command
  routes have no admission gate and resolve the anchor directly.

See [docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#interactive-dispatch-pane-placement-wl-0muyi3jao002btnl)
for the implementation-level detail and the automated-vs-interactive
comparison.

### Pane-closure reaper (WL-0MUJL1NAH0042GOS)

Agent panes launched in Herdr run `pi` in interactive mode. A skill that
finishes emits a `</end_session>` marker in its final report, but nothing
consumed it, so completed panes (and their ~200 MB `pi` processes) lingered
indefinitely. The pane-closure reaper closes settled or abandoned panes
programmatically.

**Shared classifier (`packages/herdr/src/pane-close.ts`).** A pure module
that both the reaper and the `pane-triage` skill consume, so the two
mechanisms cannot diverge:

- `classifySession(sample, opts?) → { close, reasonCode, reasonSnapshot }`
  — `reasonSnapshot` is a full state snapshot (kind, agent state, idle
  duration, item stage, `needsProducerReview`, invoking-pane/live-children
  flags, activity signals, grace-period status, idle threshold) captured for
  every outcome so a close can be explained from the log alone.
- `extractFinalAssistantText(entries) → string` — the `.trimEnd()`-ed final
  assistant text; marker detection requires `</end_session>` as a line in the
  final assistant message — either its last content, or immediately followed
  by the documented closing `<work-item-id>: <one-line summary>` line (a
  marker quoted mid-line or followed by anything else does not match)
- `SessionSample` fields: `lastAssistantText`, `agentProcessAlive`, `idleMs`,
  `kind`, `needsProducerReview`, `isInvokingPane`, `childProcessCount`,
  `ageSinceDispatchMs` (optional; age since first dispatch),
  `hasRecentFileModifications` / `hasActiveNetworkConnections` (optional;
  active-agent signals)
- `DEFAULT_IDLE_THRESHOLD_MS = 30 min`

**Decision order (first match wins):**

1. Never-close guards — `implement` pane, `needsProducerReview`, invoking
   pane, live children.
2. Within the grace window since first dispatch → **no close**
   (`grace-period`); disabled when the grace period is `0` or the pane age is
   unknown.
3. Marker at the end of the final assistant message → close (`marker`).
4. Agent process gone → **no close** (`dead-agent`) — operator may need to
   read final output.
5. Recent file modifications or active network connections → **no close**
   (`active`), even when idle exceeds the threshold.
6. Agent alive but idle beyond the threshold → close (`idle-threshold`);
   disabled when threshold ≤ 0.
7. Otherwise → keep (`active`).

**Reaper orchestration (`pane-close-reaper.ts`).** `runReaper(deps, options)`
scans panes, classifies each, closes eligible panes, and appends one JSONL
row per evaluated pane to the per-run diagnostic ledger (default
`.worklog/pane-close-ledger.jsonl`); each row carries the decision's
`reasonSnapshot` alongside the decision and timestamp. A **successful** close
additionally performs its three side effects in one per-pane block — the
host-budget release, the proxy audit-lease release (for an `audit` pane) and
the rolling-log `entryType:'pane-close'` record (WL-0MWJ7QYX0001KAQX AC1). The
reaper is the only ACTIVE close path, so that record — the input to the
non-terminal cooldown and the recent-dispatch view, and (via
the pane ids it carries) the cross-run idempotency key — has exactly one
production writer; the disabled dispatch monitor's writer never runs. A dry
run or a failed close writes no close record and releases nothing. I/O is
injected via `ReaperDeps` (`listPanes`, `closePane`, `terminateProcessGroup`)
so the orchestration is fully testable.
`runReaperCli(deps, argv)` is the CLI entrypoint and accepts `--dry-run`,
`--threshold-minutes <n>` and `--ledger <path>`.

**Scheduling (`pane-close-scheduler.ts`).** The downtime worker runs the
reaper on its tick at most once per `PANE_CLOSE_REAPER_INTERVAL_MS`
(default 60 s), gated by `paneCloseEnabled`. `runScheduledPaneClose` is a
complete no-op when disabled; a throw is caught and logged so the reaper can
never crash the worker.

**Configuration** (`~/.config/herdr/worklog-plugin.json`):

| Key | Default | Meaning |
|-----|---------|---------|
| `paneCloseEnabled` | `true` | Master on/off switch for automatic pane closure. |
| `paneCloseIdleThresholdMinutes` | `0` | Marker-less idle threshold in minutes; `0` = never close on idle (clamped [0, 1440]). |
| `paneCloseGracePeriodMinutes` | `5` | Minimum pane age in minutes since first dispatch before it is eligible for auto-close (clamped [1, 1440]). Gives the agent time to start working. |

**Child processes (`process-group.ts`).** On close, the pane's session-scoped
process group is torn down (SIGTERM → grace → SIGKILL) so spawned children
(audit/plan runners) are never reparented to PID 1.

**Interaction with the dispatch monitor (`pane-lifecycle.ts`) — DISABLED
(WL-0MUMEKDK0008LKH8).** The dispatch monitor (`WL-0MU308WSF0002JWN`) used to
close *dispatched* panes recorded in `.worklog/downtime-dispatches.log` and
already excluded `implement` panes. It was observed to close panes prematurely
and to race with the reaper — the two share only a non-atomic idempotency key,
so a pane could be closed twice — so it is switched off
(`PANE_LIFECYCLE_MONITOR_ENABLED` is `false`) and the scheduled reaper is the
only active auto-close path. Its `recordPaneClose` writer is therefore also
dead code in production: the reaper owns the rolling-log pane-close record and
the releases, and a future monitor redesign must fold onto the reaper rather
than re-enable this path. The classifier and its unit tests are retained for
that redesign; do not re-enable it without first reworking the double-close
race. The reaper still skips pane ids already recorded as handled in the
dispatch log (its own close records plus any historical monitor entries).
Headless (JSON/RPC) modes are unaffected — closure is only performed by the
scheduled reaper over Herdr panes.

**`pane-triage` skill reuse.** The approval-gated `pane-triage` skill
(`WL-0MUJMXVPO0016DZM`) consumes `classifySession` / `extractFinalAssistantText`
from this module rather than re-deriving idle state from the session log.

### Per-turn local preference (`X-Local-Preference`) and route log (WL-0MVLJTV03000KIQZ)

The llama-proxy accepts a **per-request locality preference** and reports the
route it actually took. Herdr conveys the policy **per spawn**, and the
Worklog pi extension turns it into the request header and the route log — so
an agent turn either gets a local route or receives an immediate, recorded
fallback decision instead of a silent ~120 s proxy-side wait.

| Direction | Header | Meaning |
|---|---|---|
| request | `X-Local-Preference: local-preferred` | Work the operator marks local-first — the prompt stays local while it fits and is deferred with a retryable 429 (`Retry-After`) when the local slot is contended, never silently sent remote |
| request | `X-Local-Preference: remote-ok` | Background work — may go remote without queuing local capacity |
| response | `X-Local-Route` | The route the proxy took (e.g. `local`, `remote:<provider>`) |
| response | `X-Local-Fallback-Reason` | Why the request left the local route (e.g. `queue-full`, `stall_after_reasoning`) |

- **Policy knob.** `downtimeLocalPreference` (default `local-preferred` since
  WL-0MXNWTM1O000V03P; it was `remote-ok` after WL-0MVNUHWH500196K1, now the
  explicit per-deployment opt-out) governs downtime-dispatched panes.
  Scheduled-prompt panes and headless background dispatches default to
  `remote-ok` (unattended work never queues local capacity) and inherit an
  explicit knob — so a `local-preferred` deployment also makes scheduled work
  local-preferred. Interactive panes carry
  no preference unless the operator exports `HERDR_LOCAL_PREFERENCE`
  themselves.
- **Removed value (WL-0MVSI1RX2005O9NE).** `local-only` is no longer accepted on
  any input surface (the setting, `--local-preference`, or the pane env). It is
  **not** aliased to `local-preferred`: reads clamp it to the current default
  and drop its explicitness, and `send-to-pi.sh` warns and drops it. Migration
  is a one-line settings edit — `downtimeLocalPreference: 'local-preferred'`.
- **Precedence (WL-0MVNUIW77000VYAX).** Explicit persisted setting > priority
  rule > deployment default. When the operator persists a valid
  `downtimeLocalPreference`, it is forwarded for every dispatch regardless of
  priority. When the key is absent, a **`low`-priority** candidate is
  dispatched `local-preferred` (cheap work absorbs local contention instead of
  consuming remote capacity); `medium`/`high`/`critical` keep the deployment
  default `local-preferred`, while scheduled prompts (no work item, therefore
  no priority) keep `BACKGROUND_LOCAL_PREFERENCE` `remote-ok` unless the
  operator persisted a setting. The resolution happens once in
  `dispatchClaimedTier`, so the
  coordination offer, registered-root sweep, own-backlog fallback,
  audit-batch continuation, critical-first/normal scan and the legacy tier
  chain all agree.
  Explicitness is derived by `loadSettings`
  (`downtimeLocalPreferenceExplicit`) and never persisted; the persisted
  alphabet and the `X-Local-Preference` wire contract are both
  `local-preferred | remote-ok`.
- **Marker evidence.** Each dispatch marker records the resolved
  `localPreference` plus a `localPreferenceReason` (`operator-setting` |
  `priority-low` | `default`), so the route log's `preference` value can be
  traced to the rule that produced it. Legacy callers that pass a preference
  without the mode opt-in add no marker fields, and readers ignore
  unknown/absent fields.
- **Transport.** `send-to-pi.sh --local-preference <local-preferred|remote-ok>`
  injects `exec env HERDR_LOCAL_PREFERENCE=<value> bash run-pi-agent.sh …`;
  the headless path sets it directly on the spawn environment. An absent or
  invalid value — including the removed `local-only` — omits the env var and
  warns where applicable, so the pane launch stays byte-identical to
  the pre-feature behaviour. The pane-spawn helper never **inherits** the
  launcher's own `HERDR_LOCAL_PREFERENCE`/`PI_LOCAL_RESERVATION_TICKET`: it
  strips both from the inherited environment and re-adds them only from the
  resolved dispatch decision (WL-0MVP643Q4007BZJ8), so a worker running inside
  a `local-preferred` pane cannot force every child pane local-preferred.
- **Header injection + route capture.** The Worklog pi extension
  (`packages/tui/extensions/local-preference/`) reads the env var on every
  provider request (never cached, so a re-launched pane is never stale) and
  sets `X-Local-Preference` through `before_provider_headers`; on
  `after_provider_response` it parses `X-Local-Route` /
  `X-Local-Fallback-Reason` and appends one bounded JSONL line per response to
  `<cwd>/.worklog/local-route.log` (rolling, capped at 2000 entries).
- **Route-log line.** `{ at, sessionId, preference, route, fallbackReason,
  model, ticket? }` — the pi session id and, when one was forwarded, the
  reservation ticket (`PI_LOCAL_RESERVATION_TICKET`), so a dispatcher decision
  recorded in `.worklog/downtime-dispatches.log` (which records
  `reservationTicketId`) can be correlated with the turns it produced. No
  secrets/PII are written; the log is a per-root local artefact.
- **Fail-open (no behaviour change without the feature).** No knob set → no
  header, no route log, requests byte-identical to today. An older proxy that
  serves no route headers → no log entry. A capture/write failure, a missing
  `.worklog` directory or a stale context never throws into a turn.

Tests: `packages/tui/extensions/local-preference/local-preference.test.ts`
(pure module + hook behaviour, both preference values, the unset case, route
parsing and the bounded log), `packages/herdr/src/local-preference.test.ts`
(policy defaults/clamp plus the priority resolver and precedence table),
`packages/herdr/src/downtime-worker.reserve.test.ts` (pane-arg/env forwarding
and low-vs-high priority resolution + marker fields),
`packages/herdr/src/coordination-dispatch.test.ts` (offer, own-backlog
fallback and audit-batch continuation inheritance),
`tests/herdr/send-to-pi.test.ts` (`--local-preference` passthrough, both
values, invalid/absent fail-open) and `tests/herdr/settings.test.ts` (setting
default + clamp; the derived explicitness signal is covered in
`packages/herdr/src/settings.test.ts`).

### Request priority (per-request `X-Priority`)

The llama-proxy retired its global **fast/cheap** operating mode. Cost and
urgency are now expressed **per request** through the `X-Priority` request
header (`low` | `medium` | `high`; absent → the proxy applies its own
`medium` default and reports the effective value back in
`X-Priority-Applied`). Herdr has no mode to switch: it maps the dispatched
work item's priority onto a request priority and hands it to the launched pi
session as the **pane-launch environment variable**
`HERDR_REQUEST_PRIORITY`.

**Mapping tables** (`packages/herdr/src/request-priority.ts`):

| Work-item priority | Interactive (`mapInteractiveRequestPriority`) | Downtime (`mapDowntimeRequestPriority`) |
|---|---|---|
| `low` | `medium` | `low` |
| `medium` | `high` | `medium` |
| `high` | `high` | `high` |
| `critical` | `high` | `high` |
| absent / unknown | `high` | `medium` |

- **Interactive dispatches** (agent panes and headless `open_pane: false`
  runs) resolve the item's priority at dispatch time with a bounded `wl show`
  lookup and map it through the interactive table. Resolution is **fail-open**:
  no item id (`/prompt:`, free-form), a lookup failure or a timeout falls back
  to `high`, and a dispatch is never blocked or aborted by priority
  resolution. The single seam for this is
  `resolveInteractiveDispatchPriority(itemId, lookup?, timeoutMs?)` in
  `packages/herdr/src/index.ts` — the same function the `onCommand` agent
  route calls with `extractWorkItemId(command)`. Its `lookup` parameter
  defaults to the production `wl show` lookup and can be injected, which is
  how the end-to-end specs in `packages/herdr/src/index.test.ts` drive the
  operator-dispatch chain (work-item priority → resolved request priority →
  `--request-priority` / `HERDR_REQUEST_PRIORITY`) without a live herdr
  session (validated by WL-0MVGC6JVP00812DS).
- **Downtime dispatches** map the selected candidate's priority through the
  downtime table so unattended work is polite (`low` stays `low`) while
  `critical` work is served as `high`.
- **Transport.** The mapped value is forwarded by `send-to-pi.sh
  --request-priority <low|medium|high>` and injected into the pane process
  with `exec env HERDR_REQUEST_PRIORITY=<value> bash run-pi-agent.sh …`
  (headless runs get it directly through their spawn environment). An absent
  or invalid value omits the env var entirely — never an assumed `high` on the
  proxy side; the proxy's own `medium` default then applies.
- **Header injection.** The globally installed Worklog pi extension
  (`packages/tui/extensions/Worklog/request-priority.ts`) reads
  `HERDR_REQUEST_PRIORITY` on every provider request and sets `X-Priority`
  through the `before_provider_headers` hook. Unset/empty/invalid values leave
  the headers untouched (fail-open), so a session launched without a priority
  is unaffected.
- **Audit Phase 2 is always serial** (`AUDIT_PHASE2_PARALLELISM=1`): there is
  no mode-aware parallelism any more. Free-slot dispatch gating is unchanged.

The former `modeSwitchEnabled`, `modeSwitchIdleThresholdMs` and
`modeSwitchPollIntervalMs` settings are **retired**: they are no longer read or
written and are absent from the default settings object. An existing settings
file that still contains them keeps loading (unknown keys are ignored — no
migration needed); re-saving the file drops them.

**Scheduled prompts (WL-0MSS1Q5ER007QDKX)** — the FIRST dispatch stage: a
project-local config file `.worklog/scheduled-prompts.json` (provisioned by
`wl init` from `templates/scheduled-prompts.json`, create-if-absent) carries
periodic maintenance prompts with a best-effort frequency. `wl init`'s
worklog `.gitignore` section allow-lists the schedule
(`!.worklog/scheduled-prompts.json`) while the run data file remains ignored
under `.worklog/`. The base set is
the canonical **daily maintenance routines** (WL-0MVIDWJ090090J3Q), kept in
step by the `/skill:maintenance-routines` skill (see the
[maintenance-routines skill](../../skill/maintenance-routines/SKILL.md)):

| id | time | intervalDays | priority |
|---|---|---|---|
| `/skill:test` | `07:00` | 1 | `high` |
| `/skill:standup` | `08:00` | 1 | `high` |
| `/skill:refactor` | `09:00` | 1 | `high` |

The schedule file is **versioned** and holds only the schedule — the
**run data** (`lastTriggeredAt` per entry id) lives in the separate,
gitignored `.worklog/scheduled-prompts.state.json`
(`{ "version": 1, "entries": { "<id>": { "lastTriggeredAt": "<iso>" } } }`),
and the dispatcher never writes the tracked schedule file
(WL-0MYA3QORU00430W0). `wl init` provisions that state file create-if-absent
with an empty `{ "version": 1, "entries": {} }` document alongside the
schedule, so a freshly initialised repo dispatches on its first run while an
**absent** state file still fails closed. Each schedule entry has:

- `id` — stable entry id (pane name `Downtime <id>` and rolling-log marker
  `itemId`); set it to the command itself (e.g. `/skill:refactor`) so the
  pane name clearly identifies the scheduled command,
- `prompt` — any text the pi agent pane can run (e.g. `/skill:refactor`),
- `intervalDays` — best-effort frequency in whole days,
- a legacy `lastTriggeredAt` (ISO-8601 UTC datetime) is still **parsed as a
  migration seed** when an id has no state entry yet (existing repos keep
  their "last run" without a tracked-file rewrite); the live value is read
  from the state file (state entry → legacy schedule value → null = never
  run), and the field is never written back to the schedule,
- `priority` — *(optional)* the dispatch request priority
  (`low` | `medium` | `high` | `critical`), forwarded to the pane as
  `HERDR_REQUEST_PRIORITY` and hence the `X-Priority` provider header.
  **An absent `priority` defaults to `high`** — not the downtime default
  (`medium`): scheduled prompts are the project's maintenance routines and
  must be served even during peak-period contention. An entry that should be
  polite sets `low`/`medium` explicitly. The value is validated with the
  other entry fields: an invalid value skips the whole entry with a logged
  warning (fail-closed, never a crash). `critical` is served as `high` by
  the downtime priority table.
- `time` — *(optional)* wall-clock `HH:MM` in 24-hour format (e.g. `06:05`);
  when present the entry is due only when **both** the interval gate has
  elapsed **and** the current local time is at or after this time on the
  calendar day of `now`.  A daily entry with `time: "06:05"` fires at most
  once per calendar day at or after 06:05 local, even if the prior dispatch
  was late (e.g. a 08:00 late dispatch makes the next due time tomorrow at
  06:05, not immediately). When absent the behaviour is identical to today
  (backward-compatible; the existing interval-only due check applies).
  Invalid `time` values cause the entry to be skipped (fail-closed, never
  a crash).

While the proxy is idle long enough, the dispatcher checks scheduled prompts
FIRST (before the audit/implement/plan/intake tiers). An entry's **due**
status depends on whether it carries a `time` field:

- **No `time`** (backward-compatible): due iff `lastTriggeredAt` is `null`
  or `now - lastTriggeredAt >= intervalDays * DAY_MS` (the existing interval
  gate only).
- **With `time`**: due only when **both** (a) the interval gate has elapsed
  (using **calendar-day** difference for interval counting, so a daily entry
  dispatched late at 08:00 is still due the next calendar day at 06:05 and
  does not drift) **and** (b) the current local wall-clock time is at or
  after the `time` value on the calendar day of `now`.

A dispatched entry is **not** due again until the next calendar day's `time`
has been reached and the interval gate has again elapsed — so a daily 06:05
entry dispatched at 07:00 today is not due again at 08:00 today. Best
effort: a dispatch may be delayed (no idle slot, cooldown, freeze) but never
happens more often than once per interval. A due prompt dispatches a pi agent
pane named `Downtime <id>` via the same send-to-pi.sh path as the tiers
(`--no-focus`, `--cwd <worklog root>`, `--model <downtimeModel>`) running the
prompt text, with the entry's `priority` (default `high`) passed through
`spawnAgentPane` → `buildDowntimeSpawnOptions` → `HERDR_REQUEST_PRIORITY`.
Multiple due entries dispatch one per idle slot in config order
(the single-flight guard prevents overlap).

**First-run migration.** Before selecting a due prompt, when the state file
has no entry for an id and the schedule still carries a legacy
`lastTriggeredAt`, the dispatcher seeds that value into the state file
(writing ONLY the ignored state file; the tracked schedule is untouched) so
existing repos keep their last-run without dirtying the checkout. Run data is
fail-closed in both directions: an **absent** state file (with nothing to
migrate) and a **malformed** state file both fail closed — no scheduled
dispatch occurs (logged error) and the dispatch aborts before spawning.
`wl init` provisions the empty state file for a fresh repo; an existing repo
is seeded by the migration above, and a repo whose state file went missing is
recovered by re-running `wl init` (create-if-absent).

Fail-closed at every boundary: an **absent** config is an empty set (silent —
absence is the expected state; `wl init` is the provisioning path, no defaults
are synthesized), and a **malformed** config (unreadable, corrupt JSON, no
`entries` list), an **absent** state file or a **malformed** state file is an
empty set (logged error) —
in all cases no scheduled dispatch occurs and the
existing tiers are unaffected. Invalid entries (missing/empty id or prompt,
missing/non-finite/≤ 0 `intervalDays`, unparseable legacy `lastTriggeredAt`,
invalid `time` or `priority`) are
skipped with a logged warning — never a crash.

Before the pane spawns, `lastTriggeredAt` is persisted to the ignored run-data
state file `.worklog/scheduled-prompts.state.json` (atomic tmp+rename write,
re-reading the file first; the tracked schedule is never written) and a
`kind: scheduled` marker is
written to `.worklog/downtime-dispatches.log` (no work-item comment or claim
— there is no work item). If either write fails, the dispatch ABORTS before
the spawn (an unrecorded dispatch never runs) and the entry stays due for the
next idle slot. A failed pane spawn appends an `outcome: 'spawn-failed'`
trace like the other tiers (the marker + persisted trigger stand; the entry
is not re-selected until its frequency elapses).

Scheduled prompts respect the same **code-freeze gate** as the audit/implement
tiers: while the marker is frozen **or ambiguous** (fail-closed), scheduled
prompts are skipped — no new code changes land mid-release — and dispatch
falls through to the plan/intake tiers unchanged. A due prompt dispatches
instead of reaching the backlog tiers, so it never triggers the no-candidate
cooldown; when none are due and the backlog is genuinely empty, the existing
no-candidate cooldown applies unchanged.

**Non-terminal cooldown (WL-0MUKYERLZ006ELL5)** — an item whose previous
pane of the same kind (plan/intake/audit/risk-effort/implement) closed
without reaching a terminal stage (`agent-ended-no-terminal`,
`audit-ended-no-result`, …) is held out of re-dispatch for
`downtimeNonTerminalCooldownMs` (default 30 min, clamped to 1 min – 24 h) so
a repeatedly failing session cannot consume another local-LLM slot
immediately. Stage advancement releases the hold at once. The skip is
neutral — reason `non-terminal-cooldown`, never a strike and never
`no-candidate`, so it does not enter the empty-backlog pause. The same
filter runs on the direct Herdr-head path, the coordination offer
computation, and leader dispatch of a remote offer.

**Per-item/per-kind attempt cap (WL-0MUKYEXMK0033MFK)** — the dispatcher
counts dispatch attempts per `(item, kind)` from the rolling dispatch log
(`countAttempts`) and, once the count reaches `downtimeMaxAttempts`
(default 3, clamped to 1 – 10) at the item's current stage, flags the item
`needsProducerReview` and stops auto-dispatching that kind. Non-terminal
closes count via their dispatch marker; `spawn-failed` traces and post-spawn
enrichment entries do not. Stage advancement resets the budget (earlier-stage
markers no longer count). The skip is neutral — reason
`attempt-budget-exhausted`, never a strike and never `no-candidate`. The same
filter runs on the direct Herdr-head path (including the critical-first
scan), the coordination offer computation, and leader dispatch of a remote
offer. A missing/unreadable/corrupt log is fail-open (count 0).

**Empty-backlog cooldown** — when the implement, plan, and intake `wl next`
lookups and the critical-tier lookup genuinely return no candidate (the
tab's project has nothing to dispatch), the worker enters a full **pause**
for `downtimeNoCandidateCooldownMs`
(default 60 minutes): no
proxy polling, no idle tracking, and no dispatch until the pause expires — so
it stops burning cycles (proxy polling + `wl` spawns) during empty periods.
Only a *genuine* empty backlog triggers the pause: transient `wl`/CLI errors
and the in-flight dispatch guard fail closed to busy and never start a
cooldown on their own. When the pause expires the worker resumes polling and
requires a fresh full idle period before the next dispatch (no stale idle
credit). The worker re-reads the setting every tick, so a change applies from
the next cooldown entry without a plugin restart.

**Code-freeze gate (WL-0MSQ0RPQP00636JY)** — the dispatcher honours the
ship-it code-freeze marker (see [Code Freeze](#code-freeze)): the marker is
re-read **fresh on every dispatch attempt** (never cached), so a freeze that
starts or ends mid-idle-period is honored on the next dispatch. While the
marker is **frozen or ambiguous** (fail-closed), the audit and non-critical
implement tiers are skipped — no new audits or implementation work starts
during a release — and dispatch continues with the plan/intake tiers, which
are low-risk prep work. The critical tier is **still consulted** during a
freeze, but with the split-by-skill rule (Q1): a critical `plan_complete`
(implement-kind) candidate is skipped while critical `idea`/`intake_complete`
(intake/plan-kind) candidates still dispatch — critical prep is as low-risk
as non-critical prep and stays allowed (see *Critical-first tier* above). A
freeze skip is never treated as an empty backlog: it reports reason
`code-freeze` (never `no-candidate`), so it does **not** trigger the
no-candidate cooldown — polling continues and implement/audit dispatch
resumes immediately when the freeze lifts. The implement skill's own
freeze enforcement remains the backstop for the TOCTOU window between the
dispatcher's marker read and the pane spawn.

**Three-strike rule on CLI errors** — a dispatch attempt that ends in a `wl`
CLI error counts as one strike. Three **consecutive** strikes pause the
worker entirely (same full pause as the empty-backlog cooldown). Since
**WL-0MTJPYM53003ORCV** the worker logs a **structured per-strike entry**
to the rolling downtime log on **every** strike (1, 2, and 3), not just
the third. Each entry carries `attempt`, `stderrExcerpt` (truncated stderr,
≤ 200 chars), `exitCode`, `timeoutMs`, `probeContext` (`"dispatch-cli"` or
`"coordination-probe"`), and optionally `workItemId` / `command` — see
[downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#log-schema)
for the full schema. This makes it possible to diagnose *which* wl command
was failing, *what* the stderr said, and *whether* it was a dispatch-tier
call or a coordination-probe call, **before** the worker even reaches the
pause. A successful dispatch, a genuine no-candidate outcome, or an expired
pause resets the strike counter; a single transient error never pauses on
its own.

**Hang protection** — every downtime `wl` invocation (`wl next` and
`wl list` selection lookups) runs with a bounded 10s timeout, so a hung `wl`
child is killed and the lookup fails closed to a CLI-error strike within a
bounded time instead of wedging the dispatch task until a pane restart
(previously the two selection lookups had **no** timeout, so a single hang
permanently stopped downtime dispatch — silently). As a belt-and-suspenders
backstop, the scheduler also wraps each downtime-task run in a 60s watchdog:
a tick run that hangs past the bound is abandoned and the task's
single-flight flag resets, so the next scheduler tick retries. Healthy runs
complete in well under a second and are unaffected (the watchdog timer is
cleared when the run settles).

**Worklog-root routing** — the downtime worker's `wl next` selection and its
`wl comment add` audit trail run through the same `--worklog-dir` override as
the worklist, so idle dispatch picks (and comments on) items from the tab's
resolved project root (e.g. SorraAgents) rather than the plugin process's own
directory.

**Blocked-questions handling** — the dispatched prompt instructs the agent:
if it cannot proceed because it needs answers, record the questions in a
comment on the work item (`wl comment add <id> --comment ...`) and mark the
item as needing producer review (`wl update <id> --needs-producer-review
true`), repeat the questions in the final summary, then stop — it never
blocks indefinitely.

**No lock file (cross-pane decision Q5)** — concurrent panes are serialized
by the idle→busy cadence (a dispatch consumes the local slot, so the proxy
reports busy and the worker requires a fresh full idle period) and by the
pre-dispatch claim, which is a **compare-and-swap** (`wl update <id>
--status in_progress --if-status <expected> [--if-stage <expected>]`, RCA
WL-0MSRBFFLN005W3VT design point 1): the transition only applies while the
item is still in the exact state the tier selected it in, so exactly one
concurrent pane wins and a losing pane aborts its dispatch (no pane, no
marker, no success record). There is deliberately **no cross-pane lock
file** — the CAS claim is the serialization point, and it is atomic at the
SQLite layer (`BEGIN IMMEDIATE`).

**Audit trail** — every successful dispatch records two traces: (1) a
comment on the dispatched item (`wl comment add`, author
`herdr-downtime`) stating the automatic dispatch, the skill run, and the
UTC timestamp — this survives `wl sync` and is the durable trail (scheduled
prompts have no work item, so their trace is the rolling-log marker only —
AC4, WL-0MSS1Q5ER007QDKX); and (2) a
bounded JSONL entry in `.worklog/downtime-dispatches.log` under the
resolved worklog root (rolling — only the most recent 100 entries are
kept). The marker is written **before** the pane spawns (fail-closed: an
unmarked item is never dispatched). A failed pane spawn (spawn `error` or
non-zero script exit) additionally appends a **failure trace** entry
(`outcome: 'spawn-failed'`, mirroring the marker's `itemId`/`kind`/`stage`
fields plus the `error`/`exitCode` details) so the log distinguishes
**attempted** from **opened** — it never claims success for a pane that
never appeared (WL-0MSLWJ3I70031Z8U). Spawn-failed entries are
**non-excluding** (WL-0MT32F908002YFFA AC2): the marker readers skip them,
so a failed spawn never permanently removes the item from its tier. A
marker-write failure or a spawn failure additionally rolls the successful
CAS claim back to its pre-claim status + stage (audit tier:
`completed`/`in_review`; every other tier: `open`), so no item is left
stranded in `in_progress` with no agent (AC1/AC4) — the next idle period
re-selects it. The `kind:audit` entries double as
the dispatched-marker exclusion source for the audit tier (WL-0MSLIY8ZR004QUSY);
`kind:implement` entries for the implement tier; and `kind:plan` /
`kind:intake` entries (which also record the item's `stage` at dispatch)
for the plan/intake change-guard — an item already dispatched for its tier
is excluded while it is still at its dispatched-at stage, and a stage
advancement releases it (RCA WL-0MSRBFFLN005W3VT design point 3). Plan /
intake markers are scoped to their own tiers and never suppress audit
selection. `kind: scheduled` entries are log-only (no work item) and are
scoped to the scheduled-prompts tier — they never suppress any worklog-tier
selection. A three-strike CLI-error pause additionally writes **three JSONL entries**
(one per strike, since WL-0MTJPYM53003ORCV) to the same rolling log
(each carrying `attempt`, `stderrExcerpt`, `probeContext`, etc.) so
the persistent failure is auditable at per-strike granularity even though
nothing was dispatched. The
`.worklog` log file is gitignored and local-only.

**Failure-path logging** — a complete account of what each dispatch outcome
leaves behind (documented for WL-0MSKUG2WW0058A7W, audit gap AC2):

| Outcome | Trace in `.worklog/downtime-dispatches.log` | Notes |
|---|---|---|
| Successful dispatch | comment on the item + JSONL entry (`kind`, `itemId`, `dispatchedAt`, `stage` for plan/intake) | the only fully-visible success outcome |
| Genuine empty backlog (no-candidate) | **none** — intentionally silent | full cooldown pause (default 60 min); worker stops polling |
| 1st–3rd consecutive wl CLI errors (strikes) | `recordError` JSONL entry **on every strike** | each entry carries `attempt` (1/2/3), `stderrExcerpt`, `probeContext`, etc. — see [WL-0MTJPYM53003ORCV](../../docs/dev/downtime-dispatcher.md#log-schema); the 3rd also triggers a full pause |
| Audit-tier wl/parse failure | `recordError` JSONL entry **on every strike** | `getNextAuditCandidate` resolves `{ok:false}` (never a `null` that looks like an empty tier, WL-0MSLWJ2KP0002SV0); the dispatch fails closed to busy — no fall-through to the implement/plan tiers — and each failure now logs per-strike, pausing after 3 consecutive failures |
| Lost CAS claim race (`--if-status`/`--if-stage` stale) | **none** — and **no marker, no pane, no success record** | the dispatch ABORTS with reason `claim-failed` (neutral — another pane won); the failure is observable via the outcome and a stderr line, never silently discarded (WL-0MSLWJ310000ND0X absorbed) |
| Claim wl CLI failure (non-stale) | **none** — counts as a `wl-error` strike | dispatch aborts; three consecutive such failures pause the worker |
| Marker write failure | **none** — and the claim is rolled back | dispatch ABORTS **before** the pane spawns with reason `marker-write-failed` (fail-closed: an unmarked item is never dispatched). WL-0MT32F908002YFFA AC1 then rolls the successful CAS claim back to `open` + the original stage (audit tier: `completed`/`in_review`) so the next idle period re-selects the item — it is never stranded in `in_progress`. If the rollback is stale/fails (a concurrent agent already moved the item) the outcome stays `marker-write-failed` and the item is left as-is (fail-closed) |
| Pane spawn failure / non-zero script exit (`send-to-pi.sh`) | marker already written (pre-spawn) + a `recordDispatchFailure` JSONL entry (`outcome: 'spawn-failed'` with the `error`/`exitCode` trace) | a spawn `error` (ENOENT/EACCES) or a non-zero script exit within the probe window (default 500 ms, overridable per call via `spawnDowntimePane`'s `probeMs` option — e.g. a generous window for real-spawn tests under host load, WL-0MVOTIJ2U000JI44) is handled (no unhandled-exception crash) and the outcome is **not** success (`spawn-failed`, carrying the error/exit trace); the log distinguishes **attempted** from **opened**. The `spawn-failed` entry is **non-excluding** and the CAS claim is rolled back to its pre-claim status + stage (WL-0MT32F908002YFFA AC2/AC4), so the item is re-eligible on the next idle period rather than permanently removed (WL-0MSLWJ3I70031Z8U absorbed) |
| `recordError` write failure | **none** | fail-closed by design: logging must never crash or block the worker |

Consequence: the log's *absence* of an entry is still ambiguous (it cannot
distinguish "no candidate (paused)" from "worker disabled" or from a
lost claim race), but the code-level silent failure paths are closed: a
failed claim or spawn can no longer produce a false success record.

**Known re-dispatch gaps** (RCA WL-0MSRBFFLN005W3VT, evidence reproduced by
`packages/herdr/scripts/scan_duplicate_dispatches.py`; see
[docs/downtime-redispatch-rca-2026-08-13.md](docs/downtime-redispatch-rca-2026-08-13.md)):

These were closed by WL-0MSRDEWES0059TZN (implement RCA fix design):

- **Disable honesty + durability** (see
  [docs/downtime-disable-incident-rca-2026-08-22.md](docs/downtime-disable-incident-rca-2026-08-22.md))
  — a `d`-disable now persists across restarts via the
  `.herdr-downtime-disabled` marker (restored header notice `[Downtime Off (restored)]`),
  and the toggle cycle can never force-enable (WL-0MT4BWUHW008LIFE).

- **Same-instant cross-pane race (closed)** — the pre-dispatch claim is now a
  compare-and-swap (`--if-status`/`--if-stage`) executed atomically at the
  SQLite layer, so exactly one pane wins; a losing pane aborts with no pane,
  no marker, no success record. (Formerly: selection preceded an idempotent
  claim, so two panes could both proceed — observed as a `kind:audit` pair
  14 ms apart, SA-0MSN4AXIQ007IZG2, 2026-08-10.)
- **Plan/intake tiers had no dispatched-marker exclusion (closed)** — the
  plan (`--stage intake_complete`) and intake (`--stage idea`) tiers now
  exclude items already dispatched for their tier while the item is still at
  its dispatched-at stage (kind-scoped `plan`/`intake` markers carrying the
  stage at dispatch; a stage advancement releases the item), and both tiers
  filter client-side to `status === 'open'` so a `completed`/`in_review`
  item whose stage matches is never dispatched. (Formerly: a plan run whose
  error/abort path reset status only — stage left at `intake_complete` —
  left the item selectable; observed `kind:plan` ×2 on
  SA-0MSMAZP6T007NM0O and SA-0MSN04X2S006ONH0, `kind:plan` ×7 in ~7 h
  pre-fix, SA-0MSJI53RX006E2PS.)

The remaining residual risk is the 100-entry log roll: a very long-unaudited
item can have its marker rolled out of the log, allowing one re-dispatch.

The worker runs inside the plugin's single consolidated scheduler loop (one
`setInterval`; no independent timers), uses unref'd timers, and is cleaned up
when the pane exits. While the pane is open the list header shows the worker
state, e.g. `[⏳ downtime idle 3:12]`, `[downtime busy]`,
`[⏳ downtime dispatching]`, `[Downtime Off]` (dispatch disabled for the
pane — toggled off via `d` or the global setting off), or
`[downtime paused]` (no-candidate cooldown).

### Pause-when-hidden (pane visibility gating)

When the worklist pane's tab is **hidden (not focused)**, the auto-refresh and
auto-sync timers pause so hidden panes stop spawning `wl` processes (~4–5 per
30s tick per pane). With many open panes this previously caused heavy `wl`
process churn and memory pressure (WL-0MSB1N0HB0007N6N).

- **Visibility signal** — Herdr sets `HERDR_TAB_ID` for panes it spawns; a
  hidden (non-focused) tab reports `result.tab.focused === false` from
  `herdr tab get <id>`. The plugin checks this via `visibility.ts`. Tab
  focus is the visibility signal: a pane is visible when its TAB is focused,
  regardless of which pane in the tab holds keyboard focus (so a visible
  worklist pane in a multi-pane split keeps refreshing while an adjacent
  pane holds focus).
- **Event-driven path (herdr ≥ 0.7.5, WL-0MSHB7DHO004RHBJ)** — when the
  herdr socket is reachable, the plugin subscribes to window events
  (`pane.focused`, `pane.agent_status_changed`, `pane.agent_detected`,
  `pane.closed`, `pane.exited`) via `events.ts`. A `pane_focused` event for
  the current pane updates the visibility gate **immediately** (no `herdr
  tab get` exec) and triggers an instant refresh on the hidden → visible
  transition. The 2s resume-poll becomes a fallback that runs only while
  the event path is unavailable.
- **One request per connection (WL-0MVAS988R008PNH6)** — herdr's API server
  handles exactly **one** JSON-RPC request per connection; a streaming
  `events.subscribe` response occupies the connection, and any second frame
  on it (another subscribe, a `ping`, even a `pane.list`) makes the server
  **reset** the connection, which shows up in `herdr-server.log` as
  `events.subscribe … outcome="stream_closed"`. The subscriber therefore
  keeps each subscription connection write-once: when the tracked pane set
  changes (a pane is seen/closed), it **re-establishes a fresh connection**
  carrying the complete subscription set in that connection's single initial
  request, instead of resending `events.subscribe` on the live socket.
  Batched pane changes and changes landing mid-reconnect coalesce into one
  rebuild, and reconnect backoff resets on every successful subscribe — so a
  pane-set change no longer collapses into the previous ~10 s reconnect loop.
  An idle subscription stays open indefinitely and expects **no** keepalive
  (verified against herdr 0.9.5: a 40 s+ idle probe never closed); sending a
  keepalive on the stream is actively harmful, so the subscriber sends
  nothing after the initial request.
- **Fast pane-focus refresh on a visible tab (WL-0MVAS988R008PNH6 AC2)** —
  when the worklog pane regains keyboard focus inside an already-visible tab,
  the server pushes `pane_focused` for the current pane; the handler
  (`worklist.ts` `onPaneFocused`) applies the visibility value to the gate,
  clears `[paused — hidden]`, and calls `doRefresh(true)` + `runHydrator()`
  immediately — no 30 s wait. If the stream drops, the subscriber flips back
  to the resume-poll fallback and re-establishes the event path on
  reconnect (`onReconnected`), so focus refresh keeps working.
- **Fail-open** — when visibility cannot be determined (no `HERDR_TAB_ID`
  env, herdr CLI missing/erroring, unparseable output, or the event
  subscription unavailable) the pane is treated as visible and polling
  proceeds exactly as before. Standalone runs (outside Herdr) are
  unaffected. Socket errors never crash the TUI.
- **Cadence unchanged when visible** — while the pane's tab is focused (or
  fail-open), auto-refresh/auto-sync keep their existing intervals (30s /
  60s defaults).
- **Header indicator** — while the pane's tab is hidden the list header
  shows `[paused — hidden]` so operators can tell gating is active; the
  indicator clears as soon as the list refreshes after the tab regains
  focus.
- **Immediate refresh on resume** — while the pane's tab is hidden and the
  event path is unavailable, a lightweight resume poll (2s interval,
  `herdr tab get` only — never `wl`) watches for the hidden → visible
  transition; the moment the tab regains focus the list re-fetches
  immediately (with a "Refreshed" notification) instead of waiting for the
  next 30s tick, then the normal cadence resumes.
- **Never gated** — manual actions (navigation, shortcut chords, the initial
  data load) work regardless of tab visibility.
- **Shared visibility check** — the `PollGate` TTL memoizer (~2s) makes the
  refresh and sync ticks in one cycle share a single `herdr tab get` call
  (≤1 visibility exec per cycle). Event-driven updates reuse the same gate
  via `PollGate.setVisibleFromEvent()`.
- **Zoom-over limitation** — a pane zoomed-over within a focused tab is
  treated as visible (tab focus is the sole signal; there is no pane-focus
  fallback) and keeps refreshing. Zoom-over detection is out of scope for
  the visibility gate (approved plan, WL-0MSJNJPRM009RM35).
- **No settings toggle** — pause-when-hidden is always on.

### Event-driven DB-change watch (fast refresh after agent writes)

When an agent writes to a work item (`wl update`, `wl close`, `wl comment`,
…), the pane reflects the change within ~2 s instead of waiting for the 30 s
auto-refresh tick (parent `WL-0MV02VA29009WBEN`).

- **Watch target** — `db-change.ts` `watchDbChanges()` watches the same
  cross-process signal the `DbChangeTracker` reads: the per-worklog state
  counter (`<cacheDir>/state/<sha256(worklogDir)>.json`), which `wl` bumps on
  every write and after sync (write-only from `wl`'s perspective). The
  SQLite `worklog.db` / `-wal` / `-shm` files are deliberately NOT watched:
  the pane's own in-process SQLite reads touch those files, so watching them
  created a self-sustaining refresh loop (producer-rejection fix for
  `WL-0MV02VA29009WBEN`).
- **One shared in-process connection per refresh (WL-0MV6C6SLB005HX7B)** —
  the refresh's in-process SQLite reads (`fetchActionableCount` +
  `fetchChildrenForItems`) previously opened a fresh `WorklogDatabase` each,
  running the synchronous open + pragmas + schema DDL on the UI event loop
  twice per refresh. `doRefresh` now opens ONE connection per refresh
  (`createInProcessRefreshScope` in `fetcher.inprocess.ts`), shares it across both
  reads, and closes it in a `finally` — so a refresh coinciding with typing
  stays within the ≤ 100 ms p95 input-lag budget, and the connection is
  never reused across a refresh boundary (no-stale-cache invariant). Scope-
  less callers and all fallback paths are unchanged.
- **Debounced, single-flight** — a burst of write events is coalesced into at
  most one trailing callback, which feeds the existing gated `doRefresh`
  (typing + visibility gates, then `doRefresh`'s own single-flight + trailing
  coalescing). The watch never bypasses those guards, so a burst cannot cause
  a refresh storm. On a successful trigger it also consumes the
  `DbChangeTracker` baseline, so the next periodic tick sees the change as
  already handled and stays a no-op (`WL-0MSJ1OLTL009N4IQ`). When a gate
  skips the refresh (overlay open / tab hidden) the change is deliberately
  left unconsumed so the fallback tick refreshes once the gate clears.
- **Fail-open** — if no watch target can be established (`fs.watch` throws),
  the watch reports `active === false`, the pane keeps running, and the 30 s
  tick remains the fallback. The zero-spawn-when-idle guarantee is preserved
  because the tick is still gated by `isDbUnchanged`.
- **Teardown** — the watch is disposed on pane exit, closing every
  `fs.watch` handle and clearing any pending debounce timer.

#### Verification harness

The event-driven path is guarded by automated tests:

- `packages/herdr/src/db-change.test.ts` — `watchDbChanges` unit contract:
  debounce/coalescing, per-file filtering, fail-open, teardown, and a real
  `fs.watch` write test.
- `packages/herdr/src/worklist-watch.test.ts` — integration: a state-counter
  write (the same signal a `wl` write bumps) triggers a refresh within 2 s,
  well before the 30 s tick; unrelated writes do not; an unavailable watch
  fails open and the idle no-spawn guarantee holds; the watch is disposed on
  exit. It also pins the gated-watch contract (`WL-0MV5CBPI400508MK`): a
  watch-triggered refresh consumes the DB-change signal so the next 30 s tick
  is a no-op, the typing and visibility gates skip watch refreshes, and a
  burst of watch callbacks during an in-flight refresh coalesces into one
  trailing refresh.

Run them directly:

```bash
npx vitest run packages/herdr/src/db-change.test.ts packages/herdr/src/worklist-watch.test.ts
```

#### Refresh benchmark

`bench/herdr-refresh-perf.ts` seeds a real temp worklog (≥ 1000 items and
≥ 20 expanded parents), drives the default-view refresh data path (`wl next` +
mandatory subsets, actionable count, review-queue state, and one `wl list
--parent` per expanded parent), and reports warm/cold latency plus the number
of `wl` child processes spawned:

```bash
npm run benchmark:herdr-refresh          # text output
npm run benchmark:herdr-refresh:json     # JSON for agents

# smaller/faster run
npx tsx bench/herdr-refresh-perf.ts --items 200 --parents 10 --iterations 1
```

The ≤ 2 s target is host-dependent, so the benchmark reports `withinTarget`
rather than exiting non-zero on it; the paired `wl` spawn count is the
regression guard. The harness contract is covered by
`tests/bench/herdr-refresh-perf.test.ts`.

#### Cold-refresh cost (fewer `wl` spawns)

The default-view refresh once spawned ~5 `wl` processes per cycle (`wl next` +
two mandatory subsets + actionable count + review-queue state) plus one
`wl list --parent` per expanded parent. The fetcher family now cuts that to the
minimum (`WL-0MV5CBQ6L005SPAG`):

- **In-process SQLite reads** — when a worklog dir is resolved and the SQLite
  store is available (`better-sqlite3` via `@worklog/shared`), the actionable
  count (`fetchActionableCount`, top-level items only — `rootOnly`, matching
  the header's `(top x of y)` denominator; WL-0MYBSIJVY0059II4) and every
  expanded parent's children
  (`fetchChildrenForItems`) are read in-process from a **fresh**
  `WorklogDatabase`. The store is loaded lazily, so it stays out of the plugin
  import graph until a refresh actually needs it, and the in-memory query cache
  is never trusted across a refresh boundary. When no in-process read is
  possible the `wl` CLI spawn is the fallback (`wl list --status
  open,in-progress,blocked --root-only`), so behaviour matches on hosts without
  the store.
- **Concurrent base + mandatory** — the base `wl next` selection and the
  mandatory subsets are requested concurrently (`Promise.all`). When a count
  window applies, the review-queue query and the mandatory `in_review` subset
  build an **identical** argument vector (`reviewQueueArgs()`), so the
  in-flight fetch memo (`WL-0MSGAEPOJ002824S`) deduplicates them into one
  spawn.
- **One read for all expanded parents** — `fetchChildrenForItems()` resolves
  every expanded parent in a single in-process query instead of one
  `wl list --parent` per parent; the per-parent CLI calls remain only as the
  fallback.

Measured on the benchmark harness (≥ 1000 items, ≥ 20 expanded parents), the
cold default-view refresh dropped from **25 → 3** `wl` spawns (~88 %), which
brings the representative end-to-end refresh inside the ≤ 2 s target (see the
`WL-0MV5CBQ6L005SPAG` verification note and
[docs/dev/herdr-event-driven-refresh.md](../../docs/dev/herdr-event-driven-refresh.md)).

### Typing gate (pause background work while a form is open)

While any text-input overlay is open, the auto-refresh and auto-sync timer
ticks are skipped so a background re-render cannot steal focus or drop
keypresses mid-keystroke (WL-0MTV67MZU003H7SH). There is no user value in
syncing or refreshing the list while a form is active, so the work is
deferred until typing finishes.

- **Shared predicate, checked on every background path** —
  `isInputActive(formState, shipItDialog, blockedNoticeActive)` in
  `worklist.state.ts` returns `true` when `formState !== null || shipItDialog !== null
  || blockedNoticeActive`. The 30s `refresh` and 60s `sync` scheduler ticks
  check it alongside the existing `paneGate.visible()` check and return early
  when it is true. The same predicate is also consulted **inside**
  `doRefresh`/`doSync` themselves, so every other background path that calls
  them directly is covered too: tab-focus resume, the herdr event subscriber
  (`pane_focused`), the hidden→visible resume-poll fallback, the
  command-completion `onRefresh` hook, and agent-status event re-renders. The
  guard is defined once and shared — future text-input overlays are covered by
  extending the single predicate, not per-screen copies.
- **All text-input sites covered** — the command-parameter form
  (`FormState`), the Ship It confirmation dialog (`ShipItDialogState`), the
  Ship-mode blocked notice, and `md-note-edit` (which opens a `FormState`)
  are all covered. There is no separate note-edit state to gate.
- **Fast typing never drops characters** — a raw stdin `data` event may
  carry **several coalesced keystrokes** when the user types quickly (the PTY
  batches bytes). Both text-input handlers run every chunk through the shared
  `splitKeypresses()` tokeniser (`key-input.ts`) so each key is applied in
  order; escape sequences (arrows, Ctrl+Enter, bracketed paste) stay intact as
  one token. Previously a multi-character chunk was silently discarded because
  only `key.length === 1` was accepted — the residual "missing keystrokes when
  typing fast" bug that the tick gate alone could not fix.
- **Split bytes are reassembled across chunks** — the TUI reads stdin through a
  stateful `KeypressDecoder` (`key-input.ts`). Raw TTY input is a byte stream,
  not one key per `data` event: a multi-byte UTF-8 code point or an escape
  sequence can be split across reads. The decoder buffers the incomplete tail
  (`StringDecoder` for UTF-8; the tokeniser for an incomplete CSI sequence) and
  completes it from the next chunk, so bytes are never lost and a split
  mouse/arrow/bracketed-paste sequence is never misread as a bare `Esc` that
  would cancel the open form. A lone trailing `ESC` is still emitted
  immediately as the Escape key so cancel/submit stays responsive.
- **Resume contract: skip, don't coalesce** — ticks are silently dropped
  while typing; the next regular tick after the overlay closes fires
  normally. No queued or immediate post-close refresh is emitted (this
  avoids refresh loops and matches the existing single-flight semantics).
  If a future requirement needs an instant refresh on close it can be added
  without changing the gating contract.
- **Existing gates intact** — visibility (pause-when-hidden), single-flight,
  cross-instance heartbeat dedup, and the DB-change skip are unchanged and
  still apply when no input is active.
- **No settings toggle** — the typing gate is always on. Manual actions
  (navigation, shortcut chords, `S` sync, the initial data load) are never
  gated.
- **Downtime worker is not gated (audited)** — the
  `downtime` scheduler task only probes idle state and
  dispatch/switch inference mode; they never trigger a worklist list
  re-render while a modal is open, so gating them would only delay
  low-urgency background work with no keypress-loss benefit. See the audit
  comments next to each task registration in `worklist.ts` (the gate they
  consult, `isInputActive`, lives in `worklist.state.ts`).

### Selection List Behaviour

The default (unfiltered) worklist always shows **all** critical-priority
items and **all** completed/in_review items (the producer-review queue),
regardless of the `browseItemCount` setting:

- Items with `priority=critical` are always included — a critical **root**
  directly, a critical **child** through its substituted root ancestor (see
  *Top level is root-only* below).
- Items with `status=completed` **and** `stage=in_review` are always included.
- Items with `status=blocked` at any non-done stage are always included
  (WL-0MV71WBHB007D8ZE): a blocked in_review item is release-blocking (the
  ship release gate queries `wl list --stage in_review` with no status filter)
  and is fetched as a mandatory subset (`wl list --status blocked --root-only`)
  so it is never cut by the `browseItemCount` window or a low `-n` ranking.
- Dependency-blocked items are **not filtered out** of the default list
  (WL-0MV6TFX0600145M2): `fetchNextItems` passes `--include-blocked` to
  `wl next`, so blocked backlog work stays visible (rendered with the ⛔
  status icon). The implement-tier downtime dispatch lookup deliberately keeps
  `wl next`'s default exclusion.
- The `browseItemCount` limit applies only to the remaining "other" items.
  The number of "other" slots is `browseItemCount − (critical count) −
  (completed/in_review count) − (blocked count)`, floored at zero.
- When critical + completed/in_review items alone meet or exceed
  `browseItemCount`, all of them are shown anyway (no hard cap on the
  mandatory set) — the total may exceed the configured count.
- An item that is both critical and completed/in_review counts once
  (deduplicated) toward the total.

Example: with `browseItemCount=15`, 2 critical + 3 completed/in_review +
20 other items → the list shows 2 critical + 3 completed/in_review + the
first 10 others (15 total). If there were 20 completed/in_review items
instead of 3, all 22 mandatory items would be shown (22 > 15).

The **stage-filtered** views (press `f` + `s` + stage chord, or `/wl
<stage>`) show every root item in the selected stage matching the stage's
status rule (WL-0MSDT8X1V003206G, WL-0MSKCRX730052IIW):

- Most stages show **every open** item (`status=open`) in the stage — no
  `browseItemCount` cap and no `wl next` selection omission, so items the
  priority algorithm deprioritises are still visible. Items with status
  `blocked`, `in-progress`, or `completed` are excluded even when their
  stage matches.
- The **in_review** stage (press `f` + `s` + `r`, or `/wl review`) is the
  exception: it shows items with status `completed`, `in-progress`, `open`,
  or `blocked`. Per the project workflow, advancing an item to `in_review`
  sets its status to `completed` (or leaves it `in-progress` while being
  re-worked after review feedback) — restricting the filter to
  `status=open` would empty the review queue (WL-0MSKCRX730052IIW). A
  `status=blocked` in_review item is included (WL-0MV70XY6D008013C) because
  the ship release gate queries `wl list --stage in_review` with **no**
  status filter and treats such an item as release-blocking: the review
  filter must show it, or the selection list and the release gate disagree
  about what is in the review queue.
- Children stay hidden in the top-level list and remain reachable via
  expand (Tab), exactly as in the unfiltered view.
- Results follow the standard list order (sortIndex), matching the
  unfiltered view.

The **priority-filtered** views (press `f` + `p` + priority chord, or
`/wl --priority <priority>`) mirror the stage-filter semantics
(WL-0MSKC8T46006999S): every **open** root item (`status=open`) with that
priority — no `browseItemCount` cap, no `wl next` selection omission,
children hidden and reachable via expand, standard sortIndex order. The
stage and priority filters are mutually exclusive (replace semantics), so
only one axis is ever active; the header shows which one
(`(filtered: stage <stage>)` or `(filtered: priority <priority>)`).

The **dispatches** view (press `f` + `d`, or `/wl dispatches`) is the third
filter axis. It uses the local rolling dispatch log to choose read-only rows
(deduplicated by work item id, grouped into 4-hour UTC time blocks ordered
newest-first) and renders each surviving item from the live work item so its
icons match the other views; an item no longer in `wl` falls back to the
log-derived id/title so closed/deleted items still appear
(WL-0MUGLL9SS002E1D2, WL-0MUMM9NED009TLL3, WL-0MVLEM606008UAL1). It is
mutually exclusive with the stage and priority filters (the header shows
`(filtered: dispatches)`), and a missing/malformed log renders an empty list
rather than an error. See [Recent dispatches view](#recent-dispatches-view).

The **future** view (press `f` + `f`, or `/wl --future`) is the fourth
filter axis (WL-0MX1T2Q3B008070E). The default list never renders a
not-yet-started item — its fetch omits `--include-not-started` and the
client-side `isNotStarted` predicate is the backstop — while `f f` shows
**only** items whose effective start instant (`startOn ?? createdAt`) is
still ahead. Its read is `wl list --status open,in-progress,blocked
--include-not-started --root-only` (the CLI drops future items without that
flag, so omitting it would leave the view permanently empty), filtered
client-side and uncapped like the other filtered views. Every row keeps its
`[not started until <date>]` marker and the header keeps `[Future items: N]`;
the all-not-started banner is suppressed here (it describes an all-scheduled
dispatch window, which this view is by definition). It is mutually exclusive
with the other axes (header shows `(filtered: future)`), pressing `f f` again
or sprint / bare `/wl` returns to the default view, and child rows under an
expanded parent follow the same rule (future children hidden in the default
view, shown here).

The default (unfiltered) worklist is unaffected — `/wl` with no
stage/priority argument keeps the smart-selection behaviour described
above. It also hides not-yet-started items by default (see the future view
above).

The "top N of M" header reflects the **actual displayed count** (N), which
may exceed `browseItemCount` when the mandatory set is large. The denominator
M counts only **top-level** actionable items (WL-0MYBSIJVY0059II4): children
are excluded from both the in-process `db.list({ rootOnly: true })` read and
the `wl list --root-only` CLI fallback, so the total matches the root-only
rows the selection list can show.

#### Top level is root-only (critical items included)

Every row at the **top level** of the default worklist is a root item: an
item with a non-empty `parentId` is never rendered there, whatever its
priority (WL-0MVN4WESM007T4XI). A critical child is therefore not shown twice
(once standalone, once under its parent) — it appears only under its parent
via expand (Tab or the `▶`/`▼` arrow), together with its siblings, and drill-down still
returns children unchanged.

Hiding critical children must not make release-blocking work invisible: the
ship critical-items gate keeps blocking a release on a critical **child**
(`wl list --priority critical` is unchanged and child-inclusive). The plugin
preserves reachability by **root-ancestor substitution** — when a
still-actionable critical child is dropped from the top level, its **root
ancestor** (walking the `parentId` chain upward to the top-most non-child
item) is shown in its place:

- the substituted root joins the mandatory set, so it is always shown
  whatever `browseItemCount` says, and it is sorted/grouped by its **own**
  priority, status and stage — no badge, marker or indicator is added (the
  producer's decision);
- the root is shown **once**: a root already present in the list is never
  duplicated;
- resolution uses the in-process SQLite fast path first, with `wl show` only
  as a fail-open fallback (memoised per refresh), so substitution adds no
  `wl` spawn to the hot refresh path when the parent can be read in-process;
- if the ancestor cannot be resolved (missing/deleted item, cyclic or
  pathologically deep chain) the child is simply not shown at the top level —
  the refresh never crashes and never falls back to rendering the child
  there;
- stage- and priority-filtered views are **exempt**: they are explicit,
  already root-only filters and never inject a synthetic parent row.

The `critical` subset of `wl worklist` stays deliberately **all parent
levels**: it is the discovery feed telling the plugin which parents to
surface, and making it root-only here would need a second query per refresh
(`src/commands/worklist.ts`). The roots-only rule is a **rendering** rule
applied by this plugin, not a filtering rule on the CLI, so other `wl`
consumers keep their child-inclusive semantics.

### Assignee scheduling-hold surface

`assignee` doubles as the **scheduling hold**: a non-empty assignee means the
item is deliberately parked and is never auto-dispatched at any tier
(the producer sentinel is `wl update <id> --assignee Map`; clear it with
`--assignee ""`). The one exception is the downtime dispatcher's claim
family — `Audit (D)`, `Implement (D)`, `Plan (D)`, `Intake (D)`,
`Risk-effort (D)` (`dispatcherClaimAssignees`), plus the legacy `dispatcher`
(`DISPATCHER_ASSIGNEE`) still carried by in-flight items: each is an agent
claim — released at session end, reaped when orphaned — so it never parks an
item and is never named by the hold surface below (one predicate,
`isDispatcherAssignee`; WL-0MW51OB1Y0073TLG / WL-0MXL32NYG009SOTL; see
[downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md#dispatcher-claim-identity-wl-0mw51ob1y0073tlg)).
The refusal used to be completely silent, so a root whose
entire dispatch window was parked looked exactly like an empty or broken
backlog. The worklist now surfaces it (WL-0MVR8FN1D002SCIR):

- **Header count (AC1)** — while any item in the dispatch window carries a
  scheduling hold, the header names how many and which sentinel(s):
  `[held: 30 by Map]`.
- **All-held warning (AC2)** — when the window has **zero** dispatchable items
  *solely* because of assignee holds, an amber banner reads
  `⚠ Assignee hold — all 30 of 30 dispatch-window item(s) held by Map; no
  downtime dispatch possible`.

The banner does **not** fire when at least one item is dispatchable, when the
window is empty, or when any item is refused by a gate other than the assignee
hold (AC3 — that story belongs to the empty-offer attribution below). The
account is computed from the items the worklist has already fetched (no extra
`wl` spawn), only on the unfiltered sprint view, and is **strictly read-only**:
it never clears, demotes or mutates an `assignee`, and the dispatched-item set
is byte-identical with and without it (AC4). The classification shares
`classifyWindowHold` with the coordination log's `all-window-items-held` token
(WL-0MVR8FKMU009XTED), so the TUI and the log cannot diverge.
- **Per-item assignee display (WL-0MVTPEB3A0091RDH)** — beside the
  aggregate banner, each held item is identifiable on its own: an `Assignee`
  metadata row plus a `[<assignee>] ` prefix on its title in the selection
  list, the metadata panel, the detail-view header and the hover tooltip. See
  [Metadata panel](#metadata-panel).

### Review-queue-depth footer banner

When the root-only `completed`/`in_review` count reaches `browseItemCount`
(default 20, re-read live from settings), the selection-list footer shows a
review-queue-depth banner (WL-0MTHSHN5V008R5L0). Its copy reflects the audit
state of the queue (WL-0MUDYTQ55002NUSJ):

- **Outstanding audit** — at least one root-level `in_review` item has no
  stored audit or a non-current (stale) audit, per the shared `isAuditFresh`
  predicate — the banner reads
  `Review queue deep (<n> of <browseItemCount> completed/in_review) — focus on audits`.
- **Every item freshly audited** — the banner reads
  `Ready to Ship (shortcut 'S')`, prompting the `S` Ship It shortcut.

The banner is gated by `showHelpText` and is **display-only**: it never
disables downtime dispatch and never writes or clears the
`.herdr-downtime-disabled` marker (queue depth must never halt coordination —
see the sprint-complete auto-disable removal in
[docs/dev/downtime-dispatcher.md](../../docs/dev/downtime-dispatcher.md)).

### Fold indicators (below-the-fold / above-the-fold markers)

When the display-rows list (headings + items) has more rows than fit in
the visible list area (header + rows + footer), the renderer shows two dim
markers so you can tell the list is truncated or scrolled
(WL-0MSG8YXYJ008PWJJ):

- **`▼ more`** — shown at the bottom of the items region whenever items
exist below the fold (the visible window does not reach the end of the
list). At scroll position 0 with a long list, this marker always appears.
- **`▲ more`** — shown at the top of the items region whenever the list is
scrolled down (`scrollOffset > 0`), i.e. items exist above the current
viewport.

Both markers are **display-only rows**: they are dim-styled (consistent
with other non-interactive chrome such as footer hints and the filter
indication), are never selectable, and do not consume navigation state,
selection index, or hierarchy scroll offset — `j`/`k` scrolling behaves
exactly as before. The marker wording is intentionally generic ("more")
rather than an exact count; each group heading shows its own per-group
count.

Indicator rows are included in the render budget, so the `rows - 1`
line-count invariant (the notification line always fits, the header never
scrolls off the top) holds with indicators active. Edge case: when the
bottom indicator row reservation trims the window so the list fully fits,
the `▼ more` marker is omitted — the list then shows every remaining item
without an indicator.

### Help screen

Pressing `?` in the selection list opens a full-pane **help screen**
(WL-0MTV97GV20088CS7). It is display-only — it never dispatches commands,
spawns panes, or mutates the worklog — and is dismissed with `?`, `Esc` or
`q`, returning to the list with the selection, filters and navigation stack
unchanged.

The overlay has two sections, separated by blank lines, with colour-coded
headings (title gold, section headings blue, command/category sub-headings
cyan):

- **Commands** — every shortcut registered for the list view listed in a
  single column, each row showing the chord key(s), label and the FULL
  (untruncated, word-wrapped) description. Commands are grouped by chord
  leader under a heading per family (`d — Downtime`, `c — Create`, `u —
  Update`, `f — Filter`, …) so the sections read logically, with a blank
  line separating each family. The list is
  derived live from the shortcut registry, so future shortcut additions
  appear automatically under their leader heading.
- **Icons** — a legend explaining every glyph rendered in a work-item row,
  grouped by category under a heading (`Status`, `Stage`, `Priority`,
  `Risk`, `Effort`, `Audit`, `Producer review`, `Agent`, `Coverage`) with
  each group's icons listed on a single line under its own heading. The
  category name prefix is
  removed from each meaning (the heading already names the group), and the
  legend is derived from the shared icon source of truth so new row glyphs
  cannot silently miss it.

The footer advertises the screen as `?: Help`. When content exceeds the pane
height the overlay is **scrollable** (2026-10-16 audit): the content window
moves with `j`/`↓` (down one line), `k`/`↑` (up one line), PageUp/PageDown
(page), `g`/`G` (top/bottom), and the footer shows a live percentage
(`[↑↓/j:k scroll g/G top/bot]`). The title and the dismiss hint line
(`? / Esc / q`) stay pinned, and scrolling mutates no list state. The `d`
downtime toggle and `Alt+m` mouse-tracking bindings
remain fully functional; only their inline footer advertisements were removed
in favour of the help screen.

The help screen honours the `showHelpText` setting: when help text is
disabled, the `?: Help` footer hint and the `?` overlay are not offered.

## Metadata panel

The list view shows the **selected** row's metadata in a panel below the
list. The selection list takes as much vertical space as its content needs
— header + display rows (headings + items) + fold indicators + footer —
up to the full available pane height. The metadata panel fills whatever
space remains: when the list is short the panel expands into the leftover
space; when the list fills the pane the panel keeps a minimum of 3 rows at
the bottom (its content scrolls independently, see below) so it stays
usable. The view always starts at the top of the selection list (header +
first rows), so a long list never scrolls off the top.

- Selecting a **heading row** renders the group's info — label, item
  count, group number, and collapse state (with a hint that Tab toggles
  it) — instead of item metadata; heading selections have no item, so the
  detail view is never opened from them.
- Selecting an **item row** renders the item's fields:
  metadata (status, stage, priority, type, risk, effort, assignee,
  children/parent counts, tags, GitHub issue number, created/updated
  timestamps, and audit state).
- Metadata values are rendered as **icon + text label** using the same icon
  helpers as the list rows, so the two sections can never diverge: e.g.
  `🔄 in_progress`, `⭐ high`, `📥 intake_complete`. The Stage row mirrors
  the list's audit-aware `in_review` icon (✅/❌/❓ when the audit is fresh,
  ⏳ when stale-but-passed, 🔍 otherwise); the Type row renders the plain
  issue-type label (`epic`, `feature`, …) with no icon — the `⊙` epic glyph
  was removed (WL-0MVAQ873D007LNWD); and the Audit and
  Reviewed rows pair their icons with text labels (`✅ ready to close`,
  `❌ needs review`, …). When icons are disabled (`showIcons: false`) every
  metadata value falls back to **plain text** — no emoji and no bracketed
  fallbacks (unlike the list rows, which use `[OPEN]`-style labels).
- **`Assignee` row and `[assignee]` title prefix (WL-0MVTPEB3A0091RDH)** —
  an item with a non-empty `assignee` (the claim / scheduling hold: a producer
  sentinel such as `Map`, or an active agent's name) shows an
  `Assignee  <value>` row immediately after `Effort`, and every surface that
  renders its title prefixes it with `[<assignee>] ` — the selection-list row,
  this panel's `Title` row, the detail-view header and the hover tooltip. The
  same `Assignee` row appears in the detail view's metadata table (both views
  share `buildMetaRows`). The prefix inherits the title's priority colour, and
  a whitespace-only assignee counts as unassigned. Items with no assignee
  render exactly as before: no `[] ` prefix, no extra row. The extra row is
  counted by `metadataPanelContentHeight`, so the `m`/`M` scroll clamp still
  reaches it. Display-only — claims, holds, dispatch, sorting and filtering
  are unchanged.
- When the item's description has a `Key Files:` section containing one or
  more `.md` paths, the panel also shows a **`Related Docs`** row listing
  every markdown path (joined with `, `; long values are truncated to the
  pane width). Non-markdown Key Files (`.ts`, `.json`, …) are excluded, and
  the row is omitted entirely when there are no `.md` Key Files. The row is
  **display-only** — opening a document happens from the detail view's
  Related Docs table of contents (see [Markdown viewer](#markdown-viewer)).
- When the item has at least one **active dependency blocker** (an outbound
  `depends-on` edge whose target is neither `completed`/`deleted` nor at
  stage `in_review`/`done`), the panel appends one **`Blocked By`** row per
  blocker — `Blocked By  WL-xxxxxxxx — <title> [<status-icon> <status>]` —
  at the end of the metadata section (before the description preview). The
  blocker's `status` from the `wl dep list` edge is appended as an icon +
  text suffix when present (consistent with the Status row convention,
  WL-0MSGIXHHI009KFW9); a status-less edge renders the ID + title alone.
  The rows appear for ANY selected item with active blockers, regardless of
  its stored `status` (a dependency-blocked `open` item is covered), and
  are omitted entirely when there are none, so unblocked items render
  byte-for-byte as before. The lookup runs only for the **selected** item
  (`wl dep list`, with a `wl show` stage enrichment per still-possible
  blocker), is cached per item ID, and is **reused across list refreshes**
  (WL-0MV8Q5X8U004KKAP): the cache is invalidated only when the selected
  item's own payload changes (`status`/`stage`/`updatedAt` — a dependency
  add/remove reconciles the from-item's status and bumps `updatedAt`), so
  repeated refresh triggers (DB-change watch, auto-sync cycles, `wl next`
  re-sorts) never drop the resolved rows and the `Blocked By` line cannot
  flicker on/off; the in-flight lookup is single-flight (one `wl dep list`
  spawn per item until its edges change). While a re-resolve is in flight
  the last known rows are still rendered (never a blank frame). The render
  path never blocks on it — a failed or unparseable lookup simply yields no
  rows (fail-open). The detail view renders the SAME rows via the same
  cache (WL-0MVBMLY2Z0032CYR, see [Metadata panel](#metadata-panel)); the
  hover tooltip deliberately omits them (it is a compact pane-status
  summary and renders no async lookup).
- For actively-worked items (`status = in-progress`), the panel
  additionally shows **`Last command:`** — the most recent command the
  plugin dispatched against that item (`none yet` until the first
  dispatch).
- When the item has a description, the panel shows a **`Description`**
  preview: the first up-to-3 non-empty lines of the description (markdown
  source as-is, each line truncated to the pane width), so you can see what
  an item is about without opening the detail view. Items without a
  description omit the section entirely. The preview sits between the
  metadata rows and the last-command line and scrolls with the rest of the
  panel content.
- The panel scrolls **independently** of the list: press `m` to scroll the
  panel down and `M` to scroll it up. A `[m/M scroll N%]` indicator appears
  on the last panel line whenever the content overflows. Navigating the
  list, filtering, or refreshing resets the panel scroll so the top of the
  panel is always visible again.

## Priority-band grouping

Work items are bucketed by **priority band first** — `critical` → `high` →
`medium` → `low` → `In Review` (WL-0MWMQ6AV6007ZUNK) — so priority, not
stage, decides the top-level section order: a `high@idea` item can never
render below a `medium@plan_complete` one. Stage is used only as the
intra-band sub-order (`in-progress` → `plan_complete` → `intake_complete` →
`idea` → other) and as the sub-section scheme inside each band
(`<Band> Group N`, `<Band> Idea`, `<Band> Other`); the file-path conflict
groups and their `N` counter restart at `1` in every band. `In Review` stays
a single global section pinned last, whatever the priority of its members.

Grouping uses the standard lifecycle stages only — `idea`, `intake_complete`,
`plan_complete`, `in_review`, `done`. No custom stage values are required for
grouping, so podcast episode items group exactly as their frontmatter
`pipeline_stage` maps 1:1 onto the Worklog stages (PRD §7.2). Groups render
in the band-first order above as **collapsible heading rows**
(WL-0MSL5MPSZ003TG94): each heading shows the group label plus its item count
(`── High Group 1 (4) ▼ ──`), and pressing **Tab**
while a heading is selected collapses/expands that group — collapsed groups
hide their items from both the render and navigation (the heading itself
stays). The **In Review** heading carries a grey background fill (ANSI 256
colour 238) so the producer-review queue stands out from the other sections
at a glance; every other heading keeps the plain bold/stage-coloured style
(WL-0MUYJ8WJG0087VSU). Counts reflect the top-level items in the group (post
stage-filter) regardless of collapse state. Stage or priority changes re-group
items on the next refresh. Within a band, actively-worked items (`status = in-progress`)
join the band's file-path-partitioned `<Band> Group N` lists alongside
`plan_complete`/`intake_complete` items and, at equal priority, sort ahead of
them; `<Band> Idea` holds the band's `idea` items, and `<Band> Other` remains
only as a safety net for unknown/custom stages (including the removed
`in_progress`/`completed` stage values), so legacy rows still render
deterministically.

### Grouping stability (WL-0MVVLBTTP003Y4XO)

Grouping is a **content-deterministic** function of the item set. Before the
greedy first-fit packing runs, the selected items are canonicalised by a
purely content-derived key — priority band (critical → high → medium → low) →
stage sub-order (`in-progress` → `plan_complete` → `intake_complete` →
`idea` → remaining) → id. Timestamps are never part of the key, so a
comment, an audit run or any
other `updatedAt` churn cannot move an item between groups; only a material
change can (its `**Key Files:**` section, its priority, its stage/status).

### Placement stickiness (WL-0MXHUOV2K0018RZI)

Content-determinism alone still let placement depend on **which** items the
refresh selected: greedy first-fit packing, the per-band `N` counter and the
sequential section numbering all shifted when the `wl next` browse window
rotated, an item entered or left `In Review`, or a blocker pin appeared — so
unchanged work jumped groups under the operator, and `collapsedGroups` (keyed
by group number) collapsed the wrong heading.

Placement is therefore **sticky**. The default view keeps the placement it
rendered last in process memory (keyed by worklog root, beside the worklist
bundle cache — `grouping.placement-store.ts`) and hands it back on the next
refresh. An item keeps its `group`/`groupLabel` **verbatim** while

- its `**Key Files:**` list is unchanged (compared by a hash of the sorted
  path set), and
- its stage section is unchanged (`<Band> Group N` / `<Band> Idea` /
  `<Band> Other` / `In Review`, i.e. the same priority band and sub-section).

Everything else is a material move and re-places the item: it joins the
**lowest-numbered conflict-free existing group** of its section, else opens a
new group number at the end of that section. Numbers carry the display order
and are sticky, so a group is renumbered **only** to keep band-first order
intact after such an insertion: sections are walked in rank order (band order,
then `Group N` → `Idea` → `Other`, `In Review` last) and a group moves only
when it would otherwise render on the wrong side of a section it must follow —
so a medium group can never inherit a number freed by an emptied *high* group,
and a new high group can never land below the medium band
(WL-0MXHUOV2K0018RZI AC5). An already-ordered list is left untouched, so
`collapsedGroups` keeps addressing the same work. So set churn moves nobody
else, and only a real change to the item itself can move it. `updatedAt`,
comments, audits, assignee changes and description prose outside the Key Files
section never move it.

Scope and fallbacks: the guarantee applies to the **default selection list**;
the stage / priority / future filtered views and the expanded child reads are
dispatched from disjoint subsets and stay set-derived (`regroupWorkItems`
without a prior placement). The placement store is per Herdr process, is
cleared when the pane restarts, and is keyed by worklog root so one root's
placement is never applied to another; a missing or stale entry just re-derives
today's set-based grouping (fail-open, no crash, no worklog schema change).

Within every group (including `Critical Group N` and each band's
`<Band> Group N`) the sort is **priority first** — every high-priority item ranks ahead of every
medium-priority item, which ranks ahead of every low-priority item — then the
stage sub-order (actively-worked → `plan_complete` → `intake_complete` →
remaining), then `id` as a deterministic tie-break. Priority was the secondary
key before this change, so a low-priority actively-worked item no longer
outranks a high-priority `plan_complete` item.

**In Review** items are sorted within the group by priority first, then by a
deterministic **6-bucket audit predicate** (WL-0MSLPM5ZB003TADT):

| Bucket | Meaning                            |
|--------|------------------------------------|
| 1      | `needsProducerReview = true`       |
| 2      | failed audit, fresh                |
| 3      | failed audit, stale                |
| 4      | no audit                           |
| 5      | passed audit, stale                |
| 6      | passed audit, fresh                |

A "fresh" audit satisfies `auditedAt > updatedAt - 60 s` (one-sided, via the
shared `isAuditFresh` predicate); otherwise it is stale.
**Priority is the primary sort key**: all high-priority items are listed
before medium-priority items, then low. Within each priority band the six
buckets above order the items, then by `updatedAt` (older first), then by `id`
as a tie-break (WL-0MUWDW0N6003KF6G).  The same predicate is shared by the
Herdr worklist, `wl next --groups`, and `wl list --stage in_review`.

## Markdown viewer

When a work item's description carries a `Key Files:` path to a markdown
document (e.g. a podcast episode `.podcast.md`), the **detail view** renders
that file with a generic markdown viewer instead of showing only the raw
description. The viewer:

- skips the YAML frontmatter block;
- renders the full GFM construct set used in `.podcast.md` episode files and
  work-item descriptions: ATX heading hierarchy (`#`…`######` with distinct
  glyphs per level), ordered and nested bullet lists, blockquotes, GFM
  tables (aligned columns), fenced and inline code, bold/italic/
  strikethrough, links, horizontal rules, and paragraphs (word-wrapped to
  the terminal width);
- renders inline `[NOTE <id>: ...]` markers as `<id>↗` links (see
  [Inline note links](#inline-note-links));
- supports **interactive inline-note editing** on the paragraph under the
  cursor (`n,e` add/edit, `n,d` delete — see [Inline note links](#inline-note-links));
- falls back to the raw description when the file is missing/unreadable.

The **description section** of the detail view is rendered with the same
markdown renderer, so GFM-heavy descriptions (tables, bold/italic, inline
code, links, lists) display properly instead of as raw text. Markdown is
parsed with the [`marked`](https://github.com/markedjs/marked) library (a
declared dependency of `packages/herdr`), which is also present in the pi
agent dependency tree (`@earendil-works/pi-tui`), so the compatibility is
proven.

Key Files paths are resolved against the **worklog root** (the directory
containing `.worklog/`, from `HERDR_RESOLVED_CWD` / `configureWorklogTarget`)
— never the plugin pane's process CWD, which is the plugin source dir — with
fallback candidates tried in order: the worklog root, then the legacy
podcast-relative base `<root>/.llm-wiki/wiki/podcast/` (older episode items
wrote Key Files paths relative to the podcast dir rather than the wiki root),
then `process.cwd()` as a last resort.

The rendered lines appear under an `Episode file (md viewer)` heading in the
detail view, scrollable with the usual `↑↓/j:k` keys.  Scrolling the
document moves the **note cursor** onto the paragraph under the visible
line, which the inline-note chords operate on (see
[Inline note links](#inline-note-links)).

### Related Docs table of contents

When the item has at least one `.md` Key File, the **top of the detail view**
shows a persistent **`Related Docs`** table of contents listing every markdown
Key File (numbered, with a focus indicator on the selected entry). This makes
all associated documents visible — not just the first one — and lets you open
any of them:

- `↑`/`↓` and `j`/`k` move the ToC selection (clamped to its bounds).
- **`Enter`** renders the selected document's content in the markdown viewer
  (replacing the auto-rendered first file for that selection; the first file
  remains the initial default).
- The ToC stays **visible on all renders**: while the viewed document scrolls,
  the ToC remains pinned at the top of the detail view.
- Navigating **past the last ToC entry** transfers focus to document
  scrolling (the usual `↑↓/j:k`, `g`/`G`, `pgup`/`pgdn` keys apply there);
  navigating **up past the top of the document** returns focus to the ToC.
- `esc`/`q` exit the detail view as usual. Items with no `.md` Key Files
  render exactly as before (no ToC).

## Inline note links

Inline `[NOTE <id>: ...]` review-note markers (PRD §7.1) — where `<id>` is
the Worklog note-child work item id — are rendered as **clickable links** to
the note work items: the marker is displayed as `<id>↗` and the note text is
never shown in the viewer (notes are internal review notes, not dialogue).
This applies to both the description section and the markdown viewer in the
detail view.

### Interactive note editing

Any markdown document opened in the viewer (podcast scripts **and** generic
`.md` Key Files) can be annotated in place — no notes editor is needed
outside Herdr.  Two chords, scoped to the detail view, drive the feature:

- **`n,e` — add/edit note** — opens the command-input form for the note
  text.  On a paragraph that already carries a `[NOTE <id>: ...]` marker the
  form is **pre-filled with the existing note text** (edit mode); otherwise
  it is empty (add mode).  Submitting writes the marker inline at the start
  of the paragraph and the viewer reflects the change.
- **`n,d` — delete note** — removes the marker from the paragraph under the
  cursor (or, for podcast scripts, marks it `DONE` and posts a resolution
  comment — see [Podcast note-child lifecycle](#podcast-note-child-lifecycle)).

The paragraph the chords act on is the one under the **visible cursor
line** (the document scroll position).  Write-back is a **surgical
paragraph-level edit**: every byte outside the edited paragraph is preserved
byte-for-byte, and files are resolved against the worklog root via the same
`resolveKeyFilePath` convention as reads.

### Local placeholder ids (`LOCAL-<seq>`)

Generic markdown documents (no resolvable podcast episode) use a documented
**`LOCAL-<seq>`** placeholder scheme: the id is a stable hash of the document
text plus the paragraph index, so the same paragraph in an unchanged
document gets the same id across re-opens.  Local notes are never synced to
the worklog — no `wl` calls are made for them.

### Podcast note-child lifecycle (PRD §7.3)

On a podcast script whose frontmatter (`podcast_title` / `source_doc`)
resolves to an episode work item, notes are synced to the worklog:

- **Add** — the note is created as a **child work item** of the episode
  (`wl create --parent <episode>`), and the real note-child id is written
  into the marker `[NOTE <child-id>: ...]`.
- **Delete/resolve** — the marker is rewritten in the addressed form
  `[NOTE <id>: DONE ...]` and a **resolution comment** is posted on the
  note child (`wl comment add`).
- **Unresolvable episode** — when a script carries note markers but no
  episode can be resolved, a **prominent warning** is shown (never a silent
  skip) and the note falls back to a `LOCAL-<seq>` placeholder.

Episode resolution follows the podcast-script skill convention: the script
frontmatter `podcast_title` / `source_doc` is matched against the title (or
id) of the selected work item and the loaded worklist items.

### Marker-parsing limitation

`NOTE_MARKER_RE` is **non-greedy**: the note text runs to the **first `]`**
(and may span multiple lines).  Consequently, a `]` or a nested `[NOTE`
inside note text would terminate/start a new marker and mis-parse.  Keep
note text free of `]` characters; the editor does not yet escape them
(recorded as a known limitation of the marker format, PRD §7.1).

## Command log

Every command the plugin dispatches against a work item is recorded in a
local JSON log so the panel (and tools) can show what was last run against
an item. Recording is best-effort: it happens **before** the command is
executed (a downstream failure never skips the entry) and a log failure
never breaks dispatch.

- **What is recorded** — Any command routed through the plugin's dispatch
  paths (`dispatchChordCommand` / `resolveAndRouteCommand`, single-key
  shortcuts, and form submissions) that carries a work item ID, either via
  `<id>` substitution or as an explicit ID token in the command text.
- **What is not recorded** — Commands without an item ID (e.g. plain shell
  commands), commands dispatched directly through the external `wl` CLI
  outside the plugin, and failed `<id>` resolutions (no item selected).
- **Log file** — `~/.config/herdr/worklog-command-log.json`. Per item the
  log keeps the most recent `MAX_ENTRIES_PER_ITEM` (50) entries. The file
  is written atomically (temp file + rename); missing, empty, or corrupt
  JSON degrades gracefully to an empty log.

## Command input form

When a chord shortcut resolves to a command that contains **unknown identifiers** — angle-bracket placeholders other than the known `<id>` (e.g. `--status <status>`, `--stage <stage>`, `--reason <reason>`) — the plugin displays a modal form page instead of dispatching the command directly:

- One labeled input field per unknown identifier; `Tab`/`↑`/`↓` navigate between fields, `Enter` submits, `Esc` cancels.
- Identifiers may declare an inline default: `<priority default="medium">`. The field is pre-filled with the default (which is used verbatim if you submit without editing it), and you can clear it or type over it before submitting.
- The active field shows a block cursor at the end of its value; the typed value is substituted into the command on submit (`<id>` remains auto-substituted with the selected item's ID).
- **`Ctrl+V` pastes** the OS clipboard into the active field — newlines (`\n` / `\r\n`) are preserved verbatim and **do not** submit the form. Pasting reads the clipboard asynchronously (the TUI never freezes); if no clipboard reader is available the paste fails gracefully with a visible message and the form stays open.
- **`Ctrl+X` cuts** the whole active-field value to the OS clipboard and clears the field, with a confirmation toast. If the copy fails, the field value is restored so nothing is lost.
- **`Ctrl+Enter` inserts a newline** into the active field (for composing multi-line values) while plain `Enter` still submits the form.
- **Bracketed-paste** sequences (`ESC [ 200 ~ … ESC [ 201 ~`) arriving via any paste path are unwrapped so the inner content is inserted cleanly — no control-sequence characters, no accidental submit or navigation. The form tracks the open/close markers across delivery even when the terminal sends them character-by-character.
- Multi-line field values **wrap readably** within the full-pane page layout (wrapped display, page height honored, no layout breakage).
- **Optional context header** — a form may render the selected item's context above its fields: metadata rows (ID, Title, Status, Stage, Priority, Assignee) plus a line-capped summary of the item's description. The `c c` comment form supplies this so you can write an informed comment without leaving the worklist; the capability is generic (a `FormContext`), so future forms can supply their own rows/summary and forms without it render exactly as before (WL-0MX4IN4ZY001B45I).
- **Optional submit guard** — a form may reject an invalid submit (e.g. a whitespace-only comment): the form stays open, nothing is dispatched, and a clear validation message is rendered above the input hints.
- The form renders as a **full-pane page layout** — no border box, no centering: content starts at the top-left corner of the pane and wraps at the full pane width.
- The description and field values **wrap at the full pane width**; as a value wraps to more lines the form **expands downward**, bounded by the terminal height so it never overflows the pane.

Rendering is ANSI-aware: visible width is measured by stripping SGR escape sequences (no external width/wrap dependencies).

## Ship It confirmation dialog

The Ship It shortcut (`S`, Shift+s) triggers a **dev→main release** via the ship skill (`/skill:ship release`), so it must never fire on a stray keypress. Pressing `S` opens a typed-confirmation dialog anchored to the **bottom** of the selection list — the list stays visible above it (no full-screen takeover, unlike the command input form and the centered Code Freeze notice):

- The dialog shows a prompt ("Ship it? Type 'ship' to confirm, Esc to cancel") and reflects your typed input with a block cursor.
- Type `ship` (case-insensitive: `ship`, `Ship`, `SHIP`, …) and press **Enter** to dispatch `/skill:ship release` via the standard command-routing path — a global release, so **no work item id** is substituted. A "Sent" toast confirms.
- **Dedicated `Ship` tab, focused on open** (WL-0MW6FIZYI0003QEU): the release pane is placed in a tab labelled exactly `Ship` in the invoking workspace — created on first use (immediately left of the Worklog/extensions tab) and reused thereafter — instead of splitting the current tab. The new pane is focused/zoomed so the operator immediately sees the release run. Placement is fail-open: if the `Ship` tab cannot be resolved or created, the dispatch falls back to the current-pane split. See [Interactive pane placement](#interactive-pane-placement-work-item-id-tabs).
- Typing anything else and pressing **Enter** clears the input buffer and keeps the dialog open so you can retry — nothing is dispatched.
- **Esc** dismisses the dialog and returns to the selection list without dispatching anything.
- While the dialog is open all keys are consumed by it (modal input); navigation resumes after Esc.

### Ship-mode guard (pre-dialog)

Before the confirmation dialog opens, the plugin runs a **Ship Guard** to make sure no other agent pane is still working on this project (WL-0MUD6DDZC007ZSIW):

- The guard lists every **live** agent pane machine-wide (`herdr pane list`) and matches work-item IDs embedded in pane labels against the actual set of work-item IDs in the current project's worklog. The worklog query requests **only** the `id` field (`wl list --json --fields id`) — the guard needs the ID set alone, so the payload stays small (~100 KB for ~2.3 k items instead of the full ~8.5 MB worklog) and cannot overflow Node's process buffer as the worklog grows (WL-0MUEK7H39008VVUF). A pane blocks when it carries a project work-item ID **and** its agent is live (present, status not `done`/`exited`).
- If any pane blocks, the dialog is **not** opened. A full-pane modal notice (`⛔ SHIP MODE BLOCKED`) lists the offending work-item IDs and pane labels, and tells the operator to close those panes and retry. The notice is dismissed with `Esc`, `Enter`, or `q`; nothing is dispatched.
- A pane whose agent is absent, `done`, or `exited` does **not** block, even when its label carries a project work-item ID. Work-item IDs from a different project do not block (membership is by ID, not prefix).
- **One release at a time** (WL-0MW6FIZYI0003QEU): the guard also rejects a second Ship command while the first release is still active. A live agent pane inside the `Ship` tab (resolved from the invoking workspace's tab list) blocks the same way: the confirmation dialog never opens, a `⛔ SHIP MODE BLOCKED` notice names the running release, and no second pi pane is spawned. A dead/exited pane in the `Ship` tab — or the tab's bare placeholder root pane — does not block. Tab resolution is fail-open: if the tab list cannot be read, the guard cannot detect an active release and placement still works.
- **Fail safe:** if `wl list` or `herdr pane list` is unavailable, the guard cannot verify the pane state and the dialog is **not** opened. The notice names **which** query failed (`worklog list unavailable` vs `pane list unavailable`) so the operator knows what to retry, rather than pretending the project is clear.

### Code Freeze on confirm

Typing `ship` + Enter writes the Code Freeze marker **before** `/skill:ship release` is dispatched, so the freeze applies from the moment of confirmation (WL-0MUD6DDZC007ZSIW). The write is atomic (temp file + rename). If the dispatch fails — `onCommand` throws (e.g. no agent pane available) or the dispatch is a no-op — the plugin best-effort removes the marker **it wrote** and surfaces the error, so a release that never started cannot leave a stale freeze. A marker that was already active (written by the ship skill) is owned by the ship skill: the plugin neither overwrites nor clears it. The ship skill remains the authority that clears the marker on release exit.

Implementation: `ship-it-dialog.ts` holds the dialog state (`ShipItDialogState`), renders the box (`formatShipItDialog`), and composes it over the list output (`overlayShipItDialog` — bottom-anchored, within the pane height budget). `ship-guard.ts` holds the pure guard (project-ID set, blocking-pane filter, active-`Ship`-tab filter, blocked-notice formatters) and `worklist.ts` gates `openShipItDialog()` on it and writes/clears the marker on confirm. The Ship dispatch resolves its `Ship` tab through the shared interactive item-tab machinery (`interactiveTabLabel` substitutes the label for the missing work-item id) and forwards `--anchor`/`--focus` to `send-to-pi.sh`. The `S` entry in `src/shortcuts.json` is a single-key chord with `code_freeze` omitted, so it stays available during a Code Freeze (the ship skill gates itself).

> **Behavior change:** the former manual-sync `S` binding (immediate `wl sync` with a toast) was removed; background auto-sync on the timer is unchanged.

## Architecture

```
packages/herdr/
├── herdr-plugin.toml       # Herdr plugin manifest
├── README.md               # This file
├── src/
│   ├── index.ts            # Entry point — TUI main loop
│   ├── fetcher.ts          # Fetcher barrel: re-exports the fetcher.* family (see docs/dev/herdr-event-driven-refresh.md "Fetcher module layout")
│   ├── auto-sync.ts       # Background `wl sync` with configurable timer
│   ├── shortcut-config.ts  # Chord shortcut registry and config loader
│   ├── shortcuts.json      # Shortcut/chord definitions
│   ├── (icons)              # Icon & colour helpers via @worklog/shared/icons (packages/shared/src/icons.ts)
│   ├── code-freeze.ts      # Code Freeze marker detection + writer/clearer (fail-open reads)
│   ├── ship-guard.ts       # Ship It pre-dialog guard (project IDs, blocking panes, notice)
│   ├── form-dialog.ts      # Form state + rendering for parameter input (unknown <identifiers>, paste/cut/newline)
│   ├── clipboard.ts        # OS clipboard read/paste + write/copy helpers (no tmux branch)
│   ├── ship-it-dialog.ts   # Ship It typed-confirmation dialog (bottom-anchored, S shortcut)
│   ├── md-viewer.ts        # Generic markdown viewer + inline [NOTE <id>: ...] link rendering
│   ├── md-note-edit.ts     # Inline-note marker edit helpers (insert/update/remove, LOCAL-<seq>, §7.3 sync)
│   ├── command-log.ts      # Command log: record/get last command per work item
│   ├── settings.ts         # User settings management
│   ├── worklist.ts         # TUI loop, rendering, keyboard/mouse handling, command output (barrel)
│   ├── worklist.state.ts   # `WorkItemListState` (the ONE mutable list state), display rows, gated-tick + input-active predicates
│   ├── worklist.navigation.ts # `NavigationStack` (Escape history) + `StageFilter` (stage cycling)
│   ├── worklist.meta.ts    # Metadata rows, compound-row pairing, description preview cache, panel content/height
│   ├── worklist.detail.ts  # Detail view content/ToC + markdown Key Files viewer
│   ├── worklist.format.ts  # Display-width helpers (visibleLength/truncateLine) + formatTimestamp
│   ├── worklist.types.ts   # Leaf type declarations for the worklist family (no worklist imports)
│   ├── worklist.constants.ts # Stage/priority maps, ANSI escape helper, mouse tuning constants
│   └── worklist.layout.ts  # Metadata-panel height budget (computeMetadataPanelHeight) + getTermSize
├── scripts/
│   ├── open.sh             # Open the worklist pane
│   ├── open-worklog-tab.sh # Open the worklist pane in a tab renamed "Worklog"
│   ├── toggle.sh           # Toggle the worklist pane
│   ├── send-to-pi.sh       # Split pane to right, launch pi with agent command (via run-pi-agent.sh)
│   ├── run-in-pane.sh      # Run a shell command visibly in a new pane (stays open for inspection)
│   └── open-pi-agent.sh    # Open a fresh interactive pi agent pane (via run-pi-agent.sh)
└── tests/herdr/            # Test files
```

### Design decisions

- **No direct database access** — The plugin uses the `wl` CLI as the backend data source, ensuring compatibility without duplicating data-access logic.
- **Terminal UI via raw mode** — The TUI uses raw stdin mode and ANSI escape codes for rendering, making it compatible with any Herdr pane without additional dependencies.
- **Fixed-height pane rendering** — The list renderer budgets its output to `rows - 1` lines (header + display rows (headings + items) + fill + footer), reserving the last row for the transient notification line (e.g. `[Synced]`, `[Refresh failed]`). The active stage filter is shown in the header only (` (filtered: <stage>)`) — there is no standalone filter bar or blank chrome row. Heading rows count against the budget, and the below/above-the-fold `▼ more`/`▲ more` indicator rows (WL-0MSG8YXYJ008PWJJ) are reserved in the budget before the visible window is trimmed, so the pane never scrolls the header or top items off the top of the view regardless of row count (see WL-0MSAAON63003N6LO, WL-0MSGTSPXK007POB1). The header line itself is truncated to the terminal width (`cols`) via an ANSI-aware `truncateLine` helper (WL-0MSNI6TQ5003JY1Z), so it always occupies exactly one physical row even in narrow panes (e.g. 40 cols) where the full concatenated header (count + filter + auto-refresh + downtime status) would otherwise wrap and push the pane content downward.
- **Testable core** — All state management, formatting, and keyboard handling is pure logic in `worklist.ts` and its extracted sibling modules (`worklist.state.ts`, `worklist.navigation.ts`, `worklist.meta.ts`, `worklist.detail.ts`, `worklist.format.ts`), fully testable without a terminal.
- **Toast notifications instead of bottom-line status** — Transient status feedback (refresh outcomes, sync outcomes, sent/skipped command feedback, errors) is surfaced via Herdr toast notifications (`herdr notification show`) instead of being appended to the bottom of the pane output. This keeps the rendered pane within the terminal height budget, so the list header and top lines are never pushed off the top of the pane. Toast delivery requires `ui.toast.delivery = "herdr"` in `~/.config/herdr/config.toml`; toasts appear in the bottom-right corner by default. The helper lives in `notify.ts` and is fire-and-forget (failures are tolerated silently).
- **Command routing via callback** — When a chord resolves to a non-`/wl` command, it is passed to an `onCommand` callback (set by the entry point) which routes it by prefix:
  - `!!`/`!` prefixed commands (shell-executed shortcuts such as audit approve/reject, priority updates, close/delete) are run **visibly in a new herdr pane** via `scripts/run-in-pane.sh` — the wrapper keeps the pane's process alive so the pane stays open (exit status reported; dismiss with Enter or close with `prefix+x`) so the user can inspect the command output.
  - Everything else is written to stdout with a `CMD:` prefix for the calling framework (Herdr) to execute.
- **Selection-list dispatch keeps focus** — Every pane spawned from the worklist selection list (pi agent panes via `send-to-pi.sh`, and command-output panes via `run-in-pane.sh`) opens **without moving focus** by default (WL-0MSHIA53D009DJOT): the dispatch passes `--no-focus` to both launchers, so the final zoom/focus step is skipped and the selection list keeps the keyboard focus. The user can read dispatch feedback via toasts and inspect the opened pane with herdr pane navigation (`prefix+o`, `prefix+x` to close). The `P n` and `r i` shortcuts opt in to **focus the new pane immediately** (see **Focused shortcuts via `focus: true`** below). Out of scope and unchanged: the downtime worker (already `--no-focus`), the `open-pi-agent` unbound plugin action, and `open.sh`/`toggle.sh`.
- **Pi agent dispatch** — Agent commands (`/skill:*`, `/intake`, `/plan`) are intercepted by the entry point and routed to a new pi agent pane. The `send-to-pi.sh` script splits the current pane to the right (or, when the command carries a work-item ID, the item-ID tab's anchor pane — see [Interactive pane placement](#interactive-pane-placement-work-item-id-tabs)), creates a new pane, runs `pi` with the command as the initial prompt, and renames the pane to "Pi Agent". The dispatch passes `--no-focus` (selection-list dispatch keeps focus, see above) unless the shortcut opts in to **focus the new pane** (`focus: true`, see **Focused shortcuts via `focus: true`** above), in which case `--focus` is passed and the new pane is zoomed. Agent commands are routed before any prefix handling, so they are unaffected by `!!`/`!` processing.
- **No-pane dispatch via `open_pane: false`** — A shortcut entry may carry an optional `open_pane: false` flag (WL-0MSJLD1I70045ZUL) to run its command **in the background without opening a pane**: shell (`!!`/`!`) commands execute via detached `bash -c` and agent commands run headless (`pi -p --mode json`, honoring the entry's `model`), with stdout/stderr captured to a per-run log file under `<tmpdir>/herdr-background-logs/` (the path is written to stderr so it can be located for inspection). No pane is created, so the work-item ↔ pane association is skipped for agent commands. The bundled quiet state-change shortcuts use it: `a-y` audit approve, `a-r` audit reject (whose `<reason>` placeholder is collected by the form dialog before the background dispatch — WL-0MV6J4HQ0009OJPQ), `c-q` quick create (whose `<title>`/`<description>`/`<priority>` placeholders are collected by the form dialog first, then `wl create` runs in the background and the list refreshes on completion — WL-0MV6J5JXL002D8C4), `r-p-r` producer reject (whose `<producer_comment>`/`<author>` placeholders are collected by the form dialog first — WL-0MW6GG2ID006ESFS), `r-p-a` producer approve, `o-p`/`o-a`/`o-n` assignee (owner-axis) updates, `u-p-*` priority updates, and `x-c`/`x-d` close/delete — they complete silently and the worklist refresh shows the updated state. If a background command exits non-zero, a **durable failure notice** is painted over the worklist — a modal box naming the command, the exit reason (or termination signal) and the full log path, plus a short output excerpt — dismissed with Esc/Enter/q (WL-0MXF5H3OE00106SL, superseding the transient failure toast of WL-0MUEBQLRD00288VV, which the 2026-12-08 lock-timeout report showed was easy to miss). A mutation-lock timeout is additionally retried automatically — see [Background dispatch via `open_pane`](#background-dispatch-via-open_pane) — and, if every attempt times out, reported as "worklog is busy (sync in progress) — your change was NOT applied. Retry shortly." rather than with `wl`'s misleading `wl unlock` advice (WL-0MLZJ6J500NLB8FI). The full output remains in the per-run log file. Shortcuts without the flag (all other bundled entries) open a pane exactly as today.
- **Focused shortcuts via `focus: true`** — A shortcut entry may carry an optional `focus: true` flag (WL-0MT70LC6B009TL3Q) to **focus the newly opened pane** immediately after it spawns. When absent or `false` (the default) the selection list keeps focus (the behaviour above). The flag is orthogonal to `open_pane: false` (no pane → focus is moot) and invalid values are logged and treated as absent (no-focus). Focus is applied to the pane's **tab** as well as the pane itself (`run-in-pane.sh` resolves the new pane's tab via `herdr pane get` and runs `herdr tab focus` before the pane zoom, WL-0MURJ0LFH002O95I): a focused ID-carrying dispatch is anchored to the work-item-ID tab (see [Interactive pane placement](#interactive-pane-placement-work-item-id-tabs)), and `pane zoom` alone cannot switch tabs — without the tab focus the new pane would open in a background tab and the selection list would keep focus. The bundled entries with the flag are `P n` (new Pi session — blank `/prompt:`) and `r i` (producer interview — `wl interview`): `P n` puts the cursor straight in the new Pi pane for immediate typing, and `r i` puts the cursor straight in the interview pane so the producer can answer outstanding questions without an extra `prefix+o` step. Any future shortcut can opt in with the same field without a schema change.
- **Model lease release on pane close** — Pi agent panes launched by `send-to-pi.sh` or `open-pi-agent.sh` run pi via `shared/run-pi-agent.sh`, which gives the session a deterministic id (`pi --session-id herdr-<timestamp>-<pid>-<rand>`) and registers EXIT/TERM/HUP/INT traps. When the pi session ends — normal exit or pane close (`prefix+x`) — the wrapper runs `shared/release-lease-on-exit.mjs`, which posts to the Local Proxy's `POST {baseUrl}/leases/release` using the **same shared implementation** as the Pi extension (`@worklog/shared/lease-release`), so the proxy's dispatch lease is reclaimed promptly instead of lingering until timeout. The release is strictly best-effort: failures (unreachable proxy, missing `~/.pi/agent/models.json`, unconfigured provider) are silently discarded, a 5s request timeout bounds the pane-close path, and the wrapper always propagates pi's exit status (WL-0MSGI7UIH008USVB).
- **Worklog tab naming** — `herdr plugin pane open` creates tabs with generated numeric labels. The `open-worklog-tab` action wraps the same pane-open command and renames the created tab to "Worklog" via `herdr tab rename` (socket API, not session-state editing), so the worklog pane is instantly recognisable in the tab row. Each press still opens a new tab; only the label changes.
- **Model selection per shortcut** — Each LLM-bound shortcut entry in `shortcuts.json` may carry an optional `model` field (a pi model pattern such as `plan`, `code`, or `author`). When the command is dispatched to the agent channel, `--model <pattern>` is forwarded to the spawned `pi` CLI (e.g. `pi --model code '/skill:implement <id>'`), so every workflow runs on an appropriately specialised model without manual model switching. Agent-bound entries without a `model` field default to `plan`; shell (`!!`) and `/wl` filter entries never carry a model and never receive a `--model` flag. The default mapping in `src/shortcuts.json`: `/plan`, `/intake`, `/skill:audit`, `/prompt:` → `plan`; `/skill:implement` → `code`.
- **Free-form prompts via `/prompt:`** — Commands starting with `/prompt:` are also routed to the agent pane, but the `/prompt:` routing prefix is stripped before `send-to-pi.sh` runs, so pi receives only the bare prompt text (e.g. `pi "What are the audit gaps reported in the most recent audit for WL-123"`). This lets a chord shortcut open a new pi instance with an arbitrary injected prompt, not just a skill/workflow invocation. The `P-p` chord opens the command input form so you can type any free-form prompt, `P-a` opens pi with `What are the audit gaps reported in the most recent audit for <id>` (the selected item's ID is substituted automatically), and `P-n` opens a brand-new blank session (`/prompt:` with an empty prompt — no form dialog, no injected text, and no work-item association; the new Pi pane is **focused** so you can start typing immediately — see **Focused shortcuts via `focus: true`** above). Edit `src/shortcuts.json` to bind your own prompt text to any free chord.
- **Correct project directory for new panes** — Panes created by `send-to-pi.sh`, `open-pi-agent.sh`, and `run-in-pane.sh` are started in the correct project root. Herdr's `follow` CWD policy would otherwise inherit the source pane's CWD (the plugin directory), so each script resolves a target CWD (`--cwd` arg > `HERDR_RESOLVED_CWD` > `$PWD`) and applies it in both launch modes: `--no-resize` passes it to `herdr pane split --cwd`, and the default resize mode forwards it to `grid.py --cwd` which includes it in the `pane.split` RPC params. The entry point passes the resolved worklog root (`wlRoot`) so skills, `wl` commands, and relative paths operate on the user's project rather than the plugin's installation directory.
- **`<id>` placeholder resolution** — Before output, any `<id>` placeholders in the resolved command are replaced with the currently selected work item's ID. If no item is selected and the command requires `<id>`, the command is silently dropped (graceful no-op).
- **Parameter input form** — Chord commands containing unknown `<identifier>` placeholders open a modal input form (`form-dialog.ts`) before dispatch. The form renders as a **simple full-pane page**: no border or centering decorations, content starts at the top-left of the pane, and the description and field values wrap at the full pane width — bounded by the terminal height (see WL-0MSFZUS4Z006IRI3). The form supports **OS-clipboard paste (`Ctrl+V`), whole-field cut (`Ctrl+X`), and newline insertion (`Ctrl+Enter`)** plus **bracketed-paste unwrapping**, all via the herdr-local `clipboard.ts` helper (no tmux branch) so pasted multi-line text never submits the form (see WL-0MSW6KCTA0092DCV).
- **Chord shortcut system** — Multi-key chord sequences are defined in `shortcuts.json` and resolved via `ShortcutRegistry`. Chords can be filtered by view (list/detail), stage, and work-item issue type. Entries may carry an optional `model` field (see **Model selection per shortcut** above), an optional `open_pane` flag (see **No-pane dispatch via `open_pane: false`** above), and an optional `focus` flag (see **Focused shortcuts via `focus: true`** above).
- **Project-local shortcut overrides** — A consumer project can add chords or override bundled defaults **without editing the plugin bundle** by placing a `shortcuts.json` at its **worklog root** (the project root resolved via `configureWorklogTarget`; the plugin reads `<worklog-root>/shortcuts.json` when it exists). Semantics:
  - The bundled `src/shortcuts.json` is loaded first and remains the base config; a local entry with the **same `chord` + `view`** replaces the bundled entry, while local entries with new chords are appended.
  - The merge is **deterministic and deduplicated** (dedup key = `view` + `chord`); within the local file, later entries win for the same `view`+`chord`.
  - Local entries are validated with the same rules as bundled entries: an invalid entry is **logged and skipped**, and a missing/malformed local file (bad JSON, non-array) falls back to bundled-only with an error logged — a broken local file never crashes the plugin.
  - When no worklog root is resolved (uninitialized project) or no local file exists, the registry is exactly the bundled defaults and all dispatch behaviour is unchanged.
- **Metadata panel** — The selected item's metadata is shown in a panel below the list (`formatMetadataPanel` in `worklist.ts`). The list takes up to the full pane height and the panel fills the remaining space (minimum 3 rows), computed via `computeDynamicLayout` (WL-0MSQ44MDX008U69J); the panel scrolls independently (`m`/`M`) with a scroll indicator. Row building is shared with the detail view via `buildMetaRows` (`worklist.meta.ts`), so the two views never drift apart (see WL-0MSAYNVBY006LM9X). **`Assignee` (WL-0MVTPEB3A0091RDH):** `buildMetaRows` emits an `Assignee` row (raw stored value) immediately after `Effort` whenever the assignee is a non-empty, non-whitespace string, and every title-bearing surface routes through the shared `formatTitleWithAssignee` helper (`worklist.format.ts`) for the `[<assignee>] ` prefix — the list row (`formatItemLine`, inside the priority-coloured title segment), the panel `Title` row, the detail header (`formatDetailContent`) and `formatTooltipLines`. **`Blocked By` rows (WL-0MV8EZRDJ001TDA8, flicker fix WL-0MV8Q5X8U004KKAP; detail-view parity and blocker status WL-0MVBMLY2Z0032CYR):** the selected item's active blockers are resolved via `fetchBlockersForItem` (`fetcher.api.ts`: `wl dep list <id> --json` + `wl show` stage enrichment, filtered with the shared `isActiveBlocker` predicate and parsed with `parseDepListBlockersOutput`), cached per item ID in `runWorklistTui` and **kept across refreshes** — the cache is invalidated per item only when its payload signature (`status`/`stage`/`updatedAt`) changes, so unrelated refresh cycles reuse the resolved rows instead of re-entering the unresolved frame (this was the endless `Blocked By` flicker: `blockerCache.clear()` ran on every refresh); while a re-resolve is in flight the last known value is still rendered (single-flight, no duplicate spawns). Each `wl dep list` edge's `status` is passed through on the `BlockerRef` and rendered as an icon + text suffix on the row (a status-less edge renders the ID + title alone). `formatMetadataPanel` appends one `Blocked By  <id> — <title> [<status>]` row per blocker at the end of the metadata rows, and `formatDetailContent` renders the SAME rows in the detail-view metadata table (the detail view resolves blockers through the same single-flight + signature-keyed cache, so the two surfaces never spawn duplicate lookups or flicker; a failed lookup yields no rows — fail-open). The detail-view scroll clamp (`detailScrollDown`) counts the rows so they are reachable when the view scrolls. The `m`/`M` scroll clamp uses the unpadded content height (`metadataPanelContentHeight`) so the offset reaches the true bottom of the panel.
- **Command log** — Dispatched commands targeting a work item are recorded in `command-log.ts` before execution; the panel surfaces the last command for `in_progress` items. Recording is fire-and-forget (never breaks dispatch) and the log file is written atomically (see WL-0MSAYNVBY006LM9X).

## Code Freeze

While a ship-it (dev → main release) process is running, the project is put into **Code Freeze**: new implementation work must not land on `dev` until the release completes. This plugin detects the freeze and enforces it client-side in the worklist.

### Marker contract (cross-repo)

The freeze state is communicated via a marker file. The ship release process (owned by the SorraAgents ship skill — see `SA-0MSBU4OBU005WJNB`) is the authority that clears the marker on release exit; this plugin also **writes** the marker when the operator confirms Ship It (before dispatching the release), so the freeze applies immediately (WL-0MUD6DDZC007ZSIW). The file is read by this plugin:

```
<worklog-dir>/code-freeze.json
```

Where `<worklog-dir>` is the project's `.worklog/` directory (the same directory the plugin passes to `wl --worklog-dir`). The file is JSON:

```json
{
  "active": true,
  "reason": "ship release in progress",
  "startedAt": "2026-08-02T00:00:00Z",
  "pid": 12345
}
```

Semantics:

| Marker state | Freeze status |
|---|---|
| File present with `active: true` | **ON** — implementation blocked |
| File absent | OFF |
| `active: false` | OFF |
| Corrupt / unreadable file / wrong shape (non-object, missing or non-boolean `active`) | **Ambiguous** — banner shown; the downtime dispatcher treats it as ON (fail-closed) |

Fail-open is deliberate: a broken or missing marker must never block browsing the worklist. The module exposes two reads: `isCodeFreezeActive()` / `readCodeFreezeState()` keep the fail-open semantics for browsing and shortcut blocking, while `readCodeFreezeStatus()` adds a third **ambiguous** state for fail-closed consumers (the downtime dispatcher, the ambiguous-marker banner — WL-0MSQ0RPQP00636JY).

### Marker ownership

| Writer / clearer | When |
|---|---|
| Ship skill | Writes around the release; **clears** on release exit (authority) |
| Herdr plugin (`writeCodeFreezeMarker`) | On Ship It confirmation, **before** dispatching `/skill:ship release` |
| Herdr plugin (`clearCodeFreezeMarker`) | Best-effort, only when the plugin wrote the marker and the dispatch failed (throw or no-op) |

The plugin never clears a marker it did not write — an already-active freeze (the ship skill's) is left untouched on dispatch failure, because the release may already be running. If the plugin process dies between writing the marker and dispatching the release, the marker can be removed manually with `rm <worklog-dir>/code-freeze.json`.

### Plugin behaviour while frozen

- **Banner** — The selection list renders a prominent red `⛔ CODE FREEZE` banner above the header, warning that implementation is blocked. The banner respects the `rows - 1` pane-height budget (see WL-0MSAAON63003N6LO).
- **Ambiguous marker banner** — When the marker is present but cannot be trusted (unreadable file, corrupt JSON, wrong shape), the selection list renders a distinct amber `⚠ Ambiguous Codefreeze marker` banner. Browsing and all non-implement commands keep working (fail-open unchanged), but the downtime dispatcher treats the project as frozen until the marker is fixed, so the operator sees why implement/audit dispatch is disabled.
- **Implement shortcut hidden** — The `i` / `/skill:implement` shortcut in `shortcuts.json` carries `"code_freeze": "block"`, so while a freeze is active it is filtered out of the shortcut registry: it does not appear in the footer/chord help hints and pressing it does nothing (no dialog, no dispatch). See [Shortcut filtering during a freeze](#shortcut-filtering-during-a-freeze).
- **Implement commands blocked** — Any implement command (`/skill:implement`, `/skill:implement-single`, `/skill:implementall`, via single-key `i`, chord, or typed dispatch) is **not** routed: no pi agent pane is spawned, no work item is claimed, and no `<id>` substitution happens. The marker is re-read at dispatch time, so a freeze that starts between refreshes is still enforced.
- **Notice dialog** — When an implement command is attempted during a freeze, a modal dialog explains that implementation is blocked until the release finishes. Dismiss with `Esc`, `Enter`, or `q` to return to the list.
- **Downtime dispatcher freeze gate** — While the marker is frozen **or ambiguous**, the downtime worker skips its audit and non-critical implement dispatch tiers (no new audits/implementations during a release); the plan/intake tiers continue, and the critical tier pauses only its implement-kind (plan_complete) candidates (Q1 split-by-skill — critical intake/plan prep continues). See [Downtime worker](#downtime-worker-local-llm-idle-dispatch).
- **Other commands unaffected** — Audit, intake, plan, review, priority,
  search, and navigation continue to work normally during a freeze. The Ship
  It shortcut (`S`) also stays available during a freeze: the release
  command is NOT `code_freeze: "block"` — the ship skill gates itself, so
  the confirmation dialog still opens and the user can consciously dispatch
  the release even while a freeze is active. The Ship-mode guard still runs
  first, so live agent panes carrying project work-item IDs continue to
  block the dialog (see [Ship-mode guard](#ship-mode-guard-pre-dialog)).

### Shortcut filtering by work-item type

Each entry in `shortcuts.json` may carry an optional `work_item_types` array
limiting the shortcut to work items whose issue type is listed
(WL-0MSKH1J0R003BM2M):

| `work_item_types` value | Behaviour |
|---|---|
| `["podcast"]` | Shortcut visible only on `podcast`-typed work items |
| `["bug","docs","feature","task","chore","epic"]` | Shortcut visible only on code and docs work item types |
| omitted | Always shown (backward compatible) |

Semantics:

- The JSON key is snake_case (`work_item_types`); the parsed TS field is
  camelCase (`workItemTypes`) — matching the `code_freeze`→`codeFreeze`
  convention.
- Any non-array / empty / non-string value is logged as invalid and treated
  as omitted (always shown) — a bad value never hides or breaks a shortcut.
- When the selected item's `issueType` is not available (or the entry has no
  allowlist), behavior is exactly as before: all entries are candidates.
- The registry methods `lookupChord()`, `lookupChordEntry()`,
  `getEntriesForStage()`, `getChordByPrefix()`, `getChordByLeader()`, and
  `getChordEntries()` accept an `issueType` parameter and exclude entries
  whose allowlist misses it, so footer hints, chord hints, and dispatch
  lookups all respect the gating automatically.
- **Bundled restriction:** the code-workflow chords `n` (intake), `p` (plan),
  and `i` (implement) carry `work_item_types: ["bug","docs","feature",
  "task","chore","epic"]`, so they are hidden on non-code and non-docs types
  (e.g. `podcast`). All other bundled shortcuts (audit `a-*`, producer review
  `r-p-r`/`r-p-a`/`r-i`, housekeeping `u-*`/`x-*`/`c`/`s`/`P-*`/`f-*`) remain untyped and are
  available on all types. Consumer projects can add their own type-gated
  chords (e.g. a `w` chord leader → `wiki-podcast-script` for `podcast`
  items) via the project-local `shortcuts.json` mechanism above.

### Podcast-progression dispatch markers (OSL-0MSKFXM380098LFL,
OSL-0MSKVB5K6008XFOQ)

Consumer projects that produce podcasts via Worklog episode items (issue
`podcast`) can define progression chords in their project-local
`shortcuts.json` that dispatch the podcast pipeline skills. Four markers are
resolved by the worklist **at dispatch time** from the selected item's
`Key Files:` section and lifecycle context — they never fall through to the
modal input form:

| Marker | Resolution | Typical command |
|---|---|---|
| `<podcast-target>` | `w s` write-script sub-chord: stage `intake_complete` (sourced) → `--doc <first .md> --force-single`; otherwise with open editor-note children → `--rewrite <first .podcast.md>`; otherwise a belt-and-braces error is shown and nothing dispatches (never authors a duplicate) | `/skill:wiki-podcast-script <podcast-target>` |
| `<podcast-review>` | `w r` write-review sub-chord: first `.podcast.md` Key File in raw form (runs the 6 reviews with `--review`; belt-and-braces error when no script exists yet) | `/skill:wiki-podcast-script --review <podcast-review>` |
| `<podcast-both>` | `w b` write-both sub-chord: first `.podcast.md` Key File in raw form (runs reviews + rewrite in one pass with `--review-rewrite`, 7 LLM calls; belt-and-braces error when no script exists yet) | `/skill:wiki-podcast-script --review-rewrite <podcast-both>` |
| `<podcast-script>` | `t` TTS chord: first `.podcast.md` Key File, normalized to the wiki-dir-relative `podcast/...` path the TTS skill expects (the canonical worklog-root-relative `.llm-wiki/wiki/podcast/...` form is stripped of its wiki-root prefix; errors when no script exists yet) | `/skill:wiki-tts-generate --podcast-file <podcast-script>` |

All markers require the chord entry to carry `work_item_types: ["podcast"]`
so they are only visible on podcast-typed items (see [Shortcut filtering by
work-item type](#shortcut-filtering-by-work-item-type)); the `w` sub-chords
should additionally be stage-limited to the podcast lifecycle
(`w s`: `intake_complete`, `plan_complete`, `in_review`, `done`; `w r` /
`w b`: `plan_complete`, `in_review`, `done` — the stages where a script
exists).

### Background dispatch via `open_pane`

Each entry in `shortcuts.json` may carry an optional `open_pane` boolean
controlling whether dispatching the shortcut opens a visible pane
(WL-0MSJLD1I70045ZUL):

| `open_pane` value | Behaviour on dispatch |
|---|---|
| `false` | Command runs **in the background — no pane opens**. Shell (`!!`/`!`) commands run via detached `bash -c`; agent commands (`/skill:*`, `/intake`, `/plan`, `/prompt:`) run headless via `pi -p --mode json` (honoring the entry's `model`). stdout/stderr are captured to a per-run log file under `<tmpdir>/herdr-background-logs/`; the path is written to stderr so it can be located for inspection. A non-zero exit paints a durable, dismissable **failure notice** over the worklist — the command, the exit code/signal, a short output excerpt and the full log path — so a failed background command can never be mistaken for a dropped keypress (WL-0MXF5H3OE00106SL; it replaces the transient toast of WL-0MUEBQLRD00288VV). A mutation-lock timeout is retried first (see below). The work-item ↔ pane association is skipped when no pane is created. |
| omitted (or `true`) | A pane opens exactly as today — shell commands in a visible "Command Output" herdr pane, agent commands in a pi agent pane (backward compatible). |

Semantics:

- The JSON key is snake_case (`open_pane`); the parsed TS field is camelCase
  (`openPane`) — matching the `code_freeze`→`codeFreeze` convention.
- Any non-boolean value is logged as invalid and treated as omitted (a pane
  opens) — a bad value never hides or breaks a shortcut.
- Bundled quiet state-change shortcuts carry `"open_pane": false`: `a-y`
  (audit approve), `a-r` (audit reject), `c-q` (quick create),
  `r-p-r` (producer reject), `r-p-a` (producer approve),
  `u-p-l/m/h/c` (priority updates), and `x-c`/`x-d` (close/delete). They run
  to completion in the background and the worklist refresh shows the updated
  state — including `a-r` and `c-q`, whose placeholders
  (`<reason>`/`<title>`/`<description>`/`<priority>`) are collected first:
  after the placeholder form is submitted the resolved command is dispatched
  with the inherited `open_pane: false`, so it runs in the background exactly
  like the placeholder-free shortcuts (WL-0MV6J4HQ0009OJPQ,
  WL-0MV6J5JXL002D8C4). `c-q`'s background `wl create` refreshes the list on
  completion so the newly created item appears without a manual refresh
  (WL-0MT1KB70U0012X6T). All other bundled shortcuts omit the field and keep
  today's pane-opening behaviour.
- Form-triggered commands (shortcuts whose command contains an unknown
  `<identifier>` placeholder, e.g. `a-r`'s `<reason>`) honour the flag
  identically to placeholder-free shortcuts (WL-0MV6J4HQ0009OJPQ): once the
  placeholder form is submitted, the form-dialog dispatch forwards
  `openPane` (plus `onRefresh` for background dispatches and `focus`) using
  the same arity rules as direct dispatch. A form-triggered shortcut that
  omits `open_pane` opens a pane exactly as before, and a background
  form-triggered dispatch still paints the durable failure notice on a
  non-zero exit and refreshes the list when the command completes.
- **Lock-timeout retry (AC3, WL-0MXF5H3OE00106SL).** A failed background
  command is classified from the tail of its run log. When the failure is a
  mutation-lock acquire timeout (`Failed to acquire file lock … timeout`) and
  the command is an **idempotent `wl update …`**, it is retried on the same
  command into the same (append-mode) log after 2 s and then 5 s — three
  attempts in total. Intermediate attempts produce no operator feedback; only
  the final outcome is reported (the notice, or nothing on success) and the
  list refreshes once. Non-idempotent commands — `wl create`,
  `wl comment add`, headless agent dispatches (`/skill:*`, `/intake`, …) — are
  never retried: a repeat could duplicate an item or a comment, so they fail
  fast into the notice. Rationale: `wl update` sets absolute values, so a
  repeat is safe; the plugin has no durable queue, and the retry must not
  outlive the view.

### Shortcut filtering during a freeze

Each entry in `shortcuts.json` may carry an optional `code_freeze` field controlling its visibility while the project is frozen (WL-0MSD81VEL009XHWA):

| `code_freeze` value | Behaviour during a freeze |
|---|---|
| `"block"` | Shortcut hidden: excluded from registry lookups and help hints; pressing its key does nothing |
| `"allow"` | Shortcut always shown, even during a freeze |
| omitted | Always shown (backward compatible) |

Any other value is logged as invalid and treated as omitted (always shown) — a bad value never hides or breaks a shortcut. The registry methods `lookupChord()`, `lookupChordEntry()`, `getEntriesForStage()`, `getChordByPrefix()`, `getChordByLeader()`, and `getChordEntries()` accept a `codeFreezeActive` parameter and exclude `"block"` entries while a freeze is active, so footer hints, chord hints, and dispatch lookups all respect the freeze automatically.

This plugin only **reads** the marker; writing/clearing it is the ship release process's job (tracked in `SA-0MSBU4OBU005WJNB`).

## Development

```bash
# Run the plugin directly (outside Herdr)
# src/start.ts is the resilient pane entry (the manifest command); it wraps
# src/index.ts so a module-load failure fails with an actionable message. The
# diagnostic names the real cause: a stale @worklog/shared build, a stale
# packages/herdr build, or — when the error text does not say — both.
npx tsx packages/herdr/src/start.ts

# Run tests
#
# The herdr package suite is a SEPARATE, opt-in gate — it is not part of the
# canonical full suite (`npm --silent test -- tests`), by producer decision on
# WL-0MVFZVIA50062TJ8. Run it through the sanctioned test-skill runner so the
# run is cache-recorded and visible to the audit; an ad-hoc `npx vitest` run
# is invisible to the audit.
python3 <test-skill>/scripts/run_tests.py --type herdr --json    # types.herdr
python3 <test-skill>/scripts/run_tests.py --group herdr --json   # groups.herdr

# Plugin/pane tests that live under tests/herdr/ ARE part of the canonical
# full suite since WL-0MVG4FF9200346NR (the canonical command is the `tests/`
# umbrella), so they run there — no separate npx invocation is needed.

# Build TypeScript (compiles packages/shared first, then the plugin)
cd packages/herdr && npm run build

# Type-check the plugin (npm run typecheck from the repo root runs this plus
# the root and packages/shared projects). This is the authoritative
# type check — src/build-guard.test.ts below is a secondary, profile-local
# assertion that only runs under --type herdr / --group herdr.
npm --prefix ../.. run typecheck:herdr
```

The `herdr` type is defined in `.pi/skills_extensions/test/extension.json`, and
the `herdr` group (with `paths: ["packages/herdr/**"]`) in
`.pi/test-config.json`. Both resolve to
`npm --silent test -- packages/herdr/src`, and a change under
`packages/herdr/**` makes `implement.py finish` auto-select the group. See
[Test gates](../../docs/dev/test-suite-baseline.md#test-gates) for which suites
each gate runs and why the herdr suite stays out of the canonical full suite.

## Troubleshooting

### The Worklog tab closes immediately on open

The pane intentionally never dies silently. The entry launcher
(`src/start.ts`) prints an actionable diagnostic and — when it is attached
to a real terminal — stays open until you press Enter.

If it reports an ESM `does not provide an export named ...` error, the
launcher reads the failing specifier from the error text and names the build
that drifted, with the command that actually repairs it:

- **"The plugin loaded a STALE copy of the shared Worklog code"** — the
  specifier is `@worklog/shared…`, so `packages/shared/dist` predates the
  current source. Rebuild from the repository root and reopen the tab:

  ```bash
  npm run build
  ```

  `npm run build` rebuilds `packages/shared/dist` and re-links
  `packages/herdr/node_modules/@worklog/shared` to the live workspace package
  (via `scripts/install-herdr.sh` step 0b / `link-shared.mjs`).

- **"The plugin's own module and its build output disagree"** — the specifier
  is relative (for example `./downtime-worker.constants.js`), so the compiled
  `packages/herdr` output predates the current source (typically after a merge
  or an interrupted build). Rebuild the plugin:

  ```bash
  npm run build --prefix packages/herdr
  ```

  A repository-root `npm run build` also compiles `packages/herdr`, so it
  works as a fallback if you would rather do a full build.

- **"A module the plugin loads is missing an expected export"** — the error
  text does not identify the drifted build (it names another bare package, or
  no specifier at all), so the launcher claims no single cause and offers both
  rebuilds above.

If you only want to refresh the plugin dependency without a full build, run
`npm install --prefix packages/herdr` (its `postinstall` re-links the
symlink).

`npm run typecheck` reports type errors but does not emit output, so it cannot
repair a stale `dist/` — use a build command above.

### Plugin actions fail with `herdr CLI not found ('…/herdr (deleted)')`

After an in-place `herdr update`, the still-running server keeps the **old**
binary inode. Herdr derives `HERDR_BIN_PATH` from its own `/proc/self/exe`,
so every pane and plugin action inherits the stale path with Linux's
` (deleted)` marker appended — a path that can never be executed.

Since WL-0MVXRZL9H001GQ7A the plugin's shell scripts and TypeScript modules
resolve the CLI through one shared resolver (`shared/herdr-bin.sh` and
`src/herdr-bin.ts`): the marker is stripped, the resulting path is validated,
and `herdr` on `PATH` is used as the fallback. Actions therefore keep working
for the rest of the stale server's lifetime.

To clear the stale server itself (it will then inject a valid path again),
restart herdr or use `herdr update --handoff` — this disturbs open panes/tabs,
so it is not done automatically.

## License

MIT — see [LICENSE](../../LICENSE) for details.
