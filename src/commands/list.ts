/**
 * List command - List work items
 */

import type { PluginContext } from '../plugin-types.js';
import type { ListOptions } from '../cli-types.js';
import type { WorkItem, WorkItemQuery, WorkItemStatus, WorkItemPriority } from '../types.js';
import { pickFields, VALID_FIELDS } from '@worklog/shared/fields';
// Shared soft-delete predicate (WL-0MW7S20IC001F3AP): visibility here and
// mutability in `wl update` must use one definition, so a row is never both
// visible and immutable.
import { isSoftDeleted } from '@worklog/shared/predicates';
import { createListEnricher } from '../list-enrichment.js';
import {
  filterNotStarted,
  markNotStarted,
  resolveNotStartedFilterFromFlags,
  INCLUDE_NOT_STARTED_FLAG,
  STARTS_BEFORE_FLAG,
} from '../not-started.js';
import { displayItemTree, displayItemTreeWithFormat, humanFormatWorkItem, humanFormatProjected, resolveFormat, createHierarchyOrderComparator } from './helpers.js';
import { compareInReviewItems } from './grouping.js';
import { parseFindingKeyOption, FINDING_KEY_FLAG } from '../validators/finding-key.js';

export default function register(ctx: PluginContext): void {
  const { program, output, utils } = ctx;
  
  program
    .command('list')
    .description('List work items')
    .argument('[search]', 'Search term (matches id, title, and description)')
    .option('-s, --status <status>', 'Filter by status')
    .option('-p, --priority <priority>', 'Filter by priority')
    .option('--parent <id>', 'Filter by parent id (direct children only)')
    .option('--root-only', 'Show only root-level items (items without a parent)')
    
    .option('-n, --number <n>', 'Limit the number of items returned')
    .option('--deleted', 'Include deleted items in results')
    .option('--tags <tags>', 'Filter by tags (comma-separated)')
    .option('-a, --assignee <assignee>', 'Filter by assignee')
    .option('--stage <stage>', 'Filter by stage')
    .option(INCLUDE_NOT_STARTED_FLAG, 'Include items whose startOn is in the future (excluded by default)')
    .option(`${STARTS_BEFORE_FLAG} <iso>`, 'Include not-yet-started items starting before this ISO-8601 instant')
    .option(`${FINDING_KEY_FLAG} <key>`, `Filter by exact machine-readable finding identity (WL-0MYA7R9K1006P6UQ): the stable content-based form <rule-or-smell-code>:<repository-relative-path>[:<normalised symbol or code-span digest>], e.g. "complexity:src/foo.ts". Rejected shapes: an absolute path, a .worklog/worktrees/<id>/ prefix, or a trailing :<line> number. Pass "" to select unkeyed items.`)
    .option('--needs-producer-review [value]', 'Filter by needsProducerReview flag (true|false|yes|no; default true when omitted)')
    .option('-f, --fields <fields>', 'Comma-separated list of fields to include in output (id always included)')
    .option('--prefix <prefix>', 'Override the default prefix')
    .option('--no-icons', 'Disable icon rendering for clean text output')
    .action((search: string | undefined, options: ListOptions) => {
      // Apply --no-icons flag by setting env var before any icon functions are called
      if (options.icons === false) {
        process.env.WL_NO_ICONS = '1';
      }
      utils.requireInitialized();
      const db = utils.getDatabase(options?.prefix);

      // Parse and validate --fields (comma-separated). Unknown field names are
      // rejected loudly before any query runs, listing the valid vocabulary.
      let requestedFields: string[] | undefined;
      if (options.fields !== undefined && options.fields !== '') {
        requestedFields = options.fields.split(',').map(f => f.trim()).filter(Boolean);
        const unknown = requestedFields.filter(f => !VALID_FIELDS.includes(f as (typeof VALID_FIELDS)[number]));
        if (unknown.length > 0) {
          // id is always included regardless of request, so omit it from the
          // valid-fields list shown in the error message.
          const validFieldsList = VALID_FIELDS.filter(f => f !== 'id').join(', ');
          const fieldsError = `Unknown fields: ${unknown.join(', ')}. Valid fields: ${validFieldsList}`;
          output.error(fieldsError, { success: false, error: fieldsError, message: fieldsError });
          process.exit(1);
        }
      }
      
      const query: WorkItemQuery = {};
      if (options.status) {
        const validStatuses = ['open', 'in-progress', 'completed', 'blocked', 'deleted', 'input-needed'];
        const statuses = options.status.split(',').map(s => s.trim());
        for (const s of statuses) {
          const normalized = s.replace(/_/g, '-');
          if (!validStatuses.includes(normalized)) {
            output.error(`Invalid status value: ${s}. Valid values: ${validStatuses.join(', ')}`, { success: false, error: 'invalid-arg' });
            process.exit(1);
          }
        }
        query.status = statuses.map(s => s.replace(/_/g, '-') as WorkItemStatus);
      }
      if (options.priority) query.priority = options.priority as WorkItemPriority;
      if (options.rootOnly && options.parent) {
        output.error('--root-only and --parent cannot be used together', { success: false, error: '--root-only and --parent cannot be used together' });
        process.exit(1);
      }
      if (options.rootOnly) {
        query.rootOnly = true;
      }
      if (options.parent) {
        const normalizedParentId = utils.normalizeCliId(options.parent, options.prefix) || options.parent;
        const parent = db.get(normalizedParentId);
        if (!parent) {
          output.error(`Work item not found: ${normalizedParentId}`, { success: false, error: `Work item not found: ${normalizedParentId}` });
          process.exit(1);
        }
        query.parentId = normalizedParentId;
      }
      
      if (options.tags) {
        query.tags = options.tags.split(',').map((t: string) => t.trim());
      }
      if (options.assignee) query.assignee = options.assignee;
      if (options.stage) query.stage = options.stage;
      // `--finding-key` (WL-0MYA7R9K1006P6UQ, parent AC4): exact-match filter on
      // the stored `findingKey`. Validated through the shared validator so a
      // malformed value fails loudly instead of matching nothing; a concrete
      // key is resolved through the store's indexed lookup rather than a scan.
      let findingKeyCandidates: WorkItem[] | undefined;
      if (options.findingKey !== undefined) {
        const parsedFindingKey = parseFindingKeyOption(String(options.findingKey ?? ''));
        if (!parsedFindingKey.ok) {
          output.error(parsedFindingKey.message, {
            success: false,
            error: 'invalid-finding-key',
            message: parsedFindingKey.message,
            flag: FINDING_KEY_FLAG,
            value: parsedFindingKey.value,
            reason: parsedFindingKey.reason,
          });
          process.exit(1);
        }
        if (parsedFindingKey.clear) {
          // Blank selects the unkeyed items (stored `findingKey` null).
          query.findingKey = null;
        } else {
          // Served by the indexed store lookup (`idx_workitems_findingKey`).
          findingKeyCandidates = db.getByFindingKey(parsedFindingKey.value);
        }
      }
      if (options.needsProducerReview !== undefined) {
        if (options.needsProducerReview === true) {
          query.needsProducerReview = true;
        } else {
          // Accept common boolean-like CLI values
          const raw = String(options.needsProducerReview).toLowerCase();
          const truthy = ['true', 'yes', '1', ''];
          const falsy = ['false', 'no', '0'];
          if (truthy.includes(raw)) query.needsProducerReview = true;
          else if (falsy.includes(raw)) query.needsProducerReview = false;
          else {
            output.error(`Invalid value for --needs-producer-review: ${options.needsProducerReview}`, { success: false, error: 'invalid-arg' });
            process.exit(1);
          }
        }
      }
      
      let items: WorkItem[];
      if (findingKeyCandidates !== undefined) {
        // The indexed lookup supplied the candidates; the remaining query
        // predicates (status, priority, tags, …) still apply, applied through
        // the store's own `list` so both paths agree on every filter.
        const { findingKey: _omitFindingKey, ...otherQuery } = query;
        const hasOtherPredicates = Object.values(otherQuery).some(v => v !== undefined);
        if (hasOtherPredicates) {
          const allowedIds = new Set(db.list(otherQuery).map(item => item.id));
          items = findingKeyCandidates.filter(item => allowedIds.has(item.id));
        } else {
          items = findingKeyCandidates;
        }
      } else {
        items = db.list(query);
      }

      // Default exclusion of not-yet-started items (`startOn` in the future),
      // with `--include-not-started` / `--starts-before` as the opt-in
      // (WL-0MWMGET8N009KG33). `in-progress` rows are never filtered.
      const notStartedFlags = resolveNotStartedFilterFromFlags(options);
      if (!notStartedFlags.ok) {
        output.error(notStartedFlags.message, {
          success: false,
          error: 'invalid-starts-before',
          message: notStartedFlags.message,
        });
        process.exit(1);
      }
      const notStarted = notStartedFlags.filter;
      items = filterNotStarted(items, notStarted);

      // Apply --number/-n limit when provided (only for human or JSON output)
      const numRequested = options.number ? parseInt(options.number as any, 10) : NaN;
      const limit = Number.isNaN(numRequested) || numRequested < 1 ? undefined : numRequested;

      // By default hide completed items for human-readable output only.
      // When JSON mode is requested return all matching items so callers
      // can decide how to handle completed items programmatically.
      // When an explicit --stage filter is provided, skip this exclusion so
      // that stages commonly associated with completed status (e.g.
      // "in_review", "done") are not silently dropped from human output.
      if (!options.status && !options.stage && !utils.isJsonMode()) {
        items = items.filter(item => item.status !== 'completed');
      }

      // By default exclude deleted items from results unless the user explicitly
      // requests them via the `--deleted` switch. The intent is that deleted
      // items are not part of normal workflows and must be opt-in even for
      // machine-readable (JSON) outputs.
      const includeDeleted = Boolean(options.deleted);
      if (!includeDeleted) {
        // One shared definition of "soft-deleted" (status=deleted OR non-empty
        // deletedBy) so `wl list` agrees with `wl update` (WL-0MW7S20IC001F3AP).
        items = items.filter(item => !isSoftDeleted(item));
      }

      if (search) {
        const lower = String(search).toLowerCase();
        items = items.filter(item => {
          const idMatch = item.id && item.id.toLowerCase().includes(lower);
          const titleMatch = item.title && item.title.toLowerCase().includes(lower);
          const descMatch = item.description && item.description.toLowerCase().includes(lower);
          return Boolean(idMatch || titleMatch || descMatch);
        });
      }
      
      // Sort then apply limit so we return the intended order.
      // For filtered `wl list --stage in_review` apply the 6-bucket predicate
      // (WL-0MSLPM5ZB003TADT) before the shared hierarchy-order fallback.
      const hierarchyComparator = createHierarchyOrderComparator(db);
      const stageFilter = (options.stage || '').toLowerCase().trim().replace(/-/g, '_');
      const isInReviewList = stageFilter === 'in_review';
      // Shared with `wl worklist` (WL-0MVI0IT4S0070G78): audit verdict plus the
      // canonical content fingerprints (WL-0MUN7QWFP0010EQC). A stored
      // fingerprint gets its *current* fingerprint computed so the shared
      // `isAuditFresh` predicate can use the primary content gate instead of
      // the fragile 60 s time gate; items without an audit pay no git cost, and
      // the per-item computation is memoised.
      const enricher = createListEnricher(db);

      // Prepend the 6-bucket sort for in_review lists; the shared
      // hierarchy-order comparator supplies the fallback (position then
      // priority/date) identically for every list, so `wl worklist` subsets
      // match `wl list` ordering (WL-0MVI0HX58009JJRF).
      const inReviewComparator = isInReviewList
        ? (a: WorkItem, b: WorkItem): number =>
            compareInReviewItems(
              { id: a.id, stage: a.stage, priority: a.priority, filePaths: [],
                needsProducerReview: a.needsProducerReview,
                ...enricher.auditFields(a),
                updatedAt: a.updatedAt,
              },
              { id: b.id, stage: b.stage, priority: b.priority, filePaths: [],
                needsProducerReview: b.needsProducerReview,
                ...enricher.auditFields(b),
                updatedAt: b.updatedAt,
              },
            )
        : null;

      const sortedAll = inReviewComparator
        ? items
            .slice()
            .sort((a, b) => {
              const reviewCmp = inReviewComparator(a, b);
              if (reviewCmp !== 0) return reviewCmp;
              return hierarchyComparator(a, b);
            })
        : items.slice().sort(hierarchyComparator);
      const limited = limit ? sortedAll.slice(0, limit) : sortedAll;
      // Mark the items this read shows: JSON carries `notStarted: true`, and
      // the shared title formatter appends the trailing
      // `[not started until …]` marker to text output (AC).
      const markedLimited = markNotStarted(limited, notStarted);

      if (utils.isJsonMode()) {
        // Enrich each work item with the audit verdict, the canonical content
        // fingerprints and the child count (one audit read + one child-count
        // query for the whole list). Consumers (e.g. the Pi TUI extension, the
        // Herdr worklist) rely on this shape for the audit icon (✅/❌/❓) and
        // the audit-freshness gate without an extra round-trip per item.
        const enrichedItems = enricher.enrich(markedLimited);
        // Apply --fields projection when requested (id always included).
        // The projected items drop enrichment fields (auditResult, auditedAt,
        // fingerprint, currentFingerprint, childCount) unless explicitly
        // requested: they are not part of the shared VALID_FIELDS vocabulary,
        // so a projection is a strict subset of the requested fields.
        const jsonItems = requestedFields
          ? enrichedItems.map(item => pickFields(item, requestedFields))
          : enrichedItems;
        output.json({ success: true, count: jsonItems.length, workItems: jsonItems });
      } else {
        if (items.length === 0) {
          console.log('No work items found');
          return;
        }

        const displayItems = markedLimited;
        console.log(`Found ${displayItems.length} work item(s):\n`);
        const format = resolveFormat(program);
        if (requestedFields && format.toLowerCase() !== 'raw' && format.toLowerCase() !== 'concise') {
          // Projected concise human display: render only the requested fields.
          displayItems.forEach((item, index) => {
            console.log(humanFormatProjected(pickFields(item, requestedFields)));
            if (index < displayItems.length - 1) console.log('');
          });
          console.log('');
          return;
        }
        if (format.toLowerCase() === 'concise') {
          console.log('');
          // Use the shared renderer so `list` and `show` produce identical concise output.
          // The human formatter's concise mode now includes the additional fields
          // (Status, Priority, Risk, Effort, Assignee, Tags) so this preserves
          // the richer information previously shown by the legacy tree printer.
          //
          // `preserveOrder` for in_review lists (WL-0MUWDW0N6003KF6G): the
          // 6-bucket predicate already ordered `sortedAll`; without this the
          // renderer's position-based re-sort would silently discard that
          // order and show position (sortIndex) order instead — the exact
          // "medium before high" symptom the work item reports.
          displayItemTreeWithFormat(displayItems, db, format, isInReviewList);
          console.log('');
          return;
        }

        const sortedItems = displayItems;
        console.log('');
        sortedItems.forEach((item, index) => {
          console.log(humanFormatWorkItem(item, null, format));
          if (index < sortedItems.length - 1) console.log('');
        });
        console.log('');
      }
    });
}
