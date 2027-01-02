/**
 * producer-gate.test.ts — Pi Worklog extension `producer_gate` tool
 * (WL-0MXKUHUBV004SX4L, parent WL-0MXKU05HV0079LZQ AC1/AC3/AC5).
 *
 * The pi↔herdr bridge (~/.pi/agent/extensions/herdr-agent-state.ts) derives
 * `agent_status: blocked` from a counter fed by `herdr:blocked` events:
 * `{active: true, label}` increments, `{active: false}` decrements and clears
 * the message only at zero. Emissions must therefore be balanced.
 *
 * Contract covered here:
 *  - one shared definition of the event/tool names (`@worklog/shared/producer-gate`);
 *  - registration shape (tool named `producer_gate`, `label` required, optional
 *    `active` defaulting to true; `turn_start` + `agent_start` hooks);
 *  - one declaration emission, idempotent while declared;
 *  - clear on the next `turn_start`/`agent_start`, explicit `active: false`,
 *    repeated clear silent, re-declarable after clear;
 *  - fail-open for a missing event bus, non-TUI mode, missing herdr env and a
 *    throwing emit — never throws, result states no report was made and why.
 *
 * Run: npx vitest run packages/tui/extensions/Worklog/lib/producer-gate.test.ts
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Non-literal specifier so a not-yet-created module fails the test body
 * (red-first) rather than breaking collection of the whole file.
 */
const MODULE_SPECIFIER = './producer-gate.js';

type Handler = (event: unknown, ctx?: unknown) => unknown;

interface EmittedCall {
  channel: string;
  data: unknown;
}

interface FakePi {
  tools: any[];
  handlers: Record<string, Handler[]>;
  emitted: EmittedCall[];
  events: unknown;
  registerTool(tool: any): void;
  on(event: string, handler: Handler): void;
}

function makePi(options: { events?: unknown } = {}): FakePi {
  const tools: any[] = [];
  const handlers: Record<string, Handler[]> = {};
  const emitted: EmittedCall[] = [];
  const events =
    'events' in options
      ? options.events
      : {
          emit(channel: string, data: unknown) {
            emitted.push({ channel, data });
          },
        };
  return {
    tools,
    handlers,
    emitted,
    events,
    registerTool(tool: any) {
      tools.push(tool);
    },
    on(event: string, handler: Handler) {
      (handlers[event] ??= []).push(handler);
    },
  };
}

interface ModuleUnderTest {
  registerProducerGateTool(pi: any): any;
}

async function loadModule(): Promise<ModuleUnderTest> {
  return (await import(MODULE_SPECIFIER)) as unknown as ModuleUnderTest;
}

const TUI_CTX = { mode: 'tui' };
const ENV_KEYS = ['HERDR_ENV', 'HERDR_SOCKET_PATH', 'HERDR_PANE_ID'] as const;

let savedEnv: Record<string, string | undefined>;

function setHerdrEnv(): void {
  process.env.HERDR_ENV = '1';
  process.env.HERDR_SOCKET_PATH = '/tmp/herdr.sock';
  process.env.HERDR_PANE_ID = 'pane-1';
}

beforeEach(() => {
  savedEnv = {};
  for (const key of ENV_KEYS) savedEnv[key] = process.env[key];
  setHerdrEnv();
});

afterEach(() => {
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

/** Register the module against a fake pi and return the pieces tests drive. */
async function setup(options: { events?: unknown } = {}) {
  const pi = makePi(options);
  const mod = await loadModule();
  const tool = mod.registerProducerGateTool(pi);
  return { pi, tool };
}

function declare(
  tool: any,
  label: string,
  options: { ctx?: unknown; active?: boolean } = {},
) {
  const params =
    options.active === undefined ? { label } : { label, active: options.active };
  const ctx = 'ctx' in options ? options.ctx : TUI_CTX;
  return tool.execute('call-1', params, undefined, undefined, ctx);
}

function clearHook(pi: FakePi, event: 'turn_start' | 'agent_start') {
  const handlers = pi.handlers[event] ?? [];
  expect(handlers.length).toBeGreaterThan(0);
  for (const handler of handlers) handler({ type: event }, TUI_CTX);
}

// ── Shared contract (AC1) ────────────────────────────────────────────────

describe('shared producer-gate contract', () => {
  it('exports the single definition of the event and tool names', async () => {
    const shared = (await import('@worklog/shared/producer-gate')) as Record<string, unknown>;
    expect(shared.PRODUCER_GATE_EVENT).toBe('herdr:blocked');
    expect(shared.PRODUCER_GATE_TOOL_NAME).toBe('producer_gate');
  });

  it('publishes the @worklog/shared/producer-gate subpath', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const pkgPath = path.resolve(here, '../../../../shared/package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    expect(pkg.exports['./producer-gate']).toBeDefined();
    expect(pkg.exports['./producer-gate'].import).toBe('./dist/producer-gate.js');
  });
});

// ── Registration shape (AC1) ─────────────────────────────────────────────

describe('registerProducerGateTool registration shape', () => {
  it('registers the producer_gate tool and returns its definition', async () => {
    const { pi, tool } = await setup();
    expect(pi.tools).toHaveLength(1);
    expect(pi.tools[0]).toBe(tool);
    expect(tool.name).toBe('producer_gate');
    expect(typeof tool.label).toBe('string');
    expect(tool.label.length).toBeGreaterThan(0);
    expect(typeof tool.description).toBe('string');
    expect(tool.description.length).toBeGreaterThan(0);
    expect(typeof tool.execute).toBe('function');
  });

  it('declares required label (string) and optional boolean active', async () => {
    const { tool } = await setup();
    expect(tool.parameters.type).toBe('object');
    expect(tool.parameters.required).toContain('label');
    expect(tool.parameters.required).not.toContain('active');
    expect(tool.parameters.properties.label.type).toBe('string');
    expect(tool.parameters.properties.active.type).toBe('boolean');
  });

  it('registers turn_start and agent_start clear hooks', async () => {
    const { pi } = await setup();
    expect(pi.handlers.turn_start).toHaveLength(1);
    expect(pi.handlers.agent_start).toHaveLength(1);
  });

  it('is registered beside registerSkillPathTool in the extension entrypoint', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const indexSource = fs.readFileSync(path.resolve(here, '../index.ts'), 'utf8');
    expect(indexSource).toContain('registerProducerGateTool');
    expect(indexSource).toContain("from './lib/producer-gate.js'");
    expect(indexSource).toContain('registerProducerGateTool(pi)');
    expect(indexSource).toContain('registerSkillPathTool');
  });

  it('does not throw when the pi API lacks registerTool/on/events', async () => {
    const mod = await loadModule();
    const tool = mod.registerProducerGateTool({});
    expect(tool.name).toBe('producer_gate');
    const result = await declare(tool, 'Approve plan?');
    expect(result.details.reported).toBe(false);
  });
});

// ── Declaration (AC2) ────────────────────────────────────────────────────

describe('declaring the producer gate', () => {
  it('emits exactly one herdr:blocked declaration with the label', async () => {
    const { pi, tool } = await setup();
    const result = await declare(tool, 'Approve plan?');
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Approve plan?' } },
    ]);
    expect(result.isError).not.toBe(true);
    expect(result.details.reported).toBe(true);
    expect(result.content[0].text).toContain('Approve plan?');
  });

  it('treats active as optional and defaulting to true', async () => {
    const { pi, tool } = await setup();
    const result = await declare(tool, 'Waiting', { active: true });
    expect(result.details.reported).toBe(true);
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Waiting' } },
    ]);
  });

  it('is idempotent: a second consecutive declaring call emits nothing', async () => {
    const { pi, tool } = await setup();
    await declare(tool, 'First');
    const second = await declare(tool, 'Second');
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'First' } },
    ]);
    expect(second.details.reported).toBe(false);
    expect(second.content[0].text.toLowerCase()).toContain('already');
  });
});

// ── Clearing (AC3) ───────────────────────────────────────────────────────

describe('clearing the producer gate', () => {
  it('clears with exactly one {active:false} on the next turn_start', async () => {
    const { pi, tool } = await setup();
    await declare(tool, 'Approve plan?');
    clearHook(pi, 'turn_start');
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Approve plan?' } },
      { channel: 'herdr:blocked', data: { active: false } },
    ]);
  });

  it('emits nothing for a repeated clear or clear on a fresh gate', async () => {
    const { pi, tool } = await setup();
    clearHook(pi, 'turn_start');
    expect(pi.emitted).toEqual([]);
    await declare(tool, 'Waiting');
    clearHook(pi, 'turn_start');
    clearHook(pi, 'turn_start');
    expect(pi.emitted.filter((e) => (e.data as any).active === false)).toHaveLength(1);
  });

  it('also clears on agent_start and is balanced across both hooks', async () => {
    const { pi, tool } = await setup();
    await declare(tool, 'Waiting');
    clearHook(pi, 'agent_start');
    clearHook(pi, 'turn_start');
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Waiting' } },
      { channel: 'herdr:blocked', data: { active: false } },
    ]);
  });

  it('clears explicitly when called with active: false, once', async () => {
    const { pi, tool } = await setup();
    await declare(tool, 'Waiting');
    const cleared = await declare(tool, 'Waiting', { active: false });
    const repeated = await declare(tool, 'Waiting', { active: false });
    expect(pi.emitted).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Waiting' } },
      { channel: 'herdr:blocked', data: { active: false } },
    ]);
    expect(cleared.details.reported).toBe(true);
    expect(repeated.details.reported).toBe(false);
  });

  it('emits nothing when cleared before ever being declared', async () => {
    const { pi, tool } = await setup();
    const result = await declare(tool, 'Waiting', { active: false });
    expect(pi.emitted).toEqual([]);
    expect(result.details.reported).toBe(false);
  });

  it('can be declared again after clearing, keeping emissions balanced', async () => {
    const { pi, tool } = await setup();
    await declare(tool, 'Round 1');
    clearHook(pi, 'turn_start');
    await declare(tool, 'Round 2');
    clearHook(pi, 'turn_start');

    const activeTrue = pi.emitted.filter((e) => (e.data as any).active === true);
    const activeFalse = pi.emitted.filter((e) => (e.data as any).active === false);
    expect(activeTrue).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Round 1' } },
      { channel: 'herdr:blocked', data: { active: true, label: 'Round 2' } },
    ]);
    expect(activeFalse).toHaveLength(2);
  });
});

// ── Fail-open (AC4) ──────────────────────────────────────────────────────

describe('fail-open behaviour', () => {
  it('missing pi.events: no report, no throw, result explains why', async () => {
    const { pi, tool } = await setup({ events: undefined });
    const result = await declare(tool, 'Waiting');
    expect(pi.emitted).toEqual([]);
    expect(result.isError).not.toBe(true);
    expect(result.details.reported).toBe(false);
    expect(result.details.reason).toBe('missing-event-bus');
    expect(result.content[0].text.toLowerCase()).toContain('no report made');
    // Clearing is equally safe.
    expect(() => clearHook(pi, 'turn_start')).not.toThrow();
  });

  it('events object without an emit function: no report, no throw', async () => {
    const { tool } = await setup({ events: {} });
    const result = await declare(tool, 'Waiting');
    expect(result.details.reported).toBe(false);
    expect(result.details.reason).toBe('missing-event-bus');
    expect(result.content[0].text.toLowerCase()).toContain('no report made');
  });

  it('non-TUI session: no report, no throw, result explains why', async () => {
    for (const ctx of [{ mode: 'rpc' }, { mode: 'json' }, { mode: 'print' }, undefined]) {
      const { pi, tool } = await setup();
      const result = await declare(tool, 'Waiting', { ctx });
      expect(pi.emitted).toEqual([]);
      expect(result.isError).not.toBe(true);
      expect(result.details.reported).toBe(false);
      expect(result.details.reason).toBe('non-tui-session');
      expect(result.content[0].text.toLowerCase()).toContain('no report made');
    }
  });

  it('missing herdr env: no report, no throw, result explains why', async () => {
    for (const key of ENV_KEYS) {
      setHerdrEnv();
      delete process.env[key];
      const { pi, tool } = await setup();
      const result = await declare(tool, 'Waiting');
      expect(pi.emitted).toEqual([]);
      expect(result.details.reported).toBe(false);
      expect(result.details.reason).toBe('missing-herdr-env');
      expect(result.content[0].text.toLowerCase()).toContain('no report made');
    }
  });

  it('treats HERDR_ENV other than "1" as missing (mirrors the bridge)', async () => {
    for (const value of ['0', '', 'true']) {
      setHerdrEnv();
      process.env.HERDR_ENV = value;
      const { pi, tool } = await setup();
      const result = await declare(tool, 'Waiting');
      expect(pi.emitted).toEqual([]);
      expect(result.details.reason).toBe('missing-herdr-env');
    }
  });

  it('a throwing emit never throws and leaves the gate undeclared', async () => {
    let shouldThrow = true;
    const delivered: EmittedCall[] = [];
    const events = {
      emit(channel: string, data: unknown) {
        if (shouldThrow) throw new Error('socket closed');
        delivered.push({ channel, data });
      },
    };
    const pi = makePi({ events });
    const mod = await loadModule();
    const tool = mod.registerProducerGateTool(pi);

    const failed = await declare(tool, 'Waiting');
    expect(failed.isError).not.toBe(true);
    expect(failed.details.reported).toBe(false);
    expect(failed.details.reason).toBe('emit-failed');
    expect(failed.content[0].text.toLowerCase()).toContain('no report made');

    // The failed declaration did not lock the gate: once emit works, it declares.
    shouldThrow = false;
    const retried = await declare(tool, 'Waiting');
    expect(retried.details.reported).toBe(true);
    expect(delivered).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Waiting' } },
    ]);
  });

  it('a throwing emit during clear never throws and the clear is retried', async () => {
    let shouldThrow = false;
    const delivered: EmittedCall[] = [];
    const events = {
      emit(channel: string, data: unknown) {
        if (shouldThrow) throw new Error('socket closed');
        delivered.push({ channel, data });
      },
    };
    const pi = makePi({ events });
    const mod = await loadModule();
    const tool = mod.registerProducerGateTool(pi);

    await declare(tool, 'Waiting');
    shouldThrow = true;
    expect(() => clearHook(pi, 'turn_start')).not.toThrow();
    shouldThrow = false;
    clearHook(pi, 'agent_start');
    expect(delivered).toEqual([
      { channel: 'herdr:blocked', data: { active: true, label: 'Waiting' } },
      { channel: 'herdr:blocked', data: { active: false } },
    ]);
  });
});
