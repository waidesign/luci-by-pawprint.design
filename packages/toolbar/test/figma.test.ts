/// <reference lib="dom" />
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import type { Browser, BrowserContext, Page } from 'playwright';
import { DesignStore, FigmaStore, SpecStore, initProject } from '@luci-dev/brain';
import type { FigmaImportPayload } from '@luci-dev/format/figma';
import { SkillRegistry } from '@luci-dev/skills';
import { startBridge, type Bridge } from '../../cli/src/serve/bridge.js';
import { serveApp, type AppServer } from '../../feedback/test/app.js';
import { captureBundle, launch } from '../../capture/test/browser.js';
import { waitForLuciServer } from './helpers.js';
import { GALLERY_POPOVER, GALLERY_THEMES, badgeProblems, boxProblems, galleryRow, openGalleryPopover, openGalleryTab, openOnSpecGallery, readGallery, setGalleryTheme, type GalleryLook } from './onSpecGallery.js';

const FILE_KEY = 'SampleFileKey12345678901';
const projects: string[] = [];

function tempProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-toolbar-figma-'));
  projects.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'shop', dependencies: { react: '19.2.1' } }), 'utf8');
  return dir;
}

function makePayload(padding = 24, buttonName = 'Primary Button'): FigmaImportPayload {
  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
      { id: '10:10', parentId: '10:1', name: buttonName, type: 'FRAME', size: { width: 320, height: 48, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'HORIZONTAL', gap: 8, padding: [padding, padding, padding, padding] }, style: { radius: [8, 8, 8, 8] } },
      { id: '10:11', parentId: '10:10', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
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
  [browser, app, bundle] = await Promise.all([launch(), serveApp(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);

afterAll(async () => {
  for (const b of bridges.splice(0)) await b.close();
  await browser?.close();
  await app?.close();
  for (const dir of projects.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

async function openWithBridge(
  bridgeUrl: string,
  figmaToken?: string,
  options: { reducedMotion?: 'reduce' | 'no-preference' } = {}
): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    ...(options.reducedMotion ? { reducedMotion: options.reducedMotion } : {})
  });
  await ctx.addInitScript({
    content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridgeUrl)};\nwindow.__LUCI_FIGMA_TOKEN__ = ${JSON.stringify(figmaToken ?? '')};\n${bundle}`
  });
  await waitForLuciServer(bridgeUrl);
  const page = await ctx.newPage();
  await page.goto(`${app.origin}/pricing`);
  await page.locator('[data-part="on-spec-pill"]').waitFor();
  return { ctx, page };
}

describe('Figma devtool UI & icons (v0.8, Brief 02)', { timeout: 60_000 }, () => {
  it('answers questions with Point at it picker, reviews re-import diff, shows Update rule Figma dialog unconditionally, tests Renamed and Needs a match (No rule)', async () => {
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

      // Use "Point at it" picker -> click child element selects without saving, ↑ widens to parent .plan, Use this element saves
      await page.click('[data-action="figma-point-element"]');
      await page.locator('[data-part="figma-pointing-banner"]').waitFor();
      expect(await page.locator('[data-part="figma-pointing-banner"]').textContent())
        .toContain('Hover and click the matching element. Press ↑ to select the element around it. Esc cancels.');
      await page.locator('[data-part="pick-layer"]').waitFor();

      const childBox = (await page.locator('main .plan h2').first().boundingBox())!;
      await page.mouse.move(childBox.x + childBox.width / 2, childBox.y + childBox.height / 2);
      const hoverText = await page.locator('[data-part="hover-label"]').textContent();
      expect(hoverText).toContain('Figma · Primary Button  320 × 48');

      await page.mouse.click(childBox.x + childBox.width / 2, childBox.y + childBox.height / 2);
      // Clicking selects without saving; Selected card shows Figma size line
      expect(store.readQuestions().questions).toHaveLength(1);
      await page.locator('[data-part="figma-selected"]').waitFor();
      expect(await page.locator('[data-part="figma-size-hint"]').textContent()).toContain('Figma · Primary Button  320 × 48');
      expect(await page.locator('[data-part="selected-name"]').textContent()).toContain('h2');

      // ArrowUp widens to parent .plan card, then "Use this element" saves a stable selector (not nth-of-type)
      await page.keyboard.press('ArrowUp');
      expect(await page.locator('[data-part="selected-name"]').textContent()).not.toContain('h2');
      await page.locator('[data-action="figma-use-element"]').click();
      await page.locator('[data-part="figma-question-card"]').waitFor({ state: 'detached' });
      const savedLayer = Object.values(store.readLayers().layers)[0];
      expect(savedLayer?.match?.code?.selector).toBe('.plan');
      expect(savedLayer?.match?.code?.component).toBe('PlanCard');
      expect(savedLayer?.match?.code?.selector).not.toContain('nth-of-type');
      expect(savedLayer?.match?.code?.selector).not.toContain('h2');

      // 1. Update rule on Drift opens Figma dialog cleanly in the inset confirm card (choice + reason form)
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-row"]').first().textContent()).toContain('Imported from Figma');
      const driftBtn = page.locator('[data-action="update-rule-open"]').first();
      await driftBtn.waitFor();
      await driftBtn.click();
      const figmaDialog = page.locator('[data-part="figma-update-dialog"]');
      expect(await figmaDialog.getAttribute('class')).toContain('confirm-card');
      const modalText = await figmaDialog.textContent();
      expect(modalText).toContain('This rule comes from Figma. Update it in Figma, then re-import.');
      expect(modalText).toContain('Copy Figma link');
      expect(modalText).toContain('Keep local override');

      // Choice and reason form stay inside the same inset confirm card (distinct from .os-row in dark mode, no border)
      const checkConfirmCardInset = async () => page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const themeEl = root?.querySelector('.luci-theme') as HTMLElement | null;
        const row = root?.querySelector('[data-part="on-spec-row"]') as HTMLElement | null;
        const card = root?.querySelector('[data-part="figma-update-dialog"]') as HTMLElement | null;
        if (!themeEl || !row || !card) throw new Error('Missing figma-update-dialog');
        const prevTheme = themeEl.getAttribute('data-theme') ?? 'system';
        themeEl.setAttribute('data-theme', 'dark');
        const rowBg = getComputedStyle(row).backgroundColor;
        const cardStyle = getComputedStyle(card);
        const cardBg = cardStyle.backgroundColor;
        const borderNone = cardStyle.borderTopStyle === 'none' && cardStyle.borderTopWidth === '0px';
        themeEl.setAttribute('data-theme', prevTheme);
        return { differsFromRow: cardBg !== rowBg, borderNone };
      });
      expect(await checkConfirmCardInset()).toEqual({ differsFromRow: true, borderNone: true });

      await figmaDialog.locator('[data-action="keep-local-override-open"]').click();
      await figmaDialog.locator('[data-part="local-override-reason-input"]').waitFor();
      expect(await figmaDialog.getAttribute('class')).toContain('confirm-card');
      expect(await figmaDialog.textContent()).toContain('This rule comes from Figma. Update it in Figma, then re-import.');
      expect(await checkConfirmCardInset()).toEqual({ differsFromRow: true, borderNone: true });
      await figmaDialog.locator('button:has-text("Cancel")').click();

      // 2. Re-import with renamed layer label + padding change -> Renamed group + Reject with required reason
      store.importFrame(makePayload(32, 'Primary Action'), { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').waitFor();
      expect(await page.locator('[data-part="on-spec-pill"]').textContent()).toContain('1 Figma change');
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();

      await page.locator('[data-part="figma-diff-section"]').waitFor();
      expect(await page.locator('[data-part="figma-summary-counts"]').textContent()).toBe('1 frame · 1 layer · 0 tokens');
      // Diff cards show the change once (no repeated .fg-diff-values grey line), without quotes around values, and state affected components
      expect(await page.locator('.fg-diff-values').count()).toBe(0);
      const compChangeCard = page.locator('[data-group="components-changed"] [data-part="figma-diff-item"]').first();
      const compChangeText = (await compChangeCard.textContent()) ?? '';
      expect(compChangeText).toContain('24px -> 32px');
      expect(compChangeText).not.toContain('"24px"');
      expect(compChangeText).toContain('1 component affected');
      // Item 9: Section headings and diff group headings in panel have no leading icons
      expect(await page.locator('.fg-section-title svg').count()).toBe(0);
      expect(await page.locator('.fg-group-label svg').count()).toBe(0);
      const renamedGroup = page.locator('[data-group="renamed"]');
      await renamedGroup.waitFor();
      expect(await renamedGroup.textContent()).toContain('Renamed');
      expect(await renamedGroup.textContent()).toContain('Primary Action');

      const firstReject = page.locator('[data-group="components-changed"] [data-action="figma-reject-open"]').first();
      await firstReject.click();
      await page.locator('[data-part="figma-reject-reason"]').waitFor();
      expect(await page.locator('[data-action="figma-reject-confirm"]').isDisabled()).toBe(true);
      await page.fill('[data-part="figma-reject-reason"]', 'Keep existing button spacing');
      await page.click('[data-action="figma-reject-confirm"]');

      await page.locator('[data-kind="local-override"]').first().waitFor();
      const rulesText = await page.locator('[data-part="figma-rules-section"]').textContent();
      expect(rulesText).toContain('Local override');

      // 3. Orphan re-import -> Needs a match shows choices without Accept, On spec shows "No rule", and Remove confirms before deleting
      const orphanPayload: FigmaImportPayload = {
        figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
        read: { script: '1', tools: ['use_figma'] },
        nodes: [
          { id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
          { id: '10:99', parentId: '10:1', name: 'Action Detached', detachedFrom: { type: 'local', componentId: '10:10' }, type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 8 } },
          { id: '10:100', parentId: '10:99', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
        ],
        variables: []
      };
      store.importFrame(orphanPayload, { now: '2026-12-01T12:00:00.000Z', role: 'Designer' });
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').waitFor();
      await page.locator('[data-part="on-spec-pill"]').click();

      // Verify On spec tab shows "No rule" for the orphaned rule
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-row"]').first().textContent()).toContain('No rule');

      // Switch to Figma tab -> Needs a match group has no Accept, has Use this one / Keep as a manual rule / Remove the rule
      await page.locator('[data-tab="figma"]').click();
      const nmGroup = page.locator('[data-group="needs-match"]');
      await nmGroup.waitFor();
      expect(await nmGroup.locator('[data-action="figma-accept-item"]').count()).toBe(0);
      expect(await nmGroup.textContent()).toContain('Use this one');
      expect(await nmGroup.textContent()).toContain('Keep as a manual rule');
      expect(await nmGroup.textContent()).toContain('Remove the rule');

      // Clicking "Remove the rule" opens confirmation dialog before any delete happens
      await nmGroup.locator('[data-action="figma-remove-rule-open"]').click();
      await page.locator('[data-part="figma-remove-confirm-box"]').waitFor();
      await page.locator('[data-part="figma-remove-confirm-box"] button:has-text("Cancel")').click();
      expect(store.getStatus().orphanedCount).toBe(1);

      // Resolving via "Keep as a manual rule" clears orphan status completely and updates rule origin to manual
      await nmGroup.locator('[data-action="figma-keep-manual"]').click();
      await page.locator('[data-part="figma-needs-match-actions"]').waitFor({ state: 'detached' });
      expect(store.getStatus().orphanedCount).toBe(0);

      // Switch back to On spec -> no longer tagged "Imported from Figma", and Update rule opens normal manual flow
      await page.locator('[data-tab="on-spec"]').click();
      const manualRow = page.locator('[data-part="on-spec-row"]').first();
      await manualRow.waitFor();
      const manualRowText = await manualRow.textContent();
      expect(manualRowText).not.toContain('Imported from Figma');
      expect(manualRowText).not.toContain('No rule');
      await manualRow.locator('[data-action="update-rule-open"]').click();
      expect(await page.locator('[data-part="figma-update-dialog"]').count()).toBe(0);
      await page.locator('[data-action="update-rule-confirm"]').waitFor();
      await page.locator('button:has-text("Cancel")').first().click();

      // Prohibited wording check across whole rendered surface
      const panelText = await page.locator('[data-part="on-spec-panel"]').textContent();
      expect(panelText).not.toMatch(/\b(Pawprint|GAW|Agentation|extractor)\b/i);
    } finally {
      await ctx.close();
    }
  });

  it('shows Change button on Matched by name rules and respects prefers-reduced-motion (Fix 14)', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24, 'Plan Card'), {
      codeCandidates: [{ name: 'PlanCard', file: 'src/components/PlanCard.jsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken, { reducedMotion: 'reduce' });
    try {
      const pill = page.locator('[data-part="on-spec-pill"]');
      // Under prefers-reduced-motion: reduce, transitions are disabled (0s)
      const pillDur = await pill.evaluate(el => getComputedStyle(el).transitionDuration);
      expect(pillDur === '0s' || pillDur === '0ms' || pillDur === '').toBe(true);

      await pill.click();
      await page.locator('[data-tab="figma"]').click();

      const matchedBox = page.locator('[data-part="figma-matched-by-name"]').first();
      await matchedBox.waitFor();
      expect(await matchedBox.textContent()).toContain('Matched by name');

      await matchedBox.locator('[data-action="figma-change-match"]').click();
      await page.locator('[data-part="figma-change-match-input"]').fill('main .plan');
      await page.locator('[data-action="figma-change-save"]').click();
      await page.locator('[data-part="figma-change-match-box"]').waitFor({ state: 'detached' });

      const updated = Object.values(store.readLayers().layers)[0];
      expect(updated?.match?.code?.selector).toBe('main .plan');
    } finally {
      await ctx.close();
    }
  });

  it('opens swap confirmation via stable error code regardless of error message text', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24, 'Plan Card'), {
      codeCandidates: [{ name: 'PlanCard', file: 'src/components/PlanCard.jsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '20:1', fileLabel: 'Marketing UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '20:1', name: 'Hero Frame', type: 'FRAME' },
        { id: '20:10', parentId: '20:1', name: 'Hero Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '20:11', parentId: '20:10', name: 'Hero Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } }
      ],
      variables: []
    }, {
      codeCandidates: [{ name: 'HeroCard', file: 'src/components/HeroCard.jsx' }],
      now: '2026-12-01T10:05:00.000Z',
      role: 'Designer'
    });

    // Re-import frame 10:1 where 10:10 disappeared and 20:10 (owned by HeroCard) is offered as a target suggestion
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '20:10', parentId: '10:1', name: 'Hero Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '20:11', parentId: '20:10', name: 'Hero Text', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } }
      ],
      variables: []
    }, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });

    const pending = store.readPendingDiff()!;
    const orphanItem = pending.items.find(i => i.group === 'needs-match')!;
    orphanItem.suggestions = [{ id: 'cand-hero', label: 'Hero Card', value: `node:${FILE_KEY}:20:10`, detail: 'Owned by HeroCard' }];
    fs.writeFileSync(path.join(dir, '.luci', 'local', 'figma-pending.json'), `${JSON.stringify(pending, null, 2)}\n`, 'utf8');

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      // Rewrite the server error message text on the swap refusal while preserving its error code
      let rewroteOnce = false;
      await page.route('**/figma/decide', async route => {
        const res = await route.fetch();
        if (res.status() === 400 && !rewroteOnce) {
          rewroteOnce = true;
          const body = await res.json() as { error: string; code?: string };
          await route.fulfill({
            status: 400,
            contentType: 'application/json',
            body: JSON.stringify({ error: 'Localized or custom message text', code: body.code })
          });
          return;
        }
        await route.fulfill({ response: res });
      });

      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();
      await page.locator('[data-action="figma-use-this-one"]').first().click();

      const swapBox = page.locator('[data-part="figma-swap-confirm-box"]');
      await swapBox.waitFor();
      expect(await swapBox.textContent()).toContain('Localized or custom message text');

      await swapBox.locator('[data-action="figma-swap-confirm"]').click();
      await swapBox.waitFor({ state: 'detached' });
      expect(store.getStatus().orphanedCount).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('supports Esc cancel, Enter save, and distinct group sizes in Point at it picker (Plan 02b Fix 2)', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    const makeCard = (cardId: string, textId: string, height: number) => [
      { id: cardId, parentId: '30:560', name: 'Metric Card', type: 'FRAME' as const, size: { width: 400, height, sizingH: 'FIXED' as const, sizingV: 'FIXED' as const }, layout: { mode: 'VERTICAL' as const, gap: 8 } },
      { id: textId, parentId: cardId, name: 'Metric Value', type: 'TEXT' as const, text: { fontFamily: 'Inter', fontSize: 18 } }
    ];
    const report = store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24 } },
        { id: '30:560', parentId: '30:544', name: 'Metrics Grid', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 24 } },
        ...makeCard('30:601', '30:701', 536),
        ...makeCard('30:602', '30:702', 248)
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const groupQ = report.questions.find(q => q.kind === 'group-frames')!;
    store.answerQuestion({ questionId: groupQ.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-action="figma-point-element"]').first().click();
      await page.locator('[data-part="pick-layer"]').waitFor();

      const planBox = (await page.locator('main .plan').first().boundingBox())!;
      await page.mouse.move(planBox.x + planBox.width / 2, planBox.y + planBox.height / 2);
      expect(await page.locator('[data-part="hover-label"]').textContent()).toContain('Figma · Metric Card  400 × 536, 400 × 248');

      // Esc cancels without saving
      await page.keyboard.press('Escape');
      await page.locator('[data-part="pick-layer"]').waitFor({ state: 'detached' });
      await page.locator('[data-part="figma-question-card"]').first().waitFor();

      // Re-open picker, click to select, then Enter saves
      await page.locator('[data-action="figma-point-element"]').first().click();
      await page.locator('[data-part="pick-layer"]').waitFor();
      await page.mouse.click(planBox.x + planBox.width / 2, planBox.y + planBox.height / 2);
      await page.locator('[data-part="figma-selected"]').waitFor();
      expect(await page.locator('[data-part="figma-size-hint"]').textContent()).toContain('Figma · Metric Card  400 × 536, 400 × 248');
      await page.keyboard.press('Enter');
      await expect.poll(() => store.readQuestions().questions.length).toBe(0);
      const layers = store.readLayers().layers;
      expect(layers[`node:${FILE_KEY}:30:601`]?.match?.rule).toBe('figma-com.component.metric-card.design.md');
      expect(layers[`node:${FILE_KEY}:30:602`]?.match?.rule).toBe('figma-com.component.metric-card.design.md');
    } finally {
      await ctx.close();
    }
  });

  it('offers Change match (Point at it) instead of Add a rule? on low-confidence Figma match and saves verdict reason in on-spec.json (Fix 5)', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '40:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '40:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        {
          id: '40:10',
          parentId: '40:1',
          name: 'CTA Button',
          type: 'COMPONENT',
          size: { width: 160, height: 44, sizingH: 'FIXED', sizingV: 'FIXED' },
          layout: { mode: 'HORIZONTAL', padding: [12, 20, 12, 20], gap: 8 },
          style: { fills: [{ type: 'SOLID', color: { r: 15 / 255, g: 98 / 255, b: 254 / 255, a: 1 } }], radius: [8, 8, 8, 8] }
        }
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const [layerKey] = Object.entries(store.readLayers().layers)[0]!;
    // Intentionally bind to the mismatched <h1> element to trigger a low-confidence-match
    store.changeLayerMatch({ layerKey, selector: 'section > h1', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });

    const specStore = new SpecStore(dir);
    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      const row = page.locator('[data-part="on-spec-row"][data-component-id*="h1"]').first();
      await row.waitFor();

      const rowText = await row.textContent();
      expect(rowText).toContain('No rule');
      expect(rowText).toContain("This element doesn't look like the Figma layer. Change match?");
      expect(await row.locator('[data-action="add-rule"]').count()).toBe(0);
      await row.locator('[data-action="change-figma-match"]').waitFor();

      // Verify on-spec.json persisted the verdict reason and note
      const savedSpec = specStore.readState();
      const h1Comp = savedSpec.components.find(c => c.selector.includes('h1'));
      expect(h1Comp?.state).toBe('no-rule');
      expect(h1Comp?.reason).toBe('low-confidence-match');
      expect(h1Comp?.note).toBe("This element doesn't look like the Figma layer. Change match?");

      // Clicking "Change match" opens Point at it picker with exact banner wording (no prefix, no em dash)
      await row.locator('[data-action="change-figma-match"]').click();
      const banner = page.locator('[data-part="figma-pointing-banner"]');
      await banner.waitFor();
      expect(await banner.textContent()).toContain('Hover and click the matching element. Press ↑ to select the element around it. Esc cancels.');
      expect(await banner.textContent()).not.toContain('—');
      await page.locator('[data-part="pick-layer"]').waitFor();

      const btnBox = (await page.locator('main .plan button').first().boundingBox())!;
      await page.mouse.click(btnBox.x + btnBox.width / 2, btnBox.y + btnBox.height / 2);
      await page.locator('[data-action="figma-use-element"]').click();

      await page.locator('[data-part="figma-pointing-banner"]').waitFor({ state: 'detached' });
      const updatedLayer = store.readLayers().layers[layerKey]!;
      expect(updatedLayer.match?.code?.selector).toContain('button');

      // Verify Item 8: On spec panel tabs ("On spec" and "Figma") are text-only (no leading icons)
      await page.locator('[data-tab="on-spec"]').waitFor();
      const tabLayout = await page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        if (!root) return [];
        return ['on-spec', 'figma'].map(t => {
          const btn = root.querySelector(`[data-tab="${t}"]`);
          const br = btn?.getBoundingClientRect();
          return {
            tab: t,
            display: btn ? getComputedStyle(btn).display : null,
            svgCount: btn?.querySelectorAll('svg').length ?? 0,
            text: (btn?.textContent ?? '').trim(),
            btnHeight: br ? Math.round(br.height) : 0
          };
        });
      });
      expect(tabLayout).toHaveLength(2);
      for (const info of tabLayout) {
        expect(['inline-flex', 'flex']).toContain(info.display);
        expect(info.svgCount).toBe(0);
        expect(info.text.length).toBeGreaterThan(0);
        expect(info.btnHeight).toBeLessThanOrEqual(40);
      }
    } finally {
      await ctx.close();
    }
  });

  it('truncates long question button labels with ellipsis while keeping full text in tooltip and accessible name (Fix 9)', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24, 'Action CTA'), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    // Inject a very long candidate option label into an open question
    const longLabel = 'VeryLongEnterpriseBillingSummaryCardComponentWithExtremelyVerboseNamespacePathForTestingTruncationBehavior';
    const longDetail = 'src/components/billing/enterprise/EnterpriseBillingSummaryCardWithExtraLongFileName.tsx';
    const qFile = store.readQuestions();
    qFile.questions[0]!.options.unshift({
      id: 'cand-long',
      label: longLabel,
      detail: longDetail,
      score: 0.92,
      value: '.long-card'
    });
    store.writeQuestions(qFile);

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      const optBtn = page.locator('[data-action="figma-answer-option"][data-option-id="cand-long"]');
      await optBtn.waitFor();

      const expectedFullText = `${longLabel} · 92% · ${longDetail}`;
      // Batch 8 S-8 (Lucas): the kit tooltip replaces the native title
      expect(await optBtn.getAttribute('data-tip')).toBe(expectedFullText);
      expect(await optBtn.getAttribute('aria-label')).toBe(expectedFullText);

      const metrics = await page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')?.shadowRoot;
        const btn = root?.querySelector('[data-action="figma-answer-option"][data-option-id="cand-long"]') as HTMLElement | null;
        const label = btn?.querySelector('.fg-opt-label') as HTMLElement | null;
        const row = btn?.closest('[data-part="figma-question-card"]') as HTMLElement | null;
        if (!btn || !label || !row) return null;
        const cs = getComputedStyle(label);
        return {
          textOverflow: cs.textOverflow,
          overflow: cs.overflow,
          whiteSpace: cs.whiteSpace,
          btnWidth: Math.round(btn.getBoundingClientRect().width),
          rowWidth: Math.round(row.getBoundingClientRect().width),
          labelOverflows: label.scrollWidth > label.clientWidth
        };
      });

      expect(metrics).not.toBeNull();
      expect(metrics!.textOverflow).toBe('ellipsis');
      expect(metrics!.overflow).toBe('hidden');
      expect(metrics!.whiteSpace).toBe('nowrap');
      expect(metrics!.btnWidth).toBeLessThanOrEqual(metrics!.rowWidth);
      expect(metrics!.labelOverflows).toBe(true);
    } finally {
      await ctx.close();
    }
  });

  it('re-test S-8: Figma answer options use the kit tooltip with the full option text, no native title, and the button does not clip it, light and dark', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24, 'Action CTA'), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const longLabel = 'VeryLongEnterpriseBillingSummaryCardComponentWithExtremelyVerboseNamespacePathForTestingTruncationBehavior';
    const longDetail = 'src/components/billing/enterprise/EnterpriseBillingSummaryCardWithExtraLongFileName.tsx';
    const qFile = store.readQuestions();
    qFile.questions[0]!.options.unshift({ id: 'cand-long', label: longLabel, detail: longDetail, score: 0.92, value: '.long-card' });
    store.writeQuestions(qFile);
    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);
    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-action="figma-answer-option"]').first().waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('.luci-theme')!.setAttribute('data-theme', t), theme);
        await page.waitForTimeout(300);
        const opts = await page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const panel = root.querySelector('[data-part="on-spec-panel"]')!.getBoundingClientRect();
          return Array.from(root.querySelectorAll('[data-action="figma-answer-option"]')).map(el => {
            const r = el.getBoundingClientRect();
            const own = getComputedStyle(el);
            const cs = getComputedStyle(el, '::after');
            const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
            const left = r.left + parseFloat(own.borderLeftWidth) + parseFloat(cs.left) + m.m41;
            const cut = Array.from(el.querySelectorAll('.fg-opt-label, .fg-opt-detail')).some(s => s.scrollWidth > s.clientWidth);
            return {
              id: el.getAttribute('data-option-id'),
              title: el.getAttribute('title'),
              tip: el.getAttribute('data-tip'),
              name: el.getAttribute('aria-label'),
              cut,
              overflow: own.overflow,
              inside: left >= panel.left - 1 && left + parseFloat(cs.width) <= panel.right + 1,
              below: r.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42 + parseFloat(cs.height) > panel.bottom + 1,
              bottom: `tooltip bottom ${Math.round(r.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42 + parseFloat(cs.height))}, panel bottom ${Math.round(panel.bottom)}`
            };
          });
        });
        for (const o of opts) {
          const where = `${theme} option ${o.id}`;
          if (o.title !== null) failing.push(`${where}: native title "${o.title}"`);
          if (!o.name) failing.push(`${where}: accessible name is empty (${JSON.stringify(o.name)})`);
          if (o.cut && o.tip !== o.name) failing.push(`${where}: cut-off option tooltip ${JSON.stringify(o.tip)}, accessible name ${JSON.stringify(o.name)}`);
          if (!o.cut && o.tip !== null) failing.push(`${where}: non-cut option tooltip ${JSON.stringify(o.tip)}, expected none`);
          if (o.overflow === 'hidden') failing.push(`${where}: the button clips its own tooltip (overflow hidden)`);
          if (o.tip !== null && !o.inside) failing.push(`${where}: the tooltip is cut off by the panel`);
        }
        for (const o of opts) if (o.tip !== null && o.below) failing.push(`${theme} option ${o.id}: the tooltip is cut off at the panel's bottom edge (${o.bottom})`);
        const long = opts.find(o => o.id === 'cand-long');
        if (long?.tip !== `${longLabel} · 92% · ${longDetail}`) failing.push(`${theme}: long option tooltip ${JSON.stringify(long?.tip)}`);
      }
      expect(failing).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('re-test S-8: Change match on a No rule card uses the kit tooltip above the button and it is not cut off, light and dark', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    const store = new FigmaStore(dir);
    store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '40:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '40:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        {
          id: '40:10', parentId: '40:1', name: 'CTA Button', type: 'COMPONENT',
          size: { width: 160, height: 44, sizingH: 'FIXED', sizingV: 'FIXED' },
          layout: { mode: 'HORIZONTAL', padding: [12, 20, 12, 20], gap: 8 },
          style: { fills: [{ type: 'SOLID', color: { r: 15 / 255, g: 98 / 255, b: 254 / 255, a: 1 } }], radius: [8, 8, 8, 8] }
        }
      ],
      variables: []
    }, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const [layerKey] = Object.entries(store.readLayers().layers)[0]!;
    // Bound to the mismatched <h1> on purpose: a low-confidence match offers Change match
    store.changeLayerMatch({ layerKey, selector: 'section > h1', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);
    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"] [data-action="change-figma-match"]').first().waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('.luci-theme')!.setAttribute('data-theme', t), theme);
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const c = root.querySelector('[data-part="on-spec-panel"]')!.getBoundingClientRect();
          const el = root.querySelector('[data-part="on-spec-row"] [data-action="change-figma-match"]')!;
          const b = el.getBoundingClientRect();
          const own = getComputedStyle(el);
          const cs = getComputedStyle(el, '::after');
          const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
          const left = b.left + parseFloat(own.borderLeftWidth) + parseFloat(cs.left) + m.m41;
          const top = b.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42;
          const right = left + parseFloat(cs.width);
          const bottom = top + parseFloat(cs.height);
          return {
            title: el.getAttribute('title'), tip: el.getAttribute('data-tip'),
            inside: left >= c.left - 1 && right <= c.right + 1 && top >= c.top - 1 && bottom <= c.bottom + 1,
            above: bottom <= b.top, box: `${Math.round(left)}..${Math.round(right)}, panel ${Math.round(c.left)}..${Math.round(c.right)}`
          };
        });
        if (r.title !== null) failing.push(`${theme}: native title "${r.title}"`);
        if (r.tip !== 'Pick a different matching element on the page for this Figma layer') failing.push(`${theme}: tooltip ${JSON.stringify(r.tip)}`);
        if (!r.inside) failing.push(`${theme}: the tooltip is cut off (${r.box})`);
        if (!r.above) failing.push(`${theme}: the tooltip does not open above the button`);
      }
      expect(failing).toEqual([]);
    } finally {
      await ctx.close();
    }
  });

  it('offers Open Figma questions when ambiguous with waiting Figma questions, else Change match, and never Add a rule? (Round 2 Fix 6)', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    const makeCard = (cardId: string, textId: string) => [
      { id: cardId, parentId: '30:544', name: 'Metric Card', type: 'FRAME' as const, layout: { mode: 'VERTICAL' as const, gap: 8 } },
      { id: textId, parentId: cardId, name: 'Metric Value', type: 'TEXT' as const, text: { fontFamily: 'Inter', fontSize: 18 } }
    ];
    const report = store.importFrame({
      figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '30:544', name: 'Metrics Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24 } },
        ...makeCard('30:601', '30:701'),
        ...makeCard('30:602', '30:702')
      ],
      variables: []
    }, {
      codeCandidates: [{ name: 'MetricCard', file: 'src/MetricCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    expect(report.questions.some(q => q.kind === 'group-frames')).toBe(true);

    // Seed an ambiguous-rule verdict matching a live element on the page
    const specStore = new SpecStore(dir);
    specStore.saveVerdicts({
      components: [
        {
          id: 'main > .plan::/',
          name: 'MetricCard',
          selector: 'main > .plan',
          page: 'http://127.0.0.1:3000/',
          ruleFile: null,
          state: 'no-rule',
          checkedAt: '2026-12-01T10:05:00.000Z',
          widthsChecked: [],
          matches: 0,
          differences: [],
          fixRounds: 0,
          needsHuman: false,
          reason: 'ambiguous-rule',
          note: 'More than one saved rule could match this component.'
        }
      ]
    });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    // Case 1: Figma questions waiting -> offers "Open Figma questions" (never "Add a rule?") and switches to Figma tab
    const { ctx: ctx1, page: page1 } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page1.locator('[data-part="on-spec-pill"]').click();
      await page1.locator('[data-tab="on-spec"]').click();
      const row = page1.locator('[data-part="on-spec-row"]').first();
      await row.waitFor();
      expect(await row.locator('[data-action="add-rule"]').count()).toBe(0);
      const openBtn = row.locator('[data-action="open-figma-questions"]');
      await openBtn.waitFor();
      expect(await openBtn.textContent()).toContain('Open Figma questions');
      await openBtn.click();
      await page1.locator('[data-tab="figma"][aria-selected="true"]').waitFor();
      // First-import unanswered layer shows "Question waiting for you", never "Needs a match"
      const figmaTabText = await page1.locator('[data-part="figma-panel"]').textContent();
      expect(figmaTabText).toContain('Question waiting for you');
      expect(figmaTabText).not.toContain('Needs a match');
    } finally {
      await ctx1.close();
    }

    // Case 2: Clear waiting Figma questions -> offers "Change match" instead of "Add a rule?" or "Open Figma questions"
    store.writeQuestions({ version: 1, questions: [] });
    const { ctx: ctx2, page: page2 } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page2.locator('[data-part="on-spec-pill"]').click();
      const row = page2.locator('[data-part="on-spec-row"]').first();
      await row.waitFor();
      expect(await row.locator('[data-action="add-rule"]').count()).toBe(0);
      expect(await row.locator('[data-action="open-figma-questions"]').count()).toBe(0);
      const changeBtn = row.locator('[data-action="change-figma-match"]');
      await changeBtn.waitFor();
      expect(await changeBtn.textContent()).toContain('Change match');
      expect(await changeBtn.getAttribute('title')).toBeNull();
    } finally {
      await ctx2.close();
    }

    // Case 3: Ambiguous row whose name matches NO Figma rule opens chooser with nothing preselected
    specStore.saveVerdicts({
      components: [
        {
          id: 'main > .plan::/',
          name: 'UnrelatedSection',
          selector: 'main > .plan',
          page: 'http://127.0.0.1:3000/',
          ruleFile: null,
          state: 'no-rule',
          checkedAt: '2026-12-01T10:06:00.000Z',
          widthsChecked: [],
          matches: 0,
          differences: [],
          fixRounds: 0,
          needsHuman: false,
          reason: 'ambiguous-rule',
          note: 'More than one saved rule could match this component.'
        }
      ]
    });
    const { ctx: ctx3, page: page3 } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page3.locator('[data-part="on-spec-pill"]').click();
      const row = page3.locator('[data-part="on-spec-row"]').first();
      await row.waitFor();
      await row.locator('[data-action="change-figma-match"]').click();
      const chooser = page3.locator('[data-part="choose-figma-rule-box"]');
      await chooser.waitFor();
      const chooserText = (await chooser.textContent()) ?? '';
      expect(chooserText).toContain('Match to which Figma rule?');
      expect(chooserText).toContain('MetricCard');
      expect(chooserText).not.toContain('.design.md');
      expect(chooserText).not.toContain('figma-com.component.');
      expect(await chooser.locator('[style]').count()).toBe(0);
      const radios = chooser.locator('[data-part="choose-figma-rule-option"]');
      expect(await radios.count()).toBeGreaterThan(0);
      const radioBox = await radios.first().boundingBox();
      expect(radioBox?.width ?? 999).toBeLessThanOrEqual(32);
      expect(await chooser.locator('[data-part="choose-figma-rule-option"]:checked').count()).toBe(0);
      expect(await chooser.locator('[data-action="choose-figma-rule-confirm"]').isDisabled()).toBe(true);
      await radios.first().check();
      expect(await chooser.locator('[data-action="choose-figma-rule-confirm"]').isDisabled()).toBe(false);
    } finally {
      await ctx3.close();
    }
  });

  it('Point at it saves a stable selector so reordering a sibling does not break the match', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-action="figma-point-element"]').click();
      await page.locator('[data-part="pick-layer"]').waitFor();

      // Click inside the second .plan card and widen with ArrowUp to the card itself (where positional nth-of-type(2) would break on reorder)
      const secondPlanHeading = (await page.locator('main .plan h2').nth(1).boundingBox())!;
      await page.mouse.click(secondPlanHeading.x + secondPlanHeading.width / 2, secondPlanHeading.y + secondPlanHeading.height / 2);
      await page.locator('[data-part="figma-selected"]').waitFor();
      await page.keyboard.press('ArrowUp');
      await page.locator('[data-action="figma-use-element"]').click();
      await page.locator('[data-part="figma-question-card"]').waitFor({ state: 'detached' });

      const savedLayer = Object.values(store.readLayers().layers)[0];
      expect(savedLayer?.match?.code?.selector).toBe('.plan');
      expect(savedLayer?.match?.code?.component).toBe('PlanCard');
      expect(savedLayer?.match?.code?.selector).not.toContain('nth-of-type');

      // Reorder siblings and insert a brand new <div> before the cards inside <section>
      await page.evaluate(() => {
        const section = document.querySelector('main section')!;
        const plans = Array.from(section.querySelectorAll('.plan'));
        const extra = document.createElement('div');
        extra.textContent = 'Promo banner';
        section.insertBefore(extra, plans[0]!);
        section.insertBefore(plans[1]!, plans[0]!);
      });

      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-action="check-now"]').click();
      await expect.poll(async () => page.locator('[data-part="on-spec-row"]').count()).toBeGreaterThanOrEqual(2);
      const rowTexts = await page.locator('[data-part="on-spec-row"]').allTextContents();
      expect(rowTexts.filter(t => t.includes('PlanCard') && t.includes('Imported from Figma')).length).toBe(2);
    } finally {
      await ctx.close();
    }
  });

  it('Item 1: restores orphaned rule when deleted layer returns with same Figma ID and never drops it from On spec', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const layerKey = Object.keys(store.readLayers().layers)[0]!;
    store.answerQuestion({
      questionId: store.readQuestions().questions[0]!.id,
      optionId: 'point',
      selector: '.plan',
      component: 'PlanCard',
      role: 'Designer',
      at: '2026-12-01T10:05:00.000Z'
    });

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"]').first().waitFor();
      expect(await page.locator('[data-part="on-spec-row"]').first().getAttribute('data-spec-state')).toMatch(/on-spec|drift/);

      // 1. Delete layer in Figma and re-import -> Needs a match, On spec stays visible as No rule even after Re-check
      const deletedPayload: FigmaImportPayload = {
        figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
        read: { script: '1', tools: ['use_figma'] },
        nodes: [{ id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } }],
        variables: []
      };
      store.importFrame(deletedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
      expect(store.readLayers().layers[layerKey]?.status).toBe('orphaned');

      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      const orphanedRow = page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]').first();
      await orphanedRow.waitFor();
      // Item 3: Needs a match row shows "Open Figma questions" instead of "Add a rule?"
      expect(await orphanedRow.locator('[data-action="add-rule"]').count()).toBe(0);
      expect(await orphanedRow.locator('[data-action="open-figma-questions"]').textContent()).toContain('Open Figma questions');
      // Clicking Re-check must NOT drop the No rule row
      await page.locator('[data-action="check-now"]').click();
      await page.waitForTimeout(350);
      expect(await page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]').count()).toBeGreaterThanOrEqual(1);

      // 2. Undo delete in Figma and re-import -> clears Needs a match, restores match, and checks component again
      const restoredReport = store.importFrame(makePayload(24), { now: '2026-12-01T12:00:00.000Z', role: 'Designer' });
      expect(restoredReport.diffItems.some(i => i.title === 'Back in Figma: Primary Button (same Figma ID)')).toBe(true);
      expect(store.getStatus().orphanedCount).toBe(0);
      expect(store.readLayers().layers[layerKey]?.status).toBe('matched');

      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-part="on-spec-row"]').first().waitFor();
      await expect.poll(async () => page.locator('[data-part="on-spec-row"]').first().getAttribute('data-spec-state')).toMatch(/on-spec|drift/);
      expect(await page.locator('[data-part="on-spec-row"]').first().textContent()).toContain('Imported from Figma');
    } finally {
      await ctx.close();
    }
  });

  it('Item 5: Remove rule shows Rule removed · Undo (restoring group), stays No rule, and offers Restore / Keep removed on re-import', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const groupedPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:10', parentId: '10:1', name: 'Plan Card', type: 'FRAME', size: { width: 320, height: 48, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'HORIZONTAL', gap: 8, padding: [24, 24, 24, 24] } },
        { id: '10:11', parentId: '10:10', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } },
        { id: '10:20', parentId: '10:1', name: 'Plan Card', type: 'FRAME', size: { width: 320, height: 48, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'HORIZONTAL', gap: 12, padding: [24, 24, 24, 24] } },
        { id: '10:21', parentId: '10:20', name: 'Label', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 16 } }
      ],
      variables: []
    };

    const store = new FigmaStore(dir);
    const designStore = new DesignStore(dir);
    store.importFrame(groupedPayload, { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const qGroup = store.readQuestions().questions.find(q => q.kind === 'group-frames');
    expect(qGroup).toBeDefined();
    store.answerQuestion({ questionId: qGroup!.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const qLayer = store.readQuestions().questions.find(q => q.kind === 'layer-match');
    expect(qLayer).toBeDefined();
    store.answerQuestion({ questionId: qLayer!.id, optionId: 'point', selector: '.plan', component: 'PlanCard', role: 'Designer', at: '2026-12-01T10:06:00.000Z' });

    const ruleFile = Object.values(store.readLayers().layers).find(l => l.group)?.match?.rule!;
    expect(ruleFile).toBeTruthy();

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="on-spec"]').click();
      const row = page.locator('[data-part="on-spec-row"]', { hasText: 'PlanCard' }).first();
      await row.waitFor();

      // Remove rule -> stays in On spec as No rule, shows "Rule removed · Undo" toast
      await row.locator('[data-action="remove-rule-open"]').click();
      await row.locator('[data-action="remove-rule-confirm"]').click();
      const noRuleRow = page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]', { hasText: 'PlanCard' }).first();
      await noRuleRow.waitFor();
      const undoBanner = page.locator('[data-part="rule-removed-undo"]');
      await undoBanner.waitFor();
      expect(await undoBanner.textContent()).toContain('Rule removed');
      expect(await undoBanner.textContent()).toContain('Undo');

      // Undo restores both rule and group membership ("one component" answer)
      await undoBanner.locator('[data-action="undo-removed-rule"]').click();
      await undoBanner.waitFor({ state: 'detached' });
      await expect.poll(() => designStore.read(ruleFile)).not.toBeNull();
      expect(Object.values(store.readLayers().layers).filter(l => l.match?.rule === ruleFile && Boolean(l.group))).toHaveLength(2);
      await page.locator('[data-part="on-spec-row"]:not([data-spec-state="no-rule"])', { hasText: 'PlanCard' }).first().waitFor();

      // Remove again, reload to mimic later session, and re-import Figma -> offers "Removed in Luci: Plan Card"
      const rowAgain = page.locator('[data-part="on-spec-row"]', { hasText: 'PlanCard' }).first();
      await rowAgain.locator('[data-action="remove-rule-open"]').click();
      await rowAgain.locator('[data-action="remove-rule-confirm"]').click();
      await page.locator('[data-part="on-spec-row"][data-spec-state="no-rule"]').first().waitFor();

      const reimportOffer = store.importFrame(groupedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });
      expect(reimportOffer.diffItems.some(i => i.group === 'removed-in-luci')).toBe(true);

      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();
      const offerCard = page.locator('[data-part="figma-diff-item"]', { hasText: 'Removed in Luci: Plan Card' });
      await offerCard.waitFor();
      expect(await offerCard.textContent()).toContain('Restore it from Figma?');
      expect(await offerCard.locator('[data-action="figma-restore-removed"]').textContent()).toBe('Restore');
      expect(await offerCard.locator('[data-action="figma-keep-removed"]').textContent()).toBe('Keep removed');

      // Click Keep removed -> remembered on identical re-import
      await offerCard.locator('[data-action="figma-keep-removed"]').click();
      await offerCard.waitFor({ state: 'detached' });
      const quiet = store.importFrame(groupedPayload, { now: '2026-12-01T11:15:00.000Z', role: 'Designer' });
      expect(quiet.diffItems.some(i => i.group === 'removed-in-luci')).toBe(false);

      // Modify layer in Figma -> offered again -> Restore restores rule + grouping
      const changedPayload = structuredClone(groupedPayload);
      changedPayload.nodes[1]!.layout!.padding = [32, 32, 32, 32];
      store.importFrame(changedPayload, { now: '2026-12-01T11:30:00.000Z', role: 'Designer' });
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();
      const offerAgain = page.locator('[data-part="figma-diff-item"]', { hasText: 'Removed in Luci: Plan Card' });
      await offerAgain.waitFor();
      await offerAgain.locator('[data-action="figma-restore-removed"]').click();
      await offerAgain.waitFor({ state: 'detached' });

      expect(designStore.read(ruleFile)).not.toBeNull();
      expect(Object.values(store.readLayers().layers).filter(l => l.match?.rule === ruleFile && Boolean(l.group))).toHaveLength(2);
    } finally {
      await ctx.close();
    }
  });

  it('shows Back in Figma with accepted chip in Figma tab until next import even when nothing else is waiting', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    const basePayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [
        { id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } },
        { id: '10:10', parentId: '10:1', name: 'Plan Card', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 12, padding: [24, 24, 24, 24] } },
        { id: '10:11', parentId: '10:10', name: 'Title', type: 'TEXT', text: { fontFamily: 'Inter', fontSize: 18 } }
      ],
      variables: []
    };
    store.importFrame(basePayload, {
      codeCandidates: [{ name: 'PlanCard', file: 'src/PlanCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });

    // Delete in Figma -> re-import -> Needs a match
    const deletedPayload: FigmaImportPayload = {
      figma: { fileKey: FILE_KEY, frameNodeId: '10:1', fileLabel: 'Sample UI' },
      read: { script: '1', tools: ['use_figma'] },
      nodes: [{ id: '10:1', name: 'Hero Section', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 16 } }],
      variables: []
    };
    store.importFrame(deletedPayload, { now: '2026-12-01T11:00:00.000Z', role: 'Designer' });

    // Undo delete in Figma (no other changes -> 0 pending items) -> re-import
    const cleanRestore = store.importFrame(basePayload, { now: '2026-12-01T11:30:00.000Z', role: 'Designer' });
    expect(cleanRestore.diffItems.some(i => i.group === 'back-in-figma' && i.decision === 'accepted')).toBe(true);
    expect(store.getStatus().pendingDiffCount).toBe(0);

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();

      const backGroup = page.locator('[data-group="back-in-figma"]');
      await backGroup.waitFor();
      const text = await backGroup.textContent();
      expect(text).toContain('Back in Figma: Plan Card (same Figma ID)');
      expect(await backGroup.locator('.fg-chip').textContent()).toBe('Accepted');

      // Decided diff chips render plain words matching buttons, never raw stored values
      store.importFrame(basePayload, { now: '2026-12-01T12:00:00.000Z', role: 'Designer' });
      const currentPending = {
        version: 1 as const,
        fileKey: FILE_KEY,
        frameNodeId: '10:1',
        importedAt: '2026-12-01T12:05:00.000Z',
        snapshot: {
          version: 1 as const,
          fileKey: FILE_KEY,
          frameNodeId: '10:1',
          fileLabel: 'Sample UI',
          frameLabel: 'Hero Section',
          importedAt: '2026-12-01T12:05:00.000Z',
          payload: basePayload
        },
        items: [
          {
            id: 'diff:removed-1',
            group: 'removed-in-luci' as const,
            title: 'Removed in Luci: Plan Card',
            detail: 'Kept removed',
            targetKey: 'figma-com.component.plan-card.design.md',
            decision: 'kept-removed' as const
          },
          {
            id: 'diff:removed-2',
            group: 'removed-in-luci' as const,
            title: 'Removed in Luci: Badge',
            detail: 'Restored',
            targetKey: 'figma-com.component.badge.design.md',
            decision: 'restored' as const
          },
          {
            id: 'diff:ov-1',
            group: 'local-overrides' as const,
            title: 'Local override on Plan Card',
            detail: 'Figma value used',
            targetKey: `node:${FILE_KEY}:10:10`,
            decision: 'used-figma' as const
          },
          {
            id: 'diff:ov-2',
            group: 'local-overrides' as const,
            title: 'Local override on Badge',
            detail: 'Local override kept',
            targetKey: `node:${FILE_KEY}:10:11`,
            decision: 'kept-override' as const
          },
          {
            id: 'diff:nm-1',
            group: 'needs-match' as const,
            title: 'Needs a match: Manual Box',
            detail: 'Kept as manual rule',
            targetKey: `node:${FILE_KEY}:10:12`,
            decision: 'manual' as const
          },
          {
            id: 'diff:nm-2',
            group: 'needs-match' as const,
            title: 'Needs a match: Removed Box',
            detail: 'Rule removed',
            targetKey: `node:${FILE_KEY}:10:13`,
            decision: 'removed' as const
          },
          {
            id: 'diff:nm-3',
            group: 'needs-match' as const,
            title: 'Needs a match: Rematched Box',
            detail: 'Matched again',
            targetKey: `node:${FILE_KEY}:10:14`,
            decision: 'rematched' as const
          },
          {
            id: 'diff:comp:rejected',
            group: 'components-changed' as const,
            title: 'Badge gap 8px -> 12px',
            detail: '1 component affected.',
            targetKey: `node:${FILE_KEY}:10:15`,
            before: '8px',
            after: '12px',
            decision: 'rejected' as const
          },
          {
            id: 'diff:comp:pending',
            group: 'components-changed' as const,
            title: 'Plan Card padding 24px -> 32px',
            detail: '1 component affected.',
            targetKey: `node:${FILE_KEY}:10:10`,
            before: '24px',
            after: '32px',
            decision: 'pending' as const
          }
        ]
      };
      store.writePendingDiff(currentPending);
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();
      await page.locator('[data-group="removed-in-luci"]').waitFor();
      expect(await page.locator('[data-group="removed-in-luci"] .fg-chip').allTextContents()).toEqual(['Kept removed', 'Restored']);
      expect(await page.locator('[data-group="local-overrides"] .fg-chip').allTextContents()).toEqual(['Figma value used', 'Local override kept']);
      expect(await page.locator('[data-group="needs-match"] .fg-chip').allTextContents()).toEqual(['Kept as manual rule', 'Rule removed', 'Matched again']);
      expect(await page.locator('[data-group="components-changed"] .fg-chip').allTextContents()).toEqual(['Rejected']);

      // Next clean import clears it
      store.importFrame(basePayload, { now: '2026-12-01T12:10:00.000Z', role: 'Designer' });
      await page.reload();
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-tab="figma"]').click();
      await page.locator('[data-part="figma-panel"]').waitFor();
      expect(await page.locator('[data-group="back-in-figma"]').count()).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it('shows plural "<N> Figma changes" pill when multiple pending diff items exist', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    store.importFrame(makePayload(24, 'Plan Card'), {
      codeCandidates: [{ name: 'PlanCard', file: 'src/PlanCard.tsx' }],
      now: '2026-12-01T10:00:00.000Z',
      role: 'Designer'
    });
    const payload = makePayload(32, 'Plan Card');
    store.writePendingDiff({
      version: 1,
      importedAt: '2026-12-01T11:00:00.000Z',
      fileKey: FILE_KEY,
      frameNodeId: '10:1',
      snapshot: {
        version: 1,
        fileKey: FILE_KEY,
        frameNodeId: '10:1',
        fileLabel: 'Sample UI',
        frameLabel: 'Hero Section',
        importedAt: '2026-12-01T11:00:00.000Z',
        payload
      },
      items: [
        {
          id: 'diff:comp:pending-1',
          group: 'components-changed',
          title: 'Plan Card padding 24px -> 32px',
          detail: '1 component affected.',
          targetKey: `node:${FILE_KEY}:10:10`,
          before: '24px',
          after: '32px',
          decision: 'pending'
        },
        {
          id: 'diff:comp:pending-2',
          group: 'components-changed',
          title: 'Plan Card radius 8px -> 12px',
          detail: '1 component affected.',
          targetKey: `node:${FILE_KEY}:10:10`,
          before: '8px',
          after: '12px',
          decision: 'pending'
        }
      ]
    });
    expect(store.getStatus().pendingDiffCount).toBe(2);

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      const pill = page.locator('[data-part="on-spec-pill"]');
      await expect.poll(async () => (await pill.textContent()) ?? '', { timeout: 5_000 }).toMatch(/\b2 Figma changes\b/);
    } finally {
      await ctx.close();
    }
  });

  it('re-test 8b G-2: 16 between the Figma answer buttons (Not built yet, Don\'t check this layer, Point at it) and the custom selector or token name field, light and dark', async () => {
    const dir = tempProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    new FigmaStore(dir).importFrame(makePayload(24), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);
    const { ctx, page } = await openWithBridge(bridge.url, bridge.figmaToken);
    try {
      await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-part="figma-custom-input"]').first().waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await page.emulateMedia({ colorScheme: theme });
        await page.evaluate(t => document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('.luci-theme')!.setAttribute('data-theme', t), theme);
        await page.waitForTimeout(300);
        const r = await page.evaluate(() => {
          const card = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-part="figma-question-card"]')!;
          const buttons = Array.from(card.querySelectorAll('[data-action="figma-answer-option"], [data-action="figma-point-element"]'));
          const field = card.querySelector('[data-part="figma-custom-input"]')!.getBoundingClientRect();
          const save = card.querySelector('[data-action="figma-answer-custom"]')!.getBoundingClientRect();
          const prompt = card.querySelector('.fg-prompt')!.getBoundingClientRect();
          return {
            words: buttons.map(b => (b.textContent ?? '').trim()),
            gap: Math.min(field.top, save.top) - Math.max(...buttons.map(b => b.getBoundingClientRect().bottom)),
            promptGap: Math.min(...buttons.map(b => b.getBoundingClientRect().top)) - prompt.bottom
          };
        });
        for (const word of ['Not built yet', "Don't check this layer", 'Point at it']) if (!r.words.includes(word)) failing.push(`${theme}: no "${word}" button (${r.words.join(', ')})`);
        if (Math.abs(r.gap - 16) > 0.5) failing.push(`${theme}: ${r.gap}px between the answer buttons and the custom field (expected space-16)`);
        if (Math.abs(r.promptGap - 8) > 0.5) failing.push(`${theme}: ${r.promptGap}px between the question and the answer buttons (expected 8, as before)`);
      }
      expect(failing).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});

describe('Hand re-test fixes (Batch 9)', { timeout: 120_000 }, () => {
  let galleryBundle: string;
  beforeAll(async () => { galleryBundle = await captureBundle(); }, 60_000);

  it('re-test S-9: Figma chips are kit badges and show on the panel and in cards', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle, { question: true });
    const failing: string[] = [];
    try {
      const check = (where: string, chips: GalleryLook[], words: string[]) => {
        expect(chips.map(c => c.text).sort(), where).toEqual([...words].sort());
        for (const c of chips) {
          failing.push(...badgeProblems(where, c));
          const [fill, color] = c.text === 'Local override' ? ['primary-soft', 'link'] : c.text === 'Needs a match' ? ['warning-bg', 'ink'] : ['surface-sunken', 'ink'];
          if (c.fill !== c.tokens[fill!]) failing.push(`${where} "${c.text}": fill ${c.fill}, expected ${fill} ${c.tokens[fill!]}`);
          if (c.color !== c.tokens[color!]) failing.push(`${where} "${c.text}": text ${c.color}, expected ${color} ${c.tokens[color!]}`);
        }
      };
      for (const theme of GALLERY_THEMES) {
        await openGalleryTab(page, 'figma');
        await setGalleryTheme(page, theme);
        check(`${theme} Figma tab`, await readGallery(page, '[data-part="figma-panel"]', '.fg-chip'),
          ['Imported from Figma', 'Accepted', 'Imported from Figma', 'Local override', 'Needs a match', 'Question waiting for you', 'Waiting for a build']);
        await openGalleryTab(page, 'on-spec');
        check(`${theme} list card`, await readGallery(page, galleryRow('g-figma'), '.fg-chip'), ['Imported from Figma', 'Local override']);
        await openGalleryPopover(page, 'g-figma');
        await setGalleryTheme(page, theme);
        await page.locator(`${GALLERY_POPOVER} [data-action="why-rule"]`).click();
        check(`${theme} pin popover with Why this rule?`, await readGallery(page, GALLERY_POPOVER, '.fg-chip'), ['Imported from Figma', 'Local override', 'Local override']);
        // It stays open for the card too; close it for the next theme
        await page.locator(`${GALLERY_POPOVER} [data-action="why-rule"]`).click();
        await page.locator(`${GALLERY_POPOVER} [data-action="close-popover"]`).click();
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });

  it('re-test S-11: the Figma pointing banner and the Figma tab boxes are kit confirm cards', async () => {
    const failing: string[] = [];
    const check = async (page: Page, scope: string, box: string) => {
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const [b] = await readGallery(page, scope, `[data-part="${box}"]`);
        expect(b, `${theme}: ${box} shows`).toBeTruthy();
        failing.push(...boxProblems(theme, b!));
        if (!(await page.locator(`${scope} [data-part="${box}"].confirm-card`).count())) failing.push(`${theme} ${box}: not a kit confirm card`);
        const [label] = await readGallery(page, `[data-part="${box}"]`, '.os-sub');
        if (label!.ratio < 4.5) failing.push(`${theme} ${box} "${label!.text.slice(0, 40)}": ${label!.ratio}:1 (needs 4.5:1)`);
      }
    };
    // The banner straight on the panel: Change match on a card with no rule, then picking on the page
    const page = await openOnSpecGallery(browser, galleryBundle);
    try {
      await openGalleryTab(page, 'on-spec');
      const row = page.locator(galleryRow('g-ambiguous'));
      await row.locator('[data-action="change-figma-match"]').click();
      await row.locator('[data-part="choose-figma-rule-option"]').first().click();
      await row.locator('[data-action="choose-figma-rule-confirm"]').click();
      if ((await page.locator('[data-part="on-spec-panel"]').count()) === 0) await page.locator('[data-part="on-spec-pill"]').click();
      await page.locator('[data-part="figma-pointing-banner"]').waitFor();
      await check(page, '[data-part="on-spec-panel"]', 'figma-pointing-banner');
    } finally {
      await page.context().close();
    }
    // The boxes in the Figma tab's cards
    const tab = await openOnSpecGallery(browser, galleryBundle);
    try {
      await openGalleryTab(tab, 'figma');
      const item = (id: string) => tab.locator(`[data-part="figma-diff-item"][data-item-id="${id}"]`);
      await item('d-change').locator('[data-action="figma-reject-open"]').click();
      await check(tab, '[data-part="figma-panel"]', 'figma-reject-box');
      await item('d-match').locator('[data-action="figma-use-this-one"]').click();
      await tab.locator('[data-part="figma-swap-confirm-box"]').waitFor();
      await check(tab, '[data-part="figma-panel"]', 'figma-swap-confirm-box');
      await tab.locator('[data-action="figma-change-match"]').first().click();
      await check(tab, '[data-part="figma-panel"]', 'figma-change-match-box');
    } finally {
      await tab.context().close();
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-12: Figma section headings use the heading token', async () => {
    const page = await openOnSpecGallery(browser, galleryBundle, { question: true });
    const failing: string[] = [];
    try {
      await openGalleryTab(page, 'figma');
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const r = await page.evaluate(() => {
          const lc = (window as any).__lc;
          const panel = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-part="figma-panel"]') as HTMLElement;
          const token = (prop: string) => getComputedStyle(panel).getPropertyValue(prop).trim();
          const probe = document.createElement('span');
          probe.style.color = 'var(--luci-color-ink)';
          panel.appendChild(probe);
          const ink = getComputedStyle(probe).color;
          probe.remove();
          const look = (el: Element) => {
            const cs = getComputedStyle(el);
            return { text: (el.textContent ?? '').trim(), font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`, color: cs.color, ratio: lc.contrast(el) };
          };
          return {
            ink,
            heading: `${token('--luci-type-heading-size')}/${token('--luci-type-heading-line')} ${token('--luci-type-heading-weight')}`,
            small: `${token('--luci-type-small-size')}/${token('--luci-type-small-line')} 600`,
            titles: Array.from(panel.querySelectorAll('.fg-section-title')).map(look),
            labels: Array.from(panel.querySelectorAll('.fg-group-label')).map(look)
          };
        });
        expect(r.heading, 'heading token').toBe('16px/24px 600');
        expect(r.small, 'small token at 600').toBe('14px/22px 600');
        expect(r.titles.map(t => t.text), `${theme}: section headings`).toEqual(['Question waiting for you (1)', 'Re-import diff (2 to review)', 'Imported rules (4)']);
        expect(r.labels.map(l => l.text), `${theme}: diff group labels`).toEqual(['Components changed (2)', 'Needs a match (1)']);
        for (const t of r.titles) {
          if (t.font !== r.heading) failing.push(`${theme} heading "${t.text}": ${t.font}, expected the heading token ${r.heading}`);
          if (t.color !== r.ink) failing.push(`${theme} heading "${t.text}": colour ${t.color}, expected ink ${r.ink}`);
          if (t.ratio < 4.5) failing.push(`${theme} heading "${t.text}": ${t.ratio}:1 (needs 4.5:1)`);
        }
        // One step below the heading: small at 600, in ink (Lucas's answer 7)
        for (const l of r.labels) {
          if (l.font !== r.small) failing.push(`${theme} group label "${l.text}": ${l.font}, expected small at 600 ${r.small}`);
          if (l.color !== r.ink) failing.push(`${theme} group label "${l.text}": colour ${l.color}, expected ink ${r.ink}`);
          if (l.ratio < 4.5) failing.push(`${theme} group label "${l.text}": ${l.ratio}:1 (needs 4.5:1)`);
        }
      }
      expect(failing).toEqual([]);
    } finally {
      await page.context().close();
    }
  });
});

describe('Hand re-test fixes (Batch 10)', { timeout: 120_000 }, () => {
  let galleryBundle: string;
  beforeAll(async () => { galleryBundle = await captureBundle(); }, 60_000);

  it('re-test S-15: the Point at it banner is one kit confirm card with no icon and Cancel, from a card and from the Figma tab', async () => {
    const BANNER = '[data-part="figma-pointing-banner"]';
    const BANNER_TEXT = 'Hover and click the matching element. Press ↑ to select the element around it. Esc cancels.';
    const failing: string[] = [];

    type BannerMarkup = {
      classList: string[];
      children: Array<{ tag: string; className: string }>;
      buttonClass: string | null;
    };
    const markupByTheme = new Map<string, { card?: BannerMarkup; figma?: BannerMarkup }>();

    const checkBanner = async (page: Page, way: 'card' | 'figma') => {
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const where = `${way} (${theme})`;

        const boxes = await readGallery(page, '[data-part="on-spec-panel"]', BANNER);
        if (boxes.length !== 1) {
          failing.push(`${where}: expected 1 pointing banner, got ${boxes.length}`);
        } else {
          failing.push(...boxProblems(where, boxes[0]!));
        }

        const hasConfirmCard = (await page.locator(`[data-part="on-spec-panel"] ${BANNER}.confirm-card`).count()) > 0;
        if (!hasConfirmCard) failing.push(`${where}: banner does not have class confirm-card`);

        const dom = await page.evaluate((sel) => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const banner = root.querySelector(sel) as HTMLElement | null;
          if (!banner) return null;
          const svgs = Array.from(banner.querySelectorAll('svg'));
          const btns = Array.from(banner.querySelectorAll('button'));
          return {
            svgCount: svgs.length,
            buttons: btns.map(b => ({
              text: (b.textContent ?? '').trim(),
              action: b.getAttribute('data-action'),
              className: b.getAttribute('class') ?? ''
            })),
            markup: {
              classList: Array.from(banner.classList),
              children: Array.from(banner.querySelectorAll('*')).map(el => ({
                tag: el.tagName.toLowerCase(),
                className: el.getAttribute('class') ?? ''
              })),
              buttonClass: btns[0]?.getAttribute('class') ?? null
            }
          };
        }, BANNER);

        if (!dom) {
          failing.push(`${where}: pointing banner missing from DOM`);
          continue;
        }

        if (dom.svgCount !== 0) {
          failing.push(`${where}: expected no icon in the banner, got ${dom.svgCount} svg`);
        }

        const labels = await readGallery(page, BANNER, '.os-sub');
        if (labels.length !== 1) {
          failing.push(`${where}: expected 1 .os-sub label, got ${labels.length}`);
        } else {
          const label = labels[0]!;
          if (label.text !== BANNER_TEXT) {
            failing.push(`${where}: banner text ${JSON.stringify(label.text)}, expected ${JSON.stringify(BANNER_TEXT)}`);
          }
          if (label.ratio < 4.5) {
            failing.push(`${where}: banner text contrast ${label.ratio}:1 (needs 4.5:1)`);
          }
        }

        if (dom.buttons.length !== 1) {
          failing.push(`${where}: expected 1 button in banner, got ${dom.buttons.length}`);
        } else {
          const btn = dom.buttons[0]!;
          if (btn.text !== 'Cancel') failing.push(`${where}: button text ${JSON.stringify(btn.text)}, expected "Cancel"`);
          if (btn.action !== 'figma-point-cancel') failing.push(`${where}: button data-action ${JSON.stringify(btn.action)}, expected "figma-point-cancel"`);
        }

        const entry = markupByTheme.get(theme) ?? {};
        entry[way] = dom.markup;
        markupByTheme.set(theme, entry);
      }
    };

    const cancelAndVerifyDetached = async (page: Page, way: 'card' | 'figma') => {
      const cancelBtn = page.locator(`${BANNER} button[data-action="figma-point-cancel"]`);
      if ((await cancelBtn.count()) !== 1) {
        failing.push(`${way}: expected 1 Cancel button with data-action="figma-point-cancel", got ${await cancelBtn.count()}`);
        return;
      }
      await cancelBtn.click();
      await page.locator(BANNER).waitFor({ state: 'detached' });
    };

    // 1. From a card
    const cardPage = await openOnSpecGallery(browser, galleryBundle);
    try {
      await openGalleryTab(cardPage, 'on-spec');
      const row = cardPage.locator(galleryRow('g-ambiguous'));
      await row.locator('[data-action="change-figma-match"]').click();
      await row.locator('[data-part="choose-figma-rule-option"]').first().click();
      await row.locator('[data-action="choose-figma-rule-confirm"]').click();
      if ((await cardPage.locator('[data-part="on-spec-panel"]').count()) === 0) await cardPage.locator('[data-part="on-spec-pill"]').click();
      await cardPage.locator(BANNER).waitFor();
      await checkBanner(cardPage, 'card');
      await cancelAndVerifyDetached(cardPage, 'card');
    } finally {
      await cardPage.context().close();
    }

    // 2. From the Figma tab
    const figmaPage = await openOnSpecGallery(browser, galleryBundle, { question: true });
    try {
      await openGalleryTab(figmaPage, 'figma');
      await figmaPage.locator('[data-action="figma-point-element"]').first().click();
      if ((await figmaPage.locator('[data-part="on-spec-panel"]').count()) === 0) await figmaPage.locator('[data-part="on-spec-pill"]').click();
      await figmaPage.locator(BANNER).waitFor();
      await checkBanner(figmaPage, 'figma');
      await cancelAndVerifyDetached(figmaPage, 'figma');
    } finally {
      await figmaPage.context().close();
    }

    for (const theme of GALLERY_THEMES) {
      const entry = markupByTheme.get(theme);
      if (!entry?.card || !entry?.figma) {
        failing.push(`${theme}: missing banner markup for comparison`);
      } else if (JSON.stringify(entry.card) !== JSON.stringify(entry.figma)) {
        failing.push(`${theme}: card and Figma tab banner markup differ (${JSON.stringify(entry.card)} vs ${JSON.stringify(entry.figma)})`);
      }
    }

    expect(failing).toEqual([]);
  });

  it('re-test 11 Figma tooltip: a cut-off answer shows its full text above the button and clear of Point at it, an answer that fits has no tooltip, names stay, light, dark and system', async () => {
    const longLabel = 'VeryLongEnterpriseBillingSummaryCardComponentWithExtremelyVerboseNamespacePathForTestingTruncationBehavior';
    const longDetail = 'src/components/billing/enterprise/EnterpriseBillingSummaryCardWithExtraLongFileName.tsx';
    const midLabel = 'FeaturedMembershipPlanSummaryCard';
    const expectedById: Record<string, string> = {
      'cand-long': `${longLabel} · 92% · ${longDetail}`,
      'cand-mid': midLabel,
      skip: 'Not built yet',
      ignore: "Don't check this layer"
    };

    const page = await openOnSpecGallery(browser, galleryBundle, { question: true });
    try {
      await page.setViewportSize({ width: 1280, height: 800 });
      await openGalleryTab(page, 'figma');
      await page.evaluate(({ ll, ld, ml }) => {
        (window as any).__handle.update({
          figma: {
            status: {
              filesCount: 1, framesCount: 1, layersCount: 4, tokensCount: 2,
              questionsCount: 1, pendingDiffCount: 0, overridesCount: 0, orphanedCount: 0, waitingCount: 0,
              matchedRules: []
            },
            questions: [{
              id: 'q1', kind: 'layer-match', fileKey: 'SampleFileKey12345678901', frameNodeId: '10:1', targetId: 'layer-3',
              prompt: 'Which component is "Hero banner"?',
              options: [
                { id: 'cand-long', label: ll, detail: ld, score: 0.92, value: '.long-card' },
                { id: 'cand-mid', label: ml },
                { id: 'skip', label: 'Not built yet' },
                { id: 'ignore', label: "Don't check this layer" }
              ],
              allowPointOnPage: true,
              createdAt: '2026-12-11T04:00:00.000Z'
            }],
            pendingDiff: null,
            layerSizes: {}
          }
        });
      }, { ll: longLabel, ld: longDetail, ml: midLabel });
      await page.locator('[data-action="figma-answer-option"][data-option-id="cand-long"]').waitFor();

      const failing: string[] = [];
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const snap = await page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const boxOf = (r: DOMRect) => ({ left: r.left, top: r.top, right: r.right, bottom: r.bottom });
          const panel = boxOf(root.querySelector('[data-part="on-spec-panel"]')!.getBoundingClientRect());
          const point = boxOf(root.querySelector('[data-action="figma-point-element"]')!.getBoundingClientRect());
          const options = Array.from(root.querySelectorAll('[data-action="figma-answer-option"]')).map(el => {
            const r = el.getBoundingClientRect();
            const tip = el.getAttribute('data-tip');
            let tipBox: { left: number; top: number; right: number; bottom: number } | null = null;
            if (tip !== null) {
              const own = getComputedStyle(el);
              const cs = getComputedStyle(el, '::after');
              const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
              const left = r.left + parseFloat(own.borderLeftWidth) + parseFloat(cs.left) + m.m41;
              const top = r.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42;
              tipBox = {
                left,
                top,
                right: left + parseFloat(cs.width),
                bottom: top + parseFloat(cs.height)
              };
            }
            const cut = Array.from(el.querySelectorAll('.fg-opt-label, .fg-opt-detail')).some(s => s.scrollWidth > s.clientWidth);
            return {
              id: el.getAttribute('data-option-id') ?? '',
              tip,
              tipPos: el.getAttribute('data-tip-pos'),
              name: el.getAttribute('aria-label'),
              cut,
              btn: boxOf(r),
              tipBox
            };
          });
          return { panel, point, options };
        });

        const byId = new Map(snap.options.map(o => [o.id, o]));
        for (const [id, full] of Object.entries(expectedById)) {
          const o = byId.get(id);
          if (!o) {
            failing.push(`${theme}: missing option ${id}`);
            continue;
          }
          const where = `${theme} option ${id}`;
          if (o.name !== full) failing.push(`${where}: aria-label ${JSON.stringify(o.name)}, expected ${JSON.stringify(full)}`);
          if (id === 'cand-long') {
            if (!o.cut) failing.push(`${where}: expected cut-off label or detail`);
            if (o.tip !== full) failing.push(`${where}: data-tip ${JSON.stringify(o.tip)}, expected ${JSON.stringify(full)}`);
            if (o.tipPos !== 'above') failing.push(`${where}: data-tip-pos ${JSON.stringify(o.tipPos)}, expected "above"`);
            if (!o.tipBox) {
              failing.push(`${where}: missing tooltip box`);
            } else {
              if (o.tipBox.bottom > o.btn.top) {
                failing.push(`${where}: tooltip bottom ${Math.round(o.tipBox.bottom)} > button top ${Math.round(o.btn.top)}`);
              }
              const overlapsPoint =
                o.tipBox.left < snap.point.right &&
                o.tipBox.right > snap.point.left &&
                o.tipBox.top < snap.point.bottom &&
                o.tipBox.bottom > snap.point.top;
              if (overlapsPoint) failing.push(`${where}: tooltip overlaps "Point at it"`);
              const insidePanel =
                o.tipBox.left >= snap.panel.left - 1 &&
                o.tipBox.right <= snap.panel.right + 1 &&
                o.tipBox.top >= snap.panel.top - 1 &&
                o.tipBox.bottom <= snap.panel.bottom + 1;
              if (!insidePanel) failing.push(`${where}: tooltip outside panel`);
            }
          } else {
            if (o.cut) failing.push(`${where}: expected option to fit without truncation`);
            if (o.tip !== null) failing.push(`${where}: unexpected data-tip ${JSON.stringify(o.tip)}`);
            if (o.tipPos !== null) failing.push(`${where}: unexpected data-tip-pos ${JSON.stringify(o.tipPos)}`);
          }
        }
      }
      expect(failing).toEqual([]);

      const midBtn = page.locator('[data-action="figma-answer-option"][data-option-id="cand-mid"]');
      await page.setViewportSize({ width: 320, height: 800 });
      await expect.poll(async () => ({
        tip: await midBtn.getAttribute('data-tip'),
        pos: await midBtn.getAttribute('data-tip-pos')
      })).toEqual({ tip: midLabel, pos: 'above' });

      await page.setViewportSize({ width: 1280, height: 800 });
      await expect.poll(async () => ({
        tip: await midBtn.getAttribute('data-tip'),
        pos: await midBtn.getAttribute('data-tip-pos')
      })).toEqual({ tip: null, pos: null });
    } finally {
      await page.context().close();
    }
  });
});
