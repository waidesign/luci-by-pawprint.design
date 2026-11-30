import { describe, expect, it } from 'vitest';
import {
  computeFigmaReimportDiff,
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

const FILE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';
const OTHER_FILE_KEY = 'ZyXwVuTsRqPoNmLkJiHgFe98';

function makeFramePayload(fileKey = FILE_KEY): FigmaImportPayload {
  return {
    figma: { fileKey, frameNodeId: '30:544', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '30:544', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
      {
        id: '30:10',
        parentId: '30:544',
        name: 'Stat Card',
        type: 'FRAME',
        layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] },
        bound: { paddingTop: ['VariableID:6:138'] }
      },
      { id: '30:11', parentId: '30:10', name: 'Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } },
      {
        id: '30:20',
        parentId: '30:544',
        name: 'Stat Card',
        type: 'FRAME',
        layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] },
        bound: { paddingTop: ['VariableID:6:138'] }
      },
      { id: '30:21', parentId: '30:20', name: 'Value', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 32 } },
      {
        id: '30:99',
        parentId: '30:544',
        name: 'Hero Button',
        type: 'INSTANCE',
        component: { key: 'a'.repeat(40), id: '1:2', name: 'PrimaryButton', remote: true },
        style: { radius: [8, 8, 8, 8] }
      }
    ],
    variables: [
      {
        id: 'VariableID:6:138',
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
          frames: { '30:544': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } }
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
      frameNodeId: '30:544',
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
          frames: { '30:544': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } }
        }
      },
      layers: {
        [cardKey]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '30:544',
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
          id: 'VariableID:6:138',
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
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Frame', type: 'FRAME' },
        {
          id: '45:12',
          parentId: '30:544',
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
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Frame', type: 'FRAME' },
        { id: '30:10', parentId: '30:544', name: 'Stat Card', type: 'FRAME', bound: { fontFamily: ['VariableID:8:1'] } }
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
      frameNodeId: '30:544',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Frame',
      importedAt: '2026-12-01T00:00:00.000Z',
      payload: prevPayload
    };
    const tokKey = tokenIdentityKey(FILE_KEY, prevPayload.variables[0]!);
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: { [FILE_KEY]: { label: 'Product UI', frames: { '30:544': { label: 'Metrics Frame', importedAt: '2026-12-01T00:00:00.000Z' } } } },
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
});
