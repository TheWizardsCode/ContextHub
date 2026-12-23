/**
 * packages/herdr/src/downtime-watchdog.escalation.ts — Discord episode
 * escalation for the machine-level downtime-dispatch watchdog
 * (WL-0MXZCT7360028Q2J, child of WL-0MXYMK2K1005ONZC).
 *
 * Escalation shape (parent design §4):
 *  - one embed per fault episode (the first stall verdict for a
 *    `faultClass|root` episode);
 *  - at most one reminder per day while a fault persists
 *    (`WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS`);
 *  - one "all clear" embed when dispatch resumes (the verdict returns to
 *    `none`) after an alert;
 *  - stalled-but-legitimate states (`all-offers-gated`, `budget-full`,
 *    `expected-hold`, `proxy-not-idle`, …) send nothing;
 *  - a delivery failure is logged and never crashes the run or changes the
 *    exit semantics of the diagnosis itself;
 *  - episode/reminder bookkeeping lives in the same watchdog state file as
 *    the remediation slice (`watchdog-state.json` under `escalation`).
 *
 * The webhook URL is resolved with the documented `discord.webhook_url`
 * precedence (mirroring SorraAgents `skill/ship/scripts/discord-notify.js`):
 * `<project>/.worklog/config.private.yaml` → `<project>/.worklog/config.yaml`
 * → `~/.pi/agent/config.yaml`. Config reads go through the injected
 * `WatchdogDeps.readState` seam, delivery through `WatchdogDeps.postWebhook`
 * and bookkeeping through `writeState`/`appendLog`; this module reaches for no
 * filesystem, subprocess or network primitive directly. The URL is never
 * logged, persisted or echoed in any outcome.
 */

import { homedir } from 'node:os';
import { join } from 'node:path';

import type { WatchdogDeps, WatchdogHttpResponse } from './downtime-watchdog.deps.js';
import {
  WATCHDOG_LOG_FILE_NAME,
  WATCHDOG_STATE_FILE_NAME,
  createEmptyWatchdogState,
  parseWatchdogRemediationState,
  type WatchdogRemediationOutcome,
  type WatchdogRemediationState,
} from './downtime-watchdog.remediation.js';
import {
  isActionableFaultClass,
  type WatchdogEscalationEpisodeState,
  type WatchdogFaultClass,
  type WatchdogVerdict,
} from './downtime-watchdog.types.js';

// ── Constants ─────────────────────────────────────────────────────────

/** At most one reminder per day while a fault episode persists (24 h). */
export const WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * The work item owning this escalation feature, carried in every embed so an
 * operator receiving an alert can find the watchdog design and follow-ups.
 */
export const WATCHDOG_OWNING_WORK_ITEM_ID = 'WL-0MXYMK2K1005ONZC';

/** Discord embed description character limit (mirrors discord-notify.js). */
export const DISCORD_EMBED_DESCRIPTION_LIMIT = 4096;

const ALERT_COLOUR = 0xe74c3c;
const REMINDER_COLOUR = 0xe67e22;
const ALL_CLEAR_COLOUR = 0x2ecc71;

// ── Webhook config resolution ─────────────────────────────────────────

/** The three config files of the documented precedence chain. */
export interface DiscordWebhookConfigPaths {
  privateConfigPath: string;
  projectConfigPath: string;
  globalConfigPath: string;
}

/** Default paths for the documented precedence chain. */
export function defaultDiscordWebhookConfigPaths(
  projectRoot: string,
): DiscordWebhookConfigPaths {
  return {
    privateConfigPath: join(projectRoot, '.worklog', 'config.private.yaml'),
    projectConfigPath: join(projectRoot, '.worklog', 'config.yaml'),
    globalConfigPath: join(homedir(), '.pi', 'agent', 'config.yaml'),
  };
}

/**
 * Parse the minimal YAML subset needed for `discord.webhook_url` (top-level
 * scalar keys plus one level of nesting). Unknown structure is ignored —
 * config parsing must never break the run.
 */
export function parseSimpleYaml(
  content: string,
): Record<string, Record<string, string> | string> {
  const result: Record<string, Record<string, string> | string> = {};
  let current: string | null = null;

  for (const rawLine of (content || '').split(/\r?\n/)) {
    if (/^\s*#/.test(rawLine)) continue;
    const line = rawLine.replace(/\s+#.*$/, '').trimEnd();
    if (!line.trim()) continue;

    const indent = line.search(/\S/);
    const match = line.trim().match(/^([A-Za-z0-9_.-]+):\s*(.*)$/);
    if (!match) continue;

    const key = match[1] as string;
    const value = match[2] ?? '';
    if (indent === 0) {
      if (value === '') {
        current = key;
        result[key] = {};
      } else {
        current = null;
        result[key] = stripScalar(value);
      }
    } else if (current !== null) {
      const nested = result[current];
      if (nested !== undefined && typeof nested === 'object') {
        nested[key] = value === '' ? '' : stripScalar(value);
      }
    }
  }

  return result;
}

function stripScalar(value: string): string {
  return value.replace(/^["']|["']$/g, '');
}

/** Extract `discord.webhook_url` from raw YAML text, or null when absent. */
export function readWebhookUrlFromConfigText(content: string | null): string | null {
  if (content === null || content.length === 0) return null;
  const parsed = parseSimpleYaml(content);
  const discord = parsed.discord;
  if (discord === undefined || typeof discord !== 'object') return null;
  const url = discord.webhook_url;
  return typeof url === 'string' && url.trim() !== '' ? url.trim() : null;
}

/** Injectable config path / project root options for webhook resolution. */
export interface DiscordWebhookResolutionOptions {
  projectRoot?: string;
  privateConfigPath?: string;
  projectConfigPath?: string;
  globalConfigPath?: string;
}

/**
 * Resolve the Discord webhook URL with the documented three-layer precedence:
 *   1. `<project>/.worklog/config.private.yaml`
 *   2. `<project>/.worklog/config.yaml`
 *   3. `~/.pi/agent/config.yaml`
 * The first file that defines `discord.webhook_url` wins. Every read goes
 * through `deps.readState` (fail-open: a missing or unreadable file is skipped).
 * Returns null when no file defines the URL.
 */
export async function resolveDiscordWebhookUrl(
  deps: WatchdogDeps,
  options: DiscordWebhookResolutionOptions = {},
): Promise<string | null> {
  const defaults = defaultDiscordWebhookConfigPaths(options.projectRoot ?? process.cwd());
  const candidates = [
    options.privateConfigPath ?? defaults.privateConfigPath,
    options.projectConfigPath ?? defaults.projectConfigPath,
    options.globalConfigPath ?? defaults.globalConfigPath,
  ];
  for (const configPath of candidates) {
    let content: string | null;
    try {
      content = await deps.readState(configPath);
    } catch {
      content = null;
    }
    const url = readWebhookUrlFromConfigText(content);
    if (url !== null) return url;
  }
  return null;
}

// ── Embed payload shapes ──────────────────────────────────────────────

export type WatchdogEscalationKind = 'alert' | 'reminder' | 'all-clear';

export interface DiscordEmbedField {
  name: string;
  value: string;
  inline?: boolean;
}

export interface DiscordEmbed {
  title: string;
  description?: string;
  color?: number;
  fields: DiscordEmbedField[];
  timestamp?: string;
  footer?: { text: string };
}

export interface DiscordWebhookPayload {
  embeds: DiscordEmbed[];
}

export interface WatchdogEscalationEmbedOptions {
  episodeId: string;
  owningWorkItemId: string;
  remediation?: WatchdogRemediationOutcome | null;
}

function truncateDescription(text: string): string {
  if (text.length <= DISCORD_EMBED_DESCRIPTION_LIMIT) return text;
  return `${text.slice(0, DISCORD_EMBED_DESCRIPTION_LIMIT - 1)}…`;
}

function lastDispatchAgeText(verdict: WatchdogVerdict): string {
  const e = verdict.evidence;
  if (e.lastDispatchAt === null) return 'none recorded';
  return `${e.lastDispatchAgeSeconds ?? 'n/a'}s ago (${e.lastDispatchAt})`;
}

function remediationText(remediation: WatchdogRemediationOutcome | null | undefined): string {
  if (remediation === undefined || remediation === null) return 'not reported';
  const detail = remediation.detail.length > 0 ? ` — ${remediation.detail}` : '';
  return `${remediation.reason}${detail}`;
}

/**
 * Build the alert / reminder embed for one fault episode. Carries the fault
 * class, the verdict evidence (free/total slots, admissible offers, last
 * dispatch age, stuck root, dominant reason token, in-flight panes), what
 * remediation was tried or why not, and the owning work-item id.
 */
export function buildWatchdogEscalationEmbed(
  verdict: WatchdogVerdict,
  kind: 'alert' | 'reminder',
  options: WatchdogEscalationEmbedOptions,
): DiscordEmbed {
  const e = verdict.evidence;
  const freeSlots = e.freeSlots === null ? 'unknown' : `${e.freeSlots}/${e.totalSlots}`;
  const fields: DiscordEmbedField[] = [
    { name: 'Fault class', value: `${verdict.faultClass} (stall)`, inline: true },
    { name: 'Free / total slots', value: freeSlots, inline: true },
    { name: 'Admissible offers', value: String(e.admissibleOfferCount), inline: true },
    { name: 'Last dispatch age', value: lastDispatchAgeText(verdict), inline: false },
    { name: 'Stuck root', value: e.stuckRoot ?? 'n/a', inline: false },
    {
      name: 'Dominant reason',
      value:
        e.dominantReason === undefined
          ? 'n/a'
          : `${e.dominantReason} (${e.dominantReasonCount ?? 0})`,
      inline: true,
    },
    {
      name: 'In-flight panes',
      value: `${e.inFlightPanes}${e.inFlightPaneIds.length > 0 ? ` (${e.inFlightPaneIds.join(', ')})` : ''}`,
      inline: true,
    },
    { name: 'Remediation', value: remediationText(options.remediation), inline: false },
    { name: 'Episode', value: options.episodeId, inline: false },
    { name: 'Owning work item', value: options.owningWorkItemId, inline: true },
  ];
  return {
    title:
      kind === 'reminder'
        ? `Downtime watchdog reminder: ${verdict.faultClass}`
        : `Downtime watchdog alert: ${verdict.faultClass}`,
    description: truncateDescription(verdict.summary),
    color: kind === 'reminder' ? REMINDER_COLOUR : ALERT_COLOUR,
    fields,
    timestamp: verdict.observedAt,
    footer: { text: `episode ${options.episodeId}` },
  };
}

/** Build the "all clear" embed sent when dispatch resumes after an alert. */
export function buildWatchdogAllClearEmbed(
  verdict: WatchdogVerdict,
  options: { episodeId: string; owningWorkItemId: string },
): DiscordEmbed {
  const fields: DiscordEmbedField[] = [
    { name: 'Fault class', value: `${verdict.faultClass} (recovered)`, inline: true },
    { name: 'Last dispatch age', value: lastDispatchAgeText(verdict), inline: false },
    { name: 'Episode', value: options.episodeId, inline: false },
    { name: 'Owning work item', value: options.owningWorkItemId, inline: true },
  ];
  return {
    title: 'Downtime watchdog all clear: dispatch resumed',
    description: truncateDescription(verdict.summary),
    color: ALL_CLEAR_COLOUR,
    fields,
    timestamp: verdict.observedAt,
    footer: { text: `recovered episode ${options.episodeId}` },
  };
}

// ── Escalation outcome vocabulary ─────────────────────────────────────

export type WatchdogEscalationReason =
  | 'alert-sent'
  | 'reminder-sent'
  | 'all-clear-sent'
  | 'throttled'
  | 'silent-legitimate'
  | 'nothing-to-send'
  | 'no-webhook'
  | 'dry-run'
  | 'no-coordination-dir'
  | 'unreadable-state'
  | 'delivery-failed';

/** Result of one escalation evaluation, carried in the watchdog run result. */
export interface WatchdogEscalationOutcome {
  action: WatchdogEscalationKind | null;
  reason: WatchdogEscalationReason;
  detail: string;
  faultClass: WatchdogFaultClass;
  episodeId: string | null;
  /** True only when the Discord webhook accepted the payload. */
  delivered: boolean;
  statePersisted: boolean;
  logAppended: boolean;
}

export interface WatchdogEscalationOptions {
  coordinationDir: string | null;
  now: string;
  /** Default true: report only, never send or persist escalation state. */
  dryRun?: boolean;
  /** Remediation outcome of the same run, described in the alert embed. */
  remediation?: WatchdogRemediationOutcome | null;
  /** Project root for the Discord config precedence chain (default cwd). */
  projectRoot?: string;
  privateConfigPath?: string;
  projectConfigPath?: string;
  globalConfigPath?: string;
  owningWorkItemId?: string;
}

// ── Helpers ───────────────────────────────────────────────────────────

function episodeKey(faultClass: WatchdogFaultClass, root: string | null): string {
  return `${faultClass}|${root ?? '-'}`;
}

function formatLogLine(outcome: WatchdogEscalationOutcome, status?: number): string {
  return [
    'escalation',
    `action=${outcome.action ?? 'none'}`,
    `reason=${outcome.reason}`,
    `faultClass=${outcome.faultClass}`,
    `episode=${outcome.episodeId ?? '-'}`,
    `delivered=${String(outcome.delivered)}`,
    status === undefined ? null : `status=${status}`,
  ]
    .filter((part): part is string => part !== null)
    .join(' ');
}

async function deliverPayload(
  deps: WatchdogDeps,
  url: string,
  payload: DiscordWebhookPayload,
): Promise<{ ok: boolean; status: number }> {
  let response: WatchdogHttpResponse;
  try {
    response = await deps.postWebhook(url, JSON.stringify(payload));
  } catch {
    return { ok: false, status: 0 };
  }
  return { ok: response.ok, status: response.status };
}

async function persistState(
  deps: WatchdogDeps,
  statePath: string,
  state: WatchdogRemediationState,
  outcome: WatchdogEscalationOutcome,
): Promise<void> {
  try {
    outcome.statePersisted = await deps.writeState(statePath, JSON.stringify(state, null, 2));
  } catch {
    outcome.statePersisted = false;
  }
}

async function appendLogLine(
  deps: WatchdogDeps,
  logPath: string,
  outcome: WatchdogEscalationOutcome,
  status?: number,
): Promise<void> {
  try {
    outcome.logAppended = await deps.appendLog(
      logPath,
      formatLogLine(outcome, status),
    );
  } catch {
    outcome.logAppended = false;
  }
}

function closeOtherActiveEpisodes(
  episodes: Record<string, WatchdogEscalationEpisodeState>,
  keepKey: string | null,
  now: string,
): boolean {
  let changed = false;
  for (const [key, episode] of Object.entries(episodes)) {
    if (episode.active && key !== keepKey) {
      episode.active = false;
      episode.closedAt = now;
      changed = true;
    }
  }
  return changed;
}

// ── Escalation evaluation ─────────────────────────────────────────────

/**
 * Evaluate Discord escalation for one classified verdict. Never throws on a
 * delivery failure, unreadable state or missing config: every outcome is
 * reported in the returned structure and the diagnosis exit semantics are
 * untouched.
 */
export async function escalateWatchdogVerdict(
  deps: WatchdogDeps,
  verdict: WatchdogVerdict,
  options: WatchdogEscalationOptions,
): Promise<WatchdogEscalationOutcome> {
  const nowMs = Date.parse(options.now);
  const now = Number.isFinite(nowMs) ? new Date(nowMs).toISOString() : options.now;
  const dryRun = options.dryRun !== false;
  const owningWorkItemId = options.owningWorkItemId ?? WATCHDOG_OWNING_WORK_ITEM_ID;
  const faultClass = verdict.faultClass;

  const base: WatchdogEscalationOutcome = {
    action: null,
    reason: 'nothing-to-send',
    detail: '',
    faultClass,
    episodeId: null,
    delivered: false,
    statePersisted: false,
    logAppended: false,
  };

  const coordinationDir = options.coordinationDir;
  if (coordinationDir === null || coordinationDir.length === 0) {
    return {
      ...base,
      reason: 'no-coordination-dir',
      detail: 'coordination directory could not be resolved; escalation skipped',
    };
  }
  if (dryRun) {
    return {
      ...base,
      reason: 'dry-run',
      detail: 'dry-run is the default; escalation not attempted',
    };
  }

  const statePath = join(coordinationDir, WATCHDOG_STATE_FILE_NAME);
  const logPath = join(coordinationDir, WATCHDOG_LOG_FILE_NAME);

  let rawState: string | null;
  try {
    rawState = await deps.readState(statePath);
  } catch {
    return {
      ...base,
      reason: 'unreadable-state',
      detail: 'watchdog state could not be read; escalation skipped (fail-closed)',
    };
  }
  let state: WatchdogRemediationState;
  if (rawState === null) {
    state = createEmptyWatchdogState();
  } else {
    const parsed = parseWatchdogRemediationState(rawState);
    if (parsed === null) {
      return {
        ...base,
        reason: 'unreadable-state',
        detail: 'watchdog state is unreadable or malformed; escalation skipped (fail-closed)',
      };
    }
    state = parsed;
  }
  const escalation = state.escalation;

  const resolveUrl = (): Promise<string | null> =>
    resolveDiscordWebhookUrl(deps, {
      projectRoot: options.projectRoot,
      privateConfigPath: options.privateConfigPath,
      projectConfigPath: options.projectConfigPath,
      globalConfigPath: options.globalConfigPath,
    });

  const actionable = verdict.stall && isActionableFaultClass(faultClass);

  if (actionable) {
    const root = verdict.evidence.stuckRoot ?? null;
    const key = episodeKey(faultClass, root);
    const existing = escalation.episodes[key];
    const activeExisting =
      existing !== undefined && existing.active ? existing : undefined;

    // ── Continuing the active episode: daily reminder throttle ──
    if (escalation.activeKey === key && activeExisting !== undefined) {
      const lastMs =
        activeExisting.lastNotifiedAt !== undefined
          ? Date.parse(activeExisting.lastNotifiedAt)
          : Number.NaN;
      if (
        Number.isFinite(lastMs) &&
        nowMs - lastMs < WATCHDOG_ESCALATION_REMINDER_INTERVAL_MS
      ) {
        return {
          ...base,
          reason: 'throttled',
          detail: 'an alert for this episode was delivered within the last 24 hours',
          episodeId: activeExisting.id,
        };
      }
      const url = await resolveUrl();
      if (url === null) {
        return {
          ...base,
          reason: 'no-webhook',
          detail: 'discord.webhook_url is not configured; reminder not sent',
          episodeId: activeExisting.id,
        };
      }
      const embed = buildWatchdogEscalationEmbed(verdict, 'reminder', {
        episodeId: activeExisting.id,
        owningWorkItemId,
        remediation: options.remediation,
      });
      const delivery = await deliverPayload(deps, url, { embeds: [embed] });
      if (!delivery.ok) {
        const outcome: WatchdogEscalationOutcome = {
          ...base,
          reason: 'delivery-failed',
          detail: 'discord webhook delivery failed; reminder will be retried next run',
          episodeId: activeExisting.id,
        };
        await appendLogLine(deps, logPath, outcome, delivery.status);
        return outcome;
      }
      activeExisting.lastNotifiedAt = now;
      activeExisting.reminderCount += 1;
      const outcome: WatchdogEscalationOutcome = {
        ...base,
        action: 'reminder',
        reason: 'reminder-sent',
        detail: 'daily reminder delivered for the active fault episode',
        episodeId: activeExisting.id,
        delivered: true,
      };
      await persistState(deps, statePath, state, outcome);
      await appendLogLine(deps, logPath, outcome, delivery.status);
      return outcome;
    }

    // ── Opening a new episode: one alert embed ──
    const url = await resolveUrl();
    if (url === null) {
      return {
        ...base,
        reason: 'no-webhook',
        detail: 'discord.webhook_url is not configured; alert not sent',
      };
    }
    const episode: WatchdogEscalationEpisodeState = {
      id: `${faultClass}:${root ?? '-'}:${now}`,
      faultClass,
      root,
      openedAt: now,
      active: true,
      reminderCount: 0,
    };
    const embed = buildWatchdogEscalationEmbed(verdict, 'alert', {
      episodeId: episode.id,
      owningWorkItemId,
      remediation: options.remediation,
    });
    const delivery = await deliverPayload(deps, url, { embeds: [embed] });
    if (!delivery.ok) {
      const outcome: WatchdogEscalationOutcome = {
        ...base,
        reason: 'delivery-failed',
        detail: 'discord webhook delivery failed; alert will be retried next run',
        episodeId: episode.id,
      };
      await appendLogLine(deps, logPath, outcome, delivery.status);
      return outcome;
    }
    closeOtherActiveEpisodes(escalation.episodes, key, now);
    episode.lastNotifiedAt = now;
    escalation.episodes[key] = episode;
    escalation.activeKey = key;
    const outcome: WatchdogEscalationOutcome = {
      ...base,
      action: 'alert',
      reason: 'alert-sent',
      detail: 'fault episode alert delivered',
      episodeId: episode.id,
      delivered: true,
    };
    await persistState(deps, statePath, state, outcome);
    await appendLogLine(deps, logPath, outcome, delivery.status);
    return outcome;
  }

  // ── Not an actionable stall: recovery or silence ──
  const activeKey = escalation.activeKey;
  const activeEpisode =
    activeKey !== null ? escalation.episodes[activeKey] : undefined;

  if (faultClass === 'none' && activeEpisode !== undefined && activeEpisode.active) {
    const url = await resolveUrl();
    if (url === null) {
      return {
        ...base,
        reason: 'no-webhook',
        detail: 'dispatch resumed but discord.webhook_url is not configured; all clear not sent',
        episodeId: activeEpisode.id,
      };
    }
    const embed = buildWatchdogAllClearEmbed(verdict, {
      episodeId: activeEpisode.id,
      owningWorkItemId,
    });
    const delivery = await deliverPayload(deps, url, { embeds: [embed] });
    if (!delivery.ok) {
      const outcome: WatchdogEscalationOutcome = {
        ...base,
        reason: 'delivery-failed',
        detail: 'discord webhook delivery failed; all clear will be retried next run',
        episodeId: activeEpisode.id,
      };
      await appendLogLine(deps, logPath, outcome, delivery.status);
      return outcome;
    }
    for (const [key, episode] of Object.entries(escalation.episodes)) {
      if (!episode.active) continue;
      episode.active = false;
      if (key === activeKey) episode.recoveredAt = now;
      else episode.closedAt = now;
    }
    escalation.activeKey = null;
    const outcome: WatchdogEscalationOutcome = {
      ...base,
      action: 'all-clear',
      reason: 'all-clear-sent',
      detail: 'dispatch resumed; all clear delivered for the recovered episode',
      episodeId: activeEpisode.id,
      delivered: true,
    };
    await persistState(deps, statePath, state, outcome);
    await appendLogLine(deps, logPath, outcome, delivery.status);
    return outcome;
  }

  // Stalled-but-legitimate states (all-offers-gated, budget-full,
  // expected-hold, proxy-not-idle, audit-budget-saturated) and any other
  // non-actionable verdict send nothing.
  return {
    ...base,
    reason: faultClass === 'none' ? 'nothing-to-send' : 'silent-legitimate',
    detail:
      faultClass === 'none'
        ? 'no active fault episode to recover'
        : `fault class ${faultClass} is not actionable; nothing sent`,
    episodeId: activeEpisode?.id ?? null,
  };
}
