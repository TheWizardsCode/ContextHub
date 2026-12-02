#!/usr/bin/env node
/**
 * check-ac-blocker-edge.mjs — assert a cross-repo AC blocker edge is recorded.
 *
 * WL-0MWXJHG8M003F4BQ (cross-repo AC blocker contract). The acceptance-criteria
 * epic `WL-0MWXBHODR002ZLJG` is blocked by the SorraAgents item
 * `SA-0MWXFFD9N0050SP5`. That constraint is recorded both as a dependency edge
 * and in prose; this script verifies the machine-readable half immediately
 * before the epic is marked `in_review`, and again after a full `wl sync` cycle
 * (foreign edges were historically dropped by the sync prefix filter —
 * WL-0MWXIT6H3006TY2I).
 *
 * The edge is foreign: `SA-0MWXFFD9N0050SP5` lives in the `../SorraAgents`
 * worklog store, so `wl dep list` reports it only as an **outbound** edge with
 * `"foreign": true`. An inbound edge with the same id is a different
 * relationship and does not satisfy the contract.
 *
 * Usage:
 *   node scripts/check-ac-blocker-edge.mjs
 *   node scripts/check-ac-blocker-edge.mjs --item <id> --target <id>
 *   node scripts/check-ac-blocker-edge.mjs --json-file <path>   # fixture / CI artefact
 *   node scripts/check-ac-blocker-edge.mjs --worklog-dir <dir> # explicit store
 *   node scripts/check-ac-blocker-edge.mjs --json              # machine-readable result
 *
 * Exit codes:
 *   0  the edge is present (outbound, target matches)
 *   1  the edge is absent (or only inbound)
 *   2  usage / infrastructure error (bad args, unreadable input, `wl` failed)
 *
 * Read-only: it never writes the store.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const DEFAULT_ITEM = 'WL-0MWXBHODR002ZLJG';
const DEFAULT_TARGET = 'SA-0MWXFFD9N0050SP5';
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

function usage() {
  return `check-ac-blocker-edge: verify a cross-repo blocker edge is recorded

Usage: node scripts/check-ac-blocker-edge.mjs [options]

Options:
  --item <id>          Item that should depend on the target (default: ${DEFAULT_ITEM})
  --target <id>        Target the item must depend on (default: ${DEFAULT_TARGET})
  --json-file <path>   Read a \`wl dep list --json\` document instead of running wl
  --worklog-dir <dir>  Explicit .worklog directory passed to wl
  --json               Machine-readable result on stdout
  -h, --help           Show this help

Exit: 0 present, 1 absent, 2 usage/infrastructure error.`;
}

function parseArgs(argv) {
  const options = {
    item: DEFAULT_ITEM,
    target: DEFAULT_TARGET,
    jsonFile: null,
    worklogDir: null,
    json: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) {
        throw new Error(`${arg} needs a value`);
      }
      i += 1;
      return argv[i];
    };
    switch (arg) {
      case '--item': options.item = next(); break;
      case '--target': options.target = next(); break;
      case '--json-file': options.jsonFile = next(); break;
      case '--worklog-dir': options.worklogDir = next(); break;
      case '--json': options.json = true; break;
      case '-h':
      case '--help': options.help = true; break;
      default: throw new Error(`unknown option: ${arg}`);
    }
  }
  return options;
}

/** Resolve the MAIN checkout from a linked worktree (mirrors scripts/check-main-checkout.sh). */
function mainCheckoutFromScript() {
  const result = spawnSync('git', ['-C', SCRIPT_DIR, 'worktree', 'list', '--porcelain'], {
    encoding: 'utf8',
  });
  if (result.status !== 0) {
    return null;
  }
  const first = result.stdout.split('\n').find((line) => line.startsWith('worktree '));
  return first ? first.slice('worktree '.length).trim() : null;
}

function runWlDepList(options) {
  const args = ['dep', 'list', options.item, '--json'];
  if (options.worklogDir) {
    args.push('--worklog-dir', options.worklogDir);
  } else {
    const main = mainCheckoutFromScript();
    if (main) {
      args.push('--worklog-dir', path.join(main, '.worklog'));
    }
  }
  const result = spawnSync('wl', args, { encoding: 'utf8' });
  if (result.error) {
    throw new Error(`could not run wl: ${result.error.message}`);
  }
  if (result.status !== 0) {
    throw new Error(`wl dep list failed (exit ${result.status}): ${(result.stderr || '').trim()}`);
  }
  return result.stdout;
}

function loadDocument(options) {
  if (options.jsonFile) {
    return fs.readFileSync(options.jsonFile, 'utf8');
  }
  return runWlDepList(options);
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`check-ac-blocker-edge: ${error.message}`);
    console.error(usage());
    return 2;
  }

  if (options.help) {
    console.log(usage());
    return 0;
  }

  let document;
  try {
    document = JSON.parse(loadDocument(options));
  } catch (error) {
    console.error(`check-ac-blocker-edge: ${error.message}`);
    return 2;
  }

  const outbound = Array.isArray(document && document.outbound) ? document.outbound : [];
  const inbound = Array.isArray(document && document.inbound) ? document.inbound : [];
  const outboundMatch = outbound.find((edge) => edge && edge.id === options.target) || null;
  const inboundMatch = inbound.find((edge) => edge && edge.id === options.target) || null;
  const present = Boolean(outboundMatch);
  const result = {
    success: present,
    item: options.item,
    target: options.target,
    present,
    foreign: Boolean(outboundMatch && outboundMatch.foreign),
    inboundOnly: !present && Boolean(inboundMatch),
  };

  if (options.json) {
    console.log(JSON.stringify(result, null, 2));
  } else if (present) {
    console.log(
      `check-ac-blocker-edge: OK — ${options.item} depends on ${options.target}` +
        (result.foreign ? ' (foreign edge)' : ''),
    );
  } else if (result.inboundOnly) {
    console.error(
      `check-ac-blocker-edge: FAILED — ${options.target} only appears as an INBOUND edge of ` +
        `${options.item}; the contract requires an outbound dependency`,
    );
  } else {
    console.error(
      `check-ac-blocker-edge: FAILED — ${options.item} has no outbound dependency on ` +
        `${options.target}`,
    );
  }

  return present ? 0 : 1;
}

process.exit(main());
