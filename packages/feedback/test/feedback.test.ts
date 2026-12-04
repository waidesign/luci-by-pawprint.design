/// <reference lib="dom" />
/**
 * Feedback in the browser (M6.4): what an item points at, read from a real React 19 app served the
 * way Vite serves one, and the two places items are kept (the project through `luci serve`, or this
 * browser only).
 */
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { build, transform } from 'esbuild';
import type { Browser, Page } from 'playwright';
import { FeedbackStore, initProject } from '../../brain/src/index.js';
import { SkillRegistry } from '../../skills/src/index.js';
import { browserBackend, bridgeBackend, decodeMappings, frameworkDetails, originalPosition, projectPath, stackFrames, type CodeFrame, type NewItem } from '../src/index.js';
import { startBridge } from '../../cli/src/serve/bridge.js';
import { serveApp, serveSvelteApp, serveVueApp, type AppServer } from './app.js';
import { tempProject } from '../../cli/test/helpers.js';
import { launch } from '../../capture/test/browser.js';

describe('stacks, paths and source maps (pure)', () => {
  it('reads Chrome and Firefox stack frames', () => {
    expect(stackFrames('Error: react-stack-top-frame\n    at exports.jsxDEV (http://127.0.0.1:5173/node_modules/.vite/deps/chunk.js:23791:31)\n    at PlanCard (http://127.0.0.1:5173/src/components/PlanCard.jsx:17:21)\n    at http://127.0.0.1:5173/src/main.jsx:4:68'))
      .toEqual([
        { fn: 'exports.jsxDEV', url: 'http://127.0.0.1:5173/node_modules/.vite/deps/chunk.js', line: 23791, column: 31 },
        { fn: 'PlanCard', url: 'http://127.0.0.1:5173/src/components/PlanCard.jsx', line: 17, column: 21 },
        { url: 'http://127.0.0.1:5173/src/main.jsx', line: 4, column: 68 }
      ]);
    expect(stackFrames('PlanCard@http://localhost:5173/src/PlanCard.tsx?t=17:12:3')).toEqual([{ fn: 'PlanCard', url: 'http://localhost:5173/src/PlanCard.tsx?t=17', line: 12, column: 3 }]);
  });

  it('turns served URLs into project paths (Vite, Next with webpack or Turbopack, files)', () => {
    expect(projectPath('http://localhost:5173/src/pages/Pricing.tsx?t=1700000')).toBe('src/pages/Pricing.tsx');
    expect(projectPath('http://localhost:5173/@fs/home/me/shop/src/x.tsx')).toBe('/home/me/shop/src/x.tsx');
    expect(projectPath('webpack-internal:///(app-pages-browser)/./app/pricing/page.tsx')).toBe('app/pricing/page.tsx');
    expect(projectPath('turbopack:///[project]/app/page.tsx')).toBe('app/page.tsx');
    expect(projectPath('webpack://_N_E/./components/Card.tsx?abc')).toBe('components/Card.tsx');
    expect(projectPath('file:///C:/work/shop/src/App.jsx')).toBe('C:/work/shop/src/App.jsx');
    expect(projectPath('C:\\Users\\dev\\app\\src\\Card.vue')).toBe('C:\\Users\\dev\\app\\src\\Card.vue');
    expect(projectPath('D:/work/app/src/App.svelte')).toBe('D:/work/app/src/App.svelte');
  });

  it('B-48: preserves Windows drive letters in projectPath and relativeSource', () => {
    expect(projectPath('C:\\Users\\dev\\app\\src\\Card.vue')).toBe('C:\\Users\\dev\\app\\src\\Card.vue');
    expect(projectPath('E:/work/app/src/App.svelte')).toBe('E:/work/app/src/App.svelte');
    expect(projectPath('file:///C:/work/shop/src/App.jsx')).toBe('C:/work/shop/src/App.jsx');
    expect(projectPath('http://localhost:5173/@fs/C:/work/shop/src/App.jsx')).toBe('C:/work/shop/src/App.jsx');
  });

  it('decodes a source map: a JSX line maps back to the line it was written on', async () => {
    const source = 'export function Card() {\n  const x = 1;\n\n  return <button type="button">Go</button>;\n}\n';
    const out = await transform(source, { loader: 'jsx', jsx: 'automatic', jsxDev: true, sourcemap: 'external', sourcefile: '/src/Card.jsx' });
    const map = JSON.parse(out.map);
    const genLine = out.code.split('\n').findIndex(l => l.includes('"button"')) + 1;
    const col = out.code.split('\n')[genLine - 1]!.indexOf('jsxDEV(') + 1;
    expect(originalPosition(map, decodeMappings(map.mappings), genLine, col)).toMatchObject({ source: '/src/Card.jsx', line: 4 });
  });

  it('frameworkDetails returns nearest-first componentFiles, source.line, reactKey (present and null), and caches per fiber type', async () => {
    function App() { return null; }
    function Pricing() { return null; }
    function Dashboard() { return null; }
    function PlanCard() { return null; }

    const appFiber1 = { tag: 0, type: App, key: null, _debugOwner: null, _debugStack: { stack: '' } };
    const pricingFiber = {
      tag: 0,
      type: Pricing,
      key: null,
      _debugOwner: appFiber1,
      _debugStack: { stack: 'Error\n    at App (http://localhost:5173/src/App.tsx:10:5)' }
    };
    const cardFiber1 = {
      tag: 0,
      type: PlanCard,
      key: 'card-pro',
      _debugOwner: pricingFiber,
      _debugStack: { stack: 'Error\n    at Pricing (http://localhost:5173/src/pages/Pricing.tsx:18:7)' }
    };
    const btnFiber1 = {
      tag: 5,
      type: 'button',
      key: 'cta-primary',
      _debugOwner: cardFiber1,
      _debugStack: { stack: 'Error\n    at PlanCard (http://localhost:5173/src/components/PlanCard.tsx:12:9)' }
    };
    const el1 = { __reactFiber$test: btnFiber1, parentElement: null } as unknown as Element;

    const appFiber2 = { tag: 0, type: App, key: null, _debugOwner: null, _debugStack: { stack: '' } };
    const dashFiber = {
      tag: 0,
      type: Dashboard,
      key: null,
      _debugOwner: appFiber2,
      _debugStack: { stack: 'Error\n    at App (http://localhost:5173/src/App.tsx:14:5)' }
    };
    const cardFiber2 = {
      tag: 0,
      type: PlanCard,
      key: null,
      _debugOwner: dashFiber,
      _debugStack: { stack: 'Error\n    at Dashboard (http://localhost:5173/src/pages/Dashboard.tsx:22:7)' }
    };
    const btnFiber2 = {
      tag: 5,
      type: 'button',
      key: null,
      _debugOwner: cardFiber2,
      _debugStack: { stack: 'Error\n    at PlanCard (http://localhost:5173/src/components/PlanCard.tsx:31:9)' }
    };
    const el2 = { __reactFiber$test: btnFiber2, parentElement: null } as unknown as Element;

    const resolvedCalls: string[] = [];
    const resolve = async (frame: CodeFrame) => {
      resolvedCalls.push(`${projectPath(frame.url)}:${frame.line}`);
      return { file: projectPath(frame.url), line: frame.line, column: frame.column };
    };

    const details1 = await frameworkDetails(el1, resolve);
    expect(details1).toEqual({
      components: ['App', 'Pricing', 'PlanCard'],
      componentFiles: ['src/components/PlanCard.tsx', 'src/pages/Pricing.tsx', 'src/App.tsx'],
      source: { file: 'src/components/PlanCard.tsx', line: 12, column: 9 },
      pageSource: 'src/pages/Pricing.tsx',
      reactKey: 'cta-primary'
    });
    expect(resolvedCalls).toEqual([
      'src/components/PlanCard.tsx:12',
      'src/App.tsx:10',
      'src/pages/Pricing.tsx:18',
      'src/components/PlanCard.tsx:12'
    ]);

    resolvedCalls.length = 0;
    const details2 = await frameworkDetails(el2, resolve);
    expect(details2).toEqual({
      components: ['App', 'Dashboard', 'PlanCard'],
      componentFiles: ['src/components/PlanCard.tsx', 'src/pages/Dashboard.tsx', 'src/App.tsx'],
      source: { file: 'src/components/PlanCard.tsx', line: 31, column: 9 },
      pageSource: 'src/pages/Dashboard.tsx',
      reactKey: null
    });
    // App and PlanCard hit the WeakMap cache; only element source + uncached Dashboard resolve
    expect(resolvedCalls).toEqual([
      'src/components/PlanCard.tsx:31',
      'src/pages/Dashboard.tsx:22'
    ]);
  });

  it('does not cache a fiber-type lookup that found no file and retries on the next call', async () => {
    function LazyCard() { return null; }
    const cardFiber = {
      tag: 0,
      type: LazyCard,
      key: null,
      _debugOwner: null,
      _debugStack: { stack: '' }
    };
    const btnFiber = {
      tag: 5,
      type: 'button',
      key: null,
      _debugOwner: cardFiber,
      _debugStack: { stack: 'Error\n    at LazyCard (http://localhost:5173/src/LazyCard.tsx:8:5)' }
    };
    const el = { __reactFiber$test: btnFiber, parentElement: null } as unknown as Element;

    let ready = false;
    let calls = 0;
    const resolve = async (frame: CodeFrame) => {
      calls += 1;
      if (!ready) return null;
      return { file: projectPath(frame.url), line: frame.line, column: frame.column };
    };

    const first = await frameworkDetails(el, resolve);
    expect(first.componentFiles).toBeUndefined();
    expect(calls).toBe(2);

    // Next call retries because no file was found
    ready = true;
    const second = await frameworkDetails(el, resolve);
    expect(second.componentFiles).toEqual(['src/LazyCard.tsx']);
    expect(calls).toBe(4);

    // Third call hits the cache for LazyCard (only element source resolves)
    const third = await frameworkDetails(el, resolve);
    expect(third.componentFiles).toEqual(['src/LazyCard.tsx']);
    expect(calls).toBe(5);
  });
});

describe('feedback targets on real React 19, Vue 3 and Svelte 5 apps (FR23, FR24, FR25)', { timeout: 60_000 }, () => {
  let browser: Browser;
  let app: AppServer;
  let vueApp: AppServer;
  let svelteApp: AppServer;
  let bundle: string;
  beforeAll(async () => {
    const entry = fileURLToPath(new URL('../src/index.ts', import.meta.url));
    const built = build({ entryPoints: [entry], bundle: true, format: 'iife', globalName: 'LuciFeedback', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent' });
    [browser, app, vueApp, svelteApp, bundle] = await Promise.all([launch(), serveApp(), serveVueApp(), serveSvelteApp(), built.then(r => r.outputFiles[0]!.text)]);
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await app?.close();
    await vueApp?.close();
    await svelteApp?.close();
  });

  async function openIn(srv: AppServer, route: string): Promise<Page> {
    const page = await browser.newPage();
    page.setDefaultTimeout(5000);
    await page.goto(`${srv.origin}${route}`);
    await page.waitForSelector('main *');
    await page.addScriptTag({ content: bundle });
    return page;
  }
  const open = (route: string) => openIn(app, route);
  const describeIn = (page: Page, selector: string, selectedText?: string) => page.evaluate(async ([sel, text]) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const L = (window as any).LuciFeedback;
    return L.describeTarget(document.querySelector(sel), text ? { selectedText: text } : {});
  }, [selector, selectedText] as const);

  it('a button in a component: its components (owners), its JSX line through the source map, and the page file', async () => {
    const page = await open('/pricing');
    const { target, pageSource } = await describeIn(page, '.plan:nth-of-type(2) button');
    expect(target).toMatchObject({
      kind: 'element',
      element: 'button',
      text: 'Start free trial',
      components: ['App', 'Pricing', 'PlanCard'],
      source: { file: 'src/components/PlanCard.jsx', line: 6 }
    });
    expect(pageSource).toBe('src/pages/Pricing.jsx');
    // The selector finds exactly that element
    expect(await page.evaluate(sel => document.querySelectorAll(sel).length === 1 && document.querySelectorAll(sel)[0] === document.querySelectorAll('.plan button')[1], target.selector)).toBe(true);
    expect(target.styles['background-color']).toBe('rgb(15, 98, 254)');
    expect(target.rect.width).toBeGreaterThan(0);

    const rawDetails = await page.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciFeedback;
      return L.frameworkDetails(document.querySelector('.plan:nth-of-type(2) button'));
    });
    expect(rawDetails).toMatchObject({
      components: ['App', 'Pricing', 'PlanCard'],
      componentFiles: ['src/components/PlanCard.jsx', 'src/pages/Pricing.jsx', 'src/App.jsx'],
      source: { file: 'src/components/PlanCard.jsx', line: 6 },
      pageSource: 'src/pages/Pricing.jsx',
      reactKey: null
    });
    await page.close();
  });

  it('selected text: a typo in a heading points at the heading and its line', async () => {
    const page = await open('/pricing');
    const { target } = await describeIn(page, 'h1', 'pricng');
    expect(target).toMatchObject({ kind: 'text', element: 'h1 (heading)', selectedText: 'pricng', text: 'Simple pricng for teams', components: ['App', 'Pricing'], source: { file: 'src/pages/Pricing.jsx', line: 6 } });
    await page.close();
  });

  it('other pages: a component in the checkout form, and the navigation in the layout', async () => {
    const checkout = await open('/checkout');
    const err = await describeIn(checkout, '[role=alert]');
    expect(err.target).toMatchObject({ element: 'p (alert)', text: 'Card number is not valid', components: ['App', 'Checkout', 'FieldError'], source: { file: 'src/components/FieldError.jsx', line: 2 } });
    expect(err.pageSource).toBe('src/pages/Checkout.jsx');
    await checkout.close();

    const home = await open('/');
    const nav = await describeIn(home, 'nav a:nth-of-type(2)');
    expect(nav.target).toMatchObject({ element: 'a (link)', text: 'Pricing', components: ['App', 'Layout', 'Nav'], source: { file: 'src/components/Nav.jsx', line: 7 } });
    // The layout is not a page: no page file from this element
    expect(nav.pageSource).toBeUndefined();
    await home.close();
  });

  it('an element React did not render keeps its selector and text only', async () => {
    const page = await open('/');
    const { target } = await page.evaluate(async () => {
      const el = document.createElement('aside');
      el.textContent = 'Injected';
      document.body.appendChild(el);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).LuciFeedback.describeTarget(el);
    });
    expect(target).toMatchObject({ element: 'aside (complementary)', text: 'Injected' });
    expect(target.components).toBeUndefined();
    expect(target.source).toBeUndefined();
    await page.close();
  });

  it('Vue 3: a button in an SFC reports its component hierarchy, .vue file, and page file', async () => {
    const page = await openIn(vueApp, '/pricing');
    const { target, pageSource } = await describeIn(page, '.plan:nth-of-type(2) button');
    expect(target).toMatchObject({
      kind: 'element',
      element: 'button',
      text: 'Start free trial',
      components: ['App', 'Layout', 'Pricing', 'PlanCard'],
      source: { file: 'src/components/PlanCard.vue' }
    });
    expect(target.source?.line).toBeUndefined();
    expect(pageSource).toBe('src/pages/Pricing.vue');

    const heading = await describeIn(page, 'h1', 'pricng');
    expect(heading.target).toMatchObject({
      kind: 'text',
      element: 'h1 (heading)',
      selectedText: 'pricng',
      components: ['App', 'Layout', 'Pricing'],
      source: { file: 'src/pages/Pricing.vue' }
    });
    expect(heading.pageSource).toBe('src/pages/Pricing.vue');

    const nav = await describeIn(page, 'nav a:nth-of-type(2)');
    expect(nav.target).toMatchObject({
      element: 'a (link)',
      text: 'Pricing',
      components: ['App', 'Layout', 'Nav'],
      source: { file: 'src/components/Nav.vue' }
    });
    expect(nav.pageSource).toBeUndefined();

    const injected = await page.evaluate(async () => {
      const el = document.createElement('aside');
      el.textContent = 'Injected';
      document.body.appendChild(el);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return (window as any).LuciFeedback.describeTarget(el);
    });
    expect(injected.target.components).toBeUndefined();
    expect(injected.target.source).toBeUndefined();

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const found = await page.evaluate(() => (window as any).LuciFeedback.pageComponents(document).map((c: any) => ({ name: c.name, count: c.count })));
    expect(found[0]).toEqual({ name: 'PlanCard', count: 2 });
    await page.close();
  });

  it('Svelte 5: a button in a .svelte component reports its component hierarchy, exact line, and page file', async () => {
    const page = await openIn(svelteApp, '/pricing');
    const { target, pageSource } = await describeIn(page, '.plan:nth-of-type(2) button');
    expect(target).toMatchObject({
      kind: 'element',
      element: 'button',
      text: 'Start free trial',
      components: ['App', 'Layout', 'Pricing', 'PlanCard'],
      source: { file: 'src/components/PlanCard.svelte', line: 8 }
    });
    expect(pageSource).toBe('src/pages/Pricing.svelte');

    const heading = await describeIn(page, 'h1', 'pricng');
    expect(heading.target).toMatchObject({
      kind: 'text',
      element: 'h1 (heading)',
      selectedText: 'pricng',
      components: ['App', 'Layout', 'Pricing'],
      source: { file: 'src/pages/Pricing.svelte', line: 6 }
    });
    expect(heading.pageSource).toBe('src/pages/Pricing.svelte');

    const nav = await describeIn(page, 'nav a:nth-of-type(2)');
    expect(nav.target).toMatchObject({
      element: 'a (link)',
      text: 'Pricing',
      components: ['App', 'Layout', 'Nav'],
      source: { file: 'src/components/Nav.svelte', line: 3 }
    });
    expect(nav.pageSource).toBeUndefined();

    // Svelte 4 DOM-only metadata (0-based line + char, no parent dev_stack) and SvelteKit +page.svelte route
    const svelte4 = await page.evaluate(async () => {
      const section = document.createElement('section');
      const btn = document.createElement('button');
      btn.textContent = 'Buy now';
      section.appendChild(btn);
      document.body.appendChild(section);
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (section as any).__svelte_meta = { loc: { file: 'src/routes/pricing/+page.svelte', line: 4, column: 2, char: 64 } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (btn as any).__svelte_meta = { loc: { file: 'src/lib/BuyButton.svelte', line: 0, column: 4, char: 0 } };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const res = await (window as any).LuciFeedback.describeTarget(btn);
      section.remove();
      return res;
    });
    expect(svelte4.target).toMatchObject({
      element: 'button',
      text: 'Buy now',
      components: ['Pricing', 'BuyButton'],
      source: { file: 'src/lib/BuyButton.svelte', line: 1, column: 4 }
    });
    expect(svelte4.pageSource).toBe('src/routes/pricing/+page.svelte');

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const found = await page.evaluate(() => (window as any).LuciFeedback.pageComponents(document).map((c: any) => ({ name: c.name, count: c.count })));
    expect(found[0]).toEqual({ name: 'PlanCard', count: 2 });
    await page.close();
  });

  it('B-61: LayoutPreview.changes() omits tokens on unitless and non-px values (% or flex-grow)', async () => {
    const page = await browser.newPage();
    await page.setContent('<div id="box" style="width: 100px; flex-grow: 0;"></div>');
    await page.addScriptTag({ content: bundle });

    const results = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { LayoutPreview } = (window as any).LuciFeedback;
      const el = document.getElementById('box')!;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const preview = new LayoutPreview(document, () => '#box');
      preview.set(el, 'width', '16%');
      preview.set(el, 'flex-grow', '4');
      const scale = { base: 4, tokens: new Map([[4, '--space-1'], [16, '--space-4']]) };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const changes = preview.changes(el, scale) as { property: string; token?: string }[];
      return changes;
    });

    const widthChange = results.find((c: { property: string; token?: string }) => c.property === 'width');
    const flexGrowChange = results.find((c: { property: string; token?: string }) => c.property === 'flex-grow');
    expect(widthChange?.token).toBeUndefined();
    expect(flexGrowChange?.token).toBeUndefined();

    // Now test valid px value receives the token
    const pxResults = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const { LayoutPreview } = (window as any).LuciFeedback;
      const el = document.getElementById('box')!;
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const preview = new LayoutPreview(document, () => '#box');
      preview.set(el, 'width', '16px');
      const scale = { base: 4, tokens: new Map([[4, '--space-1'], [16, '--space-4']]) };
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      return preview.changes(el, scale) as { property: string; token?: string }[];
    });
    expect(pxResults.find((c: { property: string; token?: string }) => c.property === 'width')?.token).toBe('--space-4');

    await page.close();
  });
});

describe('where items are kept (FR26, FR29)', () => {
  const item = (url: string, comment: string): NewItem => ({
    page: { url }, target: { kind: 'element', selector: 'main > button', element: 'button', text: 'Go' }, comment, intent: 'fix', priority: 'medium'
  });

  it('this browser: refs per page, sent state, answers, clearing', async () => {
    const map = new Map<string, string>();
    const b = browserBackend({ getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    await b.add(item('http://localhost:5173/pricing', 'One'));
    await b.add(item('http://localhost:5173/checkout', 'Two'));
    await b.add(item('http://localhost:5173/pricing#faq', 'Three'));
    expect((await b.list()).map(i => i.ref)).toEqual(['P1-A1', 'P1-A2', 'P2-A1']);
    const first = await b.prompt({});
    expect(first.refs).toEqual(['P1-A1', 'P1-A2', 'P2-A1']);
    expect(first.prompt).toMatch(/^# UI feedback: 2 pages, 3 items/);
    expect((await b.prompt({})).prompt).toBeNull();
    expect((await b.prompt({ includeSent: true })).refs).toHaveLength(3);
    await b.add(item('http://localhost:5173/pricing', 'Four'));
    expect((await b.prompt({})).refs).toEqual(['P1-A3']);
    expect((await b.change('P1-A1', { action: 'done' })).status).toBe('resolved');
    expect(await b.clear('done')).toEqual(['P1-A1']);
    // Survives a "reload": a new backend on the same storage
    const again = browserBackend({ getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    expect((await again.list()).map(i => i.ref)).toEqual(['P1-A2', 'P1-A3', 'P2-A1']);
  });

  it('this browser: auto-reconciles check differences on saveCheck (v0.4.1)', async () => {
    const map = new Map<string, string>();
    const b = browserBackend({ getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    const itm = await b.add({
      ...item('http://localhost:5173/pricing', 'Wrong border'),
      target: { kind: 'element', selector: '#btn', element: 'button', text: 'Go' },
      check: { design: 'button.design.md', part: 'container', property: 'border-radius', expected: '8px', actual: '4px' }
    });
    expect((await b.list())[0]!.status).toBe('pending');
    const res = await b.saveCheck!({
      design: '.luci/design/button.design.md', label: 'button', selector: '#btn', page: 'http://localhost:5173/pricing', checkedAt: '2026-11-15T12:00:00Z', matches: 10,
      differences: []
    });
    expect(res.resolved).toEqual([itm.ref]);
    expect((await b.list())[0]!.status).toBe('resolved');
  });

  it('B-67: reconcileWithCheck requires matching selector and route (FeedbackStore & browserBackend)', async () => {
    // 1. BrowserBackend
    const map = new Map<string, string>();
    const b = browserBackend({ getItem: k => map.get(k) ?? null, setItem: (k, v) => { map.set(k, v); } });
    const pricingNote = await b.add({
      ...item('http://localhost:5173/pricing', 'Failing button on pricing'),
      target: { kind: 'element', selector: 'button.cta', element: 'button', text: 'Sign up' },
      check: { design: 'button.design.md', part: 'container', property: 'border-radius', expected: '8px', actual: '4px' }
    });

    // Check on /home (unrelated route)
    const resHome = await b.saveCheck!({
      design: '.luci/design/button.design.md', label: 'button', selector: 'button.cta', page: 'http://localhost:5173/home', checkedAt: '2026-11-20T12:00:00Z', matches: 10,
      differences: []
    });
    expect(resHome.resolved ?? []).not.toContain(pricingNote.ref);
    expect((await b.list()).find(i => i.ref === pricingNote.ref)!.status).toBe('pending');

    // Check on /pricing for different selector
    const resWrongSel = await b.saveCheck!({
      design: '.luci/design/button.design.md', label: 'button', selector: 'button.other', page: 'http://localhost:5173/pricing', checkedAt: '2026-11-20T12:00:00Z', matches: 10,
      differences: []
    });
    expect(resWrongSel.resolved ?? []).not.toContain(pricingNote.ref);
    expect((await b.list()).find(i => i.ref === pricingNote.ref)!.status).toBe('pending');

    // Check on /pricing matching selector
    const resMatch = await b.saveCheck!({
      design: '.luci/design/button.design.md', label: 'button', selector: 'button.cta', page: 'http://localhost:5173/pricing', checkedAt: '2026-11-20T12:00:00Z', matches: 10,
      differences: []
    });
    expect(resMatch.resolved).toContain(pricingNote.ref);
    expect((await b.list()).find(i => i.ref === pricingNote.ref)!.status).toBe('resolved');

    // 2. FeedbackStore in project
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    const store = new FeedbackStore(dir);
    const storeItem = store.add({
      page: { url: 'http://localhost:5173/pricing', route: '/pricing' },
      target: { kind: 'element', selector: 'button.cta', element: 'button', text: 'Sign up' },
      comment: 'Failing button on pricing',
      intent: 'fix',
      priority: 'medium',
      check: { design: 'button.design.md', part: 'container', property: 'border-radius', expected: '8px', actual: '4px' }
    });
    const sHome = store.reconcileWithCheck({
      design: '.luci/design/button.design.md', label: 'button', selector: 'button.cta', page: 'http://localhost:5173/home', checkedAt: '2026-11-20T12:00:00Z', matches: 10, differences: []
    });
    expect(sHome.resolved).not.toContain(storeItem.ref);
    expect(store.get(storeItem.ref)!.status).toBe('pending');

    const sMatch = store.reconcileWithCheck({
      design: '.luci/design/button.design.md', label: 'button', selector: 'button.cta', page: 'http://localhost:5173/pricing', checkedAt: '2026-11-20T12:00:00Z', matches: 10, differences: []
    });
    expect(sMatch.resolved).toContain(storeItem.ref);
    expect(store.get(storeItem.ref)!.status).toBe('resolved');
  });

  it('the project, through luci serve: the same items the agent can read', async () => {
    const dir = tempProject({ 'package.json': JSON.stringify({ name: 'shop' }) });
    await initProject(dir, { registry: new SkillRegistry({ user: false }) });
    const bridge = await startBridge({ projectDir: dir, port: 0 });
    try {
      // Node's fetch sends no Origin; the browser path is covered by the toolbar tests
      const b = bridgeBackend(bridge.url);
      expect(b.kind).toBe('project');
      await b.add(item('http://localhost:5173/pricing', 'One'));
      expect(new FeedbackStore(dir).list().map(i => i.comment)).toEqual(['One']);
      expect((await b.change('P1-A1', { action: 'done' })).status).toBe('resolved');
      expect(new FeedbackStore(dir).get('P1-A1')!.status).toBe('resolved');
      await expect(b.change('P9-A9', { action: 'reopen' })).rejects.toThrow(/No feedback item P9-A9/);
    } finally {
      await bridge.close();
    }
    await expect(bridgeBackend(bridge.url).list()).rejects.toThrow(/not reachable/);
  });
});
