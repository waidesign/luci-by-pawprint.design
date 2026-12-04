import { describe, expect, it } from 'vitest';
import {
  BLINK_TEXT,
  buildElementIdentityKey,
  buildStructuralKey,
  classifyBlinkCollateral,
  formatUrgentPill,
  formatUrgentPillText,
  isIgnoredStateAttribute,
  isSharedFile,
  matchBaselineElements,
  matchesSharedResourceConvention,
  type BlinkElementState
} from '../src/capture/index.js';

function el(overrides: Partial<BlinkElementState> & { name: string; selector: string }): BlinkElementState {
  const component = overrides.component ?? overrides.name;
  const parentKey = overrides.parentKey ?? 'root';
  const sourceFile = overrides.sourceFile === undefined ? 'src/App.tsx' : overrides.sourceFile;
  const structuralKey = overrides.structuralKey ?? buildStructuralKey({
    parentKey,
    component,
    reactKey: null,
    sourceFile,
    siblingIndex: 0
  });
  return {
    structuralKey,
    parentKey,
    component,
    sourceFile,
    ownerFiles: overrides.ownerFiles ?? (sourceFile ? [sourceFile] : []),
    rect: overrides.rect ?? { left: 0, top: 0, width: 120, height: 40 },
    domOrder: overrides.domOrder ?? 0,
    declared: overrides.declared ?? {},
    styles: overrides.styles ?? {},
    classes: overrides.classes ?? [],
    attributes: overrides.attributes ?? {},
    ownText: overrides.ownText ?? '',
    ...overrides
  };
}

describe('urgent-first status pill (v0.9 §3.5)', () => {
  it('orders urgent parts, enforces 2-part cap with +N more, lets Changes not checked override Partly checked, and orders Figma questions before changes', () => {
    expect(formatUrgentPillText({ onSpec: 12, onSpecTotal: 12 })).toBe('12/12 on spec');
    expect(formatUrgentPill({ onSpec: 12, onSpecTotal: 12 }).icon).toBe('on-spec');

    // Side effects use calm warning icon
    const se = formatUrgentPill({ sideEffects: 1, onSpec: 12, onSpecTotal: 12 });
    expect(se.text).toBe('1 side effect · 12/12 on spec');
    expect(se.icon).toBe('warning');

    // Changes not checked supersedes Partly checked (never both)
    expect(formatUrgentPillText({
      changesNotChecked: true,
      partlyChecked: true,
      onSpec: 10,
      onSpecTotal: 12
    })).toBe('Changes not checked · 10/12 on spec');

    expect(formatUrgentPillText({
      changesNotChecked: false,
      partlyChecked: true,
      onSpec: 10,
      onSpecTotal: 12
    })).toBe('Partly checked · 10/12 on spec');

    // Figma questions appear before Figma changes, capped at 2 parts + "+N more"
    expect(formatUrgentPillText({
      figmaQuestions: 1,
      figmaChanges: 2,
      onSpec: 12,
      onSpecTotal: 12
    })).toBe('1 Figma question · 2 Figma changes · +1 more');

    expect(formatUrgentPillText({
      needYou: 2,
      sideEffects: 3,
      changesNotChecked: true,
      figmaQuestions: 2,
      figmaChanges: 1,
      onSpec: 8,
      onSpecTotal: 12
    })).toBe('2 need you · 3 side effects · +4 more');
  });
});

describe('class-free element identity (v0.9 §3.1 B)', () => {
  it('excludes textFingerprint from parentKey, uses sourceLine only as tiebreaker, and handles React keys & ambiguity', () => {
    const parentBefore = buildElementIdentityKey({
      parentKey: 'body',
      component: 'Section',
      sourceFile: 'src/Section.tsx',
      siblingIndex: 0,
      textFingerprint: 'Old heading'
    });
    const parentAfter = buildElementIdentityKey({
      parentKey: 'body',
      component: 'Section',
      sourceFile: 'src/Section.tsx',
      siblingIndex: 0,
      textFingerprint: 'Much longer new heading text'
    });
    // parentKey never includes textFingerprint
    expect(parentBefore.structuralKey).toBe(parentAfter.structuralKey);

    // Two same-text cards under different parents get distinct keys
    const cardInSectionA = buildStructuralKey({ parentKey: 'sec-a', component: 'Card', sourceFile: 'src/Card.tsx', siblingIndex: 0 });
    const cardInSectionB = buildStructuralKey({ parentKey: 'sec-b', component: 'Card', sourceFile: 'src/Card.tsx', siblingIndex: 0 });
    expect(cardInSectionA).not.toBe(cardInSectionB);

    // Adding a line above an element (sourceLine 10 -> 14) keeps the structuralKey intact
    const lineBefore = el({ name: 'Card', selector: '.card', structuralKey: cardInSectionA, sourceLine: 10, textFingerprint: 'Plan' });
    const lineAfter = el({ name: 'Card', selector: '.card', structuralKey: cardInSectionA, sourceLine: 14, textFingerprint: 'Plan' });
    const matchedLine = matchBaselineElements([lineBefore], [lineAfter]);
    expect(matchedLine.matched).toHaveLength(1);
    expect(matchedLine.ambiguousAfter).toHaveLength(0);

    // React key preserves identity when inserting a card at the top of a list
    const keyAlpha = buildStructuralKey({ parentKey: 'list', component: 'Card', reactKey: 'alpha', sourceFile: 'src/Card.tsx', siblingIndex: 0 });
    const keyNew = buildStructuralKey({ parentKey: 'list', component: 'Card', reactKey: 'new', sourceFile: 'src/Card.tsx', siblingIndex: 0 });
    const listMatch = matchBaselineElements(
      [el({ name: 'Card', selector: '#a', structuralKey: keyAlpha })],
      [el({ name: 'Card', selector: '#new', structuralKey: keyNew }), el({ name: 'Card', selector: '#a', structuralKey: keyAlpha })]
    );
    expect(listMatch.matched.map(m => m.after.selector)).toEqual(['#a']);
    expect(listMatch.added.map(a => a.selector)).toEqual(['#new']);

    // Ambiguous matches are never compared and route to not checked
    const dupA1 = el({ name: 'Item', selector: '#i1', structuralKey: 'dup', textFingerprint: 'Same', sourceLine: 5 });
    const dupA2 = el({ name: 'Item', selector: '#i2', structuralKey: 'dup', textFingerprint: 'Same', sourceLine: 5 });
    const dupB1 = el({ name: 'Item', selector: '#i1b', structuralKey: 'dup', textFingerprint: 'Same', sourceLine: 5 });
    const dupB2 = el({ name: 'Item', selector: '#i2b', structuralKey: 'dup', textFingerprint: 'Same', sourceLine: 5 });
    const ambigRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/App.tsx'],
      before: [dupA1, dupA2],
      after: [dupB1, dupB2]
    });
    expect(ambigRes.sideEffects).toHaveLength(0);
    expect(ambigRes.unattributedNotChecked).toHaveLength(2);
    expect(ambigRes.unattributedMessage).toBe('2 changes not checked. Luci couldn\'t tell which file they came from.');
    expect(ambigRes.canShowCleanLine).toBe(false);
  });
});

describe('shared-file rule (v0.9 §3.2.1)', () => {
  it('evaluates ((not in ownerFiles && not single-component sheet) || shared convention)', () => {
    const ctx = {
      trackedOwnerFiles: new Set(['src/App.tsx', 'src/Card.tsx']),
      singleComponentStylesheets: new Set(['src/Card.css', 'src/Sidebar.css'])
    };
    expect(isSharedFile('src/Card.tsx', ctx)).toBe(false);
    expect(isSharedFile('src/Sidebar.css', ctx)).toBe(false);
    expect(isSharedFile('src/App.tsx', ctx)).toBe(false);
    // Convention always makes it shared even if single-component or in ownerFiles
    expect(matchesSharedResourceConvention('src/tokens.css')).toBe(true);
    expect(isSharedFile('src/tokens.css', ctx)).toBe(true);
    expect(isSharedFile('src/index.css', ctx)).toBe(true);
    expect(isSharedFile('src/utils/themeHelper.ts', ctx)).toBe(true);
    // Stylesheet imported by multiple components (not in singleComponentStylesheets) & not in ownerFiles -> shared
    expect(isSharedFile('src/shared-buttons.css', ctx)).toBe(true);
  });
});

describe('Asked for scoping, Side effect trace rule, Moved along, and bucket completeness (v0.9 §3.2, §3.7)', () => {
  it('scopes Asked for strictly to annotated elements on annotation edits, owner chain on chat edits, and both on mixed cycles', () => {
    const card1Before = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'body|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/App.tsx'],
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const card2Before = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'body|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/App.tsx'],
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const headerBefore = el({
      name: 'Header',
      selector: '#header',
      structuralKey: 'body|Header||src/Header.tsx|0',
      sourceFile: 'src/Header.tsx',
      ownerFiles: ['src/Header.tsx', 'src/App.tsx'],
      styles: { color: 'rgb(17, 24, 39)' }
    });

    // 1. Chat edit (no annotation): ownerFiles traces both Card instances as Asked for
    const chatRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      before: [card1Before, card2Before],
      after: [
        { ...card1Before, styles: { 'background-color': 'rgb(240, 240, 240)' } },
        { ...card2Before, styles: { 'background-color': 'rgb(240, 240, 240)' } }
      ]
    });
    expect(chatRes.status).toBe('clean');
    expect(chatRes.askedFor).toHaveLength(2);
    expect(chatRes.sideEffects).toHaveLength(0);
    expect(chatRes.summaryLine).toBe(BLINK_TEXT.cleanSummary);

    // 2. Mixed cycle (annotation on #card-1 + edits to Card.tsx and Header.tsx):
    //    #card-1 and Header are Asked for, while #card-2 is checked under Kind (b)!
    const mixedRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx', 'src/Header.tsx'],
      before: [card1Before, card2Before, headerBefore],
      after: [
        { ...card1Before, classes: ['card-compact'], styles: { 'background-color': 'rgb(240, 240, 240)' } },
        { ...card2Before, classes: ['card-compact'], styles: { 'background-color': 'rgb(240, 240, 240)' } },
        { ...headerBefore, styles: { color: 'rgb(37, 99, 235)' } }
      ]
    });
    expect(mixedRes.askedFor.map(a => a.selector)).toEqual(['#card-1', '#header']);
    expect(mixedRes.sideEffects).toHaveLength(1);
    expect(mixedRes.sideEffects[0]).toMatchObject({
      kind: 'markup',
      selector: '#card-2',
      reason: 'This changed because Card is used in other places too.'
    });
  });

  it('flags Kind (a) winning rule changes including --* custom properties, groups descendants under Side effect ancestor, and skips overridden rules', () => {
    const sidebarBtn = el({
      name: 'SidebarButton',
      selector: '#sb-btn',
      structuralKey: 'root|SidebarButton||src/Sidebar.tsx|0',
      sourceFile: 'src/Sidebar.tsx',
      ownerFiles: ['src/Sidebar.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/Sidebar.css'],
      domOrder: 0
    });
    const layoutBefore = el({
      name: 'Layout',
      selector: '#layout',
      structuralKey: 'root|Layout||src/Layout.tsx|0',
      sourceFile: 'src/Layout.tsx',
      ownerFiles: ['src/Layout.tsx', 'src/App.tsx'],
      domOrder: 1,
      declared: {}
    });
    const innerBtn1Before = el({
      name: 'Button',
      selector: '#btn-1',
      parentKey: layoutBefore.structuralKey,
      structuralKey: `${layoutBefore.structuralKey}|Button||src/Button.tsx|0`,
      sourceFile: 'src/Button.tsx',
      ownerFiles: ['src/Button.tsx', 'src/Layout.tsx', 'src/App.tsx'],
      domOrder: 2,
      declared: { 'background-color': { value: 'var(--accent)' } },
      styles: { 'background-color': 'rgb(15, 98, 254)' }
    });
    const innerBtn2Before = el({
      name: 'Button',
      selector: '#btn-2',
      parentKey: layoutBefore.structuralKey,
      structuralKey: `${layoutBefore.structuralKey}|Button||src/Button.tsx|1`,
      sourceFile: 'src/Button.tsx',
      ownerFiles: ['src/Button.tsx', 'src/Layout.tsx', 'src/App.tsx'],
      domOrder: 3,
      declared: { 'background-color': { value: 'var(--accent)' } },
      styles: { 'background-color': 'rgb(15, 98, 254)' }
    });
    // Overridden rule in edited Sidebar.css does NOT win on #cta
    const ctaBefore = el({
      name: 'Cta',
      selector: '#cta',
      structuralKey: 'root|Cta||src/Cta.tsx|0',
      sourceFile: 'src/Cta.tsx',
      ownerFiles: ['src/Cta.tsx', 'src/App.tsx'],
      domOrder: 4,
      declared: {
        color: { value: 'rgb(255, 255, 255)', rule: { sheetFile: 'src/Cta.css', ruleText: '#cta { color: #fff; }' } }
      },
      styles: { color: 'rgb(255, 255, 255)' },
      matchedRules: [
        { sheetFile: 'src/Sidebar.css', ruleText: '.btn { color: green; }' },
        { sheetFile: 'src/Cta.css', ruleText: '#cta { color: #fff; }' }
      ]
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      editedFiles: ['src/Sidebar.css'],
      singleComponentStylesheets: ['src/Sidebar.css'],
      before: [sidebarBtn, layoutBefore, innerBtn1Before, innerBtn2Before, ctaBefore],
      after: [
        { ...sidebarBtn, styles: { color: 'rgb(220, 38, 38)' } },
        {
          ...layoutBefore,
          declared: {
            '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: '.layout { --accent: red; }' } }
          }
        },
        { ...innerBtn1Before, styles: { 'background-color': 'rgb(255, 0, 0)' } },
        { ...innerBtn2Before, styles: { 'background-color': 'rgb(255, 0, 0)' } },
        {
          ...ctaBefore,
          matchedRules: [
            { sheetFile: 'src/Sidebar.css', ruleText: '.btn { color: purple; }' },
            { sheetFile: 'src/Cta.css', ruleText: '#cta { color: #fff; }' }
          ]
        }
      ]
    });

    expect(res.sideEffects).toHaveLength(1);
    expect(res.sideEffects[0]).toMatchObject({
      kind: 'rule',
      selector: '#layout',
      reason: "This is in src/Layout.tsx, which your agent didn't edit.",
      descendantCount: 2,
      descendantMessage: '2 elements inside changed too.'
    });
    expect(res.unattributedNotChecked).toHaveLength(0);
    expect(res.canShowCleanLine).toBe(false);
  });

  it('uses shared-component reason for Kind (a) in annotated component own stylesheet and Kind (b) own text mirror', () => {
    const card1 = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      componentStylesheets: ['src/Card.css'],
      domOrder: 0,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } }
    });
    const btn1 = el({
      name: 'button',
      component: 'Card',
      selector: '#card-1 > button',
      parentKey: card1.structuralKey,
      structuralKey: `${card1.structuralKey}|Card||src/Card.tsx|0`,
      sourceFile: 'src/Card.tsx',
      componentStylesheets: ['src/Card.css'],
      domOrder: 1,
      ownText: 'Buy'
    });
    const card2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      componentStylesheets: ['src/Card.css'],
      domOrder: 2,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } }
    });
    const btn2 = el({
      name: 'button',
      component: 'Card',
      selector: '#card-2 > button',
      parentKey: card2.structuralKey,
      structuralKey: `${card2.structuralKey}|Card||src/Card.tsx|0`,
      sourceFile: 'src/Card.tsx',
      componentStylesheets: ['src/Card.css'],
      domOrder: 3,
      ownText: 'Buy'
    });

    const ruleRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      before: [card1, card2],
      after: [
        { ...card1, declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 24px; }' } } } },
        { ...card2, declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 24px; }' } } } }
      ]
    });
    expect(ruleRes.sideEffects).toHaveLength(1);
    expect(ruleRes.sideEffects[0]?.reason).toBe('This changed because Card is used in other places too.');

    // Kind (b) own text mirror on fixed-width button label inside Card.tsx
    const textMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1 > button'],
      editedFiles: ['src/Card.tsx'],
      before: [card1, btn1, card2, btn2],
      after: [
        card1,
        { ...btn1, ownText: 'Purchase' },
        card2,
        { ...btn2, ownText: 'Purchase' }
      ]
    });
    expect(textMirrorRes.sideEffects).toHaveLength(1);
    expect(textMirrorRes.sideEffects[0]).toMatchObject({
      kind: 'markup',
      selector: '#card-2 > button',
      reason: 'This changed because Card is used in other places too.'
    });
  });

  it('never flags state classes removed on remount (is-open), state attributes, or runtime inline styles as Side effects', () => {
    expect(isIgnoredStateAttribute('aria-expanded')).toBe(true);
    expect(isIgnoredStateAttribute('data-state')).toBe(true);
    expect(isIgnoredStateAttribute('open')).toBe(true);
    expect(isIgnoredStateAttribute('checked')).toBe(true);
    expect(isIgnoredStateAttribute('value')).toBe(true);
    expect(isIgnoredStateAttribute('hidden')).toBe(true);

    const card1 = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      classes: ['card', 'is-open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });
    const card2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      classes: ['card', 'is-open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });

    // Remount removes `is-open` (set from state), resets aria-expanded/data-state, and script mutates inline style on both Cards
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [card1, card2],
      after: [
        { ...card1, classes: ['card'], attributes: { 'aria-expanded': 'false', 'data-state': 'closed' }, inlineStyle: 'opacity: 0.9', hasRuntimeStyleMutation: true },
        { ...card2, classes: ['card'], attributes: { 'aria-expanded': 'false', 'data-state': 'closed' }, inlineStyle: 'opacity: 0.9', hasRuntimeStyleMutation: true }
      ]
    });

    expect(res.sideEffects).toHaveLength(0);
    expect(res.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(res.unattributedMessage).toBe("1 changes not checked. Luci couldn't tell which file they came from.");
    expect(res.canShowCleanLine).toBe(false);
  });

  it('never treats per-instance text from props as a Kind (b) mirror (routes to not checked, never Side effect)', () => {
    const card1 = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownText: 'Starter'
    });
    const card2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownText: 'Enterprise'
    });

    // Case 1: different per-instance prop text values change on both Cards
    const diffPropsRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [card1, card2],
      after: [
        { ...card1, ownText: 'Starter Plan' },
        { ...card2, ownText: 'Enterprise Plan' }
      ]
    });
    expect(diffPropsRes.sideEffects).toHaveLength(0);
    expect(diffPropsRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(diffPropsRes.canShowCleanLine).toBe(false);

    // Case 2: even when two prop-driven texts change between identical strings, textFromProps marks it not a mirror
    const flaggedPropsRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [{ ...card1, ownText: 'Draft', textFromProps: true }, { ...card2, ownText: 'Draft', textFromProps: true }],
      after: [{ ...card1, ownText: 'Published', textFromProps: true }, { ...card2, ownText: 'Published', textFromProps: true }]
    });
    expect(flaggedPropsRes.sideEffects).toHaveLength(0);
    expect(flaggedPropsRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(flaggedPropsRes.canShowCleanLine).toBe(false);
  });

  it('classifies normal-flow shifts, flex: 1 resizes, inherited/var() children, and @container flips under Moved along without false Side effects', () => {
    const heading = el({
      name: 'Heading',
      selector: '#heading',
      structuralKey: 'root|Heading||src/Page.tsx|0',
      sourceFile: 'src/Page.tsx',
      domOrder: 0,
      rect: { left: 0, top: 0, width: 400, height: 32 },
      ownText: 'Short'
    });
    const section = el({
      name: 'Section',
      selector: '#section',
      structuralKey: 'root|Section||src/Page.tsx|0',
      sourceFile: 'src/Page.tsx',
      domOrder: 1,
      rect: { left: 0, top: 48, width: 400, height: 120 }
    });
    const flexSidebar = el({
      name: 'Sidebar',
      selector: '#sidebar',
      structuralKey: 'root|Sidebar||src/Sidebar.tsx|0',
      sourceFile: 'src/Sidebar.tsx',
      containerId: 'row',
      inFlexOrGrid: true,
      domOrder: 2,
      rect: { left: 0, top: 200, width: 200, height: 300 },
      styles: { color: 'rgb(17, 24, 39)' }
    });
    const flexContainerCard = el({
      name: 'Card',
      selector: '#flex-card',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      containerId: 'row',
      inFlexOrGrid: true,
      domOrder: 3,
      rect: { left: 200, top: 200, width: 600, height: 300 },
      declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '@container (min-width: 500px) | .card { padding-top: 24px; }' } } }
    });
    const childBadge = el({
      name: 'Badge',
      selector: '#badge',
      parentKey: flexContainerCard.structuralKey,
      structuralKey: `${flexContainerCard.structuralKey}|Badge||src/Badge.tsx|0`,
      sourceFile: 'src/Badge.tsx',
      domOrder: 4,
      styles: { 'border-top-color': 'rgb(17, 24, 39)' } // currentColor from Card
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading', '#sidebar'],
      editedFiles: ['src/Page.tsx', 'src/Sidebar.tsx'],
      stylesheetRules: {
        before: { 'src/Card.css': ['@container (min-width: 500px) | .card { padding-top: 24px; }', '.card { padding-top: 12px; }'] },
        after: { 'src/Card.css': ['@container (min-width: 500px) | .card { padding-top: 24px; }', '.card { padding-top: 12px; }'] }
      },
      before: [heading, section, flexSidebar, flexContainerCard, childBadge],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 400, height: 56 }, ownText: 'Much longer wrapped heading' },
        { ...section, rect: { left: 4, top: 56, width: 400, height: 120 } },
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        {
          ...flexContainerCard,
          rect: { left: 200, top: 200, width: 480, height: 300 },
          declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } }
        },
        { ...childBadge, styles: { 'border-top-color': 'rgb(15, 98, 254)' } }
      ]
    });

    expect(res.sideEffects).toHaveLength(0);
    expect(res.status).toBe('clean');
    expect(res.summaryLine).toBe('Only the changes you asked for.');
    expect(res.movedAlong).toEqual([
      expect.objectContaining({ selector: '#section', reason: 'Moved because Heading changed (8px down, 4px right).' }),
      expect.objectContaining({ selector: '#flex-card', reason: 'Resized because Sidebar changed.' }),
      expect.objectContaining({ selector: '#badge', reason: 'Changed because Card changed.' })
    ]);
  });

  it('emits exact approved not-checked and coverage wording and never returns the clean line on not-checked or external edits', () => {
    const unsupported = classifyBlinkCollateral({
      supportedDevServer: false,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(unsupported.summaryLine).toBe('Changes not checked: side effects work with Vite apps for now.');
    expect(unsupported.canShowCleanLine).toBe(false);

    const reloaded = classifyBlinkCollateral({
      supportedDevServer: true,
      baselineLostOnReload: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(reloaded.summaryLine).toBe('Changes not checked: the page reloaded.');

    const guardErr = classifyBlinkCollateral({
      supportedDevServer: true,
      guardError: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(guardErr.summaryLine).toBe("Changes not checked: Luci couldn't check your project's files.");

    const hooksMissing = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: false,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(hooksMissing.summaryLine).toBe("Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.");
    expect(hooksMissing.statusDetail).toBe('Edit tracking works with Claude Code, Codex and Antigravity. Run luci init to turn it on.');

    const missingList = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      missingAgentEditList: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(missingList.summaryLine).toBe("Changes not checked: Luci didn't get your agent's edit list.");

    const sharedEdited = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/tokens.css'],
      before: [],
      after: []
    });
    expect(sharedEdited.summaryLine).toBe('Changes not checked: a shared file was edited (src/tokens.css)');

    const extItem = el({
      name: 'Banner',
      selector: '#banner',
      sourceFile: 'src/Banner.tsx',
      ownerFiles: ['src/Banner.tsx'],
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const externalEdit = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: [],
      externalEditedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [{ ...extItem, styles: { color: 'rgb(220, 38, 38)' } }],
      coverage: { checked: 100, total: 140, reason: 'the rest are below the fold' }
    });
    expect(externalEdit.status).toBe('not-checked');
    expect(externalEdit.canShowCleanLine).toBe(false);
    expect(externalEdit.externalNotChecked[0]?.message).toBe('1 changes not checked. src/Banner.tsx was changed outside your agent.');
    expect(externalEdit.coverageLine).toBe('Checked 100 of 140 elements (the rest are below the fold).');

    // Missing annotated element & no visible change
    const missingAnnotated = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#gone'],
      annotatedName: 'Buy button',
      editedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    });
    expect(missingAnnotated.summaryLine).toBe("Can't find Buy button on this page.");

    const noChange = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    });
    expect(noChange.summaryLine).toBe('No visible change on this page.');
  });
});
