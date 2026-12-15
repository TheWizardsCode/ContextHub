/**
 * Export command - Export work items and comments to JSONL file
 *
 * Lock classification (two-lock model, WL-0MXIHA7JQ000YV4V): `wl export` is a
 * JSONL-transport writer — it writes the same JSONL file a sync exports/pushes
 * — so it takes the store's PUBLISHING lock. That makes it contend with a
 * sync's export/push (and its post-push JSONL delete) instead of with ordinary
 * mutations, which never touch the transport file. It does not take the
 * mutation lock: it performs no read-modify-write of the store and a
 * concurrent mutation is simply not part of this snapshot.
 */

import type { PluginContext } from '../plugin-types.js';
import type { ExportOptions } from '../cli-types.js';
import { exportToJsonlAsync } from '../jsonl.js';
import { withStorePublishLock } from '../mutation-lock.js';

export default function register(ctx: PluginContext): void {
  const { program, dataPath, output, utils } = ctx;
  
  program
    .command('export')
    .description('Export work items and comments to JSONL file. WARNING: This exports the entire database — all items, comments, and dependency edges. Use the --file option to specify the output path.')
    .option('-f, --file <filepath>', 'Output file path', dataPath)
    .option('--prefix <prefix>', 'Override the default prefix')
    .action(async (options: ExportOptions) => {
      utils.requireInitialized();
      const filePath = options.file || dataPath;
      await withStorePublishLock(filePath, async () => {
        const db = utils.getDatabase(options.prefix);
        const items = db.getAll();
        const comments = db.getAllComments();
        const dependencyEdges = db.getAllDependencyEdges();
        const acceptanceCriteria = db.getAllAcceptanceCriteria();

        const progressHandler = (evt: { type: 'progress' | 'done' | 'error'; percent?: number; itemsProcessed?: number; mtimeMs?: number; error?: string }) => {
          if (utils.isJsonMode()) return;
          try {
            if (evt.type === 'progress') {
              const pct = typeof evt.percent === 'number' ? `${evt.percent}%` : '';
              const itemsProcessed = typeof evt.itemsProcessed === 'number' ? ` ${evt.itemsProcessed} processed` : '';
              process.stderr.write(`\rExporting JSONL: ${pct}${itemsProcessed}`);
            } else if (evt.type === 'done') {
              process.stderr.write('\rExport complete.                      \n');
            } else if (evt.type === 'error') {
              process.stderr.write('\rExport error: ' + (evt.error || 'unknown') + '\n');
            }
          } catch {}
        };

        await exportToJsonlAsync(items, comments, filePath, dependencyEdges, [], { onProgress: progressHandler, acceptanceCriteria });
        
        if (utils.isJsonMode()) {
          output.json({ 
            success: true, 
            message: `Exported ${items.length} work items and ${comments.length} comments`,
            itemsCount: items.length,
            commentsCount: comments.length,
            file: options.file
          });
        } else {
          console.log(`Exported ${items.length} work items and ${comments.length} comments to ${filePath}`);
        }
      });
    });
}
