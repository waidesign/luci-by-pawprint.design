/// <reference lib="dom" />
/**
 * The kit in a real browser (Chromium through Playwright): the type tokens, surfaces and status fills
 * as a person sees them, in light and dark, inside a shadow root as every Luci surface mounts them.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Browser, Page } from 'playwright';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ON_SPEC_CSS, TOOLBAR_CSS } from '@luci-dev/capture';
import { FEEDBACK_CSS } from '@luci-dev/feedback';
import { UI_CSS } from '@luci-dev/ui';
import { launch } from '../../capture/test/browser.js';

let browser: Browser;
let bundle: string;

/** The kit as one script that defines `window.LuciKit`. */
async function kitBundle(): Promise<string> {
  const result = await build({
    stdin: {
      contents: "import { h, render } from 'preact';\nimport { UI_CSS, Badge, Count, Icon, IconInfo, StatusMessage } from './index.ts';\n(window as any).LuciKit = { h, render, UI_CSS, Badge, Count, Icon, IconInfo, StatusMessage };\n",
      resolveDir: fileURLToPath(new URL('../src/', import.meta.url)),
      loader: 'tsx'
    },
    bundle: true, format: 'iife', platform: 'browser', target: 'chrome120', write: false, logLevel: 'silent',
    jsx: 'automatic', jsxImportSource: 'preact'
  });
  return result.outputFiles[0]!.text;
}

beforeAll(async () => {
  [browser, bundle] = await Promise.all([launch(), kitBundle()]);
}, 60_000);

afterAll(async () => {
  await browser?.close();
});

/** A page with the kit in a shadow root, its root themed light or dark. */
async function openKit(theme: 'light' | 'dark'): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: theme });
  await page.setContent('<!doctype html><html><body></body></html>');
  await page.addScriptTag({ content: bundle });
  await page.evaluate((t) => {
    const K = (window as any).LuciKit;
    const host = document.createElement('div');
    host.id = 'kit-host';
    const root = host.attachShadow({ mode: 'open' });
    const style = document.createElement('style');
    style.textContent = K.UI_CSS;
    const themed = document.createElement('div');
    themed.className = 'luci-theme';
    themed.setAttribute('data-theme', t);
    root.append(style, themed);
    document.body.appendChild(host);
    (window as any).__kit = themed;
  }, theme);
  return page;
}

/** Contrast of an element's text or icon colour on the colour behind it (fills blended down to the page). */
const CONTRAST_HELPERS = `
  window.__parse = (s) => {
    const srgb = /color\\(\\s*srgb\\s+([\\d.e-]+)\\s+([\\d.e-]+)\\s+([\\d.e-]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i.exec(s);
    if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
    const m = /rgba?\\(\\s*([\\d.]+)[\\s,]+([\\d.]+)[\\s,]+([\\d.]+)(?:[\\s,/]+([\\d.]+))?\\s*\\)/i.exec(s);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
  };
  window.__over = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  window.__bgOf = (el) => {
    const layers = [];
    for (let cur = el; cur; cur = cur.parentElement || (cur.getRootNode() && cur.getRootNode().host) || null) {
      const c = window.__parse(getComputedStyle(cur).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let acc = [255, 255, 255, 1];
    for (const l of layers.reverse()) acc = window.__over(l, acc);
    return acc;
  };
  window.__lum = (c) => { const f = (v) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  window.__ratio = (a, b) => { const x = window.__lum(a), y = window.__lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  window.__contrast = (el) => {
    const bg = window.__bgOf(el);
    const fg = window.__over(window.__parse(getComputedStyle(el).color), bg);
    return Math.round(window.__ratio(fg, bg) * 100) / 100;
  };
`;

describe('Hand re-test fixes (9 Dec)', { timeout: 60_000 }, () => {
  it('re-test S-2: every type token has the 4/8 size and line height (size plus 8), weights unchanged, in light and dark', async () => {
    // Lucas, 11 Dec: size / line height; weights as before
    const expected: Record<string, [number, number, number]> = {
      display: [40, 48, 600],
      title: [24, 32, 600],
      heading: [16, 24, 600],
      body: [16, 24, 400],
      small: [14, 22, 500],
      code: [14, 22, 500],
      micro: [12, 20, 600]
    };
    for (const theme of ['light', 'dark'] as const) {
      const page = await openKit(theme);
      try {
        const got = await page.evaluate(() => {
          const root = (window as any).__kit as HTMLElement;
          // Body is the themed root's own text; the others use the kit's type classes
          root.innerHTML = '<p id="body">Body</p><p class="t-display">Display</p><p class="t-title">Title</p><p class="t-heading">Heading</p>'
            + '<p class="t-small">Small</p><p class="t-code">Code</p><p class="t-micro">Micro</p>';
          const read = (el: Element) => {
            const s = getComputedStyle(el);
            return [parseFloat(s.fontSize), parseFloat(s.lineHeight), Number(s.fontWeight)];
          };
          return {
            body: read(root.querySelector('#body')!),
            display: read(root.querySelector('.t-display')!),
            title: read(root.querySelector('.t-title')!),
            heading: read(root.querySelector('.t-heading')!),
            small: read(root.querySelector('.t-small')!),
            code: read(root.querySelector('.t-code')!),
            micro: read(root.querySelector('.t-micro')!)
          };
        });
        for (const [token, [size, line, weight]] of Object.entries(expected)) {
          expect(got[token as keyof typeof got], `${theme}: ${token} (size, line height, weight)`).toEqual([size, line, weight]);
          expect(line - size, `${theme}: ${token} line height is size plus 8`).toBe(8);
        }
      } finally {
        await page.close();
      }
    }
  });

  it('re-test S-2: kit button labels follow the type scale (body 16 / 24 at md and lg, small in sm)', async () => {
    const page = await openKit('light');
    try {
      const got = await page.evaluate(() => {
        const root = (window as any).__kit as HTMLElement;
        root.innerHTML = '<button type="button" id="def">Default</button><button type="button" class="btn-md" id="md">Md</button>'
          + '<button type="button" class="btn-lg" id="lg">Lg</button><button type="button" class="btn-sm" id="sm">Sm</button>';
        const read = (id: string) => {
          const el = root.querySelector(`#${id}`)!;
          const s = getComputedStyle(el);
          return [parseFloat(s.fontSize), parseFloat(s.lineHeight), Math.round(el.getBoundingClientRect().height)];
        };
        return { def: read('def'), md: read('md'), lg: read('lg'), sm: read('sm') };
      });
      expect(got.def, 'default (md) button: label size, line height, height').toEqual([16, 24, 40]);
      expect(got.md, 'btn-md: label size, line height, height').toEqual([16, 24, 40]);
      expect(got.lg, 'btn-lg: label size, line height, height').toEqual([16, 24, 48]);
      expect(got.sm, 'btn-sm: label size, line height, height').toEqual([14, 22, 32]);
    } finally {
      await page.close();
    }
  });

  it('re-test S-3: in dark, a kit Badge on a raised card has a fill different from the card (surface-sunken is muzzle-900)', async () => {
    for (const theme of ['light', 'dark'] as const) {
      const page = await openKit(theme);
      try {
        const fills = await page.evaluate(() => {
          const K = (window as any).LuciKit;
          const root = (window as any).__kit as HTMLElement;
          K.render(K.h('div', { class: 'card', id: 'card' }, K.h(K.Badge, null, 'No rule')), root);
          const card = root.querySelector('#card')!;
          const badge = root.querySelector('.badge')!;
          return { card: getComputedStyle(card).backgroundColor, badge: getComputedStyle(badge).backgroundColor };
        });
        expect(fills.badge, `${theme}: Badge fill differs from the raised card`).not.toBe(fills.card);
        // muzzle-900 in dark (#2B2B2B), muzzle-100 in light (#EBE5E0), as before
        expect(fills.badge, `${theme}: Badge fill is surface-sunken`).toBe(theme === 'dark' ? 'rgb(43, 43, 43)' : 'rgb(235, 229, 224)');
      } finally {
        await page.close();
      }
    }
  });

  it('re-test S-4: in dark, each status message has its own dark fill and its text and icon pass the contrast rule on it', async () => {
    const page = await openKit('dark');
    try {
      await page.addScriptTag({ content: CONTRAST_HELPERS });
      const results = await page.evaluate(() => {
        const K = (window as any).LuciKit;
        const w = window as any;
        const root = w.__kit as HTMLElement;
        const statuses = ['success', 'warning', 'info', 'danger'] as const;
        // Each message on the panel surface and on a raised card, the two places panels put them
        const msgs = (where: string) => statuses.map(s => K.h('div', { 'data-where': where, 'data-status': s },
          K.h(K.StatusMessage, { status: s, title: `${s} title` }, K.h('button', { type: 'button', class: 'btn-ghost' }, 'Undo'), ' detail ', K.h('button', { type: 'button', class: 'btn-link' }, 'Undo'))));
        K.render(K.h('div', null,
          K.h('div', { id: 'on-surface', style: 'background: var(--luci-color-surface); padding: 8px' }, msgs('surface')),
          K.h('div', { id: 'on-card', class: 'card' }, msgs('raised')),
          // What Lucas asked for (11 Dec): the -100 step at 18% over the theme surface, as danger is made
          ...['success', 'warning', 'info'].map(s => K.h('div', { 'data-probe': s, style: `background: color-mix(in srgb, var(--luci-color-${s}-100) 18%, transparent)` }))
        ), root);
        const out: { what: string; ratio: number; min: number }[] = [];
        const fills: Record<string, { got: string; want: string }> = {};
        for (const box of Array.from(root.querySelectorAll('[data-where]'))) {
          const where = box.getAttribute('data-where')!;
          const status = box.getAttribute('data-status')!;
          const msg = box.querySelector('.status-msg')!;
          if (status !== 'danger' && where === 'surface') {
            fills[status] = { got: getComputedStyle(msg).backgroundColor, want: getComputedStyle(root.querySelector(`[data-probe="${status}"]`)!).backgroundColor };
          }
          out.push({ what: `${where} ${status}: title`, ratio: w.__contrast(msg.querySelector('.status-title')), min: 4.5 });
          out.push({ what: `${where} ${status}: detail`, ratio: w.__contrast(msg.querySelector('.status-detail')), min: 4.5 });
          out.push({ what: `${where} ${status}: button in it`, ratio: w.__contrast(msg.querySelector('.btn-ghost')), min: 4.5 });
          out.push({ what: `${where} ${status}: link in it`, ratio: w.__contrast(msg.querySelector('.btn-link')), min: 4.5 });
          out.push({ what: `${where} ${status}: icon`, ratio: w.__contrast(msg.querySelector(':scope > svg, :scope > .icon')), min: 3 });
        }
        return { out, fills };
      });
      for (const [status, { got, want }] of Object.entries(results.fills)) expect(got, `${status}-bg in dark`).toBe(want);
      const failing = results.out.filter(r => r.ratio < r.min).map(r => `${r.what} ${r.ratio}:1 (needs ${r.min}:1)`);
      expect(failing).toEqual([]);
    } finally {
      await page.close();
    }
  });

  it('re-test S-4: On spec pins and done markers on the page keep their solid light fills and text in dark', async () => {
    /** The fill and text of each on-page item, in a shadow root with the surface's own styles. */
    const read = async (theme: 'light' | 'dark') => {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: theme });
      try {
        await page.setContent('<!doctype html><html><body style="background: #ffffff"></body></html>');
        return await page.evaluate(({ t, css }) => {
          const mount = (styles: string, html: string) => {
            const host = document.createElement('div');
            const root = host.attachShadow({ mode: 'open' });
            const style = document.createElement('style');
            style.textContent = styles;
            const themed = document.createElement('div');
            themed.className = 'luci-theme';
            themed.setAttribute('data-theme', t);
            themed.innerHTML = html;
            root.append(style, themed);
            document.body.appendChild(host);
            return themed;
          };
          const pins = mount(css.onSpec, '<button type="button" class="os-pin" data-spec-state="on-spec">1</button><button type="button" class="os-pin" data-spec-state="drift">2</button>');
          const markers = mount(css.feedback, '<button type="button" class="marker done" style="left: 40px; top: 300px">3</button>');
          const look = (el: Element) => { const s = getComputedStyle(el); return { fill: s.backgroundColor, text: s.color }; };
          return {
            onSpec: look(pins.querySelector('[data-spec-state="on-spec"]')!),
            drift: look(pins.querySelector('[data-spec-state="drift"]')!),
            done: look(markers.querySelector('.marker.done')!)
          };
        }, { t: theme, css: { onSpec: `${UI_CSS}\n${ON_SPEC_CSS}`, feedback: FEEDBACK_CSS } });
      } finally {
        await page.close();
      }
    };
    const light = await read('light');
    const dark = await read('dark');
    // Solid -100 fills in both themes (Lucas, 11 Dec: the pins sit on the app's page, whatever its colour)
    expect(light.onSpec.fill).toBe('rgb(223, 243, 213)');
    expect(light.drift.fill).toBe('rgb(254, 237, 201)');
    expect(light.done.fill).toBe('rgb(223, 243, 213)');
    expect(dark).toEqual(light);
  });

  it('re-test 11 pin hover: each Feedback pin keeps its own fill when hovered, light, dark and system', async () => {
    const failing: string[] = [];
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
      try {
        await page.setContent('<!doctype html><html><body style="background: #ffffff"></body></html>');
        const expected = await page.evaluate(({ t, css }) => {
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = css;
          const themed = document.createElement('div');
          themed.className = 'luci-theme';
          themed.setAttribute('data-theme', t);
          themed.innerHTML = ''
            + '<button type="button" id="open" class="marker" style="left: 40px; top: 40px">1</button>'
            + '<button type="button" id="copied" class="marker copied" style="left: 100px; top: 40px">2</button>'
            + '<button type="button" id="done" class="marker done" style="left: 160px; top: 40px">3</button>'
            + '<button type="button" id="own" class="marker" style="left: 220px; top: 40px; --marker: var(--luci-color-primary)">4</button>'
            + '<span hidden data-probe="open" style="background: var(--marker)"></span>'
            + '<span hidden data-probe="copied" style="background: var(--luci-color-muzzle-50)"></span>'
            + '<span hidden data-probe="done" style="background: var(--luci-color-success-100)"></span>'
            + '<span hidden data-probe="own" style="background: var(--luci-color-primary)"></span>';
          root.append(style, themed);
          document.body.appendChild(host);
          const probe = (name: string) => getComputedStyle(themed.querySelector(`[data-probe="${name}"]`)!).backgroundColor;
          return {
            open: probe('open'),
            copied: probe('copied'),
            done: probe('done'),
            own: probe('own')
          };
        }, { t: theme, css: FEEDBACK_CSS });

        const readPin = (id: string) => page.locator(`#${id}`).evaluate(el => {
          const cs = getComputedStyle(el);
          return {
            backgroundColor: cs.backgroundColor,
            color: cs.color,
            boxShadow: cs.boxShadow,
            filter: cs.filter
          };
        });

        for (const id of ['open', 'copied', 'done', 'own'] as const) {
          const wantFill = expected[id];
          await page.mouse.move(790, 590);
          const rest = await readPin(id);
          await page.locator(`#${id}`).hover();
          await page.waitForTimeout(300);
          const hovered = await readPin(id);

          const label = `${theme} (OS ${os}) #${id}`;
          if (rest.backgroundColor !== wantFill) {
            failing.push(`${label} at rest: fill ${rest.backgroundColor}, expected ${wantFill}`);
          }
          if (hovered.backgroundColor !== wantFill) {
            failing.push(`${label} hovered: fill ${hovered.backgroundColor}, expected ${wantFill}`);
          }
          if (hovered.color !== rest.color) {
            failing.push(`${label} hovered: color ${hovered.color}, expected ${rest.color}`);
          }
          if (hovered.boxShadow !== rest.boxShadow) {
            failing.push(`${label} hovered: boxShadow ${hovered.boxShadow}, expected ${rest.boxShadow}`);
          }
          if (hovered.filter !== 'brightness(1.08)') {
            failing.push(`${label} hovered: filter ${hovered.filter}, expected brightness(1.08)`);
          }
        }
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test 11 choice hover: a Team Feedback choice button takes the secondary hover fill, different from the panel behind it, light, dark and system', async () => {
    const failing: string[] = [];
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
      try {
        await page.setContent('<!doctype html><html><body style="background: #ffffff"></body></html>');
        const expected = await page.evaluate(({ t, css }) => {
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = css;
          const themed = document.createElement('div');
          themed.className = 'luci-theme';
          themed.setAttribute('data-theme', t);
          themed.innerHTML = ''
            + '<div class="panel" id="panel" style="top: 100px; bottom: auto"><div class="tf-choices">'
            + '<button type="button" id="primary" class="tf-choice-btn primary"><span class="tf-choice-title">Review a site</span><span class="tf-choice-sub">sub</span></button>'
            + '<button type="button" id="choice" class="tf-choice-btn"><span class="tf-choice-title">Capture designs</span><span class="tf-choice-sub">sub</span></button>'
            + '</div></div>'
            + '<span hidden data-probe="raised" style="background: var(--luci-color-surface-raised)"></span>'
            + '<span hidden data-probe="secondary-hover" style="background: var(--luci-color-secondary-hover)"></span>'
            + '<span hidden data-probe="primary" style="background: var(--luci-color-primary)"></span>'
            // Light's own hover step is too dark for the text (4.13 to 1)
            + `<span hidden data-probe="primary-hover" style="background: var(--luci-color-${t === 'light' ? 'ginger-400' : 'primary-hover'})"></span>`;
          root.append(style, themed);
          document.body.appendChild(host);
          const probe = (name: string) => getComputedStyle(themed.querySelector(`[data-probe="${name}"]`)!).backgroundColor;
          return {
            panel: getComputedStyle(themed.querySelector('#panel')!).backgroundColor,
            raised: probe('raised'),
            secondaryHover: probe('secondary-hover'),
            primary: probe('primary'),
            primaryHover: probe('primary-hover')
          };
        }, { t: theme, css: FEEDBACK_CSS });

        const readBtn = (id: string) => page.locator(`#${id}`).evaluate(el => {
          const cs = getComputedStyle(el);
          const rect = el.getBoundingClientRect();
          return {
            backgroundColor: cs.backgroundColor,
            color: cs.color,
            width: rect.width,
            height: rect.height
          };
        });

        const checks = [
          { id: 'primary', restFill: expected.primary, hoverFill: expected.primaryHover, distinctFromPanel: false },
          { id: 'choice', restFill: expected.raised, hoverFill: expected.secondaryHover, distinctFromPanel: true }
        ] as const;

        for (const { id, restFill, hoverFill, distinctFromPanel } of checks) {
          await page.mouse.move(790, 590);
          await page.waitForTimeout(300);
          const rest = await readBtn(id);
          await page.locator(`#${id}`).hover();
          await page.waitForTimeout(300);
          const hovered = await readBtn(id);

          const label = `${theme} (OS ${os}) #${id}`;
          if (rest.backgroundColor !== restFill) {
            failing.push(`${label} at rest: fill ${rest.backgroundColor}, expected ${restFill}`);
          }
          if (hovered.backgroundColor !== hoverFill) {
            failing.push(`${label} hovered: fill ${hovered.backgroundColor}, expected ${hoverFill}`);
          }
          if (distinctFromPanel && hovered.backgroundColor === expected.panel) {
            failing.push(`${label} hovered: fill ${hovered.backgroundColor} matches panel ${expected.panel}`);
          }
          if (distinctFromPanel && hovered.backgroundColor === rest.backgroundColor) {
            failing.push(`${label} hovered: fill ${hovered.backgroundColor} matches rest fill`);
          }
          if (hovered.color !== rest.color) {
            failing.push(`${label} hovered: color ${hovered.color}, expected ${rest.color}`);
          }
          if (hovered.width !== rest.width) {
            failing.push(`${label} hovered: width ${hovered.width}, expected ${rest.width}`);
          }
          if (hovered.height !== rest.height) {
            failing.push(`${label} hovered: height ${hovered.height}, expected ${rest.height}`);
          }
        }
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-4: a high Design check difference keeps its text and secondary line at 4.5:1 on the warning fill, in light and dark', async () => {
    const failing: string[] = [];
    // data-theme light and dark, and system with the OS in dark (the media query path)
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
      try {
        await page.setContent('<!doctype html><html><body></body></html>');
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        const out = await page.evaluate(({ t, css }) => {
          const w = window as any;
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = css;
          const themed = document.createElement('div');
          themed.className = 'luci-theme';
          themed.setAttribute('data-theme', t);
          // The Design check result as check.tsx renders it: the list straight in the panel
          themed.innerHTML = '<div class="panel" data-part="check-result"><ul class="diffs" data-part="check-differences">'
            + '<li data-difference="0" class="high"><label><input type="checkbox" checked><span id="text">comment</span></label><span class="dim" id="dim">kind · high</span></li>'
            + '</ul></div>';
          root.append(style, themed);
          document.body.appendChild(host);
          return { text: w.__contrast(themed.querySelector('#text')), dim: w.__contrast(themed.querySelector('#dim')) };
        }, { t: theme, css: TOOLBAR_CSS });
        for (const [part, ratio] of Object.entries(out)) if (ratio < 4.5) failing.push(`${theme} (OS ${os}) ${part}: ${ratio}:1 (needs 4.5:1)`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  /*
   * S-3b: each sunken area with the parent chain its component renders (file and line in
   * .luci/docs/plans/03-blink-s3b-plan.md). data-dark: what its fill is in dark, "raised" (straight on a
   * panel: surface-raised, different from the panel) or "sunken" (muzzle-900: inside a raised card, or the
   * key chips, which take the panel's colour on the raised Keys list, Lucas 12 Dec). data-light "raised" marks the few
   * raised parts checked as today's look; every other place is surface-sunken in light. data-card marks
   * a raised card.
   */
  const S3B_CAPTURE = `
    <div class="panel result-panel" data-part="output">
      <div class="panel-body">
        <div class="file-row" data-card data-place="capture output .file-row" data-dark="raised" data-light="raised"><div class="file">button.design.md</div>
          <span class="scope-pill badge" data-place="capture output .scope-pill.badge" data-dark="sunken">component</span></div>
        <div class="stack" data-part="file-view-box"><span class="row"><code>card.design.md</code></span><pre class="preview" data-place="capture output pre.preview" data-dark="raised">x</pre></div>
        <div class="stack" data-part="states-summary"><div class="states-list"><span class="state detected" data-place="capture output .state" data-dark="raised">Hover</span></div></div>
      </div>
      <div class="md-section" data-place="capture output .md-section" data-dark="raised"><div class="md-head"><span class="md-title">File</span></div></div>
    </div>
    <div class="sub with-luci" data-part="tool-hint"><div class="sub-body">
      <div class="seg" role="group" data-place="capture Color tool .seg" data-dark="raised"><button type="button" aria-pressed="true">Element</button><button type="button" aria-pressed="false">Pixel</button></div>
    </div></div>
    <div class="panel" data-part="settings">
      <div class="project-card" data-part="connected-project" data-place="capture settings .project-card" data-dark="raised"><div class="project-port-row"><input class="port-input" value="4400"></div></div>
      <div class="seg" role="group" data-place="capture settings Appearance .seg" data-dark="raised"><button type="button" aria-pressed="true">System</button><button type="button" aria-pressed="false">Dark</button></div>
      <div class="seg tool-tabs" role="group" data-place="capture settings .seg.tool-tabs" data-dark="raised"><button type="button" aria-pressed="true">Capture</button><button type="button" aria-pressed="false">Notes</button></div>
      <p class="tip-box" data-place="capture settings .tip-box" data-dark="raised">Tip</p>
      <div class="stack"><span class="field-label">Keys</span>
        <div class="shortcut-list" data-part="keys" data-place="capture settings Keys .shortcut-list" data-dark="raised"><span><span class="kbd" data-place="capture settings Keys .kbd (surface in dark)" data-dark="sunken" data-light="raised">Esc</span></span><span>closes</span></div>
      </div>
      <div class="upd-card" data-part="updates-status" data-place="capture settings Updates .upd-card" data-dark="raised">
        <div class="upd-notes" data-part="release-notes" data-card data-place="capture settings Updates release notes .upd-notes (keeps today's look)" data-dark="raised" data-light="raised">
          <pre class="upd-notes-body" data-place="capture settings Updates release notes pre (keeps today's look)" data-dark="sunken">Notes</pre></div>
      </div>
    </div>
    <div class="panel" data-part="basket">
      <div class="compare-scroll" data-place="capture basket .compare-scroll" data-dark="raised"><table class="compare"><thead><tr>
        <th class="col-what" data-place="capture basket .compare th" data-dark="raised">What</th><th class="col-a">A</th><th class="col-b">B</th></tr></thead><tbody><tr><td>padding</td><td>8px</td><td>12px</td></tr></tbody></table></div>
    </div>
    <div class="panel" data-part="check-selected">
      <div class="selected-card" data-card><p class="tip-box" data-part="check-against" data-place="capture Design check .selected-card .tip-box" data-dark="sunken">Design: button</p></div>
    </div>
    <div class="panel" data-part="check-result">
      <div class="diff-controls" data-part="diff-overlay-controls" data-place="capture Design check .diff-controls" data-dark="raised">
        <div class="seg" role="group" data-place="capture Design check .diff-controls .seg" data-dark="raised"><button type="button" aria-pressed="true">Side</button><button type="button" aria-pressed="false">Blend</button></div>
      </div>
    </div>`;

  const S3B_FEEDBACK = `
    <div class="pop" data-part="note-form">
      <p class="quote" data-place="feedback note form .quote" data-dark="raised">“Short text”</p>
      <div class="note-choice"><div class="seg" role="group" data-part="intent" data-place="feedback note form Intent .seg" data-dark="raised"><button type="button" aria-pressed="true">Fix</button><button type="button" aria-pressed="false">Change</button></div></div>
      <div class="note-choice"><div class="seg" role="group" data-part="priority" data-place="feedback note form Priority .seg" data-dark="raised"><button type="button" aria-pressed="true">High</button><button type="button" aria-pressed="false">Low</button></div></div>
      <div class="row"><button type="button" class="btn-primary" data-action="save-note" disabled data-place="feedback note form disabled Save" data-dark="raised">Save</button></div>
    </div>
    <div class="pop" data-part="item">
      <div class="stack details">
        <h3>F1 <span class="status copied" data-part="status" data-place="feedback note .status" data-dark="raised">Copied</span></h3>
        <p class="meta" data-part="note-source">In · <code data-place="feedback note source code" data-dark="raised">Card.tsx:12</code></p>
        <p class="quote" data-place="feedback note details .quote" data-dark="raised">“Short text”</p>
        <ul class="thread" data-part="thread"><li class="you" data-place="feedback note .thread li" data-dark="raised">You: larger</li></ul>
      </div>
    </div>
    <div class="panel" data-part="items">
      <div class="seg tabs" role="tablist" data-part="feedback-view-tabs" data-place="feedback notes .seg.tabs" data-dark="raised"><button type="button" role="tab" aria-selected="true">My notes</button><button type="button" role="tab" aria-selected="false">Builder</button></div>
      <div class="notes-scroll"><ul class="notes"><li class="expanded" data-card><div class="row-details"><div class="stack details">
        <p class="meta" data-part="note-source">On button · <code data-place="feedback notes row source code" data-dark="sunken">Card.tsx:12</code></p>
        <p class="quote" data-place="feedback notes row .details .quote" data-dark="sunken">“Short text”</p>
      </div>
      <div class="stack" data-part="edit-note"><div class="note-choice"><div class="seg" role="group" data-part="intent" data-place="feedback notes row edit Intent .seg" data-dark="sunken"><button type="button" aria-pressed="true">Fix</button></div></div></div>
      </div></li></ul></div>
      <pre data-part="prompt" data-place="feedback notes prompt pre" data-dark="raised">Prompt</pre>
      <pre class="tf-preview-pre" data-part="builder-preview-text" data-place="feedback builder .tf-preview-pre" data-dark="raised">Preview</pre>
      <div class="stack" data-part="builder-triage">
        <textarea class="tf-review-box" data-part="builder-paste" data-place="feedback builder paste .tf-review-box" data-dark="raised"></textarea>
        <div class="tf-card-sunken" data-part="builder-sources" data-place="feedback builder .tf-card-sunken" data-dark="raised"><div class="meta"><strong>Reviewer</strong> (Designer)</div></div>
        <div class="tf-banner" role="status" data-part="builder-stale" data-place="feedback builder .tf-banner" data-dark="raised">Stale</div>
        <div class="tf-filter-row"><div class="seg" role="group" data-place="feedback builder role filter .seg" data-dark="raised"><button type="button" aria-pressed="true">All</button></div></div>
        <div class="seg tabs" role="tablist" data-part="placement-tabs" data-place="feedback builder .seg.tabs" data-dark="raised"><button type="button" role="tab" aria-selected="true">Placed</button></div>
        <div class="notes-scroll"><div class="tf-card" data-card>
          <span class="tf-badge" data-place="feedback builder card .tf-badge" data-dark="sunken">No rule</span>
          <span class="meta">On button · <code data-place="feedback builder card .meta code" data-dark="sunken">Card.tsx</code></span>
        </div></div>
      </div>
    </div>
    <div class="panel" data-part="settings">
      <div class="seg" role="group" data-place="feedback settings .seg" data-dark="raised"><button type="button" aria-pressed="true">On</button><button type="button" aria-pressed="false">Off</button></div>
    </div>
    <div class="panel layout-panel" data-part="inspector">
      <ul class="thread" data-part="changes"><li data-place="feedback Layout .thread li" data-dark="raised">Moved</li></ul>
      <pre data-part="layout-prompt" data-place="feedback Layout prompt pre" data-dark="raised">Prompt</pre>
    </div>
    <div class="panel layout-panel" data-part="sketch-panel">
      <div class="stack" data-part="wf-result"><pre data-part="wf-prompt" data-place="feedback New page prompt pre" data-dark="raised">Prompt</pre></div>
    </div>
    <div class="panel" data-part="review-panel">
      <div class="tf-head-row"><span class="tf-badge" data-part="review-identity" data-place="feedback review .tf-badge" data-dark="raised">Designer</span></div>
      <ul class="tf-note-list"><li class="tf-note-row" data-place="feedback review .tf-note-row" data-dark="raised"><div class="stack"><div class="row">
        <button type="button" class="btn-primary" disabled data-place="feedback review row disabled Save" data-dark="raised">Save</button></div></div></li></ul>
      <label class="field-stack"><textarea class="tf-review-box" data-part="review-text" data-place="feedback review .tf-review-box" data-dark="raised"></textarea></label>
    </div>
    <div class="pop" data-part="reviewer-note-form">
      <span class="tf-badge" data-part="note-author" data-place="feedback reviewer note form .tf-badge" data-dark="raised">Designer</span>
    </div>`;

  const S3B_BANNER = `
    <div class="upd-banner" role="status" data-part="update-banner">
      <div class="upd-notes" data-part="banner-release-notes" data-place="update banner release notes .upd-notes" data-dark="raised"><pre class="upd-notes-body">Notes</pre></div>
    </div>`;

  /** Each place's fill, the panel behind it, the raised card it sits in, and the kit's values, in one theme. */
  async function readS3b(theme: 'light' | 'dark' | 'system', os: 'light' | 'dark') {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
    try {
      await page.setContent('<!doctype html><html><body></body></html>');
      return await page.evaluate(({ t, roots }) => {
        const places: { place: string; dark: string; light: string; fill: string; color: string; panel: string; card: string | null; disabled: boolean }[] = [];
        const boxes: { what: string; fill: string; want: 'surface' | 'raised' }[] = [];
        let probes: Record<string, string> = {};
        for (const { css, html } of roots) {
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = css;
          const themed = document.createElement('div');
          themed.className = 'luci-theme';
          themed.setAttribute('data-theme', t);
          themed.innerHTML = html + '<i data-probe="surface" style="background: var(--luci-color-surface)"></i><i data-probe="raised" style="background: var(--luci-color-surface-raised)"></i>'
            + '<i data-probe="sunken" style="background: var(--luci-color-surface-sunken)"></i><i data-probe="disabled" style="color: var(--luci-color-ink-disabled)"></i>';
          root.append(style, themed);
          document.body.appendChild(host);
          const bg = (el: Element) => getComputedStyle(el).backgroundColor;
          probes = {
            surface: bg(themed.querySelector('[data-probe="surface"]')!),
            raised: bg(themed.querySelector('[data-probe="raised"]')!),
            sunken: bg(themed.querySelector('[data-probe="sunken"]')!),
            disabled: getComputedStyle(themed.querySelector('[data-probe="disabled"]')!).color
          };
          for (const el of Array.from(themed.querySelectorAll('[data-place]'))) {
            const panel = el.closest('.panel, .sub, .pop, .upd-banner')!;
            const card = el.parentElement?.closest('[data-card]') ?? null;
            places.push({
              place: el.getAttribute('data-place')!, dark: el.getAttribute('data-dark')!, light: el.getAttribute('data-light') ?? 'sunken',
              fill: bg(el), color: getComputedStyle(el).color, panel: bg(panel), card: card ? bg(card) : null, disabled: (el as HTMLButtonElement).disabled === true
            });
          }
          for (const el of Array.from(themed.querySelectorAll('.panel, .sub, .pop, .upd-banner'))) boxes.push({ what: `panel ${el.className} ${el.getAttribute('data-part') ?? ''}`, fill: bg(el), want: 'surface' });
          for (const el of Array.from(themed.querySelectorAll('[data-card]'))) boxes.push({ what: `card ${el.className}`, fill: bg(el), want: 'raised' });
        }
        return { places, boxes, probes };
      }, { t: theme, roots: [
        { css: TOOLBAR_CSS, html: S3B_CAPTURE },
        { css: FEEDBACK_CSS, html: S3B_FEEDBACK },
        { css: `${UI_CSS}\n${ON_SPEC_CSS}`, html: S3B_BANNER }
      ] });
    } finally {
      await page.close();
    }
  }

  it('re-test S-3b: in dark, sunken areas straight on a panel use surface-raised and differ from the panel; inside raised cards they keep surface-sunken; light is unchanged', async () => {
    const RAISED = 'rgb(59, 58, 57)'; // dark surface-raised, muzzle-800
    const MUZZLE_900 = 'rgb(43, 43, 43)'; // dark surface-sunken since S-3
    const LIGHT_SUNKEN = 'rgb(235, 229, 224)'; // light surface-sunken, muzzle-100
    const failing: string[] = [];
    // data-theme dark, and system with the OS in dark (the media query path)
    for (const [theme, os] of [['dark', 'dark'], ['system', 'dark']] as const) {
      const { places, boxes, probes } = await readS3b(theme, os);
      const where = `${theme} (OS ${os})`;
      expect(probes.raised, `${where}: surface-raised`).toBe(RAISED);
      for (const p of places) {
        if (p.dark === 'raised') {
          if (p.fill === p.panel) failing.push(`${where}: ${p.place} fill ${p.fill} is the same as the panel behind it`);
          else if (p.fill !== RAISED) failing.push(`${where}: ${p.place} fill ${p.fill}, expected surface-raised ${RAISED}`);
        } else {
          if (p.fill !== MUZZLE_900) failing.push(`${where}: ${p.place} fill ${p.fill}, expected surface-sunken ${MUZZLE_900}`);
          if (p.card !== null && p.fill === p.card) failing.push(`${where}: ${p.place} fill ${p.fill} is the same as the raised card around it`);
        }
        // The disabled Save button still reads as unavailable: its own fill (above) and ink-disabled words
        if (p.disabled && p.color !== probes.disabled) failing.push(`${where}: ${p.place} text ${p.color}, expected ink-disabled ${probes.disabled}`);
      }
      for (const b of boxes) if (b.fill !== probes[b.want]) failing.push(`${where}: ${b.what} fill ${b.fill}, expected ${b.want} ${probes[b.want]}`);
    }
    // Light: nothing changes
    {
      const { places, boxes, probes } = await readS3b('light', 'light');
      expect(probes.sunken, 'light: surface-sunken').toBe(LIGHT_SUNKEN);
      for (const p of places) {
        const want = p.light === 'raised' ? probes.raised : LIGHT_SUNKEN;
        if (p.fill !== want) failing.push(`light: ${p.place} fill ${p.fill}, expected ${want}`);
        if (p.disabled && p.color !== probes.disabled) failing.push(`light: ${p.place} text ${p.color}, expected ink-disabled ${probes.disabled}`);
      }
      for (const b of boxes) if (b.fill !== probes[b.want]) failing.push(`light: ${b.what} fill ${b.fill}, expected ${b.want} ${probes[b.want]}`);
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-3b: in dark, the extension help page keys, code and permission card differ from the page; light is unchanged', async () => {
    const tokens = readFileSync(fileURLToPath(new URL('../../extension/public/luci-tokens.css', import.meta.url)), 'utf8');
    // The help page as the extension ships it, its token stylesheet inlined and its script left out
    const help = readFileSync(fileURLToPath(new URL('../../extension/entrypoints/help.html', import.meta.url)), 'utf8')
      .replace('<link rel="stylesheet" href="/luci-tokens.css">', () => `<style>${tokens}</style>`)
      .replace(/<script[^>]*><\/script>/, '');
    const read = async (os: 'light' | 'dark') => {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
      try {
        await page.setContent(help);
        return await page.evaluate(() => {
          const bg = (el: Element) => getComputedStyle(el).backgroundColor;
          return {
            page: bg(document.body),
            parts: [
              { what: 'kbd', fill: bg(document.querySelector('kbd')!) },
              { what: 'code', fill: bg(document.querySelector('code')!) },
              { what: '.permission-card', fill: bg(document.querySelector('.permission-card')!) }
            ]
          };
        });
      } finally {
        await page.close();
      }
    };
    const failing: string[] = [];
    const dark = await read('dark');
    for (const p of dark.parts) {
      if (p.fill === dark.page) failing.push(`dark: ${p.what} fill ${p.fill} is the same as the page behind it`);
      else if (p.fill !== 'rgb(59, 58, 57)') failing.push(`dark: ${p.what} fill ${p.fill}, expected surface-raised rgb(59, 58, 57)`);
    }
    const light = await read('light');
    for (const p of light.parts) if (p.fill !== 'rgb(235, 229, 224)') failing.push(`light: ${p.what} fill ${p.fill}, expected surface-sunken rgb(235, 229, 224)`);
    expect(failing).toEqual([]);
  });

  it('re-test S-3b: Drift and On spec badges keep their solid fills in dark', async () => {
    /** Each badge in the On spec panel and the pins popover, as onSpec.tsx renders them (state icon, then the words). */
    const BADGES = (where: string) => ['on-spec', 'drift'].map(s =>
      `<span class="badge os-badge" data-part="on-spec-state" data-state="${s}" data-where="${where}"><span><svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="8"></circle></svg></span><span>${s === 'drift' ? 'Drift' : 'On spec'}</span></span>`).join('');
    const read = async (theme: 'light' | 'dark' | 'system', os: 'light' | 'dark') => {
      const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
      try {
        await page.setContent('<!doctype html><html><body></body></html>');
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        return await page.evaluate(({ t, css, html }) => {
          const w = window as any;
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          const style = document.createElement('style');
          style.textContent = css;
          const themed = document.createElement('div');
          themed.className = 'luci-theme';
          themed.setAttribute('data-theme', t);
          themed.innerHTML = html + '<i data-probe="on-spec" style="background: var(--luci-color-accent)"></i><i data-probe="drift" style="background: var(--luci-color-warning-100)"></i>';
          root.append(style, themed);
          document.body.appendChild(host);
          const probe = (s: string) => getComputedStyle(themed.querySelector(`[data-probe="${s}"]`)!).backgroundColor;
          return Array.from(themed.querySelectorAll('.os-badge')).map(b => ({
            what: `${b.getAttribute('data-where')} ${b.getAttribute('data-state')}`,
            state: b.getAttribute('data-state')!,
            fill: getComputedStyle(b).backgroundColor,
            text: getComputedStyle(b).color,
            want: probe(b.getAttribute('data-state')!),
            textRatio: w.__contrast(b.querySelector(':scope > span:last-child')),
            iconRatio: w.__contrast(b.querySelector('svg'))
          }));
        }, {
          t: theme,
          css: `${UI_CSS}\n${ON_SPEC_CSS}`,
          html: `<div class="os-panel" data-part="on-spec-panel"><ul class="os-list"><li class="os-row"><div class="os-row-top"></div><div class="os-card-badges" data-part="on-spec-badges">${BADGES('panel')}</div></li></ul></div>`
            + `<div class="os-popover" data-part="on-spec-popover"><div class="os-row-top"></div><div class="os-card-badges" data-part="on-spec-badges">${BADGES('popover')}</div></div>`
        });
      } finally {
        await page.close();
      }
    };
    const failing: string[] = [];
    // data-theme dark, and system with the OS in dark (the media query path)
    for (const [theme, os] of [['dark', 'dark'], ['system', 'dark']] as const) {
      for (const b of await read(theme, os)) {
        const where = `${theme} (OS ${os}) ${b.what}`;
        if (b.fill !== b.want) failing.push(`${where}: fill ${b.fill}, expected the solid ${b.state === 'drift' ? '-100 ' : ''}fill ${b.want}`);
        if (b.textRatio < 4.5) failing.push(`${where}: text ${b.textRatio}:1 (needs 4.5:1)`);
        if (b.iconRatio < 3) failing.push(`${where}: icon ${b.iconRatio}:1 (needs 3:1)`);
      }
    }
    // Light: solid fills (accent for On spec, warning-100 for Drift)
    for (const b of await read('light', 'light')) {
      const mix = b.state === 'drift' ? 'rgb(254, 237, 201)' : 'rgb(180, 212, 60)';
      if (b.fill !== mix) failing.push(`light ${b.what}: fill ${b.fill}, expected ${mix}`);
      // The word is Charcoal; the status colour is on the Drift icon (Batch 9 S-10, Lucas, 12 Dec) and Charcoal on the On spec icon (Batch 10a-fix, Lucas, 15 Dec)
      const text = 'rgb(43, 43, 43)';
      if (b.text !== text) failing.push(`light ${b.what}: text ${b.text}, expected ${text}`);
      if (b.textRatio < 4.5) failing.push(`light ${b.what}: text ${b.textRatio}:1 (needs 4.5:1)`);
    }
    expect(failing).toEqual([]);
  });

  it('re-test P: in light, danger-bg is danger-50 #FEEEEA and danger text on it passes 4.5:1; dark is unchanged', async () => {
    const read = async (theme: 'light' | 'dark') => {
      const page = await openKit(theme);
      try {
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        return await page.evaluate(() => {
          const K = (window as any).LuciKit;
          const w = window as any;
          const root = w.__kit as HTMLElement;
          K.render(K.h('div', null,
            // The red message as panels place it: on the panel surface and on a raised card
            ...['surface', 'raised'].map(where => K.h('div', where === 'raised' ? { class: 'card', 'data-where': where } : { 'data-where': where, style: 'background: var(--luci-color-surface); padding: 8px' },
              K.h(K.StatusMessage, { status: 'danger', title: 'Rule removed' }, K.h('button', { type: 'button', class: 'btn-ghost' }, 'Undo'), ' detail ', K.h('button', { type: 'button', class: 'btn-link' }, 'Undo')))),
            K.h('i', { 'data-probe': 'danger-bg', style: 'background: var(--luci-color-danger-bg)' }),
            K.h('i', { 'data-probe': 'danger-50', style: 'background: var(--luci-color-danger-50)' }),
            K.h('i', { 'data-probe': 'danger-hover', style: 'background: var(--luci-color-danger-hover)' }),
            // Dark as before: nose-pink-300 at 18%, the way danger was made
            K.h('i', { 'data-probe': 'dark-want', style: 'background: color-mix(in srgb, var(--luci-color-nose-pink-300) 18%, transparent)' })
          ), root);
          const probe = (k: string) => getComputedStyle(root.querySelector(`[data-probe="${k}"]`)!).backgroundColor;
          const ratios: { what: string; ratio: number; min: number }[] = [];
          for (const box of Array.from(root.querySelectorAll('[data-where]'))) {
            const where = box.getAttribute('data-where')!;
            const msg = box.querySelector('.status-msg')!;
            ratios.push({ what: `${where}: title`, ratio: w.__contrast(msg.querySelector('.status-title')), min: 4.5 });
            ratios.push({ what: `${where}: detail`, ratio: w.__contrast(msg.querySelector('.status-detail')), min: 4.5 });
            ratios.push({ what: `${where}: button in it`, ratio: w.__contrast(msg.querySelector('.btn-ghost')), min: 4.5 });
            ratios.push({ what: `${where}: link in it`, ratio: w.__contrast(msg.querySelector('.btn-link')), min: 4.5 });
            ratios.push({ what: `${where}: icon`, ratio: w.__contrast(msg.querySelector(':scope > svg, :scope > .icon')), min: 3 });
          }
          return {
            fill: getComputedStyle(root.querySelector('[data-where="surface"] .status-msg')!).backgroundColor,
            dangerBg: probe('danger-bg'),
            danger50: probe('danger-50'),
            hover: probe('danger-hover'),
            darkWant: probe('dark-want'),
            ratios
          };
        });
      } finally {
        await page.close();
      }
    };
    const light = await read('light');
    expect(light.dangerBg, 'light: danger-bg is danger-50').toBe('rgb(254, 238, 234)');
    expect(light.danger50, 'light: the new step danger-50 is #FEEEEA').toBe('rgb(254, 238, 234)');
    expect(light.fill, 'light: the danger status message uses danger-bg').toBe('rgb(254, 238, 234)');
    expect(light.hover, 'light: the danger button hover stays #FFD3CD').toBe('rgb(255, 211, 205)');
    const dark = await read('dark');
    expect(dark.dangerBg, 'dark: danger-bg is unchanged').toBe(dark.darkWant);
    expect(dark.fill, 'dark: the danger status message fill is unchanged').toBe(dark.darkWant);
    const failing = [...light.ratios.map(r => ({ ...r, theme: 'light' })), ...dark.ratios.map(r => ({ ...r, theme: 'dark' }))]
      .filter(r => r.ratio < r.min).map(r => `${r.theme} ${r.what} ${r.ratio}:1 (needs ${r.min}:1)`);
    expect(failing).toEqual([]);
    const title = light.ratios.find(r => r.what === 'surface: title')!;
    expect(title.ratio, 'light: danger text on danger-50').toBeGreaterThanOrEqual(4.5);
  });
});

describe('Hand re-test fixes (Batch 8)', { timeout: 60_000 }, () => {
  it('re-test S-6: kit panel tabs are chips (selected ink with surface text, others surface-raised with a subtle line and ink-secondary text); tabs in a .seg track keep the tool-active fill, light and dark', async () => {
    const failing: string[] = [];
    for (const theme of ['light', 'dark'] as const) {
      const page = await openKit(theme);
      try {
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        const got = await page.evaluate(() => {
          const w = window as any;
          const root = w.__kit as HTMLElement;
          root.innerHTML = '<div style="background: var(--luci-color-surface); padding: 8px">'
            + '<div role="tablist" id="chips"><button type="button" class="btn-sm" role="tab" aria-selected="true">On spec</button><button type="button" class="btn-sm" role="tab" aria-selected="false">Changes</button></div>'
            + '<div role="tablist" class="seg" id="seg"><button type="button" role="tab" aria-selected="true" aria-pressed="true">Mine</button><button type="button" role="tab" aria-selected="false">Builder</button></div>'
            + '</div>';
          const probe = (prop: 'color' | 'background', token: string) => {
            const p = document.createElement('i');
            p.style.setProperty(prop, `var(--luci-color-${token})`);
            root.appendChild(p);
            const cs = getComputedStyle(p);
            const v = prop === 'color' ? cs.color : cs.backgroundColor;
            p.remove();
            return v;
          };
          const read = (el: Element) => {
            const cs = getComputedStyle(el);
            return { fill: cs.backgroundColor, text: cs.color, border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`, ratio: w.__contrast(el) };
          };
          const [sel, other] = Array.from(root.querySelectorAll('#chips [role="tab"]'));
          const segSel = root.querySelector('#seg [role="tab"][aria-selected="true"]')!;
          return {
            sel: read(sel!), other: read(other!), seg: read(segSel),
            ink: probe('background', 'ink'), surface: probe('color', 'surface'), raised: probe('background', 'surface-raised'),
            subtle: probe('color', 'stroke-subtle'), inkSecondary: probe('color', 'ink-secondary'),
            toolActive: probe('background', 'tool-active'), onToolActive: probe('color', 'on-tool-active')
          };
        });
        const t = theme;
        if (got.sel.fill !== got.ink) failing.push(`${t}: selected tab fill ${got.sel.fill}, expected ink ${got.ink}`);
        if (got.sel.text !== got.surface) failing.push(`${t}: selected tab text ${got.sel.text}, expected surface ${got.surface}`);
        if (got.other.fill !== got.raised) failing.push(`${t}: other tab fill ${got.other.fill}, expected surface-raised ${got.raised}`);
        if (got.other.border !== `1px solid ${got.subtle}`) failing.push(`${t}: other tab border ${got.other.border}, expected 1px solid stroke-subtle ${got.subtle}`);
        if (got.other.text !== got.inkSecondary) failing.push(`${t}: other tab text ${got.other.text}, expected ink-secondary ${got.inkSecondary}`);
        if (got.sel.ratio < 4.5) failing.push(`${t}: selected tab ${got.sel.ratio}:1 (needs 4.5:1)`);
        if (got.other.ratio < 4.5) failing.push(`${t}: other tab ${got.other.ratio}:1 (needs 4.5:1)`);
        if (got.seg.fill !== got.toolActive || got.seg.text !== got.onToolActive) failing.push(`${t}: a tab in a .seg track changed: ${got.seg.fill} / ${got.seg.text}`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('Hand re-test fixes (Batch 8c)', { timeout: 60_000 }, () => {
  it('re-test 8c H-2: a hovered, unselected panel tab chip has ink text that passes 4.5:1; its fill and line, the selected chip and the chips at rest are unchanged, light and dark', async () => {
    const failing: string[] = [];
    for (const theme of ['light', 'dark'] as const) {
      const page = await openKit(theme);
      try {
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        await page.evaluate(() => {
          const root = (window as any).__kit as HTMLElement;
          root.innerHTML = '<div style="background: var(--luci-color-surface); padding: 8px">'
            + '<div role="tablist" id="chips"><button type="button" class="btn-sm" role="tab" aria-selected="true">On spec</button><button type="button" class="btn-sm" role="tab" aria-selected="false">Changes</button></div></div>';
        });
        const token = (prop: 'color' | 'background', name: string) => page.evaluate(([p, n]) => {
          const el = document.createElement('i');
          el.style.setProperty(p!, `var(--luci-color-${n})`);
          (window as any).__kit.appendChild(el);
          const cs = getComputedStyle(el);
          const v = p === 'color' ? cs.color : cs.backgroundColor;
          el.remove();
          return v;
        }, [prop, name]);
        const read = (selected: boolean) => page.locator(`#chips [role="tab"][aria-selected="${selected}"]`).evaluate(el => {
          const cs = getComputedStyle(el);
          return { fill: cs.backgroundColor, text: cs.color, border: `${cs.borderTopWidth} ${cs.borderTopStyle} ${cs.borderTopColor}`, ratio: (window as any).__contrast(el) as number };
        });
        const want = (what: string, got: Awaited<ReturnType<typeof read>>, fill: string, text: string, border?: string) => {
          if (got.fill !== fill) failing.push(`${theme}: ${what} fill ${got.fill}, expected ${fill}`);
          if (got.text !== text) failing.push(`${theme}: ${what} text ${got.text}, expected ${text}`);
          if (border && got.border !== border) failing.push(`${theme}: ${what} line ${got.border}, expected ${border}`);
          if (got.ratio < 4.5) failing.push(`${theme}: ${what} ${got.ratio}:1 (needs 4.5:1)`);
        };
        const [ink, surface, inkText, surfaceText, inkSecondary, raised, hover, subtle] = await Promise.all([
          token('background', 'ink'), token('background', 'surface'), token('color', 'ink'), token('color', 'surface'),
          token('color', 'ink-secondary'), token('background', 'surface-raised'), token('background', 'secondary-hover'), token('color', 'stroke-subtle')
        ]);
        expect(ink).not.toBe(surface);
        const line = `1px solid ${subtle}`;
        await page.mouse.move(790, 590);
        want('chip at rest', await read(false), raised!, inkSecondary!, line);
        want('selected chip', await read(true), ink!, surfaceText!);
        await page.locator('#chips [role="tab"][aria-selected="false"]').hover();
        await page.waitForTimeout(300); // past the kit's 150 ms colour fade
        want('hovered chip', await read(false), hover!, inkText!, line);
        await page.locator('#chips [role="tab"][aria-selected="true"]').hover();
        await page.waitForTimeout(300);
        want('hovered selected chip', await read(true), ink!, surfaceText!);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('Hand re-test fixes (Batch 9)', { timeout: 60_000 }, () => {
  it('re-test S-9: the kit Badge takes an icon with a 4 gap, and Badge and Count are 22 high with micro text', async () => {
    const failing: string[] = [];
    // data-theme light and dark, and system with the OS in dark (the media query path)
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        const got = await page.evaluate(t => {
          const K = (window as any).LuciKit;
          const w = window as any;
          const root = w.__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          // On a raised card, and straight on the On spec panel and the pin popover
          const items = () => [
            K.h(K.Badge, { class: 'my-hook', 'data-what': 'icon badge' }, K.h(K.Icon, { icon: K.IconInfo, size: 'compact' }), K.h('span', null, 'No rule')),
            K.h(K.Badge, { brand: true, 'data-what': 'brand badge' }, K.h('span', null, 'Local override')),
            K.h(K.Count, { n: 2, class: 'my-hook', 'data-what': 'count' })
          ];
          const on = (cls: string) => K.h('div', { class: cls, 'data-where': cls, style: 'background: var(--luci-color-surface)' }, items());
          K.render(K.h('div', null, K.h('div', { class: 'card', 'data-where': 'card' }, items()), on('os-panel'), on('os-popover')), root);
          return Array.from(root.querySelectorAll('[data-where] > *')).map(el => {
            const cs = getComputedStyle(el);
            const svg = el.querySelector('svg');
            const word = el.querySelector(':scope > span:last-child');
            return {
              what: `${el.parentElement!.getAttribute('data-where')} ${el.getAttribute('data-what') ?? el.className}`,
              hook: el.classList.contains('my-hook'), height: el.getBoundingClientRect().height,
              font: `${cs.fontSize}/${cs.lineHeight} ${cs.fontWeight}`, padding: cs.padding,
              fill: cs.backgroundColor, behind: getComputedStyle(el.parentElement!).backgroundColor, ratio: w.__contrast(el) as number,
              gap: svg && word ? Math.round(word.getBoundingClientRect().left - svg.getBoundingClientRect().right) : null
            };
          });
        }, theme);
        expect(got).toHaveLength(9);
        for (const g of got) {
          const at = `${theme} ${g.what}`;
          if (g.height !== 22) failing.push(`${at}: ${g.height} high, expected 22`);
          if (g.font !== '12px/20px 600') failing.push(`${at}: text ${g.font}, expected micro 12px/20px 600`);
          if (g.padding !== '0px 8px') failing.push(`${at}: padding ${g.padding}, expected 0px 8px`);
          if (g.fill === g.behind) failing.push(`${at}: fill ${g.fill} is the colour behind it`);
          if (g.ratio < 4.5) failing.push(`${at}: ${g.ratio}:1 (needs 4.5:1)`);
          if (g.gap !== null && g.gap !== 4) failing.push(`${at}: ${g.gap} between the icon and the word, expected 4`);
        }
        if (got.filter(g => g.hook).length !== 6) failing.push(`${theme}: Badge and Count drop the class they are given`);
        if (got.filter(g => /(icon badge|brand badge|count)$/.test(g.what)).length !== 9) failing.push(`${theme}: Badge and Count drop their data attributes`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-9: the Capture scope pill and the Feedback page note count look as before', async () => {
    const page = await openKit('light');
    try {
      const got = await page.evaluate(css => {
        const look = (styles: string, html: string, sel: string) => {
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          root.innerHTML = `<style>${styles}</style><div class="luci-theme" data-theme="light">${html}</div>`;
          document.body.appendChild(host);
          const el = root.querySelector(sel)!;
          const cs = getComputedStyle(el);
          return { height: Math.round(el.getBoundingClientRect().height), fill: cs.backgroundColor, color: cs.color, padding: cs.padding };
        };
        return {
          scope: look(css.toolbar, '<div class="panel"><span class="scope-pill badge">component</span></div>', '.scope-pill'),
          notes: look(css.feedback, '<div class="panel"><div class="page-group"><h3>Pricing <span class="count">2 notes</span></h3></div></div>', '.count')
        };
      }, { toolbar: TOOLBAR_CSS, feedback: FEEDBACK_CSS });
      expect(got.scope).toEqual({ height: 22, fill: 'rgb(235, 229, 224)', color: 'rgb(43, 43, 43)', padding: '0px 8px' });
      expect(got.notes.fill, 'the note count has no fill').toBe('rgba(0, 0, 0, 0)');
      expect(got.notes.padding).toBe('0px');
    } finally {
      await page.close();
    }
  });
});

describe('Hand re-test fixes (Batch 10)', { timeout: 60_000 }, () => {
  it('re-test scope pill: the Capture scope pill stands out from its file row, light, dark and system', async () => {
    const failing: string[] = [];
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        await page.addScriptTag({ content: CONTRAST_HELPERS });
        const got = await page.evaluate(({ css, t }) => {
          const w = window as any;
          const host = document.createElement('div');
          const root = host.attachShadow({ mode: 'open' });
          root.innerHTML = `<style>${css}</style><div class="luci-theme" data-theme="${t}"><div class="panel result-panel" role="dialog" aria-label="Capture file"><div class="panel-body"><div class="file-row"><div class="file" data-part="file-name">example-com.component.button.design.md</div><span class="scope-pill badge">component</span></div></div></div></div>`;
          document.body.appendChild(host);
          const panel = root.querySelector('.panel')!;
          const row = root.querySelector('.file-row')!;
          const file = root.querySelector('[data-part="file-name"]')!;
          const pill = root.querySelector('.scope-pill')!;
          const pillCs = getComputedStyle(pill);
          return {
            panelFill: getComputedStyle(panel).backgroundColor,
            rowFill: getComputedStyle(row).backgroundColor,
            pillFill: pillCs.backgroundColor,
            pillContrast: w.__contrast(pill) as number,
            fileContrast: w.__contrast(file) as number,
            height: pill.getBoundingClientRect().height,
            padding: pillCs.padding,
            font: `${pillCs.fontSize}/${pillCs.lineHeight} ${pillCs.fontWeight}`
          };
        }, { css: TOOLBAR_CSS, t: theme });
        const fills = `pill ${got.pillFill}, row ${got.rowFill}, panel ${got.panelFill}`;
        if (got.pillFill === got.rowFill) failing.push(`${theme}: the pill's fill is the row's fill (${fills})`);
        if (got.pillContrast < 4.5) failing.push(`${theme}: pill contrast ${got.pillContrast}:1 (needs 4.5:1; ${fills})`);
        if (got.fileContrast < 4.5) failing.push(`${theme}: file name contrast ${got.fileContrast}:1 (needs 4.5:1; ${fills})`);
        if (got.height !== 22) failing.push(`${theme}: pill ${got.height} high, expected 22 (${fills})`);
        if (got.padding !== '0px 8px') failing.push(`${theme}: pill padding ${got.padding}, expected 0px 8px (${fills})`);
        if (got.font !== '12px/20px 600') failing.push(`${theme}: pill text ${got.font}, expected 12px/20px 600 (${fills})`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('Hand re-test fixes (Batch 10b)', { timeout: 60_000 }, () => {
  it('re-test S-13: On spec and kit raw sizes with an exact token use the token, the same pixels, and the code lines are micro size, light, dark and system', async () => {
    const failing: string[] = [];
    const readDecl = (css: string, selector: string, prop: string): string | undefined => {
      const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
      let found: string | undefined;
      for (const [, rawSel, rawBody] of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        if (rawSel!.replace(/\s+/g, ' ').trim() !== selector) continue;
        for (const decl of rawBody!.split(';')) {
          const colon = decl.indexOf(':');
          if (colon === -1) continue;
          if (decl.slice(0, colon).trim().toLowerCase() === prop) {
            found = decl.slice(colon + 1).replace(/\s+/g, ' ').trim();
          }
        }
      }
      return found;
    };

    const swaps: { name: string; css: string; selector: string; prop: string; want: string }[] = [
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.luci-theme button.os-pin', prop: 'padding', want: 'var(--luci-space-4) var(--luci-space-8)' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.luci-theme button.os-pin::before', prop: 'inset', want: 'calc(var(--luci-space-8) * -1)' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.os-popover', prop: 'max-width', want: 'calc(100vw - var(--luci-space-24))' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.os-panel', prop: 'width', want: 'min(460px, calc(100vw - var(--luci-space-24)))' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.luci-theme button.os-comp-link', prop: 'padding', want: 'var(--luci-space-4)' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.luci-theme button.os-comp-link', prop: 'margin', want: 'calc(var(--luci-space-4) * -1)' },
      { name: 'ON_SPEC_CSS', css: ON_SPEC_CSS, selector: '.os-comp-sel', prop: 'font', want: 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)' },
      { name: 'UI_CSS', css: UI_CSS, selector: '.luci-theme .repo-btn', prop: 'height', want: 'var(--luci-space-32)' },
      { name: 'UI_CSS', css: UI_CSS, selector: '.luci-theme .repo-btn .gh-mark', prop: 'width', want: 'var(--luci-space-16)' },
      { name: 'UI_CSS', css: UI_CSS, selector: '.luci-theme .repo-btn .gh-mark', prop: 'height', want: 'var(--luci-space-16)' },
      { name: 'UI_CSS', css: UI_CSS, selector: '.luci-theme .repo-btn .gh-mark svg', prop: 'width', want: 'var(--luci-space-16)' },
      { name: 'UI_CSS', css: UI_CSS, selector: '.luci-theme .repo-btn .gh-mark svg', prop: 'height', want: 'var(--luci-space-16)' }
    ];
    for (const s of swaps) {
      const got = readDecl(s.css, s.selector, s.prop);
      if (got !== s.want) failing.push(`${s.name} ${s.selector} ${s.prop}: got ${JSON.stringify(got)}, expected ${JSON.stringify(s.want)}`);
    }

    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        const got = await page.evaluate(({ t, onSpecCss }) => {
          const root = (window as any).__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          const extraStyle = document.createElement('style');
          extraStyle.textContent = onSpecCss;
          (root.getRootNode() as ShadowRoot).appendChild(extraStyle);
          root.innerHTML = ''
            + '<button type="button" class="os-pin" data-part="on-spec-pin" data-spec-state="on-spec">1</button>'
            + '<div class="os-popover" role="dialog" aria-label="On spec: Button" data-part="on-spec-popover">Popover</div>'
            + '<div class="os-panel" role="dialog" aria-label="Blink" data-part="on-spec-panel">'
            + '  <ul class="os-list"><li class="os-row"><div class="os-row-top"><div class="os-comp-meta">'
            + '    <button type="button" class="os-comp-link" data-action="locate-component"><span class="os-comp-name">Button</span></button>'
            + '    <span class="os-comp-sel">.btn-primary</span>'
            + '  </div></div></li></ul>'
            + '</div>'
            + '<a class="repo-btn" data-part="repo" href="#repo">'
            + '  <span class="gh-mark" aria-hidden="true"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"></svg></span>'
            + '  <span class="repo-version">v0.3.0</span><span class="repo-beta">Beta</span>'
            + '</a>'
            + '<i data-probe="font-code" style="font-family: var(--luci-font-code)"></i>';
          const pin = root.querySelector('.os-pin')!;
          const pinCs = getComputedStyle(pin);
          const pinBefore = getComputedStyle(pin, '::before');
          const popoverCs = getComputedStyle(root.querySelector('.os-popover')!);
          const panelCs = getComputedStyle(root.querySelector('.os-panel')!);
          const linkCs = getComputedStyle(root.querySelector('button.os-comp-link')!);
          const selCs = getComputedStyle(root.querySelector('.os-comp-sel')!);
          const codeFont = getComputedStyle(root.querySelector('[data-probe="font-code"]')!).fontFamily;
          const repoBtnCs = getComputedStyle(root.querySelector('.repo-btn')!);
          const ghMarkCs = getComputedStyle(root.querySelector('.repo-btn .gh-mark')!);
          const ghSvgCs = getComputedStyle(root.querySelector('.repo-btn .gh-mark svg')!);
          return {
            pinPadding: pinCs.padding,
            pinBeforeInset: [pinBefore.top, pinBefore.right, pinBefore.bottom, pinBefore.left],
            popoverMaxWidth: popoverCs.maxWidth,
            panelWidth: panelCs.width,
            linkPadding: linkCs.padding,
            linkMargin: linkCs.margin,
            selFontSize: selCs.fontSize,
            selLineHeight: selCs.lineHeight,
            selFontFamily: selCs.fontFamily,
            selFontWeight: selCs.fontWeight,
            codeFont,
            repoBtnHeight: repoBtnCs.height,
            ghMarkSize: [ghMarkCs.width, ghMarkCs.height],
            ghSvgSize: [ghSvgCs.width, ghSvgCs.height]
          };
        }, { t: theme, onSpecCss: ON_SPEC_CSS });

        if (got.pinPadding !== '4px 8px') failing.push(`${theme}: .os-pin padding ${got.pinPadding}, expected 4px 8px`);
        if (got.pinBeforeInset.some(v => v !== '-8px')) failing.push(`${theme}: .os-pin::before inset [${got.pinBeforeInset.join(', ')}], expected -8px on all four sides`);
        if (got.popoverMaxWidth !== '776px') failing.push(`${theme}: .os-popover max-width ${got.popoverMaxWidth}, expected 776px`);
        if (got.panelWidth !== '460px') failing.push(`${theme}: .os-panel width ${got.panelWidth}, expected 460px`);
        if (got.linkPadding !== '4px') failing.push(`${theme}: button.os-comp-link padding ${got.linkPadding}, expected 4px`);
        if (got.linkMargin !== '-4px') failing.push(`${theme}: button.os-comp-link margin ${got.linkMargin}, expected -4px`);
        if (got.selFontSize !== '12px') failing.push(`${theme}: .os-comp-sel font-size ${got.selFontSize}, expected 12px`);
        if (got.selLineHeight !== '20px') failing.push(`${theme}: .os-comp-sel line-height ${got.selLineHeight}, expected 20px`);
        if (got.selFontFamily !== got.codeFont) failing.push(`${theme}: .os-comp-sel font-family ${got.selFontFamily}, expected ${got.codeFont}`);
        if (got.selFontWeight !== '500') failing.push(`${theme}: .os-comp-sel font-weight ${got.selFontWeight}, expected 500`);
        if (got.repoBtnHeight !== '32px') failing.push(`${theme}: .repo-btn height ${got.repoBtnHeight}, expected 32px`);
        if (got.ghMarkSize[0] !== '16px' || got.ghMarkSize[1] !== '16px') failing.push(`${theme}: .repo-btn .gh-mark ${got.ghMarkSize.join('x')}, expected 16pxx16px`);
        if (got.ghSvgSize[0] !== '16px' || got.ghSvgSize[1] !== '16px') failing.push(`${theme}: .repo-btn .gh-mark svg ${got.ghSvgSize.join('x')}, expected 16pxx16px`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });
});

describe('Hand re-test fixes (Batch 10c)', { timeout: 60_000 }, () => {
  const readAll = (css: string, selector: string, prop: string): string[] => {
    const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
    const wantSel = selector.replace(/\s+/g, ' ').trim();
    const wantProp = prop.toLowerCase();
    const out: string[] = [];
    const collect = (body: string) => {
      for (const decl of body.split(';')) {
        const colon = decl.indexOf(':');
        if (colon === -1) continue;
        if (decl.slice(0, colon).trim().toLowerCase() === wantProp) {
          out.push(decl.slice(colon + 1).replace(/\s+/g, ' ').trim());
        }
      }
    };
    if (wantSel.startsWith('@keyframes')) {
      for (const [, rawKf, rawKfBody] of clean.matchAll(/(@keyframes\s+[^{]+)\{((?:[^{}]*|\{[^{}]*\})*)\}/g)) {
        if (rawKf!.replace(/\s+/g, ' ').trim() !== wantSel) continue;
        for (const [, rawStep, rawBody] of rawKfBody!.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
          if (rawStep!.replace(/\s+/g, ' ').trim() !== 'from') continue;
          collect(rawBody!);
        }
      }
      return out;
    }
    for (const [, rawSel, rawBody] of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (rawSel!.replace(/\s+/g, ' ').trim() !== wantSel) continue;
      collect(rawBody!);
    }
    return out;
  };

  it('re-test S-13 10c exact token swaps and widths: every value is the same pixels, light, dark and system', async () => {
    const failing: string[] = [];
    type Sheet = 'TOOLBAR' | 'ON_SPEC' | 'KIT' | 'SPINNER';
    const swaps: readonly [Sheet, string, string, string | readonly string[]][] = [
      ['TOOLBAR', '.luci-theme', '--luci-btn-h', 'var(--luci-space-32)'],
      ['SPINNER', '.spinner', 'width', 'var(--luci-space-16)'],
      ['SPINNER', '.spinner', 'height', 'var(--luci-space-16)'],
      ['SPINNER', 'button .spinner', 'width', 'var(--luci-space-12)'],
      ['SPINNER', 'button .spinner', 'height', 'var(--luci-space-12)'],
      ['TOOLBAR', '.shell', 'max-width', 'calc(100vw - var(--luci-space-24))'],
      ['TOOLBAR', '.shell', 'max-height', 'calc(100vh - var(--luci-space-24))'],
      ['TOOLBAR', '.bar', 'max-width', 'calc(100vw - var(--luci-space-24))'],
      ['TOOLBAR', '.luci-theme .shell[data-v="bottom"] > .bar [data-tip]:not([data-tip-align])::after', 'transform', 'translate(-50%, var(--luci-space-4))'],
      ['TOOLBAR', '.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="left"]::after', 'transform', 'translate(0, var(--luci-space-4))'],
      ['TOOLBAR', '.luci-theme .shell[data-v="bottom"] > .bar [data-tip][data-tip-align="right"]::after', 'transform', 'translate(0, var(--luci-space-4))'],
      ['TOOLBAR', '.luci-theme .bar button', '--luci-btn-h', 'var(--luci-space-40)'],
      ['TOOLBAR', '.luci-theme .bar .tool, .luci-theme .bar .menu-btn', '--luci-btn-h', 'var(--luci-size-toolbar-button)'],
      ['TOOLBAR', '.bar-sep', 'height', 'var(--luci-space-24)'],
      ['TOOLBAR', '.luci-theme .bar .menu-btn', 'width', 'var(--luci-size-toolbar-button)'],
      ['TOOLBAR', ':host([data-h="right"]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu)', 'right', 'var(--luci-x, var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-h="left"]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu)', 'left', 'var(--luci-x, var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v="bottom"]) :is(.shell, .bar:not(.shell > .bar))', 'bottom', 'var(--luci-y, var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v="bottom"]) :is(.sub:not(.shell > .sub), .panel:not(.shell > .panel))', 'bottom', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8))'],
      ['TOOLBAR', ':host([data-v="bottom"]) .menu', 'bottom', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)))'],
      ['TOOLBAR', ':host([data-v="top"]) :is(.shell, .bar:not(.shell > .bar))', 'top', 'var(--luci-y, var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v="top"]) :is(.sub:not(.shell > .sub), .panel:not(.shell > .panel))', 'top', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-8))'],
      ['TOOLBAR', ':host([data-v="top"]) .menu', 'top', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)))'],
      ['TOOLBAR', ':host([data-v]) .shell', 'max-height', 'calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v]) .panel:not(.shell > .panel)', 'max-height', 'min(72vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32)))'],
      ['TOOLBAR', ':host([data-v]) .layout-panel:not(.shell > .panel)', 'max-height', ['min(80vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32)))', 'min(45vh, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-space-32)))']],
      ['TOOLBAR', '@keyframes luci-rise', 'transform', 'translateY(var(--luci-space-8))'],
      ['TOOLBAR', '@keyframes luci-drop', 'transform', 'translateY(calc(var(--luci-space-8) * -1))'],
      ['TOOLBAR', ':host([data-v="bottom"]) .bar [data-tip]:not([data-tip-align])::after', 'transform', 'translate(-50%, var(--luci-space-4))'],
      ['TOOLBAR', ':host([data-v="bottom"]) .bar [data-tip][data-tip-align="left"]::after', 'transform', 'translate(0, var(--luci-space-4))'],
      ['TOOLBAR', ':host([data-v="bottom"]) .bar [data-tip][data-tip-align="right"]::after', 'transform', 'translate(0, var(--luci-space-4))'],
      ['TOOLBAR', ':host([data-v="bottom"]) .wf', 'padding-bottom', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v="top"]) .wf-tools', 'padding-top', 'calc(var(--luci-y, var(--luci-space-12)) + var(--luci-bar-h, var(--luci-space-64)) + var(--luci-space-12))'],
      ['TOOLBAR', ':host([data-v]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu)', 'left', 'var(--luci-space-8)'],
      ['TOOLBAR', ':host([data-v]) :is(.shell, .bar:not(.shell > .bar), .sub:not(.shell > .sub), .panel:not(.shell > .panel), .menu)', 'right', 'var(--luci-space-8)'],
      ['TOOLBAR', ':host([data-v]) .luci-theme .bar :is(.tool, .split .caret)', '--luci-btn-h', 'var(--luci-size-touch-target)'],
      ['TOOLBAR', ':host([data-v]) .bar .conn', 'height', 'var(--luci-size-touch-target)'],
      ['TOOLBAR', '.sub', 'width', 'min(420px, calc(100vw - var(--luci-space-24)))'],
      ['TOOLBAR', '.shell > .sub', 'width', 'min(calc(var(--luci-space-80) * 7), calc(100vw - var(--luci-space-24)))'],
      ['TOOLBAR', '.panel', 'width', 'min(calc(var(--luci-space-80) * 6), calc(100vw - var(--luci-space-24)))'],
      ['TOOLBAR', '.shell > .panel', 'width', 'min(calc(var(--luci-space-80) * 7), calc(100vw - var(--luci-space-24)))'],
      ['TOOLBAR', '.seg button::before', 'inset', 'calc(var(--luci-space-8) * -1) 0'],
      ['TOOLBAR', '.items textarea', 'min-height', 'var(--luci-space-40)'],
      ['TOOLBAR', 'textarea.preview', 'height', 'calc(var(--luci-space-40) * 7)'],
      ['TOOLBAR', 'textarea.preview', 'min-height', 'calc(var(--luci-space-40) * 3)'],
      ['TOOLBAR', 'textarea[data-part="instructions"]', 'min-height', 'var(--luci-space-64)'],
      ['TOOLBAR', 'pre.preview', 'max-height', 'calc(var(--luci-space-80) * 3)'],
      ['TOOLBAR', 'pre', 'min-height', 'var(--luci-space-80)'],
      ['TOOLBAR', '.chip', 'width', 'var(--luci-space-16)'],
      ['TOOLBAR', '.chip', 'height', 'var(--luci-space-16)'],
      ['TOOLBAR', '.loupe', 'width', 'calc(var(--luci-space-40) * 3)'],
      ['TOOLBAR', '.loupe', 'height', 'calc(var(--luci-space-40) * 3)'],
      ['TOOLBAR', '.kbd', 'min-width', 'var(--luci-space-24)'],
      ['TOOLBAR', '.status-dot', 'width', 'var(--luci-space-8)'],
      ['TOOLBAR', '.status-dot', 'height', 'var(--luci-space-8)'],
      ['TOOLBAR', '.port-input', 'padding', 'var(--luci-space-4) var(--luci-space-8)'],
      ['TOOLBAR', '.luci-theme .swatches button::before', 'inset', 'calc(var(--luci-space-8) * -1)'],
      ['TOOLBAR', '.upd-notes-body', 'max-height', 'calc(var(--luci-space-80) * 2)'],
      ['ON_SPEC', '.upd-banner', 'width', 'min(360px, calc(100vw - var(--luci-space-24)))']
    ];

    const toolbarCss = TOOLBAR_CSS.replace(UI_CSS, '');
    const sheetsFor = (sheet: Sheet): [string, string][] => {
      if (sheet === 'TOOLBAR') return [['TOOLBAR', toolbarCss]];
      if (sheet === 'ON_SPEC') return [['ON_SPEC', ON_SPEC_CSS]];
      if (sheet === 'KIT') return [['KIT', UI_CSS]];
      return [['TOOLBAR', toolbarCss], ['ON_SPEC', ON_SPEC_CSS]];
    };

    for (const [sheet, selector, prop, want] of swaps) {
      const expected = Array.isArray(want) ? [...want] : [want];
      for (const [sheetName, css] of sheetsFor(sheet)) {
        const got = readAll(css, selector, prop);
        if (got.length !== expected.length || got.some((v, i) => v !== expected[i])) {
          failing.push(`${sheetName} ${selector} ${prop}: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }

    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        const got = await page.evaluate(({ t, tbCss, osCss }) => {
          const root = (window as any).__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          const extraStyle = document.createElement('style');
          extraStyle.textContent = `${tbCss}\n${osCss}`;
          (root.getRootNode() as ShadowRoot).appendChild(extraStyle);
          root.innerHTML = ''
            + '<div class="bar" role="toolbar">'
            + '  <button type="button" class="tool btn-icon" aria-label="Tool">T</button>'
            + '  <span class="bar-sep"></span>'
            + '  <button type="button" class="menu-btn" aria-label="Menu">M</button>'
            + '</div>'
            + '<div class="panel" id="solo-panel">'
            + '  <textarea class="preview"></textarea>'
            + '  <pre class="preview">x</pre>'
            + '  <div class="project-header"><span class="status-dot online"></span></div>'
            + '  <span class="kbd">Esc</span>'
            + '  <div class="loading"><span class="spinner" id="solo-spinner"></span></div>'
            + '  <button type="button"><span class="spinner" id="btn-spinner"></span></button>'
            + '</div>'
            + '<div class="sub" id="solo-sub">Hint</div>'
            + '<div class="shell">'
            + '  <div class="sub" id="shell-sub">Hint</div>'
            + '  <div class="panel" id="shell-panel">Panel</div>'
            + '</div>'
            + '<div class="upd-banner" role="status">Update</div>'
            + '<span class="chip" style="display: block"></span>'
            + '<div class="loupe"></div>';

          const barCs = getComputedStyle(root.querySelector('.bar')!);
          const toolCs = getComputedStyle(root.querySelector('.bar .tool.btn-icon')!);
          const menuCs = getComputedStyle(root.querySelector('.bar .menu-btn')!);
          const sepCs = getComputedStyle(root.querySelector('.bar-sep')!);
          const soloPanelCs = getComputedStyle(root.querySelector('#solo-panel')!);
          const shellPanelCs = getComputedStyle(root.querySelector('#shell-panel')!);
          const soloSubCs = getComputedStyle(root.querySelector('#solo-sub')!);
          const shellSubCs = getComputedStyle(root.querySelector('#shell-sub')!);
          const bannerCs = getComputedStyle(root.querySelector('.upd-banner')!);
          const textareaCs = getComputedStyle(root.querySelector('textarea.preview')!);
          const preCs = getComputedStyle(root.querySelector('pre.preview')!);
          const chipCs = getComputedStyle(root.querySelector('.chip')!);
          const loupeCs = getComputedStyle(root.querySelector('.loupe')!);
          const dotCs = getComputedStyle(root.querySelector('.project-header .status-dot')!);
          const kbdCs = getComputedStyle(root.querySelector('.kbd')!);
          const soloSpinnerCs = getComputedStyle(root.querySelector('#solo-spinner')!);
          const btnSpinnerCs = getComputedStyle(root.querySelector('#btn-spinner')!);

          return {
            barMaxWidth: barCs.maxWidth,
            toolSize: [toolCs.width, toolCs.height],
            menuWidth: menuCs.width,
            sepHeight: sepCs.height,
            soloPanelWidth: soloPanelCs.width,
            shellPanelWidth: shellPanelCs.width,
            soloSubWidth: soloSubCs.width,
            shellSubWidth: shellSubCs.width,
            bannerWidth: bannerCs.width,
            textareaHeight: textareaCs.height,
            textareaMinHeight: textareaCs.minHeight,
            preMaxHeight: preCs.maxHeight,
            preMinHeight: preCs.minHeight,
            chipSize: [chipCs.width, chipCs.height],
            loupeSize: [loupeCs.width, loupeCs.height],
            dotSize: [dotCs.width, dotCs.height],
            kbdMinWidth: kbdCs.minWidth,
            soloSpinnerSize: [soloSpinnerCs.width, soloSpinnerCs.height],
            btnSpinnerSize: [btnSpinnerCs.width, btnSpinnerCs.height]
          };
        }, { t: theme, tbCss: TOOLBAR_CSS, osCss: ON_SPEC_CSS });

        if (got.barMaxWidth !== '776px') failing.push(`${theme}: .bar max-width ${got.barMaxWidth}, expected 776px`);
        if (got.toolSize[0] !== '48px' || got.toolSize[1] !== '48px') failing.push(`${theme}: .bar .tool.btn-icon ${got.toolSize.join('x')}, expected 48pxx48px`);
        if (got.menuWidth !== '48px') failing.push(`${theme}: .bar .menu-btn width ${got.menuWidth}, expected 48px`);
        if (got.sepHeight !== '24px') failing.push(`${theme}: .bar-sep height ${got.sepHeight}, expected 24px`);
        if (got.soloPanelWidth !== '480px') failing.push(`${theme}: .panel width ${got.soloPanelWidth}, expected 480px`);
        if (got.shellPanelWidth !== '560px') failing.push(`${theme}: .shell > .panel width ${got.shellPanelWidth}, expected 560px`);
        if (got.soloSubWidth !== '420px') failing.push(`${theme}: .sub width ${got.soloSubWidth}, expected 420px`);
        if (got.shellSubWidth !== '560px') failing.push(`${theme}: .shell > .sub width ${got.shellSubWidth}, expected 560px`);
        if (got.bannerWidth !== '360px') failing.push(`${theme}: .upd-banner width ${got.bannerWidth}, expected 360px`);
        if (got.textareaHeight !== '280px') failing.push(`${theme}: textarea.preview height ${got.textareaHeight}, expected 280px`);
        if (got.textareaMinHeight !== '120px') failing.push(`${theme}: textarea.preview min-height ${got.textareaMinHeight}, expected 120px`);
        if (got.preMaxHeight !== '240px') failing.push(`${theme}: pre.preview max-height ${got.preMaxHeight}, expected 240px`);
        if (got.preMinHeight !== '80px') failing.push(`${theme}: pre.preview min-height ${got.preMinHeight}, expected 80px`);
        if (got.chipSize[0] !== '16px' || got.chipSize[1] !== '16px') failing.push(`${theme}: .chip ${got.chipSize.join('x')}, expected 16pxx16px`);
        if (got.loupeSize[0] !== '120px' || got.loupeSize[1] !== '120px') failing.push(`${theme}: .loupe ${got.loupeSize.join('x')}, expected 120pxx120px`);
        if (got.dotSize[0] !== '8px' || got.dotSize[1] !== '8px') failing.push(`${theme}: .status-dot ${got.dotSize.join('x')}, expected 8pxx8px`);
        if (got.kbdMinWidth !== '24px') failing.push(`${theme}: .kbd min-width ${got.kbdMinWidth}, expected 24px`);
        if (got.soloSpinnerSize[0] !== '16px' || got.soloSpinnerSize[1] !== '16px') failing.push(`${theme}: .spinner ${got.soloSpinnerSize.join('x')}, expected 16pxx16px`);
        if (got.btnSpinnerSize[0] !== '12px' || got.btnSpinnerSize[1] !== '12px') failing.push(`${theme}: button .spinner ${got.btnSpinnerSize.join('x')}, expected 12pxx12px`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-13 10c type sizes: code text, project lines, count badge and repo pill use the type tokens, light, dark and system', async () => {
    const failing: string[] = [];
    type Sheet = 'TOOLBAR' | 'ON_SPEC' | 'KIT' | 'SPINNER';
    const swaps: readonly [Sheet, string, string, string | readonly string[]][] = [
      ['TOOLBAR', '.files code, [data-part="file-view-box"] code', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', 'pre', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.file', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.label, .swatch', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.kbd', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.port-input', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.rule code', 'font', 'var(--luci-type-code-weight) var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-code)'],
      ['TOOLBAR', '.project-path', 'font-size', 'var(--luci-type-micro-size)'],
      ['TOOLBAR', '.project-path', 'line-height', 'var(--luci-type-micro-line)'],
      ['TOOLBAR', '.project-hint', 'font-size', 'var(--luci-type-micro-size)'],
      ['TOOLBAR', '.project-hint', 'line-height', 'var(--luci-type-micro-line)'],
      ['KIT', '.btn-badge', 'min-width', 'var(--luci-space-20)'],
      ['KIT', '.btn-badge', 'height', 'var(--luci-space-20)'],
      ['KIT', '.btn-badge', 'padding', '0 var(--luci-space-4)'],
      ['KIT', '.btn-badge', 'font', '600 var(--luci-type-micro-size)/var(--luci-type-micro-line) var(--luci-font-body)'],
      ['KIT', '.luci-theme .repo-btn', 'font', '600 var(--luci-type-code-size)/var(--luci-type-code-line) var(--luci-font-code)'],
      ['KIT', '.luci-theme .repo-btn .repo-beta', 'height', 'var(--luci-space-20)'],
      ['KIT', '.luci-theme .repo-btn .repo-beta', 'padding', '0 var(--luci-space-4)'],
      ['KIT', '.luci-theme .repo-btn .repo-beta', 'font', '700 var(--luci-type-micro-size)/1.2 var(--luci-font-body)'],
      ['KIT', '.luci-theme .repo-btn .repo-beta', 'margin-left', 'var(--luci-space-4)']
    ];

    const toolbarCss = TOOLBAR_CSS.replace(UI_CSS, '');
    const sheetsFor = (sheet: Sheet): [string, string][] => {
      if (sheet === 'TOOLBAR') return [['TOOLBAR', toolbarCss]];
      if (sheet === 'ON_SPEC') return [['ON_SPEC', ON_SPEC_CSS]];
      if (sheet === 'KIT') return [['KIT', UI_CSS]];
      return [['TOOLBAR', toolbarCss], ['ON_SPEC', ON_SPEC_CSS]];
    };

    for (const [sheet, selector, prop, want] of swaps) {
      const expected = Array.isArray(want) ? [...want] : [want];
      for (const [sheetName, css] of sheetsFor(sheet)) {
        const got = readAll(css, selector, prop);
        if (got.length !== expected.length || got.some((v, i) => v !== expected[i])) {
          failing.push(`${sheetName} ${selector} ${prop}: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }

    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        const got = await page.evaluate(({ t, tbCss, osCss }) => {
          const root = (window as any).__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          const extraStyle = document.createElement('style');
          extraStyle.textContent = `${tbCss}\n${osCss}`;
          (root.getRootNode() as ShadowRoot).appendChild(extraStyle);
          root.innerHTML = ''
            + '<ul class="files"><li><span><code>a.ts</code></span></li></ul>'
            + '<pre>code</pre>'
            + '<div class="file">a.ts</div>'
            + '<div class="label">tag</div>'
            + '<div class="swatch"><span>#fff</span></div>'
            + '<span class="kbd">Esc</span>'
            + '<input class="port-input" value="4400">'
            + '<div class="row"><div class="rule"><code>rule</code></div></div>'
            + '<div class="project-card"><div class="project-info">'
            + '  <span class="project-path">/tmp/app</span>'
            + '  <span class="project-hint">Connected</span>'
            + '</div></div>'
            + '<button type="button" class="tool btn-icon" aria-label="Tool">T<span class="btn-badge">3</span></button>'
            + '<a class="repo-btn" data-part="repo" href="#repo">'
            + '  <span class="gh-mark" aria-hidden="true"><svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true"></svg></span>'
            + '  <span class="repo-version">v0.3.0</span><span class="repo-beta">Beta</span>'
            + '</a>'
            + '<i data-probe="font-code" style="font-family: var(--luci-font-code)"></i>';

          const codeFont = getComputedStyle(root.querySelector('[data-probe="font-code"]')!).fontFamily;
          const readType = (sel: string) => {
            const cs = getComputedStyle(root.querySelector(sel)!);
            return { fontSize: cs.fontSize, lineHeight: cs.lineHeight, fontWeight: cs.fontWeight, fontFamily: cs.fontFamily };
          };
          const badgeCs = getComputedStyle(root.querySelector('.btn-badge')!);
          const repoBtnCs = getComputedStyle(root.querySelector('.repo-btn')!);
          const repoBetaCs = getComputedStyle(root.querySelector('.repo-btn .repo-beta')!);

          return {
            codeFont,
            codeEls: [
              ['.files code', readType('.files code')],
              ['pre', readType('pre')],
              ['.file', readType('.file')],
              ['.label', readType('.label')],
              ['.swatch', readType('.swatch')],
              ['.kbd', readType('.kbd')],
              ['input.port-input', readType('input.port-input')],
              ['.rule code', readType('.rule code')]
            ] as const,
            projectPath: readType('.project-path'),
            projectHint: readType('.project-hint'),
            badge: {
              width: badgeCs.width,
              height: badgeCs.height,
              fontSize: badgeCs.fontSize,
              lineHeight: badgeCs.lineHeight,
              padding: badgeCs.padding,
              fontWeight: badgeCs.fontWeight
            },
            repoBtn: {
              height: repoBtnCs.height,
              fontSize: repoBtnCs.fontSize,
              lineHeight: repoBtnCs.lineHeight,
              fontWeight: repoBtnCs.fontWeight
            },
            repoBeta: {
              height: repoBetaCs.height,
              fontSize: repoBetaCs.fontSize,
              padding: repoBetaCs.padding,
              marginLeft: repoBetaCs.marginLeft,
              fontWeight: repoBetaCs.fontWeight,
              textTransform: repoBetaCs.textTransform
            }
          };
        }, { t: theme, tbCss: TOOLBAR_CSS, osCss: ON_SPEC_CSS });

        for (const [sel, r] of got.codeEls) {
          if (r.fontSize !== '12px') failing.push(`${theme}: ${sel} font-size ${r.fontSize}, expected 12px`);
          if (r.lineHeight !== '20px') failing.push(`${theme}: ${sel} line-height ${r.lineHeight}, expected 20px`);
          if (r.fontWeight !== '500') failing.push(`${theme}: ${sel} font-weight ${r.fontWeight}, expected 500`);
          if (r.fontFamily !== got.codeFont) failing.push(`${theme}: ${sel} font-family ${r.fontFamily}, expected ${got.codeFont}`);
        }
        for (const [sel, r] of [['.project-path', got.projectPath], ['.project-hint', got.projectHint]] as const) {
          if (r.fontSize !== '12px') failing.push(`${theme}: ${sel} font-size ${r.fontSize}, expected 12px`);
          if (r.lineHeight !== '20px') failing.push(`${theme}: ${sel} line-height ${r.lineHeight}, expected 20px`);
        }
        if (got.badge.width !== '20px' || got.badge.height !== '20px') failing.push(`${theme}: .btn-badge ${got.badge.width}x${got.badge.height}, expected 20pxx20px`);
        if (got.badge.fontSize !== '12px') failing.push(`${theme}: .btn-badge font-size ${got.badge.fontSize}, expected 12px`);
        if (got.badge.lineHeight !== '20px') failing.push(`${theme}: .btn-badge line-height ${got.badge.lineHeight}, expected 20px`);
        if (got.badge.padding !== '0px 4px') failing.push(`${theme}: .btn-badge padding ${got.badge.padding}, expected 0px 4px`);
        if (got.badge.fontWeight !== '600') failing.push(`${theme}: .btn-badge font-weight ${got.badge.fontWeight}, expected 600`);
        if (got.repoBtn.height !== '32px') failing.push(`${theme}: .repo-btn height ${got.repoBtn.height}, expected 32px`);
        if (got.repoBtn.fontSize !== '14px') failing.push(`${theme}: .repo-btn font-size ${got.repoBtn.fontSize}, expected 14px`);
        if (got.repoBtn.lineHeight !== '22px') failing.push(`${theme}: .repo-btn line-height ${got.repoBtn.lineHeight}, expected 22px`);
        if (got.repoBtn.fontWeight !== '600') failing.push(`${theme}: .repo-btn font-weight ${got.repoBtn.fontWeight}, expected 600`);
        if (got.repoBeta.height !== '20px') failing.push(`${theme}: .repo-btn .repo-beta height ${got.repoBeta.height}, expected 20px`);
        if (got.repoBeta.fontSize !== '12px') failing.push(`${theme}: .repo-btn .repo-beta font-size ${got.repoBeta.fontSize}, expected 12px`);
        if (got.repoBeta.padding !== '0px 4px') failing.push(`${theme}: .repo-btn .repo-beta padding ${got.repoBeta.padding}, expected 0px 4px`);
        if (got.repoBeta.marginLeft !== '4px') failing.push(`${theme}: .repo-btn .repo-beta margin-left ${got.repoBeta.marginLeft}, expected 4px`);
        if (got.repoBeta.fontWeight !== '700') failing.push(`${theme}: .repo-btn .repo-beta font-weight ${got.repoBeta.fontWeight}, expected 700`);
        if (got.repoBeta.textTransform !== 'uppercase') failing.push(`${theme}: .repo-btn .repo-beta text-transform ${got.repoBeta.textTransform}, expected uppercase`);
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('re-test S-13 10c odd sizes: gaps, paddings and control sizes use the space tokens, and only the agreed values stay raw, light, dark and system', async () => {
    const failing: string[] = [];
    type Sheet = 'TOOLBAR' | 'ON_SPEC' | 'KIT' | 'SPINNER';
    const swaps: readonly [Sheet, string, string, string | readonly string[]][] = [
      ['TOOLBAR', '.bar', 'gap', 'var(--luci-space-4)'],
      ['TOOLBAR', '.section-copy', 'gap', 'var(--luci-space-4)'],
      ['TOOLBAR', '.project-info', 'gap', 'var(--luci-space-4)'],
      ['TOOLBAR', '.diffs li', 'gap', 'var(--luci-space-4)'],
      ['ON_SPEC', '.os-comp-heading', 'gap', 'var(--luci-space-4)'],
      ['ON_SPEC', '.luci-theme button.os-comp-link', 'gap', 'var(--luci-space-4)'],
      ['ON_SPEC', '.os-group-item-main', 'gap', 'var(--luci-space-4)'],
      ['TOOLBAR', '.bar-sep', 'margin', '0 var(--luci-space-4)'],
      ['TOOLBAR', '.kbd', 'padding', 'var(--luci-space-4) var(--luci-space-8)'],
      ['TOOLBAR', '.kbd', 'border-radius', 'var(--luci-radius-sm)'],
      ['ON_SPEC', '.luci-theme button.os-comp-link', 'padding', 'var(--luci-space-4)'],
      ['ON_SPEC', '.luci-theme button.os-comp-link', 'margin', 'calc(var(--luci-space-4) * -1)'],
      ['TOOLBAR', '.diffs input', 'margin', 'var(--luci-space-4) 0 0'],
      ['ON_SPEC', '.os-hover-badge', 'padding', 'var(--luci-space-4) var(--luci-space-8)'],
      ['TOOLBAR', '.luci-theme .seg button', 'padding', 'var(--luci-space-4) var(--luci-space-12)'],
      ['TOOLBAR', '.luci-theme .seg button', 'min-height', 'var(--luci-space-32)'],
      ['TOOLBAR', '.status-dot', 'margin-top', 'var(--luci-space-4)'],
      ['TOOLBAR', ':host([data-v]) .bar', 'padding', 'var(--luci-space-8)'],
      ['ON_SPEC', '.confirm-card input:not([type="radio"]):not([type="checkbox"])', 'padding', 'var(--luci-space-8)'],
      ['KIT', '.luci-theme .repo-btn', 'gap', 'var(--luci-space-8)'],
      ['ON_SPEC', '.luci-theme button.os-pin', 'padding', 'var(--luci-space-4) var(--luci-space-8)'],
      ['ON_SPEC', '.luci-theme button.os-pin', 'min-width', 'calc(var(--luci-space-4) * 7)'],
      ['ON_SPEC', '.luci-theme button.os-pin', 'min-height', 'calc(var(--luci-space-4) * 7)'],
      ['TOOLBAR', ':host([data-v]) .bar .conn', 'width', 'calc(var(--luci-space-4) * 7)'],
      ['TOOLBAR', '.luci-theme .swatches button', 'width', 'calc(var(--luci-space-4) * 7)'],
      ['TOOLBAR', '.luci-theme .swatches button', 'min-height', 'calc(var(--luci-space-4) * 7)'],
      ['TOOLBAR', '.luci-theme .swatches button', 'height', 'calc(var(--luci-space-4) * 7)'],
      ['TOOLBAR', '.sub', 'top', 'calc(var(--luci-space-12) * 7)'],
      ['TOOLBAR', '.state', 'height', 'var(--luci-space-24)'],
      ['TOOLBAR', ':host([data-v]) .bar .conn::before', 'width', 'var(--luci-space-8)'],
      ['TOOLBAR', ':host([data-v]) .bar .conn::before', 'height', 'var(--luci-space-8)'],
      ['TOOLBAR', '.sub.image-drop', 'outline-offset', 'calc(var(--luci-space-8) * -1)'],
      ['ON_SPEC', '.os-popover', 'max-height', 'min(65vh, calc(var(--luci-space-40) * 13))']
    ];

    const toolbarCss = TOOLBAR_CSS.replace(UI_CSS, '');
    const sheetsFor = (sheet: Sheet): [string, string][] => {
      if (sheet === 'TOOLBAR') return [['TOOLBAR', toolbarCss]];
      if (sheet === 'ON_SPEC') return [['ON_SPEC', ON_SPEC_CSS]];
      if (sheet === 'KIT') return [['KIT', UI_CSS]];
      return [['TOOLBAR', toolbarCss], ['ON_SPEC', ON_SPEC_CSS]];
    };

    for (const [sheet, selector, prop, want] of swaps) {
      const expected = Array.isArray(want) ? [...want] : [want];
      for (const [sheetName, css] of sheetsFor(sheet)) {
        const got = readAll(css, selector, prop);
        if (got.length !== expected.length || got.some((v, i) => v !== expected[i])) {
          failing.push(`${sheetName} ${selector} ${prop}: got ${JSON.stringify(got)}, expected ${JSON.stringify(expected)}`);
        }
      }
    }

    const rawPxList = (css: string, filterSel?: Set<string>): string[] => {
      const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
      const seen = new Set<string>();
      for (const [, rawSel, rawBody] of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
        const sel = rawSel!.replace(/\s+/g, ' ').trim();
        if (filterSel && !filterSel.has(sel)) continue;
        for (const decl of rawBody!.split(';')) {
          const colon = decl.indexOf(':');
          if (colon === -1) continue;
          const prop = decl.slice(0, colon).trim().toLowerCase();
          const val = decl.slice(colon + 1).replace(/\s+/g, ' ').trim();
          if (/\d(\.\d+)?px/.test(val)) seen.add(`${sel} | ${prop}: ${val}`);
        }
      }
      return [...seen].sort();
    };

    const wantToolbarRaw = [
      '.bar | border-radius: 32px',
      '.bar-sep | width: 1px',
      '.blink-ring | box-shadow: 0 0 0 2px var(--luci-color-primary), 0 0 0 6px color-mix(in srgb, var(--luci-color-primary) 24%, transparent)',
      '.chip | border-radius: 4px',
      '.chip | box-shadow: inset 0 0 0 1px var(--luci-color-bar-stroke)',
      '.compare tr + tr td | border-top: 1px solid var(--luci-color-stroke-subtle)',
      '.diff-overlay | box-shadow: 0 0 0 2px var(--luci-color-primary), var(--luci-shadow-float)',
      '.diff-section | border-top: 1px solid var(--luci-color-stroke-subtle)',
      '.diff-split-line | width: 2px',
      '.diffs .dim | padding-left: 21px',
      '.diffs li | border: 1px solid var(--luci-color-stroke-subtle)',
      '.diffs | min-height: 60px',
      '.files li | border: 1px solid var(--luci-color-stroke-subtle)',
      '.highlight | border-radius: 2px',
      '.highlight | border: 2px solid var(--luci-color-pick)',
      '.highlight.locked | border-width: 2px',
      '.items li | border: 1px solid var(--luci-color-stroke-subtle)',
      '.label | max-width: 360px',
      '.loupe | box-shadow: 0 0 0 3px var(--luci-color-muzzle-50), var(--luci-shadow-float)',
      '.luci-theme .dev-settings > .section-divider | margin: 0 0 -1px',
      '.luci-theme .swatches button[aria-pressed="true"] | outline-offset: 2px',
      '.luci-theme .swatches button[aria-pressed="true"] | outline: 2px solid var(--luci-color-focus)',
      '.panel | max-height: min(72vh, 660px)',
      '.port-input | border: 1px solid var(--luci-color-stroke-subtle)',
      '.row .rule | max-height: 132px',
      '.selected-card | border: 1px solid var(--luci-color-stroke-subtle)',
      '.settings-divider | height: 1px',
      '.spinner | border: 2px solid var(--luci-color-stroke-strong)',
      '.state.missing | border: 1px dashed var(--luci-color-stroke-strong)',
      '.status-dot.online | box-shadow: 0 0 0 2px var(--luci-color-success-bg)',
      '.status-dot.warning, .status-dot.amber | box-shadow: 0 0 0 2px var(--luci-color-warning-bg)',
      '.sub | width: min(420px, calc(100vw - var(--luci-space-24)))',
      '.sub.image-drop | outline: 2px dashed var(--luci-color-stroke-subtle)',
      '.upd-notes | border: 1px solid var(--luci-color-stroke-subtle)',
      'button .spinner | vertical-align: -2px'
    ];
    const wantOnSpecRaw = [
      '.confirm-card input:not([type="radio"]):not([type="checkbox"]) | border: 1px solid var(--luci-color-stroke-subtle)',
      '.highlight.os-highlight | border: 2px solid var(--luci-color-pick)',
      '.luci-theme button.os-pin:focus-visible | outline-offset: 2px',
      '.luci-theme button.os-pin:focus-visible | outline: 2px solid var(--luci-color-focus)',
      '.luci-theme button.os-pin[data-selected="true"] | box-shadow: 0 0 0 2px var(--luci-color-focus), var(--luci-shadow-float)',
      '.os-comp-meta | flex: 1 1 140px',
      '.os-group-divider | border-top: 1px solid var(--luci-color-stroke-subtle)',
      '.os-panel | max-height: min(72vh, 620px, calc(100vh - var(--luci-y, var(--luci-space-12)) - var(--luci-bar-h, var(--luci-space-64)) - var(--luci-panel-gap, var(--luci-space-8)) - var(--luci-space-24)))',
      '.os-panel | width: min(460px, calc(100vw - var(--luci-space-24)))',
      '.os-popover | border: 1px solid var(--luci-color-stroke-subtle)',
      '.os-radio-choice | border: 1px solid var(--luci-color-stroke-subtle)',
      '.os-row | border: 1px solid var(--luci-color-stroke-subtle)',
      '.os-sr-only | height: 1px',
      '.os-sr-only | margin: -1px',
      '.os-sr-only | width: 1px',
      '.os-tabs | border-bottom: 1px solid var(--luci-color-stroke-subtle)',
      '.spinner | border: 2px solid var(--luci-color-stroke-strong)',
      '.upd-banner | border: 1px solid var(--luci-color-stroke-subtle)',
      '.upd-banner | width: min(360px, calc(100vw - var(--luci-space-24)))',
      '.upd-notes-body | max-height: 140px',
      '0% | transform: translateY(-2px) scale(0.92)',
      'button .spinner | vertical-align: -2px'
    ];
    const wantKitRaw = [
      '.luci-theme .repo-btn | border: 1px solid var(--luci-color-stroke-subtle)'
    ];

    const checkRaw = (label: string, got: string[], want: string[]) => {
      const gotSet = new Set(got);
      const wantSet = new Set(want);
      for (const line of got) if (!wantSet.has(line)) failing.push(`${label} unexpected raw px: ${line}`);
      for (const line of want) if (!gotSet.has(line)) failing.push(`${label} missing agreed raw px: ${line}`);
    };
    checkRaw('TOOLBAR', rawPxList(toolbarCss), wantToolbarRaw);
    checkRaw('ON_SPEC', rawPxList(ON_SPEC_CSS), wantOnSpecRaw);
    checkRaw('KIT', rawPxList(UI_CSS, new Set(['.btn-badge', '.luci-theme .repo-btn', '.luci-theme .repo-btn .repo-beta'])), wantKitRaw);
    if (!TOOLBAR_CSS.includes('@media (max-width: 639px)')) failing.push('TOOLBAR_CSS is missing @media (max-width: 639px)');

    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        const got = await page.evaluate(({ t, tbCss, osCss }) => {
          const root = (window as any).__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          const extraStyle = document.createElement('style');
          extraStyle.textContent = `${tbCss}\n${osCss}`;
          (root.getRootNode() as ShadowRoot).appendChild(extraStyle);
          root.innerHTML = ''
            + '<div class="bar" role="toolbar">'
            + '  <button type="button" class="tool btn-icon" aria-label="Tool">T</button>'
            + '  <span class="bar-sep"></span>'
            + '</div>'
            + '<div class="panel">'
            + '  <div class="seg" role="group"><button type="button">On</button></div>'
            + '  <div class="manual-row"><div class="section-copy"><span>Title</span><span>Sub</span></div></div>'
            + '  <div class="project-header"><span class="status-dot online"></span></div>'
            + '  <span class="kbd">Esc</span>'
            + '  <span class="state">Hover</span>'
            + '  <div class="swatches"><button type="button" aria-pressed="true"></button></div>'
            + '  <ul class="diffs"><li class="high"><label><input type="checkbox"><span>Diff</span></label><span class="dim">kind</span></li></ul>'
            + '</div>'
            + '<button type="button" class="os-pin">1</button>'
            + '<button type="button" class="os-comp-link">Button</button>'
            + '<div class="sub image-drop">Drop</div>'
            + '<div class="os-popover"><div style="height: 800px">Tall</div></div>';

          const barCs = getComputedStyle(root.querySelector('.bar')!);
          const sepCs = getComputedStyle(root.querySelector('.bar-sep')!);
          const segBtn = root.querySelector('.seg button')!;
          const segBtnCs = getComputedStyle(segBtn);
          const pinCs = getComputedStyle(root.querySelector('button.os-pin')!);
          const compLinkCs = getComputedStyle(root.querySelector('button.os-comp-link')!);
          const kbdCs = getComputedStyle(root.querySelector('.kbd')!);
          const stateCs = getComputedStyle(root.querySelector('.state')!);
          const dotCs = getComputedStyle(root.querySelector('.status-dot')!);
          const swatchCs = getComputedStyle(root.querySelector('.swatches button')!);
          const diffLiCs = getComputedStyle(root.querySelector('.diffs li')!);
          const secCopyCs = getComputedStyle(root.querySelector('.section-copy')!);
          const diffInputCs = getComputedStyle(root.querySelector('.diffs input')!);
          const diffDimCs = getComputedStyle(root.querySelector('.diffs .dim')!);
          const subDropCs = getComputedStyle(root.querySelector('.sub.image-drop')!);
          const popover = root.querySelector('.os-popover')!;
          const popoverCs = getComputedStyle(popover);

          return {
            barRowGap: barCs.rowGap,
            barColGap: barCs.columnGap,
            sepMargin: sepCs.margin,
            segBtnHeight: segBtn.getBoundingClientRect().height,
            segBtnPadding: segBtnCs.padding,
            pinPadding: pinCs.padding,
            pinMinWidth: pinCs.minWidth,
            pinMinHeight: pinCs.minHeight,
            compLinkPadding: compLinkCs.padding,
            compLinkMargin: compLinkCs.margin,
            kbdPadding: kbdCs.padding,
            kbdRadius: kbdCs.borderRadius,
            stateHeight: stateCs.height,
            dotMarginTop: dotCs.marginTop,
            swatchSize: [swatchCs.width, swatchCs.height],
            diffLiRowGap: diffLiCs.rowGap,
            secCopyRowGap: secCopyCs.rowGap,
            diffInputMarginTop: diffInputCs.marginTop,
            diffDimPaddingLeft: diffDimCs.paddingLeft,
            subDropOutlineOffset: subDropCs.outlineOffset,
            subDropTop: subDropCs.top,
            popoverMaxH600: popoverCs.maxHeight,
            popoverRectH600: popover.getBoundingClientRect().height
          };
        }, { t: theme, tbCss: TOOLBAR_CSS, osCss: ON_SPEC_CSS });

        await page.setViewportSize({ width: 800, height: 1000 });
        const pop1000 = await page.evaluate(() => {
          const root = (window as any).__kit as HTMLElement;
          const popover = root.querySelector('.os-popover')!;
          return {
            maxH: getComputedStyle(popover).maxHeight,
            rectH: popover.getBoundingClientRect().height
          };
        });

        if (got.barRowGap !== '4px' || got.barColGap !== '4px') failing.push(`${theme}: .bar gap ${got.barRowGap} / ${got.barColGap}, expected 4px / 4px`);
        if (got.sepMargin !== '0px 4px') failing.push(`${theme}: .bar-sep margin ${got.sepMargin}, expected 0px 4px`);
        if (got.segBtnHeight !== 32) failing.push(`${theme}: .seg button height ${got.segBtnHeight}, expected 32`);
        if (got.segBtnPadding !== '4px 12px') failing.push(`${theme}: .seg button padding ${got.segBtnPadding}, expected 4px 12px`);
        if (got.pinPadding !== '4px 8px') failing.push(`${theme}: button.os-pin padding ${got.pinPadding}, expected 4px 8px`);
        if (got.pinMinWidth !== '28px' || got.pinMinHeight !== '28px') failing.push(`${theme}: button.os-pin min ${got.pinMinWidth}x${got.pinMinHeight}, expected 28pxx28px`);
        if (got.compLinkPadding !== '4px') failing.push(`${theme}: button.os-comp-link padding ${got.compLinkPadding}, expected 4px`);
        if (got.compLinkMargin !== '-4px') failing.push(`${theme}: button.os-comp-link margin ${got.compLinkMargin}, expected -4px`);
        if (got.kbdPadding !== '4px 8px') failing.push(`${theme}: .kbd padding ${got.kbdPadding}, expected 4px 8px`);
        if (got.kbdRadius !== '8px') failing.push(`${theme}: .kbd border-radius ${got.kbdRadius}, expected 8px`);
        if (got.stateHeight !== '24px') failing.push(`${theme}: .state height ${got.stateHeight}, expected 24px`);
        if (got.dotMarginTop !== '4px') failing.push(`${theme}: .status-dot margin-top ${got.dotMarginTop}, expected 4px`);
        if (got.swatchSize[0] !== '28px' || got.swatchSize[1] !== '28px') failing.push(`${theme}: .swatches button ${got.swatchSize.join('x')}, expected 28pxx28px`);
        if (got.diffLiRowGap !== '4px') failing.push(`${theme}: .diffs li row-gap ${got.diffLiRowGap}, expected 4px`);
        if (got.secCopyRowGap !== '4px') failing.push(`${theme}: .section-copy row-gap ${got.secCopyRowGap}, expected 4px`);
        if (got.diffInputMarginTop !== '4px') failing.push(`${theme}: .diffs input margin-top ${got.diffInputMarginTop}, expected 4px`);
        if (got.diffDimPaddingLeft !== '21px') failing.push(`${theme}: .diffs .dim padding-left ${got.diffDimPaddingLeft}, expected 21px`);
        if (got.subDropOutlineOffset !== '-8px') failing.push(`${theme}: .sub.image-drop outline-offset ${got.subDropOutlineOffset}, expected -8px`);
        if (got.subDropTop !== '84px') failing.push(`${theme}: .sub.image-drop top ${got.subDropTop}, expected 84px`);
        if (got.popoverMaxH600.endsWith('px')) {
          if (got.popoverMaxH600 !== '390px') failing.push(`${theme}: .os-popover max-height at 600 ${got.popoverMaxH600}, expected 390px`);
        } else if (Math.round(got.popoverRectH600) !== 390) {
          failing.push(`${theme}: .os-popover height at 600 ${got.popoverRectH600}, expected 390`);
        }
        if (pop1000.maxH.endsWith('px')) {
          if (pop1000.maxH !== '520px') failing.push(`${theme}: .os-popover max-height at 1000 ${pop1000.maxH}, expected 520px`);
        } else if (Math.round(pop1000.rectH) !== 520) {
          failing.push(`${theme}: .os-popover height at 1000 ${pop1000.rectH}, expected 520`);
        }
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('wave 3 C4: the result pill is 40 high with its buttons and while it says "Checking…", from the space tokens, light, dark and system', async () => {
    const failing: string[] = [];
    const wants = [
      ['padding', 'var(--luci-space-4) var(--luci-space-4) var(--luci-space-4) var(--luci-space-12)'],
      ['min-height', 'var(--luci-space-40)'],
      ['gap', 'var(--luci-space-8)']
    ] as const;
    for (const [prop, want] of wants) {
      const got = readAll(ON_SPEC_CSS, '.os-result', prop);
      if (got.length !== 1 || got[0] !== want) failing.push(`ON_SPEC .os-result ${prop}: got ${JSON.stringify(got)}, expected ${JSON.stringify([want])}`);
    }

    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark']] as const) {
      const page = await openKit(os);
      try {
        const got = await page.evaluate(({ t, css }) => {
          const root = (window as any).__kit as HTMLElement;
          root.setAttribute('data-theme', t);
          const extraStyle = document.createElement('style');
          extraStyle.textContent = css;
          (root.getRootNode() as ShadowRoot).appendChild(extraStyle);
          // The two shapes onSpec.tsx gives it
          root.innerHTML = ''
            + '<div class="os-result" id="result"><span><svg width="16" height="16"></svg></span><span data-part="result-text">2 need you · 10/12 on spec</span>'
            + '  <button type="button" class="btn-primary btn-sm">Open</button><button type="button" class="btn-ghost btn-sm btn-icon" aria-label="Dismiss"><svg width="16" height="16"></svg></button></div>'
            + '<div class="os-result" id="checking"><span data-part="result-text">Checking…</span></div>';
          return ['result', 'checking'].map(id => {
            const el = root.querySelector(`#${id}`)!;
            const cs = getComputedStyle(el);
            return {
              id,
              height: el.getBoundingClientRect().height,
              padding: cs.padding,
              gap: cs.columnGap,
              buttons: [...el.querySelectorAll('button')].map(b => b.getBoundingClientRect().height),
              textRight: getComputedStyle(el.querySelector('[data-part="result-text"]')!).paddingRight
            };
          });
        }, { t: theme, css: ON_SPEC_CSS });
        for (const g of got) {
          if (g.height !== 40) failing.push(`${theme}: ${g.id} pill height ${g.height}, expected 40`);
          if (g.padding !== '4px 4px 4px 12px') failing.push(`${theme}: ${g.id} pill padding ${g.padding}, expected 4px 4px 4px 12px`);
          if (g.gap !== '8px') failing.push(`${theme}: ${g.id} pill gap ${g.gap}, expected 8px`);
          if (g.buttons.some(h => h !== 32)) failing.push(`${theme}: ${g.id} pill buttons ${g.buttons.join(', ')} high, expected 32`);
          // Without buttons the text keeps 12 on both sides: 4 from the pill and 8 of its own
          const textRight = g.id === 'checking' ? '8px' : '0px';
          if (g.textRight !== textRight) failing.push(`${theme}: ${g.id} pill text padding-right ${g.textRight}, expected ${textRight}`);
        }
      } finally {
        await page.close();
      }
    }
    expect(failing).toEqual([]);
  });

  it('done pins, "Review a site" and the Figma answers read at 4.5 to 1, at rest and hovered, light and dark', async () => {
    const cases = [
      { css: FEEDBACK_CSS, hover: '#t', texts: { 'done pin': '#t' },
        html: '<button type="button" class="marker done" id="t" style="left: 60px; top: 60px">3</button>' },
      { css: FEEDBACK_CSS, hover: '#t', texts: { 'review title': '.tf-choice-title', 'review text': '.tf-choice-sub' },
        html: '<div class="panel"><div class="tf-choices"><button type="button" class="tf-choice-btn primary" id="t"><span class="tf-choice-title">Review a site</span><span class="tf-choice-sub">Click elements</span></button></div></div>' },
      { css: `${UI_CSS}\n${ON_SPEC_CSS}`, hover: '#t', texts: { 'Figma label': '.fg-opt-label', 'Figma score': '.fg-score', 'Figma path': '.fg-opt-detail' },
        html: '<div class="os-panel"><button type="button" class="btn-secondary btn-sm fg-option-btn" id="t"><span class="fg-opt-label">Button</span><span class="fg-score">92%</span><span class="fg-opt-detail">src/Button.tsx</span></button></div>' }
    ];
    const seen: Record<string, number> = {};
    for (const [theme, os] of [['light', 'light'], ['dark', 'dark'], ['system', 'dark'], ['light', 'dark']] as const) {
      for (const c of cases) {
        const page = await browser.newPage({ viewport: { width: 800, height: 600 }, colorScheme: os });
        try {
          await page.setContent('<!doctype html><html><body style="background: #ffffff"></body></html>');
          await page.evaluate(CONTRAST_HELPERS);
          await page.evaluate(({ t, css, html }) => {
            const root = document.body.appendChild(document.createElement('div')).attachShadow({ mode: 'open' });
            const style = document.createElement('style');
            style.textContent = css;
            const themed = document.createElement('div');
            themed.className = 'luci-theme';
            themed.setAttribute('data-theme', t);
            themed.innerHTML = html;
            root.append(style, themed);
          }, { t: theme, css: c.css, html: c.html });
          for (const state of ['rest', 'hover'] as const) {
            if (state === 'hover') await page.hover(c.hover);
            await page.waitForTimeout(250);
            for (const [what, selector] of Object.entries(c.texts)) {
              seen[`${what}, ${theme} on ${os}, ${state}`] = await page.locator(selector).evaluate(el => {
                // With opacity and the brightness filter, which the colours alone don't show
                const w = window as any;
                const bg = w.__bgOf(el);
                const cs = getComputedStyle(el);
                const text = w.__parse(cs.color);
                text[3] *= Number(cs.opacity);
                const bright = Number(/brightness\(([\d.]+)\)/.exec(cs.filter)?.[1] ?? 1);
                const shown = (c: number[]) => c.slice(0, 3).map(v => Math.min(255, Math.round(v * bright)));
                const lum = (c: number[]) => { const [r, g, b] = c.map(v => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }); return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!; };
                const [x, y] = [lum(shown(w.__over(text, bg))), lum(shown(bg))];
                return Math.round((Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05) * 1000) / 1000;
              });
            }
          }
        } finally {
          await page.close();
        }
      }
    }
    if (process.env['LUCI_SHOW_CONTRAST']) console.log(JSON.stringify(seen, null, 1));
    expect(Object.entries(seen).filter(([, ratio]) => ratio < 4.5)).toEqual([]);
  });
});
