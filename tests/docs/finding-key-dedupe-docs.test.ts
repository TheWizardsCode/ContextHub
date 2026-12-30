/**
 * Documentation contract for the finding-key dedupe slice
 * (WL-0MY9AWHEG0031MRE, parent WL-0MY632V5D0062V8D AC6/AC7).
 *
 * The identity-dedupe behaviour is asserted end-to-end by
 * `tests/cli/create-dedup.test.ts` (WL-0MY9AWG2U0085U4Q). This suite keeps the
 * two operator-facing surfaces in step with it:
 *
 *  - `CLI.md` lists `--finding-key <key>` and `--occurrence-comment <text>` in
 *    the `wl create` options, documents the three JSON `outcome` values
 *    (`created`, `reused`, `duplicate-suppressed`) including the deleted-match
 *    refusal, states that identity dedupe runs before the title
 *    `--dedup-window` guard (which keeps its behaviour), that
 *    `--allow-duplicate` bypasses both guards, and that `--finding-key` is
 *    distinct from the audit `fingerprint`;
 *  - `wl create --help` renders `--finding-key` and states the
 *    identity-before-title precedence and the outcome values.
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { runCliProcess } from '../cli/cli-bundle.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const cliDoc = fs.readFileSync(path.join(REPO_ROOT, 'CLI.md'), 'utf8');

/**
 * Slice a Markdown section: the heading matching `headingPattern` up to
 * (excluding) the next heading of the same or a higher level. Fenced code
 * blocks never end a section, so a `# comment` in an example cannot.
 */
function markdownSection(markdown: string, headingPattern: RegExp): string {
  const lines = markdown.split('\n');
  const start = lines.findIndex((line) => headingPattern.test(line));
  if (start === -1) return '';
  const level = (lines[start].match(/^#+/) as RegExpMatchArray)[0].length;
  let end = lines.length;
  let inFence = false;
  for (let i = start + 1; i < lines.length; i += 1) {
    if (lines[i].trimStart().startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const heading = lines[i].match(/^(#+)\s/);
    if (heading && heading[1].length <= level) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join('\n');
}

const createSection = markdownSection(cliDoc, /^###\s+`create`/);
const findingIdentitySection = markdownSection(cliDoc, /^###\s+Finding identity/);

describe('CLI.md documents the wl create identity dedupe', () => {
  it('lists --finding-key <key> and --occurrence-comment <text> in the create options', () => {
    expect(createSection).not.toBe('');
    expect(createSection).toContain('--finding-key <key>');
    expect(createSection).toContain('--occurrence-comment <text>');
  });

  it('documents the three JSON outcome values and the deleted-match refusal', () => {
    expect(createSection).toContain('created');
    expect(createSection).toContain('reused');
    expect(createSection).toContain('duplicate-suppressed');
    expect(createSection).toMatch(/deleted[^]*refused[^]*unless[^]*--allow-duplicate/is);
  });

  it('documents identity-before-title precedence and the unchanged title guard', () => {
    expect(createSection).toMatch(/identity[^]*before the title guard/is);
    expect(createSection).toContain('--dedup-window');
  });

  it('states that --allow-duplicate bypasses both guards', () => {
    expect(createSection).toMatch(/--allow-duplicate[^]*both guards/is);
  });

  it('states that --finding-key is distinct from the audit fingerprint', () => {
    expect(findingIdentitySection).toContain('not the audit');
    expect(findingIdentitySection).toContain('fingerprint');
  });
});

describe('wl create --help documents the identity dedupe', () => {
  const result = runCliProcess(['create', '--help'], { timeout: 60000 });
  const helpText = result.stdout;

  it('renders the --finding-key option', () => {
    expect(result.status, `wl create --help failed: ${result.stderr}`).toBe(0);
    expect(helpText).toContain('--finding-key');
  });

  it('states the identity-before-title precedence', () => {
    expect(helpText).toMatch(/identity dedupe[^]*before the title guard/i);
  });

  it('names the JSON outcome values', () => {
    expect(helpText).toContain('created');
    expect(helpText).toContain('reused');
    expect(helpText).toContain('duplicate-suppressed');
  });
});
