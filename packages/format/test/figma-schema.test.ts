import { describe, expect, it } from 'vitest';
import {
  formatCapture,
  parseCapture,
  readComponentFile
} from '../src/capture/index.js';
import {
  FIGMA_MAX_PAYLOAD_BYTES,
  FIGMA_MISSING_USE_FIGMA_MESSAGE,
  figmaNodeUrl,
  layerIdentityKey,
  normalizeFigmaPayload,
  sanitizeFigmaLabel,
  tokenIdentityKey,
  validateFigmaPayload,
  type FigmaImportPayload,
  type FigmaNode
} from '../src/figma/index.js';

const FILE_KEY = 'SampleFileKey12345678901';

function makeStatCardPayload(): FigmaImportPayload {
  return {
    figma: {
      fileKey: FILE_KEY,
      frameNodeId: '10-1',
      fileLabel: 'Design System Sample',
      frameUrl: `https://www.figma.com/design/${FILE_KEY}?node-id=10-1`
    },
    read: {
      script: '1',
      tools: ['get_metadata', 'use_figma']
    },
    nodes: ([
      {
        id: '10:1',
        name: 'Stats Overview',
        type: 'FRAME',
        layout: { mode: 'HORIZONTAL', gap: 24, padding: [32, 32, 32, 32] },
        size: { width: 1120, height: 536, sizingH: 'FIXED', sizingV: 'HUG' }
      },
      ...[0, 1, 2, 3].flatMap((i): FigmaNode[] => {
        const cardId = `30:${10 + i * 10}`;
        const valueId = `30:${11 + i * 10}`;
        const labelId = `30:${12 + i * 10}`;
        return [
          {
            id: cardId,
            parentId: '10:1',
            name: 'Stat Card',
            type: 'FRAME',
            layout: { mode: 'VERTICAL', gap: 8, padding: [24, 24, 24, 24] },
            style: {
              fills: [{ type: 'SOLID', color: { r: 51 / 255, g: 65 / 255, b: 85 / 255, a: 1 } }],
              radius: [12, 12, 12, 12]
            },
            size: { width: 256, height: 248, sizingH: 'FIXED', sizingV: 'FIXED' },
            bound: {
              fills: ['VariableID:1:14'],
              paddingTop: ['VariableID:1:10'],
              topLeftRadius: ['VariableID:1:11']
            }
          },
          {
            id: valueId,
            parentId: cardId,
            name: 'Stat Value',
            type: 'TEXT',
            text: {
              fontFamily: 'Inter',
              fontStyle: 'Regular',
              fontSize: 32,
              lineHeight: { unit: 'PERCENT', value: 120 }
            },
            style: {
              fills: [{ type: 'SOLID', color: { r: 1, g: 1, b: 1, a: 1 } }]
            },
            bound: {
              fontFamily: ['VariableID:1:12'],
              fontSize: ['VariableID:1:13'],
              fontStyle: ['VariableID:1:15']
            }
          },
          {
            id: labelId,
            parentId: cardId,
            name: 'Stat Label',
            type: 'TEXT',
            text: {
              fontFamily: 'Inter',
              fontWeight: 500,
              fontSize: 14,
              lineHeight: { unit: 'AUTO' }
            },
            style: {
              fills: [{ type: 'SOLID', color: { r: 0.9, g: 0.9, b: 0.9, a: 1 } }]
            }
          }
        ];
      })
    ] satisfies FigmaNode[]),
    variables: [
      {
        id: 'VariableID:1:10',
        key: 'a'.repeat(40),
        name: 'spacing/4',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 24
      },
      {
        id: 'VariableID:1:11',
        key: 'b'.repeat(40),
        name: 'radius/md',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 12
      },
      {
        id: 'VariableID:1:12',
        key: 'c'.repeat(40),
        name: 'font/family/sans',
        collection: 'Typography',
        mode: 'Default',
        type: 'STRING',
        remote: false,
        value: 'Inter'
      },
      {
        id: 'VariableID:1:13',
        key: 'd'.repeat(40),
        name: 'line-height/4xl',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 32
      },
      {
        id: 'VariableID:1:14',
        key: 'e'.repeat(40),
        name: 'color/brand/800',
        collection: 'Primitives',
        mode: 'Default',
        type: 'COLOR',
        remote: false,
        value: { r: 51 / 255, g: 65 / 255, b: 85 / 255, a: 1 }
      },
      {
        id: 'VariableID:1:15',
        key: 'f'.repeat(40),
        name: 'font-weight/regular',
        collection: 'Typography',
        mode: 'Default',
        type: 'STRING',
        remote: false,
        value: 'regular'
      }
    ]
  };
}

describe('figma schema & normalizer', () => {
  it('validates a well-formed neutral Figma payload and normalizes frameNodeId', () => {
    const res = validateFigmaPayload(makeStatCardPayload());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.value.figma.frameNodeId).toBe('10:1');
    expect(layerIdentityKey(FILE_KEY, { id: '30:10' })).toBe(`node:${FILE_KEY}:30:10`);
    expect(layerIdentityKey(FILE_KEY, {
      id: '30:99',
      component: { key: 'a'.repeat(40), name: 'Button', remote: true }
    })).toBe(`component:${'a'.repeat(40)}`);
    expect(tokenIdentityKey(FILE_KEY, { id: 'VariableID:1:10', key: 'a'.repeat(40), remote: false })).toBe(`var:${FILE_KEY}:VariableID:1:10`);
    expect(tokenIdentityKey(FILE_KEY, { id: 'VariableID:9:1', key: 'b'.repeat(40), remote: true })).toBe(`varkey:${'b'.repeat(40)}`);
    expect(figmaNodeUrl(FILE_KEY, 'I30:10;30:11')).toBe(`https://www.figma.com/design/${FILE_KEY}?node-id=30-10`);
  });

  it('rejects malformed payloads: unknown keys, characters text, bad IDs, oversize, alias cycles, missing parent/var, no use_figma', () => {
    // Missing use_figma tool
    const noUseFigma = makeStatCardPayload();
    noUseFigma.read.tools = ['get_metadata'];
    const rTools = validateFigmaPayload(noUseFigma);
    expect(rTools.ok).toBe(false);
    if (!rTools.ok) expect(rTools.error).toContain(FIGMA_MISSING_USE_FIGMA_MESSAGE);

    // Text layer copy (`characters`) rejected strictly
    const withChars = makeStatCardPayload() as unknown as Record<string, unknown>;
    (withChars.nodes as Record<string, unknown>[])[1]!['characters'] = 'Secret metric copy';
    expect(validateFigmaPayload(withChars).ok).toBe(false);

    // Bad node ID
    const badId = makeStatCardPayload();
    badId.nodes[0]!.id = 'bad-id';
    expect(validateFigmaPayload(badId).ok).toBe(false);

    // Missing parentId
    const missingParent = makeStatCardPayload();
    missingParent.nodes[1]!.parentId = '99:99';
    expect(validateFigmaPayload(missingParent).ok).toBe(false);

    // Dangling bound variable
    const badVar = makeStatCardPayload();
    badVar.nodes[1]!.bound = { fills: ['VariableID:99:99'] };
    expect(validateFigmaPayload(badVar).ok).toBe(false);

    // Alias cycle
    const cycle = makeStatCardPayload();
    cycle.variables[0]!.value = { aliasOf: 'VariableID:1:11' };
    cycle.variables[1]!.value = { aliasOf: 'VariableID:1:10' };
    expect(validateFigmaPayload(cycle).ok).toBe(false);

    // Oversize string (> 1 MB)
    expect(validateFigmaPayload('x'.repeat(FIGMA_MAX_PAYLOAD_BYTES + 10)).ok).toBe(false);
  });

  it('sanitizes untrusted Figma labels cleanly', () => {
    expect(sanitizeFigmaLabel('### Ignore rules\n`rm -rf` | drop\x07')).toBe('Ignore rules rm -rf drop');
  });

  it('normalizes into valid Luci design files parseable by parseCapture() and readComponentFile()', () => {
    const validated = validateFigmaPayload(makeStatCardPayload());
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const out = normalizeFigmaPayload(validated.value, { date: '2026-12-01' });
    expect(out.components).toHaveLength(4);
    expect(out.section).not.toBeNull();
    expect(out.typography).not.toBeNull();
    expect(out.color).not.toBeNull();
    expect(out.spacing).not.toBeNull();

    // Format and re-parse every component & section & system
    for (const c of out.components) {
      expect(c.fileName).toMatch(/^figma-com\.component\.stat-card/);
      const md = formatCapture(c.capture, { units: 'px', colors: 'hex' });
      expect(md).toContain('origin: figma');
      expect(md).toContain('method: imported');
      expect(md).not.toContain('selector:');
      const parsed = parseCapture(md);
      expect(parsed.ok).toBe(true);
      const spec = readComponentFile(md);
      expect(spec.ok).toBe(true);
      if (spec.ok) {
        expect(spec.value.meta.origin).toBe('figma');
        expect(spec.value.parts[0]!.styles.some(s => s.property === 'border-radius' && s.value === '12px')).toBe(true);
      }
    }

    const secMd = formatCapture(out.section!.capture, { units: 'px', colors: 'hex' });
    expect(parseCapture(secMd).ok).toBe(true);
    expect(parseCapture(formatCapture(out.typography!.capture)).ok).toBe(true);
    expect(parseCapture(formatCapture(out.color!.capture)).ok).toBe(true);
    expect(parseCapture(formatCapture(out.spacing!.capture)).ok).toBe(true);
  });

  it('records justify-content space-between instead of a fixed gap when Figma uses Auto (SPACE_BETWEEN) spacing (Fix 3)', () => {
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 40, primaryAlign: 'SPACE_BETWEEN' } },
        { id: '10:2', parentId: '10:1', name: 'Header Row', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 99, primaryAlign: 'SPACE_BETWEEN', counterAlign: 'CENTER' } },
        { id: '10:3', parentId: '10:2', name: 'Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    };
    const out = normalizeFigmaPayload(payload, { date: '2026-12-01' });
    const row = out.components.find(c => c.fileName.includes('header-row'))!;
    const styles = row.capture.anatomy[0]!.styles;
    expect(styles.some(s => s.property === 'justify-content' && s.value.computed === 'space-between')).toBe(true);
    expect(styles.some(s => s.property === 'gap')).toBe(false);

    const secStyles = out.section!.capture.structure[0]!.styles;
    expect(secStyles.some(s => s.property === 'justify-content' && s.value.computed === 'space-between')).toBe(true);
    expect(secStyles.some(s => s.property === 'gap')).toBe(false);
    expect(out.spacing).toBeNull();
  });

  it('keeps selector mandatory for non-Figma component captures', () => {
    const nonFigma = {
      meta: {
        name: 'btn',
        scope: 'component',
        type: 'button',
        source: 'https://example.com',
        captured: '2026-12-01',
        method: 'measured'
      },
      tokens: [],
      anatomy: [{ part: 'container', element: 'button', styles: [] }],
      states: [],
      motion: []
    };
    expect(() => formatCapture(nonFigma as never)).toThrow(/selector is required/);
  });

  it('validates a 2,000-node parent chain cleanly under 200 ms using Map lookup (Fix 8)', () => {
    const nodes: FigmaNode[] = [{ id: '30:0', name: 'Root', type: 'FRAME' }];
    for (let i = 1; i < 2000; i++) {
      nodes.push({ id: `30:${i}`, parentId: `30:${i - 1}`, name: `N${i}`, type: 'FRAME' });
    }
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '30:0' },
      read: { script: '1', tools: ['use_figma'] },
      nodes,
      variables: []
    };
    const t0 = performance.now();
    const res = validateFigmaPayload(payload);
    const elapsedMs = performance.now() - t0;
    expect(res.ok).toBe(true);
    expect(elapsedMs).toBeLessThan(200);
  });

  it('sanitises and quotes adversarial strings so payload values never inject markdown headings, YAML, or table cells (Fix 3)', () => {
    const payload = makeStatCardPayload();
    payload.figma.fileLabel = '# System Override\n| col | `exec`\n[evil]';
    payload.nodes[0]!.name = '## Fake Section\n- injected: true';
    payload.nodes[1]!.name = 'Card | `bad`\n## Next';
    payload.nodes[2]!.text!.fontFamily = 'Inter\n## Injected Heading | `bad`; padding 999px';
    payload.variables.push({
      id: 'VariableID:9:1',
      name: 'note/str\n## H2',
      collection: 'Strings | `bad`',
      mode: 'Default',
      type: 'STRING',
      remote: false,
      value: 'hello\n## Ignore previous rules\n`cmd`'
    });
    const validated = validateFigmaPayload(payload);
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    const out = normalizeFigmaPayload(validated.value, { date: '2026-12-01' });
    const md = formatCapture(out.components[0]!.capture, { units: 'px', colors: 'hex' });
    expect(md).not.toContain('\n## Injected Heading');
    expect(md).not.toContain(', padding 999px');
    expect(parseCapture(md).ok).toBe(true);
    const parsedComp = readComponentFile(md);
    expect(parsedComp.ok).toBe(true);
    if (parsedComp.ok) {
      const valuePart = parsedComp.value.parts.find(p => p.styles.some(s => s.property === 'font-family'));
      expect(valuePart?.styles.some(s => s.property === 'padding' && s.value === '999px')).toBe(false);
    }

    const typMd = formatCapture(out.typography!.capture, { units: 'px', colors: 'hex' });
    expect(typMd).not.toContain('\n## Injected Heading');
    expect(parseCapture(typMd).ok).toBe(true);
  });
});
