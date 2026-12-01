import { describe, expect, it } from 'vitest';
import {
  collectUsedVariables,
  figmaTokensFileSchema,
  formatVariableValue,
  matchFigmaTokens,
  tokenIdentityKey,
  type FigmaImportPayload
} from '../src/figma/index.js';

const FILE_KEY = 'SampleFileKey12345678901';

function makeTokenTestPayload(): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Design System Sample' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      {
        id: '10:1',
        name: 'Stats Overview',
        type: 'FRAME',
        layout: { mode: 'HORIZONTAL', gap: 32, padding: [32, 32, 32, 32] }
      },
      {
        id: '30:10',
        parentId: '10:1',
        name: 'Stat Card',
        type: 'FRAME',
        style: {
          fills: [{ type: 'SOLID', color: { r: 0.973, g: 0.98, b: 0.988, a: 1 } }],
          radius: [12, 12, 12, 12]
        },
        bound: {
          paddingTop: ['VariableID:1:10'],
          fills: ['VariableID:2:20', 'VariableID:1:16'],
          topLeftRadius: ['VariableID:1:17']
        }
      },
      {
        id: '30:11',
        parentId: '30:10',
        name: 'Heading',
        type: 'TEXT',
        text: {
          fontFamily: 'Inter',
          fontStyle: 'Regular',
          fontSize: 48
        },
        bound: {
          fontStyle: ['VariableID:1:15'],
          fontSize: ['VariableID:1:13']
        }
      }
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
        value: 32
      },
      {
        id: 'VariableID:1:14',
        key: 'b'.repeat(40),
        name: 'color/brand/800',
        collection: 'Primitives',
        mode: 'Default',
        type: 'COLOR',
        remote: false,
        value: { r: 51 / 255, g: 65 / 255, b: 85 / 255, a: 1 }
      },
      {
        id: 'VariableID:2:20',
        key: 'c'.repeat(40),
        name: 'color/text/primary',
        collection: 'Semantic',
        mode: 'Default',
        type: 'COLOR',
        remote: false,
        value: { aliasOf: 'VariableID:1:14' }
      },
      {
        id: 'VariableID:1:16',
        key: 'd'.repeat(40),
        name: 'color/slate/50',
        collection: 'Primitives',
        mode: 'Default',
        type: 'COLOR',
        remote: false,
        value: { r: 0.973, g: 0.98, b: 0.988, a: 1 }
      },
      {
        id: 'VariableID:1:15',
        key: 'e'.repeat(40),
        name: 'font-weight/regular',
        collection: 'Typography',
        mode: 'Default',
        type: 'STRING',
        remote: false,
        value: 'regular'
      },
      {
        id: 'VariableID:1:13',
        key: 'f'.repeat(40),
        name: 'line-height/4xl',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 48
      },
      {
        id: 'VariableID:1:17',
        key: '1'.repeat(40),
        name: 'radius/card',
        collection: 'Dimensions',
        mode: 'Default',
        type: 'FLOAT',
        remote: false,
        value: 12,
        codeSyntax: { WEB: 'var(--radius-card)' }
      },
      {
        id: 'VariableID:99:999',
        key: '9'.repeat(40),
        name: 'unused/palette/900',
        collection: 'Primitives',
        mode: 'Default',
        type: 'COLOR',
        remote: false,
        value: { r: 0, g: 0, b: 0, a: 1 }
      }
    ]
  };
}

describe('figma token matcher', () => {
  it('collects only used variables plus alias targets and keeps semantic alias name', () => {
    const payload = makeTokenTestPayload();
    const used = collectUsedVariables(payload);
    expect(used.map(v => v.id)).not.toContain('VariableID:99:999');
    expect(used.map(v => v.id)).toContain('VariableID:1:14'); // alias target kept

    const res = matchFigmaTokens(payload, [
      { token: '--spacing-4', value: '32px' },
      { token: '--color-brand-800', value: '#334155' }, // primitive matches code, semantic does NOT quietly map through alias
      { token: '--color-slate-50', value: '#f8fafc' } // value-only match against color/slate/50? Wait: color/slate/50 normalized differs slightly -> still tested
    ]);

    // 1) codeSyntax.WEB maps immediately without asking and is NOT stamped as human-confirmed
    const radKey = tokenIdentityKey(FILE_KEY, payload.variables.find(v => v.id === 'VariableID:1:17')!);
    expect(res.tokensFile.tokens[radKey]?.status).toBe('mapped');
    expect(res.tokensFile.tokens[radKey]?.code?.token).toBe('--radius-card');
    expect(res.tokensFile.tokens[radKey]?.code?.how).toBe('code-syntax');
    expect(res.tokensFile.tokens[radKey]?.code?.confirmedByRole).toBeUndefined();
    expect(res.tokensFile.tokens[radKey]?.code?.confirmedAt).toBeUndefined();

    // 2) spacing/4 == --spacing-4 at 32px -> auto-mapped and NOT stamped as human-confirmed
    const spKey = tokenIdentityKey(FILE_KEY, payload.variables.find(v => v.id === 'VariableID:1:10')!);
    expect(res.tokensFile.tokens[spKey]?.status).toBe('mapped');
    expect(res.tokensFile.tokens[spKey]?.code?.token).toBe('--spacing-4');
    expect(res.tokensFile.tokens[spKey]?.code?.confirmedByRole).toBeUndefined();
    expect(res.tokensFile.tokens[spKey]?.code?.confirmedAt).toBeUndefined();

    // 3) Alias keeps semantic name & records primitive, never quietly maps via primitive
    const semKey = tokenIdentityKey(FILE_KEY, payload.variables.find(v => v.id === 'VariableID:2:20')!);
    expect(res.tokensFile.tokens[semKey]?.label).toBe('color/text/primary');
    expect(res.tokensFile.tokens[semKey]?.aliasOf?.label).toBe('color/brand/800');
    expect(res.tokensFile.tokens[semKey]?.status).toBe('unclear');
    expect(res.notes.some(n => n.includes('color/text/primary') && n.includes('alias of "color/brand/800"'))).toBe(true);

    // 4) Questions: font-weight-table, field-mismatch (fontSize -> line-height/4xl), value-only / new-token
    expect(res.questions.some(q => q.kind === 'font-weight-table')).toBe(true);
    const mismatchQ = res.questions.find(q => q.kind === 'field-mismatch');
    expect(mismatchQ).toBeDefined();
    expect(mismatchQ?.prompt).toContain("Heading's font size uses");
    expect(mismatchQ?.prompt).toContain('line-height/4xl');
    expect(mismatchQ?.prompt).not.toContain('fontSize');
    expect(mismatchQ?.prompt).not.toContain(`"Heading"`);
    expect(res.questions.some(q => q.kind === 'token-map' || q.kind === 'new-token')).toBe(true);
  });

  it('asks on value-only matches without guessing', () => {
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        {
          id: '10:1',
          name: 'Frame',
          type: 'FRAME',
          bound: { fills: ['VariableID:1:16'] }
        }
      ],
      variables: [
        {
          id: 'VariableID:1:16',
          name: 'color/tailwind/slate/50',
          collection: 'Primitives',
          mode: 'Default',
          type: 'COLOR',
          remote: false,
          value: { r: 248 / 255, g: 250 / 255, b: 252 / 255, a: 1 }
        }
      ]
    };

    const res = matchFigmaTokens(payload, [{ token: '--surface-page', value: '#f8fafc' }]);
    const k = tokenIdentityKey(FILE_KEY, payload.variables[0]!);
    expect(res.tokensFile.tokens[k]?.status).toBe('unclear');
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0]?.kind).toBe('token-map');
    expect(res.questions[0]?.prompt).toContain('--surface-page');
  });

  it('keeps empty STRING variable values empty without sanitising into "item" or truncating values past 160 chars (N1, N2)', () => {
    const emptyVar = {
      id: 'VariableID:9:1',
      name: 'label/empty',
      collection: 'Copy',
      mode: 'Default',
      type: 'STRING' as const,
      remote: false,
      value: ''
    };
    const longSuffix = 'y'.repeat(180) + '-suffix';
    const payload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Frame', type: 'FRAME', bound: { fontFamily: ['VariableID:9:1', 'VariableID:9:2'] } }
      ],
      variables: [
        emptyVar,
        {
          id: 'VariableID:9:2',
          name: 'font/stack/long',
          collection: 'Type',
          mode: 'Default',
          type: 'STRING',
          remote: false,
          value: longSuffix
        }
      ]
    };

    expect(formatVariableValue(emptyVar, payload.variables)).toBe('');
    const res = matchFigmaTokens(payload, []);
    const valid = figmaTokensFileSchema.parse(res.tokensFile);
    const emptyKey = tokenIdentityKey(FILE_KEY, emptyVar);
    const longKey = tokenIdentityKey(FILE_KEY, payload.variables[1]!);
    expect(valid.tokens[emptyKey]?.value).toBe('');
    expect(valid.tokens[longKey]?.value).toBe(longSuffix);
    expect(valid.tokens[longKey]?.value.length).toBe(longSuffix.length);
  });
});
