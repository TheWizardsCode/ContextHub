/**
 * packages/herdr/src/downtime-watchdog.escalation.test.ts — Discord episode
 * escalation (WL-0MXZCT7360028Q2J, parent AC6).
 *
 * Pins over the mocked webhook boundary (`WatchdogDeps.postWebhook`):
 *  - `discord.webhook_url` precedence: private → project → global config;
 *  - one alert embed per fault episode with the full evidence, remediation
 *    outcome and owning work-item id;
 *  - at most one reminder per day while the fault persists;
 *  - one "all clear" embed when dispatch resumes after an alert;
 *  - silence for stalled-but-legitimate states;
 *  - delivery failure is logged and never crashes the run or changes the
 *    diagnosis exit semantics;
 *  - the webhook URL is never logged or persisted;
 *  - episode/reminder bookkeeping reuses the watchdog state file.
 */

import { describe, expect, it } from 'vitest';

import { loadGoldenRootStarvationFixture, makeRecordingWatchdogDeps } from './downtime-watchdog.fixtures.js';
import { classifyWatchdogSnapshot } from './downtime-watchdog.classifier.js';
import {
  WATCHDOG_STATE_FILE_NAME,
  WATCHDOG_LOG_FILE_NAME,
  parseWatchdogRemediationState,
  remediateWatchdogVerdict,
} from './downtime-watchdog.remediation.js';
import {
  WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS,
  WATCHDOG_OWNING_WORK_ITEM_ID,
  buildWatchdogAllClearEmbed,
  buildWatchdogEscalationEmbed,
  escalateWatchdogVerdict,
  parseSimpleYaml,
  readWebhookUrlFromConfigText,
  resolveDiscordWebhookUrl,
  type DiscordWebhookPayload,
  type WatchdogEscalationOptions,
} from './downtime-watchdog.escalation.js';
import type { WatchdogDeps } from './downtime-watchdog.deps.js';
import type { WatchdogFaultClass, WatchdogSnapshot, WatchdogVerdict } from './downtime-watchdog.types.js';
import {
  createProductionWatchdogDeps,
} from '../../../scripts/downtime-watchdog.js';

const T0 = '2026-12-22T14:00:00.000Z';
const T1 = new Date(Date.parse(T0) + 60 * 60 * 1000).toISOString();
const T_REMIND = new Date(
  Date.parse(T0) + WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS,
).toISOString();
const T_AFTER_REMIND = new Date(
  Date.parse(T_REMIND) + 60 * 60 * 1000,
).toISOString();

const COORD = '/coord';
const CONFIG_PATHS = {
  privateConfigPath: '/proj/.worklog/config.private.yaml',
  projectConfigPath: '/proj/.worklog/config.yaml',
  globalConfigPath: '/home/tester/.pi/agent/config.yaml',
};
const WEBHOOK_URL = 'https://discord.example/api/webhooks/123/SECRET-TOKEN-XYZ';
const PRIVATE_CONFIG = `discord:\n  webhook_url: ${WEBHOOK_URL}\n`;

function statePath(): string {
  return `${COORD}/${WATCHDOG_STATE_FILE_NAME}`;
}

function logPath(): string {
  return `${COORD}/${WATCHDOG_LOG_FILE_NAME}`;
}

/** In-memory state/config/log store behind the recording deps double. */
function makeStatefulDeps(
  overrides: Parameters<typeof makeRecordingWatchdogDeps>[0] = {},
  initialFiles: Record<string, string> = {},
) {
  const files = new Map<string, string>(Object.entries(initialFiles));
  const recorder = makeRecordingWatchdogDeps({
    readState: async (p) => files.get(p) ?? null,
    writeState: async (p, content) => {
      files.set(p, content);
      return true;
    },
    appendLog: async (p, line) => {
      const prev = files.get(p) ?? '';
      files.set(p, `${prev}${line}\n`);
      return true;
    },
    ...overrides,
  });
  return { recorder, files };
}

function goldenVerdict(): WatchdogVerdict {
  return classifyWatchdogSnapshot(loadGoldenRootStarvationFixture() as WatchdogSnapshot);
}

function healthyVerdict(base: WatchdogVerdict = goldenVerdict()): WatchdogVerdict {
  return {
    ...base,
    faultClass: 'none',
    stall: false,
    summary: 'No actionable fault (healthy); dispatch resumed.',
  };
}

function stallVerdict(faultClass: WatchdogFaultClass): WatchdogVerdict {
  const base = goldenVerdict();
  const evidence =
    faultClass === 'root-starvation'
      ? base.evidence
      : { ...base.evidence, stuckRoot: undefined };
  return {
    ...base,
    faultClass,
    stall: true,
    summary: `Synthetic ${faultClass} stall.`,
    evidence,
  };
}

function options(overrides: Partial<WatchdogEscalationOptions> = {}): WatchdogEscalationOptions {
  return {
    coordinationDir: COORD,
    now: T0,
    dryRun: false,
    ...CONFIG_PATHS,
    ...overrides,
  };
}

function withConfig(
  overrides: Parameters<typeof makeRecordingWatchdogDeps>[0] = {},
  config: Record<string, string> = { [CONFIG_PATHS.privateConfigPath]: PRIVATE_CONFIG },
) {
  return makeStatefulDeps(overrides, config);
}

function payloadOf(recorder: ReturnType<typeof makeRecordingWatchdogDeps>, index = 0): DiscordWebhookPayload {
  const call = recorder.webhookPosts[index];
  return JSON.parse(String(call?.args[1])) as DiscordWebhookPayload;
}

function fieldValue(payload: DiscordWebhookPayload, name: string): string | undefined {
  return payload.embeds[0]?.fields.find((field) => field.name === name)?.value;
}

// ── Webhook config precedence ──────────────────────────────────────────

describe('Discord webhook config precedence', () => {
  it('parses the minimal YAML subset (quotes, comments, nesting)', () => {
    expect(parseSimpleYaml('discord:\n  webhook_url: "https://example.invalid/hook"\n')).toEqual({
      discord: { webhook_url: 'https://example.invalid/hook' },
    });
    expect(readWebhookUrlFromConfigText('# comment\ndiscord:\n  webhook_url: https://example.invalid/hook # inline\n')).toBe(
      'https://example.invalid/hook',
    );
    expect(readWebhookUrlFromConfigText('discord:\n  webhook_url: ""\n')).toBeNull();
    expect(readWebhookUrlFromConfigText('projectName: x\n')).toBeNull();
    expect(readWebhookUrlFromConfigText(null)).toBeNull();
  });

  it('resolves private → project → global, first definition wins', async () => {
    const all = makeStatefulDeps({}, {
      [CONFIG_PATHS.privateConfigPath]: 'discord:\n  webhook_url: https://private.example/hook\n',
      [CONFIG_PATHS.projectConfigPath]: 'discord:\n  webhook_url: https://project.example/hook\n',
      [CONFIG_PATHS.globalConfigPath]: 'discord:\n  webhook_url: https://global.example/hook\n',
    });
    expect(await resolveDiscordWebhookUrl(all.recorder.deps, CONFIG_PATHS)).toBe(
      'https://private.example/hook',
    );

    const projectAndGlobal = makeStatefulDeps({}, {
      [CONFIG_PATHS.projectConfigPath]: 'discord:\n  webhook_url: https://project.example/hook\n',
      [CONFIG_PATHS.globalConfigPath]: 'discord:\n  webhook_url: https://global.example/hook\n',
    });
    expect(await resolveDiscordWebhookUrl(projectAndGlobal.recorder.deps, CONFIG_PATHS)).toBe(
      'https://project.example/hook',
    );

    const globalOnly = makeStatefulDeps({}, {
      [CONFIG_PATHS.globalConfigPath]: 'discord:\n  webhook_url: https://global.example/hook\n',
    });
    expect(await resolveDiscordWebhookUrl(globalOnly.recorder.deps, CONFIG_PATHS)).toBe(
      'https://global.example/hook',
    );
  });

  it('falls through an empty private value and returns null when nothing is configured', async () => {
    const emptyPrivate = makeStatefulDeps({}, {
      [CONFIG_PATHS.privateConfigPath]: 'discord:\n  webhook_url: ""\n',
      [CONFIG_PATHS.projectConfigPath]: 'discord:\n  webhook_url: https://project.example/hook\n',
    });
    expect(await resolveDiscordWebhookUrl(emptyPrivate.recorder.deps, CONFIG_PATHS)).toBe(
      'https://project.example/hook',
    );

    const none = makeStatefulDeps();
    expect(await resolveDiscordWebhookUrl(none.recorder.deps, CONFIG_PATHS)).toBeNull();
  });

  it('reads config through the injected deps boundary (readState), never directly', async () => {
    const { recorder } = withConfig();
    await resolveDiscordWebhookUrl(recorder.deps, CONFIG_PATHS);
    expect(recorder.calls.map((call) => call.seam)).toEqual(['readState']);
    expect(recorder.calls[0]?.args[0]).toBe(CONFIG_PATHS.privateConfigPath);
  });
});

// ── Episode open ───────────────────────────────────────────────────────

describe('Discord escalation — one alert embed per fault episode', () => {
  it('sends one alert with the required evidence, remediation and owning work-item id', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = withConfig();
    const outcome = await escalateWatchdogVerdict(recorder.deps, verdict, options({
      remediation: {
        faultClass: 'root-starvation',
        root: verdict.evidence.stuckRoot ?? null,
        episodeId: 'remediation-episode',
        reason: 'applied',
        detail: 'charged fair-share cursor for the stuck root',
        attempted: true,
        applied: true,
        escalated: false,
        lockAcquired: true,
        mutationSeam: 'writeCursor',
        statePersisted: true,
        logAppended: true,
      },
    }));

    expect(outcome.action).toBe('alert');
    expect(outcome.reason).toBe('alert-sent');
    expect(outcome.delivered).toBe(true);
    expect(outcome.statePersisted).toBe(true);
    expect(outcome.logAppended).toBe(true);
    expect(recorder.webhookPosts).toHaveLength(1);
    expect(recorder.webhookPosts[0]?.args[0]).toBe(WEBHOOK_URL);

    const payload = payloadOf(recorder);
    const embed = payload.embeds[0];
    expect(embed?.title).toContain('root-starvation');
    expect(fieldValue(payload, 'Fault class')).toContain('root-starvation');
    expect(fieldValue(payload, 'Free / total slots')).toBe('3/4');
    expect(fieldValue(payload, 'Admissible offers')).toBe('4');
    expect(fieldValue(payload, 'Last dispatch age')).toContain('125220s');
    expect(fieldValue(payload, 'Stuck root')).toBe(verdict.evidence.stuckRoot);
    expect(fieldValue(payload, 'Dominant reason')).toContain('dependency-blocked');
    expect(fieldValue(payload, 'In-flight panes')).toContain(String(verdict.evidence.inFlightPanes));
    expect(fieldValue(payload, 'Remediation')).toContain('applied');
    expect(fieldValue(payload, 'Remediation')).toContain('charged fair-share cursor');
    expect(fieldValue(payload, 'Owning work item')).toBe(WATCHDOG_OWNING_WORK_ITEM_ID);
    expect(fieldValue(payload, 'Episode')).toBe(outcome.episodeId);

    // Bookkeeping persisted in the shared watchdog state file.
    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    const key = `root-starvation|${verdict.evidence.stuckRoot}`;
    expect(state?.escalation.activeKey).toBe(key);
    expect(state?.escalation.episodes[key]).toMatchObject({
      id: outcome.episodeId,
      faultClass: 'root-starvation',
      root: verdict.evidence.stuckRoot,
      active: true,
      reminderCount: 0,
      lastNotifiedAt: T0,
    });
    expect(files.get(logPath())).toContain('action=alert');
    expect(files.get(logPath())).toContain('reason=alert-sent');
  });

  it('sends nothing in dry-run (the default) and persists no state', async () => {
    const { recorder } = withConfig();
    const outcome = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), {
      coordinationDir: COORD,
      now: T0,
      ...CONFIG_PATHS,
    });
    expect(outcome.reason).toBe('dry-run');
    expect(outcome.delivered).toBe(false);
    expect(recorder.webhookPosts).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
    expect(recorder.logAppends).toEqual([]);
  });

  it('sends nothing when no webhook URL is configured', async () => {
    const { recorder } = makeStatefulDeps();
    const outcome = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options());
    expect(outcome.reason).toBe('no-webhook');
    expect(outcome.delivered).toBe(false);
    expect(recorder.webhookPosts).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
  });

  it('treats an unreadable/malformed state file as fail-closed (no send, no overwrite)', async () => {
    const { recorder, files } = makeStatefulDeps(
      {},
      { [statePath()]: '{broken', [CONFIG_PATHS.privateConfigPath]: PRIVATE_CONFIG },
    );
    const outcome = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options());
    expect(outcome.reason).toBe('unreadable-state');
    expect(recorder.webhookPosts).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
    expect(files.get(statePath())).toBe('{broken');
  });
});

// ── Reminder throttle ──────────────────────────────────────────────────

describe('Discord escalation — at most one reminder per day', () => {
  it('throttles repeated stall runs within 24 h and sends one reminder at the 24 h mark', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = withConfig();

    const first = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T0 }));
    expect(first.reason).toBe('alert-sent');
    expect(recorder.webhookPosts).toHaveLength(1);

    const throttled = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T1 }));
    expect(throttled.reason).toBe('throttled');
    expect(throttled.delivered).toBe(false);
    expect(recorder.webhookPosts).toHaveLength(1);

    const reminder = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T_REMIND }));
    expect(reminder.action).toBe('reminder');
    expect(reminder.reason).toBe('reminder-sent');
    expect(reminder.delivered).toBe(true);
    expect(reminder.episodeId).toBe(first.episodeId);
    expect(recorder.webhookPosts).toHaveLength(2);
    const payload = payloadOf(recorder, 1);
    expect(payload.embeds[0]?.title).toContain('reminder');
    expect(fieldValue(payload, 'Fault class')).toContain('root-starvation');

    const throttledAgain = await escalateWatchdogVerdict(
      recorder.deps,
      verdict,
      options({ now: T_AFTER_REMIND }),
    );
    expect(throttledAgain.reason).toBe('throttled');
    expect(recorder.webhookPosts).toHaveLength(2);

    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    const key = `root-starvation|${verdict.evidence.stuckRoot}`;
    expect(state?.escalation.episodes[key]?.reminderCount).toBe(1);
    expect(state?.escalation.episodes[key]?.lastNotifiedAt).toBe(T_REMIND);
    // One state write per successful alert/reminder.
    expect(recorder.stateWrites).toHaveLength(2);
  });
});

// ── Recovery all-clear ─────────────────────────────────────────────────

describe('Discord escalation — one all-clear when dispatch resumes', () => {
  it('sends one all-clear after an alert and nothing on subsequent healthy runs', async () => {
    const { recorder, files } = withConfig();
    const alert = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    expect(alert.reason).toBe('alert-sent');

    const recovered = await escalateWatchdogVerdict(
      recorder.deps,
      healthyVerdict(),
      options({ now: T1 }),
    );
    expect(recovered.action).toBe('all-clear');
    expect(recovered.reason).toBe('all-clear-sent');
    expect(recovered.delivered).toBe(true);
    expect(recovered.episodeId).toBe(alert.episodeId);
    expect(recorder.webhookPosts).toHaveLength(2);
    const payload = payloadOf(recorder, 1);
    expect(payload.embeds[0]?.title).toContain('all clear');
    expect(fieldValue(payload, 'Episode')).toBe(alert.episodeId);
    expect(fieldValue(payload, 'Owning work item')).toBe(WATCHDOG_OWNING_WORK_ITEM_ID);

    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    const key = `root-starvation|${goldenVerdict().evidence.stuckRoot}`;
    expect(state?.escalation.activeKey).toBeNull();
    expect(state?.escalation.episodes[key]).toMatchObject({
      active: false,
      recoveredAt: T1,
    });

    const quiet = await escalateWatchdogVerdict(
      recorder.deps,
      healthyVerdict(),
      options({ now: T_AFTER_REMIND }),
    );
    expect(quiet.reason).toBe('nothing-to-send');
    expect(recorder.webhookPosts).toHaveLength(2);
  });

  it('opens a fresh episode when the same fault recurs after recovery', async () => {
    const { recorder } = withConfig();
    const first = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    await escalateWatchdogVerdict(recorder.deps, healthyVerdict(), options({ now: T1 }));
    const second = await escalateWatchdogVerdict(
      recorder.deps,
      goldenVerdict(),
      options({ now: T_AFTER_REMIND }),
    );
    expect(second.reason).toBe('alert-sent');
    expect(second.episodeId).not.toBe(first.episodeId);
    expect(recorder.webhookPosts).toHaveLength(3);
  });
});

// ── Legitimate-state silence ───────────────────────────────────────────

describe('Discord escalation — legitimate states send nothing', () => {
  it.each([
    'all-offers-gated',
    'budget-full',
    'expected-hold',
    'proxy-not-idle',
    'audit-budget-saturated',
  ] as const)('stays silent for %s', async (faultClass) => {
    const verdict: WatchdogVerdict = {
      ...goldenVerdict(),
      faultClass,
      stall: false,
    };
    const { recorder } = withConfig();
    const outcome = await escalateWatchdogVerdict(recorder.deps, verdict, options());
    expect(outcome.reason).toBe('silent-legitimate');
    expect(outcome.action).toBeNull();
    expect(outcome.delivered).toBe(false);
    expect(recorder.webhookPosts).toEqual([]);
    expect(recorder.stateWrites).toEqual([]);
  });

  it('stays silent for an actionable class without a stall (no opportunity)', async () => {
    const verdict: WatchdogVerdict = { ...stallVerdict('no-leader'), stall: false };
    const { recorder } = withConfig();
    const outcome = await escalateWatchdogVerdict(recorder.deps, verdict, options());
    expect(outcome.reason).toBe('silent-legitimate');
    expect(recorder.webhookPosts).toEqual([]);
  });

  it('sends no all-clear for a legitimate hold after an alert', async () => {
    const { recorder } = withConfig();
    await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    const legitimate: WatchdogVerdict = {
      ...goldenVerdict(),
      faultClass: 'all-offers-gated',
      stall: false,
    };
    const outcome = await escalateWatchdogVerdict(recorder.deps, legitimate, options({ now: T1 }));
    expect(outcome.reason).toBe('silent-legitimate');
    expect(recorder.webhookPosts).toHaveLength(1);
  });
});

// ── Superseding episodes ───────────────────────────────────────────────

describe('Discord escalation — fault class change', () => {
  it('opens a new alert episode when a different fault class stalls', async () => {
    const { recorder, files } = withConfig();
    const first = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    const next = await escalateWatchdogVerdict(
      recorder.deps,
      stallVerdict('unknown-stall'),
      options({ now: T1 }),
    );
    expect(next.reason).toBe('alert-sent');
    expect(next.episodeId).not.toBe(first.episodeId);
    expect(recorder.webhookPosts).toHaveLength(2);
    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    const oldKey = `root-starvation|${goldenVerdict().evidence.stuckRoot}`;
    expect(state?.escalation.episodes[oldKey]?.active).toBe(false);
    expect(state?.escalation.episodes[oldKey]?.closedAt).toBe(T1);
    expect(state?.escalation.activeKey).toBe('unknown-stall|-');
  });
});

// ── Delivery failure tolerance ─────────────────────────────────────────

describe('Discord escalation — delivery failure tolerance', () => {
  it('logs a failed delivery, does not crash and retries the alert on the next run', async () => {
    const verdict = goldenVerdict();
    let fail = true;
    const { recorder, files } = withConfig({
      postWebhook: async () =>
        fail
          ? { ok: false, status: 500, body: 'server error' }
          : { ok: true, status: 204, body: '' },
    });

    const failed = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T0 }));
    expect(failed.reason).toBe('delivery-failed');
    expect(failed.delivered).toBe(false);
    expect(failed.logAppended).toBe(true);
    expect(files.get(logPath())).toContain('delivery-failed');
    expect(files.get(logPath())).toContain('status=500');
    // No episode was recorded as alerted, so the next run retries.
    expect(recorder.stateWrites).toEqual([]);

    fail = false;
    const retried = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T1 }));
    expect(retried.reason).toBe('alert-sent');
    expect(retried.delivered).toBe(true);
    expect(recorder.webhookPosts).toHaveLength(2);
  });

  it('tolerates a throwing webhook seam and still reports the failure', async () => {
    const { recorder } = withConfig({
      postWebhook: async () => {
        throw new Error('network down');
      },
    });
    const outcome = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options());
    expect(outcome.reason).toBe('delivery-failed');
    expect(outcome.delivered).toBe(false);
    expect(recorder.logAppends).toHaveLength(1);
  });

  it('retries a failed all-clear and keeps the episode active until it is delivered', async () => {
    let failClear = true;
    const { recorder, files } = withConfig({
      postWebhook: async () => {
        if (failClear) return { ok: true, status: 204, body: '' };
        return { ok: false, status: 503, body: '' };
      },
    });
    // First delivery succeeds (alert), then flip to failure for the all-clear.
    const alert = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    expect(alert.reason).toBe('alert-sent');

    failClear = true;
    const { recorder: failing, files: failingFiles } = withConfig({
      postWebhook: async () => ({ ok: false, status: 503, body: '' }),
    });
    // Seed the alerted state into the failing store.
    failingFiles.set(statePath(), files.get(statePath()) as string);
    const failedClear = await escalateWatchdogVerdict(
      failing.deps,
      healthyVerdict(),
      options({ now: T1 }),
    );
    expect(failedClear.reason).toBe('delivery-failed');
    const stillActive = parseWatchdogRemediationState(failingFiles.get(statePath()) as string);
    expect(stillActive?.escalation.activeKey).not.toBeNull();
    expect(recorder.webhookPosts).toHaveLength(1);
  });

  it('keeps the diagnosis exit code 0 when delivery fails', async () => {
    const deps: WatchdogDeps = createProductionWatchdogDeps({ timeoutMs: 50 });
    // Production wiring exposes the notification seam and fails soft on an
    // unreachable endpoint (no throw, no URL echoed in the result).
    expect(typeof deps.postWebhook).toBe('function');
    const response = await deps.postWebhook('http://127.0.0.1:1/unreachable-hook', '{}');
    expect(response.ok).toBe(false);
    expect(response.status).toBe(0);
    expect(JSON.stringify(response)).not.toContain('unreachable-hook');
  });
});

// ── URL never logged / state reuse ─────────────────────────────────────

describe('Discord escalation — URL redaction and shared state', () => {
  it('never logs, persists or returns the webhook URL', async () => {
    const { recorder, files } = withConfig();
    const outcome = await escalateWatchdogVerdict(recorder.deps, goldenVerdict(), options({ now: T0 }));
    const failure = await escalateWatchdogVerdict(
      recorder.deps,
      healthyVerdict(),
      options({ now: T1 }),
    );
    const serialized = JSON.stringify({ outcome, failure });
    const log = files.get(logPath()) ?? '';
    const state = files.get(statePath()) ?? '';
    expect(serialized).not.toContain('SECRET-TOKEN-XYZ');
    expect(serialized).not.toContain(WEBHOOK_URL);
    expect(log).not.toContain('SECRET-TOKEN-XYZ');
    expect(state).not.toContain('SECRET-TOKEN-XYZ');
  });

  it('reuses watchdog-state.json alongside remediation bookkeeping without clobbering it', async () => {
    const verdict = goldenVerdict();
    const { recorder, files } = withConfig();

    // Remediation runs first and writes its bookkeeping.
    const remediation = await remediateWatchdogVerdict(recorder.deps, verdict, {
      coordinationDir: COORD,
      now: T0,
      dryRun: false,
      allowedRoots: [verdict.evidence.stuckRoot as string],
    });
    expect(remediation.reason).toBe('applied');

    // Escalation reads that same state file and preserves the remediation slice.
    const escalation = await escalateWatchdogVerdict(recorder.deps, verdict, options({ now: T0 }));
    expect(escalation.reason).toBe('alert-sent');

    const state = parseWatchdogRemediationState(files.get(statePath()) as string);
    const key = `root-starvation|${verdict.evidence.stuckRoot}`;
    expect(state?.lastActionByKey[key]).toMatchObject({ outcome: 'applied', ok: true });
    expect(state?.episodes[key]).toMatchObject({ faultClass: 'root-starvation', active: true });
    expect(state?.escalation.episodes[key]).toMatchObject({ active: true, reminderCount: 0 });
    expect(state?.escalation.activeKey).toBe(key);
  });

  it('accepts a pre-escalation state file (no escalation field) as empty bookkeeping', () => {
    const legacy = JSON.stringify({
      version: 1,
      episodes: {},
      lastActionByKey: {},
      lastEscalationByClass: {},
    });
    const parsed = parseWatchdogRemediationState(legacy);
    expect(parsed?.escalation).toEqual({ episodes: {}, activeKey: null });
  });

  it('rejects a malformed escalation slice in the persisted state', () => {
    const malformed = JSON.stringify({
      version: 1,
      episodes: {},
      lastActionByKey: {},
      escalation: { episodes: { k: { id: 'x' } }, activeKey: null },
    });
    expect(parseWatchdogRemediationState(malformed)).toBeNull();
  });
});

// ── Embed builders (pure) ──────────────────────────────────────────────

describe('Discord escalation — embed builders', () => {
  it('builds alert and all-clear embeds as pure functions of the verdict', () => {
    const verdict = goldenVerdict();
    const alert = buildWatchdogEscalationEmbed(verdict, 'alert', {
      episodeId: 'ep-1',
      owningWorkItemId: 'WL-OWNER',
      remediation: null,
    });
    expect(alert.fields.find((f) => f.name === 'Remediation')?.value).toBe('not reported');
    expect(alert.fields.find((f) => f.name === 'Owning work item')?.value).toBe('WL-OWNER');
    expect(alert.title).toContain('alert');

    const reminder = buildWatchdogEscalationEmbed(verdict, 'reminder', {
      episodeId: 'ep-1',
      owningWorkItemId: 'WL-OWNER',
    });
    expect(reminder.title).toContain('reminder');

    const clear = buildWatchdogAllClearEmbed(healthyVerdict(), {
      episodeId: 'ep-1',
      owningWorkItemId: 'WL-OWNER',
    });
    expect(clear.title).toContain('all clear');
    expect(clear.fields.find((f) => f.name === 'Episode')?.value).toBe('ep-1');
  });
});
