/// <reference lib="dom" />
/**
 * Light and dark checks for the On spec panel in a real browser: switch its theme, and measure a text or
 * icon colour against the colour really behind it (see-through fills blended down through the shadow
 * root to the page), as a person sees it.
 */
import type { Page } from 'playwright';

/** Put the On spec surface (and the OS) in light or dark. */
export async function setOnSpecTheme(page: Page, theme: 'light' | 'dark'): Promise<void> {
  await page.emulateMedia({ colorScheme: theme });
  await page.evaluate(t => {
    const el = document.querySelector('luci-on-spec')?.shadowRoot?.querySelector('.luci-theme') as HTMLElement | null;
    el?.setAttribute('data-theme', t);
  }, theme);
  // Let colour transitions finish before anything is measured
  await page.waitForTimeout(300);
}

/**
 * Defines `window.__lc` in the page: `contrast(el, behind?)` (rounded to 2 places), `fill(el)` (the blended
 * colour behind `el`, as `rgb(r, g, b)`) and `css(el, prop)`. Run once per page with `page.evaluate(CONTRAST_SCRIPT)`.
 */
export const CONTRAST_SCRIPT = `(() => {
  const parse = (s) => {
    const srgb = /color\\(\\s*srgb\\s+([\\d.e-]+)\\s+([\\d.e-]+)\\s+([\\d.e-]+)(?:\\s*\\/\\s*([\\d.]+))?\\s*\\)/i.exec(s);
    if (srgb) return [Number(srgb[1]) * 255, Number(srgb[2]) * 255, Number(srgb[3]) * 255, srgb[4] === undefined ? 1 : Number(srgb[4])];
    const m = /rgba?\\(\\s*([\\d.]+)[\\s,]+([\\d.]+)[\\s,]+([\\d.]+)(?:[\\s,/]+([\\d.]+))?\\s*\\)/i.exec(s);
    return m ? [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])] : [0, 0, 0, 0];
  };
  const over = (fg, bg) => [0, 1, 2].map(i => fg[i] * fg[3] + bg[i] * (1 - fg[3])).concat(1);
  const bgOf = (el) => {
    const layers = [];
    for (let cur = el; cur; cur = cur.parentElement || (cur.getRootNode() && cur.getRootNode().host) || null) {
      const c = parse(getComputedStyle(cur).backgroundColor);
      if (c[3] > 0) layers.push(c);
      if (c[3] >= 1) break;
    }
    let acc = [255, 255, 255, 1];
    for (const l of layers.reverse()) acc = over(l, acc);
    return acc;
  };
  const lum = (c) => { const f = (v) => { const n = v / 255; return n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4; }; return 0.2126 * f(c[0]) + 0.7152 * f(c[1]) + 0.0722 * f(c[2]); };
  const ratio = (a, b) => { const x = lum(a), y = lum(b); return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05); };
  const rgb = (c) => 'rgb(' + c.slice(0, 3).map(v => Math.round(v)).join(', ') + ')';
  window.__lc = {
    contrast: (el, behind) => {
      const bg = bgOf(behind || el);
      const fg = over(parse(getComputedStyle(el).color), bg);
      return Math.round(ratio(fg, bg) * 100) / 100;
    },
    fill: (el) => rgb(bgOf(el)),
    color: (el) => rgb(over(parse(getComputedStyle(el).color), bgOf(el))),
    css: (el, prop) => getComputedStyle(el).getPropertyValue(prop).trim()
  };
})()`;
