/**
 * packages/herdr/src/downtime-worker.provenance-audit-cli.test.ts — the
 * operator-facing `worklog-provenance-audit` command
 * (WL-0MWU73AJH000T8WI, child 3 of WL-0MWTWQSN8005FK5P).
 *
 * Pins the CLI contract the ACs depend on:
 *  - a repeatable `--root <path>` (deduped, and the `downtimeWorklogRoots`
 *    registry as the default when it is omitted);
 *  - `--now <iso>` as a FROZEN clock, so a past window replays identically and
 *    a later instant changes only the ages;
 *  - default output = human table + JSON payload, `--json` = payload only;
 *  - the `0/1/2` exit contract (success / a root failed / usage or no roots);
 *  - strict read-only: every write surface throws if reached and the item/flag
 *    payload and `<root>/.worklog/downtime-dispatches.log` bytes are unchanged.
 *
 * The cases consume child 1's fixtures and harness rather than restating an
 * expected hold set, and the read-only case drives the REAL read seam against a
 * fake `wl` exec. No live worklog, no `wl` subprocess, no sleeps.
 */

import { readFileSync } from 'node:fs';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi, type Mock } from 'vitest';

import { readDowntimeLogEntries } from './downtime-log-entries.js';
import { provenanceAuditFixture } from './downtime-worker.provenance-audit.fixtures.js';
import {
  captureReadOnlyState,
  compareReadOnlyState,
  compareReplay,
} from './downtime-worker.provenance-audit.harness.js';
import {
  createProvenanceAuditDeps,
  type ProvenanceAuditDeps,
  type ProvenanceAuditItemRead,
  type ProvenanceAuditRootResult,
} from './downtime-worker.provenance-audit-source.js';
import {
  PROVENANCE_AUDIT_USAGE,
  main,
  parseProvenanceAuditArgs,
  type ProvenanceAuditCliIo,
} from './downtime-worker.provenance-audit-cli.js';
import type { ProducerReviewComment } from './downtime-worker.producer-review-provenance.js';

const NOW_ISO = '2026-11-23T12:00:00.000Z';
const ROOT_A = '/home/x/projects/ContextHub';
const ROOT_B = '/home/x/projects/AI_Hell';

interface ItemReadOverrides {
  comments?: ProducerReviewComment[];
}

/** One audited item read built from child 1's fixture corpus. */
function itemReadFor(fixtureName: string, overrides: ItemReadOverrides = {}): ProvenanceAuditItemRead {
  const fixture = provenanceAuditFixture(fixtureName);
  return {
    item: { ...fixture.item, title: fixture.name, needsProducerReview: true },
    comments: overrides.comments ?? [],
    audit: null,
    // The real seam filters to outbound edges; a fake that kept inbound edges
    // would hide the very bug the corpus pins.
    blockers: fixture.edges
      .filter((edge) => edge.direction === 'depends-on')
      .map((edge) => ({ id: edge.id, status: edge.status ?? '' })),
  };
}

/** One root result holding the named fixture's item. */
function rootResultFor(
  fixtureName: string,
  root: string,
  overrides: ItemReadOverrides = {},
): ProvenanceAuditRootResult {
  return { root, read: { items: [itemReadFor(fixtureName, overrides)], logEntries: [] } };
}

/** A fake read seam over pre-built per-root results (sorted like production). */
function fakeDeps(results: ReadonlyArray<ProvenanceAuditRootResult>): {
  deps: ProvenanceAuditDeps;
  readRoots: Mock;
} {
  const byRoot = new Map(results.map((result) => [result.root, result]));
  const readRoots = vi.fn(async (roots: ReadonlyArray<string>) =>
    [...new Set(roots)]
      .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
      .map((root) => byRoot.get(root) ?? { root, error: `no fixture read for ${root}` }),
  );
  return {
    readRoots,
    deps: {
      readRoot: async (root: string) => byRoot.get(root)?.read ?? Promise.reject(new Error(root)),
      readRoots,
    },
  };
}

interface FakeIo {
  io: ProvenanceAuditCliIo;
  out: string[];
  err: string[];
  readRoots: Mock;
}

function fakeIo(
  options: {
    roots?: string[];
    results?: ReadonlyArray<ProvenanceAuditRootResult>;
    nowMs?: number;
  } = {},
): FakeIo {
  const out: string[] = [];
  const err: string[] = [];
  const { deps, readRoots } = fakeDeps(
    options.results ?? [rootResultFor('outbound-non-terminal-dependency', ROOT_A)],
  );
  return {
    out,
    err,
    readRoots,
    io: {
      deps,
      loadRoots: () => options.roots ?? [],
      nowMs: () => options.nowMs ?? Date.parse(NOW_ISO),
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    },
  };
}

/** The JSON payload in the output (works for table+JSON and JSON-only). */
function payloadOf(text: string): unknown {
  return JSON.parse(text.slice(text.indexOf('{')));
}

interface Payload {
  now: string;
  roots: Array<{
    root: string;
    error?: string;
    rows: Array<{
      id: string;
      source: string;
      evidence: { reference: string };
      flagAgeMs: number | null;
      openQuestion: boolean;
      holds: string[];
      group: string;
    }>;
  }>;
  errors: Array<{ root: string; error: string }>;
}

describe('parseProvenanceAuditArgs', () => {
  it('accepts a repeatable --root, --now and --json', () => {
    expect(
      parseProvenanceAuditArgs(['--root', ROOT_A, `--root=${ROOT_B}`, '--now', NOW_ISO, '--json']),
    ).toEqual({
      args: { roots: [ROOT_A, ROOT_B], nowIso: NOW_ISO, json: true, help: false },
    });
  });

  it('defaults to the active-root registry (empty flag list)', () => {
    expect(parseProvenanceAuditArgs([])).toEqual({
      args: { roots: [], nowIso: undefined, json: false, help: false },
    });
  });

  it('dedupes repeated roots while preserving first-seen order', () => {
    const parsed = parseProvenanceAuditArgs([
      '--root',
      ROOT_B,
      '--root',
      ROOT_A,
      '--root',
      ROOT_B,
    ]);
    expect('args' in parsed && parsed.args.roots).toEqual([ROOT_B, ROOT_A]);
  });

  it('rejects a missing value and an unknown flag', () => {
    expect(parseProvenanceAuditArgs(['--root'])).toEqual({ error: '--root needs a value' });
    expect(parseProvenanceAuditArgs(['--root='])).toEqual({ error: '--root needs a value' });
    expect(parseProvenanceAuditArgs(['--now'])).toEqual({
      error: '--now needs an ISO-8601 instant',
    });
    expect(parseProvenanceAuditArgs(['--bogus'])).toEqual({ error: 'unknown argument: --bogus' });
  });

  it('accepts -h and --help', () => {
    for (const flag of ['-h', '--help']) {
      expect(parseProvenanceAuditArgs([flag])).toEqual({
        args: { roots: [], nowIso: undefined, json: false, help: true },
      });
    }
  });
});

describe('worklog-provenance-audit main', () => {
  it('prints the human table and the JSON payload by default', async () => {
    const { io, out } = fakeIo({ roots: [ROOT_A] });
    const code = await main(['--now', NOW_ISO], io);

    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    const text = out[0];
    // AC2: one row per flagged item, every documented column present.
    expect(text).toContain('| id | source | evidence | age | open question | holds | group |');
    expect(text).toContain(`## ${ROOT_A}`);
    expect(text).toContain('| WL-DEP-OPEN | manual | none | unknown | no | dependency | can-clear-now |');
    // ... followed by the same payload.
    expect(payloadOf(text)).toMatchObject({ now: NOW_ISO });
  });

  it('emits the machine payload alone with --json', async () => {
    const { io, out } = fakeIo({ roots: [ROOT_A] });
    const code = await main(['--json', '--now', NOW_ISO], io);

    expect(code).toBe(0);
    expect(out).toHaveLength(1);
    expect(out[0].trimStart().startsWith('{')).toBe(true);
    const payload = payloadOf(out[0]) as Payload;
    expect(payload.roots.map((root) => root.root)).toEqual([ROOT_A]);
    expect(payload.roots[0].rows[0]).toMatchObject({
      id: 'WL-DEP-OPEN',
      source: 'manual',
      evidence: { reference: 'none' },
      flagAgeMs: null,
      openQuestion: false,
      holds: ['dependency'],
      group: 'can-clear-now',
    });
  });

  it('uses the downtimeWorklogRoots registry when --root is omitted', async () => {
    const { io, out } = fakeIo({ roots: [ROOT_B, ROOT_A], results: [
      rootResultFor('assignee-hold', ROOT_A),
      rootResultFor('future-startOn', ROOT_B),
    ] });
    const code = await main(['--json', '--now', NOW_ISO], io);

    expect(code).toBe(0);
    const payload = payloadOf(out[0]) as Payload;
    // AC3: roots sorted by path, so the registry's order cannot leak through.
    expect(payload.roots.map((root) => root.root)).toEqual([ROOT_B, ROOT_A]);
  });

  it('does not read the registry when explicit roots are supplied, and dedupes them', async () => {
    const loadRoots = vi.fn(() => [ROOT_B]);
    const { deps, readRoots } = fakeDeps([rootResultFor('assignee-hold', ROOT_A)]);
    const out: string[] = [];
    const io: ProvenanceAuditCliIo = {
      deps,
      loadRoots,
      nowMs: () => Date.parse(NOW_ISO),
      stdout: (text: string) => out.push(text),
      stderr: () => undefined,
    };

    await main(['--root', ROOT_A, '--root', ROOT_A, '--json'], io);

    expect(loadRoots).not.toHaveBeenCalled();
    expect(readRoots).toHaveBeenCalledTimes(1);
    expect(readRoots.mock.calls[0][0]).toEqual([ROOT_A]);
  });

  it('sorts rows by item id and holds in the published vocabulary order', async () => {
    const fixture = provenanceAuditFixture('assignee-hold');
    const read = {
      items: [
        { ...itemReadFor('assignee-hold'), item: { ...fixture.item, id: 'WL-Z', needsProducerReview: true } },
        { ...itemReadFor('assignee-hold'), item: { ...fixture.item, id: 'WL-A', needsProducerReview: true } },
      ],
      logEntries: [],
    };
    const { deps } = fakeDeps([{ root: ROOT_A, read }]);
    const out: string[] = [];
    const io: ProvenanceAuditCliIo = {
      deps,
      loadRoots: () => [],
      nowMs: () => Date.parse(NOW_ISO),
      stdout: (text: string) => out.push(text),
      stderr: () => undefined,
    };

    await main(['--root', ROOT_A, '--json'], io);
    const payload = payloadOf(out[0]) as Payload;
    expect(payload.roots[0].rows.map((row) => row.id)).toEqual(['WL-A', 'WL-Z']);
    expect(payload.roots[0].rows.map((row) => row.holds)).toEqual([['assignee-hold'], ['assignee-hold']]);
  });

  it('exits 2 with an actionable message when no root is available', async () => {
    const { io, out, err, readRoots } = fakeIo({ roots: [] });
    const code = await main([], io);

    expect(code).toBe(2);
    expect(out).toHaveLength(0);
    expect(readRoots).not.toHaveBeenCalled();
    expect(err.join('\n')).toContain('--root');
    expect(err.join('\n')).toContain('downtimeWorklogRoots');
  });

  it('exits 2 on an invalid --now and on an unknown flag', async () => {
    const invalidNow = fakeIo({ roots: [ROOT_A] });
    expect(await main(['--now', 'yesterday'], invalidNow.io)).toBe(2);
    expect(invalidNow.out).toHaveLength(0);
    expect(invalidNow.err.join('\n')).toContain('not an ISO-8601 instant');

    const unknown = fakeIo({ roots: [ROOT_A] });
    expect(await main(['--bogus'], unknown.io)).toBe(2);
    expect(unknown.err.join('\n')).toContain('unknown argument: --bogus');
  });

  it('prints the documented usage with --help and reads nothing', async () => {
    const { io, out, readRoots } = fakeIo({ roots: [ROOT_A] });
    expect(await main(['--help'], io)).toBe(0);

    expect(out.join('\n')).toBe(PROVENANCE_AUDIT_USAGE);
    expect(readRoots).not.toHaveBeenCalled();
    for (const expected of ['--root <path>', '--now <iso>', '--json', 'read-only', 'downtimeWorklogRoots']) {
      expect(PROVENANCE_AUDIT_USAGE).toContain(expected);
    }
  });

  it('exits 1 on a root read failure while still reporting the other roots', async () => {
    const broken = 'wl list failed';
    const { io, out, err } = fakeIo({
      roots: [ROOT_A, ROOT_B],
      results: [rootResultFor('outbound-non-terminal-dependency', ROOT_A), { root: ROOT_B, error: broken }],
    });
    const code = await main(['--json', '--now', NOW_ISO], io);

    expect(code).toBe(1);
    const payload = payloadOf(out[0]) as Payload;
    expect(payload.roots.map((root) => root.root)).toEqual([ROOT_B, ROOT_A]);
    expect(payload.roots.find((root) => root.root === ROOT_B)?.error).toBe(broken);
    expect(payload.roots.find((root) => root.root === ROOT_A)?.rows[0].id).toBe('WL-DEP-OPEN');
    expect(payload.errors).toEqual([{ root: ROOT_B, error: broken }]);
    expect(err.join('\n')).toContain(ROOT_B);
    expect(err.join('\n')).toContain(broken);
  });

  it('replays byte-identically at the same --now and changes only ages at a later --now', async () => {
    const manualFlag = (): ItemReadOverrides => ({
      comments: [
        {
          id: 'WL-C1',
          author: 'producer',
          comment: 'wl reviewed WL-TRUE true',
          createdAt: '2026-11-20T00:00:00.000Z',
        },
      ],
    });
    const results = [rootResultFor('inbound-edges-are-not-dependencies', ROOT_A, manualFlag())];

    const first = fakeIo({ roots: [ROOT_A], results });
    const second = fakeIo({ roots: [ROOT_A], results });
    await main(['--json', '--now', NOW_ISO], first.io);
    await main(['--json', '--now', NOW_ISO], second.io);
    expect(second.out[0]).toBe(first.out[0]);

    const later = fakeIo({ roots: [ROOT_A], results });
    await main(['--json', '--now', '2026-11-24T12:00:00.000Z'], later.io);
    const before = payloadOf(first.out[0]) as Payload;
    const after = payloadOf(later.out[0]) as Payload;

    expect(after.now).toBe('2026-11-24T12:00:00.000Z');
    // The rows differ only in the flag age; nothing else in the payload moves.
    const replay = compareReplay(before.roots, after.roots, ['flagAgeMs']);
    expect(replay.byteIdentical).toBe(false);
    expect(replay.onlyAgeFieldsDiffer).toBe(true);
    expect(replay.differingAgeFields).toEqual(['flagAgeMs']);
    expect(after.roots[0].rows[0].flagAgeMs).toBe(
      Date.parse('2026-11-24T12:00:00.000Z') - Date.parse('2026-11-20T00:00:00.000Z'),
    );
  });

  it('resolves the settings path without getDefaultSettingsPath (which would mkdir)', () => {
    const source = readFileSync(
      new URL('./downtime-worker.provenance-audit-cli.ts', import.meta.url),
      'utf8',
    );
    // Never imported, so it cannot be called: its `mkdirSync` would be a write.
    expect(source).not.toMatch(/import[^;]*\bgetDefaultSettingsPath\b/);
    expect(source).toContain("import { loadSettings } from './settings.js'");
    expect(source).toContain("'worklog-plugin.json'");
    expect(source).toContain('loadSettings(defaultSettingsPath())');
    expect(source).toContain('downtimeWorklogRoots');
  });
});

// ── Read-only regression (AC4/AC5) ────────────────────────────────────

/** `wl` subcommands the audit is allowed to issue: reads only. */
const READ_SUBCOMMANDS = new Set(['list', 'show', 'audit-show', 'dep']);

function subcommandOf(args: ReadonlyArray<string>): string {
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--worklog-dir') {
      index += 1;
      continue;
    }
    if (args[index].startsWith('-')) continue;
    return args[index];
  }
  return '';
}

function idOf(subcommand: string, args: ReadonlyArray<string>): string | undefined {
  const index = args.indexOf(subcommand);
  if (index < 0) return undefined;
  if (subcommand === 'dep') {
    const id = args[index + 2];
    return id !== undefined && !id.startsWith('-') ? id : undefined;
  }
  const id = args[index + 1];
  return id !== undefined && !id.startsWith('-') ? id : undefined;
}

const tempRoots: string[] = [];

afterEach(async () => {
  while (tempRoots.length > 0) {
    const root = tempRoots.pop();
    if (root !== undefined) await rm(root, { recursive: true, force: true });
  }
});

describe('read-only guarantee', () => {
  it('never reaches a write surface and leaves the item payload and dispatch-log bytes unchanged', async () => {
    const root = await mkdtemp(join(tmpdir(), 'provenance-audit-cli-'));
    tempRoots.push(root);
    await mkdir(join(root, '.worklog'), { recursive: true });
    const logPath = join(root, '.worklog', 'downtime-dispatches.log');
    const logged =
      '{"itemId":"WL-DEP-OPEN","kind":"plan","stage":"intake_complete","dispatchedAt":"2026-11-20T00:00:00.000Z"}\n';
    await writeFile(logPath, logged, 'utf8');

    const fixture = provenanceAuditFixture('outbound-non-terminal-dependency');
    const flagged = { ...fixture.item, title: 'Outbound dependency', needsProducerReview: true };
    const listPayload = JSON.stringify({ success: true, workItems: [flagged] });
    const showPayload = JSON.stringify({
      success: true,
      workItem: flagged,
      comments: [],
      auditResult: null,
      auditWaiver: null,
    });
    const auditPayload = JSON.stringify({ success: true, workItemId: flagged.id, audit: null });
    const depPayload = JSON.stringify({
      success: true,
      inbound: [{ id: 'WL-INBOUND', status: 'open', direction: 'depended-on-by' }],
      outbound: fixture.edges.map((edge) => ({
        id: edge.id,
        title: edge.id,
        direction: edge.direction,
        status: edge.status,
      })),
    });

    const calls: Array<ReadonlyArray<string>> = [];
    // Every non-read `wl` invocation is a write surface: it throws if reached.
    const exec = async (_file: string, args: readonly string[]) => {
      calls.push([...args]);
      const subcommand = subcommandOf(args);
      if (!READ_SUBCOMMANDS.has(subcommand)) {
        throw new Error(`write surface called: wl ${args.join(' ')}`);
      }
      if (subcommand === 'list') return { stdout: listPayload };
      if (subcommand === 'show') return { stdout: showPayload };
      if (subcommand === 'audit-show') return { stdout: auditPayload };
      return { stdout: depPayload };
    };
    const deps = createProvenanceAuditDeps({
      exec,
      readLogEntries: readDowntimeLogEntries,
      readDependencyTargets: vi.fn(async () => undefined),
    });

    const items = { list: listPayload, show: showPayload };
    const before = captureReadOnlyState({ items, dispatchLog: await readFile(logPath, 'utf8') });

    const out: string[] = [];
    const err: string[] = [];
    const io: ProvenanceAuditCliIo = {
      deps,
      loadRoots: () => [root],
      nowMs: () => Date.parse(NOW_ISO),
      stdout: (text: string) => out.push(text),
      stderr: (text: string) => err.push(text),
    };
    const code = await main(['--root', root, '--json', '--now', NOW_ISO], io);

    expect(code).toBe(0);
    expect(err).toEqual([]);
    const payload = payloadOf(out[0]) as Payload;
    expect(payload.roots[0].rows.map((row) => row.id)).toEqual([flagged.id]);
    // The inbound edge is not a hold; the outbound `depends-on` one is.
    expect(payload.roots[0].rows[0].holds).toEqual(['dependency']);

    const after = captureReadOnlyState({ items, dispatchLog: await readFile(logPath, 'utf8') });
    expect(compareReadOnlyState(before, after)).toEqual({
      identical: true,
      itemsIdentical: true,
      dispatchLogIdentical: true,
    });
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.every((args) => READ_SUBCOMMANDS.has(subcommandOf(args)))).toBe(true);
    const readIds = calls
      .map((args) => idOf(subcommandOf(args), args))
      .filter((id): id is string => id !== undefined);
    expect(new Set(readIds)).toEqual(new Set([flagged.id]));
  });
});
