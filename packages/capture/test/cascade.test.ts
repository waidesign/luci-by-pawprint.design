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

  it('A1: collects winning untraced declarations and ::before/::after pseudo-elements while skipping traced, excluded, and :hover rules', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .item {
          flex: 1;
          padding: 12px;
          color: rgb(17, 24, 39);
          text-decoration: underline wavy rgb(220, 38, 38);
          cursor: pointer;
          pointer-events: none;
          user-select: none;
          touch-action: manipulation;
          transition: opacity 200ms ease;
          will-change: transform;
          filter: blur(2px);
          outline: 2px solid rgb(185, 28, 28);
          margin-block: 16px 8px;
        }
        #item-override {
          outline: none;
        }
        .item::before {
          content: "New";
          color: rgb(37, 99, 235);
          cursor: pointer;
        }
        .item:hover::before {
          content: "Hover";
        }
      </style>
      <div id="item-normal" class="item">Normal</div>
      <div id="item-override" class="item">Overridden</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: {
        allReadable: boolean;
        order: number;
        sheetRules?: Record<string, string[]>;
        collectPseudos?: boolean;
        pseudoMatches?: Map<Element, Map<string, unknown[]>>;
      } = { allReadable: true, order: 0, collectPseudos: true };
      const matches = L.matchRules(document, state);
      const skipElement = new Set([
        'width', 'height', 'min-width', 'max-width', 'min-height', 'max-height',
        'padding-top', 'padding-right', 'padding-bottom', 'padding-left',
        'margin-top', 'margin-right', 'margin-bottom', 'margin-left',
        'position', 'top', 'right', 'bottom', 'left', 'inset', 'inset-block', 'inset-inline',
        'transform', 'translate', 'z-index',
        'grid-template-columns', 'grid-template-rows', 'grid-template-areas', 'grid-template', 'grid',
        'flex-grow', 'flex-shrink', 'flex-basis',
        'color', 'background-color', 'background-image', 'opacity', 'box-shadow',
        'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color',
        'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
        'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
        'border-top-left-radius', 'border-top-right-radius', 'border-bottom-right-radius', 'border-bottom-left-radius',
        'font-family', 'font-size', 'font-weight', 'font-style', 'line-height', 'letter-spacing',
        'text-align', 'text-transform', 'text-decoration-line',
        'gap', 'row-gap', 'column-gap', 'display', 'flex-direction', 'flex-wrap', 'align-items', 'justify-content', 'visibility',
        'cursor', 'pointer-events', 'user-select', 'touch-action',
        'transition', 'transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay', 'transition-behavior',
        'will-change'
      ]);
      const skipPseudo = new Set([
        'cursor', 'pointer-events', 'user-select', 'touch-action',
        'transition', 'transition-property', 'transition-duration', 'transition-timing-function', 'transition-delay', 'transition-behavior',
        'will-change'
      ]);

      const read = (id: string) => {
        const el = document.getElementById(id)!;
        const untraced = L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipElement, allReadable: state.allReadable });
        const pseudos: Record<string, unknown> = {};
        const pMap = state.pseudoMatches?.get(el);
        if (pMap) {
          for (const [pseudo, pMatches] of pMap.entries()) {
            const pRes = L.collectUntracedProperties(null, pMatches, { skipProps: skipPseudo, allReadable: state.allReadable, pseudoName: pseudo });
            for (const [prop, val] of Object.entries(pRes)) {
              pseudos[`${pseudo}::${prop}`] = val;
            }
          }
        }
        return { untraced, pseudos };
      };
      return { normal: read('item-normal'), overridden: read('item-override') };
    });

    // Traced (flex, padding, color, text-decoration-line) and excluded (cursor, pointer-events, user-select, touch-action, transition*, will-change) are omitted
    const normalKeys = Object.keys(res.normal.untraced);
    expect(normalKeys).not.toContain('flex');
    expect(normalKeys).not.toContain('flex-grow');
    expect(normalKeys).not.toContain('padding-top');
    expect(normalKeys).not.toContain('color');
    expect(normalKeys).not.toContain('text-decoration-line');
    expect(normalKeys).not.toContain('cursor');
    expect(normalKeys).not.toContain('pointer-events');
    expect(normalKeys).not.toContain('user-select');
    expect(normalKeys).not.toContain('touch-action');
    expect(normalKeys).not.toContain('transition-duration');
    expect(normalKeys).not.toContain('will-change');

    // Untraced properties ARE captured
    expect(res.normal.untraced['filter']).toMatchObject({ status: 'declared', value: 'blur(2px)' });
    expect(res.normal.untraced['outline-width']).toMatchObject({ status: 'declared', value: '2px' });
    expect(res.normal.untraced['outline-style']).toMatchObject({ status: 'declared', value: 'solid' });
    expect(res.normal.untraced['text-decoration-style']).toMatchObject({ status: 'declared', value: 'wavy' });
    expect(res.normal.untraced['margin-block-start']).toMatchObject({ status: 'declared', value: '16px' });
    expect(res.normal.untraced['margin-block-end']).toMatchObject({ status: 'declared', value: '8px' });

    // Overridden #item-override wins outline-style: none, not .item's solid
    expect(res.overridden.untraced['outline-style']).toMatchObject({ status: 'declared', value: 'none' });

    // ::before captured without :hover::before and without cursor
    expect(res.normal.pseudos['::before::content']).toMatchObject({ status: 'declared', value: '"New"' });
    expect(res.normal.pseudos['::before::color']).toMatchObject({ status: 'declared', value: 'rgb(37, 99, 235)' });
    expect(res.normal.pseudos['::before::cursor']).toBeUndefined();
    await page.close();
  });

  it('A1: keeps winning initial when overriding another rule or inline style, while still dropping standalone shorthand initials', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Button.css">
        .btn { filter: blur(2px); }
      </style>
      <style data-vite-dev-id="/src/Card.css">
        .card .btn { filter: initial; }
        .bg-only, .bg-dup { background: red; }
        .bg-two { background: blue; }
      </style>
      <div class="card">
        <button id="btn-override" class="btn">Override</button>
      </div>
      <button id="btn-inline" class="btn" style="filter: initial">Inline</button>
      <div id="bg-only" class="bg-only bg-dup">BG</div>
      <div id="bg-two" class="bg-only bg-two">BG2</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const skipElement = new Set([
        'color', 'background-color', 'background-image'
      ]);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipElement, allReadable: state.allReadable });
      };
      return {
        ruleOverride: read('btn-override'),
        inlineOverride: read('btn-inline'),
        bgOnly: read('bg-only'),
        bgTwo: read('bg-two')
      };
    });

    expect(res.ruleOverride['filter']).toMatchObject({ status: 'declared', value: 'initial' });
    expect(res.inlineOverride['filter']).toMatchObject({ status: 'declared', value: 'initial', inline: true });
    expect(Object.keys(res.bgOnly)).toEqual([]);
    expect(Object.keys(res.bgTwo)).toEqual([]);
    await page.close();
  });

  it('wave 3 A10: the defaults Chrome 159 and later report for the parts `background: red` did not set are not set values, unless they override another rule', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .plain, .over {
          background-color: red;
          background-image: none;
          background-position: 0% 0%;
          background-size: auto;
          background-repeat: repeat;
          background-attachment: scroll;
          background-origin: padding-box;
          background-clip: border-box;
        }
      </style>
      <style data-vite-dev-id="/src/Hero.css">
        div.cover { background-image: linear-gradient(red, blue); background-size: cover; }
        div.cover.over.reset { background-image: none; background-size: auto; }
      </style>
      <div id="plain" class="plain">Plain</div>
      <div id="over" class="over cover reset">Over</div>
    `);
    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: new Set(['background-color']), allReadable: state.allReadable });
      };
      return { plain: read('plain'), over: read('over') };
    });
    expect(Object.keys(res.plain)).toEqual([]);
    expect(Object.keys(res.over).sort()).toEqual(['background-image', 'background-size']);
    expect(res.over['background-image']).toMatchObject({ status: 'declared', value: 'none' });
    expect(res.over['background-size']).toMatchObject({ status: 'declared', value: 'auto' });
    await page.close();
  });

  it('A1: filters pseudo-elements to hosts where they can show (winning content for ::before/::after, form fields, scrollbar, details-marker, progress, meter, dialog)', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/index.css">
        *, ::before, ::after, ::backdrop, ::file-selector-button {
          box-sizing: border-box;
          margin: 0;
        }
        ::placeholder { opacity: 0.7; }
        ::file-selector-button { margin-inline-end: 4px; }
        ::-webkit-input-placeholder { opacity: 0.6; }
        ::-webkit-inner-spin-button { appearance: none; }
        ::-webkit-search-decoration { appearance: none; }
        ::-webkit-date-and-time-value { min-height: 1.5em; }
        ::-webkit-datetime-edit-text { color: rgb(17, 24, 39); }
        ::-webkit-calendar-picker-indicator { opacity: 0.5; }
        ::-webkit-slider-thumb { width: 14px; }
        ::-webkit-file-upload-button { opacity: 0.8; }
        ::-webkit-color-swatch { opacity: 0.9; }
        ::-webkit-scrollbar-thumb { background-color: rgb(100, 116, 139); }
        ::-webkit-details-marker { color: rgb(220, 38, 38); }
        ::-webkit-progress-value { background-color: rgb(37, 99, 235); }
        ::-webkit-meter-optimum-value { background-color: rgb(22, 163, 74); }
        ::backdrop { background-color: rgba(0, 0, 0, 0.5); }
        li::marker, summary::marker, .list-div::marker { color: rgb(185, 28, 28); }
        .with-before::before { content: "*"; color: rgb(37, 99, 235); }
        .with-empty-after::after { content: ""; display: block; width: 4px; }
        .none-before::before { content: none; color: rgb(37, 99, 235); }
        .normal-before::before { content: normal; color: rgb(37, 99, 235); }
        .overridden-none::before { content: none; }
      </style>
      <div id="plain-div">Plain</div>
      <button id="plain-btn" type="button">Btn</button>
      <div id="before-div" class="with-before">Before</div>
      <div id="after-div" class="with-empty-after">After</div>
      <div id="none-div" class="none-before">None</div>
      <div id="normal-div" class="normal-before">Normal</div>
      <div id="overridden-div" class="with-before overridden-none">Overridden</div>
      <input id="field-input" type="text" placeholder="Type">
      <textarea id="field-textarea"></textarea>
      <select id="field-select"><option>A</option></select>
      <dialog id="dlg">Modal</dialog>
      <details><summary id="summary-el">Sum</summary>Body</details>
      <progress id="prog" value="0.5" max="1"></progress>
      <meter id="mtr" value="0.5" min="0" max="1"></meter>
      <ul><li id="list-item">Item</li></ul>
      <div id="list-div" class="list-div" style="display: list-item">Div Item</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: {
        allReadable: boolean;
        order: number;
        collectPseudos?: boolean;
        pseudoMatches?: Map<Element, Map<string, unknown[]>>;
      } = { allReadable: true, order: 0, collectPseudos: true };
      L.matchRules(document, state);
      const skipPseudo = new Set(['cursor']);
      const pseudosOf = (id: string) => {
        const el = document.getElementById(id)!;
        const pMap = state.pseudoMatches?.get(el);
        const out: Record<string, unknown> = {};
        if (!pMap) return out;
        for (const [pseudo, pMatches] of pMap.entries()) {
          const pRes = L.collectUntracedProperties(null, pMatches, {
            skipProps: skipPseudo,
            allReadable: state.allReadable,
            pseudoName: pseudo
          });
          for (const [prop, val] of Object.entries(pRes)) {
            out[`${pseudo}::${prop}`] = val;
          }
        }
        return out;
      };
      return {
        plainDiv: Object.keys(pseudosOf('plain-div')),
        plainBtn: Object.keys(pseudosOf('plain-btn')),
        beforeDiv: pseudosOf('before-div'),
        afterDiv: pseudosOf('after-div'),
        noneDiv: Object.keys(pseudosOf('none-div')),
        normalDiv: Object.keys(pseudosOf('normal-div')),
        overriddenDiv: Object.keys(pseudosOf('overridden-div')),
        fieldInput: Object.keys(pseudosOf('field-input')),
        fieldTextarea: Object.keys(pseudosOf('field-textarea')),
        fieldSelect: Object.keys(pseudosOf('field-select')),
        dlg: Object.keys(pseudosOf('dlg')),
        summaryEl: Object.keys(pseudosOf('summary-el')),
        prog: Object.keys(pseudosOf('prog')),
        mtr: Object.keys(pseudosOf('mtr')),
        listItem: Object.keys(pseudosOf('list-item')),
        listDiv: Object.keys(pseudosOf('list-div'))
      };
    });

    // Global ::-webkit-scrollbar* attaches to any element, while disabled ::before/::after & form/dialog/etc. stay filtered
    expect(res.plainDiv).toEqual(['::-webkit-scrollbar-thumb::background-color']);
    expect(res.plainBtn).toEqual(['::-webkit-scrollbar-thumb::background-color']);
    expect(res.noneDiv).toEqual(['::-webkit-scrollbar-thumb::background-color']);
    expect(res.normalDiv).toEqual(['::-webkit-scrollbar-thumb::background-color']);
    expect(res.overriddenDiv).toEqual(['::-webkit-scrollbar-thumb::background-color']);

    // Active ::before and ::after (including content: "") are collected
    expect(res.beforeDiv['::before::content']).toMatchObject({ status: 'declared', value: '"*"' });
    expect(res.beforeDiv['::before::color']).toMatchObject({ status: 'declared', value: 'rgb(37, 99, 235)' });
    expect(res.afterDiv['::after::content']).toMatchObject({ status: 'declared', value: '""' });
    expect(res.afterDiv['::after::width']).toMatchObject({ status: 'declared', value: '4px' });

    // Form fields receive form-field pseudo-elements + scrollbar (not ::backdrop, ::-webkit-details-marker, progress, meter)
    for (const keys of [res.fieldInput, res.fieldTextarea, res.fieldSelect]) {
      expect(keys).toContain('::placeholder::opacity');
      expect(keys).toContain('::file-selector-button::margin-inline-end');
      expect(keys).toContain('::-webkit-input-placeholder::opacity');
      expect(keys).toContain('::-webkit-inner-spin-button::appearance');
      expect(keys).toContain('::-webkit-search-decoration::appearance');
      expect(keys).toContain('::-webkit-date-and-time-value::min-height');
      expect(keys).toContain('::-webkit-datetime-edit-text::color');
      expect(keys).toContain('::-webkit-calendar-picker-indicator::opacity');
      expect(keys).toContain('::-webkit-slider-thumb::width');
      expect(keys).toContain('::-webkit-file-upload-button::opacity');
      expect(keys).toContain('::-webkit-color-swatch::opacity');
      expect(keys).toContain('::-webkit-scrollbar-thumb::background-color');
      expect(keys.some(k =>
        k.startsWith('::backdrop::')
        || k.startsWith('::-webkit-details-marker::')
        || k.startsWith('::-webkit-progress-')
        || k.startsWith('::-webkit-meter-')
      )).toBe(false);
    }

    // Dialog receives ::backdrop + scrollbar (not form fields)
    expect(res.dlg).toContain('::backdrop::background-color');
    expect(res.dlg.some(k => k.startsWith('::placeholder::') || k.startsWith('::-webkit-search-') || k.startsWith('::-webkit-details-marker::'))).toBe(false);

    // Summary receives ::-webkit-details-marker and ::marker
    expect(res.summaryEl).toContain('::-webkit-details-marker::color');
    expect(res.summaryEl).toContain('::marker::color');

    // Progress and meter receive their respective pseudo-elements only
    expect(res.prog).toContain('::-webkit-progress-value::background-color');
    expect(res.prog.some(k => k.startsWith('::-webkit-meter-'))).toBe(false);
    expect(res.mtr).toContain('::-webkit-meter-optimum-value::background-color');
    expect(res.mtr.some(k => k.startsWith('::-webkit-progress-'))).toBe(false);

    // List item and div.list-div both pass ::marker through cascade.ts (blinkWatcher.ts filters by display)
    expect(res.listItem).toContain('::marker::color');
    expect(res.listDiv).toContain('::marker::color');
    await page.close();
  });

  it('skips reset-only border-image-* defaults expanded from border shorthand unless overriding a real border-image', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .b-single { border: 2px solid rgb(0, 0, 0); }
        .b-two { border: 1px solid rgb(200, 200, 200); }
        .b-img { border-image-source: url("data:image/gif;base64,R0lGODlhAQABAAAAACw="); border-image-slice: 10; }
        .b-img.b-reset { border: 2px solid rgb(0, 0, 0); }
      </style>
      <div id="b-single" class="b-single">Single</div>
      <div id="b-stacked" class="b-two b-single">Stacked</div>
      <div id="b-img" class="b-img">Image</div>
      <div id="b-reset" class="b-img b-reset">Reset</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const skipBorder = new Set([
        'border-top-width', 'border-right-width', 'border-bottom-width', 'border-left-width',
        'border-top-style', 'border-right-style', 'border-bottom-style', 'border-left-style',
        'border-top-color', 'border-right-color', 'border-bottom-color', 'border-left-color'
      ]);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipBorder, allReadable: state.allReadable });
      };
      return {
        single: read('b-single'),
        stacked: read('b-stacked'),
        img: read('b-img'),
        reset: read('b-reset')
      };
    });

    expect(Object.keys(res.single)).toEqual([]);
    expect(Object.keys(res.stacked)).toEqual([]);
    expect(Object.keys(res.img)).toContain('border-image-source');
    expect(Object.keys(res.reset)).toContain('border-image-source');
    await page.close();
  });

  it('skips reset-only font-* and animation-* defaults expanded from font and animation shorthands unless they change the element', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .f-only { font: 16px serif; }
        .a-none { animation: none; }
        .a-real { animation: spin 1s; }
        .parent-caps { font-variant-caps: small-caps; }
        .child-font { font: 16px serif; }
        .f-feat { font-feature-settings: "liga" 0; }
        .f-feat.f-reset { font: 16px serif; }
        .f-pseudo::before { content: "*"; font: 16px serif; }
      </style>
      <div id="f-only" class="f-only">Font</div>
      <div id="a-none" class="a-none">No anim</div>
      <div id="a-real" class="a-real">Anim</div>
      <div class="parent-caps"><span id="f-child" class="child-font">Child</span></div>
      <div id="f-reset" class="f-feat f-reset">Reset</div>
      <div id="f-pseudo" class="f-pseudo">Pseudo</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state: {
        allReadable: boolean;
        order: number;
        collectPseudos?: boolean;
        pseudoMatches?: Map<Element, Map<string, unknown[]>>;
      } = { allReadable: true, order: 0, collectPseudos: true };
      const matches = L.matchRules(document, state);
      const skipTraced = new Set([
        'font-family', 'font-size', 'font-weight', 'font-style', 'line-height'
      ]);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipTraced, allReadable: state.allReadable });
      };
      const pseudoEl = document.getElementById('f-pseudo')!;
      const pseudoMatches = state.pseudoMatches?.get(pseudoEl)?.get('::before') ?? [];
      const pseudoFont = L.collectUntracedProperties(null, pseudoMatches, {
        skipProps: skipTraced,
        allReadable: state.allReadable,
        pseudoName: '::before'
      });
      return {
        fontOnly: read('f-only'),
        animNone: read('a-none'),
        animReal: read('a-real'),
        fontChild: read('f-child'),
        fontReset: read('f-reset'),
        pseudoFont
      };
    });

    expect(Object.keys(res.fontOnly)).toEqual([]);
    expect(Object.keys(res.animNone)).toEqual([]);
    expect(Object.keys(res.fontChild)).toEqual(['font-variant-caps']);
    expect(Object.keys(res.fontReset)).toEqual(['font-feature-settings']);
    expect(Object.keys(res.animReal)).toContain('animation-name');
    expect(res.animReal['animation-name']).toMatchObject({ status: 'declared', value: 'spin' });
    expect(Object.keys(res.pseudoFont)).toContain('font-variant-caps');
    await page.close();
  });

  it('keeps a font shorthand reset default on a slotted element whose slot shows another value', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .child-font { font: 16px serif; }
      </style>
      <div id="host"><span id="slotted" class="child-font">Slotted</span></div>
      <div id="plain-host"><span id="plain-slotted" class="child-font">Plain</span></div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      document.getElementById('host')!.attachShadow({ mode: 'open' }).innerHTML =
        '<div style="font-variant-caps: small-caps"><slot></slot></div>';
      document.getElementById('plain-host')!.attachShadow({ mode: 'open' }).innerHTML = '<div><slot></slot></div>';
      const state = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const skipTraced = new Set([
        'font-family', 'font-size', 'font-weight', 'font-style', 'line-height'
      ]);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipTraced, allReadable: state.allReadable });
      };
      return {
        slottedCaps: getComputedStyle(document.getElementById('host')!.shadowRoot!.querySelector('div')!).fontVariantCaps,
        slotted: read('slotted'),
        plain: read('plain-slotted')
      };
    });

    expect(res.slottedCaps).toBe('small-caps');
    expect(Object.keys(res.slotted)).toEqual(['font-variant-caps']);
    expect(Object.keys(res.plain)).toEqual([]);
    await page.close();
  });

  it('skips reset-only defaults expanded from grid, mask, offset, columns, timeline, position-try and text-box shorthands unless they change the element', async () => {
    const page = await openPage(`
      <style data-vite-dev-id="/src/Card.css">
        .g { grid: 1fr / 1fr 1fr; }
        .g-dense { grid: auto-flow dense / 1fr; }
        .g-flow { grid-auto-flow: column; }
        .g-flow.g-reset { grid: 1fr / 1fr; }
        .m { mask: none; }
        .m-real { mask: linear-gradient(red, blue); }
        .o { offset: none; }
        .o-real { offset: ray(45deg) 10px; }
        .c { columns: 2; }
        .st { scroll-timeline: none; }
        .st-real { scroll-timeline: --strip inline; }
        .vt { view-timeline: none; }
        .pt { position-try: none; }
        .pt-real { position-try: most-height flip-block; }
        .tb { text-box: normal; }
        .tb-edge { text-box-edge: cap alphabetic; }
        .tb-real { text-box: trim-both cap alphabetic; }
        .ws { white-space: nowrap; }
        .ws-normal { white-space: normal; }
      </style>
      <div id="g" class="g">Grid</div>
      <div id="g-dense" class="g-dense">Dense</div>
      <div id="g-reset" class="g-flow g-reset">Reset</div>
      <div id="m" class="m">Mask</div>
      <div id="m-real" class="m-real">Mask image</div>
      <div id="o" class="o">Offset</div>
      <div id="o-real" class="o-real">Offset path</div>
      <div id="c" class="c">Columns</div>
      <div id="st" class="st">Scroll timeline</div>
      <div id="st-real" class="st-real">Scroll timeline named</div>
      <div id="vt" class="vt">View timeline</div>
      <div id="pt" class="pt">Position try</div>
      <div id="pt-real" class="pt-real">Position try fallbacks</div>
      <div id="tb" class="tb">Text box</div>
      <div class="tb-edge"><span id="tb-child" class="tb">Text box child</span></div>
      <div id="tb-real" class="tb-real">Text box trim</div>
      <div id="ws" class="ws">No wrap</div>
      <pre id="ws-pre" class="ws-normal">Pre   text</pre>
      <div id="fresh">Fresh</div>
    `);

    const res = await page.evaluate(() => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const L = (window as any).LuciCapture;
      const state = { allReadable: true, order: 0 };
      const matches = L.matchRules(document, state);
      const skipTraced = new Set([
        'grid-template-rows', 'grid-template-columns', 'grid-template-areas', 'grid'
      ]);
      const read = (id: string) => {
        const el = document.getElementById(id)!;
        return L.collectUntracedProperties(el, matches.get(el) ?? [], { skipProps: skipTraced, allReadable: state.allReadable });
      };
      // Every longhand a reset-only shorthand wrote must compute to the value an unstyled element has.
      const fresh = getComputedStyle(document.getElementById('fresh')!);
      const notInitial: string[] = [];
      for (const id of ['m', 'o', 'st', 'vt', 'pt', 'tb']) {
        const el = document.getElementById(id)!;
        const cs = getComputedStyle(el);
        const style = (matches.get(el) ?? [])[0]?.style as CSSStyleDeclaration | undefined;
        if (!style) { notInitial.push(`${id}: no rule`); continue; }
        for (let i = 0; i < style.length; i++) {
          const prop = style[i]!;
          if (cs.getPropertyValue(prop) !== fresh.getPropertyValue(prop)) notInitial.push(`${id}: ${prop}`);
        }
      }
      return {
        notInitial,
        grid: read('g'),
        gridDense: read('g-dense'),
        gridReset: read('g-reset'),
        mask: read('m'),
        maskReal: read('m-real'),
        offset: read('o'),
        offsetReal: read('o-real'),
        columns: read('c'),
        scrollTimeline: read('st'),
        scrollTimelineReal: read('st-real'),
        viewTimeline: read('vt'),
        positionTry: read('pt'),
        positionTryReal: read('pt-real'),
        textBox: read('tb'),
        textBoxChild: read('tb-child'),
        textBoxReal: read('tb-real'),
        whiteSpace: read('ws'),
        whiteSpacePre: read('ws-pre')
      };
    });

    expect(res.notInitial).toEqual([]);
    expect(Object.keys(res.grid)).toEqual([]);
    expect(Object.keys(res.mask)).toEqual([]);
    expect(Object.keys(res.offset)).toEqual([]);
    expect(Object.keys(res.columns)).toEqual(['column-count']);
    expect(Object.keys(res.scrollTimeline)).toEqual([]);
    expect(Object.keys(res.viewTimeline)).toEqual([]);
    expect(Object.keys(res.positionTry)).toEqual([]);
    expect(Object.keys(res.textBox)).toEqual([]);

    // Real changes through the same properties are still listed.
    expect(res.gridDense['grid-auto-flow']).toMatchObject({ status: 'declared', value: 'dense' });
    expect(Object.keys(res.gridReset)).toContain('grid-auto-flow');
    expect(Object.keys(res.maskReal)).toEqual(['mask-image']);
    expect(Object.keys(res.offsetReal)).toEqual(expect.arrayContaining(['offset-path', 'offset-distance']));
    expect(Object.keys(res.scrollTimelineReal)).toEqual(['scroll-timeline-axis', 'scroll-timeline-name']);
    expect(Object.keys(res.positionTryReal)).toEqual(['position-try-fallbacks', 'position-try-order']);
    expect(Object.keys(res.textBoxChild)).toEqual(['text-box-edge']);
    expect(Object.keys(res.textBoxReal)).toEqual(['text-box-edge', 'text-box-trim']);
    // white-space longhands inherit and the browser's own styles set them on pre, textarea and others,
    // so their defaults are never skipped.
    expect(res.whiteSpace['text-wrap-mode']).toMatchObject({ status: 'declared', value: 'nowrap' });
    expect(Object.keys(res.whiteSpacePre)).toEqual(['text-wrap-mode', 'white-space-collapse']);
    await page.close();
  });
});
