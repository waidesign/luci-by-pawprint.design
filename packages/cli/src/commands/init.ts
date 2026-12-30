import fs from 'node:fs';
import path from 'node:path';
import { AGENT_FILES, AGENT_NAMES, MEMORY_FILES, PRODUCT, type AgentId } from '@luci-dev/format';
import { formatGateAgents, formatGateClaim, gateAgentLabel } from '@luci-dev/format/capture';
import {
  GATE_HOOK_FILES,
  GATE_SHIM_REL,
  GATE_SHIM_UPDATED,
  GLOBAL_INSTALL_TIP,
  WINDOWS_POWERSHELL_TIP,
  initProject,
  inspectAgentHooks,
  installAgentHooks,
  installedAgentHooks,
  isHooksDirGitIgnored,
  isLuciOnPath,
  legacyManualHookWarning,
  migrateAgentHooks,
  partitionTargetHookFiles,
  readBlinkConfig,
  readBrainJsonObject,
  refreshGateShim,
  toBlinkAgent,
  toGateAgent,
  writeBlinkConfig,
  writeGateShim,
  writeOnSpecConfig,
  type BlinkAgent,
  type GateAgent
} from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { isHelp, parseFlags, type Command } from '../context.js';
import { createLineAsker, runOnboarding } from '../onboarding.js';
import { cliVersion } from '../version.js';
import { detectWrapperFolder, toolbarInstalledIn } from '../toolbarSetup.js';
import { offerToolbar, toolbarCommand } from './toolbar.js';
import { maybePromptForUpdate } from './upgrade.js';

export const INIT_FLAGS = ['--dry-run', '--force', '--yes', '--non-interactive', '-i', '--interactive', '--hooks', '--toolbar'] as const;

export const INIT_HELP = `init [--dry-run] [--force] [--yes | -i] [--agents <list>] [--hooks] [--toolbar]
                        Set up this project: ${PRODUCT.projectDir}/, your Global Brain, starter skills and the
                        agent files. In a terminal it asks for the goal, matching skills, packs and rules,
                        and offers to add agent hooks (--hooks adds them without asking) and the dev toolbar
                        (--toolbar adds it without asking). Agent files: Claude Code and Cursor, any agent
                        whose file the project has, and --agents codex,gemini,copilot,generic (or all).`;

/** "--agents codex,gemini" or "--agents=all": the agents asked for, or an error. */
export function parseAgents(args: readonly string[]): { args: string[]; agents: AgentId[]; error?: string } {
  const rest: string[] = [];
  const agents: AgentId[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    let list: string | undefined;
    if (arg === '--agents') list = args[++i];
    else if (arg.startsWith('--agents=')) list = arg.slice('--agents='.length);
    else { rest.push(arg); continue; }
    if (!list) return { args: rest, agents, error: `--agents needs a list: ${Object.keys(AGENT_NAMES).filter(n => !n.includes('-')).join(', ')} or all` };
    for (const name of list.split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
      if (name === 'all') agents.push(...(Object.keys(AGENT_FILES) as AgentId[]));
      else if (AGENT_NAMES[name]) agents.push(AGENT_NAMES[name]!);
      else return { args: rest, agents, error: `Unknown agent "${name}". Known: ${Object.keys(AGENT_NAMES).filter(n => !n.includes('-')).join(', ')}, all` };
    }
  }
  return { args: rest, agents: [...new Set(agents)] };
}

export const initCommand: Command = async (rawArgs, ctx) => {
  if (isHelp(rawArgs)) {
    ctx.out(`Usage: ${PRODUCT.command} ${INIT_HELP}`);
    return 0;
  }
  const parsedAgents = parseAgents(rawArgs);
  if (parsedAgents.error) {
    ctx.err(parsedAgents.error);
    return 1;
  }
  const args = parsedAgents.args;
  const { flags, unknown, rest } = parseFlags(args, INIT_FLAGS);
  if (unknown.length || rest.length) {
    ctx.err(`Unknown option for init: ${[...unknown, ...rest].join(' ')}`);
    ctx.err(`Usage: ${PRODUCT.command} ${INIT_HELP}`);
    return 1;
  }
  const dryRun = flags.has('--dry-run');
  const interactive = flags.has('-i') || flags.has('--interactive')
    || (ctx.isTTY && !flags.has('--yes') && !flags.has('--non-interactive'));

  if (interactive && !dryRun) {
    await maybePromptForUpdate(ctx);
  }

  let targetDir = ctx.cwd;
  const wrapper = detectWrapperFolder(ctx.cwd);
  if (wrapper) {
    if (interactive && !dryRun) {
      ctx.out(`Warning: This folder looks like an empty wrapper around \`${wrapper.childName}/\` (your app files live inside it).`);
      ctx.out(`Running \`${PRODUCT.command} init\` inside \`${wrapper.childName}/\` lets ${PRODUCT.name} detect your stack, stylesheets, and dev toolbar automatically.`);
      const wrapAsker = ctx.ask ? null : createLineAsker();
      try {
        const answer = String((await (ctx.ask ?? wrapAsker!.ask)(`Initialize inside \`${wrapper.childName}/\` instead? [Y/n] `)) ?? '').trim();
        if (!/^n/i.test(answer)) {
          targetDir = wrapper.childDir;
          ctx.out(`Using ${wrapper.childName}/.\n`);
        }
      } finally {
        wrapAsker?.close();
      }
    } else {
      ctx.out(`Warning: This folder looks like a wrapper around \`${wrapper.childName}/\`. For full stack detection and design baseline, consider running \`${PRODUCT.command} init\` inside \`${wrapper.childName}/\`.`);
    }
  }
  const targetCtx = targetDir === ctx.cwd ? ctx : { ...ctx, cwd: targetDir };

  const registry = new SkillRegistry({ user: true });
  const report = await initProject(targetDir, { dryRun, force: flags.has('--force'), version: cliVersion(), registry, agents: parsedAgents.agents });
  const info = report.projectInfo;

  ctx.out(`${PRODUCT.name} init${dryRun ? ' (dry run: nothing is written)' : ''}: ${report.projectPath}`);
  ctx.out(`Project:      ${info.projectName} (${info.framework === 'unknown' ? 'framework not detected' : info.framework}${info.packages.length ? ` of ${info.packages.length} packages` : ''}; ${info.languages.join(', ') || 'no language detected'}; ${info.packageManager})`);
  ctx.out(`Global Brain: ${report.globalBrainDir}`);

  const section = (title: string, items: readonly string[], mark: string) => {
    if (!items.length) return;
    ctx.out(`\n${title}:`);
    for (const item of items) ctx.out(`  ${mark} ${item}`);
  };
  section(dryRun ? 'Would create' : 'Created', report.created, '+');
  section(dryRun ? 'Would update' : 'Updated', report.updated, '~');
  section('Kept as they are', report.skipped, '=');
  section('Warnings', report.warnings, '!');

  const configuredAgents = Object.keys(report.agents) as AgentId[];

  if (dryRun) {
    const { writable, unparseable } = partitionTargetHookFiles(report.projectPath, configuredAgents);
    if (writable.length > 0 || unparseable.length > 0) {
      const writableSet = new Set(writable);
      const writableAgents = [...new Set(configuredAgents.map(toGateAgent).filter((a): a is GateAgent => a !== null && writableSet.has(GATE_HOOK_FILES[a])))];
      const claim = formatGateClaim(writableAgents);
      if (interactive || flags.has('--hooks')) {
        if (writable.length > 0) {
          ctx.out(`\nOn spec gate (dry run): would install stop hooks in ${writable.join(', ')}${claim ? ` (${claim})` : ''}`);
        }
      } else if (writable.length > 0) {
        ctx.out(`\nOn spec gate (dry run): hooks not added without --hooks (would change: ${writable.join(', ')})`);
      }
      for (const u of unparseable) ctx.out(`  ${u.error}`);
    }
    if (flags.has('--toolbar')) {
      ctx.out('');
      await toolbarCommand(['--dry-run'], targetCtx);
    }
    return 0;
  }

  let hookInstallFailed = false;

  if (interactive) {
    const asker = ctx.ask ? null : createLineAsker();
    const ask = ctx.ask ?? asker!.ask;
    try {
      await runOnboarding({ projectDir: report.projectPath, ask, registry, log: ctx.out, agents: configuredAgents });
      if (flags.has('--toolbar')) await toolbarCommand([], targetCtx);
      else if (asker?.isClosed()) {
        ctx.out(`Not added. Any time later: ${PRODUCT.command} toolbar`);
      } else await offerToolbar({ ...targetCtx, ask });
    } finally {
      asker?.close();
    }
  } else {
    if (refreshGateShim(report.projectPath)) ctx.out(`\n${GATE_SHIM_UPDATED}`);
    const hookInspection = inspectAgentHooks(report.projectPath, { kinds: ['gate'] });
    const preLegacy = hookInspection.legacy.filter(l => l.writable);
    const manualLegacy = hookInspection.legacy.filter(l => !l.writable);
    if (flags.has('--hooks')) {
      let migratedMovedFiles: string[] = [];
      if (preLegacy.length > 0) {
        const migrated = migrateAgentHooks(report.projectPath);
        migratedMovedFiles = migrated.movedFiles;
        if (migrated.movedFiles.length > 0) {
          ctx.out("\nMoved Luci's hooks to .luci/hooks/.");
        }
        if (migrated.results.some(r => r.action === 'error')) {
          hookInstallFailed = true;
        }
      }
      for (const m of manualLegacy) {
        ctx.out(`\n${legacyManualHookWarning(m.file)}`);
      }
      const installed = installAgentHooks(report.projectPath, configuredAgents, { kinds: ['gate'] });
      const okResults = installed.results.filter(r => r.action !== 'error');
      const errResults = installed.results.filter(r => r.action === 'error');
      const hasAnyHooks = okResults.length > 0 || installedAgentHooks(report.projectPath, { kinds: ['gate'] }).length > 0;
      writeOnSpecConfig(report.projectPath, { blockDone: hasAnyHooks });
      if (okResults.length > 0) {
        const okAgents = okResults.map(r => r.agent);
        const claim = formatGateClaim(okAgents);
        const writtenFiles = [...new Set([...migratedMovedFiles, ...okResults.filter(r => !r.manual).map(r => r.file)])];
        const manualFiles = okResults.filter(r => r.manual).map(r => r.file);
        const parts = [
          `On spec gate: enabled for ${formatGateAgents(okAgents)}.`,
          ...(claim ? [claim] : []),
          ...(writtenFiles.length > 0 ? [`Hook files: ${writtenFiles.join(', ')}.`] : []),
          ...(manualFiles.length > 0 ? [`Added by hand: ${manualFiles.join(', ')}.`] : []),
          `Change any time: ${PRODUCT.command} spec gate --off`
        ];
        ctx.out(`\n${parts.join(' ')}`);
        for (const r of okResults) {
          if (r.note) ctx.out(`  Note (${gateAgentLabel(r.agent)}): ${r.note}`);
        }
      } else {
        ctx.out('\nOn spec gate: no agent hooks were added.');
      }
      if (errResults.length > 0) {
        hookInstallFailed = true;
        for (const r of errResults) {
          if (r.error) ctx.err(r.error);
        }
      }

      const blinkTargets = configuredAgents.map(toBlinkAgent).filter((a): a is BlinkAgent => a !== null);
      const blinkCfg = readBlinkConfig(report.projectPath);
      if (blinkTargets.length > 0 && blinkCfg.editTracking !== false) {
        const blinkInstalled = installAgentHooks(report.projectPath, configuredAgents, { kinds: ['blink'] });
        const okBlink = blinkInstalled.results.filter(r => r.action !== 'error');
        const errBlink = blinkInstalled.results.filter(r => r.action === 'error');
        const hasBlinkHooks = okBlink.length > 0 || installedAgentHooks(report.projectPath, { kinds: ['blink'] }).length > 0;
        if (hasBlinkHooks) {
          writeBlinkConfig(report.projectPath, { editTracking: true });
        }
        if (okBlink.length > 0) {
          const okAgents = okBlink.map(r => r.agent);
          const writtenFiles = okBlink.filter(r => !r.manual).map(r => r.file);
          const manualFiles = okBlink.filter(r => r.manual).map(r => r.file);
          const parts = [
            `Edit tracking: enabled for ${formatGateAgents(okAgents)}.`,
            ...(writtenFiles.length > 0 ? [`Hook files: ${writtenFiles.join(', ')}.`] : []),
            ...(manualFiles.length > 0 ? [`Added by hand: ${manualFiles.join(', ')}.`] : [])
          ];
          ctx.out(parts.join(' '));
        } else {
          ctx.out('Edit tracking: no agent hooks were added.');
        }
        if (errBlink.length > 0) {
          const reported = new Set(errResults.map(r => r.error).filter(Boolean));
          for (const r of errBlink) {
            if (r.error && !reported.has(r.error)) ctx.err(r.error);
          }
        }
      }
    } else {
      if (readBrainJsonObject(report.projectPath)?.['onSpec'] === undefined) {
        writeOnSpecConfig(report.projectPath, { blockDone: false });
      }
      for (const m of manualLegacy) {
        ctx.out(`\n${legacyManualHookWarning(m.file)}`);
      }
      if (manualLegacy.length > 0 && !fs.existsSync(path.join(report.projectPath, GATE_SHIM_REL))) {
        writeGateShim(report.projectPath);
      }
      const { writable, unparseable } = partitionTargetHookFiles(report.projectPath, configuredAgents);
      if (installedAgentHooks(report.projectPath).length === 0) {
        if (writable.length > 0) {
          ctx.out(`\nHooks not added. Run ${PRODUCT.command} init --hooks to add them (changes: ${writable.join(', ')}).`);
        } else if (unparseable.length > 0) {
          ctx.out('\nHooks not added.');
        }
        for (const u of unparseable) {
          ctx.out(`  ${u.error}`);
        }
      }
    }
    if (report.packsSuggested.length) {
      // Onboarding offers packs itself; without it, list them so nothing is added silently
      ctx.out('\nSkill packs that fit this project (nothing added yet):');
      for (const p of report.packsSuggested) {
        ctx.out(`  * ${p.name}: ${p.title} (${p.skills.join(', ')})`);
        ctx.out(`    Why: ${p.reasons.join('; ')}`);
      }
      ctx.out(`  Add with: ${PRODUCT.command} packs add ${report.packsSuggested.map(p => p.name).join(' ')}`);
    }

    // The dev toolbar: added on request, offered in a terminal, else one line on how to add it later
    if (flags.has('--toolbar')) await toolbarCommand([], targetCtx);
    else if (!toolbarInstalledIn(targetDir)) ctx.out(`\nDev toolbar (notes, layout plans and captures in your running app): ${PRODUCT.command} toolbar`);
  }

  if (
    (inspectAgentHooks(report.projectPath).installed.length > 0
      || fs.existsSync(path.join(report.projectPath, PRODUCT.projectDir, MEMORY_FILES.hooks)))
    && isHooksDirGitIgnored(report.projectPath)
  ) {
    ctx.out("\n[warn] Git ignores .luci/hooks/, so other copies won't run Luci's hooks. Stop ignoring it, or run luci doctor --remove-hooks.");
  }

  // The design baseline (B14): what init read from the project's stylesheets
  if (report.baseline) {
    ctx.out(`\nDesign baseline: ${report.baseline.files.length} file${report.baseline.files.length === 1 ? '' : 's'} from ${report.baseline.stylesheets} stylesheet${report.baseline.stylesheets === 1 ? '' : 's'} and ${report.baseline.tokens} token${report.baseline.tokens === 1 ? '' : 's'}: your project's own typography, colors and spacing, for your agent to reuse. Rebuild with ${PRODUCT.command} capture baseline.`);
  }

  const files = (Object.keys(report.agents) as AgentId[]).map(id => AGENT_FILES[id]);
  ctx.out(`\nDone. Your agents read ${PRODUCT.projectDir}/ through ${files.slice(0, -1).join(', ')}${files.length > 1 ? ' and ' : ''}${files[files.length - 1]}.`);
  ctx.out(`Other agents: ${PRODUCT.command} init --agents codex,gemini,copilot,generic (or all).`);
  ctx.out(`Check the setup any time with: ${PRODUCT.command} doctor`);
  const platform = ctx.platform ?? process.platform;
  if (!isLuciOnPath(ctx.pathEnv, platform)) {
    ctx.out(GLOBAL_INSTALL_TIP);
    if (platform === 'win32') ctx.out(WINDOWS_POWERSHELL_TIP);
  }
  return hookInstallFailed ? 1 : 0;
};
