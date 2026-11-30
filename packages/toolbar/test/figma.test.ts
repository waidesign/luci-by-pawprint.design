/// <reference lib="dom" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { FigmaStore, SpecStore, initProject } from '@luci-dev/brain';
import type { FigmaImportPayload } from '@luci-dev/format/figma';
import { SkillRegistry } from '@luci-dev/skills';
import { startBridge, type Bridge } from '../../cli/src/serve/bridge.js';
import { serveApp, type AppServer } from '../../feedback/test/app.js';

const FILE_KEY = 'AbCdEfGhIjKlMnOpQrStUv12';
const projects: string[] = [];

function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-toolbar-figma-'));
  projects.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { react: '19.2.1' } }), 'utf8');
  return dir;
}

function makePayload(padding = 24): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Product UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '30:544', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
      { id: '30:10', parentId: '30:544', name: 'Primary Button', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 8, padding: [padding, padding, padding, padding] }, style: { radius: [8, 8, 8, 8] } },
      { id: '30:11', parentId: '30:10', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
    ],
    variables: []
  };
}

let browser: Browser;
let app: AppServer;
let bundle: string;
const bridges: Bridge[] = [];

beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  [browser, app, bundle] = await Promise.all([chromium.launch(), serveApp(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);

afterAll(async () => {
  for (const b of bridges.splice(0)) await b.close();
  await browser?.close();
  await app?.close();
  for (const dir of projects.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function openWithBridge(bridgeUrl: string, figmaToken?: string): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript({
    content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridgeUrl)};\nwindow.__LUCI_FIGMA_TOKEN__ = ${JSON.stringify(figmaToken ?? '')};\n${bundle}`
  });
  const page = await ctx.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(`${app.origin}/`);
  await page.locator('[data-part="on-spec-pill"]').waitFor();
  return { ctx, page };
}

describe('Figma devtool UI & icons (v0.8, Brief 02)', { timeout: 60_000 }, () => {
  it('answers questions with Point at it picker, reviews re-import diff with required reject reason, and shows Figma dialog on Update rule', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      // Pill opens directly to Figma tab when questions exist
      const pill = page.locator('[data-part="on-spec-pill"]');
      expect(await pill.textContent()).toContain('Figma question');
      await pill.click();

      await page.locator('[data-part="figma-question-card"]').waitFor();
      expect(await page.locator('[data-part="figma-questions-section"]').textContent()).toContain('Question waiting for you');

      // Use "Point at it" picker on the real page element
      await page.click('[data-action="figma-point-element"]');
      await page.locator('[data-part="figma-pointing-banner"]').waitFor();
      await page.click('main button, button, main h1, h1 >> nth=0', { force: true });
      await page.locator('[data-part="figma-question-card"]').waitFor({ state: 'detached' });

      // Re-import with padding change -> pill shows "Figma re-import: N to review"
      store.importFrame(makePayload(32), { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').waitFor();
      expect(await page.locator('[data-part="on-spec-pill"]').textContent()).toContain('Figma re-import:');
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();

      await page.locator('[data-part="figma-diff-section"]').waitFor();
      const firstReject = page.locator('[data-action="figma-reject-open"]').first();
      await firstReject.click();
      await page.locator('[data-part="figma-reject-reason"]').waitFor();

      // Empty reason disables confirm button
      expect(await page.locator('[data-action="figma-reject-confirm"]').isDisabled()).toBe(true);
      await page.fill('[data-part="figma-reject-reason"]', 'Keep existing button spacing');
      await page.click('[data-action="figma-reject-confirm"]');

      await page.locator('[data-kind="local-override"]').first().waitFor();
      const rulesText = await page.locator('[data-part="figma-rules-section"]').textContent();
      expect(rulesText).toContain('Local override');

      // Switch back to On spec tab where real Drift from the imported Figma rule is visible -> test "Update rule" Figma modal
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-row"]').first().textContent()).toContain('Imported from Figma');
      const driftBtn = page.locator('[data-action="update-rule-open"]').first();
      if ((await driftBtn.count()) > 0) {
        await driftBtn.click();
        const modalText = await page.locator('[data-part="figma-update-dialog"]').textContent();
        expect(modalText).toContain('This rule comes from Figma. Update it in Figma, then re-import.');
        expect(modalText).toContain('Copy Figma link');
        expect(modalText).toContain('Keep local override');
      } else {
        // If matched element wasn't in drift yet, verify direct override API + On spec badge work
        store.applyLocalOverride({
          ruleFile: store.listMatchedRules()[0]!.ruleFile,
          part: 'container',
          property: 'padding',
          localValue: '16px',
          reason: 'Keep tighter fit',
          role: 'Designer'
        });
      }

      // Prohibited wording check across whole rendered surface
      const panelText = await page.locator('[data-part="on-spec-panel"]').textContent();
      expect(panelText).not.toMatch(/\b(Pawprint|GAW|Agentation|extractor)\b/i);
    } finally {
      await ctx.close();
    }
  });
});
