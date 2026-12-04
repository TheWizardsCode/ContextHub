/**
 * init register — command registration and the `wl init` flow for `wl init`.
 *
 * Single responsibility: register the `init` command with Commander, parse and
 * validate its options, and orchestrate the already-initialised or fresh-init
 * flow by delegating every provisioning step to `runProvisioning` in
 * `init.provisioning.ts` and the config/sync primitives to `../config.js` and
 * `init.sync.ts`. Defaults-exports `register` for the `init.ts` barrel
 * (WL-0MW0KE2DO000IK63).
 *
 * Both flows share one provisioning sequence; they differ only in the
 * config/sync asymmetries documented at their call sites and in the
 * presentation flags passed to `runProvisioning` (WL-0MW3MIAML005LSV3).
 *
 * Dependency direction: `../config.js`, `../theme.js`, `init.provisioning.ts`,
 * `init.options.ts`, `init.paths.ts`, `init.sorra-agents.ts` and `init.sync.ts`.
 * This module never imports `init.ts` at runtime.
 */

import type { PluginContext } from '../plugin-types.js';
import type { InitOptions } from '../cli-types.js';
import { initConfig, loadConfig, configExists, isInitialized, readInitSemaphore, writeInitSemaphore, type InitConfigOptions } from '../config.js';
import { theme } from '../theme.js';
import {
  normalizeInitOptions,
  type NormalizedInitOptions,
} from './init.options.js';
import {
  buildInitJsonPayload,
  printSummary,
  runProvisioning,
} from './init.provisioning.js';
import { isSorraAgentsInstalled } from './init.sorra-agents.js';
import { performInitSync } from './init.sync.js';

export default function register(ctx: PluginContext): void {
  const { program, version, dataPath, output } = ctx;

  program
    .command('init')
    .description('Initialize worklog configuration (delegates agent-guidance/workflow setup to the SorraAgents global install when detected)')
    .option('--project-name <name>', 'Project name')
    .option('--prefix <prefix>', 'Issue ID prefix (e.g., WI, PROJ, TASK)')
    .option('--auto-export <yes|no>', 'Auto-export data to JSONL after changes')
    .option('--auto-sync <yes|no>', 'Auto-sync data to git after changes')
    .option('--agents-template <overwrite|append|skip>', 'What to do when AGENTS.md exists (append inserts the global-agents reference above existing content; omit to prompt)')
    .option('--workflow-inline <yes|no>', 'Inline workflow into AGENTS.md when prompted (omit to prompt interactively; no-op when SorraAgents global install is detected)')
    .option('--stats-plugin-overwrite <yes|no>', 'Overwrite existing stats plugin if present (default: no)')
    .action(async (_options: InitOptions) => {
      const argv = process.argv;
      const isJsonMode = program.opts().json || argv.includes('--json');
      const isVerbose = program.opts().verbose === true || argv.includes('--verbose');
      const workflowInlineProvided = argv.includes('--workflow-inline');
      const sorraAgentsDetected = isSorraAgentsInstalled();
      let normalizedOptions: NormalizedInitOptions;
      try {
        normalizedOptions = normalizeInitOptions(_options);
      } catch (error) {
        const message = (error as Error).message;
        if (isJsonMode) {
          output.json({ success: false, error: message });
        } else {
          console.error(`Error: ${message}`);
        }
        process.exit(1);
        return;
      }

      if (configExists()) {
        // Asymmetry (WL-0MW3MIAML005LSV3 AC3): the already-initialised flow
        // creates the semaphore for legacy configs and, in human mode,
        // re-writes it after `initConfig`; the fresh-init flow writes it once.
        if (!isInitialized()) {
          writeInitSemaphore(version);
        }

        const config = loadConfig();
        const initInfo = readInitSemaphore();

        if (isJsonMode) {
          const results = await runProvisioning({
            silent: true,
            existing: true,
            isVerbose,
            sorraAgentsDetected,
            workflowInlineProvided,
            normalizedOptions,
          });
          output.json(buildInitJsonPayload({
            message: 'Configuration already exists',
            version: initInfo?.version || version,
            initializedAt: initInfo?.initializedAt,
            config,
            sorraAgentsDetected,
            results,
          }));
          return;
        }

        try {
          const updatedConfig = await initConfig(config, {
            projectName: normalizedOptions.projectName,
            prefix: normalizedOptions.prefix,
            autoSync: normalizedOptions.autoSync,
          } satisfies InitConfigOptions);
          writeInitSemaphore(version);

          console.log('\n' + theme.text.heading('## Git Sync') + '\n');
          console.log('Syncing database...');

          try {
            await performInitSync(dataPath, updatedConfig?.prefix, false);
          } catch (syncError) {
            console.log('\nSync failed (this is OK for new projects without remote data)');
            console.log(`  ${(syncError as Error).message}`);
          }

          const results = await runProvisioning({
            silent: false,
            existing: true,
            isVerbose,
            sorraAgentsDetected,
            workflowInlineProvided,
            normalizedOptions,
          });

          // Summary of actions
          console.log('\n\n' + theme.text.heading('## Summary') + '\n');
          printSummary(results);
          console.log('\nNote: `wl init` is idempotent and can safely be run again if any options need to be changed.');
          return;
        } catch (error) {
          output.error('Error: ' + (error as Error).message, { success: false, error: (error as Error).message });
          process.exit(1);
        }
      }

      try {
        await initConfig(undefined, {
          projectName: normalizedOptions.projectName,
          prefix: normalizedOptions.prefix,
          autoSync: normalizedOptions.autoSync,
        } satisfies InitConfigOptions);
        const config = loadConfig();
        writeInitSemaphore(version);
        const initInfo = readInitSemaphore();

        if (isJsonMode) {
          const results = await runProvisioning({
            silent: true,
            existing: false,
            isVerbose,
            sorraAgentsDetected,
            workflowInlineProvided,
            normalizedOptions,
          });
          output.json(buildInitJsonPayload({
            message: 'Configuration initialized',
            version,
            initializedAt: initInfo?.initializedAt,
            config,
            sorraAgentsDetected,
            results,
          }));
        }

        // Asymmetry (WL-0MW3MIAML005LSV3 AC3): the fresh-init flow syncs after
        // emitting the JSON payload (and again in human mode), reporting a
        // failed sync as a `syncWarning` second payload; the already-initialised
        // flow never syncs in JSON mode.
        if (!isJsonMode) {
          console.log('\n' + theme.text.heading('## Git Sync') + '\n');
          console.log('Syncing database...');
        }

        try {
          await performInitSync(dataPath, config?.prefix, isJsonMode);
        } catch (syncError) {
          if (isJsonMode) {
            output.json({
              success: true,
              message: 'Configuration initialized',
              sorraAgentsDetected,
              config: {
                projectName: config?.projectName,
                prefix: config?.prefix,
              },
              syncWarning: {
                message: 'Sync failed (this is OK for new projects without remote data)',
                error: (syncError as Error).message,
              },
            });
          } else {
            console.log('\nSync failed (this is OK for new projects without remote data)');
            console.log(`  ${(syncError as Error).message}`);
          }
        }

        if (!isJsonMode) {
          await runProvisioning({
            silent: false,
            existing: false,
            isVerbose,
            sorraAgentsDetected,
            workflowInlineProvided,
            normalizedOptions,
          });
        }
      } catch (error) {
        output.error('Error: ' + (error as Error).message, { success: false, error: (error as Error).message });
        process.exit(1);
      }
    });
}
