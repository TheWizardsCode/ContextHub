/**
 * Import command - Import work items and comments from JSONL file
 *
 * Lock classification (two-lock model, WL-0MXIHA7JQ000YV4V): `wl import`
 * destroys and replaces the entire database, so it takes the store's MUTATION
 * lock, not the publishing lock. The mutation lock is the same window a sync
 * uses for its snapshot → merge → persist, which is what stops an import from
 * running inside a sync's persist window and being clobbered. Taking the
 * publishing lock instead would exclude syncs but leave the DB replacement
 * racing a sync's local persist. The lock is always the STORE's mutation lock
 * (`dataPath`, the DB being replaced), never the `--file` source being read.
 */

import type { PluginContext } from '../plugin-types.js';
import type { ImportOptions } from '../cli-types.js';
import { importFromJsonl } from '../jsonl.js';
import { withStoreMutationLock } from '../mutation-lock.js';

export default function register(ctx: PluginContext): void {
  const { program, dataPath, output, utils } = ctx;
  
  program
    .command('import')
    .description('Import work items and comments from JSONL file. WARNING: This is a destructive operation that will REPLACE the entire database with only the items in the JSONL file. All existing items, comments, and dependency edges will be deleted. Use the --file option to specify the input path.')
    .option('-f, --file <filepath>', 'Input file path', dataPath)
    .option('--prefix <prefix>', 'Override the default prefix')
    .action((options: ImportOptions) => {
      utils.requireInitialized();
      const filePath = options.file || dataPath;
      // Lock the store being replaced, not the input file: the destructive
      // DB replacement is what must not run inside a sync's persist window.
      withStoreMutationLock(dataPath, () => {
        const db = utils.getDatabase(options.prefix);
        const { items, comments, dependencyEdges, auditResults, acceptanceCriteria } = importFromJsonl(filePath);
        // SAFETY: db.import() is destructive (clears all items before inserting).
        // This is intentional here — the import command replaces the entire
        // database with the contents of the JSONL file.
        const report = db.import(items, dependencyEdges, auditResults);
        db.importComments(comments);
        db.importAcceptanceCriteria(acceptanceCriteria);
        // A corrupt snapshot is restored rather than refused (it may be the
        // only copy available for recovery): cycle-forming parentIds are
        // cleared and each repair is reported here (WL-0MY7ZUGZ10050Q30).
        const warnings = report.repairedParentCycles ?? [];
        
        if (utils.isJsonMode()) {
          output.json({ 
            success: true, 
            message: `Imported ${items.length} work items, ${comments.length} comments, and ${auditResults.length} audit results`,
            itemsCount: items.length,
            commentsCount: comments.length,
            auditCount: auditResults.length,
            file: options.file,
            warnings
          });
        } else {
          console.log(`Imported ${items.length} work items, ${comments.length} comments, and ${auditResults.length} audit results from ${filePath}`);
          for (const warning of warnings) {
            console.warn(warning);
          }
        }
      });
    });
}
