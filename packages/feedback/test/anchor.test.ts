/// <reference lib="dom" />
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser } from 'playwright';
import { stalenessNotice } from '../src/ui/builder.js';
import type { TeamReview } from '@luci-dev/format/feedback';
import { launch } from '../../capture/test/browser.js';

describe('Team Feedback anchor matching and staleness (pure + browser)', { timeout: 60_000 }, () => {
  let browser: Browser;
  let bundle: string;

  beforeAll(async () => {
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const built = build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: 'LuciFeedback', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
    [browser, bundle] = await Promise.all([launch(), built.then(r => r.outputFiles[0]!.text)]);
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
  });

  it('places unique anchors, asks to confirm ambiguous duplicates, and reports unplaced cleanly', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <main style="padding: 40px;">
        <section>
          <h1>Pricing</h1>
          <button id="hero-cta" style="padding: 8px 16px;">Start free trial</button>
        </section>
        <section style="display: flex; gap: 24px; margin-top: 40px;">
          <article class="card"><button class="buy">Choose plan</button></article>
          <article class="card"><button class="buy">Choose plan</button></article>
        </section>
      </main>
    `);
    await page.addScriptTag({ content: bundle });

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      // 1. Exact selector + text + tag -> placed
      const placed = L.matchAnchor(document, {
        element: 'button',
        text: 'Start free trial',
        selector: '#hero-cta',
        position: [10, 12]
      });
      // 2. Changed selector, but unique text + tag -> still placed
      const movedSelector = L.matchAnchor(document, {
        element: 'button',
        text: 'Start free trial',
        selector: '#old-missing-id',
        position: [10, 12]
      });
      // 3. Ambiguous duplicate buttons with no selector -> confirm (never guess!)
      const ambiguous = L.matchAnchor(document, {
        element: 'button',
        text: 'Choose plan'
      });
      // 4. Completely missing element -> unplaced
      const unplaced = L.matchAnchor(document, {
        element: 'button',
        text: 'Nonexistent action',
        selector: '#gone'
      });
      return {
        placedStatus: placed.status,
        placedId: placed.el?.id,
        movedStatus: movedSelector.status,
        movedId: movedSelector.el?.id,
        ambiguousStatus: ambiguous.status,
        ambiguousCount: ambiguous.candidates?.length ?? 0,
        unplacedStatus: unplaced.status,
        summary: L.anchorSummary({ element: 'button', text: 'Nonexistent action', component: 'HeroCTA' }, '/pricing')
      };
    });

    expect(res.placedStatus).toBe('placed');
    expect(res.placedId).toBe('hero-cta');
    expect(res.movedStatus).toBe('placed');
    expect(res.movedId).toBe('hero-cta');
    expect(res.ambiguousStatus).toBe('confirm');
    expect(res.ambiguousCount).toBe(2);
    expect(res.unplacedStatus).toBe('unplaced');
    expect(res.summary).toBe('button "Nonexistent action" in HeroCTA on /pricing');
    await page.close();
  });

  it('detects stale reviews against project lastModifiedAt or >7 days offline fallback', () => {
    const rev: TeamReview = {
      version: 1,
      reviewer: { name: 'Maya', role: 'PM' },
      site: 'https://staging.example.com',
      createdAt: '2026-11-10T10:00:00.000Z',
      notes: [{ id: '1', path: '/', note: 'Fix spacing' }]
    };
    expect(stalenessNotice([rev], '2026-11-19T12:00:00.000Z')).toBe('This review is from 2026-11-10: your app changed more recently.');
    expect(stalenessNotice([rev], '2026-11-09T12:00:00.000Z')).toBeNull();
    // Offline fallback (>7 days)
    expect(stalenessNotice([rev], undefined, Date.parse('2026-11-20T10:00:00.000Z'))).toContain('more than 7 days old');
    expect(stalenessNotice([rev], undefined, Date.parse('2026-11-12T10:00:00.000Z'))).toBeNull();
  });

  it('B-41: supports shadow DOM >> selectors, omits transparent/modern background, and handles local origin', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`
      <div id="host" style="padding: 20px;"></div>
      <div id="transparent-box" style="color: rgb(20, 20, 20); background-color: rgb(0 0 0 / 0); padding: 10px;">Transparent Box</div>
    `);
    await page.evaluate(() => {
      const host = document.getElementById('host')!;
      const shadow = host.attachShadow({ mode: 'open' });
      const btn = document.createElement('button');
      btn.id = 'shadow-btn';
      btn.textContent = 'Inside Shadow';
      btn.style.padding = '8px 16px';
      shadow.appendChild(btn);
    });
    await page.addScriptTag({ content: bundle });

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      const host = document.getElementById('host')!;
      const btn = host.shadowRoot!.getElementById('shadow-btn')!;
      const selector = L.selectorFor(btn, document);
      const found = L.querySelectorDeep(document, selector);

      const transparentBox = document.getElementById('transparent-box')!;
      const captured = L.captureReviewElement(transparentBox, document, window);

      return {
        selector,
        foundId: found?.id,
        bg: captured.measured.background,
        color: captured.measured.color
      };
    });

    expect(res.selector).toContain('>>');
    expect(res.foundId).toBe('shadow-btn');
    expect(res.bg).toBeUndefined();
    expect(res.color).toBe('#141414');
    await page.close();
  });

  it('B-42: reviewer popovers use sheet layout below 640px viewport (no inline top/left)', async () => {
    const page = await browser.newPage({ viewport: { width: 375, height: 667 } });
    await page.setContent(`
      <main style="padding: 20px;">
        <button id="cta" style="padding: 8px 16px;">Buy now</button>
      </main>
    `);
    await page.addScriptTag({ content: bundle });

    const inlineStyle = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      let savedNotes: any[] = [];
      const store = {
        loadIdentity: async () => ({ name: 'Tester', role: 'Designer' }),
        saveIdentity: async () => {},
        loadSimpleMode: async () => true,
        saveSimpleMode: async () => {},
        loadNotes: async () => savedNotes,
        saveNotes: async (_origin: string, notes: any[]) => { savedNotes = notes; }
      };
      const handle = L.mountReviewer({ doc: document, store });
      await new Promise(r => setTimeout(r, 50));

      const host = handle.host as HTMLElement;
      const shadow = host.shadowRoot!;
      // Wait for identity to load and enable annotate button
      let annotateBtn: HTMLButtonElement | null = null;
      for (let i = 0; i < 20; i++) {
        annotateBtn = shadow.querySelector('[data-action="annotate"]:not([disabled])') as HTMLButtonElement;
        if (annotateBtn) break;
        await new Promise(r => setTimeout(r, 50));
      }
      annotateBtn?.click();

      // Wait for pick layer to mount
      let pickLayer: HTMLElement | null = null;
      for (let i = 0; i < 20; i++) {
        pickLayer = shadow.querySelector('[data-part="pick-layer"]') as HTMLElement;
        if (pickLayer) break;
        await new Promise(r => setTimeout(r, 50));
      }

      // Click on the pick layer over the cta button
      const cta = document.getElementById('cta')!;
      const r = cta.getBoundingClientRect();
      pickLayer?.dispatchEvent(new MouseEvent('click', { clientX: r.left + 5, clientY: r.top + 5, bubbles: true }));

      // Wait for note form popover to appear
      let pop: HTMLElement | null = null;
      for (let i = 0; i < 20; i++) {
        pop = shadow.querySelector('[data-part="reviewer-note-form"]') as HTMLElement;
        if (pop) break;
        await new Promise(r => setTimeout(r, 50));
      }
      const style = pop ? { top: pop.style.top, left: pop.style.left } : null;
      handle.destroy();
      return style;
    });

    expect(inlineStyle).toEqual({ top: '', left: '' });
    await page.close();
  });

  it('uses singular/plural confirmation copy in Feedback and "Clear this review?" / "Clear" in Reviewer', async () => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
    await page.setContent(`<main><button id="cta">Buy now</button></main>`);
    await page.addScriptTag({ content: bundle });

    const out = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      const waitFor = async (root: ShadowRoot, sel: string) => {
        for (let i = 0; i < 30; i++) {
          const el = root.querySelector(sel) as HTMLElement | null;
          if (el) return el;
          await new Promise(r => setTimeout(r, 30));
        }
        throw new Error(`Missing selector: ${sel}`);
      };

      let revNotes: any[] = [];
      const rStore = {
        loadIdentity: async () => ({ name: 'Tester', role: 'PM' }),
        saveIdentity: async () => {},
        loadSimpleMode: async () => false,
        saveSimpleMode: async () => {},
        loadNotes: async () => revNotes,
        saveNotes: async (_origin: string, next: any[]) => { revNotes = next; }
      };
      const rHandle = L.mountReviewer({ doc: document, store: rStore });
      const rShadow = (rHandle.host as HTMLElement).shadowRoot!;
      (await waitFor(rShadow, '[data-action="annotate"]:not([disabled])')).click();
      const pickLayer = await waitFor(rShadow, '[data-part="pick-layer"]');
      const cta = document.getElementById('cta')!;
      const rect = cta.getBoundingClientRect();
      pickLayer.dispatchEvent(new MouseEvent('click', { clientX: rect.left + 5, clientY: rect.top + 5, bubbles: true }));
      const comment = await waitFor(rShadow, '[data-part="reviewer-comment"]') as HTMLTextAreaElement;
      comment.value = 'Contrast is weak';
      comment.dispatchEvent(new Event('input', { bubbles: true }));
      (await waitFor(rShadow, '[data-action="save-review-note"]:not([disabled])')).click();
      (await waitFor(rShadow, '[data-action="review"]:not([disabled])')).click();
      (await waitFor(rShadow, '[data-action="clear-review"]')).click();
      const reviewConfirmText = (await waitFor(rShadow, '[data-part="clear-review-confirm-box"] p')).textContent?.trim();
      const reviewConfirmBtn = (await waitFor(rShadow, '[data-action="clear-review-confirm"]')).textContent?.trim();
      (await waitFor(rShadow, '[data-action="settings"]')).click();
      (await waitFor(rShadow, '[data-action="settings-clear"]')).click();
      const settingsConfirmText = (await waitFor(rShadow, '[data-part="settings-clear-confirm-box"] p')).textContent?.trim();
      const settingsConfirmBtn = (await waitFor(rShadow, '[data-action="settings-clear-confirm"]')).textContent?.trim();
      rHandle.destroy();

      const map = new Map<string, string>();
      const backend = L.browserBackend({ getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => { map.set(k, v); } });
      await backend.add({
        page: { url: 'http://localhost:5173/' },
        target: { kind: 'element', selector: '#cta', element: 'button', text: 'Buy now' },
        comment: 'First',
        intent: 'fix',
        priority: 'medium'
      });
      const f1 = L.mountFeedback({ doc: document, backend });
      const fs1 = (f1.host as HTMLElement).shadowRoot!;
      (await waitFor(fs1, '[data-action="settings"]')).click();
      (await waitFor(fs1, '[data-action="clear-all"]:not([disabled])')).click();
      const feedbackOneText = (await waitFor(fs1, '[data-part="clear-all-confirm-box"] p')).textContent?.trim();
      f1.destroy();

      await backend.add({
        page: { url: 'http://localhost:5173/' },
        target: { kind: 'element', selector: '#cta', element: 'button', text: 'Buy now' },
        comment: 'Second',
        intent: 'fix',
        priority: 'medium'
      });
      const f2 = L.mountFeedback({ doc: document, backend });
      const fs2 = (f2.host as HTMLElement).shadowRoot!;
      (await waitFor(fs2, '[data-action="settings"]')).click();
      (await waitFor(fs2, '[data-action="clear-all"]:not([disabled])')).click();
      const feedbackTwoText = (await waitFor(fs2, '[data-part="clear-all-confirm-box"] p')).textContent?.trim();
      f2.destroy();

      return { reviewConfirmText, reviewConfirmBtn, settingsConfirmText, settingsConfirmBtn, feedbackOneText, feedbackTwoText };
    });

    expect(out).toEqual({
      reviewConfirmText: 'Clear this review?',
      reviewConfirmBtn: 'Clear',
      settingsConfirmText: 'Clear this review?',
      settingsConfirmBtn: 'Clear',
      feedbackOneText: 'Delete 1 note?',
      feedbackTwoText: 'Delete all 2 notes?'
    });
    await page.close();
  });
});
