import { PRODUCT } from '@luci-dev/format';
import { REVIEWER_ROLES, type ReviewerRole } from '@luci-dev/format/feedback';
import {
  FIGMA_DIFF_GROUPS,
  type FigmaDiffGroup,
  type FigmaDiffItem,
  type FigmaLayersFile,
  type FigmaTokensFile
} from '@luci-dev/format/figma';
import { FigmaError, FigmaStore, SpecError, findProjectRoot, readUserRole } from '@luci-dev/brain';
import { isHelp, type CliContext, type Command } from '../context.js';
import { createLineAsker } from '../onboarding.js';

export const FIGMA_HELP = `figma [status | questions | answer | diff | accept | reject | rematch | manual | remove-rule | override]
                        Review Figma imports, answer questions, decide diffs, or keep local overrides.`;

function matchRole(raw: string): ReviewerRole | null {
  const lower = raw.trim().toLowerCase();
  return REVIEWER_ROLES.find(r => r.toLowerCase() === lower) ?? null;
}

function readFlagValue(args: readonly string[], index: number, flag: string): { value: string; nextIndex: number } {
  const eqPrefix = `${flag}=`;
  const current = args[index] ?? '';
  if (current.startsWith(eqPrefix)) {
    return { value: current.slice(eqPrefix.length), nextIndex: index };
  }
  const next = args[index + 1];
  if (next === undefined) {
    throw new FigmaError(`${flag} requires a value.`);
  }
  return { value: next, nextIndex: index + 1 };
}

const DIFF_GROUP_LABELS: Readonly<Record<FigmaDiffGroup, string>> = {
  'tokens-changed': 'Tokens changed',
  'components-changed': 'Components changed',
  renamed: 'Renamed',
  'back-in-figma': 'Back in Figma',
  'removed-in-luci': 'Removed in Luci',
  'needs-match': 'Needs a match',
  'new-in-figma': 'New in Figma',
  'code-moved': 'Code component moved',
  'local-overrides': 'Local overrides'
};

const DIFF_DECISION_LABELS: Readonly<Record<string, string>> = {
  pending: 'Waiting for you',
  accepted: 'Accepted',
  rejected: 'Rejected',
  'kept-override': 'Local override kept',
  'used-figma': 'Figma value used',
  rematched: 'Matched again',
  removed: 'Rule removed',
  manual: 'Kept as manual rule',
  restored: 'Restored',
  'kept-removed': 'Kept removed'
};

function ruleNameFromFile(ruleFile: string): string {
  const base = ruleFile.replace(/^\.luci\/design\//, '').split('/').pop() ?? ruleFile;
  return base
    .replace(/\.design\.md$/i, '')
    .replace(/^[^.]+\.(?:component|section|system|token|page|collection)\./i, '');
}

function diffItemDisplayName(
  item: FigmaDiffItem,
  layersFile: FigmaLayersFile,
  tokensFile: FigmaTokensFile
): string {
  const layerLabel = layersFile.layers[item.targetKey]?.label
    ?? layersFile.removed?.[item.targetKey]?.label;
  if (layerLabel) return layerLabel;
  const tokenLabel = tokensFile.tokens[item.targetKey]?.label;
  if (tokenLabel) return tokenLabel;
  const stripped = item.title
    .replace(/^(?:Needs a match|Removed in Luci|New layer|New variable|Back in Figma|Renamed|Local override on):\s*/i, '')
    .trim();
  if (stripped && stripped !== item.title) return stripped;
  if (item.ruleFile) return ruleNameFromFile(item.ruleFile);
  return item.title;
}

function formatStatusLabel(status: string): string {
  if (status === 'orphaned') return 'Needs a match';
  if (status === 'unmatched') return 'Question waiting for you';
  if (status === 'waiting-for-build') return 'Waiting for a build';
  return status;
}

async function requireHumanConfirmation(ctx: CliContext, summary: string, word = 'yes'): Promise<boolean> {
  if (!ctx.isTTY) {
    ctx.err(`This action requires a person at an interactive terminal (never non-interactive or scripted). Open Luci's dev toolbar or run \`${PRODUCT.command} figma\` directly in your terminal.`);
    return false;
  }
  const asker = ctx.ask ? null : createLineAsker();
  try {
    const reply = String((await (ctx.ask ?? asker!.ask)(`${summary} Type "${word}" to confirm: `)) ?? '').trim().toLowerCase();
    if (reply !== word.toLowerCase()) {
      ctx.out('Cancelled.');
      return false;
    }
    return true;
  } finally {
    asker?.close();
  }
}

export const figmaCommand: Command = async (args, ctx) => {
  if (isHelp(args)) {
    ctx.out(`Usage: ${PRODUCT.command} ${FIGMA_HELP}`);
    return 0;
  }

  const [sub = 'status', ...rest] = args;
  const root = findProjectRoot(ctx.cwd).root;
  const store = new FigmaStore(root);
  if (!store.available) {
    ctx.err(`No ${PRODUCT.projectDir}/ in ${root}. Run \`${PRODUCT.command} init\` first.`);
    return 1;
  }

  try {
    if (sub === 'status') {
      const jsonMode = rest.includes('--json');
      const status = store.getStatus();
      if (jsonMode) {
        ctx.out(JSON.stringify(status, null, 2));
        return 0;
      }
      const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
      ctx.out(
        `Figma imports: ${plural(status.filesCount, 'file')}, ${plural(status.framesCount, 'frame')}, ${plural(status.layersCount, 'layer')}, ${plural(status.tokensCount, 'token')}`
      );
      ctx.out(
        `Waiting: ${plural(status.questionsCount, 'question')}, ${plural(status.pendingDiffCount, 'diff item')}, ${plural(status.overridesCount, 'local override')}, ${status.orphanedCount} need a match`
      );
      for (const rule of status.matchedRules) {
        const target = rule.component || rule.selector || 'unmapped';
        const ov = rule.overrides.length ? ` (${rule.overrides.length} local override${rule.overrides.length === 1 ? '' : 's'})` : '';
        ctx.out(`  - ${rule.label} [${formatStatusLabel(rule.status)}] -> ${rule.ruleFile} (${target})${ov}`);
      }
      return 0;
    }

    if (sub === 'questions') {
      const jsonMode = rest.includes('--json');
      const qFile = store.readQuestions();
      if (jsonMode) {
        ctx.out(JSON.stringify(qFile, null, 2));
        return 0;
      }
      if (!qFile.questions.length) {
        ctx.out('No Figma questions waiting for you.');
        return 0;
      }
      ctx.out(`Figma questions (${qFile.questions.length}):`);
      for (const q of qFile.questions) {
        ctx.out(`\n[${q.id}] (${q.kind}) ${q.prompt}`);
        for (const opt of q.options) {
          ctx.out(`  - ${opt.id}: ${opt.label}${opt.detail ? ` (${opt.detail})` : ''}`);
        }
      }
      ctx.out(`\nTo answer, use the Figma tab in Luci's dev toolbar or run \`${PRODUCT.command} figma answer\` in your terminal.`);
      return 0;
    }

    if (sub === 'answer' || sub === 'accept' || sub === 'reject' || sub === 'rematch' || sub === 'manual' || sub === 'remove-rule' || sub === 'override') {
      if (!ctx.isTTY) {
        ctx.err(`\`${PRODUCT.command} figma ${sub}\` requires a person at an interactive terminal (never non-interactive or scripted). Open Luci's dev toolbar or run it in your terminal.`);
        return 1;
      }
    }

    if (sub === 'answer') {
      const positional: string[] = [];
      let customValue: string | undefined;
      let selector: string | undefined;
      let component: string | undefined;
      let file: string | undefined;
      let role: ReviewerRole = readUserRole();

      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--value' || a.startsWith('--value=')) {
          const parsed = readFlagValue(rest, i, '--value');
          customValue = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--selector' || a.startsWith('--selector=')) {
          const parsed = readFlagValue(rest, i, '--selector');
          selector = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--component' || a.startsWith('--component=')) {
          const parsed = readFlagValue(rest, i, '--component');
          component = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--file' || a.startsWith('--file=')) {
          const parsed = readFlagValue(rest, i, '--file');
          file = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--role' || a.startsWith('--role=')) {
          const parsed = readFlagValue(rest, i, '--role');
          const matched = matchRole(parsed.value);
          if (!matched) {
            ctx.err(`Unknown role: ${parsed.value}. Choose one of: ${REVIEWER_ROLES.join(', ')}`);
            return 1;
          }
          role = matched;
          i = parsed.nextIndex;
        } else if (a.startsWith('-')) {
          ctx.err(`Unknown option for figma answer: ${a}`);
          return 1;
        } else {
          positional.push(a);
        }
      }

      const [questionId, optionId, ...extraValue] = positional;
      if (!questionId || !optionId) {
        ctx.err(`Usage: ${PRODUCT.command} figma answer <questionId> <optionId> [--value <text>] [--selector <sel>] [--component <name>] [--file <path>]`);
        return 1;
      }
      if (!customValue && extraValue.length) customValue = extraValue.join(' ');
      const q = store.readQuestions().questions.find(x => x.id === questionId);
      if (!q) {
        throw new FigmaError(`Question not found: ${questionId}`);
      }
      const layersFile = store.readLayers();
      const tokensFile = store.readTokens();
      const subject = layersFile.layers[q.targetId]?.label ?? tokensFile.tokens[q.targetId]?.label ?? q.prompt;
      const opt = q.options.find(o => o.id === optionId);
      const choiceLabel = opt?.label ?? customValue ?? optionId;
      const questionPrompt = subject === q.prompt
        ? `Answer "${q.prompt}" with "${choiceLabel}"?`
        : `Answer question for ${subject} with "${choiceLabel}"?`;
      if (!await requireHumanConfirmation(ctx, questionPrompt)) {
        return 1;
      }
      const res = store.answerQuestion({
        questionId,
        optionId,
        ...(customValue ? { customValue } : {}),
        ...(selector ? { selector } : {}),
        ...(component ? { component } : {}),
        ...(file ? { file } : {}),
        role
      });
      ctx.out(`Answered ${res.question.id} with "${optionId}". Remaining questions: ${res.remaining}.`);
      return 0;
    }

    if (sub === 'diff') {
      const jsonMode = rest.includes('--json');
      const pending = store.readPendingDiff();
      if (jsonMode) {
        ctx.out(JSON.stringify(pending, null, 2));
        return 0;
      }
      if (!pending || !pending.items.length) {
        ctx.out('No pending Figma re-import diff.');
        return 0;
      }
      const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;
      const allAutoAccepted = pending.items.every(i => i.decision === 'accepted');
      if (allAutoAccepted) {
        ctx.out(`Nothing waiting. Last import: ${pending.items.length} accepted automatically.`);
      } else {
        ctx.out(`Pending Figma re-import diff (${pending.snapshot.frameLabel}, ${plural(pending.items.length, 'item')}):`);
      }
      for (const group of Object.keys(DIFF_GROUP_LABELS) as FigmaDiffGroup[]) {
        const groupItems = pending.items.filter(i => i.group === group);
        if (!groupItems.length) continue;
        const groupLabel = DIFF_GROUP_LABELS[group] ?? group;
        ctx.out(`${groupLabel} (${groupItems.length}):`);
        const redundantPrefix = `${groupLabel}: `;
        for (const item of groupItems) {
          const title = item.title.startsWith(redundantPrefix)
            ? item.title.slice(redundantPrefix.length)
            : item.title;
          const change = item.before !== undefined && item.after !== undefined
            ? `: ${item.before} -> ${item.after}`
            : '';
          const decisionLabel = DIFF_DECISION_LABELS[item.decision] ?? item.decision;
          ctx.out(`  - ${title}${change} (${decisionLabel})`);
          ctx.out(`    ID: ${item.id}`);
          if (item.suggestions?.length) {
            ctx.out(`    Suggestions: ${item.suggestions.map(s => `${s.label} (${s.detail ?? ''})`).join('; ')}`);
          }
          if (item.group === 'needs-match' && item.decision === 'pending') {
            const choices: string[] = [];
            if (item.suggestions?.length) {
              choices.push('Use this one (rematch)');
            }
            choices.push('Keep as a manual rule (manual)', 'Remove the rule (remove-rule)');
            ctx.out(`    Choices: ${choices.join(' · ')}`);
          }
        }
      }
      return 0;
    }

    if (sub === 'accept') {
      let itemId: string | undefined;
      let group: FigmaDiffGroup | undefined;
      let all = false;
      let role: ReviewerRole = readUserRole();

      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--all') {
          all = true;
        } else if (a === '--group' || a.startsWith('--group=')) {
          const parsed = readFlagValue(rest, i, '--group');
          if (!FIGMA_DIFF_GROUPS.includes(parsed.value as FigmaDiffGroup)) {
            ctx.err(`Unknown diff group: ${parsed.value}. Choose one of: ${FIGMA_DIFF_GROUPS.join(', ')}`);
            return 1;
          }
          group = parsed.value as FigmaDiffGroup;
          i = parsed.nextIndex;
        } else if (a === '--role' || a.startsWith('--role=')) {
          const parsed = readFlagValue(rest, i, '--role');
          const matched = matchRole(parsed.value);
          if (!matched) {
            ctx.err(`Unknown role: ${parsed.value}.`);
            return 1;
          }
          role = matched;
          i = parsed.nextIndex;
        } else if (a.startsWith('-')) {
          ctx.err(`Unknown option for figma accept: ${a}`);
          return 1;
        } else if (!itemId) {
          itemId = a;
        } else {
          ctx.err(`Unexpected argument for figma accept: ${a}`);
          return 1;
        }
      }

      if (group === 'needs-match') {
        ctx.err('Needs a match items cannot be accepted. Use `rematch` ("Use this one"), `manual` ("Keep as a manual rule"), or `remove-rule` ("Remove the rule").');
        return 1;
      }
      const pending = store.readPendingDiff();
      if (itemId && !all) {
        if (!pending) throw new FigmaError('No pending Figma re-import diff.');
        const target = pending.items.find(i => i.id === itemId);
        if (!target) throw new FigmaError('No matching pending diff items found.');
        if (target.group === 'needs-match') {
          const hint = target.suggestions?.length
            ? 'Use `rematch`, `manual`, or `remove-rule`.'
            : 'Use `manual` or `remove-rule`.';
          ctx.err(`Needs a match items cannot be accepted. ${hint}`);
          return 1;
        }
        const name = diffItemDisplayName(target, store.readLayers(), store.readTokens());
        if (!await requireHumanConfirmation(ctx, `Accept Figma change for ${name}?`)) {
          return 1;
        }
        const res = store.decideDiff({ itemId, action: 'accept', role });
        ctx.out(`Accepted Figma change for ${name}. Remaining items: ${res.remaining}.`);
        return 0;
      }
      if (group) {
        const groupLabel = DIFF_GROUP_LABELS[group] ?? group;
        if (!await requireHumanConfirmation(ctx, `Accept all "${groupLabel}" Figma changes?`)) {
          return 1;
        }
        const res = store.decideDiff({ group, action: 'accept', role });
        ctx.out(`Accepted group "${groupLabel}". Remaining items: ${res.remaining}.`);
        return 0;
      }
      if (!pending || !pending.items.length) {
        ctx.out('No pending Figma diff items to accept.');
        return 0;
      }
      const acceptable = pending.items.filter(i => i.decision === 'pending' && i.group !== 'needs-match' && i.group !== 'local-overrides');
      const skippedNeedsMatch = pending.items.filter(i => i.decision === 'pending' && i.group === 'needs-match').length;
      if (acceptable.length === 0) {
        if (skippedNeedsMatch > 0) {
          ctx.err(`${skippedNeedsMatch} Needs a match ${skippedNeedsMatch === 1 ? 'item' : 'items'} cannot be accepted. Use \`rematch\`, \`manual\`, or \`remove-rule\`.`);
          return 1;
        }
        ctx.out('No acceptable pending Figma diff items.');
        return 0;
      }
      if (!await requireHumanConfirmation(ctx, `Accept ${acceptable.length} pending Figma diff ${acceptable.length === 1 ? 'item' : 'items'}?`)) {
        return 1;
      }
      let remaining = pending.items.length;
      for (const item of acceptable) {
        const res = store.decideDiff({ itemId: item.id, action: 'accept', role });
        remaining = res.remaining;
      }
      ctx.out(`Accepted ${acceptable.length} diff ${acceptable.length === 1 ? 'item' : 'items'}. Remaining items: ${remaining}.`);
      if (skippedNeedsMatch > 0) {
        ctx.out(`Skipped ${skippedNeedsMatch} Needs a match ${skippedNeedsMatch === 1 ? 'item' : 'items'}; resolve them with \`rematch\`, \`manual\`, or \`remove-rule\`.`);
      }
      return 0;
    }

    if (sub === 'rematch' || sub === 'manual' || sub === 'remove-rule') {
      const positional: string[] = [];
      let swap = false;
      let role: ReviewerRole = readUserRole();
      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--swap') {
          swap = true;
        } else if (a === '--role' || a.startsWith('--role=')) {
          const parsed = readFlagValue(rest, i, '--role');
          const matched = matchRole(parsed.value);
          if (!matched) {
            ctx.err(`Unknown role: ${parsed.value}.`);
            return 1;
          }
          role = matched;
          i = parsed.nextIndex;
        } else if (a.startsWith('-')) {
          ctx.err(`Unknown option for figma ${sub}: ${a}`);
          return 1;
        } else {
          positional.push(a);
        }
      }
      const [itemId, targetKey] = positional;
      if (!itemId) {
        ctx.err(`Usage: ${PRODUCT.command} figma ${sub} <itemId>${sub === 'rematch' ? ' [targetKey] [--swap]' : ''}`);
        return 1;
      }
      const pending = store.readPendingDiff();
      if (!pending) throw new FigmaError('No pending Figma re-import diff.');
      const target = pending.items.find(i => i.id === itemId);
      if (!target) throw new FigmaError('No matching pending diff items found.');
      const name = diffItemDisplayName(target, store.readLayers(), store.readTokens());
      if (sub === 'rematch') {
        if (!targetKey && !(target.suggestions?.length)) {
          throw new FigmaError('Select a replacement Figma layer or variable.');
        }
        const confirmed = swap
          ? await requireHumanConfirmation(ctx, `Swap replacement match onto ${name} (replaces existing binding)?`, 'swap')
          : await requireHumanConfirmation(ctx, `Use replacement match for ${name}?`);
        if (!confirmed) return 1;
        const res = store.decideDiff({
          itemId,
          action: 'rematch',
          ...(targetKey ? { rematchTargetKey: targetKey } : {}),
          ...(swap ? { confirmSwap: true } : {}),
          role
        });
        ctx.out(`Used replacement match for ${name}. Remaining items: ${res.remaining}.`);
        return 0;
      }
      if (sub === 'manual') {
        if (!await requireHumanConfirmation(ctx, `Keep ${name} as a manual rule?`)) return 1;
        const res = store.decideDiff({ itemId, action: 'manual', role });
        ctx.out(`Kept ${name} as a manual rule. Remaining items: ${res.remaining}.`);
        return 0;
      }
      if (!await requireHumanConfirmation(ctx, `Remove the rule for ${name} from disk?`, 'remove')) return 1;
      const res = store.decideDiff({ itemId, action: 'remove-rule', role });
      ctx.out(`Removed rule for ${name}. Remaining items: ${res.remaining}.`);
      return 0;
    }

    if (sub === 'reject') {
      let itemId: string | undefined;
      let reason = '';
      let role: ReviewerRole = readUserRole();
      const extraReason: string[] = [];

      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--reason' || a.startsWith('--reason=')) {
          const parsed = readFlagValue(rest, i, '--reason');
          reason = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--role' || a.startsWith('--role=')) {
          const parsed = readFlagValue(rest, i, '--role');
          const matched = matchRole(parsed.value);
          if (!matched) {
            ctx.err(`Unknown role: ${parsed.value}.`);
            return 1;
          }
          role = matched;
          i = parsed.nextIndex;
        } else if (a.startsWith('-')) {
          ctx.err(`Unknown option for figma reject: ${a}`);
          return 1;
        } else if (!itemId) {
          itemId = a;
        } else {
          extraReason.push(a);
        }
      }

      const finalReason = (reason || extraReason.join(' ')).trim();
      if (!itemId || !finalReason) {
        ctx.err(`Usage: ${PRODUCT.command} figma reject <itemId> --reason <text>`);
        return 1;
      }
      const pending = store.readPendingDiff();
      if (!pending) throw new FigmaError('No pending Figma re-import diff.');
      const target = pending.items.find(i => i.id === itemId);
      if (!target) throw new FigmaError('No matching pending diff items found.');
      const name = diffItemDisplayName(target, store.readLayers(), store.readTokens());
      if (!await requireHumanConfirmation(ctx, `Reject Figma change for ${name} and keep local override (${finalReason})?`)) {
        return 1;
      }
      const res = store.decideDiff({ itemId, action: 'reject', reason: finalReason, role });
      ctx.out(`Rejected Figma change for ${name} and recorded local override (${finalReason}). Remaining items: ${res.remaining}.`);
      return 0;
    }

    if (sub === 'override') {
      let ruleFile: string | undefined;
      let part = '';
      let property = '';
      let localValue = '';
      let reason = '';
      let role: ReviewerRole = readUserRole();

      for (let i = 0; i < rest.length; i++) {
        const a = rest[i]!;
        if (a === '--part' || a.startsWith('--part=')) {
          const parsed = readFlagValue(rest, i, '--part');
          part = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--property' || a.startsWith('--property=')) {
          const parsed = readFlagValue(rest, i, '--property');
          property = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--value' || a.startsWith('--value=')) {
          const parsed = readFlagValue(rest, i, '--value');
          localValue = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--reason' || a.startsWith('--reason=')) {
          const parsed = readFlagValue(rest, i, '--reason');
          reason = parsed.value;
          i = parsed.nextIndex;
        } else if (a === '--role' || a.startsWith('--role=')) {
          const parsed = readFlagValue(rest, i, '--role');
          const matched = matchRole(parsed.value);
          if (!matched) {
            ctx.err(`Unknown role: ${parsed.value}.`);
            return 1;
          }
          role = matched;
          i = parsed.nextIndex;
        } else if (a.startsWith('-')) {
          ctx.err(`Unknown option for figma override: ${a}`);
          return 1;
        } else if (!ruleFile) {
          ruleFile = a;
        } else {
          ctx.err(`Unexpected argument for figma override: ${a}`);
          return 1;
        }
      }

      if (!ruleFile || !part.trim() || !property.trim() || !localValue.trim() || !reason.trim()) {
        ctx.err(`Usage: ${PRODUCT.command} figma override <ruleFile> --part <part> --property <prop> --value <val> --reason <text>`);
        return 1;
      }
      const mapped = Object.values(store.readLayers().layers).find(l => l.match?.rule === ruleFile);
      const name = mapped?.label ?? ruleNameFromFile(ruleFile);
      if (!await requireHumanConfirmation(ctx, `Save local override on ${name} (${part} ${property}: ${localValue})?`)) {
        return 1;
      }
      const ov = store.applyLocalOverride({ ruleFile, part, property, localValue, reason, role });
      ctx.out(`Saved local override on ${name} (${ov.part} ${ov.property}: ${ov.localValue} - ${ov.reason}).`);
      return 0;
    }

    ctx.err(`Unknown figma subcommand: ${sub}`);
    ctx.out(`\nUsage: ${PRODUCT.command} ${FIGMA_HELP}`);
    return 1;
  } catch (err) {
    if (err instanceof FigmaError || err instanceof SpecError) {
      ctx.err(err.message);
      return 1;
    }
    throw err;
  }
};
