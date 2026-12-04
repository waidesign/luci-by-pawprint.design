/// <reference lib="dom" />
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build } from 'esbuild';
import { chromium, type Browser } from 'playwright';
import { launch } from '../../capture/test/browser.js';
import { FigmaStore, SpecStore, initProject } from '@luci-dev/brain';
import type { FigmaImportPayload } from '@luci-dev/format/figma';
import { SkillRegistry } from '@luci-dev/skills';
import { startBridge, type Bridge } from '../../cli/src/serve/bridge.js';

const FILE_KEY = 'c2Udyeu6M7UTYFEfRX4RQx';
const projects: string[] = [];

/* Copied verbatim from E:\luci-figma-test (src/index.css + MetricsSection.css + MetricCard.css) — no added @media rules. */
const METRICS_CSS = `
:root {
  --color-forest-800: #26372c;
  --color-forest-100: #e1eae4;
  --color-moss-100: #ebf0e3;
  --color-neutral-100: #edf1ee;
  --color-tailwind-slate-50: #f8fafc;
  --color-tailwind-neutral-700: #404040;
  --color-black: #1e1e1e;

  --font-family-heading: 'Source Serif Pro', Georgia, serif;
  --font-family-body: 'Inter', system-ui, sans-serif;
  --font-weight-regular: 400;

  --font-size-md: 16px;
  --font-size-2xl: 24px;
  --font-size-5xl: 48px;
  --line-height-md: 24px;
  --line-height-2xl: 32px;
  --line-height-4xl: 48px;
  --line-height-5xl: 56px;

  --spacing-1: 8px;
  --spacing-3: 24px;
  --spacing-4: 32px;
  --spacing-5: 40px;
  --spacing-10: 80px;

  --radius-lg: 24px;

  font-family: var(--font-family-body);
  font-synthesis: none;
  text-rendering: optimizeLegibility;
  -webkit-font-smoothing: antialiased;
  -moz-osx-font-smoothing: grayscale;
}

*,
*::before,
*::after {
  box-sizing: border-box;
}

body {
  margin: 0;
}

h2,
h3,
p {
  margin: 0;
}

.metrics-section {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 0 var(--spacing-10);
}
.metrics-section__container {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 40px;
  width: 100%;
  max-width: 1280px;
  overflow-wrap: break-word;
}
.metrics-section__intro {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--spacing-3);
  width: 100%;
  max-width: 800px;
  text-align: center;
}
.metrics-section__heading {
  width: 100%;
  font-family: var(--font-family-heading);
  font-weight: var(--font-weight-regular);
  font-size: var(--font-size-5xl);
  line-height: var(--line-height-5xl);
  color: var(--color-forest-800);
}
.metrics-section__heading em { font-style: italic; }
.metrics-section__description {
  width: 100%;
  font-family: var(--font-family-body);
  font-weight: var(--font-weight-regular);
  font-size: var(--font-size-md);
  line-height: var(--line-height-md);
  color: var(--color-tailwind-neutral-700);
}
.metrics-section__grid {
  display: flex;
  align-items: flex-start;
  justify-content: center;
  gap: var(--spacing-5);
  width: 100%;
}
.metrics-section__column {
  display: flex;
  flex: 1 0 0;
  flex-direction: column;
  align-items: flex-start;
  justify-content: center;
  gap: 40px;
  min-width: 1px;
  max-width: 400px;
}
.metric-card {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  padding: var(--spacing-4);
  border-radius: var(--radius-lg);
}
.metric-card--tall {
  flex: 1 0 0;
  align-self: stretch;
  justify-content: space-between;
  min-width: 1px;
  max-width: 400px;
}
.metric-card--compact {
  gap: var(--spacing-5);
  width: 100%;
}
.metric-card--forest { background: var(--color-forest-100); }
.metric-card--moss { background: var(--color-moss-100); }
.metric-card--neutral { background: var(--color-neutral-100); }
.metric-card--slate { background: var(--color-tailwind-slate-50); }
.metric-card__content {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-1);
  width: 100%;
}
.metric-card__value {
  font-family: var(--font-family-heading);
  font-style: italic;
  font-weight: var(--font-weight-regular);
  font-size: var(--font-size-5xl);
  line-height: var(--line-height-5xl);
  color: var(--color-forest-800);
}
.metric-card__label {
  font-family: var(--font-family-heading);
  font-weight: var(--font-weight-regular);
  font-size: var(--font-size-2xl);
  line-height: var(--line-height-2xl);
  color: var(--color-black);
}
.metric-card__description {
  width: 100%;
  font-family: var(--font-family-body);
  font-weight: var(--font-weight-regular);
  font-size: var(--font-size-md);
  line-height: var(--line-height-md);
  color: var(--color-tailwind-neutral-700);
}
`;

function renderPageHtml(options: { reactFibers: boolean; mossTextVariant?: boolean }): string {
  const card = (tone: string, layout: string, extraClass = '') => `
    <article class="metric-card metric-card--${layout} metric-card--${tone}${extraClass ? ` ${extraClass}` : ''}">
      <div class="metric-card__content">
        <p class="metric-card__value">Metric</p>
        <h3 class="metric-card__label">Label</h3>
      </div>
      <p class="metric-card__description">Description</p>
    </article>`;

  const reactScript = options.reactFibers
    ? `<script>
      function MetricsSection() {}
      function MetricCard() {}
      const KEY = '__reactFiber$repro';
      const secFiber = { type: MetricsSection, return: null };
      const attach = (el, owner) => {
        el[KEY] = { type: el.tagName.toLowerCase(), return: owner };
        for (const c of el.children) attach(c, owner);
      };
      attach(document.querySelector('section'), secFiber);
      for (const a of document.querySelectorAll('article')) {
        attach(a, { type: MetricCard, return: secFiber });
      }
    </script>`
    : '';

  return `<!doctype html>
<html>
<head><meta charset="utf-8"><style>${METRICS_CSS}${options.mossTextVariant ? '\n.metric-card--moss-variant .metric-card__value { color: #14532d; }' : ''}</style></head>
<body>
  <div id="root">
    <section class="metrics-section">
      <div class="metrics-section__container">
        <div class="metrics-section__intro">
          <h2 class="metrics-section__heading">Heading <em>Heading</em> Heading</h2>
          <p class="metrics-section__description">Description</p>
        </div>
        <div class="metrics-section__grid">
          ${card('forest', 'tall')}
          <div class="metrics-section__column">
            ${card('moss', 'compact', options.mossTextVariant ? 'metric-card--moss-variant' : '')}
            ${card('neutral', 'compact')}
          </div>
          ${card('slate', 'tall')}
        </div>
      </div>
    </section>
  </div>
  ${reactScript}
</body>
</html>`;
}

const rgb = (hex: string) => {
  const n = parseInt(hex.slice(1), 16);
  return { r: ((n >> 16) & 255) / 255, g: ((n >> 8) & 255) / 255, b: (n & 255) / 255, a: 1 };
};

function makeMetricsPayload(options: { mossValueHex?: string } = {}): FigmaImportPayload {
  const mossValueColor = options.mossValueHex ?? '#26372c';
  const makeCardNodes = (
    id: string,
    parentId: string,
    opts: { bg: string; height: number; compact: boolean; valColor: string }
  ) => ([
    {
      id,
      parentId,
      name: 'Metric Card',
      type: 'FRAME' as const,
      size: { width: 400, height: opts.height, sizingH: 'FILL' as const, sizingV: 'FILL' as const },
      layout: {
        mode: 'VERTICAL' as const,
        ...(opts.compact ? { gap: 40 } : {}),
        padding: [32, 32, 32, 32] as [number, number, number, number],
        primaryAlign: opts.compact ? 'MIN' : 'SPACE_BETWEEN',
        counterAlign: 'MIN',
        wrap: false
      },
      style: { fills: [{ type: 'SOLID' as const, color: rgb(opts.bg) }], radius: [24, 24, 24, 24] as [number, number, number, number] }
    },
    {
      id: `${id}01`,
      parentId: id,
      name: 'Metric Content',
      type: 'FRAME' as const,
      layout: { mode: 'VERTICAL' as const, gap: 8, primaryAlign: 'MIN', counterAlign: 'MIN', wrap: false }
    },
    {
      id: `${id}02`,
      parentId: `${id}01`,
      name: 'Metric Value',
      type: 'TEXT' as const,
      style: { fills: [{ type: 'SOLID' as const, color: rgb(opts.valColor) }] },
      text: { fontFamily: 'Source Serif Pro', fontWeight: 400, fontSize: 48, lineHeight: { unit: 'PIXELS' as const, value: 56 } }
    },
    {
      id: `${id}03`,
      parentId: `${id}01`,
      name: 'Metric Label',
      type: 'TEXT' as const,
      style: { fills: [{ type: 'SOLID' as const, color: rgb('#1e1e1e') }] },
      text: { fontFamily: 'Source Serif Pro', fontWeight: 400, fontSize: 24, lineHeight: { unit: 'PIXELS' as const, value: 32 } }
    },
    {
      id: `${id}04`,
      parentId: id,
      name: 'Metric Description',
      type: 'TEXT' as const,
      style: { fills: [{ type: 'SOLID' as const, color: rgb('#404040') }] },
      text: { fontFamily: 'Inter', fontWeight: 400, fontSize: 16, lineHeight: { unit: 'PIXELS' as const, value: 24 } }
    }
  ]);

  return {
    figma: { fileKey: FILE_KEY, frameNodeId: '30:544', fileLabel: 'Document' },
    read: { script: '1', tools: ['use_figma'] },
    nodes: [
      { id: '30:544', name: 'Metrics Section', type: 'FRAME', size: { width: 1440, height: 800, sizingH: 'FIXED', sizingV: 'FIXED' }, layout: { mode: 'VERTICAL', gap: 10, padding: [0, 80, 0, 80], primaryAlign: 'MIN', counterAlign: 'CENTER' } },
      { id: '30:4', parentId: '30:544', name: 'Content Container', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 40, primaryAlign: 'MIN', counterAlign: 'CENTER' } },
      { id: '30:5', parentId: '30:4', name: 'Intro Content', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 24, primaryAlign: 'MIN', counterAlign: 'CENTER' } },
      {
        id: '30:6',
        parentId: '30:5',
        name: 'Heading',
        type: 'TEXT',
        style: { fills: [{ type: 'SOLID', color: rgb('#26372c') }] },
        text: { fontFamily: 'Source Serif Pro', fontWeight: 400, fontSize: 48, lineHeight: { unit: 'PIXELS', value: 56 }, textAlign: 'CENTER' }
      },
      {
        id: '30:7',
        parentId: '30:5',
        name: 'Description',
        type: 'TEXT',
        style: { fills: [{ type: 'SOLID', color: rgb('#404040') }] },
        text: { fontFamily: 'Inter', fontWeight: 400, fontSize: 16, lineHeight: { unit: 'PIXELS', value: 24 }, textAlign: 'CENTER' }
      },
      { id: '30:8', parentId: '30:4', name: 'Metrics Grid', type: 'FRAME', layout: { mode: 'HORIZONTAL', gap: 40, primaryAlign: 'CENTER', counterAlign: 'MIN' } },
      ...makeCardNodes('30:9', '30:8', { bg: '#e1eae4', height: 536, compact: false, valColor: '#26372c' }),
      { id: '30:14', parentId: '30:8', name: 'Metric Column', type: 'FRAME', layout: { mode: 'VERTICAL', gap: 40, primaryAlign: 'CENTER', counterAlign: 'MIN' } },
      ...makeCardNodes('30:15', '30:14', { bg: '#ebf0e3', height: 248, compact: true, valColor: mossValueColor }),
      ...makeCardNodes('30:20', '30:14', { bg: '#edf1ee', height: 248, compact: true, valColor: '#26372c' }),
      ...makeCardNodes('30:25', '30:8', { bg: '#f8fafc', height: 536, compact: false, valColor: '#26372c' })
    ],
    variables: []
  };
}

function makeProject(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'luci-metrics-repro-'));
  projects.push(dir);
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'metrics-app', dependencies: { react: '19.2.1' } }), 'utf8');
  fs.mkdirSync(path.join(dir, 'src', 'components'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'components', 'MetricCard.tsx'), 'export function MetricCard() { return null; }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'components', 'MetricsSection.tsx'), 'export function MetricsSection() { return null; }\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'index.css'), METRICS_CSS, 'utf8');
  return dir;
}

let browser: Browser;
let server: http.Server;
let origin: string;
let bundle: string;
const bridges: Bridge[] = [];

beforeAll(async () => {
  const entry = fileURLToPath(new URL('../src/script.ts', import.meta.url));
  const built = build({ entryPoints: [entry], bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
  server = http.createServer((req, res) => {
    const url = req.url ?? '/';
    const html = url.startsWith('/prod-variant')
      ? renderPageHtml({ reactFibers: false, mossTextVariant: true })
      : url.startsWith('/prod')
        ? renderPageHtml({ reactFibers: false })
        : url.startsWith('/variant')
          ? renderPageHtml({ reactFibers: true, mossTextVariant: true })
          : renderPageHtml({ reactFibers: true });
    res.writeHead(200, { 'content-type': 'text/html' }).end(html);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const channel = process.env.LUCI_TEST_CHANNEL?.trim();
  [browser, bundle] = await Promise.all([channel ? chromium.launch({ channel }) : launch(), built.then(r => r.outputFiles[0]!.text)]);
}, 60_000);

afterAll(async () => {
  for (const b of bridges.splice(0)) await b.close();
  await browser?.close();
  await new Promise<void>(resolve => { server?.closeAllConnections(); server?.close(() => resolve()); });
  for (const dir of projects.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('MetricsSection Figma import regression (round 2)', { timeout: 90_000 }, () => {
  it('fresh one-component import puts all 4 MetricCard instances and Intro Content On spec (and works in production builds & variant text color overrides)', async () => {
    // 1. Fresh React project import, answer "one component", Point at it on Intro Content -> all 5 rows On spec
    const dir = makeProject();
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });

    const store = new FigmaStore(dir);
    const report = store.importFrame(makeMetricsPayload(), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });

    const groupQ = report.questions.find(q => q.kind === 'group-frames')!;
    expect(groupQ).toBeDefined();
    store.answerQuestion({ questionId: groupQ.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });

    const designFiles = fs.readdirSync(path.join(dir, '.luci', 'design')).filter(f => f.startsWith('figma-com.component.metric-card'));
    expect(designFiles).toEqual(['figma-com.component.metric-card.design.md']);

    const bridge = await startBridge({ projectDir: dir, port: 0, toolbarScript: () => bundle });
    bridges.push(bridge);

    const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctx.addInitScript({
      content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\nwindow.__LUCI_FIGMA_TOKEN__ = ${JSON.stringify(bridge.figmaToken)};\n${bundle}`
    });
    const page = await ctx.newPage();
    page.setDefaultTimeout(10_000);

    try {
      await page.goto(`${origin}/`);
      const pill = page.locator('[data-part="on-spec-pill"]');
      await pill.waitFor();
      await pill.click();
      await page.locator('[data-part="on-spec-panel"]').waitFor();
      await page.locator('[data-tab="figma"]').click();
      await page.locator('[data-part="figma-panel"]').waitFor();
      await page.locator('[data-action="figma-point-element"]').first().waitFor();

      // Point at Intro Content (.metrics-section__intro) -> saves .metrics-section__intro (never component name selector)
      await page.locator('[data-action="figma-point-element"]').first().click();
      await page.locator('[data-part="pick-layer"]').waitFor();
      const headingBox = (await page.locator('.metrics-section__heading').boundingBox())!;
      await page.mouse.click(headingBox.x + 8, headingBox.y + headingBox.height / 2);
      await page.locator('[data-part="figma-selected"]').waitFor();
      if ((await page.locator('[data-part="selected-name"]').textContent())?.includes('em')) {
        await page.keyboard.press('ArrowUp');
      }
      await page.keyboard.press('ArrowUp');
      await page.locator('[data-action="figma-use-element"]').click();
      await page.locator('[data-part="figma-question-card"]').waitFor({ state: 'detached' });

      const introLayer = store.readLayers().layers[`node:${FILE_KEY}:30:5`];
      expect(introLayer?.match?.code?.selector).toBe('.metrics-section__intro');
      expect(introLayer?.match?.code?.component).toBeUndefined();

      // Switch to On spec tab and check verdicts
      await page.locator('[data-tab="on-spec"]').click();
      await page.locator('[data-action="check-now"]').click();
      await expect.poll(async () => {
        const state = new SpecStore(dir).readState();
        return state.components.filter(c => c.state === 'on-spec').length;
      }).toBe(5);

      const saved = new SpecStore(dir).readState();
      const metricRows = saved.components.filter(c => c.ruleFile === '.luci/design/figma-com.component.metric-card.design.md');
      const introRows = saved.components.filter(c => c.ruleFile === '.luci/design/figma-com.component.intro-content.design.md');

      expect(saved.widths).toEqual([1440]);
      expect(metricRows).toHaveLength(4);
      expect(metricRows.every(r => r.name === 'MetricCard' && r.state === 'on-spec' && r.differences.length === 0)).toBe(true);
      expect(metricRows.every(r => r.widthsChecked.length === 1 && r.widthsChecked[0] === 1440)).toBe(true);
      expect(metricRows.map(r => r.variant).sort()).toEqual([
        'gap 40px, background-color #ebf0e3',
        'gap 40px, background-color #edf1ee',
        'justify-content space-between',
        'justify-content space-between, background-color #f8fafc'
      ]);

      expect(introRows).toHaveLength(1);
      expect(introRows[0]?.name).toBe('intro-content');
      expect(introRows[0]?.state).toBe('on-spec');
      expect(introRows[0]?.widthsChecked).toEqual([1440]);
      expect(introRows[0]?.differences).toEqual([]);

      await expect.poll(async () => page.locator('[data-part="on-spec-row"]').count()).toBe(5);
      const rowText = (await page.locator('[data-part="on-spec-row"]').allTextContents()).join('\n');
      expect(rowText).toContain('MetricCard');
      expect(rowText).toContain('intro-content');
      expect(rowText).toContain('Checked as justify-content space-between');
      expect(rowText).toContain('Checked as gap 40px, background-color #ebf0e3');
      expect(rowText).not.toContain('justify-content flex-start');
      const cardRuleMd = fs.readFileSync(path.join(dir, '.luci', 'design', 'figma-com.component.metric-card.design.md'), 'utf8');
      expect(cardRuleMd).not.toContain('justify-content flex-start');
      expect(rowText).toContain('Checked at 1440px');
      expect(rowText).not.toContain('375px');

      // 2. Production build case (no React component names): bind shared .metric-card selector -> still finds all 4 cards
      store.changeLayerMatch({ layerKey: `node:${FILE_KEY}:30:9`, selector: '.metric-card', role: 'Designer', at: '2026-12-01T10:10:00.000Z' });
      const ctxProd = await browser.newContext({ viewport: { width: 1440, height: 900 } });
      await ctxProd.addInitScript({
        content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(bridge.url)};\nwindow.__LUCI_FIGMA_TOKEN__ = ${JSON.stringify(bridge.figmaToken)};\n${bundle}`
      });
      const prodPage = await ctxProd.newPage();
      prodPage.setDefaultTimeout(10_000);
      try {
        await prodPage.goto(`${origin}/prod`);
        await prodPage.locator('[data-part="on-spec-pill"]').click();
        await prodPage.locator('[data-action="check-now"]').click();
        await expect.poll(async () => {
          const state = new SpecStore(dir).readState();
          return state.components.filter(
            c => c.id.endsWith('::/prod') && c.ruleFile === '.luci/design/figma-com.component.metric-card.design.md' && c.state === 'on-spec'
          ).length;
        }).toBe(4);
        const cards = new SpecStore(dir).readState().components.filter(
          c => c.id.endsWith('::/prod') && c.ruleFile === '.luci/design/figma-com.component.metric-card.design.md' && c.state === 'on-spec'
        );
        expect(cards).toHaveLength(4);
        expect(cards.every(c => c.widthsChecked.length === 1 && c.widthsChecked[0] === 1440)).toBe(true);
      } finally {
        await ctxProd.close();
      }
    } finally {
      await ctx.close();
    }

    // 3. Variant changing child text color too (moss card value -> #14532d) is On spec
    const dirVar = makeProject();
    await initProject(dirVar, { registry: new SkillRegistry({ user: false }) });
    const varStore = new FigmaStore(dirVar);
    const varReport = varStore.importFrame(makeMetricsPayload({ mossValueHex: '#14532d' }), { now: '2026-12-01T10:00:00.000Z', role: 'Designer' });
    const varGroupQ = varReport.questions.find(q => q.kind === 'group-frames')!;
    varStore.answerQuestion({ questionId: varGroupQ.id, optionId: 'one-component', role: 'Designer', at: '2026-12-01T10:05:00.000Z' });
    const varIntroQ = varStore.readQuestions().questions.find(q => q.kind === 'layer-match')!;
    varStore.answerQuestion({ questionId: varIntroQ.id, optionId: 'point', selector: '.metrics-section__intro', role: 'Designer', at: '2026-12-01T10:06:00.000Z' });

    const varRuleMd = fs.readFileSync(path.join(dirVar, '.luci', 'design', 'figma-com.component.metric-card.design.md'), 'utf8');
    expect(varRuleMd).toContain('metric-value color #14532d');

    const varBridge = await startBridge({ projectDir: dirVar, port: 0, toolbarScript: () => bundle });
    bridges.push(varBridge);
    const ctxVar = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await ctxVar.addInitScript({
      content: `window.__LUCI_BRIDGE__ = ${JSON.stringify(varBridge.url)};\nwindow.__LUCI_FIGMA_TOKEN__ = ${JSON.stringify(varBridge.figmaToken)};\n${bundle}`
    });
    const varPage = await ctxVar.newPage();
    varPage.setDefaultTimeout(10_000);
    try {
      await varPage.goto(`${origin}/variant`);
      await varPage.locator('[data-part="on-spec-pill"]').click();
      await varPage.locator('[data-action="check-now"]').click();
      await expect.poll(async () => {
        const state = new SpecStore(dirVar).readState();
        return state.components.filter(c => c.state === 'on-spec').length;
      }).toBe(5);
      const savedVar = new SpecStore(dirVar).readState();
      const cards = savedVar.components.filter(c => c.ruleFile === '.luci/design/figma-com.component.metric-card.design.md');
      expect(cards).toHaveLength(4);
      expect(cards.every(c => c.state === 'on-spec' && c.differences.length === 0 && c.widthsChecked.length === 1 && c.widthsChecked[0] === 1440)).toBe(true);
    } finally {
      await ctxVar.close();
    }
  });
});
