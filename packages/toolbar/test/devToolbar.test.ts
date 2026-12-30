/// <reference lib="dom" />
/**
 * The dev toolbar in a real React 19 app (M6.5), driven like a person would: annotate elements and
 * text, see markers, copy the prompt, switch to Capture and save into the project. The last test is
 * M6's "Done when", automated: notes on three pages become one prompt (the same one the agent can
 * read over MCP), and the person marks them done after checking the work.
 */
import fs from 'node:fs';
import http from 'node:http';
import net, { type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser, BrowserContext, Page, Request } from 'playwright';
import { FeedbackStore, SpecStore, initProject } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { formatUrgentPillText, type SpecComponent } from '@luci-dev/format/capture';
import { refsIn } from '@luci-dev/format/feedback';
import { LUCI_VERSION } from '@luci-dev/ui';
import { handleTool } from '../../mcp/src/index.js';
import { startBridge, type Bridge } from '../../cli/test/bridge.js';
import { serveApp, type AppServer } from '../../feedback/test/app.js';
import { captureBundle, launch } from '../../capture/test/browser.js';
import { waitForLuciServer } from './helpers.js';
import { clickBlink, resultText, waitForResult } from './blinkPanel.js';
import { CONTRAST_SCRIPT } from './themeContrast.js';

/** A project that lives for the whole file (the cli helper's projects are removed after each test). */
const projects: string[] = [];
function tempProject(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-toolbar-project-'));
  projects.push(dir);
  for (const [name, content] of Object.entries(files)) fs.writeFileSync(path.join(dir, name), content, 'utf8');
  return dir;
}
afterAll(() => { for (const dir of projects.splice(0)) fs.rmSync(dir, { recursive: true, force: true }); });

let browser: Browser;
let app: AppServer;
let bundle: string;
beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  [browser, app, bundle] = await Promise.all([launch(), serveApp(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await app?.close();
});

/** A browser context whose pages load the toolbar the way `<script src=".../toolbar.js">` does. */
async function context(bridgeUrl: string): Promise<BrowserContext> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app.origin });
  await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridgeUrl)};\n${bundle}` });
  return ctx;
}
async function open(ctx: BrowserContext, route: string): Promise<Page> {
  const page = await ctx.newPage();
  // Loading the app (each file transformed on request) can take longer while every test file runs at once
  page.setDefaultNavigationTimeout(20_000);
  await page.goto(`${app.origin}${route}`);
  await page.locator('[data-action="annotate"]').waitFor();
  return page;
}
const go = async (page: Page, label: string) => {
  // Near the edge: a note's marker sits where the link was clicked, on its centre
  await page.click(`nav a:text-is("${label}")`, { position: { x: 2, y: 2 } });
  await page.waitForFunction(l => document.querySelector('h1')?.textContent !== '' && location.pathname === (l === 'Home' ? '/' : `/${l.toLowerCase()}`), label);
};
/** Annotate mode: click the element, write the note, choose intent and priority, save. */
async function annotate(page: Page, selector: string, comment: string, options: { intent?: string; priority?: string; position?: { x: number; y: number } } = {}) {
  if ((await page.locator('[data-action="annotate"]').getAttribute('aria-pressed')) !== 'true') await page.click('[data-action="annotate"]');
  await page.click(selector, { force: true, ...(options.position ? { position: options.position } : {}) });
  await page.fill('[data-part="comment"]', comment);
  if (options.intent) await page.click(`[data-part="note-form"] [data-part="intent"] [data-value="${options.intent}"]`);
  if (options.priority) await page.click(`[data-part="note-form"] [data-part="priority"] [data-value="${options.priority}"]`);
  await page.click('[data-action="save-note"]');
  await page.locator('[data-part="note-form"]').waitFor({ state: 'detached' });
}

describe('dev toolbar placement and descriptions (user request, 2026-11-15)', { timeout: 60_000 }, () => {
  it('sits at the bottom in its launcher\'s corner, grows out of it, centres the mode switch and says what each mode is for', async () => {
    const ctx = await context('http://127.0.0.1:9');
    const page = await open(ctx, '/pricing');
    // Measured once cards have risen (or dropped) into place
    const box = async (sel: string) => {
      await page.waitForFunction(() => ['luci-feedback', 'luci-layout', 'luci-toolbar'].every(tag => (document.querySelector(tag)?.shadowRoot?.getAnimations() ?? [])
        .every(a => !/^luci-(rise|drop)$/.test((a as CSSAnimation).animationName ?? '') || a.playState !== 'running')));
      return (await page.locator(sel).first().boundingBox())!;
    };
    const middle = (b: { y: number; height: number }) => b.y + b.height / 2;

    // At the bottom right, where the launcher is
    const bar = await box('luci-feedback .bar');
    expect(Math.round(900 - (bar.y + bar.height))).toBe(12);
    expect(Math.round(1280 - (bar.x + bar.width))).toBe(12);
    // The mode switch is centred with the tools
    expect(Math.abs(middle(await box('luci-feedback [data-part="modes"]')) - middle(await box('luci-feedback [data-action="annotate"]')))).toBeLessThan(1);
    // Feedback says what it is for, just above the bar, until a tool starts
    const intro = page.locator('luci-feedback [data-part="intro"]');
    expect(await intro.innerText()).toContain('Leave notes on your app for your agent.');
    expect(await intro.locator('.mascot').getAttribute('data-pose')).toBe('peek');
    const introBox = await box('luci-feedback [data-part="intro"]');
    expect(introBox.y + introBox.height).toBeLessThan(bar.y);
    await page.click('[data-action="annotate"]');
    expect(await intro.count()).toBe(0);
    // Panels open from the bar too: just above it, in place of the hint (bug report, 2026-11-15)
    await page.click('[data-action="items"]');
    const panel = await box('luci-feedback [data-part="items"]');
    expect(bar.y - (panel.y + panel.height)).toBeGreaterThan(0);
    expect(bar.y - (panel.y + panel.height)).toBeLessThan(24);
    expect(await page.locator('luci-feedback [data-part="hint"]').isVisible()).toBe(false);
    await page.click('[data-action="items"]');
    expect(await page.locator('luci-feedback [data-part="hint"]').isVisible()).toBe(true);
    await page.click('[data-action="settings"]');
    const settings = await box('luci-feedback [data-part="settings"]');
    expect(bar.y - (settings.y + settings.height)).toBeLessThan(24);
    await page.click('[data-action="settings"]');
    await page.click('[data-action="annotate"]');
    expect(await intro.count()).toBe(1);

    // Capture: Luci greets once; after that, the description shows whenever nothing is open
    await page.click('[data-mode="capture"]');
    await page.locator('luci-toolbar [data-part="greeting"]').waitFor();
    await page.click('luci-toolbar button[data-tool="text"]');
    await page.keyboard.press('Escape');
    expect(await page.locator('luci-toolbar [data-part="intro"]').innerText()).toContain('Take a part of this page as a design file.');
    const shell = await box('luci-toolbar .bar');
    expect(Math.round(900 - (shell.y + shell.height))).toBe(12);

    // Closed, Luci waits in the same corner; opening grows the bar out of it
    await page.click('luci-toolbar [data-action="close"]');
    const launcher = await box('[data-action="open-luci"]');
    expect(Math.round(1280 - (launcher.x + launcher.width))).toBe(12);
    expect(Math.round(900 - (launcher.y + launcher.height))).toBe(12);
    const growing = await page.evaluate(() => {
      document.querySelector('luci-launcher')!.shadowRoot!.querySelector('button')!.click();
      return document.querySelector('luci-toolbar')!.shadowRoot!.querySelector('.bar')!.getAnimations().length;
    });
    expect(growing).toBe(1);

    // Dragged anywhere, by the bar's edge, in any mode (user request, 2026-11-15): to the top left
    const before = await box('luci-toolbar .bar');
    await page.mouse.move(before.x + before.width / 2, before.y + 3);
    await page.mouse.down();
    await page.mouse.move(500, 400, { steps: 4 });
    await page.mouse.move(before.width / 2 + 60, 120, { steps: 6 });
    await page.mouse.up();
    const dragged = await box('luci-toolbar .bar');
    const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(4);
    near(dragged.x, 60);
    near(dragged.y, 117);
    // Feedback opens in the same place; in the top half its cards open below the bar
    await page.click('luci-toolbar [data-mode="feedback"]');
    const fb = await box('luci-feedback .bar');
    near(fb.x, dragged.x);
    near(fb.y, dragged.y);
    const below = await box('luci-feedback [data-part="intro"]');
    expect(below.y).toBeGreaterThan(fb.y + fb.height);
    // Dragged from Luci's head: it moves, and the menu does not open
    const head = await box('luci-feedback [data-action="settings"]');
    await page.mouse.move(head.x + head.width / 2, head.y + head.height / 2);
    await page.mouse.down();
    await page.mouse.move(head.x + head.width / 2 + 100, head.y + head.height / 2 + 50, { steps: 5 });
    await page.mouse.up();
    expect(await page.locator('luci-feedback [data-part="settings"]').count()).toBe(0);
    const second = await box('luci-feedback .bar');
    near(second.x, fb.x + 100);
    // Closed, Luci's button waits in that corner; the menu's Right puts the bar back by its button
    await page.click('luci-feedback [data-action="close"]');
    const waiting = await box('[data-action="open-luci"]');
    near(waiting.x, second.x);
    near(waiting.y, second.y);
    await page.click('[data-action="open-luci"]');
    await page.click('luci-feedback [data-action="settings"]');
    await page.click('luci-feedback [data-dock-choice="right"]');
    const home = await box('luci-feedback .bar');
    expect(Math.round(1280 - (home.x + home.width))).toBe(12);
    expect(Math.round(900 - (home.y + home.height))).toBe(12);
    expect(await page.locator('luci-feedback [data-part="repo"]').innerText()).toContain(`v${LUCI_VERSION}`);
    expect(await page.locator('luci-feedback [data-part="repo"]').innerText()).toMatch(/beta/i);

    // Docked left, both are in the bottom-left corner
    await page.evaluate(() => localStorage.setItem('luci.ui', JSON.stringify({ theme: 'system', dock: 'left', greeted: true })));
    await page.reload();
    const left = await box('luci-feedback .bar');
    expect(Math.round(left.x)).toBe(12);

    // In Layout mode too, clicking Luci's head opens settings
    await page.click('luci-feedback [data-mode="layout"]');
    await page.click('luci-layout [data-action="settings"]');
    expect(await page.locator('luci-layout [data-part="settings"]').count()).toBe(1);
    expect(await page.locator('luci-layout [data-part="repo"]').innerText()).toContain(`v${LUCI_VERSION}`);
    expect(await page.locator('luci-layout [data-part="repo"]').innerText()).toMatch(/beta/i);
    await page.click('luci-layout [data-action="settings"]');
    expect(await page.locator('luci-layout [data-part="settings"]').count()).toBe(0);

    await page.click('luci-layout [data-action="close"]');
    expect(Math.round((await box('[data-action="open-luci"]')).x)).toBe(12);
    await ctx.close();
  });
});

describe('Luci\'s button moves on its own (user request, 2026-11-15)', { timeout: 60_000 }, () => {
  it('drags without opening the bar, stays there after a reload, and the bar grows from where it is', async () => {
    const ctx = await context('http://127.0.0.1:9');
    const page = await open(ctx, '/pricing');
    await page.click('luci-feedback [data-action="close"]');
    const button = page.locator('[data-action="open-luci"]');
    const start = (await button.boundingBox())!;
    await page.mouse.move(start.x + 24, start.y + 24);
    await page.mouse.down();
    await page.mouse.move(600, 400, { steps: 4 });
    await page.mouse.move(100 + 24, 150 + 24, { steps: 6 });
    await page.mouse.up();
    // Moved, and the bar did not open
    expect(await page.locator('luci-feedback').count()).toBe(0);
    const dropped = (await button.boundingBox())!;
    expect(Math.abs(dropped.x - 100)).toBeLessThan(3);
    expect(Math.abs(dropped.y - 150)).toBeLessThan(3);
    // It stays there after a reload (closed, the page opens with the bar: closing it shows the button there)
    await page.reload();
    await page.locator('luci-feedback [data-action="annotate"]').waitFor();
    const bar = (await page.locator('luci-feedback .bar').boundingBox())!;
    // The bar opens in the button's corner (top left), its own left and top edges where the button's were
    expect(Math.abs(bar.x - dropped.x)).toBeLessThan(3);
    expect(Math.abs(bar.y - dropped.y)).toBeLessThan(3);
    await page.click('luci-feedback [data-action="close"]');
    const again = (await button.boundingBox())!;
    expect(Math.abs(again.x - dropped.x)).toBeLessThan(3);
    // A plain click still opens the bar
    await button.click();
    await page.locator('luci-feedback [data-action="annotate"]').waitFor();
    await ctx.close();
  });
});

describe('one Luci on the page at a time (bug report, 2026-11-15)', { timeout: 60_000 }, () => {
  it('the extension opening closes the dev toolbar to its button, in any mode; the button brings it back and closes the extension', async () => {
    const capture = await captureBundle();
    const ctx = await context('http://127.0.0.1:9');
    const page = await open(ctx, '/pricing');
    // The extension's toolbar: the same Capture code, from another script (in Chrome, another world)
    const openExtension = async () => {
      if (!(await page.evaluate(() => 'LuciCapture' in window))) await page.addScriptTag({ content: capture });
      await page.evaluate(() => { (window as unknown as { LuciCapture: { mountToolbar(): unknown } }).LuciCapture.mountToolbar(); });
    };
    const extension = page.locator('luci-toolbar:not(:has([data-part="modes"]))');
    const launcher = page.locator('[data-action="open-luci"]');

    for (const mode of ['feedback', 'layout', 'capture'] as const) {
      if (mode !== 'feedback') {
        await page.click(`[data-mode="${mode}"]`);
        await page.locator(`[data-mode="${mode}"][aria-pressed="true"]`).waitFor();
      }
      await openExtension();
      // The dev toolbar stepped aside: no bar, Luci's button in the corner; the extension's toolbar is open
      expect(await page.locator('luci-feedback, luci-layout, luci-toolbar:has([data-part="modes"])').count(), mode).toBe(0);
      expect(await launcher.isVisible(), mode).toBe(true);
      expect(await extension.count(), mode).toBe(1);
      // The button reopens the dev toolbar, in the same mode, and the extension's toolbar closes
      await launcher.click();
      await page.locator(`[data-mode="${mode}"][aria-pressed="true"]`).waitFor();
      expect(await extension.count(), mode).toBe(0);
      expect(await launcher.count(), mode).toBe(0);
    }
    await ctx.close();
  });
});

describe('dev toolbar without luci serve (this browser only)', { timeout: 60_000 }, () => {
  it('annotates elements and text, keeps notes across reloads, copies the prompt, pauses animations', async () => {
    const ctx = await context('http://127.0.0.1:9'); // nothing listens there
    const page = await open(ctx, '/pricing');
    expect(await page.locator('[data-part="connection"]').innerText()).toBe('This browser');
    expect(await page.locator('[data-part="connection"]').getAttribute('title')).toContain('Run `luci serve`');

    // Hover names the element and its component (parity: hover shows the element's name)
    await page.click('[data-action="annotate"]');
    // Annotate's hint has Luci noting (brand/BRAND.md section 5)
    expect(await page.locator('[data-part="hint"] .mascot').getAttribute('data-pose')).toBe('note');
    await page.hover('.plan:nth-of-type(2) button', { force: true });
    expect(await page.locator('[data-part="hover-label"]').innerText()).toBe('button · PlanCard');
    await annotate(page, '.plan:nth-of-type(2) button', 'Label wraps on mobile', { priority: 'high', position: { x: 12, y: 6 } });
    const marker = page.locator('[data-marker="P1-A1"]');
    expect(await marker.getAttribute('data-status')).toBe('new');
    // The marker floats on the spot that was clicked, not the element's corner (bug, 2026-11-26), in its colour
    // (not in the page's flow: bug, 2026-11-15)
    const [m, b] = await Promise.all([marker.boundingBox(), page.locator('.plan:nth-of-type(2) button').boundingBox()]);
    expect(Math.abs(m!.x + m!.width / 2 - (b!.x + 12))).toBeLessThan(2);
    expect(Math.abs(m!.y + m!.height / 2 - (b!.y + 6))).toBeLessThan(2);
    expect(await marker.evaluate(el => [getComputedStyle(el).position, getComputedStyle(el).backgroundColor])).toEqual(['fixed', 'rgb(43, 43, 43)']);
    // So does "Add feedback" for selected text
    expect(await page.evaluate(() => {
      const css = (document.querySelector('luci-feedback')!.shadowRoot!.querySelector('style')!.textContent ?? '');
      return /\.luci-theme \.chip-add \{ position: fixed/.test(css);
    })).toBe(true);

    // Select a typo: "Add feedback" appears by the selection (supports keyboard/selectionchange and scroll, B-51)
    await page.keyboard.press('Escape');
    await page.evaluate(() => {
      const text = document.querySelector('h1')!.firstChild!;
      const range = document.createRange();
      const at = text.textContent!.indexOf('pricng');
      range.setStart(text, at);
      range.setEnd(text, at + 6);
      getSelection()!.removeAllRanges();
      getSelection()!.addRange(range);
      document.dispatchEvent(new Event('selectionchange'));
    });
    await page.locator('[data-action="add-selection"]').waitFor();
    // Dispatch scroll to verify chip stays or updates without error
    await page.evaluate(() => window.dispatchEvent(new Event('scroll')));
    await page.click('[data-action="add-selection"]');
    expect(await page.locator('[data-part="selected"]').innerText()).toBe('“pricng”');
    await page.fill('[data-part="comment"]', 'Typo: pricing');
    await page.click('[data-action="save-note"]');
    await page.locator('[data-marker="P1-A2"]').waitFor();

    // A reload keeps the notes (FR26)
    await page.reload();
    await page.locator('[data-marker="P1-A2"]').waitFor();
    expect(await page.locator('[data-action="copy-prompt"]').getAttribute('aria-label')).toBe('Copy prompt (2 new)');
    // ...each marker still on the spot that was clicked
    const [m2, b2] = await Promise.all([marker.boundingBox(), page.locator('.plan:nth-of-type(2) button').boundingBox()]);
    expect(Math.abs(m2!.x + m2!.width / 2 - (b2!.x + 12))).toBeLessThan(2);
    expect(Math.abs(m2!.y + m2!.height / 2 - (b2!.y + 6))).toBeLessThan(2);

    // A saved note's intent and priority can be changed, not only its text (user request, 2026-11-13)
    await page.click('[data-marker="P1-A1"]');
    expect(await page.locator('[data-part="note-meta"]').innerText()).toBe('fix · high priority · button');
    await page.click('[data-action="edit"]');
    expect(await page.locator('[data-part="edit-note"] [data-part="comment"]').inputValue()).toBe('Label wraps on mobile');
    await page.click('[data-part="edit-note"] [data-part="intent"] [data-value="change"]');
    await page.click('[data-part="edit-note"] [data-part="priority"] [data-value="low"]');
    await page.click('[data-part="edit-note"] [data-action="save-note"]');
    await page.locator('[data-part="note-meta"]:text-is("change · low priority · button")').waitFor();
    await page.click('[data-action="close-item"]');

    // Outside click closes copyMenu and Esc closes Notes panel (B-52)
    await page.click('[data-action="copy-menu"]');
    await page.locator('[data-part="copy-menu"]').waitFor();
    await page.click('body');
    await page.locator('[data-part="copy-menu"]').waitFor({ state: 'detached' });

    await page.click('[data-action="items"]');
    await page.locator('[data-part="items"]').waitFor();
    await page.keyboard.press('Escape');
    await page.locator('[data-part="items"]').waitFor({ state: 'detached' });

    // Copy the prompt: it holds both, and they are marked as sent (FR29)
    await page.click('[data-action="copy-prompt"]');
    const prompt = await page.locator('[data-part="prompt"]').innerText();
    expect(prompt).toMatch(/^# UI feedback: 1 page, 2 items/);
    expect(prompt).toContain('selected text: "pricng"');
    expect(prompt).toContain('source: src/components/PlanCard.jsx:6');
    // The system clipboard may change line endings (Windows); the text is the same
    expect((await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n').trimEnd()).toBe(prompt.trimEnd());
    expect(prompt).toContain('[P1-A1] change, low: "Label wraps on mobile"');
    expect(await page.locator('[data-marker="P1-A1"]').getAttribute('data-status')).toBe('copied');
    // Copy prompt stays available: with nothing new, it copies every note not done (user request, 2026-11-13)
    expect(await page.locator('[data-action="copy-prompt"]').isDisabled()).toBe(false);
    expect(await page.locator('[data-action="copy-prompt"]').getAttribute('aria-label')).toBe('Copy prompt (all 2)');
    await page.click('[data-action="prompt-back"]');
    await page.click('[data-action="copy-prompt"]');
    expect(await page.locator('[data-part="prompt"]').innerText()).toMatch(/^# UI feedback: 1 page, 2 items/);
    // The ▾ menu says what each choice copies; "only new" has nothing now
    await page.click('[data-action="copy-menu"]');
    expect(await page.locator('[data-copy="new"]').isDisabled()).toBe(true);
    expect(await page.locator('[data-copy="open"]').innerText()).toContain('All notes not done (2)');
    await page.keyboard.press('Escape');
    expect(await page.locator('[data-part="copy-menu"]').count()).toBe(0);

    // Settings: marker color; pause animations on one frame (FR31)
    await page.click('[data-action="settings"]');
    // Brand Info teal (info-700, #1E767F)
    await page.click('[data-color="#1E767F"]');
    expect(await page.locator('[data-marker="P1-A1"]').evaluate(el => getComputedStyle(el).getPropertyValue('--marker'))).toBe('#1E767F');
    expect(await page.evaluate(() => document.getAnimations().map(a => a.playState))).toContain('running');
    await page.click('[data-action="pause"]');
    // The page's own pulsing price stops, and runs again on Resume
    await page.waitForFunction(() => document.getAnimations().every(a => a.playState !== 'running'));
    // While paused, Luci is turned away and still (his own loops would undo the freeze)
    expect(await page.locator('[data-part="paused"] .mascot').getAttribute('data-pose')).toBe('turned');
    expect(await page.locator('[data-part="paused"] svg.luci-still').count()).toBe(1);
    await page.click('[data-action="pause"]');
    expect(await page.locator('[data-part="paused"]').count()).toBe(0);
    await page.waitForFunction(() => document.getAnimations().some(a => a.playState === 'running'));
    await ctx.close();
  });
});

describe('webhook (FR31)', { timeout: 60_000 }, () => {
  it('sends the prompt and the items to the configured URL, only when the person presses Send', async () => {
    const received: { prompt: string; items: { ref: string }[] }[] = [];
    let shouldFail = false;
    const hook = http.createServer((req, res) => {
      const cors = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type' };
      if (req.method === 'OPTIONS') { res.writeHead(204, cors).end(); return; }
      if (shouldFail) { req.resume(); res.writeHead(500, cors).end('server error'); return; }
      let body = '';
      req.on('data', c => { body += c; });
      req.on('end', () => { received.push(JSON.parse(body)); res.writeHead(200, cors).end('{}'); });
    });
    await new Promise<void>(r => hook.listen(0, '127.0.0.1', () => r()));
    const url = `http://127.0.0.1:${(hook.address() as AddressInfo).port}/luci`;
    const ctx = await context('http://127.0.0.1:9');
    try {
      const page = await open(ctx, '/checkout');
      await annotate(page, '[role=alert]', 'Error text is too low contrast');
      await page.keyboard.press('Escape');
      await page.click('[data-action="settings"]');
      await page.fill('[data-part="webhook"]', url);
      await page.click('[data-action="save-webhook"]');
      expect(received).toEqual([]);
      await page.click('[data-action="items"]');

      // First try fails with 500: item stays pending (marker status is 'new') (B-50)
      shouldFail = true;
      await page.click('[data-action="send-webhook"]');
      await expect.poll(async () => page.locator('[data-part="webhook-note"]').innerText()).toBe('Not sent · Retry');
      expect(await page.locator('[data-marker="P1-A1"]').getAttribute('data-status')).toBe('new');

      // Second try succeeds
      shouldFail = false;
      await page.click('[data-action="send-webhook"]');
      await expect.poll(async () => page.locator('[data-part="webhook-note"]').innerText()).toBe('Sent 1 item to the webhook.');
      expect(received).toHaveLength(1);
      expect(received[0]!.prompt).toMatch(/^# UI feedback: 1 page, 1 item/);
      expect(received[0]!.items.map(i => i.ref)).toEqual(['P1-A1']);
      expect(await page.locator('[data-marker="P1-A1"]').getAttribute('data-status')).toBe('copied');
    } finally {
      await ctx.close();
      await new Promise<void>(r => { hook.closeAllConnections(); hook.close(() => r()); });
    }
  });
});

describe('connecting', { timeout: 60_000 }, () => {
  it('says "connecting to your project" while it waits for an answer, then shows the bar', async () => {
    // A server that accepts and never answers: the check waits its full time
    const sockets = new Set<net.Socket>();
    const silent = net.createServer(s => { sockets.add(s); /* never answer */ });
    await new Promise<void>(r => silent.listen(0, '127.0.0.1', () => r()));
    const ctx = await context(`http://127.0.0.1:${(silent.address() as AddressInfo).port}`);
    try {
      const page = await ctx.newPage();
      await page.goto(`${app.origin}/`);
      const pill = page.locator('[data-part="connecting"]');
      await pill.waitFor();
      expect(await pill.innerText()).toBe('Luci: connecting to your project.');
      await page.locator('[data-action="annotate"]').waitFor();
      expect(await pill.count()).toBe(0);
      expect(await page.locator('[data-part="connection"]').getAttribute('title')).toContain('no answer within');
    } finally {
      await ctx.close();
      for (const s of sockets) s.destroy();
      await new Promise<void>(r => silent.close(() => r()));
    }
  });
});

describe('connecting later', { timeout: 60_000 }, () => {
  it('started before luci serve: the badge says why, and a click connects once it runs', async () => {
    const registry = new SkillRegistry({ user: false });
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry });
    // A free port, then nothing listening on it
    const probe = await startBridge({ projectDir: dir, port: 0 });
    const port = probe.port;
    await probe.close();
    const ctx = await context(`http://127.0.0.1:${port}`);
    const page = await open(ctx, '/');
    expect(await page.locator('[data-part="connection"]').innerText()).toBe('This browser');
    await annotate(page, 'h1', 'Offline note before connect');
    await page.keyboard.press('Escape');
    await page.click('[data-action="connect"]');
    expect(await page.locator('[data-part="error"]').innerText()).toContain('Run `luci serve`');
    const late = await startBridge({ projectDir: dir, port });
    try {
      await waitForLuciServer(late.url);
      await page.click('[data-action="connect"]');
      await page.locator('[data-part="connection"]:text-is("Project")').waitFor();
      expect(new FeedbackStore(dir).list().map(i => i.comment)).toContain('Offline note before connect');
      await page.click('[data-action="settings"]');
      // It says it is checking until luci serve answers, never a wrong "Not connected" (failed on CI's Mac, 2026-11-26)
      await page.locator('[data-part="project-checking"]').waitFor({ state: 'detached' });
      expect(await page.locator('[data-part="connected-project"] .project-name').innerText()).toBe('Connected to ' + path.basename(dir));
      await page.keyboard.press('Escape');
      await annotate(page, 'main a.cta', 'Saved in the project now');
      expect(new FeedbackStore(dir).list().map(i => i.comment)).toEqual(['Offline note before connect', 'Saved in the project now']);
    } finally {
      await ctx.close();
      await late.close();
    }
  });
});

describe('dev toolbar with luci serve (M6 Done when, automated)', { timeout: 90_000 }, () => {
  let dir: string;
  let bridge: Bridge;
  const registry = new SkillRegistry({ user: false });
  const mcp = async (name: string, args: Record<string, unknown> = {}) => (await handleTool(name, args, { registry, cwd: dir })).content.map(c => c.text).join('\n');
  beforeAll(async () => {
    dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop', dependencies: { react: '19.3.1' } }) });
    await initProject(dir, { registry });
    bridge = await startBridge({ projectDir: dir, port: 0 });
    await waitForLuciServer(bridge.url);
  }, 60_000);
  afterAll(async () => { await bridge?.close(); });

  it('notes on three pages become one prompt; the person marks them done', async () => {
    const ctx = await context(bridge.url);
    const page = await open(ctx, '/');
    expect(await page.locator('[data-part="connection"]').innerText()).toBe('Project');

    // Two notes on each of three pages, moving through the app like a person
    await annotate(page, 'nav a:nth-of-type(2)', 'Use 24px between the links', { intent: 'change' });
    await annotate(page, 'main a.cta', 'Use the secondary button style', { intent: 'change', priority: 'low' });
    await page.keyboard.press('Escape');
    await go(page, 'Pricing');
    await annotate(page, '.plan:nth-of-type(2) button', 'Label wraps on mobile', { priority: 'high' });
    await annotate(page, '.plan:nth-of-type(1) h2', 'Make the plan name bolder');
    await page.keyboard.press('Escape');
    await go(page, 'Checkout');
    await annotate(page, '[role=alert]', 'Error text is too low contrast', { priority: 'high' });
    await annotate(page, 'button[type=submit]', 'Disable while the payment is sending');
    await page.keyboard.press('Escape');

    // Saved in the project, numbered by page in the order they were visited
    const store = new FeedbackStore(dir);
    expect(store.list().map(i => `${i.ref} ${i.page.route}`)).toEqual(['P1-A1 /', 'P1-A2 /', 'P2-A1 /pricing', 'P2-A2 /pricing', 'P3-A1 /checkout', 'P3-A2 /checkout']);
    expect(store.get('P3-A1')!.page.source).toBe('src/pages/Checkout.jsx');
    expect(store.get('P3-A1')!.target.source).toEqual({ file: 'src/components/FieldError.jsx', line: 2, column: 10 });

    // The person copies one prompt for the agent: 3 pages, 6 IDs, the report request (FR27, FR28)
    await page.click('[data-action="copy-prompt"]');
    const prompt = await page.locator('[data-part="prompt"]').innerText();
    expect(prompt.split('\n')[0]).toBe('# UI feedback: 3 pages, 6 items');
    expect(prompt).toContain('Do not stop after the first page.');
    expect([...prompt.matchAll(/^## Page (\d) of 3: (\S+)/gm)].map(m => m[2])).toEqual(['/', '/pricing', '/checkout']);
    expect(refsIn(prompt)).toEqual(['P1-A1', 'P1-A2', 'P2-A1', 'P2-A2', 'P3-A1', 'P3-A2']);
    expect(prompt).toContain('End with the number of items done out of 6.');
    expect(prompt).not.toContain('resolve_feedback');
    // The agent can read the same prompt (read only)
    expect((await mcp('get_feedback_prompt')).trimEnd()).toBe(prompt.trimEnd());
    await page.locator('[data-marker="P3-A1"][data-status="copied"]').waitFor();
    await page.click('[data-action="prompt-back"]');

    // After checking the agent's work, the person marks notes done: one on the page, the rest at once
    await page.click('[data-action="items"]');
    await page.click('[data-marker="P3-A1"]');
    await page.click('[data-part="item"] [data-action="mark-done"]');
    await page.locator('[data-marker="P3-A1"][data-status="done"]').waitFor();
    expect(await page.locator('[data-marker="P3-A1"]').innerText()).toBe('1✓');
    await page.click('[data-action="close-item"]');
    await page.click('[data-action="items"]');
    expect(await page.locator('[data-action="mark-copied-done"]').innerText()).toBe('Mark all copied as done (5)');
    await page.click('[data-action="mark-copied-done"]');

    // Every note done, page by page: "Not done" is empty, "Done" has all six
    await page.locator('[data-tab="open"]:text-is("Not done (0)")').waitFor();
    expect(await page.locator('[data-item]').count()).toBe(0);
    expect(await page.locator('[data-part="all-done"] .mascot').getAttribute('data-pose')).toBe('content');
    await page.click('[data-tab="done"]');
    expect(await page.locator('[data-page]').count()).toBe(3);
    expect(await page.locator('[data-item] .status').allInnerTexts()).toEqual(Array(6).fill('Done'));
    expect(JSON.parse(await mcp('list_feedback', { status: 'resolved' }))).toHaveLength(6);
    // A done note can be reopened from its row
    await page.click('[data-item="P2-A1"] [data-item-open]');
    await page.click('[data-item="P2-A1"] [data-action="reopen"]');
    await page.locator('[data-tab="open"]:text-is("Not done (1)")').waitFor();
    await page.click('[data-tab="done"]');
    await page.click('[data-action="clear-done"]');
    await page.locator('[data-tab="done"]:text-is("Done (0)")').waitFor();
    // Only the reopened note is left
    expect(new FeedbackStore(dir).list().map(i => [i.ref, i.status])).toEqual([['P2-A1', 'pending']]);
    new FeedbackStore(dir).clear('all');
    await ctx.close();
  });

  it('Capture mode saves a component file into .luci/design/, where the agent lists it', async () => {
    const ctx = await context(bridge.url);
    const page = await open(ctx, '/pricing');
    const logs: string[] = [];
    page.on('console', m => logs.push(m.text()));
    // The mode switch sits in the same place on both bars, the current mode pressed (user request, 2026-11-13)
    expect(await page.locator('[data-mode="feedback"]').getAttribute('aria-pressed')).toBe('true');
    await page.click('[data-mode="capture"]');
    await page.locator('button[data-tool="component"]').waitFor();
    expect(await page.locator('luci-toolbar .bar').getAttribute('aria-label')).toBe('Luci');
    expect(await page.locator('luci-toolbar [data-mode="capture"]').getAttribute('aria-pressed')).toBe('true');
    expect(await page.locator('luci-toolbar [data-part="modes"] button').allInnerTexts()).toEqual(['Feedback', 'Layout', 'Capture']);
    // The mode is remembered in this tab
    await page.reload();
    await page.locator('button[data-tool="component"]').waitFor();
    await page.click('button[data-tool="component"]');
    await page.click('.plan:nth-of-type(2)', { force: true });
    await page.click('[data-output="one"]');
    // Connected to the project (else the console says why); Save to project always writes Luci's .design.md even with Stitch default
    expect(await page.locator('[data-action="save-to-project"]').count(), logs.join('\n')).toBe(1);
    await page.click('[data-action="save-to-project"]');
    const savedMsg = await page.locator('[data-part="saved"]').innerText();
    expect(savedMsg).toMatch(/^Saved \.luci\/design\/.+\.component\..+\.design\.md$/);
    // Project actions live in their own grouped section, separate from the 4 icon buttons
    expect(await page.locator('[data-part="project-actions"] [data-action="save-to-project"]').count()).toBe(1);
    expect(await page.locator('[data-part="project-actions"] [data-action="make-rule"]').count()).toBe(1);
    expect(await page.locator('.row.actions [data-action="save-to-project"]').count()).toBe(0);
    // Card stays open with "Saved to project", an Unsave button, and a "Show on page" On spec pin link
    expect(await page.locator('[data-part="preview"]').isVisible()).toBe(true);
    expect(await page.locator('[data-action="save-to-project"]').innerText()).toContain('Saved to project');
    expect(await page.locator('[data-action="unsave-from-project"]').innerText()).toBe('Unsave');
    expect(await page.locator('[data-action="view-on-spec-pin"]').count()).toBe(1);
    // Clicking "Show on page" reveals the pin popover without duplicating the On spec tree
    await waitForResult(page);
    await page.click('[data-action="view-on-spec-pin"]');
    await page.locator('[data-part="on-spec-popover"]').waitFor();
    expect(await page.locator('[data-part="pill-live"]').count()).toBe(1);
    expect(await page.locator('[data-part="on-spec-pin"]').count()).toBe(1);
    await page.click('[data-action="close-popover"]');
    const name = savedMsg.replace(/^Saved \.luci\/design\//, '');
    expect(fs.existsSync(path.join(dir, '.luci', 'design', name))).toBe(true);
    expect(JSON.parse(await mcp('list_captures'))).toEqual([expect.objectContaining({ file: name, scope: 'component' })]);
    // Unsave removes the file and keeps the card open, then re-save restores it
    await page.click('[data-action="unsave-from-project"]');
    await page.locator('[data-part="unsaved"]').waitFor();
    expect(await page.locator('[data-part="preview"]').isVisible()).toBe(true);
    expect(fs.existsSync(path.join(dir, '.luci', 'design', name))).toBe(false);
    await page.click('[data-action="save-to-project"]');
    await page.locator('[data-part="saved"]').waitFor();
    expect(fs.existsSync(path.join(dir, '.luci', 'design', name))).toBe(true);
    // A section (v0.2): Save to project writes the section file and its component files
    await page.click('button[data-tool="component"]');
    await page.click('main > section > h1', { force: true });
    await page.click('[data-action="widen"]');
    await page.click('[data-output="section"]');
    await page.locator('[data-part="section-files"]').waitFor();
    const parts = await page.locator('[data-part="section-files"] [data-file]').evaluateAll(els => els.map(e => e.getAttribute('data-file')!));
    await page.click('[data-action="save-to-project"]');
    const sectionSaved = await page.locator('[data-part="saved"]').innerText();
    const sectionMatch = /^Saved \.luci\/design\/(\S+\.section\.\S+\.design\.md) and (\d+) component files?$/.exec(sectionSaved);
    expect(sectionMatch, sectionSaved).not.toBeNull();
    const sectionName = sectionMatch![1]!;
    expect(Number(sectionMatch![2])).toBe(parts.length);
    for (const f of [sectionName, ...parts]) expect(fs.existsSync(path.join(dir, '.luci', 'design', f)), f).toBe(true);
    expect(JSON.parse(await mcp('list_captures'))).toEqual(expect.arrayContaining([expect.objectContaining({ file: sectionName, scope: 'section' })]));
    // Back to Feedback, then close: a small button brings Luci back
    await page.click('luci-toolbar [data-mode="feedback"]');
    await page.locator('[data-action="annotate"]').waitFor();
    await page.click('luci-feedback [data-action="close"]');
    await page.click('[data-action="open-luci"]');
    await page.locator('[data-action="annotate"]').waitFor();
    const { FEEDBACK_CSS } = await import('../../feedback/src/ui/styles.js');
    expect(FEEDBACK_CSS).not.toMatch(/#(?:fff(?:fff)?|000(?:000)?|6d28d9|a78bfa|7c3aed|ede9fe)\b/i);
    expect(FEEDBACK_CSS).not.toMatch(/rgb\(\s*(?:0\s+0\s+0|255\s+255\s+255)\b/i);
    await ctx.close();
  });

  it('DevTool settings provides shared settings and 3 tool tabs (Feedback, Layout, Capture)', async () => {
    const ctx = await context(bridge.url);
    const page = await open(ctx, '/');

    // 1. In Feedback mode: clicking settings shows shared settings and 3 tool tabs
    await page.click('luci-feedback [data-action="settings"]');
    await page.locator('luci-feedback [data-part="settings"]').waitFor();

    // Shared settings outside tabs
    expect(await page.locator('luci-feedback [data-part="connected-project"]').count()).toBe(1);
    expect(await page.locator('luci-feedback [data-part="appearance-settings"]').count()).toBe(1);

    // 3 tool tabs present
    expect(await page.locator('luci-feedback [data-tool-tab="feedback"]').count()).toBe(1);
    expect(await page.locator('luci-feedback [data-tool-tab="layout"]').count()).toBe(1);
    expect(await page.locator('luci-feedback [data-tool-tab="capture"]').count()).toBe(1);

    // Initial tab matches Feedback
    expect(await page.locator('luci-feedback [data-tool-tab="feedback"]').getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('luci-feedback [data-part="feedback-settings-tab"]').count()).toBe(1);

    // Click Capture tab inside settings: switches tab without leaving Feedback mode
    await page.click('luci-feedback [data-tool-tab="capture"]');
    expect(await page.locator('luci-feedback [data-tool-tab="capture"]').getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('luci-feedback [data-part="capture-settings-tab"]').count()).toBe(1);
    expect(await page.locator('luci-feedback select[data-setting="units"]').count()).toBe(1);

    // Click Layout tab inside settings
    await page.click('luci-feedback [data-tool-tab="layout"]');
    expect(await page.locator('luci-feedback [data-tool-tab="layout"]').getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('luci-feedback [data-part="layout-settings-tab"]').count()).toBe(1);

    // Close settings
    await page.click('luci-feedback [data-action="settings"]');
    expect(await page.locator('luci-feedback [data-part="settings"]').count()).toBe(0);

    // 2. In Layout mode: opens with Layout tab selected
    await page.click('[data-mode="layout"]');
    await page.locator('luci-layout .bar').waitFor();
    await page.click('luci-layout [data-action="settings"]');
    await page.locator('luci-layout [data-part="settings"]').waitFor();
    expect(await page.locator('luci-layout [data-tool-tab="layout"]').getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('luci-layout [data-part="layout-settings-tab"]').count()).toBe(1);
    await page.click('luci-layout [data-action="settings"]');

    // 3. In Capture mode: opens with Capture tab selected
    await page.click('[data-mode="capture"]');
    await page.locator('luci-toolbar .bar').waitFor();
    await page.click('luci-toolbar [data-action="settings"]');
    await page.locator('luci-toolbar [data-part="settings"]').waitFor();
    expect(await page.locator('luci-toolbar [data-tool-tab="capture"]').getAttribute('aria-selected')).toBe('true');
    expect(await page.locator('luci-toolbar [data-part="capture-settings-tab"]').count()).toBe(1);
    await page.click('luci-toolbar [data-action="settings"]');

    await ctx.close();
  });

  it('re-test 8b G-5: in Dev Settings there is no line above Clear all notes, the gap above it is as before, and the dividers between the main sections stay, light and dark', async () => {
    const ctx = await context(bridge.url);
    try {
      const page = await open(ctx, '/');
      await page.click('luci-feedback [data-action="settings"]');
      const settings = page.locator('luci-feedback [data-part="settings"]');
      for (const part of ['on-spec-settings', 'side-effect-check-setting', 'updates-settings', 'feedback-settings-tab']) await settings.locator(`[data-part="${part}"]`).waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => {
          for (const el of Array.from(document.querySelector('luci-feedback')!.shadowRoot!.querySelectorAll('.luci-theme'))) el.setAttribute('data-theme', t);
        }, theme);
        await page.waitForTimeout(300);
        const r = await settings.evaluate(panel => {
          const box = (el: Element) => el.getBoundingClientRect();
          const probe = document.createElement('i');
          probe.style.background = 'var(--luci-color-stroke-subtle)';
          panel.appendChild(probe);
          const subtle = getComputedStyle(probe).backgroundColor;
          probe.remove();
          const tab = panel.querySelector('[data-part="feedback-settings-tab"]')!;
          const button = tab.querySelector('[data-action="clear-all"]')!;
          const row = button.parentElement!;
          const above = row.previousElementSibling!;
          const seen = (width: string, style: string, color: string) => parseFloat(width) > 0 && style !== 'none' && !/^(transparent|rgba\(.*, 0\))$/.test(color);
          const top = getComputedStyle(row), bottom = getComputedStyle(above);
          const sections: [string, Element][] = [
            ['On spec', panel.querySelector('[data-part="on-spec-settings"]')!], ['Side effect check', panel.querySelector('[data-part="side-effect-check-setting"]')!],
            ['Updates', panel.querySelector('[data-part="updates-settings"]')!], ['Tool preferences', panel.querySelector('.setting-tools-header')!]
          ];
          return {
            subtle,
            words: (button.textContent ?? '').trim(),
            line: seen(top.borderTopWidth, top.borderTopStyle, top.borderTopColor) ? top.borderTopColor : null,
            lineBelowWebhook: seen(bottom.borderBottomWidth, bottom.borderBottomStyle, bottom.borderBottomColor),
            rules: tab.querySelectorAll('hr').length,
            gap: box(button).top - box(above).bottom,
            dividers: panel.querySelectorAll('hr').length,
            sections: sections.map(([name, el]) => {
              const l = el.previousElementSibling!;
              return { name, isLine: l.matches('hr.section-divider'), height: box(l).height, fill: getComputedStyle(l).backgroundColor };
            })
          };
        });
        if (r.words !== 'Clear all notes') failing.push(`${theme}: the button says "${r.words}"`);
        if (r.line) failing.push(`${theme}: a line above Clear all notes, ${r.line}`);
        if (r.lineBelowWebhook || r.rules) failing.push(`${theme}: another line above Clear all notes`);
        // space-16 between the settings, then the row's own 1 and space-12
        if (Math.abs(r.gap - 29) > 0.5) failing.push(`${theme}: the gap above Clear all notes is ${r.gap} (expected 29, as before)`);
        if (r.dividers !== 4) failing.push(`${theme}: ${r.dividers} section dividers (expected 4)`);
        for (const s of r.sections) {
          if (!s.isLine || s.height !== 1 || s.fill !== r.subtle) failing.push(`${theme}: no 1px stroke-subtle divider above ${s.name}`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('B-66: devToolbar forwards saveCheck() return value so auto-recheck announces resolved feedback IDs', async () => {
    const ctx = await context(bridge.url);
    const page = await open(ctx, '/');
    // Switch to Capture, capture the home CTA button and save it to .luci/design/
    await page.click('[data-mode="capture"]');
    await page.locator('luci-toolbar .bar').waitFor();
    await page.click('button[data-tool="component"]');
    await page.click('main a.cta', { force: true });
    await page.click('[data-output="one"]');
    await page.click('[data-action="save-to-project"]');
    const savedMsg = await page.locator('[data-part="saved"]').innerText();
    const savedFile = savedMsg.replace(/^(?:Saved|Replaced) \.luci\/design\//, '');

    // Mutate CTA padding off-spec so Design Check finds a difference
    await page.evaluate(() => {
      const cta = document.querySelector('main a.cta') as HTMLElement;
      cta.style.padding = '36px';
    });

    // Run Design Check against the saved project design file and add the diff as a feedback note
    await page.click('[data-action="check"]');
    await page.locator(`[data-part="check-saved"] [data-design="${savedFile}"] [data-design-use]`).click();
    await page.locator('[data-part="check-chooser"]').waitFor({ state: 'detached' });
    await page.click('main a.cta', { force: true });
    await page.click('[data-action="check-run"]');
    await page.locator('[data-part="check-differences"]').waitFor();
    await page.click('[data-action="check-add"]');
    const addedText = await page.locator('[data-part="check-added"]').innerText();
    const refMatch = /P\d+-A\d+/.exec(addedText);
    expect(refMatch, addedText).not.toBeNull();
    const ref = refMatch![0];

    // Fix the CTA back to match the design: devToolbar's onCheckRun forwards saveCheck() -> announces resolved ID
    await page.evaluate(() => {
      const cta = document.querySelector('main a.cta') as HTMLElement;
      cta.style.padding = '';
    });
    await page.locator('[data-part="check-auto"]', { hasText: ref }).waitFor({ timeout: 10_000 });
    expect(await page.locator('[data-part="check-auto"]').innerText()).toContain(`resolved automatically (${ref})`);
    await ctx.close();
  });

  it('non-Vite page shows 0.8.2 pill on load, Changes not checked in Changes tab & Dev Settings from start, adds pill part only after hot reload, and writes nothing to blink.json', async () => {
    const nonViteDir = tempProject({ 'package.json': JSON.stringify({ name: 'next-shop', dependencies: { next: '^15.0.0', react: '19.3.1' } }) });
    await initProject(nonViteDir, { registry });
    const { DesignStore, SpecStore } = await import('@luci-dev/brain');
    const ruleFile = 'example-com.component.primary-cta.design.md';
    new DesignStore(nonViteDir).save(ruleFile, [
      '---',
      'name: primary-cta',
      'scope: component',
      'type: button',
      'source: https://example.com',
      'selector: main .plan',
      'captured: 2026-11-29',
      'method: measured',
      '---',
      '',
      '## Tokens',
      'None.',
      '',
      '## Anatomy',
      '- container — a: padding 12px 24px',
      '',
      '## States',
      'None.',
      '',
      '## Motion',
      'None.',
      ''
    ].join('\n'));
    new SpecStore(nonViteDir).recordRuleCreated(ruleFile, { origin: 'capture', role: 'Designer' });
    const nonViteBridge = await startBridge({ projectDir: nonViteDir, port: 0 });
    await waitForLuciServer(nonViteBridge.url);

    const ctx = await context(nonViteBridge.url);
    const page = await ctx.newPage();
    page.setDefaultNavigationTimeout(20_000);

    try {
      // Delay GET /blink/context slightly so Feedback Settings mounts before the context arrives
      let releaseContext!: () => void;
      const contextGate = new Promise<void>(resolve => { releaseContext = resolve; });
      let sawContextReq = false;
      await page.route('**/blink/context', async route => {
        if (route.request().method() === 'GET') {
          sawContextReq = true;
          await contextGate;
        }
        await route.continue();
      });

      await page.goto(`${app.origin}/pricing?plan=pro#details`);
      await page.locator('luci-feedback [data-action="settings"]').waitFor();
      await page.click('luci-feedback [data-action="settings"]');
      await page.locator('luci-feedback [data-part="side-effect-check-setting"]').waitFor();
      // Before GET /blink/context returns, neither note is shown yet
      expect(await page.locator('luci-feedback [data-part="side-effect-edit-tracking-note"]').count()).toBe(0);
      expect(await page.locator('luci-feedback [data-part="side-effect-unsupported-note"]').count()).toBe(0);

      await expect.poll(() => sawContextReq).toBe(true);
      releaseContext();

      // Once GET /blink/context returns supported: false and editTracking.active: false, both notes appear live
      await page.locator('luci-feedback [data-part="side-effect-unsupported-note"]').waitFor();
      expect(await page.locator('luci-feedback [data-part="side-effect-unsupported-note"]').textContent()).toBe(
        'Changes not checked: side effects work with Vite apps for now.'
      );
      await page.locator('luci-feedback [data-part="side-effect-edit-tracking-note"]').waitFor();
      expect(await page.locator('luci-feedback [data-part="side-effect-edit-tracking-note"]').textContent()).toBe(
        'Edit tracking works with Claude Code. Run luci init to turn it on.'
      );
      await page.click('luci-feedback [data-action="settings"]');

      // On load: pill is the 0.8.2 pill (no "Changes not checked"), clicking opens On spec tab, Changes tab already explains unsupported stack
      const pill = page.locator('[data-part="result-text"]');
      await pill.waitFor();
      const loadPillText = ((await pill.textContent()) ?? '').trim();
      expect(loadPillText).toMatch(/^\d+\/2 on spec$/);
      expect(loadPillText).not.toContain('Changes not checked');

      await page.locator('[data-action="open-result"]').click();
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      expect(await page.locator('[data-tab="on-spec"]').getAttribute('aria-selected')).toBe('true');
      await page.locator('[data-tab="changes"]').click();
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe(
        'Changes not checked: side effects work with Vite apps for now.'
      );
      await page.locator('[data-action="close-on-spec"]').click();

      // Nothing written to blink.json on non-Vite stack
      const blinkJsonPath = path.join(nonViteDir, '.luci', 'local', 'blink.json');
      await page.waitForTimeout(200);
      expect(fs.existsSync(blinkJsonPath)).toBe(false);

      // Hot-reload signal on that page adds "Changes not checked" to the pill and switches pill click to Changes tab, still writing nothing to blink.json
      await page.evaluate(async () => {
        await fetch('/_next/static/webpack/abc.hot-update.json').catch(() => undefined);
      });
      await expect.poll(async () => ((await pill.textContent()) ?? '').trim()).toContain('Changes not checked');
      await page.locator('[data-action="open-result"]').click();
      expect(await page.locator('[data-tab="changes"]').getAttribute('aria-selected')).toBe('true');
      expect(await page.locator('[data-part="changes-summary"]').textContent()).toBe(
        'Changes not checked: side effects work with Vite apps for now.'
      );
      expect(fs.existsSync(blinkJsonPath)).toBe(false);
    } finally {
      await ctx.close();
      await nonViteBridge.close();
    }
  });

  it('Vite page stores pageUrl without query string or hash in blink.json after a CSS file is saved', async () => {
    const viteDir = tempProject({
      'package.json': JSON.stringify({ name: 'vite-shop', dependencies: { react: '19.3.1' }, devDependencies: { vite: '^6.0.0' } }),
      'vite.config.ts': 'export default {};\n'
    });
    const cssFile = path.join(viteDir, 'src', 'App.css');
    // The component files this page reports, so the server can check them on disk
    for (const rel of ['App.jsx', 'components/Layout.jsx', 'components/Nav.jsx', 'components/PlanCard.jsx', 'pages/Pricing.jsx']) {
      const file = path.join(viteDir, 'src', rel);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, 'export default null;\n');
      // Saved well before the page loads, so only the later CSS save counts
      fs.utimesSync(file, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    }
    fs.writeFileSync(cssFile, '.plan{padding:16px;}\n');
    fs.utimesSync(cssFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    // Saved well before the page loads, so only the later save counts
    fs.utimesSync(cssFile, new Date(Date.now() - 60_000), new Date(Date.now() - 60_000));
    await initProject(viteDir, { registry });
    const viteBridge = await startBridge({ projectDir: viteDir, port: 0 });
    await waitForLuciServer(viteBridge.url);

    const ctx = await context(viteBridge.url);
    await ctx.addInitScript({
      content: `document.addEventListener('DOMContentLoaded', () => {
        const st = document.createElement('style');
        st.id = 'vite-page-css';
        st.setAttribute('data-vite-dev-id', '/src/App.css');
        st.textContent = '.plan{padding:16px;}';
        document.head.appendChild(st);
      });`
    });
    const page = await ctx.newPage();
    page.setDefaultNavigationTimeout(20_000);

    try {
      await page.goto(`${app.origin}/pricing?plan=pro#details`);
      await page.locator('luci-feedback [data-action="settings"]').waitFor();
      await page.waitForTimeout(450);

      // Save the file and update its style[data-vite-dev-id], as Vite's CSS hot reload does
      fs.writeFileSync(cssFile, '.plan{padding:24px;}\n');
      await page.evaluate(() => {
        document.getElementById('vite-page-css')!.textContent = '.plan{padding:24px;}';
      });

      const blinkJsonPath = path.join(viteDir, '.luci', 'local', 'blink.json');
      await expect.poll(() => fs.existsSync(blinkJsonPath), { timeout: 10_000 }).toBe(true);
      const savedBlink = JSON.parse(fs.readFileSync(blinkJsonPath, 'utf8')) as { pageUrl?: string };
      expect(savedBlink.pageUrl).toBe(`${app.origin}/pricing`);
      expect(savedBlink.pageUrl).not.toContain('?');
      expect(savedBlink.pageUrl).not.toContain('#');
    } finally {
      await ctx.close();
      await viteBridge.close();
    }
  });
});

describe('Blink in the toolbar (Batch 11 U-7)', { timeout: 120_000 }, () => {
  const BARS = [['feedback', 'luci-feedback'], ['layout', 'luci-layout'], ['capture', 'luci-toolbar']] as const;
  const THEMES = ['light', 'dark', 'system'] as const;
  let dir: string;
  let bridge: Bridge;
  beforeAll(async () => {
    dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop', dependencies: { react: '19.3.1' } }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    bridge = await startBridge({ projectDir: dir, port: 0 });
    await waitForLuciServer(bridge.url);
  }, 60_000);
  afterAll(async () => { await bridge?.close(); });

  /** Components a check of this page leaves alone (they name no page, or with `pathname` another one), `needYou` of them waiting for the person. */
  const seed = (needYou: number, total = 5, pathname = '') => {
    const store = new SpecStore(dir);
    // From an empty state: a save never changes who "needs you" on a component it already has
    fs.rmSync(store.stateFile, { force: true });
    store.saveVerdicts({
      replace: true,
      components: Array.from({ length: total }, (_, i): SpecComponent => ({
        id: `#part-${i}${pathname && `::${pathname}`}`, name: `part-${i}`, selector: `#part-${i}`, page: `${app.origin}${pathname || '/'}`, ruleFile: null,
        state: i < needYou ? 'drift' : 'on-spec', checkedAt: '2026-12-30T08:00:00.000Z', widthsChecked: [375, 1440], matches: 3,
        differences: [], fixRounds: i < needYou ? 2 : 0, needsHuman: i < needYou
      }))
    });
  };
  const start = async (options: { width?: number; height?: number; theme?: (typeof THEMES)[number]; place?: { h: string; v: string; x: number; y: number }; onPage?: (page: Page) => void } = {}) => {
    const ctx = await context(bridge.url);
    await ctx.addInitScript(prefs => { if (!localStorage.getItem('luci.ui')) localStorage.setItem('luci.ui', prefs); }, JSON.stringify({
      theme: options.theme ?? 'light', dock: options.place?.h ?? 'right', greeted: true, ...(options.place ? { devPlace: options.place } : {})
    }));
    const page = await ctx.newPage();
    options.onPage?.(page);
    await page.setViewportSize({ width: options.width ?? 1280, height: options.height ?? 800 });
    await page.emulateMedia({ colorScheme: options.theme === 'dark' || options.theme === 'system' ? 'dark' : 'light' });
    await page.goto(`${app.origin}/`);
    await page.locator('luci-feedback [data-action="blink"]').waitFor({ state: 'attached' });
    return { ctx, page };
  };

  /** Boxes once nothing in Luci's bars and cards moves any more. */
  const box = async (page: Page, sel: string) => {
    await page.waitForFunction(() => [...document.querySelectorAll('[data-luci-ui]')].every(h => (h.shadowRoot?.getAnimations() ?? [])
      .every(a => !/^luci-(rise|drop)$/.test((a as CSSAnimation).animationName ?? '') || a.playState !== 'running')));
    const b = (await page.locator(sel).first().boundingBox())!;
    return { ...b, right: b.x + b.width, bottom: b.y + b.height, middle: b.x + b.width / 2 };
  };

  const apart = (a: { x: number; y: number; right: number; bottom: number }, b: typeof a) =>
    a.right <= b.x || b.right <= a.x || a.bottom <= b.y || b.bottom <= a.y;

  it('re-test 11 U-7: the Blink button is on all three bars just before Close, named Blink, with a ginger count of what needs you', async () => {
    seed(2);
    const failing: string[] = [];
    for (const theme of THEMES) {
      const { ctx, page } = await start({ theme });
      for (const [mode, tag] of BARS) {
        if (mode !== 'feedback') await page.locator(`[data-mode="${mode}"]`).click();
        await page.locator(`${tag} .bar [data-action="blink"] .btn-badge`).waitFor();
        const r = await page.locator(`${tag} .bar`).evaluate(bar => {
          const button = bar.querySelector<HTMLElement>('[data-action="blink"]')!;
          const badge = button.querySelector('.btn-badge')!;
          const probe = document.createElement('i');
          probe.style.cssText = 'background: var(--luci-color-primary); color: var(--luci-color-on-primary)';
          bar.append(probe);
          const want = getComputedStyle(probe), got = getComputedStyle(badge);
          const look = { background: got.backgroundColor === want.backgroundColor, color: got.color === want.color };
          probe.remove();
          return {
            name: button.getAttribute('aria-label'), tip: button.getAttribute('data-tip'), title: button.getAttribute('title'), count: badge.textContent, look,
            next: (button.parentElement!.nextElementSibling as HTMLElement).dataset['action'],
            before: button.parentElement!.previousElementSibling!.className,
            size: [button.offsetWidth, button.offsetHeight]
          };
        });
        const want = { name: 'Blink (2)', tip: 'Blink', title: null, count: '2', look: { background: true, color: true }, next: 'close', before: 'bar-sep', size: [48, 48] };
        if (JSON.stringify(r) !== JSON.stringify(want)) failing.push(`${theme} ${mode}: ${JSON.stringify(r)}`);
      }
      await ctx.close();
    }
    expect(failing).toEqual([]);

    // Nothing needs the person: no count
    seed(0);
    const { ctx, page } = await start();
    await expect.poll(() => page.locator('[data-part="pill-live"]').textContent()).toContain('on spec');
    expect(await page.locator('luci-feedback [data-action="blink"] .btn-badge').count()).toBe(0);
    await ctx.close();
  });

  it('re-test 11 U-7: the Blink button opens and closes the panel in every mode, and shows it is open', async () => {
    seed(1);
    const { ctx, page } = await start();
    const panel = page.locator('[data-part="on-spec-panel"]');
    for (const [mode, tag] of BARS) {
      if (mode !== 'feedback') await page.locator(`[data-mode="${mode}"]`).click();
      const button = page.locator(`${tag} [data-action="blink"]`);
      await button.click();
      await panel.waitFor();
      expect(await panel.locator('[data-tab="on-spec"]').getAttribute('aria-selected'), mode).toBe('true');
      await expect.poll(() => button.getAttribute('aria-pressed'), { message: mode }).toBe('true');
      await button.click();
      await panel.waitFor({ state: 'detached' });
      await expect.poll(() => button.getAttribute('aria-pressed'), { message: mode }).toBe('false');
    }
    await ctx.close();
  });

  it('re-test 11 U-7: while the panel is open the count is Charcoal with a Muzzle White number, and the dot stays ginger', async () => {
    seed(2);
    const failing: string[] = [];
    for (const theme of THEMES) {
      const { ctx, page } = await start({ theme });
      const button = page.locator('luci-feedback [data-action="blink"]'), dot = page.locator('luci-feedback [data-part="blink-dot"]');
      await button.locator('.btn-badge').waitFor();
      // A check that waits for the project's design files keeps the dot there
      await expect.poll(() => dot.count()).toBe(0);
      let release = () => {};
      const held = new Promise<void>(resolve => { release = resolve; });
      await page.route('**/design', async route => { await held; await route.continue(); });
      await page.evaluate(() => { document.querySelector('h1')!.style.paddingTop = '9px'; });
      await dot.waitFor();
      const look = () => button.evaluate(el => {
        const color = (value: string) => {
          const probe = document.createElement('i');
          probe.style.color = value;
          el.after(probe);
          const got = getComputedStyle(probe).color;
          probe.remove();
          return got;
        };
        const names = Object.fromEntries(['bar', 'bar-ink', 'primary', 'on-primary'].map(name => [name, color(`var(--luci-color-${name})`)]));
        // bar and on-primary are both Charcoal, so each part is compared with the token it should have
        const badge = getComputedStyle(el.querySelector('.btn-badge')!), dot = getComputedStyle(el.parentElement!.querySelector('[data-part="blink-dot"]')!);
        const is = (got: string, name: string) => got === names[name] ? name : got;
        const open = el.getAttribute('aria-pressed') === 'true';
        return [open, is(badge.backgroundColor, open ? 'bar' : 'primary'), is(badge.color, open ? 'bar-ink' : 'on-primary'), badge.boxShadow, is(dot.backgroundColor, 'primary')].join(' ');
      });
      const closed = 'false primary on-primary none primary', opened = 'true bar bar-ink none primary';
      for (const want of [closed, opened, closed]) {
        if (want === opened || await button.getAttribute('aria-pressed') === 'true') await button.click();
        await expect.poll(() => button.getAttribute('aria-pressed')).toBe(String(want === opened));
        const got = await look();
        if (got !== want) failing.push(`${theme}: ${got}, not ${want}`);
      }
      release();
      await ctx.close();
    }
    expect(failing).toEqual([]);
  });

  it('re-test 11 U-7: a small ginger dot shows on the Blink button while a check runs, and goes after it', async () => {
    seed(1);
    const { ctx, page } = await start();
    const dot = page.locator('luci-feedback [data-part="blink-dot"]');
    await expect.poll(() => dot.count()).toBe(0);
    // The check waits for the project's design files
    let release = () => {};
    const held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/design', async route => { await held; await route.continue(); });
    await page.evaluate(() => { document.querySelector('h1')!.style.paddingTop = '9px'; });
    await dot.waitFor();
    const r = await dot.evaluate(el => {
      const probe = document.createElement('i');
      probe.style.background = 'var(--luci-color-primary)';
      el.after(probe);
      const primary = getComputedStyle(probe).backgroundColor;
      probe.remove();
      const cs = getComputedStyle(el);
      return { ginger: cs.backgroundColor === primary, size: [cs.width, cs.height] };
    });
    expect(r).toEqual({ ginger: true, size: ['8px', '8px'] });
    // The count stays beside it
    expect(await page.locator('luci-feedback [data-action="blink"] .btn-badge').textContent()).toBe('1');
    release();
    await dot.waitFor({ state: 'detached' });
    await ctx.close();
  });

  it('re-test 11 U-7: no Blink button on the extension\'s bar, or while not connected', async () => {
    const capture = await captureBundle();
    const ctx = await context('http://127.0.0.1:9');
    const page = await open(ctx, '/');
    expect(await page.locator('[data-action="blink"]').count()).toBe(0);
    await page.addScriptTag({ content: capture });
    await page.evaluate(() => { (window as unknown as { LuciCapture: { mountToolbar(o: unknown): unknown } }).LuciCapture.mountToolbar({ movable: true, modes: { current: 'capture', modes: [{ id: 'capture', label: 'Capture', title: '' }], onSelect() {} } }); });
    await page.locator('luci-toolbar [data-action="close"]').waitFor();
    expect(await page.locator('[data-action="blink"]').count()).toBe(0);
    await ctx.close();
  });

  it('wave 2 check: a page saves its own results with the check\'s time and leaves the other screens\' results alone', async () => {
    seed(1, 5, '/other');
    const sent: Request[] = [];
    // Listens before the page opens: its first check, without results here, can finish while it still loads
    const { ctx, page } = await start({ onPage: p => p.on('request', r => { if (r.url().endsWith('/spec/verdicts')) sent.push(r); }) });
    const withResults = () => sent.filter(r => (r.postDataJSON() as { components: unknown[] }).components.length > 0);
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBeGreaterThan(0);
    expect(withResults()).toHaveLength(0);
    // Changed after the page's first check: one new result
    await page.evaluate(() => { [...document.querySelectorAll<HTMLElement>('main *')].find(el => el.textContent === 'Get started')!.style.paddingTop = '9px'; });
    await expect.poll(() => withResults().length, { timeout: 15_000 }).toBeGreaterThan(0);
    const body = withResults()[0]!.postDataJSON() as { page: string; lastCheckedAt: string; components: SpecComponent[] };
    expect(body.page).toBe('/');
    expect(body.components.every(c => c.id.endsWith('::/'))).toBe(true);
    await expect.poll(() => new SpecStore(dir).readState().lastCheckedAt! >= body.lastCheckedAt, { timeout: 5_000 }).toBe(true);
    expect(Date.now() - Date.parse(body.lastCheckedAt)).toBeLessThan(30_000);
    const saved = new SpecStore(dir).readState().components;
    expect(saved.filter(c => c.id.endsWith('::/other'))).toHaveLength(5);
    expect(saved.some(c => c.id === body.components[0]!.id)).toBe(true);
    await ctx.close();
  });

  it('recheck: a bar that is a fraction of a pixel too wide still becomes one row', async () => {
    seed(2);
    const { ctx, page } = await start();
    for (const mode of ['feedback', 'layout', 'capture']) {
      await page.locator(`[data-mode="${mode}"]`).click();
      const bar = page.locator(`luci-${mode === 'capture' ? 'toolbar' : mode} .bar`);
      await bar.waitFor();
      const oneRow = await bar.evaluate(b => {
        const { width, height } = b.getBoundingClientRect();
        b.style.maxWidth = `${width - 0.3}px`;
        window.dispatchEvent(new Event('resize'));
        return height;
      });
      await expect.poll(() => bar.getAttribute('data-size'), { message: mode }).toBe('short');
      expect(await bar.evaluate(b => b.getBoundingClientRect().height), mode).toBe(oneRow);
    }
    await ctx.close();
  });

  it('re-test 11 U-2: from 1280 down to 640 every bar is one row, and what does not fit is in More, one at a time', async () => {
    seed(2);
    const { ctx, page } = await start();
    const MODES = {
      feedback: { all: ['annotate', 'copy-prompt', 'items', 'pause'], order: ['pause', 'items', 'copy-prompt'], stay: ['annotate'] },
      layout: { all: ['select', 'insert', 'new-page', 'undo', 'redo', 'reset', 'copy-layout-prompt'], order: ['reset', 'redo', 'undo', 'new-page', 'insert'], stay: ['select', 'copy-layout-prompt'] },
      capture: { all: ['component', 'text', 'color', 'spacing', 'whole-page', 'check'], order: ['check', 'whole-page', 'spacing', 'color', 'text'], stay: ['component', 'basket'] }
    };
    const sel = (id: string) => `:is([data-action="${id}"], [data-tool="${id}"])`;
    for (const [mode, tools] of Object.entries(MODES)) {
      const host = `luci-${mode === 'capture' ? 'toolbar' : mode}`;
      await page.setViewportSize({ width: 1280, height: 800 });
      await page.locator(`[data-mode="${mode}"]`).click();
      const bar = page.locator(`${host} .bar`), more = bar.locator('[data-action="more"]'), menu = page.locator(`${host} [data-part="more-menu"]`);
      await bar.waitFor();
      const inBar = () => bar.evaluate((b, ids) => ids.filter(id => b.querySelector(`:is([data-action="${id}"], [data-tool="${id}"])`)), tools.all);
      const seen: number[] = [];
      for (const width of [1280, 1024, 960, 900, 860, 820, 780, 740, 700, 670, 640, 820, 1280]) {
        await page.setViewportSize({ width, height: 800 });
        const label = `${mode} ${width}`;
        const oneRow = () => bar.evaluate(b => {
          const mids = [...b.children].map(el => el.getBoundingClientRect()).filter(r => r.height > 8).map(r => Math.round((r.top + r.height / 2) / 8));
          const box = b.getBoundingClientRect();
          return new Set(mids).size === 1 && box.left >= 0 && box.right <= innerWidth;
        });
        // The bar answers the new width in the next frame: read it once it stays the same for ten frames
        await bar.evaluate((b, w) => new Promise<void>(resolve => {
          let same = 0, before = '';
          const look = () => {
            const now = innerWidth === w ? [...b.querySelectorAll('button')].map(el => el.dataset['action'] ?? el.dataset['tool'] ?? el.dataset['mode']).join() : '';
            same = now && now === before ? same + 1 : 0;
            before = now;
            if (same >= 10) resolve(); else requestAnimationFrame(look);
          };
          look();
        }), width);
        expect(await oneRow(), label).toBe(true);
        const shown = await inBar(), moved = tools.all.filter(id => !shown.includes(id));
        seen.push(moved.length);
        // The approved order, and the bar keeps its own
        expect(new Set(moved), label).toEqual(new Set(tools.order.slice(0, moved.length)));
        for (const id of [...tools.stay, 'blink', 'close']) expect(await bar.locator(sel(id)).count(), `${label} ${id}`).toBe(1);
        expect(await bar.locator('[data-part="modes"]').count(), label).toBe(1);
        expect(await more.count(), label).toBe(moved.length ? 1 : 0);
        if (!moved.length) continue;
        await more.click();
        expect(await menu.evaluate((m, ids) => ids.filter(id => m.querySelector(`:is([data-action="${id}"], [data-tool="${id}"])`)), tools.all), label).toEqual(moved);
        const box = (await menu.boundingBox())!, barBox = (await bar.boundingBox())!;
        expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 800, `${label} inside`).toBe(true);
        expect(box.y + box.height <= barBox.y || box.y >= barBox.y + barBox.height, `${label} clear of the bar`).toBe(true);
        await page.keyboard.press('Escape');
        await menu.waitFor({ state: 'detached' });
      }
      expect(seen[0], mode).toBe(0);
      expect(seen.at(-1), mode).toBe(0);
      expect(seen[10], mode).toBeGreaterThan(0);
      // The same window, the same bar, whether it got narrower or wider
      expect(seen[11], mode).toBe(seen[5]);
    }
    await ctx.close();
  });

  it('re-test 11 U-2: the welcome tip sits beside the bar and never covers it', async () => {
    seed(2);
    const { ctx, page } = await start();
    await page.locator('[data-mode="capture"]').click();
    for (const [width, height] of [[1280, 800], [640, 800], [640, 300], [375, 667], [320, 300]] as const) {
      await page.setViewportSize({ width, height });
      await page.evaluate(() => localStorage.setItem('luci.ui', JSON.stringify({ ...JSON.parse(localStorage.getItem('luci.ui') ?? '{}'), greeted: false })));
      await page.reload();
      const bar = page.locator('luci-toolbar .bar'), tip = page.locator('luci-toolbar [data-part="greeting"]');
      await bar.waitFor();
      await tip.waitFor({ state: 'attached' });
      await page.waitForTimeout(400);
      const label = `${width}x${height}`, box = (await bar.boundingBox())!, card = await tip.boundingBox();
      expect(box.y >= 0 && box.y + box.height <= height, `${label} bar`).toBe(true);
      if (card && card.height > 0) expect(card.y + card.height <= box.y || card.y >= box.y + box.height, `${label} tip`).toBe(true);
      // Nothing is on top of the bar's own buttons
      expect(await bar.evaluate(b => [...b.querySelectorAll('button')].every(el => {
        const r = el.getBoundingClientRect();
        const top = (b.getRootNode() as ShadowRoot).elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return top !== null && b.contains(top);
      })), `${label} buttons`).toBe(true);
    }
    await ctx.close();
  });

  it('re-test 11 U-2: More works with the keyboard, its tools keep their shortcuts, and a choice closes it', async () => {
    seed(0);
    const { ctx, page } = await start({ width: 640 });
    const bar = page.locator('luci-feedback .bar'), more = bar.locator('[data-action="more"]'), menu = page.locator('luci-feedback [data-part="more-menu"]');
    const focused = () => page.evaluate(() => (document.querySelector('luci-feedback')!.shadowRoot!.activeElement as HTMLElement | null)?.dataset['action']);
    const pause = menu.locator('[data-action="pause"]');
    await more.focus();
    expect(await more.getAttribute('aria-expanded')).toBe('false');
    await page.keyboard.press('Enter');
    await menu.waitFor();
    expect(await more.getAttribute('aria-expanded')).toBe('true');
    const first = await focused();
    await page.keyboard.press('End');
    expect(await focused()).toBe('pause');
    await page.keyboard.press('ArrowDown');
    expect(await focused()).toBe(first);
    await page.keyboard.press('ArrowUp');
    expect(await focused()).toBe('pause');
    await page.keyboard.press('Escape');
    await menu.waitFor({ state: 'detached' });
    expect(await focused()).toBe('more');
    // A choice does what the button does, and More shows that a tool in it is on
    await more.click();
    await pause.click();
    await menu.waitFor({ state: 'detached' });
    await expect.poll(() => more.getAttribute('aria-pressed')).toBe('true');
    await more.click();
    expect(await pause.getAttribute('aria-pressed')).toBe('true');
    // A click elsewhere closes it
    await page.mouse.click(5, 5);
    await menu.waitFor({ state: 'detached' });
    // The shortcut works while its tool is in the menu
    await page.locator('body').focus();
    await page.keyboard.press(await more.click().then(() => pause.getAttribute('aria-keyshortcuts')).then(async k => { await page.keyboard.press('Escape'); await page.evaluate(() => (document.querySelector('luci-feedback')!.shadowRoot!.activeElement as HTMLElement | null)?.blur()); return k!; }));
    await expect.poll(() => more.getAttribute('aria-pressed')).toBeNull();
    await ctx.close();
  });

  it('wave 3 A3: the help text of a More row whose tool is in use is readable, light and dark', async () => {
    seed(0);
    const low: string[] = [], seen = new Set<string>();
    for (const theme of ['light', 'dark'] as const) {
      const { ctx, page } = await start({ width: 640, theme });
      await page.evaluate(CONTRAST_SCRIPT);
      for (const [mode, tag] of [['feedback', 'luci-feedback'], ['layout', 'luci-layout'], ['capture', 'luci-toolbar']] as const) {
        await page.locator(`[data-mode="${mode}"]`).click();
        await page.locator(`${tag} .bar`).waitFor();
        const more = page.locator(`${tag} [data-action="more"]`);
        if (!await more.waitFor({ timeout: 2_000 }).then(() => true, () => false)) continue;
        await more.click();
        const menu = page.locator(`${tag} [data-part="more-menu"]`);
        await menu.waitFor();
        // Every row as it looks while its tool is in use, then as it looks at rest
        for (const on of [true, false]) {
          await menu.locator('.more-row').evaluateAll((rows, on) => rows.forEach(row => { if (on) row.setAttribute('aria-pressed', 'true'); else row.removeAttribute('aria-pressed'); }), on);
          await page.waitForTimeout(300);
          const found = await menu.locator('.more-row:not(:disabled) .more-text').evaluateAll(els => els.flatMap(el => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const lc = (window as any).__lc, row = el.closest('button')!;
            return [[row, 'name'], [el.querySelector('.dim'), 'help']].filter(([part]) => part).map(([part, what]) => [`${row.dataset['action'] ?? row.dataset['tool']} ${what}`, lc.contrast(part)] as [string, number]);
          }));
          for (const [what, ratio] of found) {
            seen.add(what.split(' ')[1]!);
            if (process.env['LUCI_CONTRAST_LOG']) fs.appendFileSync(process.env['LUCI_CONTRAST_LOG'], `${theme} ${mode} ${what} ${on ? 'in use' : 'at rest'} ${ratio}\n`);
            if (ratio < 4.5) low.push(`${theme} ${mode} ${what} ${on ? 'in use' : 'at rest'}: ${ratio}`);
          }
        }
        await page.keyboard.press('Escape');
      }
      await ctx.close();
    }
    expect([...seen].sort()).toEqual(['help', 'name']);
    expect(low).toEqual([]);
  });

  it('wave 3 A4: More closes after the last Undo, Redo and Reset too', async () => {
    seed(0);
    const { ctx, page } = await start({ width: 640 });
    await page.locator('[data-mode="layout"]').click();
    const more = page.locator('luci-layout [data-action="more"]'), menu = page.locator('luci-layout [data-part="more-menu"]');
    const row = (action: string) => menu.locator(`[data-action="${action}"]`);
    await page.locator('nav a').first().click({ force: true });
    await page.click('luci-layout [data-action="select-parent"]');
    await page.click('luci-layout [data-prop="column-gap"] [data-step="+"]');
    // Each of these is the last one: the row is disabled afterwards
    for (const action of ['undo', 'redo', 'reset']) {
      await more.click();
      await row(action).click();
      await menu.waitFor({ state: 'detached', timeout: 3_000 });
      await more.click();
      await expect.poll(() => row(action).isDisabled(), { message: action }).toBe(true);
      await page.keyboard.press('Escape');
      await menu.waitFor({ state: 'detached' });
    }
    // With the keyboard too
    await more.click();
    await row('undo').focus();
    await page.keyboard.press('Enter');
    await menu.waitFor({ state: 'detached', timeout: 3_000 });
    await ctx.close();
  });

  it('a check without new results still reads what another tab saved', async () => {
    seed(0);
    const sent: Request[] = [];
    const { ctx, page } = await start({ onPage: p => p.on('request', r => { if (r.url().endsWith('/spec/verdicts')) sent.push(r); }) });
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBeGreaterThan(0);
    const count = page.locator('luci-feedback [data-action="blink"]');
    expect(await count.innerText()).not.toContain('2');
    seed(2);
    const before = sent.length;
    await page.evaluate(() => { document.body.appendChild(document.createElement('span')); });
    await expect.poll(() => sent.length, { timeout: 15_000 }).toBeGreaterThan(before);
    expect(sent.every(r => (r.postDataJSON() as { components: unknown[] }).components.length === 0)).toBe(true);
    await expect.poll(() => count.innerText(), { timeout: 5_000 }).toContain('2');
    await ctx.close();
  });

  it('re-test 11 U-2: phones have the Blink button in the tools\' row and the result pill above the bar, in no more rows than before', async () => {
    seed(2);
    for (const width of [320, 360, 375, 390, 410, 639]) {
      const { ctx, page } = await start({ width, height: 740 });
      for (const mode of ['feedback', 'layout', 'capture']) {
        const label = `${mode} ${width}`;
        const host = page.locator(`luci-${mode === 'capture' ? 'toolbar' : mode}`), bar = host.locator('.bar'), blink = bar.locator('[data-action="blink"]');
        await page.locator(`[data-mode="${mode}"]`).click();
        await blink.waitFor();
        const rows = () => bar.evaluate(b => new Set([...b.children].map(el => el.getBoundingClientRect())
          .filter(r => r.height > 8).map(r => Math.round((r.top + r.height / 2) / 8))).size);
        // Row 1 with Close and the tools' row from 375 up; Close takes a row of its own at 320 and 360
        await expect.poll(rows, { message: label, timeout: 3_000 }).toBeLessThanOrEqual(width < 375 ? 3 : 2);
        const inside = await bar.evaluate(b => [...b.querySelectorAll('button')].every(el => { const r = el.getBoundingClientRect(); return r.left >= 0 && r.right <= innerWidth && r.height >= 32; }));
        expect(inside, label).toBe(true);
        const size = (await blink.boundingBox())!;
        expect(Math.min(size.width, size.height), label).toBeGreaterThanOrEqual(44);
        const pill = (await page.locator('[data-part="result-pill"]').boundingBox())!, box = (await bar.boundingBox())!;
        expect(pill.x >= 0 && pill.x + pill.width <= width && pill.y + pill.height <= box.y, `${label} pill`).toBe(true);
      }
      expect(await page.locator('[data-part="on-spec-pill"]').count(), `${width}`).toBe(0);
      await page.locator('luci-toolbar [data-action="blink"]').click();
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      await ctx.close();
    }
  });

  it('wave 3 A11: a long result takes a second line on the smallest phones instead of leaving the window', async () => {
    seed(2);
    const { ctx, page } = await start({ width: 320, height: 740 });
    const pill = page.locator('[data-part="result-pill"]');
    await pill.locator('[data-part="result-text"]').evaluate((el, text) => { el.textContent = text; },
      formatUrgentPillText({ needYou: 12, sideEffects: 12, partlyChecked: true, onSpec: 0, onSpecTotal: 12 }));
    const box = (await pill.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(320);
    expect(await pill.evaluate(el => [...el.querySelectorAll('*')].every(c => c.getBoundingClientRect().right <= el.getBoundingClientRect().right))).toBe(true);
    await ctx.close();
  });

  it('11d: the Blink button says its count, and dismissing the pill with the keyboard goes to it', async () => {
    seed(3);
    const { ctx, page } = await start();
    const blink = page.locator('luci-feedback [data-action="blink"]'), dismiss = page.locator('[data-action="dismiss-result"]');
    await expect.poll(() => blink.getAttribute('aria-label')).toBe('Blink (3)');
    expect(await blink.getAttribute('data-tip')).toBe('Blink');
    const focused = () => page.evaluate(() => (document.activeElement?.shadowRoot?.activeElement as HTMLElement | null)?.dataset['action']);
    await dismiss.focus();
    await page.keyboard.press('Enter');
    await dismiss.waitFor({ state: 'detached' });
    expect(await focused()).toBe('blink');
    await ctx.close();
    // By mouse the focus stays out of the bar
    seed(2);
    const again = await start();
    await again.page.locator('[data-action="dismiss-result"]').click();
    await again.page.locator('[data-action="dismiss-result"]').waitFor({ state: 'detached' });
    expect(await again.page.evaluate(() => (document.activeElement?.shadowRoot?.activeElement as HTMLElement | null)?.dataset['action'])).not.toBe('blink');
    await again.ctx.close();
  });

  const PILL = '[data-part="result-pill"]';
  const PLACES = {
    bottom: { h: 'right', v: 'bottom', x: 240, y: 12 }, top: { h: 'right', v: 'top', x: 240, y: 12 },
    left: { h: 'left', v: 'bottom', x: 12, y: 300 }, right: { h: 'right', v: 'bottom', x: 12, y: 300 }
  };

  it('re-test 11 U-7: the result pill is centred above the toolbar, and below it at the top edge, in every mode', async () => {
    seed(2);
    const failing: string[] = [];
    for (const theme of THEMES) {
      for (const [name, place] of Object.entries(PLACES)) {
        const { ctx, page } = await start({ theme, place });
        await page.locator(PILL).waitFor();
        expect(await page.locator('[data-part="result-text"]').textContent()).toBe('2 need you · 3/5 on spec');
        for (const [mode, tag] of BARS) {
          if (mode !== 'feedback') await page.locator(`[data-mode="${mode}"]`).click();
          const bar = await box(page, `${tag} .bar`), pill = await box(page, PILL);
          const gap = place.v === 'top' ? pill.y - bar.bottom : bar.y - pill.bottom;
          if (Math.abs(gap - 8) > 0.6) failing.push(`${theme} ${name} ${mode}: gap ${gap}`);
          if (Math.abs(pill.middle - bar.middle) > 1) failing.push(`${theme} ${name} ${mode}: pill middle ${pill.middle}, bar middle ${bar.middle}`);
          // The × names itself in a tooltip on the side away from the bar, inside the window
          const tip = await page.locator('[data-action="dismiss-result"]').evaluate(el => {
            const cs = getComputedStyle(el, '::after'), b = el.getBoundingClientRect(), h = parseFloat(cs.height) + parseFloat(cs.paddingTop) + parseFloat(cs.paddingBottom);
            const box = cs.boxSizing === 'border-box' ? parseFloat(cs.height) : h;
            return { text: cs.content, top: b.top + parseFloat(cs.top), bottom: b.top + parseFloat(cs.top) + box };
          });
          if (tip.text !== '"Dismiss"' || (place.v === 'top' ? tip.top < pill.y + 32 : tip.bottom > pill.y + 8) || tip.top < 0 || tip.bottom > 800) failing.push(`${theme} ${name} ${mode}: tooltip ${JSON.stringify(tip)}`);
          if (pill.height !== 40) failing.push(`${theme} ${name} ${mode}: pill height ${pill.height}`);
        }
        await ctx.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test 11 U-7: a result pill wider than the toolbar lines up with the toolbar\'s side, inside the window', async () => {
    seed(2);
    for (const h of ['left', 'right'] as const) {
      const { ctx, page } = await start({ place: { h, v: 'bottom', x: 12, y: 12 } });
      await page.locator(PILL).waitFor();
      // A narrow toolbar: only Luci, Blink and Close
      await page.locator('luci-feedback .bar').evaluate(bar => {
        for (const el of [...bar.children] as HTMLElement[]) if (!el.matches('.menu-btn, .blink-tool, [data-action="close"]')) el.style.display = 'none';
      });
      await expect.poll(async () => (await box(page, 'luci-feedback .bar')).width).toBeLessThan(200);
      await expect.poll(async () => {
        const bar = await box(page, 'luci-feedback .bar'), pill = await box(page, PILL);
        return pill.width > bar.width && Math.abs(h === 'left' ? pill.x - bar.x : pill.right - bar.right) < 1 && pill.x >= 8 && pill.right <= 1272;
      }, { message: h }).toBe(true);
      await ctx.close();
    }
  });

  it('re-test 11 U-7: the result pill moves with the toolbar at every step of a drag', async () => {
    seed(1);
    const { ctx, page } = await start();
    await page.locator(PILL).waitFor();
    const bar = await box(page, 'luci-feedback .bar');
    const x = bar.x + 3, y = bar.y + bar.height / 2;
    await page.mouse.move(x, y);
    await page.mouse.down();
    const steps: string[] = [];
    for (const [dx, dy] of [[-60, -40], [-160, -160], [-300, -320], [-420, -420]] as const) {
      await page.mouse.move(x + dx, y + dy);
      const b = await box(page, 'luci-feedback .bar'), p = await box(page, PILL);
      expect(Math.abs(b.x - (bar.x + dx)), `the bar follows ${dx}`).toBeLessThan(1);
      steps.push(`${Math.round(b.y - p.bottom)} ${Math.round(p.middle - b.middle)}`);
    }
    expect(steps).toEqual(['8 0', '8 0', '8 0', '8 0']);
    // Dropped in the top half, it goes below the toolbar
    await page.mouse.move(x - 420, 60);
    await page.mouse.up();
    await expect.poll(async () => Math.round((await box(page, PILL)).y - (await box(page, 'luci-feedback .bar')).bottom)).toBe(8);
    await ctx.close();
  });

  it('re-test 11 U-7: the result pill stays until Open or ×, stays away after a reload, and comes back for a new result; the count stays', async () => {
    seed(2);
    const { ctx, page } = await start();
    const pill = page.locator(PILL), badge = page.locator('luci-feedback [data-action="blink"] .btn-badge');
    await pill.waitFor();
    await page.clock.install();
    await page.clock.runFor(10 * 60_000);
    expect(await pill.isVisible()).toBe(true);
    const words = await pill.locator('button').evaluateAll(bs => bs.map(b => [b.textContent, b.getAttribute('aria-label')]));
    expect(words).toEqual([['Open', null], ['', 'Dismiss']]);

    // ×
    await pill.locator('[data-action="dismiss-result"]').click();
    await pill.waitFor({ state: 'detached' });
    expect(await badge.textContent()).toBe('2');
    await page.reload();
    await expect.poll(() => badge.textContent()).toBe('2');
    await expect.poll(() => page.locator('luci-feedback [data-part="blink-dot"]').count()).toBe(0);
    await page.waitForTimeout(500);
    expect(await pill.count()).toBe(0);

    // A new result, then Open
    seed(1);
    await page.reload();
    await pill.waitFor();
    expect(await pill.locator('[data-part="result-text"]').textContent()).toBe('1 need you · 4/5 on spec');
    await pill.locator('[data-action="open-result"]').click();
    await page.locator('[data-part="on-spec-panel"]').waitFor();
    expect(await pill.count()).toBe(0);
    await page.locator('[data-action="close-on-spec"]').click();
    await page.locator('[data-part="on-spec-panel"]').waitFor({ state: 'detached' });
    expect(await pill.count()).toBe(0);
    expect(await badge.textContent()).toBe('1');

    // Opened from the Blink button: seen too
    seed(3);
    await page.reload();
    await pill.waitFor();
    await page.locator('luci-feedback [data-action="blink"]').click();
    await pill.waitFor({ state: 'detached' });
    await page.locator('luci-feedback [data-action="blink"]').click();
    await page.locator('[data-part="on-spec-panel"]').waitFor({ state: 'detached' });
    expect(await pill.count()).toBe(0);
    await ctx.close();
  });

  it('re-test 11 U-7: the result pill says Checking… during a Re-check, not during the page\'s own checks', async () => {
    seed(1);
    const { ctx, page } = await start();
    const text = page.locator('[data-part="result-text"]'), dot = page.locator('luci-feedback [data-part="blink-dot"]');
    await page.locator('[data-action="dismiss-result"]').click();
    await expect.poll(() => dot.count()).toBe(0);
    let release = () => {};
    let held = new Promise<void>(resolve => { release = resolve; });
    await page.route('**/design', async route => { await held; await route.continue(); });
    await page.evaluate(() => { document.querySelector('h1')!.style.paddingTop = '9px'; });
    await dot.waitFor();
    expect(await text.count()).toBe(0);
    release();
    await dot.waitFor({ state: 'detached' });

    await page.locator('luci-feedback [data-action="blink"]').click();
    held = new Promise<void>(resolve => { release = resolve; });
    await page.locator('[data-action="check-now"]').click();
    await text.waitFor();
    expect(await text.textContent()).toBe('Checking…');
    expect(await page.locator(`${PILL} button`).count()).toBe(0);
    await dot.waitFor();
    expect(await page.locator('[data-part="pill-live"]').textContent()).toBe('Checking…');
    release();
    await text.waitFor({ state: 'detached' });
    await ctx.close();
  });

  it('re-test 11 U-7: cards, panels, the copy menu and the Updated chip open past the result pill', async () => {
    seed(2);
    const failing: string[] = [];
    for (const [v, noted] of [['bottom', 'h1'], ['top', 'main p']] as const) {
      const { ctx, page } = await start({ place: { h: 'right', v, x: 12, y: 12 } });
      await page.locator(PILL).waitFor();
      const check = async (tag: string, sel: string) => {
        await page.locator(`${tag} ${sel}`).first().waitFor();
        const card = await box(page, `${tag} ${sel}`), pill = await box(page, PILL), bar = await box(page, `${tag} .bar`);
        if (!apart(card, pill) || !apart(card, bar) || !apart(pill, bar)) failing.push(`${v} ${sel}: ${JSON.stringify({ card, pill, bar })}`);
      };
      await check('luci-feedback', '[data-part="intro"]');
      await annotate(page, noted, 'Shorter');
      await page.click('[data-action="annotate"]');
      await page.click('luci-feedback [data-action="copy-menu"]');
      await check('luci-feedback', '[data-part="copy-menu"]');
      await page.click('luci-feedback [data-action="copy-menu"]');
      await page.click('luci-feedback [data-action="items"]');
      await check('luci-feedback', '[data-part="items"]');
      await page.click('luci-feedback [data-action="items"]');
      await page.click('luci-feedback [data-action="settings"]');
      await check('luci-feedback', '[data-part="settings"]');
      await page.click('luci-feedback [data-action="settings"]');
      // The noted element changes: the Updated chip
      await page.evaluate(sel => { document.querySelector<HTMLElement>(sel)!.style.color = 'rgb(200, 0, 0)'; }, noted);
      await check('luci-feedback', '[data-part="blink-bar"]');
      await page.click('[data-mode="layout"]');
      await page.click('luci-layout [data-action="insert"]');
      await check('luci-layout', '.panel');
      await page.click('[data-mode="capture"]');
      await check('luci-toolbar', '[data-part="intro"]');
      await page.click('luci-toolbar [data-action="settings"]');
      await check('luci-toolbar', '[data-part="settings"]');
      // Dismissed: the cards come back beside the toolbar
      await page.click('[data-action="dismiss-result"]');
      await expect.poll(async () => {
        const card = await box(page, 'luci-toolbar [data-part="settings"]'), bar = await box(page, 'luci-toolbar .bar');
        return v === 'top' ? card.y - bar.bottom : bar.y - card.bottom;
      }).toBeLessThan(24);
      await ctx.close();
    }
    expect(failing).toEqual([]);
  });

  it('re-test 11 U-7: closed to its round button, the toolbar hides the pill and count, and shows them when it opens again', async () => {
    seed(2);
    const { ctx, page } = await start();
    await page.locator(PILL).waitFor();
    await page.click('luci-feedback [data-action="close"]');
    await page.locator('[data-action="open-luci"]').waitFor();
    expect(await page.locator(PILL).count()).toBe(0);
    expect(await page.locator('.btn-badge').count()).toBe(0);
    await page.click('[data-action="open-luci"]');
    await page.locator(PILL).waitFor();
    expect(await page.locator('luci-feedback [data-action="blink"] .btn-badge').textContent()).toBe('2');
    await ctx.close();
  });
});
