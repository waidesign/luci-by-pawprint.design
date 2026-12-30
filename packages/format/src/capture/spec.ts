/**
 * On spec (v0.7): verdicts, rule provenance/challenges, Spec report, and the single shared
 * meaning of "verified" across Luci. Built directly on Design Check (check.ts / read.ts).
 * Pure and browser-safe: no Node imports.
 */
import { z } from 'zod';
import { REVIEWER_ROLES, type ReviewerRole } from '../feedback/schema.js';
import { CHECK_KINDS, pairPartsByPositionAndKind, type CheckDifference, type CheckResult } from './check.js';
import type { ComponentSpec } from './read.js';
import { oneLine } from '../untrusted.js';
import { RULE_ORIGINS, type RuleOrigin } from './schema.js';

export { RULE_ORIGINS, type RuleOrigin };

export const SPEC_STATES = ['on-spec', 'drift', 'no-rule', 'excused'] as const;
export type SpecStateKind = (typeof SPEC_STATES)[number];

/** Exact user-facing labels from Brief 01. Never use "approved" — use "Matches your rules". */
export const SPEC_STATE_LABELS: Record<SpecStateKind, string> = {
  'on-spec': 'On spec',
  drift: 'Drift',
  'no-rule': 'No rule',
  excused: 'Excused'
};

export const SPEC_MATCHES_PHRASE = 'Matches your rules';
export const SPEC_GATE_CLAIM = 'Enforced in Claude Code, best effort elsewhere.';
export const GATE_AGENT_LABELS = {
  claude: 'Claude Code',
  cursor: 'Cursor',
  codex: 'Codex'
} as const;

export function gateAgentLabel(agent: string): string {
  return (GATE_AGENT_LABELS as Record<string, string>)[agent] ?? agent;
}

export function formatGateAgents(agents: readonly string[]): string {
  return agents.map(gateAgentLabel).join(', ');
}

export function formatGateClaim(agents: readonly string[]): string {
  if (agents.includes('claude')) return SPEC_GATE_CLAIM;
  if (agents.length === 0) return '';
  return `Best effort in ${formatGateAgents(agents)}.`;
}
export const DEFAULT_SPEC_WIDTHS = [375, 1440] as const;
export const MAX_AUTO_FIX_ROUNDS = 2;

export const SPEC_VERDICT_REASONS = [
  'missing-rule',
  'ambiguous-rule',
  'low-confidence-match',
  'width-not-checked',
  'inconclusive',
  'excused'
] as const;
export type SpecVerdictReason = (typeof SPEC_VERDICT_REASONS)[number];

export const SPEC_REASON_MESSAGES: Record<Exclude<SpecVerdictReason, 'excused'>, string> = {
  'missing-rule': 'No saved rule matches this component.',
  'ambiguous-rule': 'More than one saved rule could match this component.',
  'low-confidence-match': "This element doesn't look like the Figma layer. Change match?",
  'width-not-checked': "Luci couldn't load this width.",
  inconclusive: "Luci couldn't compare enough styles for this component."
};

export const formatWidthNotCheckedNote = (widths: readonly number[]): string =>
  widths.map(w => `Not checked at ${w}px: Luci couldn't load this width.`).join(' ');

export const RULE_HISTORY_KINDS = [
  'created',
  'excuse',
  'updated',
  'reviewed',
  'restored',
  'figma-override',
  'conflict-keep',
  'conflict-change'
] as const;
export type RuleHistoryKind = (typeof RULE_HISTORY_KINDS)[number];

export const onSpecConfigSchema = z.object({
  blockDone: z.boolean().optional(),
  hoverBadge: z.boolean().optional()
});
export type OnSpecConfig = z.infer<typeof onSpecConfigSchema>;

export const blinkConfigSchema = z.object({
  editTracking: z.boolean().optional()
});
export type BlinkConfig = z.infer<typeof blinkConfigSchema>;

export const specDifferenceSchema = z.object({
  kind: z.enum(CHECK_KINDS),
  part: z.string().max(200),
  state: z.string().max(40).optional(),
  property: z.string().max(200),
  expected: z.string().max(1000),
  actual: z.string().max(1000),
  width: z.number().int().positive().optional(),
  comment: z.string().max(2000),
  priority: z.enum(['high', 'medium', 'low'])
});
export type SpecDifference = z.infer<typeof specDifferenceSchema>;

export const specExcuseSchema = z.object({
  reason: z.string().trim().min(1, 'A reason is required to excuse drift').max(2000),
  role: z.enum(REVIEWER_ROLES),
  at: z.iso.datetime(),
  property: z.string().max(200).optional()
});
export type SpecExcuse = z.infer<typeof specExcuseSchema>;

export const specComponentSchema = z.object({
  id: z.string().min(1).max(1200),
  name: z.string().min(1).max(300),
  selector: z.string().min(1).max(1000),
  page: z.string().min(1).max(2000),
  ruleFile: z.string().min(1).max(1000).nullable(),
  state: z.enum(SPEC_STATES),
  checkedAt: z.iso.datetime(),
  widthsChecked: z.array(z.number().int().positive()).max(8),
  matches: z.number().int().nonnegative(),
  differences: z.array(specDifferenceSchema).max(500),
  fixRounds: z.number().int().nonnegative().default(0),
  needsHuman: z.boolean().default(false),
  lastBlockedAt: z.iso.datetime().nullable().optional(),
  reason: z.enum(SPEC_VERDICT_REASONS).optional(),
  matchedRuleFile: z.string().min(1).max(1000).optional(),
  hadRule: z.boolean().optional(),
  variant: z.string().min(1).max(120).optional(),
  note: z.string().max(500).optional(),
  excuse: specExcuseSchema.nullable().optional()
});
export type SpecComponent = z.infer<typeof specComponentSchema>;

export const specTaskStateSchema = z.object({
  version: z.literal(1),
  taskKey: z.string().min(1).max(200),
  updatedAt: z.iso.datetime(),
  /** When the last finished check started, whether or not it changed a verdict. Older files don't have it. */
  lastCheckedAt: z.iso.datetime().optional(),
  widths: z.array(z.number().int().positive()).min(1).max(4),
  components: z.array(specComponentSchema).max(500)
});
export type SpecTaskState = z.infer<typeof specTaskStateSchema>;

export const ruleHistoryEntrySchema = z.object({
  kind: z.enum(RULE_HISTORY_KINDS),
  role: z.enum(REVIEWER_ROLES),
  at: z.iso.datetime(),
  origin: z.enum(RULE_ORIGINS).optional(),
  reason: z.string().max(2000).optional(),
  note: z.string().max(2000).optional(),
  component: z.string().max(1000).optional(),
  property: z.string().max(200).optional()
});
export type RuleHistoryEntry = z.infer<typeof ruleHistoryEntrySchema>;

export const ruleMetaSchema = z.object({
  origin: z.enum(RULE_ORIGINS),
  originDetail: z.string().max(2000).optional(),
  confirmedByRole: z.enum(REVIEWER_ROLES),
  confirmedAt: z.iso.datetime(),
  history: z.array(ruleHistoryEntrySchema).max(500)
});
export type RuleMeta = z.infer<typeof ruleMetaSchema>;

export const rulesMetaFileSchema = z.object({
  version: z.literal(1),
  rules: z.record(z.string(), ruleMetaSchema)
});
export type RulesMetaFile = z.infer<typeof rulesMetaFileSchema>;

/** Single shared meaning of "verified" across Luci (Brief 01 req. 21). */
export function isVerifiedOnSpec(component: Pick<SpecComponent, 'state'>): boolean {
  return component.state === 'on-spec';
}

const LAYOUT_BOX_PROPS = /^(width|height|min-width|max-width|min-height|max-height|padding(-top|-right|-bottom|-left)?|margin(-top|-right|-bottom|-left)?|gap|row-gap|column-gap|display|flex(-direction|-wrap|-grow|-shrink)?|grid-template-columns|align-items|justify-content)$/;
const UNRESOLVED_DYNAMIC_VALUE = /\bvar\s*\(|\bclamp\s*\(|\bcalc\s*\([^)]*\b(vw|vh|dvw|dvh|svw|svh|lvw|lvh|cqw|cqh|cqi|cqb)\b/i;
const ESTIMATED_A11Y = /estimated|over an image|check by eye/i;

/** Returns true when a CheckDifference comes from an unreliable or inconclusive measurement. */
export function isUnreliableDifference(diff: Pick<CheckDifference, 'kind' | 'property' | 'expected' | 'actual' | 'comment'>, stylesReadable = true): boolean {
  if (!stylesReadable && diff.kind === 'style' && LAYOUT_BOX_PROPS.test(diff.property)) {
    return true;
  }
  if (diff.kind === 'accessibility' && (ESTIMATED_A11Y.test(diff.actual) || ESTIMATED_A11Y.test(diff.comment))) {
    return true;
  }
  if ((diff.kind === 'style' || diff.kind === 'state') && (UNRESOLVED_DYNAMIC_VALUE.test(diff.expected) || UNRESOLVED_DYNAMIC_VALUE.test(diff.actual))) {
    return true;
  }
  return false;
}

const normalizeTag = (el: string | undefined): string => (el ?? '').trim().toLowerCase().split(/[\s.#\[]/)[0] ?? '';

/** Container families that are commonly interchangeable (e.g. button vs anchor CTA, div vs section card). */
function compatibleContainerTags(a: string, b: string): boolean {
  if (!a || !b || a === b) return true;
  const groups = [
    new Set(['button', 'a']),
    new Set(['div', 'section', 'article', 'aside', 'main', 'header', 'footer', 'nav', 'li'])
  ];
  return groups.some(g => g.has(a) && g.has(b));
}

export interface EvaluateVerdictInput {
  ruleFile: string | null;
  ambiguousRule?: boolean;
  design?: ComponentSpec | null;
  built?: ComponentSpec | null;
  result?: CheckResult | null;
  stylesReadable?: boolean;
  excuse?: SpecExcuse | null;
  width?: number;
}

export interface EvaluatedVerdict {
  state: SpecStateKind;
  matches: number;
  differences: SpecDifference[];
  filteredCount: number;
  reason?: SpecVerdictReason;
}

/**
 * Compute an On spec verdict from a Design Check result, strictly enforcing
 * "prefer No rule over a wrong verdict" (Brief 01 req. 8).
 */
export function evaluateSpecVerdict(input: EvaluateVerdictInput): EvaluatedVerdict {
  // 1. No rule or ambiguous rule mapping -> No rule
  if (!input.ruleFile || input.ambiguousRule || !input.result) {
    return {
      state: 'no-rule',
      matches: 0,
      differences: [],
      filteredCount: 0,
      reason: input.ambiguousRule ? 'ambiguous-rule' : 'missing-rule'
    };
  }

  // 2. Low-confidence element/rule mapping -> No rule instead of a wall of false diffs
  if (input.design && input.built) {
    const designContainer = normalizeTag(input.design.parts[0]?.element);
    const builtContainer = normalizeTag(input.built.parts[0]?.element);
    if (!compatibleContainerTags(designContainer, builtContainer)) {
      const requiredParts = input.design.parts.filter(p => !p.optional);
      let matchedParts = 0;
      if (input.design.meta.origin === 'figma') {
        const paired = pairPartsByPositionAndKind(requiredParts, input.built.parts);
        matchedParts = paired.pairs.length;
      } else {
        const builtPartNames = new Set(input.built.parts.map(p => p.part));
        matchedParts = requiredParts.filter(p => builtPartNames.has(p.part)).length;
      }
      const overlap = requiredParts.length > 0 ? matchedParts / requiredParts.length : 0;
      if (overlap < 0.5 || (requiredParts.length <= 1 && input.result.matches.length === 0)) {
        return {
          state: 'no-rule',
          matches: 0,
          differences: [],
          filteredCount: 0,
          reason: 'low-confidence-match'
        };
      }
    }
  }

  // 3. Filter unreliable / inconclusive differences
  const stylesReadable = input.stylesReadable ?? true;
  const rawDiffs = input.result.differences;
  const kept: SpecDifference[] = [];
  let filteredCount = 0;
  for (const d of rawDiffs) {
    if (isUnreliableDifference(d, stylesReadable)) {
      filteredCount++;
      continue;
    }
    kept.push(input.width !== undefined ? { ...d, width: input.width } : { ...d });
  }

  const matches = input.result.matches.length;
  if (matches === 0 && kept.length === 0) {
    return {
      state: 'no-rule',
      matches: 0,
      differences: [],
      filteredCount,
      reason: 'inconclusive'
    };
  }

  // 4. Excused takes precedence over Drift when a non-empty reason exists
  if (kept.length > 0 && input.excuse && input.excuse.reason.trim().length > 0) {
    return {
      state: 'excused',
      matches,
      differences: kept,
      filteredCount,
      reason: 'excused'
    };
  }

  return {
    state: kept.length === 0 ? 'on-spec' : 'drift',
    matches,
    differences: kept,
    filteredCount
  };
}

export interface RuleChallengeStatus {
  challenged: boolean;
  excuseCount: number;
  challengeCount: number;
  distinctRoles: ReviewerRole[];
  message: string | null;
}

/**
 * Challenge counter (Brief 01 req. 23 & Brief 04):
 * Counts Excuses and (in 0.10) conflict challenges since the last 'updated' or 'reviewed' event.
 * Triggers at >= 3 Excuses from any role (0.7) OR >= 3 challenges from >= 2 roles (ready for 0.10).
 */
export function getRuleChallengeStatus(meta: Pick<RuleMeta, 'history'> | null | undefined): RuleChallengeStatus {
  if (!meta || meta.history.length === 0) {
    return { challenged: false, excuseCount: 0, challengeCount: 0, distinctRoles: [], message: null };
  }
  let start = 0;
  for (let i = meta.history.length - 1; i >= 0; i--) {
    const kind = meta.history[i]!.kind;
    if (kind === 'updated' || kind === 'reviewed') {
      start = i + 1;
      break;
    }
  }
  const active = meta.history.slice(start);
  let excuseCount = 0;
  let challengeCount = 0;
  const roles = new Set<ReviewerRole>();

  for (const entry of active) {
    if (entry.kind === 'excuse') {
      excuseCount++;
      challengeCount++;
      roles.add(entry.role);
    } else if (entry.kind === 'conflict-keep' || entry.kind === 'conflict-change') {
      challengeCount++;
      roles.add(entry.role);
    }
  }

  const distinctRoles = [...roles];
  const challenged = excuseCount >= 3 || (challengeCount >= 3 && distinctRoles.length >= 2);
  const count = Math.max(excuseCount, challengeCount);
  return {
    challenged,
    excuseCount,
    challengeCount,
    distinctRoles,
    message: challenged ? `This rule has been challenged ${count} times. Review it?` : null
  };
}

export function isRuleChallenged(meta: Pick<RuleMeta, 'history'> | null | undefined): boolean {
  return getRuleChallengeStatus(meta).challenged;
}

export interface SpecCounts {
  total: number;
  ruled: number;
  onSpec: number;
  drift: number;
  excused: number;
  noRule: number;
  widthNotChecked: number;
  needsHuman: number;
}

export function summarizeSpecCounts(components: readonly SpecComponent[]): SpecCounts {
  let onSpec = 0;
  let drift = 0;
  let excused = 0;
  let noRule = 0;
  let widthNotChecked = 0;
  let needsHuman = 0;
  for (const c of components) {
    if (c.state === 'on-spec') onSpec++;
    else if (c.state === 'drift') {
      drift++;
      if (c.needsHuman) needsHuman++;
    } else if (c.state === 'excused') excused++;
    else if (c.reason === 'width-not-checked') widthNotChecked++;
    else noRule++;
  }
  return {
    total: components.length,
    ruled: components.length - noRule,
    onSpec,
    drift,
    excused,
    noRule,
    widthNotChecked,
    needsHuman
  };
}

/** Calm summary shared by the after-edit pill and `luci spec status`. */
export function formatSpecSummary(components: readonly SpecComponent[]): string {
  const c = summarizeSpecCounts(components);
  const parts = [`${c.onSpec}/${c.total} on spec`];
  if (c.needsHuman > 0) parts.push(`${c.needsHuman} need you`);
  const autoDrift = c.drift - c.needsHuman;
  if (autoDrift > 0) parts.push(`${autoDrift} drift`);
  if (c.excused > 0) parts.push(`${c.excused} excused`);
  if (c.widthNotChecked > 0) parts.push(`${c.widthNotChecked} not checked`);
  if (c.noRule > 0) parts.push(`${c.noRule} no rule`);
  return parts.join(' · ');
}

export interface UrgentPillInput {
  components?: readonly SpecComponent[];
  specCounts?: Pick<SpecCounts, 'needsHuman' | 'onSpec' | 'total'>;
  needYou?: number;
  sideEffects?: number;
  changesNotChecked?: boolean;
  partlyChecked?: boolean;
  figmaQuestions?: number;
  figmaChanges?: number;
  onSpec?: number;
  onSpecTotal?: number;
  /** Added when nothing needs the person and every component is on spec (a checked result with only the changes they asked for). */
  cleanLine?: string | undefined;
}

export interface UrgentPillOutput {
  text: string;
  icon: 'warning' | 'on-spec';
  parts: string[];
  overflowCount: number;
}

/**
 * Format the single unified pill using urgent-first priority, max 2 parts, `+N more` overflow,
 * `Changes not checked` overriding `Partly checked`, and clean `"<X>/<Y> on spec"`, fed from `summarizeSpecCounts`.
 */
export function formatUrgentPill(input: UrgentPillInput): UrgentPillOutput {
  const counts = input.components ? summarizeSpecCounts(input.components) : input.specCounts;
  const parts: string[] = [];
  const needYou = Math.max(0, Math.floor(input.needYou ?? counts?.needsHuman ?? 0));
  const sideEffects = Math.max(0, Math.floor(input.sideEffects ?? 0));
  const figmaQuestions = Math.max(0, Math.floor(input.figmaQuestions ?? 0));
  const figmaChanges = Math.max(0, Math.floor(input.figmaChanges ?? 0));
  const onSpec = Math.max(0, Math.floor(input.onSpec ?? counts?.onSpec ?? 0));
  const onSpecTotal = Math.max(0, Math.floor(input.onSpecTotal ?? counts?.total ?? 0));

  if (needYou > 0) parts.push(`${needYou} need you`);
  if (sideEffects > 0) parts.push(sideEffects === 1 ? '1 side effect' : `${sideEffects} side effects`);
  if (input.changesNotChecked) parts.push('Changes not checked');
  else if (input.partlyChecked) parts.push('Partly checked');
  if (figmaQuestions > 0) parts.push(figmaQuestions === 1 ? '1 Figma question' : `${figmaQuestions} Figma questions`);
  if (figmaChanges > 0) parts.push(figmaChanges === 1 ? '1 Figma change' : `${figmaChanges} Figma changes`);
  const urgent = parts.length > 0;
  if (onSpecTotal > 0) parts.push(`${onSpec}/${onSpecTotal} on spec`);
  if (input.cleanLine && !urgent && onSpec === onSpecTotal) parts.push(input.cleanLine);

  if (parts.length === 0) {
    return { text: '0/0 on spec', icon: 'on-spec', parts: [], overflowCount: 0 };
  }

  const shown = parts.slice(0, 2);
  const overflowCount = Math.max(0, parts.length - 2);
  const text = overflowCount > 0 ? `${shown.join(' · ')} · +${overflowCount} more` : shown.join(' · ');
  return {
    text,
    icon: sideEffects > 0 ? 'warning' : 'on-spec',
    parts: shown,
    overflowCount
  };
}

export const formatUrgentPillText = (input: UrgentPillInput): string => formatUrgentPill(input).text;

/** Suggested agent closing line (Brief 01 req. 18): "Done · 10/12 on spec · 2 need you". */
export function formatAgentSummaryLine(stateOrComponents: Pick<SpecTaskState, 'components'> | readonly SpecComponent[]): string {
  const list = 'components' in stateOrComponents ? stateOrComponents.components : stateOrComponents;
  return `Done · ${formatSpecSummary(list)}`;
}

/** Concise drift description: "padding 14px, rule says 16px (--space-4)". */
export function formatDriftDetail(diff: Pick<SpecDifference, 'kind' | 'part' | 'state' | 'property' | 'expected' | 'actual' | 'width' | 'comment'>): string {
  const widthPrefix = diff.width ? `[${diff.width}px] ` : '';
  const statePrefix = diff.state ? `${diff.state} ` : '';
  if (diff.kind === 'part' && diff.property === 'structure') {
    return `${widthPrefix}${diff.comment}`;
  }
  if (diff.expected && diff.actual && diff.property) {
    return `${widthPrefix}${statePrefix}${diff.property} ${diff.actual}, rule says ${diff.expected}`;
  }
  return `${widthPrefix}${diff.comment}`;
}

export function formatRuleOrigin(meta: Pick<RuleMeta, 'origin' | 'originDetail'>): string {
  switch (meta.origin) {
    case 'capture':
      return meta.originDetail ? `Captured from ${meta.originDetail}` : 'Captured from browser';
    case 'figma':
      return meta.originDetail ? `Imported from Figma (${meta.originDetail})` : 'Imported from Figma';
    case 'update-rule':
      return meta.originDetail ? `Updated from build (${meta.originDetail})` : 'Updated from build';
    case 'manual':
      return meta.originDetail ? `Manual rule (${meta.originDetail})` : 'Manual rule';
  }
}

const escapeCell = (s: string): string => s.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');

/**
 * Plain markdown Spec report (Brief 01 req. 19): totals, states, drift details, Excused reasons,
 * and No-rule list, ready to copy into a PR or print from the CLI.
 */
export function formatSpecReport(
  state: SpecTaskState,
  rulesMeta?: Readonly<Record<string, RuleMeta>>
): string {
  const counts = summarizeSpecCounts(state.components);
  const verdict = counts.drift === 0 && counts.total > 0
    ? SPEC_MATCHES_PHRASE
    : counts.needsHuman > 0
      ? `${counts.needsHuman} need you`
      : counts.drift > 0
        ? `${counts.drift} drifting`
        : 'No components checked yet';

  const lines: string[] = [
    '# Spec report',
    '',
    `- **Summary:** ${formatSpecSummary(state.components)} (${verdict})`,
    `- **Checked:** ${state.updatedAt} (widths: ${state.widths.map(w => `${w}px`).join(', ')})`,
    `- **Task:** ${state.taskKey}`
  ];

  if (state.components.length > 0) {
    lines.push('', '| Component | State | Rule | Details |', '| --- | --- | --- | --- |');
    for (const c of state.components) {
      const ruleName = c.ruleFile ? c.ruleFile.replace(/^\.luci\/design\//, '') : 'none';
      const stateLabel = c.reason === 'width-not-checked' ? 'Not checked' : SPEC_STATE_LABELS[c.state];
      let detail = '';
      if (c.state === 'on-spec') {
        const extra = [c.variant ? `Checked as ${c.variant}` : '', c.note ?? ''].filter(Boolean).join('; ');
        detail = extra ? `${SPEC_MATCHES_PHRASE} (${extra})` : SPEC_MATCHES_PHRASE;
      } else if (c.state === 'drift') {
        const first = c.differences[0] ? formatDriftDetail(c.differences[0]) : 'Differs from rule';
        const extra = c.differences.length > 1 ? ` (+${c.differences.length - 1} more)` : '';
        const variantNote = c.variant ? `Checked as ${c.variant}; ` : '';
        detail = `${variantNote}${first}${extra}${c.needsHuman ? ' · needs you' : ''}`;
      } else if (c.state === 'excused') {
        detail = c.excuse ? `${c.excuse.reason} (${c.excuse.role})` : 'Excused';
      } else if (c.reason === 'width-not-checked') {
        detail = c.note || SPEC_REASON_MESSAGES['width-not-checked'];
      } else {
        detail = c.note || (c.reason && c.reason !== 'excused' && c.reason !== 'missing-rule' ? SPEC_REASON_MESSAGES[c.reason] : 'Add a rule?');
      }
      lines.push(`| ${escapeCell(c.name)} | ${stateLabel} | ${escapeCell(ruleName)} | ${escapeCell(detail)} |`);
    }
  }

  const drifting = state.components.filter(c => c.state === 'drift');
  if (drifting.length > 0) {
    lines.push('', '## Drift');
    for (const c of drifting) {
      const ruleKey = c.ruleFile?.replace(/^\.luci\/design\//, '') ?? '';
      const meta = ruleKey && rulesMeta ? rulesMeta[ruleKey] : undefined;
      const originNote = meta ? ` (${formatRuleOrigin(meta)}, ${meta.confirmedByRole})` : '';
      const humanNote = c.needsHuman ? ' · needs you (2 fix rounds reached)' : '';
      lines.push('', `### ${c.name} (\`${c.selector}\`)${humanNote}`);
      if (c.ruleFile) lines.push(`- Rule: \`${c.ruleFile}\`${originNote}`);
      if (c.variant) lines.push(`- Variant: Checked as ${c.variant}`);
      if (c.note) lines.push(`- Note: ${c.note}`);
      for (const d of c.differences) {
        lines.push(`- ${formatDriftDetail(d)}`);
      }
      if (meta) {
        const challenge = getRuleChallengeStatus(meta);
        if (challenge.message) lines.push(`- ${challenge.message}`);
      }
    }
  }

  const excused = state.components.filter(c => c.state === 'excused');
  if (excused.length > 0) {
    lines.push('', '## Excused');
    for (const c of excused) {
      const reason = c.excuse?.reason ?? 'No reason recorded';
      const by = c.excuse ? `${c.excuse.role}, ${c.excuse.at.slice(0, 10)}` : '';
      lines.push(`- **${c.name}** (\`${c.selector}\`): ${reason}${by ? ` (${by})` : ''}`);
    }
  }

  const widthUnchecked = state.components.filter(c => c.reason === 'width-not-checked');
  if (widthUnchecked.length > 0) {
    lines.push('', '## Not checked');
    for (const c of widthUnchecked) {
      lines.push(`- **${c.name}** (\`${c.selector}\`): ${c.note || SPEC_REASON_MESSAGES['width-not-checked']}`);
    }
  }

  const unruled = state.components.filter(c => c.state === 'no-rule' && c.reason !== 'width-not-checked');
  if (unruled.length > 0) {
    lines.push('', '## No rule');
    for (const c of unruled) {
      const action = c.note || (c.reason && c.reason !== 'excused' && c.reason !== 'missing-rule' ? SPEC_REASON_MESSAGES[c.reason] : 'Add a rule?');
      lines.push(`- **${c.name}** (\`${c.selector}\`): ${action}`);
    }
  }

  lines.push('', formatAgentSummaryLine(state), '');
  // Names, values, notes and reasons come from pages and design files: none of them may start a line of its own
  return lines.map(oneLine).join('\n');
}
