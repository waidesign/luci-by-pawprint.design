import { describe, expect, it } from 'vitest';
import {
  BLINK_TEXT,
  BLINK_VISUAL_PROPS,
  buildElementIdentityKey,
  buildStructuralKey,
  classifyBlinkCollateral,
  classifyBlinkCollateralChunked,
  compactBlinkStyleValue,
  compareStyleMaps,
  formatUrgentPill,
  formatUrgentPillText,
  isIgnoredStateAttribute,
  isSharedFile,
  matchBaselineElements,
  matchBaselineElementsChunked,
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
    // Batch 11 U-7: a checked, clean result says so, never beside something that needs the person
    const cleanLine = BLINK_TEXT.cleanSummary;
    expect(formatUrgentPillText({ onSpec: 12, onSpecTotal: 12, cleanLine })).toBe('12/12 on spec · Only the changes you asked for.');
    expect(formatUrgentPillText({ cleanLine })).toBe('Only the changes you asked for.');
    // Beside a component that isn't on spec it would read as "all good", so the count stands alone
    expect(formatUrgentPillText({ onSpec: 0, onSpecTotal: 1, cleanLine })).toBe('0/1 on spec');
    expect(formatUrgentPillText({ needYou: 1, onSpec: 11, onSpecTotal: 12, cleanLine })).toBe('1 need you · 11/12 on spec');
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

    // Fixed-size structuralKey: identical length at depth 2 and depth 40 (64-bit / 16 hex chars)
    const keyAtDepth = (depth: number) => {
      let parentKey = 'body';
      for (let i = 0; i < depth; i++) {
        parentKey = buildStructuralKey({
          parentKey,
          component: i === 0 ? 'App' : 'div',
          sourceFile: 'src/App.tsx',
          siblingIndex: 0
        });
      }
      return parentKey;
    };
    const keyDepth2 = keyAtDepth(2);
    const keyDepth40 = keyAtDepth(40);
    expect(keyDepth2).toHaveLength(16);
    expect(keyDepth40).toHaveLength(16);
    expect(keyDepth2.length).toBe(keyDepth40.length);
    expect(keyDepth2).not.toBe(keyDepth40);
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

  it('chat edit without annotation uses ownerFiles to mark all instances as Asked for', () => {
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
  });

  it('mixed cycle checks other instances of the annotated component under Kind (b) before owner-chain', () => {
    const mixedRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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
  });

  it('mixed cycle routes untraced changes on other instances of the annotated component to not checked (never Asked for)', () => {
    const mixedUntracedRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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

  it('Kind (a) flags winning --* rule changes, groups descendants under Side effect ancestor, skips overridden rules, and routes ownerless elements to not checked', () => {
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      annotatedName: 'SidebarButton',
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
      reason: 'This changed because of an edit in src/Sidebar.css.',
      descendantCount: 2,
      descendantMessage: '2 elements inside changed too.'
    });
    expect(res.unattributedNotChecked.map(u => u.selector).sort()).toEqual(['#cta', '#plain-div']);
    expect(res.canShowCleanLine).toBe(false);
  });

  it('wave 4 C3: a sibling of the same component that only moved is Moved along, and one that changed too stays Asked for', () => {
    const bar = el({ name: 'Bar', selector: '#bar', structuralKey: 'root|Bar||src/Bar.tsx|0', component: 'Bar', sourceFile: 'src/Bar.tsx', ownerFiles: ['src/Bar.tsx'], domOrder: 0, declared: {}, rect: { left: 0, top: 0, width: 400, height: 40 } });
    const item = (n: number, left: number, component = 'Button') => el({
      name: component, selector: `#b${n}`, structuralKey: `root|Bar||src/Bar.tsx|0|${component}||src/Button.tsx|${n}`, parentKey: 'root|Bar||src/Bar.tsx|0', component,
      sourceFile: 'src/Button.tsx', ownerFiles: ['src/Button.tsx', 'src/Bar.tsx'], domOrder: n, declared: {}, containerId: 'bar', inFlexOrGrid: true, rect: { left, top: 0, width: 50, height: 40 }
    });
    const run = (second: Partial<BlinkElementState> = {}, opts: { component?: string; first?: Partial<BlinkElementState> } = {}) => {
      const [one, two] = [item(1, 0), item(2, 60, opts.component)];
      const res = classifyBlinkCollateral({
        supportedDevServer: true, hooksInstalled: true, editedFiles: ['src/Bar.tsx'], before: [bar, one, two],
        after: [bar, { ...one, ...(opts.first ?? { classes: ['wide'], rect: { left: 0, top: 0, width: 90, height: 40 } }) }, { ...two, rect: { left: 100, top: 0, width: 50, height: 40 }, ...second }]
      });
      expect(res.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      return [res.askedFor.map(a => a.selector).join(), res.movedAlong.map(m => `${m.selector} ${m.reason}`).join()];
    };
    expect(run()).toEqual(['#b1', '#b2 Moved because Button changed (40px right).']);
    // It changed too, or it is another component
    for (const change of [{ classes: ['wide'] }, { ownText: 'New' }, { textFingerprint: 'New inside' }, { contentHash: 'b' }, { attributes: { 'aria-pressed': 'true' } }, { inlineStyle: 'margin-left: 40px' }, { rect: { left: 100, top: 0, width: 70, height: 40 } }]) {
      expect(run(change)).toEqual(['#b1,#b2', '']);
    }
    expect(run({}, { component: 'Link' })).toEqual(['#b1,#b2', '']);
    // Both only moved: the edit moved them
    expect(run({}, { first: { rect: { left: 40, top: 0, width: 50, height: 40 } } })).toEqual(['#b1,#b2', '']);
  });

  it('wave 4 C2: an edit that shows nothing on the page says what does not show here, and a page without an edit does not', () => {
    const line = (files: { editedFiles?: string[]; externalEditedFiles?: string[]; sharedFileEdited?: string }) => classifyBlinkCollateral({
      supportedDevServer: true, hooksInstalled: true, editedFiles: [], before: [plainDivBefore], after: [plainDivBefore], ...files
    }).summaryLine;
    const EDIT = "No visible change on this page. Hover styles and code without a visual effect don't show here.";
    expect(line({ editedFiles: ['src/Card.css'] })).toBe(EDIT);
    expect(line({ externalEditedFiles: ['src/Card.css'] })).toBe(EDIT);
    expect(line({ editedFiles: ['src/tokens.css'], sharedFileEdited: 'src/tokens.css' })).toBe(EDIT);
    expect(line({})).toBe('No visible change on this page.');
  });

  it('wave 4 C1: a leaked rule names the edited file only when no other changed file can explain it', () => {
    const LEAK = '.layout { --accent: red; }';
    const reason = (editedFiles: string[], opts: {
      other?: string; ancestor?: boolean; addClass?: boolean; inCard?: boolean; apart?: boolean; themed?: boolean; unmatched?: boolean; external?: string[];
    } = {}) => {
      const other = { sheetFile: 'src/Other.css', ruleText: opts.other ?? '' };
      const wrapper = el({ name: 'Shell', selector: '#shell', structuralKey: 'root|Shell||src/Shell.tsx|0', sourceFile: 'src/Shell.tsx', ownerFiles: ['src/Shell.tsx'], domOrder: 0, declared: {} });
      const layout = el({
        name: 'Layout', selector: '#layout', structuralKey: 'root|Shell||src/Shell.tsx|0|Layout||src/Layout.tsx|0', parentKey: 'root|Shell||src/Shell.tsx|0',
        sourceFile: 'src/Layout.tsx', ownerFiles: ['src/Layout.tsx', ...(opts.apart ? [] : [opts.inCard ? 'src/Card.tsx' : 'src/Shell.tsx'])], domOrder: 1, declared: {}
      });
      const card = el({ name: 'Card', selector: '#card', structuralKey: 'root|Card||src/Card.tsx|0', sourceFile: 'src/Card.tsx', ownerFiles: ['src/Card.tsx'], domOrder: 2, declared: {} });
      const res = classifyBlinkCollateral({
        supportedDevServer: true, hooksInstalled: true, editedFiles, annotatedSelectors: ['#card'], annotatedName: 'Card', ...(opts.external ? { externalEditedFiles: opts.external } : {}),
        singleComponentStylesheets: ['src/Sidebar.css', 'src/Other.css'],
        stylesheetRules: {
          before: { 'src/Sidebar.css': [], 'src/Other.css': [] },
          after: { 'src/Sidebar.css': [LEAK], 'src/Other.css': opts.other ? [opts.other] : [] }
        },
        before: [wrapper, layout, card],
        after: [
          card,
          { ...wrapper, ...(opts.ancestor ? { matchedRules: [other] } : {}) },
          {
            ...layout,
            ...(opts.addClass ? { classes: ['wide'] } : {}),
            ...(opts.themed ? { styles: { ...layout.styles, color: 'rgb(255, 0, 0)' } } : {}),
            declared: { '--accent': { value: 'red', rule: { sheetFile: 'src/Sidebar.css', ruleText: LEAK } }, ...(opts.themed ? { color: { value: 'red', rule: { sheetFile: 'src/theme.css', ruleText: '[data-theme="dark"] .layout { color: red; }' } } } : {}) },
            matchedRules: [{ sheetFile: 'src/Sidebar.css', ruleText: LEAK }, ...(opts.other && !opts.ancestor && !opts.unmatched ? [other] : [])]
          }
        ]
      });
      return res.sideEffects.find(s => s.selector === '#layout')?.reason;
    };
    const NAMED = 'This changed because of an edit in src/Sidebar.css.';
    const TODAY = "This is in src/Layout.tsx, which your agent didn't edit.";
    expect(reason(['src/Sidebar.css'])).toBe(NAMED);
    // Other edited files that don't reach this element
    expect(reason(['src/Sidebar.css', 'src/Card.tsx', 'src/Other.css'])).toBe(NAMED);
    // Two edited stylesheets reach it, or what it inherits from
    const both = ['src/Sidebar.css', 'src/Other.css'];
    expect(reason(both, { other: '.layout { color: blue; }' })).toBe(TODAY);
    expect(reason(both, { other: '#shell { color: blue; }', ancestor: true })).toBe(TODAY);
    expect(reason(both, { other: ':root { --gap: 9px; }', unmatched: true })).toBe(TODAY);
    expect(reason(['src/Sidebar.css'], { other: '.layout { color: blue; }', external: ['src/Other.css'] })).not.toBe(NAMED);
    // A script that puts this element on the page was edited too, or its class changed as well
    expect(reason(['src/Sidebar.css', 'src/Card.tsx'], { inCard: true })).toBe(TODAY);
    // wave4 check: so was the script of an element it inherits from
    expect(reason(['src/Sidebar.css', 'src/Shell.tsx'], { apart: true })).toBe(TODAY);
    expect(reason(['src/Sidebar.css', 'src/Card.tsx'], { addClass: true })).toBe(TODAY);
    // round5 check: a script elsewhere can turn on a rule that nobody edited, with a theme it sets on the page
    expect(reason(['src/Sidebar.css', 'src/Card.tsx'], { themed: true })).toBe(TODAY);
  });

  it('Kind (a) leaked-rule reason never names a file the agent edited', () => {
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
      annotatedName: 'SidebarButton',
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
  });

  it('Kind (a) routes element to not checked when every owner file was edited and it is not another instance of the annotated component', () => {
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
      annotatedName: 'SidebarButton',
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
  });

  it('Kind (a) uses singular descendant message for 1 element inside', () => {
    const oneDescendant = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sb-btn'],
      annotatedName: 'SidebarButton',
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

  it('Kind (a) uses shared-component reason for annotated component own stylesheet', () => {
    const ruleRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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
  });

  it('Kind (b) mirrors matching attribute transitions on un-annotated instances', () => {
    const attrMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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
  });

  it('Kind (b) mirrors matching non-runtime inline style transitions on un-annotated instances', () => {
    const inlineMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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
  });

  it('Kind (b) ignores differing attribute transitions and routes them to not checked', () => {
    const diffAttrValuesRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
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
  });

  it('Kind (b) mirrors own text transitions on fixed-width button inside annotated component', () => {
    const textMirrorRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1 > button'],
      annotatedName: 'Card',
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

    const acc1 = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      classes: ['card', 'accordion--open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });
    const acc2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      classes: ['card', 'accordion--open'],
      attributes: { 'aria-expanded': 'true', 'data-state': 'open' },
      inlineStyle: 'opacity: 1'
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      editedFiles: ['src/Card.tsx'],
      before: [acc1, acc2],
      after: [
        { ...acc1, classes: ['card'], attributes: { 'aria-expanded': 'false', 'data-state': 'closed' }, inlineStyle: 'opacity: 0.9', hasRuntimeStyleMutation: true },
        { ...acc2, classes: ['card'], attributes: { 'aria-expanded': 'false', 'data-state': 'closed' }, inlineStyle: 'opacity: 0.9', hasRuntimeStyleMutation: true }
      ]
    });

    expect(res.sideEffects).toHaveLength(0);
    expect(res.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(res.unattributedMessage).toBe("1 change not checked. Luci couldn't tell which file it came from.");
    expect(res.canShowCleanLine).toBe(false);
  });

  it('never treats differing per-instance text as a Kind (b) mirror (routes to not checked, never Side effect)', () => {
    const pCard1 = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownText: 'Starter'
    });
    const pCard2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownText: 'Enterprise'
    });

    const diffPropsRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      editedFiles: ['src/Card.tsx'],
      before: [pCard1, pCard2],
      after: [
        { ...pCard1, ownText: 'Starter Plan' },
        { ...pCard2, ownText: 'Enterprise Plan' }
      ]
    });
    expect(diffPropsRes.sideEffects).toHaveLength(0);
    expect(diffPropsRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(diffPropsRes.canShowCleanLine).toBe(false);
  });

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
    styles: { 'border-top-color': 'rgb(17, 24, 39)' }
  });

  it('classifies normal-flow shifts, flex: 1 resize, and currentColor child under Moved along while omitting non-moving children', () => {
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading', '#sidebar'],
      annotatedName: 'Heading',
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
  });

  it('classifies direct child of Asked-for parent changing via var()/inheritance under Moved along', () => {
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
  });

  it('Asked-for child cannot explain its parent colour change (child relation explains only size)', () => {
    const parentBox = el({
      name: 'Wrapper',
      selector: '#wrapper',
      structuralKey: 'root|Wrapper||src/Wrapper.tsx|0',
      sourceFile: 'src/Wrapper.tsx',
      ownerFiles: ['src/Wrapper.tsx'],
      domOrder: 0,
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const innerBtn = el({
      name: 'Button',
      selector: '#inner-btn',
      parentKey: parentBox.structuralKey,
      structuralKey: `${parentBox.structuralKey}|Button||src/Button.tsx|0`,
      sourceFile: 'src/Button.tsx',
      ownerFiles: ['src/Button.tsx', 'src/Wrapper.tsx'],
      domOrder: 1,
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#inner-btn'],
      annotatedName: 'Button',
      editedFiles: ['src/Button.tsx'],
      before: [parentBox, innerBtn],
      after: [
        { ...parentBox, styles: { 'background-color': 'rgb(220, 38, 38)' } },
        { ...innerBtn, styles: { color: 'rgb(255, 255, 255)' } }
      ]
    });
    expect(res.askedFor.map(a => a.selector)).toEqual(['#inner-btn']);
    expect(res.sideEffects).toHaveLength(0);
    expect(res.movedAlong).toHaveLength(0);
    expect(res.unattributedNotChecked.map(u => u.selector)).toEqual(['#wrapper']);
    expect(res.canShowCleanLine).toBe(false);
  });

  it('@container flip with Card.css edited and stylesheetRules present lands in Moved along', () => {
    const containerCardEditedWithRules = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      annotatedName: 'Sidebar',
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
  });

  it('@container flip with Card.css edited and stylesheetRules missing lands in not checked', () => {
    const containerCardEditedWithoutRules = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      annotatedName: 'Sidebar',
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
  });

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

  it('@media flip under Asked-for ancestor lands in Moved along', () => {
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
  });

  it('unexplained @media flip lands in not checked', () => {
    const mediaUnexplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading'],
      annotatedName: 'Heading',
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
  });

  it('ResizeObserver script class switch explained by flex/grid container lands in Moved along', () => {
    const roExplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#sidebar'],
      annotatedName: 'Sidebar',
      editedFiles: ['src/Sidebar.tsx'],
      before: [flexSidebar, { ...flexContainerCard, liveId: 'fc', declared: {}, classes: ['wide'] }],
      after: [
        { ...flexSidebar, rect: { left: 0, top: 200, width: 320, height: 300 } },
        { ...flexContainerCard, liveId: 'fc', declared: {}, classes: ['narrow'], rect: { left: 200, top: 200, width: 480, height: 300 } }
      ]
    });
    expect(roExplained.sideEffects).toHaveLength(0);
    expect(roExplained.movedAlong[0]).toMatchObject({ selector: '#flex-card', reason: 'Resized because Sidebar changed.' });
  });

  it('round5 check: a neighbour that moved and got a class or a title from the edited file is not only Moved along', () => {
    const files = { sourceFile: 'src/Card.tsx', ownerFiles: ['src/Card.tsx', 'src/Bar.tsx'], declared: {} };
    const noted = { ...flexSidebar, ...files };
    const card = { ...flexContainerCard, ...files, liveId: 'card' };
    const run = (change: Partial<BlinkElementState>) => {
      const res = classifyBlinkCollateral({
        supportedDevServer: true, hooksInstalled: true, annotatedSelectors: ['#sidebar'], annotatedName: 'Sidebar', editedFiles: ['src/Bar.tsx'],
        before: [noted, card],
        after: [{ ...noted, rect: { left: 0, top: 200, width: 320, height: 300 } }, { ...card, ...change, rect: { left: 200, top: 200, width: 480, height: 300 } }]
      });
      return [res.movedAlong.map(m => m.selector).join(), res.unattributedNotChecked.map(u => u.selector).join()];
    };
    expect(run({})).toEqual(['#flex-card', '']);
    expect(run({ classes: ['red'] })).toEqual(['', '#flex-card']);
    expect(run({ attributes: { title: 'New' } })).toEqual(['', '#flex-card']);
  });

  it('unexplained ResizeObserver script class switch lands in not checked', () => {
    const roUnexplained = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#heading'],
      annotatedName: 'Heading',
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
  });

  it('untraced colour change on an unrelated element after an Asked-for element lands in not checked', () => {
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
      annotatedName: 'Heading',
      editedFiles: ['src/Page.tsx'],
      before: [heading, footerUnrelated],
      after: [
        { ...heading, ownText: 'Updated heading' },
        { ...footerUnrelated, styles: { color: 'rgb(220, 38, 38)' } }
      ]
    });
    expect(untracedAfterAsked.status).toBe('not-checked');
    expect(untracedAfterAsked.summaryLine).toBeNull();
    expect(untracedAfterAsked.sideEffects).toHaveLength(0);
    expect(untracedAfterAsked.movedAlong).toHaveLength(0);
    expect(untracedAfterAsked.unattributedNotChecked.map(u => u.selector)).toEqual(['#footer']);
    expect(untracedAfterAsked.canShowCleanLine).toBe(false);
  });
});

describe('not-checked, coverage, and approved wording rules (v0.9 §3.2, §5.1)', () => {
  const extItem = el({
    name: 'Banner',
    selector: '#banner',
    sourceFile: 'src/Banner.tsx',
    ownerFiles: ['src/Banner.tsx'],
    styles: { color: 'rgb(0, 0, 0)' }
  });

  it('returns approved message for unsupported dev server', () => {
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
  });

  it('returns approved message when baseline is lost on reload', () => {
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
  });

  it('returns approved message when page reloads during an agent turn', () => {
    const reloaded = classifyBlinkCollateral({
      supportedDevServer: true,
      reloadedDuringTurn: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(reloaded.status).toBe('not-checked');
    expect(reloaded.summaryLine).toBe("Changes not checked: the page reloaded during your agent's turn.");
    expect(reloaded.canShowCleanLine).toBe(false);
  });

  it('returns approved message when window size changes during an agent turn', () => {
    const resized = classifyBlinkCollateral({
      supportedDevServer: true,
      windowResizedDuringTurn: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(resized.status).toBe('not-checked');
    expect(resized.summaryLine).toBe("Changes not checked: the window size changed during your agent's turn.");
    expect(resized.canShowCleanLine).toBe(false);
  });

  it('returns approved message on guard error', () => {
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
  });

  it('returns approved message when an edited file did not update the page (B5)', () => {
    const unupdated = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      unupdatedEditedFile: 'src/components/Button.css',
      editedFiles: ['src/components/Button.css'],
      before: [],
      after: []
    });
    expect(unupdated.status).toBe('not-checked');
    expect(unupdated.changesNotChecked).toBe(true);
    expect(unupdated.summaryLine).toBe(
      "Changes not checked: your agent edited src/components/Button.css, but the page didn't update."
    );
    expect(unupdated.canShowCleanLine).toBe(false);
  });

  it('returns approved lead and hint when edit-tracking hooks are missing', () => {
    const hooksMissing = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: false,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(hooksMissing.status).toBe('not-checked');
    expect(hooksMissing.summaryLine).toBe("Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.");
    expect(hooksMissing.statusDetail).toBe('Edit tracking works with Claude Code. Run luci init to turn it on.');
    expect(hooksMissing.canShowCleanLine).toBe(false);
  });

  it('still returns Changes not checked when hooks are missing and an annotation is present', () => {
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
    expect(hooksMissingWithAnnotation.statusDetail).toBe('Edit tracking works with Claude Code. Run luci init to turn it on.');
    expect(hooksMissingWithAnnotation.canShowCleanLine).toBe(false);
  });

  it('no edit tracking wins over the shared-file check even when a shared file is in the outside-edit list', () => {
    const hooksMissingWithSharedExternal = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: false,
      annotatedSelectors: ['#banner'],
      annotatedName: 'Banner',
      editedFiles: [],
      externalEditedFiles: ['src/tokens.css'],
      before: [extItem],
      after: [{ ...extItem, styles: { color: 'rgb(220, 38, 38)' } }]
    });
    expect(hooksMissingWithSharedExternal.status).toBe('not-checked');
    expect(hooksMissingWithSharedExternal.summaryLine).toBe("Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for.");
    expect(hooksMissingWithSharedExternal.statusDetail).toBe('Edit tracking works with Claude Code. Run luci init to turn it on.');
    expect(hooksMissingWithSharedExternal.canShowCleanLine).toBe(false);
  });

  it('returns approved message when agent edit list is missing', () => {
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
  });

  it('returns approved message when a shared file is edited', () => {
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
  });

  it('shared file edited wins over missing edit list', () => {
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
  });

  it('external edit with visible change returns singular outside-agent message and coverage line', () => {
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
  });

  it('uses approved singular and plural command-edit lines for files in commandEditedFiles', () => {
    const sidebar1 = el({
      name: 'Sidebar',
      selector: '#sidebar-1',
      sourceFile: 'src/components/Sidebar.tsx',
      ownerFiles: ['src/components/Sidebar.tsx'],
      componentStylesheets: ['src/components/Sidebar.css'],
      domOrder: 0,
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const oneItem = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: [],
      externalEditedFiles: ['src/components/Sidebar.css'],
      commandEditedFiles: ['src/components/Sidebar.css'],
      singleComponentStylesheets: ['src/components/Sidebar.css'],
      before: [sidebar1],
      after: [{ ...sidebar1, styles: { color: 'rgb(220, 38, 38)' } }]
    });
    expect(oneItem.status).toBe('not-checked');
    expect(oneItem.canShowCleanLine).toBe(false);
    expect(oneItem.externalNotChecked[0]?.message).toBe(
      '1 change not checked. src/components/Sidebar.css was changed by a command, so Luci couldn\'t check it.'
    );

    const children = [0, 1, 2, 3].map(i => el({
      name: `Item ${i}`,
      selector: `#sidebar-item-${i}`,
      sourceFile: 'src/components/Sidebar.tsx',
      ownerFiles: ['src/components/Sidebar.tsx'],
      componentStylesheets: ['src/components/Sidebar.css'],
      domOrder: i,
      styles: { color: 'rgb(0, 0, 0)' }
    }));
    const fourItems = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: [],
      externalEditedFiles: ['src/components/Sidebar.css'],
      commandEditedFiles: ['src/components/Sidebar.css'],
      singleComponentStylesheets: ['src/components/Sidebar.css'],
      before: children,
      after: children.map(c => ({ ...c, styles: { color: 'rgb(220, 38, 38)' } }))
    });
    expect(fourItems.status).toBe('not-checked');
    expect(fourItems.externalNotChecked[0]?.message).toBe(
      '4 changes not checked. src/components/Sidebar.css was changed by a command, so Luci couldn\'t check it.'
    );
  });

  it('returns mid-turn stopped message with not-checked status when midTurnStopped is true', () => {
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      midTurnStopped: true,
      hooksInstalled: true,
      editedFiles: [],
      before: [],
      after: []
    });
    expect(res.status).toBe('not-checked');
    expect(res.changesNotChecked).toBe(true);
    expect(res.canShowCleanLine).toBe(false);
    expect(res.summaryLine).toBe(
      'Your agent stopped mid-turn. Luci checks after your next turn, or press Keep changes.'
    );
  });

  it('external edit with nothing changed on the page returns no-change without emitting a zero-count group or clean line', () => {
    const zeroExternalGroup = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: [],
      externalEditedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    });
    expect(zeroExternalGroup.status).toBe('no-change');
    expect(zeroExternalGroup.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
    expect(zeroExternalGroup.externalNotChecked).toEqual([]);
    expect(zeroExternalGroup.canShowCleanLine).toBe(false);
  });

  it('Asked-for and Moved-along changes with an untraced external edit show those lists with no summary line and canShowCleanLine false', () => {
    const cardBefore = el({
      name: 'Card',
      selector: '#card',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 0,
      rect: { left: 0, top: 0, width: 200, height: 40 },
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const footerBefore = el({
      name: 'Footer',
      selector: '#footer',
      sourceFile: 'src/Footer.tsx',
      ownerFiles: ['src/Footer.tsx'],
      domOrder: 1,
      rect: { left: 0, top: 48, width: 200, height: 40 }
    });
    const bannerBefore = el({
      name: 'Banner',
      selector: '#banner',
      sourceFile: 'src/Banner.tsx',
      ownerFiles: ['src/Banner.tsx'],
      domOrder: 2,
      rect: { left: 0, top: 100, width: 200, height: 40 }
    });
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      externalEditedFiles: ['src/Banner.tsx'],
      sharedFileEdited: null,
      singleComponentStylesheets: [],
      before: [cardBefore, footerBefore, bannerBefore],
      after: [
        { ...cardBefore, styles: { color: 'rgb(37, 99, 235)' }, rect: { left: 0, top: 0, width: 200, height: 56 } },
        { ...footerBefore, rect: { left: 0, top: 64, width: 200, height: 40 } },
        bannerBefore
      ]
    });
    expect(res.askedFor.map(i => i.name)).toEqual(['Card']);
    expect(res.movedAlong.map(i => i.name)).toEqual(['Footer']);
    expect(res.sideEffects).toEqual([]);
    expect(res.externalNotChecked).toEqual([]);
    expect(res.summaryLine).toBeNull();
    expect(res.summaryLine).not.toBe('Only the changes you asked for.');
    expect(res.summaryLine).not.toBe("Changes not checked: Luci couldn't check your project's files.");
    expect(res.canShowCleanLine).toBe(false);
    expect(res.changesNotChecked).toBe(true);
  });

  it('uses server sharedFileEdited instead of re-deciding when present', () => {
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      sharedFileEdited: null,
      singleComponentStylesheets: ['src/Card.css'],
      before: [extItem],
      after: [extItem]
    });
    expect(res.status).toBe('no-change');
    expect(res.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);

    const blocked = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      sharedFileEdited: 'src/shared.css',
      singleComponentStylesheets: [],
      before: [extItem],
      after: [{ ...extItem, styles: { color: 'rgb(154, 52, 18)' } }]
    });
    expect(blocked.status).toBe('not-checked');
    expect(blocked.summaryLine).toBe('Changes not checked: a shared file was edited (src/shared.css)');
  });

  it('missing annotated element uses required annotatedName and requires annotatedName in the type', () => {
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

    // @ts-expect-error annotatedName is required whenever annotatedSelectors is provided
    const missingNameInput: Parameters<typeof classifyBlinkCollateral>[0] = {
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#gone'],
      editedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    };
    expect(missingNameInput.annotatedSelectors).toEqual(['#gone']);
  });

  it('returns No visible change on this page when nothing changed', () => {
    const noChange = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Banner.tsx'],
      before: [extItem],
      after: [extItem]
    });
    expect(noChange.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
  });

  it('animatedQuiet hides untraced changes but still catches a Kind (a) Side effect from an edited stylesheet', () => {
    const askedBefore = el({
      name: 'Hero',
      selector: '#hero',
      structuralKey: 'root|Hero||src/Hero.tsx|0',
      sourceFile: 'src/Hero.tsx',
      ownerFiles: ['src/Hero.tsx'],
      componentStylesheets: ['src/Hero.css'],
      domOrder: 0,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Hero.css', ruleText: '.hero { padding-top: 12px; }' } } }
    });
    const quietAnimatedBefore = el({
      name: 'Spinner',
      selector: '#spinner',
      structuralKey: 'root|Spinner||src/Spinner.tsx|0',
      sourceFile: 'src/Spinner.tsx',
      ownerFiles: ['src/Spinner.tsx'],
      domOrder: 1,
      animatedQuiet: true,
      declared: { 'padding-top': { value: '8px', rule: { sheetFile: 'src/Spinner.css', ruleText: '.spinner { padding-top: 8px; }' } } },
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const untracedAnimatedBefore = el({
      name: 'Ticker',
      selector: '#ticker',
      structuralKey: 'root|Ticker||src/Ticker.tsx|0',
      sourceFile: 'src/Ticker.tsx',
      ownerFiles: ['src/Ticker.tsx'],
      domOrder: 2,
      animatedQuiet: true,
      ownText: '00:01',
      styles: { transform: 'translateX(0px)' }
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Hero.css'],
      singleComponentStylesheets: ['src/Hero.css'],
      annotatedSelectors: ['#hero'],
      annotatedName: 'Hero',
      stylesheetRules: {
        before: {
          'src/Hero.css': ['.hero { padding-top: 12px; }'],
          'src/Spinner.css': ['.spinner { padding-top: 8px; }']
        },
        after: {
          'src/Hero.css': ['.hero { padding-top: 24px; }', '.spinner { padding-top: 32px; }'],
          'src/Spinner.css': ['.spinner { padding-top: 8px; }']
        }
      },
      before: [askedBefore, quietAnimatedBefore, untracedAnimatedBefore],
      after: [
        {
          ...askedBefore,
          declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/Hero.css', ruleText: '.hero { padding-top: 24px; }' } } }
        },
        {
          ...quietAnimatedBefore,
          // Both an edited stylesheet rule leak AND an untraced animation shift
          declared: { 'padding-top': { value: '32px', rule: { sheetFile: 'src/Hero.css', ruleText: '.spinner { padding-top: 32px; }' } } },
          rect: { left: 4, top: 0, width: 100, height: 40 }
        },
        {
          ...untracedAnimatedBefore,
          // Untraced changes on animatedQuiet stay quiet
          ownText: '00:02',
          styles: { transform: 'translateX(12px)' }
        }
      ]
    });

    expect(res.status).toBe('side-effects');
    expect(res.summaryLine).not.toBe('Only the changes you asked for.');
    expect(res.askedFor.map(a => a.selector)).toEqual(['#hero']);
    expect(res.sideEffects.map(s => s.selector)).toEqual(['#spinner']);
    expect(res.sideEffects[0]?.reason).toBe('This changed because of an edit in src/Hero.css.');
    expect(res.unattributedNotChecked).toEqual([]);
    expect(res.movedAlong).toEqual([]);
  });

  it('wave 2 check 1c: a property a timer moves is left out, the element\'s other changes are not', () => {
    const card = (n: number, extra: Partial<BlinkElementState> = {}) => el({
      name: 'Card', selector: `#card-${n}`, liveId: `card-${n}`, structuralKey: `root|Card||src/Card.tsx|${n}`,
      sourceFile: 'src/Card.tsx', ownerFiles: ['src/Card.tsx'], domOrder: n, classes: ['card'],
      inlineStyle: 'transform: translateX(1px);', declared: { transform: { value: 'translateX(1px)' } }, styles: { color: 'rgb(0, 0, 0)' },
      ...extra
    });
    const moved = { inlineStyle: 'transform: translateX(9px);', declared: { transform: { value: 'translateX(9px)' } }, rect: { left: 8, top: 0, width: 120, height: 40 } };
    const turn = (after: Partial<BlinkElementState>, prop = 'transform', before: Partial<BlinkElementState> = {}, animatedMarkupKeys?: string[]) => classifyBlinkCollateral({
      supportedDevServer: true, hooksInstalled: true, editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['#card-0'], annotatedName: 'Card',
      before: [card(0), card(1, before)],
      after: [card(0, { ...moved, ownText: 'New' }), card(1, { ...moved, ...after })],
      animatedInlineProps: { 'root|Card||src/Card.tsx|1': [prop] },
      ...(animatedMarkupKeys ? { animatedMarkupKeys } : {})
    });
    const others = (r: ReturnType<typeof turn>) =>
      JSON.stringify([r.sideEffects, r.externalNotChecked, r.unattributedNotChecked, r.sharedPageChanges]).includes('#card-1') && r.status !== 'clean';
    expect(others(turn({}))).toBe(false);
    expect(others(turn({ classes: ['card', 'blue'], styles: { color: 'rgb(0, 0, 255)' } }))).toBe(true);
    expect(others(turn({ ownText: 'Other' }))).toBe(true);
    expect(others(turn({ inlineStyle: 'transform: translateX(9px); color: blue;', styles: { color: 'rgb(0, 0, 255)' } }))).toBe(true);
    // Blink saw the card move before the turn: which property moves says more than that it moves
    const blue = { classes: ['card', 'blue'], styles: { color: 'rgb(0, 0, 255)' }, animatedQuiet: true };
    expect(others(turn(blue, 'transform', { animatedQuiet: true }))).toBe(true);
    // Its class changes on its own too, as in a carousel: the whole element is left out
    expect(others(turn(blue, 'transform', { animatedQuiet: true }, ['root|Card||src/Card.tsx|1']))).toBe(false);
    // Also when the card with the note got the same class or text: a carousel gives it to every card
    const slide = (noted: Partial<BlinkElementState>, other: Partial<BlinkElementState>, keys?: string[]) => classifyBlinkCollateral({
      supportedDevServer: true, hooksInstalled: true, editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['#card-0'], annotatedName: 'Card',
      before: [card(0), card(1, { animatedQuiet: true })],
      after: [card(0, { ...moved, ...noted }), card(1, { ...moved, ...other, animatedQuiet: true })],
      animatedInlineProps: { 'root|Card||src/Card.tsx|1': ['transform'] },
      ...(keys ? { animatedMarkupKeys: keys } : {})
    }).sideEffects.map(x => x.selector);
    for (const same of [{ classes: ['card', 'seen'] }, { ownText: '2 of 3' }]) {
      expect(slide(same, same, ['root|Card||src/Card.tsx|1'])).toEqual([]);
      // Only its style moves by itself: the same change is still a side effect
      expect(slide(same, same)).toEqual(['#card-1']);
    }
    // A moving size or margin changes no color or font of the element
    for (const prop of ['width', 'height', 'max-height', 'inline-size', 'margin-left', 'padding-top']) {
      const size = (v: string) => ({ inlineStyle: `${prop}: ${v};`, declared: { [prop]: { value: v } } });
      const resized = { ...size('29px'), rect: { left: 0, top: 0, width: 150, height: 60 } };
      expect(others(turn(resized, prop, size('20px'))), prop).toBe(false);
      expect(others(turn({ ...resized, styles: { color: 'rgb(0, 0, 255)' } }, prop, size('20px'))), prop).toBe(true);
    }
    // What a moving font or variable changes with it is part of the same movement
    const font = (v: string) => ({ inlineStyle: `font-size: ${v};`, declared: {}, styles: { 'font-size': v, 'letter-spacing': v } });
    expect(others(turn(font('17px'), 'font-size', font('16px')))).toBe(false);
    const variable = (v: string) => ({ inlineStyle: `--x: ${v};`, declared: { '--x': { value: v } } });
    expect(others(turn({ ...variable('2'), rect: { left: 0, top: 0, width: 150, height: 40 }, styles: { color: 'rgb(9, 9, 9)' } }, '--x', variable('1')))).toBe(false);
    expect(others(turn({ ...variable('2'), classes: ['card', 'blue'] }, '--x', variable('1')))).toBe(true);
  });

  it('counts Asked for and mirrored markup as usual on animatedQuiet elements', () => {
    const card = (n: number, extra: Partial<BlinkElementState> = {}) =>
      el({
        name: 'Card',
        selector: `#card-${n}`,
        liveId: `card-${n}`,
        structuralKey: `root|Card||src/Card.tsx|${n}`,
        sourceFile: 'src/Card.tsx',
        ownerFiles: ['src/Card.tsx'],
        domOrder: n,
        animatedQuiet: true,
        classes: ['card'],
        ...extra
      });
    const annotation = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['#card-0'],
      annotatedName: 'Card',
      before: [card(0), card(1)],
      after: [card(0, { classes: ['card', 'wide'] }), card(1, { classes: ['card', 'wide'] })]
    });
    // The annotated card feeds the mirror, and the other card's same change is a Side effect
    expect(annotation.askedFor.map(a => a.selector)).toEqual(['#card-0']);
    expect(annotation.sideEffects.map(s => s.selector)).toEqual(['#card-1']);
    expect(annotation.sideEffects[0]?.reason).toBe('This changed because Card is used in other places too.');

    const ticker = el({
      name: 'Ticker',
      selector: '#ticker',
      structuralKey: 'root|Ticker||src/Ticker.tsx|0',
      sourceFile: 'src/Ticker.tsx',
      ownerFiles: ['src/Ticker.tsx'],
      animatedQuiet: true,
      ownText: 'one'
    });
    const fresh = el({
      name: 'Badge',
      selector: '#badge',
      structuralKey: 'root|Badge||src/Ticker.tsx|0',
      sourceFile: 'src/Ticker.tsx',
      ownerFiles: ['src/Ticker.tsx'],
      domOrder: 1,
      animatedQuiet: true
    });
    const chat = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Ticker.tsx'],
      before: [ticker],
      after: [{ ...ticker, ownText: 'two' }, fresh]
    });
    expect(chat.askedFor.map(a => a.selector).sort()).toEqual(['#badge', '#ticker']);

    // Untraced changes on an animatedQuiet element still stay quiet
    const untraced = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Other.tsx'],
      before: [ticker],
      after: [{ ...ticker, ownText: 'two' }, fresh]
    });
    expect(untraced.askedFor).toEqual([]);
    expect(untraced.sideEffects).toEqual([]);
    expect(untraced.unattributedNotChecked).toEqual([]);
  });

  it('animatedInlineProps: a mirrored inline style is a Side effect only for the properties the page does not animate', () => {
    const card = (n: number, inlineStyle: string) =>
      el({
        name: 'Card',
        selector: `#card-${n}`,
        liveId: `card-${n}`,
        structuralKey: `root|Card||src/Card.tsx|${n}`,
        sourceFile: 'src/Card.tsx',
        ownerFiles: ['src/Card.tsx'],
        domOrder: n,
        inlineStyle
      });
    const sideEffects = (to: string, animated: string[]) => classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['#card-0'],
      annotatedName: 'Card',
      before: [card(0, ''), card(1, '')],
      after: [card(0, to), card(1, to)],
      animatedInlineProps: { 'root|Card||src/Card.tsx|1': animated }
    }).sideEffects.map(s => s.selector);

    expect(sideEffects('transform: translateX(3px);', [])).toEqual(['#card-1']);
    expect(sideEffects('transform: translateX(3px);', ['transform'])).toEqual([]);
    // A style from the edit still counts beside a moving one, also when its value holds a semicolon
    expect(sideEffects('transform: translateX(3px); background: url("data:a;b");', ['transform'])).toEqual(['#card-1']);
  });

  it('uses single-component stylesheet importer ownership: ownerFiles for chat edits, sourceFile only for annotations, and rule deletion keeps Card Asked for', () => {
    const importers = {
      'src/Card.css': 'src/Card.tsx',
      'src/HomePage.css': 'src/HomePage.tsx',
      'src/Other.css': 'src/Other.tsx'
    };
    const card = el({
      name: 'Card',
      selector: '#card',
      structuralKey: 'root|HomePage||src/HomePage.tsx|0|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/HomePage.tsx'],
      domOrder: 1,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } },
      styles: { 'padding-top': '12px' }
    });

    // 1. Deleting a rule from Card.css during a chat edit keeps Card Asked for (even with no rule in after)
    const deletedRuleRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css', 'src/HomePage.css', 'src/Other.css'],
      singleComponentSheetImporters: importers,
      stylesheetRules: {
        before: { 'src/Card.css': ['.card { padding-top: 12px; }'] },
        after: { 'src/Card.css': [] }
      },
      before: [card],
      after: [{ ...card, declared: {}, styles: { 'padding-top': '0px' } }]
    });
    expect(deletedRuleRes.status).toBe('clean');
    expect(deletedRuleRes.askedFor.map(a => a.selector)).toEqual(['#card']);
    expect(deletedRuleRes.sideEffects).toEqual([]);

    // 2. HomePage.css (importer on Card's ownerFiles chain) restyling Card in a chat edit is Asked for
    const ownerChainChatRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/HomePage.css'],
      singleComponentStylesheets: ['src/Card.css', 'src/HomePage.css', 'src/Other.css'],
      singleComponentSheetImporters: importers,
      stylesheetRules: {
        before: { 'src/HomePage.css': [] },
        after: { 'src/HomePage.css': ['.card { padding-top: 24px; }'] }
      },
      before: [card],
      after: [{
        ...card,
        declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/HomePage.css', ruleText: '.card { padding-top: 24px; }' } } },
        styles: { 'padding-top': '24px' }
      }]
    });
    expect(ownerChainChatRes.status).toBe('clean');
    expect(ownerChainChatRes.askedFor.map(a => a.selector)).toEqual(['#card']);
    expect(ownerChainChatRes.sideEffects).toEqual([]);

    // 3. Annotation edit on Card (#card-1): HomePage.css is NOT in annotatedOwnFiles (only Card.css is),
    //    and annotation on #card-btn (inside Card) keeps parent #card as Side effect when Card.css changes
    const card2 = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|HomePage||src/HomePage.tsx|0|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/HomePage.tsx'],
      domOrder: 2,
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 12px; }' } } },
      styles: { 'padding-top': '12px' }
    });
    const annotationParentSheetRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/HomePage.css'],
      annotatedSelectors: ['#card'],
      annotatedName: 'Card',
      singleComponentStylesheets: ['src/Card.css', 'src/HomePage.css', 'src/Other.css'],
      singleComponentSheetImporters: importers,
      stylesheetRules: {
        before: { 'src/HomePage.css': [] },
        after: { 'src/HomePage.css': ['.card { padding-top: 24px; }'] }
      },
      before: [card, card2],
      after: [
        card,
        {
          ...card2,
          declared: { 'padding-top': { value: '24px', rule: { sheetFile: 'src/HomePage.css', ruleText: '.card { padding-top: 24px; }' } } },
          styles: { 'padding-top': '24px' }
        }
      ]
    });
    expect(annotationParentSheetRes.sideEffects).toHaveLength(1);
    expect(annotationParentSheetRes.sideEffects[0]?.reason).toBe('This changed because of an edit in src/HomePage.css.');
    expect(annotationParentSheetRes.canShowCleanLine).toBe(false);

    // Annotating an element inside Card keeps parent Card as Side effect when Card.css changes
    const innerEl = el({
      name: 'CardButton',
      selector: '#card-btn',
      parentKey: card.structuralKey,
      structuralKey: `${card.structuralKey}|button|||0`,
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx', 'src/HomePage.tsx'],
      domOrder: 2,
      styles: { 'padding-top': '6px' }
    });
    const innerNoteRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      annotatedSelectors: ['#card-btn'],
      annotatedName: 'CardButton',
      singleComponentStylesheets: ['src/Card.css', 'src/HomePage.css', 'src/Other.css'],
      singleComponentSheetImporters: importers,
      stylesheetRules: {
        before: { 'src/Card.css': ['.card { padding-top: 12px; }'] },
        after: { 'src/Card.css': ['.card { padding-top: 26px; }'] }
      },
      before: [card, innerEl],
      after: [
        {
          ...card,
          declared: { 'padding-top': { value: '26px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { padding-top: 26px; }' } } },
          styles: { 'padding-top': '26px' }
        },
        innerEl
      ]
    });
    expect(innerNoteRes.sideEffects).toHaveLength(1);
    expect(innerNoteRes.sideEffects[0]?.selector).toBe('#card');
    expect(innerNoteRes.sideEffects[0]?.reason).toBe('This changed because Card is used in other places too.');

    // 4. Other.css leak onto Card (even if Other.css is a single-component sheet) is a Side effect
    const otherLeakRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Other.css'],
      singleComponentStylesheets: ['src/Card.css', 'src/HomePage.css', 'src/Other.css'],
      singleComponentSheetImporters: importers,
      stylesheetRules: {
        before: { 'src/Other.css': [] },
        after: { 'src/Other.css': ['.card { padding-top: 28px; }'] }
      },
      before: [card],
      after: [{
        ...card,
        declared: { 'padding-top': { value: '28px', rule: { sheetFile: 'src/Other.css', ruleText: '.card { padding-top: 28px; }' } } },
        styles: { 'padding-top': '28px' }
      }]
    });
    expect(otherLeakRes.status).toBe('side-effects');
    expect(otherLeakRes.sideEffects).toHaveLength(1);
    expect(otherLeakRes.sideEffects[0]?.reason).toBe('This changed because of an edit in src/Other.css.');
  });

  it('traces visual properties in findKindARule and blocks Moved along when a changed edited rule matches with a changed style', () => {
    const heading = el({
      name: 'Heading',
      selector: '#heading',
      structuralKey: 'root|Heading||src/Page.tsx|0',
      sourceFile: 'src/Page.tsx',
      ownerFiles: ['src/Page.tsx'],
      domOrder: 0,
      rect: { left: 0, top: 0, width: 300, height: 28 },
      ownText: 'Short'
    });
    const card = el({
      name: 'Card',
      selector: '#card',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 1,
      rect: { left: 0, top: 40, width: 300, height: 120 },
      styles: { color: 'rgb(17, 17, 17)' }
    });

    // Visual prop (color) traced to winning rule in Other.css -> Side effect even when heading moves Card down
    const tracedVisualRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Page.tsx', 'src/Other.css'],
      singleComponentStylesheets: ['src/Other.css'],
      stylesheetRules: {
        before: { 'src/Other.css': [] },
        after: { 'src/Other.css': ['.card { color: rgb(185, 28, 28); }'] }
      },
      before: [heading, card],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 300, height: 56 }, ownText: 'Much longer heading' },
        {
          ...card,
          rect: { left: 0, top: 68, width: 300, height: 120 },
          declared: { color: { value: 'rgb(185, 28, 28)', rule: { sheetFile: 'src/Other.css', ruleText: '.card { color: rgb(185, 28, 28); }' } } },
          styles: { color: 'rgb(185, 28, 28)' }
        }
      ]
    });
    expect(tracedVisualRes.status).toBe('side-effects');
    expect(tracedVisualRes.sideEffects).toHaveLength(1);
    expect(tracedVisualRes.canShowCleanLine).toBe(false);

    // Guard: matched by changed rule in edited stylesheet + style value changed (without winning declared entry) -> never Moved along
    const guardRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Page.tsx', 'src/Other.css'],
      singleComponentStylesheets: ['src/Other.css'],
      stylesheetRules: {
        before: { 'src/Other.css': [] },
        after: { 'src/Other.css': ['.card { color: rgb(185, 28, 28); }'] }
      },
      before: [heading, card],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 300, height: 56 }, ownText: 'Much longer heading' },
        {
          ...card,
          rect: { left: 0, top: 68, width: 300, height: 120 },
          matchedRules: [{ sheetFile: 'src/Other.css', ruleText: '.card { color: rgb(185, 28, 28); }' }],
          styles: { color: 'rgb(185, 28, 28)' }
        }
      ]
    });
    expect(guardRes.movedAlong).toHaveLength(0);
    expect(guardRes.unattributedNotChecked).toHaveLength(1);
    expect(guardRes.canShowCleanLine).toBe(false);
  });

  it('blocks Moved along for moved/resized elements matched by an edited rule and their descendants while keeping Side effect grouping first', () => {
    const heading = el({
      name: 'Heading',
      selector: '#heading',
      structuralKey: 'k-heading',
      sourceFile: 'src/Page.tsx',
      ownerFiles: ['src/Page.tsx'],
      domOrder: 0,
      rect: { left: 0, top: 0, width: 300, height: 32 },
      ownText: 'Short'
    });
    const section = el({
      name: 'CardSection',
      selector: '#card-section',
      structuralKey: 'k-section',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 1,
      rect: { left: 0, top: 44, width: 260, height: 120 }
    });
    const child = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'k-card',
      parentKey: 'k-section',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 2,
      rect: { left: 0, top: 0, width: 260, height: 100 }
    });
    const seBox = el({
      name: 'SideBox',
      selector: '#se-box',
      structuralKey: 'k-se-box',
      sourceFile: 'src/SideBox.tsx',
      ownerFiles: ['src/SideBox.tsx'],
      domOrder: 3,
      rect: { left: 0, top: 180, width: 260, height: 80 },
      styles: { color: 'rgb(0, 0, 0)' }
    });
    const seChild = el({
      name: 'SideChild',
      selector: '#se-child',
      structuralKey: 'k-se-child',
      parentKey: 'k-se-box',
      sourceFile: 'src/SideBox.tsx',
      ownerFiles: ['src/SideBox.tsx'],
      domOrder: 4,
      rect: { left: 0, top: 10, width: 200, height: 40 }
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Page.tsx', 'src/Other.css'],
      singleComponentStylesheets: ['src/Other.css'],
      stylesheetRules: {
        before: { 'src/Other.css': [] },
        after: {
          'src/Other.css': [
            '#card-section { padding-inline: 32px; }',
            '#se-box { color: rgb(185, 28, 28); }'
          ]
        }
      },
      before: [heading, section, child, seBox, seChild],
      after: [
        { ...heading, rect: { left: 0, top: 0, width: 300, height: 56 }, ownText: 'Much longer heading' },
        // section kept same box (e.g. box-sizing: border-box), child inside resized!
        { ...section, matchedRules: [{ sheetFile: 'src/Other.css', ruleText: '#card-section { padding-inline: 32px; }' }] },
        { ...child, rect: { left: 32, top: 0, width: 196, height: 100 } },
        // seBox is a Kind (a) Side effect, seChild inside moved: Side effect grouping stays first
        {
          ...seBox,
          rect: { left: 0, top: 204, width: 260, height: 80 },
          matchedRules: [{ sheetFile: 'src/Other.css', ruleText: '#se-box { color: rgb(185, 28, 28); }' }],
          declared: { color: { value: 'rgb(185, 28, 28)', rule: { sheetFile: 'src/Other.css', ruleText: '#se-box { color: rgb(185, 28, 28); }' } } },
          styles: { color: 'rgb(185, 28, 28)' }
        },
        { ...seChild, rect: { left: 0, top: 18, width: 200, height: 40 } }
      ]
    });

    expect(res.movedAlong).toHaveLength(0);
    expect(res.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-1']);
    expect(res.sideEffects).toHaveLength(1);
    expect(res.sideEffects[0]!.selector).toBe('#se-box');
    expect(res.sideEffects[0]!.descendantCount).toBe(1);
    expect(res.canShowCleanLine).toBe(false);
  });

  it('marks both sides of a matched pair as annotated using resolved ids instead of comparing selector strings', () => {
    const b1 = el({
      name: 'Card',
      liveId: 'n1',
      selector: 'main > section:nth-of-type(1)',
      structuralKey: 'k-card-1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 0,
      classes: ['card']
    });
    const b2 = el({
      name: 'Card',
      liveId: 'n2',
      selector: 'main > section:nth-of-type(2)',
      structuralKey: 'k-card-2',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      domOrder: 1,
      classes: ['card']
    });
    // Card inserted above b1 during the turn shifts b1's selector to nth-of-type(2), while liveId stays n1
    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['main > section:nth-of-type(1)'],
      annotatedName: 'Card',
      annotatedBeforeIds: ['n1'],
      annotatedAfterIds: ['n1'],
      before: [b1, b2],
      after: [
        { ...b1, selector: 'main > section:nth-of-type(2)', domOrder: 1, classes: ['card', 'hi'] },
        { ...b2, selector: 'main > section:nth-of-type(3)', domOrder: 2, classes: ['card', 'hi'] }
      ]
    });
    expect(res.status).toBe('side-effects');
    expect(res.askedFor.map(a => a.structuralKey)).toEqual(['k-card-1']);
    expect(res.sideEffects.map(s => s.structuralKey)).toEqual(['k-card-2']);

    // When resolved element disappears and cannot be found, missing-annotated stays intact
    const missingRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.tsx'],
      annotatedSelectors: ['main > section:nth-of-type(9)'],
      annotatedName: 'Card',
      annotatedBeforeIds: [],
      annotatedAfterIds: [],
      before: [b1],
      after: [b1]
    });
    expect(missingRes.status).toBe('missing-annotated');
    expect(missingRes.summaryLine).toBe("Can't find Card on this page.");
  });

  it('prefers Resized because over Moved because when a flex sibling both moves and resizes, while plain flow rows stay Moved because', () => {
    const flexBtn = el({
      name: 'Button',
      selector: '#flex-btn',
      structuralKey: 'root|Button||src/BadgeFlex.tsx|0',
      sourceFile: 'src/BadgeFlex.tsx',
      ownerFiles: ['src/BadgeFlex.tsx'],
      containerId: 'flex-row',
      inFlexOrGrid: true,
      domOrder: 0,
      rect: { left: 0, top: 0, width: 80, height: 36 }
    });
    const flexSibling = el({
      name: 'Flexible column',
      selector: '#flex-sibling',
      structuralKey: 'root|div||src/BadgeFlex.tsx|0',
      sourceFile: 'src/BadgeFlex.tsx',
      ownerFiles: ['src/BadgeFlex.tsx'],
      containerId: 'flex-row',
      inFlexOrGrid: true,
      domOrder: 1,
      rect: { left: 92, top: 0, width: 416, height: 36 }
    });
    const flowRow = el({
      name: 'Section',
      selector: '#flow-row',
      structuralKey: 'root|Section||src/Flow.tsx|0',
      sourceFile: 'src/Flow.tsx',
      ownerFiles: ['src/Flow.tsx'],
      domOrder: 2,
      rect: { left: 0, top: 60, width: 520, height: 40 }
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#flex-btn'],
      annotatedName: 'Button',
      editedFiles: ['src/BadgeFlex.tsx'],
      before: [flexBtn, flexSibling, flowRow],
      after: [
        { ...flexBtn, rect: { left: 0, top: 0, width: 220, height: 36 } },
        { ...flexSibling, rect: { left: 232, top: 0, width: 276, height: 36 } },
        { ...flowRow, rect: { left: 0, top: 80, width: 520, height: 40 } }
      ]
    });

    expect(res.status).toBe('clean');
    expect(res.movedAlong).toEqual([
      expect.objectContaining({ selector: '#flex-sibling', reason: 'Resized because Button changed.' }),
      expect.objectContaining({ selector: '#flow-row', reason: 'Moved because Flexible column changed (20px down).' })
    ]);
  });

  it('returns early in compareStyleMaps when maps are equal and handles ancestor/flow lookups in classifyBlinkCollateral', () => {
    const mapA = { color: 'rgb(17, 17, 17)', 'background-color': 'rgb(255, 255, 255)' };
    const mapB = { ...mapA };
    expect(compareStyleMaps(mapA, mapA)).toEqual([]);
    expect(compareStyleMaps(mapA, mapB)).toEqual([]);

    const root = el({
      name: 'App',
      selector: '#app',
      structuralKey: 'k-app',
      sourceFile: 'src/App.tsx',
      ownerFiles: ['src/App.tsx'],
      domOrder: 0,
      rect: { left: 0, top: 0, width: 800, height: 600 },
      styles: mapA
    });
    const rows = Array.from({ length: 200 }, (_, i) => el({
      name: `Row ${i}`,
      selector: `#row-${i}`,
      parentKey: 'k-app',
      structuralKey: `k-row-${i}`,
      sourceFile: 'src/Row.tsx',
      ownerFiles: ['src/Row.tsx'],
      domOrder: i + 1,
      rect: { left: 0, top: 20 + i * 30, width: 800, height: 24 },
      styles: mapA
    }));
    const afterRows = rows.map((r, i) => ({
      ...r,
      rect: { left: 0, top: 40 + i * 30, width: 800, height: 24 }
    }));

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/App.tsx'],
      before: [root, ...rows],
      after: [{ ...root, rect: { left: 0, top: 0, width: 800, height: 620 } }, ...afterRows]
    });
    expect(res.status).toBe('clean');
    expect(res.movedAlong).toHaveLength(200);
  });

  it('includes text-transform, text-decoration-line, and background-image in BLINK_VISUAL_PROPS and hashes long background-image values', () => {
    expect(BLINK_VISUAL_PROPS).toContain('text-transform');
    expect(BLINK_VISUAL_PROPS).toContain('text-decoration-line');
    expect(BLINK_VISUAL_PROPS).toContain('background-image');

    const shortBg = 'linear-gradient(rgb(0, 0, 0), rgb(255, 255, 255))';
    expect(compactBlinkStyleValue('background-image', shortBg)).toBe(shortBg);

    const longBg = `url("data:image/svg+xml,${'a'.repeat(210)}")`;
    const hashed = compactBlinkStyleValue('background-image', longBg);
    expect(hashed).toMatch(/^hash:[0-9a-f]{16}$/);
    expect(hashed).toBe(compactBlinkStyleValue('background-image', longBg));
    expect(hashed).not.toBe(compactBlinkStyleValue('background-image', `${longBg}x`));
    expect(compactBlinkStyleValue('color', 'x'.repeat(250))).toBe('x'.repeat(250));
  });

  it('adds one not-checked item for body when an html, body, or :root rule is added, changed, or removed in an edited stylesheet', () => {
    const other = el({
      name: 'Other',
      selector: '#other',
      structuralKey: 'k-other',
      sourceFile: 'src/Other.tsx',
      ownerFiles: ['src/Other.tsx'],
      componentStylesheets: ['src/Other.css'],
      domOrder: 0,
      styles: { 'padding-top': '8px' }
    });
    const afterOther = { ...other, styles: { 'padding-top': '20px' } };

    for (const [beforeRules, afterRules] of [
      [[], ['html { font-size: 18px; }']],
      [['body { color: black; }'], ['body { color: red; }']],
      [['@layer base | :root { --accent: blue; }'], []],
      [['html, .card { margin: 0; }'], ['.card { margin: 0; }']]
    ] as const) {
      const res = classifyBlinkCollateral({
        supportedDevServer: true,
        hooksInstalled: true,
        editedFiles: ['src/Other.css'],
        singleComponentStylesheets: ['src/Other.css'],
        singleComponentSheetImporters: { 'src/Other.css': 'src/Other.tsx' },
        stylesheetRules: {
          before: { 'src/Other.css': beforeRules },
          after: { 'src/Other.css': afterRules }
        },
        before: [other],
        after: [afterOther]
      });
      expect(res.status).toBe('not-checked');
      expect(res.canShowCleanLine).toBe(false);
      expect(res.unattributedNotChecked).toEqual([{ name: 'body', selector: 'body', structuralKey: 'body' }]);
    }

    // Descendant selectors like `body .card` or class `.body-copy`, or unchanged `body` rules, do not trigger it
    const nonTrigger = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Other.css'],
      singleComponentStylesheets: ['src/Other.css'],
      singleComponentSheetImporters: { 'src/Other.css': 'src/Other.tsx' },
      stylesheetRules: {
        before: { 'src/Other.css': ['body { margin: 0; }', 'body .other { padding: 8px; }', '.body-copy { color: black; }'] },
        after: { 'src/Other.css': ['body { margin: 0; }', 'body .other { padding: 20px; }', '.body-copy { color: gray; }'] }
      },
      before: [other],
      after: [afterOther]
    });
    expect(nonTrigger.status).toBe('clean');
    expect(nonTrigger.unattributedNotChecked).toEqual([]);
  });

  it('skips findKindARule when a winning rule text changed elsewhere but the property declaration is identical', () => {
    const card1Before = el({
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'root|Card||src/Card.tsx|0',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      componentStylesheets: ['src/Card.css'],
      domOrder: 0,
      declared: {
        'background-color': {
          value: 'var(--bg)',
          rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: var(--bg); }' }
        }
      },
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const card2Before = el({
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'root|Card||src/Card.tsx|1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      componentStylesheets: ['src/Card.css'],
      domOrder: 1,
      declared: {
        'background-color': {
          value: 'var(--bg)',
          rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: var(--bg); }' }
        }
      },
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });

    const sameDeclRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      stylesheetRules: {
        before: { 'src/Card.css': ['.card { background-color: var(--bg); }'] },
        after: { 'src/Card.css': ['.card { background-color: var(--bg); cursor: pointer; }'] }
      },
      before: [card1Before, card2Before],
      after: [
        {
          ...card1Before,
          declared: {
            'background-color': {
              value: 'var(--bg)',
              rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: var(--bg); cursor: pointer; }' }
            }
          }
        },
        {
          ...card2Before,
          declared: {
            'background-color': {
              value: 'var(--bg)',
              rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: var(--bg); cursor: pointer; }' }
            }
          },
          styles: { 'background-color': 'rgb(0, 0, 255)' }
        }
      ]
    });

    expect(sameDeclRes.sideEffects).toHaveLength(0);
    expect(sameDeclRes.unattributedNotChecked).toHaveLength(1);
    expect(sameDeclRes.unattributedNotChecked[0]?.selector).toBe('#card-2');

    const diffDeclRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      stylesheetRules: {
        before: { 'src/Card.css': ['.card { background-color: var(--bg); }'] },
        after: { 'src/Card.css': ['.card { background-color: rgb(219, 234, 254); cursor: pointer; }'] }
      },
      before: [card1Before, card2Before],
      after: [
        {
          ...card1Before,
          declared: {
            'background-color': {
              value: 'rgb(219, 234, 254)',
              rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: rgb(219, 234, 254); cursor: pointer; }' }
            }
          },
          styles: { 'background-color': 'rgb(219, 234, 254)' }
        },
        {
          ...card2Before,
          declared: {
            'background-color': {
              value: 'rgb(219, 234, 254)',
              rule: { sheetFile: 'src/Card.css', ruleText: '.card { background-color: rgb(219, 234, 254); cursor: pointer; }' }
            }
          },
          styles: { 'background-color': 'rgb(219, 234, 254)' }
        }
      ]
    });

    expect(diffDeclRes.sideEffects).toHaveLength(1);
    expect(diffDeclRes.sideEffects[0]?.selector).toBe('#card-2');
    expect(diffDeclRes.unattributedNotChecked).toHaveLength(0);
  });

  it('traces border-*-width changes from border shorthand with var() for Card.css + Button.css (with and without open note)', () => {
    const cards = [0, 1, 2, 3].map(i => {
      const cardKey = `section|Card||src/components/Card.tsx|${i}`;
      const cardBefore = el({
        liveId: `card-${i}`,
        name: 'Card',
        selector: `#card-${i}`,
        structuralKey: cardKey,
        sourceFile: 'src/components/Card.tsx',
        ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
        componentStylesheets: ['src/components/Card.css'],
        domOrder: i * 5,
        declared: {
          'border-top-width': { value: '1px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 1px solid var(--border); }' } },
          'border-right-width': { value: '1px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 1px solid var(--border); }' } },
          'border-bottom-width': { value: '1px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 1px solid var(--border); }' } },
          'border-left-width': { value: '1px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 1px solid var(--border); }' } }
        },
        styles: {
          'border-top-width': '1px',
          'border-right-width': '1px',
          'border-bottom-width': '1px',
          'border-left-width': '1px'
        }
      });
      const h3Before = el({
        liveId: `card-${i}-h3`,
        name: 'Heading',
        component: 'Card',
        selector: `#card-${i} .studio-card-title`,
        parentKey: cardKey,
        structuralKey: `${cardKey}|h3||src/components/Card.tsx|0`,
        sourceFile: 'src/components/Card.tsx',
        ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
        domOrder: i * 5 + 1,
        rect: { left: 17, top: 17, width: 200, height: 24 }
      });
      const pBefore = el({
        liveId: `card-${i}-p`,
        name: 'Text',
        component: 'Card',
        selector: `#card-${i} .studio-card-desc`,
        parentKey: cardKey,
        structuralKey: `${cardKey}|p||src/components/Card.tsx|0`,
        sourceFile: 'src/components/Card.tsx',
        ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
        domOrder: i * 5 + 2,
        rect: { left: 17, top: 51, width: 200, height: 20 }
      });
      return { cardBefore, h3Before, pBefore };
    });

    const buttons = [0, 1, 2, 3, 4, 5, 6].map(i => el({
      liveId: `btn-${i}`,
      name: 'Button',
      selector: `#btn-${i}`,
      structuralKey: `section|Button||src/components/Button.tsx|${i}`,
      sourceFile: 'src/components/Button.tsx',
      ownerFiles: ['src/components/Button.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Button.css'],
      domOrder: 30 + i,
      declared: {
        'background-color': { value: 'var(--accent)', rule: { sheetFile: 'src/components/Button.css', ruleText: '.accent-button { background-color: var(--accent); }' } }
      },
      styles: { 'background-color': 'rgb(36, 87, 122)' }
    }));

    const before = [...cards.flatMap(c => [c.cardBefore, c.h3Before, c.pBefore]), ...buttons];
    const after = [
      ...cards.flatMap(c => [
        {
          ...c.cardBefore,
          declared: {
            'border-top-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 2px solid var(--border); }' } },
            'border-right-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 2px solid var(--border); }' } },
            'border-bottom-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 2px solid var(--border); }' } },
            'border-left-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.studio-card { border: 2px solid var(--border); }' } }
          },
          styles: {
            'border-top-width': '2px',
            'border-right-width': '2px',
            'border-bottom-width': '2px',
            'border-left-width': '2px'
          }
        },
        { ...c.h3Before, rect: { left: 18, top: 18, width: 200, height: 24 } },
        { ...c.pBefore, rect: { left: 18, top: 52, width: 200, height: 20 } }
      ]),
      ...buttons.map(b => ({
        ...b,
        declared: {
          'background-color': { value: 'rgb(15, 118, 110)', rule: { sheetFile: 'src/components/Button.css', ruleText: '.accent-button { background-color: rgb(15, 118, 110); }' } }
        },
        styles: { 'background-color': 'rgb(15, 118, 110)' }
      }))
    ];

    const sharedOpts = {
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/components/Card.css', 'src/components/Button.css'],
      singleComponentStylesheets: ['src/components/Card.css', 'src/components/Button.css'],
      singleComponentSheetImporters: {
        'src/components/Card.css': 'src/components/Card.tsx',
        'src/components/Button.css': 'src/components/Button.tsx'
      },
      stylesheetRules: {
        before: {
          'src/components/Card.css': ['.studio-card { border: 1px solid var(--border); }'],
          'src/components/Button.css': ['.accent-button { background-color: var(--accent); }']
        },
        after: {
          'src/components/Card.css': ['.studio-card { border: 2px solid var(--border); }'],
          'src/components/Button.css': ['.accent-button { background-color: rgb(15, 118, 110); }']
        }
      },
      before,
      after
    };

    const withNote = classifyBlinkCollateral({
      ...sharedOpts,
      annotatedSelectors: ['#card-0 .studio-card-title'],
      annotatedName: 'Heading'
    });
    // D-5 (9 Dec): the noted Card's own box is Asked for (its rule is in Card.css); the other Cards are Side effects
    // re-test B-8b: the total stays 9 (the Card, the noted heading and 7 Buttons)
    expect(withNote.askedFor).toHaveLength(9);
    expect(withNote.askedFor.map(a => a.selector)).toContain('#card-0');
    expect(withNote.askedFor.filter(a => a.name === 'Button')).toHaveLength(7);
    expect(withNote.sideEffects.map(se => se.selector)).toEqual(['#card-1', '#card-2', '#card-3']);
    expect(withNote.sideEffects.every(se => se.reason === BLINK_TEXT.sharedComponentM1('Card'))).toBe(true);
    expect(withNote.unattributedNotChecked).toHaveLength(0);

    const withoutNote = classifyBlinkCollateral(sharedOpts);
    expect(withoutNote.askedFor.filter(a => a.name === 'Card')).toHaveLength(4);
    expect(withoutNote.askedFor.filter(a => a.name === 'Button')).toHaveLength(7);
    expect(withoutNote.sideEffects).toHaveLength(0);
    expect(withoutNote.unattributedNotChecked).toHaveLength(0);
    expect(withoutNote.summaryLine).toBe(BLINK_TEXT.cleanSummary);
  });

  it('B6: shared-file edit keeps top line and lists changed elements in DOM order under sharedPageChanges (no Asked for or Side effects sorting)', () => {
    const header = el({
      liveId: 'h',
      name: 'Header',
      selector: '#header',
      structuralKey: 'k-header',
      sourceFile: 'src/Header.tsx',
      domOrder: 1,
      styles: { color: 'rgb(17, 24, 39)' }
    });
    const card = el({
      liveId: 'c',
      name: 'Card',
      selector: '#card',
      structuralKey: 'k-card',
      sourceFile: 'src/Card.tsx',
      domOrder: 2,
      styles: { 'background-color': 'rgb(255, 255, 255)' }
    });
    const quiet = el({
      liveId: 'q',
      name: 'Spinner',
      selector: '#spinner',
      structuralKey: 'k-spinner',
      sourceFile: 'src/Spinner.tsx',
      domOrder: 3,
      animatedQuiet: true,
      styles: { opacity: '0.5' }
    });
    const footer = el({
      liveId: 'f',
      name: 'Footer',
      selector: '#footer',
      structuralKey: 'k-footer',
      sourceFile: 'src/Footer.tsx',
      domOrder: 4,
      styles: { color: 'rgb(17, 24, 39)' }
    });

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/tokens.css'],
      sharedFileEdited: 'src/tokens.css',
      annotatedSelectors: ['#footer'],
      annotatedName: 'Footer',
      before: [footer, header, quiet, card],
      after: [
        { ...footer, styles: { color: 'rgb(154, 52, 18)' } },
        { ...header, styles: { color: 'rgb(154, 52, 18)' } },
        { ...quiet, styles: { opacity: '1' } },
        { ...card, styles: { 'background-color': 'rgb(254, 243, 199)' } }
      ]
    });

    expect(res.status).toBe('not-checked');
    expect(res.summaryLine).toBe('Changes not checked: a shared file was edited (src/tokens.css)');
    expect(res.changesNotChecked).toBe(true);
    expect(res.canShowCleanLine).toBe(false);
    expect(res.askedFor).toEqual([]);
    expect(res.sideEffects).toEqual([]);
    expect(res.movedAlong).toEqual([]);
    expect(res.sharedPageChanges).toEqual([
      { name: 'Header', selector: '#header', structuralKey: 'k-header', sourceFile: 'src/Header.tsx' },
      { name: 'Card', selector: '#card', structuralKey: 'k-card', sourceFile: 'src/Card.tsx' },
      { name: 'Footer', selector: '#footer', structuralKey: 'k-footer', sourceFile: 'src/Footer.tsx' }
    ]);
  });

  it('A1: flags untraced stylesheet changes (filter, outline, text-shadow, text-decoration-color, margin-block, ::before) as not checked, skips excluded/flex/overridden/renamed, lists moved+untraced once, and routes Asked for untraced edits to not checked (D-1)', () => {
    const card1 = el({
      liveId: 'c1',
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'k-card-1',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      componentStylesheets: ['src/Card.css'],
      domOrder: 1,
      rect: { left: 0, top: 0, width: 200, height: 80 }
    });
    const card2 = el({
      liveId: 'c2',
      name: 'Card',
      selector: '#card-2',
      structuralKey: 'k-card-2',
      sourceFile: 'src/Card.tsx',
      ownerFiles: ['src/Card.tsx'],
      componentStylesheets: ['src/Card.css'],
      domOrder: 2,
      rect: { left: 0, top: 100, width: 200, height: 80 }
    });

    // 1. Untraced props on un-annotated #card-2 -> 1 unattributedNotChecked, 0 sideEffects, canShowCleanLine: false
    for (const [prop, val] of [
      ['filter', 'blur(2px)'],
      ['outline-width', '2px'],
      ['text-shadow', '0 2px 4px rgba(0, 0, 0, 0.2)'],
      ['text-decoration-color', 'rgb(185, 28, 28)'],
      ['margin-block-start', '16px'],
      ['::before::content', '"New"']
    ] as const) {
      const rule = { sheetFile: 'src/Card.css', ruleText: `.card { ${prop}: ${val}; }` };
      const res = classifyBlinkCollateral({
        supportedDevServer: true,
        hooksInstalled: true,
        editedFiles: ['src/Card.css'],
        singleComponentStylesheets: ['src/Card.css'],
        singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
        annotatedSelectors: ['#card-1'],
        annotatedName: 'Card',
        before: [card1, card2],
        after: [
          card1,
          { ...card2, untracedDeclared: { [prop]: { value: val, rule } } }
        ]
      });
      expect(res.status, prop).toBe('not-checked');
      expect(res.canShowCleanLine, prop).toBe(false);
      expect(res.sideEffects, prop).toEqual([]);
      expect(res.unattributedNotChecked.map(u => u.selector), prop).toEqual(['#card-2']);
    }

    // 2. Excluded properties, flex: 1 -> flex: 2, overridden rule, and renamed selector with same declarations -> 0 not checked
    const quietCardBefore = {
      ...card2,
      untracedDeclared: {
        'outline-style': { value: 'none', rule: { sheetFile: 'src/Other.css', ruleText: '#card-2 { outline: none; }' } },
        filter: { value: 'blur(1px)', rule: { sheetFile: 'src/Card.css', ruleText: '.old-card { filter: blur(1px); }' } },
        flex: { value: '1', rule: { sheetFile: 'src/Card.css', ruleText: '.card { flex: 1; }' } }
      }
    };
    const quietCardAfter = {
      ...card2,
      untracedDeclared: {
        'outline-style': { value: 'none', rule: { sheetFile: 'src/Other.css', ruleText: '#card-2 { outline: none; }' } },
        filter: { value: 'blur(1px)', rule: { sheetFile: 'src/Card.css', ruleText: '.new-card { filter: blur(1px); }' } },
        flex: { value: '2', rule: { sheetFile: 'src/Card.css', ruleText: '.card { flex: 2; }' } },
        cursor: { value: 'pointer', rule: { sheetFile: 'src/Card.css', ruleText: '.card { cursor: pointer; }' } },
        'pointer-events': { value: 'none', rule: { sheetFile: 'src/Card.css', ruleText: '.card { pointer-events: none; }' } },
        'user-select': { value: 'none', rule: { sheetFile: 'src/Card.css', ruleText: '.card { user-select: none; }' } },
        'touch-action': { value: 'none', rule: { sheetFile: 'src/Card.css', ruleText: '.card { touch-action: none; }' } },
        'transition-duration': { value: '200ms', rule: { sheetFile: 'src/Card.css', ruleText: '.card { transition: opacity 200ms; }' } },
        'will-change': { value: 'transform', rule: { sheetFile: 'src/Card.css', ruleText: '.card { will-change: transform; }' } }
      }
    };
    const quietRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      before: [card1, quietCardBefore],
      after: [{ ...card1, styles: { color: 'rgb(37, 99, 235)' } }, quietCardAfter]
    });
    expect(quietRes.unattributedNotChecked).toEqual([]);
    expect(quietRes.sideEffects).toEqual([]);
    expect(quietRes.status).toBe('clean');
    expect(quietRes.summaryLine).toBe(BLINK_TEXT.cleanSummary);

    // 3. Element that both moved along AND had an untraced property changed is listed ONCE, in unattributedNotChecked (0 in movedAlong)
    const movedPlusUntraced = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      before: [card1, card2],
      after: [
        { ...card1, rect: { left: 0, top: 0, width: 200, height: 120 } },
        {
          ...card2,
          rect: { left: 0, top: 140, width: 200, height: 80 },
          untracedDeclared: {
            'outline-width': { value: '2px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { outline: 2px solid red; }' } }
          }
        }
      ]
    });
    expect(movedPlusUntraced.movedAlong).toEqual([]);
    expect(movedPlusUntraced.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-2']);
    expect(movedPlusUntraced.canShowCleanLine).toBe(false);

    // 4. Untraced edit on an Asked for element -> not checked under D-1 (never clean)
    const askedOnly = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      annotatedSelectors: ['#card-1'],
      annotatedName: 'Card',
      before: [card1],
      after: [
        {
          ...card1,
          untracedDeclared: {
            'outline-width': { value: '2px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { outline: 2px solid red; }' } }
          }
        }
      ]
    });
    expect(askedOnly.askedFor).toEqual([]);
    expect(askedOnly.unattributedNotChecked).toEqual([{
      name: 'Card',
      selector: '#card-1',
      structuralKey: 'k-card-1',
      untracedFile: 'src/Card.css',
      reason: BLINK_TEXT.untracedStyleChangeReason('src/Card.css')
    }]);
    expect(askedOnly.status).toBe('not-checked');
    expect(askedOnly.canShowCleanLine).toBe(false);
    expect(askedOnly.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    expect(askedOnly.summaryLine).toBeNull();

    // 5. Winning initial that overrides another rule (filter: blur(2px) -> filter: initial) is not checked, never clean
    const btnBefore = el({
      liveId: 'btn-1',
      name: 'Button',
      selector: '#btn',
      structuralKey: 'k-btn',
      parentKey: 'k-card-1',
      sourceFile: 'src/Button.tsx',
      ownerFiles: ['src/Button.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/Button.css'],
      domOrder: 2,
      rect: { left: 8, top: 8, width: 100, height: 32 },
      untracedDeclared: {
        filter: { value: 'blur(2px)', rule: { sheetFile: 'src/Button.css', ruleText: '.btn { filter: blur(2px); }' } }
      }
    });
    const initialOverrideRes = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css', 'src/Button.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx', 'src/Button.css': 'src/Button.tsx' },
      before: [card1, btnBefore],
      after: [
        { ...card1, styles: { color: 'rgb(185, 28, 28)' } },
        {
          ...btnBefore,
          rect: { left: 8, top: 16, width: 100, height: 32 },
          untracedDeclared: {
            filter: { value: 'initial', rule: { sheetFile: 'src/Card.css', ruleText: '.card .btn { filter: initial; }' } }
          }
        }
      ]
    });
    expect(initialOverrideRes.status).toBe('not-checked');
    expect(initialOverrideRes.canShowCleanLine).toBe(false);
    expect(initialOverrideRes.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    expect(initialOverrideRes.movedAlong).toEqual([]);
    expect(initialOverrideRes.unattributedNotChecked.map(u => u.selector)).toEqual(['#btn']);
  });

  it('A2: classifyBlinkCollateralChunked and matchBaselineElementsChunked match synchronous outputs across yields', async () => {
    const before: BlinkElementState[] = [];
    const after: BlinkElementState[] = [];
    for (let i = 0; i < 2000; i++) {
      const k = `k-${i}`;
      const baseEl = el({
        liveId: `live-${i}`,
        name: `Card ${i}`,
        component: i === 0 ? 'Hero' : 'Card',
        selector: `#el-${i}`,
        structuralKey: k,
        sourceFile: i === 0 ? 'src/Hero.tsx' : 'src/Card.tsx',
        ownerFiles: [i === 0 ? 'src/Hero.tsx' : 'src/Card.tsx', 'src/App.tsx'],
        componentStylesheets: [i === 0 ? 'src/Hero.css' : 'src/Card.css'],
        domOrder: i,
        rect: { left: 0, top: i * 40, width: 200, height: 32 },
        declared: {
          color: { value: 'rgb(17, 24, 39)', rule: { sheetFile: 'src/Card.css', ruleText: '.card { color: rgb(17, 24, 39); }' } }
        },
        styles: { color: 'rgb(17, 24, 39)' }
      });
      before.push(baseEl);
      if (i === 0) {
        after.push({ ...baseEl, styles: { color: 'rgb(37, 99, 235)' } });
      } else if (i % 200 === 0) {
        after.push({
          ...baseEl,
          declared: {
            color: { value: 'rgb(185, 28, 28)', rule: { sheetFile: 'src/Hero.css', ruleText: '.hero-leak { color: rgb(185, 28, 28); }' } }
          },
          styles: { color: 'rgb(185, 28, 28)' }
        });
      } else if (i % 250 === 0) {
        after.push({
          ...baseEl,
          untracedDeclared: {
            outline: { value: '2px solid red', rule: { sheetFile: 'src/Hero.css', ruleText: '.card { outline: 2px solid red; }' } }
          }
        });
      } else if (i === 5) {
        after.push({ ...baseEl, rect: { left: 0, top: i * 40 + 16, width: 200, height: 32 } });
      } else {
        after.push(baseEl);
      }
    }

    const input = {
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Hero.css'],
      singleComponentStylesheets: ['src/Hero.css', 'src/Card.css'],
      singleComponentSheetImporters: { 'src/Hero.css': 'src/Hero.tsx', 'src/Card.css': 'src/Card.tsx' },
      stylesheetRules: {
        before: { 'src/Hero.css': ['.hero { color: rgb(17, 24, 39); }'], 'src/Card.css': ['.card { color: rgb(17, 24, 39); }'] },
        after: {
          'src/Hero.css': ['.hero { color: rgb(37, 99, 235); }', '.hero-leak { color: rgb(185, 28, 28); }', '.card { outline: 2px solid red; }'],
          'src/Card.css': ['.card { color: rgb(17, 24, 39); }']
        }
      },
      before,
      after
    };

    const syncMatch = matchBaselineElements(before, after);
    let matchYields = 0;
    const asyncMatch = await matchBaselineElementsChunked(before, after, {
      chunkMs: 1,
      yieldFn: async () => {
        matchYields += 1;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    });
    expect(asyncMatch).toEqual(syncMatch);
    expect(matchYields).toBeGreaterThanOrEqual(1);

    const syncClassify = classifyBlinkCollateral(input);
    let classifyYields = 0;
    const asyncClassify = await classifyBlinkCollateralChunked(input, {
      chunkMs: 1,
      yieldFn: async () => {
        classifyYields += 1;
        await new Promise(resolve => setTimeout(resolve, 0));
      }
    });
    expect(asyncClassify).toEqual(syncClassify);
    expect(classifyYields).toBeGreaterThanOrEqual(1);
  });

  it('A1 approved wording: sets per-file untraced reason and group headings for singular, plural, two files, and preserves non-A1 unattributed text', () => {
    const mk = (id: string, sheet: string, domOrder: number) => el({
      liveId: id,
      name: id === 'c1' ? 'Card' : `Item ${id}`,
      selector: `#${id}`,
      structuralKey: `k-${id}`,
      sourceFile: sheet.replace(/\.css$/, '.tsx'),
      ownerFiles: [sheet.replace(/\.css$/, '.tsx')],
      componentStylesheets: [sheet],
      domOrder,
      rect: { left: 0, top: domOrder * 80, width: 200, height: 60 }
    });
    const c1 = mk('c1', 'src/Card.css', 1);
    const c2 = mk('c2', 'src/Card.css', 2);
    const c3 = mk('c3', 'src/Card.css', 3);
    const b1 = mk('b1', 'src/Badge.css', 4);
    const b2 = mk('b2', 'src/Badge.css', 5);

    // 1. Singular A1 item (pseudo-element)
    const singular = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      annotatedSelectors: ['#c1'],
      annotatedName: 'Card',
      before: [c1, c2],
      after: [
        c1,
        {
          ...c2,
          untracedDeclared: {
            '::before::color': { value: 'rgb(185, 28, 28)', rule: { sheetFile: 'src/Card.css', ruleText: '#c2::before { color: rgb(185, 28, 28); }' } }
          }
        }
      ]
    });
    expect(singular.unattributedNotChecked).toEqual([{
      name: 'Item c2',
      selector: '#c2',
      structuralKey: 'k-c2',
      untracedFile: 'src/Card.css',
      reason: "Luci can't check this style change from src/Card.css yet."
    }]);
    expect(singular.unattributedMessage).toBeUndefined();
    expect(BLINK_TEXT.untracedStyleChangeGroup(1, 'src/Card.css')).toBe(
      "1 change not checked. Luci can't check this style change from src/Card.css yet."
    );

    // 2. Two A1 files (2 items in src/Card.css, 1 item in src/Badge.css)
    const twoFiles = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css', 'src/Badge.css'],
      singleComponentStylesheets: ['src/Card.css', 'src/Badge.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx', 'src/Badge.css': 'src/Badge.tsx' },
      annotatedSelectors: ['#c1', '#b1'],
      annotatedName: 'Card',
      before: [c1, c2, c3, b1, b2],
      after: [
        c1,
        { ...c2, untracedDeclared: { 'outline-width': { value: '2px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { outline: 2px solid red; }' } } } },
        { ...c3, untracedDeclared: { 'text-shadow': { value: '0 2px 4px #000', rule: { sheetFile: 'src/Card.css', ruleText: '.card { text-shadow: 0 2px 4px #000; }' } } } },
        b1,
        { ...b2, untracedDeclared: { filter: { value: 'blur(2px)', rule: { sheetFile: 'src/Badge.css', ruleText: '.badge { filter: blur(2px); }' } } } }
      ]
    });
    expect(twoFiles.unattributedNotChecked).toEqual([
      {
        name: 'Item c2',
        selector: '#c2',
        structuralKey: 'k-c2',
        untracedFile: 'src/Card.css',
        reason: "Luci can't check this style change from src/Card.css yet."
      },
      {
        name: 'Item c3',
        selector: '#c3',
        structuralKey: 'k-c3',
        untracedFile: 'src/Card.css',
        reason: "Luci can't check this style change from src/Card.css yet."
      },
      {
        name: 'Item b2',
        selector: '#b2',
        structuralKey: 'k-b2',
        untracedFile: 'src/Badge.css',
        reason: "Luci can't check this style change from src/Badge.css yet."
      }
    ]);
    expect(twoFiles.unattributedMessage).toBeUndefined();
    expect(BLINK_TEXT.untracedStyleChangeGroup(2, 'src/Card.css')).toBe(
      "2 changes not checked. Luci can't check these style changes from src/Card.css yet."
    );

    // 3. Mixed A1 item + non-A1 ambiguous items keep old unattributed text for the non-A1 items only
    const ambBefore = el({ liveId: 'a1', name: 'Ambig', selector: '.dup', structuralKey: 'k-a1', domOrder: 5 });
    const ambAfter = el({ liveId: 'a2', name: 'Ambig', selector: '.dup', structuralKey: 'k-a2', domOrder: 6 });
    const mixed = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/Card.css'],
      singleComponentStylesheets: ['src/Card.css'],
      singleComponentSheetImporters: { 'src/Card.css': 'src/Card.tsx' },
      annotatedSelectors: ['#c1'],
      annotatedName: 'Card',
      before: [c1, c2, ambBefore, ambBefore],
      after: [
        c1,
        { ...c2, untracedDeclared: { 'outline-width': { value: '2px', rule: { sheetFile: 'src/Card.css', ruleText: '.card { outline: 2px solid red; }' } } } },
        ambAfter,
        ambAfter
      ]
    });
    expect(mixed.unattributedNotChecked.filter(u => u.untracedFile)).toEqual([{
      name: 'Item c2',
      selector: '#c2',
      structuralKey: 'k-c2',
      untracedFile: 'src/Card.css',
      reason: "Luci can't check this style change from src/Card.css yet."
    }]);
    const plainNonA1 = mixed.unattributedNotChecked.filter(u => !u.untracedFile);
    expect(plainNonA1).toHaveLength(4);
    expect(mixed.unattributedMessage).toBe("4 changes not checked. Luci couldn't tell which file they came from.");
  });

  it('re-test B-6: shared file edit with no visible page change returns no-change while visible and root/body changes keep shared-file line', async () => {
    const unchangedInput = {
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['README.md'],
      sharedFileEdited: 'README.md',
      before: [extItem],
      after: [extItem]
    };
    const syncRes = classifyBlinkCollateral(unchangedInput);
    const chunkedRes = await classifyBlinkCollateralChunked(unchangedInput);
    for (const res of [syncRes, chunkedRes]) {
      expect(res.status).toBe('no-change');
      expect(res.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
      expect(res.changesNotChecked).toBe(false);
      expect(res.canShowCleanLine).toBe(false);
      expect(res.sharedPageChanges).toEqual([]);
    }

    const rootChanged = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/partial.css'],
      sharedFileEdited: 'src/partial.css',
      before: [extItem],
      after: [extItem],
      stylesheetRules: {
        before: { 'src/App.css': ['body { background-color: white; }'] },
        after: { 'src/App.css': ['body { background-color: rgb(254, 243, 199); }'] }
      }
    });
    expect(rootChanged.status).toBe('not-checked');
    expect(rootChanged.summaryLine).toBe(BLINK_TEXT.sharedFileEdited('src/partial.css'));
  });

  it('re-test R-1: groups Card inner elements under Asked for while keeping separate edited nested Button components', async () => {
    const cardBefore = el({
      liveId: 'card-1',
      name: 'Card',
      component: 'Card',
      selector: '#card-1',
      structuralKey: 'k-card-1',
      sourceFile: 'src/components/Card.tsx',
      ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Card.css'],
      domOrder: 1,
      rect: { left: 10, top: 10, width: 260, height: 140 },
      declared: {
        'padding-top': { value: '12px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.card { padding: 12px; }' } }
      },
      styles: { 'padding-top': '12px' }
    });
    const headingBefore = el({
      liveId: 'card-1-h3',
      name: 'Heading',
      component: 'Card',
      selector: '#card-1 h3',
      structuralKey: 'k-card-1-h3',
      parentKey: 'k-card-1',
      sourceFile: 'src/components/Card.tsx',
      ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Card.css'],
      domOrder: 2,
      rect: { left: 22, top: 22, width: 200, height: 24 },
      ownText: 'Clay & Wheel Bench'
    });
    const bodyBefore = el({
      liveId: 'card-1-p',
      name: 'Paragraph',
      component: 'Card',
      selector: '#card-1 p',
      structuralKey: 'k-card-1-p',
      parentKey: 'k-card-1',
      sourceFile: 'src/components/Card.tsx',
      ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Card.css'],
      domOrder: 3,
      rect: { left: 22, top: 54, width: 200, height: 20 },
      ownText: 'Open bench hours'
    });
    const nestedBtnBefore = el({
      liveId: 'card-1-btn',
      name: 'Button',
      component: 'Button',
      selector: '#card-1 .accent-button',
      structuralKey: 'k-card-1-btn',
      parentKey: 'k-card-1',
      sourceFile: 'src/components/Button.tsx',
      ownerFiles: ['src/components/Button.tsx', 'src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Button.css'],
      domOrder: 4,
      rect: { left: 22, top: 82, width: 110, height: 34 },
      declared: {
        'padding-top': { value: '8px', rule: { sheetFile: 'src/components/Button.css', ruleText: '.accent-button { padding: 8px 14px; }' } }
      },
      styles: { 'padding-top': '8px' },
      ownText: 'Book a bench'
    });
    const nestedBtnSpanBefore = el({
      liveId: 'card-1-btn-span',
      name: 'Label',
      component: 'Button',
      selector: '#card-1 .accent-button span',
      structuralKey: 'k-card-1-btn-span',
      parentKey: 'k-card-1-btn',
      sourceFile: 'src/components/Button.tsx',
      ownerFiles: ['src/components/Button.tsx', 'src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Button.css'],
      domOrder: 5,
      rect: { left: 36, top: 90, width: 82, height: 18 },
      ownText: 'Book a bench'
    });

    const cardAfter = {
      ...cardBefore,
      rect: { left: 10, top: 10, width: 260, height: 160 },
      declared: {
        'padding-top': { value: '20px', rule: { sheetFile: 'src/components/Card.css', ruleText: '.card { padding: 20px; }' } }
      },
      styles: { 'padding-top': '20px' }
    };
    const headingAfter = { ...headingBefore, rect: { left: 30, top: 30, width: 200, height: 24 } };
    const bodyAfter = { ...bodyBefore, rect: { left: 30, top: 62, width: 200, height: 20 } };
    const nestedBtnAfter = {
      ...nestedBtnBefore,
      rect: { left: 30, top: 90, width: 120, height: 38 },
      declared: {
        'padding-top': { value: '10px', rule: { sheetFile: 'src/components/Button.css', ruleText: '.accent-button { padding: 10px 18px; }' } }
      },
      styles: { 'padding-top': '10px' }
    };
    const nestedBtnSpanAfter = { ...nestedBtnSpanBefore, rect: { left: 48, top: 100, width: 82, height: 18 } };

    // 1. Both Card.css and Button.css edited: Card folds its h3 & p (2 elements inside),
    //    nested Button stays its own Asked for row and folds its inner span (1 element inside).
    const bothEditedInput = {
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/components/Card.css', 'src/components/Button.css'],
      singleComponentStylesheets: ['src/components/Card.css', 'src/components/Button.css'],
      singleComponentSheetImporters: {
        'src/components/Card.css': 'src/components/Card.tsx',
        'src/components/Button.css': 'src/components/Button.tsx'
      },
      stylesheetRules: {
        before: {
          'src/components/Card.css': ['.card { padding: 12px; }'],
          'src/components/Button.css': ['.accent-button { padding: 8px 14px; }']
        },
        after: {
          'src/components/Card.css': ['.card { padding: 20px; }'],
          'src/components/Button.css': ['.accent-button { padding: 10px 18px; }']
        }
      },
      before: [cardBefore, headingBefore, bodyBefore, nestedBtnBefore, nestedBtnSpanBefore],
      after: [cardAfter, headingAfter, bodyAfter, nestedBtnAfter, nestedBtnSpanAfter]
    };

    const syncRes = classifyBlinkCollateral(bothEditedInput);
    const chunkedRes = await classifyBlinkCollateralChunked(bothEditedInput);
    for (const res of [syncRes, chunkedRes]) {
      expect(res.status).toBe('clean');
      expect(res.askedFor.map(a => a.selector)).toEqual(['#card-1', '#card-1 .accent-button']);
      expect(res.askedFor[0]).toMatchObject({
        descendantCount: 2,
        descendantMessage: '2 elements inside changed too.'
      });
      expect(res.askedFor[1]).toMatchObject({
        descendantCount: 1,
        descendantMessage: '1 element inside changed too.'
      });
    }

    // 2. Only Card.css edited (Button.css not edited): nested Button folds into Card too.
    const cardOnlyRes = classifyBlinkCollateral({
      ...bothEditedInput,
      editedFiles: ['src/components/Card.css'],
      after: [
        cardAfter,
        headingAfter,
        bodyAfter,
        { ...nestedBtnBefore, rect: { left: 30, top: 90, width: 110, height: 34 } },
        { ...nestedBtnSpanBefore, rect: { left: 44, top: 98, width: 82, height: 18 } }
      ]
    });
    expect(cardOnlyRes.askedFor.map(a => a.selector)).toEqual(['#card-1']);
    expect(cardOnlyRes.askedFor[0]).toMatchObject({
      descendantCount: 4,
      descendantMessage: '4 elements inside changed too.'
    });
  });

  it('re-test R-4: a note on a Card heading plus an outline on .studio-card lists the noted Card under not checked', () => {
    const cardRule = '.studio-card { border: 1px solid rgb(203, 213, 225); }';
    const outlinedRule = '.studio-card { border: 1px solid rgb(203, 213, 225); outline: 2px solid red; }';
    const before: BlinkElementState[] = [];
    const after: BlinkElementState[] = [];
    for (const [i, id] of ['featured-clay', 'featured-print', 'popular-desk', 'popular-bindery'].entries()) {
      const card = el({
        liveId: id,
        name: 'Card',
        component: 'Card',
        selector: `[data-card-id="${id}"]`,
        structuralKey: `k-${id}`,
        sourceFile: 'src/components/Card.tsx',
        ownerFiles: ['src/components/Card.tsx', 'src/sections/Plans.tsx'],
        domOrder: i * 2,
        matchedRules: [{ sheetFile: 'src/components/Card.css', ruleText: cardRule }]
      });
      const heading = el({
        liveId: `${id}-title`,
        name: 'Heading',
        component: 'Card',
        selector: `[data-card-id="${id}"] .studio-card-title`,
        structuralKey: `k-${id}-title`,
        parentKey: `k-${id}`,
        sourceFile: 'src/components/Card.tsx',
        ownerFiles: ['src/components/Card.tsx', 'src/sections/Plans.tsx'],
        domOrder: i * 2 + 1,
        ownText: id
      });
      before.push(card, heading);
      after.push({
        ...card,
        matchedRules: [{ sheetFile: 'src/components/Card.css', ruleText: outlinedRule }],
        untracedDeclared: {
          'outline-style': { value: 'solid', rule: { sheetFile: 'src/components/Card.css', ruleText: outlinedRule } },
          'outline-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: outlinedRule } },
          'outline-color': { value: 'red', rule: { sheetFile: 'src/components/Card.css', ruleText: outlinedRule } }
        }
      }, heading);
    }

    const res = classifyBlinkCollateral({
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/components/Card.css'],
      singleComponentStylesheets: ['src/components/Card.css'],
      singleComponentSheetImporters: { 'src/components/Card.css': 'src/components/Card.tsx' },
      stylesheetRules: {
        before: { 'src/components/Card.css': [cardRule] },
        after: { 'src/components/Card.css': [outlinedRule] }
      },
      annotatedSelectors: ['[data-card-id="featured-clay"] .studio-card-title'],
      annotatedName: 'Clay & Wheel Bench',
      before,
      after
    });

    expect(res.status).toBe('not-checked');
    expect(res.sideEffects).toHaveLength(0);
    expect(res.askedFor).toHaveLength(0);
    expect(res.unattributedNotChecked.map(u => u.selector)).toEqual([
      '[data-card-id="featured-clay"]',
      '[data-card-id="featured-print"]',
      '[data-card-id="popular-desk"]',
      '[data-card-id="popular-bindery"]'
    ]);
    expect(res.unattributedNotChecked.every(u => u.untracedFile === 'src/components/Card.css')).toBe(true);
  });

  it('re-test R-6: the different-change line names one other Card in the singular', () => {
    expect(BLINK_TEXT.changedDifferentlyFromOthers(1, 'Card')).toBe('Changed differently from the other Card.');
    expect(BLINK_TEXT.changedDifferentlyFromOthers(3, 'Card')).toBe('Changed differently from the other 3 Cards.');
  });

  it("re-test R-9: an element rendered by another component file keeps its own row instead of folding into a not-checked Card", async () => {
    const cardRule = '.studio-card { padding: 12px; }';
    const cardRuleAfter = '.studio-card { padding: 20px; outline: 2px solid red; }';
    const cardBefore = el({
      liveId: 'card-1',
      name: 'Card',
      component: 'Card',
      selector: '#card-1',
      structuralKey: 'k-card-1',
      sourceFile: 'src/components/Card.tsx',
      ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Card.css'],
      domOrder: 1,
      rect: { left: 10, top: 10, width: 260, height: 140 },
      matchedRules: [{ sheetFile: 'src/components/Card.css', ruleText: cardRule }],
      declared: { 'padding-top': { value: '12px', rule: { sheetFile: 'src/components/Card.css', ruleText: cardRule } } },
      styles: { 'padding-top': '12px' }
    });
    // Written in Card.tsx: folds into the Card's row
    const headingBefore = el({
      liveId: 'card-1-h3',
      name: 'Heading',
      component: 'Card',
      selector: '#card-1 h3',
      structuralKey: 'k-card-1-h3',
      parentKey: 'k-card-1',
      sourceFile: 'src/components/Card.tsx',
      ownerFiles: ['src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Card.css'],
      domOrder: 2,
      rect: { left: 22, top: 22, width: 200, height: 24 },
      ownText: 'Clay & Wheel Bench'
    });
    // Rendered by Button.tsx (not edited): written in another file, so it never folds into the Card's row
    const btnBefore = el({
      liveId: 'card-1-btn',
      name: 'Button',
      component: 'Button',
      selector: '#card-1 .accent-button',
      structuralKey: 'k-card-1-btn',
      parentKey: 'k-card-1',
      sourceFile: 'src/components/Button.tsx',
      ownerFiles: ['src/components/Button.tsx', 'src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Button.css'],
      domOrder: 3,
      rect: { left: 22, top: 82, width: 110, height: 34 },
      ownText: 'Book a bench'
    });
    const btnSpanBefore = el({
      liveId: 'card-1-btn-span',
      name: 'Label',
      component: 'Button',
      selector: '#card-1 .accent-button span',
      structuralKey: 'k-card-1-btn-span',
      parentKey: 'k-card-1-btn',
      sourceFile: 'src/components/Button.tsx',
      ownerFiles: ['src/components/Button.tsx', 'src/components/Card.tsx', 'src/App.tsx'],
      componentStylesheets: ['src/components/Button.css'],
      domOrder: 4,
      rect: { left: 36, top: 90, width: 82, height: 18 },
      ownText: 'Book a bench'
    });

    const cardAfter: BlinkElementState = {
      ...cardBefore,
      rect: { left: 10, top: 10, width: 260, height: 156 },
      matchedRules: [{ sheetFile: 'src/components/Card.css', ruleText: cardRuleAfter }],
      declared: { 'padding-top': { value: '20px', rule: { sheetFile: 'src/components/Card.css', ruleText: cardRuleAfter } } },
      styles: { 'padding-top': '20px' },
      untracedDeclared: {
        'outline-style': { value: 'solid', rule: { sheetFile: 'src/components/Card.css', ruleText: cardRuleAfter } },
        'outline-width': { value: '2px', rule: { sheetFile: 'src/components/Card.css', ruleText: cardRuleAfter } },
        'outline-color': { value: 'red', rule: { sheetFile: 'src/components/Card.css', ruleText: cardRuleAfter } }
      }
    };

    const input = {
      supportedDevServer: true,
      hooksInstalled: true,
      editedFiles: ['src/components/Card.css'],
      singleComponentStylesheets: ['src/components/Card.css', 'src/components/Button.css'],
      singleComponentSheetImporters: {
        'src/components/Card.css': 'src/components/Card.tsx',
        'src/components/Button.css': 'src/components/Button.tsx'
      },
      stylesheetRules: {
        before: { 'src/components/Card.css': [cardRule] },
        after: { 'src/components/Card.css': [cardRuleAfter] }
      },
      before: [cardBefore, headingBefore, btnBefore, btnSpanBefore],
      after: [
        cardAfter,
        { ...headingBefore, rect: { left: 30, top: 30, width: 200, height: 24 } },
        { ...btnBefore, rect: { left: 30, top: 90, width: 110, height: 34 } },
        { ...btnSpanBefore, rect: { left: 44, top: 98, width: 82, height: 18 } }
      ]
    };

    for (const res of [classifyBlinkCollateral(input), await classifyBlinkCollateralChunked(input)]) {
      expect(res.status).toBe('not-checked');
      expect(res.sideEffects).toHaveLength(0);
      // The Card folds only its own heading
      expect(res.unattributedNotChecked.map(u => u.selector)).toEqual(['#card-1']);
      expect(res.unattributedNotChecked[0]).toMatchObject({
        untracedFile: 'src/components/Card.css',
        descendantCount: 1,
        descendantMessage: '1 element inside changed too.'
      });
      // The Button keeps its own row where its own change puts it (Asked for in a chat edit), and folds its own span
      expect(res.askedFor.map(a => a.selector)).toEqual(['#card-1 .accent-button']);
      expect(res.askedFor[0]).toMatchObject({ descendantCount: 1, descendantMessage: '1 element inside changed too.' });
    }
  });
});
