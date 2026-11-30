import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FigmaStore, initProject } from '@luci-dev/brain';
import { type FigmaImportPayload } from '@luci-dev/format/figma';
import { SkillRegistry } from '@luci-dev/skills';
import { run } from '../src/index.js';
import { fakeContext, tempProject } from './helpers.js';

const FILE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';

function makePayload(padding = 24): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '30:544', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
      { id: '30:10', parentId: '30:544', name: 'Stat Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8, padding: [padding, padding, padding, padding] } },
      { id: '30:11', parentId: '30:10', name: 'Value Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
    ],
    variables: []
  };
}

describe('luci figma CLI (v0.8)', () => {
  it('supports status, questions, answer, diff, accept, reject (with required reason), and override', async () => {
    const bare = tempProject({});
    const fBare = fakeContext(bare);
    expect(await run(['figma', 'status'], fBare.ctx)).toBe(1);
    expect(fBare.errors()).toContain('luci init');

    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'MetricTile', file: 'src/MetricTile.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });

    const fStatus = fakeContext(dir);
    expect(await run(['figma', 'status'], fStatus.ctx)).toBe(0);
    expect(fStatus.text()).toContain('Stat Card');
    expect(fStatus.text()).toContain('Needs a match');

    const fStatusJson = fakeContext(dir);
    expect(await run(['figma', 'status', '--json'], fStatusJson.ctx)).toBe(0);
    expect(JSON.parse(fStatusJson.text()).questionsCount).toBeGreaterThan(0);

    const fQuestions = fakeContext(dir);
    expect(await run(['figma', 'questions'], fQuestions.ctx)).toBe(0);
    expect(fQuestions.text()).toContain('Figma questions');

    const firstQ = store.readQuestions().questions[0]!;
    const waitingOpt = firstQ.options.find(o => o.id === 'waiting') ?? firstQ.options[0]!;
    const fAnswer = fakeContext(dir);
    expect(await run(['figma', 'answer', firstQ.id, waitingOpt.id, '--role', 'Designer'], fAnswer.ctx)).toBe(0);
    expect(fAnswer.text()).toContain(`Answered ${firstQ.id}`);

    // Re-import with padding change -> diff -> reject (missing reason fails) -> reject with reason -> override
    store.importFrame(makePayload(32), { now: '2026-12-01T11:00:00.000Z' });
    const fDiff = fakeContext(dir);
    expect(await run(['figma', 'diff'], fDiff.ctx)).toBe(0);
    expect(fDiff.text()).toContain('Pending Figma re-import diff');

    const padDiff = store.readPendingDiff()!.items.find(i => i.group === 'components-changed' && i.property === 'padding')!;
    const fRejectBad = fakeContext(dir);
    expect(await run(['figma', 'reject', padDiff.id], fRejectBad.ctx)).toBe(1);

    const fRejectOk = fakeContext(dir);
    expect(await run(['figma', 'reject', padDiff.id, '--reason', 'Keep tighter mobile card padding'], fRejectOk.ctx)).toBe(0);
    expect(fRejectOk.text()).toContain('recorded local override');

    // Accept any remaining diff items
    const fAcceptAll = fakeContext(dir);
    expect(await run(['figma', 'accept', '--all'], fAcceptAll.ctx)).toBe(0);

    const fOverride = fakeContext(dir);
    expect(await run([
      'figma', 'override', 'figma-com.component.stat-card.design.md',
      '--part', 'container', '--property', 'border-radius', '--value', '8px', '--reason', 'Match button radius'
    ], fOverride.ctx)).toBe(0);
    expect(fOverride.text()).toContain('Saved local override');
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8')).toContain('border-radius 8px');
  });
});
