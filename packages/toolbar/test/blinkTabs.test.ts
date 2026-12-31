/// <reference lib="dom" />
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser } from 'playwright';
import { blinkSummarySchema } from '@luci-dev/format/capture';
import { launch } from '../../capture/test/browser.js';
import { DEFAULT_BLINK_SESSION, buildToolbarBundle, openFixtureApp, runAgentTurn, runBlinkHook, styleOf } from './blinkHelpers.js';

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

  it('wave4 check: a side effect kept in one tab does not come back for the agent from the other', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups });
    fs.appendFileSync(path.join(app.dir, CSS), '\n.card-box { padding-left: 21px; }\n');
    await app.page.reload();
    await app.settled();
    await app.annotate('#card-1', 'Change this');
    const second = await app.ctx.newPage();
    const secondSaved: number[] = [];
    second.on('response', res => { if (res.request().method() === 'POST' && res.url().endsWith('/blink/summary')) secondSaved.push(res.status()); });
    await second.goto(app.page.url());
    await app.settled(second);
    const saved = () => blinkSummarySchema.parse(JSON.parse(fs.readFileSync(path.join(app.dir, '.luci', 'local', 'blink.json'), 'utf8')));
    await runAgentTurn(app, [{
      file: CSS,
      apply: async () => {
        app.save(CSS, 'padding-left: 21px', 'padding-left: 44px');
        await expect.poll(() => styleOf(second, '#card-2', 'padding-left')).toBe('44px');
      }
    }]);
    await expect.poll(() => secondSaved.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(saved().counts.sideEffects).toBeGreaterThan(0);

    await app.openChangesTab();
    await app.page.locator('[data-action="keep-changes"]').click();
    await expect.poll(() => saved().counts.sideEffects).toBe(0);
    // A command that changes nothing: both open pages check whether their result still holds
    const before = Date.parse(saved().updatedAt);
    await app.page.waitForTimeout(1200);
    runBlinkHook(app.dir, 'pre-tool-use-edit.json', ['--phase', 'pre'], DEFAULT_BLINK_SESSION, p => { p['tool_name'] = 'Bash'; p['tool_input'] = { command: 'ls' }; p['tool_use_id'] = 'toolu_ls'; });
    app.stop();
    await expect.poll(() => Date.parse(saved().updatedAt), { timeout: 15_000 }).toBeGreaterThan(before);
    await app.page.waitForTimeout(3000);
    expect(saved().counts.sideEffects).toBe(0);
  });

  it('round5 check: changes kept in one tab while the other still checks are not saved again', async () => {
    const app = await openFixtureApp({ browser, bundle, cleanups });
    fs.appendFileSync(path.join(app.dir, CSS), '\n.card-box { padding-left: 21px; }\n');
    await app.page.reload();
    await app.settled();
    await app.annotate('#card-1', 'Change this');
    const second = await app.ctx.newPage();
    await second.goto(app.page.url());
    await app.settled(second);
    // Slow like a tab in the background: its check ends after the changes are kept
    let [started, checked] = [0, 0];
    await second.route(/\/blink\/context$/, async r => {
      started++;
      if (r.request().method() === 'POST') await new Promise(done => setTimeout(done, 5000));
      await r.continue().catch(() => undefined);
      checked++;
    });
    let saved = 0;
    second.on('request', req => { if (req.method() === 'POST' && req.url().endsWith('/blink/summary')) saved++; });
    await runAgentTurn(app, [{
      file: CSS,
      apply: async () => { app.save(CSS, 'padding-left: 21px', 'padding-left: 44px'); await expect.poll(() => styleOf(app.page, '#card-2', 'padding-left')).toBe('44px'); }
    }]);
    await app.openChangesTab();
    await expect.poll(() => started, { timeout: 15_000 }).toBeGreaterThan(0);
    await app.page.locator('[data-action="keep-changes"]').click();
    await expect.poll(() => app.summary()!.counts.sideEffects).toBe(0);
    await expect.poll(() => checked, { timeout: 15_000 }).toBeGreaterThan(0);
    await second.waitForTimeout(2500);
    expect([saved, app.summary()!.counts.sideEffects]).toEqual([0, 0]);
  });

  it('round5 check: Keep on ?p=1 does not hide a side effect that only ?p=2 shows, and neither does its own result', async () => {
    const css = '.card { padding: 8px; }\n';
    const app = await openFixtureApp({
      browser, bundle, cleanups, query: '?p=1',
      files: {
        'package.json': JSON.stringify({ name: 'pages', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Pages</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Card.css': css,
        'src/Card.jsx': "import './Card.css';\nexport function Card({ id }) { return <article id={id} className=\"card\">{id}</article>; }\n",
        'src/App.jsx': "import { Card } from './Card.jsx';\nconst second = new URLSearchParams(location.search).get('p') === '2';\nexport default function App() { return <main><Card id=\"c1\" />{second ? <Card id=\"c2\" /> : null}</main>; }\n"
      }
    });
    await app.annotate('#c1', 'More room');
    const second = await app.ctx.newPage();
    await second.goto(app.page.url().replace('p=1', 'p=2'));
    await app.settled(second);
    // The first tab asks before this one has a result, and its own "nothing else changed" is saved after it
    await second.route(/\/blink\/context$/, async r => { if (r.request().method() === 'POST') await new Promise(done => setTimeout(done, 400)); await r.continue().catch(() => undefined); });
    await app.page.route(/\/blink\/summary$/, async r => { await new Promise(done => setTimeout(done, 1200)); await r.continue().catch(() => undefined); }, { times: 1 });
    await runAgentTurn(app, [{
      file: 'src/Card.css',
      apply: async () => { app.write('src/Card.css', css.replace('8px', '20px')); await expect.poll(() => styleOf(second, '#c2', 'padding-top')).toBe('20px'); }
    }], { keepEarlierResult: true });
    await app.page.waitForTimeout(2500);
    expect(app.summary()?.counts.sideEffects).toBe(1);
    await app.openChangesTab();
    await app.page.locator('[data-action="keep-changes"]').click();
    await app.page.waitForTimeout(1200);
    // Only the other tab is left to answer
    await app.page.close();
    runBlinkHook(app.dir, 'pre-tool-use-edit.json', ['--phase', 'pre'], DEFAULT_BLINK_SESSION, p => { p['tool_name'] = 'Bash'; p['tool_input'] = { command: 'ls' }; p['tool_use_id'] = 'toolu_ls'; });
    app.stop();
    await expect.poll(() => app.summary()!.counts.sideEffects, { timeout: 15_000 }).toBe(1);
  });
});
