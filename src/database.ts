/**
 * Persistent database for work items with SQLite backend
 *
 * Thin re-export wrapper for the canonical WorklogDatabase class from
 * @worklog/shared. This module wires in CLI-specific services (JSONL,
 * sync, file-lock, search metrics, runtime, semantic search) so that
 * existing CLI code continues to work identically.
 */

import {
  WorklogDatabase as SharedWorklogDatabase,
  type WorklogDatabaseServices,
  type WorklogDatabaseOptions,
  type GitTarget,
  type JsonlImportResult,
} from '@worklog/shared';
import { importFromJsonl, importFromJsonlContent, exportToJsonlAsync, getDefaultDataPath } from './jsonl.js';
import { mergeWorkItems, mergeComments, mergeAuditResults, getRemoteDataFileContent } from './sync.js';
import { mergeAcceptanceCriteria } from './sync/merge-collateral.js';
import { withFileLock, getLockPathForJsonl } from './file-lock.js';
import { invalidateCacheForWrite } from './read-cache-cli.js';
import * as searchMetrics from './search-metrics.js';
import { normalizeStatusValue } from './status-stage-rules.js';
import { getRuntime } from './lib/runtime.js';
import {
  EmbeddingStore,
  getDefaultEmbedder,
  createSearch,
  getEmbeddingStorePath,
  WorklogSearch,
} from './lib/search.js';
import { resolveForeignItem } from './cross-repo/foreign-store.js';

// ── Build default CLI services ─────────────────────────────────────────

function createDefaultServices(): WorklogDatabaseServices {
  return {
    jsonl: {
      importFromJsonl,
      importFromJsonlContent,
      exportToJsonlAsync,
      getDefaultDataPath,
    },
    sync: {
      mergeWorkItems,
      mergeComments,
      mergeAuditResults,
      mergeAcceptanceCriteria,
      getRemoteDataFileContent,
    },
    fileLock: {
      withFileLock,
      getLockPathForJsonl,
    },
    searchMetrics: {
      increment: (key: string) => searchMetrics.increment(key),
    },
    runtime: {
      getRuntime,
    },
    search: {
      getDefaultEmbedder,
      getEmbeddingStorePath,
      EmbeddingStore,
      createSearch,
      WorklogSearch,
    },
    // Cross-project dependency gating (parent WL-0MVWABT2Z001XMSD): the
    // shared blocker queries resolve a foreign target from its own store
    // through this injected read-only resolver.
    foreign: {
      resolve: (id: string) => resolveForeignItem(id),
    },
    // Bump the CLI read-cache state counter on database-layer writes
    // (WL-0MWXJGXSM009QA25), so `wl show --json` never serves a stale cached
    // payload from before an acceptance-criterion write.
    invalidateReadCache: () => invalidateCacheForWrite(),
  };
}

// ── Re-export types used by other modules ──────────────────────────────

export type { WorklogDatabaseServices, GitTarget, JsonlImportResult };

// ── CLI-specific subclass ──────────────────────────────────────────────

/**
 * CLI-configured WorklogDatabase that automatically wires in all
 * CLI-specific services (JSONL, sync, file-lock, search metrics, etc.).
 *
 * Backward-compatible constructor signature — existing callers like
 * `new WorklogDatabase(prefix, dbPath, jsonlPath, silent, autoSync, syncProvider)`
 * continue to work identically; the trailing `options` argument forwards
 * `readOnly` (and any future open option) to the shared class.
 */
export class WorklogDatabase extends SharedWorklogDatabase {
  constructor(
    prefix: string = 'WI',
    dbPath?: string,
    jsonlPath?: string,
    silent: boolean = false,
    autoSync: boolean = false,
    syncProvider?: () => Promise<void>,
    options: WorklogDatabaseOptions = {},
  ) {
    const services = createDefaultServices();
    super(prefix, dbPath, jsonlPath, silent, autoSync, syncProvider, services, options);
  }
}
