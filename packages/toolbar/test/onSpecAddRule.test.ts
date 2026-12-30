/// <reference lib="dom" />
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { SpecStore } from '@luci-dev/brain';
import { launch } from '../../capture/test/browser.js';
import { buildToolbarBundle, openFixtureApp, styleOf } from './blinkHelpers.js';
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

it('wave 3 A7: a padding change from 16 to 12 px right after "Add a rule" is drift', { timeout: 60_000 }, async () => {
  const app = await openFixtureApp({ browser, bundle, cleanups });
  const css = path.join(app.dir, 'src/components/Card.css');
  const change = async (from: number, to: number) => {
    fs.writeFileSync(css, fs.readFileSync(css, 'utf8').replace(`padding: ${from}px`, `padding: ${to}px`));
    await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe(`${to}px`);
  };
  const store = new SpecStore(app.dir);
  const card = () => store.readState().components.find(c => c.id === '#card-1::/');
  await change(12, 16);
  // It had a rule before, so it has a row with "Add a rule"
  store.saveVerdicts({ components: [{
    id: '#card-1::/', name: 'Card', selector: '#card-1', page: app.page.url(), ruleFile: null, state: 'no-rule', reason: 'missing-rule', hadRule: true,
    checkedAt: new Date().toISOString(), widthsChecked: [1440], matches: 0, differences: [], fixRounds: 0, needsHuman: false
  }] });
  await app.page.reload();
  await app.settled();
  await clickBlink(app.page);
  await app.page.locator('[data-tab="on-spec"]').click();
  await app.page.locator('[data-part="on-spec-row"][data-component-id="#card-1::/"] [data-action="add-rule"]').click();
  await app.page.locator('[data-part="rule-added-undo"]').waitFor();
  expect(card()?.state).toBe('on-spec');

  await change(16, 12);
  await expect.poll(() => card()?.state, { timeout: 10_000 }).toBe('drift');
  expect(card()!.differences).toEqual(expect.arrayContaining([expect.objectContaining({ property: 'padding', expected: '16px', actual: '12px' })]));
});
