/**
 * lib/producer-gate.ts — the `producer_gate` tool: declare "I am waiting on the
 * producer" so the pi↔herdr bridge reports `agent_status: blocked`
 * (WL-0MXKUHUBV004SX4L, parent WL-0MXKU05HV0079LZQ).
 *
 * ## Who consumes the event
 *
 * The bridge lives in `~/.pi/agent/extensions/herdr-agent-state.ts` (installed
 * and managed by herdr — never edited here). It keeps a counter: each
 * `pi.events.emit('herdr:blocked', {active: true, label})` increments it and
 * reports `blocked` with `label`; `{active: false}` decrements it and resets
 * `blockedMessage` only at zero. Emissions must therefore be **balanced** —
 * one declaration, one clear.
 *
 * ## Lifecycle
 *
 * - `producer_gate({label})` (or `{label, active: true}`) declares the wait and
 *   emits exactly one `{active: true, label}`. Calling it again while declared
 *   emits nothing (idempotent).
 * - The declaration clears with exactly one `{active: false}` on the next
 *   `turn_start` or `agent_start` — a producer reply necessarily starts a new
 *   turn — or when called with `active: false`. A repeated clear emits nothing,
 *   and a cleared gate can be declared again.
 *
 * ## Fail-open
 *
 * A missing `pi.events`, a non-TUI session (`ctx.mode !== 'tui'`), missing
 * herdr env (`HERDR_ENV=1`, `HERDR_SOCKET_PATH`, `HERDR_PANE_ID`) or a throwing
 * `emit` never throws and never changes agent behaviour; the tool result states
 * that no report was made and why.
 */

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import {
  PRODUCER_GATE_EVENT,
  PRODUCER_GATE_TOOL_NAME,
} from '@worklog/shared/producer-gate';

/** Machine-readable reason a gate call made no report to herdr. */
export type ProducerGateReason =
  | 'missing-event-bus'
  | 'non-tui-session'
  | 'missing-herdr-env'
  | 'emit-failed'
  | 'already-declared'
  | 'not-declared';

interface ProducerGateOutcome {
  reported: boolean;
  reason?: ProducerGateReason;
  declared: boolean;
}

/** Balanced payload pair consumed by the herdr bridge. */
type ProducerGatePayload = { active: true; label: string } | { active: false };

/**
 * Runtime-guarded view of the pi extension API: every member is optional
 * because a headless or partially-initialised host may omit it (fail-open).
 */
interface ProducerGateRuntimeApi {
  registerTool?: (tool: unknown) => void;
  on?: (event: string, handler: (event: unknown, ctx?: unknown) => void) => unknown;
  events?: { emit?: (channel: string, data: unknown) => void };
}

/** The herdr environment gate, mirroring the bridge's own availability check. */
function hasHerdrEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HERDR_ENV === '1' && !!env.HERDR_SOCKET_PATH && !!env.HERDR_PANE_ID;
}

/** True only for a TUI session (`ctx.mode === 'tui'`); RPC/JSON/print are headless. */
function isTuiContext(ctx: unknown): boolean {
  return (
    typeof ctx === 'object' &&
    ctx !== null &&
    (ctx as { mode?: unknown }).mode === 'tui'
  );
}

/** Emit one balanced payload; returns a failure reason instead of throwing. */
function emitGateEvent(
  api: ProducerGateRuntimeApi,
  payload: ProducerGatePayload,
): ProducerGateReason | null {
  const emit = api.events?.emit;
  if (typeof emit !== 'function') return 'missing-event-bus';
  try {
    emit.call(api.events, PRODUCER_GATE_EVENT, payload);
    return null;
  } catch {
    return 'emit-failed';
  }
}

function failureSentence(reason: ProducerGateReason): string {
  switch (reason) {
    case 'missing-event-bus':
      return 'pi.events is unavailable (no event bus).';
    case 'non-tui-session':
      return 'this is not a TUI session (ctx.mode !== "tui").';
    case 'missing-herdr-env':
      return 'herdr environment is unavailable (HERDR_ENV=1, HERDR_SOCKET_PATH and HERDR_PANE_ID are required).';
    case 'emit-failed':
      return 'the herdr event emit threw.';
    case 'already-declared':
      return 'the producer gate is already declared.';
    case 'not-declared':
      return 'the producer gate is not declared.';
  }
}

/**
 * Register the `producer_gate` tool and its `turn_start`/`agent_start` clear
 * hooks on the pi extension API. Returns the registered tool definition.
 *
 * The declaration state lives per registration (one Pi extension instance),
 * so each session tracks its own balanced gate.
 */
export function registerProducerGateTool(pi: ExtensionAPI) {
  const api = (pi ?? {}) as unknown as ProducerGateRuntimeApi;
  let declared = false;

  function outcome(reported: boolean, reason?: ProducerGateReason): ProducerGateOutcome {
    return { reported, reason, declared };
  }

  function declareGate(label: string, ctx: unknown): ProducerGateOutcome {
    if (declared) return outcome(false, 'already-declared');
    if (typeof api.events?.emit !== 'function') return outcome(false, 'missing-event-bus');
    if (!isTuiContext(ctx)) return outcome(false, 'non-tui-session');
    if (!hasHerdrEnv()) return outcome(false, 'missing-herdr-env');
    const failure = emitGateEvent(api, { active: true, label });
    if (failure !== null) return outcome(false, failure);
    declared = true;
    return outcome(true);
  }

  function clearGate(): ProducerGateOutcome {
    if (!declared) return outcome(false, 'not-declared');
    const failure = emitGateEvent(api, { active: false });
    // A failed clear leaves the gate declared so the next turn/hook retries it.
    if (failure !== null) return outcome(false, failure);
    declared = false;
    return outcome(true);
  }

  // A producer reply starts a new turn; clear the declaration as soon as it
  // begins so the pane stops reporting `blocked`.
  if (typeof api.on === 'function') {
    const clearOnNewTurn = () => {
      clearGate();
    };
    api.on('turn_start', clearOnNewTurn);
    api.on('agent_start', clearOnNewTurn);
  }

  const tool = {
    name: PRODUCER_GATE_TOOL_NAME,
    label: 'Producer Gate',
    description:
      'Declare that you are waiting for producer input (a question, plan or approval). ' +
      'Reports agent_status blocked in herdr with the label until the next turn starts or ' +
      'you call again with active: false.',
    parameters: {
      type: 'object',
      required: ['label'],
      properties: {
        label: {
          type: 'string',
          description: 'Short message shown in herdr — what you are waiting for.',
        },
        active: {
          type: 'boolean',
          description: 'true (default) declares the wait; false clears it.',
        },
      },
    },
    execute: async (
      _toolCallId: string,
      params: { label: string; active?: boolean },
      _signal?: AbortSignal,
      _onUpdate?: unknown,
      ctx?: unknown,
    ) => {
      const isDeclaring = params?.active !== false;
      const label = typeof params?.label === 'string' ? params.label : '';

      let result: ProducerGateOutcome;
      let text: string;
      if (isDeclaring) {
        result = declareGate(label, ctx);
        text = result.reported
          ? `Declared producer gate: herdr reports blocked ("${label}").`
          : `No report made: ${failureSentence(result.reason as ProducerGateReason)}`;
      } else {
        result = clearGate();
        text = result.reported
          ? 'Cleared producer gate: herdr no longer reports blocked.'
          : `No report made: ${failureSentence(result.reason as ProducerGateReason)}`;
      }

      return {
        content: [{ type: 'text' as const, text }],
        details: {
          reported: result.reported,
          reason: result.reason,
          declared: result.declared,
          action: isDeclaring ? 'declare' : 'clear',
        },
      };
    },
  };

  if (typeof api.registerTool === 'function') {
    api.registerTool(tool);
  }

  return tool;
}
