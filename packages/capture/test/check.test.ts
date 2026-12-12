/// <reference lib="dom" />
/**
 * The design check (v0.3.1) in the capture toolbar, as the extension has it: the design comes from
 * the basket (or is pasted), the built component is picked on the page, and the differences are
 * copied as a prompt (the extension has no feedback notes). The fixture's built button differs from
 * the design in exactly three ways.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { captureBundle, launch, serveSites } from './browser.js';
import { THREE_DIFFERENCES } from './checkFixture.js';

let browser: Browser;
let server: Awaited<ReturnType<typeof serveSites>>;
let bundle: string;
beforeAll(async () => {
  [browser, server, bundle] = await Promise.all([launch(), serveSites(), captureBundle()]);
}, 60_000);
afterAll(async () => {
  await browser?.close();
  await server?.close();
});

async function open(): Promise<Page> {
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: server.origin });
  const page = await context.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(`${server.origin}/check/`);
  await page.addScriptTag({ content: bundle });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  await page.evaluate(() => { (window as any).LuciCapture.mountToolbar(); });
  return page;
}
const clipboard = async (page: Page) => (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');

describe('design check in the capture toolbar (v0.3.1)', { timeout: 60_000 }, () => {
  let page: Page;
  beforeAll(async () => { page = await open(); }, 60_000);
  afterAll(async () => { await page.context().close(); });

  it('checks the built button against a design in the basket: exactly the three differences, copied as a prompt', async () => {
    // The design: the reference button, captured and put in the basket
    await page.click('button[data-tool="component"]');
    await page.click('#design', { force: true });
    await page.click('[data-output="one"]');
    await page.locator('[data-part="preview"]').waitFor();
    await page.click('[data-action="add-to-basket"]');

    // Check: choose the design (no project here, so no saved files), then pick the built button
    await page.click('[data-action="check"]');
    expect(await page.locator('[data-action="check"]').getAttribute('aria-pressed')).toBe('true');
    await page.locator('[data-part="check-chooser"]').waitFor();
    expect(await page.locator('[data-part="check-saved"]').count()).toBe(0);
    await page.click('[data-part="check-basket"] [data-design-use]');
    expect(await page.locator('[data-part="hint"]').innerText()).toMatch(/^Click the component you built\. Luci checks it against Primary button \(button\) from 127\.0\.0\.1:\d+\.$/);
    // Luci compares while you pick the built one (brand/BRAND.md section 5)
    expect(await page.locator('[data-part="tool-hint"] .mascot').getAttribute('data-pose')).toBe('compare');
    await page.click('#built', { force: true });
    await page.locator('[data-part="check-selected"]').waitFor();
    await page.click('[data-action="check-run"]');
    await page.locator('[data-part="check-result"]').waitFor();

    expect(await page.locator('[data-part="check-summary"]').innerText()).toMatch(/^\d+ values match · 3 differences$/);
    expect(await page.locator('[data-difference] label span').allInnerTexts()).toEqual(THREE_DIFFERENCES);
    // The extension keeps no notes: the differences are copied as a prompt instead
    expect(await page.locator('[data-action="check-add"]').count()).toBe(0);
    await page.click('[data-action="check-copy"]');
    const report = await clipboard(page);
    expect(report).toMatch(/^# Design check: primary-button \(button\)\nBuilt: `[^`]+` on http:\/\/127\.0\.0\.1:\d+\/check\/\n/);
    expect(report).toContain('Make the built component match the design:\n1. Its border-radius is 4px');
    expect(report).toContain(`3. ${THREE_DIFFERENCES[2]}`);

    // Unticked differences stay out of the prompt
    await page.click('[data-difference="0"] input');
    await page.click('[data-action="check-copy"]');
    const two = await clipboard(page);
    expect(two).toContain('2 differences.');
    expect(two).not.toContain('border-radius');
  });

  it('the extension does not check again by itself unless asked (its states use the debugger)', async () => {
    expect(await page.locator('[data-action="check-watch"]').isChecked()).toBe(false);
  });

  it('visual screenshot diff overlay (v0.4.4): compares reference image over built component with onion, split and diff modes', async () => {
    // Dropzone is shown
    const dropzone = page.locator('[data-part="diff-dropzone"]');
    await dropzone.waitFor();
    expect(await page.locator('[data-part="diff-overlay-layer"]').count()).toBe(0);

    // Provide a reference screenshot via diff-file-input
    await page.locator('[data-part="diff-file-input"]').setInputFiles({
      name: 'reference.png',
      mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    });

    // The overlay layer appears positioned over the built component
    const overlay = page.locator('[data-part="diff-overlay-layer"]');
    await overlay.waitFor();
    const builtBox = (await page.locator('#built').boundingBox())!;
    const overlayBox = (await overlay.boundingBox())!;
    expect(Math.abs(overlayBox.x - builtBox.x)).toBeLessThan(4);
    expect(Math.abs(overlayBox.y - builtBox.y)).toBeLessThan(4);

    // Controls appear
    await page.locator('[data-part="diff-overlay-controls"]').waitFor();
    expect(await page.locator('[data-diff-mode="onion"]').getAttribute('aria-pressed')).toBe('true');

    // Switch to split mode
    await page.click('[data-diff-mode="split"]');
    expect(await page.locator('[data-diff-mode="split"]').getAttribute('aria-pressed')).toBe('true');
    expect(await page.locator('[data-part="diff-split-line"]').count()).toBe(1);

    // Switch to difference mode
    await page.click('[data-diff-mode="diff"]');
    expect(await page.locator('[data-diff-mode="diff"]').getAttribute('aria-pressed')).toBe('true');
    expect(await overlay.getAttribute('class')).toContain('diff');

    // A/B toggle hides/shows the overlay
    await page.click('[data-action="diff-toggle-ab"]');
    expect(await overlay.isVisible()).toBe(false);
    await page.click('[data-action="diff-toggle-ab"]');
    expect(await overlay.isVisible()).toBe(true);

    // Remove image removes overlay and restores dropzone
    await page.click('[data-action="diff-clear-image"]');
    expect(await page.locator('[data-part="diff-overlay-layer"]').count()).toBe(0);
    await dropzone.waitFor();
  });

  it('B-33: visual diff overlay is mounted outside .shell and survives auto-recheck without wiping loaded image', async () => {
    // Provide a reference screenshot
    await page.locator('[data-part="diff-file-input"]').setInputFiles({
      name: 'reference.png',
      mimeType: 'image/png',
      buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')
    });
    const overlay = page.locator('[data-part="diff-overlay-layer"]');
    await overlay.waitFor();
    expect(await page.locator('[data-part="diff-overlay-img"]').count()).toBe(1);

    // Verify .diff-overlay is outside .shell
    expect(await page.locator('.shell [data-part="diff-overlay-layer"]').count()).toBe(0);
    expect(await page.locator('[data-part="diff-overlay-layer"]').count()).toBe(1);

    // Trigger mutation so auto-recheck runs
    await page.evaluate(() => {
      document.getElementById('built')!.style.padding = '24px';
    });
    await page.waitForTimeout(500);

    // Overlay layer and image should still be mounted across auto-recheck
    expect(await page.locator('[data-part="diff-overlay-layer"]').count()).toBe(1);
    expect(await page.locator('[data-part="diff-overlay-img"]').count()).toBe(1);

    await page.click('[data-action="diff-clear-image"]');
  });

  it('the design itself matches; a pasted file that is not a component says what to pick', async () => {
    // Check another: the same design, now against the design button itself
    await page.click('[data-action="check-again"]');
    await page.click('#design', { force: true });
    await page.click('[data-action="check-run"]');
    await page.locator('[data-part="check-match"]').waitFor();
    expect(await page.locator('[data-part="check-summary"]').innerText()).toMatch(/· 0 differences$/);

    await page.click('[data-action="check-design"]');
    await page.fill('[data-part="check-paste"]', '---\nname: typography\nscope: system\ntype: typography\nsource: https://example.com/\ncaptured: 2026-11-14\nmethod: measured\n---\n\n## Roles\n\n## Families\n\n## Scale\n');
    await page.click('[data-action="check-paste-use"]');
    expect(await page.locator('[data-part="check-paste-error"]').innerText()).toContain('A design check needs a component file');
    // Esc closes the check
    await page.keyboard.press('Escape');
    await page.locator('[data-part="check-chooser"]').waitFor({ state: 'detached' });
  });
});

describe('automatic design check (v0.4)', { timeout: 60_000 }, () => {
  it('checks again when the page changes, says what changed, sends each run, and picks the check up after a reload', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const mount = async () => {
      await page.addScriptTag({ content: bundle });
      // The dev toolbar's way: check again from the start, and keep every run (here, on the page)
      await page.evaluate(() => {
        const w = window as unknown as { runs: unknown[]; LuciCapture: { mountToolbar(o: object): unknown } };
        w.runs = [];
        w.LuciCapture.mountToolbar({ autoCheck: true, onCheckRun: (run: unknown) => w.runs.push(run) });
      });
    };
    await page.goto(`${server.origin}/check/`);
    await mount();
    await page.click('button[data-tool="component"]');
    await page.click('#design', { force: true });
    await page.click('[data-output="one"]');
    await page.click('[data-action="add-to-basket"]');
    await page.click('[data-action="check"]');
    await page.click('[data-part="check-basket"] [data-design-use]');
    await page.click('#built', { force: true });
    await page.click('[data-action="check-run"]');
    await page.locator('[data-part="check-result"]').waitFor();
    expect(await page.locator('[data-action="check-watch"]').isChecked()).toBe(true);
    expect(await page.locator('[data-part="check-summary"]').innerText()).toMatch(/· 3 differences$/);

    // An edit fixes the radius (as a hot reload of the stylesheet would): Luci checks again by itself
    // (through the design's token: a plain 8px would still be "use var(--radius)")
    await page.addStyleTag({ content: '#built { border-radius: var(--radius); }' });
    await page.locator('[data-part="check-auto"]', { hasText: '2 differences' }).waitFor();
    expect(await page.locator('[data-part="check-auto"]').innerText()).toMatch(/^Checked again at .+: 2 differences \(was 3\)\.$/);
    expect(await page.locator('[data-part="check-summary"]').innerText()).toMatch(/· 2 differences$/);
    // Each run went to the project's side: the first check, then each re-check
    const runs = await page.evaluate(() => (window as unknown as { runs: { differences: unknown[]; selector: string; design: string }[] }).runs);
    expect(runs[0]!.differences.length).toBe(3);
    expect(runs.at(-1)!.differences.length).toBe(2);
    expect(runs.at(-1)).toMatchObject({ selector: expect.any(String), design: expect.stringMatching(/\.design\.md$/) });

    // A reload of the tab picks the watched check up again
    await page.reload();
    await mount();
    await page.locator('[data-part="check-result"]').waitFor();
    expect(await page.locator('[data-part="check-auto"]').innerText()).toBe('Checked again after the page reloaded.');
    // Switched off: the watch is forgotten
    await page.click('[data-action="check-watch"]');
    expect(await page.evaluate(() => sessionStorage.getItem('luci.autoCheck'))).toBeNull();
    await context.close();
  });

  it('re-test S-10: the Blink pill after a design check runs again is the kit badge size too', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    try {
      await page.goto(`${server.origin}/check/`);
      await page.addScriptTag({ content: bundle });
      await page.evaluate(() => { (window as unknown as { LuciCapture: { mountToolbar(o: object): unknown } }).LuciCapture.mountToolbar({ autoCheck: true, onCheckRun: () => {} }); });
      await page.click('button[data-tool="component"]');
      await page.click('#design', { force: true });
      await page.click('[data-output="one"]');
      await page.click('[data-action="add-to-basket"]');
      await page.click('[data-action="check"]');
      await page.click('[data-part="check-basket"] [data-design-use]');
      await page.click('#built', { force: true });
      await page.click('[data-action="check-run"]');
      await page.locator('[data-part="check-result"]').waitFor();
      await page.addStyleTag({ content: '#built { border-radius: var(--radius); }' });
      const pill = page.locator('[data-part="blink-pill"]');
      await pill.waitFor();
      const look = await pill.evaluate(el => {
        const cs = getComputedStyle(el);
        const dot = el.querySelector('.blink-pill-dot')!.getBoundingClientRect();
        return { height: el.getBoundingClientRect().height, padding: cs.padding, font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`, fill: cs.backgroundColor, text: cs.color, dot: `${dot.width}x${dot.height}` };
      });
      expect(look).toEqual({ height: 22, padding: '0px 8px', font: '12px/20px 600', fill: 'rgb(43, 43, 43)', text: 'rgb(245, 239, 234)', dot: '8x8' });
    } finally {
      await context.close();
    }
  });

  it('B-66: announces auto-resolved feedback IDs on live recheck and after full page reload', async () => {
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    page.setDefaultTimeout(10_000);
    const mount = async (resolvedOnCall: string[]) => {
      await page.addScriptTag({ content: bundle });
      await page.evaluate((ids) => {
        const w = window as unknown as { LuciCapture: { mountToolbar(o: object): unknown } };
        w.LuciCapture.mountToolbar({
          autoCheck: true,
          onCheckRun: async (run: { differences: unknown[] }) => {
            if (run.differences.length < 3) return { resolved: ids, updated: [] };
            return { resolved: [], updated: [] };
          }
        });
      }, resolvedOnCall);
    };
    await page.goto(`${server.origin}/check/`);
    await mount(['P1-A1']);
    await page.click('button[data-tool="component"]');
    await page.click('#design', { force: true });
    await page.click('[data-output="one"]');
    await page.click('[data-action="add-to-basket"]');
    await page.click('[data-action="check"]');
    await page.click('[data-part="check-basket"] [data-design-use]');
    await page.click('#built', { force: true });
    await page.click('[data-action="check-run"]');
    await page.locator('[data-part="check-result"]').waitFor();

    // Live CSS edit triggers auto-recheck -> announces P1-A1
    await page.addStyleTag({ content: '#built { border-radius: var(--radius); }' });
    await page.locator('[data-part="check-auto"]', { hasText: 'P1-A1' }).waitFor();
    expect(await page.locator('[data-part="check-auto"]').innerText()).toContain('1 feedback note resolved automatically (P1-A1).');

    // Full page reload with fix already in place -> reload path awaits afterCheck and announces P1-A2
    await page.reload();
    await page.addStyleTag({ content: '#built { border-radius: var(--radius); }' });
    await mount(['P1-A2']);
    await page.locator('[data-part="check-auto"]', { hasText: 'P1-A2' }).waitFor();
    expect(await page.locator('[data-part="check-auto"]').innerText()).toBe('Checked again after the page reloaded. 1 feedback note resolved automatically (P1-A2).');
    await context.close();
  });
});
