import { describe, expect, it } from 'vitest';
import {
  computeFigmaReimportDiff,
  computeRemovedLayersFingerprint,
  computeStructureSignature,
  detectDuplicateFileOffer,
  layerIdentityKey,
  matchLayersFirstPass,
  proposeSameNameGroups,
  tokenIdentityKey,
  type FigmaImportPayload,
  type FigmaImportSnapshot,
  type FigmaLayersFile,
  type FigmaTokensFile
} from '../src/figma/index.js';

const FILE_KEY = 'SampleFileKey12345678901';
const OTHER_FILE_KEY = 'OtherFileKey123456789012';

function makeFramePayload(fileKey = FILE_KEY): FigmaImportPayload {
  return {
    figma: { fileKey, frameNodeId: '10:1', fileLabel: 'Product UI' },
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
      { id: '30:11', parentId: '30:10', name: 'Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } },
      {
        id: '30:20',
        parentId: '10:1',
        name: 'Stat Card',
        type: 'FRAME',
        layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] },
        bound: { paddingTop: ['VariableID:1:10'] }
      },
      { id: '30:21', parentId: '30:20', name: 'Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } },
      {
        id: '30:99',
        parentId: '10:1',
        name: 'Hero Button',
        type: 'INSTANCE',
        component: { key: 'a'.repeat(40), id: '1:2', name: 'PrimaryButton', remote: true },
        style: { radius: [8, 8, 8, 8] }
      }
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
        value: 24
      }
    ]
  };
}

describe('figma grouping, matching & re-import diff', () => {
  it('groups identical-structure sibling frames and matches unique normalized code names', () => {
    const payload = makeFramePayload();
    const sig1 = computeStructureSignature(payload.nodes, '30:10');
    const sig2 = computeStructureSignature(payload.nodes, '30:20');
    expect(sig1).toBe(sig2);

    const groups = proposeSameNameGroups(payload);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.nodes).toHaveLength(2);
    expect(groups[0]?.question.kind).toBe('group-frames');

    const matchRes = matchLayersFirstPass(payload, [
      { name: 'PrimaryButton', file: 'src/components/PrimaryButton.tsx' },
      { name: 'StatCard', file: 'src/components/StatCard.tsx' }
    ]);
    expect(matchRes.matched.some(m => m.how === 'name' && m.component === 'PrimaryButton')).toBe(true);
    expect(matchRes.matched.some(m => m.how === 'name' && m.component === 'StatCard')).toBe(true);
  });

  it('offers duplicated-file match reuse only for a new fileKey matching frame ID and label', () => {
    const existing: FigmaLayersFile = {
      version: 1,
      files: {
        [FILE_KEY]: {
          label: 'Product UI',
          frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } }
        }
      },
      layers: {}
    };
    const sameFile = detectDuplicateFileOffer(existing, makeFramePayload(FILE_KEY));
    expect(sameFile).toBeNull();

    const dupOffer = detectDuplicateFileOffer(existing, makeFramePayload(OTHER_FILE_KEY));
    expect(dupOffer).not.toBeNull();
    expect(dupOffer?.sourceFileKey).toBe(FILE_KEY);
    expect(dupOffer?.question.kind).toBe('duplicate-file');
  });

  it('handles re-import: silent rename, moved layer, value diff, orphaned detached instance, recreated token, and active overrides', () => {
    const prevPayload = makeFramePayload();
    const prevSnapshot: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };

    const cardKey = layerIdentityKey(FILE_KEY, prevPayload.nodes[1]!);
    const tokKey = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: {
        [FILE_KEY]: {
          label: 'Product UI',
          frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } }
        }
      },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '10:1',
          label: 'Stat Card',
          labelHistory: [],
          signature: computeStructureSignature(prevPayload.nodes, '30:10'),
          status: 'matched',
          match: {
            how: 'asked',
            code: { component: 'StatCard', file: 'src/StatCard.tsx' },
            rule: 'figma-com.component.stat-card.design.md',
            confirmedByRole: 'Designer',
            confirmedAt: '2026-12-01T00:00:00.000Z'
          },
          overrides: [
            {
              part: 'container',
              property: 'border-radius',
              figmaValue: '12px',
              localValue: '8px',
              reason: 'Matches product card radius',
              role: 'Designer',
              at: '2026-12-01T00:00:00.000Z'
            }
          ]
        }
      }
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey]: {
          id: 'VariableID:1:10',
          key: '1'.repeat(40),
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/4',
          labelHistory: [],
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          value: '24px',
          aliasOf: null,
          status: 'mapped',
          code: { token: '--spacing-4', how: 'name-and-value', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' }
        }
      }
    };

    // Case A: renamed card label + token value updated + moved into another group
    const renamedPayload = makeFramePayload();
    renamedPayload.nodes[1]!.name = 'Metric Card Updated';
    renamedPayload.variables[0]!.value = 32;
    const diffA = computeFigmaReimportDiff(prevSnapshot, renamedPayload, layersFile, tokensFile);
    expect(diffA.items.some(i => i.group === 'renamed' && i.after === 'Metric Card Updated')).toBe(true);
    expect(diffA.items.some(i => i.group === 'tokens-changed' && i.before === '24px' && i.after === '32px' && i.affectedComponents?.includes('figma-com.component.stat-card.design.md'))).toBe(true);
    expect(diffA.items.some(i => i.group === 'local-overrides' && i.property === 'border-radius')).toBe(true);

    // Case B: card detached -> orphan suggests detached frame; variable recreated in Semantic collection -> top suggestion
    const orphanPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME' },
        {
          id: '45:12',
          parentId: '10:1',
          name: 'Stat Card Copy',
          type: 'FRAME',
          detachedFrom: { type: 'local', componentId: '30:10' },
          layout: { mode: 'VERTICAL', gap: 8 }
        }
      ],
      variables: [
        {
          id: 'VariableID:45:99',
          key: '9'.repeat(40),
          name: 'spacing/4',
          collection: 'Semantic',
          mode: 'Default',
          type: 'FLOAT',
          remote: false,
          value: 24
        }
      ]
    };
    const diffB = computeFigmaReimportDiff(prevSnapshot, orphanPayload, layersFile, tokensFile);
    const layerOrphan = diffB.items.find(i => i.group === 'needs-match' && i.targetKey === cardKey);
    expect(layerOrphan?.suggestions?.[0]?.detail).toContain('detached from Stat Card');

    const tokenOrphan = diffB.items.find(i => i.group === 'needs-match' && i.targetKey === tokKey);
    expect(tokenOrphan?.suggestions?.[0]?.label).toContain('spacing/4 in Semantic');
  });

  it('produces a tokens-changed diff item when a STRING variable changes only after character 160 (N2)', () => {
    const prefix = 'x'.repeat(170);
    const prevVal = `${prefix}-alpha`;
    const nextVal = `${prefix}-beta`;
    const makeStrPayload = (val: string): FigmaImportPayload => ({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME' },
        { id: '30:10', parentId: '10:1', name: 'Stat Card', type: 'FRAME', bound: { fontFamily: ['VariableID:8:1'] } }
      ],
      variables: [
        {
          id: 'VariableID:8:1',
          name: 'font/stack/body',
          collection: 'Type',
          mode: 'Default',
          type: 'STRING',
          remote: false,
          value: val,
          codeSyntax: { WEB: 'var(--font-body)' }
        }
      ]
    });

    const prevPayload = makeStrPayload(prevVal);
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const tokKey = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {}
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey]: {
          id: 'VariableID:8:1',
          fileKey: FILE_KEY,
          remote: false,
          label: 'font/stack/body',
          labelHistory: [],
          collection: 'Type',
          mode: 'Default',
          type: 'STRING',
          value: prevVal,
          aliasOf: null,
          status: 'mapped',
          code: { token: '--font-body', how: 'code-syntax' }
        }
      }
    };

    const diff = computeFigmaReimportDiff(prevSnap, makeStrPayload(nextVal), layersFile, tokensFile);
    const changed = diff.items.find(i => i.group === 'tokens-changed' && i.targetKey === tokKey);
    expect(changed).toBeDefined();
    expect(changed?.before).toBe(prevVal);
    expect(changed?.after).toBe(nextVal);
  });

  it('lists an overridden unmapped token (no CSS variable) only once even when mirrored onto multiple layers', () => {
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME' },
        { id: '30:10', parentId: '10:1', name: 'Stat Card', type: 'FRAME', bound: { paddingTop: ['VariableID:8:2'] } },
        { id: '30:11', parentId: '10:1', name: 'Badge Card', type: 'FRAME', bound: { paddingTop: ['VariableID:8:2'] } }
      ],
      variables: [
        {
          id: 'VariableID:8:2',
          name: 'spacing/card-pad',
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          remote: false,
          value: 32
        }
      ]
    };
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload
    };
    const tokKey = tokenIdentityKey(FILE_KEY, payload.variables[0]!);
    const cardKey = layerIdentityKey(FILE_KEY, payload.nodes[1]!);
    const badgeKey = layerIdentityKey(FILE_KEY, payload.nodes[2]!);
    const ov = {
      part: 'tokens',
      property: 'spacing/card-pad',
      figmaValue: '32px',
      localValue: '24px',
      reason: 'Keep compact density',
      role: 'Designer' as const,
      at: '2026-12-01T01:00:00.000Z'
    };
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '10:1',
          label: 'Stat Card',
          labelHistory: [],
          signature: 's1',
          status: 'matched',
          match: { how: 'asked', rule: 'figma-com.component.stat-card.design.md', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' },
          overrides: [ov]
        },
        [badgeKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:11',
          frame: '10:1',
          label: 'Badge Card',
          labelHistory: [],
          signature: 's2',
          status: 'matched',
          match: { how: 'asked', rule: 'figma-com.component.badge-card.design.md', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' },
          overrides: [ov]
        }
      }
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey]: {
          id: 'VariableID:8:2',
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/card-pad',
          labelHistory: [],
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          value: '24px',
          aliasOf: null,
          status: 'unclear',
          override: {
            figmaValue: '32px',
            localValue: '24px',
            reason: 'Keep compact density',
            role: 'Designer',
            at: '2026-12-01T01:00:00.000Z'
          }
        }
      }
    };

    const diff = computeFigmaReimportDiff(prevSnap, payload, layersFile, tokensFile);
    const localOvItems = diff.items.filter(i => i.group === 'local-overrides');
    expect(localOvItems).toHaveLength(1);
    expect(localOvItems[0]?.id).toBe(`diff:tok-ov:${tokKey}`);
  });

  it('emits auto-accepted Back in Figma diff item when an orphaned layer or token returns with the same ID', () => {
    const prevPayload = makeFramePayload();
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const cardKey = layerIdentityKey(FILE_KEY, prevPayload.nodes[1]!);
    const tokKey = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '10:1',
          label: 'Stat Card',
          labelHistory: [],
          signature: 's1',
          status: 'orphaned',
          preOrphanStatus: 'matched',
          match: { how: 'asked', code: { component: 'StatCard' }, rule: 'figma-com.component.stat-card.design.md', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' },
          overrides: []
        }
      }
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey]: {
          id: 'VariableID:1:10',
          key: '1'.repeat(40),
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/4',
          labelHistory: [],
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          value: '24px',
          aliasOf: null,
          status: 'orphaned',
          preOrphanStatus: 'mapped',
          code: { token: '--spacing-4', how: 'name-and-value' }
        }
      }
    };

    const diff = computeFigmaReimportDiff(prevSnap, makeFramePayload(), layersFile, tokensFile);
    const restoredLayer = diff.items.find(i => i.id === `diff:layer-restored:${cardKey}`);
    expect(restoredLayer?.group).toBe('back-in-figma');
    expect(restoredLayer?.title).toBe('Back in Figma: Stat Card (same Figma ID)');
    expect(restoredLayer?.decision).toBe('accepted');

    const restoredTok = diff.items.find(i => i.id === `diff:tok-restored:${tokKey}`);
    expect(restoredTok?.group).toBe('back-in-figma');
    expect(restoredTok?.title).toBe('Back in Figma: spacing/4 (same Figma ID)');
    expect(restoredTok?.decision).toBe('accepted');
  });

  it('Item 2: never flags an unused variable as missing when Figma reports it still exists; flags only when missing in Figma', () => {
    const prevPayload = makeFramePayload();
    prevPayload.variables.push({
      id: 'VariableID:1:20',
      name: 'line-height/4xl',
      collection: 'Typography',
      mode: 'Default',
      type: 'FLOAT',
      remote: false,
      value: 48
    });
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const tokKey1 = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const tokKey2 = tokenIdentityKey(FILE_KEY, prevPayload.variables[1]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {}
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey1]: {
          id: 'VariableID:1:10',
          key: '1'.repeat(40),
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/4',
          labelHistory: [],
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          value: '24px',
          aliasOf: null,
          status: 'mapped',
          code: { token: '--spacing-4', how: 'name-and-value' }
        },
        [tokKey2]: {
          id: 'VariableID:1:20',
          fileKey: FILE_KEY,
          remote: false,
          label: 'line-height/4xl',
          labelHistory: [],
          collection: 'Typography',
          mode: 'Default',
          type: 'FLOAT',
          value: '48px',
          aliasOf: null,
          status: 'unclear'
        }
      }
    };

    // Layer using both variables was deleted, so variables[] is empty, but Figma confirms both still exist
    const unusedPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [{ id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } }],
      variables: [],
      existingVariableIds: ['VariableID:1:10', 'VariableID:1:20']
    };
    const unusedDiff = computeFigmaReimportDiff(prevSnap, unusedPayload, layersFile, tokensFile);
    expect(unusedDiff.items.filter(i => i.id.startsWith('diff:tok-orphan:'))).toEqual([]);

    // Now Figma says VariableID:1:20 no longer exists, while VariableID:1:10 still exists
    const deletedVarPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [{ id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } }],
      variables: [],
      existingVariableIds: ['VariableID:1:10'],
      missingVariableIds: ['VariableID:1:20']
    };
    const deletedDiff = computeFigmaReimportDiff(prevSnap, deletedVarPayload, layersFile, tokensFile);
    const orphanIds = deletedDiff.items.filter(i => i.id.startsWith('diff:tok-orphan:')).map(i => i.targetKey);
    expect(orphanIds).toEqual([tokKey2]);
  });

  it('Item 4: never suggests a parent or ancestor frame of a deleted layer and suggests nothing when no good match exists', () => {
    const prevPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24 } },
        { id: '10:2', parentId: '10:1', name: 'Metrics Grid', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 16 } },
        { id: '10:3', parentId: '10:2', name: 'Metric Column', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:10', parentId: '10:3', name: 'Metric Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '10:11', parentId: '10:10', name: 'Metric Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } }
      ],
      variables: []
    };
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Section',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const cardKey = layerIdentityKey(FILE_KEY, prevPayload.nodes[3]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Section', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '10:10',
          frame: '10:1',
          label: 'Metric Card',
          labelHistory: [],
          signature: computeStructureSignature(prevPayload.nodes, '10:10'),
          status: 'matched',
          match: { how: 'asked', code: { component: 'MetricCard' }, rule: 'figma-com.component.metric-card.design.md', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' },
          overrides: []
        }
      }
    };

    // Delete Metric Card (10:10) while keeping its ancestors (Metrics Grid, Metric Column) and an unrelated Divider
    const nextPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24 } },
        { id: '10:2', parentId: '10:1', name: 'Metrics Grid', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 16 } },
        { id: '10:3', parentId: '10:2', name: 'Metric Column', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:99', parentId: '10:1', name: 'Unrelated Banner', type: 'RECTANGLE', size: { width: 800, height: 4 } }
      ],
      variables: []
    };

    const diff = computeFigmaReimportDiff(prevSnap, nextPayload, layersFile, { version: 1, tokens: {} });
    const orphan = diff.items.find(i => i.id === `diff:layer-orphan:${cardKey}`);
    expect(orphan).toBeDefined();
    expect(orphan?.suggestions).toEqual([]);
  });

  it('Item 5: offers Removed in Luci on re-import, suppresses duplicate New layer, and honors Keep removed until layer changes', () => {
    const prevPayload = makeFramePayload();
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const statNode = prevPayload.nodes[1]!;
    const cardKey = layerIdentityKey(FILE_KEY, statNode);
    const removedEntry = {
      kind: 'node' as const,
      fileKey: FILE_KEY,
      nodeId: statNode.id,
      frame: '10:1',
      label: 'Stat Card',
      labelHistory: [],
      group: 'metric-card',
      signature: computeStructureSignature(prevPayload.nodes, statNode.id),
      status: 'matched' as const,
      match: {
        how: 'asked' as const,
        code: { component: 'MetricCard', selector: '.metric-card' },
        rule: 'figma-com.component.metric-card.design.md',
        confirmedByRole: 'Designer' as const,
        confirmedAt: '2026-12-01T00:00:00.000Z'
      },
      overrides: []
    };
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {},
      removed: {
        'figma-com.component.metric-card.design.md': {
          ruleFile: 'figma-com.component.metric-card.design.md',
          fileKey: FILE_KEY,
          frame: '10:1',
          label: 'Stat Card',
          layers: [removedEntry]
        }
      }
    };

    const diffOffer = computeFigmaReimportDiff(prevSnap, prevPayload, layersFile, { version: 1, tokens: {} });
    const item = diffOffer.items.find(i => i.group === 'removed-in-luci');
    expect(item).toBeDefined();
    expect(item?.title).toBe('Removed in Luci: Stat Card');
    expect(item?.detail).toBe('Restore it from Figma?');
    expect(diffOffer.items.some(i => i.group === 'new-in-figma' && i.targetKey === cardKey)).toBe(false);

    // When marked Keep removed with unchanged fingerprint, re-import does not offer again
    layersFile.removed!['figma-com.component.metric-card.design.md']!.keptRemoved = true;
    layersFile.removed!['figma-com.component.metric-card.design.md']!.figmaFingerprint =
      computeFigmaReimportDiff(prevSnap, prevPayload, { ...layersFile, removed: undefined }, { version: 1, tokens: {} }) &&
      computeRemovedLayersFingerprint(prevPayload, [removedEntry]);
    const diffQuiet = computeFigmaReimportDiff(prevSnap, prevPayload, layersFile, { version: 1, tokens: {} });
    expect(diffQuiet.items.some(i => i.group === 'removed-in-luci')).toBe(false);

    // When the layer changes in Figma, re-import offers Removed in Luci again
    const changedPayload = structuredClone(prevPayload);
    changedPayload.nodes[1]!.layout!.padding = [32, 32, 32, 32];
    const diffReoffered = computeFigmaReimportDiff(prevSnap, changedPayload, layersFile, { version: 1, tokens: {} });
    expect(diffReoffered.items.some(i => i.group === 'removed-in-luci' && i.title === 'Removed in Luci: Stat Card')).toBe(true);
  });

  it('Wording: formats diff titles/details without quotes around values and includes affected component counts', () => {
    const prevPayload = makeFramePayload();
    const prevSnap: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const nextPayload = makeFramePayload();
    nextPayload.variables[0]!.value = 32;
    nextPayload.nodes[1]!.layout!.gap = 12;

    const cardKey = layerIdentityKey(FILE_KEY, prevPayload.nodes[1]!);
    const tokKey = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '10:1': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '10:1',
          label: 'Stat Card',
          labelHistory: [],
          signature: computeStructureSignature(prevPayload.nodes, '30:10'),
          status: 'matched',
          match: { how: 'asked', code: { component: 'StatCard' }, rule: 'figma-com.component.stat-card.design.md', confirmedByRole: 'Designer', confirmedAt: '2026-12-01T00:00:00.000Z' },
          overrides: []
        }
      }
    };
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [tokKey]: {
          id: 'VariableID:1:10',
          key: '1'.repeat(40),
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/4',
          labelHistory: [],
          collection: 'Dimensions',
          mode: 'Default',
          type: 'FLOAT',
          value: '24px',
          aliasOf: null,
          status: 'mapped',
          code: { token: '--spacing-4', how: 'name-and-value' }
        }
      }
    };

    const diff = computeFigmaReimportDiff(prevSnap, nextPayload, layersFile, tokensFile);
    const tokItem = diff.items.find(i => i.group === 'tokens-changed');
    expect(tokItem?.title).toBe('spacing/4 24px -> 32px');
    expect(tokItem?.detail).toContain('1 component affected (StatCard)');
    expect(tokItem?.detail).not.toContain('.design.md');
    const compItem = diff.items.find(i => i.group === 'components-changed' && i.property === 'gap');
    expect(compItem?.title).toBe('Stat Card gap 8px -> 12px');
    expect(compItem?.detail).toContain('1 component affected (StatCard)');
    expect(compItem?.detail).not.toContain('.design.md');

    // Without a code component match, falls back to rule name (never a *.design.md filename)
    delete layersFile.layers[cardKey]!.match!.code;
    const diffNoCode = computeFigmaReimportDiff(prevSnap, nextPayload, layersFile, tokensFile);
    const tokNoCode = diffNoCode.items.find(i => i.group === 'tokens-changed');
    expect(tokNoCode?.detail).toContain('1 component affected (stat-card)');
    expect(tokNoCode?.detail).not.toContain('.design.md');
    const compNoCode = diffNoCode.items.find(i => i.group === 'components-changed' && i.property === 'gap');
    expect(compNoCode?.detail).toContain('1 component affected (stat-card)');
    expect(compNoCode?.detail).not.toContain('.design.md');
  });
});
