import fs from 'node:fs';
import path from 'node:path';
import { PRODUCT } from '@luci-dev/format';
import {
  formatGateAgents,
  formatGateClaim,
  formatSpecSummary
} from '@luci-dev/format/capture';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import {
  GATE_AGENTS,
  SpecStore,
  evaluateAgentGate,
  recordBlinkGateDecision,
  findProjectRoot,
  installAgentHooks,
  installedAgentHooks,
  isGateAgent,
  projectAgents,
  readBrainJsonObject,
  readOnSpecConfig,
  readUserProfile,
  removeAgentHooks,
  writeOnSpecConfig,
  writeUserRole,
  type GateAgent
} from '@luci-dev/brain';
import { isHelp, type Command } from '../context.js';
import { readBlinkEditRecordsCached } from '../serve/blinkContext.js';

export const SPEC_HELP = `spec [status | report [--out <file>] | on | off | gate [--agent <name> | --on | --off | --install | --remove] | role [role]]
                        On spec status, markdown Spec report, agent gate hook, or your local role.`;

async function readStdin(stdinText?: string): Promise<string> {
  if (stdinText !== undefined) return stdinText;
  if (process.stdin.isTTY || process.stdin.readableEnded) return '';
  return await new Promise<string>(resolve => {
    const chunks: Buffer[] = [];
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      process.stdin.removeListener('data', onData);
      process.stdin.removeListener('end', done);
      process.stdin.removeListener('error', done);
      process.stdin.pause();
      (process.stdin as { unref?: () => void }).unref?.();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const onData = (chunk: Buffer | string) => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
    };
    const timer = setTimeout(done, 500);
    process.stdin.on('data', onData);
    process.stdin.once('end', done);
    process.stdin.once('error', done);
  });
}

function matchRole(raw: string): ReviewerRole | null {
  const lower = raw.trim().toLowerCase();
  return REVIEWER_ROLES.find(r => r.toLowerCase() === lower) ?? null;
}

export const specCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    ctx.out(`Usage: ${PRODUCT.command} ${SPEC_HELP}`);
    return 0;
  }

  const [sub = 'report', ...rest] = args;
  const root = findProjectRoot(ctx.cwd).root;

  if (sub === 'report') {
    let outFile: string | null = null;
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '--out') {
        outFile = rest[++i] ?? null;
        if (!outFile) {
          ctx.err('--out requires a file path.');
          return 1;
        }
      } else if (a.startsWith('--out=')) {
        outFile = a.slice('--out='.length);
      } else {
        ctx.err(`Unknown option for spec report: ${a}`);
        return 1;
      }
    }
    const report = new SpecStore(root).formatReport();
    if (outFile) {
      const dest = path.resolve(ctx.cwd, outFile);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, report, 'utf8');
      ctx.out(`Wrote Spec report to ${outFile}`);
    } else {
      ctx.out(report.trimEnd());
    }
    return 0;
  }

  if (sub === 'status') {
    const state = new SpecStore(root).readState();
    const config = readOnSpecConfig(root);
    const hooks = installedAgentHooks(root, { kinds: ['gate'] });
    const claim = formatGateClaim(hooks);
    ctx.out(formatSpecSummary(state.components));
    ctx.out(`Agent gate: ${config.blockDone ? 'on' : 'off'} (hooks: ${hooks.length ? formatGateAgents(hooks) : 'none'}).${claim ? ` ${claim}` : ''}`);
    return 0;
  }

  if (sub === 'role') {
    if (rest.length === 0) {
      const profile = readUserProfile();
      ctx.out(`Your role: ${profile.role}${profile.saved ? ' (~/.luci/profile.json)' : ' (default, not saved yet)'}`);
      ctx.out(`Valid roles: ${REVIEWER_ROLES.join(', ')}`);
      return 0;
    }
    const matched = matchRole(rest[0]!);
    if (!matched) {
      ctx.err(`Unknown role "${rest[0]}". Use one of: ${REVIEWER_ROLES.join(', ')} (roles only, never personal names).`);
      return 1;
    }
    const saved = writeUserRole(matched);
    ctx.out(`Saved role: ${saved.role} (~/.luci/profile.json)`);
    return 0;
  }

  if (sub === 'gate' || sub === 'on' || sub === 'off') {
    let agent: GateAgent | null = null;
    let mode: 'eval' | 'on' | 'off' | 'install' | 'remove' = sub === 'on' ? 'on' : sub === 'off' ? 'off' : 'eval';
    for (let i = 0; i < rest.length; i++) {
      const a = rest[i]!;
      if (a === '--on' || a === 'on') mode = 'on';
      else if (a === '--off' || a === 'off') mode = 'off';
      else if (a === '--install' || a === 'install') mode = 'install';
      else if (a === '--remove' || a === 'remove') mode = 'remove';
      else if (a === '--status' || a === 'status') mode = 'eval';
      else if (a === '--agent' || a.startsWith('--agent=')) {
        const val = a === '--agent' ? (rest[++i] ?? '') : a.slice('--agent='.length);
        if (!isGateAgent(val)) {
          ctx.err(`Unknown gate agent "${val}". Supported: ${GATE_AGENTS.join(', ')}.`);
          return 1;
        }
        agent = val;
      } else {
        ctx.err(`Unknown option for spec ${sub}: ${a}`);
        return 1;
      }
    }

    if (mode === 'on') {
      const targets = agent ? [agent] : projectAgents(root);
      const installed = installAgentHooks(root, targets, { kinds: ['gate'] });
      const okResults = installed.results.filter(r => r.action !== 'error');
      const errResults = installed.results.filter(r => r.action === 'error');
      const hasAnyHooks = okResults.length > 0 || installedAgentHooks(root, { kinds: ['gate'] }).length > 0;
      writeOnSpecConfig(root, { blockDone: hasAnyHooks });
      if (okResults.length > 0) {
        const okAgents = okResults.map(r => r.agent);
        const claim = formatGateClaim(okAgents);
        const writtenFiles = okResults.filter(r => !r.manual).map(r => r.file);
        const manualFiles = okResults.filter(r => r.manual).map(r => r.file);
        const extra = [
          ...(writtenFiles.length > 0 ? [`Hook files: ${writtenFiles.join(', ')}.`] : []),
          ...(manualFiles.length > 0 ? [`Added by hand: ${manualFiles.join(', ')}.`] : [])
        ].join(' ');
        ctx.out(`On spec gate: enabled for ${formatGateAgents(okAgents)}.${claim ? ` ${claim}` : ''}${extra ? ` ${extra}` : ''}`);
        for (const r of okResults) {
          ctx.out(`  ${r.action === 'unchanged' ? '=' : '+'} ${r.file}${r.manual ? ' (added by hand)' : ''}${r.note ? `: ${r.note}` : ''}`);
        }
      } else {
        ctx.out('On spec gate: no agent hooks were added.');
      }
      for (const r of errResults) {
        if (r.error) ctx.err(r.error);
      }
      return errResults.length > 0 ? 1 : 0;
    }

    if (mode === 'off') {
      writeOnSpecConfig(root, { blockDone: false });
      ctx.out('On spec agent gate disabled. Agents will not be stopped for drift.');
      return 0;
    }

    if (mode === 'install') {
      const targets = agent ? [agent] : projectAgents(root);
      const installed = installAgentHooks(root, targets, { kinds: ['gate'] });
      if (installed.results.length === 0) {
        ctx.out('No hook-capable agents configured (Claude Code, Cursor, or Codex).');
        return 0;
      }
      const okResults = installed.results.filter(r => r.action !== 'error');
      const errResults = installed.results.filter(r => r.action === 'error');
      if (okResults.length > 0) {
        const claim = formatGateClaim(okResults.map(r => r.agent));
        ctx.out(`Installed On spec gate hooks${claim ? ` (${claim})` : ''}:`);
        for (const r of okResults) {
          ctx.out(`  ${r.action === 'unchanged' ? '=' : '+'} ${r.file} (${r.manual ? 'added by hand' : r.action})${r.note ? `: ${r.note}` : ''}`);
        }
      }
      for (const r of errResults) {
        if (r.error) ctx.err(r.error);
      }
      return errResults.length > 0 ? 1 : 0;
    }

    if (mode === 'remove') {
      const removed = removeAgentHooks(root, agent ? [agent] : GATE_AGENTS, { kinds: ['gate'] });
      if (readBrainJsonObject(root) !== null && installedAgentHooks(root, { kinds: ['gate'] }).length === 0) {
        writeOnSpecConfig(root, { blockDone: false });
      }
      if (removed.length === 0) {
        ctx.out('No Luci On spec gate hooks found.');
        return 0;
      }
      let hasError = false;
      for (const r of removed) {
        if (r.action === 'error' && r.error) {
          ctx.err(r.error);
          hasError = true;
        } else {
          ctx.out(`  - ${r.file} (removed Luci On spec hook)`);
        }
      }
      return hasError ? 1 : 0;
    }

    const stdinText = (agent || ctx.stdinText !== undefined) ? await readStdin(ctx.stdinText) : '';
    const outcome = evaluateAgentGate(root, {
      agent: agent ?? 'claude',
      stdinText,
      editRecords: () => readBlinkEditRecordsCached(root),
      readOnly: !agent
    });
    // Blink waits for this decision: a blocked stop means the agent's turn isn't over
    if (agent === 'claude') recordBlinkGateDecision(root, { stdinText, blocked: outcome.blocked });
    if (agent) {
      // Machine hook protocol: keep stdout/stderr exact for Claude Code, Cursor, and Codex hooks
      if (outcome.stdout) ctx.out(outcome.stdout.trimEnd());
      if (outcome.stderr) ctx.err(outcome.stderr.trimEnd());
      return outcome.exitCode;
    }

    // Direct CLI invocation (`luci spec gate`): always print clear human-readable gate state
    const config = readOnSpecConfig(root);
    const hooks = installedAgentHooks(root, { kinds: ['gate'] });
    const claim = formatGateClaim(hooks);
    const state = new SpecStore(root).readState();
    ctx.out(`On spec gate: ${config.blockDone ? 'on' : 'off'} (hooks: ${hooks.length ? formatGateAgents(hooks) : 'none'}).${claim ? ` ${claim}` : ''}`);
    if (outcome.blocked) {
      if (outcome.stderr) ctx.err(outcome.stderr.trimEnd());
      return outcome.exitCode;
    }
    if (outcome.reason === 'disabled') {
      ctx.out('Allowed: agent gate is off.');
    } else if (outcome.reason === 'limit-reached') {
      ctx.out(`Allowed (needs you): ${outcome.needsHumanCount} component${outcome.needsHumanCount === 1 ? '' : 's'} reached the 2-round auto-fix cap.`);
    } else if (outcome.reason === 'no-state' || state.components.length === 0) {
      ctx.out('Allowed: no checked components yet.');
    } else {
      ctx.out(`Allowed: ${formatSpecSummary(state.components)}.`);
    }
    return outcome.exitCode;
  }

  ctx.err(`Unknown spec subcommand: ${sub}`);
  ctx.err(`Usage: ${PRODUCT.command} ${SPEC_HELP}`);
  return 1;
};
