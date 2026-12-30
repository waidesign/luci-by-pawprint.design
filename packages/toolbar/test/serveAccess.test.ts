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
  app.html = `<!doctype html><title>Shop</title><h1>Shop</h1><button id="pay">Pay now</button><script src="${bridgeUrl}/toolbar.js"></script>`;
  const page = await ctx.newPage();
  await page.goto(app.origin);
  await page.locator('[data-action="annotate"]').waitFor();
  return page;
}
async function annotate(page: Page, comment: string): Promise<void> {
  if ((await page.locator('[data-action="annotate"]').getAttribute('aria-pressed')) !== 'true') await page.click('[data-action="annotate"]');
  await page.click('#pay', { force: true });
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
    expect(await page.locator('[data-part="error"]').innerText()).toContain(`Luci doesn't know this address yet: ${app.origin}. If it's your app, run \`luci toolbar allow ${app.origin}\` in your project.`);
    expect(notes(dir)).toEqual([]);

    allowOrigin(dir, app.origin);
    await page.click('[data-action="connect"]');
    await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
    expect(notes(dir)).toEqual(['Written before the yes']);
  });
});
