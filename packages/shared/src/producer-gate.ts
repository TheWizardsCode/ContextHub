/**
 * producer-gate.ts — the single definition of the producer-input gate
 * contract (WL-0MXKUHUBV004SX4L, child 1 of WL-0MXKU05HV0079LZQ).
 *
 * A Pi pane waiting on the producer (an interview question, a plan or audit
 * approval, a hand-off for review) declares the wait through the `producer_gate`
 * tool. The tool emits {@link PRODUCER_GATE_EVENT} on pi's extension event bus;
 * the pi↔herdr bridge (`~/.pi/agent/extensions/herdr-agent-state.ts`, managed by
 * herdr — never edited here) consumes it and reports `agent_status: blocked`
 * with the label as the message until a matching `{active: false}` clears it.
 *
 * The bridge counts balanced emissions, so a declaration and its clear are
 * emitted as a pair: exactly one `{active: true, label}` on declaration and one
 * `{active: false}` on clear (the next `turn_start`/`agent_start`, or an
 * explicit `active: false`).
 *
 * Publishing the names from `@worklog/shared/producer-gate` keeps the emitter
 * (this extension), the downtime dispatch prompt and the docs contract test on
 * one definition — none of them restates the literal.
 */

/**
 * Extension event channel consumed by the herdr bridge to mark the pane
 * `blocked`. Payload: `{active: true, label: string}` to declare,
 * `{active: false}` to clear.
 */
export const PRODUCER_GATE_EVENT = 'herdr:blocked';

/** Name of the Pi tool the agent calls to declare/clear the gate. */
export const PRODUCER_GATE_TOOL_NAME = 'producer_gate';
