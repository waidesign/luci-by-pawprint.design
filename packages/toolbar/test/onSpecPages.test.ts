/// <reference lib="dom" />
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { DesignStore, SpecStore } from '@luci-dev/brain';
import { launch } from '../../capture/test/browser.js';
import { buildToolbarBundle, openFixtureApp } from './blinkHelpers.js';
import { clickBlink } from './blinkPanel.js';

let browser: Browser;
let bundle: string;
const cleanups: (() => Promise<void> | void)[] = [];

beforeAll(async () => {
  [browser, bundle] = await Promise.all([launch(), buildToolbarBundle()]);
}, 60_000);
afterAll(async () => { await browser?.close(); });
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const html = (body: string) => `<!doctype html><html><head><meta charset="utf-8"><title>Shop</title><style>section { padding: 24px; }</style></head><body><div id="root"></div><script type="module">import { createRoot } from 'react-dom/client'; import { createElement } from 'react'; createRoot(document.getElementById('root')).render(createElement('main', { dangerouslySetInnerHTML: { __html: ${JSON.stringify(body)} } }));</script></body></html>\n`;
const files = {
  'package.json': JSON.stringify({ name: 'pages-test', type: 'module', dependencies: { react: '19.3.1' }, devDependencies: { vite: '8.3.8' } }),
  'index.html': html('<h1>Home</h1>'),
  'other.html': html('<section id="feature"><h2>Other</h2></section>'),
  'tailwind.html': html('<section id="feature"><h2>Tailwind</h2></section>')
};
const rule = (name: string, selector: string, source: string) => [
  '---', `name: ${name}`, 'scope: component', 'type: card', `source: ${source}`, `selector: ${selector}`, 'captured: 2026-12-31', 'method: measured', '---', '',
  '## Tokens', '- The component uses no custom properties.', '',
  '## Anatomy', '- container — div: display block, padding 24px', '',
  '## States', 'None.', '', '## Motion', 'None.', '',
  '## Responsive', '- Checked at 1280px (this width came from the Figma frame).', ''
].join('\n');

describe('The On spec list of each page', { timeout: 120_000 }, () => {
  it('wave 3 A6: the list, the pins and the count have only this page\'s components', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups, files });
    const origin = new URL(app.page.url()).origin;
    new DesignStore(app.dir).save('localhost.component.feature.design.md', rule('feature', '#feature', `${origin}/tailwind.html`));
    const saved = () => new SpecStore(app.dir).readState().components.map(c => c.id).sort();
    const ids = (part: string) => app.page.locator(`[data-part="${part}"]`).evaluateAll(els => els.map(el => el.getAttribute('data-component-id')).sort());
    const listed = async (address: string) => {
      await app.page.goto(`${origin}${address}`);
      await app.settled();
      await clickBlink(app.page);
      // Without a component on this page the panel opens on another tab
      await app.page.locator('[data-tab="on-spec"]').click();
      await app.page.locator('[data-part="on-spec-summary"]').waitFor();
    };

    await app.page.goto(`${origin}/tailwind.html`);
    await app.settled();
    await expect.poll(saved, { timeout: 15_000 }).toEqual(['#feature::/tailwind.html']);

    // This page has an element with that selector too
    await listed('/other.html');
    await expect.poll(() => ids('on-spec-row')).toEqual(['#feature::/other.html']);
    expect(await ids('on-spec-pin')).toEqual(['#feature::/other.html']);
    expect(await app.page.locator('[data-part="on-spec-summary"]').textContent()).toMatch(/^[01]\/1 on spec/);

    await listed('/');
    await expect.poll(saved).toEqual(['#feature::/other.html', '#feature::/tailwind.html']);
    expect(await ids('on-spec-row')).toEqual([]);
    expect(await app.page.locator('[data-part="on-spec-summary"]').textContent()).toContain('No components checked yet.');

    // The address after ? or # is no other page
    await listed('/tailwind.html?tab=1#top');
    await expect.poll(() => ids('on-spec-row')).toEqual(['#feature::/tailwind.html']);

    // A page change without a reload
    await app.page.evaluate(() => {
      history.pushState(null, '', '/next');
      document.querySelector('main')!.innerHTML = '<p>Next</p>';
    });
    await expect.poll(() => ids('on-spec-row')).toEqual([]);
    expect(saved()).toEqual(['#feature::/other.html', '#feature::/tailwind.html']);
  });
});
