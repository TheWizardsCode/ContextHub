/**
 * packages/herdr/src/worklist.format.ts — display-width and timestamp
 * formatting helpers shared by every presentation module.
 *
 * Single responsibility: turn a line/timestamp into its display form —
 * `visibleLength` (terminal cell width), `truncateLine` (width-safe
 * truncation with an ellipsis), `padToWidth`/`fitLine` (ANSI-aware padding to
 * an exact column width, WL-0MX2K10IZ0042G6U), `formatTitleWithAssignee` (the
 * shared `[assignee] title` prefix) and `formatTimestamp` (`DD/MM/YY HH:MM`).
 * Leaf module: imports the ANSI vocabulary from `worklist.constants.ts` only
 * (parent WL-0MVGKGD2Y0038S6B AC4 — no barrel imports, no new cycles).
 *
 * Moved verbatim out of `worklist.ts` (parent WL-0MVGKGD2Y0038S6B; extraction
 * WL-0MVND6F9V004IQ3V). Move-only: no logic or output change.
 */

import { ANSI } from './worklist.constants.js';

/** SGR escape sequence (colours/attributes) — zero terminal cells wide. */
const SGR_ESCAPE = /\x1b\[[0-9;]*m/g;

/** Remove every SGR escape sequence, leaving only visible text. */
export function stripAnsi(s: string): string {
  return s.replace(SGR_ESCAPE, '');
}

/**
 * Compute the visual (terminal) width of a string, accounting for
 * multi-width characters that render as 2 cells.
 *
 * Characters in these Unicode ranges are known to be double-width
 * in most terminals:
 *   • U+2300–U+23FF  misc technical (⏳ etc.)
 *   • U+2600–U+26FF  miscellaneous symbols (⚠, ⛔)
 *   • U+1F000+       emoji (including supplementary-plane emoji)
 *   • U+3000–U+303F  CJK punctuation (ideographic space U+3000)
 *   • U+3400–U+4DBF  CJK Unified Ideographs Extension A
 *   • U+4E00–U+9FFF  CJK Unified Ideographs (core)
 *   • U+20000+       CJK Extension B+ (supplementary-plane)
 *   • U+AC00–U+D7AF  Hangul Syllables (Korean)
 *   • U+1100–U+11FF  Hangul Jamo
 *   • U+3130–U+318F  Hangul Compatibility Jamo
 *   • U+3100–U+312F  Bopomofo
 *   • U+31A0–U+31BF  Bopomofo Extended
 *   • U+FF01–U+FF5E  Fullwidth ASCII variants
 *   • U+FFA0–U+FFDC  Fullwidth Hangul
 *   • U+3200–U+32FF  Enclosed CJK
 *   • U+2460–U+24FF  Enclosed Alphanumeric
 */
/**
 * Terminal cell width of a single code point. Single source of truth for the
 * double-width table shared by {@link visibleLength} and {@link truncateLine}
 * (WL-0MX2K10IZ0042G6U AC1): the two must never disagree, or a line truncated
 * against one measure can still overflow the other.
 */
export function codePointWidth(cp: number): number {
  // Double-width ranges: emoji, CJK, Hangul, fullwidth forms
  if (cp >= 0x2300 && cp < 0x2400) return 2;            // ⏳ misc technical
  if (cp >= 0x2600 && cp < 0x2700) return 2;            // ⚠, ⛔ symbols
  if (cp >= 0x1f000) return 2;                          // emoji (incl. supplementary)
  if (cp >= 0x3000 && cp < 0x3040) return 2;            // CJK punctuation (ideographic space)
  if (cp >= 0x3400 && cp < 0x4DC0) return 2;            // CJK Extension A
  if (cp >= 0x4E00 && cp < 0xA000) return 2;            // CJK Unified Ideographs
  if (cp >= 0x20000) return 2;                          // CJK Extension B+
  if (cp >= 0xAC00 && cp < 0xD800) return 2;            // Hangul Syllables
  if (cp >= 0x1100 && cp < 0x1200) return 2;            // Hangul Jamo
  if (cp >= 0x3130 && cp < 0x3190) return 2;            // Hangul Compatibility Jamo
  if (cp >= 0x3100 && cp < 0x3130) return 2;            // Bopomofo
  if (cp >= 0x31A0 && cp < 0x31C0) return 2;            // Bopomofo Extended
  if (cp >= 0xFF01 && cp < 0xFF5F) return 2;            // Fullwidth ASCII
  if (cp >= 0xFFA0 && cp < 0xFFDD) return 2;            // Fullwidth Hangul
  if (cp >= 0x3200 && cp < 0x3300) return 2;            // Enclosed CJK
  if (cp >= 0x2460 && cp < 0x2500) return 2;            // Enclosed Alphanumeric
  return 1;
}

export function visibleLength(s: string): number {
  let width = 0;
  // `for…of` iterates code points, so a surrogate pair is measured once and
  // a lone surrogate is measured as the 1-cell fallback it renders as.
  for (const ch of stripAnsi(s)) {
    width += codePointWidth(ch.codePointAt(0) ?? 0);
  }
  return width;
}

/**
 * Ensure a line (possibly with ANSI codes) fits within the given width by
 * truncating and appending an ellipsis if necessary.
 *
 * The cut point is measured in terminal cells on the SAME double-width table
 * as {@link visibleLength}, and one cell is reserved for the ellipsis, so the
 * result never exceeds `maxWidth` — even when the cut lands next to a CJK or
 * emoji glyph (WL-0MX2K10IZ0042G6U AC1). ANSI sequences are copied whole
 * (never split) and a glyph is never cut in half. A line that already fits is
 * returned byte-identically.
 */
export function truncateLine(line: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';
  if (visibleLength(line) <= maxWidth) return line;

  const ellipsis = '…';
  const budget = maxWidth - visibleLength(ellipsis);
  let result = '';
  let width = 0;
  let i = 0;
  while (i < line.length) {
    if (line[i] === '\x1b' && line[i + 1] === '[') {
      const end = line.indexOf('m', i);
      if (end >= 0) {
        result += line.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    // Take the FULL code point (both surrogate halves) so truncation never
    // leaves a lone surrogate that would encode to U+FFFD (�) on write
    // (WL-0MU3U1AMP0044WUX).
    const cp = line.codePointAt(i) ?? 0;
    const ch = String.fromCodePoint(cp);
    const charWidth = codePointWidth(cp);
    if (width + charWidth > budget) break;
    result += ch;
    width += charWidth;
    i += ch.length;
  }
  // Close open ANSI and append ellipsis
  return `${result}${ANSI.reset}${ellipsis}`;
}

/**
 * Pad a rendered line with spaces to exactly `width` terminal cells
 * (ANSI-aware). A line already at or over the width is returned unchanged —
 * call {@link truncateLine} (or {@link fitLine}) first when it must fit.
 */
export function padToWidth(line: string, width: number): string {
  const pad = width - visibleLength(line);
  return pad > 0 ? line + ' '.repeat(pad) : line;
}

/**
 * Truncate a rendered line to `width` terminal cells and pad it with spaces to
 * exactly `width`, so the next column always starts at a fixed offset.
 *
 * Single helper for every side-by-side column fit (WL-0MX2K10IZ0042G6U): the
 * visible width is measured on the shared table (`visibleLength`) and the cut
 * is made by `truncateLine`, so escapes are preserved and wide glyphs are
 * never split.
 */
export function fitLine(line: string, width: number): string {
  return padToWidth(truncateLine(line, width), width);
}

/**
 * Format the title text for every title-bearing surface — selection-list
 * rows, the metadata panel's `Title` row, the detail-view header and the
 * hover tooltip (WL-0MVTPEB3A0091RDH AC2).
 *
 * An assigned item renders `[<assignee>] <title>` so a producer hold (`Map`)
 * or an active agent claim is visible at a glance without opening the item.
 * An unassigned item (undefined, null, empty or whitespace-only — assumption
 * A3) returns the title **byte-identically**, so every existing surface is
 * unchanged for unheld items (AC3). The assignee value itself is trimmed for
 * the prefix only; the `Assignee` metadata row keeps the raw stored value.
 *
 * The caller applies its own styling around the returned string, so the
 * prefix inherits the title's colour (AC4).
 */
export function formatTitleWithAssignee(title: string, assignee?: string | null): string {
  const holder = (assignee ?? '').trim();
  if (!holder) return title;
  return `[${holder}] ${title}`;
}

/**
 * Format an ISO-8601 timestamp for display as `DD/MM/YY HH:MM` in the
 * user's local time zone (zero-padded, 24-hour clock).
 *
 * Unparseable input is returned unchanged so a corrupt timestamp never
 * breaks rendering (WL-0MSF8HYUX0012WA9).
 */
export function formatTimestamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) {
    return iso;
  }
  const pad = (n: number): string => String(n).padStart(2, '0');
  return (
    `${pad(d.getDate())}/${pad(d.getMonth() + 1)}/${pad(d.getFullYear() % 100)} ` +
    `${pad(d.getHours())}:${pad(d.getMinutes())}`
  );
}
