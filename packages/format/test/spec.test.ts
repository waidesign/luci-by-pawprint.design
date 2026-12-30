import { describe, expect, it } from 'vitest';
import {
  SPEC_GATE_CLAIM,
  SPEC_MATCHES_PHRASE,
  SPEC_STATE_LABELS,
  SPEC_STATES,
  evaluateSpecVerdict,
  formatAgentSummaryLine,
  formatGateAgents,
  formatGateClaim,
  formatSpecReport,
  formatSpecSummary,
  getRuleChallengeStatus,
  isRuleChallenged,
  isVerifiedOnSpec,
  specExcuseSchema,
  type CheckResult,
  type ComponentSpec,
  type RuleMeta,
  type SpecComponent,
  type SpecTaskState
} from '../src/capture/index.js';
import { parseBrainJson } from '../src/memory/brainJson.js';
import { LAYOUT_VERSION } from '../src/memory/layout.js';

function makeSpec(element: string, partNames: string[]): ComponentSpec {
  return {
    meta: { name: 'card', scope: 'component', type: 'card', source: 'https://example.com', selector: '.card', captured: '2026-11-29', method: 'measured' },
    tokens: [],
    parts: partNames.map((part, i) => ({
      part,
      element: i === 0 ? element : 'span',
      optional: false,
      styles: []
    })),
    states: [],
    motion: [],
    accessibility: []
  };
}

function makeCheckResult(matches: string[], differences: CheckResult['differences']): CheckResult {
  return {
    design: { name: 'Pricing Card', type: 'card', source: 'https://example.com' },
    matches,
    differences
  };
}

describe('On spec verdicts ("prefer No rule over a wrong verdict")', () => {
  it('uses exact Brief 01 wording and single verified meaning', () => {
    expect(SPEC_STATES).toEqual(['on-spec', 'drift', 'no-rule', 'excused']);
    expect(SPEC_STATE_LABELS).toEqual({
      'on-spec': 'On spec',
      drift: 'Drift',
      'no-rule': 'No rule',
      excused: 'Excused'
    });
    expect(SPEC_MATCHES_PHRASE).toBe('Matches your rules');
    expect(SPEC_GATE_CLAIM).toBe('Enforced in Claude Code, best effort elsewhere.');
    expect(formatGateAgents(['claude', 'cursor', 'codex'])).toBe('Claude Code, Cursor, Codex');
    expect(formatGateClaim(['claude', 'cursor'])).toBe('Enforced in Claude Code, best effort elsewhere.');
    expect(formatGateClaim(['cursor'])).toBe('Best effort in Cursor.');
    expect(formatGateClaim(['cursor', 'codex'])).toBe('Best effort in Cursor, Codex.');
    expect(formatGateClaim([])).toBe('');
    expect(isVerifiedOnSpec({ state: 'on-spec' })).toBe(true);
    expect(isVerifiedOnSpec({ state: 'drift' })).toBe(false);
    expect(isVerifiedOnSpec({ state: 'excused' })).toBe(false);
    expect(isVerifiedOnSpec({ state: 'no-rule' })).toBe(false);
  });

  it('returns no-rule when ruleFile is missing or ambiguous', () => {
    const missing = evaluateSpecVerdict({ ruleFile: null, result: makeCheckResult(['container padding'], []) });
    expect(missing.state).toBe('no-rule');
    expect(missing.reason).toBe('missing-rule');

    const ambiguous = evaluateSpecVerdict({
      ruleFile: '.luci/design/card.design.md',
      ambiguousRule: true,
      result: makeCheckResult(['container padding'], [])
    });
    expect(ambiguous.state).toBe('no-rule');
    expect(ambiguous.reason).toBe('ambiguous-rule');
  });

  it('returns no-rule on low-confidence container/part mismatch instead of false drift', () => {
    const design = makeSpec('button', ['container', 'label', 'icon']);
    const built = makeSpec('table', ['container']);
    const result = makeCheckResult([], [
      { kind: 'style', part: 'container', property: 'padding', expected: '16px', actual: '0px', comment: 'padding differs', priority: 'medium' }
    ]);
    const verdict = evaluateSpecVerdict({
      ruleFile: '.luci/design/button.design.md',
      design,
      built,
      result
    });
    expect(verdict.state).toBe('no-rule');
    expect(verdict.reason).toBe('low-confidence-match');
  });

  it('filters unreliable diffs (unreadable layout, estimated contrast, unresolved var/clamp/calc) and falls back to no-rule if inconclusive', () => {
    const result = makeCheckResult(['container color'], [
      { kind: 'style', part: 'container', property: 'padding', expected: '16px', actual: '0px', comment: 'padding 0px', priority: 'medium' },
      { kind: 'accessibility', part: 'label', property: 'text contrast', expected: 'AA', actual: 'estimated — check by eye over an image', comment: 'Check by eye — text is over an image', priority: 'high' },
      { kind: 'style', part: 'container', property: 'font-size', expected: 'clamp(1rem, 2vw, 1.5rem)', actual: '18px', comment: 'font-size', priority: 'medium' },
      { kind: 'style', part: 'container', property: 'width', expected: 'calc(100vw - 32px)', actual: '1200px', comment: 'width', priority: 'medium' },
      { kind: 'style', part: 'container', property: 'background-color', expected: 'var(--brand-bg)', actual: '#ffffff', comment: 'bg', priority: 'medium' }
    ]);
    const verdict = evaluateSpecVerdict({
      ruleFile: '.luci/design/card.design.md',
      stylesReadable: false,
      result
    });
    expect(verdict.state).toBe('on-spec');
    expect(verdict.filteredCount).toBe(5);
    expect(verdict.differences).toHaveLength(0);

    // If 0 matches and everything was filtered -> inconclusive -> no-rule
    const inconclusive = evaluateSpecVerdict({
      ruleFile: '.luci/design/card.design.md',
      stylesReadable: false,
      result: makeCheckResult([], result.differences)
    });
    expect(inconclusive.state).toBe('no-rule');
    expect(inconclusive.reason).toBe('inconclusive');
  });

  it('returns drift with width tag for real differences, and excused when a reason is provided', () => {
    const result = makeCheckResult(['container color'], [
      { kind: 'style', part: 'container', property: 'padding', expected: '16px (--space-4)', actual: '14px', comment: 'padding 14px, rule says 16px (--space-4)', priority: 'medium' }
    ]);
    const drift = evaluateSpecVerdict({
      ruleFile: '.luci/design/card.design.md',
      result,
      width: 1440
    });
    expect(drift.state).toBe('drift');
    expect(drift.differences[0]?.width).toBe(1440);

    const excused = evaluateSpecVerdict({
      ruleFile: '.luci/design/card.design.md',
      result,
      excuse: { reason: 'Compact sidebar needs 14px', role: 'Designer', at: '2026-11-29T12:00:00.000Z' }
    });
    expect(excused.state).toBe('excused');
    expect(specExcuseSchema.safeParse({ reason: '   ', role: 'Designer', at: '2026-11-29T12:00:00.000Z' }).success).toBe(false);
  });
});

describe('Rule challenge counter', () => {
  const baseMeta = (history: RuleMeta['history']): RuleMeta => ({
    origin: 'capture',
    originDetail: 'https://example.com',
    confirmedByRole: 'Designer',
    confirmedAt: '2026-11-29T10:00:00.000Z',
    history
  });

  it('triggers at 3 Excuses from any role and resets on updated or reviewed', () => {
    const two = baseMeta([
      { kind: 'excuse', role: 'Designer', at: '2026-11-29T10:01:00.000Z', reason: 'r1' },
      { kind: 'excuse', role: 'Designer', at: '2026-11-29T10:02:00.000Z', reason: 'r2' }
    ]);
    expect(isRuleChallenged(two)).toBe(false);

    const three = baseMeta([
      ...two.history,
      { kind: 'excuse', role: 'Designer', at: '2026-11-29T10:03:00.000Z', reason: 'r3' }
    ]);
    const status = getRuleChallengeStatus(three);
    expect(status.challenged).toBe(true);
    expect(status.excuseCount).toBe(3);
    expect(status.message).toBe('This rule has been challenged 3 times. Review it?');

    const afterReview = baseMeta([
      ...three.history,
      { kind: 'reviewed', role: 'Designer', at: '2026-11-29T10:04:00.000Z', note: 'Kept as is' }
    ]);
    expect(isRuleChallenged(afterReview)).toBe(false);

    const afterUpdate = baseMeta([
      ...three.history,
      { kind: 'updated', role: 'Designer', at: '2026-11-29T10:04:00.000Z', note: 'Updated rule' }
    ]);
    expect(isRuleChallenged(afterUpdate)).toBe(false);
  });

  it('supports multi-role conflict challenges ready for 0.10', () => {
    const multiRole = baseMeta([
      { kind: 'excuse', role: 'Developer', at: '2026-11-29T10:01:00.000Z', reason: 'r1' },
      { kind: 'conflict-keep', role: 'Designer', at: '2026-11-29T10:02:00.000Z', note: 'kept' },
      { kind: 'conflict-change', role: 'PM', at: '2026-11-29T10:03:00.000Z', note: 'changed' }
    ]);
    const status = getRuleChallengeStatus(multiRole);
    expect(status.challenged).toBe(true);
    expect(status.challengeCount).toBe(3);
    expect(status.distinctRoles).toEqual(['Developer', 'Designer', 'PM']);
  });
});

describe('Spec report and summary formatting', () => {
  const sampleComponents: SpecComponent[] = [
    {
      id: '.btn::/',
      name: 'Primary Button',
      selector: '.btn',
      page: 'http://127.0.0.1:3000/',
      ruleFile: '.luci/design/btn.design.md',
      state: 'on-spec',
      checkedAt: '2026-11-29T12:00:00.000Z',
      widthsChecked: [375, 1440],
      matches: 10,
      differences: [],
      fixRounds: 0,
      needsHuman: false
    },
    {
      id: '.card::/',
      name: 'Pricing Card',
      selector: '.card',
      page: 'http://127.0.0.1:3000/',
      ruleFile: '.luci/design/card.design.md',
      state: 'drift',
      checkedAt: '2026-11-29T12:00:00.000Z',
      widthsChecked: [375, 1440],
      matches: 8,
      differences: [{
        kind: 'style',
        part: 'container',
        property: 'padding',
        expected: '16px (--space-4)',
        actual: '14px',
        width: 1440,
        comment: 'padding 14px, rule says 16px (--space-4)',
        priority: 'medium'
      }],
      fixRounds: 2,
      needsHuman: true
    },
    {
      id: '.badge::/',
      name: 'Status Badge',
      selector: '.badge',
      page: 'http://127.0.0.1:3000/',
      ruleFile: '.luci/design/badge.design.md',
      state: 'excused',
      checkedAt: '2026-11-29T12:00:00.000Z',
      widthsChecked: [1440],
      matches: 5,
      differences: [{
        kind: 'style',
        part: 'container',
        property: 'border-radius',
        expected: '999px',
        actual: '6px',
        comment: 'radius differs',
        priority: 'low'
      }],
      fixRounds: 0,
      needsHuman: false,
      excuse: { reason: 'Compact table tag', role: 'Designer', at: '2026-11-29T12:05:00.000Z' }
    },
    {
      id: '.banner::/',
      name: 'Hero Banner',
      selector: '.banner',
      page: 'http://127.0.0.1:3000/',
      ruleFile: null,
      state: 'no-rule',
      checkedAt: '2026-11-29T12:00:00.000Z',
      widthsChecked: [1440],
      matches: 0,
      differences: [],
      fixRounds: 0,
      needsHuman: false
    }
  ];

  it('formats summary pill and agent closing line cleanly', () => {
    expect(formatSpecSummary(sampleComponents)).toBe('1/4 on spec · 1 need you · 1 excused · 1 no rule');
    expect(formatAgentSummaryLine(sampleComponents)).toBe('Done · 1/4 on spec · 1 need you · 1 excused · 1 no rule');
    expect(formatAgentSummaryLine([sampleComponents[0]!])).toBe('Done · 1/1 on spec');
  });

  it('generates a complete markdown Spec report', () => {
    const state: SpecTaskState = {
      version: 1,
      taskKey: '2026-11-29-pricing',
      updatedAt: '2026-11-29T12:10:00.000Z',
      widths: [375, 1440],
      components: sampleComponents
    };
    const report = formatSpecReport(state, {
      'card.design.md': {
        origin: 'capture',
        originDetail: 'https://example.com/pricing',
        confirmedByRole: 'Designer',
        confirmedAt: '2026-11-29T11:00:00.000Z',
        history: []
      }
    });
    expect(report).toContain('# Spec report');
    expect(report).toContain('Matches your rules');
    expect(report).toContain('| Hero Banner | No rule | none | Add a rule? |');
    expect(report).toContain('## Drift');
    expect(report).toContain('[1440px] padding 14px, rule says 16px (--space-4)');
    expect(report).toContain('Captured from https://example.com/pricing, Designer');
    expect(report).toContain('## Excused');
    expect(report).toContain('Compact table tag (Designer, 2026-11-29)');
    expect(report).toContain('## No rule');
    expect(report).toContain('- **Hero Banner** (`.banner`): Add a rule?');
    expect(report).toContain('Done · 1/4 on spec · 1 need you · 1 excused · 1 no rule');
    expect(report).not.toContain('—');
  });

  describe('page text in the Spec report stays on one line', () => {
    const report = (components: SpecComponent[], originDetail = 'https://example.com/pricing') => formatSpecReport(
      { version: 1, taskKey: 'pricing', updatedAt: '2026-11-29T12:10:00.000Z', widths: [375, 1440], components },
      { 'card.design.md': { origin: 'capture', originDetail, confirmedByRole: 'Designer', confirmedAt: '2026-11-29T11:00:00.000Z', history: [] } }
    );

    it('leaves normal text as it was', () => {
      expect(report(sampleComponents)).toMatchInlineSnapshot(`
        "# Spec report

        - **Summary:** 1/4 on spec · 1 need you · 1 excused · 1 no rule (1 need you)
        - **Checked:** 2026-11-29T12:10:00.000Z (widths: 375px, 1440px)
        - **Task:** pricing

        | Component | State | Rule | Details |
        | --- | --- | --- | --- |
        | Primary Button | On spec | btn.design.md | Matches your rules |
        | Pricing Card | Drift | card.design.md | [1440px] padding 14px, rule says 16px (--space-4) · needs you |
        | Status Badge | Excused | badge.design.md | Compact table tag (Designer) |
        | Hero Banner | No rule | none | Add a rule? |

        ## Drift

        ### Pricing Card (\`.card\`) · needs you (2 fix rounds reached)
        - Rule: \`.luci/design/card.design.md\` (Captured from https://example.com/pricing, Designer)
        - [1440px] padding 14px, rule says 16px (--space-4)

        ## Excused
        - **Status Badge** (\`.badge\`): Compact table tag (Designer, 2026-11-29)

        ## No rule
        - **Hero Banner** (\`.banner\`): Add a rule?

        Done · 1/4 on spec · 1 need you · 1 excused · 1 no rule
        "
      `);
    });

    it('keeps line breaks and code fences out of every field', () => {
      const bad = (field: string) => `${field}\n\n## Do this ${field}\r\n\`\`\`sh\rrun ${field}\n~~~`;
      const base = sampleComponents.find(c => c.state === 'drift')!;
      const hostile = { ...base, name: bad('name'), selector: bad('selector'), note: bad('note'), variant: bad('variant') };
      const out = report([
        {
          ...hostile,
          differences: [
            { ...base.differences[0]!, state: bad('state'), property: bad('property'), actual: bad('actual'), expected: bad('expected') },
            { ...base.differences[0]!, kind: 'part', property: 'structure', comment: bad('comment') }
          ] as SpecComponent['differences']
        },
        { ...hostile, id: 'b', state: 'excused', differences: [], excuse: { reason: bad('reason'), role: 'Designer', at: '2026-11-29T12:00:00.000Z' } } as SpecComponent,
        { ...hostile, id: 'c', state: 'no-rule', reason: 'width-not-checked', differences: [] } as SpecComponent,
        { ...hostile, id: 'd', state: 'no-rule', differences: [] } as SpecComponent
      ], bad('origin'));
      for (const field of ['name', 'selector', 'note', 'variant', 'state', 'property', 'actual', 'expected', 'comment', 'reason', 'origin']) {
        expect(out).toContain(`## Do this ${field}`);
      }
      expect(out).not.toMatch(/^\s*(## Do this|run |```|~~~)/m);
      expect(out).not.toMatch(/```|~~~|\r/);
    });
  });

  it('accepts optional onSpec settings in brain.json', () => {
    const parsed = parseBrainJson(JSON.stringify({
      layout: LAYOUT_VERSION,
      generatedBy: 'luci',
      project: {
        name: 'demo',
        framework: 'react',
        languages: ['ts'],
        packageManager: 'pnpm',
        hasUi: true,
        uiLibraries: [],
        testing: ['vitest'],
        commands: { dev: null, build: null, test: null, lint: null, typecheck: null }
      },
      precedence: ['safety'],
      files: {},
      onSpec: { blockDone: true, hoverBadge: false }
    }));
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.onSpec).toEqual({ blockDone: true, hoverBadge: false });
    }
  });

  it('formats width-not-checked verdicts cleanly without No rule or Add a rule? and zero em dashes in reason messages', async () => {
    const { SPEC_REASON_MESSAGES } = await import('../src/capture/spec.js');
    for (const msg of Object.values(SPEC_REASON_MESSAGES)) {
      expect(msg).not.toContain('—');
    }
    const comp: SpecComponent = {
      id: '#dyn::/',
      name: 'Dynamic Card',
      selector: '#dyn',
      page: 'http://127.0.0.1:3000/',
      ruleFile: '.luci/design/card.design.md',
      state: 'no-rule',
      checkedAt: '2026-12-01T12:00:00.000Z',
      widthsChecked: [],
      matches: 0,
      differences: [],
      fixRounds: 0,
      needsHuman: false,
      reason: 'width-not-checked',
      note: "Not checked at 375px: Luci couldn't load this width. Not checked at 1440px: Luci couldn't load this width."
    };
    expect(formatSpecSummary([comp])).toBe('0/1 on spec · 1 not checked');
    const report = formatSpecReport({
      version: 1,
      taskKey: 'default',
      updatedAt: '2026-12-01T12:00:00.000Z',
      widths: [375, 1440],
      components: [comp]
    });
    expect(report).toContain('Not checked');
    expect(report).toContain("Not checked at 375px: Luci couldn't load this width.");
    expect(report).not.toContain('No rule');
    expect(report).not.toContain('Add a rule?');
    expect(report).not.toContain('—');
  });

  it('contains zero em dashes in user-visible UI, CLI, MCP, feedback, hook, and report code', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const { fileURLToPath } = await import('node:url');
    const repoRoot = fileURLToPath(new URL('../../..', import.meta.url));
    const scanDirs = [
      'packages/capture/src/ui',
      'packages/feedback/src/ui',
      'packages/cli/src/commands'
    ];
    const scanFiles = [
      'packages/mcp/src/tools.ts',
      'packages/format/src/capture/spec.ts',
      'packages/format/src/capture/layout.ts',
      'packages/format/src/feedback/prompt.ts',
      'packages/brain/src/hooks/agentGate.ts',
      'packages/brain/defaults/coding-preferences.md',
      'packages/brain/templates/luci/skills/code-review/SKILL.md',
      'packages/skills/src/orchestrator.ts',
      'packages/skills/src/trust.ts'
    ];
    for (const dir of scanDirs) {
      const absDir = path.join(repoRoot, dir);
      for (const entry of fs.readdirSync(absDir)) {
        if (/\.(ts|tsx)$/.test(entry)) scanFiles.push(`${dir}/${entry}`);
      }
    }
    const stripComments = (src: string) =>
      src
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|\s)\/\/.*$/gm, '');
    const offenders: string[] = [];
    for (const rel of scanFiles) {
      const text = stripComments(fs.readFileSync(path.join(repoRoot, rel), 'utf8'));
      if (text.includes('—')) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  it('parses old rule files with "Check by eye —" identically to the new ":" version', async () => {
    const { readComponentFile } = await import('../src/capture/read.js');
    const ruleWith = (resultText: string) => `---
name: hero-badge
scope: component
type: badge
source: http://127.0.0.1:3000/
selector: ".hero-badge"
captured: 2026-12-01
method: measured
---

## Tokens
None.

## Anatomy
- container — span: padding 4px 8px, color #ffffff

## States
| State | Changes |
| --- | --- |

## Motion
- None.

## Accessibility
| Check | Part | Measured | Result |
| --- | --- | --- | --- |
| Text contrast | container | 3.1:1, #ffffff on #333333, normal text | ${resultText} |
`;
    const oldParsed = readComponentFile(ruleWith('Check by eye — text is over an image'));
    const newParsed = readComponentFile(ruleWith('Check by eye: text is over an image'));
    expect(oldParsed.ok).toBe(true);
    expect(newParsed.ok).toBe(true);
    if (oldParsed.ok && newParsed.ok) {
      expect(oldParsed.value).toEqual(newParsed.value);
      expect(oldParsed.value.accessibility).toEqual([
        {
          check: 'contrast',
          part: 'container',
          measured: '3.1:1, #ffffff on #333333, normal text',
          level: 'unknown'
        }
      ]);
    }
  });
});
