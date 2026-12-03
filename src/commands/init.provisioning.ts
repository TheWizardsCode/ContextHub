/**
 * init provisioning — the single provisioning sequence for `wl init`.
 *
 * Single responsibility: run the provisioning steps shared by the
 * already-initialised and fresh-init flows (`.gitignore`, git hooks, AGENTS.md
 * template, workflow integration, stats plugin, scheduled prompts) exactly
 * once, returning their results, and provide the JSON payload and human-mode
 * Summary reporters those flows use.
 *
 * The two flows choose only the `silent`/`existing` presentation flags; a
 * provisioning-step change therefore lives in one place (WL-0MW3MIAML005LSV3).
 * Deliberate presentation asymmetries between the flows are documented inline.
 *
 * Dependency direction: the `init.<concern>.ts` step modules, `init.paths.ts`,
 * `init.constants.ts`, `../theme.js` and the `WorklogConfig` type only. This
 * module never imports `init.ts` or `init.register.ts` at runtime and holds no
 * command registration.
 */

import * as fs from 'fs';
import { theme } from '../theme.js';
import type { WorklogConfig } from '../types.js';
import { DEFAULT_COMMITTED_HOOKS_DIR } from './init.constants.js';
import {
  ensureAgentTemplateInstalled,
  resolveAgentDestination,
} from './init.agent-template.js';
import { ensureGitignore } from './init.gitignore.js';
import {
  installCommittedHooks,
  installPostPullHooks,
  installPrePushHook,
} from './init.hooks.js';
import type { NormalizedInitOptions } from './init.options.js';
import {
  locateWorkflowTemplate,
  resolveProjectRoot,
} from './init.paths.js';
import { ensureScheduledPromptsInstalled } from './init.scheduled-prompts.js';
import { ensureStatsPluginInstalled } from './init.stats-plugin.js';
import {
  ensureWorkflowTemplateInstalled,
  insertWorkflowLoaderIntoAgents,
  promptWorkflowChoice,
} from './init.workflow.js';

type GitignoreResult = ReturnType<typeof ensureGitignore>;
type PrePushHookResult = ReturnType<typeof installPrePushHook>;
type PostPullHooksResult = ReturnType<typeof installPostPullHooks>;
type CommittedHooksResult = ReturnType<typeof installCommittedHooks>;
type AgentTemplateResult = Awaited<ReturnType<typeof ensureAgentTemplateInstalled>>;
type StatsPluginResult = Awaited<ReturnType<typeof ensureStatsPluginInstalled>>;
type ScheduledPromptsResult = ReturnType<typeof ensureScheduledPromptsInstalled>;

/** Results of one provisioning run, consumed by the JSON and human reporters. */
export interface InitProvisioningResults {
  gitignore: GitignoreResult;
  gitHook: PrePushHookResult;
  postPullHooks: PostPullHooksResult;
  committedHooks: CommittedHooksResult;
  agentTemplate: AgentTemplateResult;
  statsPlugin: StatsPluginResult;
  scheduledPrompts: ScheduledPromptsResult;
}

export interface ProvisioningOptions {
  /** `true` suppresses all console output and module-level verbosity. */
  silent: boolean;
  /** Presents the already-initialised variant of the human-mode report. */
  existing: boolean;
  isVerbose: boolean;
  sorraAgentsDetected: boolean;
  workflowInlineProvided: boolean;
  normalizedOptions: NormalizedInitOptions;
}

/**
 * The single provisioning sequence shared by the already-initialised and
 * fresh-init flows. Every provisioning step is invoked exactly once here;
 * callers choose only the presentation flags and consume the returned results.
 *
 * `existing` selects the human-mode report variant only — the provisioning
 * calls themselves are identical for both flows. The one deliberate
 * provisioning asymmetry (the scheduled-prompts step is silent for the
 * existing flow, which reports it inside its Summary block) is encoded here.
 */
export async function runProvisioning(options: ProvisioningOptions): Promise<InitProvisioningResults> {
  const {
    silent,
    existing,
    isVerbose,
    sorraAgentsDetected,
    workflowInlineProvided,
    normalizedOptions,
  } = options;

  if (!silent) {
    console.log('\n' + theme.text.heading('## Gitignore') + '\n');
  }
  const gitignore = ensureGitignore({ silent });
  if (!silent) {
    printGitignoreResult(gitignore);
  }

  if (!silent) {
    console.log('\n' + theme.text.heading('## Git Hooks') + '\n');
  }
  const gitHook = installPrePushHook({ silent });
  // Post-pull and committed hooks are always quiet: their per-file
  // installation is summarised by the caller (or omitted entirely).
  const postPullHooks = installPostPullHooks({ silent: true });
  const committedHooks = installCommittedHooks({ silent: true });
  if (!silent) {
    printGitHooks(gitHook, postPullHooks, committedHooks, existing);
  }

  if (!silent) {
    console.log('\n' + theme.text.heading('## Agent Template') + '\n');
  }
  const agentTemplate = await ensureAgentTemplateInstalled({
    silent,
    action: normalizedOptions.agentsTemplateAction,
  });
  if (!silent) {
    // The existing flow reports the AGENTS.md outcome before offering workflow
    // integration; the fresh-init flow reports it afterwards. That ordering
    // difference is preserved explicitly (WL-0MW3MIAML005LSV3 AC3).
    if (!agentTemplate.templatePath && isVerbose) {
      console.log('Verbose: AGENTS template not found, skipping AGENTS.md update.');
    }
    if (existing) {
      printAgentTemplateReason(agentTemplate);
      console.log('');
    }
  }

  await runWorkflowIntegration({
    silent,
    existing,
    isVerbose,
    sorraAgentsDetected,
    workflowInlineProvided,
    normalizedOptions,
  });

  if (!silent && !existing) {
    printAgentTemplateReason(agentTemplate);
  }

  if (!silent) {
    console.log('\n' + theme.text.heading('## Install plugins') + '\n');
  }
  const statsPlugin = await ensureStatsPluginInstalled({
    silent,
    overwrite: normalizedOptions.statsPluginOverwrite,
  });
  if (!silent) {
    printStatsPluginResult(statsPlugin);
  }

  // The existing flow folds scheduled prompts into its Summary block, so the
  // step itself stays silent there; the fresh-init flow lets it report.
  const scheduledPrompts = ensureScheduledPromptsInstalled({ silent: silent || existing });
  if (!silent && !existing) {
    printScheduledPromptsResult(scheduledPrompts);
  }

  return {
    gitignore,
    gitHook,
    postPullHooks,
    committedHooks,
    agentTemplate,
    statsPlugin,
    scheduledPrompts,
  };
}

/**
 * Workflow integration shared by both flows. In silent (JSON) mode it installs
 * the workflow only when `--workflow-inline` was supplied; in human mode it
 * prompts and prints. The no-AGENTS.md branch keeps the existing flow's
 * `agentDestinationPath` argument while the fresh flow omits it — both are
 * no-ops when the destination is absent, but the asymmetry is documented and
 * preserved (WL-0MW3MIAML005LSV3 AC3).
 */
async function runWorkflowIntegration(options: ProvisioningOptions): Promise<void> {
  const {
    silent,
    existing,
    isVerbose,
    sorraAgentsDetected,
    workflowInlineProvided,
    normalizedOptions,
  } = options;

  if (silent) {
    const workflowTemplatePath = locateWorkflowTemplate();
    const workflowInlineAnswer = normalizedOptions.workflowInline ?? false;
    if (workflowTemplatePath && !sorraAgentsDetected) {
      const projectRoot = resolveProjectRoot();
      const agentDestination = resolveAgentDestination(projectRoot);
      if (fs.existsSync(agentDestination)) {
        const agentContent = fs.readFileSync(agentDestination, 'utf-8');
        if (!agentContent.includes('<!-- WORKFLOW: start -->') && workflowInlineAnswer) {
          await ensureWorkflowTemplateInstalled({ silent: true, agentDestinationPath: agentDestination });
        }
      } else if (workflowInlineAnswer) {
        await ensureWorkflowTemplateInstalled({ silent: true, agentDestinationPath: agentDestination });
      }
    }
    return;
  }

  const workflowTemplatePath = locateWorkflowTemplate();
  if (!workflowTemplatePath) {
    if (isVerbose) {
      console.log('Verbose: workflow template not found, skipping workflow integration.');
    }
    return;
  }

  if (sorraAgentsDetected) {
    // When SorraAgents is installed, workflow setup is delegated to the
    // canonical global install. Report that fact and skip all workflow-inline
    // prompts. The --workflow-inline flag is a no-op in this path.
    console.log('Workflow setup is delegated to the SorraAgents global install (global AGENTS.md is managed externally).');
    return;
  }

  const projectRoot = resolveProjectRoot();
  const agentDestination = resolveAgentDestination(projectRoot);

  if (fs.existsSync(agentDestination)) {
    const agentContent = fs.readFileSync(agentDestination, 'utf-8');
    if (agentContent.includes('<!-- WORKFLOW: start -->')) {
      // Loader present: report and do not prompt.
      console.log('Workflow already inlined in AGENTS.md.');
      return;
    }
    // Loader missing: offer to insert the loader and inline the workflow.
    const choice = await promptWorkflowChoice(
      workflowInlineProvided ? normalizedOptions.workflowInline : undefined,
    );
    if (choice === 'basic') {
      await ensureWorkflowTemplateInstalled({ silent: false, agentDestinationPath: agentDestination });
      insertWorkflowLoaderIntoAgents(agentDestination);
    }
    return;
  }

  // No AGENTS.md present: offer to install only the workflow.
  const choice = await promptWorkflowChoice(
    workflowInlineProvided ? normalizedOptions.workflowInline : undefined,
  );
  if (choice === 'basic') {
    if (existing) {
      await ensureWorkflowTemplateInstalled({ silent: false, agentDestinationPath: agentDestination });
    } else {
      await ensureWorkflowTemplateInstalled({ silent: false });
    }
  }
}

function printGitignoreResult(result: GitignoreResult): void {
  if (result.updated) {
    console.log(`.gitignore updated at ${result.gitignorePath} (added ${result.added?.length || 0} entries)`);
  } else if (result.present) {
    console.log('.gitignore is already up-to-date');
  } else if (result.reason) {
    console.log(`.gitignore not updated: ${result.reason}`);
  } else {
    console.log('.gitignore: no changes required');
  }
}

function printGitHooks(
  hookResult: PrePushHookResult,
  postPullResult: PostPullHooksResult,
  committedHooksResult: CommittedHooksResult,
  existing: boolean,
): void {
  if (hookResult.present) {
    if (hookResult.hookPath) {
      console.log(`Git pre-push hook: installed at ${hookResult.hookPath}`);
    } else {
      console.log('Git pre-push hook: present');
    }
  } else {
    console.log('Git pre-push hook: not present');
  }
  if (!hookResult.installed && hookResult.reason && hookResult.reason !== 'hook already installed') {
    console.log(`\ngit pre-push hook not installed: ${hookResult.reason}`);
  }
  if (postPullResult && postPullResult.installed) {
    // The existing flow prefers the central script path when available; the
    // fresh flow always reports the per-hook paths.
    if (existing && postPullResult.centralScriptPath) {
      console.log(`Git post-pull hooks: installed (central script at ${postPullResult.centralScriptPath})`);
    } else {
      console.log(`Git post-pull hooks: installed at ${postPullResult.hookPaths?.join(', ')}`);
    }
  } else if (postPullResult && postPullResult.skipped) {
    // Don't spam the user when we silently skipped.
  } else if (postPullResult && postPullResult.reason) {
    console.log(`Git post-pull hooks: not installed: ${postPullResult.reason}`);
  }
  if (committedHooksResult && committedHooksResult.installed) {
    console.log(`Git committed hooks: written to ${committedHooksResult.dirPath}. To enable run: git config core.hooksPath ${DEFAULT_COMMITTED_HOOKS_DIR}`);
  } else if (existing && committedHooksResult && committedHooksResult.skipped && committedHooksResult.reason) {
    // The existing flow notes the skip quietly; the fresh flow stays silent.
  }
}

function printAgentTemplateReason(result: AgentTemplateResult): void {
  if (!result.installed && result.reason === 'global reference already present') {
    console.log('AGENTS.md already contains the global-agents reference.');
  }
  if (!result.installed && result.reason && result.reason !== 'global reference already present') {
    console.log(`Note: AGENTS template not installed: ${result.reason}`);
  }
}

function printStatsPluginResult(result: StatsPluginResult): void {
  if (result.installed) {
    console.log(`✓ Installed example stats plugin at ${result.destinationPath}`);
  } else if (result.skipped && result.reason === 'already in place') {
    console.log('Stats plugin already present.');
  } else if (result.skipped && result.reason === 'user declined') {
    console.log('Stats plugin installation skipped by user.');
  } else if (result.skipped && result.reason) {
    console.log(`Stats plugin: ${result.reason}`);
  }
}

function printScheduledPromptsResult(result: ScheduledPromptsResult): void {
  if (result.installed) {
    console.log(`✓ Provisioned scheduled prompts at ${result.destinationPath} (base set: /skill:refactor every 3 days)`);
  } else if (result.skipped && result.reason === 'already in place') {
    console.log('Scheduled prompts config already present (not overwritten).');
  } else if (result.skipped && result.reason) {
    console.log(`Scheduled prompts: ${result.reason}`);
  }
}

/** Human-mode Summary block for the already-initialised flow. */
export function printSummary(results: InitProvisioningResults): void {
  const { gitignore, gitHook, postPullHooks, committedHooks, agentTemplate, statsPlugin, scheduledPrompts } = results;
  // gitignore
  if (gitignore.updated) {
    console.log(' - .gitignore: updated');
  } else if (gitignore.present) {
    console.log(' - .gitignore: present (no changes)');
  } else {
    console.log(` - .gitignore: not updated${gitignore.reason ? `: ${gitignore.reason}` : ''}`);
  }
  // pre-push hook
  if (gitHook.installed) {
    console.log(' - Git pre-push hook: installed');
  } else if (gitHook.skipped && gitHook.present) {
    console.log(' - Git pre-push hook: present (not modified)');
  } else {
    console.log(` - Git pre-push hook: not installed${gitHook.reason ? `: ${gitHook.reason}` : ''}`);
  }
  // post-pull hooks
  if (postPullHooks && postPullHooks.installed) {
    console.log(' - Git post-pull hooks: installed');
  } else if (postPullHooks && postPullHooks.skipped) {
    console.log(' - Git post-pull hooks: skipped');
  } else if (postPullHooks && postPullHooks.reason) {
    console.log(` - Git post-pull hooks: not installed: ${postPullHooks.reason}`);
  }
  // committed hooks
  if (committedHooks && committedHooks.installed) {
    console.log(' - Git committed hooks: written');
  } else if (committedHooks && committedHooks.skipped) {
    console.log(' - Git committed hooks: skipped');
  }
  // agent template
  if (agentTemplate.installed) {
    console.log(' - AGENTS.md: installed');
  } else if (agentTemplate.skipped && agentTemplate.reason === 'global reference already present') {
    console.log(' - AGENTS.md: global reference already present');
  } else if (agentTemplate.skipped) {
    console.log(` - AGENTS.md: skipped${agentTemplate.reason ? `: ${agentTemplate.reason}` : ''}`);
  }
  // stats plugin
  if (statsPlugin.installed) {
    console.log(' - Stats plugin: installed');
  } else if (statsPlugin.skipped && statsPlugin.reason === 'already in place') {
    console.log(' - Stats plugin: already in place');
  } else if (statsPlugin.skipped && statsPlugin.reason === 'user declined') {
    console.log(' - Stats plugin: skipped by user');
  } else if (statsPlugin.skipped) {
    console.log(` - Stats plugin: skipped${statsPlugin.reason ? `: ${statsPlugin.reason}` : ''}`);
  }
  // scheduled prompts (WL-0MSS1Q5ER007QDKX AC1)
  if (scheduledPrompts.installed) {
    console.log(` - Scheduled prompts: provisioned at ${scheduledPrompts.destinationPath} (base set: /skill:refactor every 3 days)`);
  } else if (scheduledPrompts.skipped && scheduledPrompts.reason === 'already in place') {
    console.log(' - Scheduled prompts: already in place (not overwritten)');
  } else if (scheduledPrompts.skipped) {
    console.log(` - Scheduled prompts: skipped${scheduledPrompts.reason ? `: ${scheduledPrompts.reason}` : ''}`);
  }
}

/** Builds the `wl init --json` payload shared by both flows. */
export function buildInitJsonPayload(args: {
  message: string;
  version: string;
  initializedAt?: string;
  config: WorklogConfig | null;
  sorraAgentsDetected: boolean;
  results: InitProvisioningResults;
}): Record<string, unknown> {
  const { message, version, initializedAt, config, sorraAgentsDetected, results } = args;
  return {
    success: true,
    message,
    sorraAgentsDetected,
    config: {
      projectName: config?.projectName,
      prefix: config?.prefix,
    },
    version,
    initializedAt,
    gitignore: results.gitignore,
    gitHook: results.gitHook,
    postPullHooks: results.postPullHooks,
    committedHooks: results.committedHooks,
    agentTemplate: results.agentTemplate,
    statsPlugin: results.statsPlugin,
    scheduledPrompts: results.scheduledPrompts,
  };
}
