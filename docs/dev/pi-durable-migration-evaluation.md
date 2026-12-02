# Evaluation: Moving ContextHub to Pi Durable

**Work item:** WL-0MWXBZEYH001GFBX — Evaluate moving ContextHub to Pi Durable

**Status:** Evaluation complete.

**Verdict:** **Do not port.** ContextHub is a Git-backed issue tracker plus an
orchestration layer; `@earendil-works/pi-durable` is a durable agent harness. Only
one feature area (agent-execution durability) overlaps, and that overlap is small,
already solved locally, and currently built on an `experimental` API. A narrowly
scoped partial re-platform is the only variant the evidence supports, and it is not
recommended now (see [Recommendation](#4-recommendation)).

**Authoritative source for Pi Durable:** the package README at
<https://github.com/earendil-works/pi/blob/main/packages/durable/README.md>
(captured for this evaluation as `SRC-2026-11-26-006`). ContextHub claims are
grounded in this repository's own documentation; the per-row citations are in
[Sources and traceability](#6-sources-and-traceability).

---

## 1. Framing

### What ContextHub is

A multi-package TypeScript monorepo built around **Worklog**: a hierarchical,
Git-friendly issue tracker whose runtime source of truth is SQLite
(`.worklog/worklog.db`) with an ephemeral JSONL snapshot for Git transport. Around
that core sit a `wl` CLI (with REST API, shell completion and a plugin system), a
Herdr plugin (worklist UI plus agent dispatch, the downtime worker and the
hydrator), a set of Pi coding-agent extensions, and the `AGENTS.md`/skill workflow
that drives agents through claim → define → plan → implement → review.

### What Pi Durable is

A durable **agent harness** library. Conversations, model turns, tool calls and
host-defined document/task state are committed to storage before anything is
shown, so a process that dies mid-turn resumes from its last checkpoint. It
provides conversations, commits, typed documents, durable tasks (with sleeps,
signals, child tasks and a task graph), extensions (tools, system-prompt sections,
hooks, wrappers, tasks), subagents, compaction, and pluggable storage backends
(Memory, IndexedDB, SQLite, JSONL). It is explicitly **experimental**: "the API
changes without notice between releases".

### What "port" could mean

Three readings, used throughout this document:

1. **Full port** — ContextHub's data model and behaviour are re-implemented on Pi
   Durable primitives, and Pi Durable becomes the platform.
2. **Partial re-platform** — only a slice (for example agent-execution durability)
   moves onto Pi Durable; the tracker and its interfaces stay.
3. **Wrapper** — Pi Durable is embedded inside ContextHub and exposed through the
   existing `wl` surfaces.

### Fit legend

| Fit | Meaning |
|---|---|
| **Wrapper** | Pi Durable supplies the needed primitive; a thin adapter implements the feature. |
| **Rewrite** | The behaviour could be built on Pi Durable primitives, but only as a new implementation, with little or no reuse and no functional gain. |
| **No home** | The feature belongs to a different layer; Pi Durable offers no primitive for it, and forcing it in would invert the harness's model. |

---

## 2. Feature-by-feature overview

One row per major feature area. "Re-implementation" is 2–3 sentences on how the
feature *could* be expressed in Pi Durable — not a recommendation that it should be.

| # | Feature area | ContextHub today | Plausible Pi Durable re-implementation | Fit |
|---|---|---|---|---|
| 1 | **Issue-tracker core** — work items, hierarchy, stages/status, priority, type, tags, comments, dependencies, soft-delete, sort order, acceptance criteria | Relational tables in SQLite with a typed data layer and `wl` commands; see `src/database.ts`, `src/types.ts`, `src/commands/`. | Pi Durable has no issue entity. The nearest construct is a `defineDoc` document holding items as typed JSON, but documents are conversation-scoped with no relational query surface, so every filter, hierarchy walk, dependency resolution and text search would be hand-rolled over a JSON blob. Comments could be entries, but only inside a conversation, and status/stage/priority/AC schema would be entirely bespoke. | **No home** |
| 2 | **SQLite/JSONL persistence and migrations** — runtime DB, ephemeral JSONL, versioned migrations, repair tooling | SQLite is the runtime source of truth; `wl sync` exports JSONL for Git; `docs/migrations.md` and `src/migrations/` version the schema. | Pi Durable ships SQLite and JSONL *storage backends*, but they hold the harness's own conversation/document/task schema, which is not a user-facing relational model, and it has no user migration framework. A tracker would need a second store beside the harness, so the backends do not replace the current one. | **No home** |
| 3 | **Git-backed sync, multi-project and cross-repo dependencies** — `wl sync`, delta sync, author-identity gate, prefixes, foreign blockers | JSONL pushed to `refs/worklog/data`, merged with conflict resolution; incremental deltas; per-project prefixes; cross-repo edges (`DATA_SYNCING.md`, `MULTI_PROJECT_GUIDE.md`). | Pi Durable's JSONL backend is a local append-only directory, and the README states one process writes a storage at a time with no cross-process locking; there is no Git transport, merge rule or shared canonical ref. Multi-user collaboration would have to be rebuilt outside the harness, and its single-writer contract conflicts with several hosts writing the same tracker. | **No home** |
| 4 | **GitHub Issues mirroring** — push/import, label mapping, sub-issue hierarchy, throttling | `wl github push`/`import` with `wl:` label mapping, GraphQL sub-issues, throttling and import-create-new (`DATA_SYNCING.md`). | Nothing in Pi Durable is GitHub-aware. A host extension could implement the mirroring over whatever store holds the items, but that is application code either way, so the port would move code rather than gain a primitive. | **No home** |
| 5 | **CLI, REST API and shell completion** — ~40 `wl` subcommands, fast-path startup, read cache, HTTP routes, bash/zsh completion | `src/cli.ts` fast path plus a lazy command registry; `src/api.ts` serves the REST endpoints; `wl completion` (`CLI.md`, `API.md`). | Pi Durable is a library, not a CLI or a server: it exposes no command surface and no HTTP routes. A new CLI/API would still own argument parsing, output formats, completion and caching, so Pi Durable would sit behind them without removing any of that work. | **No home** |
| 6 | **Plugin system** — custom `wl` commands loaded at runtime | `wl plugins` plus `src/plugin-loader.ts` and the plugin API (`PLUGIN_GUIDE.md`). | Pi Durable extensions bundle *harness* tools, prompt sections, hooks and tasks for a registry; they cannot add CLI subcommands. The plugin contract targets a different extension point, so it would not survive a port. | **No home** |
| 7 | **Audit/review/claim lifecycle** — audit verdicts, freshness fingerprints, waivers, auto-revert, assignee hold, claim reaping | `audit_results` is the source of truth; `wl audit*` commands; auto-revert on "not ready"; `docs/dev/assignee-release.md`, `src/claim-hold.ts`. | Durable tasks with checkpoints and `beforeTool`/`afterTool` hooks could model a per-item review pipeline, and a `beforeTool` gate could block work until a review signal arrives. But audit fingerprints, waiver precedence, staleness windows and the assignee scheduling hold are tracker-domain rules with no primitive, so the semantics would be rebuilt from scratch. | **Rewrite** |
| 8 | **Herdr worklist UI** — browse/filter/hierarchy/detail, chords, metadata panel, markdown viewer, code-freeze banner | A Herdr plugin TUI in `packages/herdr/`, driven by `wl` reads and pane state (`packages/herdr/README.md`). | Pi Durable is headless. It offers `watch()` views, a task graph and documents for a UI to render, but ships no terminal UI, no panes or tabs, and no input model. Re-implementing the worklist on Durable would mean writing a brand-new TUI client, not porting one. | **No home** |
| 9 | **Agent dispatch/orchestration** — pane dispatch, downtime worker, hydrator, leader election, local-LLM idle dispatch, capacity reservation | Herdr plugin: leader-elected downtime dispatcher with a machine-wide coordination file, a 30 s hydrator, local proxy slot reservation and request priority (`packages/herdr/README.md`, `docs/dev/downtime-dispatcher.md`). | Partial overlap: `defineTask` durable tasks, child tasks, `sleepUntil`, signals and the task graph could model a dispatch queue and idle polling that survives restarts, and `afterRun` hooks could chain follow-up work. Pane creation, workspace/tab naming, cross-instance leader election and GPU slot reservation remain host and OS concerns outside a single-process harness. | **Rewrite (partial)** |
| 10 | **Pi extension modules** — activity indicator, session-health footer, model display, guardrails, `skill_path`, `/retry`, lease release, local preference | Pi coding-agent extensions in `packages/tui/extensions/` hooking the TUI footer, provider requests and session events (`packages/tui/extensions/README.md`). | Pi Durable has its own extension API for *its* harness (tools, sections, hooks, tasks), not the Pi coding-agent extension API these modules target. They depend on TUI rendering, provider-request shaping and session events that Durable does not expose in the same form, so porting them is a rewrite against a different, experimental surface. | **No home** |
| 11 | **Maintenance routines** — scheduled test/standup/refactor runs at high priority | A skill writes `.worklog/scheduled-prompts.json`; the downtime worker dispatches at high priority (`skill/maintenance-routines/SKILL.md`). | A durable `defineTask` could hold the schedule and `sleepUntil` the next slot, replacing the timer. The routines themselves are prompt and skill assets consumed by the agent, not harness state, so only the timer would move. | **Wrapper (timer only)** |
| 12 | **Interview / local-LLM** — `wl interview`, local provider config, per-request priority and routing | `src/interview/` drives a local model; `LOCAL_LLM.md` configures providers and `X-Priority` routing. | An interview maps naturally to a conversation with a local model, using per-conversation model choice and `@earendil-works/pi-ai` for access. Proxy routing and the `X-Priority`/reservation headers would need a `beforeProviderRequest` hook or host plumbing. | **Rewrite** |
| 13 | **Doctor/repair** — integrity checks, dangling parents, prefix checks, foreign-item cleanup, pruning, cache maintenance | `wl doctor` subcommands over the tracker DB (`DOCTOR_AND_MIGRATIONS.md`, `src/doctor/`). | Pi Durable reports its own failures (`migration_failed`, `task_faulted`, `storage_failed`) via `onReport` and recovers its own storage, but it exposes no repair surface over user data. Tracker integrity checks would be bespoke host code against the separate store. | **No home** |
| 14 | **`AGENTS.md` workflow integration** — workflow guidance, stages, skills, claim/hold conventions | `wl init` installs AGENTS.md guidance; skills drive claim → define → plan → implement → review (`AGENTS.md`, `docs/AGENTS-INSTALL.md`). | `AGENTS.md` and skills are prompt assets for the agent, not harness state, so there is nothing to port beyond copying text. Pi Durable hooks and tasks could mechanically enforce parts of a workflow, but the guidance itself stays in the host. | **No home** |

---

## 3. Does not map well

Each flagged feature with a one-line rationale. "No home" means Pi Durable has no
primitive for it; "Rewrite" means it could exist on generic primitives only by
rebuilding the semantics.

**No home**

- **Issue-tracker core** — Pi Durable has no issue entity, and its documents are conversation-scoped typed JSON with no relational query surface.
- **SQLite/JSONL persistence** — the backends store the harness's own schema, not a user relational model, and there is no user migration framework.
- **Git-backed sync and multi-project/cross-repo** — no Git transport, merge rule or shared canonical ref, and the documented single-writer model conflicts with multi-host collaboration.
- **GitHub Issues mirroring** — nothing is GitHub-aware, so the port moves code without gaining a primitive.
- **CLI, REST API and completion** — a library exposes no command surface or HTTP routes; the front-end work remains.
- **Plugin system** — Pi Durable extensions cannot add `wl` subcommands; the extension contract is different.
- **Herdr worklist UI** — Pi Durable is headless with no panes, tabs or input model; a Durable worklist would be a new TUI.
- **Pi extension modules** — they target the Pi coding-agent extension API, not Pi Durable's harness extension API.
- **Doctor/repair** — no repair surface over user data; checks would be bespoke host code against a separate store.
- **`AGENTS.md` workflow integration** — prompt and skill content, not harness state.

**Rewrite (semantics rebuilt on generic primitives)**

- **Audit/review/claim lifecycle** — tasks and tool hooks could hold a review pipeline, but audit fingerprints, waivers, staleness and the assignee hold have no primitive.
- **Agent dispatch/orchestration (partial)** — durable tasks and signals can model dispatch state, but pane/tab management, leader election and GPU reservation stay in the host.
- **Interview / local-LLM** — a conversation plus a provider-request hook works, but the proxy routing and priority plumbing is host code.

---

## 4. Recommendation

**Do not port.** The mapping evidence is lopsided: ten of fourteen feature areas
have no home in Pi Durable, three would be rewrites with no functional gain, and
one (maintenance routines) moves only a timer. The platform's actual value — a
Git-backed, multi-user issue tracker with hierarchy, audit and a rich worklist —
rests on exactly the concerns Pi Durable does not model: a relational domain
schema, a shared canonical store with merge semantics, project-wide rather than
conversation-scoped state, and a TUI.

The one credible alternative is a **narrow partial re-platform**: move only the
downtime dispatcher and hydrator's durable *task state* (leader lease, coordination
offers, in-flight dispatch) onto Pi Durable tasks, signals and the task graph,
keeping pane management, the tracker and the worklist where they are. That is not
recommended now: the overlap is a fraction of the orchestration layer, ContextHub's
SQLite-plus-locks design already covers it, and the gain would be measured against
an experimental API whose documented single-process, single-writer model does not
fit a multi-instance dispatcher. If the producer still wants to explore it, it
belongs in a separate, time-boxed spike work item — not a migration.

### What would change the verdict

- Pi Durable reaches a stable (post-experimental) release with a documented
  deprecation policy.
- It gains project-scoped (not just conversation-scoped) state or a first-class
  issue/task registry with relational queries.
- It gains a supported multi-host, Git-backed shared store with merge semantics.
- ContextHub's own orchestration durability becomes a measured bottleneck that its
  current locks and hydrator cannot hold.

Any of these would justify a fresh evaluation; none is true today.

---

## 5. Top risks and unknowns

| # | Risk / unknown | Why it matters |
|---|---|---|
| R1 | **Experimental status** — the README states the API "changes without notice between releases" | A port would couple ContextHub's core to an unstable surface with no semver or deprecation guarantee; upgrade churn would land on the tracker. |
| R2 | **Layer mismatch** — harness vs tracker | Forcing tracker data into conversation-scoped documents would invert Pi Durable's model and leave every domain query to bespoke code. |
| R3 | **Single-writer, single-process storage** | The documented "one process writes a storage at a time; no cross-process locking" contract does not fit multi-user, multi-host collaboration. |
| R4 | **Loss of encoded domain semantics** | Stages, audit fingerprints, waiver precedence, claim holds, priority bands and acceptance criteria encode years of workflow decisions that no primitive preserves. |
| R5 | **Migration cost with no functional gain for the core** | Rewriting the tracker, sync, GitHub mirror, CLI/API, worklist and plugin system would be large, while the value-bearing features gain nothing. |
| R6 | **Ecosystem and version coupling** | A port adds `pi-ai`, `chord` and `pi-schema` as runtime dependencies and couples ContextHub's release cadence to the Pi harness. |
| U1 | **Document scope** — only `scope: "conversation"` is documented for `defineDoc` | If project-wide documents are unavailable, the tracker cannot be a document at all; needs checking before any spike. |
| U2 | **Custom storage bridging** — a custom `Storage` backend (the conformance suite exists) might bridge to SQLite | Could soften the persistence mismatch, but it is an unproven design, not a documented feature. |
| U3 | **Operational maturity at ContextHub's scale** | The README is thorough but there is no evidence of production use at this repository's work-item volume or multi-host load. |

---

## 6. Sources and traceability

Per-row grounding. ContextHub sources are repository documents; Pi Durable sources
are sections of the authoritative README (`SRC-2026-11-26-006`).

| Row | ContextHub source | Pi Durable README section |
|---|---|---|
| 1 Issue-tracker core | [`README.md`](../../README.md), [`CLI.md`](../../CLI.md), [`DATA_FORMAT.md`](../../DATA_FORMAT.md) | Concepts (Conversation, Document, Entry); Your Own State |
| 2 Persistence and migrations | [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md), [`docs/migrations.md`](../migrations.md) | Storage; Persist and Resume |
| 3 Git sync, multi-project, cross-repo | [`DATA_SYNCING.md`](../../DATA_SYNCING.md), [`MULTI_PROJECT_GUIDE.md`](../../MULTI_PROJECT_GUIDE.md) | Storage (JSONL; "one process writes a storage at a time") |
| 4 GitHub mirroring | [`DATA_SYNCING.md`](../../DATA_SYNCING.md) | (no GitHub-aware surface) |
| 5 CLI, REST API, completion | [`CLI.md`](../../CLI.md), [`API.md`](../../API.md) | (library only; Quick Start) |
| 6 Plugin system | [`PLUGIN_GUIDE.md`](../../PLUGIN_GUIDE.md) | Extensions; Tools |
| 7 Audit/review/claim lifecycle | [`docs/AUDIT_STATUS.md`](../AUDIT_STATUS.md), [`AGENTS.md`](../../AGENTS.md), `src/claim-hold.ts` | Hooks (Tasks; Hooks; Gates before a tool runs) |
| 8 Herdr worklist UI | [`packages/herdr/README.md`](../../packages/herdr/README.md) | Watching a Conversation; Task Graph |
| 9 Agent dispatch/orchestration | [`packages/herdr/README.md`](../../packages/herdr/README.md), [`docs/dev/downtime-dispatcher.md`](./downtime-dispatcher.md) | Child Tasks; Signals; Sleeping and Waking Up; Task Graph |
| 10 Pi extension modules | [`packages/tui/extensions/README.md`](../../packages/tui/extensions/README.md) | Extensions (harness API) |
| 11 Maintenance routines | [`skill/maintenance-routines/SKILL.md`](../../skill/maintenance-routines/SKILL.md) | Persist and Resume (Sleeping and Waking Up) |
| 12 Interview / local-LLM | [`LOCAL_LLM.md`](../../LOCAL_LLM.md), [`docs/ARCHITECTURE.md`](../ARCHITECTURE.md) | Per-Conversation Agent; Hooks (`beforeProviderRequest`) |
| 13 Doctor/repair | [`DOCTOR_AND_MIGRATIONS.md`](../../DOCTOR_AND_MIGRATIONS.md) | Errors; Failures and Recovery |
| 14 `AGENTS.md` workflow integration | [`AGENTS.md`](../../AGENTS.md), [`docs/AGENTS-INSTALL.md`](../AGENTS-INSTALL.md) | (prompt assets; System Prompt) |
