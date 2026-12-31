/// <reference lib="dom" />
/**
 * Blink 0.9 Milestone 1 browser tests (plan §3.7 + edit-trigger browser scenarios).
 * Runs against real Vite dev servers, real `luci serve` bridges, and `.luci/hooks/blink-hook.mjs`
 * with captured Claude Code payloads.
 */
import fs from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { BLINK_TEXT, type BlinkSummary } from '@luci-dev/format/capture';
import { captureBundle, launch } from '../../capture/test/browser.js';
import {
  buildToolbarBundle,
  DEFAULT_BLINK_SESSION,
  findingsText,
  openFixtureApp,
  runAgentTurn,
  spawnBlinkHook,
  styleOf,
  textOf
} from './blinkHelpers.js';
import { clickBlink, resultText as pillText, waitForResult } from './blinkPanel.js';
import { GALLERY_THEMES, badgeProblems, openGalleryTab, openOnSpecGallery, readGallery, setGalleryTheme } from './onSpecGallery.js';
import { CONTRAST_SCRIPT, setOnSpecTheme } from './themeContrast.js';

let browser: Browser;
let bundle: string;
beforeAll(async () => {
  [browser, bundle] = await Promise.all([launch(), buildToolbarBundle()]);
}, 60_000);
afterAll(async () => {
  await browser?.close();
});

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/**
 * From the next load on, count how often Blink's post-reload skeleton wait starts: it is the only
 * MutationObserver that watches `data-skeleton`. Read the count from `window.__luciSkeletonWaits`.
 */
async function countSkeletonWaits(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w = window as unknown as { __luciSkeletonWaits: number };
    w.__luciSkeletonWaits = 0;
    const observe = MutationObserver.prototype.observe;
    MutationObserver.prototype.observe = function (this: MutationObserver, target: Node, options?: MutationObserverInit) {
      if (options?.attributeFilter?.includes('data-skeleton')) w.__luciSkeletonWaits += 1;
      return observe.call(this, target, options);
    };
  });
}

/**
 * The hand-test app's studio plans: a Card (title, text, a button and an accordion, all in Card.tsx)
 * shown twice in Featured and twice in Popular, each in a two-column card grid.
 */
function studioPlansFiles(name: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name,
      type: 'module',
      dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
      devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
    }),
    'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
    'index.html': `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n`,
    'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
    'src/App.css': '.section-block { margin-bottom: 24px; }\n.card-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 16px; }\n',
    'src/App.tsx': [
      "import './App.css';",
      "import { FeaturedPlansSection } from './sections/FeaturedPlansSection.tsx';",
      "import { PopularPlansSection } from './sections/PopularPlansSection.tsx';",
      'export default function App() {',
      '  return (',
      '    <main>',
      '      <FeaturedPlansSection />',
      '      <PopularPlansSection />',
      '    </main>',
      '  );',
      '}',
      ''
    ].join('\n'),
    'src/components/Card.css': [
      '.studio-card {',
      '  border: 1px solid rgb(203, 213, 225);',
      '  border-radius: 10px;',
      '  padding: 16px;',
      '  background-color: rgb(255, 255, 255);',
      '  display: flex;',
      '  flex-direction: column;',
      '  gap: 10px;',
      '}',
      '',
      '.studio-card-title { margin: 0; font-size: 16px; font-weight: 600; }',
      '.studio-card-desc { margin: 0; font-size: 14px; color: rgb(100, 116, 139); }',
      '.studio-card-fixed-btn { width: 148px; padding: 8px 12px; border-radius: 6px; border: 1px solid rgb(37, 99, 235); background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); font-size: 13px; }',
      '.studio-card-accordion { border-top: 1px solid rgb(203, 213, 225); padding-top: 8px; }',
      '.studio-card-accordion-toggle { background: transparent; border: none; padding: 4px 0; font-size: 13px; font-weight: 600; }',
      '.studio-card-accordion-body { margin: 6px 0 0; font-size: 13px; color: rgb(100, 116, 139); }',
      ''
    ].join('\n'),
    'src/components/Card.tsx': [
      "import { useState } from 'react';",
      "import './Card.css';",
      'export function Card({ id, title, description, actionLabel = "Reserve bench", defaultOpen = false }: { id: string; title: string; description: string; actionLabel?: string; defaultOpen?: boolean }) {',
      '  const [open, setOpen] = useState(defaultOpen);',
      '  return (',
      '    <article className="studio-card" data-card-id={id}>',
      '      <h3 className="studio-card-title">{title}</h3>',
      '      <p className="studio-card-desc">{description}</p>',
      '      <button type="button" className="studio-card-fixed-btn">{actionLabel}</button>',
      '      <div className="studio-card-accordion">',
      '        <button type="button" className="studio-card-accordion-toggle" aria-expanded={open} onClick={() => setOpen(prev => !prev)}>Included studio hours</button>',
      '        {open && <p className="studio-card-accordion-body">Access from 08:00 to 20:00 on weekdays with locker storage.</p>}',
      '      </div>',
      '    </article>',
      '  );',
      '}',
      ''
    ].join('\n'),
    'src/sections/FeaturedPlansSection.tsx': [
      "import { Card } from '../components/Card.tsx';",
      'export function FeaturedPlansSection() {',
      '  return (',
      '    <section className="section-block" aria-labelledby="featured-plans-heading">',
      '      <h2 id="featured-plans-heading">Featured Studio Memberships</h2>',
      '      <div className="card-grid">',
      '        <Card id="featured-clay" title="Clay & Wheel Bench" description="Dedicated wheel station with firing shelf space." defaultOpen />',
      '        <Card id="featured-print" title="Etching Press Bench" description="Shared intaglio press access and drying rack slot." actionLabel="Reserve press" />',
      '      </div>',
      '    </section>',
      '  );',
      '}',
      ''
    ].join('\n'),
    'src/sections/PopularPlansSection.tsx': [
      "import { Card } from '../components/Card.tsx';",
      'export function PopularPlansSection() {',
      '  return (',
      '    <section className="section-block" aria-labelledby="popular-plans-heading">',
      '      <h2 id="popular-plans-heading">Popular Passes</h2>',
      '      <div className="card-grid">',
      '        <Card id="popular-desk" title="Drafting Desk Pass" description="North-facing drawing table with flat-file storage." actionLabel="Reserve desk" />',
      '        <Card id="popular-bindery" title="Bookbinding Bench" description="Board shear, nipping press, and linen thread kit." />',
      '      </div>',
      '    </section>',
      '  );',
      '}',
      ''
    ].join('\n')
  };
}

/**
 * Elements whose parent sets an inherited value (nowrap, a square list, balanced wrapping) next to the same
 * elements under a parent that shows the default, all styled from Card.css.
 */
function inheritedResetFiles(name: string): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name,
      type: 'module',
      dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
      devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
    }),
    'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
    'index.html': `<!doctype html><html><head><meta charset="utf-8"><title>${name}</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n`,
    'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
    'src/App.css': [
      '.shelf { width: 220px; margin-bottom: 12px; }',
      '.nowrap-shelf { white-space: nowrap; }',
      '.square-list { list-style-type: square; }',
      '.balanced-shelf { text-wrap: balance; }',
      ''
    ].join('\n'),
    'src/components/Card.css': [
      '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }',
      '.studio-card-desc { margin: 0; }',
      '.studio-card-note { margin: 0; text-wrap-mode: wrap; }',
      '.plan-item { padding: 2px 0; }',
      ''
    ].join('\n'),
    'src/components/Card.tsx': [
      "import './Card.css';",
      'const LONG = "Dedicated wheel station with firing shelf space and a locker for the glaze kit";',
      'export function Card({ id }: { id: string }) {',
      '  return <article id={id} className="studio-card"><p className="studio-card-desc">{LONG}</p></article>;',
      '}',
      'export function NoteCard({ id }: { id: string }) {',
      '  return <article className="studio-card"><p id={id} className="studio-card-note">{LONG}</p></article>;',
      '}',
      'export function PlanItem({ id }: { id: string }) {',
      '  return <li id={id} className="plan-item">Wheel bench</li>;',
      '}',
      ''
    ].join('\n'),
    'src/App.tsx': [
      "import './App.css';",
      "import { Card, NoteCard, PlanItem } from './components/Card.tsx';",
      'export default function App() {',
      '  return (',
      '    <main>',
      '      <div className="shelf nowrap-shelf"><Card id="card-nowrap" /></div>',
      '      <div className="shelf"><Card id="card-wrap" /></div>',
      '      <ul className="square-list"><PlanItem id="item-square" /></ul>',
      '      <ul><PlanItem id="item-disc" /></ul>',
      '      <div className="shelf balanced-shelf"><NoteCard id="note-balanced" /></div>',
      '      <div className="shelf"><NoteCard id="note-plain" /></div>',
      '    </main>',
      '  );',
      '}',
      ''
    ].join('\n')
  };
}

/** The `data-card-id` of the Card each finding's selector points at, or null when it isn't a Card. */
async function cardIdsOf(page: Page, selectors: readonly string[]): Promise<(string | null)[]> {
  return page.evaluate(sels => sels.map(s => {
    const el = document.querySelector(s);
    return el && el.classList.contains('studio-card') ? el.getAttribute('data-card-id') : null;
  }), [...selectors]);
}

async function logBlinkDiagnostics(
  app: Awaited<ReturnType<typeof openFixtureApp>>,
  summary: BlinkSummary,
  label: string,
  selectors: readonly string[]
): Promise<void> {
  try {
    let pageFacts: unknown;
    try {
      pageFacts = await app.page.evaluate((sels: string[]) => {
        const round1 = (n: number): number => Math.round(n * 10) / 10;
        const elements: Record<string, {
          rect: { top: number; left: number; width: number; height: number };
          fontFamily: string;
          lineHeight: string;
        } | null> = {};
        for (const s of sels) {
          const el = document.querySelector(s);
          if (!el) {
            elements[s] = null;
            continue;
          }
          const r = el.getBoundingClientRect();
          const cs = getComputedStyle(el);
          elements[s] = {
            rect: {
              top: round1(r.top),
              left: round1(r.left),
              width: round1(r.width),
              height: round1(r.height)
            },
            fontFamily: cs.fontFamily,
            lineHeight: cs.lineHeight
          };
        }
        const fonts: { family: string; status: string }[] = [];
        document.fonts.forEach((f) => {
          fonts.push({ family: f.family, status: f.status });
        });
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          scrollHeight: document.documentElement.scrollHeight,
          scrollY: window.scrollY,
          platform: navigator.platform,
          elements,
          fontsStatus: document.fonts.status,
          fonts
        };
      }, [...selectors]);
    } catch (err) {
      console.log('blink-diagnostics', label, err instanceof Error ? err.message : String(err));
      return;
    }

    console.log('blink-diagnostics', label, JSON.stringify({
      page: pageFacts,
      counts: summary.counts,
      summaryLine: summary.summaryLine,
      findings: findingsText(summary)
    }));
  } catch (err) {
    console.log('blink-diagnostics', label, err instanceof Error ? err.message : String(err));
  }
}

async function logBaselineHasBox(
  app: Awaited<ReturnType<typeof openFixtureApp>>,
  label: string
): Promise<void> {
  try {
    const facts = await app.page.evaluate(() => {
      const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
      if (raw === null) {
        return {
          present: false,
          length: 0,
          elementCount: null,
          boxEntry: null,
          rawMentionsBox: false,
          topLevelKeys: [] as string[],
          now: Date.now()
        };
      }
      const parsed = JSON.parse(raw) as Record<string, unknown>;
      const elements = Array.isArray(parsed?.elements) ? parsed.elements : null;
      const boxEntry = elements
        ? (elements.find((e: unknown) => Array.isArray(e) && e[4] === '#plain-html-box') ?? null)
        : null;
      return {
        present: true,
        length: raw.length,
        elementCount: elements ? elements.length : null,
        boxEntry,
        rawMentionsBox: raw.includes('plain-html-box'),
        topLevelKeys: parsed && typeof parsed === 'object' ? Object.keys(parsed) : [],
        now: Date.now()
      };
    });
    console.log('blink-diagnostics', label, JSON.stringify(facts));
  } catch (err) {
    console.log('blink-diagnostics', label, err instanceof Error ? err.message : String(err));
  }
}

describe('Blink collateral browser suite (real Vite + React 19)', { timeout: 120_000 }, () => {
  describe('1. Trace rule and normal-flow (14 cases)', () => {
    it('1. flags Layout as a Side effect with nested Button descendants when Sidebar.css sets --accent', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Sidebar.css',
        apply: async () => {
          app.save(
            'src/components/Sidebar.css',
            '.sidebar-box {\n  padding: 10px;\n  background-color: #eef1f4;\n}',
            '.sidebar-box {\n  padding: 10px;\n  background-color: #eef1f4;\n}\n.layout {\n  --accent: red;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'background-color')).toBe('rgb(255, 0, 0)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(1);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);

      const panel = await app.openChangesTab();
      const panelText = await panel.innerText();
      expect(panelText).not.toContain(BLINK_TEXT.cleanSummary);
      expect(panelText).toContain(BLINK_TEXT.headingSideEffects(1));
      expect(panelText).toContain('2 elements inside changed too.');
      expect(await panel.locator('[data-bucket="side-effect"]').count()).toBe(1);
    });

    it('2. classifies currentColor child border change from an Asked for wrapper as Moved along, never Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/CurrentColorBox.jsx',
        apply: async () => {
          app.save('src/components/CurrentColorBox.jsx', "color: '#1f4e5f'", "color: '#b91c1c'");
          await expect.poll(() => styleOf(app.page, '#current-color-child', 'border-top-color')).toBe('rgb(185, 28, 28)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
      expect(findingsText(summary)).toMatch(/Changed because .* changed\./);
    });

    it('3. keeps container-query Card out of Side effects when adjacent sidebar is Asked for', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#cq-sidebar', 'Widen sidebar');
      await runAgentTurn(app, [{
        file: 'src/components/ContainerCard.css',
        apply: async () => {
          app.save('src/components/ContainerCard.css', 'width: 180px;', 'width: 900px;');
          await expect.poll(() => styleOf(app.page, '#cq-card', 'padding-top')).toBe('8px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('4. keeps ResizeObserver class switch out of Side effects', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#ro-toggle', 'Resize monitor container');
      await runAgentTurn(app, [{
        file: 'src/components/ClassSwitchBox.jsx',
        apply: async () => {
          app.save('src/components/ClassSwitchBox.jsx', '<div>\n      <div id="ro-box"', '<div style={{ width: "320px" }}>\n      <div id="ro-box"');
          await expect.poll(() => app.page.locator('#ro-box').getAttribute('class')).toContain('is-compact');
        }
      }]);

      expect(app.summary()!.counts.sideEffects).toBe(0);
    });

    it('5. flags second shared Card markup change as a Side effect during an annotation edit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1', 'Add highlight data attribute');
      await runAgentTurn(app, [{
        file: 'src/components/Card.jsx',
        apply: async () => {
          app.save('src/components/Card.jsx', 'className="card-box">', 'className="card-box" data-tone="warm">');
          await expect.poll(() => app.page.locator('#card-2').getAttribute('data-tone')).toBe('warm');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('Card'));
    });

    it('6. flags second Card fixed-width button own-text change as a Side effect during an annotation edit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1 .card-fixed-btn', 'Update button label');
      await runAgentTurn(app, [{
        file: 'src/components/Card.jsx',
        apply: async () => {
          app.save('src/components/Card.jsx', "actionLabel = 'Reserve'", "actionLabel = 'Book'");
          await expect.poll(() => textOf(app.page, '#card-2 .card-fixed-btn')).toBe('Book');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('Card'));
    });

    it('7. routes user-opened accordion remounted by hook edit in Card.jsx to not checked, never Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.page.click('#load-more-btn');
      await app.page.locator('#card-extra-0 .card-acc-btn').click();
      await expect.poll(() => app.page.locator('#card-extra-0 .card-acc-body').count()).toBe(1);
      await app.settled();
      await app.annotate('#card-1', 'Tweak Card padding');
      await runAgentTurn(app, [{
        file: 'src/components/Card.jsx',
        apply: async () => {
          app.save(
            'src/components/Card.jsx',
            "import { useState } from 'react';",
            "import { useId, useState } from 'react';"
          );
          app.save(
            'src/components/Card.jsx',
            'const [open, setOpen] = useState(defaultOpen);',
            'const _accId = useId();\n  const [open, setOpen] = useState(defaultOpen);'
          );
          await expect.poll(() => app.page.locator('#card-extra-0 .card-acc-body').count()).toBe(0);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain("Luci couldn't tell which file");
    });

    it('8. flags Card.css rule change during annotation edit with shared-component reason, never unedited-file reason', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1', 'Add Card padding');
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', 'padding: 12px;', 'padding: 26px;');
          await expect.poll(() => styleOf(app.page, '#card-2', 'padding-top')).toBe('26px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      const text = findingsText(summary);
      expect(text).toContain(BLINK_TEXT.sharedComponentM1('Card'));
      expect(text).not.toContain('which your agent didn\'t edit.');
    });

    it('8b. traces border shorthand with var() in Card.css + Button.css (open note on h3 vs no note)', async () => {
      const studioFiles = {
        'package.json': JSON.stringify({
          name: 'studio-cards-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Studio Cards</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/tokens.css': [
          '*, *::before, *::after { box-sizing: border-box; }',
          ':root { --border: #cbd5e1; --card-surface: #ffffff; --accent: #24577a; --accent-contrast: #ffffff; --muted: #64748b; --ink: #0f172a; }',
          ''
        ].join('\n'),
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport './tokens.css';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/components/Card.css': [
          '.studio-card {',
          '  border: 1px solid var(--border);',
          '  border-radius: 10px;',
          '  padding: 16px;',
          '  background-color: var(--card-surface);',
          '  display: flex;',
          '  flex-direction: column;',
          '  gap: 10px;',
          '}',
          '.studio-card-title { margin: 0; font-size: 16px; font-weight: 600; }',
          '.studio-card-desc { margin: 0; font-size: 14px; color: var(--muted); }',
          '.studio-card-fixed-btn { width: 148px; padding: 8px 12px; border: 1px solid var(--accent); background-color: var(--accent); color: var(--accent-contrast); }',
          '.studio-card-accordion { border-top: 1px solid var(--border); padding-top: 8px; }',
          '.studio-card-accordion-toggle { background: transparent; border: none; padding: 4px 0; color: var(--ink); }',
          '.studio-card-accordion-body { margin: 6px 0 0; font-size: 13px; color: var(--muted); }',
          ''
        ].join('\n'),
        'src/components/Card.jsx': [
          "import { useState } from 'react';",
          "import './Card.css';",
          'export function Card({ id, title, description, defaultOpen = false }) {',
          '  const [open, setOpen] = useState(defaultOpen);',
          '  return (',
          '    <article id={id} className="studio-card" data-card-id={id}>',
          '      <h3 className="studio-card-title">{title}</h3>',
          '      <p className="studio-card-desc">{description}</p>',
          '      <button type="button" className="studio-card-fixed-btn">Reserve bench</button>',
          '      <div className="studio-card-accordion">',
          '        <button type="button" className="studio-card-accordion-toggle" aria-expanded={open} onClick={() => setOpen(p => !p)}>Included studio hours</button>',
          '        {open && <p className="studio-card-accordion-body">Access from 08:00 to 20:00.</p>}',
          '      </div>',
          '    </article>',
          '  );',
          '}',
          ''
        ].join('\n'),
        'src/components/Button.css': [
          '.accent-button {',
          '  padding: 8px 14px;',
          '  border-radius: 6px;',
          '  border: none;',
          '  background-color: var(--accent);',
          '  color: var(--accent-contrast);',
          '}',
          ''
        ].join('\n'),
        'src/components/Button.jsx': [
          "import './Button.css';",
          'export function Button({ id, children }) {',
          '  return <button id={id} type="button" className="accent-button">{children}</button>;',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { Card } from './components/Card.jsx';",
          "import { Button } from './components/Button.jsx';",
          'export default function App() {',
          '  return (',
          '    <main id="studio-main">',
          '      <section>',
          '        <Card id="featured-clay" title="Clay & Wheel Bench" description="Wheel station" defaultOpen />',
          '        <Card id="featured-print" title="Etching Press Bench" description="Intaglio press" />',
          '      </section>',
          '      <section>',
          '        <Card id="popular-desk" title="Drafting Desk Pass" description="Drawing table" />',
          '        <Card id="popular-bindery" title="Bookbinding Bench" description="Board shear" />',
          '      </section>',
          '      <section>',
          '        {[0, 1, 2, 3, 4, 5, 6].map(i => <Button key={i} id={`studio-btn-${i}`}>Action {i}</Button>)}',
          '      </section>',
          '    </main>',
          '  );',
          '}',
          ''
        ].join('\n')
      };

      // Case 1: open note on Clay & Wheel Bench h3 -> the noted Card, its noted heading and 7 Buttons Asked for
      // (D-5, 9 Dec: the noted Card's own box counts as Asked for), the other 3 Cards Side effects, 0 not checked
      const notedApp = await openFixtureApp({ browser, bundle, cleanups, files: studioFiles });
      await notedApp.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Check heading');
      await runAgentTurn(notedApp, [
        {
          file: 'src/components/Card.css',
          apply: async () => {
            notedApp.save('src/components/Card.css', 'border: 1px solid var(--border);', 'border: 2px solid var(--border);');
            await expect.poll(() => styleOf(notedApp.page, '[data-card-id="featured-print"]', 'border-top-width')).toBe('2px');
          }
        },
        {
          file: 'src/components/Button.css',
          apply: async () => {
            notedApp.save('src/components/Button.css', 'background-color: var(--accent);', 'background-color: rgb(15, 118, 110);');
            await expect.poll(() => styleOf(notedApp.page, '#studio-btn-0', 'background-color')).toBe('rgb(15, 118, 110)');
          }
        }
      ]);

      const notedSummary = notedApp.summary()!;
      expect(notedSummary.counts.askedFor).toBe(9);
      expect(notedSummary.counts.sideEffects).toBe(3);
      expect(notedSummary.counts.notChecked).toBe(0);
      expect(findingsText(notedSummary)).toContain(BLINK_TEXT.sharedComponentM1('Card'));
      expect(notedSummary.findings.filter(f => f.bucket === 'side-effect').map(f => f.selector).sort())
        .toEqual(['#featured-print', '#popular-bindery', '#popular-desk']);
      expect(notedSummary.findings.some(f => f.bucket === 'asked-for' && f.selector === '#featured-clay')).toBe(true);

      // Case 2: no open note -> all 4 Cards and all 7 Buttons Asked for (one turn, and two interleaved sessions)
      const noNoteApp = await openFixtureApp({ browser, bundle, cleanups, files: studioFiles });
      await runAgentTurn(noNoteApp, [
        {
          file: 'src/components/Card.css',
          apply: async () => {
            noNoteApp.save('src/components/Card.css', 'border: 1px solid var(--border);', 'border: 2px solid var(--border);');
            await expect.poll(() => styleOf(noNoteApp.page, '[data-card-id="popular-bindery"]', 'border-top-width')).toBe('2px');
          }
        },
        {
          file: 'src/components/Button.css',
          apply: async () => {
            noNoteApp.save('src/components/Button.css', 'background-color: var(--accent);', 'background-color: rgb(15, 118, 110);');
            await expect.poll(() => styleOf(noNoteApp.page, '#studio-btn-6', 'background-color')).toBe('rgb(15, 118, 110)');
          }
        }
      ]);

      const expectedCards = ['#featured-clay', '#featured-print', '#popular-desk', '#popular-bindery'];
      const expectedButtons = [1, 2, 3, 4, 5, 6, 7].map(n => `#studio-main > section:nth-of-type(3) > button:nth-of-type(${n})`);
      const readAllAsked = async (app: Awaited<ReturnType<typeof openFixtureApp>>) => {
        return await app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline.lastResult');
          if (!raw) return [] as { selector: string; sourceFile: string | null }[];
          const parsed = JSON.parse(raw) as { classification?: { askedFor?: { selector: string; sourceFile: string | null }[] } };
          return parsed.classification?.askedFor ?? [];
        });
      };

      const oneTurn = noNoteApp.summary()!;
      const oneTurnAsked = await readAllAsked(noNoteApp);
      expect(oneTurnAsked.map(a => a.selector)).toEqual(expect.arrayContaining(expectedCards));
      expect(oneTurnAsked.filter(a => a.sourceFile === 'src/components/Button.jsx')).toHaveLength(7);
      expect(oneTurnAsked.map(a => a.selector)).toEqual(expect.arrayContaining(expectedButtons));
      expect(oneTurn.counts.sideEffects).toBe(0);
      expect(oneTurn.counts.notChecked).toBe(0);
      expect(oneTurn.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      // Interleaved second turn across two sessions
      const prevCompares = noNoteApp.compares.length;
      await spawnBlinkHook(noNoteApp.dir, 'pre-tool-use-edit.json', ['--phase', 'pre'], 'session-a', payload => {
        payload['tool_use_id'] = 'toolu_a_1';
        (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(noNoteApp.dir, 'src/components/Card.css');
      });
      await spawnBlinkHook(noNoteApp.dir, 'pre-tool-use-edit.json', ['--phase', 'pre'], 'session-b', payload => {
        payload['tool_use_id'] = 'toolu_b_1';
        (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(noNoteApp.dir, 'src/components/Button.css');
      });
      noNoteApp.save('src/components/Card.css', 'border: 2px solid var(--border);', 'border: 3px solid var(--border);');
      noNoteApp.save('src/components/Button.css', 'background-color: rgb(15, 118, 110);', 'background-color: rgb(30, 64, 175);');
      await expect.poll(() => styleOf(noNoteApp.page, '[data-card-id="popular-bindery"]', 'border-top-width')).toBe('3px');
      await expect.poll(() => styleOf(noNoteApp.page, '#studio-btn-6', 'background-color')).toBe('rgb(30, 64, 175)');
      await spawnBlinkHook(noNoteApp.dir, 'post-tool-use-edit.json', [], 'session-a', payload => {
        payload['tool_use_id'] = 'toolu_a_1';
        (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(noNoteApp.dir, 'src/components/Card.css');
      });
      await spawnBlinkHook(noNoteApp.dir, 'post-tool-use-edit.json', [], 'session-b', payload => {
        payload['tool_use_id'] = 'toolu_b_1';
        (payload['tool_input'] as Record<string, unknown>)['file_path'] = path.join(noNoteApp.dir, 'src/components/Button.css');
      });
      noNoteApp.stop('session-a');
      noNoteApp.stop('session-b');
      await expect.poll(() => noNoteApp.compares.length, { timeout: 20_000 }).toBe(prevCompares + 1);
      await expect.poll(() => noNoteApp.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThanOrEqual(11);
      const twoSessionAsked = await readAllAsked(noNoteApp);
      expect(twoSessionAsked.map(a => a.selector)).toEqual(expect.arrayContaining(expectedCards));
      expect(twoSessionAsked.filter(a => a.sourceFile === 'src/components/Button.jsx')).toHaveLength(7);
      expect(twoSessionAsked.map(a => a.selector)).toEqual(expect.arrayContaining(expectedButtons));
      expect(noNoteApp.summary()!.counts.sideEffects).toBe(0);
      expect(noNoteApp.summary()!.counts.notChecked).toBe(0);
    });

    it('9a. flags a leaked rule in Leaker.css that wins for an actually-changed property on Card', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Leaker.css',
        apply: async () => {
          app.save(
            'src/components/Leaker.css',
            '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}',
            '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}\n.card-box {\n  padding: 28px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('28px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain('This changed because of an edit in src/components/Leaker.css.');
    });

    it('9c. keeps Card Asked for when Card.css changes or deletes a rule in a chat edit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', 'padding: 12px;', 'padding: 20px;');
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('20px');
        }
      }]);

      const changedSummary = app.summary()!;
      expect(changedSummary.counts.sideEffects).toBe(0);
      expect(changedSummary.counts.askedFor).toBeGreaterThan(0);
      expect(changedSummary.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', '  padding: 20px;\n', '');
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('0px');
        }
      }]);

      const deletedSummary = app.summary()!;
      expect(deletedSummary.counts.sideEffects).toBe(0);
      expect(deletedSummary.counts.askedFor).toBeGreaterThan(0);
      expect(deletedSummary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('9f. keeps Card Asked for when a whole rule is deleted from Card.css in a chat edit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}\n',
            ''
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('0px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).toContain('Card');
    });

    it('9d. flags Leaker.css leaking only a color onto Card as a Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Leaker.css',
        apply: async () => {
          app.save(
            'src/components/Leaker.css',
            '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}',
            '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}\n.card-box {\n  color: rgb(185, 28, 28);\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'color')).toBe('rgb(185, 28, 28)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).toContain('This changed because of an edit in src/components/Leaker.css.');
    });

    it('9e. keeps Card as a Side effect when Leaker.css leaks a color AND a heading edit moves the page', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [
        {
          file: 'src/components/NormalFlow.jsx',
          apply: async () => {
            app.save(
              'src/components/NormalFlow.jsx',
              'Studio Schedule',
              'Extended Autumn Workshop Studio Schedule Across All Three Community Wings'
            );
            await expect.poll(() => textOf(app.page, '#flow-heading')).toContain('Extended Autumn');
          }
        },
        {
          file: 'src/components/Leaker.css',
          apply: async () => {
            app.save(
              'src/components/Leaker.css',
              '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}',
              '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}\n.card-box {\n  color: rgb(185, 28, 28);\n}'
            );
            await expect.poll(() => styleOf(app.page, '#card-1', 'color')).toBe('rgb(185, 28, 28)');
          }
        }
      ]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).toContain('This changed because of an edit in src/components/Leaker.css.');
    });

    it('9b. stays at 0 side effects when an edited stylesheet adds an overridden rule that does not win', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Leaker.css',
        apply: async () => {
          // .card-box in Card.css comes after or same specificity? Give Leaker.css a lower specificity rule `section.card-box` vs `:where(.card-box)`!
          // :where(.card-box) has specificity (0,0,0), so .card-box (0,1,0) in Card.css always wins!
          app.save(
            'src/components/Leaker.css',
            '.leaker-panel {\n  padding: 10px;\n  background-color: #ffffff;\n}',
            '.leaker-panel {\n  padding: 16px;\n  background-color: #ffffff;\n}\n:where(.card-box) {\n  padding: 4px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#leaker-panel', 'padding-top')).toBe('16px');
        }
      }]);

      expect(app.summary()!.counts.sideEffects).toBe(0);
    });

    it('10. handles a mixed cycle: other edited file elements are Asked for, un-annotated Card is Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1', 'Mark Card');
      await runAgentTurn(app, [
        {
          file: 'src/components/Card.jsx',
          apply: async () => {
            app.save('src/components/Card.jsx', 'className="card-box">', 'className="card-box" data-mixed="yes">');
            await expect.poll(() => app.page.locator('#card-2').getAttribute('data-mixed')).toBe('yes');
          }
        },
        {
          file: 'src/components/BadgeFlex.jsx',
          apply: async () => {
            app.save('src/components/BadgeFlex.jsx', '>Go<', '>Proceed<');
            await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Proceed');
          }
        }
      ]);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.counts.sideEffects).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('Card'));
    });

    it('11. classifies an annotated button colour edit as Asked for with 0 side effects and clean summary', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#badge-btn', 'Change button colour');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(15, 118, 110)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(15, 118, 110)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('12. classifies normal-flow downward shift from a longer heading as Moved along with clean summary', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/NormalFlow.jsx',
        apply: async () => {
          app.save(
            'src/components/NormalFlow.jsx',
            'Studio Schedule',
            'Extended Autumn Workshop Studio Schedule Across All Three Community Wings'
          );
          await expect.poll(() => textOf(app.page, '#flow-heading')).toContain('Extended Autumn');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).toMatch(/Moved because .* changed \(\d+px down\)\./);
    });

    it('13. keeps centred badge around an Asked for button out of Side effects', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#badge-btn', 'Widen button');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ width: "220px" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'width')).toBe('220px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      const badgeFinding = summary.findings.find(f => f.selector === '#centred-badge');
      expect(badgeFinding?.bucket).toBe('moved-along');
      expect(badgeFinding?.reason).toMatch(/^Moved because .+ changed \(\d+px right\)\.$/);
    });

    it('14. reports flex: 1 sibling shrinking next to an Asked for button as Resized because <Name> changed.', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#flex-btn', 'Widen save button');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="flex-btn" type="button" className="primary-btn">',
            '<button id="flex-btn" type="button" className="primary-btn" style={{ width: "220px" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#flex-btn', 'width')).toBe('220px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
      expect(findingsText(summary)).toMatch(/Resized because .* changed\./);
    });
  });

  describe('2. Class-free identity (7 cases)', () => {
    it('1. distinguishes two same-text cards under different parents', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/SameTextGroup.jsx',
        apply: async () => {
          app.save(
            'src/components/SameTextGroup.jsx',
            '<div id="same-card-north" className="same-card">Desk Pass</div>',
            '<div id="same-card-north" className="same-card" style={{ color: "rgb(185, 28, 28)" }}>Desk Pass</div>'
          );
          await expect.poll(() => styleOf(app.page, '#same-card-north', 'color')).toBe('rgb(185, 28, 28)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('2. preserves identity when lines are added above an element in the edited file', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            'export function BadgeFlex() {',
            'export function BadgeFlex() {\n  // extra line 1\n  // extra line 2\n  // extra line 3'
          );
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Start<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Start');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('3. preserves child identity when parent heading text changes (parentKey excludes textFingerprint)', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/SameTextGroup.jsx',
        apply: async () => {
          app.save('src/components/SameTextGroup.jsx', 'North Wing', 'Harbor North Wing');
          await expect.poll(() => textOf(app.page, '#parent-north-heading')).toBe('Harbor North Wing');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('4. preserves keyed list item identity when inserting a card at the top of a list', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/ListSection.jsx',
        apply: async () => {
          app.save(
            'src/components/ListSection.jsx',
            "    { key: 'alpha', label: 'Alpha Bench' },",
            "    { key: 'top', label: 'Top Bench' },\n    { key: 'alpha', label: 'Alpha Bench' },"
          );
          await expect.poll(() => app.page.locator('#list-item-top').count()).toBe(1);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('4b. preserves identity when DOM nodes are replaced so matching uses structural keys', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      app.before('src/components/ListSection.jsx', 'replace_0');
      app.before('src/components/SameTextGroup.jsx', 'replace_1');
      app.save(
        'src/components/ListSection.jsx',
        "    { key: 'alpha', label: 'Alpha Bench' },",
        "    { key: 'top', label: 'Top Bench' },\n    { key: 'alpha', label: 'Alpha Bench' },"
      );
      app.save('src/components/SameTextGroup.jsx', 'North Wing', 'Harbor North Wing');
      app.save(
        'src/components/SameTextGroup.jsx',
        '<div id="same-card-north" className="same-card">Desk Pass</div>',
        '<div id="same-card-north" className="same-card" style={{ color: "rgb(185, 28, 28)" }}>Desk Pass</div>'
      );
      await expect.poll(() => app.page.locator('#list-item-top').count()).toBe(1);
      // Reload replaces every DOM node and clears WeakMap references so matching must use structural keys
      await app.page.reload();
      await app.page.locator('#list-item-top').waitFor({ timeout: 30_000 });
      app.after('src/components/ListSection.jsx', 'replace_0');
      app.after('src/components/SameTextGroup.jsx', 'replace_1');
      const prevCompares = app.compares.length;
      const prevSummaries = app.summaries.length;
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prevCompares + 1);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(prevSummaries + 1);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('5. treats a remount with a new React key as a fresh keyed item without false side effects', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/ListSection.jsx',
        apply: async () => {
          app.save(
            'src/components/ListSection.jsx',
            "{ key: 'beta', label: 'Beta Bench' }",
            "{ key: 'gamma', label: 'Gamma Bench' }"
          );
          await expect.poll(() => app.page.locator('#list-item-gamma').count()).toBe(1);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('6. keeps edited element Asked for after a page reload following a class-only edit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#badge-btn', 'Update class on button');
      const prev = app.compares.length;
      app.before('src/components/BadgeFlex.jsx');
      app.save('src/components/BadgeFlex.jsx', 'className="primary-btn"', 'className="primary-btn is-updated"');
      await expect.poll(() => app.page.locator('#badge-btn').getAttribute('class')).toContain('is-updated');
      await app.page.reload();
      await app.page.locator('#badge-btn').waitFor({ timeout: 30_000 });
      app.after('src/components/BadgeFlex.jsx');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prev + 1);
      await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(app.summary()!.counts.sideEffects).toBe(0);
    });

    it('7. routes ambiguous matches to not checked without guessing or comparing', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      // Seed two identical colliding structuralKeys in the stored packed baseline before reload + turn
      await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        if (!raw) throw new Error('missing baseline');
        const parsed = JSON.parse(raw);
        const target = parsed.elements.find((e: unknown[]) => e[4] === '#badge-btn');
        if (!target) throw new Error('missing #badge-btn');
        const dup = [...target];
        dup[4] = '#badge-btn-dup';
        parsed.elements.push(dup);
        sessionStorage.setItem('luci.blink.rollingBaseline', JSON.stringify(parsed));
      });
      await app.page.reload();
      await app.page.locator('#badge-btn').waitFor({ timeout: 30_000 });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Next<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Next');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain("Luci couldn't tell which file");
    });
  });

  describe('3. Human-edit and dev-server checks (6 cases)', () => {
    it('1. flags a person editing a shared stylesheet imported by main.jsx without showing clean summary', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      app.save('src/tokens.css', '--accent: #24577a;', '--accent: #9a3412;');
      await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'background-color')).toBe('rgb(154, 52, 18)');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');

      const summary = app.summary()!;
      expect(summary.summaryLine).toBe(BLINK_TEXT.sharedFileEdited('src/tokens.css'));
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });

    it('2. catches a person saving a file just before baseline settles (quiet -> hold -> not checked)', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      // Trigger a quiet settle window and save just before it settles (without hooks)
      await app.page.evaluate(() => {
        document.body.setAttribute('data-quiet-ping', '1');
      });
      await app.page.waitForTimeout(50);
      app.save('src/App.css', 'background-color: var(--surface);', 'background-color: rgb(254, 243, 199);');
      await expect.poll(() => styleOf(app.page, 'body', 'background-color')).toBe('rgb(254, 243, 199)');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
      expect(app.summary()!.summaryLine).toContain('src/App.css');
    });

    it('3a. shows unsupported dev server message on Next.js-like fixture', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, fixture: 'unsupported-nextjs', withSpecRule: true });
      const panel = await app.openChangesTab();
      await expect.poll(() => panel.innerText(), { timeout: 15_000 }).toContain(BLINK_TEXT.unsupportedDevServer);
      expect(await pillText(app.page)).not.toContain('Changes not checked');
    });

    it('3b. shows unsupported dev server message on Remix-like fixture', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, fixture: 'unsupported-remix', withSpecRule: true });
      const panel = await app.openChangesTab();
      await expect.poll(() => panel.innerText(), { timeout: 15_000 }).toContain(BLINK_TEXT.unsupportedDevServer);
    });

    it('3c. shows unsupported dev server message when server is react-vite but page lacks Vite markers', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        withSpecRule: true,
        mismatchHtml: '<!doctype html><html><body><h1 id="plain">No Vite</h1></body></html>'
      });
      const panel = await app.openChangesTab();
      await expect.poll(() => panel.innerText(), { timeout: 15_000 }).toContain(BLINK_TEXT.unsupportedDevServer);
    });

    it('3d. shows unsupported dev server message on Vitest-only fixture with vite.config.ts when a file edit occurs', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, fixture: 'unsupported-vitest', withSpecRule: true });
      const ctxRes = await app.page.evaluate(async (bridgeUrl) => {
        const res = await fetch(`${bridgeUrl}/blink/context`);
        return await res.json() as { supported?: boolean; framework?: string; buildSystem?: string };
      }, app.bridgeUrl);
      expect(ctxRes.supported).toBe(false);
      expect(ctxRes.buildSystem).not.toBe('vite');
      app.before('src/Button.tsx');
      app.save('app.css', 'color: #1e2428;', 'color: #b91c1c;');
      app.after('src/Button.tsx');
      app.stop();
      await app.page.evaluate(() => {
        void fetch('/test.hot-update.json');
      });
      const panel = await app.openChangesTab();
      await expect.poll(() => panel.innerText(), { timeout: 15_000 }).toContain(BLINK_TEXT.unsupportedDevServer);
      await expect.poll(() => pillText(app.page), { timeout: 10_000 }).toContain('Changes not checked');
      expect(app.compares).toHaveLength(0);
      expect(app.summary()?.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });

    it('4. reports missing edit list when hooks are installed, a turn has pre+stop with page change, and no post or disk change', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      app.before('src/components/BadgeFlex.jsx');
      // Mutate DOM without writing disk or firing post hook
      await app.page.evaluate(() => {
        const btn = document.querySelector('#badge-btn') as HTMLElement | null;
        if (btn) btn.style.backgroundColor = 'rgb(180, 83, 9)';
      });
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.missingEditList);
    });

    it('5. reports guard error when project exceeds the 600-file scan limit', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, extraFiles: 610 });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Continue<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Continue');
        }
      }]);

      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.guardError);
    });

    it('6. shows "Luci isn\'t running" in Changes tab when luci serve is disconnected', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await app.stopServe();
      // Trigger a DOM change so the watcher attempts checkQuiet and detects the disconnected bridge
      app.save('src/components/BadgeFlex.jsx', '>Go<', '>Offline<');
      await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Offline');
      await app.openChangesTab();
      await expect.poll(() => app.page.locator('[data-part="changes-disconnected"]').innerText().catch(() => ''), {
        timeout: 15_000
      }).toContain("Luci isn't running");
    });
  });

  describe('4. Quiet and edge checks', () => {
    it('keeps Framer Motion style JS transform animation quiet during settle and turns', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?motion=1' });
      await app.page.waitForTimeout(400);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Done<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Done');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(findingsText(summary)).not.toContain('motion-block');
    });

    it('routes unresolved plain HTML changes outside React to not checked', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.page.evaluate(() => {
        const div = document.createElement('div');
        div.id = 'plain-html-box';
        div.textContent = 'Plain';
        div.style.padding = '8px';
        document.body.appendChild(div);
      });
      await app.settled();
      await logBaselineHasBox(app, 'plain-html-baseline-before-turn');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>OK<');
          await app.page.evaluate(() => {
            const el = document.getElementById('plain-html-box');
            if (el) el.style.padding = '20px';
          });
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('OK');
        }
      }]);

      const summary = app.summary()!;
      await logBaselineHasBox(app, 'plain-html-baseline-after-turn');
      await logBlinkDiagnostics(app, summary, 'plain-html-outside-react', ['#plain-html-box', '#badge-btn', '#fixture-root']);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      expect(findingsText(summary)).toContain('plain-html-box');
    });

    it('routes untraced size change under a non-Asked-for parent to not checked, never Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#badge-btn', 'Edit button');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Run<');
          await app.page.evaluate(() => {
            const el = document.querySelector('#leaker-panel') as HTMLElement | null;
            if (el) el.style.width = '340px';
          });
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Run');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
    });

    it('resets baseline quietly on viewport width or height change >= 2px', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      app.before('src/components/BadgeFlex.jsx');
      await app.page.setViewportSize({ width: 1100, height: 760 });
      app.save('src/components/BadgeFlex.jsx', '>Go<', '>Viewport OK<');
      await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Viewport OK');
      app.after('src/components/BadgeFlex.jsx');
      app.stop();
      await app.page.waitForTimeout(1_500);
      expect(app.compares).toHaveLength(0);
      expect(app.summary()).toBeNull();

      // Next turn at the new viewport compares cleanly
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Viewport OK<', '>Viewport Settled<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Viewport Settled');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('classifies child change driven by props from an edited parent as Asked for', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/ParentChild.jsx',
        apply: async () => {
          app.save('src/components/ParentChild.jsx', 'label="Morning shift"', 'label="Afternoon shift"');
          await expect.poll(() => textOf(app.page, '#child-tag')).toBe('Afternoon shift');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
    });

    it('attributes a child wrapped by a node_modules component back to the user component', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        localNodePackages: {
          'ui-wrapper': {
            'package.json': JSON.stringify({ name: 'ui-wrapper', version: '1.0.0', type: 'module', main: './index.js' }),
            'index.js': "import { jsx } from 'react/jsx-runtime'; export function LibBox({ children }) { return jsx('div', { id: 'lib-box', children }); }\n"
          }
        }
      });
      // Wire LibBox into ParentChild.jsx
      app.save(
        'src/components/ParentChild.jsx',
        'function ChildTag({ label }) {',
        "import { LibBox } from 'ui-wrapper';\nfunction ChildTag({ label }) {"
      );
      app.save(
        'src/components/ParentChild.jsx',
        '<ChildTag label="Morning shift" />',
        '<LibBox><ChildTag label="Morning shift" /></LibBox>'
      );
      await expect.poll(() => app.page.locator('#lib-box').count()).toBe(1);
      await app.page.reload();
      await app.settled();

      await runAgentTurn(app, [{
        file: 'src/components/ParentChild.jsx',
        apply: async () => {
          app.save('src/components/ParentChild.jsx', 'Morning shift', 'Evening shift');
          await expect.poll(() => textOf(app.page, '#child-tag')).toBe('Evening shift');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
    });

    it('reports "Changes not checked: the page reloaded." when sessionStorage baseline was lost on reload', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.page.evaluate(() => {
        const origSetItem = Storage.prototype.setItem;
        Storage.prototype.setItem = function (key: string, value: string) {
          if (this === window.sessionStorage && key === 'luci.blink.rollingBaseline' && !value.includes('"lost":true')) {
            throw new DOMException('QuotaExceededError', 'QuotaExceededError');
          }
          return origSetItem.call(this, key, value);
        };
        document.body.setAttribute('data-trigger-save', '1');
      });
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('"lost":true') ?? false),
        { timeout: 10_000 }
      ).toBe(true);
      await app.page.reload();
      await waitForResult(app.page, 30_000);
      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 15_000 }).toBe(BLINK_TEXT.pageReloaded);
    });

    it('stays quiet on full-reload state resets without false side effects', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.page.click('#open-panel-btn');
      await app.page.locator('#opened-panel').waitFor();
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#opened-panel') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      await app.page.reload();
      await app.settled();
      expect(await app.page.locator('#opened-panel').count()).toBe(0);
      expect(app.compares).toHaveLength(0);
      expect(app.summary()).toBeNull();

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>After reload<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('After reload');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('preserves every record under rapid sequential/concurrent hook writes without losing records', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      const edits = ['src/components/Card.jsx', 'src/components/Card.css', 'src/components/BadgeFlex.jsx', 'src/components/NormalFlow.jsx'];
      await Promise.all(edits.map(rel =>
        spawnBlinkHook(app.dir, 'pre-tool-use-edit.json', ['--phase', 'pre'], DEFAULT_BLINK_SESSION, p => {
          p['tool_use_id'] = `race_${rel}`;
          (p['tool_input'] as Record<string, unknown>)['file_path'] = path.join(app.dir, rel);
        })
      ));
      app.save('src/components/BadgeFlex.jsx', '>Go<', '>Batch<');
      await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Batch');
      await Promise.all(edits.map(rel =>
        spawnBlinkHook(app.dir, 'post-tool-use-edit.json', [], DEFAULT_BLINK_SESSION, p => {
          p['tool_use_id'] = `race_${rel}`;
          (p['tool_input'] as Record<string, unknown>)['file_path'] = path.join(app.dir, rel);
        })
      ));
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(1);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
      expect([...app.compares[0]!.editedFiles].sort()).toEqual([...edits].sort());
    });

    it('groups parallel tool calls in one turn into a single compare', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [
        {
          file: 'src/components/BadgeFlex.jsx',
          apply: async () => {
            app.save('src/components/BadgeFlex.jsx', '>Go<', '>Parallel 1<');
            await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Parallel 1');
          }
        },
        {
          file: 'src/components/NormalFlow.jsx',
          apply: async () => {
            app.save('src/components/NormalFlow.jsx', 'Room A', 'Room B');
            await expect.poll(() => textOf(app.page, '#flow-after-child')).toBe('Room B');
          }
        }
      ]);
      expect(app.compares).toHaveLength(1);
      expect(app.compares[0]!.editedFiles.sort()).toEqual([
        'src/components/BadgeFlex.jsx',
        'src/components/NormalFlow.jsx'
      ]);
    });

    it('isolates baselines across two open tabs in the same browser context', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      const page2 = await app.ctx.newPage();
      const page2Summaries: import('@luci-dev/format/capture').BlinkSummary[] = [];
      page2.on('response', res => {
        const req = res.request();
        if (req.method() !== 'POST' || !res.url().endsWith('/blink/summary')) return;
        if (res.status() < 200 || res.status() >= 300) return;
        const payload = req.postDataJSON() as import('@luci-dev/format/capture').BlinkSummary | null;
        void res.json().then(() => { if (payload) page2Summaries.push(payload); }).catch(() => {});
      });
      await page2.goto(app.appUrl);
      await app.settled(page2);

      const tabsMap = await app.page.evaluate(() => JSON.parse(localStorage.getItem('luci.blink.tabBaselines') || '{}'));
      expect(Object.keys(tabsMap).length).toBeGreaterThanOrEqual(2);

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Shared<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Shared');
          await expect.poll(() => textOf(page2, '#badge-btn')).toBe('Shared');
        }
      }]);

      await expect.poll(() => page2Summaries.length, { timeout: 15_000 }).toBe(1);
      const page2Summary = page2Summaries[0]!;
      expect(page2Summary.counts.sideEffects).toBe(0);
      expect(page2Summary.counts.notChecked).toBe(0);
      expect(page2Summary.counts.askedFor).toBeGreaterThan(0);
      expect(page2Summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      await expect.poll(async () => {
        const raw = await page2.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult'));
        return raw ? (JSON.parse(raw) as { summary?: { summaryLine?: string } }).summary?.summaryLine ?? null : null;
      }, { timeout: 10_000 }).toBe(BLINK_TEXT.cleanSummary);

      const panel2 = await app.openChangesTab(page2);
      await expect.poll(() => panel2.innerText(), { timeout: 10_000 }).toContain(BLINK_TEXT.cleanSummary);

      await page2.close();
    });

    it('classifies inherited font-size/color change on child from Asked for parent as Moved along', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/CurrentColorBox.jsx',
        apply: async () => {
          app.save('src/components/CurrentColorBox.jsx', "color: '#1f4e5f'", "color: '#0f766e'");
          await expect.poll(() => styleOf(app.page, '#current-color-child', 'color')).toBe('rgb(15, 118, 110)');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.movedAlong).toBeGreaterThan(0);
    });

    it('stays quiet on below-the-fold lazy image and late fonts', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        query: '?lazyimg=1',
        beforeGoto: async (page) => {
          await page.route('**/late-font.woff2', async (route) => {
            await new Promise(r => setTimeout(r, 600));
            await route.continue();
          });
        }
      });
      await expect.poll(() => app.page.evaluate(() => document.fonts.check('16px LateLocalFont')), { timeout: 10_000 }).toBe(true);
      // The turn starts from a baseline that already shows the late font (packed element: 4 = selector, 9 = rect)
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          const elements = raw ? (JSON.parse(raw) as { elements?: unknown[] }).elements ?? [] : [];
          const entry = elements.find((e): e is unknown[] => Array.isArray(e) && e[4] === '#late-font-text');
          const width = (entry?.[9] as number[] | undefined)?.[2];
          const liveWidth = document.getElementById('late-font-text')!.getBoundingClientRect().width;
          return width !== undefined && Math.abs(width - liveWidth) < 1;
        }),
        { timeout: 10_000 }
      ).toBe(true);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          await app.page.locator('#lazy-img').scrollIntoViewIfNeeded();
          await expect.poll(() => app.page.evaluate(() => (document.getElementById('lazy-img') as HTMLImageElement)?.complete), { timeout: 10_000 }).toBe(true);
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Lazy OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn'), { timeout: 10_000 }).toBe('Lazy OK');
        }
      }]);
      const summary = app.summary()!;
      await logBlinkDiagnostics(app, summary, 'lazy-image-and-late-fonts', [
        '#late-font-text',
        '#lazy-img',
        '#badge-btn',
        '#fixture-root > div:nth-of-type(10)',
        '#fixture-root > div:nth-of-type(10) > div:nth-of-type(1)'
      ]);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('late-font-text');
      expect(findingsText(summary)).not.toContain('lazy-img');
    });

    it('refreshes baseline via document.fonts loadingdone when a font arrives after 3s so next turn has 0 false Moved along rows', async () => {
      let releaseFont!: () => void;
      const fontGate = new Promise<void>(resolve => { releaseFont = resolve; });
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'late-font-3s-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Late Font 3s</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/BadgeFlex.jsx': "export function BadgeFlex() { return <button id=\"badge-btn\" type=\"button\">Go</button>; }\n",
          'src/App.jsx': [
            "import { BadgeFlex } from './BadgeFlex.jsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <div style={{ height: "60px" }}>',
            '        <p id="late-font-text" style={{ fontFamily: "\'DelayedLateFont\', monospace", fontSize: "24px", display: "inline-block", margin: 0 }}>Workshop hours</p>',
            '        <span id="late-font-follower">Next</span>',
            '      </div>',
            '      <BadgeFlex />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        },
        beforeGoto: async (page) => {
          const woff2 = await import('node:fs').then(fs => fs.readFileSync('packages/toolbar/test/fixtures/react-vite/public/late-font.woff2'));
          await page.route('**/delayed-late-font.woff2', async (route) => {
            await fontGate;
            await route.fulfill({ status: 200, contentType: 'font/woff2', body: woff2 });
          });
        }
      });

      const initialBaselineAt = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
      });

      // Load font via FontFace API with zero DOM/<style> mutation, then release it > 3s later
      await app.page.evaluate(() => {
        const f = new FontFace('DelayedLateFont', "url('/delayed-late-font.woff2')");
        document.fonts.add(f);
        void f.load();
      });
      await app.page.waitForTimeout(3_100);
      releaseFont();

      await expect.poll(() => app.page.evaluate(() => document.fonts.check('24px DelayedLateFont')), { timeout: 10_000 }).toBe(true);
      await expect.poll(
        () => app.page.evaluate((prev) => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          const cur = raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
          return cur > prev;
        }, initialBaselineAt),
        { timeout: 10_000 }
      ).toBe(true);

      await runAgentTurn(app, [{
        file: 'src/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/BadgeFlex.jsx', '>Go<', '>Late Font OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Late Font OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.movedAlong).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('late-font-text');
      expect(findingsText(summary)).not.toContain('late-font-follower');
    });

    it('routes unexpected added/removed elements outside Asked for to not checked, never Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#badge-btn', 'Update button');
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Added<');
          await app.page.evaluate(() => {
            const p = document.createElement('p');
            p.id = 'unexpected-added';
            p.textContent = 'Unexpected';
            document.getElementById('leaker-panel')?.appendChild(p);
          });
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Added');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
    });

    it('stays quiet on running CSS animations', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?anim=1' });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Anim OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Anim OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('css-anim-box');
    });

    it('stays quiet on short CSS transitions', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?transition=1' });
      const prevBaselineAt = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
      });
      // Trigger a 550ms transition without pointerdown so quiet settle must wait for the transition
      await app.page.evaluate(() => document.getElementById('trans-btn')?.click());
      await expect.poll(
        () => app.page.evaluate((prev) => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          const cur = raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
          return cur > prev;
        }, prevBaselineAt),
        { timeout: 10_000 }
      ).toBe(true);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Transition OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Transition OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('trans-box');
    });

    it('stays quiet on ticking timers', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?timer=1' });
      // Wait until the stored baseline marks #timer-output as page activity (animatedQuiet)
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { elements?: unknown[][] };
          const timerEl = parsed.elements?.find(e => e[4] === '#timer-output');
          return timerEl?.[22] === 1;
        }),
        { timeout: 10_000 }
      ).toBe(true);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          const t0 = await textOf(app.page, '#timer-output');
          await expect.poll(() => textOf(app.page, '#timer-output')).not.toBe(t0);
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Timer OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Timer OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('timer-output');
    });

    it('stays quiet on ticking timers after reloading through unpackRollingBaseline', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?timer=1' });
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { elements?: unknown[][] };
          const timerEl = parsed.elements?.find(e => e[4] === '#timer-output');
          return timerEl?.[22] === 1;
        }),
        { timeout: 10_000 }
      ).toBe(true);

      await app.page.reload();
      await app.settled();
      const keptAfterReload = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        if (!raw) return false;
        const parsed = JSON.parse(raw) as { elements?: unknown[][] };
        const timerEl = parsed.elements?.find(e => e[4] === '#timer-output');
        return timerEl?.[22] === 1;
      });
      expect(keptAfterReload).toBe(true);

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          const t0 = await textOf(app.page, '#timer-output');
          await expect.poll(() => textOf(app.page, '#timer-output')).not.toBe(t0);
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Timer Reload OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Timer Reload OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('timer-output');
    });

    it('stays quiet on auto-advancing carousels', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?carousel=1' });
      await app.page.waitForTimeout(1_400);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Carousel Quiet<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Carousel Quiet');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('carousel-track');
    });

    it('stays quiet when a 700ms skeleton loader resolves', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?skeleton=1' });
      expect(await app.page.locator('#skeleton-box').count()).toBe(1);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          await app.page.click('#resolve-loader-btn');
          await expect.poll(() => app.page.locator('#skeleton-box').count(), { timeout: 5_000 }).toBe(0);
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Skeleton OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Skeleton OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('skeleton');
    });

    it('stays quiet when an automatic 1.2s timer-driven skeleton swaps in loaded content', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?skeleton-auto=1' });
      expect(await app.page.locator('#skeleton-auto-placeholder').count()).toBe(1);
      await app.page.locator('#skeleton-auto-content').waitFor({ timeout: 5_000 });
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { elements?: unknown[][] };
          return Boolean(parsed.elements?.some(e => e[4] === '#skeleton-auto-content'));
        }),
        { timeout: 10_000 }
      ).toBe(true);

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Auto Skeleton OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Auto Skeleton OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('skeleton-auto');
    });

    it('does not mask unreadable resting values when a cross-origin Google Fonts link throws SecurityError', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        beforeGoto: async (page) => {
          await page.route('https://fonts.googleapis.com/css2**', async (route) => {
            await route.fulfill({
              status: 200,
              contentType: 'text/css',
              body: '.gf-body { font-family: "Inter", sans-serif; }\n'
            });
          });
        },
        files: {
          'package.json': JSON.stringify({
            name: 'google-fonts-unreadable-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>GF Unreadable</title><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Inter"></head><body class="gf-body"><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.gf-card { padding: 12px; color: rgb(17, 24, 39); }\n.gf-card:hover { background-color: rgb(219, 234, 254); }\n',
          'src/EditBtn.jsx': "export function EditBtn() { return <button id=\"edit-btn\" type=\"button\">Go</button>; }\n",
          'src/App.jsx': "import './Card.css';\nimport { EditBtn } from './EditBtn.jsx';\nexport default function App() { return <main><EditBtn /><button id=\"gf-btn\" type=\"button\" className=\"gf-card\">Hover card</button></main>; }\n"
        }
      });

      const allReadable = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { allReadable?: boolean }).allReadable : null;
      });
      expect(allReadable).toBe(false);

      await app.annotate('#edit-btn', 'Update label');
      await runAgentTurn(app, [{
        file: 'src/EditBtn.jsx',
        apply: async () => {
          await app.page.hover('#gf-btn');
          await expect.poll(() => styleOf(app.page, '#gf-btn', 'background-color')).toBe('rgb(219, 234, 254)');
          app.save('src/EditBtn.jsx', '>Go<', '>Done<');
          await expect.poll(() => textOf(app.page, '#edit-btn')).toBe('Done');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      expect(summary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#gf-btn')).toBe(true);
    });

    it('stays quiet on hover and focus states during an agent turn on #hover-btn', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?hover=1' });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          await app.page.hover('#hover-btn');
          await app.page.focus('#hover-btn');
          await expect.poll(() => styleOf(app.page, '#hover-btn', 'background-color')).toBe('rgb(219, 234, 254)');
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Hover OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Hover OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('stays quiet on page scroll', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?lazyimg=1' });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          await app.page.evaluate(() => window.scrollTo(0, 600));
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Scroll OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Scroll OK');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('5. Cap check', () => {
    it('shows "Partly checked" in pill and "Checked <N> of <M> elements (...)." in panel on a page over 5,000 elements', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?cap=5050', settleTimeoutMs: 90_000 });
      await expect.poll(() => pillText(app.page), { timeout: 20_000 }).toContain('Partly checked');
      const panel = await app.openChangesTab();
      await expect.poll(() => panel.locator('[data-part="changes-coverage"]').innerText(), { timeout: 10_000 })
        .toMatch(/^Checked 5000 of \d+ elements \((?:the rest are below the fold|the page is too large)\)\.$/);

      const beforeStored = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? JSON.parse(raw) as { lost?: boolean; elements?: unknown[] } : null;
      });
      expect(beforeStored).not.toBeNull();
      if (beforeStored?.lost) {
        expect(beforeStored.lost).toBe(true);
      } else {
        expect(beforeStored?.elements).toHaveLength(5000);
      }

      await runAgentTurn(app, [{
        file: 'src/App.jsx',
        apply: async () => {
          app.save('src/App.jsx', 'Cap Directory', 'Full Cap Directory');
          await expect.poll(() => textOf(app.page, '#cap-title')).toBe('Full Cap Directory');
        }
      }]);

      await expect.poll(() => pillText(app.page), { timeout: 20_000 }).toContain('Partly checked');
      await expect.poll(() => panel.locator('[data-part="changes-coverage"]').innerText(), { timeout: 10_000 })
        .toMatch(/^Checked 5000 of \d+ elements \((?:the rest are below the fold|the page is too large)\)\.$/);

      const afterStored = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? JSON.parse(raw) as { lost?: boolean; elements?: unknown[]; serverBaselineAt?: number } : null;
      });
      expect(afterStored).not.toBeNull();
      if (afterStored?.lost) {
        expect(afterStored.lost).toBe(true);
      } else {
        expect(afterStored?.elements).toHaveLength(5000);
        // Ensure the lost-baseline reload guard is exercised even when 5,000 elements fit within 512 KB
        await app.page.evaluate((at) => {
          sessionStorage.setItem(
            'luci.blink.rollingBaseline',
            JSON.stringify({ v: 2, lost: true, route: '/', serverBaselineAt: at })
          );
        }, afterStored?.serverBaselineAt ?? Date.now());
      }

      await app.page.reload();
      await waitForResult(app.page, 30_000);
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 15_000 }).toBe('not-checked');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.pageReloaded);
      expect(app.summary()!.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('Result pill (Batch 11 U-7)', () => {
    it("re-test 11 U-7: after the agent's turn the result pill says Checking…, then the clean result, and a dismissed one comes back only for a new result", async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      const pill = app.page.locator('[data-part="result-pill"]');
      await app.page.click('[data-action="dismiss-result"]');
      expect(await pill.count()).toBe(0);
      // Everything the pill says from here on
      await app.page.evaluate(() => {
        const root = document.querySelector('luci-on-spec')!.shadowRoot!;
        const said: string[] = (window as unknown as { __said: string[] }).__said = [];
        new MutationObserver(() => {
          const text = root.querySelector('[data-part="result-text"]')?.textContent ?? '';
          if (text && text !== said.at(-1)) said.push(text);
        }).observe(root, { childList: true, subtree: true, characterData: true });
      });
      const said = () => app.page.evaluate(() => (window as unknown as { __said: string[] }).__said);
      const edit = (from: string, to: string) => runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', `<button id="badge-btn" type="button" className="primary-btn"${from}>`, `<button id="badge-btn" type="button" className="primary-btn"${to}>`);
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe(/rgb\([^)]+\)/.exec(to)![0]);
        }
      }]);
      const amber = ' style={{ backgroundColor: "rgb(180, 83, 9)" }}', blue = ' style={{ backgroundColor: "rgb(29, 78, 216)" }}';
      await edit('', amber);
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      // The button now breaks its rule, so the pill shows only the count
      const result = '0/1 on spec';
      await expect.poll(async () => (await said()).at(-1)).toBe(result);
      expect(await said()).toEqual(['Checking…', result]);

      await app.page.click('[data-action="dismiss-result"]');
      await app.page.waitForTimeout(1_000);
      expect(await pill.count()).toBe(0);
      // The same words, another change: a new result
      await edit(amber, blue);
      await pill.locator('[data-action="open-result"]').waitFor();
      expect(await said()).toEqual(['Checking…', result, 'Checking…', result]);
    });

    it('the result pill says "Only the changes you asked for." when there is no component to check', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '<button id="badge-btn" type="button" className="primary-btn">', '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(180, 83, 9)" }}>');
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(180, 83, 9)');
        }
      }]);
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      await app.page.locator('[data-action="open-result"]').waitFor();
      expect(await app.page.locator('[data-part="result-text"]').textContent()).toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('6. Accessibility checks', () => {
    it('supports keyboard navigation across pill, Changes tab, Show on page, Blink before/after, Keep changes, and aria-live', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(180, 83, 9)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(180, 83, 9)');
        }
      }]);

      const pill = app.page.locator('[data-part="result-pill"]');
      const pillLive = app.page.locator('[data-part="pill-live"]');
      expect(await pillLive.getAttribute('aria-live')).toBe('polite');
      await expect.poll(async () => (await pillLive.innerText()).trim()).toBe((await pill.locator('[data-part="result-text"]').innerText()).trim());
      await pill.locator('[data-action="open-result"]').focus();
      await app.page.keyboard.press('Enter');
      await app.page.locator('[data-part="on-spec-panel"]').waitFor();

      const changesTab = app.page.locator('[data-tab="changes"]');
      await changesTab.focus();
      await app.page.keyboard.press('Enter');
      await app.page.locator('[data-part="changes-panel"]').waitFor();

      const showBtn = app.page.locator('[data-action="blink-show-on-page"]').first();
      expect(await showBtn.getAttribute('aria-label')).toMatch(/^Show .+ on page$/);
      await showBtn.focus();
      await app.page.keyboard.press('Enter');

      const peekBtn = app.page.locator('[data-action="blink-peek"]').first();
      expect(await peekBtn.getAttribute('aria-label')).toMatch(/^Peek before and after for /);
      await peekBtn.focus();
      await app.page.keyboard.press('Enter');
      await expect.poll(() => peekBtn.innerText()).toBe('Showing before · After');

      const keepBtn = app.page.locator('[data-action="keep-changes"]');
      await keepBtn.focus();
      await app.page.keyboard.press('Enter');
      await expect.poll(() => app.summary()?.status ?? null).toBe('no-change');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.noVisibleChange);
      await expect.poll(() => keepBtn.count()).toBe(0);
    });

    it('respects prefers-reduced-motion: reduce without peek animations', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, reducedMotion: 'reduce', withSpecRule: true });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(21, 128, 61)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(21, 128, 61)');
        }
      }]);

      await app.openChangesTab();
      const peekBtn = app.page.locator('[data-action="blink-peek"]').first();
      await peekBtn.click();
      await expect.poll(() => peekBtn.innerText()).toBe('Showing before · After');
      const animNames = await app.page.evaluate(() => {
        const host = document.querySelector('luci-on-spec');
        return (host?.shadowRoot?.getAnimations() ?? []).map(a => (a as CSSAnimation).animationName ?? '');
      });
      expect(animNames).toEqual([]);
    });
  });

  describe('7. Edit-trigger browser scenarios', () => {
    it('marks edits inside a panel opened by the person beforehand as Asked for', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.page.click('#open-panel-btn');
      await app.page.locator('#opened-panel').waitFor();
      await app.settled();

      await runAgentTurn(app, [{
        file: 'src/components/ClickPanel.jsx',
        apply: async () => {
          app.save('src/components/ClickPanel.jsx', 'Autumn schedule', 'Winter workshop schedule');
          await expect.poll(() => textOf(app.page, '#opened-panel-text')).toBe('Winter workshop schedule');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
    });

    it('flags newly loaded "Load more" Cards as Side effects when annotated Card.jsx is edited', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1', 'Adjust Card heading');
      await app.page.click('#load-more-btn');
      await app.page.locator('#card-extra-0').waitFor();
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#card-extra-0') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      await runAgentTurn(app, [{
        file: 'src/components/Card.jsx',
        apply: async () => {
          app.save('src/components/Card.jsx', 'className="card-box">', 'className="card-box" data-loaded-edit="1">');
          await expect.poll(() => app.page.locator('#card-extra-0').getAttribute('data-loaded-edit')).toBe('1');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBeGreaterThanOrEqual(2);
      expect(findingsText(summary)).toContain('card-extra-0');
    });

    it('keeps non-Vite pill as in 0.8.2 when an Emotion-style menu opens, then adds Changes not checked on hot reload', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, fixture: 'unsupported-nextjs', withSpecRule: true });
      const beforePill = await pillText(app.page);
      expect(beforePill).not.toContain('Changes not checked');

      await app.page.click('#emotion-menu-btn');
      await app.page.locator('#emotion-menu-list').waitFor();
      await app.page.waitForTimeout(800);
      expect(await pillText(app.page)).not.toContain('Changes not checked');

      // Trigger an unsupported hot-reload signal (stylesheet link replaced with new ?v= query)
      await app.page.evaluate(() => {
        const oldLink = document.getElementById('app-sheet');
        const nextLink = document.createElement('link');
        nextLink.id = 'app-sheet';
        nextLink.rel = 'stylesheet';
        nextLink.href = '/app.css?v=2';
        oldLink?.replaceWith(nextLink);
      });
      await expect.poll(() => pillText(app.page), { timeout: 10_000 }).toContain('Changes not checked');
    });

    it('resets quietly on HashRouter "#/" route changes, while keeping "#section" anchor and "?q=1" on same baseline', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?hash=1' });
      const anchorLogs = app.logs.length;
      await app.page.click('#hash-anchor');
      await app.page.waitForTimeout(400);
      expect(app.logs.slice(anchorLogs).some(l => l.includes('the page moved from'))).toBe(false);

      const queryLogs = app.logs.length;
      await app.page.evaluate(() => history.pushState(null, '', '?hash=1&q=1'));
      await app.page.waitForTimeout(400);
      expect(app.logs.slice(queryLogs).some(l => l.includes('the page moved from'))).toBe(false);
      expect(app.compares).toHaveLength(0);

      const logsStart = app.logs.length;
      await app.page.click('#hash-link-b');
      await expect.poll(() => textOf(app.page, '#hash-view')).toBe('Route B');
      await expect.poll(() => app.logs.slice(logsStart).some(l => l.includes('the page moved from')), { timeout: 10_000 }).toBe(true);
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          return raw ? (JSON.parse(raw) as { route?: string }).route ?? null : null;
        }),
        { timeout: 10_000 }
      ).toBe('/#/b');
      expect(app.compares).toHaveLength(0);

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Route B Go<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Route B Go');
        }
      }]);
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('keeps an auto-advancing carousel running during an agent turn out of Side effects and not checked', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?carousel=1' });
      // Let two quiet cycles or settle pass so carousel is established
      await app.page.waitForTimeout(1_400);
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save('src/components/BadgeFlex.jsx', '>Go<', '>Carousel OK<');
          await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Carousel OK');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(findingsText(summary)).not.toContain('carousel-track');
    });

    it('keeps baseline and completes a check on a page with 25 nested divs (fixed-size structural keys)', async () => {
      const nestedFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'nested-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Nested App</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/App.jsx': [
          'function Nest({ depth }) {',
          '  if (depth <= 0) return <span id="deep-leaf">Leaf text</span>;',
          '  return <div style={{ padding: "1px" }}><Nest depth={depth - 1} /></div>;',
          '}',
          'export default function App() {',
          '  return <main id="nested-main"><Nest depth={25} /></main>;',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files: nestedFiles });
      const beforeStored = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? JSON.parse(raw) : null;
      });
      expect(beforeStored).not.toBeNull();
      expect(beforeStored.lost).toBeUndefined();
      expect(beforeStored.elements.length).toBeGreaterThanOrEqual(25);

      await runAgentTurn(app, [{
        file: 'src/App.jsx',
        apply: async () => {
          app.save('src/App.jsx', 'Leaf text', 'Updated leaf text');
          await expect.poll(() => textOf(app.page, '#deep-leaf')).toBe('Updated leaf text');
        }
      }]);

      const afterStored = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? JSON.parse(raw) : null;
      });
      expect(afterStored?.lost).toBeUndefined();
      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('8. Notes on elements without an id', () => {
    const makeNoIdFiles = () => ({
      'package.json': JSON.stringify({
        name: 'noid-notes-app',
        type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
      }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>No-ID Notes</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      'src/NoIdCard.jsx': [
        'export function NoIdCard({ title, tone = "base" }) {',
        '  return (',
        '    <article className="noid-card" data-tone={tone} style={{ padding: "12px", border: "1px solid #ccc", marginBottom: "8px" }}>',
        '      {title}',
        '    </article>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/App.jsx': [
        "import { NoIdCard } from './NoIdCard.jsx';",
        'const showTop = false;',
        'export default function App() {',
        '  const items = [',
        '    ...(showTop ? [{ key: "top", title: "Inserted Above" }] : []),',
        '    { key: "one", title: "Bench" },',
        '    { key: "two", title: "Bench" }',
        '  ];',
        '  return (',
        '    <main className="noid-main">',
        '      {items.map(it => <NoIdCard key={it.key} title={it.title} />)}',
        '    </main>',
        '  );',
        '}',
        ''
      ].join('\n')
    });

    it('targets the exact annotated copy of two identical Cards without an id', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeNoIdFiles() });
      await app.annotate('.noid-main article:nth-of-type(2)', 'Mark second card');
      await runAgentTurn(app, [{
        file: 'src/NoIdCard.jsx',
        apply: async () => {
          app.save('src/NoIdCard.jsx', 'data-tone={tone}', 'data-tone={tone} data-mark="yes"');
          await expect.poll(() => app.page.locator('.noid-main article:nth-of-type(2)').getAttribute('data-mark')).toBe('yes');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.counts.sideEffects).toBe(1);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('NoIdCard'));
    });

    it('keeps the resolved Element when a Card is inserted above the annotated one during the turn', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeNoIdFiles() });
      await app.annotate('.noid-main article:nth-of-type(1)', 'Adjust first card');
      await runAgentTurn(app, [
        {
          file: 'src/App.jsx',
          apply: async () => {
            app.save('src/App.jsx', 'const showTop = false;', 'const showTop = true;');
            await expect.poll(() => app.page.locator('.noid-main article').count()).toBe(3);
          }
        },
        {
          file: 'src/NoIdCard.jsx',
          apply: async () => {
            app.save('src/NoIdCard.jsx', 'data-tone={tone}', 'data-tone={tone} data-inserted="yes"');
            await expect.poll(() => app.page.locator('.noid-main article:nth-of-type(3)').getAttribute('data-inserted')).toBe('yes');
          }
        }
      ]);

      const summary = app.summary()!;
      // Inserted Above (Asked for via App.jsx) + original 1st Card (Asked for via kept Element) -> original 2nd Card is Side effect
      expect(summary.status).toBe('side-effects');
      expect(summary.counts.askedFor).toBe(2);
      expect(summary.counts.sideEffects).toBe(1);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('NoIdCard'));
    });

    it('resolves a note that existed before a page reload on elements without an id', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeNoIdFiles() });
      await app.annotate('.noid-main article:nth-of-type(2)', 'Note before reload');
      await app.page.reload();
      await app.settled();

      await runAgentTurn(app, [{
        file: 'src/NoIdCard.jsx',
        apply: async () => {
          app.save('src/NoIdCard.jsx', 'data-tone={tone}', 'data-tone={tone} data-reloaded="yes"');
          await expect.poll(() => app.page.locator('.noid-main article:nth-of-type(2)').getAttribute('data-reloaded')).toBe('yes');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.counts.sideEffects).toBe(1);
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('NoIdCard'));
    });

    const makeSvgIconFiles = () => ({
      'package.json': JSON.stringify({
        name: 'svg-note-app',
        type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
      }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>SVG Notes</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      'src/Other.css': '.other-box {\n  padding: 8px;\n}\n',
      'src/Other.jsx': [
        "import './Other.css';",
        'export function Other() {',
        '  return <div id="other-box" className="other-box">Other</div>;',
        '}',
        ''
      ].join('\n'),
      'src/Card.jsx': [
        'export function Card({ title, hideMenu = false }) {',
        '  return (',
        '    <article className="card-box" style={{ padding: "12px", backgroundColor: "rgb(255, 255, 255)", marginBottom: "8px" }}>',
        '      <h3>{title}</h3>',
        '      <button type="button" className="icon-btn" style={{ display: hideMenu ? "none" : "inline-flex", padding: "4px" }}>',
        '        <svg className="menu-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">',
        '          <line x1="4" y1="6" x2="20" y2="6" />',
        '          <line x1="4" y1="12" x2="20" y2="12" />',
        '          <line x1="4" y1="18" x2="20" y2="18" />',
        '        </svg>',
        '      </button>',
        '    </article>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/App.jsx': [
        "import { useState } from 'react';",
        "import { Card } from './Card.jsx';",
        "import { Other } from './Other.jsx';",
        'export default function App() {',
        '  const [hidden, setHidden] = useState(false);',
        '  return (',
        '    <main className="svg-main">',
        '      <button id="toggle-menu-btn" type="button" onClick={() => setHidden(v => !v)}>Toggle</button>',
        '      <Card title="Card 1" hideMenu={hidden} />',
        '      <Card title="Card 2" hideMenu={hidden} />',
        '      <Other />',
        '    </main>',
        '  );',
        '}',
        ''
      ].join('\n')
    });

    it('keeps a note on a flat SVG line inside Card 1 icon as Asked for and flags Card 2 icon as Side effect', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeSvgIconFiles() });
      await app.annotate('.svg-main article:nth-of-type(1) svg line:nth-of-type(2)', 'Update menu icon');
      await runAgentTurn(app, [{
        file: 'src/Card.jsx',
        apply: async () => {
          app.save('src/Card.jsx', 'className="menu-icon" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"', 'className="menu-icon is-thick" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3"');
          await expect.poll(() => app.page.locator('.svg-main article:nth-of-type(2) svg').getAttribute('stroke-width')).toBe('3');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.counts.sideEffects).toBe(1);
      expect(summary.counts.notChecked).toBe(0);
      const askedFinding = summary.findings.find(f => f.bucket === 'asked-for')!;
      const sideFinding = summary.findings.find(f => f.bucket === 'side-effect')!;
      expect(askedFinding.selector).toContain('article:nth-of-type(1)');
      expect(askedFinding.selector).toContain('svg');
      expect(sideFinding.selector).toContain('article:nth-of-type(2)');
      expect(sideFinding.selector).toContain('svg');
      expect(findingsText(summary)).toContain(BLINK_TEXT.sharedComponentM1('Card'));
    });

    it('never climbs from a flat SVG line inside a display: none button to Card 1 when Other.css leaks onto Card', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeSvgIconFiles() });
      await app.annotate('.svg-main article:nth-of-type(1) svg line:nth-of-type(2)', 'Update menu icon');

      await app.page.click('#toggle-menu-btn');
      await expect.poll(() => styleOf(app.page, '.svg-main article:nth-of-type(1) .icon-btn', 'display')).toBe('none');
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('icon-btn') ?? true),
        { timeout: 10_000 }
      ).toBe(false);

      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            '.other-box {\n  padding: 8px;\n}\n.card-box {\n  color: rgb(185, 28, 28);\n}'
          );
          await expect.poll(() => styleOf(app.page, '.svg-main article:nth-of-type(1)', 'color')).toBe('rgb(185, 28, 28)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.sideEffects).toBe(2);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).toContain('src/Card.jsx');
    });
  });

  describe('9. Cheap unique selectors, Show on page, and shadow roots', () => {
    it('Show on page and Blink before/after hit the exact second copy of two identical Cards without an id', async () => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'dup-show-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Dup Show</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/DupCard.jsx': [
          'export function DupCard() {',
          '  return (',
          '    <article className="dup-card" style={{ padding: "12px", backgroundColor: "rgb(255, 255, 255)", marginBottom: "12px" }}>',
          '      Identical Card',
          '    </article>',
          '  );',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { DupCard } from './DupCard.jsx';",
          'export default function App() {',
          '  return (',
          '    <main className="dup-main">',
          '      <DupCard />',
          '      <DupCard />',
          '    </main>',
          '  );',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files, withSpecRule: true });
      await app.annotate('.dup-main article:nth-of-type(1)', 'Recolor first card');
      await runAgentTurn(app, [{
        file: 'src/DupCard.jsx',
        apply: async () => {
          app.save('src/DupCard.jsx', 'rgb(255, 255, 255)', 'rgb(219, 234, 254)');
          await expect.poll(() => styleOf(app.page, '.dup-main article:nth-of-type(2)', 'background-color')).toBe('rgb(219, 234, 254)');
        }
      }]);

      const panel = await app.openChangesTab();
      const sideRow = panel.locator('[data-bucket="side-effect"]').first();
      await sideRow.locator('[data-action="blink-show-on-page"]').click();

      const rects = await app.page.evaluate(() => {
        const card2 = document.querySelector('.dup-main article:nth-of-type(2)')!.getBoundingClientRect();
        const host = document.querySelector('luci-on-spec');
        const hl = host?.shadowRoot?.querySelector('[data-part="on-spec-highlight"]')?.getBoundingClientRect();
        return {
          cardTop: Math.round(card2.top),
          cardHeight: Math.round(card2.height),
          hlTop: hl ? Math.round(hl.top) : -1,
          hlHeight: hl ? Math.round(hl.height) : -1
        };
      });
      // Highlight ring adds 3px padding around target rect
      expect(Math.abs(rects.hlTop - (rects.cardTop - 3))).toBeLessThanOrEqual(2);
      expect(Math.abs(rects.hlHeight - (rects.cardHeight + 6))).toBeLessThanOrEqual(2);

      // Blink before/after peeks the 2nd card specifically, not the 1st
      await sideRow.locator('[data-action="blink-peek"]').click();
      const peekState = await app.page.evaluate(() => {
        const c1 = document.querySelector('.dup-main article:nth-of-type(1)')!;
        const c2 = document.querySelector('.dup-main article:nth-of-type(2)')!;
        return {
          c1Attr: c1.getAttribute('data-luci-blink-peek'),
          c2Attr: c2.getAttribute('data-luci-blink-peek'),
          c2Bg: getComputedStyle(c2).backgroundColor
        };
      });
      expect(peekState.c1Attr).toBeNull();
      expect(peekState.c2Attr).toBe('before');
      expect(peekState.c2Bg).toBe('rgb(255, 255, 255)');
    });

    it('Show on page and Blink before/after hit an element inside an open shadow root', async () => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'shadow-show-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Shadow Show</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/ShadowCard.jsx': [
          "import { useEffect, useRef } from 'react';",
          'export function ShadowCard() {',
          '  const hostRef = useRef(null);',
          '  useEffect(() => {',
          '    const host = hostRef.current;',
          '    if (!host) return;',
          '    const sr = host.shadowRoot ?? host.attachShadow({ mode: "open" });',
          '    sr.innerHTML = `<style>.shadow-pill { padding: 12px; background-color: rgb(255, 255, 255); color: rgb(17, 17, 17); }</style><div class="shadow-pill">Shadow Card</div>`;',
          '  });',
          '  return <div id="shadow-host" ref={hostRef} />;',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { ShadowCard } from './ShadowCard.jsx';",
          'export default function App() {',
          '  return <main id="shadow-main"><h1>Shadow Page</h1><ShadowCard /></main>;',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files, withSpecRule: true });
      await runAgentTurn(app, [{
        file: 'src/ShadowCard.jsx',
        apply: async () => {
          app.save('src/ShadowCard.jsx', 'rgb(255, 255, 255)', 'rgb(219, 234, 254)');
          await expect.poll(async () => app.page.evaluate(() => {
            const inner = document.querySelector('#shadow-host')?.shadowRoot?.querySelector('.shadow-pill');
            return inner ? getComputedStyle(inner).backgroundColor : '';
          })).toBe('rgb(219, 234, 254)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.findings.some(f => f.selector.includes(' >> '))).toBe(true);

      const panel = await app.openChangesTab();
      const shadowRow = panel.locator('[data-bucket="asked-for"]').filter({ hasText: 'Shadow Card' }).first();
      await shadowRow.locator('[data-action="blink-show-on-page"]').click();

      const rects = await app.page.evaluate(() => {
        const inner = document.querySelector('#shadow-host')!.shadowRoot!.querySelector('.shadow-pill')!.getBoundingClientRect();
        const hl = document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('[data-part="on-spec-highlight"]')?.getBoundingClientRect();
        return {
          innerTop: Math.round(inner.top),
          innerHeight: Math.round(inner.height),
          hlTop: hl ? Math.round(hl.top) : -1,
          hlHeight: hl ? Math.round(hl.height) : -1
        };
      });
      expect(Math.abs(rects.hlTop - (rects.innerTop - 3))).toBeLessThanOrEqual(2);
      expect(Math.abs(rects.hlHeight - (rects.innerHeight + 6))).toBeLessThanOrEqual(2);

      await shadowRow.locator('[data-action="blink-peek"]').click();
      const peekState = await app.page.evaluate(() => {
        const inner = document.querySelector('#shadow-host')!.shadowRoot!.querySelector('.shadow-pill')!;
        return {
          attr: inner.getAttribute('data-luci-blink-peek'),
          bg: getComputedStyle(inner).backgroundColor
        };
      });
      expect(peekState.attr).toBe('before');
      expect(peekState.bg).toBe('rgb(255, 255, 255)');
    });

    const makeNestedShadowFiles = () => ({
      'package.json': JSON.stringify({
        name: 'nested-shadow-app',
        type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
      }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Nested Shadow</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      'src/Other.jsx': [
        'export function Other() {',
        '  return <p id="other-note">Other section</p>;',
        '}',
        ''
      ].join('\n'),
      'src/NestedShadowCard.jsx': [
        "import { useEffect, useRef } from 'react';",
        'export function NestedShadowCard() {',
        '  const outerRef = useRef(null);',
        '  useEffect(() => {',
        '    const outerHost = outerRef.current;',
        '    if (!outerHost) return;',
        '    const outerRoot = outerHost.shadowRoot ?? outerHost.attachShadow({ mode: "open" });',
        '    outerRoot.innerHTML = `<div id="outer-wrap"><div id="inner-shadow-host"></div></div>`;',
        '    const innerHost = outerRoot.getElementById("inner-shadow-host");',
        '    const innerRoot = innerHost.shadowRoot ?? innerHost.attachShadow({ mode: "open" });',
        '    innerRoot.innerHTML = `<style>.nested-shadow-pill { padding: 12px; background-color: rgb(255, 255, 255); color: rgb(17, 17, 17); }</style><div class="nested-shadow-pill">Nested Shadow Pill</div>`;',
        '  });',
        '  return <div id="outer-shadow-host" ref={outerRef} />;',
        '}',
        ''
      ].join('\n'),
      'src/App.jsx': [
        "import { NestedShadowCard } from './NestedShadowCard.jsx';",
        "import { Other } from './Other.jsx';",
        'export default function App() {',
        '  return <main id="shadow-main"><h1>Nested Shadow Page</h1><NestedShadowCard /><Other /></main>;',
        '}',
        ''
      ].join('\n')
    });

    it('Show on page and Blink before/after hit an element inside nested open shadow roots', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeNestedShadowFiles(), withSpecRule: true });
      await runAgentTurn(app, [{
        file: 'src/NestedShadowCard.jsx',
        apply: async () => {
          app.save('src/NestedShadowCard.jsx', 'rgb(255, 255, 255)', 'rgb(219, 234, 254)');
          await expect.poll(async () => app.page.evaluate(() => {
            const inner = document.querySelector('#outer-shadow-host')?.shadowRoot?.querySelector('#inner-shadow-host')?.shadowRoot?.querySelector('.nested-shadow-pill');
            return inner ? getComputedStyle(inner).backgroundColor : '';
          })).toBe('rgb(219, 234, 254)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      const nestedFinding = summary.findings.find(f => f.selector.includes('#outer-shadow-host >> #inner-shadow-host >> '));
      expect(nestedFinding).toBeDefined();
      expect(nestedFinding!.bucket).toBe('asked-for');
      expect(nestedFinding!.selector).toBe('#outer-shadow-host >> #inner-shadow-host >> div:nth-of-type(1)');

      const panel = await app.openChangesTab();
      const shadowRow = panel.locator('[data-bucket="asked-for"]').filter({ hasText: 'Nested Shadow Pill' }).first();
      await shadowRow.locator('[data-action="blink-show-on-page"]').click();

      const rects = await app.page.evaluate(() => {
        const inner = document.querySelector('#outer-shadow-host')!.shadowRoot!.querySelector('#inner-shadow-host')!.shadowRoot!.querySelector('.nested-shadow-pill')!.getBoundingClientRect();
        const hl = document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('[data-part="on-spec-highlight"]')?.getBoundingClientRect();
        return {
          innerTop: Math.round(inner.top),
          innerHeight: Math.round(inner.height),
          hlTop: hl ? Math.round(hl.top) : -1,
          hlHeight: hl ? Math.round(hl.height) : -1
        };
      });
      expect(Math.abs(rects.hlTop - (rects.innerTop - 3))).toBeLessThanOrEqual(2);
      expect(Math.abs(rects.hlHeight - (rects.innerHeight + 6))).toBeLessThanOrEqual(2);

      await shadowRow.locator('[data-action="blink-peek"]').click();
      const peekState = await app.page.evaluate(() => {
        const inner = document.querySelector('#outer-shadow-host')!.shadowRoot!.querySelector('#inner-shadow-host')!.shadowRoot!.querySelector('.nested-shadow-pill')!;
        return {
          attr: inner.getAttribute('data-luci-blink-peek'),
          bg: getComputedStyle(inner).backgroundColor
        };
      });
      expect(peekState.attr).toBe('before');
      expect(peekState.bg).toBe('rgb(255, 255, 255)');
    });

    it('reports an untraced change inside a nested open shadow root during a turn with bucket and nested selector', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeNestedShadowFiles() });
      await runAgentTurn(app, [{
        file: 'src/Other.jsx',
        apply: async () => {
          app.save('src/Other.jsx', 'Other section', 'Other updated');
          await app.page.evaluate(() => {
            const inner = document.querySelector('#outer-shadow-host')?.shadowRoot?.querySelector('#inner-shadow-host')?.shadowRoot?.querySelector('.nested-shadow-pill') as HTMLElement | null;
            if (inner) inner.style.padding = '24px';
          });
          await expect.poll(() => textOf(app.page, '#other-note')).toBe('Other updated');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      const nestedFinding = summary.findings.find(f => f.selector.includes('#outer-shadow-host >> #inner-shadow-host >> '));
      expect(nestedFinding).toBeDefined();
      expect(nestedFinding!.bucket).toBe('not-checked');
      expect(nestedFinding!.selector).toBe('#outer-shadow-host >> #inner-shadow-host >> div:nth-of-type(1)');
    });
  });

  describe('10. Part A follow-up checks', () => {
    it('1. note on hidden menu item never climbs to <main> across menu close/reopen when Other.css leaks onto Card', async () => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'hidden-note-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Hidden Note</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Other.css': '.other-box {\n  padding: 10px;\n}\n',
        'src/Other.jsx': [
          "import './Other.css';",
          'export function Other() {',
          '  return <div id="other-box" className="other-box">Other</div>;',
          '}',
          ''
        ].join('\n'),
        'src/Card.jsx': [
          'export function Card() {',
          '  return <article id="card-1" className="card-box" style={{ padding: "12px" }}>Card body</article>;',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { useState } from 'react';",
          "import { Other } from './Other.jsx';",
          "import { Card } from './Card.jsx';",
          'export default function App() {',
          '  const [open, setOpen] = useState(true);',
          '  return (',
          '    <main id="app-main">',
          '      <button id="toggle-menu" type="button" onClick={() => setOpen(v => !v)}>Toggle</button>',
          '      <nav id="menu-nav" style={{ display: open ? "block" : "none" }}>',
          '        <button id="menu-item" type="button">Menu item</button>',
          '      </nav>',
          '      <Other />',
          '      <Card />',
          '    </main>',
          '  );',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await app.annotate('#menu-item', 'Fix menu item');

      // Close the menu with display: none and let the quiet baseline refresh
      await app.page.click('#toggle-menu');
      await expect.poll(() => styleOf(app.page, '#menu-nav', 'display')).toBe('none');
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#menu-item') ?? true),
        { timeout: 10_000 }
      ).toBe(false);

      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 10px;\n}',
            '.other-box {\n  padding: 10px;\n}\n.card-box {\n  color: rgb(185, 28, 28);\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'color')).toBe('rgb(185, 28, 28)');
        }
      }]);

      const closedSummary = app.summary()!;
      expect(closedSummary.counts.sideEffects).toBe(1);
      expect(closedSummary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(closedSummary)).toContain('src/Card.jsx');

      // Open the menu again, let baseline refresh, and leak again onto Card
      await app.page.click('#toggle-menu');
      await expect.poll(() => styleOf(app.page, '#menu-nav', 'display')).toBe('block');
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#menu-item') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save('src/Other.css', 'color: rgb(185, 28, 28);', 'color: rgb(15, 118, 110);');
          await expect.poll(() => styleOf(app.page, '#card-1', 'color')).toBe('rgb(15, 118, 110)');
        }
      }]);

      const reopenedSummary = app.summary()!;
      expect(reopenedSummary.updatedAt).not.toBe(closedSummary.updatedAt);
      expect(reopenedSummary).toEqual(app.summaries.at(-1));
      expect(reopenedSummary.counts.sideEffects).toBe(1);
      expect(reopenedSummary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(reopenedSummary)).toContain('src/Card.jsx');
    });

    it.each([
      {
        label: '(a) padding-inline onto Card section (affects Card inside)',
        leakedRule: '#card-section {\n  padding-inline: 32px;\n}',
        pollCheck: (page: Page) => styleOf(page, '#card-section', 'padding-left'),
        expectedStyle: '32px'
      },
      {
        label: '(b) margin-inline onto Card section',
        leakedRule: '#card-section {\n  margin-inline: 32px;\n}',
        pollCheck: (page: Page) => styleOf(page, '#card-section', 'margin-left'),
        expectedStyle: '32px'
      },
      {
        label: '(c) float onto Card section',
        leakedRule: '#card-section {\n  float: right;\n}',
        pollCheck: (page: Page) => styleOf(page, '#card-section', 'float'),
        expectedStyle: 'right'
      }
    ])('2. blocks Moved along when Other.css changes its padding and leaks $label', async ({ leakedRule, pollCheck, expectedStyle }) => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'moved-along-guard-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Moved Along Guard</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Other.css': '.other-box {\n  padding: 8px;\n}\n',
        'src/Other.jsx': [
          "import './Other.css';",
          'export function Other() {',
          '  return <div id="other-box" className="other-box">Other</div>;',
          '}',
          ''
        ].join('\n'),
        'src/Card.jsx': [
          'export function Card() {',
          '  return (',
          '    <section id="card-section" style={{ width: "260px", boxSizing: "border-box" }}>',
          '      <article id="card-1" className="card-box">Card body</article>',
          '    </section>',
          '  );',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { Other } from './Other.jsx';",
          "import { Card } from './Card.jsx';",
          'export default function App() {',
          '  return (',
          '    <main id="app-main">',
          '      <Other />',
          '      <Card />',
          '    </main>',
          '  );',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            `.other-box {\n  padding: 28px;\n}\n${leakedRule}`
          );
          await expect.poll(() => pollCheck(app.page)).toBe(expectedStyle);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.notChecked + summary.counts.sideEffects).toBeGreaterThan(0);
    });

    it('3. updates blink.json on a page with 55 nested divs (selector > 1000 chars)', async () => {
      const nestedFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'nested-55-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Nested 55 App</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/App.jsx': [
          'function Nest({ depth }) {',
          '  if (depth <= 0) return <span className="deep-leaf">Leaf text</span>;',
          '  return <div style={{ padding: "1px" }}><Nest depth={depth - 1} /></div>;',
          '}',
          'export default function App() {',
          '  return <main className="nested-main"><Nest depth={55} /></main>;',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files: nestedFiles });
      const prevCount = app.compares.length;
      app.before('src/App.jsx', 'toolu_nested_55');
      app.save('src/App.jsx', 'Leaf text', 'Updated leaf text');
      await expect.poll(() => textOf(app.page, '.deep-leaf')).toBe('Updated leaf text');
      app.after('src/App.jsx', 'toolu_nested_55');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prevCount + 1);
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 6_000 }).toBe('clean');

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.findings.some(f => f.selector.length > 1000)).toBe(true);
    });

    it.each([
      {
        label: 'text-transform',
        leakedRule: '.card-box {\n  text-transform: uppercase;\n}',
        prop: 'text-transform',
        expectedVal: 'uppercase'
      },
      {
        label: 'text-decoration-line',
        leakedRule: '.card-box {\n  text-decoration-line: underline;\n}',
        prop: 'text-decoration-line',
        expectedVal: 'underline'
      },
      {
        label: 'background-image (>200 chars stored as hash)',
        leakedRule: '.card-box {\n  background-image: linear-gradient(90deg, rgb(254, 240, 138) 0%, rgb(253, 224, 71) 15%, rgb(250, 204, 21) 30%, rgb(234, 179, 8) 45%, rgb(202, 138, 4) 60%, rgb(161, 98, 7) 75%, rgb(133, 77, 14) 90%, rgb(113, 63, 18) 100%);\n}',
        prop: 'background-image',
        expectedVal: 'linear-gradient'
      }
    ])('6a. flags $label leak onto Card as a Side effect (never the clean line)', async ({ label, leakedRule, prop, expectedVal }) => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'visual-props-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Visual Props</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Other.css': '.other-box {\n  padding: 8px;\n}\n',
        'src/Other.jsx': [
          "import './Other.css';",
          'export function Other() {',
          '  return <div id="other-box" className="other-box">Other</div>;',
          '}',
          ''
        ].join('\n'),
        'src/Card.jsx': [
          'export function Card() {',
          '  return <article id="card-1" className="card-box">Card body</article>;',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { Other } from './Other.jsx';",
          "import { Card } from './Card.jsx';",
          'export default function App() {',
          '  return <main id="app-main"><Other /><Card /></main>;',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            `.other-box {\n  padding: 20px;\n}\n${leakedRule}`
          );
          await expect.poll(() => styleOf(app.page, '#card-1', prop)).toContain(expectedVal);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(1);
      expect(findingsText(summary)).toContain('src/Card.jsx');

      if (label.includes('background-image')) {
        const stored = await app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline'));
        expect(stored).not.toBeNull();
        const parsed = JSON.parse(stored!) as { stylePool?: Array<Record<string, string>> };
        const bgValues = (parsed.stylePool ?? []).map(s => s['background-image']).filter(Boolean);
        expect(bgValues.length).toBeGreaterThan(0);
        for (const val of bgValues) {
          expect(val!.length).toBeLessThanOrEqual(200);
          expect(val!).toMatch(/^hash:[0-9a-f]{16}$/);
        }
      }
    });

    it.each([
      {
        label: 'html',
        leakedRule: 'html {\n  background-color: rgb(254, 243, 199);\n}',
        pollEl: 'html',
        expectedBg: 'rgb(254, 243, 199)'
      },
      {
        label: 'body',
        leakedRule: 'body {\n  background-color: rgb(254, 243, 199);\n}',
        pollEl: 'body',
        expectedBg: 'rgb(254, 243, 199)'
      },
      {
        label: ':root',
        leakedRule: ':root {\n  --page-tint: rgb(254, 243, 199);\n}',
        pollEl: ':root',
        expectedBg: 'rgb(254, 243, 199)'
      }
    ])('6b. adds one not-checked item for body when a $label rule is added in an edited stylesheet', async ({ leakedRule, pollEl, expectedBg }) => {
      const files: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'root-rule-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Root Rule</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Other.css': '.other-box {\n  padding: 8px;\n}\n',
        'src/Other.jsx': [
          "import './Other.css';",
          'export function Other() {',
          '  return <div id="other-box" className="other-box">Other</div>;',
          '}',
          ''
        ].join('\n'),
        'src/App.jsx': [
          "import { Other } from './Other.jsx';",
          'export default function App() {',
          '  return <main id="app-main"><Other /></main>;',
          '}',
          ''
        ].join('\n')
      };

      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            `.other-box {\n  padding: 20px;\n}\n${leakedRule}`
          );
          await expect.poll(() =>
            pollEl === ':root'
              ? app.page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--page-tint').trim())
              : styleOf(app.page, pollEl, 'background-color')
          ).toBe(expectedBg);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.notChecked).toBe(1);
      expect(findingsText(summary)).toContain('"name":"body"');
    });
  });

  describe('11. Hover, focus, and active stay quiet', () => {
    const makeHoverCardFiles = (cardCss: string) => ({
      'package.json': JSON.stringify({
        name: 'hover-card-app',
        type: 'module',
        dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
        devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
      }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Hover Cards</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
      'src/Other.css': '.other-box {\n  padding: 8px;\n}\n',
      'src/Other.jsx': [
        "import './Other.css';",
        'export function Other() {',
        '  return <div id="other-box" className="other-box">Other</div>;',
        '}',
        ''
      ].join('\n'),
      'src/Card.css': cardCss,
      'src/Card.jsx': [
        "import './Card.css';",
        'export function Card({ id, title }) {',
        '  return (',
        '    <article id={id} className="card">',
        '      <h3 className="title">{title}</h3>',
        '      <p className="card-body">Studio hours</p>',
        '    </article>',
        '  );',
        '}',
        ''
      ].join('\n'),
      'src/App.jsx': [
        "import { Card } from './Card.jsx';",
        "import { Other } from './Other.jsx';",
        'export default function App() {',
        '  return (',
        '    <main id="app-main">',
        '      <Other />',
        '      <Card id="card-1" title="Card 1" />',
        '      <Card id="card-2" title="Card 2" />',
        '      <button id="focus-btn" type="button" className="focus-btn">Action</button>',
        '    </main>',
        '  );',
        '}',
        ''
      ].join('\n')
    });

    const refreshQuietBaselineWith = async (
      app: Awaited<ReturnType<typeof openFixtureApp>>,
      setupHover: () => Promise<void>
    ) => {
      const prevBaselineAt = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
      });
      await setupHover();
      await app.page.evaluate(() => document.body.setAttribute('data-hover-baseline', '1'));
      await expect.poll(
        () => app.page.evaluate((prev) => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          const cur = raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
          return cur > prev;
        }, prevBaselineAt),
        { timeout: 10_000 }
      ).toBe(true);
    };

    const refreshQuietBaselineWithHover = async (app: Awaited<ReturnType<typeof openFixtureApp>>) =>
      refreshQuietBaselineWith(app, () => app.page.hover('#card-2'));

    it.each([
      {
        label: 'background on .card:hover',
        cardCss: [
          '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
          '.card:hover { background-color: rgb(219, 234, 254); }',
          ''
        ].join('\n'),
        waitHover: (page: Page) => expect.poll(() => styleOf(page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)')
      },
      {
        label: '.card:hover .title colour',
        cardCss: [
          '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
          '.title { margin: 0 0 6px; color: rgb(17, 24, 39); }',
          '.card:hover .title { color: rgb(29, 78, 216); }',
          ''
        ].join('\n'),
        waitHover: (page: Page) => expect.poll(() => styleOf(page, '#card-2 .title', 'color')).toBe('rgb(29, 78, 216)')
      },
      {
        label: 'inherited colour',
        cardCss: [
          '.card { padding: 12px; background-color: rgb(255, 255, 255); color: rgb(17, 24, 39); margin-bottom: 8px; }',
          '.title { margin: 0 0 6px; border: 1px solid currentColor; }',
          '.card:hover { color: rgb(185, 28, 28); }',
          ''
        ].join('\n'),
        waitHover: (page: Page) => expect.poll(() => styleOf(page, '#card-2 .title', 'color')).toBe('rgb(185, 28, 28)')
      },
      {
        label: 'transform plus box-shadow',
        cardCss: [
          '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
          '.card:hover { transform: translateY(-4px); box-shadow: 0 8px 16px rgba(0, 0, 0, 0.2); }',
          ''
        ].join('\n'),
        waitHover: (page: Page) => expect.poll(() => styleOf(page, '#card-2', 'box-shadow')).not.toBe('none')
      },
      {
        label: 'nested "&:hover { @media (hover: hover) { ... } }"',
        cardCss: [
          '.card {',
          '  padding: 12px;',
          '  background-color: rgb(255, 255, 255);',
          '  margin-bottom: 8px;',
          '  &:hover {',
          '    @media (hover: hover) {',
          '      background-color: rgb(219, 234, 254);',
          '    }',
          '  }',
          '}',
          ''
        ].join('\n'),
        waitHover: (page: Page) => expect.poll(() => styleOf(page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)')
      }
    ])('1. unrelated edit with pointer moved onto Card 2 gives clean summary ($label)', async ({ cardCss, waitHover }) => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await runAgentTurn(app, [{
        file: 'src/Other.jsx',
        apply: async () => {
          await app.page.hover('#card-2');
          await waitHover(app.page);
          app.save('src/Other.jsx', '>Other<', '>Other updated<');
          await expect.poll(() => textOf(app.page, '#other-box')).toBe('Other updated');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('1b. unrelated edit with focused button gives clean summary', async () => {
      const cardCss = [
        '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
        '.focus-btn { padding: 8px 12px; background-color: rgb(255, 255, 255); color: rgb(17, 24, 39); }',
        '.focus-btn:focus, .focus-btn:focus-visible { background-color: rgb(219, 234, 254); color: rgb(29, 78, 216); }',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await runAgentTurn(app, [{
        file: 'src/Other.jsx',
        apply: async () => {
          await app.page.focus('#focus-btn');
          await expect.poll(() => styleOf(app.page, '#focus-btn', 'background-color')).toBe('rgb(219, 234, 254)');
          app.save('src/Other.jsx', '>Other<', '>Other focused<');
          await expect.poll(() => textOf(app.page, '#other-box')).toBe('Other focused');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('2a. note on Card 1, cursor: pointer added to .card, pointer on Card 2 gives 0 side effects', async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  background-color: rgb(255, 255, 255);',
        '  margin-bottom: 8px;',
        '}',
        '.card:hover {',
        '  background-color: rgb(219, 234, 254);',
        '}',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await app.annotate('#card-1', 'Add pointer cursor');
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.hover('#card-2');
          await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)');
          app.save(
            'src/Card.css',
            '  margin-bottom: 8px;\n}',
            '  margin-bottom: 8px;\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
    });

    it("2b. note on Card 1's .title, cursor: pointer added to .title, pointer on Card 2 with .card:hover .title gives 0 side effects", async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  background-color: rgb(255, 255, 255);',
        '  margin-bottom: 8px;',
        '}',
        '.title {',
        '  margin: 0 0 6px;',
        '  color: rgb(17, 24, 39);',
        '}',
        '.card:hover .title {',
        '  color: rgb(29, 78, 216);',
        '}',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await app.annotate('#card-1 .title', 'Add pointer cursor');
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.hover('#card-2');
          await expect.poll(() => styleOf(app.page, '#card-2 .title', 'color')).toBe('rgb(29, 78, 216)');
          app.save(
            'src/Card.css',
            '  color: rgb(17, 24, 39);\n}',
            '  color: rgb(17, 24, 39);\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1 .title', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
    });

    it('2c. note on Card 1, cursor: pointer added to .card with --bg hover on Card 2 gives 0 side effects', async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  --bg: white;',
        '  background-color: var(--bg);',
        '  margin-bottom: 8px;',
        '}',
        '.card:hover {',
        '  --bg: blue;',
        '}',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await app.annotate('#card-1', 'Add pointer cursor');
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.hover('#card-2');
          await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(0, 0, 255)');
          app.save(
            'src/Card.css',
            '  margin-bottom: 8px;\n}',
            '  margin-bottom: 8px;\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
    });

    it("2d. note on Card 1's .title, cursor: pointer added to .title, pointer from Card 2's edge to its title gives 0 side effects", async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  background-color: rgb(255, 255, 255);',
        '  color: rgb(55, 65, 81);',
        '  margin-bottom: 8px;',
        '}',
        '.card:hover {',
        '  color: rgb(29, 78, 216);',
        '}',
        '.title {',
        '  margin: 0 0 6px;',
        '  color: rgb(17, 24, 39);',
        '}',
        '.title:hover {',
        '  color: rgb(185, 28, 28);',
        '}',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await app.annotate('#card-1 .title', 'Add pointer cursor');
      await refreshQuietBaselineWith(app, async () => {
        const box = await app.page.locator('#card-2').boundingBox();
        expect(box).not.toBeNull();
        await app.page.mouse.move(box!.x + 4, box!.y + 4);
        await expect.poll(() => styleOf(app.page, '#card-2', 'color')).toBe('rgb(29, 78, 216)');
        await expect.poll(() => styleOf(app.page, '#card-2 .title', 'color')).toBe('rgb(17, 24, 39)');
      });

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.hover('#card-2 .title');
          await expect.poll(() => styleOf(app.page, '#card-2 .title', 'color')).toBe('rgb(185, 28, 28)');
          app.save(
            'src/Card.css',
            '  color: rgb(17, 24, 39);\n}',
            '  color: rgb(17, 24, 39);\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1 .title', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
    });

    it('2e. note on Card 1, cursor: pointer added to .card with .list:hover .card and .list .card:hover opacity, pointer from Card 1 to Card 2 gives 0 side effects', async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  background-color: rgb(255, 255, 255);',
        '  opacity: 1;',
        '  margin-bottom: 8px;',
        '}',
        '.list:hover .card {',
        '  opacity: 0.5;',
        '}',
        '.list .card:hover {',
        '  opacity: 1;',
        '}',
        ''
      ].join('\n');
      const files = {
        ...makeHoverCardFiles(cardCss),
        'src/App.jsx': [
          "import { Card } from './Card.jsx';",
          "import { Other } from './Other.jsx';",
          'export default function App() {',
          '  return (',
          '    <main id="app-main">',
          '      <Other />',
          '      <div className="list">',
          '        <Card id="card-1" title="Card 1" />',
          '        <Card id="card-2" title="Card 2" />',
          '      </div>',
          '    </main>',
          '  );',
          '}',
          ''
        ].join('\n')
      };
      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await app.annotate('#card-1', 'Add pointer cursor');
      await refreshQuietBaselineWith(app, async () => {
        await app.page.hover('#card-1', { position: { x: 16, y: 16 } });
        await expect.poll(() => styleOf(app.page, '#card-1', 'opacity')).toBe('1');
        await expect.poll(() => styleOf(app.page, '#card-2', 'opacity')).toBe('0.5');
      });

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.hover('#card-2');
          await expect.poll(() => styleOf(app.page, '#card-2', 'opacity')).toBe('1');
          await expect.poll(() => styleOf(app.page, '#card-1', 'opacity')).toBe('0.5');
          app.save(
            'src/Card.css',
            '  margin-bottom: 8px;\n}',
            '  margin-bottom: 8px;\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
    });

    it("2f. note on Card 1's button, cursor: pointer added to .card-btn with :hover and :focus backgrounds, hovered in baseline then clicked gives 0 side effects", async () => {
      const cardCss = [
        '.card {',
        '  padding: 12px;',
        '  background-color: rgb(255, 255, 255);',
        '  margin-bottom: 8px;',
        '}',
        '.card-btn {',
        '  padding: 6px 10px;',
        '  background-color: rgb(255, 255, 255);',
        '}',
        '.card-btn:hover {',
        '  background-color: rgb(219, 234, 254);',
        '}',
        '.card-btn:focus,',
        '.card-btn:focus-visible {',
        '  background-color: rgb(254, 243, 199);',
        '}',
        ''
      ].join('\n');
      const files = {
        ...makeHoverCardFiles(cardCss),
        'src/Card.jsx': [
          "import './Card.css';",
          'export function Card({ id, title }) {',
          '  return (',
          '    <article id={id} className="card">',
          '      <h3 className="title">{title}</h3>',
          '      <p className="card-body">Studio hours</p>',
          '      <button type="button" className="card-btn">Select</button>',
          '    </article>',
          '  );',
          '}',
          ''
        ].join('\n')
      };
      const app = await openFixtureApp({ browser, bundle, cleanups, files });
      await app.annotate('#card-1 .card-btn', 'Add pointer cursor');
      await refreshQuietBaselineWith(app, async () => {
        await app.page.hover('#card-2 .card-btn');
        await expect.poll(() => styleOf(app.page, '#card-2 .card-btn', 'background-color')).toBe('rgb(219, 234, 254)');
      });

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          await app.page.click('#card-2 .card-btn');
          await expect.poll(() => styleOf(app.page, '#card-2 .card-btn', 'background-color')).toBe('rgb(254, 243, 199)');
          app.save(
            'src/Card.css',
            '  background-color: rgb(255, 255, 255);\n}',
            '  background-color: rgb(255, 255, 255);\n  cursor: pointer;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1 .card-btn', 'cursor')).toBe('pointer');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
    });

    it('3. clean result stays after a denied edit (pre and Stop, no post) with pointer moved onto Card 2', async () => {
      const cardCss = [
        '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
        '.card:hover { background-color: rgb(219, 234, 254); }',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await runAgentTurn(app, [{
        file: 'src/Other.jsx',
        apply: async () => {
          app.save('src/Other.jsx', '>Other<', '>Other clean<');
          await expect.poll(() => textOf(app.page, '#other-box')).toBe('Other clean');
        }
      }]);
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      const prevCompares = app.compares.length;
      app.before('src/Other.jsx', 'denied_hover_1');
      await app.page.hover('#card-2');
      await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prevCompares + 1);

      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('4. pointer on Card 2 in the baseline, leaves it, and the page reloads mid-turn gives clean summary', async () => {
      const cardCss = [
        '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
        '.card:hover { background-color: rgb(219, 234, 254); }',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await refreshQuietBaselineWithHover(app);
      await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)');

      const prevCompares = app.compares.length;
      const prevSummaries = app.summaries.length;
      app.before('src/Other.jsx', 'reload_hover_1');
      app.save('src/Other.jsx', '>Other<', '>Other reloaded<');
      await expect.poll(() => textOf(app.page, '#other-box')).toBe('Other reloaded');
      await app.page.mouse.move(0, 0);
      await app.page.reload();
      await app.page.locator('#other-box').waitFor({ timeout: 30_000 });
      app.after('src/Other.jsx', 'reload_hover_1');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBe(prevCompares + 1);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(prevSummaries + 1);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBeGreaterThan(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('5a. still reports 2 side effects when Other.css leaks a background onto .card while Card 2 is hovered', async () => {
      const cardCss = [
        '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
        '.card:hover { background-color: rgb(219, 234, 254); }',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          await app.page.hover('#card-2');
          await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)');
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            '.other-box {\n  padding: 8px;\n}\n.card {\n  background-color: rgb(254, 243, 199);\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'background-color')).toBe('rgb(254, 243, 199)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(2);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });

    it('5b. still reports 2 not checked for nested "#root { & .card { opacity: 0.5 } }" in Other.css with pointer on Card 2', async () => {
      const cardCss = '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }\n';
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          await app.page.hover('#card-2');
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            '.other-box {\n  padding: 8px;\n}\n#root { & .card { opacity: 0.5; } }'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'opacity')).toBe('0.5');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });

    it('5c. still reports 2 not checked for nested "#root { & .card { background-color } }" when Card 2 is hovered in both snapshots', async () => {
      const cardCss = [
        '.card { padding: 12px; background-color: rgb(255, 255, 255); margin-bottom: 8px; }',
        '.card:hover { background-color: rgb(219, 234, 254); }',
        ''
      ].join('\n');
      const app = await openFixtureApp({ browser, bundle, cleanups, files: makeHoverCardFiles(cardCss) });
      await refreshQuietBaselineWithHover(app);
      await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(219, 234, 254)');

      await runAgentTurn(app, [{
        file: 'src/Other.css',
        apply: async () => {
          app.save(
            'src/Other.css',
            '.other-box {\n  padding: 8px;\n}',
            '.other-box {\n  padding: 8px;\n}\n#root { & .card { background-color: rgb(254, 243, 199); } }'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'background-color')).toBe('rgb(254, 243, 199)');
          await expect.poll(() => styleOf(app.page, '#card-2', 'background-color')).toBe('rgb(254, 243, 199)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('12. Small fixes (B9)', () => {
    it('Keep changes is hidden on no-change and visible when there is a result', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await app.openChangesTab();
      const keepBtn = app.page.locator('[data-action="keep-changes"]');
      expect(await keepBtn.count()).toBe(0);

      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(15, 118, 110)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(15, 118, 110)');
        }
      }]);

      await expect.poll(() => keepBtn.count()).toBe(1);
      await keepBtn.click();
      await expect.poll(() => app.summary()?.status ?? null).toBe('no-change');
      await expect.poll(() => keepBtn.count()).toBe(0);
    });

    it('shows Blink before/after on rows under "was changed outside your agent" and restores pre-edit style', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      app.save('src/components/Card.css', 'padding: 12px;', 'padding: 28px;');
      await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('28px');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('not-checked');
      expect(findingsText(app.summary()!)).toContain('was changed outside your agent.');

      const panel = await app.openChangesTab();
      const extSection = panel.locator('[data-part="changes-section-external-not-checked"]');
      await extSection.waitFor();
      expect(await extSection.innerText()).toContain('was changed outside your agent.');
      const peekBtn = extSection.locator('[data-action="blink-peek"]').first();
      await peekBtn.waitFor();
      expect((await peekBtn.innerText()).trim()).toBe('Blink before/after');

      await peekBtn.click();
      await expect.poll(() => peekBtn.innerText()).toBe('Showing before · After');
      await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('12px');

      await peekBtn.click();
      await expect.poll(() => peekBtn.innerText()).toBe('Blink before/after');
      await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('28px');
    });

    it('clicking Side effect check "On" while already on restarts the watcher and logs the saved-result line', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(180, 83, 9)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color')).toBe('rgb(180, 83, 9)');
        }
      }]);

      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline.lastResult')),
        { timeout: 10_000 }
      ).not.toBeNull();

      app.logs.length = 0;
      await app.page.click('luci-feedback [data-action="settings"]');
      const sideEffectOn = app.page.locator('luci-feedback [data-action="side-effect-check-on"]');
      await sideEffectOn.waitFor();
      expect(await sideEffectOn.getAttribute('aria-pressed')).toBe('true');

      await sideEffectOn.click();
      await expect.poll(
        () => app.logs.some(line => line === 'Luci Blink: showing the result saved before the reload again on /'),
        { timeout: 15_000 }
      ).toBe(true);
      await app.page.waitForTimeout(500);
      expect(app.logs).toEqual(['Luci Blink: showing the result saved before the reload again on /']);
    });
  });

  describe('13. Page update signal and late update (B5)', () => {
    it('console.log, comment, :hover-only, and cursor: pointer edits still say "No visible change on this page."', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });

      // 1. console.log edit in JS component
      await runAgentTurn(app, [{
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            'export function BadgeFlex() {',
            "export function BadgeFlex() {\n  console.log('badge render');"
          );
          await app.page.waitForTimeout(500);
        }
      }]);
      expect(app.summary()!.status).toBe('no-change');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);

      // 2. Comment-only edit in CSS
      await runAgentTurn(app, [{
        file: 'src/components/Button.css',
        apply: async () => {
          app.save(
            'src/components/Button.css',
            '  border: none;\n}',
            '  border: none;\n  /* button note */\n}'
          );
          await app.page.waitForTimeout(500);
        }
      }]);
      expect(app.summary()!.status).toBe('no-change');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);

      // 3. :hover-only rule edit in CSS
      await runAgentTurn(app, [{
        file: 'src/components/Button.css',
        apply: async () => {
          app.save(
            'src/components/Button.css',
            '  /* button note */\n}',
            '  /* button note */\n}\n.accent-btn:hover { opacity: 0.9; }'
          );
          await app.page.waitForTimeout(500);
        }
      }]);
      expect(app.summary()!.status).toBe('no-change');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);

      // 4. cursor: pointer edit in CSS
      await runAgentTurn(app, [{
        file: 'src/components/Button.css',
        apply: async () => {
          app.save(
            'src/components/Button.css',
            '  border: none;',
            '  border: none;\n  cursor: pointer;'
          );
          await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'cursor')).toBe('pointer');
        }
      }]);
      expect(app.summary()!.status).toBe('no-change');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
    });

    it('missed Vite update with a click opening a menu still shows the line, skips poll compares, and compares once on late update', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      const prevBaselineAt = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
      });

      // Record an edit to Button.css without writing it to disk (simulating Vite missing the file watch)
      app.before('src/components/Button.css');
      await app.page.click('#open-panel-btn');
      await app.page.locator('#opened-panel').waitFor();
      app.after('src/components/Button.css');
      app.stop();

      const expectedLine = BLINK_TEXT.editedPageDidNotUpdate('src/components/Button.css');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(expectedLine);

      const panel = await app.openChangesTab();
      expect(await panel.locator('[data-part="changes-summary"]').innerText()).toBe(expectedLine);
      expect(await pillText(app.page)).toContain('Changes not checked');

      // Turn-start baseline is preserved and polling does not re-compare
      const baselineWhileWaiting = await app.page.evaluate(() => {
        const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
        return raw ? (JSON.parse(raw) as { serverBaselineAt?: number }).serverBaselineAt ?? 0 : 0;
      });
      expect(baselineWhileWaiting).toBe(prevBaselineAt);
      await app.page.waitForTimeout(1_200);
      expect(app.compares).toHaveLength(1);

      // Late update: writing the pending edit updates the page and triggers ONE compare against turn start
      app.save('src/components/Button.css', 'padding: 8px 12px;', 'padding: 14px 20px;');
      await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'padding-top')).toBe('14px');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
      await expect.poll(() => app.summary()?.counts.askedFor ?? 0, { timeout: 10_000 }).toBeGreaterThan(0);
      expect(app.summary()!.summaryLine).not.toBe(expectedLine);
      await app.page.waitForTimeout(1_200);
      expect(app.compares).toHaveLength(2);
    });

    it('missed Vite update with a running clock still shows the line, and Keep changes ends the state', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, query: '?timer=1', withSpecRule: true });
      await expect.poll(
        () => app.page.evaluate(() => {
          const raw = sessionStorage.getItem('luci.blink.rollingBaseline');
          if (!raw) return false;
          const parsed = JSON.parse(raw) as { elements?: unknown[][] };
          const timerEl = parsed.elements?.find(e => e[4] === '#timer-output');
          return timerEl?.[22] === 1;
        }),
        { timeout: 10_000 }
      ).toBe(true);

      const t0 = await textOf(app.page, '#timer-output');
      app.before('src/components/Button.css');
      await expect.poll(() => textOf(app.page, '#timer-output')).not.toBe(t0);
      app.after('src/components/Button.css');
      app.stop();

      const expectedLine = BLINK_TEXT.editedPageDidNotUpdate('src/components/Button.css');
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(expectedLine);

      const panel = await app.openChangesTab();
      const keepBtn = app.page.locator('[data-action="keep-changes"]');
      expect(await keepBtn.count()).toBe(1);
      await keepBtn.click();
      await expect.poll(() => app.summary()?.status ?? null, { timeout: 10_000 }).toBe('no-change');
      expect(await panel.locator('[data-part="changes-summary"]').innerText()).toBe(BLINK_TEXT.noVisibleChange);
      await app.page.waitForTimeout(1_000);
      expect(app.compares).toHaveLength(1);

      // Next turn on a clean page: missed update followed by late update produces clean result against kept baseline
      const cleanApp = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      cleanApp.before('src/components/Button.css', 'late_clean_1');
      cleanApp.after('src/components/Button.css', 'late_clean_1');
      cleanApp.stop();
      await expect.poll(() => cleanApp.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => cleanApp.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(expectedLine);
      cleanApp.save('src/components/Button.css', 'padding: 8px 12px;', 'padding: 12px 16px;');
      await expect.poll(() => styleOf(cleanApp.page, '#layout-btn-1', 'padding-top')).toBe('12px');
      await expect.poll(() => cleanApp.compares.length, { timeout: 15_000 }).toBe(2);
      await expect.poll(() => cleanApp.summary()?.status ?? null, { timeout: 10_000 }).toBe('clean');
      expect(cleanApp.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      await cleanApp.page.waitForTimeout(1_000);
      expect(cleanApp.compares).toHaveLength(2);
    });

    it('@imported CSS partial and unused files not loaded directly do not trigger the missed-update line', async () => {
      const baseFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'blink-partial-test',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { vite: '8.3.8' }
        }),
        'vite.config.js': 'export default {};\n',
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Partial test</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/App.jsx': "import { Card } from './components/Card.jsx';\nexport default function App() { return <main><Card /></main>; }\n",
        'src/components/Card.jsx': "import './Card.css';\nexport function Card() { return <section id=\"card\" className=\"card\">Bench</section>; }\n",
        'src/components/Card.css': "@import './partial.css';\n.card { padding: 12px; }\n",
        'src/components/partial.css': '.card { color: rgb(17, 24, 39); }\n',
        'src/components/Unused.css': '.unused { color: red; }\n'
      };
      const app = await openFixtureApp({ browser, bundle, cleanups, files: baseFiles });

      // Editing an @imported partial (which Vite inlines into Card.css and never loads directly) must not trigger the missed-update line
      app.before('src/components/partial.css');
      app.save('src/components/partial.css', 'rgb(17, 24, 39)', 'rgb(185, 28, 28)');
      await expect.poll(() => styleOf(app.page, '#card', 'color')).toBe('rgb(185, 28, 28)');
      app.after('src/components/partial.css');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summary()?.summaryLine ?? null, { timeout: 10_000 }).not.toBeNull();
      expect(app.summary()!.summaryLine).not.toContain("didn't update");

      // Editing an unused file not loaded on the page must not trigger the missed-update line either
      app.before('src/components/Unused.css', 'unused_1');
      app.after('src/components/Unused.css', 'unused_1');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
      expect(app.summary()!.summaryLine).not.toContain("didn't update");
    });

    it('tracks HMR ?t=n updates past 250 resource entries and keeps today behaviour without PerformanceObserver', async () => {
      // 1. > 250 resource entries do not hide Vite ?t=n updates from PerformanceObserver
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await app.page.evaluate(async () => {
        for (let i = 0; i < 260; i++) {
          await fetch(`/studio.svg?fill=${i}`);
        }
      });
      // Chrome lists a file a moment after its fetch ends
      await expect.poll(() => app.page.evaluate(() => performance.getEntriesByType('resource').length)).toBeGreaterThanOrEqual(250);

      await runAgentTurn(app, [{
        file: 'src/components/Button.css',
        apply: async () => {
          app.save('src/components/Button.css', 'padding: 8px 12px;', 'padding: 16px 24px;');
          await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'padding-top')).toBe('16px');
        }
      }]);
      expect(app.summary()!.status).toBe('clean');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      // 2. Without PerformanceObserver signal, missed update behaves as today ("No visible change on this page.")
      const noSignalApp = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        beforeGoto: async (page) => {
          await page.addInitScript(() => {
            delete (window as unknown as { PerformanceObserver?: unknown }).PerformanceObserver;
          });
        }
      });
      noSignalApp.before('src/components/Button.css');
      noSignalApp.after('src/components/Button.css');
      noSignalApp.stop();
      await expect.poll(() => noSignalApp.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => noSignalApp.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(BLINK_TEXT.noVisibleEdit);
    });

    it('back-to-back turns where next edit hits the page before previous compare finishes do not give a false didn\'t update line', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      let holdFirstSummary = true;
      let summaryIntercepted = false;
      let releaseSummary!: () => void;
      const summaryGate = new Promise<void>(resolve => { releaseSummary = resolve; });
      let markSummaryContinued!: () => void;
      const summaryContinued = new Promise<void>(resolve => { markSummaryContinued = resolve; });

      const summaryHandler = async (route: Parameters<Parameters<typeof app.page.route>[1]>[0]) => {
        if (holdFirstSummary) {
          holdFirstSummary = false;
          summaryIntercepted = true;
          await summaryGate;
          try {
            await route.continue();
          } catch {
            // page may have closed before continuation
          }
          markSummaryContinued();
          return;
        }
        await route.continue().catch(() => {});
      };

      await app.page.route('**/blink/summary', summaryHandler);

      app.before('src/components/BadgeFlex.jsx', 'race_t1');
      app.save('src/components/BadgeFlex.jsx', '>Go<', '>Turn 1<');
      await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Turn 1');
      app.after('src/components/BadgeFlex.jsx', 'race_t1');
      app.stop();

      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => summaryIntercepted, { timeout: 10_000 }).toBe(true);

      // Next turn's edit lands on the page while Turn 1's compare is still finishing before resetTurnState
      app.save('src/components/Button.css', 'padding: 8px 12px;', 'padding: 16px 24px;');
      await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'padding-top')).toBe('16px');

      releaseSummary();
      await summaryContinued;
      await app.page.unroute('**/blink/summary', summaryHandler);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);

      app.before('src/components/Button.css', 'race_t2');
      app.after('src/components/Button.css', 'race_t2');
      app.stop();

      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(2);
      expect(app.summary()!.status).toBe('clean');
      expect(app.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    it('flags a missed update to a .jsx or .tsx module', async () => {
      const jsxApp = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      jsxApp.before('src/components/BadgeFlex.jsx');
      jsxApp.after('src/components/BadgeFlex.jsx');
      jsxApp.stop();
      await expect.poll(() => jsxApp.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => jsxApp.summary()?.summaryLine ?? null, { timeout: 10_000 })
        .toBe(BLINK_TEXT.editedPageDidNotUpdate('src/components/BadgeFlex.jsx'));

      const tsxApp = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'b5-tsx-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>TSX App</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/Widget.tsx': "export function Widget() { return <button id=\"widget-btn\" type=\"button\">Save</button>; }\n",
          'src/App.tsx': "import { Widget } from './Widget.tsx';\nexport default function App() { return <main><Widget /></main>; }\n"
        }
      });
      tsxApp.before('src/Widget.tsx');
      tsxApp.after('src/Widget.tsx');
      tsxApp.stop();
      await expect.poll(() => tsxApp.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => tsxApp.summary()?.summaryLine ?? null, { timeout: 10_000 })
        .toBe(BLINK_TEXT.editedPageDidNotUpdate('src/Widget.tsx'));
    });

    it('does not trigger the missed-update line for an edited component on an unvisited lazy route or README.md', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'b5-lazy-readme-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Lazy App</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/LazyPage.jsx': "export default function LazyPage() { return <section id=\"lazy-sec\">Lazy route</section>; }\n",
          'src/Home.jsx': "export function Home() { return <button id=\"home-btn\" type=\"button\">Home</button>; }\n",
          'src/App.jsx': [
            "import { Suspense, lazy } from 'react';",
            "import { Home } from './Home.jsx';",
            "const LazyPage = lazy(() => import('./LazyPage.jsx'));",
            'export default function App() {',
            "  const isLazy = window.location.pathname === '/lazy';",
            '  return <main><Home />{isLazy ? <Suspense fallback={null}><LazyPage /></Suspense> : null}</main>;',
            '}',
            ''
          ].join('\n'),
          'README.md': '# Lazy App\n'
        }
      });

      // 1. Edit LazyPage.jsx while /lazy was never visited
      app.before('src/LazyPage.jsx', 'lazy_1');
      app.save('src/LazyPage.jsx', 'Lazy route', 'Updated lazy route');
      app.after('src/LazyPage.jsx', 'lazy_1');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(1);
      expect(app.summary()!.summaryLine ?? '').not.toContain("didn't update");

      // 2. Edit README.md
      app.before('README.md', 'readme_1');
      app.save('README.md', '# Lazy App', '# Lazy App Updated');
      app.after('README.md', 'readme_1');
      app.stop();
      await expect.poll(() => app.compares.length, { timeout: 15_000 }).toBe(2);
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBe(2);
      expect(app.summary()!.summaryLine ?? '').not.toContain("didn't update");
    });

    it('handles a new turn and a route change while the missed-update line is showing', async () => {
      // 1. A new turn while the missed-update line shows clears unupdatedTurnThrough + hotReloadDeadline and compares from turn start
      const app1 = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      app1.before('src/components/Button.css', 'nt_1');
      app1.after('src/components/Button.css', 'nt_1');
      app1.stop();
      const missedLine = BLINK_TEXT.editedPageDidNotUpdate('src/components/Button.css');
      await expect.poll(() => app1.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app1.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(missedLine);

      app1.before('src/components/BadgeFlex.jsx', 'nt_2');
      app1.save('src/components/Button.css', 'padding: 8px 12px;', 'padding: 14px 20px;');
      app1.save('src/components/BadgeFlex.jsx', '>Go<', '>Turn 2<');
      await expect.poll(() => styleOf(app1.page, '#layout-btn-1', 'padding-top')).toBe('14px');
      await expect.poll(() => textOf(app1.page, '#badge-btn')).toBe('Turn 2');
      app1.after('src/components/BadgeFlex.jsx', 'nt_2');
      app1.stop();

      await expect.poll(() => app1.compares.length, { timeout: 15_000 }).toBe(2);
      await expect.poll(() => app1.summary()?.status ?? null, { timeout: 10_000 }).toBe('clean');
      expect(app1.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(app1.summary()!.counts.askedFor).toBeGreaterThan(0);

      // 2. A route change while the missed-update line shows resets state quietly for the new route
      const app2 = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      app2.before('src/components/Button.css', 'rc_1');
      app2.after('src/components/Button.css', 'rc_1');
      app2.stop();
      await expect.poll(() => app2.compares.length, { timeout: 15_000 }).toBe(1);
      await expect.poll(() => app2.summary()?.summaryLine ?? null, { timeout: 10_000 }).toBe(missedLine);

      const panel = await app2.openChangesTab();
      expect(await panel.locator('[data-part="changes-summary"]').innerText()).toBe(missedLine);

      await app2.page.evaluate(() => {
        window.history.pushState({}, '', '/other');
      });
      await expect.poll(() => panel.locator('[data-part="changes-summary"]').innerText(), { timeout: 10_000 })
        .toBe(BLINK_TEXT.noVisibleChange);
      await expect.poll(() => pillText(app2.page), { timeout: 10_000 }).not.toContain('Changes not checked');
    });
  });

  describe('14. Shared file changes list (B6)', () => {
    it('keeps shared-file top line, lists page changes unsorted under What changed on this page (N), sets blink.json reason, and supports Blink before/after', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      const beforeBg = await styleOf(app.page, '#layout-btn-1', 'background-color');

      await runAgentTurn(app, [{
        file: 'src/tokens.css',
        apply: async () => {
          app.save('src/tokens.css', '--accent: #24577a;', '--accent: #9a3412;');
          await expect.poll(() => styleOf(app.page, '#layout-btn-1', 'background-color')).toBe('rgb(154, 52, 18)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).toBe(BLINK_TEXT.sharedFileEdited('src/tokens.css'));
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThan(0);
      expect(summary.findings.length).toBeGreaterThan(0);
      expect(summary.findings.every(f => f.bucket === 'not-checked' && f.reason === BLINK_TEXT.sharedFileEdited('src/tokens.css'))).toBe(true);

      const panel = await app.openChangesTab();
      await expect.poll(() => panel.locator('[data-part="changes-summary"]').innerText()).toBe(
        BLINK_TEXT.sharedFileEdited('src/tokens.css')
      );
      const sharedSection = panel.locator('[data-part="changes-section-shared-changes"]');
      await sharedSection.waitFor();
      const rows = sharedSection.locator('[data-part="changes-row"]');
      const rowCount = await rows.count();
      expect(rowCount).toBe(summary.counts.notChecked);
      expect(await sharedSection.locator('.os-changes-heading').innerText()).toBe(
        BLINK_TEXT.headingSharedChanges(rowCount)
      );

      // No Asked for or Side effects sections
      expect(await panel.locator('[data-part="changes-section-asked-for"]').count()).toBe(0);
      expect(await panel.locator('[data-part="changes-section-side-effects"]').count()).toBe(0);

      // Every row has Show on page and Blink before/after; clicking Blink before/after restores pre-edit style
      expect(summary.findings[0]?.selector).toBeTruthy();
      const targetRow = rows.first();
      expect(await targetRow.locator('[data-action="blink-show-on-page"]').count()).toBe(1);
      const peekBtn = targetRow.locator('[data-action="blink-peek"]');
      expect(await peekBtn.count()).toBe(1);

      await peekBtn.click();
      await expect.poll(() => peekBtn.innerText()).toBe('Showing before · After');
      await expect.poll(() => styleOf(app.page, summary.findings[0]!.selector, 'background-color')).toBe(beforeBg);
    });
  });

  describe('15. General untraced stylesheet "not checked" rule (A1)', () => {
    it('flags outline and ::before changes in Card.css as not checked (never clean, never Side effect), while keeping flex and excluded props quiet', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await app.annotate('#card-1', 'Highlight card');

      // 1. Adding excluded properties on Card.css while #card-1 is annotated keeps sideEffects === 0 and notChecked === 0
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  cursor: pointer;\n  pointer-events: auto;\n  user-select: none;\n  touch-action: manipulation;\n  transition: opacity 200ms ease;\n  will-change: transform;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'cursor')).toBe('pointer');
        }
      }]);
      const excludedSummary = app.summary()!;
      expect(excludedSummary.counts.notChecked).toBe(0);
      expect(excludedSummary.counts.sideEffects).toBe(0);

      // 2. Adding outline and ::before content to Card.css while #card-1 is annotated flags #card-2 once in not checked
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '  will-change: transform;\n}',
            '  will-change: transform;\n  outline: 2px solid #b91c1c;\n}\n.card-box::before {\n  content: "*";\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-2', 'outline-width')).toBe('2px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBeGreaterThanOrEqual(1);
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.findings.filter(f => f.bucket === 'not-checked' && f.selector === '#card-2')).toHaveLength(1);

      // 3. A flex: 1 -> flex: 2 change in Card.css (chat edit) is not flagged by A1 (notChecked === 0)
      const flexFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'flex-a1-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Flex A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Card.css': '.flex-card { flex: 1; }\n',
        'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <div id={id} className=\"flex-card\">{children}</div>; }\n",
        'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main style={{ display: 'flex' }}><Card id=\"c1\">One</Card><Card id=\"c2\">Two</Card></main>; }\n"
      };
      const flexApp = await openFixtureApp({ browser, bundle, cleanups, files: flexFiles });
      await runAgentTurn(flexApp, [{
        file: 'src/Card.css',
        apply: async () => {
          flexApp.save('src/Card.css', 'flex: 1;', 'flex: 2;');
          await expect.poll(() => styleOf(flexApp.page, '#c1', 'flex-grow')).toBe('2');
        }
      }]);
      expect(flexApp.summary()!.counts.notChecked).toBe(0);
      expect(flexApp.summary()!.counts.sideEffects).toBe(0);
      expect(flexApp.summary()!.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      // 4. Renaming an untraced selector while keeping identical declarations on #c2 stays quiet
      const renameFiles: Record<string, string> = {
        'package.json': JSON.stringify({
          name: 'rename-a1-app',
          type: 'module',
          dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
          devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
        }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Rename A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
        'src/Card.css': '.card-a, .card-box { outline: 2px solid #b91c1c; }\n',
        'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <div id={id} className=\"card-box\">{children}</div>; }\n",
        'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main><Card id=\"c1\">One</Card><Card id=\"c2\">Two</Card></main>; }\n"
      };
      const renameApp = await openFixtureApp({ browser, bundle, cleanups, files: renameFiles });
      await runAgentTurn(renameApp, [{
        file: 'src/Card.css',
        apply: async () => {
          renameApp.save('src/Card.css', '.card-a, .card-box', '.card-b, .card-box');
          await expect.poll(async () => renameApp.page.evaluate(() => {
            for (const s of Array.from(document.querySelectorAll('style'))) {
              if (s.textContent?.includes('.card-b')) return true;
            }
            return false;
          })).toBe(true);
        }
      }]);
      const renameSummary = renameApp.summary()!;
      expect(renameSummary.counts.notChecked).toBe(0);
      expect(renameSummary.counts.sideEffects).toBe(0);
    });

    it('flags a filter: initial override on a child Button as not checked (never clean) while background: red -> background-color: blue stays quiet', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'initial-override-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Initial Override A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Button.css': '.btn { filter: blur(2px); padding: 6px 10px; }\n',
          'src/Button.jsx': "import './Button.css';\nexport function Button({ id }) { return <button id={id} type=\"button\" className=\"btn\">Save</button>; }\n",
          'src/Card.css': '.card { padding: 12px; background: red; }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <section id={id} className=\"card\">{children}</section>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nimport { Button } from './Button.jsx';\nexport default function App() { return <main><Card id=\"card\"><Button id=\"btn\" /></Card></main>; }\n"
        }
      });

      // 1. Chat edit changing Card.css background: red -> background-color: blue stays quiet (clean, 0 not checked)
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save('src/Card.css', '.card { padding: 12px; background: red; }', '.card { padding: 12px; background-color: blue; }');
          await expect.poll(() => styleOf(app.page, '#card', 'background-color')).toBe('rgb(0, 0, 255)');
        }
      }]);
      const bgSummary = app.summary()!;
      expect(bgSummary.counts.notChecked).toBe(0);
      expect(bgSummary.counts.sideEffects).toBe(0);
      expect(bgSummary.summaryLine).toBe(BLINK_TEXT.cleanSummary);

      // 2. Chat edit changing Card and adding .card .btn { filter: initial } overrides Button.css filter: blur(2px) -> not checked
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save(
            'src/Card.css',
            '.card { padding: 12px; background-color: blue; }',
            '.card { padding: 24px; background-color: blue; }\n.card .btn { filter: initial; }'
          );
          await expect.poll(() => styleOf(app.page, '#btn', 'filter')).toBe('none');
        }
      }]);
      const overrideSummary = app.summary()!;
      expect(overrideSummary.status).toBe('not-checked');
      expect(overrideSummary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(overrideSummary.counts.sideEffects).toBe(0);
      expect(overrideSummary.counts.notChecked).toBeGreaterThanOrEqual(1);
      expect(overrideSummary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#btn')).toBe(true);
      expect(overrideSummary.findings.some(f => f.bucket === 'moved-along' && f.selector === '#btn')).toBe(false);
    });

    it('flags a ::before change on its own as not checked', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'before-only-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Before Only A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.card-row { position: relative; padding: 12px; }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <div id={id} className=\"card-row\">{children}</div>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main><Card id=\"c1\">One</Card><Card id=\"c2\">Two</Card></main>; }\n"
        }
      });
      await app.annotate('#c1', 'Add corner marker');

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save(
            'src/Card.css',
            '.card-row { position: relative; padding: 12px; }',
            '.card-row { position: relative; padding: 12px; }\n.card-row::before { content: "*"; position: absolute; right: 8px; top: 8px; color: rgb(185, 28, 28); }'
          );
          await expect.poll(() => app.page.evaluate(() => getComputedStyle(document.querySelector('#c2')!, '::before').content)).toBe('"*"');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.movedAlong).toBe(0);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.findings.filter(f => f.bucket === 'not-checked' && f.selector === '#c1')).toHaveLength(1);
      expect(summary.findings.filter(f => f.bucket === 'not-checked' && f.selector === '#c2')).toHaveLength(1);
    });

    it('lists an element that both moved along and has an untraced change once, as not checked', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'moved-untraced-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Moved Untraced A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.card-row { padding: 12px; }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <div id={id} className=\"card-row\">{children}</div>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main style={{ height: '320px' }}><Card id=\"c1\">One</Card><Card id=\"c2\">Two</Card></main>; }\n"
        }
      });
      await app.annotate('#c1', 'Make first row taller');
      const topBefore = await app.page.evaluate(() => document.getElementById('c2')!.getBoundingClientRect().top);

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save(
            'src/Card.css',
            '.card-row { padding: 12px; }',
            '.card-row { padding: 12px; }\n#c1 { padding-bottom: 48px; }\n#c2 { outline: 2px solid #b91c1c; }'
          );
          await expect.poll(() => styleOf(app.page, '#c2', 'outline-width')).toBe('2px');
          await expect.poll(() => app.page.evaluate(() => document.getElementById('c2')!.getBoundingClientRect().top)).toBeGreaterThan(topBefore + 20);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.movedAlong).toBe(0);
      expect(summary.counts.notChecked).toBe(1);
      expect(summary.findings.filter(f => f.selector === '#c2')).toHaveLength(1);
      expect(summary.findings.filter(f => f.bucket === 'not-checked' && f.selector === '#c2')).toHaveLength(1);
      expect(summary.findings.filter(f => f.bucket === 'moved-along' && f.selector === '#c2')).toHaveLength(0);
    });

    it('flags a ::-webkit-scrollbar-thumb change on an un-annotated card as not checked', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'scrollbar-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Scrollbar A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.card-scroll { height: 60px; overflow: auto; padding: 12px; }\n.card-scroll::-webkit-scrollbar { width: 10px; }\n.card-scroll::-webkit-scrollbar-thumb { background-color: rgb(148, 163, 184); }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, children }) { return <div id={id} className=\"card-scroll\"><div style={{ height: '240px', pointerEvents: 'none' }}>{children}</div></div>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main><Card id=\"c1\">One</Card><Card id=\"c2\">Two</Card></main>; }\n"
        }
      });
      await app.annotate('#c1', 'Tweak scrollbar');

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save(
            'src/Card.css',
            '.card-scroll::-webkit-scrollbar-thumb { background-color: rgb(148, 163, 184); }',
            '.card-scroll::-webkit-scrollbar-thumb { background-color: rgb(185, 28, 28); }'
          );
          await expect.poll(() => app.page.evaluate(() => {
            for (const s of Array.from(document.styleSheets)) {
              try {
                for (const r of Array.from(s.cssRules)) {
                  if (r.cssText.includes('scrollbar-thumb') && r.cssText.includes('185')) return true;
                }
              } catch { /* ignore */ }
            }
            return false;
          })).toBe(true);
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#c1')).toBe(true);
      expect(summary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#c2')).toBe(true);
    });

    it('flags a ::marker color change on a div with display: list-item as not checked (and ignores block divs)', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'marker-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Marker A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.item-box { display: list-item; list-style: decimal inside; padding: 8px; }\n.plain-box { padding: 8px; }\n::marker { color: rgb(71, 85, 105); }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, cls, children }) { return <div id={id} className={cls}>{children}</div>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nexport default function App() { return <main><Card id=\"c1\" cls=\"item-box\">One</Card><Card id=\"c2\" cls=\"item-box\">Two</Card><Card id=\"plain\" cls=\"plain-box\">Plain</Card></main>; }\n"
        }
      });
      await app.annotate('#c1', 'Style marker');

      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save(
            'src/Card.css',
            '::marker { color: rgb(71, 85, 105); }',
            '::marker { color: rgb(185, 28, 28); }'
          );
          await expect.poll(() => app.page.evaluate(() => getComputedStyle(document.getElementById('c2')!, '::marker').color)).toBe('rgb(185, 28, 28)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#c1')).toBe(true);
      expect(summary.findings.some(f => f.bucket === 'not-checked' && f.selector === '#c2')).toBe(true);
      expect(summary.findings.some(f => f.selector === '#plain')).toBe(false);
    });

    it('uses approved per-file untraced wording in Changes UI and blink.json for singular, plural, and two stylesheets', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'wording-a1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Wording A1</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/Card.css': '.card-one { outline: none; padding: 12px; }\n.card-two { outline: none; padding: 12px; }\n',
          'src/Badge.css': '.badge-one { outline: none; padding: 6px; }\n',
          'src/Card.jsx': "import './Card.css';\nexport function Card({ id, cls, children }) { return <div id={id} className={cls}>{children}</div>; }\n",
          'src/Badge.jsx': "import './Badge.css';\nexport function Badge({ id, children }) { return <div id={id} className=\"badge-one\">{children}</div>; }\n",
          'src/App.jsx': "import { Card } from './Card.jsx';\nimport { Badge } from './Badge.jsx';\nexport default function App() { return <main><Card id=\"c1\" cls=\"card-one\">One</Card><Card id=\"c2\" cls=\"card-one\">Two</Card><Card id=\"c3\" cls=\"card-two\">Three</Card><Badge id=\"b1\">New</Badge><Badge id=\"b2\">Sale</Badge></main>; }\n"
        }
      });
      await app.annotate('#c1', 'Adjust outline');
      await app.annotate('#b1', 'Adjust badge');

      // 1. Singular: 1 un-annotated element (.card-two) changed in src/Card.css
      await runAgentTurn(app, [{
        file: 'src/Card.css',
        apply: async () => {
          app.save('src/Card.css', '.card-two { outline: none; padding: 12px; }', '.card-two { outline: 2px solid rgb(185, 28, 28); padding: 12px; }');
          await expect.poll(() => styleOf(app.page, '#c3', 'outline-width')).toBe('2px');
        }
      }]);

      const singularSummary = app.summary()!;
      expect(singularSummary.counts.notChecked).toBe(1);
      expect(singularSummary.findings.find(f => f.selector === '#c3')?.reason).toBe(
        "Luci can't check this style change from src/Card.css yet."
      );
      await clickBlink(app.page);
      const panel = app.page.locator('[data-part="changes-panel"]');
      await panel.waitFor();
      expect(await panel.locator('.os-changes-heading').allInnerTexts()).toEqual([
        "1 change not checked. Luci can't check this style change from src/Card.css yet."
      ]);
      expect(await panel.innerText()).not.toContain("couldn't tell which file");

      // 2. Plural + two files: 2 items in src/Card.css (#c2 + #c3) and 1 item in src/Badge.css (#b2)
      await runAgentTurn(app, [
        {
          file: 'src/Card.css',
          apply: async () => {
            app.save(
              'src/Card.css',
              '.card-one { outline: none; padding: 12px; }\n.card-two { outline: 2px solid rgb(185, 28, 28); padding: 12px; }',
              '.card-one { outline: 2px dashed rgb(37, 99, 235); padding: 12px; }\n.card-two { outline: 4px solid rgb(185, 28, 28); padding: 12px; }'
            );
            await expect.poll(() => styleOf(app.page, '#c2', 'outline-width')).toBe('2px');
            await expect.poll(() => styleOf(app.page, '#c3', 'outline-width')).toBe('4px');
          }
        },
        {
          file: 'src/Badge.css',
          apply: async () => {
            app.save(
              'src/Badge.css',
              '.badge-one { outline: none; padding: 6px; }',
              '.badge-one { outline: 2px solid rgb(22, 163, 74); padding: 6px; }'
            );
            await expect.poll(() => styleOf(app.page, '#b2', 'outline-width')).toBe('2px');
          }
        }
      ]);

      const pluralSummary = app.summary()!;
      expect(pluralSummary.counts.askedFor).toBe(0);
      expect(pluralSummary.counts.notChecked).toBe(5);
      expect(pluralSummary.findings.find(f => f.selector === '#c1')?.reason).toBe(
        "Luci can't check this style change from src/Card.css yet."
      );
      expect(pluralSummary.findings.find(f => f.selector === '#c2')?.reason).toBe(
        "Luci can't check this style change from src/Card.css yet."
      );
      expect(pluralSummary.findings.find(f => f.selector === '#c3')?.reason).toBe(
        "Luci can't check this style change from src/Card.css yet."
      );
      expect(pluralSummary.findings.find(f => f.selector === '#b1')?.reason).toBe(
        "Luci can't check this style change from src/Badge.css yet."
      );
      expect(pluralSummary.findings.find(f => f.selector === '#b2')?.reason).toBe(
        "Luci can't check this style change from src/Badge.css yet."
      );
      await expect.poll(() => panel.locator('.os-changes-heading').allInnerTexts()).toEqual([
        "3 changes not checked. Luci can't check these style changes from src/Card.css yet.",
        "2 changes not checked. Luci can't check these style changes from src/Badge.css yet."
      ]);
      expect(await panel.innerText()).not.toContain("couldn't tell which file");
    });
  });

  describe('16. Hand re-test fixes (9 Dec)', () => {
    it('re-test B-6: reports No visible change on this page. for README.md, other-route TailwindPage.tsx, and no-op index.css rebuilds', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-b6-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test B-6</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'README.md': '# Re-test B-6\n',
          'src/index.css': '.tw-only-banner { padding: 8px; }\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/pages/TailwindPage.tsx': [
            "import '../index.css';",
            'export function TailwindPage() {',
            '  return <section id="tw-page" className="tw-only-banner">Tailwind route</section>;',
            '}',
            ''
          ].join('\n'),
          'src/components/Home.tsx': [
            'export function Home() {',
            '  return <main id="home-main"><h1>Home</h1><button id="home-btn" type="button">Action</button></main>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Home } from './components/Home.tsx';",
            "import { TailwindPage } from './pages/TailwindPage.tsx';",
            'export default function App() {',
            "  return window.location.pathname === '/tailwind' ? <TailwindPage /> : <Home />;",
            '}',
            ''
          ].join('\n')
        }
      });

      // 1. README.md edit (unused on this page, nothing visible changes)
      await runAgentTurn(app, [{
        file: 'README.md',
        apply: async () => {
          app.save('README.md', '# Re-test B-6', '# Re-test B-6 updated');
        }
      }]);
      const readmeSummary = app.summary()!;
      expect(readmeSummary.status).toBe('no-change');
      expect(readmeSummary.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
      expect(readmeSummary.counts.notChecked).toBe(0);

      // 2. Other-route component statically imported by App.tsx (not rendered on /)
      await runAgentTurn(app, [{
        file: 'src/pages/TailwindPage.tsx',
        apply: async () => {
          app.save('src/pages/TailwindPage.tsx', 'Tailwind route', 'Tailwind route updated');
        }
      }]);
      const routeSummary = app.summary()!;
      expect(routeSummary.status).toBe('no-change');
      expect(routeSummary.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
      expect(routeSummary.counts.notChecked).toBe(0);

      // 3. No-op shared stylesheet rebuild (adds utility/rule matching nothing on /)
      await runAgentTurn(app, [{
        file: 'src/index.css',
        apply: async () => {
          app.save('src/index.css', '.tw-only-banner { padding: 8px; }', '.tw-only-banner { padding: 16px; }\n.tw-only-badge { color: rgb(185, 28, 28); }');
          await expect.poll(() => app.page.evaluate(() => {
            for (const s of Array.from(document.querySelectorAll('style'))) {
              if (s.textContent?.includes('.tw-only-badge')) return true;
            }
            return false;
          })).toBe(true);
        }
      }]);
      const cssSummary = app.summary()!;
      expect(cssSummary.status).toBe('no-change');
      expect(cssSummary.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
      expect(cssSummary.counts.notChecked).toBe(0);
    });

    it('re-test B-6: an @import-ed CSS partial with a visible change still shows the shared-file line', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-b6-import-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test B-6 Import</title></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/partial.css': '.imported-card { background-color: rgb(255, 255, 255); padding: 12px; }\n',
          'src/App.css': "@import './partial.css';\nmain { padding: 16px; }\n",
          'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.jsx';\ncreateRoot(document.getElementById('root')).render(<App />);\n",
          'src/App.jsx': [
            "import './App.css';",
            'export default function App() {',
            '  return <main><article id="imported-card" className="imported-card">Card</article></main>;',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [{
        file: 'src/partial.css',
        apply: async () => {
          app.save('src/partial.css', 'rgb(255, 255, 255)', 'rgb(219, 234, 254)');
          await expect.poll(() => styleOf(app.page, '#imported-card', 'background-color')).toBe('rgb(219, 234, 254)');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).toBe(BLINK_TEXT.sharedFileEdited('src/partial.css'));
      expect(summary.counts.notChecked).toBeGreaterThan(0);
    });

    it('re-test B-7: flags Card.css ::before content edit with no note as not checked (never clean)', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}\n.card-box::before {\n  content: "★";\n  display: block;\n}'
          );
          await expect.poll(() => app.page.evaluate(() => getComputedStyle(document.querySelector('#card-1')!, '::before').content)).toBe('"★"');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(2);

      const panel = await app.openChangesTab();
      const headings = await panel.locator('.os-changes-heading').allInnerTexts();
      expect(headings).toContain("2 changes not checked. Luci can't check these style changes from src/components/Card.css yet.");
    });

    it('re-test B-7: a font shorthand on Card.css .card-box in a chat edit keeps the clean line', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  font: 600 18px serif;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'font-size')).toBe('18px');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.sideEffects).toBe(0);

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  font: 600 18px serif;\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  font: 600 18px serif;\n  animation: none;\n}'
          );
          await expect.poll(() => app.page.evaluate(() => {
            for (const s of Array.from(document.querySelectorAll('style'))) {
              if (s.textContent?.includes('animation: none')) return true;
            }
            return false;
          })).toBe(true);
        }
      }]);

      const summary2 = app.summary()!;
      expect(summary2.status).toBe('no-change');
      expect(summary2.summaryLine).toBe(BLINK_TEXT.noVisibleEdit);
      expect(summary2.counts.notChecked).toBe(0);
      expect(summary2.counts.sideEffects).toBe(0);
    });

    it('re-test B-7: a grid shorthand on Card.css .card-box in a chat edit keeps the clean line', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  grid: auto / 1fr;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'grid-template-rows')).toBe('auto');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.sideEffects).toBe(0);

      // A real grid-auto-flow change through the same shorthand is still not checked (D-1).
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', '  grid: auto / 1fr;', '  grid: auto-flow dense / 1fr;');
          await expect.poll(() => styleOf(app.page, '#card-1', 'grid-auto-flow')).toBe('dense');
        }
      }]);

      const summary2 = app.summary()!;
      expect(summary2.status).toBe('not-checked');
      expect(summary2.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary2.counts.notChecked).toBe(2);
      expect(summary2.counts.sideEffects).toBe(0);
    });

    it('re-test B-7: white-space: nowrap on Card.css .card-box in a chat edit stays not checked', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n  white-space: nowrap;\n}'
          );
          await expect.poll(() => styleOf(app.page, '#card-1', 'text-wrap-mode')).toBe('nowrap');
        }
      }]);

      // text-wrap-mode: nowrap is a real change Luci doesn't trace, so D-1 puts both Cards under not checked.
      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.notChecked).toBe(2);
      expect(summary.counts.sideEffects).toBe(0);

      const panel = await app.openChangesTab();
      const headings = await panel.locator('.os-changes-heading').allInnerTexts();
      expect(headings).toContain("2 changes not checked. Luci can't check these style changes from src/components/Card.css yet.");
    });

    it('re-test B-9: filter on .accent-button in a chat edit follows the D-1 rule', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-b9-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test B-9</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Button.css': '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); }\n',
          'src/components/Button.tsx': [
            "import './Button.css';",
            'export function Button({ id, label }: { id: string; label: string }) {',
            '  return <button id={id} type="button" className="accent-button">{label}</button>;',
            '}',
            ''
          ].join('\n'),
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title }: { id: string; title: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3></article>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Button } from './components/Button.tsx';",
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <div className="buttons">',
            '        <Button id="btn-1" label="One" />',
            '        <Button id="btn-2" label="Two" />',
            '        <Button id="btn-3" label="Three" />',
            '        <Button id="btn-4" label="Four" />',
            '        <Button id="btn-5" label="Five" />',
            '        <Button id="btn-6" label="Six" />',
            '        <Button id="btn-7" label="Seven" />',
            '      </div>',
            '      <Card id="card-1" title="Clay" />',
            '      <Card id="card-2" title="Print" />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [
        {
          file: 'src/components/Button.css',
          apply: async () => {
            app.save(
              'src/components/Button.css',
              '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); }',
              '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); filter: brightness(1.2); }'
            );
            await expect.poll(() => styleOf(app.page, '#btn-1', 'filter')).toBe('brightness(1.2)');
          }
        },
        {
          file: 'src/components/Card.css',
          apply: async () => {
            app.save(
              'src/components/Card.css',
              '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }',
              '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n.studio-card .accent-button { filter: initial; }'
            );
            await expect.poll(() => app.page.evaluate(() => {
              for (const s of Array.from(document.querySelectorAll('style'))) {
                if (s.textContent?.includes('.studio-card .accent-button')) return true;
              }
              return false;
            })).toBe(true);
          }
        }
      ]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.notChecked).toBe(7);
      const notCheckedSelectors = summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector);
      expect(notCheckedSelectors).toEqual(['#btn-1', '#btn-2', '#btn-3', '#btn-4', '#btn-5', '#btn-6', '#btn-7']);
      expect(summary.findings.every(f => f.reason === "Luci can't check this style change from src/components/Button.css yet.")).toBe(true);

      const panel = await app.openChangesTab();
      expect(await panel.locator('.os-changes-heading').allInnerTexts()).toEqual([
        "7 changes not checked. Luci can't check these style changes from src/components/Button.css yet."
      ]);
    });

    it('re-test R-1: groups Card inner elements under Asked for while keeping separate edited nested Button components', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r1-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-1</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Button.css': '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); border: 0; }\n',
          'src/components/Button.tsx': [
            "import './Button.css';",
            'export function Button({ id, label }: { id: string; label: string }) {',
            '  return <button id={id} type="button" className="accent-button"><span>{label}</span></button>;',
            '}',
            ''
          ].join('\n'),
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); margin-bottom: 12px; }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            "import { Button } from './Button.tsx';",
            'export function Card({ id, title, desc }: { id: string; title: string; desc: string }) {',
            '  return (',
            '    <article id={id} className="studio-card">',
            '      <div className="studio-card-body">',
            '        <h3>{title}</h3>',
            '        <p>{desc}</p>',
            '        <Button id={`${id}-btn`} label={`Book ${title}`} />',
            '      </div>',
            '    </article>',
            '  );',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <Card id="card-1" title="Clay" desc="Open wheel bench" />',
            '      <Card id="card-2" title="Print" desc="Screenprint press" />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [
        {
          file: 'src/components/Card.css',
          apply: async () => {
            app.save('src/components/Card.css', 'padding: 12px;', 'padding: 24px;');
            await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('24px');
          }
        },
        {
          file: 'src/components/Button.css',
          apply: async () => {
            app.save('src/components/Button.css', 'padding: 8px 14px;', 'padding: 12px 20px;');
            await expect.poll(() => styleOf(app.page, '#card-1-btn', 'padding-top')).toBe('12px');
          }
        }
      ]);

      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      // 2 Cards + 2 separately edited nested Buttons = 4 top-level Asked for rows (inner div/h3/p/span folded)
      expect(summary.counts.askedFor).toBe(4);
      const cardFindings = summary.findings.filter(f => f.bucket === 'asked-for' && (f.selector === '#card-1' || f.selector === '#card-2'));
      const btnFindings = summary.findings.filter(f => f.bucket === 'asked-for' && (f.selector === '#card-1-btn' || f.selector === '#card-2-btn'));
      expect(cardFindings).toHaveLength(2);
      expect(btnFindings).toHaveLength(2);
      expect(cardFindings.every(f => f.insideCount === 3)).toBe(true);
      expect(btnFindings.every(f => f.insideCount === 1)).toBe(true);

      const panel = await app.openChangesTab();
      const descLines = await panel.locator('[data-part="changes-section-asked-for"] [data-part="changes-descendants"]').allInnerTexts();
      expect(descLines).toContain('3 elements inside changed too.');
      expect(descLines).toContain('1 element inside changed too.');
    });

    it("re-test R-1b: sub-components defined in the component's own file fold into its Asked for row", async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r1b-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-1b</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n.card-title { font-size: 16px; margin: 0; }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'function CardTitle({ children }: { children: string }) {',
            '  return <h3 className="card-title">{children}</h3>;',
            '}',
            'function CardBody({ children }: { children: string }) {',
            '  return <p className="card-body">{children}</p>;',
            '}',
            'export function Card({ id, title, desc }: { id: string; title: string; desc: string }) {',
            '  return (',
            '    <article id={id} className="studio-card">',
            '      <CardTitle>{title}</CardTitle>',
            '      <CardBody>{desc}</CardBody>',
            '    </article>',
            '  );',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <Card id="card-1" title="Clay" desc="Open wheel bench" />',
            '      <Card id="card-2" title="Print" desc="Screenprint press" />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', 'padding: 12px;', 'padding: 24px;');
          app.save('src/components/Card.css', 'font-size: 16px;', 'font-size: 20px;');
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('24px');
          await expect.poll(() => styleOf(app.page, '#card-1 .card-title', 'font-size')).toBe('20px');
        }
      }]);

      // CardTitle and CardBody live in Card.tsx, so they are inner parts of each Card, not separate components.
      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(2);
      const asked = summary.findings.filter(f => f.bucket === 'asked-for');
      expect(asked.map(f => f.selector).sort()).toEqual(['#card-1', '#card-2']);
      expect(asked.every(f => f.insideCount === 2)).toBe(true);
    });

    it('re-test R-2: blink.json keeps every edited file when Card.css and Button.css are both edited', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r2-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-2</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); margin-bottom: 4px; }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title }: { id: string; title: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3></article>;',
            '}',
            ''
          ].join('\n'),
          'src/components/Button.css': '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); border: 0; }\n',
          'src/components/Button.tsx': [
            "import './Button.css';",
            'export function Button({ id, label }: { id: string; label: string }) {',
            '  return <button id={id} type="button" className="accent-button">{label}</button>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            "import { Button } from './components/Button.tsx';",
            'export default function App() {',
            '  const cards = Array.from({ length: 22 }, (_, i) => i + 1);',
            '  return (',
            '    <main>',
            '      <section className="cards">',
            '        {cards.map(n => <Card key={n} id={`card-${n}`} title={`Bench ${n}`} />)}',
            '      </section>',
            '      <section className="actions">',
            '        <Button id="btn-1" label="Book" />',
            '        <Button id="btn-2" label="Reserve" />',
            '        <Button id="btn-3" label="Schedule" />',
            '      </section>',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [
        {
          file: 'src/components/Card.css',
          apply: async () => {
            app.save('src/components/Card.css', 'border: 1px solid rgb(203, 213, 225);', 'border: 2px solid rgb(203, 213, 225);');
            await expect.poll(() => styleOf(app.page, '#card-1', 'border-top-width')).toBe('2px');
          }
        },
        {
          file: 'src/components/Button.css',
          apply: async () => {
            app.save('src/components/Button.css', 'padding: 8px 14px;', 'padding: 10px 18px;');
            await expect.poll(() => styleOf(app.page, '#btn-1', 'padding-top')).toBe('10px');
          }
        }
      ]);

      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.counts.askedFor).toBe(25);
      expect(summary.findings).toHaveLength(20);
      expect(summary.findings.some(f => f.sourceFile === 'src/components/Card.tsx')).toBe(true);
      expect(summary.findings.some(f => f.sourceFile === 'src/components/Button.tsx')).toBe(true);
      expect(summary.findings.some(f => f.editedFile === 'src/components/Card.css')).toBe(true);
      expect(summary.findings.some(f => f.editedFile === 'src/components/Button.css')).toBe(true);
      expect(summary.files).toEqual([
        { file: 'src/components/Card.css', askedFor: 22, movedAlong: 0, sideEffects: 0, notChecked: 0 },
        { file: 'src/components/Button.css', askedFor: 3, movedAlong: 0, sideEffects: 0, notChecked: 0 }
      ]);
    });

    it('re-test R-3: compare right after a reload waits for a 1.5s aria-hidden skeleton loader instead of flagging resolved text as not checked', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r3-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-3</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title }: { id: string; title: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3></article>;',
            '}',
            ''
          ].join('\n'),
          'src/sections/SkeletonSection.tsx': [
            "import { useEffect, useState } from 'react';",
            'export function SkeletonSection() {',
            '  const [loaded, setLoaded] = useState(false);',
            '  useEffect(() => {',
            '    const t = window.setTimeout(() => setLoaded(true), 1500);',
            '    return () => window.clearTimeout(t);',
            '  }, []);',
            '  return (',
            '    <section id="kiln-section">',
            '      {loaded',
            '        ? <p id="kiln-status">Kiln Room A: open today 08:00 to 21:00</p>',
            '        : <div id="kiln-skeleton" className="skeleton-placeholder" aria-hidden="true" style={{ width: "260px", height: "24px", backgroundColor: "#e2e8f0" }} />}',
            '    </section>',
            '  );',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            "import { SkeletonSection } from './sections/SkeletonSection.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <Card id="card-1" title="Clay & Wheel Bench" />',
            '      <SkeletonSection />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      // Wait for the 1.5s skeleton to resolve and for the rolling baseline to include the resolved text
      await app.page.locator('#kiln-status').waitFor({ timeout: 5_000 });
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#kiln-status') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      const prevCompares = app.compares.length;
      app.before('src/components/Card.css', 'toolu_r3');
      app.save('src/components/Card.css', 'border: 1px solid rgb(203, 213, 225);', 'border: 2px solid rgb(203, 213, 225);');
      await expect.poll(() => styleOf(app.page, '#card-1', 'border-top-width')).toBe('2px');
      app.after('src/components/Card.css', 'toolu_r3');
      app.stop();

      // Reload right as Stop arrives so the compare runs while the 1.5s aria-hidden skeleton is showing
      await app.page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBeGreaterThan(prevCompares);
      await expect.poll(() => app.summary() !== null, { timeout: 10_000 }).toBe(true);

      const summary = app.summary()!;
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.status).toBe('clean');
      expect(findingsText(summary)).not.toContain('Kiln Room A');
    });

    it('re-test R-3: a reload that leaves the skeleton up for good still lists the removed text once the 2000 ms wait ends', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r3-removal-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-3 removal</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/sections/SkeletonSection.tsx': [
            "import { useEffect, useState } from 'react';",
            'export function SkeletonSection() {',
            '  const [loaded, setLoaded] = useState(false);',
            '  useEffect(() => {',
            '    const t = window.setTimeout(() => setLoaded(true), 1500);',
            '    return () => window.clearTimeout(t);',
            '  }, []);',
            '  return (',
            '    <section id="kiln-section">',
            '      {loaded',
            '        ? <p id="kiln-status">Kiln Room A: open today 08:00 to 21:00</p>',
            '        : <div id="kiln-skeleton" className="skeleton-placeholder" aria-hidden="true" style={{ width: "260px", height: "24px", backgroundColor: "#e2e8f0" }} />}',
            '    </section>',
            '  );',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { SkeletonSection } from './sections/SkeletonSection.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <h1 id="page-title">Studio</h1>',
            '      <SkeletonSection />',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await app.page.locator('#kiln-status').waitFor({ timeout: 5_000 });
      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#kiln-status') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      // The edit means the data never loads: after the reload the skeleton stays up, so the text is really gone.
      const prevCompares = app.compares.length;
      app.before('src/sections/SkeletonSection.tsx', 'toolu_r3_removal');
      app.save('src/sections/SkeletonSection.tsx', 'setLoaded(true), 1500)', 'setLoaded(true), 600000)');
      app.after('src/sections/SkeletonSection.tsx', 'toolu_r3_removal');
      app.stop();

      await countSkeletonWaits(app.page);
      await app.page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBeGreaterThan(prevCompares);
      await expect.poll(() => app.summary() !== null, { timeout: 10_000 }).toBe(true);

      expect(await app.page.locator('#kiln-skeleton').count()).toBe(1);
      // R-3b: the skeleton wait runs once per compare, not again after the settle wait timed out.
      expect(await app.page.evaluate(() => (window as unknown as { __luciSkeletonWaits?: number }).__luciSkeletonWaits ?? 0)).toBe(1);
      const summary = app.summary()!;
      expect(summary.status).not.toBe('no-change');
      // The removed text sits inside its section's Asked for row (R-1); the skeleton itself is never listed.
      const section = summary.findings.find(f => f.selector === '#kiln-section');
      expect(section).toMatchObject({ bucket: 'asked-for', insideCount: 1 });
      expect(findingsText(summary)).not.toContain('kiln-skeleton');

      // R-3b: a turn that ends right after another reload waits at most once for the skeleton, not in
      // the settle step and again in the compare.
      const comparesBeforeNextTurn = app.compares.length;
      await app.page.reload({ waitUntil: 'domcontentloaded' });
      await runAgentTurn(app, [{
        file: 'src/App.tsx',
        apply: async () => {
          app.save('src/App.tsx', '<h1 id="page-title">Studio</h1>', '<h1 id="page-title">Studio hours</h1>');
          await expect.poll(() => textOf(app.page, '#page-title')).toBe('Studio hours');
        }
      }]);
      expect(app.compares.length).toBeGreaterThan(comparesBeforeNextTurn);
      expect(await app.page.evaluate(() => (window as unknown as { __luciSkeletonWaits?: number }).__luciSkeletonWaits ?? 0)).toBe(1);
    });

    it('re-test R-3b: a page with a permanent placeholder marker gets its post-reload result without the skeleton wait', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r3b-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-3b</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title }: { id: string; title: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3></article>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <Card id="card-1" title="Clay & Wheel Bench" />',
            '      <form id="search-form">',
            '        <input id="search" className="w-64 border placeholder:text-slate-400" placeholder="Search benches" />',
            '      </form>',
            '      <p id="note" data-placeholder="Add a note" style={{ minHeight: "24px" }}>Bring your own clay.</p>',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await expect.poll(
        () => app.page.evaluate(() => sessionStorage.getItem('luci.blink.rollingBaseline')?.includes('#card-1') ?? false),
        { timeout: 10_000 }
      ).toBe(true);

      const prevCompares = app.compares.length;
      app.before('src/components/Card.css', 'toolu_r3b');
      app.save('src/components/Card.css', 'border: 1px solid rgb(203, 213, 225);', 'border: 2px solid rgb(203, 213, 225);');
      await expect.poll(() => styleOf(app.page, '#card-1', 'border-top-width')).toBe('2px');
      app.after('src/components/Card.css', 'toolu_r3b');
      app.stop();

      // Both markers stay on the page for good and are not aria-hidden, so the snapshot never skips them
      // and the compare has nothing to wait for.
      await countSkeletonWaits(app.page);
      await app.page.reload({ waitUntil: 'domcontentloaded' });
      await expect.poll(() => app.compares.length, { timeout: 20_000 }).toBeGreaterThan(prevCompares);
      await expect.poll(() => app.summary() !== null, { timeout: 10_000 }).toBe(true);

      expect(await app.page.locator('#search').isVisible()).toBe(true);
      expect(await app.page.locator('#note').isVisible()).toBe(true);
      expect(await app.page.evaluate(() => (window as unknown as { __luciSkeletonWaits?: number }).__luciSkeletonWaits ?? 0)).toBe(0);
      const summary = app.summary()!;
      expect(summary.status).toBe('clean');
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.counts.notChecked).toBe(0);
    });

    it('re-test R-5: groups repeated Buttons and Cards by change with See more/See less, diff note, and per-row locate buttons', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r5-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-5</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Button.css': '.accent-button { padding: 8px 14px; background-color: rgb(37, 99, 235); color: rgb(255, 255, 255); border: 0; margin: 4px; }\n',
          'src/components/Button.tsx': [
            "import './Button.css';",
            'export function Button({ id, label }: { id: string; label: string }) {',
            '  return <button id={id} type="button" className="accent-button">{label}</button>;',
            '}',
            ''
          ].join('\n'),
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); margin-bottom: 16px; }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title, desc }: { id: string; title: string; desc: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3><p>{desc}</p></article>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Button } from './components/Button.tsx';",
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <div>',
            '      <header>',
            '        <Button id="btn-1" label="Book a bench" />',
            '        <Button id="btn-2" label="Open hours" />',
            '      </header>',
            '      <main>',
            '        <section aria-label="Actions">',
            '          <Button id="btn-3" label="Save" />',
            '          <Button id="btn-4" label="Reserve" />',
            '          <Button id="btn-5" label="Schedule" />',
            '          <Button id="btn-6" label="Invite" />',
            '          <Button id="btn-7" label="Share" />',
            '        </section>',
            '        <section aria-label="Studio Plans" style={{ marginTop: "640px" }}>',
            '          <Card id="card-1" title="Clay & Wheel Bench" desc="Wheel access" />',
            '          <Card id="card-2" title="Screenprint Press" desc="Print studio" />',
            '          <Card id="card-3" title="Kiln Room" desc="Firing slots" />',
            '          <Card id="card-4" title="Bindery Table" desc="Bookbinding tools" />',
            '        </section>',
            '      </main>',
            '    </div>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [
        {
          file: 'src/components/Button.css',
          apply: async () => {
            app.save('src/components/Button.css', 'padding: 8px 14px;', 'padding: 10px 18px;');
            await expect.poll(() => styleOf(app.page, '#btn-1', 'padding-top')).toBe('10px');
          }
        },
        {
          file: 'src/components/Card.css',
          apply: async () => {
            app.save(
              'src/components/Card.css',
              '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); margin-bottom: 16px; }',
              '.studio-card { padding: 12px; border: 2px solid rgb(203, 213, 225); margin-bottom: 16px; }\n#card-4 { padding: 24px; }'
            );
            await expect.poll(() => styleOf(app.page, '#card-1', 'border-top-width')).toBe('2px');
            await expect.poll(() => styleOf(app.page, '#card-4', 'padding-top')).toBe('24px');
          }
        }
      ]);

      const panel = await app.openChangesTab();
      const askedSection = panel.locator('[data-part="changes-section-asked-for"]');
      await askedSection.waitFor();

      // 1 Button group (count 7) + 2 Card groups (counts 3 and 1) = 3 group cards total
      expect(await askedSection.locator('[data-part="changes-row"]').count()).toBe(3);

      const btnGroup = askedSection.locator('[data-part="changes-row"][data-group-component="Button"]');
      expect(await btnGroup.count()).toBe(1);
      expect((await btnGroup.locator('[data-part="changes-group-count"]').textContent())?.trim()).toBe('7');
      expect((await btnGroup.locator('[data-part="changes-group-change"]').textContent())?.trim()).toBe('padding 8px 14px → 10px 18px');
      expect(await btnGroup.locator('[data-part="changes-group-item"]').count()).toBe(3);
      expect((await btnGroup.locator('[data-part="changes-group-item"]').first().locator('.os-group-item-label').textContent())?.trim()).toBe('"Book a bench" · Header');
      expect((await btnGroup.locator('[data-action="blink-show-on-page"]').textContent())?.trim()).toBe('Show all on page');
      expect((await btnGroup.locator('[data-action="blink-peek"]').textContent())?.trim()).toBe('Blink before/after');

      const toggleBtn = btnGroup.locator('[data-action="blink-group-toggle"]');
      expect((await toggleBtn.textContent())?.trim()).toBe('See more (4)');
      await toggleBtn.click();
      expect(await btnGroup.locator('[data-part="changes-group-item"]').count()).toBe(7);
      expect((await toggleBtn.textContent())?.trim()).toBe('See less');

      // Two Card groups: 3 and 1, with the 1-Card group showing "Changed differently from the other 3 Cards."
      const cardGroups = askedSection.locator('[data-part="changes-row"][data-group-component="Card"]');
      expect(await cardGroups.count()).toBe(2);
      const cardGroup3 = askedSection.locator('[data-part="changes-row"][data-group-component="Card"][data-group-count="3"]');
      const cardGroup1 = askedSection.locator('[data-part="changes-row"][data-group-component="Card"][data-group-count="1"]');
      expect(await cardGroup3.count()).toBe(1);
      expect(await cardGroup1.count()).toBe(1);
      expect((await cardGroup3.locator('[data-action="blink-show-on-page"]').textContent())?.trim()).toBe('Show all on page');
      expect((await cardGroup1.locator('[data-action="blink-show-on-page"]').textContent())?.trim()).toBe('Show on page');
      expect((await cardGroup1.locator('[data-part="changes-group-diff-note"]').textContent())?.trim()).toBe(
        'Changed differently from the other 3 Cards.'
      );
      expect(await cardGroup3.locator('[data-part="changes-group-diff-note"]').count()).toBe(0);
      // R-1 descendant folding still works inside the Card group
      expect((await cardGroup1.locator('[data-part="changes-descendants"]').textContent())?.trim()).toBe(
        '2 elements inside changed too.'
      );

      // Every locate button (7 Buttons after See more, 3 + 1 Cards) scrolls to and outlines its own element, and only that one
      const elementForText: Record<string, string> = {
        'Book a bench': '#btn-1',
        'Open hours': '#btn-2',
        Save: '#btn-3',
        Reserve: '#btn-4',
        Schedule: '#btn-5',
        Invite: '#btn-6',
        Share: '#btn-7',
        'Clay & Wheel Bench': '#card-1',
        'Screenprint Press': '#card-2',
        'Kiln Room': '#card-3',
        'Bindery Table': '#card-4'
      };
      const rows = askedSection.locator('[data-part="changes-group-item"]');
      expect(await rows.count()).toBe(11);
      const located: string[] = [];
      for (let i = 0; i < 11; i++) {
        const row = rows.nth(i);
        const label = ((await row.locator('.os-group-item-label').textContent()) ?? '').trim();
        const text = /^"(.*)"/.exec(label)?.[1] ?? '';
        const selector = elementForText[text];
        expect(selector, `row ${i}: ${label}`).toBeDefined();
        const locate = row.locator('[data-part="blink-locate"]');
        // Batch 8 S-8 (Lucas): the kit tooltip replaces the native title
        expect(await locate.getAttribute('data-tip')).toBe('Show on page');
        expect(await locate.getAttribute('aria-label')).toBe(`Show ${text} on page`);
        await locate.click();
        await expect.poll(async () => {
          return await app.page.evaluate(sel => {
            const host = document.querySelector('luci-on-spec');
            const hls = Array.from(host?.shadowRoot?.querySelectorAll('[data-part="on-spec-highlight"]') ?? []) as HTMLElement[];
            const el = document.querySelector(sel);
            if (hls.length !== 1 || !el) return false;
            const hr = hls[0]!.getBoundingClientRect();
            const er = el.getBoundingClientRect();
            return er.top >= 0 && er.bottom <= window.innerHeight
              && Math.abs((hr.left + 3) - er.left) < 2
              && Math.abs((hr.top + 3) - er.top) < 2;
          }, selector!);
        }, { timeout: 5_000, message: `locate on row ${i} (${label}) outlines ${selector}` }).toBe(true);
        located.push(selector!);
      }
      expect([...located].sort()).toEqual(Object.values(elementForText).sort());
    });

    it('re-test R-5: an aside element is named Sidebar in Changes rows', async () => {
      const app = await openFixtureApp({
        browser,
        bundle,
        cleanups,
        files: {
          'package.json': JSON.stringify({
            name: 'retest-r5-sidebar-app',
            type: 'module',
            dependencies: { react: '19.3.1', 'react-dom': '19.3.1' },
            devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' }
          }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Re-test R-5 Sidebar</title></head><body><div id="root"></div><script type="module" src="/src/main.tsx"></script></body></html>\n',
          'src/main.tsx': "import { createRoot } from 'react-dom/client';\nimport App from './App.tsx';\ncreateRoot(document.getElementById('root')!).render(<App />);\n",
          'src/components/Card.css': '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }\n',
          'src/components/Card.tsx': [
            "import './Card.css';",
            'export function Card({ id, title }: { id: string; title: string }) {',
            '  return <article id={id} className="studio-card"><h3>{title}</h3></article>;',
            '}',
            ''
          ].join('\n'),
          'src/App.tsx': [
            "import { Card } from './components/Card.tsx';",
            'export default function App() {',
            '  return (',
            '    <main>',
            '      <Card id="card-1" title="Clay & Wheel Bench" />',
            '      <aside id="studio-aside">Kiln schedule</aside>',
            '    </main>',
            '  );',
            '}',
            ''
          ].join('\n')
        }
      });

      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', 'padding: 12px;', 'padding: 24px;');
          await expect.poll(() => styleOf(app.page, '#card-1', 'padding-top')).toBe('24px');
        }
      }]);

      // The Card grew, so the aside below it moved along; it is named "Sidebar", never "Aside".
      // (A clean result with nothing for On spec shows no pill, so this reads the name from blink.json,
      // which holds the same name the Moved along row shows.)
      const summary = app.summary()!;
      const aside = summary.findings.find(f => f.selector === '#studio-aside');
      expect(aside).toMatchObject({ bucket: 'moved-along', name: 'Sidebar' });
      expect(findingsText(summary)).not.toContain('"Aside"');
    });

    it('re-test B-8: a padding rule for the noted Card only, plus an outline on all Cards, never lists the noted Card as used in other places', async () => {
      // Padding and outline in one edit: the noted Card is Asked for (D-5), and its outline sends it to not checked (D-1)
      const app = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-b8-app') });
      await app.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Give this card more room');
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '  gap: 10px;\n}',
            '  gap: 10px;\n  outline: 2px solid red;\n}\n\n.studio-card[data-card-id="featured-clay"] {\n  padding: 28px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '[data-card-id="featured-clay"]', 'padding-top')).toBe('28px');
          await expect.poll(() => styleOf(app.page, '[data-card-id="popular-bindery"]', 'outline-style')).toBe('solid');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      expect(findingsText(summary)).not.toContain('This changed because Card is used in');
      const notCheckedCards = await cardIdsOf(app.page, summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector));
      expect(notCheckedCards.filter(Boolean).sort()).toEqual(['featured-clay', 'featured-print', 'popular-bindery', 'popular-desk']);

      // Padding only: the noted Card is Asked for, never a Side effect
      const app2 = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-b8-padding-app') });
      await app2.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Give this card more room');
      await runAgentTurn(app2, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app2.save('src/components/Card.css', '  gap: 10px;\n}', '  gap: 10px;\n}\n\n.studio-card[data-card-id="featured-clay"] {\n  padding: 28px;\n}');
          await expect.poll(() => styleOf(app2.page, '[data-card-id="featured-clay"]', 'padding-top')).toBe('28px');
        }
      }]);

      const summary2 = app2.summary()!;
      expect(summary2.counts.sideEffects).toBe(0);
      expect(summary2.counts.notChecked).toBe(0);
      expect(findingsText(summary2)).not.toContain('This changed because Card is used in');
      const askedCards = await cardIdsOf(app2.page, summary2.findings.filter(f => f.bucket === 'asked-for').map(f => f.selector));
      expect(askedCards.filter(Boolean)).toEqual(['featured-clay']);
    });

    it('wave 3 C2: a shared Card says in how many places it is used, and says no number once a use cannot be followed', async () => {
      // Card is rendered by FeaturedPlansSection.tsx and PopularPlansSection.tsx, two Cards each: 2 places
      const app = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('wave3-c2-app') });
      const padAll = (from: string, to: string) => runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', `  padding: ${from};\n  background-color`, `  padding: ${to};\n  background-color`);
          await expect.poll(() => styleOf(app.page, '[data-card-id="popular-bindery"]', 'padding-top')).toBe(to);
        }
      }]);
      const sideReasons = () => [...new Set(app.summary()!.findings.filter(f => f.bucket === 'side-effect').map(f => f.reason))];

      await app.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Give this card more room');
      await padAll('16px', '24px');
      expect(app.summary()!.counts.sideEffects).toBe(3);
      expect(sideReasons()).toEqual(['This changed because Card is used in 2 places.']);
      await expect.poll(async () => (await app.openChangesTab()).innerText()).toContain('This changed because Card is used in 2 places.');

      // From here on something loads Card with import(): the number is no longer certain
      const lazy = path.join(app.dir, 'src', 'lazyCard.ts');
      app.write('src/lazyCard.ts', "export const loadCard = () => import('./components/Card.tsx');\n");
      const past = new Date(Date.now() - 60_000);
      fs.utimesSync(lazy, past, past);
      await padAll('24px', '32px');
      expect(app.summary()!.counts.sideEffects).toBe(3);
      expect(sideReasons()).toEqual([BLINK_TEXT.sharedComponentM1('Card')]);
    });

    it('re-test initial: white-space: initial is not checked under a nowrap parent and skipped under a parent that wraps', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: inheritedResetFiles('retest-initial-ws-app') });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); }', '.studio-card { padding: 12px; border: 1px solid rgb(203, 213, 225); white-space: initial; }');
          await expect.poll(() => styleOf(app.page, '#card-nowrap', 'text-wrap-mode')).toBe('wrap');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector)).toEqual(['#card-nowrap']);
      expect(summary.findings.find(f => f.selector === '#card-nowrap')?.reason).toBe(BLINK_TEXT.untracedStyleChangeReason('src/components/Card.css'));
    });

    it('re-test initial: list-style: initial is not checked under list-style-type: square and skipped under a default list', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: inheritedResetFiles('retest-initial-ls-app') });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', '.plan-item { padding: 2px 0; }', '.plan-item { padding: 2px 0; list-style: initial; }');
          await expect.poll(() => styleOf(app.page, '#item-square', 'list-style-type')).toBe('disc');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector)).toEqual(['#item-square']);
      expect(summary.findings.find(f => f.selector === '#item-square')?.reason).toBe(BLINK_TEXT.untracedStyleChangeReason('src/components/Card.css'));
    });

    it('re-test initial: text-wrap: wrap resetting text-wrap-style is not checked under balance and skipped under a parent that does not balance', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups, files: inheritedResetFiles('retest-initial-tw-app') });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save('src/components/Card.css', '.studio-card-note { margin: 0; text-wrap-mode: wrap; }', '.studio-card-note { margin: 0; text-wrap: wrap; }');
          await expect.poll(() => styleOf(app.page, '#note-balanced', 'text-wrap-style')).toBe('auto');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.status).toBe('not-checked');
      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector)).toEqual(['#note-balanced']);
      expect(summary.findings.find(f => f.selector === '#note-balanced')?.reason).toBe(BLINK_TEXT.untracedStyleChangeReason('src/components/Card.css'));
    });

    it('re-test R-6: a noted Card with padding and an outline is listed once under not checked, its inner elements fold into it, and the note counts Card roots only', async () => {
      // Rerun J3: note on the first Card, padding on that Card only, an outline on every Card
      const app = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-r6-app') });
      await app.annotate('[data-card-id="featured-clay"]', 'Give this card more room');
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '  gap: 10px;\n}',
            '  gap: 10px;\n  outline: 2px solid red;\n}\n\n.studio-card[data-card-id="featured-clay"] {\n  padding: 24px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '[data-card-id="featured-clay"]', 'padding-top')).toBe('24px');
          await expect.poll(() => styleOf(app.page, '[data-card-id="popular-bindery"]', 'outline-style')).toBe('solid');
        }
      }]);

      const summary = app.summary()!;
      expect(summary.counts.sideEffects).toBe(0);
      const titles = ['Clay & Wheel Bench', 'Etching Press Bench', 'Drafting Desk Pass', 'Bookbinding Bench'];
      const insideCard = (selectors: readonly string[]) => app.page.evaluate(sels => sels.filter(s => {
        const el = document.querySelector(s);
        return Boolean(el?.closest('.studio-card'));
      }), [...selectors]);
      // Every element in one bucket only; no Card and no inner element of a Card under Asked for or Moved along
      expect(await insideCard(summary.findings.filter(f => f.bucket === 'asked-for').map(f => f.selector))).toEqual([]);
      expect(await insideCard(summary.findings.filter(f => f.bucket === 'moved-along').map(f => f.selector))).toEqual([]);
      // A Moved along row is named after the element that moved, never after a Card title inside it
      expect(summary.findings.filter(f => f.bucket === 'moved-along' && titles.includes(f.name))).toEqual([]);
      const notCheckedCards = await cardIdsOf(app.page, summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector));
      expect(notCheckedCards.filter(Boolean).sort()).toEqual(['featured-clay', 'featured-print', 'popular-bindery', 'popular-desk']);

      const panel = await app.openChangesTab();
      await panel.locator('[data-part="changes-section-untraced-not-checked"]').waitFor();
      expect(await panel.locator('[data-part="changes-section-side-effects"]').count()).toBe(0);
      expect(await panel.locator('[data-part="changes-section-asked-for"] [data-group-component="Card"]').count()).toBe(0);
      const maNames = await panel.locator('[data-part="changes-section-moved-along"] .os-comp-name').allTextContents();
      expect(maNames.map(n => n.trim()).filter(n => titles.includes(n) || n === 'Card')).toEqual([]);

      // Two not-checked Card groups: the noted Card (padding + outline) and the other 3 Cards (outline)
      const cardGroups = panel.locator('[data-part="changes-row"][data-bucket="not-checked"][data-group-component="Card"]');
      expect(await cardGroups.count()).toBe(2);
      const noted = panel.locator('[data-part="changes-row"][data-bucket="not-checked"][data-group-component="Card"][data-group-count="1"]');
      const others = panel.locator('[data-part="changes-row"][data-bucket="not-checked"][data-group-component="Card"][data-group-count="3"]');
      expect(await noted.count()).toBe(1);
      expect(await others.count()).toBe(1);
      expect((await noted.locator('[data-part="changes-group-diff-note"]').textContent())?.trim()).toBe(
        'Changed differently from the other 3 Cards.'
      );
      // Lucas, 10 Dec: the biggest group stays quiet
      expect(await others.locator('[data-part="changes-group-diff-note"]').count()).toBe(0);
      // R-1 folding: the noted Card's inner elements fold into its row
      expect((await noted.locator('[data-part="changes-descendants"]').textContent())?.trim()).toMatch(/^\d+ elements? inside changed too\.$/);
    });

    it('re-test R-6: a Moved along row outside every component is never named after a heading inside a component', async () => {
      // #root is outside every component; the headings inside it belong to FeaturedPlansSection, PopularPlansSection and Card
      const app = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-r6-root-name-app') });
      await app.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Give this card more room');
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '  gap: 10px;\n}',
            '  gap: 10px;\n  outline: 2px solid red;\n}\n\n.studio-card[data-card-id="featured-clay"] {\n  padding: 28px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '[data-card-id="featured-clay"]', 'padding-top')).toBe('28px');
          await expect.poll(() => styleOf(app.page, '[data-card-id="popular-bindery"]', 'outline-style')).toBe('solid');
        }
      }]);

      const summary = app.summary()!;
      const headings = await app.page.evaluate(() =>
        Array.from(document.querySelectorAll('#root h1, #root h2, #root h3')).map(h => (h.textContent ?? '').replace(/\s+/g, ' ').trim())
      );
      expect(headings).toContain('Featured Studio Memberships');
      const rootRow = summary.findings.find(f => f.bucket === 'moved-along' && f.selector === '#root');
      expect(rootRow).toBeDefined();
      expect(summary.findings.filter(f => f.bucket === 'moved-along' && headings.includes(f.name)).map(f => `${f.selector}: ${f.name}`)).toEqual([]);
    });

    it('re-test R-8: a noted heading inside a not-checked Card folds into the Card row instead of its own Asked for row', async () => {
      const turn = (app: Awaited<ReturnType<typeof openFixtureApp>>) => runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '  gap: 10px;\n}',
            '  gap: 10px;\n  outline: 2px solid red;\n}\n\n.studio-card[data-card-id="featured-clay"] {\n  padding: 24px;\n}'
          );
          await expect.poll(() => styleOf(app.page, '[data-card-id="featured-clay"]', 'padding-top')).toBe('24px');
          await expect.poll(() => styleOf(app.page, '[data-card-id="popular-bindery"]', 'outline-style')).toBe('solid');
        }
      }]);
      const notedCardRow = async (app: Awaited<ReturnType<typeof openFixtureApp>>) => {
        const notChecked = app.summary()!.findings.filter(f => f.bucket === 'not-checked');
        const ids = await cardIdsOf(app.page, notChecked.map(f => f.selector));
        return notChecked[ids.indexOf('featured-clay')];
      };

      // Reference: the same edit with the note on the Card itself (rerun J3); every changed inner element folds into it
      const ref = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-r8-ref-app') });
      await ref.annotate('[data-card-id="featured-clay"]', 'Give this card more room');
      await turn(ref);
      const refRow = await notedCardRow(ref);
      expect(refRow).toBeDefined();
      const refInside = refRow!.insideCount;
      expect(refInside).toBeGreaterThan(0);

      // Rerun J1 variant: the note on the "Clay & Wheel Bench" heading
      const app = await openFixtureApp({ browser, bundle, cleanups, files: studioPlansFiles('retest-r8-app') });
      await app.annotate('[data-card-id="featured-clay"] .studio-card-title', 'Give this card more room');
      await turn(app);

      const summary = app.summary()!;
      expect(summary.counts.askedFor).toBe(0);
      expect(summary.counts.sideEffects).toBe(0);
      // The noted heading has no row of its own in any bucket
      const headingRows = await app.page.evaluate(sels => sels.filter(s => {
        const el = document.querySelector(s);
        return Boolean(el?.closest('.studio-card-title'));
      }), summary.findings.map(f => f.selector));
      expect(headingRows).toEqual([]);
      const notCheckedCards = await cardIdsOf(app.page, summary.findings.filter(f => f.bucket === 'not-checked').map(f => f.selector));
      expect(notCheckedCards.filter(Boolean).sort()).toEqual(['featured-clay', 'featured-print', 'popular-bindery', 'popular-desk']);
      // The noted heading is counted in the noted Card's row, like any other inner element
      const row = await notedCardRow(app);
      expect(row).toBeDefined();
      expect(row!.insideCount).toBe(refInside);

      const panel = await app.openChangesTab();
      await panel.locator('[data-part="changes-section-untraced-not-checked"]').waitFor();
      expect(await panel.locator('[data-part="changes-section-asked-for"]').count()).toBe(0);
      expect(await panel.locator('[data-part="changes-section-side-effects"]').count()).toBe(0);
      const noted = panel.locator('[data-part="changes-row"][data-bucket="not-checked"][data-group-component="Card"][data-group-count="1"]');
      expect(await noted.count()).toBe(1);
      expect((await noted.locator('[data-part="changes-descendants"]').textContent())?.trim()).toBe(
        BLINK_TEXT.descendantsChanged(refInside)
      );
    });

    /** Every Changes row and heading as a person sees it in the current theme (fills, icon colour, contrast). */
    const readChangesRows = (page: Page) => page.evaluate(() => {
      const lc = (window as unknown as { __lc: { contrast: (el: Element) => number; fill: (el: Element) => string } }).__lc;
      const panel = document.querySelector('luci-on-spec')!.shadowRoot!.querySelector('[data-part="changes-panel"]')!;
      // The status colours as the design system tokens give them in this theme
      const probe = (token: string) => {
        const p = document.createElement('span');
        p.style.color = `var(--luci-color-${token})`;
        panel.appendChild(p);
        const c = getComputedStyle(p).color;
        p.remove();
        return c;
      };
      const tokens = { warning: probe('warning'), success: probe('success'), info: probe('info'), ink: probe('ink') };
      const rows = Array.from(panel.querySelectorAll('[data-part="changes-row"]')).map(row => {
        const cs = getComputedStyle(row);
        const icon = row.querySelector('.os-changes-row-icon svg') ?? row.querySelector('.os-changes-row-icon')!;
        const title = row.querySelector('.os-comp-name');
        const secondary = Array.from(row.querySelectorAll('.os-sub, .os-group-item-section, .os-group-item-label > span:first-child'))
          .filter(e => (e.textContent ?? '').trim().length > 0)
          .map(e => ({ text: (e.textContent ?? '').trim().slice(0, 50), ratio: lc.contrast(e) }));
        return {
          bucket: row.getAttribute('data-bucket')!,
          name: (title?.textContent ?? '').trim(),
          fill: cs.backgroundColor,
          border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`,
          radius: cs.borderTopLeftRadius,
          iconColor: getComputedStyle(icon).color,
          iconRatio: lc.contrast(icon),
          titleRatio: title ? lc.contrast(title) : 0,
          titleColor: title ? getComputedStyle(title).color : '',
          secondary
        };
      });
      const headings = Array.from(panel.querySelectorAll('.os-changes-heading')).map(h => ({
        text: (h.textContent ?? '').trim(),
        color: getComputedStyle(h).color,
        fill: getComputedStyle(h).backgroundColor,
        before: getComputedStyle(h, '::before').content,
        after: getComputedStyle(h, '::after').content
      }));
      return { tokens, rows, headings };
    });

    /** The mixed turn from the S-1 audit: Side effects, Asked for and Moved along rows in one panel. */
    const openMixedChanges = async () => {
      const a = await openFixtureApp({ browser, bundle, cleanups, withSpecRule: true });
      await a.annotate('#card-1', 'Mark Card');
      await runAgentTurn(a, [
        { file: 'src/components/Card.jsx', apply: async () => { a.save('src/components/Card.jsx', 'className="card-box">', 'className="card-box" data-mixed="yes">'); await expect.poll(() => a.page.locator('#card-2').getAttribute('data-mixed')).toBe('yes'); } },
        { file: 'src/components/BadgeFlex.jsx', apply: async () => { a.save('src/components/BadgeFlex.jsx', '>Go<', '>Proceed<'); await expect.poll(() => textOf(a.page, '#badge-btn')).toBe('Proceed'); } },
        { file: 'src/components/Sidebar.css', apply: async () => { a.save('src/components/Sidebar.css', '.sidebar-box {\n  padding: 10px;\n  background-color: #eef1f4;\n}', '.sidebar-box {\n  padding: 10px;\n  background-color: #eef1f4;\n}\n.layout {\n  --accent: red;\n}'); await expect.poll(() => styleOf(a.page, '#layout-btn-1', 'background-color')).toBe('rgb(255, 0, 0)'); } },
        { file: 'src/components/NormalFlow.jsx', apply: async () => { a.save('src/components/NormalFlow.jsx', 'Studio Schedule', 'Extended Autumn Workshop Studio Schedule Across All Three Community Wings'); await expect.poll(() => textOf(a.page, '#flow-heading')).toContain('Extended Autumn'); } }
      ]);
      const panel = await a.openChangesTab();
      await panel.locator('[data-part="changes-section-side-effects"]').waitFor();
      await a.page.evaluate(CONTRAST_SCRIPT);
      return a;
    };

    it('re-test U-1: Side effects rows match Asked for rows in light and dark, the heading has no accent and only the warning icon marks them', async () => {
      const a = await openMixedChanges();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(a.page, theme);
        const { tokens, rows, headings } = await readChangesRows(a.page);
        const side = rows.filter(r => r.bucket === 'side-effect');
        const asked = rows.filter(r => r.bucket === 'asked-for');
        expect(side.length, `${theme}: Side effects rows`).toBeGreaterThan(0);
        expect(asked.length, `${theme}: Asked for rows`).toBeGreaterThan(0);
        const ref = asked[0]!;
        for (const r of side) {
          const where = `${theme} Side effects row ${r.name}`;
          if (r.fill !== ref.fill) failing.push(`${where}: fill ${r.fill}, Asked for row fill ${ref.fill}`);
          if (r.border !== ref.border) failing.push(`${where}: border ${r.border}, Asked for row border ${ref.border}`);
          if (r.radius !== ref.radius) failing.push(`${where}: radius ${r.radius}, Asked for row radius ${ref.radius}`);
          if (r.iconColor !== tokens.warning) failing.push(`${where}: icon ${r.iconColor}, expected the warning token ${tokens.warning}`);
          if (r.iconRatio < 3) failing.push(`${where}: icon ${r.iconRatio}:1 (needs 3:1)`);
          if (r.titleRatio < 4.5) failing.push(`${where}: title ${r.titleRatio}:1 (needs 4.5:1)`);
          for (const s of r.secondary) if (s.ratio < 4.5) failing.push(`${where}: "${s.text}" ${s.ratio}:1 (needs 4.5:1)`);
        }
        const seHeading = headings.find(h => h.text.startsWith('Side effects'));
        const afHeading = headings.find(h => h.text.startsWith('Asked for'));
        expect(seHeading && afHeading, `${theme}: both headings`).toBeTruthy();
        // No accent: the Side effects heading looks exactly like the Asked for heading
        for (const k of ['color', 'fill', 'before', 'after'] as const) {
          if (seHeading![k] !== afHeading![k]) failing.push(`${theme} Side effects heading ${k}: ${seHeading![k]}, Asked for heading ${afHeading![k]}`);
        }
      }
      expect(failing).toEqual([]);
    });

    /** A Card.css ::before content edit (re-test B-7): a "not checked" row. */
    const openNotCheckedChanges = async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      await runAgentTurn(app, [{
        file: 'src/components/Card.css',
        apply: async () => {
          app.save(
            'src/components/Card.css',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}',
            '.card-box {\n  padding: 12px;\n  background-color: #ffffff;\n  border: 1px solid var(--border);\n}\n.card-box::before {\n  content: "★";\n  display: block;\n}'
          );
          await expect.poll(() => app.page.evaluate(() => getComputedStyle(document.querySelector('#card-1')!, '::before').content)).toBe('"★"');
        }
      }]);
      const panel = await app.openChangesTab();
      await panel.locator('[data-bucket="not-checked"]').first().waitFor();
      await app.page.evaluate(CONTRAST_SCRIPT);
      return app;
    };

    it('re-test U-6: Moved along and not checked info icons and the Asked for icon pass 3:1 in light and dark using tokens', async () => {
      const failing: string[] = [];
      const check = async (page: Page, buckets: string[]) => {
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(page, theme);
          const { tokens, rows } = await readChangesRows(page);
          for (const bucket of buckets) {
            const these = rows.filter(r => r.bucket === bucket);
            expect(these.length, `${theme}: ${bucket} rows`).toBeGreaterThan(0);
            // Batch 7b F-2 (Lucas, 12 Dec): the info icon on Moved along and not checked rows is ink, as the row title
            const token = bucket === 'asked-for' ? tokens.success : tokens.ink;
            for (const r of these) {
              const where = `${theme} ${bucket} row ${r.name}`;
              if (r.iconColor !== token) failing.push(`${where}: icon ${r.iconColor}, expected the ${bucket === 'asked-for' ? 'success' : 'ink'} token ${token}`);
              if (r.iconRatio < 3) failing.push(`${where}: icon ${r.iconRatio}:1 (needs 3:1)`);
              if (r.titleRatio < 4.5) failing.push(`${where}: title ${r.titleRatio}:1 (needs 4.5:1)`);
              for (const s of r.secondary) if (s.ratio < 4.5) failing.push(`${where}: "${s.text}" ${s.ratio}:1 (needs 4.5:1)`);
            }
          }
        }
      };

      // Asked for and Moved along: the mixed turn
      const mixed = await openMixedChanges();
      await check(mixed.page, ['asked-for', 'moved-along']);

      // Not checked: a Card.css ::before content edit (re-test B-7)
      const app = await openNotCheckedChanges();
      await check(app.page, ['not-checked']);

      expect(failing).toEqual([]);
    });

    it('re-test 7b F-2: Moved along and not checked info icons use the row title colour (ink) and pass 3:1; Side effects stays warning and Asked for stays success, light and dark', async () => {
      const failing: string[] = [];
      const check = async (page: Page, buckets: string[]) => {
        for (const theme of ['light', 'dark'] as const) {
          await setOnSpecTheme(page, theme);
          const { tokens, rows } = await readChangesRows(page);
          for (const bucket of buckets) {
            const these = rows.filter(r => r.bucket === bucket);
            expect(these.length, `${theme}: ${bucket} rows`).toBeGreaterThan(0);
            for (const r of these) {
              const where = `${theme} ${bucket} row ${r.name}`;
              if (bucket === 'side-effect') {
                if (r.iconColor !== tokens.warning) failing.push(`${where}: icon ${r.iconColor}, expected the warning token ${tokens.warning}`);
              } else if (bucket === 'asked-for') {
                if (r.iconColor !== tokens.success) failing.push(`${where}: icon ${r.iconColor}, expected the success token ${tokens.success}`);
              } else {
                if (r.iconColor !== r.titleColor) failing.push(`${where}: icon ${r.iconColor}, row title ${r.titleColor}`);
                if (r.iconColor !== tokens.ink) failing.push(`${where}: icon ${r.iconColor}, expected the ink token ${tokens.ink}`);
              }
              if (r.iconRatio < 3) failing.push(`${where}: icon ${r.iconRatio}:1 (needs 3:1)`);
            }
          }
        }
      };

      // Side effects, Asked for and Moved along: the mixed turn
      const mixed = await openMixedChanges();
      await check(mixed.page, ['side-effect', 'asked-for', 'moved-along']);

      // Not checked
      const app = await openNotCheckedChanges();
      await check(app.page, ['not-checked']);

      expect(failing).toEqual([]);
    });

    it('re-test S-6: on the Changes tab the selected tab is the ink chip and the active Blink before/after button is the only ginger fill in the panel, light and dark', async () => {
      const a = await openMixedChanges();
      const panel = a.page.locator('[data-part="on-spec-panel"]');
      await panel.locator('[data-action="blink-peek"]').first().click();
      await panel.locator('[data-action="blink-peek"][aria-pressed="true"]').waitFor();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(a.page, theme);
        await a.page.mouse.move(0, 0);
        const r = await a.page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const panelEl = root.querySelector('[data-part="on-spec-panel"]')!;
          const probe = (prop: 'color' | 'background', token: string) => {
            const el = document.createElement('i');
            el.style.setProperty(prop, `var(--luci-color-${token})`);
            panelEl.appendChild(el);
            const cs = getComputedStyle(el);
            const v = prop === 'color' ? cs.color : cs.backgroundColor;
            el.remove();
            return v;
          };
          const toolActive = probe('background', 'tool-active');
          const sel = root.querySelector('[role="tab"][aria-selected="true"]')!;
          return {
            selTab: sel.getAttribute('data-tab'),
            selFill: getComputedStyle(sel).backgroundColor,
            selText: getComputedStyle(sel).color,
            ink: probe('background', 'ink'),
            surface: probe('color', 'surface'),
            gingerFills: Array.from(panelEl.querySelectorAll('*')).filter(el => getComputedStyle(el).backgroundColor === toolActive)
              .map(el => `${el.getAttribute('data-action') ?? el.getAttribute('data-tab') ?? el.tagName.toLowerCase()}${el.getAttribute('aria-pressed') === 'true' ? ' (pressed)' : ''}`)
          };
        });
        if (r.selTab !== 'changes') failing.push(`${theme}: selected tab ${r.selTab}`);
        if (r.selFill !== r.ink || r.selText !== r.surface) failing.push(`${theme}: selected Changes tab ${r.selFill} / ${r.selText}, expected ink ${r.ink} / surface ${r.surface}`);
        if (r.gingerFills.join(', ') !== 'blink-peek (pressed)') failing.push(`${theme}: ginger fills in the panel: ${r.gingerFills.join(', ') || 'none'} (expected only the active Blink before/after)`);
      }
      expect(failing).toEqual([]);
    });

    it('re-test S-8: Changes locate buttons use the kit tooltip "Show on page", no native title, and the tooltip stays inside the panel, light and dark', async () => {
      const a = await openMixedChanges();
      const failing: string[] = [];
      for (const theme of ['light', 'dark'] as const) {
        await setOnSpecTheme(a.page, theme);
        const r = await a.page.evaluate(() => {
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const panelEl = root.querySelector('[data-part="on-spec-panel"]')!;
          const c = panelEl.getBoundingClientRect();
          const titles = Array.from(panelEl.querySelectorAll('[title]')).map(el => `${el.getAttribute('data-part') ?? el.getAttribute('data-action')} title="${el.getAttribute('title')}"`);
          const locates = Array.from(panelEl.querySelectorAll('[data-part="blink-locate"]')).map(el => {
            const r2 = el.getBoundingClientRect();
            const own = getComputedStyle(el);
            const cs = getComputedStyle(el, '::after');
            const m = new DOMMatrix(cs.transform === 'none' ? undefined : cs.transform);
            const left = r2.left + parseFloat(own.borderLeftWidth) + parseFloat(cs.left) + m.m41;
            const right = left + parseFloat(cs.width);
            const top = r2.top + parseFloat(own.borderTopWidth) + parseFloat(cs.top) + m.m42;
            const bottom = top + parseFloat(cs.height);
            return { tip: el.getAttribute('data-tip'), name: el.getAttribute('aria-label'), inside: left >= c.left - 1 && right <= c.right + 1, above: bottom <= r2.top, box: `${Math.round(left)}..${Math.round(right)}`, clip: `${Math.round(c.left)}..${Math.round(c.right)}` };
          });
          return { titles, locates };
        });
        for (const t of r.titles) failing.push(`${theme}: native ${t}`);
        if (r.locates.length === 0) failing.push(`${theme}: no locate buttons`);
        for (const l of r.locates) {
          if (l.tip !== 'Show on page') failing.push(`${theme}: locate (${l.name}) tooltip ${JSON.stringify(l.tip)}`);
          if (!/^Show .+ on page$/.test(l.name ?? '')) failing.push(`${theme}: locate name ${JSON.stringify(l.name)}`);
          if (!l.inside) failing.push(`${theme}: locate (${l.name}) tooltip ${l.box} is cut off by the panel ${l.clip}`);
          if (!l.above) failing.push(`${theme}: locate (${l.name}) tooltip does not open above its button`);
        }
      }
      expect(failing).toEqual([]);
    });

    it('re-test S-9: the Changes group count is the kit Count and the variant chip is the kit Badge', async () => {
      const page = await openOnSpecGallery(browser, await captureBundle());
      cleanups.push(() => page.context().close());
      const failing: string[] = [];
      await openGalleryTab(page, 'changes');
      const PANEL = '[data-part="changes-panel"]';
      const read = (part: string) => readGallery(page, PANEL, `[data-part="${part}"]`);
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const counts = await read('changes-group-count');
        const variants = await read('changes-group-variant');
        expect(counts.map(c => c.text), `${theme}: counts`).toEqual(['2', '2', '1']);
        expect(variants.map(v => v.text), `${theme}: variants`).toEqual(['featured', 'primary']);
        for (const c of counts) {
          failing.push(...badgeProblems(theme, c));
          if (c.fill !== c.tokens['accent'] || c.color !== c.tokens['on-accent']) failing.push(`${theme} count ${c.text}: ${c.fill} / ${c.color}, expected accent / on-accent`);
        }
        for (const v of variants) {
          failing.push(...badgeProblems(theme, v));
          if (v.fill !== v.tokens['surface-sunken'] || v.color !== v.tokens['ink']) failing.push(`${theme} variant ${v.text}: ${v.fill} / ${v.color}, expected surface-sunken / ink`);
        }
      }
      // A long variant name is cut with "…" inside the card
      await page.locator(`${PANEL} [data-part="changes-group-variant"]`).first().evaluate(el => { (el.querySelector('span') ?? el).textContent = 'featured-membership-'.repeat(6); });
      const [long] = await read('changes-group-variant');
      if (!long!.insideCard || long!.height !== 22) failing.push(`a long variant name: ${long!.height} high, inside the card: ${long!.insideCard}`);
      expect(failing).toEqual([]);
    });

    it('re-test S-12: the Changes headings use the heading token and the change line the code token, and nothing passes the panel edge', async () => {
      const page = await openOnSpecGallery(browser, await captureBundle());
      cleanups.push(() => page.context().close());
      const failing: string[] = [];
      await openGalleryTab(page, 'changes');
      for (const theme of GALLERY_THEMES) {
        await setGalleryTheme(page, theme);
        const r = await page.evaluate(() => {
          const lc = (window as any).__lc;
          const root = document.querySelector('luci-on-spec')!.shadowRoot!;
          const panel = root.querySelector('[data-part="changes-panel"]') as HTMLElement;
          const token = (prop: string) => getComputedStyle(panel).getPropertyValue(prop).trim();
          const probe = document.createElement('span');
          probe.style.color = 'var(--luci-color-ink)';
          probe.style.fontFamily = 'var(--luci-font-code)';
          panel.appendChild(probe);
          const ink = getComputedStyle(probe).color;
          const codeFamily = getComputedStyle(probe).fontFamily;
          probe.remove();
          const edge = panel.getBoundingClientRect();
          const look = (el: HTMLElement) => {
            const cs = getComputedStyle(el);
            const b = el.getBoundingClientRect();
            return {
              text: (el.textContent ?? '').trim(),
              font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`,
              family: cs.fontFamily,
              color: cs.color,
              ratio: lc.contrast(el),
              inside: b.left >= edge.left - 0.5 && b.right <= edge.right + 0.5 && el.scrollWidth <= el.clientWidth
            };
          };
          return {
            ink,
            heading: `${token('--luci-type-heading-size')}/${token('--luci-type-heading-line')} ${token('--luci-type-heading-weight')}`,
            code: `${token('--luci-type-code-size')}/${token('--luci-type-code-line')} ${token('--luci-type-code-weight')}`,
            codeFamily,
            headings: Array.from(panel.querySelectorAll('.os-changes-heading')).map(e => look(e as HTMLElement)),
            lines: Array.from(panel.querySelectorAll('[data-part="changes-group-change"]')).map(e => look(e as HTMLElement))
          };
        });
        expect(r.heading, 'heading token').toBe('16px/24px 600');
        expect(r.code, 'code token').toBe('14px/22px 500');
        expect(r.headings.map(h => h.text.slice(0, 20)), `${theme}: headings`).toEqual(['Side effects (2)', 'Asked for (2)', 'Moved along (1)', '1 change not checked']);
        expect(r.lines.length, `${theme}: change lines`).toBe(2);
        for (const h of r.headings) {
          const at = `${theme} heading "${h.text.slice(0, 30)}"`;
          if (h.font !== r.heading) failing.push(`${at}: ${h.font}, expected the heading token ${r.heading}`);
          if (h.color !== r.ink) failing.push(`${at}: colour ${h.color}, expected ink ${r.ink}`);
          if (h.ratio < 4.5) failing.push(`${at}: ${h.ratio}:1 (needs 4.5:1)`);
          if (!h.inside) failing.push(`${at}: passes the panel edge`);
        }
        for (const l of r.lines) {
          const at = `${theme} change line "${l.text.slice(0, 30)}"`;
          if (l.font !== r.code) failing.push(`${at}: ${l.font}, expected the code token ${r.code}`);
          if (l.family !== r.codeFamily) failing.push(`${at}: font ${l.family}, expected ${r.codeFamily}`);
          if (l.ratio < 4.5) failing.push(`${at}: ${l.ratio}:1 (needs 4.5:1)`);
          if (!l.inside) failing.push(`${at}: passes the panel edge`);
        }
      }
      expect(failing).toEqual([]);
    });
  });

  describe('17. One style change is not an animation', () => {
    /**
     * Blink waits for eager images before it looks at the page (1200 ms at most). An image that stays
     * unloaded until `release` keeps that wait open, so the second edit always lands inside it.
     */
    async function holdSettleOpen(app: Awaited<ReturnType<typeof openFixtureApp>>) {
      let release = (): void => {};
      const released = new Promise<void>(resolve => { release = resolve; });
      await app.page.route('**/slow-bench.svg', async route => {
        await released;
        await route.fulfill({
          contentType: 'image/svg+xml',
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40"/></svg>'
        });
      });
      await app.page.evaluate(() => {
        const w = window as unknown as { __settleWaits: number };
        w.__settleWaits = 0;
        const img = document.createElement('img');
        const listen = img.addEventListener.bind(img);
        img.addEventListener = ((type: string, fn: EventListener, options?: AddEventListenerOptions) => {
          if (type === 'load') w.__settleWaits += 1;
          listen(type, fn, options);
        }) as typeof img.addEventListener;
        img.id = 'slow-img';
        img.width = 40;
        img.height = 40;
        img.alt = 'Bench';
        // Always in view: Blink only waits for images the person can see
        img.style.cssText = 'position: fixed; top: 0; left: 0;';
        img.src = '/slow-bench.svg';
        document.getElementById('fixture-root')!.prepend(img);
      });
      await expect.poll(
        () => app.page.evaluate(() => (sessionStorage.getItem('luci.blink.rollingBaseline') ?? '').includes('slow-img')),
        { timeout: 15_000 }
      ).toBe(true);
      const waits = () => app.page.evaluate(() => (window as unknown as { __settleWaits: number }).__settleWaits);
      return { release, waits };
    }

    /** One turn with a note on `noted`: the Go button's text changes, then `second` runs while Blink still settles. */
    async function turnWithSecondEditInSettle(
      app: Awaited<ReturnType<typeof openFixtureApp>>,
      noted: string,
      second: { file: string; apply: () => Promise<void> }
    ): Promise<BlinkSummary> {
      await app.annotate(noted, 'Change this');
      const settle = await holdSettleOpen(app);
      await runAgentTurn(app, [
        {
          file: 'src/components/BadgeFlex.jsx',
          apply: async () => {
            const waitsBefore = await settle.waits();
            app.save('src/components/BadgeFlex.jsx', '>Go<', '>Run<');
            await expect.poll(() => textOf(app.page, '#badge-btn')).toBe('Run');
            await expect.poll(settle.waits, { interval: 20, timeout: 10_000 }).toBeGreaterThan(waitsBefore);
          }
        },
        {
          file: second.file,
          apply: async () => {
            await second.apply();
            settle.release();
          }
        }
      ]);
      return app.summary()!;
    }

    it("false clean: another Card's inline style changed once while Blink still settles is a Side effect", async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      // The note is on Card 1, but the style lands on every Card
      const summary = await turnWithSecondEditInSettle(app, '#card-1', {
        file: 'src/components/Card.jsx',
        apply: async () => {
          app.save(
            'src/components/Card.jsx',
            '<section id={id} className="card-box">',
            "<section id={id} className=\"card-box\" style={{ backgroundColor: 'rgb(254, 226, 226)', borderColor: 'rgb(185, 28, 28)' }}>"
          );
          await expect.poll(() => styleOf(app.page, '#card-2', 'background-color'), { interval: 20 }).toBe('rgb(254, 226, 226)');
        }
      });

      expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
      expect(summary.counts.sideEffects).toBe(1);
      expect(findingsText(summary)).toContain('card-2');
    });

    it('false clean: a style that changes in many frames while Blink settles is still left out', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      const summary = await turnWithSecondEditInSettle(app, '#badge-btn', {
        // The page's own script moves the panel; no other file is edited
        file: 'src/components/BadgeFlex.jsx',
        apply: () => app.page.evaluate(() => new Promise<void>(resolve => {
          const el = document.querySelector('#leaker-panel') as HTMLElement;
          let frame = 0;
          const step = () => {
            frame += 1;
            el.style.transform = `translateX(${frame % 40}px)`;
            requestAnimationFrame(step);
            if (frame === 5) resolve();
          };
          requestAnimationFrame(step);
        }))
      });

      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
      expect(findingsText(summary)).not.toContain('leaker-panel');
    });

    it('false clean: one style change on the noted element while Blink settles is still Asked for', async () => {
      const app = await openFixtureApp({ browser, bundle, cleanups });
      const summary = await turnWithSecondEditInSettle(app, '#badge-btn', {
        file: 'src/components/BadgeFlex.jsx',
        apply: async () => {
          app.save(
            'src/components/BadgeFlex.jsx',
            '<button id="badge-btn" type="button" className="primary-btn">',
            '<button id="badge-btn" type="button" className="primary-btn" style={{ backgroundColor: "rgb(15, 118, 110)" }}>'
          );
          await expect.poll(() => styleOf(app.page, '#badge-btn', 'background-color'), { interval: 20 }).toBe('rgb(15, 118, 110)');
        }
      });

      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.counts.notChecked).toBe(0);
      expect(summary.counts.askedFor).toBe(1);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });
  });

  describe('18. Timer animations in an edited component', () => {
    const CARD = 'src/components/Card.jsx';
    const CARD_TAG = '<section id={id} className="card-box">';

    /** Every Card moves on a timer, the way a slider in the component would. */
    type MovedProp = 'transform' | 'backgroundPositionX' | 'width' | 'height' | 'marginLeft';
    const startCardTimer = (page: Page, ms: number, prop: MovedProp = 'transform', carousel: boolean | 'title' | 'slides' = false) => page.evaluate(([everyMs, prop, carousel]) => {
      const w = window as unknown as { __cardTicks: number };
      w.__cardTicks = 0;
      const cards = [...document.querySelectorAll<HTMLElement>('.card-box')];
      setInterval(() => {
        w.__cardTicks += 1;
        const px = `${(prop === 'width' || prop === 'height' ? 200 : 0) + w.__cardTicks % 40}px`;
        for (const [i, card] of cards.entries()) {
          card.style[prop] = prop === 'transform' ? `translateX(${px})` : px;
          if (carousel === 'title') card.title = `Slide ${w.__cardTicks}`;
          else if (carousel === 'slides') {
            // Enough slides that the number from before the turn doesn't come round again while Luci looks
            for (let n = 1; n <= 30; n++) card.classList.toggle(`slide-${n}`, n === (w.__cardTicks + i) % 30 + 1);
          } else if (carousel) card.classList.toggle('is-on', w.__cardTicks % 2 === 0);
        }
      }, everyMs);
    }, [ms, prop, carousel] as const);
    const cardTicks = (page: Page) => page.evaluate(() => (window as unknown as { __cardTicks: number }).__cardTicks);

    /** One turn on Card.jsx with a note on Card 1, while every Card moves on a timer. */
    async function turnWithCardTimer(ms: number, start: 'before' | 'during', edit: { from: string; to: string; commandCss?: string }, prop?: MovedProp, carousel: boolean | 'title' | 'slides' = false, startClass = 'card-box') {
      // The class is in the file from the start. Saved here instead, Luci rightly says 3 seconds later that the
      // file was changed outside the agent, and a busy computer counted that result as the turn's
      const app = await openFixtureApp({ browser, bundle, cleanups, startWith: { file: CARD, from: '"card-box"', to: `"${startClass}"` } });
      expect(await app.page.locator('#card-2').getAttribute('class')).toBe(startClass);
      await app.annotate('#card-1', 'Change this');
      if (start === 'before') {
        await startCardTimer(app.page, ms, prop, carousel);
        await expect.poll(() => cardTicks(app.page), { timeout: 10_000 }).toBeGreaterThanOrEqual(Math.ceil(2400 / ms));
      }
      await runAgentTurn(app, [{
        file: CARD,
        apply: async () => {
          if (start === 'during') await startCardTimer(app.page, ms, prop, carousel);
          app.save(CARD, edit.from, edit.to);
          if (edit.commandCss) {
            const file = 'src/components/Card.css';
            app.write(file, `${fs.readFileSync(path.join(app.dir, file), 'utf8')}\n${edit.commandCss}\n`);
            await expect.poll(() => styleOf(app.page, '#card-2', 'background-color'), { interval: 20 }).toBe('rgb(254, 226, 226)');
          }
          // The timer has moved every Card at least once before the turn ends
          const ticks = await cardTicks(app.page);
          await expect.poll(() => cardTicks(app.page), { interval: 20 }).toBeGreaterThan(ticks);
        }
      }]);
      return app.summary()!;
    }

    for (const start of ['before', 'during'] as const) {
      for (const ms of [100, 300, 500]) {
        it(`timer animation: every Card moving each ${ms} ms, started ${start} the turn, is not a Side effect`, async () => {
          const summary = await turnWithCardTimer(ms, start, {
            from: '{title}</h3>',
            to: "{id === 'card-1' ? 'New Bench' : title}</h3>"
          });
          expect(summary.counts.sideEffects).toBe(0);
          expect(summary.counts.notChecked).toBe(0);
          expect(summary.counts.askedFor).toBe(1);
          expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
        });
      }
    }

    // Not at 100 ms: changes under 250 ms apart make the whole inline style an animation (approved rule)
    for (const ms of [300, 500]) {
      it(`timer animation: a style the edit gives every Card is still a Side effect while they move each ${ms} ms`, async () => {
        const summary = await turnWithCardTimer(ms, 'before', {
          from: CARD_TAG,
          to: '<section id={id} className="card-box" style={{ backgroundColor: \'rgb(254, 226, 226)\' }}>'
        });
        expect(summary.counts.sideEffects).toBe(1);
        expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
        expect(findingsText(summary)).toContain('card-2');
      });
    }

    // Only the moving property is left out: what else really changed on that Card is judged as always
    for (const [ms, start] of [[300, 'before'], [500, 'before'], [300, 'during']] as const) {
      it(`wave 2 check 1c: another class on Card 2 is reported while every Card moves each ${ms} ms, started ${start} the turn`, async () => {
        const summary = await turnWithCardTimer(ms, start, {
          from: CARD_TAG,
          to: "<section id={id} className={id === 'card-2' ? 'card-box card-fixed-btn' : 'card-box'} title={id === 'card-1' ? 'New' : undefined}>"
        });
        expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
        expect(findingsText(summary)).toContain('card-2');
      });

      it(`wave 2 check 1c: a new background on every Card is a Side effect while a timer moves its position each ${ms} ms, started ${start} the turn`, async () => {
        const summary = await turnWithCardTimer(ms, start, {
          from: CARD_TAG,
          to: '<section id={id} className="card-box" style={{ background: \'rgb(254, 226, 226)\' }}>'
        }, 'backgroundPositionX');
        expect(summary.counts.sideEffects).toBe(1);
        expect(findingsText(summary)).toContain('card-2');
      });
    }

    // A size changes no color: a stylesheet that no edit record names still counts
    for (const [prop, ms] of [['width', 300], ['height', 500], ['marginLeft', 500]] as const) {
      it(`wave 3 A1: a new color from a stylesheet is reported while a timer moves the ${prop} of every Card each ${ms} ms`, async () => {
        const edit = { from: '{title}</h3>', to: "{id === 'card-1' ? 'New Bench' : title}</h3>" };
        const [title, color] = await Promise.all([
          turnWithCardTimer(ms, 'before', edit, prop),
          turnWithCardTimer(ms, 'before', { ...edit, commandCss: '.card-box { background-color: rgb(254, 226, 226); }' }, prop)
        ]);
        expect(title.summaryLine).toBe(BLINK_TEXT.cleanSummary);
        expect(color.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
        expect(color.counts.sideEffects).toBe(0);
        expect(findingsText(color)).toContain('card-2');
      });
    }

    // A carousel also toggles a class of every Card: only that class is its own, not one the edit adds
    for (const [ms, start] of [[300, 'before'], [500, 'before'], [300, 'during']] as const) {
      it(`recheck: a carousel that toggles a class every ${ms} ms, started ${start} the turn, hides no other change`, async () => {
        const turn = (from: string, to: string) => turnWithCardTimer(ms, start, { from, to }, undefined, true);
        const [title, otherClass, background] = await Promise.all([
          turn('{title}</h3>', "{id === 'card-1' ? 'New Bench' : title}</h3>"),
          turn(CARD_TAG, "<section id={id} className={id === 'card-2' ? 'card-box card-fixed-btn' : 'card-box'} title={id === 'card-1' ? 'New' : undefined}>"),
          turn(CARD_TAG, '<section id={id} className="card-box" style={{ backgroundColor: \'rgb(254, 226, 226)\' }}>')
        ]);
        expect(title.counts.sideEffects).toBe(0);
        expect(title.summaryLine).toBe(BLINK_TEXT.cleanSummary);
        for (const summary of [otherClass, background]) {
          expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
          expect(findingsText(summary)).toContain('card-2');
        }
      });
    }

    // The same attribute change on every Card looks like one the edit gave them all, but it goes on after the turn
    it('wave 3 A11: a carousel that counts in an attribute of every Card is not a Side effect', async () => {
      const summary = await turnWithCardTimer(300, 'before', { from: '{title}</h3>', to: "{id === 'card-1' ? 'New Bench' : title}</h3>" }, undefined, 'title');
      expect(summary.counts.sideEffects).toBe(0);
      expect(summary.summaryLine).toBe(BLINK_TEXT.cleanSummary);
    });

    // A busy page: React draws the hot update a moment after it loaded, and the turn is over by then
    for (const carousel of [false, 'slides'] as const) {
      it(`wave 5: an edit React draws 0.8 seconds late is still a Side effect${carousel ? ', also in a carousel' : ''}`, async () => {
        const app = await openFixtureApp({
          browser, bundle, cleanups,
          // 16 ms is the wait of React's hot update before it draws
          beforeGoto: async page => {
            await page.addInitScript(() => {
              const start = window.setTimeout.bind(window) as (...args: unknown[]) => number;
              Object.assign(window, { setTimeout: (run: unknown, ms?: number, ...args: unknown[]) => start(run, ms === 16 ? 800 : ms, ...args) });
            });
          }
        });
        await app.annotate('#card-1', 'Change this');
        if (carousel) {
          await startCardTimer(app.page, 300, 'transform', carousel);
          await expect.poll(() => cardTicks(app.page), { timeout: 10_000 }).toBeGreaterThanOrEqual(8);
        }
        await runAgentTurn(app, [{
          file: CARD,
          apply: async () => {
            app.save(CARD, '"card-box"', '"card-box slide-99"');
            await app.page.waitForTimeout(150);
          }
        }]);
        expect(app.summary()!.counts.sideEffects).toBe(1);
        expect(findingsText(app.summary()!)).toContain('card-2');
      });
    }

    // The page's own looks during the turn see the redraw too: the class it takes away isn't the carousel's
    for (const recordAfterMs of [50, 1_500]) it(`wave 5: a numbered class an edit takes away is a Side effect, also when React draws it late in an open turn (record after ${recordAfterMs} ms)`, async () => {
      const app = await openFixtureApp({
        browser, bundle, cleanups,
        startWith: { file: CARD, from: '"card-box"', to: '"card-box slide-98"' },
        beforeGoto: async page => {
          await page.addInitScript(() => {
            const start = window.setTimeout.bind(window) as (...args: unknown[]) => number;
            Object.assign(window, { setTimeout: (run: unknown, ms?: number, ...args: unknown[]) => start(run, ms === 16 ? 600 : ms, ...args) });
          });
        }
      });
      await app.annotate('#card-1', 'Change this');
      await startCardTimer(app.page, 300, 'transform', 'slides');
      await expect.poll(() => cardTicks(app.page), { timeout: 10_000 }).toBeGreaterThanOrEqual(8);
      await runAgentTurn(app, [{
        file: CARD,
        apply: async () => {
          app.save(CARD, '"card-box slide-98"', '"card-box"');
          await app.page.waitForTimeout(recordAfterMs);
        }
      }], { beforeStop: () => app.page.waitForTimeout(1_500) });
      expect(app.summary()!.counts.sideEffects).toBe(1);
      expect(findingsText(app.summary()!)).toContain('card-2');
    });

    // Each Card gets the next number, so the one it had before the turn doesn't come back while Luci looks
    for (const ms of [300, 500]) {
      it(`wave 4 C4: a carousel that numbers its slides every ${ms} ms is not a Side effect, and hides no other change`, async () => {
        const slides = (before: string, from: string, to: string) => turnWithCardTimer(ms, 'before', { from, to }, undefined, 'slides', before);
        const [title, added, swapped, taken] = await Promise.all([
          slides('card-box', '{title}</h3>', "{id === 'card-1' ? 'New Bench' : title}</h3>"),
          slides('card-box', '"card-box"', '"card-box slide-99"'),
          slides('card-box slide-98', '"card-box slide-98"', '"card-box slide-99"'),
          slides('card-box slide-98', '"card-box slide-98"', '"card-box"')
        ]);
        expect(title.counts).toMatchObject({ askedFor: 1, sideEffects: 0, notChecked: 0 });
        expect(title.summaryLine).toBe(BLINK_TEXT.cleanSummary);
        for (const summary of [added, swapped, taken]) {
          expect(summary.counts.sideEffects).toBe(1);
          expect(findingsText(summary)).toContain('card-2');
        }
      });
    }

    // An edit's own few steps end; an animation goes on
    for (const steps of [[300], [300, 600], [300, 600, 900]]) {
      it(`timer animation: a style the edit sets on every Card in ${steps.length} step(s), 300 ms apart, is still a Side effect`, async () => {
        const app = await openFixtureApp({ browser, bundle, cleanups });
        await app.annotate('#card-1', 'Change this');
        await runAgentTurn(app, [{
          file: CARD,
          apply: async () => {
            const file = path.join(app.dir, CARD);
            const code = steps.map((ms, i) => `setTimeout(() => { document.getElementById(id).style.backgroundColor = 'rgb(254, ${226 - i * 40}, 226)'; }, ${ms});`).join(' ');
            app.write(CARD, fs.readFileSync(file, 'utf8')
              .replace("import { useState } from 'react';", "import { useEffect, useState } from 'react';")
              .replace('  return (', "  useEffect(() => { " + code + " }, []);\n  return ("));
            await expect.poll(() => styleOf(app.page, '#card-2', 'background-color'), { interval: 20 }).toBe('rgb(254, 226, 226)');
          }
        }]);
        const summary = app.summary()!;
        expect(summary.counts.sideEffects).toBe(1);
        expect(summary.summaryLine).not.toBe(BLINK_TEXT.cleanSummary);
        expect(findingsText(summary)).toContain('card-2');
      });
    }
  });

  // An app may wait for something before its first render: Luci's first look then finds no React on the page yet
  for (const ms of [0, 900]) {
    it(`wave 5: an app that shows its first content ${ms} ms late still gets Blink, without a reload`, async () => {
      const app = await openFixtureApp({
        browser, bundle, cleanups, settleTimeoutMs: 10_000,
        files: {
          'package.json': JSON.stringify({ name: 'late-app', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
          'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
          'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Late</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
          'src/main.jsx': `import { createRoot } from 'react-dom/client';\nimport { Page } from './Page.jsx';\nconst root = createRoot(document.getElementById('root'));\nsetTimeout(() => root.render(<Page />), ${ms});\n`,
          'src/Tag.jsx': 'export function Tag({ id, children }) { return <p id={id} style={{ padding: 8 }}>{children}</p>; }\n',
          'src/Page.jsx': 'import { Tag } from \'./Tag.jsx\';\nexport function Page() { return <main><Tag id="one">One</Tag><Tag id="two">Two</Tag></main>; }\n'
        }
      });
      await app.annotate('#one', 'Less padding');
      await runAgentTurn(app, [{
        file: 'src/Tag.jsx',
        apply: async () => {
          app.save('src/Tag.jsx', 'padding: 8', 'padding: 2');
          await expect.poll(() => styleOf(app.page, '#two', 'padding-left')).toBe('2px');
        }
      }]);
      const rows = (bucket: string) => app.summary()!.findings.filter(f => f.bucket === bucket).map(f => f.selector);
      expect(rows('side-effect')).toEqual(['#two']);
      expect(rows('asked-for')).toEqual(['#one']);
    });
  }

  /** Two components in their own files. React's hot update draws 16 ms after it loaded, or `drawMs`. */
  const openTwoFileApp = (o: { drawMs?: number; loadMs?: number } = {}) => openFixtureApp({
    browser, bundle, cleanups,
    beforeGoto: async page => {
      if (o.loadMs) await page.route(/Tag\.jsx\?t=/, async route => { await new Promise(r => setTimeout(r, o.loadMs)); await route.continue(); });
      await page.addInitScript(late => {
        const start = window.setTimeout.bind(window) as (...args: unknown[]) => number;
        Object.assign(window, { setTimeout: (run: unknown, ms?: number, ...args: unknown[]) => start(run, ms === 16 ? late : ms, ...args) });
      }, o.drawMs ?? 16);
    },
    files: {
      'package.json': JSON.stringify({ name: 'two-app', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
      'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
      'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Two</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
      'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport { Page } from './Page.jsx';\ncreateRoot(document.getElementById('root')).render(<Page />);\n",
      'src/Tag.jsx': 'export function Tag({ id, children }) { return <p id={id} style={{ padding: 8 }}>{children}</p>; }\n',
      'src/Chip.jsx': 'export function Chip({ id, children }) { return <p id={id} style={{ margin: 4 }}>{children}</p>; }\n',
      'src/Page.jsx': 'import { Tag } from \'./Tag.jsx\';\nimport { Chip } from \'./Chip.jsx\';\nexport function Page() { return <main><Chip id="three">Three</Chip><Tag id="one">One</Tag><Tag id="two">Two</Tag></main>; }\n'
    }
  });

  // The next prompt can come within the second Luci waits for a late redraw: its edit belongs to its own result
  for (const gapMs of [350, 450]) {
    it(`round5 check: a next turn that starts ${gapMs} ms after the last one ended gets a result of its own`, async () => {
      const app = await openTwoFileApp();
      await app.annotate('#one', 'Less padding');
      app.before('src/Tag.jsx', 'toolu_first');
      app.save('src/Tag.jsx', 'padding: 8', 'padding: 2');
      await app.page.waitForTimeout(60);
      app.after('src/Tag.jsx', 'toolu_first');
      app.stop();
      await app.page.waitForTimeout(gapMs);
      app.before('src/Chip.jsx', 'toolu_second');
      // The record is there before the agent's tool writes the file
      await app.page.waitForTimeout(150);
      app.save('src/Chip.jsx', 'margin: 4', 'margin: 30');
      await app.page.waitForTimeout(60);
      app.after('src/Chip.jsx', 'toolu_second');
      await expect.poll(() => app.summaries.length, { timeout: 10_000 }).toBeGreaterThanOrEqual(1);
      const first = findingsText(app.summaries[0]!);
      expect(first).toContain('#two');
      expect(first).not.toContain('#three');
      app.stop();
      await expect.poll(() => app.summaries.slice(1).some(s => findingsText(s).includes('#three')), { timeout: 10_000 }).toBe(true);
      expect(app.summary()!.counts).toMatchObject({ notChecked: 0, sideEffects: 0 });
      expect(app.summary()!.findings.filter(f => f.editedFile).map(f => f.selector)).toEqual(['#three']);
    });
  }

  it('round5 check: a code file that loads slowly and is drawn late is still a Side effect', async () => {
    const app = await openTwoFileApp({ loadMs: 700, drawMs: 600 });
    await app.annotate('#one', 'Less padding');
    await runAgentTurn(app, [{ file: 'src/Tag.jsx', apply: async () => { app.save('src/Tag.jsx', 'padding: 8', 'padding: 2'); await app.page.waitForTimeout(150); } }]);
    expect(app.summary()!.findings.filter(f => f.bucket === 'side-effect').map(f => f.selector)).toEqual(['#two']);
  });

  it('round5 check: a neighbour that moved and got another icon, or another word after a long text, stays Asked for', async () => {
    const LONG = 'A long text that goes on for more than eighty characters before it comes to the word that matters: ';
    const icon = (d: string) => `<svg width="16" height="16" viewBox="0 0 16 16"><path d="${d}" /></svg>`;
    const app = await openFixtureApp({
      browser, bundle, cleanups,
      files: {
        'package.json': JSON.stringify({ name: 'row-app', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Row</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport { Bar } from './Bar.jsx';\ncreateRoot(document.getElementById('root')).render(<Bar />);\n",
        'src/Button.jsx': "import './Button.css';\nexport function Button({ id, wide, children }) { return <button id={id} type=\"button\" className={wide ? 'btn wide' : 'btn'}>{children}</button>; }\n",
        'src/Button.css': '.btn { padding: 8px 12px; }\n.wide { padding: 8px 60px; }\n.text { display: block; width: 200px; }\n',
        'src/Bar.jsx': `import { Button } from './Button.jsx';\nexport function Bar() { return <div style={{ display: 'flex', gap: 8 }}><Button id="one">One</Button><Button id="icon">${icon('M0 0h16v16z')}</Button><Button id="text"><span className="text">${LONG}<b>aaa</b></span></Button><Button id="same">${icon('M0 0h16v16z')}</Button><Button id="long"><span className="text">${LONG}<b>aaa</b></span></Button></div>; }\n`
      }
    });
    await runAgentTurn(app, [{
      file: 'src/Bar.jsx',
      apply: async () => {
        const text = fs.readFileSync(path.join(app.dir, 'src/Bar.jsx'), 'utf8');
        app.write('src/Bar.jsx', text.replace('<Button id="one">', '<Button id="one" wide>').replace('M0 0h16v16z', 'M0 0v16h16z').replace('aaa', 'bbb'));
        await expect.poll(() => styleOf(app.page, '#one', 'padding-left')).toBe('60px');
      }
    }]);
    const rows = (bucket: string) => app.summary()!.findings.filter(f => f.bucket === bucket).map(f => f.selector);
    expect(rows('asked-for')).toEqual(['#one', '#icon', '#text']);
    expect(rows('moved-along')).toEqual(['#same', '#long']);
  });

  it('wave 4 C3: buttons beside a wider one are Moved along, Keep changes takes its button away, also after a reload, and the console has no error', async () => {
    const app = await openFixtureApp({
      browser, bundle, cleanups,
      files: {
        'package.json': JSON.stringify({ name: 'row-app', type: 'module', dependencies: { react: '19.3.1', 'react-dom': '19.3.1' }, devDependencies: { '@vitejs/plugin-react': '6.3.1', vite: '8.3.8' } }),
        'vite.config.js': "import react from '@vitejs/plugin-react'; export default { plugins: [react()] };\n",
        'index.html': '<!doctype html><html><head><meta charset="utf-8"><title>Row</title><link rel="icon" href="data:,"></head><body><div id="root"></div><script type="module" src="/src/main.jsx"></script></body></html>\n',
        'src/main.jsx': "import { createRoot } from 'react-dom/client';\nimport { Bar } from './Bar.jsx';\ncreateRoot(document.getElementById('root')).render(<Bar />);\n",
        'src/Button.jsx': "import './Button.css';\nexport function Button({ id, wide, children }) { return <button id={id} type=\"button\" className={wide ? 'btn wide' : 'btn'}>{children}</button>; }\n",
        'src/Button.css': '.btn { padding: 8px 12px; }\n.wide { padding: 8px 60px; }\n',
        'src/Bar.jsx': "import { Button } from './Button.jsx';\nexport function Bar() { return <div style={{ display: 'flex', gap: 8 }}><Button id=\"one\">One</Button><Button id=\"two\">Two</Button><Button id=\"three\">Three</Button></div>; }\n"
      }
    });
    const errors: string[] = [];
    app.page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
    app.page.on('pageerror', error => errors.push(String(error)));
    await runAgentTurn(app, [{
      file: 'src/Bar.jsx',
      apply: async () => {
        app.save('src/Bar.jsx', '<Button id="one">', '<Button id="one" wide>');
        await expect.poll(() => styleOf(app.page, '#one', 'padding-left')).toBe('60px');
      }
    }]);
    const rows = (bucket: string) => app.summary()!.findings.filter(f => f.bucket === bucket).map(f => f.selector);
    expect(rows('asked-for')).toEqual(['#one']);
    expect(rows('moved-along')).toEqual(['#two', '#three']);

    await app.openChangesTab(app.page);
    const keep = app.page.locator('[data-action="keep-changes"]');
    expect(await keep.count()).toBe(1);
    await keep.click();
    await expect.poll(() => keep.count()).toBe(0);
    await app.page.reload();
    await app.settled();
    await app.openChangesTab(app.page);
    expect(await app.page.locator('[data-part="changes-summary"]').innerText()).toBe(BLINK_TEXT.noVisibleChange);
    expect(await keep.count()).toBe(0);
    expect(errors).toEqual([]);
  });
});
