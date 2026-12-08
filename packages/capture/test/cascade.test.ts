/// <reference lib="dom" />
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Browser, Page } from 'playwright';
import { captureBundle, launch } from './browser.js';

let browser: Browser;
let bundle: string;
let originA: string;
let originB: string;
let serverA: http.Server;
let serverB: http.Server;

function startServer(handler: http.RequestListener, host: string): Promise<{ server: http.Server; origin: string }> {
  const server = http.createServer(handler);
  return new Promise(resolve => {
    server.listen(0, host, () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, origin: `http://${host}:${port}` });
    });
  });
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise(resolve => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

beforeAll(async () => {
  const [b, code, a, x] = await Promise.all([
    launch(),
    captureBundle(),
    startServer((req, res) => {
      if (req.url === '/styles/card.css') {
        res.writeHead(200, { 'content-type': 'text/css' });
        res.end('.linked-box { color: rgb(220, 38, 38); }');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><head></head><body></body></html>');
    }, '127.0.0.1'),
    startServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/css' });
      res.end('.cross { color: rgb(16, 185, 129); }');
    }, 'localhost')
  ]);
  browser = b;
  bundle = code;
  serverA = a.server;
  originA = a.origin;
  serverB = x.server;
  originB = x.origin;
}, 60_000);

afterAll(async () => {
  await browser?.close();
  await Promise.all([closeServer(serverA), closeServer(serverB)]);
});

async function openPage(html: string): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(originA);
  await page.setContent(html);
  await page.addScriptTag({ content: bundle });
  return page;
}

describe('cascade reader (dom.ts / cascade.ts)', () => {
  it('respects @layer order (unlayered beats layered; later layer wins; !important reverses layers)', async () => {
    const page = await openPage(`
      <style>
        @layer base, utilities;
        @layer utilities {
          #target.btn.primary { color: rgb(37, 99, 235); background-color: rgb(37, 99, 235) !important; }
          .btn { border-bottom-color: rgb(37, 99, 235); }
        }
        @layer base {
          #target.btn.primary { border-bottom-color: rgb(220, 38, 38); }
          .btn { color: rgb(100, 100, 100); background-color: rgb(22, 163, 74) !important; border-top-color: rgb(1, 2, 3); }
          @layer inner {
            .btn { border-top-color: rgb(9, 9, 9); }
          }
        }
        .btn { color: rgb(220, 38, 38); background-color: rgb(0, 0, 0) !important; }
      </style>
      <button id="target" class="btn primary">Save</button>
    `);

    const result = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const el = document.getElementById('target')!;
      const m = matches.get(el) ?? [];
      return {
        color: L.authoredValue(el, 'color', m),
        bg: L.authoredValue(el, 'background-color', m),
        borderTop: L.authoredValue(el, 'border-top-color', m),
        borderBottom: L.authoredValue(el, 'border-bottom-color', m)
      };
    });

    // Unlayered .btn beats layered #target.btn.primary
    expect(result.color).toBe('rgb(220, 38, 38)');
    // !important reverses layers: earlier @layer base beats @layer utilities and unlayered
    expect(result.bg).toBe('rgb(22, 163, 74)');
    // Direct rule in @layer base beats nested @layer base.inner in normal cascade
    expect(result.borderTop).toBe('rgb(1, 2, 3)');
    // Later layer (@layer utilities) beats earlier layer (@layer base) in normal cascade despite lower selector specificity
    expect(result.borderBottom).toBe('rgb(37, 99, 235)');
    await page.close();
  });

  it('includes @container rules only when matching, and marks unsupported @container conditions unreadable', async () => {
    const page = await openPage(`
      <style>
        .wide { container-type: inline-size; container-name: sidebar; width: 520px; }
        .narrow { container-type: inline-size; container-name: cardbox; width: 240px; }
        .card { padding: 12px; }
        @container (min-width: 400px) {
          .card { padding: 24px; }
        }
        @container sidebar (width >= 500px) {
          .card { color: rgb(15, 98, 254); }
        }
        @container cardbox (width >= 500px) {
          .card { color: rgb(220, 38, 38); }
        }
        @container style(--mode: dark) {
          .styled { color: rgb(255, 255, 255); }
        }
      </style>
      <div class="wide"><div id="wide-card" class="card">Wide</div></div>
      <div class="narrow"><div id="narrow-card" class="card">Narrow</div></div>
      <div class="wide"><div id="style-query" class="styled">Dark</div></div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const wide = document.getElementById('wide-card')!;
      const narrow = document.getElementById('narrow-card')!;
      const styled = document.getElementById('style-query')!;
      return {
        widePadding: L.resolveAuthoredValue(wide, 'padding-top', matches.get(wide) ?? [], { allReadable: state.allReadable }),
        wideColor: L.resolveAuthoredValue(wide, 'color', matches.get(wide) ?? [], { allReadable: state.allReadable }),
        narrowPadding: L.resolveAuthoredValue(narrow, 'padding-top', matches.get(narrow) ?? [], { allReadable: state.allReadable }),
        narrowColor: L.resolveAuthoredValue(narrow, 'color', matches.get(narrow) ?? [], { allReadable: state.allReadable }),
        styledColor: L.resolveAuthoredValue(styled, 'color', matches.get(styled) ?? [], { allReadable: state.allReadable })
      };
    });

    expect(res.widePadding).toMatchObject({ status: 'declared', value: '24px' });
    expect(res.wideColor).toMatchObject({ status: 'declared', value: 'rgb(15, 98, 254)' });
    expect(res.narrowPadding).toMatchObject({ status: 'declared', value: '12px' });
    expect(res.narrowColor).toEqual({ status: 'none' });
    expect(res.styledColor).toEqual({ status: 'unreadable' });
    await page.close();
  });

  it('unpacks inset, grid-template, and grid shorthands with var() and marks ambiguous var() unreadable', async () => {
    const page = await openPage(`
      <style>
        .inset-box { position: absolute; inset: var(--y) 16px 8px var(--x); }
        .grid-tpl { display: grid; grid-template: "head head" var(--row-h) / 200px var(--col-w); }
        .grid-auto { display: grid; grid: auto-flow dense var(--row-track) / var(--cols); }
        .grid-ambig-tpl { display: grid; grid-template: var(--layout); }
        .grid-ambig-grid { display: grid; grid: var(--whole); }
      </style>
      <div id="i" class="inset-box"></div>
      <div id="gt" class="grid-tpl"></div>
      <div id="ga" class="grid-auto"></div>
      <div id="gx-tpl" class="grid-ambig-tpl"></div>
      <div id="gx-grid" class="grid-ambig-grid"></div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const get = (id: string, prop: string) => {
        const el = document.getElementById(id)!;
        return L.resolveAuthoredValue(el, prop, matches.get(el) ?? [], { allReadable: state.allReadable });
      };
      return {
        top: get('i', 'top'),
        right: get('i', 'right'),
        bottom: get('i', 'bottom'),
        left: get('i', 'left'),
        gtAreas: get('gt', 'grid-template-areas'),
        gtRows: get('gt', 'grid-template-rows'),
        gtCols: get('gt', 'grid-template-columns'),
        gaFlow: get('ga', 'grid-auto-flow'),
        gaRows: get('ga', 'grid-auto-rows'),
        gaCols: get('ga', 'grid-template-columns'),
        gxRows: get('gx-tpl', 'grid-template-rows'),
        gxCols: get('gx-tpl', 'grid-template-columns'),
        gxTplFull: get('gx-tpl', 'grid-template'),
        gxGridCols: get('gx-grid', 'grid-template-columns'),
        gxGridFull: get('gx-grid', 'grid')
      };
    });

    expect(res.top).toMatchObject({ status: 'declared', value: 'var(--y)' });
    expect(res.right).toMatchObject({ status: 'declared', value: '16px' });
    expect(res.bottom).toMatchObject({ status: 'declared', value: '8px' });
    expect(res.left).toMatchObject({ status: 'declared', value: 'var(--x)' });

    expect(res.gtAreas).toMatchObject({ status: 'declared', value: '"head head"' });
    expect(res.gtRows).toMatchObject({ status: 'declared', value: 'var(--row-h)' });
    expect(res.gtCols).toMatchObject({ status: 'declared', value: '200px var(--col-w)' });

    expect(res.gaFlow).toMatchObject({ status: 'declared', value: 'row dense' });
    expect(res.gaRows).toMatchObject({ status: 'declared', value: 'var(--row-track)' });
    expect(res.gaCols).toMatchObject({ status: 'declared', value: 'var(--cols)' });

    expect(res.gxRows).toEqual({ status: 'unreadable' });
    expect(res.gxCols).toEqual({ status: 'unreadable' });
    expect(res.gxTplFull).toMatchObject({ status: 'declared', value: 'var(--layout)' });
    expect(res.gxGridCols).toEqual({ status: 'unreadable' });
    expect(res.gxGridFull).toMatchObject({ status: 'declared', value: 'var(--whole)' });
    await page.close();
  });

  it('tracks rule source stylesheet provenance, rule text, and element-declared --* custom properties', async () => {
    const page = await openPage(`
      <link rel="stylesheet" href="${originA}/styles/card.css" />
      <style data-vite-dev-id="/src/Sidebar.css">
        .layout { --accent: red; padding: 16px; }
      </style>
      <div id="layout" class="layout linked-box" style="--local-gap: 8px;">Hi</div>
    `);

    await page.waitForFunction(() => document.styleSheets.length >= 2);
    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const el = document.getElementById('layout')!;
      const elMatches = matches.get(el) ?? [];
      const custom = L.declaredCustomProperties(el, elMatches, { allReadable: state.allReadable });
      const padding = L.resolveAuthoredValue(el, 'padding-top', elMatches, { allReadable: state.allReadable });
      const color = L.resolveAuthoredValue(el, 'color', elMatches, { allReadable: state.allReadable });
      return {
        allReadable: state.allReadable,
        sheetRulesKeys: Object.keys(state.sheetRules ?? {}),
        accent: custom['--accent'],
        localGap: custom['--local-gap'],
        paddingSheet: padding.match?.sheetId,
        paddingRule: padding.match?.ruleText,
        colorSheet: color.match?.sheetId
      };
    });

    expect(res.allReadable).toBe(true);
    expect(res.sheetRulesKeys).toContain('/src/Sidebar.css');
    expect(res.sheetRulesKeys).toContain(`${originA}/styles/card.css`);
    expect(res.accent.status).toBe('declared');
    expect(res.accent.value).toBe('red');
    expect(res.accent.match?.sheetId).toBe('/src/Sidebar.css');
    expect(res.accent.match?.ruleText).toContain('.layout');
    expect(res.accent.match?.ruleText).toContain('--accent: red');
    expect(res.localGap).toEqual({ status: 'declared', value: '8px', inline: true });
    expect(res.paddingSheet).toBe('/src/Sidebar.css');
    expect(res.colorSheet).toBe(`${originA}/styles/card.css`);
    await page.close();
  });

  it('distinguishes allReadable "no declaration" from unreadable cross-origin sheets and supports chunked matching', async () => {
    const cleanPage = await openPage(`
      <style>.box { color: rgb(17, 24, 39); }</style>
      <div id="box" class="box">Clean</div>
    `);
    const clean = await cleanPage.evaluate(async () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const el = document.getElementById('box')!;
      const syncMap = L.matchRules(document, { allReadable: true, order: 0 });
      const chunkMap = await L.matchRulesChunked(document, state, { chunkMs: 10 });
      return {
        allReadable: state.allReadable,
        syncColor: L.resolveAuthoredValue(el, 'color', syncMap.get(el) ?? [], { allReadable: true }),
        chunkColor: L.resolveAuthoredValue(el, 'color', chunkMap.get(el) ?? [], { allReadable: state.allReadable }),
        noDeclWidth: L.resolveAuthoredValue(el, 'width', chunkMap.get(el) ?? [], { allReadable: state.allReadable })
      };
    });
    expect(clean.allReadable).toBe(true);
    expect(clean.syncColor.value).toBe('rgb(17, 24, 39)');
    expect(clean.chunkColor.value).toBe('rgb(17, 24, 39)');
    expect(clean.noDeclWidth).toEqual({ status: 'none' });
    await cleanPage.close();

    // Cross-origin stylesheet marks allReadable = false -> undeclared property becomes 'unreadable'
    const crossPage = await openPage(`
      <link rel="stylesheet" href="${originB}/cross.css" />
      <style>.local { color: rgb(17, 24, 39); }</style>
      <div id="cross" class="cross local">Cross</div>
    `);
    await crossPage.waitForFunction(() => document.styleSheets.length >= 2);
    const cross = await crossPage.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const el = document.getElementById('cross')!;
      return {
        allReadable: state.allReadable,
        localColor: L.resolveAuthoredValue(el, 'color', matches.get(el) ?? [], { allReadable: state.allReadable }),
        widthResult: L.resolveAuthoredValue(el, 'width', matches.get(el) ?? [], { allReadable: state.allReadable })
      };
    });
    expect(cross.allReadable).toBe(false);
    expect(cross.localColor).toMatchObject({ status: 'declared', value: 'rgb(17, 24, 39)' });
    expect(cross.widthResult).toEqual({ status: 'unreadable' });
    await crossPage.close();
  });

  it('unpacks border-*-width and border-*-style from border shorthands with var(), returning null when inseparable', async () => {
    const page = await openPage(`
      <style>
        .card-border { border: 2px solid var(--border); }
        .top-border { border-top: 3px dashed var(--accent); }
        .longhand-shorthands { border-width: var(--bw) 4px; border-style: solid dotted; }
        .ambig-all { border: var(--x); }
        .ambig-style { border: 1px var(--x); }
        .ambig-width { border: solid var(--x); }
      </style>
      <div id="card" class="card-border"></div>
      <div id="top" class="top-border"></div>
      <div id="lh" class="longhand-shorthands"></div>
      <div id="aa" class="ambig-all"></div>
      <div id="as" class="ambig-style"></div>
      <div id="aw" class="ambig-width"></div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: { allReadable: boolean; order: number; sheetRules?: Record<string, string[]> } = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const detail = (id: string, prop: string) => {
        const el = document.getElementById(id)!;
        const m = matches.get(el) ?? [];
        return m.length > 0 ? L.declaredDetailed(m[0]!.style, prop) : null;
      };
      const authored = (id: string, prop: string) => {
        const el = document.getElementById(id)!;
        return L.resolveAuthoredValue(el, prop, matches.get(el) ?? [], { allReadable: state.allReadable });
      };
      return {
        cardTopW: detail('card', 'border-top-width'),
        cardRightW: detail('card', 'border-right-width'),
        cardBottomS: detail('card', 'border-bottom-style'),
        cardLeftS: detail('card', 'border-left-style'),
        cardTopC: detail('card', 'border-top-color'),
        authoredCardW: authored('card', 'border-top-width'),
        authoredCardS: authored('card', 'border-top-style'),
        topW: detail('top', 'border-top-width'),
        topS: detail('top', 'border-top-style'),
        lhTopW: detail('lh', 'border-top-width'),
        lhRightW: detail('lh', 'border-right-width'),
        lhTopS: detail('lh', 'border-top-style'),
        lhRightS: detail('lh', 'border-right-style'),
        aaW: detail('aa', 'border-top-width'),
        aaS: detail('aa', 'border-top-style'),
        asW: detail('as', 'border-top-width'),
        asS: detail('as', 'border-top-style'),
        awW: detail('aw', 'border-top-width'),
        awS: detail('aw', 'border-top-style')
      };
    });

    expect(res.cardTopW).toEqual({ status: 'declared', value: '2px', important: false });
    expect(res.cardRightW).toEqual({ status: 'declared', value: '2px', important: false });
    expect(res.cardBottomS).toEqual({ status: 'declared', value: 'solid', important: false });
    expect(res.cardLeftS).toEqual({ status: 'declared', value: 'solid', important: false });
    expect(res.cardTopC).toEqual({ status: 'declared', value: 'var(--border)', important: false });
    expect(res.authoredCardW).toMatchObject({ status: 'declared', value: '2px' });
    expect(res.authoredCardS).toMatchObject({ status: 'declared', value: 'solid' });

    expect(res.topW).toEqual({ status: 'declared', value: '3px', important: false });
    expect(res.topS).toEqual({ status: 'declared', value: 'dashed', important: false });

    expect(res.lhTopW).toEqual({ status: 'declared', value: 'var(--bw)', important: false });
    expect(res.lhRightW).toEqual({ status: 'declared', value: '4px', important: false });
    expect(res.lhTopS).toEqual({ status: 'declared', value: 'solid', important: false });
    expect(res.lhRightS).toEqual({ status: 'declared', value: 'dotted', important: false });

    expect(res.aaW).toBeNull();
    expect(res.aaS).toBeNull();
    expect(res.asW).toEqual({ status: 'declared', value: '1px', important: false });
    expect(res.asS).toBeNull();
    expect(res.awW).toBeNull();
    expect(res.awS).toEqual({ status: 'declared', value: 'solid', important: false });
    await page.close();
  });
});
