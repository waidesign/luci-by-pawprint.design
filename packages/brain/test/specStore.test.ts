import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SpecComponent } from '@luci-dev/format/capture';
import {
  DesignStore,
  FeedbackStore,
  SpecError,
  SpecStore,
  archiveActiveTask,
  hasSavedUserRole,
  readUserProfile,
  readUserRole,
  writeActiveTask,
  writeAtomic,
  writeUserRole
} from '../src/index.js';

const temps: string[] = [];
function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-spec-store-'));
  temps.push(dir);
  fs.mkdirSync(path.join(dir, '.luci', 'design'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.luci', 'local'), { recursive: true });
  return dir;
}

const SAMPLE_CARD_MD = [
  '---',
  'name: pricing-card',
  'scope: component',
  'type: card',
  'source: https://example.com/pricing',
  'selector: main > .pricing-card',
  'captured: 2026-11-29',
  'method: measured',
  '---',
  '',
  '## Tokens',
  'None.',
  '',
  '## Anatomy',
  '- container — div: padding 16px, background-color #ffffff',
  '',
  '## States',
  'None.',
  '',
  '## Motion',
  'None.',
  ''
].join('\n');

function makeDriftingCard(overrides: Partial<SpecComponent> = {}): SpecComponent {
  return {
    id: 'main > .pricing-card::/pricing',
    name: 'Pricing Card',
    selector: 'main > .pricing-card',
    page: 'http://127.0.0.1:3000/pricing',
    ruleFile: '.luci/design/example-com.component.pricing-card.design.md',
    state: 'drift',
    checkedAt: '2026-11-29T12:00:00.000Z',
    widthsChecked: [375, 1440],
    matches: 8,
    differences: [{
      kind: 'style',
      part: 'container',
      property: 'padding',
      expected: '16px',
      actual: '14px',
      width: 1440,
      comment: 'padding 14px, rule says 16px',
      priority: 'medium'
    }],
    fixRounds: 0,
    needsHuman: false,
    ...overrides
  };
}

afterEach(() => {
  while (temps.length) {
    fs.rmSync(temps.pop()!, { recursive: true, force: true });
  }
});

describe('userProfile (~/.luci/profile.json)', () => {
  it('defaults to Designer, saves valid roles only, and rejects arbitrary names', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-home-'));
    temps.push(home);

    expect(hasSavedUserRole(home)).toBe(false);
    expect(readUserRole(home)).toBe('Designer');
    expect(readUserProfile(home)).toEqual({ role: 'Designer', saved: false });

    writeUserRole('Developer', home);
    expect(hasSavedUserRole(home)).toBe(true);
    expect(readUserRole(home)).toBe('Developer');
    expect(readUserProfile(home)).toEqual({ role: 'Developer', saved: true });

    // Never allow personal names or unknown roles
    expect(() => writeUserRole('Jane Doe' as never, home)).toThrow();
  });
});

describe('SpecStore', () => {
  it('gate B1: keeps when the last finished check started, also for a check that changed nothing', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    const first = store.saveVerdicts({
      components: [makeDriftingCard()],
      lastCheckedAt: '2026-11-29T12:00:00.000Z',
      at: '2026-11-29T12:00:01.000Z'
    });
    expect(first.lastCheckedAt).toBe('2026-11-29T12:00:00.000Z');

    // A finished check with no change saves only its time: verdicts and "Checked" in the report stay
    const same = store.saveVerdicts({ components: [], lastCheckedAt: '2026-11-29T12:05:00.000Z', at: '2026-11-29T12:05:01.000Z' });
    expect(same).toEqual({ ...first, lastCheckedAt: '2026-11-29T12:05:00.000Z' });
    expect(store.readState()).toEqual(same);

    // A second tab's slower check that started earlier, and a save without the time, never move it back
    expect(store.saveVerdicts({ components: [], lastCheckedAt: '2026-11-29T12:03:00.000Z' }).lastCheckedAt).toBe('2026-11-29T12:05:00.000Z');
    expect(store.saveVerdicts({ components: [makeDriftingCard()] }).lastCheckedAt).toBe('2026-11-29T12:05:00.000Z');
    expect(store.sendBack({ componentId: makeDriftingCard().id }).state.lastCheckedAt).toBe('2026-11-29T12:05:00.000Z');
  });

  it('gate B3: a page that still remembers old fix tries does not bring them back', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    const old = { fixRounds: 2, needsHuman: true, lastBlockedAt: '2026-11-29T12:00:00.000Z' };
    store.saveVerdicts({ components: [makeDriftingCard(old)] });
    store.sendBack({ componentId: makeDriftingCard().id });
    const after = store.saveVerdicts({ components: [makeDriftingCard(old)] });
    expect(after.components[0]).toMatchObject({ state: 'drift', fixRounds: 0, needsHuman: false, lastBlockedAt: null });
  });

  it('gate B1: a saved state from before the check time still reads', () => {
    const dir = makeProject();
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDriftingCard()] });
    expect(JSON.parse(fs.readFileSync(store.stateFile, 'utf8'))).not.toHaveProperty('lastCheckedAt');
    expect(store.readState().components).toHaveLength(1);
    expect(store.readState().lastCheckedAt).toBeUndefined();
  });

  it('saves verdicts, generates spec-report.md, preserves counters, and resets on on-spec', () => {
    const dir = makeProject();
    new DesignStore(dir).save('example-com.component.pricing-card.design.md', SAMPLE_CARD_MD);
    const store = new SpecStore(dir);

    const s1 = store.saveVerdicts({
      components: [makeDriftingCard({ fixRounds: 1 })],
      widths: [375, 1440]
    });
    expect(s1.components).toHaveLength(1);
    expect(fs.existsSync(store.stateFile)).toBe(true);
    expect(fs.existsSync(store.reportFile)).toBe(true);
    expect(fs.readFileSync(store.reportFile, 'utf8')).toContain('# Spec report');

    // Re-checking while still drifting preserves fixRounds
    const s2 = store.saveVerdicts({
      components: [makeDriftingCard({ fixRounds: 0 })]
    });
    expect(s2.components[0]?.fixRounds).toBe(1);

    // Passing clears fixRounds & needsHuman
    const s3 = store.saveVerdicts({
      components: [makeDriftingCard({ state: 'on-spec', differences: [] })]
    });
    expect(s3.components[0]?.state).toBe('on-spec');
    expect(s3.components[0]?.fixRounds).toBe(0);
    expect(s3.components[0]?.needsHuman).toBe(false);
  });

  it('backfills existing .design.md provenance when rules-meta.json has no entry yet', () => {
    const dir = makeProject();
    new DesignStore(dir).save('example-com.component.pricing-card.design.md', SAMPLE_CARD_MD);
    const store = new SpecStore(dir);

    const meta = store.getRuleMeta('.luci/design/example-com.component.pricing-card.design.md');
    expect(meta).not.toBeNull();
    expect(meta?.origin).toBe('capture');
    expect(meta?.originDetail).toBe('https://example.com/pricing');
    expect(meta?.confirmedByRole).toBe('Designer');
  });

  it('requires a reason to Excuse, tracks challenges up to 3, and resets on reviewed or updateRule', () => {
    const dir = makeProject();
    new DesignStore(dir).save('example-com.component.pricing-card.design.md', SAMPLE_CARD_MD);
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDriftingCard({ fixRounds: 2, needsHuman: true })] });

    expect(() => store.excuse({
      componentId: 'main > .pricing-card::/pricing',
      reason: '   ',
      role: 'Designer'
    })).toThrow(SpecError);

    const e1 = store.excuse({ componentId: 'main > .pricing-card::/pricing', reason: 'Compact slot 1', role: 'Designer' });
    expect(e1.state.components[0]?.state).toBe('excused');
    expect(e1.state.components[0]?.needsHuman).toBe(false);
    expect(e1.challenge.challenged).toBe(false);

    // 2nd and 3rd excuses hit the challenge threshold
    store.excuse({ componentId: 'main > .pricing-card::/pricing', reason: 'Compact slot 2', role: 'Designer' });
    const e3 = store.excuse({ componentId: 'main > .pricing-card::/pricing', reason: 'Compact slot 3', role: 'Developer' });
    expect(e3.challenge.challenged).toBe(true);
    expect(e3.challenge.message).toBe('This rule has been challenged 3 times. Review it?');

    // Mark reviewed resets the challenge banner while keeping history
    const rev = store.markRuleReviewed({
      ruleFile: '.luci/design/example-com.component.pricing-card.design.md',
      role: 'Designer'
    });
    expect(rev.challenge.challenged).toBe(false);
    expect(rev.meta.history.length).toBe(4);

    // Update rule overwrites .design.md, appends updated event, and flips component to on-spec
    const updatedMd = SAMPLE_CARD_MD.replace('padding 16px', 'padding 14px');
    const upd = store.updateRule({
      componentId: 'main > .pricing-card::/pricing',
      ruleFile: '.luci/design/example-com.component.pricing-card.design.md',
      markdown: updatedMd,
      role: 'Designer'
    });
    expect(upd.saved.replaced).toBe(true);
    expect(upd.state.components[0]?.state).toBe('on-spec');
    expect(upd.meta.origin).toBe('update-rule');
    expect(new DesignStore(dir).read('example-com.component.pricing-card.design.md')).toContain('padding 14px');
    const historyLenAfterChange = upd.meta.history.length;

    // Re-running updateRule with identical content does NOT append a duplicate 'updated' entry
    const updSame = store.updateRule({
      componentId: 'main > .pricing-card::/pricing',
      ruleFile: '.luci/design/example-com.component.pricing-card.design.md',
      markdown: updatedMd,
      role: 'Designer'
    });
    expect(updSame.meta.history.length).toBe(historyLenAfterChange);
  });

  it('sendBack resets fixRounds and queues a pending Feedback note', () => {
    const dir = makeProject();
    new DesignStore(dir).save('example-com.component.pricing-card.design.md', SAMPLE_CARD_MD);
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDriftingCard({ fixRounds: 2, needsHuman: true })] });

    const res = store.sendBack({
      componentId: 'main > .pricing-card::/pricing',
      note: 'Use the 16px token from our spacing scale',
      role: 'Designer'
    });
    expect(res.state.components[0]?.fixRounds).toBe(0);
    expect(res.state.components[0]?.needsHuman).toBe(false);
    expect(res.feedbackRef).toMatch(/^P\d+-A\d+$/);

    const fb = new FeedbackStore(dir).open();
    expect(fb).toHaveLength(1);
    expect(fb[0]?.comment).toContain('Use the 16px token from our spacing scale');
    expect(fb[0]?.reviewerRoles).toEqual(['Designer']);
  });

  it('resets task verdicts when active task starts or is archived', () => {
    const dir = makeProject();
    writeActiveTask(dir, '# Active Task\n- **Task**: Pricing page\n- **Status**: active\n- **Started**: 2026-11-29\n');
    const store = new SpecStore(dir);
    store.saveVerdicts({ components: [makeDriftingCard({ fixRounds: 2, needsHuman: true })] });
    expect(store.readState().components).toHaveLength(1);

    archiveActiveTask(dir, 'done');
    expect(store.readState().components).toHaveLength(0);
  });

  it('writeAtomic recovers from transient Windows EPERM on rename without leaving .tmp files', () => {
    const dir = makeProject();
    const target = path.join(dir, '.luci', 'design', 'locked.design.md');
    fs.writeFileSync(target, 'old', 'utf8');

    const platformSpy = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const renameSpy = vi.spyOn(fs, 'renameSync').mockImplementation(() => {
      const err = new Error('EPERM: operation not permitted') as NodeJS.ErrnoException;
      err.code = 'EPERM';
      throw err;
    });
    try {
      writeAtomic(target, 'new content');
      expect(fs.readFileSync(target, 'utf8')).toBe('new content');
      const leftTmp = fs.readdirSync(path.dirname(target)).filter(f => f.endsWith('.tmp'));
      expect(leftTmp).toEqual([]);
    } finally {
      renameSpy.mockRestore();
      platformSpy.mockRestore();
    }
  });

  it('removeRule deletes the .design.md file, its rules-meta.json history entry, and referencing verdicts', () => {
    const dir = makeProject();
    const ruleFile = 'example-com.component.pricing-card.design.md';
    const design = new DesignStore(dir);
    design.save(ruleFile, SAMPLE_CARD_MD);
    const store = new SpecStore(dir);
    store.recordRuleCreated(ruleFile, { origin: 'capture', role: 'Designer' });
    store.saveVerdicts({ components: [makeDriftingCard()] });

    expect(design.read(ruleFile)).not.toBeNull();
    expect(store.readRulesMetaFile().rules[ruleFile]).toBeDefined();
    expect(store.readState().components).toHaveLength(1);

    const res = store.removeRule(`.luci/design/${ruleFile}`);
    expect(res.removedFile).toBe(true);
    expect(res.removedMeta).toBe(true);
    expect(design.read(ruleFile)).toBeNull();
    expect(store.readRulesMetaFile().rules[ruleFile]).toBeUndefined();
    expect(store.readState().components).toHaveLength(0);
  });
});
