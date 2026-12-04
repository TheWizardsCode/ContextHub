/**
 * packages/herdr/src/dispatcher-anchor.herdr-cli.ts — `herdr` CLI subprocess
 * helpers and the production dispatcher-anchor deps factory.
 *
 * Single responsibility: run the `herdr` binary and read a pane's process
 * environment — `listMachinePanes`, `getPaneProcessInfo`, `readProcEnvironFile`,
 * `listTabsInWorkspace`, `listPanesInWorkspace`, `createTabInWorkspace` — and
 * build the production deps object over them
 * (`createDispatcherAnchorDeps`).
 *
 * Moved verbatim out of `dispatcher-anchor.ts` (parent WL-0MVGKHCP9005SJPZ;
 * child WL-0MW0JHALU00928SX). The herdr spawn plumbing now delegates to the
 * shared `cli-spawn.ts` primitive (WL-0MWHWHB3X004H9VG AC1): every spawn goes
 * through `spawnCliStdout` over the shared injectable exec seam
 * (`fetcher.args.ts::getExecFileAsync`). No behaviour change: the same
 * commands, the same stdout-shape normalisation (the former module-local
 * `execFileStdout` contract lives in `cli-spawn.ts::spawnCliStdout` now) and
 * the same fail-closed `null` semantics.
 *
 * Layering: imports the output parsers from
 * `dispatcher-anchor.cli-parsers.js` and types from
 * `dispatcher-anchor.contract.js`; `resolveHerdrBin` still comes from
 * `./herdr-bin.js`; the spawn seam comes from `./fetcher.args.js` and
 * `./cli-spawn.js`. It never imports the `dispatcher-anchor.js` barrel, so the
 * barrel can re-export these symbols without creating a cycle.
 */

import * as fs from 'node:fs';
import * as net from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import { resolveHerdrBin } from './herdr-bin.js';
import { getExecFileAsync } from './fetcher.args.js';
import { spawnCliStdout } from './cli-spawn.js';
import type {
  DispatcherAnchorDeps,
  DispatcherTabInfo,
  DispatcherPaneInfo,
  MachinePaneInfo,
  PaneProcessInfo,
  ItemTabAnchor,
} from './dispatcher-anchor.contract.js';
import {
  parseTabListOutput,
  parseTabCreateOutput,
  parsePaneListOutput,
  parseMachinePaneListOutput,
  parsePaneProcessInfoOutput,
} from './dispatcher-anchor.cli-parsers.js';

// ── herdr CLI helpers and production deps factory ────────────────────

/** Build real deps exec'd against the herdr CLI (used in production). */
export function createDispatcherAnchorDeps(
  cwd: string,
  herdrBin: string = resolveHerdrBin(),
): DispatcherAnchorDeps {
  return {
    async createWorkspace(label: string) {
      const out = await spawnCliStdout(
        getExecFileAsync(),
        [herdrBin],
        ['workspace', 'create', '--label', label, '--no-focus'],
        { cwd, maxBuffer: 1024 * 1024 },
      );
      const start = out.indexOf('{');
      const payload = start >= 0 ? JSON.parse(out.slice(start)) as Record<string, unknown> : ({} as Record<string, unknown>);
      const res = (payload.result ?? payload) as Record<string, unknown>;
      const ws = res.workspace as Record<string, unknown> | undefined;
      const rootPane = res.root_pane as Record<string, unknown> | undefined;
      // herdr 0.7.5 shape: { result: { workspace: {workspace_id}, root_pane: {pane_id} } }
      // alt key forms: workspace_id / workspaceId / id
      const workspaceId = (ws?.workspace_id ?? ws?.workspaceId ?? ws?.id ?? res.workspace_id ?? '') as string;
      const paneId = (rootPane?.pane_id ?? rootPane?.paneId ?? rootPane?.id ?? res.pane_id ?? res.paneId ?? '') as string;
      if (typeof workspaceId !== 'string' || !workspaceId || typeof paneId !== 'string' || !paneId) {
        throw new Error(`Cannot parse workspace create output: ${out.slice(0, 400)}`);
      }
      return { workspaceId, paneId };
    },
    async movePaneToNewTab(paneId: string, label: string) {
      try {
        await spawnCliStdout(
          getExecFileAsync(),
          [herdrBin],
          ['pane', 'move', paneId, '--new-tab', '--tab-label', label, '--no-focus'],
          { cwd, maxBuffer: 1024 * 1024 },
        );
        return true;
      } catch (err) {
        process.stderr.write(
          `[worklog-plugin] Dispatcher root-pane adoption failed (pane ${paneId}, label ${label}): ${
            err instanceof Error ? err.message : String(err)
          }\n`,
        );
        return false;
      }
    },
    async isPaneAlive(paneId: string) {
      try {
        await spawnCliStdout(
          getExecFileAsync(),
          [herdrBin],
          ['pane', 'get', paneId],
          { cwd, maxBuffer: 1024 * 1024 },
        );
        return true;
      } catch {
        return false;
      }
    },
    listTabs: (workspaceId: string) => listTabsInWorkspace(cwd, workspaceId, herdrBin),
    createTab: (workspaceId: string, label: string) =>
      createTabInWorkspace(cwd, workspaceId, label, herdrBin),
    // The socket API `tab.move` keys on the globally-unique tab id, so the
    // workspace id is not needed here (kept in the dep signature so every call
    // site is uniform).
    moveTab: (_workspaceId: string, tabId: string, insertIndex: number) =>
      moveTabInWorkspace(tabId, insertIndex),
    listPanes: (workspaceId: string) => listPanesInWorkspace(cwd, workspaceId, herdrBin),
    listMachinePanes: () => listMachinePanes(cwd, herdrBin),
    getPaneProcessInfo: (paneId: string) => getPaneProcessInfo(cwd, paneId, herdrBin),
    readProcEnviron: async (shellPid: string) => readProcEnvironFile(shellPid),
    probeWorkspace: (workspaceId: string) => probeWorkspace(cwd, workspaceId, herdrBin),
    listWorkspaces: () => readWorkspaceList(cwd, herdrBin, 'adoption scan'),
  };
}

// ── herdr CLI output parsers ────────────────────────────────────────────
//
// Moved verbatim to `dispatcher-anchor.cli-parsers.ts`
// (WL-0MW0JH9QP00131ZJ), a pure leaf module that imports only the result
// types from `dispatcher-anchor.contract.js`. Re-exported here unchanged so
// every consumer of `./dispatcher-anchor.js` (including `hydrator.ts`) keeps
// compiling with no import edits.

export {
  parseTabListOutput,
  parseTabCreateOutput,
  parsePaneListOutput,
  parseMachinePaneListOutput,
  parsePaneProcessInfoOutput,
  parseProcEnviron,
} from './dispatcher-anchor.cli-parsers.js';

/** List machine-wide panes via `herdr pane list` (null on CLI/parse failure). */
export async function listMachinePanes(
  cwd: string,
  herdrBin: string = resolveHerdrBin(),
): Promise<MachinePaneInfo[] | null> {
  let out: string;
  try {
    out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['pane', 'list'],
      { cwd, maxBuffer: 4 * 1024 * 1024 },
    );
  } catch {
    return null;
  }
  const parsed = parseMachinePaneListOutput(out);
  if (parsed === null) {
    process.stderr.write(
      `[worklog-plugin] herdr pane list unparseable output: ${out.slice(0, 400)}\n`,
    );
  }
  return parsed;
}

/**
 * Resolve a pane's shell pid via `herdr pane process-info --pane <id>`.
 * Returns `null` on CLI error / unparseable output (caller fails closed).
 */
export async function getPaneProcessInfo(
  cwd: string,
  paneId: string,
  herdrBin: string = resolveHerdrBin(),
): Promise<PaneProcessInfo | null> {
  let out: string;
  try {
    out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['pane', 'process-info', '--pane', paneId],
      { cwd, maxBuffer: 1024 * 1024 },
    );
  } catch {
    return null;
  }
  const parsed = parsePaneProcessInfoOutput(out);
  if (parsed === null) {
    process.stderr.write(
      `[worklog-plugin] herdr pane process-info unparseable output: ${out.slice(0, 400)}\n`,
    );
  }
  return parsed;
}

/**
 * Read `/proc/<shellPid>/environ` (null on a missing/unreadable file — e.g.
 * non-Linux hosts or a dead process). Linux-only, matching the mechanism
 * already used by `packages/herdr/scripts/open.sh`.
 */
export function readProcEnvironFile(shellPid: string): string | null {
  try {
    return fs.readFileSync(`/proc/${shellPid}/environ`, 'utf-8');
  } catch {
    return null;
  }
}

/**
 * List the tabs of one workspace via `herdr tab list --workspace <id>`.
 * Returns `null` on CLI error or unparseable output (caller fails closed).
 */
export async function listTabsInWorkspace(
  cwd: string,
  workspaceId: string,
  herdrBin: string = resolveHerdrBin(),
): Promise<DispatcherTabInfo[] | null> {
  try {
    const out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['tab', 'list', '--workspace', workspaceId],
      { cwd, maxBuffer: 1024 * 1024 },
    );
    return parseTabListOutput(out);
  } catch {
    return null;
  }
}

/**
 * Parse `herdr workspace list` JSON into the workspace id + label entries it
 * reports (WL-0MWHD0V41007ESWR: the label lets the recovery path adopt an
 * existing dormant `Dispatcher` workspace instead of provisioning another).
 *
 * Tolerates log lines before the JSON envelope, the
 * `{ result: { workspaces: [...] } }` envelope and the bare-array shape,
 * plus the `workspace_id` / `workspaceId` / `id` key variants and the
 * `label` / `title` / `name` label variants. Returns `null` when no workspace
 * array can be found (unparseable/empty output) so the caller fails closed —
 * never treat an unreadable list as "missing", which would reprovision a live
 * workspace.
 */
function parseWorkspaceListOutput(
  raw: string,
): Array<{ workspaceId: string; label: string }> | null {
  const start = raw.indexOf('{');
  if (start < 0) return null;
  let payload: unknown;
  try {
    payload = JSON.parse(raw.slice(start));
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== 'object') return null;
  const obj = payload as Record<string, unknown>;
  const result =
    obj.result !== null && typeof obj.result === 'object'
      ? (obj.result as Record<string, unknown>)
      : obj;
  const workspaces = Array.isArray(result.workspaces)
    ? result.workspaces
    : Array.isArray(obj.workspaces)
      ? obj.workspaces
      : null;
  if (workspaces === null) return null;

  const entries: Array<{ workspaceId: string; label: string }> = [];
  for (const entry of workspaces) {
    if (entry === null || typeof entry !== 'object') continue;
    const rec = entry as Record<string, unknown>;
    const id = rec.workspace_id ?? rec.workspaceId ?? rec.id;
    if (typeof id !== 'string' || id === '') continue;
    const rawLabel = rec.label ?? rec.title ?? rec.name;
    entries.push({ workspaceId: id, label: typeof rawLabel === 'string' ? rawLabel : '' });
  }
  return entries;
}

/**
 * Read the machine's herdr workspaces (id + label) with exactly ONE
 * `herdr workspace list` spawn. Returns `null` (and logs) on any CLI error or
 * unparseable output so every caller fails closed.
 *
 * Shared by the persisted-workspace probe (`probeWorkspace`, a single-id
 * membership read, WL-0MWHCUPGQ001FASL) and the dormant-workspace adoption
 * scan (`listWorkspaces`, WL-0MWHD0V41007ESWR) so the family keeps one
 * workspace-list parse and one spawn contract.
 */
async function readWorkspaceList(
  cwd: string,
  herdrBin: string,
  context: string,
): Promise<Array<{ workspaceId: string; label: string }> | null> {
  let out: string;
  try {
    out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['workspace', 'list'],
      { cwd, maxBuffer: 1024 * 1024 },
    );
  } catch (err) {
    process.stderr.write(
      `[worklog-plugin] herdr workspace list failed (${context}): ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
    return null;
  }
  const entries = parseWorkspaceListOutput(out);
  if (entries === null) {
    process.stderr.write(
      `[worklog-plugin] herdr workspace list unparseable output (${context}): ${out.slice(0, 400)}\n`,
    );
    return null;
  }
  return entries;
}

/**
 * Classify a persisted workspace id with exactly ONE `herdr workspace list`
 * read (WL-0MWHCUPGQ001FASL).
 *
 * Returns `alive` when the id is present in the list, `missing` only when
 * the list was read and parsed successfully and the id is absent, and
 * `unreadable` on any CLI error or unparseable/empty output — so "a vanished
 * workspace is recoverable" stays strictly separate from "an unreadable
 * herdr must still fail closed" (parent WL-0MWH50EN4007C6YH). Never issues
 * a `wl` invocation and never throws.
 */
async function probeWorkspace(
  cwd: string,
  workspaceId: string,
  herdrBin: string,
): Promise<'alive' | 'missing' | 'unreadable'> {
  const entries = await readWorkspaceList(cwd, herdrBin, `probing ${workspaceId}`);
  if (entries === null) return 'unreadable';
  return entries.some((entry) => entry.workspaceId === workspaceId) ? 'alive' : 'missing';
}

/**
 * List the panes of one workspace via `herdr pane list --workspace <id>`.
 * Returns `null` on CLI error or unparseable output (caller fails closed).
 */
export async function listPanesInWorkspace(
  cwd: string,
  workspaceId: string,
  herdrBin: string = resolveHerdrBin(),
): Promise<DispatcherPaneInfo[] | null> {
  try {
    const out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['pane', 'list', '--workspace', workspaceId],
      { cwd, maxBuffer: 1024 * 1024 },
    );
    return parsePaneListOutput(out);
  } catch {
    return null;
  }
}

/**
 * Create a tab labelled `label` in `workspaceId` via
 * `herdr tab create --workspace <id> --label <label> --no-focus`.
 *
 * Returns `{ tabId, paneId }` (the tab's root anchor pane) or `null` on CLI
 * error / unparseable output. Raw output is logged on a parse failure
 * (never silently swallowed) so CLI shape drift is diagnosable.
 */
export async function createTabInWorkspace(
  cwd: string,
  workspaceId: string,
  label: string,
  herdrBin: string = resolveHerdrBin(),
): Promise<ItemTabAnchor | null> {
  let out: string;
  try {
    out = await spawnCliStdout(
      getExecFileAsync(),
      [herdrBin],
      ['tab', 'create', '--workspace', workspaceId, '--label', label, '--no-focus'],
      { cwd, maxBuffer: 1024 * 1024 },
    );
  } catch (err) {
    process.stderr.write(
      `[worklog-plugin] Dispatcher tab create failed (workspace ${workspaceId}, label ${label}): ${
        err instanceof Error ? err.message : String(err)
      }\n`,
    );
    return null;
  }
  const parsed = parseTabCreateOutput(out);
  if (parsed === null) {
    process.stderr.write(
      `[worklog-plugin] Dispatcher tab create unparseable output: ${out.slice(0, 400)}\n`,
    );
    return null;
  }
  return parsed;
}

/**
 * Default herdr socket path: `HERDR_SOCKET_PATH`, else
 * `$XDG_CONFIG_HOME/herdr/herdr.sock`, else `~/.config/herdr/herdr.sock`
 * (matching `events.ts`). Resolved per call so tests can set the env.
 */
export function resolveHerdrSocketPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = env.HERDR_SOCKET_PATH?.trim();
  if (explicit) return explicit;
  const base =
    env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), '.config');
  return path.join(base, 'herdr', 'herdr.sock');
}

/**
 * Send exactly one newline-delimited JSON-RPC 2.0 request over the herdr
 * Unix socket and resolve the success flag (herdr handles one request per
 * connection — see `events.ts`).
 *
 * Fail-open: never throws. A connection error, timeout, malformed frame or
 * JSON-RPC `error` payload all resolve `{ ok: false }`.
 *
 * Exported for tests (a fake Unix-socket server can pin the exact frame and
 * the error handling without spawning a real herdr).
 */
export async function sendHerdrSocketRequest(
  method: string,
  params: Record<string, unknown>,
  socketPath: string = resolveHerdrSocketPath(),
  timeoutMs = 5000,
): Promise<{ ok: boolean; raw: string }> {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const id = `wlp-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
    const finish = (ok: boolean, raw: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { client.destroy(); } catch { /* ignore */ }
      resolve({ ok, raw });
    };
    const client = net.connect({ path: socketPath });
    const timer = setTimeout(() => finish(false, ''), timeoutMs);
    client.on('connect', () => {
      try {
        client.write(
          `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`,
        );
      } catch {
        finish(false, '');
      }
    });
    client.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf8');
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      const line = buffer.slice(0, newline);
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        finish(false, line);
        return;
      }
      const record = parsed as { error?: unknown };
      finish(record.error === undefined, line);
    });
    client.on('error', () => finish(false, buffer));
    client.on('close', () => {
      if (!settled) {
        // Server closed before framing a response. A one-line body may still
        // be a complete frame if the connection was half-closed.
        const line = buffer.split('\n')[0];
        if (line) {
          try {
            const record = JSON.parse(line) as { error?: unknown };
            finish(record.error === undefined, line);
            return;
          } catch { /* fall through */ }
        }
        finish(false, buffer);
      }
    });
  });
}

/**
 * Move a tab within its workspace to `insertIndex` via the herdr socket API
 * (`tab.move`). Returns `true` on success, `false` on any socket failure.
 *
 * Herdr 0.9.5 exposes no `tab move` CLI subcommand, so the repositioning goes
 * straight to the socket (`tab.move` params: `{ tab_id, insert_index }`).
 * Used for left-of-extensions tab placement (WL-0MVZ88G51004IYHW): after an
 * interactive dispatch creates a tab at the right end, this moves it to sit
 * immediately left of the extensions/Worklog tab.
 *
 * Fail-open: never throws; returns `false` on any failure so the caller can
 * leave the tab at its default right position.
 */
export async function moveTabInWorkspace(
  tabId: string,
  insertIndex: number,
  socketPath: string = resolveHerdrSocketPath(),
): Promise<boolean> {
  if (tabId === '' || !Number.isInteger(insertIndex) || insertIndex < 0) {
    return false;
  }
  try {
    const res = await sendHerdrSocketRequest(
      'tab.move',
      { tab_id: tabId, insert_index: insertIndex },
      socketPath,
    );
    return res.ok;
  } catch {
    return false;
  }
}
