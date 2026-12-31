/// <reference lib="dom" />
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { blinkSummarySchema } from '@luci-dev/format/capture';
import { launch } from '../../capture/test/browser.js';
import { buildToolbarBundle, openFixtureApp, runAgentTurn, styleOf } from './blinkHelpers.js';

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

const CSS = 'src/components/Card.css';

describe('Blink with one page in two tabs', { timeout: 120_000 }, () => {
  it('wave 4 C5: a later result of the other tab does not hide a side effect, and an old one does not stay', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups });
    // The narrow tab doesn't show the cards nobody asked to change
    fs.appendFileSync(path.join(app.dir, CSS), '\n@media (max-width: 500px) { .card-box:not(#card-1) { display: none; } }\n.card-box { padding-left: 21px; }\n');
    await app.page.waitForTimeout(400);
    await app.page.reload();
    await app.settled();
    await app.annotate('#card-1', 'Change this');

    const narrow = await app.ctx.newPage();
    await narrow.setViewportSize({ width: 400, height: 800 });
    const narrowSaved: number[] = [];
    narrow.on('response', res => {
      if (res.request().method() === 'POST' && res.url().endsWith('/blink/summary')) narrowSaved.push(Date.now());
    });
    await narrow.route(/\/blink\/context$/, async route => {
      if (route.request().method() === 'POST') await new Promise(resolve => setTimeout(resolve, 1500));
      await route.continue().catch(() => {});
    });
    await narrow.goto(app.page.url());
    await app.settled(narrow);
    const saved = () => blinkSummarySchema.parse(JSON.parse(fs.readFileSync(path.join(app.dir, '.luci', 'local', 'blink.json'), 'utf8')));
    const turn = (from: string, to: string, px: string) => runAgentTurn(app, [{
      file: CSS,
      apply: async () => {
        app.save(CSS, from, to);
        await expect.poll(() => styleOf(app.page, '#card-2', 'padding-left')).toBe(px);
      }
    }]);

    await turn('padding-left: 21px', 'padding-left: 44px', '44px');
    expect(app.summaries.at(-1)!.counts.sideEffects).toBeGreaterThan(0);
    await expect.poll(() => narrowSaved.length, { timeout: 15_000 }).toBe(1);
    expect(saved().counts.sideEffects).toBeGreaterThan(0);

    // The first tab still has its old finding while it compares the next edit: that one is not saved again
    await app.page.route(/\/blink\/context$/, async route => {
      if (route.request().method() === 'POST') await new Promise(resolve => setTimeout(resolve, 5000));
      await route.continue().catch(() => {});
    });
    const second = turn('padding-left: 44px', 'padding-left: 48px', '48px');
    await expect.poll(() => narrowSaved.length, { timeout: 15_000 }).toBe(2);
    expect(saved().counts.sideEffects).toBe(0);
    await second;
    await expect.poll(() => saved().counts.sideEffects, { timeout: 5000 }).toBeGreaterThan(0);

    // The first tab is closed: its finding is not kept past the next edit
    const first = app.page;
    app.before(CSS, 'next');
    await first.close();
    app.save(CSS, 'padding-left: 48px', 'padding-left: 45px');
    await expect.poll(() => styleOf(narrow, '#card-1', 'padding-left')).toBe('45px');
    app.after(CSS, 'next');
    app.stop();
    await expect.poll(() => narrowSaved.length, { timeout: 15_000 }).toBe(3);
    expect(saved().counts.sideEffects).toBe(0);
  });
});
