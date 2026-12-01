import { describe, expect, it } from 'vitest';
import { formatCapture, parseCapture } from '../src/capture/format.js';
import {
  computeFigmaReimportDiff,
  layerIdentityKey,
  normalizeFigmaPayload,
  proposeSameNameGroups,
  selectComponentNodes,
  type FigmaImportPayload,
  type FigmaImportSnapshot,
  type FigmaLayersFile,
  type FigmaTokensFile
} from '../src/figma/index.js';

const FILE_KEY = 'SampleFileKey12345678901';

function makeMetricsSectionPayload(): FigmaImportPayload {
  const cardText = (id: string, parentId: string) => ({
    id,
    parentId,
    name: 'Metric Number',
    type: 'TEXT' as const,
    text: { fontFamily: 'Inter', fontSize: 32, fontWeight: 700 }
  });
  const cardContent = (id: string, parentId: string, numId: string) => ([
    {
      id,
      parentId,
      name: 'Metric Content',
      type: 'FRAME' as const,
      layout: { mode: 'VERTICAL' as const, gap: 4 }
    },
    cardText(numId, id)
  ]);

  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '30:544', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 48, padding: [0, 80, 0, 80] } },
      { id: '30:545', parentId: '30:544', name: 'Content Container', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 40 } },
      { id: '30:550', parentId: '30:545', name: 'Intro Content', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12 } },
      { id: '30:551', parentId: '30:550', name: 'Heading', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 36 } },
      { id: '30:552', parentId: '30:550', name: 'Description', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } },
      {
        id: '30:560',
        parentId: '30:545',
        name: 'Metrics Grid',
        type: 'FRAME',
        layout: { mode: 'HORIZONTAL', gap: 40, primaryAlign: 'CENTER', counterAlign: 'MIN' },
        bound: { itemSpacing: ['VariableID:5:5'] }
      },
      {
        id: '30:601',
        parentId: '30:560',
        name: 'Metric Card',
        type: 'FRAME',
        size: { width: 400, height: 536, sizingH: 'FIXED', sizingV: 'FIXED' },
        layout: { mode: 'VERTICAL', gap: 16, padding: [24, 24, 24, 24] },
        style: { fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }] }
      },
      ...cardContent('30:701', '30:601', '30:801'),
      {
        id: '30:570',
        parentId: '30:560',
        name: 'Metric Column',
        type: 'FRAME',
        layout: { mode: 'VERTICAL', gap: 40, primaryAlign: 'CENTER' }
      },
      {
        id: '30:602',
        parentId: '30:570',
        name: 'Metric Card',
        type: 'FRAME',
        size: { width: 400, height: 248, sizingH: 'FIXED', sizingV: 'FIXED' },
        layout: { mode: 'VERTICAL', gap: 16, padding: [24, 24, 24, 24] },
        style: { fills: [{ type: 'SOLID', color: { r: 0.933, g: 0.949, b: 1, a: 1 } }] }
      },
      ...cardContent('30:702', '30:602', '30:802'),
      {
        id: '30:603',
        parentId: '30:570',
        name: 'Metric Card',
        type: 'FRAME',
        size: { width: 400, height: 248, sizingH: 'FIXED', sizingV: 'FIXED' },
        layout: { mode: 'VERTICAL', gap: 16, padding: [24, 24, 24, 24] },
        style: { fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }] }
      },
      ...cardContent('30:703', '30:603', '30:803'),
      {
        id: '30:604',
        parentId: '30:560',
        name: 'Metric Card',
        type: 'FRAME',
        size: { width: 400, height: 536, sizingH: 'FIXED', sizingV: 'FIXED' },
        layout: { mode: 'VERTICAL', gap: 16, padding: [24, 24, 24, 24] },
        style: { fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }] }
      },
      ...cardContent('30:704', '30:604', '30:804'),
      {
        id: '30:900',
        parentId: '30:545',
        name: 'Learn More',
        type: 'INSTANCE',
        component: { key: 'k'.repeat(40), id: '9:1', name: 'TextLink', remote: true },
        style: { fills: [{ type: 'SOLID', color: { r: 0.1, g: 0.2, b: 0.9, a: 1 } }] }
      }
    ],
    variables: [
      {
        id: 'VariableID:5:5',
        name: 'spacing/5',
        collection: 'Spacing',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 40
      }
    ]
  };
}

describe('selectComponentNodes repeated-frame walk (Plan 02b Fix 1)', () => {
  it('walks into Metrics Grid and Metric Column to group all 4 Metric Cards without grouping Metric Content or dropping Intro Content / instances', () => {
    const payload = makeMetricsSectionPayload();
    const candidates = selectComponentNodes(payload);
    const names = candidates.map(c => c.name);

    // 4 Metric Cards + Intro Content + Learn More instance = 6 candidates (Metrics Grid, Metric Column, and Metric Content excluded)
    expect(names.filter(n => n === 'Metric Card')).toHaveLength(4);
    expect(names).toContain('Intro Content');
    expect(names).toContain('Learn More');
    expect(names).not.toContain('Metrics Grid');
    expect(names).not.toContain('Metric Column');
    expect(names).not.toContain('Metric Content');

    const groups = proposeSameNameGroups(payload);
    expect(groups).toHaveLength(1);
    expect(groups[0]?.groupKey).toBe('metric-card');
    expect(groups[0]?.nodes).toHaveLength(4);
  });

  it('writes walked-into frames (metrics-grid, metric-column) as nested rows inside the section rule with no format changes', () => {
    const payload = makeMetricsSectionPayload();
    const groups = proposeSameNameGroups(payload);
    const groupMap = new Map([[groups[0]!.groupKey, groups[0]!.nodes]]);
    const tokensFile: FigmaTokensFile = {
      version: 1,
      tokens: {
        [`var:${FILE_KEY}:VariableID:5:5`]: {
          id: 'VariableID:5:5',
          fileKey: FILE_KEY,
          remote: false,
          label: 'spacing/5',
          labelHistory: [],
          collection: 'Spacing',
          mode: 'Default',
          type: 'FLOAT',
          value: '40px',
          aliasOf: null,
          status: 'mapped',
          code: { token: '--spacing-5', how: 'name-and-value' }
        }
      }
    };

    const out = normalizeFigmaPayload(payload, { date: '2026-12-01', groups: groupMap, tokensFile });
    expect(out.section).not.toBeNull();
    const sec = out.section!.capture;

    // Content Container stays flattened; Metrics Grid (depth 1) and Metric Column (depth 2) become nested rows
    const parts = sec.structure.map(s => `${' '.repeat(s.depth * 2)}${s.part}${s.count ? `×${s.count}` : ''}`);
    expect(parts).toEqual([
      'container',
      '  intro-content',
      '  metrics-grid',
      '    metric-card×2',
      '    metric-column',
      '      metric-card×2',
      '  textlink'
    ]);
    expect(sec.tokens.some(t => t.token === '--spacing-5')).toBe(true);
    expect(sec.components.find(c => c.name === 'metric-card')?.count).toBe(4);

    const md = formatCapture(sec, { units: 'px', colors: 'hex' });
    expect(md).toContain('  - metrics-grid — div (flex):');
    expect(md).toContain('    - metric-card ×2 — div (component)');
    expect(md).toContain('    - metric-column — div (flex):');
    expect(md).toContain('      - metric-card ×2 — div (component)');
    expect(parseCapture(md).ok).toBe(true);
  });

  it('produces zero false Renamed or Needs a match items on re-import with the new walk', () => {
    const payload = makeMetricsSectionPayload();
    const candidates = selectComponentNodes(payload);
    const prevSnapshot: FigmaImportSnapshot = {
      version: 1,
      fileKey: FILE_KEY,
      frameNodeId: '30:544',
      fileLabel: 'Product UI',
      frameLabel: 'Metrics Section',
      importedAt: '2026-12-01T10:00:00.000Z',
      payload
    };
    const layersFile: FigmaLayersFile = {
      version: 1,
      files: {
        [FILE_KEY]: { label: 'Product UI', frames: { '30:544': { label: 'Metrics Section', importedAt: '2026-12-01T10:00:00.000Z' } } }
      },
      layers: Object.fromEntries(candidates.map(node => {
        const key = layerIdentityKey(FILE_KEY, node);
        return [key, {
          kind: node.type === 'INSTANCE' ? 'component' as const : 'node' as const,
          fileKey: FILE_KEY,
          nodeId: node.id,
          frame: '30:544',
          label: node.component?.name ?? node.name,
          labelHistory: [],
          status: 'matched' as const,
          match: {
            how: 'name' as const,
            rule: 'figma-com.component.metric-card.design.md',
            confirmedByRole: 'Designer' as const,
            confirmedAt: '2026-12-01T10:00:00.000Z'
          },
          overrides: []
        }];
      }))
    };

    const diff = computeFigmaReimportDiff(prevSnapshot, payload, layersFile, { version: 1, tokens: {} });
    expect(diff.items.filter(i => i.group === 'renamed' || i.group === 'needs-match')).toHaveLength(0);
  });

  it('records the root Figma frame width on section and component rules via ## Responsive', () => {
    const payload = makeMetricsSectionPayload();
    payload.nodes[0] = {
      ...payload.nodes[0]!,
      size: { width: 1440, height: 900, sizingH: 'FIXED', sizingV: 'HUG' }
    };
    const out = normalizeFigmaPayload(payload, { date: '2026-12-01' });
    expect(out.section?.capture.responsive).toEqual({
      widths: [1440],
      queries: [],
      source: 'figma-frame',
      changes: []
    });
    expect(out.components.length).toBeGreaterThan(0);
    for (const c of out.components) {
      expect(c.capture.responsive).toEqual({
        widths: [1440],
        queries: [],
        source: 'figma-frame',
        changes: []
      });
      const md = formatCapture(c.capture, { units: 'px', colors: 'hex' });
      expect(md).toContain('## Responsive\n- Checked at 1440px (this width came from the Figma frame).');
      expect(parseCapture(md).ok).toBe(true);
    }
    const secMd = formatCapture(out.section!.capture, { units: 'px', colors: 'hex' });
    expect(secMd).toContain('## Responsive\n- Checked at 1440px (this width came from the Figma frame).');
    expect(parseCapture(secMd).ok).toBe(true);
  });
});
