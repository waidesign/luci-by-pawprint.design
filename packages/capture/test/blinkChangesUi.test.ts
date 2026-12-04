/// <reference lib="dom" />
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { BLINK_TEXT, type BlinkClassificationResult, type SpecComponent, type SpecTaskState } from '@luci-dev/format/capture';
import { captureBundle, launch } from './browser.js';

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
  server = http.createServer((_req, res) => {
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

      const pill = page.locator('[data-part="on-spec-pill"]');
      await pill.waitFor();
      expect((await pill.textContent())?.trim()).toBe('12/12 on spec');
      expect(await page.locator('[data-part="pill-live"][aria-live="polite"]').textContent()).toBe('12/12 on spec');

      // Capture paw icon HTML in clean state
      const pawSvgHtml = await pill.locator('svg').evaluate(el => el.outerHTML);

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

      expect((await pill.textContent())?.trim()).toBe('2 need you · 1 side effect · +4 more');
      expect(await page.locator('[data-part="pill-live"][aria-live="polite"]').textContent()).toBe('2 need you · 1 side effect · +4 more');
      expect(await pill.getAttribute('data-has-side-effects')).toBe('true');

      // Icon switched to IconWarning and Charcoal background stays (never red)
      const warnSvgHtml = await pill.locator('svg').evaluate(el => el.outerHTML);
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
      expect((await pill.textContent())?.trim()).toBe('Changes not checked');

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
      expect((await pill.textContent())?.trim()).toBe('1 Figma change');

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
      expect((await pill.textContent())?.trim()).toBe('3 Figma changes');
    } finally {
      await page.close();
    }
  });

  it('renders Changes tab section order, singular forms, null summaryLine, Show on page, Before/After peek, Keep changes, and hides when off', async () => {
    const page = await openTestPage();
    try {
      const fullResult: BlinkClassificationResult = {
        status: 'side-effects',
        summaryLine: BLINK_TEXT.headingSideEffects(1),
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
                'k-side': { 'background-color': { before: 'rgb(255, 255, 255)', after: 'rgb(219, 234, 254)' } }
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

      await page.locator('[data-part="on-spec-pill"]').click();
      const changesTab = page.locator('[data-tab="changes"]');
      await changesTab.waitFor();
      // Text-only tab label "Changes" (no number, no leading icon)
      expect((await changesTab.textContent())?.trim()).toBe('Changes');
      expect(await changesTab.locator('svg').count()).toBe(0);
      expect(await changesTab.getAttribute('aria-selected')).toBe('true');

      // Section order & singular forms
      const headings = await page.locator('[data-part="changes-panel"] .os-changes-heading').allInnerTexts();
      expect(headings).toEqual([
        'Side effects (1)',
        'Asked for (1)',
        'Moved along (1)',
        '1 change not checked. tokens.css was changed outside your agent.',
        "1 change not checked. Luci couldn't tell which file it came from."
      ]);

      // Calm amber surface on side effect row (never red), and nested singular descendant line
      const seRow = page.locator('[data-part="changes-row"][data-bucket="side-effect"]').first();
      const seBg = await seRow.evaluate(el => getComputedStyle(el).backgroundColor);
      expect(seBg).not.toBe('rgba(0, 0, 0, 0)');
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

      // Keep changes restores active peek, resets baseline and writes empty summary via callback
      await peekBtn.click();
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBe('before');
      await page.locator('[data-action="keep-changes"]').click();
      expect(await page.evaluate(() => (window as any).__keptCount)).toBe(1);
      expect(await page.locator('#side-card').getAttribute('data-luci-blink-peek')).toBeNull();
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe('No visible change on this page.');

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
        'Edit tracking works with Claude Code, Codex and Antigravity. Run luci init to turn it on.'
      );

      await page.evaluate(() => {
        const H = (window as any).__handle;
        H.update({ blink: { enabled: true, supported: true, editTrackingActive: true, waiting: true, classification: null } });
      });
      expect(await page.locator('[data-part="changes-waiting"]').textContent()).toBe('Waiting for you');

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
      // 1. Reduced-motion transitions & keyboard navigation on Changes UI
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
                summaryLine: '1 side effect',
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

      const pill = page.locator('[data-part="on-spec-pill"]');
      await pill.waitFor();
      expect(await pill.evaluate(el => getComputedStyle(el).transitionDuration)).toBe('0s');

      // Keyboard reachability: focus pill -> Enter opens panel -> Tab reaches Keep changes, Changes tab, Show on page, Blink before/after
      await pill.focus();
      await page.keyboard.press('Enter');
      await page.locator('[data-part="on-spec-panel"]').waitFor();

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
      expect(reached).toContain('keep-changes');
      expect(reached).toContain('changes');
      expect(reached).toContain('blink-show-on-page');
      expect(reached).toContain('blink-peek');

      // 2. Dev Settings toggle + missing edit-tracking note
      await page.evaluate(() => {
        const L = (window as any).LuciCapture;
        (window as any).__blinkChanges = [];
        const tb = L.mountToolbar({
          modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: 'Capture' }], onSelect: () => {} },
          blinkSettings: {
            editTrackingActive: false,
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
      expect(await settingBox.locator('[data-part="side-effect-edit-tracking-note"]').textContent()).toBe(
        'Edit tracking works with Claude Code, Codex and Antigravity. Run luci init to turn it on.'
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
});
