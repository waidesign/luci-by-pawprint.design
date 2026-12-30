/// <reference lib="dom" />
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { BLINK_TEXT, type BlinkClassificationResult, type SpecComponent, type SpecTaskState } from '@luci-dev/format/capture';
import { captureBundle, launch } from './browser.js';
import { clickBlink } from '../../toolbar/test/blinkPanel.js';
import { CONTRAST_SCRIPT } from '../../toolbar/test/themeContrast.js';

let browser: Browser;
let bundle: string;
let server: http.Server;
let origin: string;

function makeSpecComponent(id: string, state: SpecComponent['state'], needsHuman = false): SpecComponent {
  return {
    id,
    name: `Comp ${id}`,
    selector: `#comp-${id}`,
    page: '/',
    state,
    ruleFile: `.luci/design/app.component.${id}.design.md`,
    checkedAt: '2026-12-05T00:00:00.000Z',
    widthsChecked: [1280],
    matches: state === 'on-spec' ? 1 : 0,
    fixRounds: needsHuman ? 2 : 0,
    differences: state === 'drift'
      ? [{ kind: 'style', part: 'root', property: 'padding-top', expected: '16px', actual: '12px', comment: 'padding-top 12px, rule says 16px', priority: 'medium' }]
      : [],
    needsHuman
  };
}

function makeSpecState(components: SpecComponent[]): SpecTaskState {
  return {
    version: 1,
    taskKey: 'blink-ui-test',
    updatedAt: '2026-12-05T00:00:00.000Z',
    widths: [1280],
    components
  };
}

const SAMPLE_HTML = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <style>
      body { font-family: sans-serif; margin: 0; padding: 24px; }
      #side-card { background-color: rgb(219, 234, 254); color: rgb(17, 24, 39); padding: 16px; width: 260px; margin-bottom: 16px; }
      #asked-btn { background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); padding: 10px 16px; }
      #moved-note { margin-top: 24px; padding: 8px; }
      #ext-badge { padding: 4px 8px; }
      #unattr-chip { padding: 4px 8px; }
    </style>
  </head>
  <body>
    <section id="side-card" aria-label="Side Card">Side Card</section>
    <button id="asked-btn" type="button">Primary CTA</button>
    <p id="moved-note">Helper caption</p>
    <span id="ext-badge">External</span>
    <span id="unattr-chip">Unknown</span>
  </body>
</html>`;

beforeAll(async () => {
  server = http.createServer((req, res) => {
    const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
    if (/\.(?:tsx?|jsx?|mjs)$/i.test(urlPath)) {
      res.writeHead(200, { 'content-type': 'application/javascript; charset=utf-8' });
      res.end('export const hmr = true;\n');
      return;
    }
    if (/\.css$/i.test(urlPath)) {
      res.writeHead(200, { 'content-type': 'text/css; charset=utf-8' });
      res.end('.lazy-link { padding: 12px; }\n');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(SAMPLE_HTML);
  });
  await new Promise<void>(resolve => {
    server.listen(0, '127.0.0.1', () => {
      origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      resolve();
    });
  });
  [browser, bundle] = await Promise.all([launch(), captureBundle()]);
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await new Promise<void>(resolve => {
    server?.closeAllConnections();
    server?.close(() => resolve());
  });
});

async function openTestPage(reducedMotion: 'reduce' | 'no-preference' = 'no-preference'): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion });
  await page.goto(`${origin}/`);
  await page.addScriptTag({ content: bundle });
  return page;
}

/** `__agentTurn(file)` records one finished agent turn: before the edit, after it, then Stop. */
async function installAgentTurns(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as any;
    w.__serverNow = 1000;
    w.__records = [];
    w.__agentTurn = (file: string) => {
      const t = w.__serverNow + 10_000;
      w.__records.push(
        { phase: 'pre', file, serverAt: t, session: 's', toolUseId: `t${t}` },
        { phase: 'post', file, serverAt: t + 100, session: 's', toolUseId: `t${t}` },
        { phase: 'stop', serverAt: t + 200, session: 's' }
      );
      w.__serverNow = t + 300;
    };
  });
}

describe('Blink 0.9 pill, Changes tab, and Dev Settings UI', { timeout: 60_000 }, () => {
  it('renders urgent-first pill parts, +K more, overrides, Charcoal pill with IconWarning, and aria-live announcements', async () => {
    const page = await openTestPage();
    try {
      const cleanComps = Array.from({ length: 12 }, (_, i) => makeSpecComponent(`c${i}`, 'on-spec'));
      const cleanState = makeSpecState(cleanComps);

      // 1. Clean 12/12 on spec with IconOnSpec
      await page.evaluate((state) => {
        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__handle = L.mountOnSpec({
          initial: {
            state,
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: { enabled: true, supported: true, editTrackingActive: true, classification: null }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop
          }
        });
      }, cleanState);

      const pill = page.locator('[data-part="result-pill"]');
      await pill.waitFor();
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('12/12 on spec');
      expect(await page.locator('[data-part="pill-live"][aria-live="polite"]').textContent()).toBe('12/12 on spec');

      // Capture paw icon HTML in clean state
      const pawSvgHtml = await pill.locator('svg').first().evaluate(el => el.outerHTML);

      // 2. Side effects + needYou + Changes not checked + Partly checked + Figma question + Figma change -> max 2 parts + +K more
      const mixedComps = [
        makeSpecComponent('d1', 'drift', true),
        makeSpecComponent('d2', 'drift', true),
        ...Array.from({ length: 10 }, (_, i) => makeSpecComponent(`ok${i}`, 'on-spec'))
      ];
      const sideClassification: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: BLINK_TEXT.headingSideEffects(1),
        changesNotChecked: true,
        partlyChecked: true,
        canShowCleanLine: false,
        sideEffects: [{
          name: 'Side Card',
          selector: '#side-card',
          structuralKey: 'k-side',
          kind: 'rule',
          reason: BLINK_TEXT.sharedComponentM1('SharedCard'),
          sourceFile: 'src/SharedCard.tsx',
          descendantCount: 1,
          descendantMessage: BLINK_TEXT.descendantsChanged(1)
        }],
        askedFor: [],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: []
      };

      await page.evaluate(({ comps, cls }) => {
        const H = (window as any).__handle;
        H.update({
          state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: comps },
          blink: { enabled: true, supported: true, editTrackingActive: true, classification: cls },
          figma: {
            status: { matched: 0, matchedRules: [], layersCount: 1, unmatchedLayersCount: 0, unconfirmedTokensCount: 0 },
            questions: [{ kind: 'layer', layerKey: 'l1', fileKey: 'f', nodeId: '1', label: 'Hero', reasons: ['ambiguous'], candidates: [] }],
            pendingDiff: {
              fileKey: 'f',
              at: '2026-12-05T00:00:00.000Z',
              items: [
                { id: 'i1', kind: 'component', label: 'A', summary: 'x', decision: 'pending', details: [] },
                { id: 'i2', kind: 'token', label: 'B', summary: 'y', decision: 'pending', details: [] },
                { id: 'i3', kind: 'token', label: 'C', summary: 'z', decision: 'pending', details: [] }
              ]
            },
            layerSizes: {}
          }
        });
      }, { comps: mixedComps, cls: sideClassification });

      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('2 need you · 1 side effect · +4 more');
      expect(await page.locator('[data-part="pill-live"][aria-live="polite"]').textContent()).toBe('2 need you · 1 side effect · +4 more');
      expect(await pill.getAttribute('data-has-side-effects')).toBe('true');

      // Icon switched to IconWarning and Charcoal background stays (never red)
      const warnSvgHtml = await pill.locator('svg').first().evaluate(el => el.outerHTML);
      expect(warnSvgHtml).not.toBe(pawSvgHtml);
      const pillColors = await pill.evaluate(el => {
        const s = getComputedStyle(el);
        return { bg: s.backgroundColor, color: s.color };
      });
      expect(pillColors.bg).toBe('rgb(43, 43, 43)');

      // 3. Changes not checked overrides Partly checked when sideEffects === 0 and needYou === 0
      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({
          state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: [] },
          figma: undefined,
          blink: {
            enabled: true,
            supported: true,
            editTrackingActive: true,
            classification: {
              status: 'not-checked',
              summaryLine: 'Changes not checked: the page reloaded.',
              changesNotChecked: true,
              partlyChecked: true,
              canShowCleanLine: false,
              sideEffects: [],
              askedFor: [],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('Changes not checked');

      // 4. Figma singular vs plural on pill without drift/side-effects
      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({
          blink: undefined,
          figma: {
            status: { matched: 0, matchedRules: [], layersCount: 1, unmatchedLayersCount: 0, unconfirmedTokensCount: 0 },
            questions: [],
            pendingDiff: {
              fileKey: 'f',
              at: '2026-12-05T00:00:00.000Z',
              items: [{ id: 'i1', kind: 'component', label: 'A', summary: 'x', decision: 'pending', details: [] }]
            },
            layerSizes: {}
          }
        });
      });
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('1 Figma change');

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({
          figma: {
            status: { matched: 0, matchedRules: [], layersCount: 1, unmatchedLayersCount: 0, unconfirmedTokensCount: 0 },
            questions: [],
            pendingDiff: {
              fileKey: 'f',
              at: '2026-12-05T00:00:00.000Z',
              items: [
                { id: 'i1', kind: 'component', label: 'A', summary: 'x', decision: 'pending', details: [] },
                { id: 'i2', kind: 'token', label: 'B', summary: 'y', decision: 'pending', details: [] },
                { id: 'i3', kind: 'token', label: 'C', summary: 'z', decision: 'pending', details: [] }
              ]
            },
            layerSizes: {}
          }
        });
      });
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('3 Figma changes');
    } finally {
      await page.close();
    }
  });

  it('the update banner shows a status that comes right after it is added', async () => {
    const page = await openTestPage();
    try {
      await page.evaluate(() => {
        const w = window as any;
        const banner = w.LuciCapture.mountUpdateBanner({ bridge: {} });
        banner.update({ currentVersion: '1.0.0', latestVersion: '1.0.1', updateAvailable: true, dismissed: false, install: { kind: 'npm', canSelfUpdate: false, command: '' } });
      });
      await page.locator('luci-update-banner').getByText('1.0.1').first().waitFor({ timeout: 5_000 });
    } finally {
      await page.close();
    }
  });

  it('wave 2 check: the Blink button counts side effects and Figma items, shows its dot for every check, and the panel opens on the most urgent tab', async () => {
    const page = await openTestPage();
    try {
      await page.evaluate(() => {
        const w = window as any;
        const noop = async () => {};
        const comp = (id: string, state: string) => ({
          id: `${id}::/`, name: id, selector: `#${id}`, page: '/', state, ruleFile: `.luci/design/${id}.design.md`,
          checkedAt: '2026-12-05T00:00:00.000Z', widthsChecked: [1280], matches: 1, fixRounds: 0, needsHuman: false, differences: []
        });
        const effect = (key: string) => ({ name: key, selector: `#${key}`, structuralKey: key, kind: 'rule', reason: 'r', sourceFile: 'src/a.tsx', descendantCount: 0 });
        const question = (key: string) => ({ kind: 'layer', layerKey: key, fileKey: 'f', nodeId: '1', id: key, question: 'Which one?', options: [], label: 'Hero', reasons: ['ambiguous'], candidates: [] });
        w.data = (o: { drift?: string; effects?: string[]; questions?: string[]; clean?: boolean; preview?: boolean; checking?: string }) => ({
          state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: ['a', 'b'].map(id => comp(id, o.drift === id ? 'drift' : 'on-spec')) },
          checking: o.checking,
          blink: {
            enabled: true, supported: true, editTrackingActive: true, preview: Boolean(o.preview),
            classification: o.effects || o.clean ? {
              status: o.effects ? 'side-effects' : 'clean', summaryLine: o.clean ? 'Only the changes you asked for.' : null, changesNotChecked: false, partlyChecked: false,
              canShowCleanLine: Boolean(o.clean), sideEffects: (o.effects ?? []).map(effect), askedFor: [], movedAlong: [], externalNotChecked: [], unattributedNotChecked: []
            } : null
          },
          figma: {
            status: { matched: 0, matchedRules: [], layersCount: 1, unmatchedLayersCount: 0, unconfirmedTokensCount: 0 },
            questions: (o.questions ?? []).map(question), pendingDiff: null, tokens: { tokens: {} }, layers: { layers: {} }
          }
        });
        w.release = () => {};
        w.__handle = w.LuciCapture.mountOnSpec({
          initial: { rulesMeta: {}, report: '', settings: { blockDone: true, hoverBadge: false }, profile: { role: 'Designer', saved: true }, ...w.data({}) },
          callbacks: {
            onExcuse: noop, onUpdateRule: noop, onSendBack: noop, onMarkReviewed: noop, onAddRule: async () => undefined, onSaveRole: noop,
            onCheckNow: () => new Promise<void>(resolve => { w.release = resolve; }),
            onBlinkButton: (state: unknown) => { w.button = state; }
          }
        });
        // At once, before the panel listens: this one must not get lost
        w.__handle.update(w.data({ effects: ['one', 'two', 'three'] }));
      });
      const WAIT = { timeout: 5_000 };
      const show = (o: object) => page.evaluate(data => { const w = window as any; w.__handle.update(w.data(data)); }, o);
      const button = () => page.evaluate(() => (window as any).button);
      const pill = page.locator('[data-part="result-pill"]'), panel = page.locator('[data-part="on-spec-panel"]');
      const tab = (id: string) => panel.locator(`[data-tab="${id}"]`).getAttribute('aria-selected');

      await expect.poll(button, WAIT).toEqual({ count: 3, checking: false, open: false });

      // What needs the person: side effects and Figma items, each on its own and together
      await show({ effects: ['one', 'two'] });
      await expect.poll(button, WAIT).toEqual({ count: 2, checking: false, open: false });
      await show({ questions: ['q'] });
      await expect.poll(button, WAIT).toMatchObject({ count: 1 });
      await show({ effects: ['one', 'two'], questions: ['q'] });
      await expect.poll(button, WAIT).toMatchObject({ count: 3 });

      // A dismissed result comes back only when it is another one, also with the same words
      for (const [first, next] of [
        [{ effects: ['one'] }, { effects: ['two'] }],
        [{ drift: 'a' }, { drift: 'b' }],
        [{ questions: ['q'] }, { questions: ['r'] }]
      ]) {
        await show(first!);
        await pill.locator('[data-action="dismiss-result"]').click();
        await pill.waitFor({ state: 'detached' });
        await show(first!);
        expect(await pill.count()).toBe(0);
        const words = await page.locator('[data-part="pill-live"]').textContent();
        await show(next!);
        await pill.waitFor();
        expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe(words?.trim());
      }

      // While the agent still works, the pill doesn't say that all is well
      await show({ clean: true, preview: true });
      await expect.poll(() => pill.locator('[data-part="result-text"]').textContent(), WAIT).toBe('2/2 on spec');
      await show({ clean: true });
      await expect.poll(() => pill.locator('[data-part="result-text"]').textContent(), WAIT).toBe('2/2 on spec · Only the changes you asked for.');

      // The most urgent tab
      for (const [data, id] of [[{ effects: ['one'], questions: ['q'] }, 'changes'], [{ questions: ['q'] }, 'figma'], [{ drift: 'a' }, 'on-spec']] as const) {
        await show(data);
        await clickBlink(page);
        await panel.waitFor();
        await expect.poll(() => tab(id), { ...WAIT, message: id }).toBe('true');
        await clickBlink(page);
        await panel.waitFor({ state: 'detached' });
      }

      // The dot: a check after an agent's turn, any other check, and Re-check in the panel
      for (const checking of ['turn', 'other']) {
        await show({ checking });
        await expect.poll(button, { ...WAIT, message: checking }).toMatchObject({ checking: true });
        expect(await pill.locator('[data-part="result-text"]').filter({ hasText: 'Checking…' }).count(), checking).toBe(checking === 'turn' ? 1 : 0);
      }
      await show({});
      await expect.poll(button, WAIT).toMatchObject({ checking: false });
      await clickBlink(page);
      await panel.locator('[data-action="check-now"]').click();
      await expect.poll(button, WAIT).toMatchObject({ checking: true, open: true });
      await page.evaluate(() => (window as any).release());
      await expect.poll(button, WAIT).toMatchObject({ checking: false });
    } finally {
      await page.close();
    }
  });

  it('renders Changes tab section order, singular forms, null summaryLine, Show on page, Before/After peek, Keep changes, and hides when off', async () => {
    const page = await openTestPage();
    try {
      const fullResult: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: null,
        coverageLine: BLINK_TEXT.coverageLine(5000, 6200, 'the rest are below the fold'),
        changesNotChecked: true,
        partlyChecked: true,
        canShowCleanLine: false,
        sideEffects: [{
          name: 'Side Card',
          selector: '#side-card',
          structuralKey: 'k-side',
          kind: 'rule',
          reason: BLINK_TEXT.sharedComponentM1('SharedCard'),
          sourceFile: 'src/SharedCard.tsx',
          descendantCount: 1,
          descendantMessage: BLINK_TEXT.descendantsChanged(1)
        }],
        askedFor: [{
          name: 'Primary CTA',
          selector: '#asked-btn',
          structuralKey: 'k-asked',
          sourceFile: 'src/Button.tsx'
        }],
        movedAlong: [{
          name: 'Helper caption',
          selector: '#moved-note',
          structuralKey: 'k-moved',
          reason: BLINK_TEXT.movedReason('Primary CTA', '8px down'),
          causeName: 'Primary CTA'
        }],
        externalNotChecked: [{
          file: 'tokens.css',
          count: 1,
          message: BLINK_TEXT.changedOutsideAgent(1, 'tokens.css'),
          items: [{ name: 'External', selector: '#ext-badge', structuralKey: 'k-ext', externalFile: 'tokens.css' }]
        }],
        unattributedNotChecked: [{
          name: 'Unknown',
          selector: '#unattr-chip',
          structuralKey: 'k-unattr'
        }],
        unattributedMessage: BLINK_TEXT.unattributedNotChecked(1)
      };

      await page.evaluate(({ cls }) => {
        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__keptCount = 0;
        (window as any).__handle = L.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: [] },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: {
              enabled: true,
              supported: true,
              editTrackingActive: true,
              classification: cls,
              peekStylesByKey: {
                'k-side': { 'background-color': { before: 'rgb(255, 255, 255)', after: 'rgb(219, 234, 254)' } },
                'k-ext': { color: { before: 'rgb(17, 24, 39)', after: 'rgb(185, 28, 28)' } }
              }
            }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop,
            onKeepChanges: async () => {
              (window as any).__keptCount += 1;
              (window as any).__handle.update({
                blink: {
                  enabled: true,
                  supported: true,
                  editTrackingActive: true,
                  classification: {
                    status: 'no-change',
                    summaryLine: 'No visible change on this page.',
                    changesNotChecked: false,
                    partlyChecked: false,
                    canShowCleanLine: false,
                    sideEffects: [],
                    askedFor: [],
                    movedAlong: [],
                    externalNotChecked: [],
                    unattributedNotChecked: []
                  },
                  peekStylesByKey: {}
                }
              });
            }
          }
        });
      }, { cls: fullResult });

      await clickBlink(page);
      const changesTab = page.locator('[data-tab="changes"]');
      await changesTab.waitFor();
      // Text-only tab label "Changes" (no number, no leading icon)
      expect((await changesTab.textContent())?.trim()).toBe('Changes');
      expect(await changesTab.locator('svg').count()).toBe(0);
      expect(await changesTab.getAttribute('aria-selected')).toBe('true');

      // Section order & singular forms (no duplicate summary line when sections carry counts)
      expect(await page.locator('[data-part="changes-summary"]').count()).toBe(0);
      const headings = await page.locator('[data-part="changes-panel"] .os-changes-heading').allInnerTexts();
      expect(headings).toEqual([
        'Side effects (1)',
        'Asked for (1)',
        'Moved along (1)',
        '1 change not checked. tokens.css was changed outside your agent.',
        "1 change not checked. Luci couldn't tell which file it came from."
      ]);

      // Side effect rows are neutral, the same fill as Asked for rows (never amber or red; Lucas, 11 Dec), and nested singular descendant line
      const seRow = page.locator('[data-part="changes-row"][data-bucket="side-effect"]').first();
      const seBg = await seRow.evaluate(el => getComputedStyle(el).backgroundColor);
      const afBg = await page.locator('[data-part="changes-row"][data-bucket="asked-for"]').first().evaluate(el => getComputedStyle(el).backgroundColor);
      expect(seBg).not.toBe('rgba(0, 0, 0, 0)');
      expect(seBg).toBe(afBg);
      expect(await seRow.locator('[data-part="changes-descendants"]').textContent()).toBe('1 element inside changed too.');
      // No Milestone 2 "Push back" button
      expect(await page.locator('[data-part="changes-panel"]').innerText()).not.toContain('Push back');

      // Show on page highlights element & has required aria-label
      const showBtn = seRow.locator('[data-action="blink-show-on-page"]');
      expect(await showBtn.getAttribute('aria-label')).toBe('Show Side Card on page');
      await showBtn.click();
      await page.locator('[data-part="on-spec-highlight"]').waitFor();

      // Blink before/after toggles Showing before · After cleanly via applyBeforePeek / restorePeek
      const peekBtn = seRow.locator('[data-action="blink-peek"]');
      expect(await peekBtn.getAttribute('aria-label')).toBe('Peek before and after for Side Card');
      expect((await peekBtn.textContent())?.trim()).toBe('Blink before/after');
      await peekBtn.click();
      expect((await peekBtn.textContent())?.trim()).toBe('Showing before · After');
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBe('before');
      expect(await page.locator('#side-card').evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(255, 255, 255)');
      await peekBtn.click();
      expect((await peekBtn.textContent())?.trim()).toBe('Blink before/after');
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBeNull();
      expect(await page.locator('#side-card').getAttribute('style')).toBeNull();
      expect(await page.locator('#side-card').evaluate(el => getComputedStyle(el).backgroundColor)).toBe('rgb(219, 234, 254)');

      // Blink before/after also works on externalNotChecked rows (B9.2)
      const extPeekBtn = page.locator('[data-part="changes-section-external-not-checked"] [data-action="blink-peek"]');
      expect((await extPeekBtn.textContent())?.trim()).toBe('Blink before/after');
      await extPeekBtn.click();
      expect((await extPeekBtn.textContent())?.trim()).toBe('Showing before · After');
      expect(await page.locator('#ext-badge').evaluate(el => getComputedStyle(el).color)).toBe('rgb(17, 24, 39)');
      await extPeekBtn.click();
      expect((await extPeekBtn.textContent())?.trim()).toBe('Blink before/after');

      // Keep changes restores active peek, resets baseline, writes empty summary, and hides Keep changes (B9.1)
      await peekBtn.click();
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBe('before');
      await page.locator('[data-action="keep-changes"]').click();
      expect(await page.evaluate(() => (window as any).__keptCount)).toBe(1);
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBeNull();
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe('No visible change on this page.');
      expect(await page.locator('[data-action="keep-changes"]').count()).toBe(0);

      // summaryLine: null means no summary line, never the clean line, lists only
      await page.evaluate(() => {
        (window as any).__handle.update({
          blink: {
            enabled: true,
            supported: true,
            editTrackingActive: true,
            classification: {
              status: 'not-checked',
              summaryLine: null,
              changesNotChecked: true,
              partlyChecked: false,
              canShowCleanLine: false,
              sideEffects: [],
              askedFor: [{ name: 'Primary CTA', selector: '#asked-btn', structuralKey: 'k-asked', sourceFile: 'src/Button.tsx' }],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect(await page.locator('[data-part="changes-summary"]').count()).toBe(0);
      expect(await page.locator('[data-part="changes-panel"]').innerText()).not.toContain(BLINK_TEXT.cleanSummary);
      expect(await page.locator('[data-part="changes-section-asked-for"]').textContent()).toContain('Asked for (1)');

      // Panel states word for word from plan §5.1
      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({ blink: { enabled: true, supported: false, editTrackingActive: false, classification: null } });
      });
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe(
        'Changes not checked: side effects work with Vite apps for now.'
      );

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({ blink: { enabled: true, supported: true, editTrackingActive: false, classification: null } });
      });
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe(
        "Luci can't see which files your agent edited, so it didn't check for changes you didn't ask for."
      );
      expect(await page.locator('[data-part="changes-hint"]').textContent()).toBe(
        'Edit tracking works with Claude Code. Run luci init to turn it on.'
      );

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({ blink: { enabled: true, supported: true, editTrackingActive: true, disconnected: true, classification: null } });
      });
      expect(await page.locator('[data-part="changes-disconnected"]').textContent()).toBe("Luci isn't running");

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({
          blink: {
            enabled: true,
            supported: true,
            editTrackingActive: true,
            classification: {
              status: 'clean',
              summaryLine: 'Only the changes you asked for.',
              changesNotChecked: false,
              partlyChecked: false,
              canShowCleanLine: true,
              sideEffects: [],
              askedFor: [{ name: 'Primary CTA', selector: '#asked-btn', structuralKey: 'k-asked' }],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe('Only the changes you asked for.');

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({
          blink: {
            enabled: true,
            supported: true,
            editTrackingActive: true,
            classification: {
              status: 'missing-annotated',
              summaryLine: "Can't find Hero on this page.",
              changesNotChecked: false,
              partlyChecked: false,
              canShowCleanLine: false,
              sideEffects: [],
              askedFor: [],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe("Can't find Hero on this page.");

      // Toggling Side effect check off hides Changes tab
      await page.evaluate(() => {
        (window as any).__handle.update({
          blink: { enabled: false, supported: true, editTrackingActive: true, classification: null }
        });
      });
      expect(await page.locator('[data-tab="changes"]').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('renders Dev Settings Side effect check toggle, edit-tracking line, aria-live, keyboard order, and reduced-motion rules', async () => {
    const page = await openTestPage('reduce');
    try {
      // 1a. Reduced-motion transitions with 0 On spec components
      await page.evaluate(() => {
        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__handle = L.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: [] },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: {
              enabled: true,
              supported: true,
              editTrackingActive: true,
              classification: {
                status: 'side-effects',
                summaryLine: null,
                changesNotChecked: false,
                partlyChecked: false,
                canShowCleanLine: false,
                sideEffects: [{
                  name: 'Side Card',
                  selector: '#side-card',
                  structuralKey: 'k-side',
                  kind: 'rule',
                  reason: 'This changed because SharedCard is used in other places too.',
                  sourceFile: 'src/SharedCard.tsx',
                  descendantCount: 0
                }],
                askedFor: [],
                movedAlong: [],
                externalNotChecked: [],
                unattributedNotChecked: []
              }
            }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop,
            onKeepChanges: noop
          }
        });
      });

      const pill = page.locator('[data-part="result-pill"]');
      await pill.waitFor();
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('1 side effect');
      expect(await pill.locator('[data-action="open-result"]').evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0s');
      await pill.locator('[data-action="open-result"]').click();
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      expect(await page.locator('[data-tab="changes"]').getAttribute('aria-selected')).toBe('true');
      await page.locator('[data-action="close-on-spec"]').click();

      // 1b. Reduced-motion transitions & keyboard navigation with 1 On spec component
      const specState = makeSpecState([makeSpecComponent('side', 'on-spec')]);
      await page.evaluate((initialSpecState) => {
        (window as any).__handle.update({ state: initialSpecState });
      }, specState);

      await pill.waitFor();
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toBe('1 side effect · 1/1 on spec');
      expect(await pill.locator('[data-action="open-result"]').evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0s');

      // Keyboard order: focus Open on the pill -> Enter opens panel -> Tab traverses header controls, tabs, then Blink row actions in DOM order
      await pill.locator('[data-action="open-result"]').focus();
      await page.keyboard.press('Enter');
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      // Opening a "1 side effect" result opens Changes even when on-spec components are present
      expect(await page.locator('[data-tab="changes"]').getAttribute('aria-selected')).toBe('true');

      const reached: string[] = [];
      for (let i = 0; i < 16; i += 1) {
        await page.keyboard.press('Tab');
        const info = await page.evaluate(() => {
          const host = document.querySelector('luci-on-spec');
          const active = host?.shadowRoot?.activeElement as HTMLElement | null;
          return active?.getAttribute('data-action') || active?.getAttribute('data-tab') || '';
        });
        if (info && !reached.includes(info)) reached.push(info);
      }
      expect(reached).toEqual([
        'check-now',
        'toggle-pins',
        'copy-spec-report',
        'keep-changes',
        'close-on-spec',
        'on-spec',
        'changes',
        'blink-show-on-page',
        'blink-peek'
      ]);

      // 2. Dev Settings block absent without blinkSettings, and edit-tracking line appears live when context arrives
      await page.evaluate(() => {
        const L = (window as any).LuciCapture;
        const tb = L.mountToolbar({
          modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: 'Capture' }], onSelect: () => {} }
        });
        (window as any).__tbNoBlink = tb;
      });
      await page.locator('button.menu-btn').click();
      expect(await page.locator('[data-part="side-effect-check-setting"]').count()).toBe(0);
      await page.evaluate(() => (window as any).__tbNoBlink?.unmount?.());

      await page.evaluate(() => {
        const L = (window as any).LuciCapture;
        (window as any).__blinkChanges = [];
        let active = true;
        const listeners = new Set<(next: boolean) => void>();
        (window as any).__setBlinkEditTracking = (next: boolean) => {
          active = next;
          for (const fn of listeners) fn(next);
        };
        const tb = L.mountToolbar({
          modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: 'Capture' }], onSelect: () => {} },
          blinkSettings: {
            getEditTrackingActive: () => active,
            subscribe: (fn: (next: boolean) => void) => {
              listeners.add(fn);
              return () => listeners.delete(fn);
            },
            onChange: (next: unknown) => (window as any).__blinkChanges.push(next)
          }
        });
        (window as any).__tb = tb;
      });

      await page.locator('button.menu-btn').click();
      const settingBox = page.locator('[data-part="side-effect-check-setting"]');
      await settingBox.waitFor();
      expect(await settingBox.innerText()).toContain('Side effect check');
      expect(await settingBox.innerText()).toContain('Watches for changes outside the files your agent edited.');
      expect(await settingBox.locator('[data-part="side-effect-edit-tracking-note"]').count()).toBe(0);

      // Context arrives with editTrackingActive: false -> note appears without remounting
      await page.evaluate(() => (window as any).__setBlinkEditTracking(false));
      await settingBox.locator('[data-part="side-effect-edit-tracking-note"]').waitFor();
      expect(await settingBox.locator('[data-part="side-effect-edit-tracking-note"]').textContent()).toBe(
        'Edit tracking works with Claude Code. Run luci init to turn it on.'
      );
      expect(await settingBox.locator('[data-action="side-effect-check-on"]').getAttribute('aria-pressed')).toBe('true');

      await settingBox.locator('[data-action="side-effect-check-off"]').click();
      expect(await settingBox.locator('[data-action="side-effect-check-off"]').getAttribute('aria-pressed')).toBe('true');
      const stored = await page.evaluate(() => ({
        raw: localStorage.getItem('luci.blink.settings'),
        events: (window as any).__blinkChanges
      }));
      expect(JSON.parse(stored.raw!)).toEqual({ sideEffectCheck: false });
      expect(stored.events).toEqual([{ sideEffectCheck: false }]);
    } finally {
      await page.close();
    }
  });

  it('keeps non-edit mutations quiet, runs 1 compare per agent turn (kept 2s later), handles looping animations, twice-edited styles, keepChanges race, and SPA routes', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(`${origin}/items?sort=asc#top`);
      await page.addScriptTag({ content: bundle });
      await installAgentTurns(page);

      await page.evaluate(async () => {
        const styleEl = document.createElement('style');
        styleEl.id = 'app-css';
        styleEl.setAttribute('data-vite-dev-id', 'E:/proj/src/Hero.css');
        styleEl.textContent = '.card{padding:12px;color:#222;background:#fff;}';
        document.head.appendChild(styleEl);

        document.body.innerHTML =
          '<main><div id="hero" class="card">Hero</div><div id="clock">00:00</div><div id="sk" aria-hidden="true">Loading...</div><div id="anim" style="transform:translateX(0px)">Spin</div></main>';
        (document.getElementById('hero') as any)['__reactFiber$test'] = { type: 'div' };

        const L = (window as any).LuciCapture;
        (window as any).__blinkPosts = [];
        (window as any).__blinkSummaries = [];
        (window as any).__blinkUpdates = [];
        (window as any).__blinkContextDelayMs = 0;
        (window as any).__blinkEditedFiles = ['src/Hero.css'];
        const w = window as any;

        (window as any).__watcher = L.startBlinkWatcher({
          projectDir: 'E:/proj',
          debounceMs: 60,
          stylesheetFollowupMs: 140,
          transitionCapMs: 50,
          rafCapMs: 50,
          fontsCapMs: 50,
          imgCapMs: 50,
          inputGuardMs: 50,
          // #hero is a separate component from its own file (Hero.tsx), so it keeps its own row under R-1.
          getFrameworkDetails: async (el: Element) => ({
            components: [el.id || 'Item'],
            source: { file: el.id === 'hero' ? 'E:/proj/src/Hero.tsx' : 'E:/proj/src/Hero.css', line: 1 },
            componentFiles: el.id === 'hero' ? ['E:/proj/src/Hero.tsx', 'E:/proj/src/Hero.css'] : ['E:/proj/src/Hero.css']
          }),
          getAnnotations: () => null,
          bridge: {
            getBlinkContext: async () => ({
              supported: true,
              framework: 'react',
              buildSystem: 'vite',
              editTracking: { active: true, agents: ['claude'], turnEnd: true, gateStop: false },
              serverBaselineAt: w.__serverNow
            }),
            getBlinkRecords: async () => ({ serverNow: w.__serverNow, records: w.__records }),
            postBlinkContext: async (body: any) => {
              const compare = body.mode === 'compare';
              const delay = (window as any).__blinkContextDelayMs || 0;
              if (compare && delay > 0) await new Promise(r => setTimeout(r, delay));
              if (compare) (window as any).__blinkPosts.push(body);
              return {
                ...(compare ? {} : { serverNow: w.__serverNow, records: w.__records }),
                editedFiles: (window as any).__blinkEditedFiles,
                externalEditedFiles: [],
                sharedFileEdited: null,
                singleComponentStylesheets: [],
                noRecords: (window as any).__blinkEditedFiles.length === 0,
                guardError: false,
                editTrackingActive: true
              };
            },
            postBlinkSummary: async (body: unknown) => {
              (window as any).__blinkSummaries.push(body);
              return { ok: true };
            }
          },
          onUpdate: (data: any) => {
            (window as any).__blinkUpdates.push(data);
          }
        });
        await (window as any).__watcher.run();
        (window as any).__blinkPosts.length = 0;
        (window as any).__blinkSummaries.length = 0;
      });

      // 1. Non-edit mutations (timer text + aria-hidden skeleton swap + class switch) stay quiet: 0 posts
      await page.evaluate(() => {
        document.getElementById('clock')!.textContent = '00:01';
        document.getElementById('sk')!.textContent = 'Still loading...';
        document.getElementById('clock')!.className = 'tick';
      });
      await page.waitForTimeout(250);
      expect(
        await page.evaluate(() => ({
          posts: (window as any).__blinkPosts.length,
          summaries: (window as any).__blinkSummaries.length
        }))
      ).toEqual({ posts: 0, summaries: 0 });

      // 2. An agent turn that edits CSS runs exactly 1 compare, strips query+hash in blink.json pageUrl, and the result persists 2s later
      await page.evaluate(() => {
        (window as any).__agentTurn('src/Hero.css');
        document.getElementById('app-css')!.textContent = '.card{padding:28px;color:#222;background:#eef;}';
      });
      await page.waitForTimeout(400);
      const afterCssEdit = await page.evaluate(() => ({
        posts: (window as any).__blinkPosts.length,
        summaries: (window as any).__blinkSummaries.length,
        pageUrl: (window as any).__blinkSummaries[0]?.pageUrl,
        lastStatus: (window as any).__blinkUpdates.at(-1)?.classification?.status,
        lastCount:
          ((window as any).__blinkUpdates.at(-1)?.classification?.askedFor?.length ?? 0) +
          ((window as any).__blinkUpdates.at(-1)?.classification?.sideEffects?.length ?? 0)
      }));
      expect(afterCssEdit.posts).toBe(1);
      expect(afterCssEdit.summaries).toBe(1);
      expect(afterCssEdit.pageUrl).toBe(`${origin}/items`);
      expect(afterCssEdit.lastCount).toBeGreaterThan(0);

      // Wait 2 full seconds: no 800ms follow-up second compare wiped the result
      await page.waitForTimeout(2000);
      const afterTwoSeconds = await page.evaluate(() => ({
        posts: (window as any).__blinkPosts.length,
        summaries: (window as any).__blinkSummaries.length,
        lastStatus: (window as any).__blinkUpdates.at(-1)?.classification?.status
      }));
      expect(afterTwoSeconds).toEqual({
        posts: 1,
        summaries: 1,
        lastStatus: afterCssEdit.lastStatus
      });

      // Quiet refreshes right after the turn don't compare it again
      for (const text of ['00:02', '00:03']) {
        await page.evaluate(value => {
          document.getElementById('clock')!.textContent = value;
        }, text);
        await page.waitForTimeout(250);
      }
      expect(await page.evaluate(() => (window as any).__blinkPosts.length)).toBe(1);
      expect(await page.evaluate(() => (window as any).__blinkSummaries.length)).toBe(1);

      // 3. Looping inline-style animation on #anim does not stop another CSS edit from settling
      await page.evaluate(() => {
        let step = 0;
        const anim = document.getElementById('anim')!;
        const tick = () => {
          if ((window as any).__stopRaf) return;
          step = (step + 1) % 30;
          anim.style.transform = `translateX(${step}px)`;
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      });
      await page.waitForTimeout(900);
      expect(await page.evaluate(() => (window as any).__blinkSummaries.length)).toBe(1);
      await page.evaluate(() => {
        (window as any).__agentTurn('src/Hero.css');
        document.getElementById('app-css')!.textContent = '.card{padding:40px;color:#111;background:#dde;}';
      });
      await page.waitForTimeout(400);
      await page.evaluate(() => {
        (window as any).__stopRaf = true;
      });
      expect(await page.evaluate(() => (window as any).__blinkSummaries.length)).toBe(2);

      // 4. An element whose inline style an edit changed twice is still classified (not skipped).
      // The inline style comes from Hero.tsx, #hero's own file, so this turn edits it too.
      await page.evaluate(() => {
        (window as any).__blinkEditedFiles = ['src/Hero.css', 'src/Hero.tsx'];
        (window as any).__agentTurn('src/Hero.css');
        const hero = document.getElementById('hero')!;
        hero.style.marginTop = '12px';
        hero.style.marginTop = '24px';
        document.getElementById('app-css')!.textContent = '.card{padding:40px;color:#111;background:#dde;border:1px solid #000;}';
      });
      await page.waitForTimeout(400);
      const afterTwiceStyle = await page.evaluate(() => {
        const last = (window as any).__blinkUpdates.at(-1)?.classification;
        const all = [
          ...(last?.sideEffects || []),
          ...(last?.askedFor || []),
          ...(last?.movedAlong || []),
          ...(last?.unattributedNotChecked || [])
        ];
        return {
          summaries: (window as any).__blinkSummaries.length,
          hasHero: all.some((item: any) => item.selector?.includes('hero') || item.name === 'Hero')
        };
      });
      expect(afterTwiceStyle.summaries).toBe(3);
      expect(afterTwiceStyle.hasHero).toBe(true);
      await page.evaluate(() => {
        (window as any).__blinkEditedFiles = ['src/Hero.css'];
      });

      // 5. Keep changes while a compare is running: in-flight compare must not overwrite the kept result
      await page.evaluate(() => {
        (window as any).__blinkContextDelayMs = 250;
        (window as any).__agentTurn('src/Hero.css');
        document.getElementById('app-css')!.textContent = '.card{padding:48px;color:#111;background:#ccd;}';
      });
      await page.waitForTimeout(180); // now awaiting postBlinkContext
      await page.evaluate(async () => {
        await (window as any).__watcher.keepChanges();
      });
      await page.waitForTimeout(300);
      const afterKeep = await page.evaluate(() => ({
        summaries: (window as any).__blinkSummaries.length,
        lastSummaryStatus: (window as any).__blinkSummaries.at(-1)?.status,
        status: (window as any).__watcher.getState().classification?.status,
        askedForLen: (window as any).__watcher.getState().classification?.askedFor?.length ?? -1,
        sideEffectsLen: (window as any).__watcher.getState().classification?.sideEffects?.length ?? -1
      }));
      expect(afterKeep).toEqual({
        summaries: 4,
        lastSummaryStatus: 'no-change',
        status: 'no-change',
        askedForLen: 0,
        sideEffectsLen: 0
      });

      // 6. Query-only and #anchor route changes do NOT reset baseline; pathname pushState DOES drop in-flight compare and reset quietly
      await page.evaluate(() => {
        history.pushState({}, '', '/items?sort=desc');
        history.pushState({}, '', '/items?sort=desc#details');
      });
      await page.waitForTimeout(200);
      expect(await page.evaluate(() => (window as any).__watcher.getState().classification?.status)).toBe('no-change');

      await page.evaluate(() => {
        (window as any).__blinkContextDelayMs = 250;
        (window as any).__agentTurn('src/Hero.css');
        document.getElementById('app-css')!.textContent = '.card{padding:52px;color:#111;background:#bbc;}';
      });
      await page.waitForTimeout(180);
      await page.evaluate(() => {
        history.pushState({}, '', '/next-route?tab=2#sec');
        document.getElementById('hero')!.textContent = 'Next Route Hero';
      });
      await page.waitForTimeout(300);
      const afterRoute = await page.evaluate(() => ({
        summaries: (window as any).__blinkSummaries.length,
        lastClassification: (window as any).__blinkUpdates.at(-1)?.classification ?? null
      }));
      expect(afterRoute.summaries).toBe(4);
      expect(afterRoute.lastClassification).toBeNull();

      await page.evaluate(() => (window as any).__watcher?.stop?.());
    } finally {
      await page.close();
    }
  });

  it('handles an agent turn landing during a quiet refresh, leaked rules on quiet/CSS-animated elements, Emotion/lazy styles, carousel/hover menus, and reveal TTL', async () => {
    const page = await openTestPage();
    try {
      await page.goto(`${origin}/items`);
      await page.addScriptTag({ content: bundle });
      await installAgentTurns(page);

      await page.evaluate(async () => {
        const animStyle = document.createElement('style');
        animStyle.textContent = '@keyframes luciPulse { 0% { opacity: 0.9; } 50% { opacity: 0.4; } 100% { opacity: 0.9; } } .css-anim { animation: luciPulse 0.8s linear infinite; padding-top: 8px; } .quiet-box { padding-top: 8px; } .hero-card { padding-top: 12px; } .menu-panel { display: none; } .menu-panel.open { display: block; } .slide { transform: translateX(0px); }';
        document.head.appendChild(animStyle);

        const heroCss = document.createElement('style');
        heroCss.id = 'hero-css';
        heroCss.setAttribute('data-vite-dev-id', 'E:/proj/src/Hero.css');
        heroCss.textContent = '.hero-card { padding-top: 12px; }';
        document.head.appendChild(heroCss);

        document.body.innerHTML = [
          '<main>',
          '  <section id="hero" class="hero-card">Hero</section>',
          '  <div id="quiet-box" class="quiet-box">Quiet 1</div>',
          '  <div id="css-anim" class="css-anim">Pulsing</div>',
          '  <div id="clock">00:00</div>',
          '  <div id="carousel"><div id="slide-1" class="slide">Slide 1</div></div>',
          '  <div id="menu-wrap"><button id="menu-btn" type="button">Menu</button><div id="hover-menu" class="menu-panel">Item</div></div>',
          '</main>'
        ].join('');
        (document.getElementById('hero') as any)['__reactFiber$test'] = { type: 'section' };

        const L = (window as any).LuciCapture;
        (window as any).__posts = [];
        (window as any).__summaries = [];
        (window as any).__editedFiles = ['src/Hero.css'];
        (window as any).__slowQuietDetailOnce = false;
        (window as any).__annotations = { annotatedSelectors: ['#hero'], annotatedName: 'Hero' };
        const w = window as any;

        (window as any).__onSpec = L.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: [] },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: { enabled: true, supported: true, editTrackingActive: true, classification: null }
          },
          callbacks: {
            onExcuse: async () => {},
            onUpdateRule: async () => {},
            onSendBack: async () => {},
            onMarkReviewed: async () => {},
            onAddRule: async () => undefined,
            onCheckNow: async () => {},
            onSaveRole: async () => {},
            onKeepChanges: async () => { await (window as any).__watcher.keepChanges(); }
          }
        });

        (window as any).__watcher = L.startBlinkWatcher({
          projectDir: 'E:/proj',
          debounceMs: 60,
          stylesheetFollowupMs: 120,
          transitionCapMs: 50,
          rafCapMs: 50,
          fontsCapMs: 50,
          imgCapMs: 50,
          inputGuardMs: 250,
          getFrameworkDetails: async (el: Element) => {
            if ((window as any).__slowQuietDetailOnce && el.id === 'clock') {
              (window as any).__slowQuietDetailOnce = false;
              (window as any).__agentTurn('src/Hero.tsx');
              document.getElementById('hero')!.style.paddingTop = '20px';
              await new Promise(r => setTimeout(r, 80));
            }
            const id = el.id;
            const file = id === 'hero'
              ? 'E:/proj/src/Hero.tsx'
              : id === 'quiet-box'
                ? 'E:/proj/src/QuietBox.tsx'
                : id === 'css-anim'
                  ? 'E:/proj/src/CssAnim.tsx'
                  : 'E:/proj/src/Other.tsx';
            return {
              components: [id || 'Item'],
              source: { file, line: 1 },
              componentFiles: [file]
            };
          },
          getAnnotations: () => (window as any).__annotations,
          bridge: {
            getBlinkContext: async () => ({
              supported: true,
              framework: 'react',
              buildSystem: 'vite',
              editTracking: { active: true, agents: ['claude'], turnEnd: true, gateStop: false },
              serverBaselineAt: w.__serverNow
            }),
            getBlinkRecords: async () => ({ serverNow: w.__serverNow, records: w.__records }),
            postBlinkContext: async (body: any) => {
              const compare = body.mode === 'compare';
              if (compare) (window as any).__posts.push(body);
              return {
                ...(compare ? {} : { serverNow: w.__serverNow, records: w.__records }),
                editedFiles: (window as any).__editedFiles,
                externalEditedFiles: [],
                sharedFileEdited: null,
                singleComponentStylesheets: ['src/Hero.css'],
                noRecords: false,
                guardError: false,
                editTrackingActive: true
              };
            },
            postBlinkSummary: async (body: unknown) => {
              (window as any).__summaries.push(body);
              return { ok: true };
            }
          },
          onUpdate: (st: any) => {
            (window as any).__onSpec.update({
              blink: {
                enabled: true,
                supported: st.supported,
                disconnected: st.disconnected,
                editTrackingActive: st.editTrackingActive,
                classification: st.classification,
                peekStylesByKey: st.peekStylesByKey
              }
            });
          }
        });

        await (window as any).__watcher.run();
        (window as any).__posts.length = 0;
        (window as any).__summaries.length = 0;
      });

      // 1. Quiet change on #quiet-box marks it animatedQuiet (0 posts)
      await page.evaluate(() => {
        document.getElementById('quiet-box')!.textContent = 'Quiet 2';
      });
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => (window as any).__posts.length)).toBe(0);

      // 2. A turn that ends during a quiet refresh discards that snapshot and runs 1 compare against the old baseline
      await page.evaluate(() => {
        (window as any).__editedFiles = ['src/Hero.tsx'];
        (window as any).__slowQuietDetailOnce = true;
        document.getElementById('clock')!.textContent = '00:01';
      });
      await expect.poll(async () => page.evaluate(() => (window as any).__posts.length), { timeout: 5_000 }).toBe(1);
      await page.waitForTimeout(200);
      const afterQuietRace = await page.evaluate(() => ({
        posts: (window as any).__posts.length,
        summaries: (window as any).__summaries.length,
        askedFor: (window as any).__watcher.getState().classification?.askedFor?.map((x: any) => x.selector) ?? []
      }));
      expect(afterQuietRace.posts).toBe(1);
      expect(afterQuietRace.summaries).toBe(1);
      expect(afterQuietRace.askedFor).toContain('#hero');

      // Reset inline style via keepChanges before CSS leak check
      await page.evaluate(async () => {
        document.getElementById('hero')!.style.paddingTop = '';
        await (window as any).__watcher.keepChanges();
        (window as any).__posts.length = 0;
        (window as any).__summaries.length = 0;
        // Trigger another quiet change on #quiet-box so #quiet-box is animatedQuiet in the baseline right before CSS edit
        document.getElementById('quiet-box')!.textContent = 'Quiet 3';
      });
      await page.waitForTimeout(250);
      expect(await page.evaluate(() => (window as any).__posts.length)).toBe(0);

      // 3. Leaked rule onto #quiet-box (changed quietly earlier) AND #css-anim (running CSS animation) is a Side effect, never "Only the changes you asked for."
      await page.evaluate(() => {
        (window as any).__editedFiles = ['src/Hero.css'];
        (window as any).__agentTurn('src/Hero.css');
        document.getElementById('hero-css')!.textContent = '.hero-card { padding-top: 28px; } .quiet-box { padding-top: 28px; } .css-anim { padding-top: 30px; }';
      });
      await expect.poll(async () => page.evaluate(() => (window as any).__posts.length), { timeout: 5_000 }).toBe(1);
      const leakState = await page.evaluate(() => {
        const c = (window as any).__watcher.getState().classification;
        return {
          status: c?.status,
          summaryLine: c?.summaryLine,
          sideEffects: c?.sideEffects?.map((s: any) => s.selector) ?? [],
          askedFor: c?.askedFor?.map((a: any) => a.selector) ?? []
        };
      });
      expect(leakState.status).toBe('side-effects');
      expect(leakState.summaryLine).not.toBe('Only the changes you asked for.');
      expect(leakState.askedFor).toContain('#hero');
      expect(leakState.sideEffects).toContain('#quiet-box');
      expect(leakState.sideEffects).toContain('#css-anim');
      const pill = page.locator('[data-part="result-pill"]');
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toContain('2 side effects');

      // 4. Inserted <style data-emotion>, lazily added style[data-vite-dev-id], and first-time .tsx/.css loads post nothing, keep earlier result, and keep input guard
      await page.evaluate(async () => {
        (window as any).__posts.length = 0;
        (window as any).__summaries.length = 0;
        document.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }));
        const emo = document.createElement('style');
        emo.setAttribute('data-emotion', 'css');
        emo.textContent = '.emo-1 { color: red; }';
        document.head.appendChild(emo);

        const lazyDev = document.createElement('style');
        lazyDev.setAttribute('data-vite-dev-id', 'E:/proj/src/LazyPanel.css');
        lazyDev.textContent = '.lazy-panel { padding: 16px; }';
        document.head.appendChild(lazyDev);

        await fetch('/src/LazyChunk.tsx');
        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = '/src/lazy.css';
        document.head.appendChild(link);
      });
      await page.waitForTimeout(400);
      const afterNonHmrStyles = await page.evaluate(() => ({
        posts: (window as any).__posts.length,
        summaries: (window as any).__summaries.length,
        status: (window as any).__watcher.getState().classification?.status,
        sideEffectCount: (window as any).__watcher.getState().classification?.sideEffects?.length ?? 0
      }));
      expect(afterNonHmrStyles).toEqual({
        posts: 0,
        summaries: 0,
        status: 'side-effects',
        sideEffectCount: 2
      });
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toContain('2 side effects');

      // 5. Carousel slide and hover menu keep the earlier result on screen (not only "0 posts")
      await page.evaluate(() => {
        document.getElementById('slide-1')!.style.transform = 'translateX(-120px)';
        document.getElementById('menu-btn')!.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
        document.getElementById('hover-menu')!.classList.add('open');
        const item = document.createElement('div');
        item.textContent = 'Menu Item 2';
        document.getElementById('hover-menu')!.appendChild(item);
      });
      await page.waitForTimeout(400);
      const afterCarouselAndMenu = await page.evaluate(() => ({
        posts: (window as any).__posts.length,
        summaries: (window as any).__summaries.length,
        status: (window as any).__watcher.getState().classification?.status,
        sideEffects: (window as any).__watcher.getState().classification?.sideEffects?.map((s: any) => s.selector) ?? []
      }));
      expect(afterCarouselAndMenu.posts).toBe(0);
      expect(afterCarouselAndMenu.summaries).toBe(0);
      expect(afterCarouselAndMenu.status).toBe('side-effects');
      expect(afterCarouselAndMenu.sideEffects).toEqual(['#quiet-box', '#css-anim']);
      expect((await pill.locator('[data-part="result-text"]').textContent())?.trim()).toContain('2 side effects');

      await page.evaluate(() => (window as any).__watcher?.stop?.());
    } finally {
      await page.close();
    }
  });

  it('on a non-Vite stack, adds "Changes not checked" only after a hot reload, not for menus, routes or new styles', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.goto(`${origin}/`);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(async () => {
        const L = (window as any).LuciCapture;
        const first = document.createElement('link');
        first.rel = 'stylesheet';
        first.href = '/app.css?v=1';
        first.id = 'app-css';
        document.head.appendChild(first);
        (window as any).__watcher = L.startBlinkWatcher({
          doc: document,
          debounceMs: 50,
          bridge: {
            getBlinkContext: async () => ({
              supported: false,
              framework: 'next',
              buildSystem: 'webpack',
              editTracking: { active: false, agents: [] },
              serverBaselineAt: 1000
            }),
            postBlinkContext: async () => { throw new Error('no posts on unsupported stacks'); },
            postBlinkSummary: async () => ({ ok: true })
          },
          onUpdate: () => {}
        });
        await (window as any).__watcher.run();
      });
      const marked = () => page.evaluate(() => (window as any).__watcher.getState().classification?.changesNotChecked ?? false);

      // A client route change, an Emotion menu, a lazy stylesheet and a cache-busted file stay quiet
      await page.evaluate(async () => {
        history.pushState({}, '', '/settings');
        const emotion = document.createElement('style');
        emotion.setAttribute('data-emotion', 'css');
        emotion.textContent = '.menu { padding: 8px; }';
        document.head.appendChild(emotion);
        const lazy = document.createElement('link');
        lazy.rel = 'stylesheet';
        lazy.href = '/lazy.css?v=1';
        document.head.appendChild(lazy);
        await new Promise(resolve => lazy.addEventListener('load', resolve, { once: true }));
        await fetch('/chunk.js?t=1764900000000');
        lazy.remove();
        emotion.remove();
      });
      await page.waitForTimeout(250);
      expect(await marked()).toBe(false);

      // The same stylesheet replaced by a copy with a new query is a hot reload
      await page.evaluate(async () => {
        const old = document.getElementById('app-css') as HTMLLinkElement;
        const next = old.cloneNode() as HTMLLinkElement;
        next.href = '/app.css?v=2';
        old.after(next);
        await new Promise(resolve => next.addEventListener('load', resolve, { once: true }));
        old.remove();
      });
      await expect.poll(marked, { timeout: 5_000 }).toBe(true);
      await page.evaluate(() => (window as any).__watcher.stop());
    } finally {
      await page.close();
    }
  });

  it('expires pending View on spec reveal after 5 seconds so a later re-check cannot open a popover', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.clock.install();
      await page.goto(`${origin}/`);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => {
        const el = document.createElement('div');
        el.id = 'late-card';
        el.textContent = 'Late Card';
        document.body.appendChild(el);

        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__onSpecHandle = L.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: [] },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop
          }
        });
      });
      await page.clock.runFor(50);

      // Request reveal before #late-card is in components, then advance past 5000ms TTL
      await page.evaluate(() => {
        (window as any).__onSpecHandle.revealPins({ selector: '#late-card', openPopover: true });
      });
      await page.clock.runFor(5200);

      await page.evaluate(() => {
        (window as any).__onSpecHandle.update({
          state: {
            version: 1,
            taskKey: 't',
            updatedAt: '2026-12-05T00:01:00.000Z',
            widths: [1280],
            components: [{
              id: 'late-1',
              name: 'LateCard',
              selector: '#late-card',
              page: '/',
              state: 'on-spec',
              ruleFile: '.luci/design/late.design.md',
              checkedAt: '2026-12-05T00:01:00.000Z',
              widthsChecked: [1280],
              matches: 1,
              differences: [],
              fixRounds: 0,
              needsHuman: false
            }]
          }
        });
      });
      await page.clock.runFor(50);
      expect(await page.locator('[data-part="on-spec-popover"]').count()).toBe(0);

      // Within 5000ms TTL, a subsequent revealPins resolves and opens the popover
      await page.evaluate(() => {
        (window as any).__onSpecHandle.update({
          state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:02:00.000Z', widths: [1280], components: [] }
        });
      });
      await page.clock.runFor(50);
      await page.evaluate(() => {
        (window as any).__onSpecHandle.revealPins({ selector: '#late-card', openPopover: true });
      });
      await page.clock.runFor(1000);
      await page.evaluate(() => {
        (window as any).__onSpecHandle.update({
          state: {
            version: 1,
            taskKey: 't',
            updatedAt: '2026-12-05T00:02:10.000Z',
            widths: [1280],
            components: [{
              id: 'late-1',
              name: 'LateCard',
              selector: '#late-card',
              page: '/',
              state: 'on-spec',
              ruleFile: '.luci/design/late.design.md',
              checkedAt: '2026-12-05T00:02:10.000Z',
              widthsChecked: [1280],
              matches: 1,
              differences: [],
              fixRounds: 0,
              needsHuman: false
            }]
          }
        });
      });
      await page.clock.runFor(50);
      await page.locator('[data-part="on-spec-popover"]').waitFor();
    } finally {
      await page.close();
    }
  });

  it('Keep changes is hidden on no-change and visible when there is a result', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    try {
      await page.setContent('<button id="btn">Save</button>');
      await page.addScriptTag({ content: bundle });
      const specState = makeSpecState([makeSpecComponent('btn', 'on-spec')]);
      await page.evaluate((initialSpecState) => {
        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__handle = L.mountOnSpec({
          initial: {
            state: initialSpecState,
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: {
              enabled: true,
              supported: true,
              editTrackingActive: true,
              classification: null
            }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop,
            onKeepChanges: noop
          }
        });
      }, specState);

      await clickBlink(page);
      await page.locator('[data-tab="changes"]').click();
      const keepBtn = page.locator('[data-action="keep-changes"]');
      expect(await keepBtn.count()).toBe(0);

      // Explicit no-change status also hides Keep changes
      await page.evaluate(() => {
        (window as any).__handle.update({
          blink: {
            enabled: true,
            supported: true,
            editTrackingActive: true,
            classification: {
              status: 'no-change',
              summaryLine: 'No visible change on this page.',
              changesNotChecked: false,
              partlyChecked: false,
              canShowCleanLine: false,
              sideEffects: [],
              askedFor: [],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect(await keepBtn.count()).toBe(0);

      // Visible when there is a result (clean, side-effects, or not-checked)
      for (const status of ['clean', 'side-effects', 'not-checked'] as const) {
        await page.evaluate((st) => {
          (window as any).__handle.update({
            blink: {
              enabled: true,
              supported: true,
              editTrackingActive: true,
              classification: {
                status: st,
                summaryLine: 'Result',
                changesNotChecked: st === 'not-checked',
                partlyChecked: false,
                canShowCleanLine: st === 'clean',
                sideEffects: [],
                askedFor: [{ name: 'Save', selector: '#btn', structuralKey: 'k1', sourceFile: 'src/Btn.tsx' }],
                movedAlong: [],
                externalNotChecked: [],
                unattributedNotChecked: []
              }
            }
          });
        }, status);
        expect(await keepBtn.count()).toBe(1);
      }

      // Hidden again when disconnected or unsupported
      await page.evaluate(() => {
        (window as any).__handle.update({
          blink: {
            enabled: true,
            supported: true,
            disconnected: true,
            editTrackingActive: true,
            classification: {
              status: 'clean',
              summaryLine: 'Only the changes you asked for.',
              changesNotChecked: false,
              partlyChecked: false,
              canShowCleanLine: true,
              sideEffects: [],
              askedFor: [{ name: 'Save', selector: '#btn', structuralKey: 'k1', sourceFile: 'src/Btn.tsx' }],
              movedAlong: [],
              externalNotChecked: [],
              unattributedNotChecked: []
            }
          }
        });
      });
      expect(await keepBtn.count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('groups A1 untraced style changes by file with singular, plural, and two-file headings while preserving non-A1 heading', async () => {
    const page = await openTestPage();
    try {
      const mountWith = async (unattributedNotChecked: any[], unattributedMessage?: string) => {
        await page.evaluate(({ items, msg }) => {
          const L = (window as any).LuciCapture;
          const noop = async () => {};
          if ((window as any).__handle) {
            (window as any).__handle.update({
              blink: {
                enabled: true,
                supported: true,
                editTrackingActive: true,
                classification: {
                  status: 'not-checked',
                  summaryLine: null,
                  changesNotChecked: true,
                  partlyChecked: false,
                  canShowCleanLine: false,
                  sideEffects: [],
                  askedFor: [],
                  movedAlong: [],
                  externalNotChecked: [],
                  unattributedNotChecked: items,
                  ...(msg ? { unattributedMessage: msg } : {})
                }
              }
            });
            return;
          }
          (window as any).__handle = L.mountOnSpec({
            initial: {
              state: { version: 1, taskKey: 't', updatedAt: '2026-12-08T00:00:00.000Z', widths: [1280], components: [] },
              rulesMeta: {},
              report: '',
              settings: { blockDone: true, hoverBadge: false },
              profile: { role: 'Designer', saved: true },
              blink: {
                enabled: true,
                supported: true,
                editTrackingActive: true,
                classification: {
                  status: 'not-checked',
                  summaryLine: null,
                  changesNotChecked: true,
                  partlyChecked: false,
                  canShowCleanLine: false,
                  sideEffects: [],
                  askedFor: [],
                  movedAlong: [],
                  externalNotChecked: [],
                  unattributedNotChecked: items,
                  ...(msg ? { unattributedMessage: msg } : {})
                }
              }
            },
            callbacks: {
              onExcuse: noop,
              onUpdateRule: noop,
              onSendBack: noop,
              onMarkReviewed: noop,
              onAddRule: async () => undefined,
              onCheckNow: noop,
              onSaveRole: noop,
              onKeepChanges: noop
            }
          });
        }, { items: unattributedNotChecked, msg: unattributedMessage });
      };

      // Singular (1 A1 change in src/Card.css)
      await mountWith([{
        name: 'Card 2',
        selector: '#c2',
        structuralKey: 'k-c2',
        untracedFile: 'src/Card.css',
        reason: "Luci can't check this style change from src/Card.css yet."
      }]);
      await clickBlink(page);
      await page.locator('[data-part="changes-panel"]').waitFor();
      expect(await page.locator('[data-part="changes-panel"] .os-changes-heading').allInnerTexts()).toEqual([
        "1 change not checked. Luci can't check this style change from src/Card.css yet."
      ]);
      expect(await page.locator('[data-part="changes-panel"]').innerText()).not.toContain("couldn't tell which file");

      // Plural + two files + non-A1 unchanged
      await mountWith([
        {
          name: 'Card 2',
          selector: '#c2',
          structuralKey: 'k-c2',
          untracedFile: 'src/Card.css',
          reason: "Luci can't check this style change from src/Card.css yet."
        },
        {
          name: 'Card 3',
          selector: '#c3',
          structuralKey: 'k-c3',
          untracedFile: 'src/Card.css',
          reason: "Luci can't check this style change from src/Card.css yet."
        },
        {
          name: 'Badge 1',
          selector: '#b1',
          structuralKey: 'k-b1',
          untracedFile: 'src/Badge.css',
          reason: "Luci can't check this style change from src/Badge.css yet."
        },
        {
          name: 'Unknown',
          selector: '#unk',
          structuralKey: 'k-unk'
        }
      ], "1 change not checked. Luci couldn't tell which file it came from.");
      expect(await page.locator('[data-part="changes-panel"] .os-changes-heading').allInnerTexts()).toEqual([
        "2 changes not checked. Luci can't check these style changes from src/Card.css yet.",
        "1 change not checked. Luci can't check this style change from src/Badge.css yet.",
        "1 change not checked. Luci couldn't tell which file it came from."
      ]);
    } finally {
      await page.close();
    }
  });
});

describe('Hand re-test fixes (9 Dec)', { timeout: 60_000 }, () => {
  it('re-test S-5: the On spec, Changes and Figma panels load the devtool compact settings (32px buttons, small text)', async () => {
    const page = await openTestPage();
    try {
      const classification: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: BLINK_TEXT.headingSideEffects(1),
        changesNotChecked: false,
        partlyChecked: false,
        canShowCleanLine: false,
        sideEffects: [{
          name: 'Side Card',
          selector: '#side-card',
          structuralKey: 'k-side',
          kind: 'rule',
          reason: BLINK_TEXT.sharedComponentM1('SharedCard'),
          sourceFile: 'src/SharedCard.tsx',
          descendantCount: 0
        }],
        askedFor: [{ name: 'Primary CTA', selector: '#asked-btn', structuralKey: 'k-asked', sourceFile: 'src/Button.tsx' }],
        movedAlong: [],
        externalNotChecked: [],
        unattributedNotChecked: []
      };
      await page.evaluate(({ comps, cls }) => {
        const L = (window as any).LuciCapture;
        const noop = async () => {};
        (window as any).__handle = L.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: comps },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true },
            blink: { enabled: true, supported: true, editTrackingActive: true, classification: cls },
            figma: {
              status: { matched: 0, matchedRules: [], layersCount: 1, unmatchedLayersCount: 0, unconfirmedTokensCount: 0 },
              questions: [],
              pendingDiff: {
                fileKey: 'f',
                at: '2026-12-05T00:00:00.000Z',
                items: [{ id: 'i1', kind: 'component', label: 'A', summary: 'x', decision: 'pending', details: [] }]
              },
              layerSizes: {}
            }
          },
          callbacks: {
            onExcuse: noop,
            onUpdateRule: noop,
            onSendBack: noop,
            onMarkReviewed: noop,
            onAddRule: async () => undefined,
            onCheckNow: noop,
            onSaveRole: noop,
            onKeepChanges: noop
          }
        });
      }, { comps: [makeSpecComponent('d1', 'drift', true)], cls: classification });
      await clickBlink(page);
      await page.locator('[data-part="on-spec-panel"]').waitFor();

      /** Buttons in the open tab that take the surface's default size, and the panel's text size. */
      const measure = () => page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const panel = root.querySelector('[data-part="on-spec-panel"]') as HTMLElement;
        const themed = root.querySelector('.luci-theme') as HTMLElement;
        const probe = document.createElement('span');
        probe.className = 't-small';
        themed.appendChild(probe);
        const small = getComputedStyle(probe);
        const want = { size: small.fontSize, line: small.lineHeight };
        probe.remove();
        const own = /\b(btn-sm|btn-md|btn-lg|btn-link|btn-danger-text|os-comp-link|os-pill|os-pin|os-group-toggle)\b/;
        const buttons = Array.from(panel.querySelectorAll('button'))
          .filter(b => b.offsetParent !== null && !own.test(b.className))
          .map(b => ({ label: (b.getAttribute('aria-label') ?? b.textContent ?? '').trim(), height: b.getBoundingClientRect().height }));
        const text = getComputedStyle(panel);
        return { want, got: { size: text.fontSize, line: text.lineHeight }, buttons };
      });

      for (const tab of ['on-spec', 'changes', 'figma'] as const) {
        await page.locator(`[data-tab="${tab}"]`).click();
        const m = await measure();
        expect(m.buttons.length, `${tab}: has buttons at the surface's size`).toBeGreaterThan(0);
        for (const b of m.buttons) expect(b.height, `${tab}: "${b.label}" is 32px high`).toBe(32);
        expect(m.got, `${tab}: panel text uses the small token`).toEqual(m.want);
      }
    } finally {
      await page.close();
    }
  });
});

describe('Hand re-test fixes (Batch 8)', { timeout: 120_000 }, () => {
  it('re-test S-7: Re-check goes Re-check icon, kit spinner, Checked icon (2 s), Re-check disabled (3 s), Re-check; on failure the Failed icon in the Drift look (3 s), then Re-check, light and dark', async () => {
    const page = await openTestPage();
    try {
      await page.evaluate((comps) => {
        const w = window as any;
        const noop = async () => {};
        w.__mode = 'ok';
        w.__release = () => {};
        w.__handle = w.LuciCapture.mountOnSpec({
          initial: {
            state: { version: 1, taskKey: 't', updatedAt: '2026-12-05T00:00:00.000Z', widths: [1280], components: comps },
            rulesMeta: {},
            report: '',
            settings: { blockDone: true, hoverBadge: false },
            profile: { role: 'Designer', saved: true }
          },
          callbacks: {
            onExcuse: noop, onUpdateRule: noop, onSendBack: noop, onMarkReviewed: noop, onAddRule: async () => undefined, onSaveRole: noop,
            onCheckNow: () => new Promise<void>((resolve, reject) => {
              w.__release = () => (w.__mode === 'fail' ? reject(new Error('Check failed')) : resolve());
            })
          }
        });
      }, [makeSpecComponent('d1', 'drift')]);
      await clickBlink(page);
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      await page.locator('[data-part="on-spec-row"] .os-badge[data-state="drift"]').waitFor();

      /** The Re-check button as a person sees it, plus the Drift badge fill and icon to compare with. */
      const read = () => page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const btn = root.querySelector('[data-action="check-now"]') as HTMLButtonElement;
        const svg = btn.querySelector('svg');
        const badge = root.querySelector('[data-part="on-spec-row"] .os-badge[data-state="drift"]')!;
        const doneProbe = document.createElement('button');
        doneProbe.className = 'btn-secondary btn-sm btn-icon os-btn-done';
        root.querySelector('.os-head-actions')!.appendChild(doneProbe);
        const done = { fill: getComputedStyle(doneProbe).backgroundColor, text: getComputedStyle(doneProbe).color };
        doneProbe.remove();
        const icon = /lucide-(rotate-ccw|circle-check|triangle-alert)\b/.exec(svg?.getAttribute('class') ?? '')?.[1] ?? (svg ? 'other' : 'none');
        return {
          state: btn.getAttribute('data-check-state'),
          icon,
          svgCount: btn.querySelectorAll('svg').length,
          spinner: btn.querySelectorAll('[data-part="button-spinner"]').length,
          spinnerShown: (() => { const s = btn.querySelector('[data-part="button-spinner"]'); if (!s) return false; const r = s.getBoundingClientRect(); return r.width > 0 && r.height > 0; })(),
          disabled: btn.disabled,
          busy: btn.getAttribute('aria-busy'),
          name: btn.getAttribute('aria-label'),
          tip: btn.getAttribute('data-tip') ?? btn.getAttribute('title'),
          fill: getComputedStyle(btn).backgroundColor,
          text: getComputedStyle(btn).color,
          iconColor: svg ? getComputedStyle(svg).color : null,
          drift: { fill: getComputedStyle(badge).backgroundColor, icon: getComputedStyle(badge.querySelector('svg')!).color },
          done,
          alert: (root.querySelector('[data-part="on-spec-panel"] [role="alert"]')?.textContent ?? '').trim()
        };
      });
      type R = Awaited<ReturnType<typeof read>>;
      const failing: string[] = [];
      const want = (where: string, r: R, exp: Partial<Record<keyof R, unknown>>) => {
        for (const [k, v] of Object.entries(exp)) {
          if (r[k as keyof R] !== v) failing.push(`${where}: ${k} ${JSON.stringify(r[k as keyof R])}, expected ${JSON.stringify(v)}`);
        }
      };
      /** Wait for the next state and return how long it took, in ms. */
      const waitState = async (state: string, from: number) => {
        try {
          await page.locator(`[data-action="check-now"][data-check-state="${state}"]`).waitFor({ timeout: 8_000 });
        } catch {
          failing.push(`the "${state}" state never showed (state is ${await btn.getAttribute('data-check-state')})`);
        }
        return Date.now() - from;
      };
      const btn = page.locator('[data-action="check-now"]');

      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('.luci-theme')!.setAttribute('data-theme', t), theme);
        await page.waitForTimeout(300);

        // Success
        want(`${theme} idle`, await read(), { state: 'idle', icon: 'rotate-ccw', svgCount: 1, spinner: 0, disabled: false, name: 'Re-check', tip: 'Re-run On spec checks right now' });
        await page.evaluate(() => { (window as any).__mode = 'ok'; });
        await btn.click();
        await waitState('checking', Date.now());
        const checking = await read();
        want(`${theme} checking`, checking, { icon: 'none', svgCount: 0, spinner: 1, spinnerShown: true, disabled: true, busy: 'true', name: 'Checking' });
        await page.evaluate(() => (window as any).__release());
        await waitState('done', Date.now());
        const t0 = Date.now();
        // Let the fill's colour transition finish before reading it
        await page.waitForTimeout(400);
        const done = await read();
        want(`${theme} checked`, done, { icon: 'circle-check', spinner: 0, name: 'Checked', fill: done.done.fill, text: done.done.text });
        const shownChecked = await waitState('cooldown', t0);
        if (shownChecked < 1700 || shownChecked > 2600) failing.push(`${theme}: Checked showed for ${shownChecked} ms (expected about 2000)`);
        const t1 = Date.now();
        want(`${theme} Re-check disabled`, await read(), { icon: 'rotate-ccw', spinner: 0, disabled: true, name: 'Re-check', tip: 'Re-run On spec checks right now' });
        const shownDisabled = await waitState('idle', t1);
        if (shownDisabled < 2700 || shownDisabled > 3600) failing.push(`${theme}: Re-check stayed disabled for ${shownDisabled} ms (expected about 3000)`);
        want(`${theme} idle again`, await read(), { icon: 'rotate-ccw', disabled: false, name: 'Re-check' });

        // Failure
        await page.evaluate(() => { (window as any).__mode = 'fail'; });
        await btn.click();
        await waitState('checking', Date.now());
        await page.evaluate(() => (window as any).__release());
        await waitState('failed', Date.now());
        const t2 = Date.now();
        await page.waitForTimeout(400);
        const failed = await read();
        want(`${theme} failed`, failed, { icon: 'triangle-alert', svgCount: 1, spinner: 0, name: 'Re-check', tip: 'Re-run On spec checks right now', fill: failed.drift.fill, iconColor: failed.drift.icon, alert: 'Check failed' });
        const shownFailed = await waitState('idle', t2);
        if (shownFailed < 2700 || shownFailed > 3600) failing.push(`${theme}: Failed showed for ${shownFailed} ms (expected about 3000)`);
        want(`${theme} idle after failed`, await read(), { icon: 'rotate-ccw', disabled: false, name: 'Re-check' });
      }
      expect(failing).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('re-test U-3: Dev Settings, every On/Off toggle has its title left, the toggle right and the description under the title; settings 16 apart, sections 32 apart, dividers between the main sections only, heading-size section titles, Tool preferences content indented 16; the Updates card and Keys list keep their look, light and dark', async () => {
    const page = await openTestPage();
    try {
      await page.evaluate(() => {
        const L = (window as any).LuciCapture;
        const status = {
          currentVersion: '0.8.2', latestVersion: '0.8.2', updateAvailable: false, dismissed: false, checkedAt: null, releaseNotes: null,
          releaseUrl: 'https://example.com', preferences: { check: true, auto: false, dismissedVersion: null },
          install: { kind: 'npm', canSelfUpdate: true, command: 'npm install -g @luci-dev/cli' }
        };
        const spec = { blockDone: true, hoverBadge: false, hooks: [], hookFiles: [], hookErrors: [] };
        L.mountToolbar({
          modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: 'Capture' }], onSelect: () => {} },
          blinkSettings: { editTrackingActive: true, supported: true },
          onSpecSettings: {
            getSettings: async () => spec, setSettings: async () => spec,
            getProfile: async () => ({ role: 'Designer', saved: true }), setRole: async () => ({ role: 'Designer', saved: true })
          },
          updates: { getStatus: async () => status, checkNow: async () => status, setSettings: async () => status, applyUpdate: async () => ({ ok: true, command: '', message: '' }) }
        });
      });
      await page.locator('button.menu-btn').click();
      const settings = page.locator('[data-part="settings"]');
      await settings.locator('[data-part="updates-check-toggle"]').waitFor();
      await settings.locator('[data-part="on-spec-hover-badge-toggle"]').waitFor();

      const TOGGLES: [string, string, string | null][] = [
        ['on-spec-block-done', 'Stop agent when components drift', null],
        ['on-spec-hover-badge-toggle', 'Show On spec badge on hover', 'Off by default. Shows a small calm chip when hovering checked components.'],
        ['side-effect-check-setting', 'Side effect check', 'Watches for changes outside the files your agent edited.'],
        ['updates-check-toggle', 'Check for updates', 'Checks npm and GitHub Releases once a day. Zero telemetry.'],
        ['updates-auto-toggle', 'Auto-update CLI', 'Off by default. When On, `luci serve` and `luci init` update the global CLI automatically.'],
        ['after-edit-blink', 'After-Edit Blink', 'Briefly highlights noted elements when code updates, with a Before/After peek toggle.']
      ];
      /** Layout of the settings panel as a person sees it. */
      const read = (toggles: typeof TOGGLES) => page.evaluate((list) => {
        const root = document.querySelector('luci-toolbar')!.shadowRoot!;
        const panel = root.querySelector('[data-part="settings"]') as HTMLElement;
        const box = (el: Element) => el.getBoundingClientRect();
        /** The innermost element whose own text is exactly `text`. */
        const byText = (scope: Element, text: string) => Array.from(scope.querySelectorAll('*'))
          .filter(el => (el.textContent ?? '').trim() === text && !Array.from(el.children).some(c => (c.textContent ?? '').trim() === text))[0] ?? null;
        const toggles = list.map(([part, title, desc]) => {
          const el = panel.querySelector(`[data-part="${part}"]`);
          if (!el) return { part, missing: true };
          const seg = el.querySelector('.seg')!;
          const t = byText(el, title);
          const d = desc ? byText(el, desc) : null;
          const row = seg.parentElement!;
          const rowCs = getComputedStyle(row);
          return {
            part, missing: false,
            seg: box(seg), title: t ? box(t) : null, desc: d ? box(d) : null,
            rowRight: box(row).right - parseFloat(rowCs.paddingRight),
            panelRight: box(panel).right - parseFloat(getComputedStyle(panel).paddingRight)
          };
        });
        const probe = document.createElement('span');
        probe.className = 't-heading';
        panel.appendChild(probe);
        const hcs = getComputedStyle(probe);
        const heading = `${hcs.fontSize} ${hcs.lineHeight} ${hcs.fontWeight}`;
        probe.remove();
        const headings = ['On spec', 'Updates', 'Tool preferences'].map(text => {
          const el = byText(panel, text);
          const cs = el ? getComputedStyle(el) : null;
          return { text, font: cs ? `${cs.fontSize} ${cs.lineHeight} ${cs.fontWeight}` : 'missing' };
        });
        const part = (p: string) => panel.querySelector(`[data-part="${p}"]`);
        const sections = [
          ['Appearance', part('appearance-settings')],
          ['On spec', part('on-spec-settings')],
          ['Side effect check', part('side-effect-check-setting')],
          ['Updates', part('updates-settings')],
          ['Tool preferences', panel.querySelector('.setting-tools-header')]
        ] as const;
        const sectionGaps = sections.slice(1).map(([name, el], i) => ({ name, gap: el && sections[i]![1] ? Math.round(box(el).top - box(sections[i]![1]!).bottom) : null }));
        const onSpec = part('on-spec-settings')!;
        const onSpecKids = Array.from(onSpec.children);
        const settingGaps = onSpecKids.slice(1).map((el, i) => Math.round(box(el).top - box(onSpecKids[i]!).bottom));
        const upd = part('updates-settings')!;
        const updKids = Array.from(upd.children).filter(el => box(el).height > 0);
        const updGaps = updKids.slice(1).map((el, i) => Math.round(box(el).top - box(updKids[i]!).bottom));
        const tabs = panel.querySelector('.tool-tabs')!;
        const body = panel.querySelector('.tool-settings-body');
        const bodyKids = body ? Array.from(body.children).filter(el => box(el).height > 0) : [];
        const look = (el: Element | null) => {
          if (!el) return null;
          const cs = getComputedStyle(el);
          return `${cs.backgroundColor} | ${cs.padding} | ${cs.borderRadius} | ${cs.borderTopWidth} ${cs.borderTopStyle}`;
        };
        return {
          toggles, heading, headings, sectionGaps, settingGaps, updGaps,
          dividers: panel.querySelectorAll('hr.settings-divider').length,
          indent: bodyKids[0] ? Math.round(box(bodyKids[0]).left - box(tabs).left) : null,
          bodyGaps: bodyKids.slice(1).map((el, i) => Math.round(box(el).top - box(bodyKids[i]!).bottom)),
          updCard: look(part('updates-status')),
          keys: look(part('keys'))
        };
      }, toggles);

      const failing: string[] = [];
      const near = (a: number, b: number) => Math.abs(a - b) <= 1;
      const looks: Record<string, { updCard: string | null; keys: string | null }> = {};
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => {
          for (const el of Array.from(document.querySelector('luci-toolbar')!.shadowRoot!.querySelectorAll('.luci-theme'))) el.setAttribute('data-theme', t);
        }, theme);
        await page.waitForTimeout(300);
        const check = (r: Awaited<ReturnType<typeof read>>, tab: string) => {
          for (const t of r.toggles) {
            const w = `${theme} ${t.part}`;
            if (t.missing || !('seg' in t)) { failing.push(`${w}: not shown on the ${tab} tab`); continue; }
            if (!t.title) { failing.push(`${w}: title not found`); continue; }
            if (!(t.title.right <= t.seg.left)) failing.push(`${w}: title (ends ${Math.round(t.title.right)}) is not left of the toggle (starts ${Math.round(t.seg.left)})`);
            if (!(t.title.top < t.seg.bottom && t.title.bottom > t.seg.top)) failing.push(`${w}: title (${Math.round(t.title.top)}..${Math.round(t.title.bottom)}) is not beside the toggle (${Math.round(t.seg.top)}..${Math.round(t.seg.bottom)})`);
            if (!near(t.seg.right, t.rowRight)) failing.push(`${w}: toggle ends at ${Math.round(t.seg.right)}, the row ends at ${Math.round(t.rowRight)}`);
            if (t.desc) {
              const gap = Math.round(t.desc.top - t.title.bottom);
              if (gap !== 4) failing.push(`${w}: description ${gap}px under the title (expected space-4)`);
              if (!near(t.desc.left, t.title.left)) failing.push(`${w}: description starts at ${Math.round(t.desc.left)}, title at ${Math.round(t.title.left)}`);
              if (!(t.desc.right <= t.seg.left)) failing.push(`${w}: description runs under the toggle`);
            }
          }
        };
        // On the Capture tab (the panel's own tool): every toggle outside the Tool preferences tabs
        const capture = await read(TOGGLES.filter(t => t[0] !== 'after-edit-blink'));
        check(capture, 'Capture');
        looks[theme] = { updCard: capture.updCard, keys: capture.keys };
        if (capture.dividers !== 4) failing.push(`${theme}: ${capture.dividers} divider lines in Dev Settings (expected 4, between the main sections)`);
        for (const h of capture.headings) if (h.font !== capture.heading) failing.push(`${theme}: section title ${h.text} is ${h.font}, the heading token is ${capture.heading}`);
        for (const s of capture.sectionGaps) if (s.gap !== 32) failing.push(`${theme}: ${s.name} starts ${s.gap}px after the section above (expected space-32)`);
        for (const [i, g] of capture.settingGaps.entries()) if (g !== 16) failing.push(`${theme}: On spec setting ${i + 2} is ${g}px after the one above (expected space-16)`);
        for (const [i, g] of capture.updGaps.entries()) if (g !== 16) failing.push(`${theme}: Updates part ${i + 2} is ${g}px after the one above (expected space-16)`);
        if (capture.indent !== 16) failing.push(`${theme}: Tool preferences content is indented ${capture.indent}px (expected space-16)`);
        for (const [i, g] of capture.bodyGaps.entries()) if (g !== 16) failing.push(`${theme}: Capture tab setting ${i + 2} is ${g}px after the one above (expected space-16)`);
        // The Feedback tab: After-Edit Blink
        await settings.locator('[data-tool-tab="feedback"]').click();
        await settings.locator('[data-part="after-edit-blink"]').waitFor();
        const feedback = await read(TOGGLES.filter(t => t[0] === 'after-edit-blink'));
        check(feedback, 'Feedback');
        for (const [i, g] of feedback.bodyGaps.entries()) if (g !== 16) failing.push(`${theme}: Feedback tab setting ${i + 2} is ${g}px after the one above (expected space-16)`);
        await settings.locator('[data-tool-tab="capture"]').click();
      }
      // The Updates card and the Keys list keep the look they had before Batch 8 (Lucas, 11 Dec)
      const before: Record<'light' | 'dark', { updCard: string | null; keys: string | null }> = {
        // Read from the build before Batch 8 (fill | padding | radius | border)
        light: { updCard: 'rgb(235, 229, 224) | 12px | 16px | 0px none', keys: 'rgb(235, 229, 224) | 12px | 12px | 0px none' },
        // In dark both fills are surface-raised since Batch 8b (Lucas, 12 Dec); the rest is as before
        dark: { updCard: 'rgb(59, 58, 57) | 12px | 16px | 0px none', keys: 'rgb(59, 58, 57) | 12px | 12px | 0px none' }
      };
      for (const theme of ['light', 'dark'] as const) {
        for (const k of ['updCard', 'keys'] as const) {
          if (looks[theme]?.[k] !== before[theme][k]) failing.push(`${theme}: ${k} look ${looks[theme]?.[k]}, before Batch 8 ${before[theme][k]}`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.close();
    }
  });
});

describe('Hand re-test fixes (Batch 8b)', { timeout: 120_000 }, () => {
  /** Dev Settings open in the dev toolbar, with every section shown. */
  async function openDevSettings() {
    const page = await openTestPage();
    await page.evaluate(() => {
      const L = (window as any).LuciCapture;
      const status = {
        currentVersion: '0.8.2', latestVersion: null, offlineOrSkipped: true, updateAvailable: false, dismissed: false, checkedAt: null, releaseNotes: null,
        releaseUrl: 'https://example.com', preferences: { check: true, auto: false, dismissedVersion: null },
        install: { kind: 'npm', canSelfUpdate: true, command: 'npm install -g @luci-dev/cli' }
      };
      const spec = { blockDone: true, hoverBadge: false, hooks: [], hookFiles: [], hookErrors: [] };
      L.mountToolbar({
        modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: 'Capture' }], onSelect: () => {} },
        blinkSettings: { editTrackingActive: true, supported: true },
        onSpecSettings: {
          getSettings: async () => spec, setSettings: async () => spec,
          getProfile: async () => ({ role: 'Designer', saved: true }), setRole: async () => ({ role: 'Designer', saved: true })
        },
        updates: { getStatus: async () => status, checkNow: async () => status, setSettings: async () => status, applyUpdate: async () => ({ ok: true, command: '', message: '' }) }
      });
    });
    await page.locator('button.menu-btn').click();
    const settings = page.locator('[data-part="settings"]');
    await settings.locator('[data-part="updates-check-toggle"]').waitFor();
    await settings.locator('[data-part="on-spec-hover-badge-toggle"]').waitFor();
    return { page, settings };
  }

  async function setToolbarTheme(page: Page, theme: 'light' | 'dark' | 'system', os: 'light' | 'dark') {
    await page.emulateMedia({ colorScheme: os });
    await page.evaluate(t => {
      for (const el of Array.from(document.querySelector('luci-toolbar')!.shadowRoot!.querySelectorAll('.luci-theme'))) el.setAttribute('data-theme', t);
    }, theme);
    await page.waitForTimeout(300);
  }

  const TABS = [['feedback', 'Feedback'], ['layout', 'Layout'], ['capture', 'Capture']] as const;

  it('re-test 8b G-1: Dev Settings has one thin neutral line between each pair of main sections, none inside a section, none in the Tool preferences tabs and none above Keys; the gaps stay 32 and 16, light and dark', async () => {
    const { page, settings } = await openDevSettings();
    try {
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setToolbarTheme(page, theme, theme);
        for (const [tab, label] of TABS) {
          await settings.locator(`[data-tool-tab="${tab}"]`).click();
          await settings.locator(`[data-part="${tab}-settings-tab"]`).waitFor();
          const r = await page.evaluate(() => {
            const panel = document.querySelector('luci-toolbar')!.shadowRoot!.querySelector('[data-part="settings"]') as HTMLElement;
            const box = (el: Element) => el.getBoundingClientRect();
            const part = (p: string) => panel.querySelector(`[data-part="${p}"]`)!;
            const sections: [string, Element][] = [
              ['Appearance', part('appearance-settings')], ['On spec', part('on-spec-settings')], ['Side effect check', part('side-effect-check-setting')],
              ['Updates', part('updates-settings')], ['Tool preferences', panel.querySelector('.setting-tools-header')!]
            ];
            const body = panel.querySelector('.tool-settings-body')!;
            const probe = document.createElement('i');
            probe.style.background = 'var(--luci-color-stroke-subtle)';
            panel.appendChild(probe);
            const subtle = getComputedStyle(probe).backgroundColor;
            probe.remove();
            const lines = Array.from(panel.querySelectorAll('hr'));
            const gap = (a: Element, b: Element) => Math.round(box(b).top - box(a).bottom);
            return {
              subtle, total: lines.length,
              inside: [...sections, ['the tab', body] as [string, Element]].filter(([, el]) => el.querySelector('hr')).map(([name]) => name),
              pairs: sections.slice(1).map(([name, el], i) => {
                const [prevName, prev] = sections[i]!;
                const between = lines.filter(l => box(l).top >= box(prev).bottom && box(l).bottom <= box(el).top);
                const l = between[0];
                return {
                  name: `${prevName} / ${name}`, count: between.length, gap: gap(prev, el),
                  line: l ? { fill: getComputedStyle(l).backgroundColor, height: box(l).height, above: gap(prev, l), full: Math.abs(box(l).left - box(el).left) < 1 && Math.abs(box(l).right - box(el).right) < 1 } : null
                };
              }),
              aboveAppearance: gap(part('connected-project'), sections[0]![1]),
              belowHeader: gap(sections[4]![1], body)
            };
          });
          const where = `${theme} ${label} tab`;
          if (r.total !== 4) failing.push(`${where}: ${r.total} lines in Dev Settings (expected 4)`);
          for (const name of r.inside) failing.push(`${where}: a line inside ${name}`);
          for (const p of r.pairs) {
            if (p.count !== 1) failing.push(`${where}: ${p.count} lines between ${p.name} (expected 1)`);
            if (p.gap !== 32) failing.push(`${where}: ${p.name} gap ${p.gap} (expected 32, as before)`);
            if (!p.line) continue;
            if (p.line.fill !== r.subtle) failing.push(`${where}: ${p.name} line ${p.line.fill}, expected stroke-subtle ${r.subtle}`);
            if (p.line.height !== 1) failing.push(`${where}: ${p.name} line is ${p.line.height} high (expected 1)`);
            if (p.line.above !== 16) failing.push(`${where}: ${p.name} line is ${p.line.above} under the section above (expected 16, the middle)`);
            if (!p.line.full) failing.push(`${where}: ${p.name} line is not as wide as the section`);
          }
          if (r.aboveAppearance !== 16) failing.push(`${where}: Appearance is ${r.aboveAppearance} under the project card (expected 16, as before)`);
          if (r.belowHeader !== 16) failing.push(`${where}: the tab contents are ${r.belowHeader} under the tabs (expected 16, as before)`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('re-test 8b G-3: the contents of each Tool preferences tab sit 16 in on the left and on the right, and no field passes that edge, light and dark', async () => {
    const { page, settings } = await openDevSettings();
    try {
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setToolbarTheme(page, theme, theme);
        for (const [tab, label] of TABS) {
          await settings.locator(`[data-tool-tab="${tab}"]`).click();
          await settings.locator(`[data-part="${tab}-settings-tab"]`).waitFor();
          const r = await page.evaluate(t => {
            const panel = document.querySelector('luci-toolbar')!.shadowRoot!.querySelector('[data-part="settings"]')!;
            const tabs = panel.querySelector('.tool-tabs')!.getBoundingClientRect();
            const body = panel.querySelector(`[data-part="${t}-settings-tab"]`)!;
            const shown = Array.from(body.children).map(el => el.getBoundingClientRect()).filter(b => b.height > 0);
            const inner = Array.from(body.querySelectorAll('*')).map(el => ({ what: `${el.tagName.toLowerCase()}.${el.className}`, box: el.getBoundingClientRect() })).filter(x => x.box.width > 0);
            return {
              left: Math.min(...shown.map(b => b.left)) - tabs.left,
              right: tabs.right - Math.max(...shown.map(b => b.right)),
              past: inner.filter(x => x.box.right > tabs.right - 16 + 0.5).map(x => x.what)
            };
          }, tab);
          const where = `${theme} ${label} tab`;
          if (Math.abs(r.left - 16) > 0.5) failing.push(`${where}: left inset ${r.left} (expected space-16)`);
          if (Math.abs(r.right - 16) > 0.5) failing.push(`${where}: right inset ${r.right} (expected space-16)`);
          if (Math.abs(r.left - r.right) > 0.5) failing.push(`${where}: left inset ${r.left} and right inset ${r.right} differ`);
          if (r.past.length) failing.push(`${where}: ${r.past.length} parts pass the right inset, the first is ${r.past[0]}`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('re-test 8b G-4: in dark the Updates block and the Keys block are surface-raised and differ from the panel, the key chips are surface and differ from the Keys block; light is unchanged; text passes 4.5:1 and icons 3:1, in Dev Settings and the extension menu', async () => {
    const failing: string[] = [];
    const check = async (page: Page, surface: string) => {
      await page.evaluate(CONTRAST_SCRIPT);
      // data-theme dark, System with the OS in dark (the media query path), and light
      for (const [theme, os] of [['dark', 'dark'], ['system', 'dark'], ['light', 'light']] as const) {
        await setToolbarTheme(page, theme, os);
        const r = await page.evaluate(() => {
          const lc = (window as any).__lc;
          const panel = document.querySelector('luci-toolbar')!.shadowRoot!.querySelector('[data-part="settings"]')!;
          const probe = (token: string) => {
            const i = document.createElement('i');
            i.style.background = `var(--luci-color-${token})`;
            panel.appendChild(i);
            const v = getComputedStyle(i).backgroundColor;
            i.remove();
            return v;
          };
          const fill = (el: Element) => getComputedStyle(el).backgroundColor;
          const block = (part: string) => {
            const el = panel.querySelector(`[data-part="${part}"]`)!;
            const own = (e: Element) => Array.from(e.childNodes).some(n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim() !== '');
            return {
              fill: fill(el),
              words: Array.from(el.querySelectorAll('*')).filter(e => own(e) && !e.closest(':disabled')).map(e => ({ what: (e.textContent ?? '').trim().slice(0, 40), ratio: lc.contrast(e) as number })),
              icons: Array.from(el.querySelectorAll('svg')).filter(e => !e.closest(':disabled')).map(e => ({ what: `icon in ${e.closest('[data-action]')?.getAttribute('data-action') ?? 'the block'}`, ratio: lc.contrast(e) as number }))
            };
          };
          return {
            panel: fill(panel), surface: probe('surface'), raised: probe('surface-raised'),
            updates: block('updates-status'), keys: block('keys'),
            chips: Array.from(new Set(Array.from(panel.querySelectorAll('[data-part="keys"] .kbd')).map(fill)))
          };
        });
        const where = `${surface}, ${theme} (OS ${os})`;
        for (const [name, b] of [['Updates', r.updates], ['Keys', r.keys]] as const) {
          if (os === 'dark') {
            if (b.fill !== r.raised) failing.push(`${where}: ${name} block fill ${b.fill}, expected surface-raised ${r.raised}`);
            if (b.fill === r.panel) failing.push(`${where}: ${name} block has the same fill as the panel ${r.panel}`);
          } else if (b.fill !== 'rgb(235, 229, 224)') failing.push(`${where}: ${name} block fill ${b.fill}, expected rgb(235, 229, 224), as before`);
          if (b.words.length === 0) failing.push(`${where}: no words found in the ${name} block`);
          for (const w of b.words) if (w.ratio < 4.5) failing.push(`${where}: ${name} "${w.what}" ${w.ratio}:1 (needs 4.5:1)`);
          for (const i of b.icons) if (i.ratio < 3) failing.push(`${where}: ${name} ${i.what} ${i.ratio}:1 (needs 3:1)`);
        }
        if (r.updates.icons.length === 0) failing.push(`${where}: no icon found in the Updates block`);
        const chip = os === 'dark' ? r.surface : 'rgb(253, 249, 246)';
        if (r.chips.length !== 1 || r.chips[0] !== chip) failing.push(`${where}: key chip fill ${r.chips.join(', ')}, expected ${os === 'dark' ? `surface ${chip}` : `${chip}, as before`}`);
        if (r.chips.includes(r.keys.fill)) failing.push(`${where}: the key chips have the same fill as the Keys block ${r.keys.fill}`);
      }
    };
    const dev = await openDevSettings();
    try {
      await check(dev.page, 'Dev Settings');
    } finally {
      await dev.page.close();
    }
    // The extension menu: the same two blocks, here with an update waiting and its notes open
    const ext = await openTestPage();
    try {
      await ext.evaluate(() => {
        const status = {
          currentVersion: '0.8.2', latestVersion: '0.8.3', updateAvailable: true, dismissed: false, checkedAt: null, releaseNotes: 'Notes for this release.',
          releaseUrl: 'https://example.com', preferences: { check: true, auto: false, dismissedVersion: null },
          install: { kind: 'npm', canSelfUpdate: true, command: 'npm install -g @luci-dev/cli' }
        };
        (window as any).LuciCapture.mountToolbar({
          extensionVersion: '0.8.2',
          updates: { getStatus: async () => status, checkNow: async () => status, setSettings: async () => status, applyUpdate: async () => ({ ok: true, command: '', message: '' }) }
        });
      });
      await ext.locator('button.menu-btn').click();
      await ext.locator('[data-action="toggle-release-notes"]').click();
      await ext.locator('[data-part="release-notes"]').waitFor();
      await check(ext, 'extension menu');
    } finally {
      await ext.close();
    }
    expect(failing).toEqual([]);
  });

  describe('Batch 8c', () => {
    it('re-test 8c H-1: in the extension menu the Updates title has the size of the titles next to it and the same gap above it as every other line has, as before Batch 8; Dev Settings keeps the heading-size title and the 32 gap, light and dark', async () => {
      const failing: string[] = [];
      /** The Updates section, the section titles beside it and the space around every line in the open settings panel. */
      const read = (page: Page, titles: string[]) => page.evaluate((names) => {
        const panel = document.querySelector('luci-toolbar')!.shadowRoot!.querySelector('[data-part="settings"]')!;
        const box = (el: Element) => el.getBoundingClientRect();
        const font = (el: Element) => { const cs = getComputedStyle(el); return `${cs.fontSize} ${cs.lineHeight} ${cs.fontWeight}`; };
        const labels = Array.from(panel.querySelectorAll('.field-label'));
        const upd = panel.querySelector('[data-part="updates-settings"]')!;
        const parts = Array.from(upd.children).filter(el => box(el).height > 0);
        const probe = document.createElement('span');
        probe.className = 't-heading';
        panel.appendChild(probe);
        const heading = font(probe);
        probe.remove();
        return {
          heading,
          titles: names.map(name => { const el = labels.find(l => (l.textContent ?? '').trim() === name); return { name, font: el ? font(el) : 'missing' }; }),
          lines: Array.from(panel.children).filter(el => el.matches('hr')).map(l => {
            const next = l.nextElementSibling!;
            return { next: next === upd ? 'Updates' : (next.textContent ?? '').trim().slice(0, 20), above: Math.round(box(l).top - box(l.previousElementSibling!).bottom), below: Math.round(box(next).top - box(l).bottom) };
          }),
          partGaps: parts.slice(1).map((el, i) => Math.round(box(el).top - box(parts[i]!).bottom))
        };
      }, titles);

      const ext = await openTestPage();
      try {
        await ext.evaluate(() => {
          const status = {
            currentVersion: '0.8.2', latestVersion: null, offlineOrSkipped: true, updateAvailable: false, dismissed: false, checkedAt: null, releaseNotes: null,
            releaseUrl: 'https://example.com', preferences: { check: true, auto: false, dismissedVersion: null },
            install: { kind: 'npm', canSelfUpdate: true, command: 'npm install -g @luci-dev/cli' }
          };
          (window as any).LuciCapture.mountToolbar({
            extensionVersion: '0.8.2',
            updates: { getStatus: async () => status, checkNow: async () => status, setSettings: async () => status, applyUpdate: async () => ({ ok: true, command: '', message: '' }) }
          });
        });
        await ext.locator('button.menu-btn').click();
        await ext.locator('[data-part="updates-check-toggle"]').waitFor();
        for (const theme of ['light', 'dark'] as const) {
          await setToolbarTheme(ext, theme, theme);
          const r = await read(ext, ['Updates', 'Default file format', 'Keys']);
          const where = `extension menu, ${theme}`;
          // The values before Batch 8 (read from 2d70d25): small titles, 16 on both sides of each line, 8 between the Updates parts
          for (const t of r.titles) if (t.font !== '14px 22px 600') failing.push(`${where}: title ${t.name} is ${t.font}, before Batch 8 14px 22px 600`);
          if (!r.lines.some(l => l.next === 'Updates')) failing.push(`${where}: no line above Updates`);
          for (const l of r.lines) if (l.above !== 16 || l.below !== 16) failing.push(`${where}: the line above "${l.next}" has ${l.above} above and ${l.below} below, before Batch 8 16 and 16`);
          for (const [i, g] of r.partGaps.entries()) if (g !== 8) failing.push(`${where}: Updates part ${i + 2} is ${g} after the one above, before Batch 8 8`);
        }
      } finally {
        await ext.close();
      }

      const dev = await openDevSettings();
      try {
        for (const theme of ['light', 'dark'] as const) {
          await setToolbarTheme(dev.page, theme, theme);
          const r = await read(dev.page, ['On spec', 'Updates', 'Tool preferences']);
          const where = `Dev Settings, ${theme}`;
          for (const t of r.titles) if (t.font !== r.heading) failing.push(`${where}: title ${t.name} is ${t.font}, expected the heading type ${r.heading}`);
          const upd = r.lines.find(l => l.next === 'Updates');
          // 16 + the line's own 1px + 15: 32 between the sections
          if (!upd || upd.above + 1 + upd.below !== 32) failing.push(`${where}: the gap above Updates is ${upd ? upd.above + 1 + upd.below : 'missing'}, expected 32`);
        }
      } finally {
        await dev.page.close();
      }
      expect(failing).toEqual([]);
    });
  });
});
