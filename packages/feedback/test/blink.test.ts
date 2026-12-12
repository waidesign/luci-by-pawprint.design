/// <reference lib="dom" />
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright';
import { baselineFromItem, diffSnapshots, expandBoxShorthand, isOffscreen, type BlinkSnapshot } from '../src/ui/blink.js';
import { launch } from '../../capture/test/browser.js';

function snap(overrides: Partial<BlinkSnapshot> = {}): BlinkSnapshot {
  return {
    styles: {
      color: 'rgb(17, 24, 39)',
      'background-color': 'rgb(15, 98, 254)',
      'padding-top': '8px',
      'padding-right': '16px',
      'padding-bottom': '8px',
      'padding-left': '16px',
      ...(overrides.styles ?? {})
    },
    rect: overrides.rect ?? { width: 120, height: 40 },
    text: overrides.text ?? 'Save'
  };
}

describe('After-Edit Blink helpers (v0.7)', () => {
  it('groups 4-sided style changes, ignores subpixel jitter, and summarizes cleanly', () => {
    const base = snap();
    // Subpixel rect jitter (< 1px) is ignored
    expect(diffSnapshots(base, snap({ rect: { width: 120.4, height: 39.6 } })).changed).toBe(false);

    // Changing all 4 padding sides + background counts as 2 logical styles, while keeping exact per-side props
    const styled = diffSnapshots(base, snap({
      styles: {
        'background-color': 'rgb(22, 163, 74)',
        'padding-top': '14px',
        'padding-right': '24px',
        'padding-bottom': '14px',
        'padding-left': '24px'
      }
    }));
    expect(styled.changed).toBe(true);
    expect(styled.props).toEqual(['background-color', 'padding']);
    expect(styled.summary).toBe('2 styles');
    expect(styled.changedStyles['padding-top']).toEqual({ before: '8px', after: '14px' });
    expect(styled.changedStyles['background-color']).toEqual({ before: 'rgb(15, 98, 254)', after: 'rgb(22, 163, 74)' });

    // Text-only edit
    const textOnly = diffSnapshots(base, snap({ text: 'Submit order' }));
    expect(textOnly.changed).toBe(true);
    expect(textOnly.summary).toBe('text');
  });

  it('detects off-screen elements relative to the viewport', () => {
    const win = { innerWidth: 1280, innerHeight: 800 };
    expect(isOffscreen({ top: 100, bottom: 140, left: 40, right: 200 }, win)).toBe(false);
    expect(isOffscreen({ top: 900, bottom: 960, left: 40, right: 200 }, win)).toBe(true);
    expect(isOffscreen({ top: -100, bottom: -20, left: 40, right: 200 }, win)).toBe(true);
  });

  it('builds pre-edit baselines from saved FeedbackItem target.styles cleanly across full reloads', () => {
    expect(expandBoxShorthand('8px 16px')).toEqual(['8px', '16px', '8px', '16px']);
    expect(expandBoxShorthand('4px 8px 12px')).toEqual(['4px', '8px', '12px', '8px']);
    expect(expandBoxShorthand('8px / 4px')).toBeNull();

    const unchanged = snap();
    // Identical saved target.styles produce zero false positives
    const sameBaseline = baselineFromItem({
      styles: { 'background-color': 'rgb(15, 98, 254)', padding: '8px 16px' }
    }, unchanged);
    expect(diffSnapshots(sameBaseline, unchanged).changed).toBe(false);

    // After a Next.js full reload where the button turned red, saved target.styles detects the change
    const reloadedRed = snap({ styles: { 'background-color': 'rgb(220, 38, 38)' } });
    const preEditBaseline = baselineFromItem({
      styles: { 'background-color': 'rgb(15, 98, 254)', padding: '8px 16px' }
    }, reloadedRed);
    const diff = diffSnapshots(preEditBaseline, reloadedRed);
    expect(diff.changed).toBe(true);
    expect(diff.props).toEqual(['background-color']);
    expect(diff.changedStyles['background-color']).toEqual({
      before: 'rgb(15, 98, 254)',
      after: 'rgb(220, 38, 38)'
    });
  });

  it('ignores equivalent color/font/shadow/flow values and cross-axis flex gap while catching real changes (v0.9 regression)', () => {
    const base = snap({
      styles: {
        color: '#111827',
        'background-color': 'rgb(15, 98, 254)',
        'font-family': '"Inter", system-ui, sans-serif',
        'box-shadow': 'transparent 0px 0px 0px 0px',
        display: 'flex',
        'flex-direction': 'row',
        'justify-content': 'flow-start',
        gap: '12px'
      }
    });
    const equivalent = snap({
      styles: {
        color: 'rgb(17, 24, 39)',
        'background-color': '#0f62fe',
        'font-family': 'Inter, Arial, sans-serif',
        'box-shadow': 'none',
        display: 'flex',
        'flex-direction': 'row',
        'justify-content': 'flex-start',
        'column-gap': '12px',
        'row-gap': '4px'
      }
    });
    expect(diffSnapshots(base, equivalent).changed).toBe(false);

    // Declared-string padding change (8px vs 0.5rem) and main-axis gap change still trigger
    const changed = diffSnapshots(base, snap({
      styles: {
        color: 'rgb(17, 24, 39)',
        'background-color': '#0f62fe',
        'font-family': 'Inter, Arial, sans-serif',
        'box-shadow': 'none',
        display: 'flex',
        'flex-direction': 'row',
        'justify-content': 'flex-start',
        'padding-top': '0.5rem',
        gap: '20px'
      }
    }));
    expect(changed.changed).toBe(true);
    expect(changed.props).toEqual(['padding', 'gap']);
  });
});

describe('After-Edit Blink in Chrome (v0.7)', { timeout: 60_000 }, () => {
  let browser: Browser;
  let server: http.Server;
  let origin: string;
  let bundle: string;

  beforeAll(async () => {
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const built = await build({
      entryPoints: [entry],
      bundle: true,
      format: 'iife',
      globalName: 'LuciFeedback',
      platform: 'browser',
      target: 'chrome120',
      write: false,
      logLevel: 'silent'
    });
    bundle = built.outputFiles[0]!.text;

    const html = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>Blink test</title>
    <style id="base-css">
      body { margin: 0; font-family: sans-serif; padding: 24px; }
      #cta { background-color: rgb(15, 98, 254); color: rgb(255, 255, 255); padding: 8px 16px; border: 0; border-radius: 6px; font-size: 14px; }
      #toggle-btn { background-color: rgb(229, 231, 235); color: rgb(17, 24, 39); padding: 8px 12px; border: 0; }
      #toggle-btn.active { background-color: rgb(59, 130, 246); color: rgb(255, 255, 255); }
      #far-card { margin-top: 2200px; padding: 16px; background-color: rgb(243, 244, 246); }
    </style>
  </head>
  <body>
    <button id="cta" type="button">Buy now</button>
    <button id="toggle-btn" type="button">Toggle me</button>
    <section id="far-card">Far section</section>
    <script>
      document.getElementById('toggle-btn').addEventListener('click', function () {
        this.classList.toggle('active');
      });
    </script>
  </body>
</html>`;

    server = http.createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
    });
    await new Promise<void>(r => server.listen(0, '127.0.0.1', () => r()));
    const port = (server.address() as AddressInfo).port;
    origin = `http://127.0.0.1:${port}`;
    browser = await launch();
  }, 60_000);

  afterAll(async () => {
    await browser?.close();
    if (server) await new Promise<void>(r => server.close(() => r()));
  });

  async function mountOnPage(page: Page, initialItems: { selector: string; element: string; comment: string }[]) {
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.goto(origin);
    await page.addScriptTag({ content: bundle });
    await page.evaluate(async (items) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      const store = new Map<string, string>();
      const kv = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
      const backend = L.browserBackend(kv, 'luci.test.blink');
      for (const item of items) {
        await backend.add({
          page: { url: window.location.href, title: document.title },
          target: { kind: 'element', selector: item.selector, element: item.element },
          comment: item.comment,
          intent: 'fix',
          priority: 'high'
        });
      }
      L.mountFeedback({ doc: document, backend, settings: L.DEFAULT_FEEDBACK_SETTINGS, store: kv, onClose: () => {} });
    }, initialItems);
    await page.locator('luci-feedback [data-marker="P1-A1"]').waitFor({ state: 'visible' });
  }

  it('pulses on HMR stylesheet update, toggles Before/After peek cleanly with zero inline style residue, and shows Jump for off-screen targets', async () => {
    const page = await browser.newPage();
    try {
      await mountOnPage(page, [
        { selector: '#cta', element: 'button', comment: 'Make CTA green with larger padding' },
        { selector: '#far-card', element: 'section', comment: 'Darken card surface' }
      ]);

      // Simulate Vite/Webpack HMR stylesheet update
      await page.evaluate(() => {
        const s = document.createElement('style');
        s.id = 'hmr-update';
        s.textContent = '#cta { background-color: rgb(22, 163, 74); padding: 14px 24px; } #far-card { background-color: rgb(229, 231, 235); }';
        document.head.appendChild(s);
      });

      const ring = page.locator('luci-feedback [data-part="blink-ring"][data-ref="P1-A1"]');
      const pill = page.locator('luci-feedback [data-part="blink-pill"][data-ref="P1-A1"]');
      const bar = page.locator('luci-feedback [data-part="blink-bar"]');
      await ring.waitFor({ state: 'visible' });
      await pill.waitFor({ state: 'visible' });
      expect(await pill.innerText()).toContain('Updated · P1-A1');
      await bar.waitFor({ state: 'visible' });

      // Before/After peek reverts #cta visually to "before" and restores cleanly to "after" with no style attribute left
      const peekBtn = bar.locator('[data-action="blink-peek"]');
      await peekBtn.click();
      expect(await page.evaluate(() => getComputedStyle(document.getElementById('cta')!).backgroundColor)).toBe('rgb(15, 98, 254)');
      expect(await page.evaluate(() => document.getElementById('cta')!.getAttribute('data-luci-blink-peek'))).toBe('before');

      // Toggle off restores "after" and leaves zero inline style residue
      await peekBtn.click();
      expect(await page.evaluate(() => getComputedStyle(document.getElementById('cta')!).backgroundColor)).toBe('rgb(22, 163, 74)');
      expect(await page.evaluate(() => document.getElementById('cta')!.hasAttribute('style'))).toBe(false);
      expect(await page.evaluate(() => document.getElementById('cta')!.hasAttribute('data-luci-blink-peek'))).toBe(false);

      // Off-screen updated target offers Jump button that scrolls it into view
      const jumpBtn = bar.locator('[data-action="blink-jump"]');
      await jumpBtn.waitFor({ state: 'visible' });
      expect(await jumpBtn.innerText()).toContain('Jump to P1-A2');
      await jumpBtn.click();
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBeGreaterThan(500);
    } finally {
      await page.close();
    }
  });

  it('re-test S-10: the Blink pill uses the bar tokens and the kit badge size', async () => {
    const failing: string[] = [];
    for (const theme of ['light', 'dark'] as const) {
      const page = await browser.newPage({ colorScheme: theme });
      try {
        await mountOnPage(page, [{ selector: '#cta', element: 'button', comment: 'Make CTA green' }]);
        // Room above the button, so the pill sits in its usual place above it
        await page.evaluate(() => {
          const s = document.createElement('style');
          s.textContent = 'body { padding-top: 80px; } #cta { background-color: rgb(22, 163, 74); }';
          document.head.appendChild(s);
        });
        await page.locator('luci-feedback [data-part="blink-pill"]').waitFor({ state: 'visible' });
        const r = await page.evaluate(() => {
          const root = document.querySelector('luci-feedback')!.shadowRoot!;
          const pill = root.querySelector('[data-part="blink-pill"]') as HTMLElement;
          const dot = pill.querySelector('.blink-pill-dot')!.getBoundingClientRect();
          const barDot = root.querySelector('[data-part="blink-bar"] .blink-pill-dot')!.getBoundingClientRect();
          const themed = pill.closest('.luci-theme') as HTMLElement;
          const cs = getComputedStyle(pill);
          const box = pill.getBoundingClientRect();
          const before = { fill: cs.backgroundColor, text: cs.color };
          // The bar colours look the same as the old ones, so change the tokens and see that the pill follows
          themed.style.setProperty('--luci-color-bar', 'rgb(1, 2, 3)');
          themed.style.setProperty('--luci-color-bar-ink', 'rgb(250, 251, 252)');
          const after = { fill: cs.backgroundColor, text: cs.color };
          return {
            height: box.height, padding: cs.padding, font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`, inter: cs.fontFamily === getComputedStyle(themed).fontFamily,
            dot: `${dot.width}x${dot.height}`, barDot: `${barDot.width}x${barDot.height}`,
            gap: Math.round((document.getElementById('cta')!.getBoundingClientRect().top - box.bottom) * 10) / 10, before, after
          };
        });
        const want = (what: string, got: unknown, exp: unknown) => { if (got !== exp) failing.push(`${theme}: ${what} ${got}, expected ${exp}`); };
        want('pill height', r.height, 22);
        want('pill padding', r.padding, '0px 8px');
        want('pill text', r.font, '12px/20px 600');
        want('pill uses the UI font', r.inter, true);
        want('dot in the pill', r.dot, '8x8');
        want('dot in the bar', r.barDot, '8x8');
        want('gap to the element', r.gap, 6);
        want('fill', r.before.fill, 'rgb(43, 43, 43)');
        want('text', r.before.text, 'rgb(245, 239, 234)');
        want('fill after the bar token changes', r.after.fill, 'rgb(1, 2, 3)');
        want('text after the bar-ink token changes', r.after.text, 'rgb(250, 251, 252)');
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('ignores direct user clicks on the page and respects the After-Edit Blink Off setting', async () => {
    const page = await browser.newPage();
    try {
      await mountOnPage(page, [
        { selector: '#toggle-btn', element: 'button', comment: 'Adjust toggle styling' },
        { selector: '#cta', element: 'button', comment: 'Check CTA color' }
      ]);

      // 1. User clicks #toggle-btn directly on the page -> must NOT cause a false blink
      await page.locator('#toggle-btn').click();
      await page.waitForTimeout(400);
      expect(await page.locator('luci-feedback [data-part="blink-bar"]').count()).toBe(0);

      // 2. Turn After-Edit Blink Off in settings -> even HMR stylesheet edits do not blink
      await page.locator('luci-feedback [data-action="settings"]').click();
      await page.locator('luci-feedback [data-action="after-edit-blink-off"]').click();
      await page.evaluate(() => {
        const s = document.createElement('style');
        s.textContent = '#cta { background-color: rgb(220, 38, 38); }';
        document.head.appendChild(s);
      });
      await page.waitForTimeout(450);
      expect(await page.locator('luci-feedback [data-part="blink-ring"]').count()).toBe(0);
      expect(await page.locator('luci-feedback [data-part="blink-bar"]').count()).toBe(0);
    } finally {
      await page.close();
    }
  });

  it('catches CSSStyleSheet.insertRule HMR updates with zero DOM mutations and survives full page reloads via saved target.styles', async () => {
    const page = await browser.newPage();
    try {
      // 1. Mount with a note whose saved target.styles has the pre-edit color while the live button is already updated (simulates Next.js full reload)
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.goto(origin);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(async () => {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const L = (window as any).LuciFeedback;
        const store = new Map<string, string>();
        const kv = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
        const backend = L.browserBackend(kv, 'luci.test.blink.reload');
        // Live button is rgb(15, 98, 254), saved note says it used to be rgb(28, 28, 30)
        await backend.add({
          page: { url: window.location.href, title: document.title },
          target: {
            kind: 'element',
            selector: '#cta',
            element: 'button',
            styles: { 'background-color': 'rgb(28, 28, 30)' }
          },
          comment: 'Turn button blue',
          intent: 'fix',
          priority: 'medium'
        });
        L.mountFeedback({ doc: document, backend, settings: L.DEFAULT_FEEDBACK_SETTINGS, store: kv, onClose: () => {} });
      });

      const bar = page.locator('luci-feedback [data-part="blink-bar"]');
      await bar.waitFor({ state: 'visible', timeout: 5000 });
      expect(await bar.innerText()).toContain('Updated P1-A1');

      // Peek shows the pre-reload charcoal color, then dismiss advances baseline
      await bar.locator('[data-action="blink-peek"]').click();
      expect(await page.evaluate(() => getComputedStyle(document.getElementById('cta')!).backgroundColor)).toBe('rgb(28, 28, 30)');
      await bar.locator('[data-action="blink-dismiss"]').click();
      await bar.waitFor({ state: 'detached' });

      // 2. CSSStyleSheet.insertRule (zero DOM mutations!) still triggers Blink via lightweight poll
      await page.evaluate(() => {
        const sheet = (document.getElementById('base-css') as HTMLStyleElement).sheet!;
        sheet.insertRule('#cta { background-color: rgb(220, 38, 38) !important; }', sheet.cssRules.length);
      });
      await bar.waitFor({ state: 'visible', timeout: 4000 });
      expect(await bar.innerText()).toContain('Updated P1-A1');
    } finally {
      await page.close();
    }
  });
});
