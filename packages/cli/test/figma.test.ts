import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { FigmaStore, initProject } from '@luci-dev/brain';
import { type FigmaImportPayload } from '@luci-dev/format/figma';
import { SkillRegistry } from '@luci-dev/skills';
import { run } from '../src/index.js';
import { fakeContext, tempProject } from './helpers.js';

const FILE_KEY = 'SampleFileKey12345678901';

function makePayload(padding = 24): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
      { id: '30:10', parentId: '10:1', name: 'Stat Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8, padding: [padding, padding, padding, padding] } },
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
    expect(fStatus.text()).toContain('Question waiting for you');
    expect(fStatus.text()).not.toContain('[Needs a match]');

    const fStatusJson = fakeContext(dir);
    expect(await run(['figma', 'status', '--json'], fStatusJson.ctx)).toBe(0);
    expect(JSON.parse(fStatusJson.text()).questionsCount).toBeGreaterThan(0);

    const fQuestions = fakeContext(dir);
    expect(await run(['figma', 'questions'], fQuestions.ctx)).toBe(0);
    expect(fQuestions.text()).toContain('Figma questions');

    const firstQ = store.readQuestions().questions[0]!;
    const waitingOpt = firstQ.options.find(o => o.id === 'waiting') ?? firstQ.options[0]!;
    // Questions output must NOT include copy-paste `luci figma answer <questionId>` command
    expect(fQuestions.text()).not.toContain(`figma answer ${firstQ.id}`);

    // Non-TTY answer fails cleanly without writing
    const fAnswerNonTty = fakeContext(dir, { isTTY: false, answers: ['yes'] });
    expect(await run(['figma', 'answer', firstQ.id, waitingOpt.id, '--role', 'Designer'], fAnswerNonTty.ctx)).toBe(1);
    expect(store.readQuestions().questions).toHaveLength(1);

    // TTY with missing/wrong typed confirmation cancels cleanly without writing
    const fAnswerCancelled = fakeContext(dir, { isTTY: true, answers: ['no'] });
    expect(await run(['figma', 'answer', firstQ.id, waitingOpt.id, '--role', 'Designer'], fAnswerCancelled.ctx)).toBe(1);
    expect(store.readQuestions().questions).toHaveLength(1);

    // Interactive TTY + typed "yes" succeeds
    const fAnswer = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'answer', firstQ.id, waitingOpt.id, '--role', 'Designer'], fAnswer.ctx)).toBe(0);
    expect(fAnswer.text()).toContain(`Answered ${firstQ.id}`);
    expect(fAnswer.asked[0]).toContain('Stat Card');
    expect(fAnswer.asked[0]).not.toContain(firstQ.id);

    // Re-import with padding change -> diff -> reject (missing reason / non-TTY fail) -> reject with reason -> override
    store.importFrame(makePayload(32), { now: '2026-12-01T11:00:00.000Z' });
    const fDiff = fakeContext(dir);
    expect(await run(['figma', 'diff'], fDiff.ctx)).toBe(0);
    expect(fDiff.text()).toContain('Pending Figma re-import diff');
    expect(fDiff.text()).toContain('Components changed');
    expect(fDiff.text()).toContain('Waiting for you');
    expect(fDiff.text()).not.toContain('(components-changed)');
    expect(fDiff.text()).not.toContain('[pending]');

    const padDiff = store.readPendingDiff()!.items.find(i => i.group === 'components-changed' && i.property === 'padding')!;
    expect(fDiff.text().split('\n').some(line => line.trim() === `ID: ${padDiff.id}`)).toBe(true);
    const fRejectBad = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'reject', padDiff.id], fRejectBad.ctx)).toBe(1);

    const fRejectNonTty = fakeContext(dir, { isTTY: false, answers: ['yes'] });
    expect(await run(['figma', 'reject', padDiff.id, '--reason', 'Keep tighter mobile card padding'], fRejectNonTty.ctx)).toBe(1);

    const fRejectOk = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'reject', padDiff.id, '--reason', 'Keep tighter mobile card padding'], fRejectOk.ctx)).toBe(0);
    expect(fRejectOk.text()).toContain('recorded local override');
    expect(fRejectOk.asked[0]).toContain('Stat Card');
    expect(fRejectOk.asked[0]).not.toContain(padDiff.id);

    // Accept requires TTY + typed confirmation
    const fAcceptNonTty = fakeContext(dir, { isTTY: false, answers: ['yes'] });
    expect(await run(['figma', 'accept', '--all'], fAcceptNonTty.ctx)).toBe(1);

    const fAcceptAll = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'accept', '--all'], fAcceptAll.ctx)).toBe(0);

    // Override requires TTY + typed confirmation
    const fOverrideNonTty = fakeContext(dir, { isTTY: false, answers: ['yes'] });
    expect(await run([
      'figma', 'override', 'figma-com.component.stat-card.design.md',
      '--part', 'container', '--property', 'border-radius', '--value', '8px', '--reason', 'Match button radius'
    ], fOverrideNonTty.ctx)).toBe(1);

    const fOverride = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run([
      'figma', 'override', 'figma-com.component.stat-card.design.md',
      '--part', 'container', '--property', 'border-radius', '--value', '8px', '--reason', 'Match button radius'
    ], fOverride.ctx)).toBe(0);
    expect(fOverride.text()).toContain('Saved local override');
    expect(fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.stat-card.design.md'), 'utf8')).toContain('border-radius 8px');
  });

  it('supports Needs a match choices (rematch, manual, remove-rule with typed confirmation) and refuses accept on orphans (Fix 5)', async () => {
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });

    const orphanPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        { id: '30:99', parentId: '10:1', name: 'Stat Card Replacement', detachedFrom: { type: 'local', componentId: '30:10' }, type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '30:100', parentId: '30:99', name: 'Value Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    };

    store.importFrame(orphanPayload, { now: '2026-12-01T11:00:00.000Z' });
    const orphanItem = store.readPendingDiff()!.items.find(i => i.group === 'needs-match')!;

    // Diff shows plain words, ID on its own line, and choices (without Use this one when there is no suggestion)
    const fDiff = fakeContext(dir);
    expect(await run(['figma', 'diff'], fDiff.ctx)).toBe(0);
    expect(fDiff.text()).toContain('Needs a match');
    expect(fDiff.text().match(/Needs a match/g)).toHaveLength(1);
    expect(fDiff.text()).toContain('Waiting for you');
    expect(fDiff.text()).not.toContain('(needs-match)');
    expect(fDiff.text()).not.toContain('[pending]');
    expect(fDiff.text().split('\n').some(line => line.trim() === `ID: ${orphanItem.id}`)).toBe(true);
    expect(fDiff.text()).toContain('Keep as a manual rule (manual)');
    if (orphanItem.suggestions?.length) {
      expect(fDiff.text()).toContain('Use this one (rematch)');
    } else {
      expect(fDiff.text()).not.toContain('Use this one (rematch)');
    }

    // Accept rejects needs-match
    const fAcceptOrphan = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'accept', orphanItem.id], fAcceptOrphan.ctx)).toBe(1);

    // Keep as manual rule clears orphan status and prompts with layer name, never raw ID
    const fManual = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'manual', orphanItem.id], fManual.ctx)).toBe(0);
    expect(fManual.asked[0]).toBe('Keep Stat Card as a manual rule? Type "yes" to confirm: ');
    expect(fManual.asked[0]).not.toContain(orphanItem.id);
    expect(store.getStatus().orphanedCount).toBe(0);

    // Also test remove-rule confirmation ("yes" cancels; "remove" confirms)
    const dir2 = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir2, { registry: new SkillRegistry({ user: false }) });
    const store2 = new FigmaStore(dir2);
    store2.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });
    store2.importFrame(orphanPayload, { now: '2026-12-01T11:00:00.000Z' });
    const orphan2 = store2.readPendingDiff()!.items.find(i => i.group === 'needs-match')!;

    const fCancelRemove = fakeContext(dir2, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'remove-rule', orphan2.id], fCancelRemove.ctx)).toBe(1);
    expect(fs.existsSync(path.join(dir2, '.luci', 'design', 'figma-com.component.stat-card.design.md'))).toBe(true);

    const fConfirmRemove = fakeContext(dir2, { isTTY: true, answers: ['remove'] });
    expect(await run(['figma', 'remove-rule', orphan2.id], fConfirmRemove.ctx)).toBe(0);
    expect(fConfirmRemove.asked[0]).toBe('Remove the rule for Stat Card from disk? Type "remove" to confirm: ');
    expect(fConfirmRemove.asked[0]).not.toContain(orphan2.id);
    expect(fs.existsSync(path.join(dir2, '.luci', 'design', 'figma-com.component.stat-card.design.md'))).toBe(false);
  });

  it('omits Use this one (rematch) when no suggested match exists and names the layer in confirm prompts (Intro Block)', async () => {
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        { id: '30:10', parentId: '10:1', name: 'Intro Block', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 8 } },
        { id: '30:11', parentId: '30:10', name: 'Headline', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    }, {
      codeCandidates: [{ name: 'IntroBlock', file: 'src/IntroBlock.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });

    // Re-import with the Intro Block layer removed completely (no candidate layers left in frame)
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } }
      ],
      variables: []
    }, { now: '2026-12-01T11:00:00.000Z' });

    const orphan = store.readPendingDiff()!.items.find(i => i.group === 'needs-match')!;
    expect(orphan.suggestions ?? []).toHaveLength(0);

    const fDiff = fakeContext(dir);
    expect(await run(['figma', 'diff'], fDiff.ctx)).toBe(0);
    const out = fDiff.text();
    expect(out).toContain('Needs a match');
    expect(out).toContain('Waiting for you');
    expect(out).not.toContain('(needs-match)');
    expect(out).not.toContain('[pending]');
    expect(out).not.toContain('Use this one (rematch)');
    expect(out).toContain('Keep as a manual rule (manual) · Remove the rule (remove-rule)');
    expect(out.split('\n').some(line => line.trim() === `ID: ${orphan.id}`)).toBe(true);

    const fManual = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'manual', orphan.id], fManual.ctx)).toBe(0);
    expect(fManual.asked[0]).toBe('Keep Intro Block as a manual rule? Type "yes" to confirm: ');
  });

  it('requires --swap + typed swap confirmation when rematching onto an already-mapped layer', async () => {
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '20:1', fileLabel: 'Marketing UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '20:1', name: 'Hero Frame', type: 'FRAME' },
        { id: '40:10', parentId: '20:1', name: 'Hero Banner', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '40:11', parentId: '40:10', name: 'Hero Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 24 } }
      ],
      variables: []
    }, {
      codeCandidates: [{ name: 'HeroBanner', file: 'src/HeroBanner.tsx' }],
      now: '2026-12-01T10:05:00.000Z'
    });

    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Product UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Metrics Frame', type: 'FRAME' },
        { id: '40:10', parentId: '10:1', name: 'Hero Banner', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '40:11', parentId: '40:10', name: 'Hero Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 24 } }
      ],
      variables: []
    }, { now: '2026-12-01T11:00:00.000Z' });

    const orphan = store.readPendingDiff()!.items.find(i => i.group === 'needs-match')!;
    const targetKey = `node:${FILE_KEY}:40:10`;

    // Without --swap, refused cleanly
    const fNoSwap = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'rematch', orphan.id, targetKey], fNoSwap.ctx)).toBe(1);
    expect(fNoSwap.errors()).toContain('Confirm swapping it');

    // With --swap and wrong typed confirmation ("yes"), cancelled
    const fWrong = fakeContext(dir, { isTTY: true, answers: ['yes'] });
    expect(await run(['figma', 'rematch', orphan.id, targetKey, '--swap'], fWrong.ctx)).toBe(1);

    // With --swap and typed "swap", succeeds
    const fOk = fakeContext(dir, { isTTY: true, answers: ['swap'] });
    expect(await run(['figma', 'rematch', orphan.id, targetKey, '--swap'], fOk.ctx)).toBe(0);
    expect(store.getStatus().orphanedCount).toBe(0);
  });

  it('prints auto-accepted summary on `luci figma diff` when nothing is waiting', async () => {
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), {
      codeCandidates: [{ name: 'StatCard', file: 'src/StatCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z'
    });

    // Rename layer in Figma with no other changes -> auto-accepted item only
    const renamedPayload = makePayload(24);
    renamedPayload.nodes[1]!.name = 'Metric Tile';
    store.importFrame(renamedPayload, { now: '2026-12-01T11:00:00.000Z' });

    const fDiff = fakeContext(dir);
    expect(await run(['figma', 'diff'], fDiff.ctx)).toBe(0);
    expect(fDiff.text()).toContain('Nothing waiting. Last import: 1 accepted automatically.');
    expect(fDiff.text()).not.toContain('Pending Figma re-import diff');
  });
});
