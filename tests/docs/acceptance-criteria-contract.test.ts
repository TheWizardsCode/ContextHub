/**
 * Documentation + tooling contract for the cross-repo AC blocker
 * (WL-0MWXJHG8M003F4BQ, parent epic WL-0MWXBHODR002ZLJG).
 *
 * This slice is documentation-and-verification only, so the documented
 * contract IS the deliverable. Each assertion pins a fact an operator or
 * maintainer must be able to find without re-deriving it from source:
 *
 *  - `docs/dev/acceptance-criteria.md` records the three-step delivery
 *    sequence, the interim compatibility rule (prose stays the fallback and
 *    `wl show` falls back to it) and the cross-repo blocker contract;
 *  - the blocker is stated to be repeated in prose in the parent description
 *    so it survives a dropped foreign edge;
 *  - `DOCTOR_AND_MIGRATIONS.md` records the multi-landing migration sequence;
 *  - `scripts/check-ac-blocker-edge.mjs` returns 0/1/2 for
 *    present/absent/usage and treats an inbound-only match as absent.
 */

import { describe, it, expect, afterAll } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function read(relativePath: string): string {
  return fs.readFileSync(path.join(REPO_ROOT, relativePath), 'utf8');
}

const contractDoc = read('docs/dev/acceptance-criteria.md');
const doctorDoc = read('DOCTOR_AND_MIGRATIONS.md');

const SCRIPT = path.join(REPO_ROOT, 'scripts', 'check-ac-blocker-edge.mjs');
const tempDirs: string[] = [];

function tempFixture(name: string, contents: unknown): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ac-blocker-edge-'));
  tempDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, typeof contents === 'string' ? contents : JSON.stringify(contents));
  return file;
}

function runCheck(args: string[]) {
  return spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });
}

afterAll(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('docs/dev/acceptance-criteria.md records the three-step delivery sequence', () => {
  it('names all three landings', () => {
    expect(contractDoc).toContain('Landing 1');
    expect(contractDoc).toContain('Landing 2');
    expect(contractDoc).toContain('Landing 3');
  });

  it('ties landing 1 to the table, the back-fill and the CLI with descriptions untouched', () => {
    expect(contractDoc).toContain('20261128-add-acceptance-criteria');
    expect(contractDoc).toContain('20261128-backfill-acceptance-criteria');
    expect(contractDoc).toContain('wl ac');
    expect(contractDoc).toContain('Descriptions are left untouched');
  });

  it('ties landing 2 to the cross-repo skills switch and landing 3 to the strip + fingerprint', () => {
    expect(contractDoc).toContain('SA-0MWXFFD9N0050SP5');
    expect(contractDoc).toContain('find-related');
    expect(contractDoc).toContain('tree_coverage.py');
    expect(contractDoc).toContain('strip');
    expect(contractDoc.toLowerCase()).toContain('schema-3');
    expect(contractDoc).toContain('lockstep');
  });

  it('names the lockstep audit-fingerprint counterparts', () => {
    expect(contractDoc).toContain('_AUDIT_CONTENT_FINGERPRINT_SCHEMA');
    expect(contractDoc).toContain('_compute_content_fingerprint');
  });
});

describe('docs/dev/acceptance-criteria.md records the interim compatibility rule', () => {
  it('states prose stays the fallback while the strip has not landed', () => {
    expect(contractDoc).toContain('Prose stays the fallback');
    expect(contractDoc).toContain('falls back to the');
  });

  it('states wl show falls back to the prose section', () => {
    expect(contractDoc).toContain('`wl show` falls back');
  });

  it('states AC status is advisory and no gate consults it', () => {
    expect(contractDoc).toContain('advisory');
    expect(contractDoc).toContain('no gate');
  });
});

describe('docs/dev/acceptance-criteria.md records the cross-repo blocker contract', () => {
  it('records the edge and its foreign marker', () => {
    expect(contractDoc).toContain('WL-0MWXBHODR002ZLJG');
    expect(contractDoc).toContain('SA-0MWXFFD9N0050SP5');
    expect(contractDoc).toContain('"foreign": true');
  });

  it('states the blocker is repeated in prose in the parent description so a dropped edge cannot unblock it', () => {
    expect(contractDoc).toContain('As prose in the parent description');
    expect(contractDoc).toContain('survives a dropped edge');
  });

  it('documents the pre-in_review verification command and the post-sync assertion', () => {
    expect(contractDoc).toContain('wl dep list WL-0MWXBHODR002ZLJG --json');
    expect(contractDoc).toContain('scripts/check-ac-blocker-edge.mjs');
    expect(contractDoc).toContain('full `wl sync` cycle');
    expect(contractDoc).toContain('WL-0MWXIT6H3006TY2I');
  });
});

describe('DOCTOR_AND_MIGRATIONS.md records the multi-landing migration sequence', () => {
  it('documents the three landings and the separately-runnable strip last', () => {
    expect(doctorDoc).toContain('Sequencing a multi-landing migration');
    expect(doctorDoc).toContain('Landing 1');
    expect(doctorDoc).toContain('Landing 3');
    expect(doctorDoc).toContain('destructive stage is **last**');
  });

  it('states each stage is its own idempotent migration and the digest bumps lockstep', () => {
    expect(doctorDoc).toContain('idempotent');
    expect(doctorDoc).toContain('lockstep');
    expect(doctorDoc).toContain('declared **set**');
  });
});

describe('scripts/check-ac-blocker-edge.mjs', () => {
  it('exits 0 when the foreign edge is present and reports foreign=true', () => {
    const fixture = tempFixture('present.json', {
      success: true,
      item: 'WL-0MWXBHODR002ZLJG',
      inbound: [],
      outbound: [
        { id: 'WL-0MWXIT6H3006TY2I', direction: 'depends-on' },
        { id: 'SA-0MWXFFD9N0050SP5', direction: 'depends-on', foreign: true },
      ],
    });
    const result = runCheck(['--json-file', fixture, '--json']);
    expect(result.status, result.stderr).toBe(0);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.present).toBe(true);
    expect(parsed.foreign).toBe(true);
    expect(parsed.item).toBe('WL-0MWXBHODR002ZLJG');
    expect(parsed.target).toBe('SA-0MWXFFD9N0050SP5');
  });

  it('exits 1 when the edge is absent', () => {
    const fixture = tempFixture('absent.json', {
      success: true,
      item: 'WL-0MWXBHODR002ZLJG',
      inbound: [],
      outbound: [{ id: 'WL-0MWXIT6H3006TY2I', direction: 'depends-on' }],
    });
    const result = runCheck(['--json-file', fixture, '--json']);
    expect(result.status).toBe(1);
    expect(JSON.parse(result.stdout).present).toBe(false);
  });

  it('treats an inbound-only match as absent', () => {
    const fixture = tempFixture('inbound-only.json', {
      success: true,
      item: 'WL-0MWXBHODR002ZLJG',
      inbound: [{ id: 'SA-0MWXFFD9N0050SP5', direction: 'depends-on', foreign: true }],
      outbound: [],
    });
    const result = runCheck(['--json-file', fixture, '--json']);
    expect(result.status).toBe(1);
    const parsed = JSON.parse(result.stdout);
    expect(parsed.inboundOnly).toBe(true);
    expect(parsed.present).toBe(false);
  });

  it('honours --item and --target overrides', () => {
    const fixture = tempFixture('custom.json', {
      success: true,
      item: 'WL-CUSTOM',
      inbound: [],
      outbound: [{ id: 'SA-CUSTOM', direction: 'depends-on', foreign: true }],
    });
    const result = runCheck([
      '--json-file', fixture, '--item', 'WL-CUSTOM', '--target', 'SA-CUSTOM', '--json',
    ]);
    expect(result.status, result.stderr).toBe(0);
    expect(JSON.parse(result.stdout).target).toBe('SA-CUSTOM');
  });

  it('exits 2 on malformed JSON', () => {
    const fixture = tempFixture('malformed.json', '{ not json');
    const result = runCheck(['--json-file', fixture, '--json']);
    expect(result.status).toBe(2);
  });

  it('exits 2 on an unreadable json file', () => {
    const result = runCheck(['--json-file', path.join(os.tmpdir(), 'does-not-exist-ac-edge.json')]);
    expect(result.status).toBe(2);
  });
});
