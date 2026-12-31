/// <reference lib="dom" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser } from 'playwright';
import { BLINK_TEXT, normalizeFlowAlignment, type BlinkClassificationResult, type RuleMeta, type SpecComponent } from '@luci-dev/format/capture';
import { DesignStore, FigmaStore, SpecStore, initProject, installedAgentHooks, readOnSpecConfig, readUpdatePreferences, readUserRole } from '@luci-dev/brain';
import { SkillRegistry } from '@luci-dev/skills';
import { startBridge } from '../../cli/test/bridge.js';
import { serveApp, type AppServer } from '../../feedback/test/app.js';
import { captureBundle, launch } from '../../capture/test/browser.js';
import { waitForLuciServer } from './helpers.js';
import { clickBlink, waitForResult } from './blinkPanel.js';
import { GALLERY_BOXES, GALLERY_POPOVER, GALLERY_THEMES, badgeProblems, boxProblems, galleryRow, openGalleryPopover, openGalleryTab, openOnSpecGallery, readGallery, setGalleryTheme } from './onSpecGallery.js';
import { CONTRAST_SCRIPT, setOnSpecTheme } from './themeContrast.js';

const temps: string[] = [];
const origHome = process.env['LUCI_HOME'];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

let browser: Browser;
let app: AppServer;
let bundle: string;

beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  [browser, app, bundle] = await Promise.all([launch(), serveApp(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);

afterAll(async () => {
  if (origHome === undefined) delete process.env['LUCI_HOME'];
  else process.env['LUCI_HOME'] = origHome;
  await browser?.close();
  await app?.close();
  for (const dir of temps.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

const SAMPLE_CTA_RULE = [
  '---',
  'name: primary-cta',
  'scope: component',
  'type: button',
  'source: https://example.com',
  'selector: main a.cta',
  'captured: 2026-11-29',
  'method: measured',
  '---',
  '',
  '## Tokens',
  'None.',
  '',
  '## Anatomy',
  '- container — a: padding 24px, background-color #0f62fe, border-radius 99px',
  '',
  '## States',
  'None.',
  '',
  '## Motion',
  'None.',
  ''
].join('\n');

describe('On spec devtool UI (v0.7)', { timeout: 60_000 }, () => {
  it('shows after-edit pill, On spec list, Why this rule, one-time role prompt, Excuse, challenge banner, Update rule, and Spec report copy', async () => {
    const fakeHome = makeTempDir('luci-home-e2e-');
    process.env['LUCI_HOME'] = fakeHome;

    const dir = makeTempDir('luci-onspec-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const ruleFile = 'example-com.component.primary-cta.design.md';
    new DesignStore(dir).save(ruleFile, SAMPLE_CTA_RULE);
    const specStore = new SpecStore(dir);
    specStore.recordRuleCreated(ruleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });
    // Pre-seed 2 prior excuses so the 3rd Excuse in the UI triggers the challenge banner
    specStore.saveVerdicts({
      components: [{
        id: 'main a.cta::/',
        name: 'primary-cta',
        selector: 'main a.cta',
        page: `${app.origin}/`,
        ruleFile: `.luci/design/${ruleFile}`,
        state: 'drift',
        checkedAt: '2026-11-29T12:00:00.000Z',
        widthsChecked: [375, 1440],
        matches: 3,
        differences: [{
          kind: 'style',
          part: 'container',
          property: 'padding',
          expected: '24px',
          actual: '10px 18px',
          comment: 'padding 10px 18px, rule says 24px',
          priority: 'medium'
        }],
        fixRounds: 2,
        needsHuman: true
      }]
    });
    specStore.excuse({ componentId: 'main a.cta::/', reason: 'Prior excuse 1', role: 'Designer' });
    specStore.excuse({ componentId: 'main a.cta::/', reason: 'Prior excuse 2', role: 'Designer' });
    // Put it back in drift (needsHuman) so the user can interact with it
    specStore.saveVerdicts({
      components: [{
        id: 'main a.cta::/',
        name: 'primary-cta',
        selector: 'main a.cta',
        page: `${app.origin}/`,
        ruleFile: `.luci/design/${ruleFile}`,
        state: 'drift',
        checkedAt: '2026-11-29T12:01:00.000Z',
        widthsChecked: [375, 1440],
        matches: 3,
        differences: [{
          kind: 'style',
          part: 'container',
          property: 'padding',
          expected: '24px',
          actual: '10px 18px',
          comment: 'padding 10px 18px, rule says 24px',
          priority: 'medium'
        }],
        fixRounds: 2,
        needsHuman: true
      }],
      replace: true
    });

    const bridge = await startBridge({ projectDir: dir, port: 0 });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: app.origin });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });

    try {
      await waitForLuciServer(bridge.url);
      const page = await ctx.newPage();
      await page.goto(`${app.origin}/`);
      await waitForResult(page);

      // The result pill: inside the viewport beside the toolbar, with solid Charcoal fill
      const pillStyle = await page.locator('[data-part="result-pill"]').evaluate((el) => {
        const cs = getComputedStyle(el);
        const r = el.getBoundingClientRect();
        return {
          position: getComputedStyle(el.parentElement!).position,
          backgroundColor: cs.backgroundColor,
          inViewport: r.top >= 0 && r.bottom <= window.innerHeight && r.width > 0 && r.height > 0
        };
      });
      expect(pillStyle.position).toBe('fixed');
      expect(pillStyle.backgroundColor).not.toBe('rgba(0, 0, 0, 0)');
      expect(pillStyle.inViewport).toBe(true);

      // Hover badge is OFF by default
      await page.hover('main a.cta');
      expect(await page.locator('[data-part="on-spec-hover-badge"]').count()).toBe(0);

      // Drift auto-reveals Annotate-style on-page pin right on the drifted component; clicking opens focused popover
      const pin = page.locator('[data-part="on-spec-pin"]').first();
      await pin.waitFor();
      expect(await pin.getAttribute('data-spec-state')).toBe('drift');
      await pin.click();
      await page.locator('[data-part="on-spec-popover"]').waitFor();
      expect(await page.locator('[data-part="on-spec-highlight"]').count()).toBe(1);
      await page.locator('[data-action="close-popover"]').click();
      await page.locator('[data-part="on-spec-popover"]').waitFor({ state: 'detached' });

      // The toolbar's Blink button opens the On spec overview panel
      await clickBlink(page);
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      expect(await page.locator('[data-part="on-spec-panel"]').innerText()).toContain('Drift');

      // Header buttons stay crisp & single-line (icon-only Re-check + icon-only Copy report with tooltip & accessible name)
      const copyBtn = page.locator('[data-action="copy-spec-report"]');
      const copyBox = await copyBtn.boundingBox();
      expect(copyBox && copyBox.height).toBeLessThan(40);
      expect((await copyBtn.textContent())?.trim()).toBe('');
      expect(await copyBtn.locator('svg').count()).toBe(1);
      expect(await copyBtn.getAttribute('aria-label')).toBe('Copy report');
      // Batch 8 S-8 (Lucas): one tooltip, the kit one; no native title
      expect(await copyBtn.getAttribute('title')).toBeNull();
      expect(await copyBtn.getAttribute('data-tip')).toBe('Copy report');
      expect(await page.locator('[data-action="check-now"]').getAttribute('aria-label')).toBe('Re-check');

      // Re-check shows loading ("checking") then "done" feedback
      await page.locator('[data-action="check-now"]').click();
      await page.locator('[data-action="check-now"][data-check-state="done"]').waitFor();
      expect(await page.locator('[data-part="on-spec-summary"]').innerText()).toContain('Checked just now');

      // Hide pins on page removes every pin cleanly (never leaves orphaned duplicate pins)
      await page.locator('[data-action="toggle-pins"]').click();
      expect(await page.locator('[data-part="on-spec-pin"]').count()).toBe(0);
      expect(await page.locator('[data-part="on-spec-panel"]').count()).toBe(1);
      await page.locator('[data-action="toggle-pins"]').click();
      expect(await page.locator('[data-part="on-spec-pin"]').count()).toBe(1);

      // 1-click "Why this rule?" shows origin, confirming role, and history
      await page.locator('[data-action="why-rule"]').first().click();
      await page.locator('[data-part="why-rule-card"]').waitFor();
      const whyText = await page.locator('[data-part="why-rule-card"]').innerText();
      expect(whyText).toContain('Captured from https://example.com');
      expect(whyText).toContain('Designer');
      expect(whyText).toContain('Prior excuse 1');

      // Excuse requires non-empty reason; triggers one-time role prompt before saving
      await page.locator('[data-action="excuse-open"]').first().click();
      const confirmExcuse = page.locator('[data-action="excuse-confirm"]');
      expect(await confirmExcuse.isDisabled()).toBe(true);
      await page.fill('[data-part="excuse-input"]', 'Compact hero button');
      expect(await confirmExcuse.isDisabled()).toBe(false);
      await confirmExcuse.click();

      // One-time local role prompt appears (roles only)
      await page.locator('[data-part="role-prompt"]').waitFor();
      await page.click('[data-role-choice="Developer"]');
      await page.click('[data-action="role-confirm"]');
      await page.locator('[data-part="role-prompt"]').waitFor({ state: 'detached' });
      expect(readUserRole(fakeHome)).toBe('Developer');

      // Row is now Excused, and 3rd excuse triggers the calm challenge banner
      const excusedRow = page.locator('[data-part="excuse-reason"]', { hasText: 'Compact hero button' });
      await excusedRow.waitFor();
      await page.locator('[data-part="challenge-banner"]').first().waitFor();
      expect(await page.locator('[data-part="challenge-banner"]').first().innerText()).toContain('This rule has been challenged 3 times. Review it?');

      // Clicking "Keep as is (reviewed)" clears the challenge banner
      await page.locator('[data-action="mark-reviewed"]').first().click();
      await page.locator('[data-part="challenge-banner"]').first().waitFor({ state: 'detached' });

      // Copy Spec report copies markdown report to clipboard
      await page.click('[data-action="copy-spec-report"]');
      const copied = await page.evaluate(() => navigator.clipboard.readText());
      expect(copied).toContain('# Spec report');
      expect(copied).toContain('Compact hero button');

      // Close On spec panel and test Dev Settings integration (Your role, blockDone, hoverBadge)
      await page.click('[data-action="close-on-spec"]');
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor();
      await page.selectOption('[data-part="user-role-select"]', 'PM');
      await page.click('[data-action="on-spec-gate-off"]');
      await page.click('[data-action="on-spec-hover-on"]');
      // Wait briefly for bridge PATCH/PUT calls to finish
      await page.waitForTimeout(200);
      expect(readUserRole(fakeHome)).toBe('PM');
      expect(readOnSpecConfig(dir)).toEqual({ blockDone: false, hoverBadge: true });

      // Turning gate back on asks for confirmation naming every hook file before installing hooks
      await page.click('[data-action="on-spec-gate-on"]');
      const confirmGateBox = page.locator('[data-part="on-spec-gate-confirm-box"]');
      await confirmGateBox.waitFor();
      expect(await confirmGateBox.getAttribute('class')).toContain('confirm-card');
      expect(await confirmGateBox.innerText()).toContain('This changes: .claude/settings.json, .cursor/hooks.json.');
      const confirmInset = await page.evaluate(() => {
        const hosts = ['luci-feedback', 'luci-layout', 'luci-toolbar', 'luci-on-spec'];
        let root: ShadowRoot | null = null;
        let box: HTMLElement | null = null;
        for (const tag of hosts) {
          const sr = document.querySelector(tag)?.shadowRoot ?? null;
          const found = sr?.querySelector('[data-part="on-spec-gate-confirm-box"]') as HTMLElement | null;
          if (sr && found) {
            root = sr;
            box = found;
            break;
          }
        }
        const themeEl = root?.querySelector('.luci-theme') as HTMLElement | null;
        const panel = root?.querySelector('[data-part="settings"]') as HTMLElement | null;
        if (!themeEl || !panel || !box) return null;
        const prev = themeEl.getAttribute('data-theme');
        const readFor = (mode: string) => {
          themeEl.setAttribute('data-theme', mode);
          const boxCs = getComputedStyle(box!);
          const panelCs = getComputedStyle(panel!);
          return {
            boxBg: boxCs.backgroundColor,
            panelBg: panelCs.backgroundColor,
            borderStyle: boxCs.borderTopStyle
          };
        };
        const light = readFor('light');
        const dark = readFor('dark');
        if (prev === null) themeEl.removeAttribute('data-theme');
        else themeEl.setAttribute('data-theme', prev);
        return { light, dark };
      });
      expect(confirmInset).not.toBeNull();
      expect(confirmInset!.light.boxBg).not.toBe(confirmInset!.light.panelBg);
      expect(confirmInset!.light.borderStyle).toBe('none');
      expect(confirmInset!.dark.boxBg).not.toBe(confirmInset!.dark.panelBg);
      expect(confirmInset!.dark.borderStyle).toBe('none');
      expect(readOnSpecConfig(dir).blockDone).toBe(false);
      expect(installedAgentHooks(dir)).toEqual([]);

      await page.click('[data-action="on-spec-gate-cancel"]');
      await confirmGateBox.waitFor({ state: 'detached' });
      expect(readOnSpecConfig(dir).blockDone).toBe(false);

      await page.click('[data-action="on-spec-gate-on"]');
      await confirmGateBox.waitFor();
      await page.click('[data-action="on-spec-gate-confirm"]');
      await confirmGateBox.waitFor({ state: 'detached' });
      await page.waitForTimeout(200);
      expect(readOnSpecConfig(dir)).toEqual({ blockDone: true, hoverBadge: true });
      expect(installedAgentHooks(dir)).toEqual(['claude', 'cursor']);
      expect(await page.locator('[data-part="on-spec-gate-claim"]').innerText()).toBe('Enforced in Claude Code, best effort elsewhere.');

      // Claim line shows "Best effort in Cursor." when only Cursor hook is installed
      await page.route('**/spec/settings', async route => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ blockDone: true, hoverBadge: true, hooks: ['cursor'], hookFiles: ['.claude/settings.json', '.cursor/hooks.json'] })
          });
          return;
        }
        await route.continue();
      });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor({ state: 'detached' });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor();
      expect(await page.locator('[data-part="on-spec-gate-claim"]').innerText()).toBe('Best effort in Cursor.');
      await page.unroute('**/spec/settings');

      // When no file can be changed and server returns hookErrors, show them in the card before any click (not "Luci couldn't list...")
      await page.route('**/spec/settings', async route => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              blockDone: false,
              hoverBadge: true,
              hooks: [],
              hookFiles: [],
              hookErrors: ["Couldn't read .claude/settings.json, so Luci didn't change it."]
            })
          });
          return;
        }
        await route.continue();
      });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor({ state: 'detached' });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor();
      await page.locator('[data-part="on-spec-gate-error"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-gate-error"]').first().innerText()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
      expect(await page.locator('[data-part="on-spec-block-done"]').innerText()).not.toContain("Luci couldn't list the files it would change.");
      await page.click('[data-action="on-spec-gate-on"]');
      await confirmGateBox.waitFor();
      expect(await confirmGateBox.innerText()).toContain("Couldn't read .claude/settings.json, so Luci didn't change it.");
      expect(await confirmGateBox.innerText()).not.toContain("Luci couldn't list the files it would change.");
      expect(await page.locator('[data-action="on-spec-gate-confirm"]').count()).toBe(0);
      await page.click('[data-action="on-spec-gate-cancel"]');
      await page.unroute('**/spec/settings');

      // When server sends no hookFiles, confirm card refuses to turn on and shows fallback message
      await page.route('**/spec/settings', async route => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({ blockDone: false, hoverBadge: true })
          });
          return;
        }
        await route.continue();
      });
      // Re-open settings menu so DevSettingsPanel fetches fresh GET /spec/settings without hookFiles
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor({ state: 'detached' });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor();
      await page.click('[data-action="on-spec-gate-on"]');
      await confirmGateBox.waitFor();
      expect(await confirmGateBox.innerText()).toContain("Luci couldn't list the files it would change.");
      expect(await page.locator('[data-action="on-spec-gate-confirm"]').count()).toBe(0);
      await page.click('[data-action="on-spec-gate-cancel"]');
      await page.unroute('**/spec/settings');

      // When all hooks fail on PATCH /spec/settings (and none were added by hand), Dev Settings keeps gate Off and shows "no agent hooks were added"
      await page.route('**/spec/settings', async route => {
        if (route.request().method() === 'GET') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              blockDone: false,
              hoverBadge: true,
              hooks: [],
              hookFiles: ['.claude/settings.json']
            })
          });
          return;
        }
        if (route.request().method() === 'PATCH') {
          await route.fulfill({
            status: 200,
            contentType: 'application/json',
            body: JSON.stringify({
              blockDone: false,
              hoverBadge: true,
              hooks: [],
              hookFiles: [],
              hookErrors: ['On spec gate: no agent hooks were added.', "Couldn't read .claude/settings.json, so Luci didn't change it."]
            })
          });
          return;
        }
        await route.continue();
      });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor({ state: 'detached' });
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="on-spec-settings"]').waitFor();
      await page.click('[data-action="on-spec-gate-on"]');
      await confirmGateBox.waitFor();
      await page.click('[data-action="on-spec-gate-confirm"]');
      await confirmGateBox.waitFor({ state: 'detached' });
      await page.locator('[data-part="on-spec-gate-error"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-block-done"]').innerText()).toContain('no agent hooks were added');
      expect(await page.locator('[data-action="on-spec-gate-on"]').getAttribute('aria-pressed')).toBe('false');
      expect(await page.locator('[data-action="on-spec-gate-off"]').getAttribute('aria-pressed')).toBe('true');
      await page.unroute('**/spec/settings');

      // Close settings and verify optional on-page hover badge now shows on hover
      await page.locator('button.menu-btn').click();
      await page.hover('main a.cta');
      await page.locator('[data-part="on-spec-hover-badge"]').waitFor();
      expect(await page.locator('[data-part="on-spec-hover-badge"]').innerText()).toMatch(/On spec|Drift|Excused|No rule/);
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('shows Update Available banner with release notes, dismisses it, and manages Updates settings in Dev Settings', async () => {
    const fakeHome = makeTempDir('luci-home-updates-e2e-');
    process.env['LUCI_HOME'] = fakeHome;

    const dir = makeTempDir('luci-updates-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const bridge = await startBridge({
      projectDir: dir,
      port: 0,
      toolbarScript: () => bundle,
      entryFile: '/usr/local/lib/node_modules/@luci-dev/cli/dist/bin.js',
      fetchImpl: async (url) => ({
        ok: true,
        status: 200,
        json: async () => url.includes('registry.npmjs.org')
          ? { version: '9.9.0' }
          : { tag_name: 'v9.9.0', body: '- Live On spec checks\n- Built-in update notifications', html_url: 'https://github.com/waidesign/Luci/releases/tag/v9.9.0' }
      })
    });

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();
    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await page.locator('button.menu-btn').waitFor();

      // Update Available banner appears automatically when a newer CLI release exists
      const banner = page.locator('[data-part="update-banner"]');
      await banner.waitFor({ timeout: 10_000 });
      expect(await banner.innerText()).toContain('Luci v9.9.0 is available');

      // Expand "What's new" to see release notes
      await page.click('[data-action="banner-toggle-notes"]');
      const notes = page.locator('[data-part="banner-release-notes"]');
      await notes.waitFor();
      expect(await notes.innerText()).toContain('Live On spec checks');

      // Updates start in the terminal: the banner copies the command, and nothing says "Update now"
      const command = 'npm install -g @luci-dev/cli@latest';
      const applied: string[] = [];
      page.on('request', r => { if (r.url().endsWith('/updates/apply')) applied.push(r.url()); });
      await page.evaluate(() => {
        Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async (t: string) => { (window as unknown as { copied: string }).copied = t; } } });
      });
      const copied = () => page.evaluate(() => { const w = window as unknown as { copied?: string }; const t = w.copied; delete w.copied; return t; });
      expect(await banner.locator('.upd-banner-actions button').first().innerText()).toBe('Copy update command');
      expect(await banner.innerText()).not.toContain('Update now');
      await page.click('[data-action="banner-copy-cmd"]');
      await expect.poll(() => banner.locator('[data-action="banner-copy-cmd"]').innerText()).toBe('Copied command');
      expect(await copied()).toBe(command);

      // Dismiss banner persists dismissedVersion in ~/.luci/profile.json
      await page.click('[data-action="dismiss-update-banner"]');
      await banner.waitFor({ state: 'detached' });
      await page.waitForTimeout(200);
      expect(readUpdatePreferences(fakeHome).dismissedVersion).toBe('9.9.0');

      // Open Dev Settings and toggle Auto-update CLI & Check for updates, then copy the update command
      await page.locator('button.menu-btn').click();
      await page.locator('[data-part="updates-settings"]').waitFor();
      await page.click('[data-action="updates-auto-on"]');
      await page.click('[data-action="updates-check-off"]');
      await page.waitForTimeout(200);
      expect(readUpdatePreferences(fakeHome)).toEqual({
        check: false,
        auto: true,
        dismissedVersion: '9.9.0'
      });

      await page.click('[data-action="updates-check-on"]');
      await page.click('[data-action="check-updates"]');
      const copy = page.locator('[data-part="updates-status"] [data-action="copy-update-cmd"]');
      await copy.waitFor();
      expect(await copy.innerText()).toBe('Copy update command');
      expect(await page.locator('[data-part="updates-status"]').innerText()).not.toContain('Update to v');
      await copy.click();
      await expect.poll(() => copy.innerText()).toBe('Copied command');
      expect(await copied()).toBe(command);
      expect(applied).toEqual([]);
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('supports Remove this rule with confirmation for any rule and Rule added · Undo after Add a rule? (Fix 6)', async () => {
    const fakeHome = makeTempDir('luci-home-fix6-');
    process.env['LUCI_HOME'] = fakeHome;

    const dir = makeTempDir('luci-fix6-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const ruleFile = 'example-com.component.primary-cta.design.md';
    const design = new DesignStore(dir);
    design.save(ruleFile, SAMPLE_CTA_RULE);
    const specStore = new SpecStore(dir);
    specStore.recordRuleCreated(ruleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await waitForResult(page);
      await clickBlink(page);

      // 1. "Remove rule" uses red danger text trigger and nested confirm card with red "Remove" button
      const existingRow = page.locator('[data-part="on-spec-row"]', { hasText: 'Cta' }).first();
      await existingRow.waitFor();
      const removeOpen = existingRow.locator('[data-action="remove-rule-open"]');
      expect(await removeOpen.textContent()).toBe('Remove rule');
      expect(await removeOpen.getAttribute('class')).toContain('btn-danger-text');
      await removeOpen.click();
      const confirmBox = existingRow.locator('[data-part="remove-rule-confirm-box"]');
      await confirmBox.waitFor();
      expect(await confirmBox.getAttribute('class')).toContain('confirm-card');
      expect(await confirmBox.textContent()).toContain('Remove this rule? Luci stops checking Cta against it.');
      const confirmBtn = existingRow.locator('[data-action="remove-rule-confirm"]');
      expect(await confirmBtn.textContent()).toBe('Remove');
      expect(await confirmBtn.getAttribute('class')).toContain('btn-danger');

      // Cancel keeps the rule intact
      await confirmBox.locator('button:has-text("Cancel")').click();
      expect(design.read(ruleFile)).not.toBeNull();
      expect(specStore.readRulesMetaFile().rules[ruleFile]).toBeDefined();

      // Confirm remove deletes the file and its history entry, leaving the component visible as No rule and showing "Rule removed · Undo"
      await existingRow.locator('[data-action="remove-rule-open"]').click();
      await existingRow.locator('[data-action="remove-rule-confirm"]').click();
      await page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]', { hasText: 'Cta' }).first().waitFor();
      expect(design.read(ruleFile)).toBeNull();
      expect(specStore.readRulesMetaFile().rules[ruleFile]).toBeUndefined();

      const removedBanner = page.locator('[data-part="rule-removed-undo"]');
      await removedBanner.waitFor();
      expect(await removedBanner.getAttribute('class')).toContain('status-msg');
      // The pale red bar since Batch 7 (Lucas, 11 Dec); it was the info status before
      expect(await removedBanner.getAttribute('class')).toContain('danger');
      expect(await removedBanner.textContent()).toContain('Rule removed');
      expect(await removedBanner.textContent()).toContain('Undo');

      // Undo restores the removed rule file and its rules-meta entry, returning the row from No rule back to a ruled state
      await removedBanner.locator('[data-action="undo-removed-rule"]').click();
      await removedBanner.waitFor({ state: 'detached' });
      await expect.poll(() => design.read(ruleFile)).not.toBeNull();
      expect(specStore.readRulesMetaFile().rules[ruleFile]).toBeDefined();
      await page.locator('[data-part="on-spec-row"]:not([data-spec-state="no-rule"])', { hasText: 'Cta' }).first().waitFor();

      // Dismiss hides the "Rule removed · Undo" toast without restoring
      await page.locator('[data-part="on-spec-row"]', { hasText: 'Cta' }).first().locator('[data-action="remove-rule-open"]').click();
      await page.locator('[data-part="on-spec-row"]', { hasText: 'Cta' }).first().locator('[data-action="remove-rule-confirm"]').click();
      await removedBanner.waitFor();
      await removedBanner.locator('[data-action="dismiss-removed-undo"]').click();
      await removedBanner.waitFor({ state: 'detached' });
      expect(design.read(ruleFile)).toBeNull();

      // 2. "Add a rule?" shows "Rule added · Undo"; Undo removes the new rule file and its history entry
      // Mutate main a.cta so the watcher detects an unruled component change and shows "Add a rule?"
      await page.evaluate(() => {
        const cta = document.querySelector('main a.cta') as HTMLElement;
        cta.style.padding = '14px 22px';
      });
      const noRuleRow = page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]').first();
      await noRuleRow.waitFor({ timeout: 5000 });
      await noRuleRow.locator('[data-action="add-rule"]').click();

      const undoBanner = page.locator('[data-part="rule-added-undo"]');
      await undoBanner.waitFor();
      expect(await undoBanner.textContent()).toContain('Rule added');
      expect(await undoBanner.textContent()).toContain('Undo');

      const addedFiles = design.list().filter(f => f.scope === 'component');
      expect(addedFiles).toHaveLength(1);
      const addedFileName = addedFiles[0]!.file;
      expect(specStore.readRulesMetaFile().rules[addedFileName]).toBeDefined();

      // Click Undo -> removes the new rule file and its rules-meta history entry
      await undoBanner.locator('[data-action="undo-added-rule"]').click();
      await undoBanner.waitFor({ state: 'detached' });
      await page.waitForTimeout(200);
      expect(design.read(addedFileName)).toBeNull();
      expect(specStore.readRulesMetaFile().rules[addedFileName]).toBeUndefined();
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('meets >= 4.5:1 badge text contrast in every state in both light and dark themes (Fix 10)', async () => {
    const dir = makeTempDir('luci-contrast-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    new DesignStore(dir).save('example-com.component.primary-cta.design.md', SAMPLE_CTA_RULE);

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await waitForResult(page);
      await clickBlink(page);

      const measure = async (themes: string[], labelPrefix = '') => page.evaluate(([list, prefix]) => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const themeEl = root?.querySelector('.luci-theme') as HTMLElement | null;
        const panel = root?.querySelector('[data-part="on-spec-panel"]') as HTMLElement | null;
        if (!root || !themeEl || !panel) return [];

        const parseRgba = (s: string): [number, number, number, number] => {
          const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i.exec(s);
          if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
          const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i.exec(s);
          if (!m) throw new Error(`Unexpected color: ${s}`);
          return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
        };
        const blend = (fg: [number, number, number, number], bg: [number, number, number, number]): [number, number, number, number] => {
          const a = fg[3];
          return [
            fg[0] * a + bg[0] * (1 - a),
            fg[1] * a + bg[1] * (1 - a),
            fg[2] * a + bg[2] * (1 - a),
            1
          ];
        };
        const lum = (c: [number, number, number, number]) => {
          const toLin = (v: number) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; };
          return 0.2126 * toLin(c[0]) + 0.7152 * toLin(c[1]) + 0.0722 * toLin(c[2]);
        };
        const ratio = (fg: [number, number, number, number], bg: [number, number, number, number]) => {
          const l1 = lum(fg);
          const l2 = lum(bg);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        };

        const container = document.createElement('div');
        container.className = 'os-row';
        panel.appendChild(container);

        const cases: { theme: string; kind: string; ratio: number; differsFromRow?: boolean; borderNone?: boolean; isInfo100?: boolean; minRatio?: number }[] = [];
        try {
          for (const theme of list) {
            themeEl.setAttribute('data-theme', theme);
            const rowBg = parseRgba(getComputedStyle(container).backgroundColor);
            const themeLabel = prefix ? `${theme}${prefix}` : theme;

            for (const state of ['on-spec', 'drift', 'no-rule', 'excused']) {
              const badge = document.createElement('span');
              badge.className = 'badge os-badge';
              badge.setAttribute('data-state', state);
              badge.textContent = state;
              container.appendChild(badge);
              const bs = getComputedStyle(badge);
              const bg = blend(parseRgba(bs.backgroundColor), rowBg);
              const fg = parseRgba(bs.color);
              cases.push({ theme: themeLabel, kind: `os-badge[${state}]`, ratio: Number(ratio(fg, bg).toFixed(2)) });

              const pin = document.createElement('button');
              pin.className = 'os-pin';
              pin.setAttribute('data-spec-state', state);
              pin.textContent = '1';
              container.appendChild(pin);
              const ps = getComputedStyle(pin);
              const pbg = blend(parseRgba(ps.backgroundColor), rowBg);
              const pfg = parseRgba(ps.color);
              cases.push({ theme: themeLabel, kind: `os-pin[${state}]`, ratio: Number(ratio(pfg, pbg).toFixed(2)) });
            }

            for (const kind of ['', 'imported', 'local-override', 'needs-match']) {
              const chip = document.createElement('span');
              chip.className = kind === 'local-override' ? 'badge brand fg-chip' : 'badge fg-chip';
              if (kind) chip.setAttribute('data-kind', kind);
              chip.textContent = kind || 'plain';
              container.appendChild(chip);
              const cs = getComputedStyle(chip);
              const cbg = blend(parseRgba(cs.backgroundColor), rowBg);
              const cfg = parseRgba(cs.color);
              cases.push({ theme: themeLabel, kind: `fg-chip[${kind || 'plain'}]`, ratio: Number(ratio(cfg, cbg).toFixed(2)) });
            }

            const dangerBtn = document.createElement('button');
            dangerBtn.className = 'btn-danger btn-sm';
            dangerBtn.textContent = 'Remove';
            container.appendChild(dangerBtn);
            const ds = getComputedStyle(dangerBtn);
            const dbg = blend(parseRgba(ds.backgroundColor), rowBg);
            const dfg = parseRgba(ds.color);
            cases.push({ theme: themeLabel, kind: 'btn-danger', ratio: Number(ratio(dfg, dbg).toFixed(2)) });

            const dangerText = document.createElement('button');
            dangerText.className = 'btn-danger-text btn-sm';
            dangerText.textContent = 'Remove rule';
            container.appendChild(dangerText);
            const dts = getComputedStyle(dangerText);
            const dtfg = parseRgba(dts.color);
            cases.push({ theme: themeLabel, kind: 'btn-danger-text', ratio: Number(ratio(dtfg, rowBg).toFixed(2)) });

            const confirmCard = document.createElement('div');
            confirmCard.className = 'confirm-card';
            const confirmMsg = document.createElement('p');
            confirmMsg.className = 'os-sub';
            confirmMsg.textContent = 'Remove this rule? Luci stops checking CTA against it.';
            confirmCard.appendChild(confirmMsg);
            container.appendChild(confirmCard);
            const ccs = getComputedStyle(confirmCard);
            const ccbg = blend(parseRgba(ccs.backgroundColor), rowBg);
            const ccfg = parseRgba(getComputedStyle(confirmMsg).color);
            const differsFromRow = Math.round(ccbg[0]) !== Math.round(rowBg[0])
              || Math.round(ccbg[1]) !== Math.round(rowBg[1])
              || Math.round(ccbg[2]) !== Math.round(rowBg[2]);
            const borderNone = ccs.borderTopStyle === 'none' && ccs.borderTopWidth === '0px';
            cases.push({ theme: themeLabel, kind: 'confirm-card', ratio: Number(ratio(ccfg, ccbg).toFixed(2)), differsFromRow, borderNone });

            const infoBanner = document.createElement('div');
            infoBanner.className = 'status-msg info os-status-banner';
            const infoLine = document.createElement('div');
            infoLine.className = 'os-on-spec-line';
            const infoSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            infoSvg.setAttribute('class', 'icon');
            const infoDetail = document.createElement('span');
            infoDetail.className = 'status-detail';
            infoDetail.textContent = 'Rule removed ·';
            const undoBtn = document.createElement('button');
            undoBtn.className = 'btn-link btn-sm';
            undoBtn.textContent = 'Undo';
            infoLine.append(infoSvg, infoDetail, undoBtn);
            const closeBtn = document.createElement('button');
            closeBtn.className = 'btn-ghost btn-sm btn-icon';
            const closeSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
            closeSvg.setAttribute('class', 'icon');
            closeBtn.appendChild(closeSvg);
            infoBanner.append(infoLine, closeBtn);
            container.appendChild(infoBanner);

            const ibs = getComputedStyle(infoBanner);
            const ibg = blend(parseRgba(ibs.backgroundColor), rowBg);
            const infoTextFg = parseRgba(getComputedStyle(infoDetail).color);
            const infoIconFg = parseRgba(getComputedStyle(infoSvg).color);
            const undoFg = parseRgba(getComputedStyle(undoBtn).color);
            const closeBtnFg = parseRgba(getComputedStyle(closeBtn).color);
            const closeIconFg = parseRgba(getComputedStyle(closeSvg).color);
            // info-100 (#D9F0F3): solid in light; in dark at 18% over the row, as danger is made (Lucas, 11 Dec)
            const darkTheme = themeLabel === 'dark' || themeLabel === 'system+dark-os';
            const wantFill = darkTheme ? blend([217, 240, 243, 0.18], rowBg) : [217, 240, 243, 1];
            const isInfo100 = [0, 1, 2].every(i => Math.abs(ibg[i]! - wantFill[i]!) <= 1);
            cases.push({ theme: themeLabel, kind: 'info-banner-text', ratio: Number(ratio(infoTextFg, ibg).toFixed(2)), isInfo100 });
            cases.push({ theme: themeLabel, kind: 'info-banner-undo', ratio: Number(ratio(undoFg, ibg).toFixed(2)), isInfo100 });
            cases.push({ theme: themeLabel, kind: 'info-banner-close-text', ratio: Number(ratio(closeBtnFg, ibg).toFixed(2)), isInfo100 });
            cases.push({ theme: themeLabel, kind: 'info-banner-close-icon', ratio: Number(ratio(closeIconFg, ibg).toFixed(2)), minRatio: 3, isInfo100 });
            cases.push({ theme: themeLabel, kind: 'info-banner-icon', ratio: Number(ratio(infoIconFg, ibg).toFixed(2)), minRatio: 3, isInfo100 });
          }
        } finally {
          container.remove();
        }
        return cases;
      }, [themes, labelPrefix] as const);

      const lightDark = await measure(['light', 'dark']);
      await page.emulateMedia({ colorScheme: 'dark' });
      const systemDarkOs = await measure(['system'], '+dark-os');
      await page.emulateMedia({ colorScheme: 'light' });
      const systemLightOs = await measure(['system'], '+light-os');

      const measureHover = async (theme: string, colorScheme: 'light' | 'dark', label: string) => {
        await page.emulateMedia({ colorScheme });
        await page.evaluate(t => {
          const root = document.querySelector('luci-on-spec')?.shadowRoot;
          const themeEl = root?.querySelector('.luci-theme') as HTMLElement | null;
          const panel = root?.querySelector('[data-part="on-spec-panel"]') as HTMLElement | null;
          if (!themeEl || !panel) throw new Error('Missing on-spec panel');
          themeEl.setAttribute('data-theme', t);
          let row = panel.querySelector('[data-part="test-hover-row"]') as HTMLElement | null;
          if (!row) {
            row = document.createElement('div');
            row.className = 'os-row';
            row.setAttribute('data-part', 'test-hover-row');
            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'btn-danger-text btn-sm';
            btn.setAttribute('data-part', 'test-danger-text-hover');
            btn.textContent = 'Remove rule';
            row.appendChild(btn);
            panel.appendChild(row);
          }
        }, theme);
        const btnLoc = page.locator('[data-part="test-danger-text-hover"]');
        await btnLoc.scrollIntoViewIfNeeded();
        await btnLoc.hover();
        await expect.poll(async () => page.evaluate(() => {
          const btn = document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('[data-part="test-danger-text-hover"]') as HTMLElement | null;
          if (!btn) return false;
          const bs = getComputedStyle(btn);
          return bs.textDecorationLine.includes('underline') && bs.textDecorationColor === bs.color;
        })).toBe(true);
        return page.evaluate(lbl => {
          const root = document.querySelector('luci-on-spec')?.shadowRoot;
          const row = root?.querySelector('[data-part="test-hover-row"]') as HTMLElement;
          const btn = root?.querySelector('[data-part="test-danger-text-hover"]') as HTMLElement;
          const parseRgba = (s: string): [number, number, number, number] => {
            const srgb = /color\(\s*srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\s*\)/i.exec(s);
            if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
            const m = /rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i.exec(s);
            if (!m) throw new Error(`Unexpected color: ${s}`);
            return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
          };
          const blend = (fg: [number, number, number, number], bg: [number, number, number, number]): [number, number, number, number] => {
            const a = fg[3];
            return [fg[0] * a + bg[0] * (1 - a), fg[1] * a + bg[1] * (1 - a), fg[2] * a + bg[2] * (1 - a), 1];
          };
          const lum = (c: [number, number, number, number]) => {
            const toLin = (v: number) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; };
            return 0.2126 * toLin(c[0]) + 0.7152 * toLin(c[1]) + 0.0722 * toLin(c[2]);
          };
          const ratio = (fg: [number, number, number, number], bg: [number, number, number, number]) => {
            const l1 = lum(fg);
            const l2 = lum(bg);
            return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
          };
          const rowBg = parseRgba(getComputedStyle(row).backgroundColor);
          const bs = getComputedStyle(btn);
          const bg = blend(parseRgba(bs.backgroundColor), rowBg);
          const fg = parseRgba(bs.color);
          return {
            theme: lbl,
            kind: 'btn-danger-text:hover',
            ratio: Number(ratio(fg, bg).toFixed(2)),
            underlined: bs.textDecorationLine.includes('underline') && bs.textDecorationColor === bs.color
          };
        }, label);
      };

      const hoverResults = [
        await measureHover('light', 'light', 'light'),
        await measureHover('dark', 'light', 'dark'),
        await measureHover('system', 'dark', 'system+dark-os'),
        await measureHover('system', 'light', 'system+light-os')
      ];
      await page.evaluate(() => {
        document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('[data-part="test-hover-row"]')?.remove();
      });

      const results = [...lightDark, ...systemDarkOs, ...systemLightOs];

      expect(results.length).toBeGreaterThan(0);
      expect(systemDarkOs.some(c => c.kind === 'os-badge[no-rule]' && c.ratio >= 4.5)).toBe(true);
      expect(systemDarkOs.some(c => c.kind === 'fg-chip[imported]' && c.ratio >= 4.5)).toBe(true);
      expect(systemDarkOs.some(c => c.kind === 'fg-chip[plain]' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'light' && c.kind === 'btn-danger' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'dark' && c.kind === 'btn-danger' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'system+dark-os' && c.kind === 'btn-danger' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'light' && c.kind === 'btn-danger-text' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'dark' && c.kind === 'btn-danger-text' && c.ratio >= 4.5)).toBe(true);
      expect(results.some(c => c.theme === 'system+dark-os' && c.kind === 'btn-danger-text' && c.ratio >= 4.5)).toBe(true);
      expect(hoverResults.map(h => h.theme)).toEqual(['light', 'dark', 'system+dark-os', 'system+light-os']);
      for (const hr of hoverResults) {
        expect(hr.ratio, `${hr.theme} ${hr.kind}`).toBeGreaterThanOrEqual(4.5);
        expect(hr.underlined, `${hr.theme} ${hr.kind} underline`).toBe(true);
      }
      expect(results.some(c => c.theme === 'light' && c.kind === 'confirm-card' && c.ratio >= 4.5 && c.differsFromRow && c.borderNone)).toBe(true);
      expect(results.some(c => c.theme === 'dark' && c.kind === 'confirm-card' && c.ratio >= 4.5 && c.differsFromRow && c.borderNone)).toBe(true);
      expect(results.some(c => c.theme === 'system+dark-os' && c.kind === 'confirm-card' && c.ratio >= 4.5 && c.differsFromRow && c.borderNone)).toBe(true);
      for (const themeLabel of ['light', 'dark', 'system+dark-os', 'system+light-os']) {
        expect(results.some(c => c.theme === themeLabel && c.kind === 'info-banner-text' && c.isInfo100 && c.ratio >= 4.5), `${themeLabel} info-banner-text`).toBe(true);
        expect(results.some(c => c.theme === themeLabel && c.kind === 'info-banner-undo' && c.isInfo100 && c.ratio >= 4.5), `${themeLabel} info-banner-undo`).toBe(true);
        expect(results.some(c => c.theme === themeLabel && c.kind === 'info-banner-close-text' && c.isInfo100 && c.ratio >= 4.5), `${themeLabel} info-banner-close-text`).toBe(true);
        expect(results.some(c => c.theme === themeLabel && c.kind === 'info-banner-close-icon' && c.isInfo100 && c.ratio >= 3), `${themeLabel} info-banner-close-icon`).toBe(true);
        expect(results.some(c => c.theme === themeLabel && c.kind === 'info-banner-icon' && c.isInfo100 && c.ratio >= 3), `${themeLabel} info-banner-icon`).toBe(true);
      }
      for (const c of results) {
        expect(c.ratio, `${c.theme} ${c.kind}`).toBeGreaterThanOrEqual(c.minRatio ?? 4.5);
      }
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('shows Not checked and width-not-loaded note instead of No rule or Add a rule? when hidden frame cannot find element (Re-review 4)', async () => {
    const dir = makeTempDir('luci-width-missing-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const ruleFile = 'example-com.component.dynamic-card.design.md';
    new DesignStore(dir).save(ruleFile, SAMPLE_CTA_RULE.replace('name: primary-cta', 'name: dynamic-card').replace('selector: main a.cta', 'selector: "#client-only"'));
    const specStore = new SpecStore(dir);
    specStore.recordRuleCreated(ruleFile, { origin: 'capture', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      // Wait for initial mount, then inject #client-only on parent page only (hidden width frames won't have it)
      await page.locator('main a.cta').waitFor();
      await page.evaluate(() => {
        const el = document.createElement('a');
        el.id = 'client-only';
        el.className = 'cta';
        el.textContent = 'Client Only CTA';
        document.querySelector('main')?.appendChild(el);
      });

      await waitForResult(page);
      await clickBlink(page);

      const row = page.locator('[data-part="on-spec-row"]', { hasText: 'dynamic-card' }).first();
      await row.waitFor();
      const rowText = await row.textContent();
      expect(rowText).toContain('Not checked');
      expect(rowText).toContain("Not checked at 375px: Luci couldn't load this width.");
      expect(rowText).toContain("Not checked at 1440px: Luci couldn't load this width.");
      expect(rowText).not.toContain('No rule');
      expect(rowText).not.toContain('Add a rule?');
      expect(await row.locator('[data-action="add-rule"]').count()).toBe(0);

      const saved = specStore.readState().components.find(c => c.selector === '#client-only');
      expect(saved?.widthsChecked).toEqual([]);
      expect(saved?.reason).toBe('width-not-checked');
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('Item 7: keeps row name visible with multiple badges and never scrolls popover sideways', async () => {
    const dir = makeTempDir('luci-row-wrap-e2e-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const figmaStore = new FigmaStore(dir);
    figmaStore.importFrame({
      figma: { fileKey: 'SampleFileKey12345678901', frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Hero', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:10', parentId: '10:1', name: 'Primary CTA', type: 'FRAME', size: { width: 320, height: 48, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'HORIZONTAL', padding: [12, 20, 12, 20] } },
        { id: '10:11', parentId: '10:10', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const q = figmaStore.readQuestions().questions.find(x => x.kind === 'layer-match');
    expect(q).toBeDefined();
    figmaStore.answerQuestion({ questionId: q!.id, optionId: 'point', selector: 'main a.cta', component: 'PrimaryCta', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const assignedRule = Object.values(figmaStore.readLayers().layers)[0]!.match!.rule;
    figmaStore.applyLocalOverride({
      ruleFile: assignedRule,
      part: 'container',
      property: 'padding',
      localValue: '12px 20px',
      reason: 'Keep tighter CTA padding locally',
      role: 'Designer',
      at: '2026-12-01T10:06:00.000Z'
    });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await waitForResult(page);
      await clickBlink(page);
      if (await page.locator('[data-tab="on-spec"]').count() > 0) {
        await page.locator('[data-tab="on-spec"]').click();
      }
      await page.locator('[data-action="check-now"]').click();

      const row = page.locator('[data-part="on-spec-row"]').first();
      await row.waitFor();
      await expect.poll(async () => row.locator('.fg-chip').count()).toBeGreaterThanOrEqual(2);

      // In panel list: row name stays completely visible (never crushed to 0 width or clipped) with Imported from Figma + Local override + state badge
      const panelMetrics = await row.evaluate(el => {
        const name = el.querySelector('.os-comp-name') as HTMLElement | null;
        const rect = name?.getBoundingClientRect();
        return {
          text: name?.textContent ?? '',
          width: rect?.width ?? 0,
          height: rect?.height ?? 0,
          scrollWidth: name?.scrollWidth ?? 0,
          clientWidth: name?.clientWidth ?? 0
        };
      });
      expect(panelMetrics.text.length).toBeGreaterThan(0);
      expect(panelMetrics.width).toBeGreaterThan(15);
      expect(panelMetrics.height).toBeGreaterThan(0);
      expect(panelMetrics.scrollWidth).toBeLessThanOrEqual(panelMetrics.clientWidth + 1);

      // Open on-page pin popover -> name visible AND popover never scrolls sideways.
      // The panel closes first: at the 11 Dec type scale it can cover the pin (Lucas, 11 Dec; panel size is S-13).
      await page.click('[data-action="close-on-spec"]');
      await page.locator('[data-part="on-spec-panel"]').waitFor({ state: 'detached' });
      await page.locator('[data-part="on-spec-pin"]').first().click();
      const popover = page.locator('[data-part="on-spec-popover"]');
      await popover.waitFor();
      const popMetrics = await popover.evaluate(el => {
        const name = el.querySelector('.os-comp-name') as HTMLElement | null;
        const rect = name?.getBoundingClientRect();
        return {
          scrollWidth: el.scrollWidth,
          clientWidth: el.clientWidth,
          nameWidth: rect?.width ?? 0,
          nameHeight: rect?.height ?? 0,
          nameScrollWidth: name?.scrollWidth ?? 0,
          nameClientWidth: name?.clientWidth ?? 0
        };
      });
      expect(popMetrics.nameWidth).toBeGreaterThan(15);
      expect(popMetrics.nameHeight).toBeGreaterThan(0);
      expect(popMetrics.nameScrollWidth).toBeLessThanOrEqual(popMetrics.nameClientWidth + 1);
      expect(popMetrics.scrollWidth).toBeLessThanOrEqual(popMetrics.clientWidth);
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('scopes Rule removed · Undo strictly to the removed rule row/popover and hides Undo when restore markdown is empty', async () => {
    const dir = makeTempDir('luci-remove-undo-scope-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const ctaRuleFile = 'example-com.component.primary-cta.design.md';
    const headingRuleFile = 'example-com.component.hero-heading.design.md';
    const HEADING_RULE = SAMPLE_CTA_RULE
      .replace('name: primary-cta', 'name: hero-heading')
      .replace('type: button', 'type: heading')
      .replace('selector: main a.cta', 'selector: main h1')
      .replace('- container — a: padding 24px, background-color #0f62fe, border-radius 99px', '- container — h1: font-size 32px');
    const design = new DesignStore(dir);
    design.save(ctaRuleFile, SAMPLE_CTA_RULE);
    design.save(headingRuleFile, HEADING_RULE);
    const specStore = new SpecStore(dir);
    specStore.recordRuleCreated(ctaRuleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });
    specStore.recordRuleCreated(headingRuleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await waitForResult(page);
      await clickBlink(page);

      const ctaRow = page.locator('[data-part="on-spec-row"]', { hasText: 'Cta' }).first();
      const headingRow = page.locator('[data-part="on-spec-row"]').filter({ hasNotText: 'Cta' }).first();
      await ctaRow.waitFor();
      await headingRow.waitFor();
      const ctaCompId = await ctaRow.getAttribute('data-component-id');
      const headingCompId = await headingRow.getAttribute('data-component-id');
      expect(ctaCompId).toBeTruthy();
      expect(headingCompId).toBeTruthy();

      // Remove Cta rule -> Undo banner appears only inside Cta row & Cta popover, never in heading row or heading popover
      await ctaRow.locator('[data-action="remove-rule-open"]').click();
      await ctaRow.locator('[data-action="remove-rule-confirm"]').click();
      await ctaRow.locator('[data-part="rule-removed-undo"]').waitFor();
      expect(await ctaRow.locator('[data-part="rule-removed-undo"]').count()).toBe(1);
      expect(await headingRow.locator('[data-part="rule-removed-undo"]').count()).toBe(0);

      await page.locator(`[data-part="on-spec-pin"][data-component-id="${headingCompId}"]`).click();
      const headingPop = page.locator('[data-part="on-spec-popover"]');
      await headingPop.waitFor();
      expect(await headingPop.getAttribute('data-component-id')).toBe(headingCompId);
      expect(await headingPop.locator('[data-part="rule-removed-undo"]').count()).toBe(0);
      await headingPop.locator('[data-action="close-popover"]').click();
      await headingPop.waitFor({ state: 'detached' });

      await page.locator(`[data-part="on-spec-pin"][data-component-id="${ctaCompId}"]`).click();
      const ctaPop = page.locator('[data-part="on-spec-popover"]');
      await ctaPop.waitFor();
      expect(await ctaPop.getAttribute('data-component-id')).toBe(ctaCompId);
      expect(await ctaPop.locator('[data-part="rule-removed-undo"]').count()).toBe(1);
      await ctaPop.locator('[data-action="close-popover"]').click();
      await ctaPop.waitFor({ state: 'detached' });

      // Reopen panel and intercept DELETE response with empty undo markdown -> no Undo banner is shown
      await page.route('**/design/*', async route => {
        if (route.request().method() === 'DELETE') {
          const res = await route.fetch();
          const body = await res.json() as { removed: boolean; file: string };
          await route.fulfill({
            status: res.status(),
            contentType: 'application/json',
            body: JSON.stringify({ removed: body.removed, file: body.file, undo: { fileName: body.file, markdown: '' } })
          });
          return;
        }
        await route.fulfill({ response: await route.fetch() });
      });

      await clickBlink(page);
      const reopenedHeadingRow = page.locator(`[data-part="on-spec-row"][data-component-id="${headingCompId}"]`);
      await reopenedHeadingRow.locator('[data-action="remove-rule-open"]').click();
      await reopenedHeadingRow.locator('[data-action="remove-rule-confirm"]').click();
      await page.locator(`[data-part="on-spec-row"][data-component-id="${headingCompId}"][data-spec-state="no-rule"]`).waitFor();
      expect(await reopenedHeadingRow.locator('[data-part="rule-removed-undo"]').count()).toBe(0);
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('keeps Rule removed · Undo banner open past 10 seconds until dismissed or next panel action', async () => {
    const dir = makeTempDir('luci-remove-undo-persist-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const ctaRuleFile = 'example-com.component.primary-cta.design.md';
    new DesignStore(dir).save(ctaRuleFile, SAMPLE_CTA_RULE);
    new SpecStore(dir).recordRuleCreated(ctaRuleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.clock.install();
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await page.clock.runFor(500);
      await waitForResult(page);
      await clickBlink(page);

      const row = page.locator('[data-part="on-spec-row"]').first();
      await row.waitFor();
      await row.locator('[data-action="remove-rule-open"]').click();
      await row.locator('[data-action="remove-rule-confirm"]').click();
      const undoBanner = page.locator('[data-part="rule-removed-undo"]');
      await undoBanner.waitFor();

      // Advance past 10 seconds -> banner must remain visible
      await page.clock.runFor(15_000);
      expect(await undoBanner.count()).toBe(1);

      // Taking the next action in the panel dismisses the banner
      await page.locator('[data-action="check-now"]').click();
      await page.clock.runFor(400);
      await undoBanner.waitFor({ state: 'detached' });
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });

  it('shows focus rings only for keyboard focus (:focus-visible), not after mouse clicks on Remove rule and On spec tab', async () => {
    const dir = makeTempDir('luci-focus-visible-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const figmaStore = new FigmaStore(dir);
    figmaStore.importFrame({
      figma: { fileKey: 'SampleFileKey12345678901', frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Hero', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:10', parentId: '10:1', name: 'Primary CTA', type: 'FRAME', size: { width: 320, height: 48, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'HORIZONTAL', padding: [12, 20, 12, 20] } },
        { id: '10:11', parentId: '10:10', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const q = figmaStore.readQuestions().questions.find(x => x.kind === 'layer-match');
    expect(q).toBeDefined();
    figmaStore.answerQuestion({ questionId: q!.id, optionId: 'point', selector: 'main a.cta', component: 'PrimaryCta', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();

    try {
      await waitForLuciServer(bridge.url);
      await page.goto(`${app.origin}/`, { waitUntil: 'load' });
      await waitForResult(page);
      await clickBlink(page);

      const onSpecTab = page.locator('[data-tab="on-spec"]');
      const figmaTab = page.locator('[data-tab="figma"]');
      await onSpecTab.waitFor();
      await figmaTab.click();
      await onSpecTab.click();

      const tabMouse = await onSpecTab.evaluate(el => {
        const s = getComputedStyle(el);
        return { focus: el.matches(':focus'), focusVisible: el.matches(':focus-visible'), outlineStyle: s.outlineStyle };
      });
      expect(tabMouse.focus).toBe(true);
      expect(tabMouse.focusVisible).toBe(false);
      expect(tabMouse.outlineStyle).toBe('none');

      const removeBtn = page.locator('[data-action="remove-rule-open"]').first();
      await removeBtn.waitFor();
      await removeBtn.click();

      const removeMouse = await removeBtn.evaluate(el => {
        const s = getComputedStyle(el);
        return { focus: el.matches(':focus'), focusVisible: el.matches(':focus-visible'), outlineStyle: s.outlineStyle };
      });
      expect(removeMouse.focus).toBe(true);
      expect(removeMouse.focusVisible).toBe(false);
      expect(removeMouse.outlineStyle).toBe('none');

      // Keyboard Tab restores :focus-visible using BRAND.md's focus ring (2px solid, 2px offset)
      await onSpecTab.focus();
      await page.keyboard.press('Tab');
      await expect.poll(async () => page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const active = root?.activeElement as HTMLElement | null;
        if (!active) return false;
        const s = getComputedStyle(active);
        return active.matches(':focus-visible') && s.outlineStyle === 'solid' && s.outlineWidth === '2px' && s.outlineOffset === '2px';
      })).toBe(true);

      const lightColor = await page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const themeEl = root?.querySelector('.luci-theme') as HTMLElement;
        themeEl.setAttribute('data-theme', 'light');
        const active = root?.activeElement as HTMLElement;
        return getComputedStyle(active).outlineColor;
      });
      expect(lightColor).toBe('rgb(43, 43, 43)');

      const darkColor = await page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const themeEl = root?.querySelector('.luci-theme') as HTMLElement;
        themeEl.setAttribute('data-theme', 'dark');
        const active = root?.activeElement as HTMLElement;
        return getComputedStyle(active).outlineColor;
      });
      expect(darkColor).toBe('rgb(245, 239, 234)');
    } finally {
      await ctx.close();
      await bridge.close();
    }
  });
});

describe('Hand re-test fixes (9 Dec)', { timeout: 120_000 }, () => {
  /** A project with the Cta rule (On spec), its panel open on the On spec list. */
  const openCtaProject = async (prefix: string, seed?: (spec: SpecStore, ruleFile: string) => void, ruleFile = 'example-com.component.primary-cta.design.md') => {
    process.env['LUCI_HOME'] = makeTempDir(`${prefix}home-`);
    const dir = makeTempDir(prefix);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    const design = new DesignStore(dir);
    design.save(ruleFile, SAMPLE_CTA_RULE);
    const spec = new SpecStore(dir);
    spec.recordRuleCreated(ruleFile, { origin: 'capture', originDetail: 'https://example.com', role: 'Designer' });
    seed?.(spec, ruleFile);
    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript({ content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
    const page = await ctx.newPage();
    await waitForLuciServer(bridge.url);
    await page.goto(`${app.origin}/`, { waitUntil: 'load' });
    await waitForResult(page);
    await clickBlink(page);
    await page.evaluate(CONTRAST_SCRIPT);
    const first = page.locator('[data-part="on-spec-row"]', { hasText: 'Cta' }).first();
    await first.waitFor();
    const compId = (await first.getAttribute('data-component-id'))!;
    const rowSel = `[data-part="on-spec-row"][data-component-id="${compId}"]`;
    return {
      page,
      design,
      compId,
      rowSel,
      row: page.locator(rowSel),
      componentRules: () => design.list().filter(f => f.scope === 'component').map(f => f.file),
      close: async () => { await ctx.close(); await bridge.close(); }
    };
  };

  /** Everything the checks below read from one card (a list row or the pin popover), as a person sees it. */
  const readCard = (page: import('playwright').Page, sel: string) => page.evaluate((s) => {
    const lc = (window as unknown as { __lc: { contrast: (el: Element) => number } }).__lc;
    const root = document.querySelector('luci-on-spec')!.shadowRoot!;
    const scope = root.querySelector(s) as HTMLElement | null;
    if (!scope) return null;
    const probe = (parent: Element, prop: 'color' | 'background', token: string) => {
      const p = document.createElement('span');
      p.style.setProperty(prop, `var(--luci-color-${token})`);
      parent.appendChild(p);
      const cs = getComputedStyle(p);
      const v = prop === 'color' ? cs.color : cs.backgroundColor;
      p.remove();
      return v;
    };
    const box = (el: Element) => {
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      return {
        left: r.left + parseFloat(cs.paddingLeft) + parseFloat(cs.borderLeftWidth),
        right: r.right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth)
      };
    };
    const visible = (el: Element) => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
    const follows = (a: Element, b: Element) => Boolean(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);
    const card = box(scope);

    const reason = scope.querySelector('[data-part="no-rule-reason"]');
    const addBtns = Array.from(scope.querySelectorAll('[data-action="add-rule"]'));
    const addBtn = addBtns[0] ?? null;
    const group = addBtn?.closest('.os-group-actions') ?? null;
    const hrs = Array.from(scope.querySelectorAll('hr.os-group-divider'));
    const hr = hrs[0] ?? null;
    const actionDivider = group?.previousElementSibling?.matches('hr.os-group-divider')
      ? group.previousElementSibling
      : null;
    const othersBottom = Math.max(0, ...Array.from(scope.querySelectorAll('*'))
      .filter(el => visible(el) && !hrs.includes(el) && !(group && (el === group || group.contains(el))))
      .map(el => el.getBoundingClientRect().bottom));

    const added = scope.querySelector('[data-part="rule-added-undo"]');
    const header = scope.querySelector('.os-row-top');
    const ruleAction = scope.querySelector('[data-action="why-rule"], [data-action="remove-rule-open"]');
    const removed = scope.querySelector('[data-part="rule-removed-undo"]');

    return {
      contentLeft: card.left,
      contentRight: card.right,
      reasonShown: Boolean(reason && visible(reason)),
      addRuleCount: addBtns.length,
      addRule: addBtn ? {
        right: addBtn.getBoundingClientRect().right,
        bottom: addBtn.getBoundingClientRect().bottom,
        ratio: lc.contrast(addBtn),
        underDivider: Boolean(group && actionDivider && reason && follows(reason, actionDivider))
      } : null,
      dividerCount: scope.querySelectorAll('hr.os-group-divider').length,
      dividerColor: hr ? getComputedStyle(hr).borderTopColor : null,
      strokeSubtle: probe(scope, 'color', 'stroke-subtle'),
      othersBottom,
      removeRuleCount: scope.querySelectorAll('[data-action="remove-rule-open"]').length,
      addedCount: scope.querySelectorAll('[data-part="rule-added-undo"]').length,
      added: added ? (() => {
        const label = added.querySelector('strong')!;
        const undo = added.querySelector('[data-action="undo-added-rule"]')!;
        const b = box(added);
        return {
          text: (added.textContent ?? '').trim(),
          label: (label.textContent ?? '').trim(),
          labelLeft: label.getBoundingClientRect().left,
          undoText: (undo.textContent ?? '').trim(),
          undoRight: undo.getBoundingClientRect().right,
          contentLeft: b.left,
          contentRight: b.right,
          fill: getComputedStyle(added).backgroundColor,
          sunken: probe(added.parentElement!, 'background', 'surface-sunken'),
          afterHeader: Boolean(header && follows(header, added)),
          beforeRuleActions: Boolean(ruleAction && follows(added, ruleAction)),
          top: added.getBoundingClientRect().top,
          bottom: added.getBoundingClientRect().bottom,
          headerBottom: header ? header.getBoundingClientRect().bottom : 0,
          ruleActionTop: ruleAction ? ruleAction.getBoundingClientRect().top : 0,
          labelRatio: lc.contrast(label),
          undoRatio: lc.contrast(undo)
        };
      })() : null,
      removedCount: scope.querySelectorAll('[data-part="rule-removed-undo"]').length,
      removed: removed ? (() => {
        const label = removed.querySelector('strong')!;
        const icon = removed.querySelector('svg')!;
        const b = box(removed);
        return {
          cls: removed.getAttribute('class') ?? '',
          text: (removed.textContent ?? '').trim(),
          label: (label.textContent ?? '').trim(),
          labelRight: label.getBoundingClientRect().right,
          labelColor: getComputedStyle(label).color,
          ink: probe(removed, 'color', 'ink'),
          danger: probe(removed, 'color', 'danger'),
          fill: getComputedStyle(removed).backgroundColor,
          dangerBg: probe(removed.parentElement!, 'background', 'danger-bg'),
          iconColor: getComputedStyle(icon).color,
          iconLeft: icon.getBoundingClientRect().left,
          iconRatio: lc.contrast(icon),
          contentLeft: b.left,
          contentRight: b.right,
          buttons: Array.from(removed.querySelectorAll('button')).map(btn => ({
            action: btn.getAttribute('data-action') ?? '',
            text: (btn.textContent ?? '').trim(),
            left: btn.getBoundingClientRect().left,
            right: btn.getBoundingClientRect().right,
            color: getComputedStyle(btn).color,
            ratio: lc.contrast(btn)
          }))
        };
      })() : null
    };
  }, sel);

  type Card = NonNullable<Awaited<ReturnType<typeof readCard>>>;

  /** A No rule card: the badges, a divider, the reason, a divider, then its one button at the card's bottom-right. */
  const noRuleCardProblems = (where: string, c: Card) => {
    const out: string[] = [];
    if (!c.reasonShown) out.push(`${where}: the reason text is missing`);
    if (c.addRuleCount !== 1 || !c.addRule) { out.push(`${where}: ${c.addRuleCount} Add a rule? buttons (expected 1)`); return out; }
    if (!c.addRule.underDivider) out.push(`${where}: Add a rule? is not in a row of its own under a divider after the reason`);
    if (c.dividerCount !== 2) out.push(`${where}: ${c.dividerCount} dividers (expected 2)`);
    if (c.dividerColor !== c.strokeSubtle) out.push(`${where}: divider ${c.dividerColor}, expected stroke-subtle ${c.strokeSubtle}`);
    if (Math.abs(c.addRule.right - c.contentRight) > 1) out.push(`${where}: Add a rule? right edge ${c.addRule.right}, card content right edge ${c.contentRight}`);
    if (c.addRule.bottom < c.othersBottom - 1) out.push(`${where}: something sits below Add a rule? (bottom ${c.addRule.bottom}, lowest other ${c.othersBottom})`);
    if (c.addRule.ratio < 4.5) out.push(`${where}: Add a rule? ${c.addRule.ratio}:1 (needs 4.5:1)`);
    return out;
  };

  /** The card right after a rule was added: its ruled look and the Rule added bar inside it. */
  const addedCardProblems = (where: string, c: Card) => {
    const out: string[] = [];
    if (c.addRuleCount !== 0) out.push(`${where}: Add a rule? still shows`);
    if (c.removeRuleCount !== 1) out.push(`${where}: ${c.removeRuleCount} Remove rule buttons (expected 1)`);
    if (c.addedCount !== 1 || !c.added) { out.push(`${where}: ${c.addedCount} Rule added bars inside the card (expected 1)`); return out; }
    const a = c.added;
    if (a.label !== 'Rule added') out.push(`${where}: label "${a.label}"`);
    if (a.undoText !== 'Undo') out.push(`${where}: Undo reads "${a.undoText}"`);
    if (a.text.includes('·')) out.push(`${where}: the bar still has a dot: "${a.text}"`);
    if (Math.abs(a.labelLeft - a.contentLeft) > 1) out.push(`${where}: Rule added starts at ${a.labelLeft}, the bar's content starts at ${a.contentLeft}`);
    if (Math.abs(a.undoRight - a.contentRight) > 1) out.push(`${where}: Undo ends at ${a.undoRight}, the bar's content ends at ${a.contentRight}`);
    if (a.fill !== a.sunken) out.push(`${where}: bar fill ${a.fill}, expected surface-sunken ${a.sunken}`);
    if (!a.afterHeader || !a.beforeRuleActions) out.push(`${where}: the bar is not between the card's content and its rule actions (after header ${a.afterHeader}, before rule actions ${a.beforeRuleActions})`);
    if (a.top < a.headerBottom - 0.5 || a.bottom > a.ruleActionTop + 0.5) out.push(`${where}: the bar (${a.top} to ${a.bottom}) overlaps the header (ends ${a.headerBottom}) or the rule actions (start ${a.ruleActionTop})`);
    if (a.labelRatio < 4.5) out.push(`${where}: Rule added ${a.labelRatio}:1 (needs 4.5:1)`);
    if (a.undoRatio < 4.5) out.push(`${where}: Undo ${a.undoRatio}:1 (needs 4.5:1)`);
    return out;
  };

  /** The card right after Remove rule: the reason stays, the divider under the badges stays, its own Add a rule? and the divider above it are gone, and the pale red bar. */
  const removedCardProblems = (where: string, c: Card) => {
    const out: string[] = [];
    if (!c.reasonShown) out.push(`${where}: the reason text is missing`);
    if (c.addRuleCount !== 0) out.push(`${where}: the card still shows its own Add a rule?`);
    if (c.dividerCount !== 1) out.push(`${where}: ${c.dividerCount} dividers (expected 1)`);
    if (c.removedCount !== 1 || !c.removed) { out.push(`${where}: ${c.removedCount} Rule removed bars (expected 1)`); return out; }
    const r = c.removed;
    if (!/\bstatus-msg\b/.test(r.cls) || !/\bdanger\b/.test(r.cls)) out.push(`${where}: classes "${r.cls}" (expected status-msg danger)`);
    if (r.fill !== r.dangerBg) out.push(`${where}: fill ${r.fill}, expected danger-bg ${r.dangerBg}`);
    if (r.iconColor !== r.danger) out.push(`${where}: icon ${r.iconColor}, expected danger ${r.danger}`);
    if (r.iconRatio < 3) out.push(`${where}: icon ${r.iconRatio}:1 (needs 3:1)`);
    if (r.label !== 'Rule removed') out.push(`${where}: label "${r.label}"`);
    if (r.labelColor !== r.ink) out.push(`${where}: Rule removed ${r.labelColor}, expected ink ${r.ink}`);
    if (r.text.includes('·')) out.push(`${where}: the bar still has a dot: "${r.text}"`);
    if (Math.abs(r.iconLeft - r.contentLeft) > 1) out.push(`${where}: the icon starts at ${r.iconLeft}, the bar's content starts at ${r.contentLeft}`);
    const order = r.buttons.map(b => b.action).join(', ');
    if (order !== 'add-new-rule, undo-removed-rule, dismiss-removed-undo') { out.push(`${where}: buttons in order ${order}`); return out; }
    const [addNew, undo, dismiss] = r.buttons as [typeof r.buttons[0], typeof r.buttons[0], typeof r.buttons[0]];
    if (addNew.text !== 'Add a new rule') out.push(`${where}: "${addNew.text}" (expected Add a new rule)`);
    if (undo.text !== 'Undo') out.push(`${where}: "${undo.text}" (expected Undo)`);
    if (!(r.labelRight <= addNew.left && addNew.right <= undo.left && undo.right <= dismiss.left)) {
      out.push(`${where}: not Rule removed, then Add a new rule, Undo and close from left to right (${r.labelRight} | ${addNew.left}-${addNew.right} | ${undo.left}-${undo.right} | ${dismiss.left})`);
    }
    if (Math.abs(dismiss.right - r.contentRight) > 1) out.push(`${where}: the close button ends at ${dismiss.right}, the bar's content ends at ${r.contentRight}`);
    if (addNew.color !== r.ink) out.push(`${where}: Add a new rule ${addNew.color}, expected ink ${r.ink}`);
    if (undo.color !== r.danger) out.push(`${where}: Undo ${undo.color}, expected danger ${r.danger}`);
    if (addNew.ratio < 4.5) out.push(`${where}: Add a new rule ${addNew.ratio}:1 (needs 4.5:1)`);
    if (undo.ratio < 4.5) out.push(`${where}: Undo ${undo.ratio}:1 (needs 4.5:1)`);
    return out;
  };

  /** Open the pin popover of `compId` (the panel closes), read it, then close it and open the panel again. */
  const readPopover = async (page: import('playwright').Page, compId: string, theme: 'light' | 'dark') => {
    await page.locator(`[data-part="on-spec-pin"][data-component-id="${compId}"]`).click();
    const pop = page.locator('[data-part="on-spec-popover"]');
    await pop.waitFor();
    await setOnSpecTheme(page, theme);
    const card = await readCard(page, '[data-part="on-spec-popover"]');
    await pop.locator('[data-action="close-popover"]').click();
    await pop.waitFor({ state: 'detached' });
    await clickBlink(page);
    await page.locator('[data-part="on-spec-panel"]').waitFor();
    await setOnSpecTheme(page, theme);
    return card!;
  };

  const removeRule = async (p: Awaited<ReturnType<typeof openCtaProject>>) => {
    await p.row.locator('[data-action="remove-rule-open"]').click();
    await p.row.locator('[data-action="remove-rule-confirm"]').click();
    await p.page.locator(`${p.rowSel}[data-spec-state="no-rule"]`).waitFor();
    await p.row.locator('[data-part="rule-removed-undo"]').waitFor();
  };

  it('re-test U-5: Add a rule? sits at the card\'s bottom-right below a divider, in the list card and the pin popover, light and dark', async () => {
    const p = await openCtaProject('luci-retest-u5-');
    try {
      await removeRule(p);
      await p.row.locator('[data-action="dismiss-removed-undo"]').click();
      await p.row.locator('[data-action="add-rule"]').waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(p.page, theme);
        failing.push(...noRuleCardProblems(`${theme} list card`, (await readCard(p.page, p.rowSel))!));
        failing.push(...noRuleCardProblems(`${theme} pin popover`, await readPopover(p.page, p.compId, theme)));
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  it('re-test U-5 B-6: after Add a rule? the card shows Remove rule and the Rule added bar inside it, Rule added on the left and Undo at its right edge, no dot, light and dark', async () => {
    const p = await openCtaProject('luci-retest-b6-');
    try {
      await removeRule(p);
      await p.row.locator('[data-action="dismiss-removed-undo"]').click();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(p.page, theme);
        await p.row.locator('[data-action="add-rule"]').click();
        await p.row.locator('[data-action="remove-rule-open"]').waitFor();
        await p.page.locator('[data-part="rule-added-undo"]').waitFor();
        expect(p.componentRules(), `${theme}: the new rule file`).toHaveLength(1);
        // The bar sits in the card, never above the list
        const outside = await p.page.evaluate(() => Array.from(document.querySelector('luci-on-spec')!.shadowRoot!.querySelectorAll('[data-part="rule-added-undo"]'))
          .filter(el => !el.closest('[data-part="on-spec-row"], [data-part="on-spec-popover"]')).length);
        if (outside !== 0) failing.push(`${theme}: ${outside} Rule added bars outside the card`);
        failing.push(...addedCardProblems(`${theme} list card`, (await readCard(p.page, p.rowSel))!));
        failing.push(...addedCardProblems(`${theme} pin popover`, await readPopover(p.page, p.compId, theme)));
        // Undo takes the new rule away again: a No rule card with Add a rule?
        await p.page.locator('[data-action="undo-added-rule"]').click();
        await p.page.locator(`${p.rowSel}[data-spec-state="no-rule"]`).waitFor();
        await p.row.locator('[data-action="add-rule"]').waitFor();
        await expect.poll(() => p.componentRules()).toHaveLength(0);
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  it('re-test U-5 B-5: the Rule removed bar is pale red with a red icon, Rule removed on the left, then Add a new rule, a red Undo and the close button; the card hides its own Add a rule?, light and dark', async () => {
    const p = await openCtaProject('luci-retest-b5-');
    try {
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(p.page, theme);
        await removeRule(p);
        failing.push(...removedCardProblems(`${theme} list card`, (await readCard(p.page, p.rowSel))!));
        failing.push(...removedCardProblems(`${theme} pin popover`, await readPopover(p.page, p.compId, theme)));
        // Undo: the ruled card again
        await p.row.locator('[data-action="undo-removed-rule"]').click();
        await p.page.locator(`${p.rowSel}:not([data-spec-state="no-rule"])`).waitFor();
        await p.row.locator('[data-action="remove-rule-open"]').waitFor();
        if ((await p.row.locator('[data-part="rule-removed-undo"]').count()) !== 0) failing.push(`${theme}: the Rule removed bar stays after Undo`);
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  it('re-test U-5 B-5: Add a new rule saves the component as a new rule and the card behaves as after Add a rule?; the close button leaves a normal No rule card', async () => {
    const p = await openCtaProject('luci-retest-b5-add-');
    try {
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(p.page, theme);
        await removeRule(p);
        expect(p.componentRules(), `${theme}: the rule is gone`).toHaveLength(0);
        await p.row.locator('[data-action="add-new-rule"]').click();
        await p.row.locator('[data-action="remove-rule-open"]').waitFor();
        await p.row.locator('[data-part="rule-added-undo"]').waitFor();
        expect(p.componentRules(), `${theme}: Add a new rule saved a rule`).toHaveLength(1);
        const card = (await readCard(p.page, p.rowSel))!;
        if (card.removedCount !== 0) failing.push(`${theme}: the Rule removed bar stays after Add a new rule`);
        failing.push(...addedCardProblems(`${theme} after Add a new rule`, card));

        // Remove it again, then close the bar: a normal No rule card with Add a rule? at the bottom-right
        await removeRule(p);
        await p.row.locator('[data-action="dismiss-removed-undo"]').click();
        await p.row.locator('[data-action="add-rule"]').waitFor();
        const closed = (await readCard(p.page, p.rowSel))!;
        if (closed.removedCount !== 0) failing.push(`${theme}: the Rule removed bar stays after close`);
        failing.push(...noRuleCardProblems(`${theme} after close`, closed));
        // Back to the ruled card for the next theme
        await p.row.locator('[data-action="add-rule"]').click();
        await p.row.locator('[data-action="remove-rule-open"]').waitFor();
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  it('re-test B-1: Keep as is (reviewed) and Update rule in the challenge box pass 4.5:1 in light and dark, in the list card and the pin popover', async () => {
    // Three excuses challenge the rule; the card stays in drift so the box shows
    const p = await openCtaProject('luci-retest-b1-', (spec, ruleFile) => {
      const drift = {
        id: 'main a.cta::/', name: 'primary-cta', selector: 'main a.cta', page: `${app.origin}/`, ruleFile: `.luci/design/${ruleFile}`,
        state: 'drift' as const, checkedAt: '2026-12-11T12:00:00.000Z', widthsChecked: [375, 1440], matches: 3,
        differences: [{ kind: 'style' as const, part: 'container', property: 'padding', expected: '24px', actual: '10px 18px', comment: 'padding 10px 18px, rule says 24px', priority: 'medium' as const }],
        fixRounds: 0, needsHuman: false
      };
      spec.saveVerdicts({ components: [drift] });
      for (const reason of ['Kept for launch', 'Same as before', 'Still kept on purpose']) spec.excuse({ componentId: 'main a.cta::/', reason, role: 'Designer' });
      spec.saveVerdicts({ components: [{ ...drift, checkedAt: '2026-12-11T12:01:00.000Z' }], replace: true });
    });
    const readChallenge = (sel: string) => p.page.evaluate((s) => {
      const lc = (window as unknown as { __lc: { contrast: (el: Element) => number } }).__lc;
      const box = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector(`${s} [data-part="challenge-banner"]`);
      if (!box) return null;
      return [
        { what: 'message', ratio: lc.contrast(box.querySelector(':scope > span')!) },
        ...Array.from(box.querySelectorAll('button')).map(b => ({ what: (b.textContent ?? '').trim(), ratio: lc.contrast(b) }))
      ];
    }, sel);
    try {
      // The live check replaces the seeded card (its id changes), so wait for the live one
      const challenged = p.page.locator('[data-part="on-spec-row"]:has([data-part="challenge-banner"])');
      await expect.poll(async () => (await challenged.count()) === 1 ? await challenged.getAttribute('data-component-id') : null, { timeout: 15_000 })
        .toMatch(/^(?!main a\.cta::\/$)/);
      const compId = (await challenged.getAttribute('data-component-id'))!;
      const rowSel = `[data-part="on-spec-row"][data-component-id="${compId}"]`;
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        for (const where of ['list card', 'pin popover'] as const) {
          let parts: Awaited<ReturnType<typeof readChallenge>>;
          if (where === 'list card') {
            await setOnSpecTheme(p.page, theme);
            parts = await readChallenge(rowSel);
          } else {
            await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${compId}"]`).click();
            const pop = p.page.locator('[data-part="on-spec-popover"]');
            await pop.locator('[data-part="challenge-banner"]').waitFor();
            await setOnSpecTheme(p.page, theme);
            parts = await readChallenge('[data-part="on-spec-popover"]');
            await pop.locator('[data-action="close-popover"]').click();
            await pop.waitFor({ state: 'detached' });
            await clickBlink(p.page);
            await p.page.locator(`${rowSel} [data-part="challenge-banner"]`).waitFor();
          }
          expect(parts, `${theme} ${where}: the challenge box`).not.toBeNull();
          expect(parts!.map(x => x.what), `${theme} ${where}: its buttons`).toEqual(['message', 'Update rule', 'Keep as is (reviewed)']);
          for (const x of parts!) if (x.ratio < 4.5) failing.push(`${theme} ${where}: ${x.what} ${x.ratio}:1 (needs 4.5:1)`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  /** Everything inside the open Why this rule? card of `scopeSel` (a list row or the pin popover) that reaches past the card's content box. */
  const whyCardOverflow = (page: import('playwright').Page, scopeSel: string) => page.evaluate((s) => {
    const root = document.querySelector('luci-on-spec')!.shadowRoot!;
    const scope = root.querySelector(s) as HTMLElement | null;
    const card = scope?.querySelector('[data-part="why-rule-card"]') as HTMLElement | null;
    if (!scope || !card) return null;
    const contentRight = (el: Element) => {
      const cs = getComputedStyle(el);
      return el.getBoundingClientRect().right - parseFloat(cs.paddingRight) - parseFloat(cs.borderRightWidth);
    };
    const round = (n: number) => Math.round(n * 10) / 10;
    const right = contentRight(card);
    const problems: string[] = [];
    for (const el of Array.from(card.querySelectorAll('*'))) {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      if (r.right > right + 0.5) problems.push(`${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}" ends at ${round(r.right)}, the card's content ends at ${round(right)}`);
    }
    const walker = document.createTreeWalker(card, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (!(n.textContent ?? '').trim()) continue;
      const range = document.createRange();
      range.selectNodeContents(n);
      const widest = Math.max(...Array.from(range.getClientRects()).map(r => r.right));
      if (widest > right + 0.5) problems.push(`text "${(n.textContent ?? '').trim().slice(0, 40)}" ends at ${round(widest)}, the card's content ends at ${round(right)}`);
    }
    if (card.scrollWidth > card.clientWidth) problems.push(`the card scrolls sideways (${card.scrollWidth} > ${card.clientWidth})`);
    const cardRight = card.getBoundingClientRect().right;
    if (cardRight > contentRight(scope) + 0.5) problems.push(`the card ends at ${round(cardRight)}, past its container's content edge ${round(contentRight(scope))}`);
    if (scope.scrollWidth > scope.clientWidth) problems.push(`the container scrolls sideways (${scope.scrollWidth} > ${scope.clientWidth})`);
    return { ruleFile: (card.querySelector('code')?.textContent ?? '').trim(), problems };
  }, scopeSel);

  it('re-test 7b F-1: long text in the open Why this rule? card wraps inside the card, in the list card and the pin popover, light and dark', async () => {
    const longFile = 'localhost-5173.component.primarycalltoactionbuttoninthemainherosectionofthelandingpage.design.md';
    const p = await openCtaProject('luci-retest-7b-f1-', undefined, longFile);
    const openWhy = async (scope: import('playwright').Locator) => {
      const card = scope.locator('[data-part="why-rule-card"]');
      if ((await card.count()) === 0) await scope.locator('[data-action="why-rule"]').click();
      await card.waitFor();
    };
    try {
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(p.page, theme);
        await openWhy(p.row);
        const list = await whyCardOverflow(p.page, p.rowSel);
        expect(list, `${theme} list card: the open Why this rule? card`).not.toBeNull();
        expect(list!.ruleFile, `${theme} list card: the rule file line`).toContain(longFile);
        failing.push(...list!.problems.map(x => `${theme} list card: ${x}`));

        // The full panel, clear of the toolbar (11 panel place), reaches this pin: closed first
        await clickBlink(p.page);
        await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${p.compId}"]`).click();
        const pop = p.page.locator('[data-part="on-spec-popover"]');
        await pop.waitFor();
        await setOnSpecTheme(p.page, theme);
        await openWhy(pop);
        const popover = await whyCardOverflow(p.page, '[data-part="on-spec-popover"]');
        expect(popover, `${theme} pin popover: the open Why this rule? card`).not.toBeNull();
        expect(popover!.ruleFile, `${theme} pin popover: the rule file line`).toContain(longFile);
        failing.push(...popover!.problems.map(x => `${theme} pin popover: ${x}`));
        await pop.locator('[data-action="close-popover"]').click();
        await pop.waitFor({ state: 'detached' });
        await clickBlink(p.page);
        await p.page.locator('[data-part="on-spec-panel"]').waitFor();
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  it('re-test 7b F-3: in the pin popover the Rule removed bar is the last thing in the card, below the No rule reason, and the card\'s own Add a rule? stays hidden, light and dark', async () => {
    const p = await openCtaProject('luci-retest-7b-f3-');
    try {
      await removeRule(p);
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${p.compId}"]`).click();
        const pop = p.page.locator('[data-part="on-spec-popover"]');
        await pop.locator('[data-part="rule-removed-undo"]').waitFor();
        await setOnSpecTheme(p.page, theme);
        const r = await p.page.evaluate(() => {
          const popover = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-part="on-spec-popover"]')!;
          const bar = popover.querySelector('[data-part="rule-removed-undo"]')!;
          const reason = popover.querySelector('[data-part="no-rule-reason"]');
          const visible = (el: Element) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0 && getComputedStyle(el).visibility !== 'hidden'; };
          const others = Array.from(popover.querySelectorAll('*')).filter(el => visible(el) && el !== bar && !bar.contains(el));
          return {
            after: others.filter(el => bar.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING)
              .map(el => `${el.tagName.toLowerCase()} "${(el.textContent ?? '').trim().slice(0, 40)}"`),
            reasonText: (reason?.textContent ?? '').trim(),
            reasonBottom: reason ? reason.getBoundingClientRect().bottom : null,
            barTop: bar.getBoundingClientRect().top,
            barBottom: bar.getBoundingClientRect().bottom,
            lowestOther: Math.max(0, ...others.map(el => el.getBoundingClientRect().bottom)),
            addRule: popover.querySelectorAll('[data-action="add-rule"]').length
          };
        });
        const where = `${theme} pin popover`;
        if (r.reasonText !== 'No saved rule matches this component.') failing.push(`${where}: reason "${r.reasonText}"`);
        if (r.after.length > 0) failing.push(`${where}: after the Rule removed bar: ${r.after.join(', ')}`);
        if (r.reasonBottom === null || r.barTop < r.reasonBottom - 0.5) failing.push(`${where}: the bar starts at ${r.barTop}, above the end of the reason (${r.reasonBottom})`);
        if (r.barBottom < r.lowestOther - 0.5) failing.push(`${where}: the bar ends at ${r.barBottom}, something else ends lower (${r.lowestOther})`);
        if (r.addRule !== 0) failing.push(`${where}: the card shows its own Add a rule? (${r.addRule})`);
        await pop.locator('[data-action="close-popover"]').click();
        await pop.waitFor({ state: 'detached' });
        await clickBlink(p.page);
        await p.page.locator('[data-part="on-spec-panel"]').waitFor();
      }
      expect(failing).toEqual([]);
    } finally {
      await p.close();
    }
  });

  describe('Hand re-test fixes (Batch 8)', () => {
    it('re-test S-6: the panel tabs are chips (selected ink with surface text, others surface-raised with a subtle line and ink-secondary text) and the pins toggle keeps the plain secondary look when on, light and dark', async () => {
      const p = await openCtaProject('luci-retest-s6-');
      try {
        await p.page.locator('[data-tab="on-spec"][aria-selected="true"]').waitFor();
        await p.page.locator('[data-action="toggle-pins"][aria-pressed="true"]').waitFor();
        const failing: string[] = [];
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          await p.page.mouse.move(0, 0);
          const r = await p.page.evaluate(() => {
            const lc = (window as unknown as { __lc: { contrast: (el: Element) => number } }).__lc;
            const root = document.querySelector('luci-on-spec')!.shadowRoot!;
            const panel = root.querySelector('[data-part="on-spec-panel"]')!;
            const probe = (prop: 'color' | 'background', token: string) => {
              const el = document.createElement('i');
              el.style.setProperty(prop, `var(--luci-color-${token})`);
              panel.appendChild(el);
              const cs = getComputedStyle(el);
              const v = prop === 'color' ? cs.color : cs.backgroundColor;
              el.remove();
              return v;
            };
            const read = (el: Element) => {
              const cs = getComputedStyle(el);
              return { name: (el.textContent ?? '').trim(), fill: cs.backgroundColor, text: cs.color, border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`, ratio: lc.contrast(el) };
            };
            const pins = root.querySelector('[data-action="toggle-pins"]')!;
            const copy = root.querySelector('[data-action="copy-spec-report"]')!;
            const toolActive = probe('background', 'tool-active');
            return {
              selected: Array.from(root.querySelectorAll('[role="tab"][aria-selected="true"]')).map(read),
              others: Array.from(root.querySelectorAll('[role="tab"][aria-selected="false"]')).map(read),
              pins: read(pins),
              copy: read(copy),
              gingerFills: Array.from(panel.querySelectorAll('*')).filter(el => getComputedStyle(el).backgroundColor === toolActive)
                .map(el => el.getAttribute('data-action') ?? el.getAttribute('data-tab') ?? el.tagName.toLowerCase()),
              ink: probe('background', 'ink'), surface: probe('color', 'surface'), raised: probe('background', 'surface-raised'),
              subtle: probe('color', 'stroke-subtle'), inkSecondary: probe('color', 'ink-secondary')
            };
          });
          if (r.selected.length !== 1) failing.push(`${theme}: ${r.selected.length} selected tabs`);
          if (r.others.length < 1) failing.push(`${theme}: no other tab`);
          for (const t of r.selected) {
            if (t.fill !== r.ink) failing.push(`${theme}: selected tab ${t.name} fill ${t.fill}, expected ink ${r.ink}`);
            if (t.text !== r.surface) failing.push(`${theme}: selected tab ${t.name} text ${t.text}, expected surface ${r.surface}`);
            if (t.ratio < 4.5) failing.push(`${theme}: selected tab ${t.name} ${t.ratio}:1 (needs 4.5:1)`);
          }
          for (const t of r.others) {
            if (t.fill !== r.raised) failing.push(`${theme}: tab ${t.name} fill ${t.fill}, expected surface-raised ${r.raised}`);
            if (t.border !== `1px solid ${r.subtle}`) failing.push(`${theme}: tab ${t.name} border ${t.border}, expected 1px solid stroke-subtle ${r.subtle}`);
            if (t.text !== r.inkSecondary) failing.push(`${theme}: tab ${t.name} text ${t.text}, expected ink-secondary ${r.inkSecondary}`);
            if (t.ratio < 4.5) failing.push(`${theme}: tab ${t.name} ${t.ratio}:1 (needs 4.5:1)`);
          }
          // Pins on: the same look as the Copy report button next to it (plain secondary), never the ginger fill
          if (r.pins.fill !== r.copy.fill || r.pins.text !== r.copy.text || r.pins.border !== r.copy.border) {
            failing.push(`${theme}: pins toggle (on) ${r.pins.fill} / ${r.pins.text} / ${r.pins.border}, Copy report ${r.copy.fill} / ${r.copy.text} / ${r.copy.border}`);
          }
          if (r.gingerFills.length > 0) failing.push(`${theme}: ginger fills in the On spec view: ${r.gingerFills.join(', ')}`);
        }
        expect(failing).toEqual([]);
      } finally {
        await p.close();
      }
    });

    /**
     * Every kit tooltip shown in `where` (the panel, the pin popover or the pill): no native title anywhere
     * (the on-page pins aside), the words, and the tooltip box inside the panel or popover (or the window,
     * for the pill), where nothing clips it. `scope` reads one card only.
     */
    const readTips = (page: import('playwright').Page, scope?: string) => page.evaluate((s) => {
      const root = document.querySelector('luci-on-spec')!.shadowRoot!;
      const visible = (el: Element) => { const b = el.getBoundingClientRect(); return b.width > 0 && b.height > 0; };
      const tipBox = (el: Element) => {
        const r = el.getBoundingClientRect();
        const own = getComputedStyle(el);
        const cs = getComputedStyle(el, '::after');
        const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
        const x = r.left + parseFloat(own.borderLeftWidth) + parseFloat(cs.left) + m.m41;
        const y = r.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42;
        return { left: x, right: x + parseFloat(cs.width), top: y, bottom: y + parseFloat(cs.height) };
      };
      const titles = Array.from(root.querySelectorAll('[title]'))
        .filter(el => !el.closest('[data-part="on-spec-pin"]'))
        .map(el => `${el.getAttribute('data-action') ?? el.getAttribute('data-part') ?? el.className} title="${el.getAttribute('title')}"`);
      const tips = Array.from((s ? root.querySelector(s)! : root).querySelectorAll('[data-tip]')).filter(visible).map(el => {
        const clip = el.closest('.os-panel, .os-popover');
        const c = clip ? clip.getBoundingClientRect() : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };
        const b = tipBox(el);
        return {
          who: el.getAttribute('data-action') ?? el.getAttribute('data-part') ?? el.className,
          tip: el.getAttribute('data-tip'),
          inside: b.left >= c.left - 1 && b.right <= c.right + 1 && b.top >= c.top - 1 && b.bottom <= c.bottom + 1,
          // Buttons inside a card (a list row or the popover) open their tooltip above (Lucas, 12 Dec)
          above: b.bottom <= el.getBoundingClientRect().top,
          cardButton: el.tagName === 'BUTTON' && Boolean(el.closest('.os-row, .os-popover')),
          width: b.right - b.left,
          inCard: Boolean(el.closest('.os-row, .os-popover')),
          box: `${Math.round(b.left)}..${Math.round(b.right)} x ${Math.round(b.top)}..${Math.round(b.bottom)}`,
          clip: `${Math.round(c.left)}..${Math.round(c.right)} x ${Math.round(c.top)}..${Math.round(c.bottom)}`
        };
      });
      return { titles, tips };
    }, scope);

    it('re-test S-8: the On spec panel, cards, pin popover and Rule removed bar use the kit tooltip with the same words, never a native title, and no tooltip is cut off, light and dark', async () => {
      const p = await openCtaProject('luci-retest-s8-');
      try {
        const failing: string[] = [];
        const expectWords: Record<string, string> = {
          'check-now': 'Re-run On spec checks right now',
          'toggle-pins': 'Hide pins on page',
          'copy-spec-report': 'Copy report',
          'close-on-spec': 'Close On spec panel',
          'why-rule': 'Inspect where this saved rule came from and its decision history',
          'remove-rule-open': 'Delete this rule file and its history entry',
          'excuse-open': 'Allow this drift with a required reason (records your role and clears the gate for this item)',
          'update-rule-open': 'Replace the saved .design.md rule with this component\'s current live styles',
          'send-back-open': 'Queue a Feedback fix note for your agent and reset its 2 automatic fix rounds',
          'add-new-rule': 'Capture this component right now as a saved rule in .luci/design/',
          'dismiss-removed-undo': 'Dismiss',
          'add-rule': 'Capture this component right now as a saved rule in .luci/design/'
        };
        const check = async (where: string, need: string[]) => {
          const r = await readTips(p.page);
          for (const t of r.titles) failing.push(`${where}: native ${t}`);
          for (const action of need) {
            const t = r.tips.find(x => x.who === action);
            if (!t) { failing.push(`${where}: ${action} has no kit tooltip`); continue; }
            if (expectWords[action] && t.tip !== expectWords[action]) failing.push(`${where}: ${action} tooltip "${t.tip}", expected "${expectWords[action]}"`);
          }
          for (const t of r.tips) {
            if (!t.inside) failing.push(`${where}: ${t.who} tooltip ${t.box} is cut off by ${t.clip}`);
            if (t.cardButton && !t.above) failing.push(`${where}: ${t.who} tooltip does not open above its button`);
            if (t.inCard && t.width > 241) failing.push(`${where}: ${t.who} tooltip is ${Math.round(t.width)} px wide, card tooltips wrap at 240`);
          }
          return r;
        };
        /** The same checks in the pin popover, then back to the panel. */
        const checkPopover = async (where: string, theme: 'light' | 'dark', need: string[]) => {
          await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${p.compId}"]`).click();
          const pop = p.page.locator('[data-part="on-spec-popover"]');
          await pop.waitFor();
          await setOnSpecTheme(p.page, theme);
          await check(where, need);
          await pop.locator('[data-action="close-popover"]').click();
          await pop.waitFor({ state: 'detached' });
          if (!(await p.page.locator('[data-part="on-spec-panel"]').isVisible())) await clickBlink(p.page);
          await p.page.locator('[data-part="on-spec-panel"]').waitFor();
        };
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          // Panel header and the drift card in the list
          const panel = await check(`${theme} panel`, ['check-now', 'toggle-pins', 'copy-spec-report', 'close-on-spec', 'locate-component', 'why-rule', 'remove-rule-open', 'excuse-open', 'update-rule-open', 'send-back-open']);
          const locate = panel.tips.find(t => t.who === 'locate-component');
          if (locate && !/^Show on page \(.+\)$/.test(locate.tip ?? '')) failing.push(`${theme} panel: locate tooltip "${locate.tip}"`);
          // Copy report shows one tooltip, the kit one, after the delay
          await p.page.locator('[data-action="copy-spec-report"]').hover();
          await p.page.waitForTimeout(800);
          const copy = await p.page.evaluate(() => {
            const el = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-action="copy-spec-report"]')!;
            const cs = getComputedStyle(el, '::after');
            return { title: el.getAttribute('title'), content: cs.content, opacity: cs.opacity };
          });
          if (copy.title !== null) failing.push(`${theme}: Copy report still has a native title "${copy.title}"`);
          if (copy.content !== '"Copy report"' || copy.opacity !== '1') failing.push(`${theme}: Copy report kit tooltip ${copy.content} at opacity ${copy.opacity}`);
          await p.page.mouse.move(0, 0);

          // The pin popover (same card, its heading is a div)
          await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${p.compId}"]`).click();
          const pop = p.page.locator('[data-part="on-spec-popover"]');
          await pop.waitFor();
          await setOnSpecTheme(p.page, theme);
          await check(`${theme} pin popover`, ['why-rule', 'remove-rule-open', 'excuse-open', 'update-rule-open', 'send-back-open']);
          const heading = await p.page.evaluate(() => {
            const el = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-part="on-spec-popover"] .os-comp-heading');
            return el ? { tip: el.getAttribute('data-tip'), title: el.getAttribute('title') } : null;
          });
          if (!heading || !heading.tip || heading.title !== null) failing.push(`${theme} pin popover: card heading ${JSON.stringify(heading)}`);
          await pop.locator('[data-action="close-popover"]').click();
          await pop.waitFor({ state: 'detached' });

          await clickBlink(p.page);
          await p.page.locator('[data-part="on-spec-panel"]').waitFor();
        }

        // The Rule removed bar and the No rule card's Add a rule?
        await removeRule(p);
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          await check(`${theme} Rule removed bar`, ['add-new-rule', 'dismiss-removed-undo']);
          await checkPopover(`${theme} Rule removed bar in the pin popover`, theme, ['add-new-rule', 'dismiss-removed-undo']);
        }
        await p.row.locator('[data-action="dismiss-removed-undo"]').click();
        await p.row.locator('[data-action="add-rule"]').waitFor();
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          await check(`${theme} No rule card`, ['add-rule']);
          await checkPopover(`${theme} No rule card in the pin popover`, theme, ['add-rule']);
        }

        // Add a rule? makes it an On spec card, the shortest card with rule actions
        await p.row.locator('[data-action="add-rule"]').click();
        await p.page.locator(`${p.rowSel}[data-spec-state="on-spec"]`).waitFor();
        await p.page.locator('[data-part="rule-added-undo"]').waitFor({ state: 'detached', timeout: 15_000 });
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          await check(`${theme} On spec card`, ['why-rule', 'remove-rule-open']);
          await checkPopover(`${theme} On spec card in the pin popover`, theme, ['why-rule', 'remove-rule-open']);
        }
        expect(failing).toEqual([]);
      } finally {
        await p.close();
      }
    });

    it('re-test S-8: the challenge box buttons use the kit tooltip above the button and it is not cut off, in the list card and the pin popover, light and dark', async () => {
      // Three excuses challenge the rule; the card stays in drift so the box shows
      const p = await openCtaProject('luci-retest-s8-challenge-', (spec, ruleFile) => {
        const drift = {
          id: 'main a.cta::/', name: 'primary-cta', selector: 'main a.cta', page: `${app.origin}/`, ruleFile: `.luci/design/${ruleFile}`,
          state: 'drift' as const, checkedAt: '2026-12-11T12:00:00.000Z', widthsChecked: [375, 1440], matches: 3,
          differences: [{ kind: 'style' as const, part: 'container', property: 'padding', expected: '24px', actual: '10px 18px', comment: 'padding 10px 18px, rule says 24px', priority: 'medium' as const }],
          fixRounds: 0, needsHuman: false
        };
        spec.saveVerdicts({ components: [drift] });
        for (const reason of ['Kept for launch', 'Same as before', 'Still kept on purpose']) spec.excuse({ componentId: 'main a.cta::/', reason, role: 'Designer' });
        spec.saveVerdicts({ components: [{ ...drift, checkedAt: '2026-12-11T12:01:00.000Z' }], replace: true });
      });
      try {
        const challenged = p.page.locator('[data-part="on-spec-row"]:has([data-part="challenge-banner"])');
        await expect.poll(async () => (await challenged.count()) === 1 ? await challenged.getAttribute('data-component-id') : null, { timeout: 15_000 })
          .toMatch(/^(?!main a\.cta::\/$)/);
        const compId = (await challenged.getAttribute('data-component-id'))!;
        const words: Record<string, string> = {
          'challenge-update-rule': 'Replace the saved rule with this component\'s current live styles',
          'mark-reviewed': 'Confirm the saved rule is still right and clear this challenge banner'
        };
        const failing: string[] = [];
        const check = async (where: string) => {
          const r = await readTips(p.page);
          for (const t of r.titles) failing.push(`${where}: native ${t}`);
          for (const [action, tip] of Object.entries(words)) {
            const t = r.tips.find(x => x.who === action);
            if (!t) { failing.push(`${where}: ${action} has no kit tooltip`); continue; }
            if (t.tip !== tip) failing.push(`${where}: ${action} tooltip "${t.tip}", expected "${tip}"`);
            if (!t.inside) failing.push(`${where}: ${action} tooltip ${t.box} is cut off by ${t.clip}`);
            if (!t.above) failing.push(`${where}: ${action} tooltip does not open above its button`);
          }
        };
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(p.page, theme);
          await challenged.locator('[data-action="mark-reviewed"]').scrollIntoViewIfNeeded();
          await check(`${theme} list card`);
          await p.page.locator(`[data-part="on-spec-pin"][data-component-id="${compId}"]`).click();
          const pop = p.page.locator('[data-part="on-spec-popover"]');
          await pop.locator('[data-part="challenge-banner"]').waitFor();
          await setOnSpecTheme(p.page, theme);
          await pop.locator('[data-action="mark-reviewed"]').scrollIntoViewIfNeeded();
          await check(`${theme} pin popover`);
          await pop.locator('[data-action="close-popover"]').click();
          await pop.waitFor({ state: 'detached' });
          await clickBlink(p.page);
          await challenged.waitFor();
        }
        expect(failing).toEqual([]);
      } finally {
        await p.close();
      }
    });

    it('re-test 11 narrow tooltips: under 640 px every card tooltip wraps at 160 and none is cut off, in the list cards and the pin popover at 320 to 400; at 640 they wrap at 240 as before', async () => {
      const page = await openOnSpecGallery(browser, await captureBundle());
      const failing: string[] = [];
      const CARDS = ['g-on', 'g-drift', 'g-norule', 'g-excused', 'g-figma', 'g-ambiguous'] as const;
      try {
        // One column, so every pin is on the narrow page
        await page.addStyleTag({ content: 'main { margin-left: 0 !important; grid-template-columns: 200px !important; }' });
        let widest = 0;
        const check = async (where: string, scope: string, cap: number) => {
          // The card's own end in view, so only its own edges can cut a tooltip
          await page.evaluate(s => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector(s)!.scrollIntoView({ block: 'end' }), scope);
          const { tips } = await readTips(page, scope);
          for (const t of tips) {
            if (!t.inside) failing.push(`${where}: ${t.who} tooltip ${t.box} is cut off by ${t.clip}`);
            if (t.width > cap + 1) failing.push(`${where}: ${t.who} tooltip is ${Math.round(t.width)} px wide, expected at most ${cap}`);
            widest = Math.max(widest, t.width);
          }
          return tips.map(t => t.who);
        };
        for (const width of [320, 344, 360, 375, 400, 640]) {
          const cap = width < 640 ? 160 : 240;
          widest = 0;
          await page.setViewportSize({ width, height: 1000 });
          await openGalleryTab(page, 'on-spec');
          for (const id of CARDS) {
            const seen = await check(`${width} list card ${id}`, galleryRow(id), cap);
            if (id === 'g-drift') {
              for (const action of ['excuse-open', 'update-rule-open', 'send-back-open', 'why-rule', 'remove-rule-open']) {
                if (!seen.includes(action)) failing.push(`${width} list card ${id}: ${action} has no tooltip`);
              }
            }
          }
          // The wide cap is still used at 640 (not a narrower one)
          if (width === 640 && widest <= 160) failing.push(`640: the widest card tooltip is ${Math.round(widest)} px, expected up to 240 as before`);
          await page.locator('[data-action="close-on-spec"]').click();
          // Pins follow a scroll or resize, and the resize above can come before On spec listens for it
          await page.evaluate(() => window.dispatchEvent(new Event('resize')));
          for (const id of CARDS) {
            await openGalleryPopover(page, id);
            await check(`${width} pin popover ${id}`, GALLERY_POPOVER, cap);
          }
          await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
          await page.locator(GALLERY_POPOVER).waitFor({ state: 'detached' });
        }
        expect(failing).toEqual([]);
      } finally {
        await page.context().close();
      }
    });
  });
});

describe('Hand re-test fixes (Batch 9)', { timeout: 120_000 }, () => {
  let galleryBundle: string;
  beforeAll(async () => { galleryBundle = await captureBundle(); }, 60_000);

  const STATES = [['g-on', 'on-spec'], ['g-drift', 'drift'], ['g-norule', 'no-rule'], ['g-excused', 'excused']] as const;
  const STATE_BADGE = '[data-part="on-spec-state"]';

  it('re-test S-9: On spec badges are kit badges, and No rule and Excused show on the card and the pin popover', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    try {
      const check = async (where: string, scope: string, state: string) => {
        const [badge, ...more] = await readGallery(page, scope, STATE_BADGE);
        expect(more, `${where} ${state}: one badge`).toEqual([]);
        failing.push(...badgeProblems(where, badge!));
        // No rule is the muted one (Lucas, 12 Dec), Excused the kit's ink
        const want = state === 'no-rule' ? badge!.tokens['ink-secondary'] : state === 'excused' ? badge!.tokens['ink'] : null;
        if (want && badge!.color !== want) failing.push(`${where} ${state}: text ${badge!.color}, expected ${want}`);
        if (want && badge!.fill !== badge!.tokens['surface-sunken']) failing.push(`${where} ${state}: fill ${badge!.fill}, expected surface-sunken ${badge!.tokens['surface-sunken']}`);
      };
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const [id, state] of STATES) await check(`${theme} list card`, galleryRow(id), state);
        for (const [id, state] of STATES) {
          await openGalleryPopover(page, id);
          await setGalleryTheme(page, theme);
          await check(`${theme} pin popover`, GALLERY_POPOVER, state);
        }
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }
      // A long word is cut with "…" inside the card
      await openGalleryTab(page, 'on-spec');
      await page.locator(`${galleryRow('g-norule')} ${STATE_BADGE} > span:last-child`).evaluate(el => { el.textContent = 'Not checked '.repeat(20); });
      const [long] = await readGallery(page, galleryRow('g-norule'), STATE_BADGE);
      if (!long!.insideCard || long!.height !== 22) failing.push(`a long badge word: ${long!.height} high, inside the card: ${long!.insideCard}`);
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test S-10: On spec badge uses accent tokens, and Drift badge and the pins use status tokens, with no mixed colours', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    try {
      const STATUS = [['g-on', 'success'], ['g-drift', 'warning']] as const;
      const badge = async (where: string, scope: string, status: string) => {
        const [b] = await readGallery(page, scope, STATE_BADGE);
        const fillToken = status === 'success' ? 'accent' : `${status}-100`;
        const iconToken = status === 'success' ? 'on-accent' : `${status}-700`;
        // Word in Charcoal in both themes; On spec uses accent fill with on-accent icon (Lucas, 15 Dec), Drift uses warning-700 icon on warning-100 fill (Lucas, 12 Dec)
        if (b!.color !== b!.tokens['muzzle-900']) failing.push(`${where} ${b!.text}: word ${b!.color}, expected muzzle-900 ${b!.tokens['muzzle-900']}`);
        if (b!.icon!.color !== b!.tokens[iconToken]) failing.push(`${where} ${b!.text}: icon ${b!.icon!.color}, expected ${iconToken} ${b!.tokens[iconToken]}`);
        if (b!.fill !== b!.tokens[fillToken]) failing.push(`${where} ${b!.text}: fill ${b!.fill}, expected ${fillToken} ${b!.tokens[fillToken]}`);
        failing.push(...badgeProblems(where, b!));
      };
      /** The pins on the page and, once it shows, the Re-check failed button. */
      const readMarks = () => page.evaluate(() => {
        const lc = (window as unknown as { __lc: { contrast: (el: Element) => number } }).__lc;
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const token = (t: string) => {
          const p = document.createElement('span');
          p.style.color = `var(--luci-color-${t})`;
          root.querySelector('.luci-theme')!.appendChild(p);
          const c = getComputedStyle(p).color;
          p.remove();
          return c;
        };
        const look = (el: Element) => {
          const svg = el.querySelector('svg')!;
          const count = el.querySelector('.os-pin-count');
          return { fill: getComputedStyle(el).backgroundColor, icon: getComputedStyle(svg).color, iconRatio: lc.contrast(svg), count: count ? getComputedStyle(count).color : null, countRatio: count ? lc.contrast(count) : null };
        };
        const failed = root.querySelector('[data-action="check-now"][data-check-state="failed"]');
        return {
          onSpec: look(root.querySelector('[data-part="on-spec-pin"][data-component-id="g-on"]')!),
          drift: look(root.querySelector('[data-part="on-spec-pin"][data-component-id="g-drift"]')!),
          failed: failed ? look(failed) : null,
          tokens: Object.fromEntries(['success-100', 'success-700', 'warning-100', 'warning-700', 'muzzle-900'].map(t => [t, token(t)]))
        };
      });
      type Marks = Awaited<ReturnType<typeof readMarks>>;
      const mark = (where: string, m: Marks, key: 'onSpec' | 'drift' | 'failed', status: string) => {
        const got = m[key]!;
        if (got.fill !== m.tokens[`${status}-100`]) failing.push(`${where}: fill ${got.fill}, expected ${status}-100`);
        if (got.icon !== m.tokens[`${status}-700`]) failing.push(`${where}: icon ${got.icon}, expected ${status}-700 ${m.tokens[`${status}-700`]}`);
        if (got.iconRatio < 3) failing.push(`${where}: icon ${got.iconRatio}:1 (needs 3:1)`);
        if (got.count !== null && got.count !== m.tokens['muzzle-900']) failing.push(`${where}: number ${got.count}, expected muzzle-900 ${m.tokens['muzzle-900']}`);
        if (got.countRatio !== null && got.countRatio < 4.5) failing.push(`${where}: number ${got.countRatio}:1 (needs 4.5:1)`);
      };
      await page.evaluate(() => { (window as unknown as { __failCheck: boolean }).__failCheck = true; });
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const [id, status] of STATUS) await badge(`${theme} list card`, galleryRow(id), status);
        await page.locator('[data-action="check-now"][data-check-state="idle"]').click();
        await page.locator('[data-action="check-now"][data-check-state="failed"]').waitFor();
        await page.waitForTimeout(400); // past the fill's colour fade
        const marks = await readMarks();
        mark(`${theme} On spec pin`, marks, 'onSpec', 'success');
        mark(`${theme} Drift pin`, marks, 'drift', 'warning');
        expect(marks.drift.count, 'the Drift pin shows its number').not.toBeNull();
        expect(marks.failed, `${theme}: Re-check failed shows`).not.toBeNull();
        mark(`${theme} Re-check failed`, marks, 'failed', 'warning');
        for (const [id, status] of STATUS) {
          await openGalleryPopover(page, id);
          await setGalleryTheme(page, theme);
          await badge(`${theme} pin popover`, GALLERY_POPOVER, status);
        }
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test S-11: every inline box and Why this rule? is a kit confirm card and shows in the list card and the pin popover', async () => {
    const failing: string[] = [];
    for (const { id, action, box } of GALLERY_BOXES) {
      const page = await openOnSpecGallery(browser, galleryBundle);
      try {
        const check = async (where: string, scope: string) => {
          const [b, ...more] = await readGallery(page, scope, `[data-part="${box}"]`);
          expect(b, `${where}: ${box} shows`).toBeTruthy();
          expect(more, `${where}: one ${box}`).toEqual([]);
          failing.push(...boxProblems(where, b!));
          if (!(await page.locator(`${scope} [data-part="${box}"].confirm-card`).count())) failing.push(`${where} ${box}: not a kit confirm card`);
          // Every line of words in the box, on the colour really behind it
          const texts = await page.locator(`${scope} [data-part="${box}"]`).evaluate(el => {
            const lc = (window as unknown as { __lc: { contrast: (e: Element) => number } }).__lc;
            return Array.from(el.querySelectorAll('*'))
              .filter(e => Array.from(e.childNodes).some(n => n.nodeType === Node.TEXT_NODE && (n.textContent ?? '').trim().length > 0) && !(e as HTMLButtonElement).disabled && !e.closest('button:disabled'))
              .map(e => ({ text: (e.textContent ?? '').trim().slice(0, 40), ratio: lc.contrast(e) }));
          });
          expect(texts.length, `${where}: ${box} has words`).toBeGreaterThan(0);
          for (const t of texts) if (t.ratio < 4.5) failing.push(`${where} ${box} "${t.text}": ${t.ratio}:1 (needs 4.5:1)`);
        };
        await openGalleryTab(page, 'on-spec');
        await page.locator(`${galleryRow(id)} [data-action="${action}"]`).click();
        await page.locator(`${galleryRow(id)} [data-part="${box}"]`).waitFor();
        await page.mouse.move(1400, 950);
        for (const theme of GALLERY_THEMES) {
          await setGalleryTheme(page, theme);
          await check(`${theme} list card`, galleryRow(id));
        }
        await openGalleryPopover(page, id);
        const inPopover = page.locator(`${GALLERY_POPOVER} [data-part="${box}"]`);
        if ((await inPopover.count()) === 0) await page.locator(`${GALLERY_POPOVER} [data-action="${action}"]`).click();
        await inPopover.waitFor();
        await page.mouse.move(1400, 950);
        for (const theme of GALLERY_THEMES) {
          await setGalleryTheme(page, theme);
          await check(`${theme} pin popover`, GALLERY_POPOVER);
        }
      } finally {
        await page.context().close();
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('Hand re-test fixes (Batch 10)', { timeout: 120_000 }, () => {
  let galleryBundle: string;
  beforeAll(async () => { galleryBundle = await captureBundle(); }, 60_000);

  it('re-test Blink title: the panel heading reads Blink with no icon, its dialog label reads Blink, the tab and Close keep On spec, the result pill never says Blink', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    try {
      const pill = await page.locator('[data-part="result-pill"]').evaluate(el => ({ text: el.textContent ?? '', svgCount: el.querySelectorAll('svg').length }));
      if (pill.text.includes('Blink')) failing.push(`pill text "${pill.text}" contains "Blink"`);
      // The paw (or the warning) and the ×
      if (pill.svgCount !== 2) failing.push(`pill svg count: ${pill.svgCount}, expected 2`);
      await openGalleryTab(page, 'on-spec');
      await setGalleryTheme(page, 'light');
      const lightTitle = await page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const cs = getComputedStyle(root.querySelector('.os-title')!);
        return { fontSize: cs.fontSize, lineHeight: cs.lineHeight, fontWeight: cs.fontWeight };
      });

      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const snap = await page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const panel = root.querySelector('[data-part="on-spec-panel"]');
          const title = panel?.querySelector('.os-title') ?? null;
          const tab = panel?.querySelector('[data-tab="on-spec"]') ?? null;
          const tablist = panel?.querySelector('[role="tablist"]') ?? null;
          const close = panel?.querySelector('[data-action="close-on-spec"]') ?? null;
          let ink: string | null = null;
          if (panel) {
            const probe = document.createElement('span');
            probe.style.color = 'var(--luci-color-ink)';
            panel.appendChild(probe);
            ink = getComputedStyle(probe).color;
            probe.remove();
          }
          const titleCs = title ? getComputedStyle(title) : null;
          return {
            panelLabel: panel?.getAttribute('aria-label') ?? null,
            titleText: title?.textContent?.trim() ?? null,
            titleSvgCount: title ? title.querySelectorAll('svg').length : 0,
            titleStyle: titleCs
              ? { fontSize: titleCs.fontSize, lineHeight: titleCs.lineHeight, fontWeight: titleCs.fontWeight, color: titleCs.color }
              : null,
            ink,
            tabText: tab?.textContent?.trim() ?? null,
            tablistLabel: tablist?.getAttribute('aria-label') ?? null,
            closeLabel: close?.getAttribute('aria-label') ?? null,
            closeTip: close?.getAttribute('data-tip') ?? null
          };
        });

        if (snap.panelLabel !== 'Blink') failing.push(`${theme} panel aria-label: "${snap.panelLabel}", expected "Blink"`);
        if (snap.titleText !== 'Blink') failing.push(`${theme} .os-title text: "${snap.titleText}", expected "Blink"`);
        if (snap.titleSvgCount !== 0) failing.push(`${theme} .os-title svg count: ${snap.titleSvgCount}, expected 0`);
        if (snap.tabText !== 'On spec') failing.push(`${theme} tab text: "${snap.tabText}", expected "On spec"`);
        if (snap.tablistLabel !== 'On spec views') failing.push(`${theme} tablist aria-label: "${snap.tablistLabel}", expected "On spec views"`);
        if (snap.closeLabel !== 'Close On spec') failing.push(`${theme} close aria-label: "${snap.closeLabel}", expected "Close On spec"`);
        if (snap.closeTip !== 'Close On spec panel') failing.push(`${theme} close data-tip: "${snap.closeTip}", expected "Close On spec panel"`);
        if (!snap.titleStyle || !snap.ink) {
          failing.push(`${theme} .os-title style or panel ink missing`);
        } else {
          if (snap.titleStyle.fontSize !== lightTitle.fontSize) failing.push(`${theme} .os-title fontSize: ${snap.titleStyle.fontSize}, expected ${lightTitle.fontSize}`);
          if (snap.titleStyle.lineHeight !== lightTitle.lineHeight) failing.push(`${theme} .os-title lineHeight: ${snap.titleStyle.lineHeight}, expected ${lightTitle.lineHeight}`);
          if (snap.titleStyle.fontWeight !== lightTitle.fontWeight) failing.push(`${theme} .os-title fontWeight: ${snap.titleStyle.fontWeight}, expected ${lightTitle.fontWeight}`);
          if (snap.titleStyle.color !== snap.ink) failing.push(`${theme} .os-title color: ${snap.titleStyle.color}, expected ink ${snap.ink}`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test role line: Your current role breaks between words, and long paths still stay inside their card', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    try {
      const checkWhy = async (where: string, scope: string, mustWrap: boolean) => {
        const whyBtn = page.locator(`${scope} [data-action="why-rule"]`);
        const whyCard = page.locator(`${scope} [data-part="why-rule-card"]`);
        if ((await whyCard.count()) === 0) {
          await whyBtn.click();
          await whyCard.waitFor();
        }
        const res = await whyCard.evaluate(card => {
          const sels = Array.from(card.querySelectorAll('.os-comp-sel')) as HTMLElement[];
          const roleEl = sels.find(el => (el.textContent ?? '').trim().startsWith('Your current role:')) ?? null;
          const selectorEl = sels.find(el => (el.textContent ?? '').trim().startsWith('Selector:')) ?? null;

          let roleLines = 0;
          const splitWords: string[] = [];
          if (roleEl) {
            const textNodes: { node: Text; start: number; end: number }[] = [];
            const walker = document.createTreeWalker(roleEl, NodeFilter.SHOW_TEXT);
            let fullText = '';
            let cur: Node | null;
            while ((cur = walker.nextNode())) {
              const s = cur.textContent ?? '';
              if (s.length > 0) {
                textNodes.push({ node: cur as Text, start: fullText.length, end: fullText.length + s.length });
                fullText += s;
              }
            }
            const pointAt = (offset: number, isEnd: boolean) => {
              for (const entry of textNodes) {
                if (isEnd ? offset > entry.start && offset <= entry.end : offset >= entry.start && offset < entry.end) {
                  return { node: entry.node, offset: offset - entry.start };
                }
              }
              return null;
            };
            const distinctTops = (range: Range) => {
              const tops: number[] = [];
              for (const r of Array.from(range.getClientRects())) {
                if (r.width > 0.1 && r.height > 0.1 && !tops.some(t => Math.abs(t - r.top) < 2)) {
                  tops.push(r.top);
                }
              }
              return tops.length;
            };

            const fullRange = document.createRange();
            fullRange.selectNodeContents(roleEl);
            roleLines = distinctTops(fullRange);

            const wordRe = /\S+/g;
            let m: RegExpExecArray | null;
            while ((m = wordRe.exec(fullText)) !== null) {
              const startPt = pointAt(m.index, false);
              const endPt = pointAt(m.index + m[0].length, true);
              if (!startPt || !endPt) continue;
              const wr = document.createRange();
              wr.setStart(startPt.node, startPt.offset);
              wr.setEnd(endPt.node, endPt.offset);
              if (distinctTops(wr) > 1) splitWords.push(m[0]);
            }
          }

          const cardRect = card.getBoundingClientRect();
          let selectorRight: number | null = null;
          if (selectorEl) {
            const sr = document.createRange();
            sr.selectNodeContents(selectorEl);
            selectorRight = Math.max(
              selectorEl.getBoundingClientRect().right,
              ...Array.from(sr.getClientRects()).map(r => r.right)
            );
          }

          return {
            hasRoleEl: Boolean(roleEl),
            roleText: roleEl?.textContent?.trim() ?? '',
            roleLines,
            splitWords,
            hasSelectorEl: Boolean(selectorEl),
            selectorRight,
            cardRight: cardRect.right
          };
        });

        if (!res.hasRoleEl) {
          failing.push(`${where}: missing .os-comp-sel starting with "Your current role:"`);
        } else {
          if (mustWrap && res.roleLines < 2) {
            failing.push(`${where}: role line "${res.roleText}" took ${res.roleLines} line(s), expected >= 2`);
          }
          if (res.splitWords.length > 0) {
            failing.push(`${where}: role line (${res.roleLines} line(s)) split word(s): ${res.splitWords.join(', ')}`);
          }
        }
        if (!res.hasSelectorEl || res.selectorRight === null) {
          failing.push(`${where}: missing .os-comp-sel starting with "Selector:"`);
        } else if (res.selectorRight > res.cardRight + 0.5) {
          failing.push(`${where}: Selector line right ${res.selectorRight} passes Why card right ${res.cardRight}`);
        }
      };

      const checkFigmaPath = async (where: string) => {
        const figmaFile = '.luci/design/example-com.component.g-figma.design.md';
        const res = await page.evaluate((target) => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const rows = Array.from(root.querySelectorAll('[data-part="figma-rule-row"]'));
          for (const row of rows) {
            const sel = Array.from(row.querySelectorAll('.os-comp-sel')).find(
              el => (el.textContent ?? '').trim() === target
            );
            if (sel) {
              const sr = document.createRange();
              sr.selectNodeContents(sel);
              const maxRight = Math.max(
                sel.getBoundingClientRect().right,
                ...Array.from(sr.getClientRects()).map(r => r.right)
              );
              return { found: true, selRight: maxRight, rowRight: row.getBoundingClientRect().right };
            }
          }
          return { found: false, selRight: 0, rowRight: 0 };
        }, figmaFile);
        if (!res.found) {
          failing.push(`${where}: missing [data-part="figma-rule-row"] .os-comp-sel holding "${figmaFile}"`);
        } else if (res.selRight > res.rowRight + 0.5) {
          failing.push(`${where}: Figma rule path right ${res.selRight} passes row right ${res.rowRight}`);
        }
      };

      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        await checkWhy(`${theme} list card`, galleryRow('g-on'), false);

        await openGalleryPopover(page, 'g-on');
        await setGalleryTheme(page, theme);
        await checkWhy(`${theme} pin popover`, GALLERY_POPOVER, true);

        await openGalleryTab(page, 'figma');
        await setGalleryTheme(page, theme);
        await checkFigmaPath(`${theme} figma tab`);
      }

      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 10a-fix: the On spec badge is Collar Lime with a Charcoal icon and word, in the list card and the pin popover, light, dark and system', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const STATE_BADGE = '[data-part="on-spec-state"]';
    try {
      const checkOnSpec = async (where: string, scope: string) => {
        const [b, ...more] = await readGallery(page, scope, STATE_BADGE);
        if (!b) {
          failing.push(`${where}: missing On spec badge`);
          return;
        }
        if (more.length > 0) failing.push(`${where}: expected 1 badge, got ${more.length + 1}`);
        if (b.fill !== b.tokens['accent']) failing.push(`${where}: fill ${b.fill}, expected accent ${b.tokens['accent']}`);
        if (b.color !== b.tokens['on-accent']) failing.push(`${where}: word ${b.color}, expected on-accent ${b.tokens['on-accent']}`);
        if (!b.icon) {
          failing.push(`${where}: missing badge icon`);
        } else {
          if (b.icon.color !== b.tokens['on-accent']) failing.push(`${where}: icon ${b.icon.color}, expected on-accent ${b.tokens['on-accent']}`);
          if (b.icon.ratio < 8) failing.push(`${where}: icon contrast ${b.icon.ratio}:1 (needs 8:1)`);
        }
        if (b.ratio < 8) failing.push(`${where}: word contrast ${b.ratio}:1 (needs 8:1)`);
        failing.push(...badgeProblems(where, b));
      };

      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        await checkOnSpec(`${theme} list card g-on`, galleryRow('g-on'));

        const [drift] = await readGallery(page, galleryRow('g-drift'), STATE_BADGE);
        if (!drift) {
          failing.push(`${theme} list card g-drift: missing Drift badge`);
        } else {
          if (drift.fill !== drift.tokens['warning-100']) failing.push(`${theme} list card g-drift: fill ${drift.fill}, expected warning-100 ${drift.tokens['warning-100']}`);
          if (!drift.icon) failing.push(`${theme} list card g-drift: missing badge icon`);
          else if (drift.icon.color !== drift.tokens['warning-700']) failing.push(`${theme} list card g-drift: icon ${drift.icon.color}, expected warning-700 ${drift.tokens['warning-700']}`);
        }

        await openGalleryPopover(page, 'g-on');
        await setGalleryTheme(page, theme);
        await checkOnSpec(`${theme} pin popover g-on`, GALLERY_POPOVER);
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test S-14: every card has its title row first, dividers, and its own buttons in right-aligned rows at the bottom, in the list card and the pin popover', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const CARD_ACTIONS = ['why-rule', 'remove-rule-open', 'excuse-open', 'update-rule-open', 'send-back-open', 'add-rule', 'change-figma-match', 'open-figma-questions'];

    const checkCard = async (
      where: string,
      scope: string,
      opts: {
        topDivider: boolean;
        rows: readonly (readonly string[])[];
        decisionBarFirstRow?: boolean;
        challenged?: boolean;
      }
    ) => {
      const res = await page.evaluate(({ s, cardActions }) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(s) as HTMLElement | null;
        if (!card) return null;
        const cs = getComputedStyle(card);
        const contentRight = card.getBoundingClientRect().right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
        const children = Array.from(card.children) as HTMLElement[];
        const firstIsTop = Boolean(children[0]?.matches('.os-row-top'));
        const secondIsBadges = Boolean(children[1]?.matches('[data-part="on-spec-badges"]'));
        const thirdIsDivider = Boolean(children[2]?.matches('hr.os-group-divider'));

        let tailCount = 0;
        for (let i = children.length - 1; i >= 0; i--) {
          if (children[i]!.matches('div.os-group-actions')) tailCount++;
          else break;
        }
        const tailRows = tailCount > 0 ? children.slice(children.length - tailCount) : [];
        const beforeTail = tailCount > 0 ? children[children.length - tailCount - 1] ?? null : null;
        const dividerBeforeTail = Boolean(beforeTail?.matches('hr.os-group-divider'));

        const actionSet = new Set(cardActions);
        const allCardButtons = Array.from(card.querySelectorAll('button[data-action]'))
          .filter(b => actionSet.has(b.getAttribute('data-action') ?? ''));
        const strayButtons = allCardButtons
          .filter(b => !tailRows.some(r => r.contains(b)))
          .map(b => b.getAttribute('data-action') ?? '');

        const rowInfo = tailRows.map(row => {
          const btns = Array.from(row.querySelectorAll('button[data-action]')) as HTMLElement[];
          const lastBtn = btns[btns.length - 1] ?? null;
          return {
            part: row.getAttribute('data-part'),
            actions: btns.map(b => b.getAttribute('data-action') ?? ''),
            lastRight: lastBtn ? lastBtn.getBoundingClientRect().right : null
          };
        });

        const banner = card.querySelector('[data-part="challenge-banner"]') as HTMLElement | null;
        const bannerIdx = banner ? children.indexOf(banner) : -1;
        const beforeTailIdx = beforeTail ? children.indexOf(beforeTail) : -1;
        const contentIdx = children.findIndex(el =>
          el.matches('.os-on-spec-line, .os-diffs, [data-part="excuse-reason"], [data-part="variant-checked-as"], [data-part="widths-checked"], [data-part="width-not-checked-note"], [data-part="no-rule-reason"]')
        );
        const bannerButtons = banner
          ? Array.from(banner.querySelectorAll('button[data-action]')).map(b => b.getAttribute('data-action') ?? '')
          : [];

        return {
          contentRight,
          firstIsTop,
          secondIsBadges,
          thirdIsDivider,
          dividerBeforeTail,
          strayButtons,
          rowInfo,
          banner: banner ? {
            directChild: bannerIdx >= 0,
            afterContent: contentIdx >= 0 && bannerIdx > contentIdx,
            beforeBottomDivider: beforeTailIdx >= 0 && bannerIdx < beforeTailIdx,
            buttons: bannerButtons
          } : null
        };
      }, { s: scope, cardActions: CARD_ACTIONS });

      if (!res) {
        failing.push(`${where}: card not found (${scope})`);
        return;
      }
      if (!res.firstIsTop) failing.push(`${where}: first element child is not .os-row-top`);
      if (!res.secondIsBadges) failing.push(`${where}: second element child is not [data-part="on-spec-badges"]`);
      if (opts.topDivider && !res.thirdIsDivider) failing.push(`${where}: third element child is not hr.os-group-divider`);
      if (!opts.topDivider && res.thirdIsDivider) failing.push(`${where}: unexpected hr.os-group-divider after [data-part="on-spec-badges"]`);
      if (res.strayButtons.length > 0) failing.push(`${where}: card button(s) outside bottom div.os-group-actions: ${res.strayButtons.join(', ')}`);
      if (!res.dividerBeforeTail) failing.push(`${where}: missing bottom hr.os-group-divider right before div.os-group-actions`);

      const gotRows = res.rowInfo.map(r => r.actions);
      if (JSON.stringify(gotRows) !== JSON.stringify(opts.rows)) {
        failing.push(`${where}: action rows ${JSON.stringify(gotRows)}, expected ${JSON.stringify(opts.rows)}`);
      }
      if (opts.decisionBarFirstRow && res.rowInfo[0]?.part !== 'decision-bar') {
        failing.push(`${where}: first action row data-part="${res.rowInfo[0]?.part}", expected "decision-bar"`);
      }
      for (let i = 0; i < res.rowInfo.length; i++) {
        const r = res.rowInfo[i]!;
        if (r.lastRight === null) {
          failing.push(`${where}: action row ${i} has no buttons`);
        } else if (Math.abs(r.lastRight - res.contentRight) > 1) {
          failing.push(`${where}: action row ${i} last button right ${r.lastRight}, expected card content right ${res.contentRight}`);
        }
      }
      if (opts.challenged) {
        if (!res.banner) {
          failing.push(`${where}: missing challenge banner`);
        } else {
          if (!res.banner.directChild || !res.banner.afterContent || !res.banner.beforeBottomDivider) {
            failing.push(`${where}: challenge banner not placed after content and before bottom divider`);
          }
          if (JSON.stringify(res.banner.buttons) !== JSON.stringify(['challenge-update-rule', 'mark-reviewed'])) {
            failing.push(`${where}: challenge banner buttons ${JSON.stringify(res.banner.buttons)}`);
          }
        }
      }
    };

    const ruledRows = [['why-rule', 'remove-rule-open']] as const;
    const driftRows = [['excuse-open', 'update-rule-open', 'send-back-open'], ['why-rule', 'remove-rule-open']] as const;
    const initialCases: ReadonlyArray<{ id: string; label: string; topDivider: boolean; rows: readonly (readonly string[])[]; decisionBarFirstRow?: boolean }> = [
      { id: 'g-on', label: 'On spec', topDivider: true, rows: ruledRows },
      { id: 'g-drift', label: 'Drift', topDivider: true, rows: driftRows, decisionBarFirstRow: true },
      { id: 'g-norule', label: 'No rule', topDivider: true, rows: [['add-rule']] },
      { id: 'g-excused', label: 'Excused', topDivider: true, rows: ruledRows },
      { id: 'g-figma', label: 'Figma drift', topDivider: true, rows: driftRows, decisionBarFirstRow: true },
      { id: 'g-ambiguous', label: 'ambiguous No rule', topDivider: true, rows: [['change-figma-match']] }
    ];

    try {
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const c of initialCases) {
          await checkCard(`${theme} list card ${c.label}`, galleryRow(c.id), c);
        }
        for (const c of initialCases) {
          await openGalleryPopover(page, c.id);
          await setGalleryTheme(page, theme);
          await checkCard(`${theme} pin popover ${c.label}`, GALLERY_POPOVER, c);
        }
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }

      // Update gallery state for Width not checked (g-norule) and a challenged card (g-on)
      const AT = '2026-12-11T04:00:00.000Z';
      const mkComp = (id: string, name: string, state: SpecComponent['state'], more: Partial<SpecComponent> = {}): SpecComponent => ({
        id, name, selector: `#${id}`, page: '/', state,
        ruleFile: state === 'no-rule' ? null : `.luci/design/example-com.component.${id}.design.md`,
        checkedAt: AT, widthsChecked: [375, 1440], matches: 3, fixRounds: 0, needsHuman: false,
        differences: state === 'drift'
          ? [{ kind: 'style', part: 'container', property: 'padding', expected: '24px', actual: '12px', comment: 'padding 12px, rule says 24px', priority: 'medium' }]
          : [],
        ...more
      });
      const updatedComponents: SpecComponent[] = [
        mkComp('g-on', 'Primary button', 'on-spec'),
        mkComp('g-drift', 'Book button', 'drift'),
        mkComp('g-norule', 'Intro text', 'no-rule', {
          ruleFile: '.luci/design/example-com.component.g-norule.design.md',
          widthsChecked: [],
          reason: 'width-not-checked',
          note: "Not checked at 375px: Luci couldn't load this width. Not checked at 1440px: Luci couldn't load this width."
        }),
        mkComp('g-excused', 'Site nav', 'excused', { excuse: { reason: 'Kept for launch', role: 'Designer', at: AT } as SpecComponent['excuse'] }),
        mkComp('g-figma', 'Figma button', 'drift'),
        mkComp('g-ambiguous', 'Plan', 'no-rule', { reason: 'ambiguous-rule' })
      ];
      const updatedRulesMeta: Record<string, RuleMeta> = {
        'example-com.component.g-on.design.md': {
          origin: 'capture',
          originDetail: 'https://example.com',
          confirmedByRole: 'Designer',
          confirmedAt: AT,
          history: [
            { kind: 'created', role: 'Designer', at: AT },
            { kind: 'excuse', role: 'Designer', at: AT, reason: 'Challenge 1' },
            { kind: 'excuse', role: 'Designer', at: AT, reason: 'Challenge 2' },
            { kind: 'excuse', role: 'Designer', at: AT, reason: 'Challenge 3' }
          ]
        },
        'example-com.component.g-drift.design.md': {
          origin: 'capture', originDetail: 'https://example.com', confirmedByRole: 'Designer', confirmedAt: AT,
          history: [{ kind: 'created', role: 'Designer', at: AT }]
        },
        'example-com.component.g-norule.design.md': {
          origin: 'capture', originDetail: 'https://example.com', confirmedByRole: 'Designer', confirmedAt: AT,
          history: [{ kind: 'created', role: 'Designer', at: AT }]
        },
        'example-com.component.g-figma.design.md': {
          origin: 'figma', originDetail: 'https://www.figma.com/design/SampleFileKey12345678901?node-id=10-10', confirmedByRole: 'Designer', confirmedAt: AT,
          history: [{ kind: 'created', role: 'Designer', at: AT }]
        }
      };
      await page.evaluate(({ components, rulesMeta }) => {
        (window as unknown as { __handle: { update: (n: unknown) => void } }).__handle.update({
          state: { version: 1, taskKey: 'gallery', updatedAt: '2026-12-11T04:00:00.000Z', widths: [375, 1440], components },
          rulesMeta
        });
      }, { components: updatedComponents, rulesMeta: updatedRulesMeta });

      const updatedCases = [
        { id: 'g-norule', label: 'Width not checked', topDivider: true, rows: ruledRows, challenged: false },
        { id: 'g-on', label: 'Challenged', topDivider: true, rows: ruledRows, challenged: true }
      ] as const;

      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const c of updatedCases) {
          await checkCard(`${theme} list card ${c.label}`, galleryRow(c.id), c);
        }
        for (const c of updatedCases) {
          await openGalleryPopover(page, c.id);
          await setGalleryTheme(page, theme);
          await checkCard(`${theme} pin popover ${c.label}`, GALLERY_POPOVER, c);
        }
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }

      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 11 No rule divider: a plain No rule card has the same two dividers as every other card, in the list card and the pin popover, light, dark and system', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const IDS = ['g-excused', 'g-norule', 'g-ambiguous'] as const;
    type DividerSnap = {
      className: string;
      height: string;
      borderTopWidth: string;
      borderTopStyle: string;
      borderTopColor: string;
      backgroundColor: string;
      marginTop: string;
      marginBottom: string;
    };
    const DIVIDER_PROPS: ReadonlyArray<keyof DividerSnap> = [
      'className',
      'height',
      'borderTopWidth',
      'borderTopStyle',
      'borderTopColor',
      'backgroundColor',
      'marginTop',
      'marginBottom'
    ];

    const readDividers = (scope: string) =>
      page.evaluate((s) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(s) as HTMLElement | null;
        if (!card) return null;
        const children = Array.from(card.children) as HTMLElement[];
        const badgesIdx = children.findIndex(el => el.matches('[data-part="on-spec-badges"]'));
        const firstAfterBadges = badgesIdx >= 0 && Boolean(children[badgesIdx + 1]?.matches('hr.os-group-divider'));
        const hrs = children.filter((el): el is HTMLHRElement => el.tagName.toLowerCase() === 'hr');
        const dividers = hrs.map(hr => {
          const cs = getComputedStyle(hr);
          return {
            className: hr.className,
            height: cs.height,
            borderTopWidth: cs.borderTopWidth,
            borderTopStyle: cs.borderTopStyle,
            borderTopColor: cs.borderTopColor,
            backgroundColor: cs.backgroundColor,
            marginTop: cs.marginTop,
            marginBottom: cs.marginBottom
          };
        });
        return { hrCount: hrs.length, firstAfterBadges, dividers };
      }, scope);

    const checkPlace = (
      where: string,
      snaps: Record<(typeof IDS)[number], Awaited<ReturnType<typeof readDividers>>>
    ) => {
      for (const id of IDS) {
        const res = snaps[id];
        if (!res) {
          failing.push(`${where} ${id}: card not found`);
          continue;
        }
        if (res.hrCount !== 2) {
          failing.push(`${where} ${id}: expected 2 direct child hr dividers, got ${res.hrCount}`);
        }
        if (!res.firstAfterBadges) {
          failing.push(`${where} ${id}: element right after [data-part="on-spec-badges"] is not hr.os-group-divider`);
        }
      }
      const ref = snaps['g-excused']?.dividers[0];
      if (!ref) return;
      for (const id of ['g-norule', 'g-ambiguous'] as const) {
        const res = snaps[id];
        if (!res) continue;
        res.dividers.forEach((div, idx) => {
          for (const prop of DIVIDER_PROPS) {
            if (div[prop] !== ref[prop]) {
              failing.push(`${where} ${id} divider[${idx}] ${prop}: ${JSON.stringify(div[prop])}, expected ${JSON.stringify(ref[prop])} (matching g-excused)`);
            }
          }
        });
      }
    };

    try {
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        const listSnaps = {
          'g-excused': await readDividers(galleryRow('g-excused')),
          'g-norule': await readDividers(galleryRow('g-norule')),
          'g-ambiguous': await readDividers(galleryRow('g-ambiguous'))
        };
        checkPlace(`${theme} list card`, listSnaps);

        const popoverSnaps = {} as Record<(typeof IDS)[number], Awaited<ReturnType<typeof readDividers>>>;
        for (const id of IDS) {
          await openGalleryPopover(page, id);
          await setGalleryTheme(page, theme);
          popoverSnaps[id] = await readDividers(GALLERY_POPOVER);
        }
        checkPlace(`${theme} pin popover`, popoverSnaps);
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }

      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test S-14: an open box sits just above the card\'s bottom button row, in the list card and the pin popover', async () => {
    const failing: string[] = [];
    const CARD_ACTIONS = ['why-rule', 'remove-rule-open', 'excuse-open', 'update-rule-open', 'send-back-open', 'add-rule', 'change-figma-match', 'open-figma-questions'];

    const checkBoxPlacement = async (page: import('playwright').Page, where: string, scope: string, box: string) => {
      const res = await page.evaluate(({ s, b, cardActions }) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(s) as HTMLElement | null;
        if (!card) return { error: 'card not found' };
        const boxEl = card.querySelector(`[data-part="${b}"]`) as HTMLElement | null;
        if (!boxEl) return { error: `${b} not found` };
        const children = Array.from(card.children) as HTMLElement[];
        const idx = children.indexOf(boxEl);
        if (idx < 0) return { error: `${b} is not a direct child of the card` };
        const after = children.slice(idx + 1);
        const actionSet = new Set(cardActions);
        const hasCardButtons = Array.from(card.querySelectorAll('button[data-action]'))
          .some(btn => actionSet.has(btn.getAttribute('data-action') ?? ''));
        return {
          hasCardButtons,
          afterTags: after.map(el => `${el.tagName.toLowerCase()}${el.className ? '.' + el.className.split(/\s+/).join('.') : ''}`)
        };
      }, { s: scope, b: box, cardActions: CARD_ACTIONS });

      if ('error' in res) {
        failing.push(`${where} ${box}: ${res.error}`);
        return;
      }
      if (!res.hasCardButtons) {
        if (res.afterTags.length !== 0) {
          failing.push(`${where} ${box}: card has no buttons, expected box to be last child, found after: ${res.afterTags.join(', ')}`);
        }
      } else {
        const valid = res.afterTags.length >= 2
          && res.afterTags[0]!.startsWith('hr.') && res.afterTags[0]!.includes('os-group-divider')
          && res.afterTags.slice(1).every(t => t.startsWith('div.') && t.includes('os-group-actions'));
        if (!valid) {
          failing.push(`${where} ${box}: expected [hr.os-group-divider, ...div.os-group-actions] after box, got ${JSON.stringify(res.afterTags)}`);
        }
      }
    };

    for (const { id, action, box } of GALLERY_BOXES) {
      const page = await openOnSpecGallery(browser, galleryBundle);
      try {
        await openGalleryTab(page, 'on-spec');
        await page.locator(`${galleryRow(id)} [data-action="${action}"]`).click();
        await page.locator(`${galleryRow(id)} [data-part="${box}"]`).waitFor();
        for (const theme of GALLERY_THEMES) {
          await setGalleryTheme(page, theme);
          await checkBoxPlacement(page, `${theme} list card (${id})`, galleryRow(id), box);
        }
        await openGalleryPopover(page, id);
        const inPopover = page.locator(`${GALLERY_POPOVER} [data-part="${box}"]`);
        if ((await inPopover.count()) === 0) await page.locator(`${GALLERY_POPOVER} [data-action="${action}"]`).click();
        await inPopover.waitFor();
        for (const theme of GALLERY_THEMES) {
          await setGalleryTheme(page, theme);
          await checkBoxPlacement(page, `${theme} pin popover (${id})`, GALLERY_POPOVER, box);
        }
      } finally {
        await page.context().close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-14: Moved along and shared rows put their buttons in a right-aligned row, and grouped Changes rows keep their buttons on one line', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const LONG_FILE = 'src/components/membership/plans/StudioMembershipPlanSelectionCard.css';
    const change = (n: string) => ({ selector: `#g-${n}`, structuralKey: `k-${n}` });
    const classificationWithShared: BlinkClassificationResult = {
      status: 'side-effects',
      summaryLine: null,
      changesNotChecked: true,
      partlyChecked: false,
      canShowCleanLine: false,
      sideEffects: ['card-1', 'card-2'].map(n => ({ ...change(n), kind: 'rule' as const, name: 'Card', component: 'Card', reason: BLINK_TEXT.sharedComponentM1('Card'), descendantCount: 0 })),
      askedFor: ['btn-1', 'btn-2'].map(n => ({ ...change(n), name: 'Button' })),
      movedAlong: [{ ...change('moved'), name: 'Helper caption', reason: BLINK_TEXT.movedReason('Button', '8px down'), causeName: 'Button' }],
      externalNotChecked: [],
      unattributedNotChecked: [{ ...change('untraced'), name: 'Untraced', untracedFile: LONG_FILE }],
      sharedPageChanges: [{ selector: '#g-untraced', structuralKey: 'k-shared', name: 'Shared banner', sourceFile: 'src/styles/tokens.css' }],
      itemMetaByKey: Object.fromEntries([
        ...['card-1', 'card-2'].map(n => [`k-${n}`, { component: 'Card', componentRoot: true, changeSummary: 'border-top-width 1px → 2px, border-right-width 1px → 2px, background-color rgb(255, 255, 255) → rgb(219, 234, 254)' }]),
        ...['btn-1', 'btn-2'].map(n => [`k-${n}`, { component: 'Button', componentRoot: true, changeSummary: 'padding 8px 14px → 10px 18px' }])
      ])
    };

    try {
      await page.evaluate((classification) => {
        (window as unknown as { __handle: { update: (n: unknown) => void } }).__handle.update({
          blink: { enabled: true, supported: true, editTrackingActive: true, classification }
        });
      }, classificationWithShared);
      await openGalleryTab(page, 'changes');

      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const res = await page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const checkFlatRows = (listSel: string) => {
            const rows = Array.from(root.querySelectorAll(`${listSel} > [data-part="changes-row"]`)) as HTMLElement[];
            return rows.map((row, idx) => {
              const cs = getComputedStyle(row);
              const contentRight = row.getBoundingClientRect().right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);
              const last = row.lastElementChild as HTMLElement | null;
              const lastIsGroupActions = Boolean(last?.matches('div.os-group-actions'));
              const btns = lastIsGroupActions ? Array.from(last!.querySelectorAll('button[data-action]')) as HTMLElement[] : [];
              const actions = btns.map(b => b.getAttribute('data-action') ?? '');
              const lastBtn = btns[btns.length - 1] ?? null;
              return {
                idx,
                lastIsGroupActions,
                actions,
                leftoverOsActions: row.querySelectorAll('.os-actions').length,
                lastRight: lastBtn ? lastBtn.getBoundingClientRect().right : null,
                contentRight
              };
            });
          };

          const groups = Array.from(root.querySelectorAll('.os-changes-group')) as HTMLElement[];
          const grouped = groups.map((g, idx) => {
            const actionsEl = g.querySelector('div.os-group-actions');
            const tops = actionsEl
              ? Array.from(actionsEl.querySelectorAll('button')).map(b => b.getBoundingClientRect().top)
              : [];
            return { idx, hasGroupActions: Boolean(actionsEl), tops };
          });

          return {
            movedAlong: checkFlatRows('[data-part="changes-moved-along-list"]'),
            shared: checkFlatRows('[data-part="changes-shared-changes-list"]'),
            grouped
          };
        });

        for (const [kind, rows] of [['Moved along', res.movedAlong], ['Shared', res.shared]] as const) {
          if (rows.length === 0) {
            failing.push(`${theme} ${kind}: no rows rendered`);
          }
          for (const r of rows) {
            const at = `${theme} ${kind} row ${r.idx}`;
            if (!r.lastIsGroupActions) failing.push(`${at}: last element child is not div.os-group-actions`);
            if (JSON.stringify(r.actions) !== JSON.stringify(['blink-show-on-page', 'blink-peek'])) {
              failing.push(`${at}: actions ${JSON.stringify(r.actions)}, expected ["blink-show-on-page","blink-peek"]`);
            }
            if (r.leftoverOsActions !== 0) failing.push(`${at}: ${r.leftoverOsActions} .os-actions left in row`);
            if (r.lastRight === null) failing.push(`${at}: missing buttons`);
            else if (Math.abs(r.lastRight - r.contentRight) > 1) {
              failing.push(`${at}: last button right ${r.lastRight}, expected row content right ${r.contentRight}`);
            }
          }
        }

        if (res.grouped.length === 0) failing.push(`${theme} grouped: no .os-changes-group rows rendered`);
        for (const g of res.grouped) {
          const at = `${theme} grouped row ${g.idx}`;
          if (!g.hasGroupActions || g.tops.length === 0) {
            failing.push(`${at}: missing div.os-group-actions buttons`);
          } else {
            const firstTop = g.tops[0]!;
            if (g.tops.some(t => Math.abs(t - firstTop) > 1)) {
              failing.push(`${at}: buttons wrapped onto multiple lines (tops: ${g.tops.join(', ')})`);
            }
          }
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 10b-fix badges: every card shows its badges in a left-aligned row under the title and description, and the popover Close stays top-right on the title row, in the list card and the pin popover, light, dark and system', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const CARDS: ReadonlyArray<{ id: string; badges: readonly string[] }> = [
      { id: 'g-on', badges: ['on-spec-state'] },
      { id: 'g-drift', badges: ['on-spec-state'] },
      { id: 'g-norule', badges: ['on-spec-state'] },
      { id: 'g-excused', badges: ['on-spec-state'] },
      { id: 'g-ambiguous', badges: ['on-spec-state'] },
      { id: 'g-figma', badges: ['imported', 'local-override', 'on-spec-state'] }
    ];

    const checkCard = async (where: string, scope: string, expectedBadges: readonly string[], isPopover: boolean) => {
      const res = await page.evaluate((s) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(s) as HTMLElement | null;
        if (!card) return null;

        const cs = getComputedStyle(card);
        const cardRect = card.getBoundingClientRect();
        const contentLeft = cardRect.left + parseFloat(cs.borderLeftWidth) + parseFloat(cs.paddingLeft);
        const contentRight = cardRect.right - parseFloat(cs.borderRightWidth) - parseFloat(cs.paddingRight);

        const children = Array.from(card.children) as HTMLElement[];
        const topEl = children[0]?.matches('.os-row-top') ? children[0]! : null;
        const badgesRow = children[1]?.matches('[data-part="on-spec-badges"]') ? children[1]! : null;

        const topStrayBadges = topEl
          ? Array.from(topEl.querySelectorAll('.os-badge, .fg-chip')).map(
              el => el.getAttribute('data-kind') ?? el.getAttribute('data-part') ?? el.className
            )
          : [];

        const metaEl = (topEl?.querySelector('.os-comp-meta') as HTMLElement | null) ?? null;
        const nameEl = (topEl?.querySelector('.os-comp-name') as HTMLElement | null) ?? null;

        let badgesInfo: {
          actualKeys: string[];
          nonBadgeChildren: number;
          justifyContent: string;
          scrollWidth: number;
          clientWidth: number;
          top: number;
          items: Array<{ key: string; top: number; left: number; right: number }>;
        } | null = null;

        if (badgesRow) {
          const allChildren = Array.from(badgesRow.children) as HTMLElement[];
          const badgeChildren = allChildren.filter(el => el.matches('.os-badge, .fg-chip'));
          const keyOf = (el: HTMLElement) =>
            el.matches('.fg-chip') ? (el.getAttribute('data-kind') ?? '') : (el.getAttribute('data-part') ?? '');
          badgesInfo = {
            actualKeys: badgeChildren.map(keyOf),
            nonBadgeChildren: allChildren.length - badgeChildren.length,
            justifyContent: getComputedStyle(badgesRow).justifyContent,
            scrollWidth: badgesRow.scrollWidth,
            clientWidth: badgesRow.clientWidth,
            top: badgesRow.getBoundingClientRect().top,
            items: badgeChildren.map(el => {
              const r = el.getBoundingClientRect();
              return { key: keyOf(el), top: r.top, left: r.left, right: r.right };
            })
          };
        }

        const closes = Array.from(card.querySelectorAll('[data-action="close-popover"]')) as HTMLElement[];
        const closeEl = closes[0] ?? null;
        const closeRect = closeEl ? closeEl.getBoundingClientRect() : null;
        const nameRect = nameEl ? nameEl.getBoundingClientRect() : null;
        const metaRect = metaEl ? metaEl.getBoundingClientRect() : null;

        const overflowOffenders: string[] = [];
        for (const el of Array.from(card.querySelectorAll('*'))) {
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0 || getComputedStyle(el).visibility === 'hidden') continue;
          const tol = el.matches('button.os-comp-link') ? 4 : 0.5;
          if (r.right > contentRight + tol || r.left < contentLeft - tol) {
            const rawClass = el.getAttribute('class')?.trim() ?? '';
            const cls = rawClass ? `.${rawClass.replace(/\s+/g, '.')}` : '';
            const part = el.getAttribute('data-part');
            const action = el.getAttribute('data-action');
            const who = [
              `${el.tagName.toLowerCase()}${cls}`,
              part ? `data-part="${part}"` : '',
              action ? `data-action="${action}"` : ''
            ].filter(Boolean).join(' ');
            if (r.right > contentRight + tol) {
              overflowOffenders.push(`${who} right ${r.right} > card content right ${contentRight}`);
            }
            if (r.left < contentLeft - tol) {
              overflowOffenders.push(`${who} left ${r.left} < card content left ${contentLeft}`);
            }
          }
        }

        return {
          contentLeft,
          contentRight,
          overflowOffenders,
          firstChildDesc: children[0] ? `${children[0].tagName.toLowerCase()}.${Array.from(children[0].classList).join('.')}` : null,
          secondChildDesc: children[1] ? (children[1].getAttribute('data-part') ?? `${children[1].tagName.toLowerCase()}.${Array.from(children[1].classList).join('.')}`) : null,
          firstIsTop: Boolean(topEl),
          secondIsBadges: Boolean(badgesRow),
          topStrayBadges,
          metaBottom: metaRect ? metaRect.bottom : null,
          nameTop: nameRect ? nameRect.top : null,
          nameBottom: nameRect ? nameRect.bottom : null,
          badgesInfo,
          closeCount: closes.length,
          closeInTop: Boolean(topEl && closeEl && topEl.contains(closeEl)),
          closeRect: closeRect ? { top: closeRect.top, bottom: closeRect.bottom, right: closeRect.right } : null
        };
      }, scope);

      if (!res) {
        failing.push(`${where}: card not found (${scope})`);
        return;
      }

      if (!res.firstIsTop) failing.push(`${where}: first element child is ${res.firstChildDesc}, expected .os-row-top`);
      if (!res.secondIsBadges) failing.push(`${where}: second element child is ${res.secondChildDesc}, expected [data-part="on-spec-badges"]`);
      if (res.topStrayBadges.length > 0) {
        failing.push(`${where}: .os-row-top still contains badge(s): ${res.topStrayBadges.join(', ')}`);
      }

      if (res.badgesInfo) {
        if (res.badgesInfo.nonBadgeChildren > 0) {
          failing.push(`${where}: [data-part="on-spec-badges"] has ${res.badgesInfo.nonBadgeChildren} non-badge child(ren)`);
        }
        if (JSON.stringify(res.badgesInfo.actualKeys) !== JSON.stringify(expectedBadges)) {
          failing.push(`${where}: badges ${JSON.stringify(res.badgesInfo.actualKeys)}, expected ${JSON.stringify(expectedBadges)}`);
        }
        if (res.metaBottom === null) {
          failing.push(`${where}: missing .os-row-top .os-comp-meta`);
        } else if (res.badgesInfo.top < res.metaBottom - 0.5) {
          failing.push(`${where}: badges row top ${res.badgesInfo.top} is above .os-comp-meta bottom ${res.metaBottom}`);
        }
        // Chrome 161 calls flex-start "flow-start", for the same place
        if (!['flex-start', 'normal'].includes(normalizeFlowAlignment('justify-content', res.badgesInfo.justifyContent))) {
          failing.push(`${where}: badges row justify-content is ${res.badgesInfo.justifyContent}, expected flex-start or normal`);
        }
        for (const item of res.badgesInfo.items) {
          const startsLine = !res.badgesInfo.items.some(
            other => other !== item && Math.abs(other.top - item.top) <= 1 && other.left < item.left
          );
          if (startsLine && Math.abs(item.left - res.contentLeft) > 1) {
            failing.push(`${where}: line-start badge ${item.key} left ${item.left}, expected card content left ${res.contentLeft}`);
          }
          if (item.right > res.contentRight + 0.5) {
            failing.push(`${where}: badge ${item.key} right ${item.right} passes card content right ${res.contentRight}`);
          }
        }
        if (res.badgesInfo.scrollWidth > res.badgesInfo.clientWidth) {
          failing.push(`${where}: badges row overflows (${res.badgesInfo.scrollWidth} > ${res.badgesInfo.clientWidth})`);
        }
      }

      for (const offender of res.overflowOffenders) {
        failing.push(`${where}: visible element overflows (${offender})`);
      }
      const looks = await readGallery(page, scope, '[data-part="on-spec-badges"] :is(.os-badge, .fg-chip)');
      for (const b of looks) failing.push(...badgeProblems(where, b));

      if (!isPopover) {
        if (res.closeCount !== 0) failing.push(`${where}: expected 0 [data-action="close-popover"], got ${res.closeCount}`);
      } else {
        if (res.closeCount !== 1) {
          failing.push(`${where}: expected 1 [data-action="close-popover"], got ${res.closeCount}`);
        } else if (res.closeRect) {
          if (!res.closeInTop) failing.push(`${where}: [data-action="close-popover"] is not inside .os-row-top`);
          if (Math.abs(res.closeRect.right - res.contentRight) > 1) {
            failing.push(`${where}: close-popover right ${res.closeRect.right}, expected card content right ${res.contentRight}`);
          }
          if (res.nameTop === null || res.nameBottom === null) {
            failing.push(`${where}: missing .os-row-top .os-comp-name`);
          } else if (!(res.closeRect.top < res.nameBottom && res.closeRect.bottom > res.nameTop)) {
            failing.push(`${where}: close-popover (${res.closeRect.top}..${res.closeRect.bottom}) does not overlap .os-comp-name (${res.nameTop}..${res.nameBottom})`);
          }
          if (res.badgesInfo && res.closeRect.bottom > res.badgesInfo.top + 0.5) {
            failing.push(`${where}: close-popover bottom ${res.closeRect.bottom} is below badges row top ${res.badgesInfo.top}`);
          }
        }
      }
    };

    try {
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const c of CARDS) {
          await checkCard(`${theme} list card ${c.id}`, galleryRow(c.id), c.badges, false);
        }
        for (const c of CARDS) {
          await openGalleryPopover(page, c.id);
          await setGalleryTheme(page, theme);
          await checkCard(`${theme} pin popover ${c.id}`, GALLERY_POPOVER, c.badges, true);
        }
        await openGalleryPopover(page, 'g-figma');
        await setGalleryTheme(page, theme);
        await page.evaluate((sel) => {
          const pop = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector(sel) as HTMLElement | null;
          if (pop) pop.style.width = '296px';
        }, GALLERY_POPOVER);
        await page.waitForTimeout(100);
        await checkCard(`${theme} pin popover (296px) g-figma`, GALLERY_POPOVER, ['imported', 'local-override', 'on-spec-state'], true);
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
        await page.locator(GALLERY_POPOVER).waitFor({ state: 'detached' });
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 10b-fix2 title: every On spec card shows one title line, name | "page text", or the name alone with no page text, wrapping between words, in the list card and the pin popover, and the pin label matches, light, dark and system', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const AT = '2026-12-11T04:00:00.000Z';
    const mkComp = (id: string, name: string, state: SpecComponent['state'], more: Partial<SpecComponent> = {}): SpecComponent => ({
      id, name, selector: `#${id}`, page: '/', state,
      ruleFile: state === 'no-rule' ? null : `.luci/design/example-com.component.${id}.design.md`,
      checkedAt: AT, widthsChecked: [375, 1440], matches: 3, fixRounds: 0, needsHuman: false,
      differences: state === 'drift'
        ? [{ kind: 'style', part: 'container', property: 'padding', expected: '24px', actual: '12px', comment: 'padding 12px, rule says 24px', priority: 'medium' }]
        : [],
      ...more
    });
    const makeGalleryComponents = (driftName: string): SpecComponent[] => [
      mkComp('g-on', 'Primary button', 'on-spec'),
      mkComp('g-drift', driftName, 'drift'),
      mkComp('g-norule', 'Intro text', 'no-rule'),
      mkComp('g-excused', 'Site nav', 'excused', { excuse: { reason: 'Kept for launch', role: 'Designer', at: AT } as SpecComponent['excuse'] }),
      mkComp('g-figma', 'Figma button', 'drift'),
      mkComp('g-ambiguous', 'Plan', 'no-rule', { reason: 'ambiguous-rule' })
    ];

    const CARDS: ReadonlyArray<{ id: string; expectedTitle: string }> = [
      { id: 'g-on', expectedTitle: 'Primary button | "Buy now"' },
      { id: 'g-drift', expectedTitle: 'Book button | "Book a bench"' },
      { id: 'g-norule', expectedTitle: 'Intro text' },
      { id: 'g-excused', expectedTitle: 'Site nav' },
      { id: 'g-figma', expectedTitle: 'Figma button' },
      { id: 'g-ambiguous', expectedTitle: 'Plan' }
    ];

    const checkCardTitle = async (where: string, scope: string, id: string, expectedTitle: string, checkPin: boolean) => {
      const res = await page.evaluate(({ s, compId, needPin }) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(s) as HTMLElement | null;
        if (!card) return null;

        const meta = card.querySelector('.os-row-top .os-comp-meta') as HTMLElement | null;
        const names = meta ? (Array.from(meta.querySelectorAll('.os-comp-name')) as HTMLElement[]) : [];
        const nameEl = names[0] ?? null;
        const snippetCount = card.querySelectorAll('.os-comp-snippet').length;

        const extraVisibleText: string[] = [];
        if (meta) {
          for (const el of Array.from(meta.querySelectorAll('*')) as HTMLElement[]) {
            if (nameEl && (el.contains(nameEl) || nameEl.contains(el))) continue;
            const r = el.getBoundingClientRect();
            const text = (el.textContent ?? '').trim();
            if (r.width > 0 && r.height > 0 && getComputedStyle(el).visibility !== 'hidden' && text.length > 0) {
              extraVisibleText.push(`${el.tagName.toLowerCase()}${el.className ? '.' + el.className.trim().replace(/\s+/g, '.') : ''} "${text}"`);
            }
          }
          const containers: HTMLElement[] = [meta];
          for (const el of Array.from(meta.querySelectorAll('*')) as HTMLElement[]) {
            if (nameEl && el !== nameEl && el.contains(nameEl)) containers.push(el);
          }
          for (const container of containers) {
            for (const child of Array.from(container.childNodes)) {
              if (child.nodeType !== Node.TEXT_NODE) continue;
              const text = (child.textContent ?? '').trim();
              if (!text) continue;
              const range = document.createRange();
              range.selectNodeContents(child);
              const rects = Array.from(range.getClientRects());
              if (rects.some(r => r.width > 0 && r.height > 0)) {
                extraVisibleText.push(`#text "${text}"`);
              }
            }
          }
        }

        let nameHeight: number | null = null;
        let lineHeight: number | null = null;
        if (nameEl) {
          nameHeight = nameEl.getBoundingClientRect().height;
          lineHeight = parseFloat(getComputedStyle(nameEl).lineHeight);
        }

        let pinInfo: { found: boolean; ariaLabel: string | null; title: string | null; badgeWord: string | null } | null = null;
        if (needPin) {
          const badgeEl = card.querySelector('[data-part="on-spec-state"]') as HTMLElement | null;
          const pinEl = root.querySelector(`[data-part="on-spec-pin"][data-component-id="${compId}"]`) as HTMLElement | null;
          pinInfo = {
            found: Boolean(pinEl),
            ariaLabel: pinEl?.getAttribute('aria-label') ?? null,
            title: pinEl?.getAttribute('title') ?? null,
            badgeWord: badgeEl ? (badgeEl.textContent ?? '').trim() : null
          };
        }

        return {
          hasMeta: Boolean(meta),
          nameCount: names.length,
          nameText: nameEl?.textContent ?? null,
          snippetCount,
          extraVisibleText,
          nameHeight,
          lineHeight,
          pinInfo
        };
      }, { s: scope, compId: id, needPin: checkPin });

      if (!res) {
        failing.push(`${where}: card not found (${scope})`);
        return;
      }
      if (!res.hasMeta) {
        failing.push(`${where}: missing .os-row-top .os-comp-meta`);
      } else {
        if (res.nameCount !== 1) {
          failing.push(`${where}: expected 1 .os-comp-name inside .os-row-top .os-comp-meta, got ${res.nameCount}`);
        }
        if (res.nameText !== expectedTitle) {
          failing.push(`${where}: .os-comp-name textContent ${JSON.stringify(res.nameText)}, expected ${JSON.stringify(expectedTitle)}`);
        }
        if (res.extraVisibleText.length > 0) {
          failing.push(`${where}: unexpected visible text element(s) inside .os-comp-meta: ${res.extraVisibleText.join(', ')}`);
        }
        if (res.nameHeight === null || res.lineHeight === null || !Number.isFinite(res.lineHeight)) {
          failing.push(`${where}: could not measure .os-comp-name height (${res.nameHeight}) or line-height (${res.lineHeight})`);
        } else if (res.nameHeight > res.lineHeight + 0.5) {
          failing.push(`${where}: .os-comp-name height ${res.nameHeight} exceeds single line-height ${res.lineHeight} + 0.5`);
        }
      }
      if (res.snippetCount !== 0) {
        failing.push(`${where}: found ${res.snippetCount} .os-comp-snippet element(s), expected 0`);
      }
      if (res.pinInfo) {
        if (!res.pinInfo.badgeWord) {
          failing.push(`${where}: missing [data-part="on-spec-state"] badge text`);
        } else if (!res.pinInfo.found) {
          failing.push(`${where}: missing pin [data-part="on-spec-pin"][data-component-id="${id}"]`);
        } else {
          const expectedPinLabel = `${expectedTitle}: ${res.pinInfo.badgeWord}`;
          if (res.pinInfo.ariaLabel !== expectedPinLabel) {
            failing.push(`${where}: pin aria-label ${JSON.stringify(res.pinInfo.ariaLabel)}, expected ${JSON.stringify(expectedPinLabel)}`);
          }
          if (res.pinInfo.title !== expectedPinLabel) {
            failing.push(`${where}: pin title ${JSON.stringify(res.pinInfo.title)}, expected ${JSON.stringify(expectedPinLabel)}`);
          }
        }
      }
    };

    try {
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'on-spec');
        await setGalleryTheme(page, theme);
        for (const c of CARDS) {
          await checkCardTitle(`${theme} list card ${c.id}`, galleryRow(c.id), c.id, c.expectedTitle, true);
        }
        for (const c of CARDS) {
          await openGalleryPopover(page, c.id);
          await setGalleryTheme(page, theme);
          await checkCardTitle(`${theme} pin popover ${c.id}`, GALLERY_POPOVER, c.id, c.expectedTitle, false);
        }
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
        await page.locator(GALLERY_POPOVER).waitFor({ state: 'detached' });
      }

      const LONG_NAME = 'Studio membership booking button';
      const LONG_TEXT = 'Reserve a quiet studio bench';
      const LONG_TITLE = `${LONG_NAME} | "${LONG_TEXT}"`;

      await openGalleryTab(page, 'on-spec');
      await page.evaluate(({ text, components }) => {
        const el = document.getElementById('g-drift');
        if (el) el.textContent = text;
        (window as unknown as { __handle: { update: (n: unknown) => void } }).__handle.update({
          state: { version: 1, taskKey: 'gallery', updatedAt: '2026-12-11T04:00:00.000Z', widths: [375, 1440], components }
        });
      }, { text: LONG_TEXT, components: makeGalleryComponents(LONG_NAME) });

      await expect.poll(async () => page.evaluate((sel) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        return root.querySelector(`${sel} .os-comp-name`)?.textContent ?? '';
      }, galleryRow('g-drift'))).toBe(LONG_TITLE);

      for (const theme of GALLERY_THEMES) {
        await openGalleryPopover(page, 'g-drift');
        await setGalleryTheme(page, theme);
        await page.evaluate((sel) => {
          const pop = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector(sel) as HTMLElement | null;
          if (pop) pop.style.width = '296px';
        }, GALLERY_POPOVER);
        await page.waitForTimeout(100);

        const longRes = await page.evaluate((sel) => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const card = root.querySelector(sel) as HTMLElement | null;
          if (!card) return null;
          const nameEl = card.querySelector('.os-row-top .os-comp-meta .os-comp-name') as HTMLElement | null;
          if (!nameEl) return { hasName: false as const };

          const cardCs = getComputedStyle(card);
          const contentRight = card.getBoundingClientRect().right - parseFloat(cardCs.borderRightWidth) - parseFloat(cardCs.paddingRight);
          const nameRect = nameEl.getBoundingClientRect();
          const nameCs = getComputedStyle(nameEl);
          const lineHeight = parseFloat(nameCs.lineHeight);

          const textNodes: { node: Text; start: number; end: number }[] = [];
          const walker = document.createTreeWalker(nameEl, NodeFilter.SHOW_TEXT);
          let fullText = '';
          let cur: Node | null;
          while ((cur = walker.nextNode())) {
            const s = cur.textContent ?? '';
            if (s.length > 0) {
              textNodes.push({ node: cur as Text, start: fullText.length, end: fullText.length + s.length });
              fullText += s;
            }
          }
          const pointAt = (offset: number, isEnd: boolean) => {
            for (const entry of textNodes) {
              if (isEnd ? offset > entry.start && offset <= entry.end : offset >= entry.start && offset < entry.end) {
                return { node: entry.node, offset: offset - entry.start };
              }
            }
            return null;
          };

          const wordFailures: string[] = [];
          let pos = 0;
          for (const word of fullText.split(' ')) {
            const start = pos;
            const end = pos + word.length;
            pos = end + 1;
            if (!word) continue;
            const startPt = pointAt(start, false);
            const endPt = pointAt(end, true);
            if (!startPt || !endPt) {
              wordFailures.push(`${JSON.stringify(word)} (missing text range)`);
              continue;
            }
            const wr = document.createRange();
            wr.setStart(startPt.node, startPt.offset);
            wr.setEnd(endPt.node, endPt.offset);
            const nonEmptyRects = Array.from(wr.getClientRects()).filter(r => r.width > 0);
            if (nonEmptyRects.length !== 1) {
              wordFailures.push(`${JSON.stringify(word)} (${nonEmptyRects.length} rects)`);
            }
          }

          return {
            hasName: true as const,
            textContent: nameEl.textContent ?? '',
            height: nameRect.height,
            lineHeight,
            scrollWidth: nameEl.scrollWidth,
            clientWidth: nameEl.clientWidth,
            nameRight: nameRect.right,
            contentRight,
            textOverflow: nameCs.textOverflow,
            overflowX: nameCs.overflowX,
            wordFailures
          };
        }, GALLERY_POPOVER);

        const where = `${theme} pin popover (296px) g-drift`;
        if (!longRes) {
          failing.push(`${where}: card not found`);
        } else if (!longRes.hasName) {
          failing.push(`${where}: missing .os-comp-name`);
        } else {
          if (longRes.textContent !== LONG_TITLE) {
            failing.push(`${where}: .os-comp-name textContent ${JSON.stringify(longRes.textContent)}, expected ${JSON.stringify(LONG_TITLE)}`);
          }
          if (!Number.isFinite(longRes.lineHeight) || longRes.height <= longRes.lineHeight + 0.5) {
            failing.push(`${where}: .os-comp-name height ${longRes.height} did not wrap past line-height ${longRes.lineHeight} + 0.5`);
          }
          if (longRes.scrollWidth > longRes.clientWidth) {
            failing.push(`${where}: .os-comp-name scrollWidth ${longRes.scrollWidth} > clientWidth ${longRes.clientWidth}`);
          }
          if (longRes.nameRight > longRes.contentRight + 0.5) {
            failing.push(`${where}: .os-comp-name right ${longRes.nameRight} > card content right ${longRes.contentRight}`);
          }
          if (longRes.textOverflow === 'ellipsis' && longRes.overflowX !== 'visible') {
            failing.push(`${where}: .os-comp-name has CSS cut (text-overflow: ${longRes.textOverflow}, overflow-x: ${longRes.overflowX})`);
          }
          if (longRes.wordFailures.length > 0) {
            failing.push(`${where}: word(s) did not sit on one line: ${longRes.wordFailures.join(', ')}`);
          }
        }

        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
        await page.locator(GALLERY_POPOVER).waitFor({ state: 'detached' });
      }

      await page.evaluate(({ text, components }) => {
        const el = document.getElementById('g-drift');
        if (el) el.textContent = text;
        (window as unknown as { __handle: { update: (n: unknown) => void } }).__handle.update({
          state: { version: 1, taskKey: 'gallery', updatedAt: '2026-12-11T04:00:00.000Z', widths: [375, 1440], components }
        });
      }, { text: 'Book a bench', components: makeGalleryComponents('Book button') });

      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 10b-fix2 close: in every pin popover card the Close button stays top-right with its vertical centre on the centre of the first title line, light, dark and system, and in the Figma card at 296px', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const CARD_IDS = ['g-on', 'g-drift', 'g-norule', 'g-excused', 'g-figma', 'g-ambiguous'] as const;

    const checkClose = async (
      theme: string,
      id: string,
      widthCase: 'default' | '296px',
      checkThreeBadges = false
    ) => {
      const where = `${theme} pin popover (${widthCase}) ${id}`;
      const res = await page.evaluate((sel) => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const card = root.querySelector(sel) as HTMLElement | null;
        if (!card) return null;

        const cs = getComputedStyle(card);
        const cardRect = card.getBoundingClientRect();
        const borderTop = parseFloat(cs.borderTopWidth);
        const borderRight = parseFloat(cs.borderRightWidth);
        const paddingTop = parseFloat(cs.paddingTop);
        const paddingRight = parseFloat(cs.paddingRight);
        const contentRight = cardRect.right - borderRight - paddingRight;
        const contentTop = cardRect.top + borderTop + paddingTop;
        const topBorderEdge = cardRect.top + borderTop;

        const topEl = card.querySelector('.os-row-top') as HTMLElement | null;
        const allCloses = Array.from(card.querySelectorAll('[data-action="close-popover"]')) as HTMLElement[];
        const topCloses = topEl
          ? (Array.from(topEl.querySelectorAll('[data-action="close-popover"]')) as HTMLElement[])
          : [];
        const closeEl = topCloses[0] ?? null;
        const nameEl = card.querySelector('.os-row-top .os-comp-meta .os-comp-name') as HTMLElement | null;
        const badgesEl = card.querySelector('[data-part="on-spec-badges"]') as HTMLElement | null;
        const badgeCount = badgesEl ? badgesEl.querySelectorAll('.os-badge, .fg-chip').length : null;

        const closeRect = closeEl ? closeEl.getBoundingClientRect() : null;
        const nameRect = nameEl ? nameEl.getBoundingClientRect() : null;
        const nameLineHeight = nameEl ? parseFloat(getComputedStyle(nameEl).lineHeight) : null;
        const badgesRect = badgesEl ? badgesEl.getBoundingClientRect() : null;

        return {
          contentRight,
          contentTop,
          topBorderEdge,
          allCloseCount: allCloses.length,
          topCloseCount: topCloses.length,
          hasName: Boolean(nameEl),
          closeRect: closeRect
            ? {
                top: closeRect.top,
                bottom: closeRect.bottom,
                right: closeRect.right,
                width: closeRect.width,
                height: closeRect.height
              }
            : null,
          nameTop: nameRect ? nameRect.top : null,
          nameLineHeight,
          badgesTop: badgesRect ? badgesRect.top : null,
          badgeCount
        };
      }, GALLERY_POPOVER);

      if (!res) {
        failing.push(`${where}: card not found (${GALLERY_POPOVER})`);
        return;
      }

      if (res.allCloseCount !== 1 || res.topCloseCount !== 1 || !res.closeRect) {
        failing.push(
          `${where}: expected exactly 1 [data-action="close-popover"] inside .os-row-top, found ${res.topCloseCount} in .os-row-top and ${res.allCloseCount} total`
        );
      }

      if (!res.hasName || res.nameTop === null || res.nameLineHeight === null || !Number.isFinite(res.nameLineHeight)) {
        failing.push(`${where}: missing .os-row-top .os-comp-meta .os-comp-name or invalid line-height (${res.nameLineHeight})`);
      } else if (res.closeRect) {
        const closeCentre = (res.closeRect.top + res.closeRect.bottom) / 2;
        const titleLineCentre = res.nameTop + res.nameLineHeight / 2;
        const centreDiff = Math.abs(closeCentre - titleLineCentre);
        if (centreDiff > 1) {
          failing.push(
            `${where}: Close centre ${closeCentre.toFixed(2)} vs title first line centre ${titleLineCentre.toFixed(2)} (diff ${centreDiff.toFixed(2)} > 1)`
          );
        }
      }

      if (res.closeRect) {
        if (Math.abs(res.closeRect.right - res.contentRight) > 1) {
          failing.push(
            `${where}: Close right ${res.closeRect.right.toFixed(2)}, expected card content right ${res.contentRight.toFixed(2)}`
          );
        }
        if (res.closeRect.top < res.topBorderEdge) {
          failing.push(
            `${where}: Close top ${res.closeRect.top.toFixed(2)} is above card top border edge ${res.topBorderEdge.toFixed(2)} (content top ${res.contentTop.toFixed(2)})`
          );
        }
        if (res.badgesTop === null) {
          failing.push(`${where}: missing [data-part="on-spec-badges"]`);
        } else if (res.closeRect.bottom > res.badgesTop + 0.5) {
          failing.push(
            `${where}: Close bottom ${res.closeRect.bottom.toFixed(2)} is below badges top ${res.badgesTop.toFixed(2)} + 0.5`
          );
        }
        if (Math.abs(res.closeRect.width - 32) > 0.5 || Math.abs(res.closeRect.height - 32) > 0.5) {
          failing.push(
            `${where}: Close size ${res.closeRect.width.toFixed(2)}x${res.closeRect.height.toFixed(2)}, expected 32x32`
          );
        }
      }

      if (checkThreeBadges && res.badgeCount !== 3) {
        failing.push(`${where}: expected 3 badges (.os-badge, .fg-chip) in [data-part="on-spec-badges"], got ${res.badgeCount}`);
      }
    };

    try {
      for (const theme of GALLERY_THEMES) {
        for (const id of CARD_IDS) {
          await openGalleryPopover(page, id);
          await setGalleryTheme(page, theme);
          await checkClose(theme, id, 'default');
        }
        await openGalleryPopover(page, 'g-figma');
        await setGalleryTheme(page, theme);
        await page.evaluate((sel) => {
          const pop = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector(sel) as HTMLElement | null;
          if (pop) pop.style.width = '296px';
        }, GALLERY_POPOVER);
        await page.waitForTimeout(100);
        await checkClose(theme, 'g-figma', '296px', true);
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
        await page.locator(GALLERY_POPOVER).waitFor({ state: 'detached' });
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test 10-followup label: the pin popover screen-reader label is "On spec: " plus the title the card shows, name | "page text", or the name alone with no page text', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle);
    const failing: string[] = [];
    const CARDS: ReadonlyArray<{ id: string; expectedTitle: string }> = [
      { id: 'g-on', expectedTitle: 'Primary button | "Buy now"' },
      { id: 'g-drift', expectedTitle: 'Book button | "Book a bench"' },
      { id: 'g-norule', expectedTitle: 'Intro text' },
      { id: 'g-excused', expectedTitle: 'Site nav' },
      { id: 'g-figma', expectedTitle: 'Figma button' },
      { id: 'g-ambiguous', expectedTitle: 'Plan' }
    ];

    try {
      for (const { id, expectedTitle } of CARDS) {
        await openGalleryPopover(page, id);
        const res = await page.evaluate((sel) => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const popover = root.querySelector(sel) as HTMLElement | null;
          if (!popover) return null;
          const nameEl = popover.querySelector('.os-row-top .os-comp-meta .os-comp-name');
          return {
            role: popover.getAttribute('role'),
            ariaLabel: popover.getAttribute('aria-label'),
            titleText: nameEl?.textContent ?? null
          };
        }, GALLERY_POPOVER);

        const expectedLabel = `On spec: ${expectedTitle}`;
        if (!res) {
          failing.push(`${id}: popover ${GALLERY_POPOVER} not found, expected role "dialog"`);
          continue;
        }
        if (res.role !== 'dialog') {
          failing.push(`${id}: popover role ${JSON.stringify(res.role)}, expected "dialog"`);
        }
        if (res.titleText !== expectedTitle) {
          failing.push(`${id}: visible title ${JSON.stringify(res.titleText)}, expected ${JSON.stringify(expectedTitle)}`);
        }
        if (res.ariaLabel !== expectedLabel) {
          failing.push(`${id}: popover aria-label ${JSON.stringify(res.ariaLabel)}, expected ${JSON.stringify(expectedLabel)}`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
});

describe('Blink panel place (Batch 11, answers 8 and 9)', { timeout: 120_000 }, () => {
  let galleryBundle: string;
  beforeAll(async () => { galleryBundle = await captureBundle(); }, 60_000);

  type Box = { x: number; y: number; width: number; height: number };
  const apart = (a: Box, b: Box) => a.x + a.width <= b.x || b.x + b.width <= a.x || a.y + a.height <= b.y || b.y + b.height <= a.y;

  it('re-test 11 panel place: the panel opens on the side away from the toolbar, clear of its height at the bottom and at the top, also while Checking… shows', async () => {
    process.env['LUCI_HOME'] = makeTempDir('luci-place-home-');
    const dir = makeTempDir('luci-place-');
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'demo' }));
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    new DesignStore(dir).save('example-com.component.primary-cta.design.md', SAMPLE_CTA_RULE);
    const bridge = await startBridge({ projectDir: dir, port: 0 });
    await waitForLuciServer(bridge.url);
    const failing: string[] = [];
    try {
      for (const width of [1280, 800]) for (const v of ['bottom', 'top']) for (const dock of ['right', 'left']) {
        const at = `${width} ${v} ${dock}`;
        const ctx = await browser.newContext({ viewport: { width, height: 800 } });
        await ctx.addInitScript({ content: `localStorage.setItem('luci.ui', ${JSON.stringify(JSON.stringify({ theme: 'light', dock, greeted: true, devPlace: { h: dock, v, x: 12, y: 12 } }))});\nwindow.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\n${bundle}` });
        const page = await ctx.newPage();
        await page.goto(`${app.origin}/`, { waitUntil: 'load' });
        await waitForResult(page, 15_000);
        await clickBlink(page);
        const panel = page.locator('[data-part="on-spec-panel"]');
        await panel.waitFor();
        await page.waitForTimeout(400);
        const bar = (await page.locator('luci-feedback .bar').boundingBox())!, box = (await panel.boundingBox())!;
        const gap = v === 'top' ? box.y - (bar.y + bar.height) : bar.y - (box.y + box.height);
        if (Math.abs(gap - 8) > 0.6) failing.push(`${at}: ${gap} px between the panel and the bar, expected 8`);
        const edge = dock === 'left' ? width - (box.x + box.width) : box.x;
        if (Math.abs(edge - 12) > 0.6) failing.push(`${at}: ${edge} px from the side away from the toolbar, expected 12`);
        if (box.y < 0 || box.y + box.height > 800) failing.push(`${at}: outside the window ${JSON.stringify(box)}`);

        let release = () => {};
        const held = new Promise<void>(resolve => { release = resolve; });
        await page.route('**/design', async route => { await held; await route.continue(); });
        await page.locator('[data-action="check-now"]').click();
        await page.locator('[data-part="result-pill"]').waitFor();
        const pill = (await page.locator('[data-part="result-pill"]').boundingBox())!, past = (await panel.boundingBox())!;
        if (!apart(pill, past)) failing.push(`${at}: Checking… ${JSON.stringify(pill)} is over the panel ${JSON.stringify(past)}`);
        release();
        await ctx.close();
      }
    } finally {
      await bridge.close();
    }
    expect(failing).toEqual([]);
  });

  it('re-test 11 panel place: Show on page moves the panel to the other side only when it covers that pin, at 1280x800', async () => {
    const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
    const page = await ctx.newPage();
    try {
      await page.setContent(`<!doctype html><html><body style="margin:0;height:4000px">
        <div id="under" style="position:absolute;left:40px;top:1500px;width:260px;height:40px">Under the panel</div>
        <div id="wide" style="position:absolute;left:40px;top:2200px;width:860px;height:40px">Its pin is past the panel</div>
        <div id="far" style="position:absolute;left:600px;top:2900px;width:120px;height:40px">Between the two sides</div>
      </body></html>`);
      await page.addScriptTag({ content: galleryBundle });
      await page.evaluate(() => {
        const noop = async () => {};
        const parts = ['under', 'wide', 'far', 'gone-1', 'gone-2', 'gone-3'];
        (window as any).__handle = (window as any).LuciCapture.mountOnSpec({
          initial: {
            state: {
              version: 1, taskKey: 't', updatedAt: '2026-12-30T08:00:00.000Z', widths: [1280],
              components: parts.slice(0, 3).map(id => ({
                id, name: id, selector: `#${id}`, page: location.pathname, state: 'drift', ruleFile: null, checkedAt: '2026-12-30T08:00:00.000Z',
                widthsChecked: [1280], matches: 0, fixRounds: 0, needsHuman: false,
                differences: [{ kind: 'style', part: 'root', property: 'padding-top', expected: '16px', actual: '12px', comment: 'padding-top', priority: 'medium' }]
              }))
            },
            rulesMeta: {}, report: '', settings: { blockDone: true, hoverBadge: false }, profile: { role: 'Designer', saved: true },
            blink: {
              enabled: true, supported: true, editTrackingActive: true,
              classification: {
                status: 'side-effects', summaryLine: '6 side effects', changesNotChecked: false, partlyChecked: false, canShowCleanLine: false,
                sideEffects: parts.map((id, i) => ({ name: id, selector: `#${id}`, structuralKey: id, kind: 'rule', reason: `Reason ${i}`, sourceFile: `src/${id}.css`, descendantCount: 0 })),
                askedFor: [], movedAlong: [], externalNotChecked: [], unattributedNotChecked: []
              }
            }
          },
          callbacks: { onExcuse: noop, onUpdateRule: noop, onSendBack: noop, onMarkReviewed: noop, onAddRule: async () => undefined, onCheckNow: noop, onSaveRole: noop }
        });
      });
      const panel = page.locator('[data-part="on-spec-panel"]');
      const left = async () => Math.round((await panel.boundingBox())!.x);
      const show = async (id: string) => {
        await page.locator(`[data-action="blink-show-on-page"][aria-label="Show ${id} on page"]`).click();
        await page.waitForFunction(sel => { const r = document.querySelector(sel)!.getBoundingClientRect(); return Math.abs(r.top + r.height / 2 - innerHeight / 2) < 2; }, `#${id}`);
        await page.waitForTimeout(400);
      };
      const pinCovered = async (id: string) => {
        const pin = (await page.locator(`[data-part="on-spec-pin"][data-component-id="${id}"]`).boundingBox())!;
        return !apart(pin, (await panel.boundingBox())!);
      };
      await clickBlink(page);
      await panel.waitFor();
      expect(await left()).toBe(12);

      // The panel is over part of this element, not over its pin: it stays
      await show('wide');
      expect(await left()).toBe(12);
      expect(await pinCovered('wide')).toBe(false);
      await show('far');
      expect(await left()).toBe(12);
      // Over the pin: it moves to the other side, and the pin can be seen
      await show('under');
      expect(await left()).toBe(1280 - 460 - 12);
      expect(await pinCovered('under')).toBe(false);
      // There it stays for a pin it does not cover, and moves back for one it does
      await show('far');
      expect(await left()).toBe(1280 - 460 - 12);
      await show('wide');
      expect(await left()).toBe(12);

      // Closed and opened again, it is back on its own side
      await show('under');
      expect(await left()).toBe(1280 - 460 - 12);
      await clickBlink(page);
      await panel.waitFor({ state: 'detached' });
      await clickBlink(page);
      await panel.waitFor();
      expect(await left()).toBe(12);
    } finally {
      await ctx.close();
    }
  });
});
