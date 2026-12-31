/// <reference lib="dom" />
import { spawn } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { DesignStore, SpecStore } from '@luci-dev/brain';
import { launch } from '../../capture/test/browser.js';
import { DEFAULT_BLINK_SESSION, REPO_ROOT, buildToolbarBundle, openFixtureApp } from './blinkHelpers.js';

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

/** Vite reloads the whole page for a change in it: it exports no component. */
const PAGE = 'src/page.jsx';
const files = {
  'package.json': JSON.stringify({ name: 'gate-test', type: 'module', dependencies: { react: '19.3.1' }, devDependencies: { vite: '8.3.8' } }),
  'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Shop</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
  'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport './buy.css';\nconst root = createRoot(document.getElementById('root'));\nvoid import('./page.jsx').then(m => root.render(m.page));\n",
  [PAGE]: 'export const page = <main><h1>Shop</h1><a className="buy">Buy</a></main>;\n',
  'src/buy.css': '.buy { display: inline-block; padding: 24px; background-color: #0f62fe; color: #ffffff; font: 400 16px/24px Arial; }\n'
};
const RULE = [
  '---', 'name: buy', 'scope: component', 'type: link', 'source: http://localhost', 'selector: .buy', 'captured: 2026-12-31', 'method: measured', '---', '',
  '## Tokens', '- The component uses no custom properties.', '',
  '## Anatomy',
  '- container — a: display inline-block, padding 24px, background-color #0f62fe',
  '- label — text: font-family Arial, font-size 16px, font-weight 400, line-height 24px, color #ffffff', '',
  '## States', 'None.', '', '## Motion', 'None.', '',
  '## Responsive', '- Checked at 1280px (this width came from the Figma frame).', ''
].join('\n');

/** The app with one rule, its component checked and on spec, with edit tracking on. */
async function openShop() {
  const app = await openFixtureApp({ browser, bundle, cleanups, files });
  new DesignStore(app.dir).save('localhost.component.buy.design.md', RULE);
  const verdict = () => new SpecStore(app.dir).readState().components.find(c => c.selector.includes('a') && c.ruleFile?.includes('buy'))?.state;
  await app.page.reload();
  await app.settled();
  await expect.poll(verdict, { timeout: 15_000 }).toBe('on-spec');
  return { app, verdict };
}

/** The page itself loads as fast as always, what it shows comes 0.9 seconds later. */
const slowContent = (page: Page) => page.route(/\/src\/page\.jsx/, async route => {
  await new Promise(resolve => setTimeout(resolve, 900));
  await route.continue().catch(() => {});
});

/** The agent stops: the command its Stop hook runs. */
const stopAgent = (dir: string) => new Promise<{ code: number | null; said: string }>((resolve, reject) => {
  const child = spawn(process.execPath, [path.join(REPO_ROOT, 'packages', 'cli', 'dist', 'bin.js'), 'spec', 'gate', '--agent', 'claude'], { cwd: dir, windowsHide: true });
  let said = '';
  child.stdout.on('data', chunk => { said += String(chunk); });
  child.stderr.on('data', chunk => { said += String(chunk); });
  child.on('error', reject);
  child.on('close', code => resolve({ code, said }));
  child.stdin.end(JSON.stringify({ hook_event_name: 'Stop', session_id: DEFAULT_BLINK_SESSION, stop_hook_active: false }));
});

describe('The On spec stop with a real page', { timeout: 120_000 }, () => {
  it('wave 3 A2: after a full reload the stop waits for content that comes late, and lets a right edit go', async () => {
    const { app } = await openShop();
    await slowContent(app.page);

    app.before(PAGE, 'wrong');
    app.save(PAGE, 'className="buy"', 'className="buy" style={{ padding: 10 }}');
    app.after(PAGE, 'wrong');
    const wrong = await stopAgent(app.dir);
    expect(wrong.code, wrong.said).toBe(2);
    expect(wrong.said).toContain('10px');

    app.before(PAGE, 'right');
    app.save(PAGE, ' style={{ padding: 10 }}', '');
    app.after(PAGE, 'right');
    const right = await stopAgent(app.dir);
    expect(right).toEqual({ code: 0, said: '' });

    // The edit takes the component away: there is nothing to fix
    app.before(PAGE, 'removed');
    app.save(PAGE, '<a className="buy">Buy</a>', '');
    app.after(PAGE, 'removed');
    expect(await stopAgent(app.dir)).toEqual({ code: 0, said: '' });
    await expect.poll(() => new SpecStore(app.dir).readState().components.length).toBe(0);
  });

  it('wave 4 C7: the stop waits for late content after a page change without a reload, and lets a removed component go', async () => {
    const { app } = await openShop();
    const saved = () => new SpecStore(app.dir).readState().components.filter(c => c.id.endsWith('::/b')).map(c => c.state).join();
    /** A router: the address changes at once, the screen's content comes later. */
    const show = (to: string, ms: number, html: string) => app.page.evaluate(([to, ms, html]) => {
      history.pushState(null, '', to);
      document.querySelector('main')!.innerHTML = '';
      setTimeout(() => { document.querySelector('main')!.innerHTML = html; }, ms);
    }, [to, ms, html] as const);
    /** An edit on another screen, then the stop while /b is still empty. */
    const stopOnB = async (id: string, from: string, to: string, html: string) => {
      await show('/c', 0, '<h1>Other</h1>');
      await app.page.waitForTimeout(1500);
      app.before('src/buy.css', id);
      app.save('src/buy.css', from, to);
      app.after('src/buy.css', id);
      await app.page.waitForTimeout(100);
      await show('/b', 900, html);
      const startedAt = Date.now();
      return { ...await stopAgent(app.dir), ms: Date.now() - startedAt };
    };
    // Past the wait that follows the page load
    await app.page.waitForTimeout(4000);
    await show('/b', 0, '<a class="buy">Buy</a>');
    await expect.poll(saved, { timeout: 10_000 }).toBe('on-spec');

    const wrong = await stopOnB('wrong', 'Arial; }', 'Arial; }\n/* 1 */', '<a class="buy" style="padding: 10px">Buy</a>');
    expect(wrong.code, wrong.said).toBe(2);
    expect(wrong.said).toContain('10px');
    expect(wrong.ms).toBeLessThan(9000);

    const right = await stopOnB('right', '/* 1 */', '/* 2 */', '<a class="buy">Buy</a>');
    expect(right).toMatchObject({ code: 0, said: '' });

    const gone = await stopOnB('gone', '/* 2 */', '/* 3 */', '<h1>No component</h1>');
    expect(gone).toMatchObject({ code: 0, said: '' });
    expect(gone.ms).toBeLessThan(9000);
    await expect.poll(saved).toBe('');
  });

  it('wave 3 A2: another tab of the same screen that reloads slowly keeps the saved drift', async () => {
    const { app, verdict } = await openShop();
    const second = await app.ctx.newPage();
    await second.goto(app.page.url());
    await app.settled(second);
    await slowContent(second);

    app.before('src/buy.css', 'drift');
    app.save('src/buy.css', 'padding: 24px', 'padding: 10px');
    app.after('src/buy.css', 'drift');
    await expect.poll(verdict, { timeout: 10_000 }).toBe('drift');
    const seen: unknown[] = [];
    const watching = setInterval(() => seen.push(verdict()), 20);
    await second.reload({ waitUntil: 'commit' });
    await second.locator('.buy').waitFor();
    clearInterval(watching);
    expect(seen.length).toBeGreaterThan(20);
    expect(new Set(seen)).toEqual(new Set(['drift']));
    expect((await stopAgent(app.dir)).code).toBe(2);
  });

  it('wave 4 C5: a second tab that never shows the component leaves its drift alone, until it is fixed or the tab that shows it is closed', async () => {
    const { app, verdict } = await openShop();
    const second = await app.ctx.newPage();
    await second.route(/\/src\/page\.jsx/, route => route.abort());
    await second.goto(app.page.url());
    await second.waitForTimeout(3000);
    const css = async (id: string, from: string, to: string) => {
      app.before('src/buy.css', id);
      app.save('src/buy.css', from, to);
      app.after('src/buy.css', id);
      await app.page.waitForTimeout(100);
    };

    await css('drift', 'padding: 24px', 'padding: 10px');
    await expect.poll(verdict, { timeout: 10_000 }).toBe('drift');
    await second.reload({ waitUntil: 'commit' });
    // The second tab has checked, and has stopped waiting for its content
    await second.waitForTimeout(5000);
    expect(verdict()).toBe('drift');
    expect((await stopAgent(app.dir)).code).toBe(2);

    await css('fixed', 'padding: 10px', 'padding: 24px');
    expect(await stopAgent(app.dir)).toEqual({ code: 0, said: '' });
    expect(verdict()).toBe('on-spec');

    // An edit that reloads both tabs at once
    app.before(PAGE, 'reload');
    app.save(PAGE, 'className="buy"', 'className="buy" style={{ padding: 9 }}');
    app.after(PAGE, 'reload');
    expect((await stopAgent(app.dir)).code).toBe(2);
    await app.page.waitForTimeout(5000);
    expect(verdict()).toBe('drift');
    app.before(PAGE, 'reload back');
    app.save(PAGE, ' style={{ padding: 9 }}', '');
    app.after(PAGE, 'reload back');
    expect(await stopAgent(app.dir)).toEqual({ code: 0, said: '' });

    // The second tab is done first: its check doesn't count for what only the first tab can see
    await app.page.route(/buy\.css/, async route => {
      await new Promise(resolve => setTimeout(resolve, 1500));
      await route.continue().catch(() => {});
    });
    await css('again', 'padding: 24px', 'padding: 10px');
    const late = await stopAgent(app.dir);
    expect(late.code, late.said).toBe(2);
    await second.waitForTimeout(5000);
    expect(verdict()).toBe('drift');
    await app.page.close();
    await expect.poll(verdict, { timeout: 15_000 }).toBeUndefined();
  });
});
