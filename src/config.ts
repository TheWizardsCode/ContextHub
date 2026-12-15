/**
 * Configuration management for Worklog projects
 */

import * as fs from 'fs';
import * as path from 'path';
import * as yaml from 'js-yaml';
import { WorklogConfig, LlmConfig } from './types.js';
import * as readline from 'readline';
import { resolveWorklogDir } from './worklog-paths.js';
import { theme } from './theme.js';
import {
  DEFAULT_SYNC_FETCH_TIMEOUT_MS,
  DEFAULT_SYNC_MAX_CONCURRENT_PUSHES,
  DEFAULT_SYNC_PUSH_TIMEOUT_MS,
} from './sync-defaults.js';

const CONFIG_DIR = '.worklog';
const CONFIG_FILE = 'config.yaml';
const CONFIG_DEFAULTS_FILE = 'config.defaults.yaml';
const INIT_SEMAPHORE_FILE = 'initialized';

/** Default LLM provider configuration. */
const DEFAULT_LLM_BASE_URL = 'http://192.168.0.199:8000/v1';
const DEFAULT_LLM_MODEL = 'compact';
const DEFAULT_LLM_TIMEOUT_MS = 15000;



/**
 * Get the path to the config directory
 */
export function getConfigDir(): string {
  return resolveWorklogDir();
}

/**
 * Get the path to the config file
 */
export function getConfigPath(): string {
  return path.join(getConfigDir(), CONFIG_FILE);
}

/**
 * Get the path to the config defaults file
 */
export function getConfigDefaultsPath(): string {
  return path.join(getConfigDir(), CONFIG_DEFAULTS_FILE);
}

/**
 * Get the path to the initialization semaphore file
 */
export function getInitSemaphorePath(): string {
  return path.join(getConfigDir(), INIT_SEMAPHORE_FILE);
}

/**
 * Check if config file exists
 */
export function configExists(): boolean {
  return fs.existsSync(getConfigPath());
}

/**
 * Check if the system has been initialized
 */
export function isInitialized(): boolean {
  return fs.existsSync(getInitSemaphorePath());
}

/**
 * Write initialization semaphore file with version information
 */
export function writeInitSemaphore(version: string): void {
  const configDir = getConfigDir();
  
  // Ensure directory exists
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  const initData = {
    version,
    initializedAt: new Date().toISOString()
  };
  
  fs.writeFileSync(getInitSemaphorePath(), JSON.stringify(initData, null, 2), 'utf-8');
}

/**
 * Read initialization information from semaphore file
 */
export function readInitSemaphore(): { version: string; initializedAt: string } | null {
  const semaphorePath = getInitSemaphorePath();
  
  if (!fs.existsSync(semaphorePath)) {
    return null;
  }
  
  try {
    const content = fs.readFileSync(semaphorePath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    console.error('Error reading initialization semaphore:', error);
    return null;
  }
}

/**
 * Per-process config-parse cache infrastructure (WL-0MVWLBZG4003A803).
 *
 * `getDatabase()` calls {@link loadConfigRelaxed} on every CLI invocation and
 * the in-process test harness makes ~1200 such calls per suite run. The config
 * files are almost always unchanged between calls, so the YAML parse is
 * repeated work; the cache below keys on the **content** of the resolved
 * config files plus the `LLM_*` environment snapshot that
 * `resolveLlmConfig()` folds into `config.llm`.
 *
 * Content (not mtime/size) is the key on purpose: two writes within one
 * filesystem timestamp tick can share an mtime and even a size, and a stale
 * config would change command behaviour. Reading two small files is far
 * cheaper than parsing them, and the mtime/size shortcut would risk exactly
 * the stale-read bug a cache must not introduce.
 */
interface ConfigFileContents {
  /** Raw `config.defaults.yaml` content, or null when it is absent/unreadable. */
  defaults: string | null;
  /** Raw `config.yaml` content, or null when it is absent/unreadable. */
  user: string | null;
  /**
   * True when `config.yaml` exists but could not be read. The loaders treat
   * that as a hard failure (return null) exactly as they did before the cache.
   */
  userReadFailed: boolean;
}

interface ConfigCacheEntry extends ConfigFileContents {
  /** Snapshot of the `LLM_*` env vars folded into `config.llm` at parse time. */
  llmEnv: string;
  value: WorklogConfig | null;
}

/** Env vars `resolveLlmConfig()` reads; a change must invalidate the cache. */
const LLM_ENV_KEYS = ['LLM_BASE_URL', 'LLM_MODEL', 'LLM_API_KEY', 'LLM_TIMEOUT_MS'] as const;

let validatedConfigCache: ConfigCacheEntry | null = null;
let relaxedConfigCache: ConfigCacheEntry | null = null;

/**
 * Clear the per-process config cache. Called by in-process config writers and
 * by tests; correctness does not depend on it (the content key detects every
 * change) but it keeps a just-written config from being re-read.
 */
export function resetConfigCache(): void {
  validatedConfigCache = null;
  relaxedConfigCache = null;
}

/** Read `filePath` as UTF-8, or null when absent; log + flag a real read error. */
function readConfigFile(
  filePath: string,
  label: 'defaults' | 'config',
): { content: string | null; failed: boolean } {
  try {
    return { content: fs.readFileSync(filePath, 'utf-8'), failed: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { content: null, failed: false };
    }
    if (label === 'defaults') {
      console.error('Error loading config defaults:', error);
      console.error('Continuing without defaults...');
    } else {
      console.error('Error loading config:', error);
    }
    return { content: null, failed: true };
  }
}

function readConfigFileContents(): ConfigFileContents {
  const defaults = readConfigFile(getConfigDefaultsPath(), 'defaults');
  const user = readConfigFile(getConfigPath(), 'config');
  return { defaults: defaults.content, user: user.content, userReadFailed: user.failed };
}

function llmEnvSnapshot(): string {
  return LLM_ENV_KEYS.map((key) => `${key}=${process.env[key] ?? ''}`).join('\u0000');
}

function cacheEntryMatches(
  entry: ConfigCacheEntry,
  files: ConfigFileContents,
  llmEnv: string,
): boolean {
  return (
    entry.defaults === files.defaults &&
    entry.user === files.user &&
    entry.userReadFailed === files.userReadFailed &&
    entry.llmEnv === llmEnv
  );
}

/**
 * Load configuration from file.
 *
 * The YAML parse is memoised per process (WL-0MVWLBZG4003A803) and the cached
 * object is shared between callers, so treat the returned config as immutable.
 */
export function loadConfig(): WorklogConfig | null {
  const files = readConfigFileContents();
  const llmEnv = llmEnvSnapshot();
  if (validatedConfigCache && cacheEntryMatches(validatedConfigCache, files, llmEnv)) {
    return validatedConfigCache.value;
  }
  const value = parseValidatedConfig(files);
  validatedConfigCache = { ...files, llmEnv, value };
  return value;
}

/** Uncached body of {@link loadConfig}: parse + validate the given contents. */
function parseValidatedConfig(files: ConfigFileContents): WorklogConfig | null {
  let config: WorklogConfig | null = null;

  // First, load defaults if they exist
  if (files.defaults !== null) {
    try {
      config = yaml.load(files.defaults, { schema: yaml.CORE_SCHEMA }) as WorklogConfig;
    } catch (error) {
      console.error('Error loading config defaults:', error);
      console.error('Continuing without defaults...');
    }
  }

  // Then, load user config and merge with defaults
  if (files.userReadFailed) {
    return null;
  }
  if (files.user !== null) {
    try {
      const userConfig = yaml.load(files.user, { schema: yaml.CORE_SCHEMA }) as WorklogConfig;
      
      // Merge user config over defaults
      config = config ? { ...config, ...userConfig } : userConfig;
    } catch (error) {
      console.error('Error loading config:', error);
      return null;
    }
  }
  
  // If no config was loaded at all, return null
  if (!config) {
    return null;
  }
  
  // Validate config structure
  if (!config || typeof config !== 'object') {
    console.error('Invalid config: must be an object');
    return null;
  }
  
  if (!config.projectName || typeof config.projectName !== 'string') {
    console.error('Invalid config: projectName must be a string');
    return null;
  }
  
  if (!config.prefix || typeof config.prefix !== 'string') {
    console.error('Invalid config: prefix must be a string');
    return null;
  }

  // Apply built-in defaults for statuses/stages when not provided by config
  // or config.defaults.yaml (supports projects created before this feature).
  if (!config.statuses) {
    config.statuses = [
      { value: 'open', label: 'Open' },
      { value: 'in-progress', label: 'In Progress' },
      // Status used when additional input is required from the requester
      { value: 'input_needed', label: 'Input Needed' },
      { value: 'blocked', label: 'Blocked' },
      { value: 'completed', label: 'Completed' },
      { value: 'deleted', label: 'Deleted' },
    ];
  }
  if (!config.stages) {
    config.stages = [
      { value: 'idea', label: 'Idea' },
      { value: 'intake_complete', label: 'Intake Complete' },
      { value: 'plan_complete', label: 'Plan Complete' },
      { value: 'in_review', label: 'In Review' },
      { value: 'done', label: 'Done' },
    ];
  }
  if (!config.statusStageCompatibility) {
    config.statusStageCompatibility = {
      'open': ['idea', 'intake_complete', 'plan_complete'],
      'in-progress': ['intake_complete', 'plan_complete'],
      // Allow 'input_needed' in early stages where intake questions are asked
      'input_needed': ['idea', 'intake_complete', 'plan_complete'],
      'blocked': ['idea', 'intake_complete', 'plan_complete'],
      'completed': ['in_review', 'done'],
      'deleted': ['idea', 'intake_complete', 'plan_complete', 'done'],
    };
  }

  // Validate the optional LLM config section before resolving it.
  const llmError = validateLlmConfig(config);
  if (llmError) {
    console.error(llmError);
    return null;
  }

  // Validate the optional interview config section (opt-in LLM question
  // extraction). Absent section → LLM fallback off (no behaviour change).
  const interviewError = validateInterviewConfig(config);
  if (interviewError) {
    console.error(interviewError);
    return null;
  }

  // Validate the optional `cta` (call-to-action) field before it reaches
  // report consumers. Absent field → no behaviour change.
  const ctaError = validateCtaConfig(config);
  if (ctaError) {
    console.error(ctaError);
    return null;
  }

  // Resolve LLM config section (config → env vars → defaults).
  config.llm = resolveLlmConfig(config);

  // Validate syncAllowedAuthors whitelist (AC1): [], string[], null, true allowed; other types rejected.
  const syncAllowedAuthorsError = validateSyncAllowedAuthors(config);
  if (syncAllowedAuthorsError) {
    console.error(syncAllowedAuthorsError);
    return null;
  }

  // Validate syncFetchTimeoutMs (WL-0MXB2H10H006BYTQ): positive finite ms.
  const syncFetchTimeoutError = validateSyncFetchTimeoutMs(config);
  if (syncFetchTimeoutError) {
    console.error(syncFetchTimeoutError);
    return null;
  }

  // Validate syncPushTimeoutMs (WL-0MXI98ZQY000D5VK): positive finite ms.
  const syncPushTimeoutError = validateSyncPushTimeoutMs(config);
  if (syncPushTimeoutError) {
    console.error(syncPushTimeoutError);
    return null;
  }

  // Validate syncMaxConcurrentPushes (WL-0MXIHZX930067DV6): positive integer.
  const syncMaxConcurrentPushesError = validateSyncMaxConcurrentPushes(config);
  if (syncMaxConcurrentPushesError) {
    console.error(syncMaxConcurrentPushesError);
    return null;
  }

  const statusStageError = validateStatusStageConfig(config);
  if (statusStageError) {
    console.error(statusStageError);
    return null;
  }

  return config;
}

function validateSyncAllowedAuthors(config: WorklogConfig): string | null {
  const value = (config as any).syncAllowedAuthors;
  if (value === undefined) return null;
  if (value === null || value === true) return null;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        return 'Invalid config: syncAllowedAuthors must be a list of non-empty email strings, null, or true (got an entry that is not a non-empty string)';
      }
    }
    return null;
  }
  if (value === false) {
    return 'Invalid config: syncAllowedAuthors must be a list of email strings, null, or true (false is not valid; use [] for strict mode)';
  }
  return 'Invalid config: syncAllowedAuthors must be a list of email strings, null, or true';
}

/**
 * Load configuration without enforcing status/stage sections.
 * Useful for CLI paths that only need core fields like prefix.
 *
 * Memoised per process like {@link loadConfig} (WL-0MVWLBZG4003A803): this is
 * the function `getDatabase()` calls on every invocation, so the repeated YAML
 * parse was the hot path. The cached object is shared — treat it as immutable.
 */
export function loadConfigRelaxed(): WorklogConfig | null {
  const files = readConfigFileContents();
  const llmEnv = llmEnvSnapshot();
  if (relaxedConfigCache && cacheEntryMatches(relaxedConfigCache, files, llmEnv)) {
    return relaxedConfigCache.value;
  }
  const value = parseRelaxedConfig(files);
  relaxedConfigCache = { ...files, llmEnv, value };
  return value;
}

/** Uncached body of {@link loadConfigRelaxed}: parse the given contents. */
function parseRelaxedConfig(files: ConfigFileContents): WorklogConfig | null {
  let config: WorklogConfig | null = null;

  // First, load defaults if they exist
  if (files.defaults !== null) {
    try {
      config = yaml.load(files.defaults, { schema: yaml.CORE_SCHEMA }) as WorklogConfig;
    } catch (error) {
      console.error('Error loading config defaults:', error);
      console.error('Continuing without defaults...');
    }
  }

  // Then, load user config and merge with defaults
  if (files.userReadFailed) {
    return null;
  }
  if (files.user !== null) {
    try {
      const userConfig = yaml.load(files.user, { schema: yaml.CORE_SCHEMA }) as WorklogConfig;

      // Merge user config over defaults
      config = config ? { ...config, ...userConfig } : userConfig;
    } catch (error) {
      console.error('Error loading config:', error);
      return null;
    }
  }

  if (!config) {
    return null;
  }

  if (!config || typeof config !== 'object') {
    console.error('Invalid config: must be an object');
    return null;
  }

  if (!config.projectName || typeof config.projectName !== 'string') {
    console.error('Invalid config: projectName must be a string');
    return null;
  }

  if (!config.prefix || typeof config.prefix !== 'string') {
    console.error('Invalid config: prefix must be a string');
    return null;
  }

  // Resolve LLM config section (config → env vars → defaults).
  config.llm = resolveLlmConfig(config);

  return config;
}

/**
 * Validate the optional `llm` config section.
 *
 * Returns an error message string when the section is present but malformed,
 * or `null` when it is absent or valid.
 */
function validateLlmConfig(config: WorklogConfig): string | null {
  const llm = (config as { llm?: unknown }).llm;
  if (llm === undefined || llm === null) return null;
  if (typeof llm !== 'object' || Array.isArray(llm)) {
    return 'Invalid config: llm must be an object mapping to baseUrl, model, apiKey, timeoutMs';
  }

  const section = llm as Record<string, unknown>;

  if (section.baseUrl !== undefined && (typeof section.baseUrl !== 'string' || section.baseUrl.trim() === '')) {
    return 'Invalid config: llm.baseUrl must be a non-empty string';
  }
  if (section.model !== undefined && (typeof section.model !== 'string' || section.model.trim() === '')) {
    return 'Invalid config: llm.model must be a non-empty string';
  }
  if (section.apiKey !== undefined && typeof section.apiKey !== 'string') {
    return 'Invalid config: llm.apiKey must be a string';
  }
  if (section.timeoutMs !== undefined) {
    const timeout = section.timeoutMs;
    if (typeof timeout !== 'number' || !Number.isFinite(timeout) || timeout <= 0) {
      return 'Invalid config: llm.timeoutMs must be a positive finite number';
    }
  }

  return null;
}

/**
 * Validate the optional `interview` config section.
 *
 * Returns an error message string when the section is present but malformed,
 * or `null` when it is absent or valid. A non-object `interview` value or a
 * non-boolean `intelligent` value is rejected; an absent section is valid and
 * leaves LLM-assisted question extraction disabled.
 */
export function validateInterviewConfig(config: WorklogConfig): string | null {
  const interview = (config as { interview?: unknown }).interview;
  if (interview === undefined || interview === null) return null;
  if (typeof interview !== 'object' || Array.isArray(interview)) {
    return 'Invalid config: interview must be an object mapping to intelligent';
  }

  const section = interview as Record<string, unknown>;
  if (
    section.intelligent !== undefined &&
    typeof section.intelligent !== 'boolean'
  ) {
    return 'Invalid config: interview.intelligent must be a boolean';
  }

  return null;
}

/**
 * Validate the optional `cta` (call-to-action) config field.
 *
 * Returns an error message string when `cta` is present but not a string, or
 * `null` when it is absent or valid. A present non-string value (for example a
 * nested mapping produced by an unquoted YAML value) is rejected so a
 * malformed CTA cannot silently reach report consumers. Absent is valid and
 * leaves existing behaviour unchanged.
 */
export function validateCtaConfig(config: WorklogConfig): string | null {
  const cta = (config as { cta?: unknown }).cta;
  if (cta === undefined || cta === null) return null;
  if (typeof cta !== 'string') {
    return 'Invalid config: cta must be a string (quote Markdown values in YAML)';
  }
  return null;
}

/**
 * Whether LLM-assisted question extraction is enabled via the
 * `interview.intelligent: true` config opt-in.
 *
 * This is the config-file equivalent of the `wl interview --llm` flag; the
 * CLI flag takes precedence at the command boundary. Provider settings always
 * come from `llm.*` / {@link resolveLlmConfig}. An absent section (or a
 * non-true value) returns `false`, so existing users see no behaviour change.
 */
export function isIntelligentInterviewEnabled(
  config: WorklogConfig | null | undefined,
): boolean {
  return config?.interview?.intelligent === true;
}

/** Parse a positive finite numeric env var, returning undefined otherwise. */
function parsePositiveNumber(value: string | undefined): number | undefined {
  if (value === undefined || value === '') return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Parse a positive integer env var, returning undefined otherwise.
 *
 * Stricter than {@link parsePositiveNumber}: a count such as
 * `WL_SYNC_MAX_CONCURRENT_PUSHES=1.5` is a typo, not a limit, so it is ignored
 * rather than truncated or rounded.
 */
function parsePositiveInteger(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

function validateStatusStageConfig(config: WorklogConfig): string | null {
  const statuses = config.statuses;
  if (!Array.isArray(statuses) || statuses.length === 0) {
    return 'Invalid config: statuses must be a non-empty array of { value, label } entries';
  }

  const statusValues = new Set<string>();
  for (const entry of statuses) {
    if (!entry || typeof entry !== 'object') {
      return 'Invalid config: statuses must be objects with value and label fields';
    }
    const value = (entry as { value?: unknown }).value;
    const label = (entry as { label?: unknown }).label;
    if (typeof value !== 'string' || value.trim() === '') {
      return 'Invalid config: statuses values must be non-empty strings';
    }
    if (typeof label !== 'string' || label.trim() === '') {
      return 'Invalid config: statuses labels must be non-empty strings';
    }
    statusValues.add(value);
  }

  const stages = config.stages;
  if (!Array.isArray(stages) || stages.length === 0) {
    return 'Invalid config: stages must be a non-empty array of { value, label } entries';
  }

  const stageValues = new Set<string>();
  for (const entry of stages) {
    if (!entry || typeof entry !== 'object') {
      return 'Invalid config: stages must be objects with value and label fields';
    }
    const value = (entry as { value?: unknown }).value;
    const label = (entry as { label?: unknown }).label;
    if (typeof value !== 'string') {
      return 'Invalid config: stages values must be strings (empty string allowed)';
    }
    if (typeof label !== 'string' || label.trim() === '') {
      return 'Invalid config: stages labels must be non-empty strings';
    }
    stageValues.add(value);
  }

  const compatibility = config.statusStageCompatibility;
  if (!compatibility || typeof compatibility !== 'object' || Array.isArray(compatibility)) {
    return 'Invalid config: statusStageCompatibility must be an object mapping status to allowed stages';
  }

  const compatibilityEntries = Object.entries(compatibility);
  if (compatibilityEntries.length === 0) {
    return 'Invalid config: statusStageCompatibility must not be empty';
  }

  for (const status of statusValues) {
    if (!(status in compatibility)) {
      return `Invalid config: statusStageCompatibility missing entry for status "${status}"`;
    }
  }

  for (const [status, allowedStages] of compatibilityEntries) {
    if (!Array.isArray(allowedStages) || allowedStages.length === 0) {
      return `Invalid config: statusStageCompatibility for status "${status}" must be a non-empty array`; 
    }
    for (const stage of allowedStages) {
      if (typeof stage !== 'string') {
        return `Invalid config: statusStageCompatibility for status "${status}" must contain stage strings`;
      }
      if (!stageValues.has(stage)) {
        return `Invalid config: statusStageCompatibility for status "${status}" references unknown stage "${stage}"`;
      }
    }
  }

  return null;
}

/**
 * Resolve LLM provider configuration.
 *
 * Priority: (1) config file `llm.*`, (2) environment variables,
 * (3) built-in defaults — mirroring the `embedding.*` precedence where
 * config values win over environment variables, which win over defaults.
 *
 * Environment variable overrides:
 *   - LLM_BASE_URL
 *   - LLM_MODEL
 *   - LLM_API_KEY
 *   - LLM_TIMEOUT_MS
 *
 * The built-in default base URL is the local LLM proxy's OpenAI-compatible
 * endpoint (`http://192.168.0.199:8000/v1` — the herdr
 * `DEFAULT_DOWNTIME_PROXY_URL` host plus the `/v1` API prefix), the default
 * model is `compact`, and the default timeout is 15000 ms.
 *
 * If neither the config section nor any LLM_* env var is set, returns
 * `undefined` so downstream callers can detect "not configured" and apply
 * their own defaults (e.g. the ChatClient's `available` flag). This mirrors
 * the optional `embedding` section.
 */
export function resolveLlmConfig(config: WorklogConfig): LlmConfig | undefined {
  const configLlm = config.llm;

  const baseUrl = configLlm?.baseUrl ?? process.env.LLM_BASE_URL ?? DEFAULT_LLM_BASE_URL;
  const model = configLlm?.model ?? process.env.LLM_MODEL ?? DEFAULT_LLM_MODEL;
  const apiKey = configLlm?.apiKey ?? process.env.LLM_API_KEY ?? '';
  const timeoutMs =
    configLlm?.timeoutMs ??
    parsePositiveNumber(process.env.LLM_TIMEOUT_MS) ??
    DEFAULT_LLM_TIMEOUT_MS;

  const hasExplicitConfig = configLlm !== undefined && configLlm !== null;
  const hasEnvVars =
    process.env.LLM_BASE_URL !== undefined ||
    process.env.LLM_MODEL !== undefined ||
    process.env.LLM_API_KEY !== undefined ||
    process.env.LLM_TIMEOUT_MS !== undefined;

  if (!hasExplicitConfig && !hasEnvVars) {
    // No explicit configuration at all — return undefined so callers can
    // detect "not configured" (e.g. the ChatClient's `available` flag).
    return undefined;
  }

  return { baseUrl, model, apiKey, timeoutMs };
}

/**
 * Resolve the per-project call-to-action (CTA).
 *
 * Returns the configured `cta` Markdown string, or `null` when it is absent or
 * blank so report consumers can skip rendering without a behaviour change.
 * Mirrors the resolver style of {@link resolveLlmConfig}; accepts a possibly
 * `null`/`undefined` config so callers that tolerate a missing config can read
 * the CTA directly. The `cta` value is read defensively (runtime type guard)
 * because config objects may come from unvalidated sources such as
 * `loadConfigRelaxed()`.
 */
export function resolveProjectCta(
  config: WorklogConfig | null | undefined,
): string | null {
  const cta = (config as { cta?: unknown } | null | undefined)?.cta;
  if (typeof cta !== 'string' || cta.trim() === '') return null;
  return cta;
}

/**
 * Validate the optional `syncFetchTimeoutMs` config value.
 *
 * Returns an error message when the value is present but not a positive finite
 * number (milliseconds), or `null` when it is absent or valid. Guards the
 * `/bin/sh`-visible fetch bound against `0`, negatives, `NaN` and strings.
 */
export function validateSyncFetchTimeoutMs(config: WorklogConfig): string | null {
  const value = (config as { syncFetchTimeoutMs?: unknown }).syncFetchTimeoutMs;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 'Invalid config: syncFetchTimeoutMs must be a positive finite number of milliseconds';
  }
  return null;
}

/**
 * Resolve the wall-clock bound for a worklog ref fetch, in milliseconds.
 *
 * Priority mirrors {@link resolveLlmConfig}: (1) the validated
 * `syncFetchTimeoutMs` config field, (2) the `WL_SYNC_FETCH_TIMEOUT_MS`
 * environment variable, (3) the built-in default
 * {@link DEFAULT_SYNC_FETCH_TIMEOUT_MS} (5 minutes). Invalid env values
 * (non-numeric, zero, negative) are ignored so a typo cannot disable the
 * bound. The config value is re-checked defensively because callers may pass
 * a config from `loadConfigRelaxed()`, which skips validation.
 */
export function resolveSyncFetchTimeoutMs(config?: WorklogConfig | null): number {
  const fromConfig = config?.syncFetchTimeoutMs;
  if (typeof fromConfig === 'number' && Number.isFinite(fromConfig) && fromConfig > 0) {
    return fromConfig;
  }
  const fromEnv = parsePositiveNumber(process.env.WL_SYNC_FETCH_TIMEOUT_MS);
  if (fromEnv !== undefined) return fromEnv;
  return DEFAULT_SYNC_FETCH_TIMEOUT_MS;
}

/**
 * Validate the optional `syncPushTimeoutMs` config value.
 *
 * Returns an error message when the value is present but not a positive finite
 * number (milliseconds), or `null` when it is absent or valid. Mirrors
 * {@link validateSyncFetchTimeoutMs} so the push bound can never be disabled
 * with `0`, a negative number, `NaN` or a string.
 */
export function validateSyncPushTimeoutMs(config: WorklogConfig): string | null {
  const value = (config as { syncPushTimeoutMs?: unknown }).syncPushTimeoutMs;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    return 'Invalid config: syncPushTimeoutMs must be a positive finite number of milliseconds';
  }
  return null;
}

/**
 * Resolve the wall-clock bound for a worklog ref push, in milliseconds.
 *
 * Priority: (1) the validated `syncPushTimeoutMs` config field, (2) the
 * `WL_SYNC_PUSH_TIMEOUT_MS` environment variable, (3) the built-in default
 * {@link DEFAULT_SYNC_PUSH_TIMEOUT_MS} (20 minutes). Invalid env values
 * (non-numeric, zero, negative) are ignored so a typo cannot disable the
 * bound. The config value is re-checked defensively because callers may pass
 * a config from `loadConfigRelaxed()`, which skips validation.
 */
export function resolveSyncPushTimeoutMs(config?: WorklogConfig | null): number {
  const fromConfig = (config as { syncPushTimeoutMs?: unknown } | null | undefined)
    ?.syncPushTimeoutMs;
  if (typeof fromConfig === 'number' && Number.isFinite(fromConfig) && fromConfig > 0) {
    return fromConfig;
  }
  const fromEnv = parsePositiveNumber(process.env.WL_SYNC_PUSH_TIMEOUT_MS);
  if (fromEnv !== undefined) return fromEnv;
  return DEFAULT_SYNC_PUSH_TIMEOUT_MS;
}

/**
 * Validate the optional `syncMaxConcurrentPushes` config value.
 *
 * Returns an error message when the value is present but not a positive
 * integer, or `null` when it is absent or valid. A concurrency limit of `0`,
 * a negative number, a fraction, `NaN` or a string must never be silently
 * accepted: `0` would read as "no push ever" and a fraction as "unbounded"
 * fan-out, which is exactly the 2026-12-10 RCA failure mode.
 */
export function validateSyncMaxConcurrentPushes(config: WorklogConfig): string | null {
  const value = (config as { syncMaxConcurrentPushes?: unknown }).syncMaxConcurrentPushes;
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    return 'Invalid config: syncMaxConcurrentPushes must be a positive integer (1 or greater) — the number of pushes allowed to one remote host at a time';
  }
  return null;
}

/**
 * Resolve the maximum number of concurrent sync pushes to one remote host.
 *
 * Priority mirrors {@link resolveSyncFetchTimeoutMs}: (1) the validated
 * `syncMaxConcurrentPushes` config field, (2) the
 * `WL_SYNC_MAX_CONCURRENT_PUSHES` environment variable, (3) the built-in
 * default {@link DEFAULT_SYNC_MAX_CONCURRENT_PUSHES} (1). Invalid env values
 * (non-numeric, zero, negative, fractional) are ignored so a typo cannot
 * disable the limit. The config value is re-checked defensively because
 * callers may pass a config from `loadConfigRelaxed()`, which skips
 * validation. This resolver is the single source of the limit — the push
 * semaphore must not read the config field or env var itself.
 */
export function resolveSyncMaxConcurrentPushes(config?: WorklogConfig | null): number {
  const fromConfig = (config as { syncMaxConcurrentPushes?: unknown } | null | undefined)
    ?.syncMaxConcurrentPushes;
  if (typeof fromConfig === 'number' && Number.isInteger(fromConfig) && fromConfig > 0) {
    return fromConfig;
  }
  const fromEnv = parsePositiveInteger(process.env.WL_SYNC_MAX_CONCURRENT_PUSHES);
  if (fromEnv !== undefined) return fromEnv;
  return DEFAULT_SYNC_MAX_CONCURRENT_PUSHES;
}

/**
 * Save configuration to file
 */
export function saveConfig(config: WorklogConfig): void {
  const configDir = getConfigDir();
  
  // Ensure directory exists
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }

  const content = yaml.dump(config);
  fs.writeFileSync(getConfigPath(), content, 'utf-8');
  // In-process writers invalidate the parse cache so the next read reflects the
  // write immediately (the content key would also catch it).
  resetConfigCache();
}

/** One recorded `prefix → project` mapping (`projects:` in config.yaml). */
export interface RecordedProjectMapping {
  /** Absolute path of the project checkout. */
  path?: string;
  /** Git URL the project was cloned from. */
  gitUrl?: string;
}

/**
 * Read `.worklog/config.yaml` as a plain object, without validation, defaults
 * or section resolution.
 *
 * Write-through updates (`wl project add`) must preserve every key the
 * operator already has, so they cannot round-trip through {@link loadConfig}
 * (which fills defaults and rejects partially configured stores).
 *
 * @throws when the file exists but is not a readable YAML mapping — callers
 *   must not overwrite an unparsable config with a partial one.
 */
function readRawConfigObject(): Record<string, unknown> {
  const configPath = getConfigPath();
  if (!fs.existsSync(configPath)) return {};

  const raw = fs.readFileSync(configPath, 'utf-8');
  const parsed = yaml.load(raw, { schema: yaml.CORE_SCHEMA });
  if (parsed === undefined || parsed === null) return {};
  if (typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`${configPath} does not contain a YAML mapping`);
  }
  return { ...(parsed as Record<string, unknown>) };
}

/** The recorded prefix → project mappings in `.worklog/config.yaml`. */
export function readProjectMappings(): Record<string, RecordedProjectMapping> {
  let config: Record<string, unknown>;
  try {
    config = readRawConfigObject();
  } catch {
    return {};
  }
  const projects = config.projects;
  if (!projects || typeof projects !== 'object' || Array.isArray(projects)) return {};
  return { ...(projects as Record<string, RecordedProjectMapping>) };
}

/**
 * Record (or refresh) one `prefix → project` mapping in
 * `.worklog/config.yaml`, preserving every other key.
 *
 * The prefix is normalised to upper case, matching discovery. Recording the
 * same mapping twice is idempotent.
 */
export function recordProjectMapping(
  prefix: string,
  mapping: RecordedProjectMapping,
): void {
  const config = readRawConfigObject();
  const existing = config.projects;
  const projects =
    existing && typeof existing === 'object' && !Array.isArray(existing)
      ? { ...(existing as Record<string, unknown>) }
      : {};

  projects[prefix.trim().toUpperCase()] = { ...mapping };
  config.projects = projects;

  const configDir = getConfigDir();
  if (!fs.existsSync(configDir)) {
    fs.mkdirSync(configDir, { recursive: true });
  }
  fs.writeFileSync(getConfigPath(), yaml.dump(config), 'utf-8');
  resetConfigCache();
}

/**
 * Get the default prefix (WI if no config exists)
 */
export function getDefaultPrefix(): string {
  const config = loadConfig();
  return config?.prefix || 'WI';
}

/**
 * Prompt user for input
 */
function prompt(question: string): Promise<string> {
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
  });

  return new Promise((resolve) => {
    rl.question(question, (answer) => {
      rl.close();
      resolve(answer.trim());
    });
  });
}

function printHeading(title: string): void {
  console.log(theme.text.heading(`## ${title}`));
  console.log();
}

export type InitConfigOptions = {
  projectName?: string;
  prefix?: string;
  autoSync?: boolean;
};

/**
 * Interactive initialization of config
 */
export async function initConfig(existingConfig?: WorklogConfig | null, options?: InitConfigOptions): Promise<WorklogConfig> {
  if (existingConfig) {
    printHeading('Current Configuration');
    console.log(`  Project: ${existingConfig.projectName}`);
    console.log(`  Prefix: ${existingConfig.prefix}`);
    console.log(`  Auto-sync: ${existingConfig.autoSync ? 'enabled' : 'disabled'}\n`);
    if (existingConfig.syncRemote || existingConfig.syncBranch) {
      console.log(`  Sync remote: ${existingConfig.syncRemote || '(default)'}`);
      console.log(`  Sync branch: ${existingConfig.syncBranch || '(default)'}`);
    }
    if (existingConfig.githubRepo || existingConfig.githubLabelPrefix || existingConfig.githubImportCreateNew !== undefined) {
      console.log(`  GitHub repo: ${existingConfig.githubRepo || '(not set)'}`);
      console.log(`  GitHub label prefix: ${existingConfig.githubLabelPrefix || '(default)'}`);
      console.log(`  GitHub import create: ${existingConfig.githubImportCreateNew !== false ? 'enabled' : 'disabled'}`);
    }

    const hasExplicitOptions = Boolean(
      options?.projectName !== undefined ||
      options?.prefix !== undefined ||
      options?.autoSync !== undefined
    );

    if (!hasExplicitOptions) {
      const shouldChange = await prompt('Do you want to change these settings? (y/N): ');
      
      if (shouldChange.toLowerCase() !== 'y' && shouldChange.toLowerCase() !== 'yes') {
        console.log(theme.text.muted('\nKeeping existing configuration.'));
        return existingConfig;
      }
    }

    printHeading('Update Configuration');
    console.log('\nEnter new values (press Enter to keep current value):\n');

  } else {
    printHeading('Initialize Configuration');
  }

  const projectNamePrompt = existingConfig
    ? `Project name (${existingConfig.projectName}): `
    : 'Project name: ';

  // Ensure a non-empty project name is provided. If an existing config
  // is present the user may press Enter to keep it. Otherwise keep prompting
  // until a non-empty value is entered.
  let projectName: string | undefined = options?.projectName || existingConfig?.projectName;
  if (options?.projectName !== undefined && (!projectName || projectName.trim() === '')) {
    throw new Error('Project name is required. Please enter a non-empty project name.');
  }
  while (!projectName || projectName.trim() === '') {
    const projectNameInput = await prompt(projectNamePrompt);
    projectName = projectNameInput || existingConfig?.projectName;
    if (!projectName || projectName.trim() === '') {
      console.log('Project name is required. Please enter a non-empty project name.');
    }
  }
  projectName = projectName.trim();

  const prefixPrompt = existingConfig
    ? `Issue ID prefix (${existingConfig.prefix}): `
    : 'Issue ID prefix (e.g., WI, PROJ, TASK): ';

  // Ensure a non-empty prefix is provided. Allow pressing Enter to keep
  // an existing value; otherwise require a valid non-empty value.
  let prefix: string | undefined = options?.prefix || existingConfig?.prefix;
  if (options?.prefix !== undefined && (!prefix || prefix.trim() === '')) {
    throw new Error('Issue ID prefix is required. Please enter a non-empty prefix.');
  }
  while (!prefix || prefix.trim() === '') {
    const prefixInput = await prompt(prefixPrompt);
    prefix = prefixInput || existingConfig?.prefix;
    if (!prefix || prefix.trim() === '') {
      console.log('Issue ID prefix is required. Please enter a non-empty prefix.');
    }
  }
  prefix = prefix.trim();

  const currentAutoSync = existingConfig?.autoSync === true ? 'Y' : 'n';
  const autoSyncPrompt = existingConfig
    ? `Auto-sync data to git after changes? (y/N) [${currentAutoSync}]: `
    : 'Auto-sync data to git after changes? (y/N) [n]: ';
  let autoSync = false;
  if (options?.autoSync !== undefined) {
    autoSync = options.autoSync;
  } else {
    const autoSyncInput = await prompt(autoSyncPrompt);
    if (autoSyncInput.trim() === '') {
      autoSync = existingConfig?.autoSync === true;
    } else {
      autoSync = autoSyncInput.toLowerCase() === 'y' || autoSyncInput.toLowerCase() === 'yes';
    }
  }

  if (!projectName || !prefix) {
    // Defensive check - loops above should prevent this from ever firing
    throw new Error('Project name and prefix are required');
  }

  // Validate prefix (alphanumeric only)
  if (!/^[A-Z0-9]+$/i.test(prefix)) {
    throw new Error('Prefix must contain only alphanumeric characters');
  }

  const config: WorklogConfig = {
    projectName,
    prefix: prefix.toUpperCase(),
    autoSync,
  };

  if (existingConfig?.syncRemote) {
    config.syncRemote = existingConfig.syncRemote;
  }
  if (existingConfig?.syncBranch) {
    config.syncBranch = existingConfig.syncBranch;
  }
  if (existingConfig?.githubRepo) {
    config.githubRepo = existingConfig.githubRepo;
  }
  if (existingConfig?.githubLabelPrefix) {
    config.githubLabelPrefix = existingConfig.githubLabelPrefix;
  }
  if (existingConfig?.githubImportCreateNew !== undefined) {
    config.githubImportCreateNew = existingConfig.githubImportCreateNew;
  }

  saveConfig(config);
  printHeading('Saved Configuration');
  console.log(`\nSaved to: ${getConfigPath()}`);
  console.log(`Project:  ${config.projectName}`);
  console.log(`Prefix:   ${config.prefix}`);
  console.log(`Sync:     ${config.autoSync ? 'enabled' : 'disabled'}`);

  return config;
}
