# Worklog Pi Extension

Extension modules for the Worklog Pi agent integration.

This extension auto-loads into every pi session via the global extension
install (`~/.pi/agent/extensions/worklog` → `packages/tui/extensions`). It
registers the agent-side plugin modules that complement the Herdr plugin
(which provides work item browsing and management):

- [Activity Indicator](#activity-indicator)
- [Session Health Footer](#session-health-footer)
- [Model/Provider Display](#modelprovider-display-line-3)
- [Guardrails](#guardrails)
- [Skill-path Tool](#skill-path-tool)
- [Error Recovery Module](#error-recovery-module) (`/retry`)
  - [Leaked tool-call recovery](#leaked-tool-call-recovery)
- [Lease Release](#lease-release)
- [Per-turn Local Preference and Route Log](#per-turn-local-preference-and-route-log)

The package also ships a **second extension entry point**,
`local-preference/index.ts` (declared in this package's `pi.extensions`), which
is independent of the Worklog module above (see [Per-turn Local Preference and
Route Log](#per-turn-local-preference-and-route-log)).

> The Pi-based TUI browse UI (chat pane, action palette, `/wl` command,
> `ctrl+shift+b` shortcut, settings overlay, auto-injection, and periodic
> request scheduler) has been removed from the repository — the Herdr plugin
> covers browsing, filtering, detail views, shortcuts, and code-freeze
> awareness. See `packages/herdr/` for that plugin.

## Installation

The global symlink is created by `npm run install:pi-extension`
(`scripts/install-pi-extension.sh`). The installer is guarded: it makes no
change to `~/.pi/agent/extensions` (and exits `0`) when run from an
`implement` worktree (`.worklog/worktrees/` path segment) or from a checkout
without compiled `dist/wl-integration/spawn.js` output. Run `npm run build`
from the main checkout before installing. See the top-level
[README](../../README.md#pi-agent-plugin) for details.

## Activity Indicator

The extension displays a **persistent activity indicator** in the Pi footer,
showing the currently executing command or skill. The indicator appears as a
status line with a `⏵` prefix in the theme's accent color, positioned above
the directory path and Git branch info.

### What Triggers the Indicator

| Input Type | Example | Indicator Behavior |
|------------|---------|-------------------|
| Skills | `/skill:audit WL-123` | Shows `⏵ skill:audit` |
| Built-in Pi commands | `/model`, `/settings`, `/new` | Clears the indicator |
| Free-form text | `Fix the login bug` | Clears the indicator |
| Other extension commands | `/other-ext-cmd` | Not detectable (Pi limitation) |

### Work Item Titles in the Footer

When the input contains a work item ID (e.g. `/intake RISE-0MVCFSM9B0019M8L`),
the indicator is enriched with the item's title:

```
⏵ /intake RISE...19M8L AI cards should be face down
```

The title is resolved by a single shared resolver
(`Worklog/lib/work-item-title.ts`) used by both the activity status line and
the session-health footer's initial-prompt preview:

- **Cross-project IDs resolve.** If the ID's prefix (`RISE`, `POD`, `WL`, …) is
  declared as `prefix: <PFX>` in a sibling project's
  `<projects-root>/<project>/.worklog/config.yaml`, the resolver passes that
  `.worklog` directory to `wl show` as `--worklog-dir`. This mirrors the
  skills layer's `SIBLING_SCAN_ROOT` resolution
  (`skill/shared/status_lifecycle.py`). Without it, a cross-project ID looked
  up from the current project's cwd returned "Work item not found" and the
  title silently disappeared from the footer (WL-0MVGB23MM004X501).
- **Ambiguous prefixes never show a wrong title.** When several sibling
  projects declare the same prefix (e.g. `POD`), each candidate is probed and
  only the project that actually owns the ID is used.
- **Sibling scan is memoised per process.** The prefix→directory mapping is
  scanned once (per prefix) and cached for the process lifetime, so the
  per-second footer refresh never re-scans the filesystem. The owning
  directory for an ID is memoised too.
- **Silent fallback.** Any lookup failure (unknown ID, timeout, missing
  config, unreadable worklog) leaves the raw text in place — no error is
  shown. The lookup budget is 5 s (`TITLE_LOOKUP_TIMEOUT_MS`), sized for a
  cold `wl show` of a large item (an 18 KB item measured 2.36 s).

The scan root is derived from the extension's own install location (the
parent of the checkout that ships it) and can be overridden with the
`WORKLOG_SIBLING_SCAN_ROOT` environment variable.

### Persistence

- The indicator persists across turns within a session until new input is typed.
- Creating a new session (`/new`) clears the indicator.
- Resuming a session (`/resume`) attempts to recover the last-known command
  from the session's history (best-effort).

### Graceful Degradation

The indicator gracefully degrades in non-TUI modes (print, JSON, RPC) where
`setStatus` is a no-op. The feature has no effect and does not produce errors
when used outside the Pi TUI.

### Technical Notes

- Uses Pi's `ctx.ui.setStatus()` API with the key `worklog-activity` to
  display the indicator in the footer's status line area. This avoids
  replacing the entire footer and does not conflict with existing widget
  or status usage.
- The indicator text is truncated to fit the terminal width with an ellipsis
  (`…`) for overflow.
- Skills (`/skill:name`) are captured via Pi's `input` event, which fires
  before skill expansion.
- Built-in Pi commands and free-form text clear the indicator via the same
  `input` event handler.

## Session Health Footer

The extension displays a **real-time session health footer** that replaces
Pi's default footer with a rich health dashboard showing:

### What It Displays

The footer uses a **three-section layout**: **left** (status + elapsed time since last response + turn count + last-chunk timer), **center** (total wall-clock session duration), and **right** (token usage + context + model).

| Element | Description |
|---------|-------------|
| **Status marker** | `○` idle, `●` streaming, `⚡ <tool>` tool execution |
| **Last chunk time** | Elapsed time since the last streaming chunk (e.g., `(Last Chunk: 3s ago)`) — shown only during active streaming |
| **Turn count** | Number of turns in the current session (e.g., `#3`) |
| **Response elapsed** | Colour-coded elapsed time since the last model response (shown after the state marker in the left section) |
| **Total session time** | Total wall-clock session duration (e.g., `Total: 5m 42s`) — shown in the center section |
| **Token usage** | Input/output token counts (e.g., `↑1.2k ↓4.5k`) |
| **Context usage** | Percentage of context window (e.g., `76.8%/128k`) |
| **Model ID** | Currently active model (e.g., `gpt-4`). While a model alias is selected but no resolved provider/model has been received yet, shows `{alias} → (resolving)` (e.g., `code → (resolving)`). When a model switch occurs mid-session, the footer shows `<alias> → (resolving)` until a fresh proxy response arrives; for non-proxy providers (e.g. `deepseek`, `opencode`) the footer shows the model's own `provider/id` immediately (e.g. `plan → deepseek/deepseek-v4-pro`). |

### Colour Coding

The response age indicator uses colour coding to provide at-a-glance health:

| Colour | Threshold | Meaning |
|--------|-----------|--------|
| Green (`success`) | < 5s | Healthy — response received recently |
| Yellow/Orange (`warning`) | 5–30s | Moderate delay — model is processing |
| Red (`error`) | > 30s | Stuck or slow — consider interrupting |

### Layout

The footer spans three lines. The first line shows extension status entries
(e.g., activity indicator). The second line shows session health metrics in
a **three-section layout**. The third line shows the model/provider info and
(optionally) an initial prompt preview:

```
⏵ /skill:audit WL-123                                                       ← Extension statuses
● Streaming 45s #5   Total: 5m 42s  ↑1.2k ↓4.5k 39.1%/128k                  ← Session health
code → openai/gpt-4  │  Fix the bug                                          ← Model + prompt
│  │          │   │  │             │           │    │       │              │
│  │          │   │  │             │           │    │       └────────────── Context usage
│  │          │   │  │             │           │    └────────────────────── Output tokens
│  │          │   │  │             │           └─────────────────────────── Input tokens
│  │          │   │  │             └─────────────────────────────────────── Total session time
│  │          │   │  └───────────────────────────────────────────────────── Last chunk timer (streaming only)
│  │          │   └──────────────────────────────────────────────────────── Turn count
│  │          └──────────────────────────────────────────────────────────── Elapsed time since last response
└────────────────────────────────────────────────────────────────────────── Status marker
```

### Model/Provider Display (Line 3)

The third footer line shows the model alias and resolved provider/model in
dimmed text. The display varies depending on available state:

| State | Example |
|-------|---------|
| Model alias selected, resolved provider/model received | `code → openai/gpt-4` |
| Model alias selected, waiting for resolution (initial or after mid-session switch) | `code → (resolving)` |
| Non-proxy provider selected (no `X-Resolved-Model` header can arrive) | `plan → deepseek/deepseek-v4-pro` |
| No model alias, resolved provider/model available | `openai/gpt-4` |
| No model info at all | `—` |

When an initial prompt preview is available, it is shown after the model
info separated by a vertical bar (e.g., `code → openai/gpt-4  │  Fix the bug`).

When a `model_select` fires mid-session (via `/model` or model cycling) the
previously resolved provider/model is immediately invalidated, so the footer
shows `<newAlias> → (resolving)` until a fresh `X-Resolved-Model` header
arrives from a proxy-routed response. For a **non-proxy** provider (anything
that is not `Local Proxy` in `~/.pi/agent/models.json`) the header can never
arrive, so the footer displays the selected model's own `provider/id` right
away (e.g. `plan → deepseek/deepseek-v4-pro`) instead of remaining in the
`(resolving)` state indefinitely (WL-0MVGU7H24009G8II).

During **idle** or **tool execution**, the last-chunk timer is not shown.

### Event Tracking

The extension subscribes to the following Pi lifecycle events to update state:

| Event | Update |
|-------|--------|
| `turn_start` | Increment turn count, set status to streaming, set last-response timer |
| `message_update` | Update last-chunk timer (shown during active streaming) |
| `message_end` (assistant) | Set status to idle, update response time |
| `tool_execution_start` | Set status to tool with tool name |
| `tool_execution_end` | Reset status to idle |
| `model_select` | Invalidate the cached resolved provider/model and derive the `provider/id` fallback for non-proxy providers; fires `onModelChange` to re-render the footer. |
| `session_start` | Reset counters, initialize footer |
| `session_shutdown` | Clean up ticker interval |

### Ticker

A 1-second `setInterval` ticker refreshes the token counts and context usage
from the session manager. The footer re-renders automatically when the branch
changes.

### Graceful Degradation

The session health footer gracefully degrades in non-TUI modes (print, JSON,
RPC) where `setFooter` is a no-op. The feature has no effect and does not
produce errors when used outside the Pi TUI.

### Technical Notes

- Uses Pi's `ctx.ui.setFooter()` API to replace the entire footer with a
  custom render function.
- The footer renderer uses `truncateToWidth` and `visibleWidth` from
  `@earendil-works/pi-tui` for safe ANSI-aware truncation.
- Only one `setFooter()` can be active at a time. This module's footer
  replaces Pi's default footer (git branch, cwd path, etc.).
- The footer includes extension status entries (set via `ctx.ui.setStatus()`)
  from `footerData.getExtensionStatuses()` as the first line. This ensures
  that status entries from other modules — such as the resolved
  provider/model (`worklog-0model`) and the activity indicator
  (`worklog-activity`) — remain visible alongside the session health metrics.
- The footer uses a **three-section layout**: left (status marker + elapsed
  time since last response + turn count + last-chunk timer), center (total
  session duration), and right (token counts + context usage + model ID).
- A `lastChunkTime` property tracks the timestamp of the last `message_update`
  event. The **last-chunk timer** `(Last Chunk: Xs ago)` is displayed in the
  left section only when `status === 'streaming'`.
- Token counts are calculated from session entries by summing
  `usage.input` and `usage.output` from assistant messages.
- Context usage is obtained from `ctx.getContextUsage()` which returns
  `{ tokens, contextWindow, percent }`.

## Guardrails

The extension installs **guardrails** that protect worklog data by blocking
direct file writes/edits to protected worklog paths (`.worklog/` database and
JSONL files) and blocking dangerous shell commands that could damage worklog
data. Agents are directed to use `wl` commands instead. See
`docs/guardrails.md` for details.

Implemented in `Worklog/lib/guardrails.ts` and registered via
`INSTALL_GUARDRAILS(pi, { enabled: true })`.

## Skill-path Tool

The extension registers a `skill_path` tool via `pi.registerTool()` that
resolves a skill's installation directory given a skill name (searches
`~/.pi/agent/skills/<name>/` and the project's `.pi/skills/<name>/`).
Agents use it to locate skill files (e.g., `SKILL.md`) during tasks.

Implemented in `Worklog/lib/skill-path.ts`.

## Error Recovery Module

The extension includes a built-in automatic error recovery module that replaces the
standalone `pi-retry` extension. When the recovery module is active, pi's built-in
retry mechanism is suppressed and errors are handled according to per-category
configuration.

### Error Categories

| Category | Default Action | Description |
|----------|---------------|-------------|
| `rateLimit` (429) | NOT retried | Informative error shown to the user |
| `serverError` (5xx) | Retried | Exponential backoff with configurable delay |
| `authError` (401/403) | NOT retried | Checkpoint saved + terminal error displayed |
| `contextLength` | Compact + Continue | `/compact` triggered, then auto-continue |
| `quotaExhausted` | NOT retried | Checkpoint saved + terminal error displayed |
| `timeout` | Retried | Exponential backoff with configurable delay |
| `terminated` | NOT retried | Checkpoint saved + terminal error displayed |
| `parseError` (JSON) | Single-shot continue | One plain "continue" prompt, no backoff loop |
| `leakedToolCall` | Repair, else one corrective continue | Leaked Hermes/Qwen XML tool call repaired in place at `message_end`, else one bounded corrective continuation (see [Leaked tool-call recovery](#leaked-tool-call-recovery)) |

The `leakedToolCall` row is a recovery *capability*, not a classified error: it
is not part of `DEFAULT_RECOVERY_CONFIG`, has no backoff and no `/retry`
action. It runs from its own module pair, documented in
[Leaked tool-call recovery](#leaked-tool-call-recovery).

### Configuration

Recovery behaviour is driven by `DEFAULT_RECOVERY_CONFIG` in
`Worklog/lib/recovery/error-patterns.ts`. Each category can be configured:

```json
{
  "serverError": {
    "enabled": true,
    "baseDelayMs": 2000,
    "maxDelayMs": 60000
  },
  "timeout": {
    "enabled": true,
    "baseDelayMs": 2000,
    "maxDelayMs": 60000
  },
  "rateLimit": {
    "enabled": false
  }
}
```

### Local-Admission Refusals (the 429 exception)

A `429` is normally terminal, with one deliberate exception: an
**llm-proxy local-admission refusal** is capacity backpressure, not a rate
limit (WL-0MVSBF5XZ001H7V7). When the proxy's prefill-ETA admission guard
declines to admit a `local-preferred` prompt onto a contended local slot it
answers `429` with a machine-readable body:

```json
{"error": "Local admission refused", "code": "local_admission_reject",
 "reason": "eta_exceeds_budget", "retryable": true, "retry_after": 15,
 "projected_wait_seconds": 74.4, "budget_seconds": 60.0}
```

The classifier (`isLocalAdmissionRefusal()` /
`isRetryableLocalAdmissionRefusal()` in `error-patterns.ts`) keys off the
stable proxy prose — `local_admission_reject` / "Local admission refused" —
and then on the body's polarity:

- **`retryable: true`** (or a `Retry-After` / `retry_after` hint) →
  `SERVER_ERROR`, so the retry loop waits exactly as long as the proxy asked
  (see [Server-Requested Retry Delays](#server-requested-retry-delays-retry-after))
  and the turn resumes once local capacity frees up. No "Non-retryable
  error" notification, no abandoned turn, no cloud fallback.
- **`retryable: false`** (`prefill_budget_exceeded`, `context_too_large`,
  `resident_prefix_insufficient`) → terminal. Waiting cannot heal a prompt
  that exceeds the admission budget; the proxy's `suggested_action`
  (compaction guidance) is what the operator sees, and no backoff time is
  burned.
- **No signal at all** → terminal, i.e. the pre-existing behaviour. Only a
  body that states it is resumable is treated as resumable.

Both proxy gates that defer a `local-preferred` prompt — the prefill-ETA
admission guard and the dispatch/lease gate (`local_lease_active`) — surface as
this same refusal class, so the pane cannot (and need not) tell them apart:
each carries a server-requested `Retry-After` and each is retried. The full
chain (busy slot → `429` → hinted wait → local completion with zero remote
dispatch) was verified live on WL-0MVSNHCSM004JYEY; the reproduction procedure
is in `docs/dev/downtime-dispatcher.md` (*Observing a deferral*).

#### Where the polarity is read from (and why the message is not enough)

The polarity is read from the **captured HTTP response body**, not (only) from
the assistant error message (WL-0MVTESPHB0021SI7). The refusal body carries
its machine-readable fields as siblings of a **string** `error` field, and
`openai`'s `APIError.makeMessage()` prefers `error.message` and otherwise
`JSON.stringify(error)` — so the assistant message a client actually holds is
exactly:

```text
429 "Local admission refused"
```

`code`, `retryable`, `retry_after` and `verdict` are all dropped, and the
SDK's own `error.code` is `undefined` for the same reason. Classifying from
the message text alone therefore finds no polarity and (before this fix)
treated a deferrable refusal as terminal — the live symptom was
`Error: Non-retryable error: 429 "Local admission refused"` with the turn
abandoned after a single request.

So the transport wrapper that already captures the `Retry-After` header
(`createRetryHintCapturingFetch()` in `retry-logic.ts`) also captures the
bounded (≤ 8 KiB) response body on a `429`/`5xx` and records it via
`setCapturedLocalAdmissionRefusalBody()`. `isRetryableLocalAdmissionRefusal()`
reads the message text first (some providers do fold the whole body into
`error.message`) and falls back to the captured body when the text carries no
polarity. A body-derived `retry_after` also feeds the retry-delay hint when
the `Retry-After` header is absent.

Scoping rules (pinned by `local-admission-refusal-body.test.ts`):

- the capture always reflects the **most recent** provider response — every
  `2xx` and every non-2xx that cannot be a refusal clears it, and a later
  refusal replaces it, so an unrelated error can never inherit a previous
  refusal's polarity;
- the body is read from a **clone**, so the caller's response (including a
  streamed `2xx`) is never consumed or buffered;
- an explicit `retryable: false` in the message text still wins over a
  captured retryable body.

Plain `429` rate limits, `401/403`, quota-exhausted and terminated messages
are unaffected. Because the refusal is not provider exhaustion, it records
**no** durable model-cooldown marker.

### Server-Requested Retry Delays (`Retry-After`)

When a provider asks the client to wait — e.g. the llm-proxy startup-ramp gate
returns HTTP `503` with a `Retry-After` header — the retry loop honours that
hint instead of retrying on the plain exponential schedule:

- When a hint is present it is **authoritative**: the delay tracks the
  server-requested delay (plus upward-only jitter, bounded by
  `serverHintMaxDelayMs`, default 6 h = `21_600_000` ms). The local
  exponential backoff is used only when the hint is absent or malformed, so a
  grown local backoff can never override the server's recommended wait.
- The server-hint ceiling is deliberately separate from the exponential
  `maxDelayMs` (default 60 s): a truthful multi-minute/multi-hour `Retry-After`
  — e.g. the llm-proxy "all providers exhausted" 503 during an overnight UTC
  provider gap — is honoured in full rather than clamped back to 60 s. Set
  `serverHintMaxDelayMs` to `Infinity` to remove the additional cap. The sleep
  stays interruptible, so ESC / session switch still aborts promptly.
- Upward-only jitter (25% by default, `serverHintJitterRatio`) is applied to
  hint-derived delays so concurrent clients do not retry in lockstep.
- Missing or malformed hints fall back to the existing exponential backoff,
  unchanged.
- Because the loop has no fixed retry budget, it survives a full startup ramp
  (the proxy's `startup_ramp.max_seconds`, default 180s) without surfacing a
  hard failure.

#### Where the hint is read from

The server hint is resolved from two sources, in precedence order:

1. **Response headers and body** (transport `fetch` capture;
   `after_provider_response` for the route log). The recovery module installs a
   transparent `globalThis.fetch` wrapper (`createRetryHintCapturingFetch()`)
   that records the parsed `Retry-After` / `Retry-After-Ms` header for 429/5xx
   responses and clears it on 2xx. It remains the source that works for the
   llm-proxy startup ramp because it observes the untouched `Response` — the
   headers *and* the bounded refusal body — whereas the SDK folds a proxy
   refusal into an assistant error message (`429 "Local admission refused"`)
   that drops `retryable` / `retry_after`; it also covers a provider that
   throws before any extension event can observe the response. Note the event
   itself is not skipped on errors: `after_provider_response` fires for every
   HTTP response, 4xx/5xx and retried attempts included (WL-0MX6SPC00009IT5X —
   see "Per-turn Local Preference and Route Log" below), so the route log sees
   refused attempts too.
2. **Assistant error message** (`parseServerRetryDelayMs()`), for providers
   that fold the hint into the error text (e.g. a JSON body containing
   `retry_after`). Real llm-proxy startup-ramp messages do **not** carry this
   field — the header is authoritative.

`resolveRetryDelay()` is the single decision point that combines both sources
and hands the delay to `calculateDelay()`. Supported header/body forms:
`retry-after-ms` / `retry_after_ms` (milliseconds), `retry-after` /
`retry_after` delta-seconds (fractional allowed), and HTTP-date `Retry-After`.
Escaped JSON bodies (`\"retry_after\": 9`) are also parsed.

### `/retry` Command

The module registers a `/retry` command with the following subcommands:

- `/retry` — Manual trigger: auto-detects the last error and applies the correct
  recovery strategy (retry, compact+continue, single-shot continue, or warning)
- `/retry status` — Displays diagnostics: per-category attempt counts, last
  error messages, is-retrying flags, continuation count
- `/retry reset` — Resets all retry counters and state

### Mid-Session Compaction Auto-Continue

When Pi performs a **mid-session** compaction (threshold auto-compaction while the
agent still has work in flight), the module automatically resumes the agent via
the invisible-continue loop (`agent.prompt([])`) — no manual "continue" needed.

- **Auto-continues when**: queued messages are pending (`ctx.hasPendingMessages()`),
  the last assistant turn was interrupted (`stopReason` `length`/`error`), or the
  agent was still running when compaction started.
- **Does not auto-continue when**: the compaction is overflow recovery
  (`willRetry: true` — Pi retries the aborted turn natively, continuing again
  would double-continue) or an end-of-session compaction (agent settled, nothing
  pending — e.g. manual `/compact` after a completed turn). Manual `/compact`
  auto-continues only when demonstrably mid-session (pending work).
- **Safety guards**: user abort (ESC), session switches, the retry-loop mutex, and
  the continuation-in-flight flag are all respected — no continuation starts when
  the user has aborted, the session changed, or another continuation/retry is
  already running.

The classification lives in `shouldAutoContinueAfterCompaction()` in
`recovery.ts`; the `session_compact` handler is wired in `register-recovery.ts`.

### Leaked tool-call recovery

Some models served through the Local Proxy emit a tool call as **plain text**
instead of a structured `toolCall` block:

```text
<response>
 <tool_call>
 <function=read>
 <parameter=path>
 /home/rgardler/.pi/agent/skills/implement/SKILL.md
 </parameter>
 </function>
 </tool_call>
</response>
```

Pi renders that markup as assistant text and executes nothing, so an
unattended agent (audit, implement, downtime-dispatch panes) stalls mid-workflow.
The extension repairs the message at the `message_end` boundary so the intended
call runs **in the same turn**, and falls back to exactly one bounded
corrective continuation when the call cannot be reconstructed safely
(WL-0MW109HU60042BVW; fallback WL-0MW109J84000QJOJ).

**Detection.** The `message_end` handler (`register-leaked-tool-call.ts`) parses
the assistant message's `text` blocks with the Hermes/Qwen XML dialect in
`leaked-tool-call.ts`: `<response>`, `<tool_call>`, `<function=NAME>`,
`<parameter=KEY>`. Detection is tolerant of a **missing `<tool_call>` opener**
and of **missing `</function>` / `</tool_call>` closers** — both shapes occur
live. Markup-free messages are left byte-for-byte untouched.

**Repair.** For each complete call the pure transformer
`repairAssistantMessage()` appends a structured
`{ type: 'toolCall', id, name, arguments }` block (id from `node:crypto`), sets
`stopReason: 'toolUse'`, preserves every other message field, and replaces the
leaked markup with a one-line note:

```text
[recovered tool call: read(path=/home/rgardler/.pi/agent/skills/implement/SKILL.md)]
```

**Safety guards (never execute a half-streamed call).** No `toolCall` is
synthesised — and the call is reported as skipped — when:

| Guard | Reason |
|-------|--------|
| a `<parameter=KEY>` value is not terminated by `</parameter>` | `unterminated-parameter` |
| a `<function=NAME>` block has no parameters | `missing-parameter` |
| the tool name is not in `pi.getActiveTools()` | `inactive-tool` |
| the message already carries an identical structured `toolCall` | `duplicate` |
| `stopReason` is `length` / `error` / `aborted` | `unrepairable-stop-reason` |

An aborted run (`interruptibleState.userAborted`) is skipped entirely, as is a
context without `ui` (deprecated/headless modes); notification and idempotence
behaviour is described below.

**Bounded corrective-continue fallback.** When every call in the markup is
refused for safety (or none could be parsed), nothing executes and the turn
would simply end — the stall this capability exists to prevent. The
`message_end` handler therefore records the *missed* call(s) against the
assistant message, and the `turn_end` handler in
`register-leaked-tool-call.ts` issues **one** corrective continuation naming
them and asking the model to re-issue the call through the structured
tool-call interface (`LEAKED_TOOL_CALL_CONFIG.correctiveContinuationPrompt`).

Bounds and guards (all module state, reset on `session_start`):

- **One per assistant message**, keyed by a content fingerprint — a replayed
  `turn_end` boundary cannot fire a second continuation.
- **Never when the message already produced tool results** — a partial repair
  executed its call and the agent loop continues on its own.
- **Never for non-misses**: quoted prose (`quoted`) and an already-executing
  structured duplicate (`duplicate`) are not worth continuing for, and a
  `length` / `error` / `aborted` stop reason belongs to the compaction and
  checkpoint machinery (`unrepairable-stop-reason`).
- **Never on an aborted run** (`interruptibleState.userAborted`); the deferred
  continuation re-checks the abort flag, the session generation and whether the
  leaked message is still the agent's last message before prompting.
- **Session cap:** at most `LEAKED_TOOL_CALL_CONFIG.sessionCap` corrective
  continuations per session (default `5`); the next miss shows one final
  warning explaining the cap and stops.

**The continuation transport is capability-detected, not version-detected.**
Pi ≥ 1.5 exposes the `turn_end` boundary-result API, so the handler returns
`{ entries: [{ type: 'custom_message', customType:
'leaked-tool-call-corrective', content, display: false }], continue: true }`.
The pinned `pi-coding-agent@0.79.10` types no result for `turn_end`, so on that
runtime the same corrective text is delivered through the established
invisible-continue path (`agent.prompt([...])`, the WL-0MSNKWLER003EGE0
precedent) once the run settles. `detectBoundaryResultSupport()` probes the
event shape (`entries` plus `context.canContinue`) and caches the answer for
the session, so one build is correct on both runtimes.

**Notifications and idempotence.** Each event emits **exactly one**
`ctx.ui.notify(..., 'warning')`: one per repair naming the recovered call(s),
one per corrective continuation naming the missed call(s), and one final
warning when the session cap is reached. Markup-free messages produce no action
and no notification, and a stale `ctx` that throws on notify never blocks the
recovery. Repair is idempotent — a repaired message contains no markup, so
replaying the handler is a no-op — and the fallback's one-shot and cap bounds
make a repair/continue ping-pong impossible.

**The Pi contract this depends on.** The repair works because Pi stores the
finalised assistant message in agent state before emitting `message_end` and
then `AgentSession._replaceMessageInPlace()` (in `agent-session`) copies the
handler's returned message onto that object, *before* `agent-loop` filters
`toolCall` blocks (`message.content.filter(c => c.type === 'toolCall')`). This
is read from Pi's source, not its docs. It was verified on the repo's pinned
`pi-coding-agent@0.79.10` and on the installed `1.5.0`.
`leaked-tool-call.execution.test.ts` is the early-warning tripwire for a future
Pi upgrade: it drives `runAgentLoop` from the repo's pinned
`@earendil-works/pi-agent-core` with a scripted fake stream and asserts the
recovered tool executes exactly once; it fails if the repair is bypassed **or**
if a future Pi applies the replacement to a copy instead of in place.

**Settings.** `LEAKED_TOOL_CALL_CONFIG` in `leaked-tool-call.ts` is the single
source of truth for the capability (repair and fallback alike); these are its
defaults:

```json
{
  "enabled": true,
  "sessionCap": 5,
  "noteTemplate": "[recovered tool call: {name}({arguments})]",
  "correctiveContinuationPrompt": "Your previous message contained a tool call written as plain text, so it never ran. Re-issue that tool call through the structured tool-call interface instead of writing the markup as text."
}
```

The remaining extension points are module-scope constants in the same file:

| Constant | Purpose |
|----------|---------|
| `LEAKED_TOOL_CALL_DIALECTS` | Dialect table — a new dialect (e.g. `<\|tool_call\|>`, fenced JSON) is an additive entry |
| `REPAIRABLE_STOP_REASONS` | `stop` / `toolUse` — the only stop reasons a call may be recovered from |
| `RECOVERY_NOTE_PREFIX`, `MAX_NOTE_ARG_LENGTH` | One-line note format and per-value truncation |

### Architecture

The recovery module is implemented in `Worklog/lib/recovery/` and consists of:

| File | Purpose |
|------|---------|
| `error-patterns.ts` | Error classification patterns for the 8 classified error categories |
| `retry-logic.ts` | Exponential backoff, `Retry-After` header/`retry_after` parsing (plus a `fetch` capture wrapper) and jitter, the `serverHintMaxDelayMs` server-hint ceiling, state managers, interruptible sleep |
| `recovery.ts` | Compact-and-continue, checkpoint-and-terminate, and single-shot parse-error continue handlers |
| `retry-command.ts` | `/retry` command interface (status, reset, manual-trigger) |
| `register-recovery.ts` | Extension lifecycle wiring (agent_end, turn_end, session_start, session_compact) |
| `leaked-tool-call.ts` | Pure leaked tool-call dialects, parser, `repairAssistantMessage()` transformer and `LEAKED_TOOL_CALL_CONFIG` (no Pi imports) |
| `register-leaked-tool-call.ts` | `message_end` repair in place, `turn_end` bounded corrective-continue fallback, `session_start` state reset |

### Notify/ctx safety (WL-0MUIV50EJ007VH9B, WL-0MUL1BG09005VRBO)

The `_notifyFn` closure is captured from `ctx.ui.notify` in the `agent_end`,
`turn_end`, and `session_compact` handlers. It is cleared on `session_start` so
that a replaced/reloaded session never retains a stale `ExtensionContext`
reference. All asynchronous notification dispatch goes through `_safeNotify`,
which wraps the call in a `try/catch`: if the ctx is stale the notification is
silently skipped rather than throwing an uncaught exception that crashes pi.

A broader audit of retained `ctx` async paths across the Worklog extension
(WL-0MUL1BG09005VRBO) is recorded in
`Worklog/lib/recovery/stale-ctx-audit.md`. It classified every module-level or
long-lived ctx reference and hardened the two remaining at-risk async paths:

- `activity-indicator.ts` — the post-`await` `showActivity()` call in
  `showActivityWithTitleLookup()` is wrapped in a `try/catch`; a session
  replacement during the work-item title lookup no longer throws.
- `session-health.ts` — the footer `render()` callback (registered via
  `ctx.ui.setFooter()`) is wrapped in a `try/catch` and returns an empty
  footer when ctx is stale. (`startTicker`'s `refreshState()` was already
guarded by a pre-existing `try/catch`.)

The module is auto-registered during extension initialization in `index.ts`.

## Lease Release

The extension includes a **proactive lease release** module that automatically
releases the previous session's model lease when a new Pi session is created
(via `/new`). This speeds up model reclamation on the Local Proxy provider.

The release logic lives in the **shared module** `@worklog/shared/lease-release`
(`packages/shared/src/lease-release.ts`) so the Pi extension and the Herdr
plugin's pane-close release executor share a single implementation and never
drift (WL-0MSGI7UIH008USVB).

### How It Works

1. When Pi fires a `session_start` event with reason `"new"` (indicating a
   session replacement), the module reads `~/.pi/agent/models.json` to locate
   the `"Local Proxy"` provider's `baseUrl`.
2. It sends a best-effort `POST {baseUrl}/leases/release` with a JSON body
   containing the previous session's identifier (`previousSessionFile`).
3. The call is **fire-and-forget**: it does not block session startup.
   Failures (network errors, non-2xx responses) are silently logged at
   debug level only — no user-visible errors.
4. If the `"Local Proxy"` provider is not configured, no request is sent.

### When It Fires

| Session Start Reason | Lease Release Triggered |
|----------------------|------------------------|
| `"startup"` (initial Pi launch) | No |
| `"new"` (session via `/new`) | Yes |
| `"resume"` (session resumed) | No |
| `"fork"` (session forked) | No |
| `"reload"` (extensions reloaded) | No |

### Technical Notes

- The release logic is implemented in the shared module
  `packages/shared/src/lease-release.ts` and re-exported by
  `Worklog/lease-release.ts`.
- The proxy configuration is read at runtime from `~/.pi/agent/models.json`
  and cached at module level (a single filesystem read per process).
- Registered in `Worklog/index.ts` via `registerLeaseRelease(pi)`.
- Tests are in `Worklog/lease-release.test.ts` (extension wiring) and
  `packages/shared/src/lease-release.test.ts` (shared HTTP behavior).
- The Herdr plugin runs the same release on pi-pane close — see
  `packages/herdr/README.md` ("Pi agent dispatch").

## Per-turn Local Preference and Route Log

`local-preference/index.ts` + `local-preference/local-preference.ts`
(WL-0MVLJTV03000KIQZ, parent WL-0MVIKRFP0005JDL8 AC4) give an agent pane a
per-turn capacity claim against the llama-proxy:

- **Request** — reads `HERDR_LOCAL_PREFERENCE` (`local-preferred` | `remote-ok`,
  set by the herdr runner per spawn via `--local-preference`) on every provider
  request and sets `X-Local-Preference` through `before_provider_headers`.
  `local-preferred` keeps the prompt local while it fits and is deferred with a
  retryable 429 + `Retry-After` when the local slot is contended (never a silent
  remote fallback); `remote-ok` lets background work go remote.
- **Reservation ticket** (WL-0MXSIH134009QTG6) — a dispatched pane is granted a
  single-use local reservation ticket (`PI_LOCAL_RESERVATION_TICKET`, forwarded
  by herdr as `--reservation-ticket` / the pane spawn env). On the pane's FIRST
  provider request `before_provider_headers` injects
  `X-Local-Reservation: <ticket>` — the header the proxy's admission guard keys
  its claim step on — and consumes the in-process ticket, so later requests and
  turns never re-send it. Independent of the preference knob, never overrides an
  explicitly-set `X-Local-Reservation` header, and fail-open (absent/blank env
  leaves the request byte-identical).
- **Response** — parses `X-Local-Route` / `X-Local-Fallback-Reason` on
  `after_provider_response` and appends one bounded JSONL line per
  **route-bearing** response to `<cwd>/.worklog/local-route.log` (rolling,
  capped at 2000 entries;
  `{ at, sessionId, preference, route, fallbackReason, model, ticket? }`). The
  session id and reservation ticket let a dispatcher decision be correlated
  with the turns it produced. `after_provider_response` fires for every HTTP
  response, including 4xx/5xx errors and retried attempts, so a **refused**
  attempt (`route:"refused"` + `fallbackReason`, e.g.
  `prefill_eta_exceeds_deadline`) is written too — a line exists whenever the
  response carries the route headers. A response with neither header writes
  nothing. A **headless** (`pi -p`) session behaves identically: a completed
  headless turn writes the same line as an interactive pane
  (WL-0MVTN5M3E007DU9Z), so a missing line means "no route-bearing provider
  response in that process", never "headless does not log".
- **Fail-open** — with no knob set (an interactive pane), no header is sent and
  no log is written; an older proxy with no route headers writes no entry; a
  capture or write failure never throws into a turn. An **invalid** value —
  including the retired `local-only` — is treated exactly like an absent knob:
  no header, no route-log line.

### Per-turn admission deferral (WL-0MX6O1BP6005LK8K, refusal wire contract WL-0MX6SP3Y0008USZ0, corrected contract WL-0MX6SPC00009IT5X)

A dispatch-time reservation is **single-use** and covers only a pane's FIRST
provider request, so turns 2..N arrive unreserved and are judged by the proxy's
admission guard — where contention surfaces as
`Error: 429 "Local admission refused"`. Before every request from a
`local-preferred` pane the extension therefore asks the proxy's **own**
estimator and waits out a refusal instead of failing the turn:

- **Probe** — `POST <model baseUrl origin>/llama/local/reserve` with
  `{ estimated_tokens, dry_run: true, session_id }`. `estimated_tokens` is the
  serialised payload length / 4 (rounded up, floored at 1) — deliberately
  crude, and an over-estimate is the safe direction. `dry_run` claims no
  ticket; the verdict is the one admission itself uses. `session_id` is the pi
  session id (`ctx.sessionManager.getSessionId()`), so the proxy prices the
  session's measured reusable prefix instead of pricing the probe cold and
  over-deferring (WL-0MX6SP3Y0008USZ0); it is omitted when the context exposes
  no session, and the probe still runs.
- **Route pre-check** — before the FIRST probe the extension reads
  `GET <origin>/llama/local/status` (WL-0MX6SP7PO0039896). `/reserve` sees only
  occupancy, so during a route cooldown it answers `admit: true` and the next
  request is refused with `local_provider_cooldown`; when the status reports
  `local_route_available: false` the gate waits
  `local_route_cooldown_remaining_s` within the same total wait budget,
  re-reads the status once and then probes. The pre-check is an optimisation,
  never a gate: it runs once per turn (never a polling loop), and an
  unreachable/malformed read, an absent/unknown route field, a non-positive
  cooldown, an abort or a wait that would exceed the budget all fall through
  to probing immediately.
- **Wait** — a refusal answers **HTTP 429** with a JSON body (`admit: false`);
  a `200` body with `admit: false` is honoured identically. Both are parsed by
  `parseAdmissionVerdict`, both wait the refusal's `retry_after_s` and
  re-probe, repeating until a verdict admits. The refusal's **projected wait**
  is `queue_eta_s` (`projected_wait_s` stays the admit-body key), and a
  refusal without a usable `retry_after_s` fails open — no default is
  invented. Each inter-probe sleep is
  `max(retry_after_s × 1000, ADMISSION_MIN_PROBE_INTERVAL_MS)` (default
  `1000` ms — the floor of the proxy's 1–60 s `retry_after_s` range), so a
  stream of `retry_after_s: 1` refusals cannot hot-spin the loop; the budget
  check uses the floored wait. The total wait is bounded by
  `HERDR_LOCAL_ADMISSION_MAX_WAIT_S` (default `300` s); on exhaustion the
  request is sent anyway and the proxy decides — a turn is never blocked
  indefinitely behind a long local occupant.
- **Send anyway on a non-healable refusal** — a refusal whose `reason` is
  `prefill_budget_exceeded`, `context_too_large` or
  `prefill_eta_exceeds_capacity` (the `NON_HEALABLE_REFUSAL_REASONS` tuple)
  cannot be healed by waiting: it stops immediately with zero sleeps and no
  further probe, even though the proxy returns `retry_after_s: 1`. The
  verbatim reason is recorded and the evidence carries `nonHealable: true`,
  so a send-anyway is distinguishable from a waited deferral. The tuple is
  the only place the client acts on a reason; every other refusal is recorded
  verbatim and never keyed on.
- **Evidence** — a deferred turn appends ONE line carrying
  `{ at, sessionId, preference, model, deferred: { attempts, waitedMs,
  retryAfterS?, projectedWaitS?, reason?, phase?, nonHealable? } }` to the
  same `local-route.log`. `retryAfterS` is the refusal's `retry_after_s` and
  `projectedWaitS` its `queue_eta_s` projection (or the admit body's
  `projected_wait_s`), both recorded verbatim. `phase` names the wait that
  most recently held the turn back — `route-cooldown` for a
  `/llama/local/status` cooldown wait, `occupancy` for a reserve refusal — so
  a cooldown deferral (no `reason`) is distinguishable from an occupancy
  refusal; a send-anyway carries the phase of the refusal that triggered it.
  An admitted turn writes no deferral line.
- **Fail-open** — a pane that is not `local-preferred`, a model whose `baseUrl`
  does not resolve, an older proxy (404/405), any other non-2xx, a network
  error, an abort (Esc), a 429 whose body does not parse, or a 429 without a
  usable `retry_after_s` all leave the request unmodified and un-delayed, and
  never throw (a non-healable refusal is the one send-anyway exception — it
  proceeds without waiting).

> **`local-only` is retired** (WL-0MVSI1S5P003UAMB, following herdr
> WL-0MVSI1RX2005O9NE). It is **not** a deprecated alias and is **not**
> normalised onto `local-preferred`: an older herdr that still forwards
> `HERDR_LOCAL_PREFERENCE=local-only` sends no preference header, so the proxy
> applies its default (remote-first), and no route-log line is written.
> Migration is a one-line setting change —
> `downtimeLocalPreference: 'local-preferred'` (equivalently
> `HERDR_LOCAL_PREFERENCE=local-preferred`). See `packages/herdr/README.md`.

See `packages/herdr/README.md` and `docs/dev/downtime-dispatcher.md` for the
policy knob (`downtimeLocalPreference` — default `local-preferred` since
WL-0MXNWTM1O000V03P, `remote-ok` opt-out) and the transport. Precedence
(WL-0MVNUIW77000VYAX): an explicitly
persisted setting > the low-priority rule (`low` → `local-preferred`) > the
deployment default, so a low-priority dispatch arrives here with
`HERDR_LOCAL_PREFERENCE=local-preferred` and its route-log line records that
`preference`.

## Pane-Closure Reaper (WL-0MUJL1NAH0042GOS)

Completed `/intake`, `/plan`, `/skill:audit` and `/skill:implement` skills emit a
`</end_session>` marker in their final report, but the interactive `pi` REPL
does not exit on its own — abandoned panes accumulated (observed 50 concurrent
`pi` processes / ~12.4 GB RSS). The **pane-closure reaper** closes settled or
abandoned agent panes out-of-process, releasing the pane, its `pi` process and
its proxy model lease.

The reaper lives in the Herdr plugin (`packages/herdr/src/pane-close-reaper.ts`,
`pane-close-scheduler.ts`, `pane-close.ts`) and runs on the downtime-worker tick
at most once per `PANE_CLOSE_REAPER_INTERVAL_MS` (default 60 s). It is
gated by two settings in `~/.config/herdr/worklog-plugin.json`:

| Key | Default | Meaning |
|-----|---------|---------|
| `paneCloseEnabled` | `true` | Master on/off switch. |
| `paneCloseIdleThresholdMinutes` | `30` | Marker-less idle threshold (clamped [1, 1440]). |

The reaper never closes an `implement` pane, an item awaiting producer review,
the invoking pane, or a pane with live children, and it reuses the same
classifier as the approval-gated `pane-triage` skill so the two cannot diverge.
See `packages/herdr/README.md` ("Pane-closure reaper") for the full contract
and `docs/dev/downtime-dispatcher.md` for its interaction with the dispatch
monitor (`pane-lifecycle.ts`).
