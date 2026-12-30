import fs from 'node:fs';
import path from 'node:path';
import { PRODUCT } from '@luci-dev/format';
import { gateAgentLabel } from '@luci-dev/format/capture';
import {
  GATE_SHIM_REL,
  GATE_SHIM_UPDATED,
  diagnose,
  findProjectRoot,
  inspectAgentHooks,
  installedAgentHooks,
  listRemovableAgentHooks,
  migrateAgentHooks,
  readBlinkConfig,
  readBrainJsonObject,
  refreshGateShim,
  removeAgentHooks,
  writeBlinkConfig,
  writeGateShim,
  writeOnSpecConfig,
  type Check,
  type CheckStatus
} from '@luci-dev/brain';
import { isHelp, parseFlags, type Command } from '../context.js';
import { createLineAsker } from '../onboarding.js';

export const DOCTOR_HELP = `doctor [--json] [--remove-hooks] [--yes]
                        Check the install and this project's setup, say how to fix what is wrong,
                        or remove only Luci's agent hooks.`;

const MARK: Readonly<Record<CheckStatus, string>> = { ok: '[ok]  ', info: '[info]', warn: '[warn]', fail: '[fail]' };

export const doctorCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    ctx.out(`Usage: ${PRODUCT.command} ${DOCTOR_HELP}`);
    return 0;
  }
  const { flags, unknown, rest } = parseFlags(args, ['--json', '--remove-hooks', '--yes']);
  if (unknown.length || rest.length) {
    ctx.err(`Unknown option for doctor: ${[...unknown, ...rest].join(' ')}`);
    ctx.err(`Usage: ${PRODUCT.command} ${DOCTOR_HELP}`);
    return 1;
  }

  if (flags.has('--remove-hooks')) {
    const root = findProjectRoot(ctx.cwd).root;
    const removable = listRemovableAgentHooks(root);
    const skipConfirm = flags.has('--yes');
    if (removable.length > 0 && !skipConfirm) {
      if (!ctx.isTTY) {
        if (flags.has('--json')) {
          ctx.out(JSON.stringify({ hooks: removable, removed: [], message: 'Run again with --yes to remove them.' }, null, 2));
          return 1;
        }
        for (const h of removable) {
          ctx.out(`  - ${h.file}: ${h.event} (${h.command})`);
        }
        ctx.out('Run again with --yes to remove them.');
        return 1;
      }
      const files = [...new Set(removable.map(r => r.file))];
      // The gate and edit tracking both have a Stop hook: name each agent and event once
      const hookList = [...new Set(removable.map(r => `${gateAgentLabel(r.agent)} ${r.event}`))].join(', ');
      const asker = ctx.ask ? null : createLineAsker();
      let answer: string | null | undefined;
      try {
        answer = await (ctx.ask ?? asker!.ask)(
          `This removes Luci's hooks from: ${files.join(', ')} (${hookList}). Other hooks stay. Remove? [y/N] `
        );
      } finally {
        asker?.close();
      }
      const normalized = String(answer ?? '').trim().toLowerCase();
      if (normalized !== 'y' && normalized !== 'yes') {
        ctx.out('Nothing changed.');
        return 0;
      }
    }

    const removed = removeAgentHooks(root);
    if (readBrainJsonObject(root) !== null) {
      if (installedAgentHooks(root, { kinds: ['gate'] }).length === 0) {
        writeOnSpecConfig(root, { blockDone: false });
      }
      if (installedAgentHooks(root, { kinds: ['blink'] }).length === 0 && readBlinkConfig(root).editTracking === true) {
        writeBlinkConfig(root, { editTracking: false });
      }
    }
    if (flags.has('--json')) {
      ctx.out(JSON.stringify({ removed }, null, 2));
      return removed.some(r => r.action === 'error') ? 1 : 0;
    }
    if (removed.length === 0) {
      ctx.out('No Luci agent hooks found. Nothing changed.');
      return 0;
    }
    let hasError = false;
    for (const r of removed) {
      if (r.action === 'error' && r.error) {
        ctx.err(r.error);
        hasError = true;
      } else {
        ctx.out(`  - ${r.file} (removed only Luci's hook)`);
      }
    }
    return hasError ? 1 : 0;
  }

  const result = await diagnose(ctx.cwd, {
    ...(ctx.pathEnv !== undefined ? { pathEnv: ctx.pathEnv } : {}),
    ...(ctx.platform !== undefined ? { platform: ctx.platform } : {})
  });
  if (flags.has('--json')) {
    ctx.out(JSON.stringify(result, null, 2));
    return result.ok ? 0 : 1;
  }

  const print = (title: string, checks: readonly Check[]) => {
    ctx.out(`\n${title}`);
    for (const c of checks) {
      ctx.out(`  ${MARK[c.status]} ${c.label}${c.detail ? `: ${c.detail}` : ''}`);
      if (c.fix && c.status !== 'ok') ctx.out(`         Fix: ${c.fix}`);
    }
  };

  ctx.out(`${PRODUCT.name} doctor: ${ctx.cwd}`);
  print('Install', result.checks.filter(c => c.area === 'install'));
  print('Project', result.checks.filter(c => c.area === 'project'));

  const p = result.project;
  if (p) {
    ctx.out('\nContext agents get');
    ctx.out(`  Project:      ${p.name} (${p.framework})`);
    if (p.activePackage) {
      ctx.out(`  Package:      ${p.activePackage.path} (${p.activePackage.name}): ${p.activePackage.kind}, ${p.activePackage.framework}`);
    }
    ctx.out(`  Goal:         ${p.goal ? p.goal.split('\n')[0] : '(not written yet)'}`);
    ctx.out(`  Own rules:    ${p.projectRules}`);
    if (p.activePackage?.rules?.length) {
      ctx.out(`  Package rules:${p.activePackage.rules.length}`);
    } else if (p.packageRules) {
      ctx.out(`  Package rules:${p.packageRules}`);
    }
    ctx.out(`  Skills:       ${p.skills} (listed in ${PRODUCT.projectDir}/project-skills.md)`);
    ctx.out(`  Active task:  ${p.activeTask ? `${p.activeTask.task ?? '(untitled)'}${p.activeTask.started ? `, since ${p.activeTask.started}` : ''}` : '(none)'}`);
    ctx.out(`  Code map:     ${p.hasCodeMap ? 'graphify-out/graph.json' : '(not built)'}`);
  }

  const fails = result.checks.filter(c => c.status === 'fail').length;
  const warns = result.checks.filter(c => c.status === 'warn').length;
  ctx.out(`\n${fails ? `${fails} problem${fails > 1 ? 's' : ''} to fix` : 'No problems'}${warns ? `, ${warns} warning${warns > 1 ? 's' : ''}` : ''}.`);

  if (result.project) {
    const root = findProjectRoot(ctx.cwd).root;
    const hookInspection = inspectAgentHooks(root, { kinds: ['gate'] });
    if (hookInspection.legacy.some(l => !l.writable) && !fs.existsSync(path.join(root, GATE_SHIM_REL))) {
      writeGateShim(root);
    }
    if (refreshGateShim(root)) ctx.out(`\n${GATE_SHIM_UPDATED}`);
    if (ctx.isTTY) {
      const writableLegacy = hookInspection.legacy.filter(l => l.writable);
      if (writableLegacy.length > 0) {
        const asker = ctx.ask ? null : createLineAsker();
        let answer: string | null | undefined;
        try {
          answer = await (ctx.ask ?? asker!.ask)(`\nMove Luci's hooks to .luci/hooks/? This changes: ${writableLegacy.map(l => l.file).join(', ')}. [Y/n] `);
        } finally {
          asker?.close();
        }
        const consented = answer !== null && answer !== undefined && !/^\s*n/i.test(String(answer));
        if (consented) {
          const migrated = migrateAgentHooks(root);
          if (migrated.movedFiles.length > 0) {
            ctx.out("Moved Luci's hooks to .luci/hooks/.");
          }
          if (migrated.results.some(r => r.action === 'error')) {
            for (const r of migrated.results) {
              if (r.action === 'error' && r.error) ctx.err(r.error);
            }
            return 1;
          }
        }
      }
    }
  }

  return result.ok ? 0 : 1;
};
