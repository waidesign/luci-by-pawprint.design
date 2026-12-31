/// <reference lib="dom" />
/**
 * Who may talk to `luci serve`, in a real browser (brief 12): the app loads the real /toolbar.js from
 * a bridge started as `luci serve` starts it, and a page on another port of this computer tries
 * everything a page can.
 */
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser, BrowserContext, Page } from 'playwright';
import { FeedbackStore, initProject } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { allowOrigin } from '../../cli/src/serve/allowedOrigins.js';
import { startBridge, type Bridge, type BridgeOptions } from '../../cli/src/serve/bridge.js';
import { launch } from '../../capture/test/browser.js';

interface Site { origin: string; html: string; close(): Promise<void> }

/** A page on its own free port of this computer. */
function serveSite(): Promise<Site> {
  const site = { origin: '', html: '' } as Site;
  const server = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(site.html); });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    site.origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    site.close = () => new Promise(done => { server.closeAllConnections(); server.close(() => done()); });
    resolve(site);
  }));
}

let browser: Browser;
let bundle: string;
let app: Site;
let other: Site;
const cleanups: (() => unknown)[] = [];
beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  [browser, app, other, bundle] = await Promise.all([launch(), serveSite(), serveSite(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
afterAll(async () => { await browser?.close(); await app?.close(); await other?.close(); });

async function project(allowed: string[]): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-access-'));
  cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop' }), 'utf8');
  await initProject(dir, { registry: new SkillRegistry({ user: false }) });
  for (const origin of allowed) allowOrigin(dir, origin);
  return dir;
}
async function serve(dir: string, options: Partial<BridgeOptions> = {}): Promise<Bridge> {
  const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle, ...options });
  cleanups.push(() => bridge.close());
  return bridge;
}
async function context(): Promise<BrowserContext> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  cleanups.push(() => ctx.close());
  return ctx;
}
/** The app with the loader's script tag, as `luci toolbar` adds it. */
async function openApp(ctx: BrowserContext, bridgeUrl: string): Promise<Page> {
  app.html = `<!doctype html><title>Shop</title><h1>Shop</h1><button id="pay">Pay now</button>${[1, 2, 3, 4, 5].map(n => `<p id="part${n}" style="margin:24px 0">Part ${n}</p>`).join('')}<script src="${bridgeUrl}/toolbar.js"></script>`;
  const page = await ctx.newPage();
  await page.goto(app.origin);
  await page.locator('[data-action="annotate"]').waitFor();
  return page;
}
async function annotate(page: Page, comment: string, selector = '#pay'): Promise<void> {
  if ((await page.locator('[data-action="annotate"]').getAttribute('aria-pressed')) !== 'true') await page.click('[data-action="annotate"]');
  await page.click(selector, { force: true });
  await page.fill('[data-part="comment"]', comment);
  await page.click('[data-action="save-note"]');
  await page.locator('[data-part="note-form"]').waitFor({ state: 'detached' });
}
const notes = (dir: string) => new FeedbackStore(dir).list().map(i => i.comment);

describe('luci serve and real pages', { timeout: 90_000 }, () => {
  it("security 1, security 7: a page on another port can't read the project, Blink records or a key, and can't write", async () => {
    const dir = await project([app.origin]);
    new FeedbackStore(dir).add({ page: { url: `${app.origin}/` }, target: { kind: 'element', selector: '#pay', element: 'button' }, comment: 'private note', intent: 'fix', priority: 'low' });
    const unknown: string[] = [];
    const bridge = await serve(dir, { onUnknownAddress: a => unknown.push(a) });
    const ctx = await context();
    other.html = '<!doctype html><title>Other</title><p>Other app</p>';
    const page = await ctx.newPage();
    await page.goto(other.origin);

    const tried = await page.evaluate(async (base) => {
      const read = async (label: string, run: () => Promise<Response>) => {
        try {
          const res = await run();
          return { label, type: res.type, status: res.status, text: await res.text() };
        } catch (err) {
          return { label, type: 'refused', status: 0, text: String(err) };
        }
      };
      const json = { 'content-type': 'application/json', 'x-luci': '1' };
      const note = JSON.stringify({ page: { url: `${location.origin}/` }, target: { kind: 'element', selector: 'p', element: 'p' }, comment: 'planted', intent: 'fix', priority: 'high' });
      const results = [];
      for (const route of ['/health', '/feedback', '/checks', '/tokens', '/design', '/spec', '/spec/settings', '/profile', '/figma', '/updates', '/blink/records', '/blink/context']) {
        results.push(await read(`GET ${route}`, () => fetch(`${base}${route}`)));
        results.push(await read(`GET ${route} with x-luci`, () => fetch(`${base}${route}`, { headers: { 'x-luci': '1' } })));
      }
      results.push(await read('POST /connect', () => fetch(`${base}/connect`, { method: 'POST', headers: json, body: '{}' })));
      results.push(await read('POST /feedback', () => fetch(`${base}/feedback`, { method: 'POST', headers: json, body: note })));
      results.push(await read('PATCH /spec/settings', () => fetch(`${base}/spec/settings`, { method: 'PATCH', headers: json, body: '{"blockDone":true}' })));
      results.push(await read('POST /updates/apply', () => fetch(`${base}/updates/apply`, { method: 'POST', headers: json, body: '{}' })));
      // Without a preflight: the page can send these, but reads nothing
      const opaque = [
        await read('no-cors GET', () => fetch(`${base}/feedback`, { mode: 'no-cors' })),
        await read('no-cors POST', () => fetch(`${base}/feedback`, { method: 'POST', mode: 'no-cors', headers: { 'x-luci': '1' }, body: note })),
        await read('no-cors connect', () => fetch(`${base}/connect`, { method: 'POST', mode: 'no-cors', body: '{}' }))
      ];
      // A data route as a script
      const asScript = await new Promise<string>(resolve => {
        const s = document.createElement('script');
        s.src = `${base}/feedback`;
        s.onload = () => resolve('loaded');
        s.onerror = () => resolve('blocked');
        document.head.append(s);
      });
      return { results, opaque, asScript };
    }, bridge.url);

    const sentence = `Luci doesn't know this address yet: ${other.origin}. If it's your app, run \`luci toolbar allow ${other.origin}\` in your project.`;
    for (const r of tried.results) expect([r.label, r.status, r.text]).toEqual([r.label, 403, JSON.stringify({ error: sentence })]);
    for (const r of tried.opaque) expect([r.label, r.type, r.text]).toEqual([r.label, 'opaque', '']);
    expect(tried.asScript).toBe('blocked');
    expect(notes(dir)).toEqual(['private note']);
    // Only the real /connect asks the person
    expect(unknown).toEqual([other.origin]);
  });

  it('security 1: an app nobody allowed yet asks the person, keeps its notes in the browser, and connects after the yes', async () => {
    const dir = await project([]);
    const asked: string[] = [];
    const bridge = await serve(dir, { onUnknownAddress: a => asked.push(a) });
    const page = await openApp(await context(), bridge.url);
    expect(await page.locator('[data-part="connection"]').innerText()).toBe('This browser');
    await expect.poll(() => asked).toEqual([app.origin]);
    await annotate(page, 'Written before the yes');
    await page.keyboard.press('Escape');
    await page.click('[data-action="connect"]');
    expect(await page.locator('[data-part="error"]').innerText()).toContain(`Luci doesn't know this address yet: ${app.origin}. If it's your app, run \`luci toolbar allow ${app.origin}\` in your project, then click here.`);
    expect(notes(dir)).toEqual([]);

    allowOrigin(dir, app.origin);
    await page.click('[data-action="connect"]');
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
    expect(notes(dir)).toEqual(['Written before the yes']);
  });

  it("security 1: the chip tells apart an address Luci doesn't know, luci serve not running, and no .luci/ yet, and follows a new try", async () => {
    const chip = (page: Page) => page.locator('[data-part="connection"]');
    const unknown = `Luci doesn't know this address yet: ${app.origin}. If it's your app, run \`luci toolbar allow ${app.origin}\` in your project, then click here.`;
    const dir = await project([]);
    let bridge = await serve(dir);
    const page = await openApp(await context(), bridge.url);
    expect(await chip(page).getAttribute('title')).toBe(unknown);

    // luci serve stops: a click says so, in the message and in the tooltip
    const { port, url } = bridge;
    await bridge.close();
    await page.click('[data-action="connect"]');
    await expect.poll(() => chip(page).getAttribute('title')).toMatch(/^Not connected to your project \(.*\)\. Run `luci serve` in it to save notes where your agent reads them, then click here\. Until then, they stay in this browser\.$/);
    // It runs again, and still doesn't know the address
    bridge = await serve(dir, { port });
    expect(bridge.url).toBe(url);
    await page.click('[data-action="connect"]');
    await expect.poll(() => chip(page).getAttribute('title')).toBe(unknown);
    expect(await page.locator('[data-part="error"] .error').innerText()).toBe(unknown);

    // Allowed, but the folder has no .luci/ yet: today's words
    allowOrigin(dir, app.origin);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-empty-'));
    cleanups.push(() => fs.rmSync(empty, { recursive: true, force: true }));
    await bridge.close();
    const noLuci = await serve(empty, { port, testLocalPages: true });
    await page.click('[data-action="connect"]');
    await expect.poll(() => chip(page).getAttribute('title')).toBe(`luci serve is running, but ${empty} has no .luci/ yet: run \`luci init\` there. Until then, notes stay in this browser.`);
    await noLuci.close();
    await serve(dir, { port });
    await page.click('[data-action="connect"]');
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
  });

  it('security 1: in Layout a click on the chip tries again too, and a plan that is not sent yet stays', async () => {
    const dir = await project([]);
    const bridge = await serve(dir);
    const page = await openApp(await context(), bridge.url);
    await annotate(page, 'Written before the yes');
    await page.keyboard.press('Escape');
    await page.click('[data-mode="layout"]');
    const chip = page.locator('luci-layout [data-part="connection"]');
    const unknown = `Luci doesn't know this address yet: ${app.origin}. If it's your app, run \`luci toolbar allow ${app.origin}\` in your project, then click here.`;
    expect(await chip.getAttribute('title')).toBe(unknown);
    await page.click('luci-layout [data-action="connect"]');
    expect(await page.locator('luci-layout [data-part="error"] .error').innerText()).toBe(unknown);
    // The tooltip follows the last try, as in Feedback
    await page.route('**/health', r => r.abort());
    await page.click('luci-layout [data-action="connect"]');
    await expect.poll(() => chip.getAttribute('title')).toContain('Run `luci serve`');
    await page.unroute('**/health');

    await page.click('#pay', { force: true });
    await page.fill('#input-width', '300px');
    await page.keyboard.press('Enter');
    await expect.poll(() => page.locator('#pay').evaluate(el => el.getBoundingClientRect().width)).toBe(300);
    allowOrigin(dir, app.origin);
    await page.click('luci-layout [data-action="connect"]');
    await page.locator('luci-layout [data-part="connection"]:text-is("Project")').waitFor();
    expect(notes(dir)).toEqual(['Written before the yes']);
    expect(await page.locator('#pay').evaluate(el => el.getBoundingClientRect().width)).toBe(300);
    await page.click('[data-action="add-layout-notes"]');
    await expect.poll(() => notes(dir).length).toBe(2);
  });

  it('round5 check: a kept note on one word moves too when the project has a newer one with the same comment on another word, and of two equal notes both move', async () => {
    const dir = await project([]);
    const bridge = await serve(dir);
    const page = await openApp(await context(), bridge.url);
    const word = (selectedText: string) => ({ kind: 'text' as const, selector: '#part1', element: 'p', selectedText });
    await page.evaluate(target => {
      const at = new Date(Date.now() - 60_000).toISOString();
      const kept = (n: number, note: object) => ({ id: `kept-000${n}`, ref: `P1-A${n}`, page: { url: `${location.origin}/`, route: '/' }, intent: 'fix', priority: 'medium', status: 'pending', createdAt: at, updatedAt: at, thread: [], ...note });
      const twin = { target: { kind: 'element', selector: '#pay', element: 'button' }, comment: 'Twin' };
      localStorage.setItem('luci.feedback', JSON.stringify([kept(1, { target, comment: 'Typo' }), kept(2, twin), kept(3, twin)]));
    }, word('Part'));
    // Added meanwhile, from another tab that was connected
    new FeedbackStore(dir).add({ page: { url: `${app.origin}/` }, target: word('1'), comment: 'Typo', intent: 'fix', priority: 'medium' });

    // The first twin was moved before, and the answer got lost
    new FeedbackStore(dir).add({ page: { url: `${app.origin}/` }, target: { kind: 'element', selector: '#pay', element: 'button' }, comment: 'Twin', intent: 'fix', priority: 'medium' });

    allowOrigin(dir, app.origin);
    await page.reload();
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
    expect(new FeedbackStore(dir).list().map(i => `${i.comment} ${i.target.selectedText ?? ''}`).sort()).toEqual(['Twin ', 'Twin ', 'Typo 1', 'Typo Part']);
    expect(await page.evaluate(() => localStorage.getItem('luci.feedback'))).toBe('[]');
  });

  it('security 1: in Layout an open sketch, a plan made while Luci checks, and another mode opened meanwhile survive a slow connection', async () => {
    const dir = await project([]);
    const bridge = await serve(dir);
    const ctx = await context();
    const page = await openApp(ctx, bridge.url);
    const layout = async (p: Page) => { await p.click('[data-mode="layout"]'); await p.locator('luci-layout [data-action="connect"]').waitFor(); };
    /** `/health` answers, but only after `release()`. */
    const slow = async (p: Page) => {
      let release = () => {};
      const gate = new Promise<void>(r => { release = r; });
      await p.route('**/health', async r => { await gate; await r.continue(); });
      return release;
    };
    const connected = (p: Page, host: string) => p.locator(`${host} [data-part="connection"]:text-is("Project")`).waitFor();

    // Two tabs, each with a click on its way. In the first a sketch is open, in the second a plan is made meanwhile
    const second = await openApp(ctx, bridge.url);
    await annotate(page, 'Written before the yes');
    await page.keyboard.press('Escape');
    await layout(page);
    await layout(second);
    await page.click('[data-action="new-page"]');
    await page.fill('[data-part="wf-route"]', '/plans');
    allowOrigin(dir, app.origin);
    const releases = [await slow(page), await slow(second)];
    await page.click('luci-layout [data-action="connect"]');
    await second.click('luci-layout [data-action="connect"]');
    expect(await second.locator('luci-layout [data-action="connect"]').isDisabled()).toBe(true);
    await second.click('#pay', { force: true });
    await second.fill('#input-width', '300px');
    await second.keyboard.press('Enter');
    for (const release of releases) release();
    await connected(page, 'luci-layout');
    await connected(second, 'luci-layout');
    expect(await page.locator('[data-part="wf-route"]').inputValue()).toBe('/plans');
    expect(await second.locator('#pay').evaluate(el => el.getBoundingClientRect().width)).toBe(300);
    expect(notes(dir)).toEqual(['Written before the yes']);
    await page.click('[data-action="wf-notes"]');
    await expect.poll(() => new FeedbackStore(dir).list().find(n => n.wireframe)?.wireframe?.route).toBe('/plans');
    await second.click('[data-action="add-layout-notes"]');
    await expect.poll(() => notes(dir).length).toBe(3);

    // Feedback opened while Layout was checking gets the project too
    fs.rmSync(path.join(dir, '.luci', 'feedback'), { recursive: true, force: true });
    const third = await ctx.newPage();
    let up = false;
    await third.route('**/health', r => (up ? r.fallback() : r.abort()));
    await third.goto(app.origin);
    await third.locator('luci-toolbar, luci-feedback, luci-layout').first().waitFor({ state: 'attached' });
    await layout(third);
    // Layout measures the page first, and takes no click until then
    await expect.poll(async () => { await third.click('#pay', { force: true }); return third.locator('#input-width').count(); }).toBe(1);
    await third.fill('#input-width', '300px');
    await third.keyboard.press('Enter');
    up = true;
    const release = await slow(third);
    await third.click('luci-layout [data-action="connect"]');
    await third.click('[data-mode="feedback"]');
    await third.locator('luci-feedback').waitFor({ state: 'attached' });
    release();
    await connected(third, 'luci-feedback');
  });

  it('security 1: notes written before the yes move to the project after a reload too, once each, also with two tabs', async () => {
    const dir = await project([]);
    const bridge = await serve(dir);
    const ctx = await context();
    const tabs = [await openApp(ctx, bridge.url), await openApp(ctx, bridge.url)];
    await annotate(tabs[0]!, 'Written before the yes');
    await annotate(tabs[1]!, 'In the other tab', '#part1');
    expect(notes(dir)).toEqual([]);

    allowOrigin(dir, app.origin);
    // Slow enough that both tabs would move the notes at the same time
    await ctx.route('**/feedback', async r => { if (r.request().method() === 'POST') await new Promise(done => setTimeout(done, 300)); await r.continue(); });
    await Promise.all(tabs.map(t => t.reload()));
    await Promise.all(tabs.map(t => t.locator('[data-part="connection"]:text-is("Project")').waitFor()));
    expect(notes(dir).sort()).toEqual(['In the other tab', 'Written before the yes']);
    // Nothing is left behind in the browser
    expect(await tabs[0]!.evaluate(() => localStorage.getItem('luci.feedback'))).toBe('[]');
  });

  it('wave4 check: a kept note that only looks like one in the project moves too, a done one stays done, and an answer that got lost doubles none', async () => {
    const dir = await project([]);
    const bridge = await serve(dir);
    const ctx = await context();
    const page = await openApp(ctx, bridge.url);
    const store = new FeedbackStore(dir);
    const old = store.add({ page: { url: `${app.origin}/` }, target: { kind: 'element', selector: '#pay', element: 'button' }, comment: 'Too small', intent: 'fix', priority: 'medium' });
    store.markDone(old.id);
    // Small again after the first one was done; the same words on another page; and one that is done already
    await annotate(page, 'Too small');
    await annotate(page, 'Wrong color', '#part1');
    await annotate(page, 'Done in the browser', '#part2');
    store.add({ page: { url: `${app.origin}/other` }, target: { kind: 'element', selector: '#part1', element: 'p' }, comment: 'Wrong color', intent: 'fix', priority: 'medium' });
    await page.evaluate(() => {
      const kept = JSON.parse(localStorage.getItem('luci.feedback')!) as { comment: string; status: string }[];
      kept.find(i => i.comment === 'Done in the browser')!.status = 'resolved';
      localStorage.setItem('luci.feedback', JSON.stringify(kept));
    });

    allowOrigin(dir, app.origin);
    // luci serve saves the first note and stops before its answer arrives
    let lost = 0;
    await page.route('**/feedback', async r => {
      if (r.request().method() !== 'POST' || lost++) return r.continue();
      await r.fetch();
      return r.abort();
    });
    await page.reload();
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
    expect(lost).toBeGreaterThan(0);
    await page.reload();
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
    const all = new FeedbackStore(dir).list().map(i => `${i.page.route} ${i.comment} ${i.status}`).sort();
    expect(all).toEqual(['/ Done in the browser resolved', '/ Too small pending', '/ Too small resolved', '/ Wrong color pending', '/other Wrong color pending']);
    expect(await page.evaluate(() => localStorage.getItem('luci.feedback'))).toBe('[]');
  });

  it('security 1: a script in the app finds the key nowhere: not on window, in the page, storage, addresses, messages, the console or /toolbar.js', async () => {
    const dir = await project([app.origin]);
    const bridge = await serve(dir);
    const ctx = await context();
    await ctx.addInitScript(() => {
      const heard: string[] = [];
      Object.assign(window, { __heard: heard });
      window.addEventListener('message', e => { try { heard.push(JSON.stringify(e.data)); } catch { heard.push(String(e.data)); } });
      const dispatch = EventTarget.prototype.dispatchEvent;
      EventTarget.prototype.dispatchEvent = function (e) { heard.push(`${e.type} ${JSON.stringify((e as CustomEvent).detail ?? null)}`); return dispatch.call(this, e); };
    });
    const written: string[] = [];
    ctx.on('console', m => written.push(m.text()));
    ctx.on('weberror', e => written.push(String(e.error())));
    const page = await openApp(ctx, bridge.url);
    const urls: string[] = [];
    page.on('request', r => urls.push(r.url()));
    await annotate(page, 'With the key');
    expect(notes(dir)).toEqual(['With the key']);
    // A failing write too: its error must not carry the key
    await page.evaluate(async () => { await fetch('/x').catch(() => undefined); });

    const { key, figmaToken } = await (await fetch(`${bridge.url}/connect`, { method: 'POST', headers: { origin: app.origin, 'x-luci': '1', 'content-type': 'application/json' }, body: '{}' })).json() as { key: string; figmaToken: string };
    expect([key.length, figmaToken.length]).toEqual([64, 48]);

    const found = await page.evaluate(async (base) => {
      const texts: string[] = [];
      const seen = new Set<unknown>();
      const visit = (value: unknown, depth: number) => {
        if (typeof value === 'string') { texts.push(value); return; }
        if (typeof value === 'function') texts.push(Function.prototype.toString.call(value));
        if (!value || (typeof value !== 'object' && typeof value !== 'function') || depth > 6 || seen.has(value) || seen.size > 60_000) return;
        seen.add(value);
        if (value instanceof Map || value instanceof Set) for (const v of value) visit(v, depth + 1);
        for (const name of Reflect.ownKeys(value)) {
          texts.push(String(name));
          try { visit((value as Record<PropertyKey, unknown>)[name], depth + 1); } catch { /* a getter that throws */ }
        }
      };
      visit(await (window as unknown as { luciDevToolbar: Promise<unknown> }).luciDevToolbar, 0);
      visit(window, 0);
      const dom = (root: Document | ShadowRoot | Element) => {
        texts.push(root instanceof Document ? root.documentElement.outerHTML : root.innerHTML);
        for (const el of root.querySelectorAll('*')) {
          if ('value' in el) texts.push(String(el.value));
          for (const a of el.attributes) texts.push(a.value);
          visit(Object.fromEntries(Object.entries(el)), 3);
          if (el.shadowRoot) dom(el.shadowRoot);
        }
      };
      dom(document);
      texts.push(JSON.stringify({ ...localStorage }), JSON.stringify({ ...sessionStorage }), document.cookie, location.href, JSON.stringify(history.state), window.name);
      texts.push(...performance.getEntries().map(e => JSON.stringify(e)));
      texts.push(await (await fetch(`${base}/toolbar.js`)).text());
      texts.push(...(window as unknown as { __heard: string[] }).__heard);
      return texts;
    }, bridge.url);
    const everything = [...found, ...written, ...urls, await page.content()];
    // The search does see what the toolbar puts on the page
    expect(everything.some(t => t.includes(bridge.url))).toBe(true);
    for (const secret of [key, figmaToken]) expect(everything.filter(t => t.includes(secret))).toEqual([]);
    // Nor is it kept for a page that is opened later
    expect(JSON.stringify(await ctx.storageState())).not.toContain(key);
  });

  it('security 1: luci serve restarts under two open tabs: each saves its next note after one new key, with nothing lost or doubled', async () => {
    const dir = await project([app.origin]);
    let bridge = await serve(dir);
    const port = bridge.port;
    const ctx = await context();
    const tabs = [await openApp(ctx, bridge.url), await openApp(ctx, bridge.url)];
    const calls = tabs.map(() => [] as string[]);
    tabs.forEach((t, i) => t.on('request', r => { if (r.method() !== 'GET' && r.method() !== 'OPTIONS') calls[i]!.push(new URL(r.url()).pathname); }));
    await annotate(tabs[0]!, 'one');
    await annotate(tabs[1]!, 'two', '#part1');
    let part = 2;
    for (const round of ['a', 'b']) {
      await bridge.close();
      bridge = await serve(dir, { port });
      for (const c of calls) c.length = 0;
      await Promise.all(tabs.map((t, i) => annotate(t, `tab ${i} ${round}`, `#part${part + i}`)));
      part += 2;
      for (const c of calls) {
        // One new key per tab, and the note sent at most twice (another write may have met the old key first)
        expect(c.filter(r => r === '/connect'), c.join(' ')).toHaveLength(1);
        expect(c.filter(r => r === '/feedback').length, c.join(' ')).toBeLessThanOrEqual(2);
      }
    }
    expect(notes(dir).sort()).toEqual(['one', 'tab 0 a', 'tab 0 b', 'tab 1 a', 'tab 1 b', 'two']);
  });

  it('security 1: a large capture that meets an old key is saved by its one retry', async () => {
    const dir = await project([app.origin]);
    const first = await serve(dir);
    const ctx = await context();
    app.html = '<!doctype html><title>Shop</title>';
    const page = await ctx.newPage();
    const entry = fileURLToPath(new URL('../../feedback/src/backend.ts', import.meta.url));
    const backend = (await build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: 'LuciBackend', platform: 'browser', write: false, logLevel: 'silent' })).outputFiles[0]!.text;
    await page.goto(app.origin);
    await page.addScriptTag({ content: backend });
    type Backend = typeof import('../../feedback/src/backend.js');
    await page.evaluate(async url => {
      const w = window as unknown as { LuciBackend: Backend; b: ReturnType<Backend['bridgeBackend']> };
      w.b = w.LuciBackend.bridgeBackend(url);
      await w.b.list();
    }, first.url);
    await first.close();
    await serve(dir, { port: first.port });
    const text = await page.evaluate(async () => {
      const w = window as unknown as { b: ReturnType<Backend['bridgeBackend']> };
      return w.b.prompt({ detail: 'x'.repeat(2_900_000) as 'standard' }).then(() => 'saved', (e: Error) => e.message.slice(0, 80));
    });
    // The retry reached the route itself, which then says what is wrong with this body
    expect(text).toContain('Invalid option');
  });

  it('security 1: a toolbar from before this version, still open in a tab, is told to reload, and its note is not saved', async () => {
    const dir = await project([app.origin]);
    const bridge = await serve(dir);
    app.html = '<!doctype html><title>Shop</title>';
    const page = await (await context()).newPage();
    await page.goto(app.origin);
    const answers = await page.evaluate(async base => {
      const post = async (route: string) => {
        const res = await fetch(`${base}${route}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-luci': '1' }, body: '{}' });
        return [res.status, await res.json()] as [number, unknown];
      };
      return { list: (await fetch(`${base}/feedback`, { headers: { 'x-luci': '1' } })).status, add: await post('/feedback'), update: await post('/updates/apply') };
    }, bridge.url);
    expect(answers).toEqual({
      list: 200,
      add: [403, { error: 'Luci restarted. Reload this page.', code: 'key' }],
      update: [200, { ok: false, command: 'luci upgrade', message: 'Updates start in your terminal. Run `luci upgrade`.' }]
    });
    expect(notes(dir)).toEqual([]);
  });
});
