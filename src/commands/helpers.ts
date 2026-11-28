/**
 * Shared helper functions for CLI commands
 */

import { theme } from '../theme.js';
import { redactAuditText, parseReadinessLine } from '../audit.js';
import type { WorkItem, Comment, AcceptanceCriterion } from '../types.js';
import type { SyncResult } from '../sync.js';
import type { WorklogDatabase } from '../database.js';
import { loadConfig } from '../config.js';
import { renderCliMarkdown, shouldUseFormattedOutput, isTty, resolveMarkdownEnabled } from '../cli-output.js';
import { getStageLabel, getStatusLabel, loadStatusStageRules } from '../status-stage-rules.js';
import { priorityIcon, statusIcon, priorityFallback, statusFallback, iconsEnabled } from '../theme.js';
import type { Command } from 'commander';
// Trailing `[not started until …]` marker (WL-0MWMGET8N009KG33): one shared
// helper so every text surface that renders a title line agrees with the JSON
// `notStarted: true` marker emitted by the read commands.
import { notStartedSuffix } from '../not-started.js';

// Priority ordering for sorting work items (higher number = higher priority)
const PRIORITY_ORDER = { critical: 4, high: 3, medium: 2, low: 1 } as const;
const DEFAULT_PRIORITY = PRIORITY_ORDER.medium;

// Helper to format a value for display
export function formatValue(value: any): string {
  if (value === null || value === undefined) {
    return '(empty)';
  }
  if (value === '') {
    return '(empty string)';
  }
  if (Array.isArray(value)) {
    if (value.length === 0) {
      return '[]';
    }
    return `[${value.join(', ')}]`;
  }
  return String(value);
}

// Helper function to sort items by priority and creation date
export function sortByPriorityAndDate(a: WorkItem, b: WorkItem): number {
  // Higher priority comes first (descending order)
  const aPriority = PRIORITY_ORDER[a.priority] ?? DEFAULT_PRIORITY;
  const bPriority = PRIORITY_ORDER[b.priority] ?? DEFAULT_PRIORITY;
  const priorityDiff = bPriority - aPriority;
  if (priorityDiff !== 0) return priorityDiff;
  // If priorities are equal, sort by creation time (oldest first, ascending order)
  return new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
}

export interface HierarchyOrderHost {
  getAllOrderedByHierarchySortIndex: () => WorkItem[];
}

/**
 * Build a comparator that orders `WorkItem`s by the canonical hierarchy
 * sort-index order (see `orderByHierarchySortIndex`).
 *
 * Extracted from `wl list` (WL-0MVI0HX58009JJRF) so the consolidated
 * `wl worklist` read can order its `db.list()` subsets identically without
 * forking the ordering logic. Items absent from the hierarchy ordering
 * (should not happen in practice) fall back to {@link sortByPriorityAndDate}.
 */
export function createHierarchyOrderComparator(
  db: HierarchyOrderHost,
): (a: WorkItem, b: WorkItem) => number {
  const ordered = db.getAllOrderedByHierarchySortIndex();
  const positions = new Map(ordered.map((item, index) => [item.id, index]));
  return (a, b) => {
    const aPos = positions.get(a.id);
    const bPos = positions.get(b.id);
    if (aPos === undefined && bPos === undefined) {
      return sortByPriorityAndDate(a, b);
    }
    if (aPos === undefined) return 1;
    if (bPos === undefined) return -1;
    if (aPos !== bPos) return aPos - bPos;
    return sortByPriorityAndDate(a, b);
  };
}

export function sortByPriorityDateAndId(a: WorkItem, b: WorkItem): number {
  const byPriorityAndDate = sortByPriorityAndDate(a, b);
  if (byPriorityAndDate !== 0) return byPriorityAndDate;
  return a.id.localeCompare(b.id);
}

// Format title and id with consistent coloring: both title and id by priority
export function formatTitleAndId(item: WorkItem, prefix: string = ''): string {
  return `${prefix}${renderTitle(item)} ${theme.text.muted('-')} ${renderPriorityColouredId(item.id, item.priority)}${notStartedSuffix(item)}`;
}

// Render a work item ID coloured by priority (same as title, unknown falls back to medium/yellow)
function renderPriorityColouredId(id: string, priority?: string): string {
  const colorFn = titleColorForPriority(priority);
  return colorFn(id);
}

// Format only the title (consistent color)
export function formatTitleOnly(item: WorkItem): string {
  return renderTitle(item);
}

// Return chalk function appropriate for a given priority (for console output)
// Priority colours: critical → red, high → orange, medium → yellow, low → white
function titleColorForPriority(priority?: string): (text: string) => string {
  const p = (priority || '').toLowerCase().trim();
  switch (p) {
    case 'critical':
      return theme.priority.critical;
    case 'high':
      return theme.priority.high;
    case 'medium':
      return theme.priority.medium;
    case 'low':
      return theme.priority.low;
    default:
      // Unknown/missing priority falls back to medium/yellow
      return theme.priority.medium;
  }
}

// Render a work item title coloured by priority.
// Blocked items show their natural priority colour — no unconditional red override.
// Unknown priority falls back to medium/yellow.
function renderTitle(item: WorkItem, prefix: string = ''): string {
  const colorFn = titleColorForPriority(item.priority || undefined);
  return colorFn(prefix + item.title);
}

// Helper to display work items in a tree structure
/**
 * @deprecated Use `displayItemTreeWithFormat(items, db, format)` which delegates
 * to the human formatter and keeps `list` and `show` outputs consistent.
 */
export function displayItemTree(items: WorkItem[]): void {
  walkItemTree(items, {
    sortRootItems: list => list.slice().sort(sortByPriorityAndDate),
    sortChildItems: list => list.slice().sort(sortByPriorityDateAndId),
    render: (item, { indent, isLast, inheritedStage }) => {
      const prefix = indent + (isLast ? '└── ' : '├── ');
      console.log(formatTitleAndId(item, prefix));

      const detailIndent = indent + (isLast ? '    ' : '│   ');
      const effectiveStage = item.stage ?? inheritedStage;
      const statusSummary = effectiveStage
        ? `Status: ${item.status} · Stage: ${effectiveStage} | Priority: ${item.priority}`
        : `Status: ${item.status} | Priority: ${item.priority}`;
      console.log(`${detailIndent}${statusSummary}`);
      console.log(`${detailIndent}Risk: ${item.risk || '—'}`);
      console.log(`${detailIndent}Effort: ${item.effort || '—'}`);
      if (item.assignee) console.log(`${detailIndent}Assignee: ${item.assignee}`);
      if (item.tags.length > 0) console.log(`${detailIndent}Tags: ${item.tags.join(', ')}`);
    }
  });
}

/**
 * Per-item options for {@link humanFormatWorkItem}.
 *
 * `acceptanceCriteria` is the item's position-ordered rows from the
 * `acceptance_criteria` table (WL-0MWXJH2DA007IGC2). When present and non-empty
 * the formatter renders a dedicated `## Acceptance Criteria` section and drops
 * the item's own description AC block so the criteria are not shown twice.
 */
export interface WorkItemFormatOptions {
  acceptanceCriteria?: AcceptanceCriterion[];
}

/** Options shared by the tree renderers. */
export interface DisplayTreeOptions {
  /** Acceptance-criteria rows keyed by the displayed item's id. */
  acceptanceCriteriaByItemId?: Map<string, AcceptanceCriterion[]>;
}

/**
 * Remove the `## Acceptance Criteria` section(s) from a description.
 *
 * Mirrors the section boundaries of `extractAcceptanceCriteria`: the section
 * starts at any heading matching `#+ Acceptance Criteria` and ends at the next
 * level-2 heading (or the end of the description). Only the heading and its
 * body are removed; all other lines are preserved and the boundary is
 * collapsed to a single blank line. Used by `wl show` so the rendered
 * description does not repeat criteria the table already owns while the strip
 * migration (WL-0MWXJHABR009PRVP) has not yet removed the prose.
 */
export function stripAcceptanceCriteriaSection(description: string): string {
  const acHeaderRe = /^#+\s+Acceptance\s+Criteria/i;
  const nextSectionRe = /^##\s+/;
  const lines = description.split('\n');
  const kept: string[] = [];
  let index = 0;
  while (index < lines.length) {
    if (!acHeaderRe.test(lines[index].trim())) {
      kept.push(lines[index]);
      index += 1;
      continue;
    }
    // Skip the heading and its body up to (but not including) the next H2.
    index += 1;
    while (index < lines.length && !nextSectionRe.test(lines[index].trim())) {
      index += 1;
    }
    // Collapse the blank lines the removed section left at the boundary.
    while (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
    if (kept.length > 0 && index < lines.length) kept.push('');
  }
  return kept.join('\n');
}

/** Render a position-ordered criteria list as a human-readable section. */
function formatAcceptanceCriteriaSection(criteria: AcceptanceCriterion[]): string {
  const lines: string[] = ['## Acceptance Criteria', ''];
  criteria.forEach((criterion, index) => {
    lines.push(`${index + 1}. [${criterion.status}] ${criterion.text}`);
    if (criterion.originalText) lines.push(`   original: ${criterion.originalText}`);
    if (criterion.modificationJustification) {
      lines.push(`   justification: ${criterion.modificationJustification}`);
    }
  });
  return lines.join('\n');
}

// Display work items using the human formatter but preserve tree hierarchy.
//
// `preserveOrder` (WL-0MUWDW0N6003KF6G): when true, the caller has already
// applied a deliberate display order (e.g. the in_review 6-bucket predicate in
// `list.ts`) and the default position-based re-sort must NOT discard it. The
// passed array order is preserved for both root items and children.
export function displayItemTreeWithFormat(items: WorkItem[], db: WorklogDatabase | null, format: string, preserveOrder: boolean = false, options?: DisplayTreeOptions): void {
  const itemIds = new Set(items.map(i => i.id));
  const orderedItems = db
    ? db.getAllOrderedByHierarchySortIndex().filter(item => itemIds.has(item.id))
    : null;
  const sortChildren = (list: WorkItem[]): WorkItem[] => {
    if (preserveOrder) {
      return list.slice();
    }
    if (!orderedItems) {
      return list.slice().sort(sortByPriorityAndDate);
    }
    const positions = new Map(orderedItems.map((item, index) => [item.id, index]));
    return list
      .slice()
      .sort((a, b) => {
        const aPos = positions.get(a.id);
        const bPos = positions.get(b.id);
        if (aPos === undefined && bPos === undefined) {
          return sortByPriorityAndDate(a, b);
        }
        if (aPos === undefined) return 1;
        if (bPos === undefined) return -1;
        if (aPos !== bPos) return aPos - bPos;
        return sortByPriorityAndDate(a, b);
      });
  };

  walkItemTree(items, {
    sortRootItems: sortChildren,
    sortChildItems: sortChildren,
    render: (item, { indent, isLast, inheritedStage }) => {
      const prefix = indent + (isLast ? '└── ' : '├── ');
      const detailIndent = indent + (isLast ? '    ' : '│   ');

      // If the item doesn't have an explicit stage, fall back to an inherited stage
      const displayItem = Object.assign({}, item, { stage: item.stage ?? inheritedStage });
      // Normalize empty-string stage to explicit empty so downstream logic can detect it
      if (displayItem.stage === '') {
        // keep as empty string to signal 'Undefined' label
      }
      const formatted = humanFormatWorkItem(displayItem, db, format, {
        acceptanceCriteria: options?.acceptanceCriteriaByItemId?.get(displayItem.id),
      });
      const lines = formatted.split('\n');
      // First line gets the tree marker prefix
      console.log(prefix + lines[0]);
      // Subsequent lines align under the detail indent
      for (let i = 1; i < lines.length; i++) {
        console.log(detailIndent + lines[i]);
      }
    }
  });
}

/**
 * Render the same tree output as `displayItemTreeWithFormat` but return it as
 * a single string instead of printing directly. This is useful when callers
 * wish to pipe the output through a pager or otherwise capture it.
 */
export function displayItemTreeWithFormatToString(items: WorkItem[], db: WorklogDatabase | null, format: string, preserveOrder: boolean = false, options?: DisplayTreeOptions): string {
  const outLines: string[] = [];
  const itemIds = new Set(items.map(i => i.id));
  const orderedItems = db
    ? db.getAllOrderedByHierarchySortIndex().filter(item => itemIds.has(item.id))
    : null;
  const sortChildren = (list: WorkItem[]): WorkItem[] => {
    if (preserveOrder) {
      return list.slice();
    }
    if (!orderedItems) {
      return list.slice().sort(sortByPriorityAndDate);
    }
    const positions = new Map(orderedItems.map((item, index) => [item.id, index]));
    return list
      .slice()
      .sort((a, b) => {
        const aPos = positions.get(a.id);
        const bPos = positions.get(b.id);
        if (aPos === undefined && bPos === undefined) {
          return sortByPriorityAndDate(a, b);
        }
        if (aPos === undefined) return 1;
        if (bPos === undefined) return -1;
        if (aPos !== bPos) return aPos - bPos;
        return sortByPriorityAndDate(a, b);
      });
  };

  walkItemTree(items, {
    sortRootItems: sortChildren,
    sortChildItems: sortChildren,
    render: (item, { indent, isLast, inheritedStage }) => {
      const prefix = indent + (isLast ? '└── ' : '├── ');
      const detailIndent = indent + (isLast ? '    ' : '│   ');

      const displayItem = Object.assign({}, item, { stage: item.stage ?? inheritedStage });
      if (displayItem.stage === '') {
        // keep as empty string to signal 'Undefined' label
      }
      const formatted = humanFormatWorkItem(displayItem, db, format, {
        acceptanceCriteria: options?.acceptanceCriteriaByItemId?.get(displayItem.id),
      });
      const lines = formatted.split('\n');
      outLines.push(prefix + lines[0]);
      for (let i = 1; i < lines.length; i++) {
        outLines.push(detailIndent + lines[i]);
      }
    }
  });

  return outLines.join('\n');
}

type TreeRenderContext = {
  indent: string;
  isLast: boolean;
  inheritedStage?: string;
};

type WalkTreeOptions = {
  sortRootItems: (items: WorkItem[]) => WorkItem[];
  sortChildItems: (items: WorkItem[]) => WorkItem[];
  render: (item: WorkItem, context: TreeRenderContext) => void;
};

function walkItemTree(items: WorkItem[], options: WalkTreeOptions): void {
  const itemIds = new Set(items.map(item => item.id));
  const childrenByParent = new Map<string | null, WorkItem[]>();

  for (const item of items) {
    const parentKey = item.parentId && itemIds.has(item.parentId) ? item.parentId : null;
    const list = childrenByParent.get(parentKey) ?? [];
    list.push(item);
    childrenByParent.set(parentKey, list);
  }

  const rootItems = options.sortRootItems(childrenByParent.get(null) ?? []);

  const visit = (item: WorkItem, indent: string, isLast: boolean, inheritedStage?: string) => {
    options.render(item, { indent, isLast, inheritedStage });

    const detailIndent = indent + (isLast ? '    ' : '│   ');
    const effectiveStage = item.stage ?? inheritedStage;
    const children = childrenByParent.get(item.id);
    if (!children || children.length === 0) return;

    const orderedChildren = options.sortChildItems(children);
    orderedChildren.forEach((child, index) => {
      const last = index === orderedChildren.length - 1;
      visit(child, detailIndent, last, effectiveStage);
    });
  };

  rootItems.forEach((item, index) => {
    const isLastItem = index === rootItems.length - 1;
    visit(item, '', isLastItem, undefined);
  });
}

// Helper to apply color to audit excerpt based on readiness status
// Redaction must happen BEFORE applying color
function colorizeAuditExcerpt(auditText: string): string {
  const firstLine = auditText.split(/\r?\n/, 1)[0];
  if (firstLine.includes('Ready to close: Yes')) {
    return theme.text.readyYes(firstLine);
  }
  return theme.text.readyNo(firstLine);
}

/**
 * Format an array of [label, value] pairs as a markdown table string.
 *
 * Pipe characters (`|`) in values are escaped to `\|` to prevent markdown
 * table rendering issues. The table has two columns: "Field" and "Value".
 *
 * @param rows - Array of [label, value] tuples to render in the table
 * @returns The markdown table as a string (without trailing newline)
 */
function formatMetadataTable(rows: Array<[string, string]>): string {
  if (rows.length === 0) return '';
  // Escape pipe characters in values to prevent markdown table breakage
  const escaped = rows.map(([label, value]) => {
    const escapedValue = value.replace(/\|/g, '\\|');
    return [label, escapedValue] as [string, string];
  });

  const fieldWidth = Math.max(...escaped.map(([l]) => l.length), 5); // min 5 for "Field"
  const lines: string[] = [];
  lines.push(`| ${'Field'.padEnd(fieldWidth)} | Value |`);
  lines.push(`| ${'-'.repeat(fieldWidth)} | ----- |`);
  for (const [label, value] of escaped) {
    lines.push(`| ${label.padEnd(fieldWidth)} | ${value} |`);
  }
  return lines.join('\n');
}

// Standard human formatter: supports 'summary' | 'concise' | 'normal' | 'full' | 'raw' | 'markdown' | 'auto'
export function humanFormatWorkItem(item: WorkItem, db: WorklogDatabase | null, format: string | undefined, options?: WorkItemFormatOptions): string {
  // Load config once and reuse for both humanDisplay and cliFormatMarkdown
  const config = loadConfig();

  // Table-backed acceptance criteria (WL-0MWXJH2DA007IGC2). When the item has
  // rows, the description's own AC block is dropped so the criteria are not
  // rendered twice while the strip migration has not yet removed the prose.
  const acceptanceCriteria = options?.acceptanceCriteria ?? [];
  const hasAcceptanceCriteria = acceptanceCriteria.length > 0;
  const description = hasAcceptanceCriteria && item.description
    ? stripAcceptanceCriteriaSection(item.description)
    : item.description;

  // Read audit result from the dedicated table (sole source of truth)
  const auditResult = db ? db.getAuditResult(item.id) : null;

  // Resolve 'auto' and 'markdown' format values
  let fmt = (format || config?.humanDisplay || 'full').toLowerCase();
  let markdownEnabled = false;

  // Track if the format explicitly disables or enables markdown rendering.
  // These flags prevent config from overriding explicit CLI choices.
  let explicitDisabled = false;
  let explicitAuto = false;

  // 'markdown' format means: render full output through the markdown renderer
  if (fmt === 'markdown') {
    fmt = 'full';
    markdownEnabled = true;
  }
  // 'auto' means: use markdown rendering if TTY, otherwise plain full
  if (fmt === 'auto') {
    fmt = 'full';
    explicitAuto = true;
  }
  // 'text' or 'plain' format means: plain text, no markdown
  if (fmt === 'text' || fmt === 'plain') {
    fmt = 'full';
    explicitDisabled = true;
  }

  // Use the shared precedence resolver when no explicit markdown/plain/text/auto
  // flag was specified. This preserves the CLI > config > auto-detect chain.
  if (!markdownEnabled && !explicitDisabled && !explicitAuto) {
    const resolved = resolveMarkdownEnabled({
      format: undefined, // format is already resolved into fmt/explicit flags above
      cliFormatMarkdown: config?.cliFormatMarkdown,
    });
    if (resolved === true) {
      markdownEnabled = true;
    } else if (resolved === false) {
      markdownEnabled = false;
    } else {
      // undefined: auto-detect from TTY
      markdownEnabled = isTty();
    }
  }

  
  const rules = loadStatusStageRules();

  // Helper to format status line with icon
  const formatStatusWithIcon = (status: string): string => {
    const icon = statusIcon(status, { noIcons: !iconsEnabled() });
    const fallback = statusFallback(status);
    const label = getStatusLabel(status, rules) || status;
    // If noIcons mode, icon already returned the fallback text - just show label + fallback
    // Otherwise show icon + label + fallback (icon for visual, fallback for copy/paste)
    if (icon === fallback) {
      return `${label} ${fallback}`;
    }
    return icon ? `${icon} ${label} ${fallback}` : label;
  };

  // Helper to format priority line with icon
  const formatPriorityWithIcon = (priority: string): string => {
    const icon = priorityIcon(priority, { noIcons: !iconsEnabled() });
    const fallback = priorityFallback(priority);
    // If noIcons mode, icon already returned the fallback text - just show priority + fallback
    // Otherwise show icon + priority + fallback (icon for visual, fallback for copy/paste)
    if (icon === fallback) {
      return `${priority} ${fallback}`;
    }
    return icon ? `${icon} ${priority} ${fallback}` : priority;
  };

  const lines: string[] = [];

  // summary: truly minimal - just title, status, priority
  if (fmt === 'summary') {
    const lines: string[] = [];
    lines.push(`${formatTitleOnly(item)} ${renderPriorityColouredId(item.id, item.priority)}${notStartedSuffix(item)}`);
    const sLine = formatStatusWithIcon(item.status);
    lines.push(`Status: ${sLine} | Priority: ${formatPriorityWithIcon(item.priority)}`);
    return lines.join('\n');
  }

  if (fmt === 'raw') {
    return JSON.stringify(item, null, 2);
  }

    if (fmt === 'concise') {
      const lines: string[] = [];
      // First line: title + id (compact)
      lines.push(`${formatTitleOnly(item)} ${renderPriorityColouredId(item.id, item.priority)}${notStartedSuffix(item)}`);
    // Build metadata as a markdown table (Status, SortIndex, Risk, Effort, Parent, Assignee, Audit, Tags)
    const metaRows: Array<[string, string]> = [];
    if (item.stage !== undefined) {
      const stageLabel = item.stage === '' ? getStageLabel('', rules) || 'Undefined' : getStageLabel(item.stage, rules) || item.stage;
      metaRows.push(['Status', `${formatStatusWithIcon(item.status)} · Stage: ${stageLabel} | Priority: ${formatPriorityWithIcon(item.priority)}`]);
    } else {
      metaRows.push(['Status', `${formatStatusWithIcon(item.status)} | Priority: ${formatPriorityWithIcon(item.priority)}`]);
    }
    metaRows.push(['SortIndex', String(item.sortIndex)]);
    metaRows.push(['Risk', item.risk || '—']);
    metaRows.push(['Effort', item.effort || '—']);
    if (item.parentId) metaRows.push(['Parent', item.parentId]);
    if (item.assignee) metaRows.push(['Assignee', item.assignee]);
    if (auditResult) {
      const raw = String(auditResult.summary || '');
      const redacted = redactAuditText(raw);
      const colorized = colorizeAuditExcerpt(redacted);
      metaRows.push(['Audit', colorized]);
    }
    if (item.tags && item.tags.length > 0) metaRows.push(['Tags', item.tags.join(', ')]);
    lines.push(formatMetadataTable(metaRows));
    // Non-blocking warning after the table (if applicable)
    if (auditResult && !auditResult.readyToClose && !auditResult.summary?.startsWith('Ready to close:')) {
      lines.push(`Warning: Audit claim could not be verified (Missing Criteria)`);
    }
    return lines.join('\n');
  }

  // normal output
  if (fmt === 'normal') {
    // Build metadata as a markdown table (ID, Title, Status, SortIndex, Risk, Effort, Assignee, Audit, Parent)
    const metaRows: Array<[string, string]> = [];
    metaRows.push(['ID', renderPriorityColouredId(item.id, item.priority)]);
    metaRows.push(['Title', `${formatTitleOnly(item)}${notStartedSuffix(item)}`]);
    if (item.stage !== undefined) {
      const stageLabel = item.stage === '' ? getStageLabel('', rules) || 'Undefined' : getStageLabel(item.stage, rules) || item.stage;
      metaRows.push(['Status', `${formatStatusWithIcon(item.status)} · Stage: ${stageLabel} | Priority: ${formatPriorityWithIcon(item.priority)}`]);
    } else {
      metaRows.push(['Status', `${formatStatusWithIcon(item.status)} | Priority: ${formatPriorityWithIcon(item.priority)}`]);
    }
    metaRows.push(['SortIndex', String(item.sortIndex)]);
    metaRows.push(['Risk', item.risk || '—']);
    metaRows.push(['Effort', item.effort || '—']);
    if (item.assignee) metaRows.push(['Assignee', item.assignee]);
    if (auditResult) {
      const raw = String(auditResult.summary || '');
      const redacted = redactAuditText(raw);
      const colorized = colorizeAuditExcerpt(redacted);
      metaRows.push(['Audit', colorized]);
    }
    if (item.parentId) metaRows.push(['Parent', item.parentId]);
    if (item.tags && item.tags.length > 0) metaRows.push(['Tags', item.tags.join(', ')]);
    lines.push(formatMetadataTable(metaRows));
    // Description remains as a separate section below the table
    if (description) lines.push(`Description: ${description}`);
    if (hasAcceptanceCriteria) {
      lines.push('');
      lines.push(formatAcceptanceCriteriaSection(acceptanceCriteria));
    }
    return lines.join('\n');
  }

  // detail-pane: title + description + comments only (metadata is in the metadata pane)
  if (fmt === 'detail-pane') {
    lines.push(renderTitle(item, '# ') + notStartedSuffix(item));

    if (description) {
      lines.push('');
      lines.push('## Description');
      lines.push('');
      lines.push(description);
    }

    if (hasAcceptanceCriteria) {
      lines.push('');
      lines.push(formatAcceptanceCriteriaSection(acceptanceCriteria));
    }

    if (db) {
      const comments = db.getCommentsForWorkItem(item.id);
      if (comments.length > 0) {
        lines.push('');
        lines.push('## Comments');
        lines.push('');
        for (const c of comments) {
          lines.push(`  ${c.author} at ${c.createdAt}`);
          lines.push(`    ${c.comment}`);
        }
      }
    }

    return lines.join('\n');
  }

  // full output
  lines.push(renderTitle(item, '# ') + notStartedSuffix(item));
  lines.push('');
  const issueTypeLabel = item.issueType && item.issueType.trim() !== '' ? item.issueType : 'unknown';
  // Build status/priority line with icons
  const statusPriorityValue = item.stage !== undefined
    ? `${formatStatusWithIcon(item.status)} · Stage: ${item.stage === '' ? getStageLabel('', rules) || 'Undefined' : getStageLabel(item.stage, rules) || item.stage} | Priority: ${formatPriorityWithIcon(item.priority)}`
    : `${formatStatusWithIcon(item.status)} | Priority: ${formatPriorityWithIcon(item.priority)}`;
  // Build metadata as a markdown table
  const frontmatter: Array<[string, string]> = [
    ['ID', renderPriorityColouredId(item.id, item.priority)],
    ['Status', statusPriorityValue],
    ['Type', issueTypeLabel],
    ['SortIndex', String(item.sortIndex)]
  ];
  frontmatter.push(['Risk', item.risk || '—']);
  frontmatter.push(['Effort', item.effort || '—']);
  // A scheduled item shows the instant it becomes eligible. An unscheduled
  // item's `startOn` is its `createdAt`, so the row is omitted to keep the
  // output stable for every pre-existing item (WL-0MWMGEREG002L2YA). The
  // comparison is by instant, not by string, so a legacy `createdAt` written
  // in a non-canonical form is still recognised as "no schedule".
  if (item.startOn && Date.parse(item.startOn) !== Date.parse(item.createdAt)) {
    frontmatter.push(['Starts', item.startOn]);
  }
  if (item.assignee) frontmatter.push(['Assignee', item.assignee]);
  if (item.parentId) frontmatter.push(['Parent', item.parentId]);
  if (item.tags && item.tags.length > 0) frontmatter.push(['Tags', item.tags.join(', ')]);
  lines.push(formatMetadataTable(frontmatter));

  if (description) {
    lines.push('');
    lines.push('## Description');
    lines.push('');
    lines.push(description);
  }

  if (hasAcceptanceCriteria) {
    lines.push('');
    lines.push(formatAcceptanceCriteriaSection(acceptanceCriteria));
  }

  if (db) {
      // Ensure comments are presented newest-first in human output as well.
      const comments = db.getCommentsForWorkItem(item.id);
      if (comments.length > 0) {
        lines.push('');
        lines.push('## Comments');
        lines.push('');
        for (const c of comments) {
          // IDs are internal-only for human display; omit them here per WL-0MKZ5IR3H0O4M8GD.
          lines.push(`  ${c.author} at ${c.createdAt}`);
          lines.push(`    ${c.comment}`);
        }
      }
    }

  if (auditResult) {
    lines.push('');
    lines.push('## Audit');
    lines.push('');
    lines.push(`Ready to close: ${auditResult.readyToClose ? 'Yes' : 'No'}`);
    lines.push(`Audited at: ${auditResult.auditedAt}`);
    if (auditResult.author) lines.push(`Author: ${auditResult.author}`);
    if (auditResult.summary) {
      const redacted = redactAuditText(auditResult.summary);
      const colorizedFirstLine = colorizeAuditExcerpt(redacted);
      const remainingLines = redacted.split(/\r?\n/).slice(1).join('\n');
      const coloredText = remainingLines ? `${colorizedFirstLine}\n${remainingLines}` : colorizedFirstLine;
      lines.push('');
      lines.push(coloredText);
    }
  }

  const result = lines.join('\n');

  // If markdown rendering is enabled, render the full output through the CLI renderer
  if (markdownEnabled) {
    return renderCliMarkdown(result, { formatAsMarkdown: true });
  }

  return result;
}

// Resolve final format choice: CLI override > provided > config > default
export function resolveFormat(program: Command, provided?: string): string {
  const cliFormat = program.opts().format;
  if (cliFormat && typeof cliFormat === 'string' && cliFormat.trim() !== '') return cliFormat;
  if (provided && provided.trim() !== '') return provided;
  return loadConfig()?.humanDisplay || 'full';
}

// Human renderer for projected (field-selected) items. Renders each requested
// field as `key: value` lines so `--fields` yields concise display while still
// remaining human-readable.
export function humanFormatProjected(projected: Record<string, unknown>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(projected)) {
    const formatted = Array.isArray(value)
      ? value.join(', ')
      : String(value ?? '');
    lines.push(`${key}: ${formatted}`);
  }
  return lines.join('\n');
}

// Human formatter for comments
export function humanFormatComment(comment: Comment, format?: string): string {
  const fmt = (format || loadConfig()?.humanDisplay || 'full').toLowerCase();
  if (fmt === 'raw') return JSON.stringify(comment, null, 2);
  if (fmt === 'concise') {
    const excerpt = comment.comment.split('\n')[0];
    return `${theme.text.muted('[' + comment.id + ']')} ${comment.author} - ${excerpt}`;
  }

  const lines: string[] = [];
  lines.push(`ID:      ${theme.text.muted(comment.id)}`);
  lines.push(`Author:  ${comment.author}`);
  lines.push(`Created: ${comment.createdAt}`);
  lines.push('');
  lines.push(comment.comment);
  if (comment.references && comment.references.length > 0) {
    lines.push('');
    lines.push(`References: ${comment.references.join(', ')}`);
  }
  return lines.join('\n');
}

// Display detailed conflict information with color coding
export function displayConflictDetails(
  result: SyncResult,
  mergedItems: WorkItem[],
  options?: { repoUrl?: string }
): void {
  if (result.conflictDetails.length === 0) {
    console.log('\n' + theme.text.success('✓ No conflicts detected'));
    return;
  }

  console.log('\n' + theme.text.strong('Conflict Resolution Details:'));
  if (options?.repoUrl) {
    console.log(theme.text.muted(options.repoUrl));
  }
  console.log(theme.text.muted('━'.repeat(80)));
  
  const itemsById = new Map(mergedItems.map(item => [item.id, item]));
  
  result.conflictDetails.forEach((conflict: any, index: number) => {
    const workItem = itemsById.get(conflict.itemId);
    const displayText = workItem ? `${formatTitleOnly(workItem)} (${conflict.itemId})` : conflict.itemId;
    console.log(theme.text.strong(`\n${index + 1}. Work Item: ${displayText}`));
    
    if (conflict.conflictType === 'same-timestamp') {
      console.log(theme.text.warning(`   Same timestamp (${conflict.localUpdatedAt}) - merged deterministically`));
    } else {
      console.log(`   Local updated: ${conflict.localUpdatedAt || 'unknown'}`);
      console.log(`   Remote updated: ${conflict.remoteUpdatedAt || 'unknown'}`);
    }
    
    console.log();
    
    conflict.fields.forEach((field: any) => {
      console.log(theme.text.strong(`   Field: ${field.field}`));
      
      if (field.chosenSource === 'merged') {
        console.log(theme.text.info(`     Local:  ${formatValue(field.localValue)}`));
        console.log(theme.text.info(`     Remote: ${formatValue(field.remoteValue)}`));
        console.log(theme.text.success(`     Merged: ${formatValue(field.chosenValue)}`));
      } else {
        if (field.chosenSource === 'local') {
          console.log(theme.text.success(`   ✓ Local:  ${formatValue(field.localValue)}`));
          console.log(theme.text.error(`   ✗ Remote: ${formatValue(field.remoteValue)}`));
        } else {
          console.log(theme.text.error(`   ✗ Local:  ${formatValue(field.localValue)}`));
          console.log(theme.text.success(`   ✓ Remote: ${formatValue(field.remoteValue)}`));
        }
      }

      console.log(theme.text.muted(`     Reason: ${field.reason}`));
      console.log();
    });
  });

  console.log(theme.text.muted('━'.repeat(80)));
}

// ── JSON response shape helpers ──────────────────────────────────────
// These helpers standardize the top-level JSON shape returned by all `wl`
// commands when --json mode is active. The consistent shape reduces
// fragility in consuming scripts and the TUI.

/**
 * Wrap any command output in a standard success/error envelope.
 *
 * All commands using --json should ensure their top-level JSON shape
 * follows the pattern: `{ success: true/false, ...data }`.
 */
export function wrapJsonResponse<T extends Record<string, unknown> = Record<string, unknown>>(
  data: T,
  success: boolean = true
): { success: boolean } & T {
  return { success, ...data };
}

/**
 * Convenience: wrap an array of work items for an array-returning command.
 *
 * Array-returning commands (list, search, in-progress, recent) should use
 * the shape: `{ success: true, count, workItems: [...] }`.
 */
export function wrapWorkItemsResponse(
  workItems: unknown[],
  extraFields?: Record<string, unknown>
): Record<string, unknown> {
  return {
    success: true,
    count: workItems.length,
    workItems,
    ...extraFields,
  };
}

/**
 * Convenience: wrap a single work item for an object-returning command.
 *
 * Object-returning commands (show, create, update, next single) should use
 * the shape: `{ success: true, workItem: {...}, ...extraFields }`.
 */
export function wrapWorkItemResponse(
  workItem: unknown,
  extraFields?: Record<string, unknown>
): Record<string, unknown> {
  return {
    success: true,
    workItem,
    ...extraFields,
  };
}

// ── File path extraction ──────────────────────────────────────────────

/**
 * Extract file paths from a work item description.
 *
 * Looks for a "Key Files" or "Key Files:" section (case-insensitive, with or without bold markers,
 * and with or without a trailing colon, e.g. `**Key Files:**`, `## Key Files`, `key files:`, `Key Files`)
 * and extracts path-like strings from subsequent bullet list items.
 *
 * A path is considered valid if it:
 * - Contains at least one `/` (indicating a file in a directory)
 * - Ends with a file extension after a `.` (e.g., `.ts`, `.md`, `.json`)
 *
 * Items can be listed with or without backtick formatting.
 *
 * @param description - The work item description text
 * @returns Array of extracted file paths
 */
export function extractFilePaths(description: string): string[] {
  if (!description || description.trim().length === 0) {
    return [];
  }

  const paths: string[] = [];

  // Match the "Key Files:" header (case-insensitive, optional bold markers)
  // Capture everything after the header line until the next section header or end of string
  const keyFilesRegex = /^#{0,3}\s*\*{0,2}key files:?\*{0,2}\s*$/im;
  const match = description.match(keyFilesRegex);

  if (!match) {
    return [];
  }

  const headerIndex = match.index!;
  const afterHeader = description.slice(headerIndex + match[0].length);

  // Split into lines and process each line until we hit another section header
  // or a bold section header (e.g., **Some Section:**)
  const lines = afterHeader.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();

    // Stop if we hit another Markdown heading
    if (/^#{1,3}\s/.test(trimmed)) {
      break;
    }

    // Stop if we hit another bold section header (e.g., **Some Section:**)
    if (/^\*{1,2}\w.*:\*{0,2}\s*$/.test(trimmed) && !/^[-*]\s/.test(trimmed)) {
      break;
    }

    // Stop if we hit another "Key Files:" header (case-insensitive)
    if (/\*{0,2}key files:?\*{0,2}\s*$/i.test(trimmed) && !/^[-*]\s/.test(trimmed)) {
      break;
    }

    // Match bullet items: `- ` or `* ` prefix, with two extraction strategies:
    //
    // 1. Backtick-wrapped path: extract text between backticks (allowing trailing
    //    description after the closing backtick, e.g. `path.ts` — some context).
    // 2. Plain path (no backticks): extract the first space-delimited word as a
    //    path candidate.
    //
    // Note: We try backtick first because a line like `- \`path.ts\` — desc` could
    // have a false-positive plain match on the trailing desc.
    let pathCandidate: string | null = null;
    const backtickMatch = trimmed.match(/^[-*]\s+`([^`]+)`/);
    if (backtickMatch) {
      pathCandidate = backtickMatch[1].trim();
    } else {
      // No backticks — try to extract the first word after the bullet marker
      const plainMatch = trimmed.match(/^[-*]\s+([^\s]+)/);
      if (plainMatch) {
        pathCandidate = plainMatch[1].trim();
      }
    }

    if (!pathCandidate) continue;

    // Validate that it looks like a file path
    if (isFilePath(pathCandidate)) {
      paths.push(pathCandidate);
    }
  }

  return paths;
}

/**
 * Check if a string looks like a valid file path.
 *
 * A valid path contains at least one `/` and has a file extension.
 * Rejects URLs (http://, https://) and known non-path patterns.
 */
function isFilePath(candidate: string): boolean {
  // Reject URLs
  if (/^https?:\/\//i.test(candidate)) return false;
  if (!candidate.includes('/')) return false;
  // Must have a file extension (dot followed by alphanumeric chars at the end)
  const extMatch = candidate.match(/\.([a-zA-Z0-9]+)$/);
  if (!extMatch) return false;
  // Ensure the extension is at least 1 character
  return extMatch[1].length >= 1;
}

// ── Grouping types ────────────────────────────────────────────────────

/**
 * Input item for grouping — must have an `id`, `stage`, and a list of `filePaths`.
 *
 * Optional audit fields are used for the 6-bucket sort when
 * `stage === 'in_review'` (WL-0MSLPM5ZB003TADT).
 */
export interface GroupableItem {
  id: string;
  stage?: string;
  /** Lifecycle status (`wl` status vocabulary). Used to detect actively-worked
   * items (`status === 'in-progress'`), which drive the intra-band sub-order
   * (WL-0MUY1CSQG007TCYX, WL-0MWMQ6AV6007ZUNK). */
  status?: string;
  filePaths: string[];
  priority?: string;
  // Optional audit fields — used for in_review bucket sort
  needsProducerReview?: boolean;
  auditResult?: boolean | null;
  auditedAt?: string | null;
  updatedAt?: string | null;
  /** Stored content fingerprint from the audit result (WL-0MUBVH5S0008NQ9K). */
  fingerprint?: string | null;
  /** Current content fingerprint for the item, when the caller can compute it. */
  currentFingerprint?: string | null;
}

/**
 * Result of assigning an item to a group.
 * `group` is a 1-indexed integer for ordering.
 * `groupLabel` is a human-readable label for display.
 */
export interface GroupAssignment {
  group: number;
  groupLabel: string;
}
