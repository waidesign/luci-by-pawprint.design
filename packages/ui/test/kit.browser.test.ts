/// <reference lib="dom" />
/**
 * The kit in a real browser (Chromium through Playwright): the type tokens, surfaces and status fills
 * as a person sees them, in light and dark, inside a shadow root as every Luci surface mounts them.
 */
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
      contents: "import { h, render } from 'preact';\nimport { UI_CSS, Badge, StatusMessage } from './index.ts';\n(window as any).LuciKit = { h, render, UI_CSS, Badge, StatusMessage };\n",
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
});
