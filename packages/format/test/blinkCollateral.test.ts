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

    // Fed directly from SpecComponent[] via summarizeSpecCounts
    expect(formatUrgentPillText({
      components: [
        {
          id: '.a::/', name: 'A', selector: '.a', page: 'http://127.0.0.1/',
          ruleFile: '.luci/design/a.design.md', state: 'on-spec',
          checkedAt: '2026-12-04T00:00:00.000Z', widthsChecked: [1440],
          matches: 2, differences: [], fixRounds: 0, needsHuman: false
        },
        {
          id: '.b::/', name: 'B', selector: '.b', page: 'http://127.0.0.1/',
          ruleFile: '.luci/design/b.design.md', state: 'drift',
          checkedAt: '2026-12-04T00:00:00.000Z', widthsChecked: [1440],
          matches: 1, differences: [], fixRounds: 2, needsHuman: true
        }
      ],
      sideEffects: 1
    })).toBe('1 need you · 1 side effect · +1 more');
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
      liveId: 'node-card-1',
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'body|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/App.tsx'],
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const card2Before = el({
      liveId: 'node-card-2',
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'body|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/App.tsx'],
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const headerBefore = el({
      liveId: 'node-header',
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

    // 2. Mixed cycle (annotation on #card-1 + edits to Card.tsx, Header.tsx, and App.tsx in card2.ownerFiles):
    //    #card-1 and Header are Asked for, while #card-2 (same sourceFile) is checked under Kind (b) BEFORE owner-chain!
    const mixedRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx', 'src/Header.tsx', 'src/App.tsx'],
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

    // Mixed cycle where #card-2 changes without a Kind (a)/(b) trace: goes to not checked (not Asked for via App.tsx)
    const mixedUntracedRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx', 'src/App.tsx'],
      before: [card1Before, card2Before],
      after: [
        { ...card1Before, ownText: 'Updated' },
        { ...card2Before, styles: { 'background-color': 'rgb(220, 38, 38)' } }
      ]
    });
    expect(mixedUntracedRes.askedFor.map(a => a.selector)).toEqual(['#card-1']);
    expect(mixedUntracedRes.sideEffects).toHaveLength(0);
    expect(mixedUntracedRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(mixedUntracedRes.canShowCleanLine).toBe(false);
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
    // Overridden rule in edited Sidebar.css matches #cta, and color DID change via Cta.css (unedited),
    // so Sidebar.css does NOT win for the changed property -> not a Side effect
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

    // Element with no owner/source file hit by an edited rule -> not checked (never shared-component reason)
    const plainDivBefore = el({
      name: 'div',
      component: 'div',
      selector: '#plain-div',
      structuralKey: 'root|div|||0',
      sourceFile: null,
      ownerFiles: [],
      domOrder: 5,
      declared: {}
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      editedFiles: ['src/Sidebar.css'],
      singleComponentStylesheets: ['src/Sidebar.css'],
      stylesheetRules: {
        before: { './src/Sidebar.css': ['.btn { color: green; }'] },
        after: { '/src/Sidebar.css': ['.layout { --accent: red; }', '.btn { color: purple; }'] }
      },
      before: [sidebarBtn, layoutBefore, innerBtn1Before, innerBtn2Before, ctaBefore, plainDivBefore],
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
          declared: {
            color: { value: 'rgb(220, 38, 38)', rule: { sheetFile: 'src/Cta.css', ruleText: '#cta { color: rgb(220, 38, 38); }' } }
          },
          styles: { color: 'rgb(220, 38, 38)' },
          matchedRules: [
            { sheetFile: 'src/Sidebar.css', ruleText: '.btn { color: purple; }' },
            { sheetFile: 'src/Cta.css', ruleText: '#cta { color: rgb(220, 38, 38); }' }
          ]
        },
        {
          ...plainDivBefore,
          declared: {
            '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: '.layout { --accent: red; }' } }
          }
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
    expect(res.unattributedNotChecked.map(u => u.selector).sort()).toEqual(['#cta', '#plain-div']);
    expect(res.canShowCleanLine).toBe(false);

    // Leaked-rule reason never names a file the agent edited (skips edited owner file, picks unedited one)
    const layoutWithEditedParent = el({
      name: 'Layout',
      selector: '#layout',
      structuralKey: 'root|Layout||src/Layout.tsx|0',
      sourceFile: null,
      ownerFiles: ['src/Sidebar.tsx', 'src/Layout.tsx'],
      domOrder: 1,
      declared: {}
    });
    const editedSourceLeaked = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      editedFiles: ['src/Sidebar.css', 'src/Sidebar.tsx'],
      singleComponentStylesheets: ['src/Sidebar.css'],
      stylesheetRules: {
        before: { 'src/Sidebar.css': [] },
        after: { 'src/Sidebar.css': ['.layout { --accent: red; }'] }
      },
      before: [sidebarBtn, layoutWithEditedParent],
      after: [
        { ...sidebarBtn, styles: { color: 'rgb(220, 38, 38)' } },
        {
          ...layoutWithEditedParent,
          declared: {
            '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: '.layout { --accent: red; }' } }
          }
        }
      ]
    });
    expect(editedSourceLeaked.sideEffects).toHaveLength(1);
    expect(editedSourceLeaked.sideEffects[0]?.reason).toBe("This is in src/Layout.tsx, which your agent didn't edit.");
    expect(editedSourceLeaked.sideEffects[0]?.reason).not.toContain('src/Sidebar.tsx');

    // When every owner file was edited (and it isn't another instance of the annotated component), route to not checked
    const layoutAllOwnersEdited = el({
      name: 'Layout',
      selector: '#layout',
      structuralKey: 'root|Layout||src/Layout.tsx|0',
      sourceFile: null,
      ownerFiles: ['src/Sidebar.tsx'],
      domOrder: 1,
      declared: {}
    });
    const allOwnersEdited = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      editedFiles: ['src/Sidebar.css', 'src/Sidebar.tsx'],
      singleComponentStylesheets: ['src/Sidebar.css'],
      stylesheetRules: {
        before: { 'src/Sidebar.css': [] },
        after: { 'src/Sidebar.css': ['.layout { --accent: red; }'] }
      },
      before: [sidebarBtn, layoutAllOwnersEdited],
      after: [
        { ...sidebarBtn, styles: { color: 'rgb(220, 38, 38)' } },
        {
          ...layoutAllOwnersEdited,
          declared: {
            '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: '.layout { --accent: red; }' } }
          }
        }
      ]
    });
    expect(allOwnersEdited.sideEffects).toHaveLength(0);
    expect(allOwnersEdited.unattributedNotChecked.map(u => u.selector)).toEqual(['#layout']);
    expect(allOwnersEdited.unattributedMessage).toBe("1 change not checked. Luci couldn't tell which file it came from.");
    expect(allOwnersEdited.canShowCleanLine).toBe(false);

    // 1-descendant singular form
    const oneDescendant = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      editedFiles: ['src/Sidebar.css'],
      singleComponentStylesheets: ['src/Sidebar.css'],
      stylesheetRules: {
        before: { 'src/Sidebar.css': [] },
        after: { 'src/Sidebar.css': ['.layout { --accent: red; }'] }
      },
      before: [sidebarBtn, layoutBefore, innerBtn1Before],
      after: [
        { ...sidebarBtn, styles: { color: 'rgb(220, 38, 38)' } },
        {
          ...layoutBefore,
          declared: {
            '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: '.layout { --accent: red; }' } }
          }
        },
        { ...innerBtn1Before, styles: { 'background-color': 'rgb(255, 0, 0)' } }
      ]
    });
    expect(oneDescendant.sideEffects[0]?.descendantCount).toBe(1);
    expect(oneDescendant.sideEffects[0]?.descendantMessage).toBe('1 element inside changed too.');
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
      stylesheetRules: {
        before: { 'src/Card.css': ['.card { padding-top: 12px; }'] },
        after: { 'src/Card.css': ['.card { padding-top: 24px; }'] }
      },
      before: [card1, card2],
      after: [
        { ...card1, declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 24px; }' } } } },
        { ...card2, declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 24px; }' } } } }
      ]
    });
    expect(ruleRes.sideEffects).toHaveLength(1);
    expect(ruleRes.sideEffects[0]?.reason).toBe('This changed because Card is used in other places too.');

    // Kind (b) attribute mirror & non-runtime inline-style mirror -> Side effect; different attr values -> not a mirror
    const attrMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [
        { ...card1, liveId: 'c1', attributes: { 'data-tone': 'neutral' } },
        { ...card2, liveId: 'c2', attributes: { 'data-tone': 'neutral' } }
      ],
      after: [
        { ...card1, liveId: 'c1', attributes: { 'data-tone': 'accent' } },
        { ...card2, liveId: 'c2', attributes: { 'data-tone': 'accent' } }
      ]
    });
    expect(attrMirrorRes.sideEffects).toHaveLength(1);
    expect(attrMirrorRes.sideEffects[0]).toMatchObject({ kind: 'markup', selector: '#card-2' });

    const inlineMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [
        { ...card1, liveId: 'c1', inlineStyle: 'gap: 8px', hasRuntimeStyleMutation: false },
        { ...card2, liveId: 'c2', inlineStyle: 'gap: 8px', hasRuntimeStyleMutation: false }
      ],
      after: [
        { ...card1, liveId: 'c1', inlineStyle: 'gap: 16px', hasRuntimeStyleMutation: false },
        { ...card2, liveId: 'c2', inlineStyle: 'gap: 16px', hasRuntimeStyleMutation: false }
      ]
    });
    expect(inlineMirrorRes.sideEffects).toHaveLength(1);
    expect(inlineMirrorRes.sideEffects[0]).toMatchObject({ kind: 'markup', selector: '#card-2' });

    const diffAttrValuesRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      editedFiles: ['src/Card.tsx'],
      before: [
        { ...card1, liveId: 'c1', attributes: { 'data-tone': 'a' } },
        { ...card2, liveId: 'c2', attributes: { 'data-tone': 'a' } }
      ],
      after: [
        { ...card1, liveId: 'c1', attributes: { 'data-tone': 'b' } },
        { ...card2, liveId: 'c2', attributes: { 'data-tone': 'c' } }
      ]
    });
    expect(diffAttrValuesRes.sideEffects).toHaveLength(0);
    expect(diffAttrValuesRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(diffAttrValuesRes.canShowCleanLine).toBe(false);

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

  it('never flags class changes on remounted instances (accordion--open), state attributes, or runtime inline styles as Side effects', () => {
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
      classes: ['card', 'accordion--open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });
    const card2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      classes: ['card', 'accordion--open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });

    // Remount (no matching liveId) removes `accordion--open` (not in any name list), resets aria-expanded/data-state, and script mutates inline style on both Cards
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
    expect(res.unattributedMessage).toBe("1 change not checked. Luci couldn't tell which file it came from.");
    expect(res.canShowCleanLine).toBe(false);
  });

  it('never treats differing per-instance text as a Kind (b) mirror (routes to not checked, never Side effect)', () => {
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
    // Non-moving child inside moved Section (parent-relative rect stays identical) -> gets no row of its own
    const sectionChild = el({
      name: 'SectionTitle',
      selector: '#section-title',
      parentKey: section.structuralKey,
      structuralKey: `${section.structuralKey}|SectionTitle||src/SectionTitle.tsx|0`,
      sourceFile: 'src/SectionTitle.tsx',
      domOrder: 2,
      rect: { left: 16, top: 16, width: 200, height: 24 }
    });
    const flexSidebar = el({
      name: 'Sidebar',
      selector: '#sidebar',
      structuralKey: 'root|Sidebar||src/Sidebar.tsx|0',
      sourceFile: 'src/Sidebar.tsx',
      containerId: 'row',
      inFlexOrGrid: true,
      domOrder: 3,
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
      domOrder: 4,
      rect: { left: 200, top: 200, width: 600, height: 300 },
      declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Card.css', ruleText: '@container (min-width: 500px) | .card { padding-top: 24px; }' } } }
    });
    const childBadge = el({
      name: 'Badge',
      selector: '#badge',
      parentKey: flexContainerCard.structuralKey,
      structuralKey: `${flexContainerCard.structuralKey}|Badge||src/Badge.tsx|0`,
      sourceFile: 'src/Badge.tsx',
      domOrder: 5,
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
      before: [heading, section, sectionChild, flexSidebar, flexContainerCard, childBadge],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 400, height: 56 }, ownText: 'Much longer wrapped heading' },
        { ...section, rect: { left: 4, top: 56, width: 400, height: 120 } },
        sectionChild,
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
    expect(res.movedAlong.some(m => m.selector === '#section-title')).toBe(false);
    expect(res.unattributedNotChecked.some(u => u.selector === '#section-title')).toBe(false);

    // Direct child (passed via children prop, unedited ownerFiles) of an Asked-for parent changing via var()/inheritance
    const sidebarLink = el({
      name: 'SidebarLink',
      selector: '#sidebar-link',
      parentKey: flexSidebar.structuralKey,
      structuralKey: `${flexSidebar.structuralKey}|SidebarLink||src/Link.tsx|0`,
      sourceFile: 'src/Link.tsx',
      ownerFiles: ['src/Link.tsx', 'src/App.tsx'],
      domOrder: 6,
      styles: { color: 'rgb(17, 24, 39)' }
    });
    const varInheritedFromAskedParent = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Sidebar.tsx'],
      before: [flexSidebar, sidebarLink],
      after: [
        { ...flexSidebar, styles: { color: 'rgb(15, 98, 254)' } },
        { ...sidebarLink, styles: { color: 'rgb(15, 98, 254)' } }
      ]
    });
    expect(varInheritedFromAskedParent.status).toBe('clean');
    expect(varInheritedFromAskedParent.sideEffects).toHaveLength(0);
    expect(varInheritedFromAskedParent.askedFor.map(a => a.selector)).toEqual(['#sidebar']);
    expect(varInheritedFromAskedParent.movedAlong).toEqual([
      expect.objectContaining({ selector: '#sidebar-link', reason: 'Changed because Sidebar changed.' })
    ]);

    // @container flip with Card.css IN editedFiles: with stylesheetRules -> Moved along; without stylesheetRules -> not checked (never Side effect)
    const containerCardEditedWithRules = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      editedFiles: ['src/Sidebar.tsx', 'src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      stylesheetRules: {
        before: { 'src/Card.css': ['@container (min-width: 500px) | .card { padding-top: 24px; }', '.card { padding-top: 12px; }'] },
        after: { 'src/Card.css': ['@container (min-width: 500px) | .card { padding-top: 24px; }', '.card { padding-top: 12px; }'] }
      },
      before: [flexSidebar, flexContainerCard],
      after: [
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        {
          ...flexContainerCard,
          rect: { left: 200, top: 200, width: 480, height: 300 },
          declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } }
        }
      ]
    });
    expect(containerCardEditedWithRules.sideEffects).toHaveLength(0);
    expect(containerCardEditedWithRules.movedAlong.map(m => m.selector)).toEqual(['#flex-card']);

    const containerCardEditedWithoutRules = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      editedFiles: ['src/Sidebar.tsx', 'src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      before: [flexSidebar, flexContainerCard],
      after: [
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        {
          ...flexContainerCard,
          rect: { left: 200, top: 200, width: 480, height: 300 },
          declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } }
        }
      ]
    });
    expect(containerCardEditedWithoutRules.sideEffects).toHaveLength(0);
    expect(containerCardEditedWithoutRules.unattributedNotChecked.map(u => u.selector)).toEqual(['#flex-card']);
    expect(containerCardEditedWithoutRules.canShowCleanLine).toBe(false);

    // @media flip -> not a Side effect (Moved along when under Asked-for ancestor, not checked when unexplained)
    const mediaBoxBefore = el({
      name: 'MediaBox',
      selector: '#media-box',
      parentKey: flexSidebar.structuralKey,
      structuralKey: `${flexSidebar.structuralKey}|MediaBox||src/MediaBox.tsx|0`,
      sourceFile: 'src/MediaBox.tsx',
      ownerFiles: ['src/MediaBox.tsx', 'src/App.tsx'],
      domOrder: 7,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Media.css', ruleText: '.m { padding-top: 12px; }' } } }
    });
    const mediaRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Sidebar.tsx', 'src/Media.css'],
      singleComponentStylesheets: ['src/Media.css'],
      stylesheetRules: {
        before: { 'src/Media.css': ['@media (min-width: 768px) | .m { padding-top: 24px; }', '.m { padding-top: 12px; }'] },
        after: { 'src/Media.css': ['@media (min-width: 768px) | .m { padding-top: 24px; }', '.m { padding-top: 12px; }'] }
      },
      before: [flexSidebar, mediaBoxBefore],
      after: [
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        { ...mediaBoxBefore, declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Media.css', ruleText: '@media (min-width: 768px) | .m { padding-top: 24px; }' } } } }
      ]
    });
    expect(mediaRes.sideEffects).toHaveLength(0);
    expect(mediaRes.movedAlong[0]).toMatchObject({ selector: '#media-box', reason: 'Changed because Sidebar changed.' });

    const mediaUnexplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading'],
      editedFiles: ['src/Page.tsx', 'src/Media.css'],
      singleComponentStylesheets: ['src/Media.css'],
      stylesheetRules: {
        before: { 'src/Media.css': ['@media (min-width: 768px) | .m { padding-top: 24px; }', '.m { padding-top: 12px; }'] },
        after: { 'src/Media.css': ['@media (min-width: 768px) | .m { padding-top: 24px; }', '.m { padding-top: 12px; }'] }
      },
      before: [heading, { ...mediaBoxBefore, parentKey: 'root', structuralKey: 'root|MediaBox||src/MediaBox.tsx|0' }],
      after: [
        { ...heading, ownText: 'Updated' },
        {
          ...mediaBoxBefore,
          parentKey: 'root',
          structuralKey: 'root|MediaBox||src/MediaBox.tsx|0',
          declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Media.css', ruleText: '@media (min-width: 768px) | .m { padding-top: 24px; }' } } }
        }
      ]
    });
    expect(mediaUnexplained.sideEffects).toHaveLength(0);
    expect(mediaUnexplained.unattributedNotChecked.map(u => u.selector)).toEqual(['#media-box']);
    expect(mediaUnexplained.canShowCleanLine).toBe(false);

    // Script class switch: explained by flex/grid container -> Moved along; unexplained -> not checked
    const roExplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      editedFiles: ['src/Sidebar.tsx'],
      before: [flexSidebar, { ...flexContainerCard, liveId: 'fc', declared: {}, classes: ['wide'] }],
      after: [
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        { ...flexContainerCard, liveId: 'fc', declared: {}, classes: ['narrow'], rect: { left: 200, top: 200, width: 480, height: 300 } }
      ]
    });
    expect(roExplained.sideEffects).toHaveLength(0);
    expect(roExplained.movedAlong[0]).toMatchObject({ selector: '#flex-card', reason: 'Resized because Sidebar changed.' });

    const roUnexplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading'],
      editedFiles: ['src/Page.tsx'],
      before: [heading, { ...section, liveId: 'sec', classes: ['wide'] }],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 400, height: 56 }, ownText: 'Longer' },
        { ...section, liveId: 'sec', classes: ['narrow'], rect: { left: 0, top: 56, width: 400, height: 120 } }
      ]
    });
    expect(roUnexplained.sideEffects).toHaveLength(0);
    expect(roUnexplained.movedAlong).toHaveLength(0);
    expect(roUnexplained.unattributedNotChecked.map(u => u.selector)).toEqual(['#section']);
    expect(roUnexplained.canShowCleanLine).toBe(false);

    // Untraced colour change on an unrelated element after an Asked-for element -> not checked, never clean
    const footerUnrelated = el({
      name: 'Footer',
      selector: '#footer',
      structuralKey: 'root|Footer||src/Footer.tsx|0',
      sourceFile: 'src/Footer.tsx',
      domOrder: 99,
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const untracedAfterAsked = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading'],
      editedFiles: ['src/Page.tsx'],
      before: [heading, footerUnrelated],
      after: [
        { ...heading, ownText: 'Updated heading' },
        { ...footerUnrelated, styles: { color: 'rgb(220, 38, 38)' } }
      ]
    });
    expect(untracedAfterAsked.status).toBe('not-checked');
    expect(untracedAfterAsked.sideEffects).toHaveLength(0);
    expect(untracedAfterAsked.movedAlong).toHaveLength(0);
    expect(untracedAfterAsked.unattributedNotChecked.map(u => u.selector)).toEqual(['#footer']);
    expect(untracedAfterAsked.canShowCleanLine).toBe(false);
  });

  it('emits exact approved not-checked and coverage wording and never returns the clean line on not-checked or external edits', () => {
    const unsupported = classifyBlinkCollateral({
      supportedDevServer: false,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(unsupported.status).toBe('not-checked');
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
    expect(reloaded.status).toBe('not-checked');
    expect(reloaded.summaryLine).toBe('Changes not checked: the page reloaded.');
    expect(reloaded.canShowCleanLine).toBe(false);

    const guardErr = classifyBlinkCollateral({
      supportedDevServer: true,
      guardError: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(guardErr.status).toBe('not-checked');
    expect(guardErr.summaryLine).toBe("Changes not checked: Luci couldn't check your project's files.");
    expect(guardErr.canShowCleanLine).toBe(false);

    const hooksMissing = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: false,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(hooksMissing.status).toBe('not-checked');
    expect(hooksMissing.summaryLine).toBe("Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.");
    expect(hooksMissing.statusDetail).toBe('Edit tracking works with Claude Code, Codex and Antigravity. Run luci init to turn it on.');
    expect(hooksMissing.canShowCleanLine).toBe(false);

    // No edit tracking with an annotation still returns Changes not checked (never clean line)
    const extItem = el({
      name: 'Banner',
      selector: '#banner',
      sourceFile: 'src/Banner.tsx',
      ownerFiles: ['src/Banner.tsx'],
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const hooksMissingWithAnnotation = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: false,
      annotatedSelectors: ['#banner'],
      annotatedName: 'Banner',
      editedFiles: [],
      before: [extItem],
      after: [{ ...extItem, styles: { color: 'rgb(220, 38, 38)' } }]
    });
    expect(hooksMissingWithAnnotation.status).toBe('not-checked');
    expect(hooksMissingWithAnnotation.summaryLine).toBe("Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.");
    expect(hooksMissingWithAnnotation.statusDetail).toBe('Edit tracking works with Claude Code, Codex and Antigravity. Run luci init to turn it on.');
    expect(hooksMissingWithAnnotation.canShowCleanLine).toBe(false);

    const missingList = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      missingAgentEditList: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(missingList.status).toBe('not-checked');
    expect(missingList.summaryLine).toBe("Changes not checked: Luci didn't get your agent's edit list.");
    expect(missingList.canShowCleanLine).toBe(false);

    const sharedEdited = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/tokens.css'],
      before: [],
      after: []
    });
    expect(sharedEdited.status).toBe('not-checked');
    expect(sharedEdited.summaryLine).toBe('Changes not checked: a shared file was edited (src/tokens.css)');
    expect(sharedEdited.canShowCleanLine).toBe(false);

    // Shared file + missing edit list -> shared-file message wins
    const sharedPlusMissingList = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      missingAgentEditList: true,
      editedFiles: ['src/tokens.css'],
      before: [],
      after: []
    });
    expect(sharedPlusMissingList.status).toBe('not-checked');
    expect(sharedPlusMissingList.summaryLine).toBe('Changes not checked: a shared file was edited (src/tokens.css)');
    expect(sharedPlusMissingList.canShowCleanLine).toBe(false);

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
    expect(externalEdit.externalNotChecked[0]?.message).toBe('1 change not checked. src/Banner.tsx was changed outside your agent.');
    expect(externalEdit.coverageLine).toBe('Checked 100 of 140 elements (the rest are below the fold).');

    // Don't emit a group with a count of 0
    const zeroExternalGroup = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: [],
      externalEditedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    });
    expect(zeroExternalGroup.status).toBe('not-checked');
    expect(zeroExternalGroup.externalNotChecked).toEqual([]);
    expect(zeroExternalGroup.canShowCleanLine).toBe(false);

    // Missing annotated element requires annotatedName (never falls back to "element")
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
    expect(() => classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#gone'],
      editedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    })).toThrow();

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
