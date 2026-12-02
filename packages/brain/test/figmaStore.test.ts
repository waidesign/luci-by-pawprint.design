import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LAYOUT_VERSION } from '@luci-dev/format';
import { parseCapture } from '@luci-dev/format/capture';
import { FIGMA_ERROR_CODES, layerIdentityKey, tokenIdentityKey, type FigmaImportPayload } from '@luci-dev/format/figma';
import { DesignStore, FigmaError, FigmaStore, SpecStore } from '../src/index.js';

const FILE_KEY = 'SampleFileKey12345678901';
const temps: string[] = [];

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-figma-store-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, '.luci', 'local'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.luci', 'brain.json'), JSON.stringify({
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
    files: {}
  }, null, 2));
  return dir;
}

function makePayload(padding = 24): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
      {
        id: '30:10',
        parentId: '10:1',
        name: 'Stat Card',
        type: 'FRAME',
        layout: { mode: 'VERTICAL', gap: 8, padding: [padding, padding, padding, padding] },
        style: { radius: [12, 12, 12, 12] },
        bound: { paddingTop: ['VariableID:1:10'] }
      },
      { id: '30:11', parentId: '30:10', name: 'Stat Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
    ],
    variables: [
      {
        id: 'VariableID:1:10',
        key: 'a'.repeat(40),
        name: 'spacing/4',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: padding
      }
    ]
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('FigmaStore', () => {
  it('imports design files, persists answers on ID, holds re-import diffs, enforces reject reasons & local overrides, and makes zero network calls', () => {
    const fetchSpy = vi.fn(() => { throw new Error('Network call forbidden in FigmaStore'); });
    vi.stubGlobal('fetch', fetchSpy);

    const dir = makeProject();
    const store = new FigmaStore(dir);

    // 1. First import writes .luci/design/*.design.md, rules-meta.json, layers.json, tokens.json, snapshot
    const report = store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      projectTokens: [{ token: '--spacing-4', value: '24px' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    expect(report.isReimport).toBe(false);
    expect(report.matchedByName).toHaveLength(1);
    expect(report.writtenFiles.some(f => f.endsWith('figma-com.component.stat-card.design.md'))).toBe(true);

    const ruleText = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8');
    expect(parseCapture(ruleText).ok).toBe(true);
    expect(ruleText).toContain('padding 24px');

    const rulesMeta = new SpecStore(dir).listRulesMeta();
    expect(rulesMeta['figma-com.component.stat-card.design.md']?.origin).toBe('figma');

    // 2. Re-import holds diff in figma-pending.json and does NOT alter .luci/design/ until accepted/rejected
    const reimport = store.importFrame(makePayload(32), { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    expect(reimport.isReimport).toBe(true);
    expect(reimport.diffItems.some(i => i.property === 'padding' && i.after === '32px')).toBe(true);
    const untouchedRule = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8');
    expect(untouchedRule).toContain('padding 24px');

    // 3. Reject requires a non-empty reason and creates a labelled local override
    const compDiff = reimport.diffItems.find(i => i.group === 'components-changed' && i.property === 'padding')!;
    expect(() => store.decideDiff({ itemId: compDiff.id, action: 'reject', reason: '   ' })).toThrow(/reason is required/i);

    store.decideDiff({
      itemId: compDiff.id,
      action: 'reject',
      reason: 'Card spacing needs tighter mobile fit',
      role: 'Designer',
      at: '2026-12-01T11:05:00.000Z'
    });

    const cardKey = layerIdentityKey(FILE_KEY, makePayload(24).nodes[1]!);
    const updatedLayers = store.readLayers();
    expect(updatedLayers.layers[cardKey]?.overrides).toHaveLength(1);
    expect(updatedLayers.layers[cardKey]?.overrides[0]?.reason).toBe('Card spacing needs tighter mobile fit');

    const metaAfter = new SpecStore(dir).listRulesMeta()['figma-com.component.stat-card.design.md'];
    expect(metaAfter?.history.some(h => h.kind === 'figma-override')).toBe(true);

    // 4. Local override also works directly via applyLocalOverride (On spec req. 24)
    const ov = store.applyLocalOverride({
      ruleFile: 'figma-com.component.stat-card.design.md',
      part: 'container',
      property: 'border-radius',
      localValue: '8px',
      reason: 'Aligned to DS radius',
      role: 'Developer',
      at: '2026-12-01T11:10:00.000Z'
    });
    expect(ov.localValue).toBe('8px');
    const ruleWithOverride = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8');
    expect(ruleWithOverride).toContain('border-radius 8px');

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('does not rewrite fileKey on component:<key> entries when reusing matches on a duplicate file (Fix 12)', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const dupKey = 'ZzYyXxWwVvUuTtSsRrQqPp12';
    const remoteCompKey = 'b'.repeat(40);

    const makeRemotePayload = (fk: string): FigmaImportPayload => ({
      figma: { fileKey: fk, frameNodeId: '10:1', fileLabel: 'Design System' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:10',
          parentId: '10:1',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8 }
        },
        {
          id: '30:20',
          parentId: '10:1',
          name: 'Remote Badge',
          type: 'INSTANCE',
          component: { key: remoteCompKey, name: 'RemoteBadge', remote: true },
          codeConnect: { componentName: 'RemoteBadge', source: 'src/RemoteBadge.tsx' }
        },
        { id: '30:11', parentId: '30:10', name: 'Stat Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    });

    store.importFrame(makeRemotePayload(FILE_KEY), { codeCandidates: [], now: '2026-12-01T10:00:00.000Z' });
    const compKey = `component:${remoteCompKey}`;
    expect(store.readLayers().layers[compKey]?.fileKey).toBe(FILE_KEY);

    // Import duplicate file -> offers reuse question -> answer reuse
    const dupReport = store.importFrame(makeRemotePayload(dupKey), { codeCandidates: [], now: '2026-12-01T10:05:00.000Z' });
    const dupQ = dupReport.questions.find(q => q.kind === 'duplicate-file')!;
    expect(dupQ).toBeDefined();
    store.answerQuestion({ questionId: dupQ.id, optionId: 'reuse', role: 'Designer', at: '2026-12-01T10:06:00.000Z' });

    const layersAfter = store.readLayers();
    // component:<key> MUST preserve original fileKey
    expect(layersAfter.layers[compKey]?.fileKey).toBe(FILE_KEY);
    // File-scoped node:<dupKey>:30:10 gets dupKey
    expect(layersAfter.layers[`node:${dupKey}:30:10`]?.fileKey).toBe(dupKey);
  });

  it('allocates unique component and section file names across imports and merges figma-com.system.* files (Fix 4)', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    const frameA: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '30:100', fileLabel: 'Marketing' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:100', name: 'Hero Frame', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        {
          id: '30:101',
          parentId: '30:100',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8, padding: [16, 16, 16, 16] },
          style: { fills: [{ type: 'SOLID', color: { r: 0.067, g: 0.133, b: 0.2, a: 1 } }] }
        },
        { id: '30:102', parentId: '30:101', name: 'Heading', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } }
      ],
      variables: []
    };

    const frameB: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '40:200', fileLabel: 'Marketing' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '40:200', name: 'Hero Frame', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 32 } },
        {
          id: '40:201',
          parentId: '40:200',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 12, padding: [24, 24, 24, 24] },
          style: { fills: [{ type: 'SOLID', color: { r: 0.867, g: 0.2, b: 0.133, a: 1 } }] }
        },
        { id: '40:202', parentId: '40:201', name: 'Subtitle', type: 'TEXT', text: { fontFamily: 'Fraunces', fontSize: 22 } }
      ],
      variables: []
    };

    const repA = store.importFrame(frameA, { now: '2026-12-01T10:00:00.000Z' });
    const repB = store.importFrame(frameB, { now: '2026-12-01T10:05:00.000Z' });

    expect(repA.writtenFiles).toContain('.luci/design/figma-com.component.stat-card.design.md');
    expect(repA.writtenFiles).toContain('.luci/design/figma-com.section.hero-frame.design.md');
    expect(repB.writtenFiles).toContain('.luci/design/figma-com.component.stat-card-2.design.md');
    expect(repB.writtenFiles).toContain('.luci/design/figma-com.section.hero-frame-2.design.md');

    // Original Frame A files remain untouched
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8')).toContain('padding 16px');
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card-2.design.md'), 'utf8')).toContain('padding 24px');

    // System files merge values from both frames instead of overwriting Frame A
    const colorMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.system.color.design.md'), 'utf8');
    expect(colorMd).toContain('#112233');
    expect(colorMd).toContain('#dd3322');

    const typoMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.system.typography.design.md'), 'utf8');
    expect(typoMd).toContain('Inter');
    expect(typoMd).toContain('Fraunces');

    const spaceMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.system.spacing.design.md'), 'utf8');
    expect(spaceMd).toContain('16px');
    expect(spaceMd).toContain('24px');
    expect(spaceMd).toContain('32px');
  });

  it('decideDiff applies only decided items and creates a labelled override when rejecting a token change (Fix 1)', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    const makeTwoCardPayload = (opts: { cardPad: number; badgeGap: number; tokenVal: number }): FigmaImportPayload => ({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:10',
          parentId: '10:1',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8, padding: [opts.cardPad, opts.cardPad, opts.cardPad, opts.cardPad] },
          style: { radius: [12, 12, 12, 12] },
          bound: { paddingTop: ['VariableID:1:10'] }
        },
        { id: '30:11', parentId: '30:10', name: 'Stat Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } },
        {
          id: '30:20',
          parentId: '10:1',
          name: 'Status Pill',
          type: 'FRAME',
          layout: { mode: 'HORIZONTAL', gap: opts.badgeGap, padding: [4, 8, 4, 8] },
          bound: { paddingTop: ['VariableID:1:10'] }
        },
        { id: '30:21', parentId: '30:20', name: 'Pill Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 12 } }
      ],
      variables: [
        {
          id: 'VariableID:1:10',
          name: 'spacing/4',
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          remote: false,
          value: opts.tokenVal,
          codeSyntax: { WEB: 'var(--spacing-4)' }
        }
      ]
    });

    store.importFrame(makeTwoCardPayload({ cardPad: 24, badgeGap: 4, tokenVal: 24 }), {
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    // Re-import with TWO changed components + ONE changed token
    const reimport = store.importFrame(makeTwoCardPayload({ cardPad: 32, badgeGap: 14, tokenVal: 32 }), {
      now: '2026-12-01T11:00:00.000Z',
      role: 'Designer'
    });

    const pillGapDiff = reimport.diffItems.find(
      i => i.group === 'components-changed' && i.ruleFile === 'figma-com.component.status-pill.design.md' && i.property === 'gap'
    )!;
    expect(pillGapDiff).toBeDefined();

    // Accept ONLY Status Pill gap -> Stat Card (undecided) must remain untouched at padding 24px
    store.decideDiff({ itemId: pillGapDiff.id, action: 'accept', role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.status-pill.design.md'), 'utf8')).toContain('gap 14px');
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8')).toContain('padding 24px');

    // Reject the token change -> creates labelled override on token, layer, and rules-meta.json, and lists in next diff
    const tokDiff = reimport.diffItems.find(i => i.group === 'tokens-changed')!;
    expect(tokDiff).toBeDefined();
    store.decideDiff({
      itemId: tokDiff.id,
      action: 'reject',
      reason: 'Keep 24px grid token for dense cards',
      role: 'Designer',
      at: '2026-12-01T11:06:00.000Z'
    });

    const tokensAfter = store.readTokens();
    const tokEntry = tokensAfter.tokens[tokDiff.targetKey];
    expect(tokEntry?.value).toBe('24px');
    expect(tokEntry?.override?.localValue).toBe('24px');
    expect(tokEntry?.override?.figmaValue).toBe('32px');
    expect(tokEntry?.override?.reason).toBe('Keep 24px grid token for dense cards');

    const statCardLayer = Object.values(store.readLayers().layers).find(
      l => l.match?.rule === 'figma-com.component.stat-card.design.md'
    );
    expect(statCardLayer?.overrides.some(o => o.property === '--spacing-4' && o.localValue === '24px')).toBe(true);
    expect(store.getStatus().overridesCount).toBeGreaterThanOrEqual(2);
    expect(new SpecStore(dir).listRulesMeta()['figma-com.component.stat-card.design.md']?.history.some(h => h.kind === 'figma-override')).toBe(true);

    // Finish remaining card padding reject -> re-import again shows token override in local-overrides group
    const cardPadDiff = reimport.diffItems.find(
      i => i.group === 'components-changed' && i.ruleFile === 'figma-com.component.stat-card.design.md' && i.property === 'padding'
    )!;
    store.decideDiff({ itemId: cardPadDiff.id, action: 'reject', reason: 'Same dense card rule', role: 'Designer', at: '2026-12-01T11:07:00.000Z' });

    const thirdImport = store.importFrame(makeTwoCardPayload({ cardPad: 32, badgeGap: 14, tokenVal: 36 }), {
      now: '2026-12-01T12:00:00.000Z',
      role: 'Designer'
    });
    const tokOverrideDiffs = thirdImport.diffItems.filter(
      i => i.group === 'local-overrides' && i.id.startsWith('diff:tok-ov:')
    );
    expect(tokOverrideDiffs).toHaveLength(1);
    expect(thirdImport.diffItems.some(i => i.group === 'local-overrides' && i.property === '--spacing-4')).toBe(false);
  });

  it('importFrame is all-or-nothing on validation failure and mid-write failure ("Nothing was written")', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    // 1. Validation failure before any writes: nothing is created on disk and message says "Nothing was written"
    const brokenPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME' },
        { id: '30:10', parentId: '10:1', name: 'Bad Node', type: 'TEXT', characters: 'forbidden layer text' }
      ],
      variables: []
    };
    expect(() => store.importFrame(brokenPayload)).toThrow(/Nothing was written/);
    expect(fs.existsSync(path.join(dir, '.luci', 'design'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.luci', 'figma'))).toBe(false);
    expect(fs.existsSync(path.join(dir, '.luci', 'local', 'figma-questions.json'))).toBe(false);

    // 2. Import Frame A cleanly so existing state is present on disk
    store.importFrame(makePayload(24), {
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const layersBefore = fs.readFileSync(store.layersFile, 'utf8');
    const tokensBefore = fs.readFileSync(store.tokensFile, 'utf8');
    const rulesMetaBefore = fs.readFileSync(new SpecStore(dir).metaFile, 'utf8');
    const designFilesBefore = fs.readdirSync(path.join(dir, '.luci', 'design')).sort();
    const systemColorBefore = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.system.spacing.design.md'), 'utf8');

    // 3. Inject an I/O failure partway through writing Frame B (which also merges figma-com.system.spacing)
    const origWrite = fs.writeFileSync.bind(fs);
    let writeCount = 0;
    const writeSpy = vi.spyOn(fs, 'writeFileSync').mockImplementation((...args: Parameters<typeof fs.writeFileSync>) => {
      writeCount += 1;
      if (writeCount >= 3) {
        throw new Error('ENOSPC: simulated disk full');
      }
      return origWrite(...args);
    });

    const frameBPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '40:100', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '40:100', name: 'Pricing Frame', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 20 } },
        { id: '40:11', parentId: '40:100', name: 'Pricing Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16, padding: [20, 20, 20, 20] } },
        { id: '40:12', parentId: '40:11', name: 'Price', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } }
      ],
      variables: []
    };

    try {
      expect(() => store.importFrame(frameBPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' }))
        .toThrow(/Nothing was written/);
    } finally {
      writeSpy.mockRestore();
    }

    // Verify zero partial writes remain and Frame A files are byte-for-byte unchanged
    expect(fs.readdirSync(path.join(dir, '.luci', 'design')).sort()).toEqual(designFilesBefore);
    expect(fs.readFileSync(store.layersFile, 'utf8')).toBe(layersBefore);
    expect(fs.readFileSync(store.tokensFile, 'utf8')).toBe(tokensBefore);
    expect(fs.readFileSync(new SpecStore(dir).metaFile, 'utf8')).toBe(rulesMetaBefore);
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.system.spacing.design.md'), 'utf8')).toBe(systemColorBefore);
    expect(fs.existsSync(store.snapshotPath(FILE_KEY, '40:100'))).toBe(false);
  });

  it('Fix 5: resolves needs-match orphan choices (rematch, manual, remove-rule) without accept and never leaves the layer orphaned', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    const detachedPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:99',
          parentId: '10:1',
          name: 'Stat Card Replacement',
          detachedFrom: { type: 'local', componentId: '30:10' },
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 12, padding: [20, 20, 20, 20] }
        },
        { id: '30:100', parentId: '30:99', name: 'Stat Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    };

    // Case A: Keep as a manual rule -> never stays orphaned, converts meta to manual
    const reimportA = store.importFrame(detachedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    const orphanItemA = reimportA.diffItems.find(i => i.group === 'needs-match' && i.id.startsWith('diff:layer-orphan:'))!;
    expect(orphanItemA).toBeDefined();
    expect(store.getStatus().orphanedCount).toBe(1);

    expect(() => store.decideDiff({ itemId: orphanItemA.id, action: 'accept', role: 'Designer' }))
      .toThrow(/Needs a match/);
    expect(() => store.decideDiff({ group: 'needs-match', action: 'accept', role: 'Designer' }))
      .toThrow(/Needs a match/);

    store.decideDiff({ itemId: orphanItemA.id, action: 'manual', role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    expect(store.getStatus().orphanedCount).toBe(0);
    const manualRulePath = path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md');
    expect(fs.existsSync(manualRulePath)).toBe(true);
    const manualMd = fs.readFileSync(manualRulePath, 'utf8');
    expect(manualMd).toMatch(/^origin:\s*manual$/m);
    const parsedManual = parseCapture(manualMd);
    expect(parsedManual.ok).toBe(true);
    if (parsedManual.ok) expect(parsedManual.value.meta.origin).toBe('manual');
    expect(new SpecStore(dir).listRulesMeta()['figma-com.component.stat-card.design.md']?.origin).toBe('manual');

    // Case B: Use this one (rematch) on an orphan -> rematches cleanly & clears orphan status
    const dirB = makeProject();
    const storeB = new FigmaStore(dirB);
    storeB.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const reimportB = storeB.importFrame(detachedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    const orphanB = reimportB.diffItems.find(i => i.group === 'needs-match' && i.id.startsWith('diff:layer-orphan:'))!;
    const newTargetKey = layerIdentityKey(FILE_KEY, detachedPayload.nodes[1]!);
    storeB.decideDiff({ itemId: orphanB.id, action: 'rematch', rematchTargetKey: newTargetKey, role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    expect(storeB.getStatus().orphanedCount).toBe(0);
    const rematchedLayer = storeB.readLayers().layers[newTargetKey];
    expect(rematchedLayer?.status).toBe('matched');
    expect(rematchedLayer?.match?.how).toBe('rematched');

    // Case C: Remove the rule -> deletes .design.md and clears layer cleanly
    const dirC = makeProject();
    const storeC = new FigmaStore(dirC);
    storeC.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const reimportC = storeC.importFrame(detachedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    const orphanC = reimportC.diffItems.find(i => i.group === 'needs-match' && i.id.startsWith('diff:layer-orphan:'))!;
    storeC.decideDiff({ itemId: orphanC.id, action: 'remove-rule', role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    expect(storeC.getStatus().orphanedCount).toBe(0);
    expect(fs.existsSync(path.join(dirC, '.luci', 'design', 'figma-com.component.stat-card.design.md'))).toBe(false);
  });

  it('Fix 6: runs detectCodeComponentChanges at import/re-import and marks affected rules No rule (unmatched) until confirmed', () => {
    const dir = makeProject();
    const srcFile = path.join(dir, 'src', 'StatCard.tsx');
    fs.mkdirSync(path.dirname(srcFile), { recursive: true });
    fs.writeFileSync(srcFile, 'export function StatCard() { return null; }\n', 'utf8');

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), {
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]?.status).toBe('matched');

    // Move component file in code without changing Figma
    const movedFile = path.join(dir, 'src', 'components', 'StatCard.tsx');
    fs.mkdirSync(path.dirname(movedFile), { recursive: true });
    fs.renameSync(srcFile, movedFile);

    // Re-import triggers detectCodeComponentChanges and puts the layer in unmatched (No rule) until confirmed
    const reimport = store.importFrame(makePayload(24), { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    const movedQ = reimport.questions.find(q => q.kind === 'code-moved');
    expect(movedQ).toBeDefined();
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]?.status).toBe('unmatched');

    // Confirming restores matched status and updates the file path
    store.answerQuestion({ questionId: movedQ!.id, optionId: 'confirm', customValue: 'src/components/StatCard.tsx', role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    const afterConfirm = store.readLayers().layers[`node:${FILE_KEY}:30:10`];
    expect(afterConfirm?.status).toBe('matched');
    expect(afterConfirm?.match?.code?.file).toBe('src/components/StatCard.tsx');

    // Export rename in code + first-import of a second frame also detects code changes on existing matched layers
    fs.writeFileSync(movedFile, 'export function MetricCard() { return null; }\n', 'utf8');
    const frame2Payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '99:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [{ id: '99:1', name: 'Empty Header', type: 'FRAME' }],
      variables: []
    };
    const import2 = store.importFrame(frame2Payload, { now: '2026-12-01T12:00:00.000Z', role: 'Designer' });
    const renamedQ = import2.questions.find(q => q.kind === 'code-renamed');
    expect(renamedQ).toBeDefined();
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]?.status).toBe('unmatched');
    store.answerQuestion({ questionId: renamedQ!.id, optionId: 'confirm', role: 'Designer', at: '2026-12-01T12:05:00.000Z' });
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]?.match?.code?.component).toBe('MetricCard');
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]?.status).toBe('matched');
  });

  it('Rematch: validates target against this import and requires confirmSwap when target belongs to another layer or token (two frames)', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    const frame1: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:10',
          parentId: '10:1',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8 },
          style: { fills: [{ type: 'SOLID', color: { r: 0.145, g: 0.388, b: 0.922, a: 1 } }] },
          bound: { fills: ['VariableID:1:1'] }
        },
        { id: '30:11', parentId: '30:10', name: 'Value Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: [
        { id: 'VariableID:1:1', name: 'color/accent', collection: 'Brand', mode: 'Light', type: 'COLOR', remote: false, value: '#2563EB' }
      ]
    };

    const frame2: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '20:1', fileLabel: 'Marketing UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '20:1', name: 'Hero Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 32 } },
        {
          id: '40:10',
          parentId: '20:1',
          name: 'Hero Banner',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 16 },
          style: { fills: [{ type: 'SOLID', color: { r: 0.973, g: 0.980, b: 0.988, a: 1 } }] },
          bound: { fills: ['VariableID:2:2'] }
        },
        { id: '40:11', parentId: '40:10', name: 'Hero Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 24 } }
      ],
      variables: [
        { id: 'VariableID:2:2', name: 'color/surface', collection: 'Brand', mode: 'Light', type: 'COLOR', remote: false, value: '#F8FAFC' }
      ]
    };

    store.importFrame(frame1, {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      projectTokens: [{ token: '--color-accent', value: '#2563EB' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    store.importFrame(frame2, {
      codeCandidates: [{ name: 'HeroBanner', file: 'src/HeroBanner.tsx' }],
      projectTokens: [{ token: '--color-surface', value: '#F8FAFC' }],
      now: '2026-12-01T10:05:00.000Z',
      role: 'Designer'
    });

    // Re-import Frame 1 without 30:10 (orphaned) and without VariableID:1:1 (orphaned),
    // but including 40:10 (owned by Frame 2's HeroBanner rule) and VariableID:2:2 (owned by Frame 2's token),
    // plus leaving a bogus node 99:99 / var VariableID:99:99 absent from this import.
    const frame1Reimport: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '40:10',
          parentId: '10:1',
          name: 'Hero Banner',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 16 },
          style: { fills: [{ type: 'SOLID', color: { r: 0.973, g: 0.980, b: 0.988, a: 1 } }] },
          bound: { fills: ['VariableID:2:2'] }
        },
        { id: '40:11', parentId: '40:10', name: 'Hero Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 24 } }
      ],
      variables: [
        { id: 'VariableID:2:2', name: 'color/surface', collection: 'Brand', mode: 'Light', type: 'COLOR', remote: false, value: '#F8FAFC' }
      ]
    };
    const reimport = store.importFrame(frame1Reimport, {
      projectTokens: [{ token: '--color-surface', value: '#F8FAFC' }],
      now: '2026-12-01T11:00:00.000Z',
      role: 'Designer'
    });

    const statOrphan = reimport.diffItems.find(i => i.id.startsWith(`diff:layer-orphan:node:${FILE_KEY}:30:10`));
    const tokOrphan = reimport.diffItems.find(i => i.id.startsWith(`diff:tok-orphan:var:${FILE_KEY}:VariableID:1:1`));
    expect(statOrphan).toBeDefined();
    expect(tokOrphan).toBeDefined();

    // 1) Refuses target key not present in this import's nodes/variables
    expect(() => store.decideDiff({
      itemId: statOrphan!.id,
      action: 'rematch',
      rematchTargetKey: `node:${FILE_KEY}:99:99`,
      role: 'Designer'
    })).toThrow(/not in this import's nodes/i);

    expect(() => store.decideDiff({
      itemId: tokOrphan!.id,
      action: 'rematch',
      rematchTargetKey: `var:${FILE_KEY}:VariableID:99:99`,
      role: 'Designer'
    })).toThrow(/not in this import's variables/i);

    // 2) Refuses target key already belonging to another frame's layer or token without confirmSwap (with stable error code)
    const frame2LayerKey = layerIdentityKey(FILE_KEY, frame2.nodes[1]!);
    const frame2TokKey = tokenIdentityKey(FILE_KEY, frame2.variables[0]!);
    let layerErr: unknown;
    try {
      store.decideDiff({
        itemId: statOrphan!.id,
        action: 'rematch',
        rematchTargetKey: frame2LayerKey,
        role: 'Designer'
      });
    } catch (err) {
      layerErr = err;
    }
    expect(layerErr).toBeInstanceOf(FigmaError);
    expect((layerErr as FigmaError).code).toBe(FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED);

    let tokErr: unknown;
    try {
      store.decideDiff({
        itemId: tokOrphan!.id,
        action: 'rematch',
        rematchTargetKey: frame2TokKey,
        role: 'Designer'
      });
    } catch (err) {
      tokErr = err;
    }
    expect(tokErr).toBeInstanceOf(FigmaError);
    expect((tokErr as FigmaError).code).toBe(FIGMA_ERROR_CODES.SWAP_CONFIRM_REQUIRED);

    // Target still belongs to Hero Banner before confirmation
    expect(store.readLayers().layers[frame2LayerKey]?.label).toBe('Hero Banner');

    // 3) Succeeds when confirmSwap: true and demotes the displaced rule to manual without leaving stale keys
    store.decideDiff({
      itemId: statOrphan!.id,
      action: 'rematch',
      rematchTargetKey: frame2LayerKey,
      confirmSwap: true,
      role: 'Designer',
      at: '2026-12-01T11:05:00.000Z'
    });
    expect(store.readLayers().layers[frame2LayerKey]?.match?.rule).toBe('figma-com.component.stat-card.design.md');
    expect(store.readLayers().layers[`node:${FILE_KEY}:30:10`]).toBeUndefined();
    const displacedMeta = new SpecStore(dir).listRulesMeta()['figma-com.component.hero-banner.design.md'];
    expect(displacedMeta?.origin).toBe('manual');
    expect(displacedMeta?.originDetail).toContain('Stat Card');
    expect(displacedMeta?.history.at(-1)?.note).toContain('Stat Card');
    const displacedMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.hero-banner.design.md'), 'utf8');
    expect(displacedMd).toMatch(/^origin:\s*manual$/m);
    expect(parseCapture(displacedMd).ok).toBe(true);

    store.decideDiff({
      itemId: tokOrphan!.id,
      action: 'rematch',
      rematchTargetKey: frame2TokKey,
      confirmSwap: true,
      role: 'Designer',
      at: '2026-12-01T11:06:00.000Z'
    });
    expect(store.readTokens().tokens[frame2TokKey]?.code?.token).toBe('--color-accent');
    expect(store.readTokens().tokens[`var:${FILE_KEY}:VariableID:1:1`]).toBeUndefined();
    expect(store.getStatus().orphanedCount).toBe(0);
  });

  it('lists rejecting an unmapped token change (no CSS variable) only once on subsequent re-imports', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const makeUnmappedPayload = (pad: number): FigmaImportPayload => ({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:10',
          parentId: '10:1',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8, padding: [pad, pad, pad, pad] },
          bound: { paddingTop: ['VariableID:5:10'] }
        },
        { id: '30:11', parentId: '30:10', name: 'Stat Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } },
        {
          id: '30:20',
          parentId: '10:1',
          name: 'Summary Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8, padding: [pad, pad, pad, pad] },
          bound: { paddingTop: ['VariableID:5:10'] }
        },
        { id: '30:21', parentId: '30:20', name: 'Summary Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: [
        {
          id: 'VariableID:5:10',
          name: 'spacing/card-gap',
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          remote: false,
          value: pad
        }
      ]
    });

    store.importFrame(makeUnmappedPayload(24), {
      codeCandidates: [
        { name: 'StatCard', file: 'src/StatCard.tsx' },
        { name: 'SummaryCard', file: 'src/SummaryCard.tsx' }
      ],
      projectTokens: [],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    const firstReimport = store.importFrame(makeUnmappedPayload(32), {
      now: '2026-12-01T11:00:00.000Z',
      role: 'Designer'
    });
    const tokChange = firstReimport.diffItems.find(i => i.group === 'tokens-changed');
    expect(tokChange).toBeDefined();

    store.decideDiff({
      itemId: tokChange!.id,
      action: 'reject',
      reason: 'Keep compact spacing for unmapped token',
      role: 'Designer',
      at: '2026-12-01T11:05:00.000Z'
    });

    const secondReimport = store.importFrame(makeUnmappedPayload(32), {
      now: '2026-12-01T12:00:00.000Z',
      role: 'Designer'
    });
    const tokenOverrideLines = secondReimport.diffItems.filter(
      i => i.group === 'local-overrides' && i.title.includes('spacing/card-gap')
    );
    expect(tokenOverrideLines).toHaveLength(1);
    expect(tokenOverrideLines[0]?.id).toMatch(/^diff:tok-ov:/);
  });

  it('walks into repeated-frame containers (Metrics Grid, Metric Column) and asks the group question once on import', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const makeCard = (cardId: string, contentId: string, textId: string, parentId: string, yFill: number) => [
      {
        id: cardId,
        parentId,
        name: 'Metric Card',
        type: 'FRAME' as const,
        size: { width: 400, height: yFill < 1 ? 248 : 536, sizingH: 'FIXED' as const, sizingV: 'FIXED' as const },
        layout: { mode: 'VERTICAL' as const, gap: 16, padding: [24, 24, 24, 24] as [number, number, number, number] },
        style: { fills: [{ type: 'SOLID' as const, color: { r: yFill, g: yFill, b: 1, a: 1 } }] }
      },
      { id: contentId, parentId: cardId, name: 'Metric Content', type: 'FRAME' as const, layout: { mode: 'VERTICAL' as const, gap: 4 } },
      { id: textId, parentId: contentId, name: 'Metric Number', type: 'TEXT' as const, text: { fontFamily: 'Inter', fontSize: 32 } }
    ];

    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 48, padding: [0, 80, 0, 80] } },
        { id: '30:545', parentId: '30:544', name: 'Content Container', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 40 } },
        { id: '30:550', parentId: '30:545', name: 'Intro Content', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12 } },
        { id: '30:551', parentId: '30:550', name: 'Heading', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 36 } },
        { id: '30:560', parentId: '30:545', name: 'Metrics Grid', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 40, primaryAlign: 'CENTER' } },
        ...makeCard('30:601', '30:701', '30:801', '30:560', 1),
        { id: '30:570', parentId: '30:560', name: 'Metric Column', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 40 } },
        ...makeCard('30:602', '30:702', '30:802', '30:570', 0.93),
        ...makeCard('30:603', '30:703', '30:803', '30:570', 1),
        ...makeCard('30:604', '30:704', '30:804', '30:560', 1)
      ],
      variables: []
    };

    const report = store.importFrame(payload, {
      codeCandidates: [{ name: 'MetricCard', file: 'src/MetricCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    const groupQuestions = report.questions.filter(q => q.kind === 'group-frames');
    expect(groupQuestions).toHaveLength(1);
    expect(groupQuestions[0]?.prompt).toContain('4 frames called "Metric Card"');

    // Seed a verdict referencing metric-card-2 to verify SpecStore.removeRule clears verdicts too
    const specStore = new SpecStore(dir);
    specStore.saveVerdicts({
      components: [
        {
          id: '.card-2::/',
          name: 'Metric Card 2',
          selector: '.card-2',
          page: 'http://127.0.0.1:3000/',
          ruleFile: '.luci/design/figma-com.component.metric-card-2.design.md',
          state: 'drift',
          checkedAt: '2026-12-01T10:00:00.000Z',
          widthsChecked: [375, 1440],
          matches: 2,
          differences: [],
          fixRounds: 0,
          needsHuman: false
        }
      ]
    });

    // Confirming one-component binds all 4 member layers to the group rule and deletes metric-card-2/3/4
    store.answerQuestion({ questionId: groupQuestions[0]!.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const designFiles = fs.readdirSync(path.join(dir, '.luci', 'design'));
    const metricCardRules = designFiles.filter(f => f.startsWith('figma-com.component.metric-card'));
    expect(metricCardRules).toEqual(['figma-com.component.metric-card.design.md']);

    const meta = specStore.listRulesMeta();
    expect(meta['figma-com.component.metric-card.design.md']).toBeDefined();
    expect(meta['figma-com.component.metric-card-2.design.md']).toBeUndefined();
    expect(meta['figma-com.component.metric-card-3.design.md']).toBeUndefined();
    expect(meta['figma-com.component.metric-card-4.design.md']).toBeUndefined();
    // Unchanged component rule (intro-content) must not accumulate spurious 'updated' history entries
    const introHistory = meta['figma-com.component.intro-content.design.md']?.history ?? [];
    expect(introHistory.map(h => h.kind)).toEqual(['created']);
    expect(specStore.readState().components).toEqual([]);

    const layers = store.readLayers().layers;
    const memberKeys = ['30:601', '30:602', '30:603', '30:604'].map(id => `node:${FILE_KEY}:${id}`);
    for (const k of memberKeys) {
      expect(layers[k]?.group).toBe('metric-card');
      expect(layers[k]?.match?.rule).toBe('figma-com.component.metric-card.design.md');
      expect(layers[k]?.match?.code?.component).toBe('MetricCard');
    }
    expect(store.listMatchedRules().filter(r => r.ruleFile.startsWith('figma-com.component.metric-card'))).toHaveLength(1);

    const sectionMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.section.metrics-section.design.md'), 'utf8');
    expect(sectionMd).toContain('  - metrics-grid — div (flex):');
    expect(sectionMd).toContain('    - metric-column — div (flex):');
  });

  it('layerSizes() reads distinct sizes for questions, groups, and matched layers and returns empty when snapshot is missing', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    expect(store.layerSizes()).toEqual({});

    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Section', type: 'FRAME', size: { width: 1280, height: 800, sizingH: 'FIXED', sizingV: 'FIXED' } },
        { id: '30:601', parentId: '30:544', name: 'Metric Card', type: 'FRAME', size: { width: 400, height: 536, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '30:701', parentId: '30:601', name: 'Val', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } },
        { id: '30:602', parentId: '30:544', name: 'Metric Card', type: 'FRAME', size: { width: 400, height: 248, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '30:702', parentId: '30:602', name: 'Val', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } },
        { id: '30:603', parentId: '30:544', name: 'Hero Banner', type: 'FRAME', size: { width: 1200, height: 420, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '30:703', parentId: '30:603', name: 'Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 24 } }
      ],
      variables: []
    };
    const report = store.importFrame(payload, {
      codeCandidates: [{ name: 'MetricCard', file: 'src/MetricCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const groupQ = report.questions.find(q => q.kind === 'group-frames')!;
    store.answerQuestion({ questionId: groupQ.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });

    const sizes = store.layerSizes();
    expect(sizes[`node:${FILE_KEY}:30:601`]).toEqual({
      label: 'Metric Card',
      sizes: [{ width: 400, height: 536 }, { width: 400, height: 248 }]
    });
    expect(sizes[`node:${FILE_KEY}:30:603`]).toEqual({
      label: 'Hero Banner',
      sizes: [{ width: 1200, height: 420 }]
    });

    // Missing snapshot safely returns {}
    fs.unlinkSync(path.join(dir, '.luci', 'figma', 'imports', `${FILE_KEY}-30-544.json`));
    expect(store.layerSizes()).toEqual({});
  });

  it('never saves a CSS selector as code.component when answering Point at it or changing match', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const report = store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '30:1', fileLabel: 'Metrics UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:1', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24 } },
        { id: '30:5', parentId: '30:1', name: 'Intro Content', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12 } },
        { id: '30:6', parentId: '30:5', name: 'Heading', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } }
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const q = report.questions.find(x => x.kind === 'layer-match')!;
    store.answerQuestion({
      questionId: q.id,
      optionId: 'point',
      selector: '.metrics-section__intro',
      customValue: '.metrics-section__intro',
      role: 'Designer',
      at: '2026-12-01T10:05:00.000Z'
    });
    let entry = store.readLayers().layers[`node:${FILE_KEY}:30:5`];
    expect(entry?.match?.code?.selector).toBe('.metrics-section__intro');
    expect(entry?.match?.code?.component).toBeUndefined();

    // Changing match to another CSS selector also leaves code.component undefined
    store.changeLayerMatch({
      layerKey: `node:${FILE_KEY}:30:5`,
      selector: 'section > div > div:nth-of-type(1)',
      role: 'Designer',
      at: '2026-12-01T10:06:00.000Z'
    });
    entry = store.readLayers().layers[`node:${FILE_KEY}:30:5`];
    expect(entry?.match?.code?.selector).toBe('section > div > div:nth-of-type(1)');
    expect(entry?.match?.code?.component).toBeUndefined();
  });

  it('Item 1: restores orphaned layer and token state/answers when the same ID returns in Figma and finalizes only when 0 pending remain', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);

    const basePayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        {
          id: '30:10',
          parentId: '10:1',
          name: 'Stat Card',
          type: 'FRAME',
          layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] },
          bound: { paddingTop: ['VariableID:1:10'] }
        },
        { id: '30:11', parentId: '30:10', name: 'Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } }
      ],
      variables: [
        {
          id: 'VariableID:1:10',
          key: '1'.repeat(40),
          name: 'spacing/4',
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          remote: false,
          value: 24,
          codeSyntax: { WEB: 'var(--spacing-4)' }
        }
      ]
    };

    // 1. Initial import matches Stat Card and maps spacing/4
    store.importFrame(basePayload, {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const cardKey = `node:${FILE_KEY}:30:10`;
    const tokKey = `var:${FILE_KEY}:VariableID:1:10`;
    expect(store.readLayers().layers[cardKey]?.status).toBe('matched');
    expect(store.readTokens().tokens[tokKey]?.status).toBe('mapped');

    // 2. Delete Stat Card (and its bound variable) in Figma -> re-import marks both orphaned
    const deletedPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [{ id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } }],
      variables: []
    };
    const delReimport = store.importFrame(deletedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    expect(delReimport.diffItems.some(i => i.group === 'needs-match')).toBe(true);
    expect(store.readLayers().layers[cardKey]?.status).toBe('orphaned');
    expect(store.readLayers().layers[cardKey]?.preOrphanStatus).toBe('matched');
    expect(store.readTokens().tokens[tokKey]?.status).toBe('orphaned');
    expect(store.readTokens().tokens[tokKey]?.preOrphanStatus).toBe('mapped');
    expect(store.readPendingDiff()).not.toBeNull();

    // 3a. Undo delete in Figma PLUS a pending component change -> restores state/answers, keeps pending item un-accepted
    const restoredWithChange = structuredClone(basePayload);
    restoredWithChange.nodes[1]!.layout!.padding = [32, 32, 32, 32];
    const reimportWithChange = store.importFrame(restoredWithChange, { now: '2026-12-01T11:30:00.000Z', role: 'Designer' });
    expect(reimportWithChange.diffItems.some(i => i.group === 'back-in-figma' && i.title === 'Back in Figma: Stat Card (same Figma ID)' && i.decision === 'accepted')).toBe(true);
    expect(reimportWithChange.diffItems.some(i => i.group === 'back-in-figma' && i.title === 'Back in Figma: spacing/4 (same Figma ID)' && i.decision === 'accepted')).toBe(true);
    expect(reimportWithChange.diffItems.some(i => i.group === 'components-changed' && i.decision === 'pending')).toBe(true);
    expect(store.readLayers().layers[cardKey]?.status).toBe('matched');
    expect(store.readLayers().layers[cardKey]?.match?.code?.component).toBe('StatCard');
    expect(store.readTokens().tokens[tokKey]?.status).toBe('mapped');
    expect(store.readTokens().tokens[tokKey]?.code?.token).toBe('--spacing-4');
    // Still has pending diff because components-changed is pending
    expect(store.readPendingDiff()?.items.some(i => i.decision === 'pending')).toBe(true);

    // 3b. Re-orphan and restore cleanly with 0 pending changes -> finalizes snapshot, keeps Back in Figma visible until next import
    store.importFrame(deletedPayload, { now: '2026-12-01T12:00:00.000Z', role: 'Designer' });
    expect(store.readLayers().layers[cardKey]?.status).toBe('orphaned');
    const cleanRestore = store.importFrame(basePayload, { now: '2026-12-01T12:30:00.000Z', role: 'Designer' });
    expect(cleanRestore.questionsCount).toBe(0);
    expect(cleanRestore.diffItems.some(i => i.group === 'back-in-figma' && i.title === 'Back in Figma: Stat Card (same Figma ID)' && i.decision === 'accepted')).toBe(true);
    expect(store.getStatus().orphanedCount).toBe(0);
    expect(store.getStatus().pendingDiffCount).toBe(0);
    expect(store.readLayers().layers[cardKey]?.status).toBe('matched');
    expect(store.readLayers().layers[cardKey]?.preOrphanStatus).toBeUndefined();
    expect(store.readPendingDiff()?.items.some(i => i.group === 'back-in-figma' && i.decision === 'accepted')).toBe(true);

    // Subsequent clean import with no diff clears figma-pending.json
    store.importFrame(basePayload, { now: '2026-12-01T12:35:00.000Z', role: 'Designer' });
    expect(store.readPendingDiff()).toBeNull();
  });

  it('Item 5: archives removed rule binding with group membership, restores on Undo or re-import Restore, and remembers Keep removed until changed', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const designStore = new DesignStore(dir);
    const specStore = new SpecStore(dir);

    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        { id: '30:10', parentId: '10:1', name: 'Stat Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] } },
        { id: '30:11', parentId: '30:10', name: 'Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } },
        { id: '30:20', parentId: '10:1', name: 'Stat Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12, padding: [24, 24, 24, 24] } },
        { id: '30:21', parentId: '30:20', name: 'Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    };

    const first = store.importFrame(payload, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    expect(first.questionsCount).toBeGreaterThan(0);

    // Group both Stat Cards as one component
    const qGroup = store.readQuestions().questions.find(q => q.kind === 'group-frames');
    expect(qGroup).toBeDefined();
    store.answerQuestion({ questionId: qGroup!.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const qLayer = store.readQuestions().questions.find(q => q.kind === 'layer-match');
    expect(qLayer).toBeDefined();
    store.answerQuestion({ questionId: qLayer!.id, optionId: 'point', selector: '.stat-card', component: 'StatCard', role: 'Designer', at: '2026-12-01T10:06:00.000Z' });

    const layersBefore = store.readLayers();
    const ruleFile = Object.values(layersBefore.layers).find(l => l.group)?.match?.rule;
    expect(ruleFile).toBeTruthy();
    const markdownBefore = designStore.read(ruleFile!);
    const metaBefore = specStore.readRulesMetaFile().rules[ruleFile!];
    expect(markdownBefore).toBeTruthy();
    expect(metaBefore).toBeDefined();

    // Seed On spec verdict and remove with keepAsNoRule
    specStore.saveVerdicts({
      components: [{
        id: 'comp-stat',
        name: 'StatCard',
        selector: '.stat-card',
        page: '/',
        ruleFile: `.luci/design/${ruleFile!}`,
        state: 'on-spec',
        checkedAt: '2026-12-01T10:07:00.000Z',
        widthsChecked: [1440],
        matches: 4,
        differences: [],
        fixRounds: 0,
        needsHuman: false
      }]
    });

    const removedLayers = store.removeRuleBinding(ruleFile!);
    const rmSpec = specStore.removeRule(ruleFile!, { keepAsNoRule: true });
    expect(Object.keys(removedLayers)).toHaveLength(2);
    expect(Object.values(removedLayers).every(l => Boolean(l.group))).toBe(true);
    expect(designStore.read(ruleFile!)).toBeNull();
    expect(rmSpec.state.components).toHaveLength(1);
    expect(rmSpec.state.components[0]?.state).toBe('no-rule');
    expect(rmSpec.state.components[0]?.hadRule).toBe(true);

    // Undo restores rule file, meta, and group membership
    specStore.restoreRule({ fileName: ruleFile!, markdown: markdownBefore!, meta: metaBefore });
    store.restoreRuleBinding(ruleFile!, removedLayers);
    expect(designStore.read(ruleFile!)).toBe(markdownBefore);
    expect(Object.values(store.readLayers().layers).filter(l => l.match?.rule === ruleFile && Boolean(l.group))).toHaveLength(2);

    // Remove again -> re-import offers Removed in Luci -> Keep removed -> stays quiet -> layer change -> offers again -> Restore brings back rule + group
    store.removeRuleBinding(ruleFile!);
    specStore.removeRule(ruleFile!, { keepAsNoRule: true });
    const reimportOffer = store.importFrame(payload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
    const offerItem = reimportOffer.diffItems.find(i => i.group === 'removed-in-luci');
    expect(offerItem).toBeDefined();
    expect(offerItem?.title).toBe('Removed in Luci: Stat Card');
    expect(offerItem?.detail).toBe('Restore it from Figma?');

    store.decideDiff({ itemId: offerItem!.id, action: 'keep-removed', role: 'Designer', at: '2026-12-01T11:05:00.000Z' });
    expect(store.readPendingDiff()).toBeNull();
    expect(designStore.read(ruleFile!)).toBeNull();

    // Re-import unchanged frame -> no changes offered
    const quietReimport = store.importFrame(payload, { now: '2026-12-01T11:10:00.000Z', role: 'Designer' });
    expect(quietReimport.diffItems.some(i => i.group === 'removed-in-luci')).toBe(false);

    // Change one of the grouped layers in Figma -> re-import offers Restore again
    const changedPayload = structuredClone(payload);
    changedPayload.nodes[1]!.layout!.padding = [32, 32, 32, 32];
    const changedOffer = store.importFrame(changedPayload, { now: '2026-12-01T11:20:00.000Z', role: 'Designer' });
    const offerAgain = changedOffer.diffItems.find(i => i.group === 'removed-in-luci');
    expect(offerAgain).toBeDefined();

    // Restore brings back rule file, answers, group membership, and preserves earlier rules-meta history + adds "restored"
    store.decideDiff({ itemId: offerAgain!.id, action: 'restore-removed', role: 'Designer', at: '2026-12-01T11:25:00.000Z' });
    expect(designStore.read(ruleFile!)).not.toBeNull();
    const restoredGrouped = Object.values(store.readLayers().layers).filter(l => l.match?.rule === ruleFile && Boolean(l.group));
    expect(restoredGrouped).toHaveLength(2);
    expect(restoredGrouped.every(l => l.match?.code?.component === 'StatCard')).toBe(true);
    expect(store.readLayers().removed).toBeUndefined();
    const metaAfter = specStore.readRulesMetaFile().rules[ruleFile!];
    expect(metaAfter).toBeDefined();
    expect(metaAfter?.history.slice(0, metaBefore!.history.length)).toEqual(metaBefore!.history);
    expect(metaAfter?.history.at(-1)).toMatchObject({
      kind: 'restored',
      origin: 'figma',
      role: 'Designer',
      at: '2026-12-01T11:25:00.000Z',
      note: 'Restored from Figma re-import'
    });
  });

  it('does not rewrite unchanged rule files or add updated history when import and question answer span UTC midnight', () => {
    const dir = makeProject();
    const store = new FigmaStore(dir);
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 32 } },
        { id: '30:550', parentId: '30:544', name: 'Intro Content', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12 } },
        { id: '30:551', parentId: '30:550', name: 'Heading', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 36 } },
        { id: '30:601', parentId: '30:544', name: 'Metric Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16, padding: [24, 24, 24, 24] } },
        { id: '30:701', parentId: '30:601', name: 'Metric Number', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } },
        { id: '30:602', parentId: '30:544', name: 'Metric Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 20, padding: [24, 24, 24, 24] } },
        { id: '30:702', parentId: '30:602', name: 'Metric Number', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } }
      ],
      variables: []
    };

    const report = store.importFrame(payload, {
      codeCandidates: [{ name: 'MetricCard', file: 'src/MetricCard.tsx' }],
      now: '2026-12-01T23:55:00.000Z',
      role: 'Designer'
    });

    const introPath = path.join(dir, '.luci', 'design', 'figma-com.component.intro-content.design.md');
    const typoPath = path.join(dir, '.luci', 'design', 'figma-com.system.typography.design.md');
    const introBefore = fs.readFileSync(introPath, 'utf8');
    const typoBefore = fs.readFileSync(typoPath, 'utf8');
    expect(introBefore).toContain('captured: 2026-12-01');
    expect(typoBefore).toContain('captured: 2026-12-01');

    const groupQ = report.questions.find(q => q.kind === 'group-frames')!;
    expect(groupQ).toBeDefined();

    // Answer on the next UTC day
    store.answerQuestion({
      questionId: groupQ.id,
      optionId: 'one-component',
      role: 'Designer',
      at: '2026-12-02T00:05:00.000Z'
    });

    expect(fs.readFileSync(introPath, 'utf8')).toBe(introBefore);
    expect(fs.readFileSync(typoPath, 'utf8')).toBe(typoBefore);

    const meta = new SpecStore(dir).listRulesMeta();
    expect(meta['figma-com.component.intro-content.design.md']?.history.map(h => h.kind)).toEqual(['created']);
    expect(meta['figma-com.system.typography.design.md']?.history.map(h => h.kind)).toEqual(['created']);
    // The grouped rule itself actually changed (gained variants), so it gets updated on the new day
    expect(meta['figma-com.component.metric-card.design.md']?.history.map(h => h.kind)).toEqual(['created', 'updated']);
    const cardMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.metric-card.design.md'), 'utf8');
    expect(cardMd).toContain('captured: 2026-12-02');
  });
});
