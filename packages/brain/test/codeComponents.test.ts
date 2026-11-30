import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { FigmaLayersFile } from '@luci-dev/format/figma';
import { detectCodeComponentChanges, scanCodeComponents } from '../src/index.js';

const FILE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';
const temps: string[] = [];

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-code-comp-'));
  temps.push(d);
  return d;
}

afterEach(() => {
  while (temps.length) fs.rmSync(temps.pop()!, { recursive: true, force: true });
});

describe('codeComponents scanner & rename/move detection', () => {
  it('scans exported components and detects moved files and renamed exports without false matches', () => {
    const dir = tempDir();
    fs.mkdirSync(path.join(dir, 'src', 'cards'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'cards', 'MetricCard.tsx'), 'export function MetricCard() { return null; }\n');
    fs.writeFileSync(path.join(dir, 'src', 'cards', 'StatWidget.tsx'), 'export const StatWidget = () => null;\n');

    const scanned = scanCodeComponents(dir);
    expect(scanned.some(c => c.name === 'MetricCard' && c.file === 'src/cards/MetricCard.tsx')).toBe(true);
    expect(scanned.some(c => c.name === 'StatWidget' && c.file === 'src/cards/StatWidget.tsx')).toBe(true);

    const layers: FigmaLayersFile = {
      version: 1,
      files: {},
      layers: {
        [`node:${FILE_KEY}:30:10`]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:10',
          frame: '30:544',
          label: 'Metric Card',
          labelHistory: [],
          status: 'matched',
          match: {
            how: 'name',
            code: { component: 'MetricCard', file: 'src/components/MetricCard.tsx' }, // old location before move
            rule: 'figma-com.component.metric-card.design.md',
            confirmedByRole: 'Designer',
            confirmedAt: '2026-12-01T00:00:00.000Z'
          },
          overrides: []
        },
        [`node:${FILE_KEY}:30:20`]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:20',
          frame: '30:544',
          label: 'Old Widget',
          labelHistory: [],
          status: 'matched',
          match: {
            how: 'name',
            code: { component: 'OldWidget', file: 'src/cards/StatWidget.tsx' }, // same file, renamed export
            rule: 'figma-com.component.old-widget.design.md',
            confirmedByRole: 'Designer',
            confirmedAt: '2026-12-01T00:00:00.000Z'
          },
          overrides: []
        },
        [`node:${FILE_KEY}:30:30`]: {
          kind: 'node',
          fileKey: FILE_KEY,
          nodeId: '30:30',
          frame: '30:544',
          label: 'Missing Comp',
          labelHistory: [],
          status: 'matched',
          match: {
            how: 'name',
            code: { component: 'DoesNotExistAnywhere', file: 'src/missing/Gone.tsx' },
            rule: 'figma-com.component.missing.design.md',
            confirmedByRole: 'Designer',
            confirmedAt: '2026-12-01T00:00:00.000Z'
          },
          overrides: []
        }
      }
    };

    const questions = detectCodeComponentChanges(dir, layers, '2026-12-01T12:00:00.000Z');
    expect(questions.some(q => q.kind === 'code-moved' && q.prompt === 'MetricCard moved to src/cards/MetricCard.tsx?')).toBe(true);
    expect(questions.some(q => q.kind === 'code-renamed' && q.prompt === 'OldWidget renamed to StatWidget?')).toBe(true);
    expect(questions.some(q => q.targetId.endsWith('30:30'))).toBe(false); // No false match
  });
});
